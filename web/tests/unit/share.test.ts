import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { linkName } from "../../src/app/set-scores.ts";
import {
  defaultSet,
  loadPrefs,
  loadStoredSet,
  playerFacingError,
  savePrefs,
  saveStoredSet,
  wrapScoreLanguage,
} from "../../src/app/share.ts";
import { decodeScoreHash, encodeScoreHash } from "../../src/app/share-codec.ts";
import {
  applyScoreHash,
  cancelScoreUrlSync,
  shareScore,
  syncScoreUrl,
  unwrapScoreLanguage,
} from "../../src/app/share-link.ts";

test("loadPrefs clamps invalid persisted numeric bounds safely", () => {
  const store = new Map<string, string>();
  const orig = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    },
  });
  try {
    store.set("rustel.prefs.v2", JSON.stringify({ masterGain: 99, limiterCeilingDb: 12 }));
    const clamped = loadPrefs();
    assert.equal(clamped.masterGain, 2.0);
    assert.equal(clamped.limiterCeilingDb, 0);

    store.set(
      "rustel.prefs.v2",
      JSON.stringify({ masterGain: Number.NaN, limiterCeilingDb: -999, evalFlash: false }),
    );
    const nanFallback = loadPrefs();
    assert.equal(nanFallback.masterGain, 1.0);
    assert.equal(nanFallback.limiterCeilingDb, -24);
    assert.equal(nanFallback.evalAnim, "off");

    store.set("rustel.prefs.v2", JSON.stringify({ evalAnim: "sweep" }));
    assert.equal(loadPrefs().evalAnim, "sweep");

    store.set("rustel.prefs.v2", JSON.stringify({ evalAnim: "bogus" }));
    assert.equal(loadPrefs().evalAnim, "flash");

    // Corrupted autoSave / autoEvaluate / showMetrics / typingPauseMs values fall back safely.
    store.set(
      "rustel.prefs.v2",
      JSON.stringify({
        autoSave: "yes",
        autoEvaluate: "immediate",
        syncNameFromTitle: 1,
        showMetrics: "always",
        typingPauseMs: 999,
      }),
    );
    const sanitized = loadPrefs();
    assert.equal(sanitized.autoSave, true);
    assert.equal(sanitized.autoEvaluate, true);
    assert.equal(sanitized.syncNameFromTitle, true);
    assert.equal(sanitized.showMetrics, false);
    assert.equal(sanitized.typingPauseMs, 500);

    store.set(
      "rustel.prefs.v2",
      JSON.stringify({
        autoSave: false,
        autoEvaluate: false,
        syncNameFromTitle: false,
        showMetrics: true,
        typingPauseMs: 250,
      }),
    );
    const valid = loadPrefs();
    assert.equal(valid.autoSave, false);
    assert.equal(valid.autoEvaluate, false);
    assert.equal(valid.syncNameFromTitle, false);
    assert.equal(valid.showMetrics, true);
    assert.equal(valid.typingPauseMs, 250);
  } finally {
    if (orig) Object.defineProperty(globalThis, "localStorage", orig);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("loadPrefs applies mobile mobV3 defaults and preserves subsequent user toggles", () => {
  const store = new Map<string, string>();
  const origStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origMatch = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
  });
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: (q: string) => ({ matches: q.includes("pointer:coarse") || q.includes("760px") }),
  });
  try {
    // Fresh mobile visit: autoEvaluate/wordWrap/laneControls ON, minimap/vizBackdrop OFF.
    const fresh = loadPrefs();
    assert.equal(fresh.autoEvaluate, true);
    assert.equal(fresh.wordWrap, true);
    assert.equal(fresh.laneControls, true);
    assert.equal(fresh.minimap, false);
    assert.equal(fresh.vizBackdrop, false);

    // Migrates older mobV2 state where wordWrap and laneControls were disabled.
    store.set(
      "rustel.prefs.v2",
      JSON.stringify({
        mobV2: true,
        autoEvaluate: false,
        wordWrap: false,
        laneControls: false,
        minimap: true,
      }),
    );
    const migrated = loadPrefs();
    assert.equal(migrated.autoEvaluate, true);
    assert.equal(migrated.wordWrap, true);
    assert.equal(migrated.laneControls, true);
    assert.equal(migrated.minimap, false);

    // Once saved with mobV3, explicit user toggles stay intact.
    savePrefs({ ...migrated, autoEvaluate: false, wordWrap: false, laneControls: false });
    const customized = loadPrefs();
    assert.equal(customized.autoEvaluate, false);
    assert.equal(customized.wordWrap, false);
    assert.equal(customized.laneControls, false);
  } finally {
    if (origStorage) Object.defineProperty(globalThis, "localStorage", origStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
    if (origMatch) Object.defineProperty(globalThis, "matchMedia", origMatch);
    else delete (globalThis as { matchMedia?: unknown }).matchMedia;
  }
});

test("loadStoredSet and saveStoredSet persist multi-scene sets and handle storage failures cleanly", () => {
  const store = new Map<string, string>();
  let failWrite = false;
  const orig = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (failWrite) throw new Error("QuotaExceededError");
        store.set(k, v);
      },
    },
  });
  try {
    const sampleSet = {
      setName: "live",
      activeId: 2,
      nextId: 5,
      scenes: [
        { id: 1, name: "intro", text: 's("bd")', savedText: 's("bd")' },
        { id: 2, name: "drop", text: 'note("c3 e3")', savedText: 'note("c3")' },
        { id: 3, name: "tone", text: "{ SinOsc.ar }.play", savedText: "", lang: "scd" as const },
      ],
    };
    assert.equal(saveStoredSet(sampleSet), true);
    const loaded = loadStoredSet("fallback");
    assert.deepEqual(loaded, sampleSet);
    assert.equal(store.get("rustel.score.v1"), 'note("c3 e3")');

    // Quota failure returns false without throwing so caller keeps setDirty = true.
    failWrite = true;
    assert.equal(saveStoredSet(sampleSet), false);

    // Corrupt scenes JSON falls back cleanly to legacy score key.
    failWrite = false;
    store.set("rustel.scenes.v1", "{not valid json");
    const recovered = loadStoredSet("fallback");
    assert.equal(recovered.scenes.length, 1);
    assert.equal(recovered.scenes[0].text, 'note("c3 e3")');
  } finally {
    if (orig) Object.defineProperty(globalThis, "localStorage", orig);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("syncScoreUrl coalesces rapid calls, respects cancelScoreUrlSync, and rejects stale edits", async () => {
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origHist = Object.getOwnPropertyDescriptor(globalThis, "history");
  const pushes: string[] = [];
  const fakeLoc = { pathname: "/", search: "", hash: "" };
  Object.defineProperty(globalThis, "location", { configurable: true, value: fakeLoc });
  Object.defineProperty(globalThis, "history", {
    configurable: true,
    value: {
      replaceState: (_s: unknown, _t: string, url: string) => {
        pushes.push(url);
        const h = url.indexOf("#");
        fakeLoc.hash = h >= 0 ? url.slice(h) : "";
      },
    },
  });
  try {
    let cur = 'note("c3")';
    // Rapid bursts coalesce into zero immediate replaceState calls, and cancel prevents any push.
    for (let i = 0; i < 20; i += 1) {
      cur = `note("c${i}")`;
      syncScoreUrl(cur, () => cur);
    }
    assert.equal(pushes.length, 0);
    cancelScoreUrlSync();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(pushes.length, 0);

    // If current text changed before debounce fires, stale hash is never pushed.
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    /** Waits until the address changed `count` times. */
    const pushed = async (count: number): Promise<void> => {
      for (let i = 0; i < 300 && pushes.length < count; i += 1) {
        await new Promise((r) => origSetTimeout(r, 10));
      }
      assert.equal(pushes.length, count);
    };
    let scheduledFn: (() => void) | null = null;
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void) => {
      scheduledFn = fn;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    (globalThis as { clearTimeout: typeof clearTimeout }).clearTimeout = (() => {
      scheduledFn = null;
    }) as typeof clearTimeout;
    try {
      cur = 'note("c3 e3")';
      syncScoreUrl(cur, () => cur);
      cur = 'note("c3 e3 g3")';
      const fn1 = scheduledFn as (() => void) | null;
      fn1?.();
      await new Promise((r) => origSetTimeout(r, 30));
      assert.equal(pushes.length, 0, "stale text must not overwrite URL hash");

      // Matching current text pushes exactly one compact #r= hash.
      syncScoreUrl(cur, () => cur);
      const fn2 = scheduledFn as (() => void) | null;
      fn2?.();
      await pushed(1);
      assert.ok(fakeLoc.hash.startsWith("#r="));
      assert.equal(await decodeScoreHash(fakeLoc.hash), cur);

      // delayMs=0 syncs immediately without waiting on setTimeout, and skips duplicate pushes.
      scheduledFn = null;
      cur = 'note("c3 e3 g3 b3")';
      syncScoreUrl(cur, () => cur, 0);
      assert.equal(scheduledFn, null);
      await pushed(2);
      assert.equal(await decodeScoreHash(fakeLoc.hash), cur);
      syncScoreUrl(cur, () => cur, 0);
      await new Promise((r) => origSetTimeout(r, 20));
      assert.equal(pushes.length, 2);

      // An empty score is not in the address.
      for (const empty of ["", " \n\n", wrapScoreLanguage("", "tidal")]) {
        for (cur of ['note("c3")', empty]) {
          const count = pushes.length + 1;
          syncScoreUrl(cur, () => cur, 0);
          await pushed(count);
        }
        assert.equal(pushes.at(-1), "/");
        assert.equal(await shareScore(cur, ""), "Nothing to share, the scene is empty");
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      cancelScoreUrlSync();
    }
  } finally {
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
    else delete (globalThis as { location?: unknown }).location;
    if (origHist) Object.defineProperty(globalThis, "history", origHist);
    else delete (globalThis as { history?: unknown }).history;
  }
});

test("a link to a Tidal score opens as a Tidal scene, and once", async () => {
  const set = defaultSet('s("bd")');
  const text = '-- @title night\nd1 $ s "bd" # n "`$${x}\\"';
  const hash = await encodeScoreHash(wrapScoreLanguage(text, "tidal"));
  for (let i = 0; i < 2; i += 1) {
    assert.equal(await applyScoreHash(hash, set, "", linkName, assert.fail), true);
    assert.deepEqual(set.scenes.slice(1), [
      { id: 2, name: "night", text, savedText: text, lang: "tidal" },
    ]);
    assert.equal(set.activeId, 2);
    set.activeId = 1;
  }
  // The same text in Strudel is another score.
  await applyScoreHash(await encodeScoreHash(text), set, "", linkName, assert.fail);
  assert.equal(set.scenes[2].lang, undefined);
  // Another score with the same title gets the next name.
  const other = wrapScoreLanguage('-- @title night\nd1 $ s "hh"', "tidal");
  await applyScoreHash(await encodeScoreHash(other), set, "", linkName, assert.fail);
  assert.equal(set.scenes[3].name, "night 2");
});

test("a SuperCollider link opens as plain .scd text but leaves a mixed score intact", async () => {
  const set = defaultSet("");
  const text = `// @title tone\n// \` \${x} " ⚡\nSynth(\\tone);`;
  const code = wrapScoreLanguage(text, "scd");
  assert.equal(code, `supercollider(${JSON.stringify(text)})`);
  await applyScoreHash(await encodeScoreHash(code), set, "", linkName, assert.fail);
  assert.deepEqual(set.scenes, [{ id: 1, name: "tone", text, savedText: text, lang: "scd" }]);
  for (const mixed of [`${code}\ns("bd")`, 'supercollider("a" + "b")', 'supercollider("\\q")']) {
    assert.deepEqual(unwrapScoreLanguage(mixed), { text: mixed });
  }
});

test("a link to an empty score opens nothing", async () => {
  const set = defaultSet('s("bd")');
  assert.equal(await applyScoreHash("#r=AwA", set, "", linkName, assert.fail), false);
  assert.equal(set.scenes.length, 1);
});

test("playerFacingError extracts concise cause from nested engine wrappers", () => {
  assert.equal(
    playerFacingError(
      "the new score could not be played (scalar audio refused (unison 100 exceeds ceiling)); the last audible score keeps playing",
    ),
    "unison 100 exceeds ceiling - the last audible score keeps playing",
  );
  assert.equal(
    playerFacingError("evaluation: javascript: TypeError: x is not a function"),
    "x is not a function",
  );
  assert.equal(
    playerFacingError("pattern callback 7 failed: ReferenceError: foo is not defined"),
    "foo is not defined",
  );
  for (const refusal of [
    "replacement query failed; last-good score kept (no lamp (at 2))",
    "score query failed; score was not installed (no lamp (at 2))",
    "replacement contains an invalid audio control (no lamp (at 2)); last-good score kept",
  ]) {
    assert.equal(playerFacingError(refusal), "no lamp (at 2)");
  }
});

test("compact #r= share hash round-trips Strudel scores and Unicode, and stays shorter than plain #z=", async () => {
  const score = `// @title café midnight ♪
setcps(0.55)
register("leaf", x =>
  x.s("triangle").lpf("<500 700>*8").lpq("<0 15!2>*8").dec(.2)
    .superimpose(x => x.s("pink").gain(.5).hpf(300))
    .pan(rand.range(.3,.7)).room(.5))
$: chord("<Cm9 Fm9 AbM7 G7alt>").voicing().s("supersaw").unison(7).detune(0.28).spread(0.8)._scope()`;
  const hash = await encodeScoreHash(score);
  assert.ok(hash.startsWith("#r="), `expected #r= hash, got ${hash.slice(0, 8)}`);
  assert.equal(await decodeScoreHash(hash), score);

  // Backwards compatibility with legacy base64 URL hashes (including '=' padding).
  const legacy = `#${Buffer.from('note("c3 e3")', "utf8").toString("base64url")}`;
  assert.equal(await decodeScoreHash(legacy), 'note("c3 e3")');
  const padded = `#${Buffer.from('note("c3")', "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_")}`;
  assert.equal(await decodeScoreHash(padded), 'note("c3")');

  // Corrupt opcodes, truncated 0xff escapes, and bad UTF-8 return null cleanly instead of garbage.
  const b64u = (buf: Uint8Array) => Buffer.from(buf).toString("base64url");
  assert.equal(await decodeScoreHash(`#r=${b64u(deflateRawSync(Uint8Array.from([0xfe])))}`), null);
  assert.equal(
    await decodeScoreHash(`#r=${b64u(deflateRawSync(Uint8Array.from([0x41, 0xff])))}`),
    null,
  );
  assert.equal(await decodeScoreHash(`#z=${b64u(deflateRawSync(Uint8Array.from([0xff])))}`), null);
});

test("defaults wordWrap and laneControls on, minimap and vizBackdrop off on mobile, and respects saved choices", () => {
  const store = new Map<string, string>();
  const origLs = (globalThis as unknown as { localStorage?: unknown }).localStorage;
  const origMm = (globalThis as unknown as { matchMedia?: unknown }).matchMedia;
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  };
  (globalThis as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: true });
  try {
    // Fresh mobile user
    const fresh = loadPrefs();
    assert.equal(fresh.wordWrap, true);
    assert.equal(fresh.laneControls, true);
    assert.equal(fresh.autoEvaluate, true);
    assert.equal(fresh.minimap, false);
    assert.equal(fresh.vizBackdrop, false);
    assert.equal(fresh.vizMode, "pianoroll");

    // Legacy saved prefs from before mobV3 mobile defaults migration (vim forced off on mobile)
    store.set(
      "rustel.prefs.v2",
      JSON.stringify({
        wordWrap: false,
        minimap: true,
        vizBackdrop: true,
        laneControls: false,
        vim: true,
      }),
    );
    const migrated = loadPrefs();
    assert.equal(migrated.wordWrap, true);
    assert.equal(migrated.laneControls, true);
    assert.equal(migrated.minimap, false);
    assert.equal(migrated.vizBackdrop, false);
    assert.equal(migrated.vim, false);

    // Explicit user toggle saved on mobile persists across reloads (vim remains disabled on mobile)
    savePrefs({ ...migrated, wordWrap: false, laneControls: false, vim: true });
    const reloaded = loadPrefs();
    assert.equal(reloaded.wordWrap, false);
    assert.equal(reloaded.laneControls, false);
    assert.equal(reloaded.vim, false);
  } finally {
    (globalThis as unknown as { localStorage?: unknown }).localStorage = origLs;
    (globalThis as unknown as { matchMedia?: unknown }).matchMedia = origMm;
  }
});
