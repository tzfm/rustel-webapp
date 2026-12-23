import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { ClockIn } from "../../src/app/midi-clock.ts";

const [CLOCK, START, CONTINUE, STOP] = [0xf8, 0xfa, 0xfb, 0xfc];
let now = 0;

function follower() {
  const heard: (number | "echo")[] = [];
  const clock = new ClockIn({
    onTempo: (cps) => heard.push(cps),
    onEcho: () => heard.push("echo"),
  });
  return {
    clock,
    heard,
    hear: (status: number, ownStart = Number.NEGATIVE_INFINITY) =>
      clock.hear(status, now, ownStart),
    /** Lets a clock run for a second. */
    run(cps: number) {
      const gap = 1000 / (cps * 96);
      for (let sent = 0; sent < 1000 / gap; sent += 1) {
        wait(gap);
        clock.hear(CLOCK, now, Number.NEGATIVE_INFINITY);
      }
    },
    /** The last tempo, with no more than one change to it since the last look. */
    tempo() {
      const tempos = heard.splice(0);
      return tempos.length === 1 ? tempos[0] : tempos;
    },
  };
}

function wait(ms: number): void {
  now += ms;
  mock.timers.tick(Math.round(ms));
}

beforeEach(() => {
  now = 1000;
  mock.timers.reset();
  mock.timers.enable({ apis: ["setInterval"] });
  mock.method(performance, "now", () => now);
});

test("a clock leads the tempo until it stops or goes silent", () => {
  const { clock, hear, run, tempo } = follower();
  clock.setScoreTempo(1);
  run(0.5);
  assert.equal(tempo(), 0.5, "a clock needs no Start");
  clock.setScoreTempo(2);
  assert.equal(tempo(), 0.5, "a new score does not take the lead");

  hear(STOP);
  assert.equal(tempo(), 2);
  run(0.5);
  assert.deepEqual(tempo(), [], "a stopped clock can still send pulses");
  hear(CONTINUE);
  run(0.5);
  assert.equal(tempo(), 0.5);

  wait(1000);
  assert.equal(tempo(), 2);
  clock.setScoreTempo(1.5);
  assert.deepEqual(tempo(), [], "the page plays the tempo of the score itself");
});

test("the clock of the page itself is not followed", () => {
  const { hear, run, tempo } = follower();
  hear(START, now - 3);
  assert.equal(tempo(), "echo");
  run(0.5);
  assert.deepEqual(tempo(), []);
  hear(START, now - 5000);
  run(0.5);
  assert.equal(tempo(), 0.5);
});
