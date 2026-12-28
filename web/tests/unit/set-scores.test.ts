import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { answers } from "../../src/app/set-panel.ts";
import {
  closedScores,
  dropClosed,
  freeName,
  keepClosed,
  keepForSet,
  linkName,
  nameRefusal,
  setScores,
} from "../../src/app/set-scores.ts";
import type { SceneItem } from "../../src/app/share.ts";

const KEY = "rustel.closed.v1";
const store = new Map<string, string>();
let room = Number.POSITIVE_INFINITY;
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > room) throw new Error("no room");
      store.set(key, value);
    },
  },
});
beforeEach(() => {
  room = Number.POSITIVE_INFINITY;
  store.clear();
});

const scene = (id: number, name: string, text: string, more = {}): SceneItem => {
  return { id, name, text, savedText: text, ...more };
};
const names = () => closedScores().map(({ name }) => name);

test("a closed score stays until it is deleted, each one once", () => {
  const night = scene(1, "night", "s('bd')", { lang: "mondo", rewind: true, savedAt: 5 });
  assert.equal(keepClosed([night, scene(2, "night", "s('bd')"), night]), true);
  assert.deepEqual(closedScores(), [
    { name: "night", text: "s('bd')", lang: "mondo", savedAt: 5 },
    { name: "night", text: "s('bd')" },
  ]);
  dropClosed(night);
  assert.deepEqual(closedScores(), [{ name: "night", text: "s('bd')" }]);
});

test("a scene has a name of its own, which a file can have too", () => {
  const others = [scene(1, "Night Drive", "")];
  for (const name of ["night", "Night-Drive_2", "ナイト 2", "हिंदी", "a".repeat(40)]) {
    assert.equal(nameRefusal(name, others), "", name);
  }
  for (const name of ["Night Drive", "night drive"]) {
    assert.equal(nameRefusal(name, others), `"${name}" is already in use`);
  }
  for (const name of ["", "../../bad/name:test*", "a.b", "tab\tname", "a".repeat(41)]) {
    assert.match(nameRefusal(name, others), /is not a scene name - use up to 40 letters/, name);
  }
});

test("a score that comes into the set gets the next free name", () => {
  const others = ["Demo", "demo 2", "x 9", "a".repeat(40), "7", "y 9999999"].map((name, at) =>
    scene(at, name, ""),
  );
  for (const [name, free] of [
    ["scene 1", "scene 1"],
    ["demo", "demo 3"],
    ["demo 2", "demo 3"],
    ["x 9", "x 10"],
    ["a".repeat(40), `${"a".repeat(38)} 2`],
    ["7", "7 2"],
    ["y 9999999", "y 9999999 2"],
  ]) {
    assert.equal(freeName(name, others), free);
  }
});

test("the score of a link takes no name of another score, but the one of its closed twin", () => {
  keepClosed([scene(1, "night", "// @title night")]);
  assert.equal(linkName("// @title night", undefined, "shared", []), "night");
  assert.equal(linkName("// @title night\n", undefined, "shared", []), "night 2");
  assert.equal(linkName("s", undefined, "shared", [scene(2, "shared", "")]), "shared 2");
});

test("without room the closed scores stay as they are", () => {
  keepClosed([scene(1, "one", "1")]);
  room = 60;
  assert.equal(keepClosed([scene(2, "two", "2".repeat(60))]), false);
  assert.deepEqual(names(), ["one"]);
});

test("another window changes the closed scores, and bad data is no score", () => {
  assert.deepEqual(names(), []);
  store.set(KEY, '[{"name":"a","text":"1","lang":"cobol","savedAt":"x"},{"name":2},null]');
  assert.deepEqual(closedScores(), [{ name: "a", text: "1" }]);
  store.set(KEY, "{");
  assert.deepEqual(names(), []);
});

test("another set keeps the scores that it replaces", () => {
  keepClosed([scene(9, "old", "o")]);
  const last = [scene(1, "one", "1"), scene(2, "empty", " \n"), scene(3, "both", "b")];
  const inFile = [{ name: "file", text: "f\r\ng", lang: "scd" }, { name: "both", text: "b" }, "x"];
  assert.equal(keepForSet(last, [scene(1, "both", "b")], inFile), true);
  assert.deepEqual(names(), ["old", "one", "file"]);
  assert.deepEqual(closedScores().at(-1), { name: "file", text: "f\ng", lang: "scd" });
});

test("the set lists its scores by name, then by language", () => {
  keepClosed([scene(9, "Beat", "-- @by me\nd1", { lang: "tidal" })]);
  const open = [
    scene(4, "zebra", "z"),
    scene(7, "beat", "/* @by me\n @genre dub */", { savedText: "" }),
  ];
  const rows = setScores(open, 7).map(({ name, strip, current, unsaved, fields }) => [
    `${strip} ${name}${current ? " on screen" : ""}${unsaved ? " unsaved" : ""}`,
    ...fields.map((field) => field.join(" ")),
  ]);
  assert.deepEqual(rows, [
    ["2 beat on screen unsaved", "by me", "genre dub"],
    ["0 Beat", "by me"],
    ["1 zebra"],
  ]);
});

test("a filter finds what the lists of the terminal Studio find", () => {
  const hits = [
    ["chr", "chord"],
    ["smtms", "sometimes"],
    ["sine", "z_sine"],
    ["pent", "major:pentatonic"],
    ["attack", "lpAttack"],
    ["mi", "mine"],
    ["someto", "sometimesBy"],
    ["lpff", "lpf"],
    ["gian", "gain"],
    ["supersw", "supersaw"],
    ["doriam", "dorian"],
    ["NIGHT", "late night"],
    ["ght", "night"],
    ["9", "drum909"],
  ];
  const misses = [
    ["chr", "channels"],
    ["mi", "gm_piano"],
    ["b".repeat(50), "dorian"],
    ["gh", "night"],
  ];
  assert.deepEqual(
    hits.filter(([query, name]) => !answers(query, name)),
    [],
  );
  assert.deepEqual(
    misses.filter(([query, name]) => answers(query, name)),
    [],
  );
});
