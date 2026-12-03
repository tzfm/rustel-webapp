import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatScore } from "../../src/app/format.ts";
import { loadPrefs, savePrefs } from "../../src/app/share.ts";

describe("formatScore", () => {
  test("breaks chained .method() calls onto indented lines and stays idempotent", () => {
    const input = 'setcps(0.5)\nnote("c3 e3 g3 c4").s("sawtooth").lpf(800).room(0.4).gain(0.5)';
    const expected = [
      "setcps(0.5)",
      'note("c3 e3 g3 c4")',
      '  .s("sawtooth")',
      "  .lpf(800)",
      "  .room(0.4)",
      "  .gain(0.5)",
    ].join("\n");
    const first = formatScore(input);
    assert.equal(first, expected);
    assert.equal(formatScore(first), expected);
  });

  test("formats labeled $: voices cleanly", () => {
    const input = '$: s("bd*4, ~ cp").bank("RolandTR808").gain(0.7).room(0.2)';
    const expected = [
      '$: s("bd*4, ~ cp")',
      '  .bank("RolandTR808")',
      "  .gain(0.7)",
      "  .room(0.2)",
    ].join("\n");
    assert.equal(formatScore(input), expected);
    assert.equal(formatScore(expected), expected);
  });

  test("expands multi-branch stack(...) and keeps short slider(...) inline", () => {
    const input =
      'stack(note("c3 e3").s("sawtooth").lpf(slider(900, 200, 4000, 10)), s("bd cp").gain(0.7))';
    const expected = [
      "stack(",
      '  note("c3 e3")',
      '    .s("sawtooth")',
      "    .lpf(slider(900, 200, 4000, 10)),",
      '  s("bd cp")',
      "    .gain(0.7)",
      ")",
    ].join("\n");
    const formatted = formatScore(input);
    assert.equal(formatted, expected);
    assert.equal(formatScore(formatted), expected);
  });

  test("preserves strings, mini-notation dots, decimals, Math.sin, arrow bodies, and comments", () => {
    const input = [
      "// keep .dots() and stack(a, b) untouched in comments",
      "const x = Math.sin(0.5) + 1.25",
      'note("c3.e3 g3:0.5").s("saw").gain(0.4) // inline .comment()',
      "all(x => x.room(0.4).delay(0.2))",
    ].join("\n");
    const formatted = formatScore(input);
    assert.equal(
      formatted,
      [
        "// keep .dots() and stack(a, b) untouched in comments",
        "const x = Math.sin(0.5) + 1.25",
        'note("c3.e3 g3:0.5")',
        '  .s("saw")',
        "  .gain(0.4) // inline .comment()",
        "all(x => x.room(0.4).delay(0.2))",
      ].join("\n"),
    );
    assert.equal(formatScore(formatted), formatted);
  });
});

describe("mobile default prefs", () => {
  test("defaults wordWrap, minimap, and vizBackdrop off on mobile and respects saved choices", () => {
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
      assert.equal(fresh.wordWrap, false);
      assert.equal(fresh.minimap, false);
      assert.equal(fresh.vizBackdrop, false);
      assert.equal(fresh.vizMode, "pianoroll");

      // Legacy saved prefs from before mobile defaults migration
      store.set(
        "rustel.prefs.v2",
        JSON.stringify({ wordWrap: true, minimap: true, vizBackdrop: true }),
      );
      const migrated = loadPrefs();
      assert.equal(migrated.wordWrap, false);
      assert.equal(migrated.minimap, false);
      assert.equal(migrated.vizBackdrop, false);

      // Explicit user toggle saved on mobile persists across reloads
      savePrefs({ ...migrated, wordWrap: true });
      const reloaded = loadPrefs();
      assert.equal(reloaded.wordWrap, true);
    } finally {
      (globalThis as unknown as { localStorage?: unknown }).localStorage = origLs;
      (globalThis as unknown as { matchMedia?: unknown }).matchMedia = origMm;
    }
  });
});
