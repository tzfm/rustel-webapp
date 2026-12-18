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
