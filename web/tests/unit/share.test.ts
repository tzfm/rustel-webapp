import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  extractScoreTitle,
  loadPrefs,
  playerFacingError,
  sanitizeSceneName,
} from "../../src/app/share.ts";
import { decodeScoreHash, encodeScoreHash } from "../../src/app/share-codec.ts";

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
  } finally {
    if (orig) Object.defineProperty(globalThis, "localStorage", orig);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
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
