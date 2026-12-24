import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { Launch, type Turn } from "../../src/app/launch.ts";
import type { Prebakes } from "../../src/app/prebakes.ts";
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

/** A set at one cycle per second. The clock moves with the timers. `sent` holds what goes out to
 * play, and `loads` what the engine reads before that. */
function studio(launch: UserPrefs["launch"], loadMode: UserPrefs["loadMode"] = "async") {
  spans.length = 0;
  const make = (id: number, name: string) => ({ id, name, text: "", savedText: "" });
  const intro = make(1, "intro");
  const clock = { playing: true, cycle: 0.5 as number | null };
  const set = { active: intro, scenes: [intro, make(2, "drop")], evaluations: 0, playing: true };
  const playing = { name: "intro", text: "s('bd')" };
  const sent: Turn[] = [];
  const loads: Turn[] = [];
  const texts: string[] = [];
  const actions: string[] = [];
  const marked: string[] = [];
  const prefs = { launch, loadMode };
  let refusal: string | undefined;
  const held = new Launch(
    {
      getPrefs: () => prefs,
      getCps: () => 1,
      getTelemetry: () => clock,
      isPlaying: () => set.playing && clock.playing,
      activeScene: () => set.active,
      hasScene: (scene) => set.scenes.some((it) => it === scene),
      evaluations: () => set.evaluations,
      getPlaying: () => playing,
      playingScore: () => undefined,
      onEvaluate: async () => {},
      show: () => {},
      rebind: (text) => marked.push(text),
      workstation: () => ({
        languageOf: () => "strudel",
        prebakes: { changed: false } as Prebakes,
        refreshLabels() {},
      }),
      // In this set, only the blanks around a score add no instruction.
      askFrame: async (build) => {
        const { text } = build(1) as { text: string };
        const [last, typed] = text.split("\0").map((score) => score.trim());
        return { type: "linted", id: 1, diags: last === typed ? [{ m: "", o: 0 }] : [] };
      },
      onAction: (action) => actions.push(action),
    },
    () => {},
  );
  const [chip, name, count] = spans;
  const send = async (text: string, turn: Turn = {}) => {
    if (turn.sounds === "load") {
      loads.push(turn);
    } else {
      set.evaluations += 1;
      texts.push(text);
      sent.push(turn);
    }
    if (text === refusal) throw new Error("refused");
  };
  const scene = (name: string) => set.scenes.find((it) => it.name === name) ?? make(9, name);
  return {
    clock,
    set,
    prefs,
    sent,
    loads,
    texts,
    actions,
    marked,
    held,
    send,
    /** Presses play. `rewind` restarts the score. */
    hold: (name: string, text = "lpf(500)", rewind = false) =>
      held.hold(scene(name), text, send, rewind),
    /** Types in the scene that plays, up to a pause. */
    type(text: string) {
      intro.text = text;
      return held.hold(intro, text, send);
    },
    intro,
    keep: (name: string) => held.keep(scene(name), "lpf(500)", send),
    repeat: () => held.repeat(intro, send),
    refuse(text: string) {
      refusal = text;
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
  const { sent, loads, hold, play, shown } = studio(2);
  await hold("intro");
  assert.equal(shown(), "» intro in 1.5");
  assert.deepEqual(loads, [{ sounds: "load", line: 2, unit: 2 }]);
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

test("an update too close to a line waits for the one after it", async () => {
  const { clock, sent, hold, play } = studio(1);
  clock.cycle = 0.8;
  await hold("intro");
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

test("a pause in the typing sends no text without a new instruction", async () => {
  const { intro, prefs, texts, loads, marked, hold, type } = studio(0);
  await type("s('bd')\n");
  assert.deepEqual(texts, []);
  assert.equal(intro.savedText, "s('bd')\n");
  assert.deepEqual(marked, ["s('bd')\n"], "the marks and the sliders follow the text");
  await type("s('bd').fast(2)");
  assert.deepEqual(texts, ["s('bd').fast(2)"]);

  // It takes the place of an update that waits.
  prefs.launch = 4;
  await hold("intro");
  await type("s('bd')");
  assert.equal(loads.length, 2);
});

test("a new setup plays on the next line, and an update that waits takes it there", async () => {
  const { sent, texts, hold, play, repeat } = studio(1);
  await repeat();
  assert.equal(sent.length, 0);
  play(0.3);
  assert.equal(sent[0].line, 1);
  await repeat();
  play(1);
  assert.equal(sent[1]?.line, 2, "the first one ran before the second setup");
  await hold("intro");
  assert.equal(repeat(), false);
  play(1);
  assert.deepEqual([texts.length, texts[2], sent[2].line], [3, "lpf(500)", 3]);
});

test("an update lets lines pass until its sounds are here", async () => {
  const { held, sent, hold, play, shown } = studio(1, "wait");
  await hold("intro");
  assert.equal(held.loads, true);
  play(1);
  assert.equal(sent.length, 0);
  assert.equal(shown(), "» intro in 0.5");
  held.arrived();
  assert.equal(held.loads, false);
  play(0.5);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sounds, "came");
  assert.equal(sent[0].line, 2);
});

test("an update that the engine refuses leaves the one before it", async () => {
  const { held, set, sent, texts, prefs, hold, keep, play, refuse, shown } = studio(1, "wait");
  refuse("lpf(");
  await assert.rejects(hold("intro", "lpf(") ?? Promise.resolve(), /refused/);
  assert.equal(shown(), "");
  play(2);
  assert.equal(sent.length, 0);

  await hold("intro");
  held.arrived();
  await assert.rejects(hold("drop", "lpf(") ?? Promise.resolve(), /refused/);
  assert.equal(shown(), "» intro in 0.5");
  play(0.5);
  assert.deepEqual(texts, ["lpf(500)"]);

  // The same without a line.
  prefs.launch = 0;
  set.evaluations += 1;
  keep("intro");
  await assert.rejects(hold("intro", "lpf(") ?? Promise.resolve(), /refused/);
  held.arrived();
  assert.deepEqual(texts, ["lpf(500)", "lpf(500)"]);
});

test("the same update again changes nothing until it plays", async () => {
  const { sent, texts, prefs, held, hold, play } = studio(4, "wait");
  await hold("intro", "lpf(500)", true);
  held.arrived();
  assert.equal(hold("intro", "lpf(500)", true), undefined);
  play(3.3);
  assert.equal(sent.length, 1);
  assert.equal(hold("intro", "lpf(500)", true), undefined, "it is on its way to the line");
  play(0.5);
  assert.equal(hold("intro", "lpf(500)", true), undefined, "a late press means the same restart");
  play(2);
  await hold("intro", "lpf(500)", true);
  held.arrived();
  play(4);
  assert.equal(sent.length, 2);

  // Another setting is news.
  await hold("intro", "lpf(700)");
  held.arrived();
  prefs.launch = 0;
  await hold("intro", "lpf(700)");
  held.arrived();
  assert.deepEqual(texts.slice(2), ["lpf(700)"]);
  assert.deepEqual(sent.at(-1), { sounds: "came" });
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

test("an idle preview waits for its sounds even with asynchronous loading", async () => {
  const { clock, held, send, loads, sent, play } = studio(4);
  clock.playing = false;
  clock.cycle = null;
  let ready = 0;
  held.preview("first", send, () => ready++);
  await Promise.resolve();
  play(1);
  assert.deepEqual(loads, [{ sounds: "load" }]);
  assert.equal(sent.length, 0);
  held.arrived();
  held.arrived();
  assert.equal(ready, 1);
  assert.deepEqual(sent, [{ sounds: "came" }]);
});

test("a preview just after Stop ignores a stale playing clock", async () => {
  const { clock, set, held, send, loads, sent } = studio(0);
  set.playing = false;
  held.preview("first", send, () => {});
  await Promise.resolve();
  clock.playing = false;
  held.arrived();
  assert.deepEqual(loads, [{ sounds: "load" }]);
  assert.deepEqual(sent, [{ sounds: "came" }]);
});

test("a standalone preview follows its own tempo and skips beats while loading", async () => {
  const { clock, set, held, send, loads, sent, shown } = studio(0);
  set.playing = false;
  let ready = false;
  held.preview(
    "second",
    send,
    () => {
      ready = true;
    },
    0.5,
  );
  await Promise.resolve();
  assert.deepEqual(loads, [{ sounds: "load", line: 0.75, unit: 0.25 }]);
  assert.equal(shown(), "");
  clock.cycle = 0.7;
  held.arrived();
  assert.equal(ready, true);
  assert.equal(sent.length, 0);
  clock.cycle = 0.86;
  held.tick();
  assert.deepEqual(sent, [{ sounds: "came", line: 1, unit: 0.25 }]);
});

test("only the latest preview reaches the beat, and cancelling leaves editor updates alone", async () => {
  const { held, send, texts, sent, play, hold } = studio(2);
  const ready: string[] = [];
  const preview = (name: string) => held.preview(name, send, () => ready.push(name));
  preview("first");
  preview("second");
  await Promise.resolve();
  held.arrived();
  preview("third");
  await Promise.resolve();
  held.arrived();
  play(0.5);
  assert.deepEqual(ready, ["second", "third"]);
  assert.deepEqual(texts, ["third"]);
  assert.equal(sent[0].line, 1);

  preview("cancelled");
  held.cancelPreview();
  await Promise.resolve();
  held.arrived();
  await hold("intro", "editor");
  held.cancelPreview();
  play(1);
  assert.deepEqual(ready, ["second", "third"]);
  assert.deepEqual(texts, ["third", "editor"]);
  assert.equal(sent[1].line, 2);
});

test("a refusal or a stop ends a preview that waits", async () => {
  const { set, held, send, refuse, play, sent } = studio(1);
  let ready = 0;
  refuse("invalid");
  held.preview("invalid", send, () => ready++);
  await Promise.resolve();
  held.arrived();
  held.preview("valid", send, () => ready++);
  await Promise.resolve();
  set.evaluations += 1;
  held.arrived();
  play(1);
  assert.equal(ready, 0);
  assert.equal(held.loads, false);
  assert.deepEqual(sent, []);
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

test("the moves of a rail go into the update that waits", async () => {
  const { sent, texts, set, hold, move, play } = studio(1);
  await hold("intro");
  move(true);
  play(0.5);
  assert.deepEqual(texts, ["lpf(800)"]);

  await hold("intro");
  move(false);
  play(1);
  assert.deepEqual(texts, ["lpf(800)", "lpf(800)"]);

  await hold("drop");
  move(true);
  play(1);
  assert.deepEqual(texts.slice(2), ["lpf(500)"], "a rail moves the score in the editor only");

  await hold("intro");
  set.evaluations += 1;
  move(true);
  play(1);
  assert.equal(sent.length, 3, "a rail does not bring back an update that is gone");
});

test("a newer update, a stop and a restart change what waits", async () => {
  const { clock, set, sent, actions, hold, play, shown } = studio(4);
  await hold("intro");
  await hold("drop");
  assert.equal(shown(), "» drop in 3.5");
  play(3.6);
  assert.equal(sent.length, 1);

  await hold("drop");
  set.scenes = set.scenes.filter(({ name }) => name !== "drop");
  play(0.1);
  assert.equal(shown(), "");
  assert.deepEqual(actions, [], "the score that plays goes on");

  await hold("intro");
  set.evaluations += 1;
  play(0.1);
  assert.equal(shown(), "");

  await hold("intro");
  clock.cycle = 0;
  play(0.1);
  assert.equal(shown(), "» intro in 3.9");
  clock.playing = false;
  play(5);
  assert.equal(shown(), "");
  assert.equal(sent.length, 1);
});
