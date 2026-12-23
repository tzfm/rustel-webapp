import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { Launch, type Line } from "../../src/app/launch.ts";
import type { UserPrefs } from "../../src/app/share.ts";

interface FakeSpan {
  textContent: string;
  hidden: boolean;
}

const spans: FakeSpan[] = [];
globalThis.document = {
  createElement() {
    const span = { textContent: "", hidden: false, setAttribute() {}, append() {} };
    spans.push(span);
    return span;
  },
  getElementById: () => null,
} as unknown as Document;

/** A set at one cycle per second. The clock moves with the timers. */
function studio(launch: UserPrefs["launch"]) {
  spans.length = 0;
  const clock = { playing: true, cycle: 0.5 as number | null };
  const set = { active: { name: "intro" }, evaluations: 0 };
  const sent: (Line | undefined)[] = [];
  const texts: string[] = [];
  const held = new Launch({
    getPrefs: () => ({ launch }),
    getCps: () => 1,
    getTelemetry: () => clock,
    activeScene: () => set.active,
    evaluations: () => set.evaluations,
  });
  const [chip, name, count] = spans;
  return {
    clock,
    set,
    sent,
    texts,
    hold(name: string, stays = () => true) {
      const scene = set.active.name === name ? set.active : { name };
      held.hold(
        scene,
        "lpf(500)",
        (text, line) => {
          set.evaluations += 1;
          texts.push(text);
          sent.push(line);
        },
        stays,
      );
    },
    /** Moves a rail to 800. The move plays at once when it `evaluates`. */
    move(evaluates: boolean) {
      held.onMove((text) => text.replace("500", "800"), evaluates);
      if (evaluates) set.evaluations += 1;
    },
    /** Lets the set play for `secs`. */
    play(secs: number) {
      for (let ms = 0; ms < Math.round(secs * 1000); ms += 10) {
        if (clock.cycle !== null) clock.cycle += 0.01;
        mock.timers.tick(10);
      }
    },
    shown: () => (chip.hidden ? "" : `${name.textContent} ${count.textContent}`),
  };
}

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
});

test("an update goes to the engine just before the next line", async () => {
  const { sent, hold, play, shown } = studio(2);
  hold("intro");
  assert.equal(shown(), "» intro in 1.5");
  play(1);
  assert.equal(sent.length, 0);
  assert.equal(shown(), "» intro in 0.5");
  play(0.25);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.cycle, 2);
  assert.notEqual(shown(), "", "the countdown ends before the line");
  play(0.3);
  await sent[0]?.reached;
  assert.equal(shown(), "");
});

test("an update too close to a line waits for the one after it", () => {
  const { clock, sent, hold, play } = studio(1);
  clock.cycle = 0.8;
  hold("intro");
  play(0.5);
  assert.equal(sent.length, 0);
  play(0.5);
  assert.equal(sent[0]?.cycle, 2);
});

test("an update goes out at once when no line holds it", () => {
  const off = studio(0);
  off.hold("intro");
  assert.deepEqual(off.sent, [undefined]);
  const stopped = studio(1);
  stopped.clock.cycle = null;
  stopped.hold("intro");
  assert.deepEqual(stopped.sent, [undefined]);
  const unknown = studio("4" as unknown as 4);
  unknown.hold("intro");
  assert.deepEqual(unknown.sent, [undefined]);
});

test("the moves of a rail go into the update that waits", () => {
  const { sent, texts, set, hold, move, play } = studio(1);
  hold("intro");
  move(true);
  play(0.5);
  assert.deepEqual(texts, ["lpf(800)"]);

  hold("intro");
  move(false);
  play(1);
  assert.deepEqual(texts, ["lpf(800)", "lpf(800)"]);

  hold("drop");
  move(true);
  play(1);
  assert.deepEqual(texts.slice(2), ["lpf(500)"], "a rail moves the score in the editor only");

  hold("intro");
  set.evaluations += 1;
  move(true);
  play(1);
  assert.equal(sent.length, 3, "a rail does not bring back an update that is gone");
});

test("a newer update, a stop and a restart change what waits", () => {
  const { clock, set, sent, hold, play, shown } = studio(4);
  let stays = true;
  hold("intro", () => stays);
  hold("drop");
  assert.equal(shown(), "» drop in 3.5");
  play(3.4);
  assert.equal(sent.length, 1);

  hold("intro", () => stays);
  stays = false;
  play(0.1);
  assert.equal(shown(), "");

  hold("intro");
  set.evaluations += 1;
  play(0.1);
  assert.equal(shown(), "");

  hold("intro");
  clock.cycle = 0;
  play(0.1);
  assert.equal(shown(), "» intro in 3.9");
  clock.playing = false;
  play(5);
  assert.equal(shown(), "");
  assert.equal(sent.length, 1);
});
