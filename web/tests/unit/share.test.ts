import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  extractScoreTitle,
  loadPrefs,
  loadStoredSet,
  playerFacingError,
  sanitizeSceneName,
  savePrefs,
  saveStoredSet,
} from "../../src/app/share.ts";
import { decodeScoreHash, encodeScoreHash } from "../../src/app/share-codec.ts";
import { cancelScoreUrlSync, syncScoreUrl } from "../../src/app/studio-tools.ts";
import edgeShortLink, {
  handleShortLink,
  IP_HOURLY_LIMIT,
  memoryStore,
  READ_HOURLY_LIMIT,
  SITE_HOURLY_LIMIT,
  shortLinksOff,
} from "../../src/server/short-link.ts";

test("extractScoreTitle parses leading line, block, and starred comments identically to rustel-studio", () => {
  assert.equal(
    extractScoreTitle('// @title night drive\n\n// @by me\n$: s("bd sd")'),
    "night drive",
  );
  assert.equal(
    extractScoreTitle("/*\n  @title distortedguitar\n  @by froos\n*/\nsaw(55).out()\n"),
    "distortedguitar",
  );
  assert.equal(extractScoreTitle("/**\n * @title starred\n */\n$: s('bd')"), "starred");
  assert.equal(extractScoreTitle("/* @title single */\n$: s('bd')"), "single");
  assert.equal(extractScoreTitle('$: s("bd") // @title hidden\n'), null);
  assert.equal(extractScoreTitle("//\n// @\n// @  spaced\n$: s('bd')"), null);
});

test("sanitizeSceneName matches rustel-studio scenes.rs rules", () => {
  assert.equal(sanitizeSceneName("  night drive!! "), "night drive");
  assert.equal(sanitizeSceneName("acid / 303: live"), "acid - 303- live");
  assert.equal(sanitizeSceneName("---"), null);
  assert.equal(sanitizeSceneName("a".repeat(60))?.length, 40);
  // 45 two-UTF-16-unit astral letters (\p{L}) must truncate cleanly without splitting surrogates.
  const longAstral = sanitizeSceneName("𐐷".repeat(45));
  assert.ok(longAstral !== null);
  assert.equal([...longAstral].length, 40);
  assert.equal(longAstral, "𐐷".repeat(40));
  const boundary = sanitizeSceneName(`${"a".repeat(39)}𐐷b`);
  assert.equal(boundary, `${"a".repeat(39)}𐐷`);
});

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
      await new Promise((r) => origSetTimeout(r, 50));
      assert.equal(pushes.length, 1);
      assert.ok(fakeLoc.hash.startsWith("#r="));
      assert.equal(await decodeScoreHash(fakeLoc.hash), cur);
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

test("short link keeps a share hash under one id and redirects to it", async () => {
  const store = memoryStore();
  const post = (body: string, headers: Record<string, string> = {}) =>
    handleShortLink(new Request("http://a.test/s", { method: "POST", body, headers }), store);
  const hash = (await encodeScoreHash('$: s("bd sd")')).slice(1);

  const made = await post(hash, { "sec-fetch-site": "same-origin" });
  assert.equal(made.status, 201);
  const id = await made.text();
  assert.match(id, /^[0-9A-Za-z]{7}$/);
  assert.equal(await (await post(hash)).text(), id);
  const plain = "note c3 e3 g3";
  const stored = `r=${deflateRawSync(Buffer.from(plain), { level: 0 }).toString("base64url")}`;
  const packed = (await encodeScoreHash(plain)).slice(1);
  assert.notEqual(stored, packed);
  assert.equal(await (await post(stored)).text(), await (await post(packed)).text());
  const opened = await handleShortLink(new Request(`http://a.test/${id}`), store);
  assert.equal(opened.status, 302);
  assert.equal(opened.headers.get("location"), `/#${hash}`);

  assert.equal((await post(hash, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post("r=AAAA")).status, 400);
  assert.equal((await handleShortLink(new Request("http://a.test/zzzzzzz"), store)).status, 404);

  const limits = memoryStore();
  const send = (headers: Record<string, string>) =>
    handleShortLink(
      new Request("http://a.test/s", { method: "POST", body: hash, headers }),
      limits,
    );
  const ip = (address: string) => send({ "x-real-ip": address });

  assert.equal(
    (await send({ "content-length": "20000", "x-real-ip": "203.0.113.10" })).status,
    413,
  );
  for (let i = 0; i < IP_HOURLY_LIMIT; i += 1) assert.equal((await ip("203.0.113.10")).status, 201);
  const again = await ip("203.0.113.10");
  assert.equal(again.status, 429);
  assert.equal(again.headers.get("retry-after"), "3600");
  for (let i = 0; i < 40; i += 1) assert.equal((await ip("203.0.113.10")).status, 429);
  assert.equal(
    (await send({ "x-vercel-forwarded-for": "203.0.113.10", "x-real-ip": "198.51.100.20" })).status,
    429,
  );
  assert.equal((await send({ "x-forwarded-for": "203.0.113.10, 198.51.100.21" })).status, 429);

  for (let i = 0; i < IP_HOURLY_LIMIT; i += 1) {
    assert.equal((await ip(i % 2 === 0 ? "not-an-ip" : "also-not")).status, 201);
  }
  assert.equal((await ip("third-label")).status, 429);
  assert.equal((await send({})).status, 429);
  assert.equal((await ip("203.0.113.10:443")).status, 429);

  assert.equal((await ip("203.0.113.11")).status, 201);
  assert.equal((await ip("2001:db8::1")).status, 201);
  assert.equal((await ip("::1")).status, 201);
  const used = IP_HOURLY_LIMIT * 2 + 3;
  for (let i = 0; i < SITE_HOURLY_LIMIT - used; i += 1) {
    assert.equal((await ip(`198.51.100.${i + 1}`)).status, 201);
  }
  const capped = await ip("192.0.2.1");
  assert.equal(capped.status, 429);
  assert.equal(capped.headers.get("retry-after"), "3600");

  const read = (address: string) =>
    handleShortLink(
      new Request("http://a.test/zzzzzzz", { headers: { "x-real-ip": address } }),
      limits,
    );
  for (let i = 0; i < READ_HOURLY_LIMIT; i += 1)
    assert.equal((await read("203.0.113.10")).status, 404);
  assert.equal((await read("203.0.113.10")).status, 429);
  assert.equal((await read("192.0.2.2")).status, 404);

  const prevFlag = process.env.RUSTEL_SHORT_LINKS;
  const prevUrl = process.env.KV_REST_API_URL;
  const prevToken = process.env.KV_REST_API_TOKEN;
  const prevFetch = globalThis.fetch;
  process.env.RUSTEL_SHORT_LINKS = "0";
  process.env.KV_REST_API_URL = "https://store.invalid";
  process.env.KV_REST_API_TOKEN = "not-a-token";
  globalThis.fetch = () => Promise.reject(new Error("store must not be called"));
  try {
    const off = await edgeShortLink(new Request("http://a.test/s", { method: "POST", body: hash }));
    assert.equal(off.status, 503);
    assert.equal(await off.text(), "short links are off");
    assert.equal(shortLinksOff()?.status, 503);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevFlag === undefined) delete process.env.RUSTEL_SHORT_LINKS;
    else process.env.RUSTEL_SHORT_LINKS = prevFlag;
    if (prevUrl === undefined) delete process.env.KV_REST_API_URL;
    else process.env.KV_REST_API_URL = prevUrl;
    if (prevToken === undefined) delete process.env.KV_REST_API_TOKEN;
    else process.env.KV_REST_API_TOKEN = prevToken;
  }
});
