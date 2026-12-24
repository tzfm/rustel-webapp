// The WAV export, through its Worker and the built modules. Run
// `scripts/wasm-build` for `dsp`, `engine` and `transpiler` first.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import {
  floatBits,
  MAX_ORBITS,
  MX_LIMIT_CEILING,
  MX_LIMIT_FLAGS,
  MX_MASTER,
  MX_ORBITS,
} from "../../src/engine/bridge.ts";
import type { FromExport, ToExport } from "../../src/engine/export-worker.ts";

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

function exported(text: string, seconds: number, mx?: Int32Array): Promise<FromExport> {
  const worker = new Worker(new URL("./engine-worker.ts", import.meta.url), {
    workerData: "export-worker.ts",
  });
  const post = (message: ToExport) => worker.postMessage(message);
  post({
    type: "ow",
    id: 1,
    e: built("engine"),
    d: built("dsp"),
    t: built("transpiler"),
    text,
    prebakes: [],
    length: { seconds },
    sr: RATE,
    sj: null,
    mx,
  });
  return new Promise<FromExport>((resolve, reject) => {
    worker.on("error", reject);
    worker.on("message", (message: FromExport) => {
      if (message.type === "ask") {
        setTimeout(() => post({ type: "told", value: (message.sound?.[1] ?? 0) + 0.5 }), 5);
      } else if (message.type !== "on") resolve(message);
      else post({ type: "or", samples: [], fonts: [], stretches: [], variants: [] });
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

test("each question of a score for the length of a sound gets its own answer", async () => {
  const reply = await exported(
    `const lengths = await Promise.all([0, 1, 2].map((n) => getDuration('loop', n)))
throw new Error(lengths.join(' '))`,
    1,
  );
  assert.equal(reply.type === "failed" && reply.error, "0.5 1.5 2.5");
});

test("a strummed chord starts before its cycle in an exported file, next to a denser lane", async () => {
  // The chord plays on the left. Its first note comes 0.2 s before each cycle.
  const reply = await exported(
    `setcps(1)
$: note("c4,e4,g4").strum(0.2).s("sine").clip(0.1).pan(0)
$: note("c2*16").s("sine").clip(0.1).pan(1)`,
    1,
  );
  if (reply.type !== "wavReady") throw new Error(JSON.stringify(reply));
  const left = new Int16Array(reply.bytes, 44).filter((_, at) => at % 2 === 0);
  const peak = (from: number, to: number) =>
    left.subarray(from * RATE, to * RATE).reduce((high, sample) => Math.max(high, sample), 0);
  assert.equal(peak(0.7, 0.799), 0);
  assert.ok(peak(0.8, 0.85) > 1000, "the first note is on time");
});

/** The energy on the left between two times. A cycle takes a second. */
async function energy(score: string, seconds: number, ...times: [number, number][]) {
  const reply = await exported(`setcps(1)\n${score}`, seconds);
  if (reply.type !== "wavReady") throw new Error(JSON.stringify(reply));
  const left = new Int16Array(reply.bytes, 44).filter((_, at) => at % 2 === 0);
  return times.map(([from, to]) =>
    left.subarray(from * RATE, to * RATE).reduce((sum, sample) => sum + sample ** 2, 0),
  );
}

test("an export asks the score for the time spans that the terminal asks for", async () => {
  const reply = await exported(
    `const spans = []
$: new Pattern(({ span }) => {
  if (span.begin.valueOf() === 0) spans.length = 0
  spans.push(\`\${span.begin.valueOf()}-\${span.end.valueOf()}\`)
  if (spans.length === 4) throw new Error(spans.join(' '))
  return []
})`,
    1,
  );
  if (reply.type !== "wavReady") throw new Error(JSON.stringify(reply));
  assert.equal(reply.refused.length, 1);
  assert.match(reply.refused[0], / 0-0\.25 0\.25-0\.275 0\.275-0\.324 0\.324-0\.349$/);
});

test("in an export a room sounds until a note with another room starts", async () => {
  const [before, last] = await energy(
    '$: s("white ~").clip(0.1).room(1).size(4)\n$: s("~ white").pan(1).room(1).size(2)',
    1,
    [0.4, 0.45],
    [0.45, 0.5],
  );
  assert.ok(before > 0);
  assert.ok(last > before / 2, `${last} after ${before}`);
});

test("the mixer is in an exported file from its first frame on", async () => {
  const sound = async (mx?: Int32Array) => {
    const reply = await exported('note("c4").s("square").gain(0.2)', 1, mx);
    if (reply.type !== "wavReady") throw new Error(JSON.stringify(reply));
    return new Int16Array(reply.bytes, 44);
  };
  // The master takes 6 dB away, and the limiter makes up for them.
  const mx = new Int32Array(MX_LIMIT_CEILING + 1);
  mx[MX_MASTER] = floatBits(0.5);
  mx.fill(floatBits(1), MX_ORBITS, MX_ORBITS + MAX_ORBITS);
  mx[MX_LIMIT_FLAGS] = 1 | 8;
  mx[MX_LIMIT_CEILING] = floatBits(20 * Math.log10(0.5));
  const plain = await sound();
  // The limiter gives each frame one frame later.
  const mixed = (await sound(mx)).subarray(2);
  assert.ok(plain.some((sample) => sample > 1000));
  assert.equal(
    plain.findIndex((sample, at) => Math.abs(mixed[at] - sample) > 1),
    -1,
  );
});

test("partials and the n of a synth set the wave of a voice", async () => {
  const sound = async (score: string) => {
    const reply = await exported(score, 1);
    if (reply.type !== "wavReady") throw new Error(JSON.stringify(reply));
    assert.deepEqual(reply.refused, []);
    return new Int16Array(reply.bytes, 44);
  };
  const differs = (a: Int16Array, b: Int16Array) =>
    a.reduce((most, sample, at) => Math.max(most, Math.abs(sample - b[at])), 0);
  // The first partial of a sawtooth is a sine, upside down.
  const first = await sound('freq(2000).s("sawtooth").n(1)');
  const sine = await sound('freq(2000).s("sine")');
  assert.ok(sine.some((sample) => sample > 1000));
  const flipped = sine.map((sample) => -sample);
  assert.ok(differs(first, flipped) <= 2);
  // Only the first partial of the second record sounds.
  const last = await sound(
    'freq(2000 / 129).s("user").partials(Array.from({ length: 256 }, (_, at) => Number(at === 128)))',
  );
  assert.ok(differs(last, sine) < 50, `${differs(last, sine)}`);
});

test("setMaxPolyphony sets how many voices sound", async () => {
  // The second note takes the voice of the first one.
  const [first, taken] = await energy(
    'setMaxPolyphony(1)\n$: note("c3").s("sine").pan(0)\n$: note("~ c4").s("sine").pan(1)',
    1,
    [0.3, 0.4],
    [0.8, 0.9],
  );
  assert.ok(first > 0);
  assert.equal(taken, 0);
  // Each chord starts while the voices of the last one end.
  const chord = 'n(stack(...Array.from({ length: 240 }, (_, i) => pure(i / 5)))).s("sine")';
  const [start, next] = await energy(
    `setMaxPolyphony(256)\n${chord}.gain(0.05)`,
    2,
    [0, 1],
    [1, 2],
  );
  assert.ok(Math.abs(next / start - 1) < 0.02, `${next / start}`);
});

test("an exported file tells nothing of a voice after its end", async () => {
  const reply = await exported('setcps(1)\nnote("c4").s("<sine nosuchsound>")', 1);
  if (reply.type !== "wavReady") throw new Error(JSON.stringify(reply));
  assert.deepEqual(reply.refused, []);
});
