import assert from "node:assert/strict";
import { test } from "node:test";
import { createStage } from "../../src/engine/stage.ts";

/** The voices that leave the stage at `now`. Each record holds its number. */
function due(stage: ReturnType<typeof createStage>, now: number): number[] {
  const into = new Uint32Array(64);
  return [...into.subarray(0, stage.take(now, into, 0, 0))];
}

test("voices leave the stage by their frames, and by their arrival on one frame", () => {
  const stage = createStage(1, 0);
  for (let lap = 0; lap < 1000; lap += 1) {
    const at = lap * 100;
    for (const [voice, frame] of [at + 50, at + 90, at + 20, at + 50, at + 70].entries()) {
      stage.add(Uint32Array.of(voice), 0, 0, frame);
    }
    assert.deepEqual(due(stage, at + 60), [2, 0, 3]);
    assert.deepEqual(due(stage, at + 99), [4, 1]);
  }
  assert.equal(stage.room(), 2048);
});

test("a new score takes the place of the older voices from its takeover on", () => {
  const stage = createStage(1, 0);
  for (const [voice, frame] of [10, 40, 20, 30].entries()) {
    stage.add(Uint32Array.of(voice), 0, voice === 1 ? 2 : 1, frame);
  }
  stage.flip(2, 30);
  stage.add(Uint32Array.of(9), 0, 2, 35);
  assert.deepEqual(due(stage, 100), [0, 2, 9, 1]);
  assert.equal(stage.room(), 2048);
});
