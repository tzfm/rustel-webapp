import assert from "node:assert/strict";
import test from "node:test";
import type { RefItem } from "../../src/app/browser.ts";
import { computeCompletions } from "../../src/app/complete.ts";
import { isHidden, matchesTag, readSearch } from "../../src/app/reference-kinds.ts";
import { scoreNames } from "../../src/app/score-names.ts";

const REFS: RefItem[] = [
  { name: "fmattack", summary: "Attack", tags: ["fm"] },
  { name: "fmi", summary: "FM amount", tags: ["fm"] },
  { name: "fmi12", summary: "Operator 1 into 2", tags: ["fm", "fm_matrix"] },
  { name: "fmi2", summary: "FM amount of operator 2", tags: ["fm"] },
  { name: "osc", summary: "Oscillator", tags: ["hydra"] },
  { name: "pianoroll", summary: "Draws notes", tags: ["visualization"] },
];

test("a tag: word lists the entries of a tag, hidden or not", () => {
  const find = (search: string, hidden: string[] = []) => {
    const { tag, text } = readSearch(search);
    const isFound = (ref: RefItem) =>
      ref.name.includes(text) && matchesTag(ref, tag) && !isHidden(ref, hidden, tag);
    return REFS.filter(isFound).map(({ name }) => name);
  };
  assert.deepEqual(find("tag:fm_matrix"), ["fmi12"]);
  assert.deepEqual(find("tag:vis piano"), ["pianoroll"]);
  assert.deepEqual(find("fmi tag:fm"), ["fmi", "fmi12", "fmi2"]);
  assert.deepEqual(find("fmi", ["fm_matrix"]), ["fmi", "fmi2"]);
  assert.deepEqual(find("tag:fm_matrix", ["fm_matrix"]), ["fmi12"]);
  // The tag names another kind, so the hidden one stays out.
  assert.deepEqual(find("tag:vis", ["hydra"]), ["pianoroll"]);
});

test("the suggestions leave out the hidden kinds, and put numbered operators last", () => {
  const suggest = (text: string, hidden: string[] = []) =>
    computeCompletions(text, text.length, {
      refs: REFS,
      ...scoreNames(REFS),
      hiddenKinds: () => hidden,
      sounds: [],
      banks: [],
      scales: [],
      chords: [],
    })?.items.map(({ label }) => label);
  assert.deepEqual(suggest("x.fm"), ["fmi", "fmattack", "fmi2", "fmi12"]);
  assert.deepEqual(suggest("x.fm", ["fm_matrix"]), ["fmi", "fmattack", "fmi2"]);
  assert.deepEqual(suggest("await initHydra()\nos"), ["osc"]);
  assert.equal(suggest("await initHydra()\nos", ["hydra"]), undefined);
});
