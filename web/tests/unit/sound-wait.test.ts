// A score that waits for its sounds, through the Worker and the built modules.
// Run `scripts/wasm-build` for `engine` and `transpiler` first.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { bridgeBytes, handOver, isPlaying, openBridge } from "../../src/engine/bridge.ts";
import type { FromWorker, ToWorker } from "../../src/engine/worker.ts";

const built = (name: string) =>
  new WebAssembly.Module(
    readFileSync(
      new URL(
        `../../../target/wasm32-unknown-unknown/release/rustel_web_${name}.wasm`,
        import.meta.url,
      ),
    ),
  );

async function open() {
  const worker = new Worker(new URL("./engine-worker.ts", import.meta.url), {
    workerData: "worker.ts",
  });
  const got: FromWorker[] = [];
  let wake = () => {};
  worker.on("message", (message: FromWorker) => {
    got.push(message);
    wake();
  });
  const post = (message: ToWorker) => worker.postMessage(message);
  /** The next message of a type, and the types of the messages before it. */
  const next = async <T extends FromWorker["type"]>(type: T) => {
    for (;;) {
      const at = got.findIndex((message) => message.type === type);
      if (at >= 0) {
        const passed = got.splice(0, at + 1);
        return passed[at] as Extract<FromWorker, { type: T }>;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  post({ type: "init", e: built("engine"), t: built("transpiler"), sr: 48_000, sb: false });
  const { rb } = await next("ly");
  const buffer = new SharedArrayBuffer(bridgeBytes(rb));
  const bridge = openBridge(buffer, rb);
  handOver(bridge, 0, 1);
  post({ type: "at", b: buffer, sb: false, o: 1 });
  await next("ry");
  return { post, next, got, plays: () => isPlaying(bridge), end: () => worker.terminate() };
}

test("a start and an update wait until each sound has come or failed", async () => {
  const { post, next, got, plays, end } = await open();
  try {
    const prebakes: string[] = [];
    const start = { type: "play", text: 's("kick <sine snare>")', prebakes } as const;
    post({ ...start, id: 1, sounds: "wait" });
    assert.equal((await next("waits")).id, 1);
    post({ type: "listed", id: 1 });
    assert.deepEqual((await next("sq")).items, [
      ["kick", 0],
      ["snare", 0],
    ]);
    assert.equal(plays(), false);
    const kick = { sound: "kick", variant: 0, id: 1, ds: 0.2, sr: 48_000, ch: 1, bytes: 8 };
    post({ type: "sr", m: { ...kick, previewBegin: 0 } });
    post({ type: "ss", sound: "snare", variant: 0, state: "failed" });
    await next("soundsReady");
    assert.equal(plays(), false);
    post({ ...start, id: 2, sounds: "came" });
    const { generation } = await next("done");
    assert.equal(plays(), true);

    // The score that plays goes on while an update waits, and a stop ends the wait.
    post({ type: "set", id: 3, text: 's("hat")', prebakes, sounds: "wait" });
    assert.equal((await next("waits")).id, 3);
    post({ type: "listed", id: 3 });
    await next("sq");
    assert.equal(plays(), true);
    assert.ok(
      !got.some((message) => message.type === "generation" && message.generation > generation),
    );
    post({ type: "stop", id: 4 });
    post({ type: "ss", sound: "hat", variant: 0, state: "failed" });

    // A score whose sounds are all here waits for none.
    post({ ...start, id: 5, sounds: "wait" });
    assert.equal((await next("done")).id, 5);
    assert.ok(!got.some((message) => message.type === "soundsReady"));

    // A new pack can have another file for a sound that is here.
    const text = 'samples({ kick: "a.wav" }); s("kick")';
    const packed = { type: "play", text, prebakes } as const;
    post({ ...packed, id: 6, sounds: "wait" });
    assert.equal((await next("waits")).ss.length, 1);
    post({ type: "ss", sound: "kick", variant: 0, state: "absent" });
    post({ type: "listed", id: 6 });
    assert.deepEqual((await next("sq")).items, [["kick", 0]]);
    post({ type: "sr", m: { ...kick, previewBegin: 0 } });
    await next("soundsReady");
    post({ ...packed, id: 7, sounds: "came" });
    assert.equal((await next("done")).id, 7);
    // The next edit of the score finds its pack in place.
    post({ ...packed, id: 8, sounds: "wait" });
    assert.equal((await next("done")).id, 8);
  } finally {
    await end();
  }
});

test("a score that waits tells its log lines, and an update lists the sounds of its line", async () => {
  const { post, next, end } = await open();
  try {
    const prebakes: string[] = [];
    post({
      type: "play",
      id: 1,
      text: `console.log('hello'); s("kick")`,
      prebakes,
      sounds: "wait",
    });
    assert.equal((await next("traces")).events[0].log, "hello");
    post({ type: "play", id: 2, text: 's("sine")', prebakes, sounds: "wait" });
    assert.equal((await next("done")).id, 2);
    // It can come too late for its line, and then it plays from the next one on.
    const text = 's("<sine!4 kick hat sine!2 snare cp sine!90>")';
    post({ type: "set", id: 3, text, prebakes, sounds: "load", line: 4, unit: 4 });
    assert.equal((await next("waits")).id, 3);
    post({ type: "listed", id: 3 });
    const { items } = await next("sq");
    assert.deepEqual(
      items.map(([name]) => name),
      ["kick", "hat", "snare", "cp"],
    );
  } finally {
    await end();
  }
});

test("a score that waits keeps the prebakes that ran before it", async () => {
  const { post, next, end } = await open();
  try {
    const prebakes = [
      'samples({ kick: "a.wav" }); let uses = 0; globalThis.used = () => (uses += 1)',
    ];
    const start = { type: "play", text: 'used(); s("kick")', prebakes } as const;
    post({ ...start, id: 1, sounds: "wait" });
    assert.equal((await next("waits")).ss.length, 1);
    post({ type: "listed", id: 1 });
    assert.deepEqual((await next("sq")).items, [["kick", 0]]);
    post({ type: "ss", sound: "kick", variant: 0, state: "failed" });
    await next("soundsReady");
    post({ ...start, id: 2, sounds: "came" });
    await next("done");
    post({ type: "set", id: 3, text: "throw new Error(used())", prebakes });
    assert.equal((await next("failed")).error, "3");
  } finally {
    await end();
  }
});
