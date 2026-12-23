import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatScore, formatSelection } from "../../src/app/format.ts";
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

  test("keeps group effects with their stack and preserves space for the next voice", () => {
    const input =
      'stack(\nstack(s("bd"), s("hh")).orbit(2),\ns("sd").gain(0.5),\n)\n  .orbit(3).room(0.2)\n\n';
    const expected = [
      "stack(",
      '  stack(s("bd"), s("hh")).orbit(2),',
      '  s("sd")',
      "    .gain(0.5),",
      ").orbit(3)",
      ".room(0.2)",
      "",
      "",
    ].join("\n");
    assert.equal(formatScore(input), expected);
    assert.equal(formatScore(expected), expected);
  });

  test("keeps separators outside comments and leaves embedded scores intact", () => {
    const input = [
      "stack(",
      '  s("bd") // kick',
      '  , s("hh")',
      ").orbit(3)",
      "scd`",
      "a = 1; b = 2;",
      "`",
    ].join("\n");
    assert.equal(formatScore(input), input);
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

  test("splits semicolons, normalizes lane labels, comma spacing, and stray top-level indentation", () => {
    const input =
      '   setcps(0.5); $drums:s("bd sd").gain(0.7,0.8)\n    osc(10,0.1,0.8).kaleid(4).out()';
    const expected = [
      "setcps(0.5)",
      '$drums: s("bd sd")',
      "  .gain(0.7, 0.8)",
      "osc(10, 0.1, 0.8)",
      "  .kaleid(4)",
      "  .out()",
    ].join("\n");
    const out = formatScore(input);
    assert.equal(out, expected);
    assert.equal(formatScore(out), expected);
  });
});

describe("formatSelection", () => {
  test("formats the statements that the selection touches, and leaves each other character", () => {
    const drums = '$: s( "bd*4" ).gain(0.8 ,0.2).lpf(1200)  // low';
    const stack = '$: stack(\n  s("hh*8").gain(0.4),note("c4").room(0.5),\n)';
    const lead = '$lead: note("e4").s("sine").pan(0.2)';
    const score = `// kit\n${drums}\n\n${stack}\n  setcps(0.5); const x = 1;${lead}`;
    const tidyStack = '$: stack(\n  s("hh*8")\n    .gain(0.4),\n  note("c4")\n    .room(0.5),\n)';
    for (const [selected, statement, formatted] of [
      ["bd*4", drums, '$: s( "bd*4" )\n  .gain(0.8, 0.2)\n  .lpf(1200)  // low'],
      ["room", stack, tidyStack],
      // A selection of whole lines ends where the next line starts.
      ["\n)\n", stack, tidyStack],
      ["sine", lead, '$lead: note("e4")\n  .s("sine")\n  .pan(0.2)'],
      ["kit", "", ""],
      ["\n\n", "", ""],
    ]) {
      const from = score.indexOf(selected);
      assert.equal(
        formatSelection(score, from, from + selected.length),
        score.replace(statement, formatted),
      );
    }
  });
});

describe("mobile default prefs", () => {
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
});
