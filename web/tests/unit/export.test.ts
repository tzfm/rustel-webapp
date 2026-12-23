// The WAV export, through the engine Worker and the built modules. Run
// `scripts/wasm-build` for `dsp`, `engine` and `transpiler` first.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import type { FromWorker } from "../../src/engine/worker.ts";

const RATE = 48_000;
const built = (name: string) =>
  new WebAssembly.Module(
    readFileSync(
      new URL(
        `../../../target/wasm32-unknown-unknown/release/rustel_web_${name}.wasm`,
        import.meta.url,
      ),
    ),
  );

function exported(text: string, seconds: number): Promise<FromWorker> {
  const worker = new Worker(new URL("./engine-worker.ts", import.meta.url));
  worker.postMessage({
    type: "ow",
    id: 1,
    e: built("engine"),
    d: built("dsp"),
    t: built("transpiler"),
    text,
    length: { seconds },
    sr: RATE,
    sj: null,
  });
  return new Promise<FromWorker>((resolve, reject) => {
    worker.on("error", reject);
    worker.on("message", (message: FromWorker) => {
      if (message.type !== "on") resolve(message);
      else worker.postMessage({ type: "or", samples: [], fonts: [], stretches: [], variants: [] });
    });
  }).finally(() => worker.terminate());
}

test("an exported file holds the cycles from the first frame to the last, and tells what is silent", async () => {
  const reply = await exported('stack(note("c4").s("triangle").slow(4), s("nosuchsound"))', 1);
  assert.equal(reply.type, "wavReady");
  if (reply.type !== "wavReady") return;
  const pcm = new Int16Array(reply.bytes, 44);
  assert.equal(pcm.length, 2 * RATE);
  const sounds = (sample: number) => sample !== 0;
  assert.ok(pcm.findIndex(sounds) < 8, "the first onset is at the start of the file");
  assert.ok(pcm.findLastIndex(sounds) > pcm.length - 8, "the sound goes on to the end");
  assert.equal(reply.refused.length, 1);
  assert.match(reply.refused[0], /^\[voice refused\] nosuchsound /);
});
