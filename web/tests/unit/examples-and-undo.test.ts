import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveHoverTarget } from "../../src/app/complete.ts";
import {
  composeExamplePreview,
  computePreviewProgress,
  hasLabelStatement,
  insertExampleIntoScore,
  lanedExample,
  playableStatementStart,
  stackedExample,
  stripTempoLines,
  tokenizeExampleCode,
} from "../../src/app/example-helpers.ts";
import {
  convertRawLintDiags,
  type LintDiagnostic,
  paintDiagnosticSquiggles,
} from "../../src/app/lint.ts";
import { wrapScoreLanguage } from "../../src/app/share.ts";
import { lintAndSyncChip } from "../../src/app/studio-tools.ts";

/** The height of each wavy line that the diagnostics draw under a text. */
function underlines(src: string, diags: readonly LintDiagnostic[]): number[] {
  const heights: number[] = [];
  const lines = src.split("\n");
  const starts = lines.map((_, at) => lines.slice(0, at).join("\n").length + Math.min(at, 1));
  const ctx = {
    save() {},
    restore() {},
    beginPath() {},
    stroke() {},
    moveTo(_x: number, y: number) {
      heights.push(y);
    },
    lineTo() {},
    lineWidth: 1,
    strokeStyle: "",
  } as unknown as CanvasRenderingContext2D;
  paintDiagnosticSquiggles(
    {
      ctx,
      width: 400,
      height: 200,
      gutterW: 20,
      ox: 20,
      oy: 0,
      padX: 8,
      padY: 6,
      charW: 8,
      lineH: 20,
      lineCount: lines.length,
      lineStart: (ln) => starts[ln],
      lineText: (ln) => lines[ln],
      lineForOffset: (off) => starts.findLastIndex((start) => off >= start),
      visualCol: (_ln, col) => col,
    },
    diags,
  );
  return heights;
}

describe("Rustel Studio example preview & non-destructive insert helpers", () => {
  it("layers example preview on top of a bare playing score without changing tempo", () => {
    const score = 'setcps(0.55)\nnote("c3 e3 g3 c4").s("sawtooth")';
    const example = 'setcps(0.7)\n$: s("bd*4, hh*8").bank("RolandTR909")';
    const out = composeExamplePreview(score, example);
    assert.equal(
      out,
      'setcps(0.55)\nscore: note("c3 e3 g3 c4").s("sawtooth")\n// preview\n$: s("bd*4, hh*8").bank("RolandTR909")',
    );
  });

  it("layers bare example on top of an already-labelled playing score", () => {
    const score = 'setcps(0.5)\n$: note("c3 e3").s("piano")\n$: s("hh*4")';
    const example = 'setcps(0.35)\nchord("<Cm9 Fm9>").voicing().s("supersaw")';
    const out = composeExamplePreview(score, example);
    assert.ok(
      out.startsWith('setcps(0.5)\n$: note("c3 e3").s("piano")\n$: s("hh*4")\n// preview\n'),
    );
    assert.ok(out.includes('$: chord("<Cm9 Fm9>").voicing().s("supersaw")'));
    assert.ok(!out.includes("setcps(0.35)"));
  });

  it("previews standalone when stopped, keeping example tempo or bpm hint", () => {
    const withTempo = 'setcps(0.6)\n$: s("bd*4")';
    assert.equal(composeExamplePreview(null, withTempo), withTempo);
    const withBpm = '$: s("bd*4, hh*8")';
    assert.equal(composeExamplePreview(null, withBpm, 140), 'setcps(0.5833)\n$: s("bd*4, hh*8")');
    const withComment = '// 120 bpm, house\n$: s("bd*4")';
    assert.equal(
      composeExamplePreview(null, withComment),
      'setcps(0.5000)\n// 120 bpm, house\n$: s("bd*4")',
    );
  });

  it("inserts an example non-destructively into a bare score and labels the existing line", () => {
    const score = 'setcps(0.5)\nnote("c3 e3 g3 c4").s("sawtooth")';
    const example = 'setcps(0.6)\n$: s("bd*4").bank("RolandTR909")';
    const res = insertExampleIntoScore(score, score.indexOf("e3"), example, { asStack: false });
    assert.equal(
      res.nextText,
      'setcps(0.5)\n$: note("c3 e3 g3 c4").s("sawtooth")\n$: s("bd*4").bank("RolandTR909")',
    );
    // Applying minimal diff [from, to) + insert reproduces exact nextText for 1-step Undo
    assert.equal(score.slice(0, res.from) + res.insert + score.slice(res.to), res.nextText);
  });

  it("never splits a multi-line chained expression when caret is on an earlier line", () => {
    const score = 'setcps(0.5)\n$: note("c3 e3")\n  .s("sawtooth")\n  .lpf(900)';
    const res = insertExampleIntoScore(score, score.indexOf("c3"), '$: s("bd*4")');
    assert.equal(
      res.nextText,
      'setcps(0.5)\n$: note("c3 e3")\n  .s("sawtooth")\n  .lpf(900)\n$: s("bd*4")',
    );
  });

  it("folds multi-lane examples into stack() and expands stack() into lanes cleanly", () => {
    const lanes = '$: s("bd*4")\n$: s("hh*8")';
    const folded = stackedExample(lanes);
    assert.equal(folded, '$: stack(\n  s("bd*4"),\n  s("hh*8")\n)');
    assert.equal(lanedExample(folded), lanes);

    const chainedStack = '$: stack(s("bd*4"), s("hh*8")).bank("RolandTR909")';
    assert.equal(
      lanedExample(chainedStack),
      '$: s("bd*4").bank("RolandTR909")\n$: s("hh*8").bank("RolandTR909")',
    );
  });

  it("inserts into an empty score keeping tempo and handles label/statement detection", () => {
    const res = insertExampleIntoScore("", 0, 'setcps(0.55)\n$: s("bd*4")');
    assert.equal(res.nextText, 'setcps(0.55)\n$: s("bd*4")');
    assert.equal(hasLabelStatement('s("bd:4")'), false);
    assert.equal(hasLabelStatement('$: s("bd:4")'), true);
    const sample = 'setcps(0.5)\n// hi\nconst x = 1\nnote("c3")';
    assert.equal(playableStatementStart(sample), sample.indexOf('note("c3")'));
    assert.equal(stripTempoLines('setcps(0.5)\nsetcpm(120)\n$: s("bd")'), '$: s("bd")');
  });

  it("tokenizes example code with JS and mini-notation syntax classes", () => {
    const code = '// beat\n$: s("bd*4, [~ cp]*2").bank("RolandTR909").gain(0.8)';
    const spans = tokenizeExampleCode(code);
    assert.equal(spans.map((s) => s.text).join(""), code);
    assert.ok(spans.some((s) => s.kind === "comment" && s.text === "// beat"));
    assert.ok(spans.some((s) => s.kind === "keyword" && s.text === "$"));
    assert.ok(spans.some((s) => s.kind === "function" && s.text === "s"));
    assert.ok(spans.some((s) => s.kind === "name" && s.text === "bd"));
    assert.ok(spans.some((s) => s.kind === "structure" && s.text.includes("*")));
    assert.ok(spans.some((s) => s.kind === "string" && s.text === '"RolandTR909"'));
    assert.ok(spans.some((s) => s.kind === "number" && s.text === "0.8"));
  });

  it("shows playback as soon as the preview takes over, even mid-cycle", () => {
    const base = {
      kind: "music" as const,
      layered: true,
      audio: "running",
      playing: true,
      generation: 5,
      previewGeneration: 7,
      frame: 84_992,
      takeoverFrame: 96_896,
      ready: false,
      cycle: 1.25,
      loadingSamples: [] as string[],
      loadedCount: 0,
      failedCount: 0,
    };
    const loading = computePreviewProgress(base);
    assert.equal(loading.phase, "loading");
    assert.equal(loading.fraction, -1);

    const samples = computePreviewProgress({
      ...base,
      loadingSamples: ["RolandTR909_hh:0", "RolandTR909_cp:0"],
      loadedCount: 1,
    });
    assert.equal(samples.phase, "samples");
    assert.ok(samples.label.includes("1/3"));
    assert.ok(samples.fraction > 0.2 && samples.fraction < 0.5);

    const queued = computePreviewProgress({ ...base, ready: true, generation: 6 });
    assert.equal(queued.phase, "queued");
    assert.equal(queued.beatPos, -1);
    assert.equal(computePreviewProgress({ ...base, generation: 6 }).phase, "loading");
    assert.equal(computePreviewProgress({ ...base, ready: true, generation: 7 }).phase, "queued");

    const playing = computePreviewProgress({
      ...base,
      generation: 7,
      frame: base.takeoverFrame,
      ready: true,
      loadingSamples: ["RolandTR909_cp:0"],
    });
    assert.equal(playing.phase, "playing");
    assert.equal(playing.btnText, "■ stop");
    assert.ok(Math.abs(playing.beatPos - 0.25) < 1e-6);
    const failed = computePreviewProgress({
      ...base,
      generation: 7,
      frame: base.takeoverFrame,
      failedCount: 2,
    });
    assert.match(failed.label, /2 samples failed/);

    const locked = computePreviewProgress({ ...base, audio: "suspended" });
    assert.equal(locked.phase, "audio-locked");
  });

  it("wraps whole-score languages (strudel, mondo, tidal) matching Rustel Language::as_strudel", () => {
    assert.equal(wrapScoreLanguage('s("bd")', "strudel"), 's("bd")');
    assert.equal(wrapScoreLanguage('d1 $ s "bd*4"', "tidal"), 'tidal`\nd1 $ s "bd*4"\n`');
    assert.equal(wrapScoreLanguage("s [bd sd]", "mondo"), "mondo`\ns [bd sd]\n`");
    assert.equal(wrapScoreLanguage(`a \`b\` \${c}`, "mondo"), "mondo`\na \\`b\\` \\$" + "{c}\n`");
  });

  it("converts Wasm lint UTF-8 byte ranges to UTF-16 diagnostics and paints multi-line squiggles", () => {
    const src = 'setcps(0.5)\n$: note("c3 é").s("sawtooth")';
    const utf8Len = new TextEncoder().encode(src).length;
    const diags = convertRawLintDiags(src, [
      { m: "tidal: unexpected character ':'", o: 0, e: utf8Len },
    ]);
    assert.equal(diags.length, 1);
    assert.equal(diags[0].line, 1);
    assert.equal(diags[0].column, 1);
    assert.equal(diags[0].from, 0);
    assert.equal(diags[0].to, src.length);

    const heights = underlines(src, diags);
    assert.equal(heights.length, 2, "expected wavy underline on both lines of multi-line error");
    assert.ok(heights[1] > heights[0], "second line underline is below first line");
  });

  it("marks an engine error only when the engine knows its place", () => {
    const src = '// a comment\n$: note("c3").control(74, 0.4)';
    const lint = (place: { line: number; column: number } | null) =>
      lintAndSyncChip(src, null, "control expects an array", place, {} as HTMLElement).diags;
    const hover = (diags: LintDiagnostic[]) => resolveHoverTarget(src, 0, 0, 0, 0, diags, null).tip;

    assert.equal(underlines(src, lint({ line: 1, column: 1 })).length, 1);
    assert.equal(hover(lint({ line: 1, column: 1 }))?.message, "control expects an array");

    assert.deepEqual(
      lint(null).map((d) => d.message),
      ["control expects an array"],
    );
    assert.deepEqual(underlines(src, lint(null)), []);
    assert.equal(hover(lint(null)), null);
  });
});
