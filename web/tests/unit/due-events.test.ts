import assert from "node:assert/strict";
import { test } from "node:test";

import { DueEvents } from "../../src/app/due-events.ts";
import type { TraceEvent } from "../../src/protocol.ts";
import { noteOut } from "./midi-fixture.ts";

const RATE = 48_000;
/** A MIDI note, 0.2 s long. The start is in seconds. */
const note = (at: number, key: number, g = 1, port = "0"): TraceEvent => ({
  f: at * RATE,
  d: 0.2 * RATE,
  g,
  m: noteOut(port, key),
});

/** A queue on a clock that starts at zero, and what comes out of it. */
function queue(hidden = false, offsets: Record<string, number> = {}) {
  const page = { hidden, midi: [] as string[], starts: [] as string[] };
  const due = new DueEvents({
    hidden: () => page.hidden,
    offset: (port) => offsets[port] ?? 0,
    onMidi: (events, frame) => {
      for (const { f, m } of events)
        page.midi.push(`${m?.b[0][2] ?? "start"} in ${(f - frame) / RATE}`);
    },
    onStart: ({ log, ln }) => page.starts.push(log ?? `lane ${ln}`),
  });
  const at = (seconds: number): void =>
    due.sync({ frame: seconds * RATE, sampleRate: RATE }, seconds * 1000);
  at(0);
  return { due, page, at };
}

test("a note goes to the port shortly before it sounds", () => {
  const { due, page, at } = queue();
  due.push([note(0.125, 48), note(1, 50)], 0);
  assert.deepEqual(page.midi, ["48 in 0.125"]);
  at(0.75);
  assert.deepEqual(page.midi, ["48 in 0.125"]);
  at(0.875);
  assert.deepEqual(page.midi, ["48 in 0.125", "50 in 0.125"]);
});

test("each note goes out at the offset of its own port, and the last one tells when all are out", () => {
  const { due, page, at } = queue(false, { early: -0.5, late: 0.25 });
  due.push([note(0.625, 48, 1, "early"), note(0.625, 50), note(0.625, 52, 1, "late")], 0);
  assert.deepEqual(page.midi, ["48 in 0.625"]);
  assert.equal(due.inPort(0), 0.125);
  at(0.5);
  assert.deepEqual(page.midi.splice(1), ["50 in 0.125"]);
  at(0.75);
  assert.deepEqual(page.midi.splice(1), ["52 in -0.125"]);
  assert.equal(due.inPort(750), 0.125);
  assert.equal(due.inPort(1000), 0);
});

test("an update takes back the notes it replaces, and a stop takes back all", () => {
  const { due, page, at } = queue();
  due.push([note(0.5, 48), note(1, 48)], 0);
  due.replace(2, 0.75 * RATE);
  due.push([note(1, 60, 2), note(1.5, 60, 2)], 0);
  at(1);
  assert.deepEqual(page.midi, ["48 in -0.5", "60 in 0"]);
  due.clear();
  at(2);
  assert.equal(page.midi.length, 2);
});

test("a message that went out before the update does not go out again", () => {
  const { due, page, at } = queue();
  const start = (g: number) =>
    ({ ...note(0.125, 0, g), m: { p: "0", b: [[0, 0xfa]] } }) as TraceEvent;
  due.push([note(0.125, 48), note(0.125, 52), start(1)], 0);
  due.replace(2, 0.0625 * RATE);
  due.push([note(0.125, 48, 2), start(2), note(0.125, 60, 2), note(0.625, 48, 2)], 0);
  at(0.5);
  const both = ["48 in 0.125", "52 in 0.125", "start in 0.125"];
  assert.deepEqual(page.midi, [...both, "60 in 0.125", "48 in 0.125"]);
});

test("a hidden page sends all its notes, at the right time", () => {
  const { due, page } = queue(true);
  due.push([note(2, 48)], 500);
  assert.deepEqual(page.midi, ["48 in 1.5"]);
  page.hidden = false;
  due.push([note(3, 50)], 500);
  page.hidden = true;
  due.flush(1000);
  assert.deepEqual(page.midi, ["48 in 1.5", "50 in 2"]);
});

test("the line and the lane of a note wait for it, and other lines do not", () => {
  const { due, page, at } = queue();
  const { m, ...sound } = note(1, 48);
  due.push(
    [
      { ...sound, log: "hap", ln: 2 },
      { ...sound, ln: 1 },
      { f: 9e6, d: 0, g: 1, log: "now" },
    ],
    0,
  );
  assert.deepEqual(page.starts, ["now"]);
  at(0.9);
  assert.deepEqual(page.starts, ["now"]);
  at(1);
  assert.deepEqual(page.starts, ["now", "hap", "lane 1"]);
});

test("a new engine takes nothing over from the last one", () => {
  const { due, page, at } = queue();
  at(5);
  due.push([note(6, 48)], 5000);
  at(0);
  at(7);
  assert.deepEqual(page.midi, []);
});
