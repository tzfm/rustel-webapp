import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  composeExamplePreview,
  hasLabelStatement,
  insertExampleIntoScore,
  lanedExample,
  playableStatementStart,
  stackedExample,
  stripTempoLines,
} from "../../src/app/example-helpers.ts";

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
});
