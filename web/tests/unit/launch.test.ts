import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { Launch, type Turn } from "../../src/app/launch.ts";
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
function studio(launch: UserPrefs["launch"], loadMode: UserPrefs["loadMode"] = "async") {
  spans.length = 0;
  const intro = { id: 1, name: "intro" };
  const clock = { playing: true, cycle: 0.5 as number | null };
  const set = { active: intro, scenes: [intro, { id: 2, name: "drop" }], evaluations: 0 };
  const sent: Turn[] = [];
  const texts: string[] = [];
  const actions: string[] = [];
  const prefs = { launch, loadMode };
  let refusal: Error | undefined;
  const held = new Launch(
    {
      getPrefs: () => prefs,
      getCps: () => 1,
      getTelemetry: () => clock,
      isPlaying: () => clock.playing,
      activeScene: () => set.active,
      hasScene: (scene) => set.scenes.some((it) => it === scene),
      evaluations: () => set.evaluations,
      onAction: (action) => actions.push(action),
    },
    () => {},
  );
  const [chip, name, count] = spans;
  const send = async (text: string, turn: Turn = {}) => {
    if (turn.sounds !== "load") set.evaluations += 1;
    texts.push(text);
    sent.push(turn);
    if (refusal) throw refusal;
  };
  const scene = (name: string) => set.scenes.find((it) => it.name === name) ?? { id: 9, name };
  return {
    clock,
    set,
    prefs,
    sent,
    texts,
    actions,
    held,
    hold: (name: string) => held.hold(scene(name), "lpf(500)", send),
    keep: (name: string) => held.keep(scene(name), "lpf(500)", send),
    refuse(message: string) {
      refusal = new Error(message);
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
  assert.equal(sent[0].line, 2);
  assert.notEqual(shown(), "", "the countdown ends before the line");
  play(0.3);
  await sent[0].reached;
  assert.equal(shown(), "");
});

test("an update too close to a line waits for the one after it", () => {
  const { clock, sent, hold, play } = studio(1);
  clock.cycle = 0.8;
  hold("intro");
  play(0.5);
  assert.equal(sent.length, 0);
  play(0.5);
  assert.equal(sent[0]?.line, 2);
});

test("an update goes out at once when no line holds it", () => {
  const off = studio(0);
  off.hold("intro");
  assert.deepEqual(off.sent, [{}]);
  const stopped = studio(1);
  stopped.clock.cycle = null;
  stopped.hold("intro");
  assert.deepEqual(stopped.sent, [{}]);
  const unknown = studio("4" as unknown as 4);
  unknown.hold("intro");
  assert.deepEqual(unknown.sent, [{}]);
});

test("an update loads its sounds first and lets lines pass until they are here", async () => {
  const { held, sent, hold, play, shown } = studio(1, "wait");
  await hold("intro");
  assert.deepEqual(sent, [{ sounds: "load" }]);
  assert.equal(held.loads, true);
  play(1);
  assert.equal(sent.length, 1);
  assert.equal(shown(), "» intro in 0.5");
  held.arrived();
  assert.equal(held.loads, false);
  play(0.5);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].sounds, "came");
  assert.equal(sent[1].line, 2);
});

test("an update that the engine refuses does not wait", async () => {
  const { sent, hold, play, refuse, shown } = studio(1, "wait");
  refuse("no");
  await assert.rejects(hold("intro") ?? Promise.resolve(), /no/);
  assert.equal(shown(), "");
  play(2);
  assert.equal(sent.length, 1);
});

test("a score without a line plays as soon as its sounds are here", () => {
  const start = studio(4, "wait");
  start.clock.playing = false;
  start.clock.cycle = null;
  start.keep("intro");
  assert.equal(start.shown(), "", "no line, no countdown");
  start.play(3);
  assert.equal(start.sent.length, 0);
  start.held.arrived();
  assert.deepEqual(start.sent, [{ sounds: "came" }]);

  // The user can end the wait in the settings.
  const { sent, prefs, keep, play } = studio(0, "wait");
  keep("intro");
  prefs.loadMode = "async";
  play(0.1);
  assert.deepEqual(sent, [{ sounds: "came" }]);
});

test("a start whose scene is gone stops", () => {
  const { clock, set, sent, actions, held, keep, play } = studio(0, "wait");
  clock.playing = false;
  keep("intro");
  set.scenes = [];
  play(0.1);
  held.arrived();
  assert.equal(sent.length, 0);
  assert.deepEqual(actions, ["transport:stop"]);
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
  const { clock, set, sent, actions, hold, play, shown } = studio(4);
  hold("intro");
  hold("drop");
  assert.equal(shown(), "» drop in 3.5");
  play(3.4);
  assert.equal(sent.length, 1);

  hold("drop");
  set.scenes = set.scenes.filter(({ name }) => name !== "drop");
  play(0.1);
  assert.equal(shown(), "");
  assert.deepEqual(actions, [], "the score that plays goes on");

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
