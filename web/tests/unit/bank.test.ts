import assert from "node:assert/strict";
import { test } from "node:test";
import { computeCompletions } from "../../src/app/complete.ts";
import { lintScore } from "../../src/app/lint.ts";
import { SoundLibrary } from "../../src/app/sound-library.ts";

const library = new SoundLibrary([
  { name: "Kit_bd", kind: "sample", category: "drums", count: 1 },
  { name: "Big_Kit_bd", kind: "sample", category: "drums", count: 3 },
  { name: "Big_Kit_cp", kind: "sample", category: "drums", count: 1 },
  { name: "blue", kind: "synth", category: "synth", count: 1 },
  { name: "hh", kind: "sample", category: "drums", count: 3 },
  { name: "piano", kind: "sample", category: "piano", count: 1, pitched: true },
]);
const complete = {
  library,
  refs: [],
  refByName: new Map(),
  sounds: library.entries,
  banks: [...library.banks.values()],
  scales: [],
  chords: [],
};
const lint = {
  library,
  sounds: library.names,
  soundList: [...library.names],
  banks: new Set(library.banks.keys()),
  bankList: complete.banks,
  scales: new Set<string>(),
  scaleList: [],
  chords: new Set<string>(),
  chordList: [],
};

test("bank completion checks each sound and take, then previews the banked name", () => {
  const code = 's("bd:2 cp blue").gain(0.5).bank()';
  const result = computeCompletions(code, code.length - 1, complete, 14, true);
  assert.deepEqual(
    result?.items.map((item) => item.insert),
    ['"Big_Kit"'],
  );
  const sample = computeCompletions('s("c").bank("Big_Kit")', 4, complete)?.items[0];
  assert.equal(sample?.insert, "cp");
  assert.equal(sample?.preview?.kind === "sound" && sample.preview.sound.name, "Big_Kit_cp");
});

test("only the missing sound in the selected bank gets an error", () => {
  const score = 'stack(s("bd cp blue").bank("Kit"), s("cp").bank("big_kit"))';
  const errors = lintScore(score, lint).filter((d) => d.severity === "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].from, score.indexOf("cp"));
  assert.match(errors[0].message, /Kit.*cp/);
  assert.deepEqual(lintScore('s("bd").bank(machine)', lint), []);
  const wrapped = lintScore('s("bd:3").bank("Kit")', lint);
  assert.equal(wrapped[0].severity, "warning");
  assert.match(wrapped[0].message, /bd:0/);
});

const hints = (score: string) => lintScore(score, lint).map((d) => `${d.from} ${d.message}`);

test("a sample number that the sound does not have gets a hint", () => {
  assert.deepEqual(hints('s("hh:2 hh:5 piano:7 blue:3")'), [
    '8 hh:5 plays hh:2 ("hh" has 3 samples: hh:0 … hh:2)',
  ]);
  assert.deepEqual(hints('s("hh:1x")'), ['3 "1x" is not a sample number: hh:0, hh:1 …']);
});

test("sample hints round before wrapping and mark the whole number", () => {
  const score = 's("hh:3.8 hh:-1 hh:.5 hh:-.5 hh:2.0 hh:<0 1>")';
  const marks = lintScore(score, lint).map((d) => [
    score.slice(d.from, d.to),
    d.message.split(" (")[0],
  ]);
  assert.deepEqual(marks, [
    ["hh:3.8", "hh:3.8 plays hh:1"],
    ["hh:-1", "hh:-1 plays hh:2"],
    ["hh:.5", "hh:.5 plays hh:1"],
    ["hh:-.5", "hh:-.5 plays hh:0"],
  ]);
  assert.match(hints('s("bd:-1").bank("Big_Kit")')[0], /bd:-1 plays Big_Kit_bd:2/);
});

test("a later n replaces the sample number on its own chain", () => {
  assert.deepEqual(hints('s("hh:7").gain(1).n(0)'), []);
  assert.deepEqual(hints('s("bd:7").bank("Kit").n(0)'), []);
  assert.equal(hints('stack(s("hh:7"), s("hh").n(0))').length, 1);
});

test("the bank of one lane does not stop the check of the next lane", () => {
  assert.deepEqual(hints('$: s("hh").bank(machine)\n$: s("nosuch")'), [
    '31 unknown sound "nosuch"',
  ]);
});

test("a word that is no note or no LFO shape gets a hint", () => {
  assert.deepEqual(hints('note("c3 h3 [eb-1, -.5]@2 ~ - _ f#4? 3#")'), [
    '9 not a note: "h3"',
    '37 not a note: "3#"',
  ]);
  assert.deepEqual(hints('note("<a h>".pick(tunes)).lpshape("<tri 2>")'), []);
  assert.deepEqual(hints('s("hh").lpshape("sin")'), [
    '17 unknown lpshape "sin": use triangle, sine, ramp, saw, square or a number',
  ]);
  assert.deepEqual(hints('note("c3:0.5").wtshape("sine:square")'), [
    '24 unknown wtshape "sine:square": use triangle, sine, ramp, saw, square or a number',
  ]);
});

const scales = ["major", "minor", "dorian", "minor pentatonic", "messiaen's mode #6"];

test("the linter reads a scale name as the engine does", () => {
  const catalog = { ...lint, scales: new Set(scales), scaleList: scales };
  const report = (name: string) =>
    lintScore(`n("0").scale(${name})`, catalog).map((d) => d.message)[0];
  for (const name of [
    String.raw`'C:messiaen\'s:mode:#6'`,
    "'A minor'",
    "'Cb2 minor pentatonic'",
    '"C:major D:dorian"',
    '"<C:major D:minor:pentatonic>*2"',
    '"<C D>:major"',
  ]) {
    assert.equal(report(name), undefined, name);
  }
  assert.match(report("'A minorr'"), /"minorr".*"minor"/);
  assert.match(report('"<C:major D:minorr>"'), /"minorr".*"minor"/);
  assert.match(report('"A minor"'), /use "A:minor"/);
});

test("scale completion replaces the last name after its note", () => {
  const catalog = { ...complete, scales: scales.map((name) => ({ name, semis: [0] })) };
  const accept = (code: string) => {
    const caret = code.indexOf("|");
    const text = code.slice(0, caret) + code.slice(caret + 1);
    const result = computeCompletions(text, caret, catalog, 14, true);
    assert.ok(result, code);
    return text.slice(0, result.replaceFrom) + result.items[0].insert + text.slice(caret);
  };
  assert.equal(accept(`n("0").scale('A dor|')`), `n("0").scale('A dorian')`);
  assert.equal(accept('n("0").scale("C:major D:dor|")'), 'n("0").scale("C:major D:dorian")');
  assert.equal(
    accept(String.raw`n("0").scale('C:messiaen\'s:m|')`),
    String.raw`n("0").scale('C:messiaen\'s:mode:#6')`,
  );
});

test("completion lists each name of a register call", () => {
  const code = 'register(["fuzzOne", "fuzzTwo"], (pat) => pat)\nnote("c4").fuzz';
  const names = computeCompletions(code, code.length, complete)?.items.map((item) => item.label);
  assert.deepEqual(names, ["fuzzOne", "fuzzTwo"]);
});

test("the linter warns about Hydra pictures that the web app does not load", () => {
  const warnings = (score: string) =>
    lintScore(score, null).map((d) => `${d.severity} ${d.line}:${d.column} ${d.message}`);
  assert.deepEqual(
    warnings("await initHydra({ feedStrudel: 1 })\ns1.initVideo('a.webm')\nsrc(s0).out()"),
    [
      "warning 1:19 feedStrudel works only in native rustel: the web app has no terminal picture",
      "warning 2:4 initVideo works only in native rustel: the web app loads no video for Hydra",
    ],
  );
  assert.deepEqual(warnings("await initHydra({ feedStrudel: 0 })\n// s0.initImage('a.png')"), []);
});
