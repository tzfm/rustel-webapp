// Unit tests for Studio I/O parity features:
// - parseScoreLanes + the lane of a hap + engine_set_lane_mute / engine_set_lane_solo
// - StudioRecorder, trimSilence, encodeWav16, formatRecDuration
// - MidiBridge per-port In/Out gating & 24 PPQN MIDI Clock Sync In/Out
// - Hydra initCam() detection
// - IoPrefs persistence (output/input routing, MIDI clock sync, Hydra webcam)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { loadIoPrefs, saveIoPrefs } from "../../src/app/device-dock.ts";
import { GamepadFeed } from "../../src/app/gamepad.ts";
import { HydraEngine, parseHydraFromScore } from "../../src/app/hydra.ts";
import { KeyFeed } from "../../src/app/key-feed.ts";
import { MidiBridge } from "../../src/app/midi.ts";
import {
  encodeWav16,
  formatRecDuration,
  StudioRecorder,
  trimSilence,
} from "../../src/app/recorder.ts";
import { writeSession } from "../../src/app/session-file.ts";
import {
  type PerfCue,
  PerformanceRecorder,
  PerformanceReplayer,
  type PerformanceTape,
  parseImportedTape,
  type ReplayHost,
} from "../../src/app/session-tape.ts";
import { parseScoreLanes, pictureStrength } from "../../src/app/workstation.ts";
import { createEvaluator, type Player } from "../../src/engine/evaluate.ts";
import { createTranspiler } from "../../src/engine/transpiler.ts";
import type { TraceEvent } from "../../src/protocol.ts";
import { noteOut } from "./midi-fixture.ts";
import { open } from "./score-fixture.ts";

const TRANSPILER = new URL(
  "../../../target/wasm32-unknown-unknown/release/rustel_web_transpiler.wasm",
  import.meta.url,
);
const transpilerMod = new WebAssembly.Module(readFileSync(TRANSPILER));

describe("lane solo / mute parser and Wasm engine lane tagging", () => {
  test("parseScoreLanes matches 0-based transpiler lane numbering and skips comments/strings/braces", () => {
    const score = [
      "// $commented: s('bd')",
      'const obj = { $inside: 1, d1: "nope" }',
      '$drums: s("bd sd")',
      '_$muted: s("hh*8")',
      '$bass: note("c2 g2").s("sawtooth")',
      '$: note("c4")',
      'd1: s("cp")',
    ].join("\n");
    const lanes = parseScoreLanes(score);
    assert.deepEqual(
      lanes.map((l) => ({ index: l.index, label: l.label, line: l.line, muted: l.codeMuted })),
      [
        { index: 0, label: "drums", line: 3, muted: false },
        { index: 1, label: "muted", line: 4, muted: true },
        { index: 2, label: "bass", line: 5, muted: false },
        { index: 3, label: "$1", line: 6, muted: false },
        { index: 4, label: "d1", line: 7, muted: false },
      ],
    );
  });

  test("transpiled multi-lane score tags haps with their lane so engine_set_lane_mute/solo filter events", async () => {
    const transpiler = createTranspiler(transpilerMod);
    const { host } = await open(() => transpiler);
    const exports = host.binding.exports as unknown as {
      engine_init(sr: number): number;
      engine_set_cps(cps: number, frame: number): void;
      engine_set_score(handle: number, frame: number): number;
      engine_play(frame: number): void;
      engine_set_traces(enabled: number): void;
      engine_turn(frame: number, freeRecords: number): number;
      engine_set_lane_mute(lane: number, muted: number): void;
      engine_set_lane_solo(lane: number): void;
      engine_clear_lanes(): void;
      engine_trace_ptr(): number;
      engine_trace_len(): number;
      memory: WebAssembly.Memory;
    };
    exports.engine_init(48_000);
    exports.engine_set_traces(1);
    let scoreHandle = 0;
    const player: Player = {
      setCps: (cps, frame) => exports.engine_set_cps(cps, frame),
      setScore: (handle, frame) => {
        scoreHandle = handle;
        exports.engine_set_score(handle, frame);
        return null;
      },
    };
    const evaluate = createEvaluator({ transpiler, host, player, frame: () => 0 });
    const score = 'setcps(0.5)\n$drums: s("bd*4")\n$bass: note("c2*4").s("sawtooth")';
    const out = await evaluate(score);
    assert.equal(out.ok, true);
    assert.ok(scoreHandle > 0);
    exports.engine_play(0);

    let cursor = 0;
    const readLanes = (): number[] => {
      const lanes: number[] = [];
      for (let step = 0; step < 6; step += 1) {
        exports.engine_turn(cursor, 256);
        const ptr = exports.engine_trace_ptr();
        const len = exports.engine_trace_len();
        if (len > 0) {
          const json = new TextDecoder().decode(new Uint8Array(exports.memory.buffer, ptr, len));
          const events = JSON.parse(json) as { ln?: number }[];
          for (const e of events) if (e.ln !== undefined) lanes.push(e.ln);
        }
        cursor += 24_000;
      }
      return lanes;
    };

    const both = readLanes();
    assert.ok(
      both.includes(0) && both.includes(1),
      `expected lanes 0 and 1, got ${JSON.stringify(both)}`,
    );

    exports.engine_set_lane_mute(0, 1);
    cursor += 48_000; // step past previously queried horizon
    const muted0 = readLanes();
    assert.ok(
      !muted0.includes(0) && muted0.includes(1),
      `expected lane 0 muted, got ${JSON.stringify(muted0)}`,
    );

    exports.engine_set_lane_solo(0);
    cursor += 48_000;
    const solo0 = readLanes();
    assert.ok(
      solo0.includes(0) && !solo0.includes(1),
      `expected lane 0 solo, got ${JSON.stringify(solo0)}`,
    );

    exports.engine_set_lane_mute(0, 0);
    exports.engine_set_lane_solo(-1);
    cursor += 48_000;
    const restored = readLanes();
    assert.ok(restored.includes(0) && restored.includes(1));
  });
});

describe("recorder WAV encoding, silence trimming, and live take capture", () => {
  test("trimSilence trims leading and trailing silence while preserving pre/post roll", () => {
    const sr = 1000;
    const pcm = new Float32Array(2000 * 2); // 2s stereo
    // Place signal between frame 800 and 1000
    for (let f = 800; f < 1000; f += 1) {
      pcm[f * 2] = 0.5;
      pcm[f * 2 + 1] = -0.5;
    }
    const trimmed = trimSilence(pcm, 2, sr);
    // 5ms pre (5 frames) + 200 active + 25ms post (25 frames) = 230 frames stereo = 460 floats
    assert.equal(trimmed.length, 230 * 2);
    assert.equal(trimmed[5 * 2], 0.5);
  });

  test("encodeWav16 produces a valid RIFF WAVE 16-bit PCM buffer", () => {
    const pcm = new Float32Array([0, 0.5, -0.5, 1.5, -1.5, 0.25]);
    const wav = encodeWav16(pcm, 48_000, 2);
    assert.equal(wav.byteLength, 44 + 6 * 2);
    const dv = new DataView(wav);
    assert.equal(new TextDecoder().decode(new Uint8Array(wav, 0, 4)), "RIFF");
    assert.equal(dv.getUint32(4, true), 36 + 6 * 2);
    assert.equal(new TextDecoder().decode(new Uint8Array(wav, 8, 4)), "WAVE");
    const samples = new Int16Array(wav, 44);
    assert.equal(samples[0], 0);
    assert.equal(samples[3], 32767);
    assert.equal(samples[4], -32767);
    assert.equal(formatRecDuration(65_000), "01:05");
  });

  test("StudioRecorder captures live mix chunks and uploads WAV into recordings bank", async () => {
    const engineCalls: boolean[] = [];
    const uploads: { sound: string; variant: number; bytes: number }[] = [];
    const saved: string[] = [];
    const rec = new StudioRecorder({
      async setEngineRec(on) {
        engineCalls.push(on);
      },
      async uploadTake(sound, variant, _name, wav) {
        uploads.push({ sound, variant, bytes: wav.byteLength });
      },
      onStateChange() {},
      onTakeSaved(t) {
        saved.push(`${t.sound}:${t.variant}`);
      },
      onError(m) {
        throw new Error(m);
      },
    });
    assert.equal(await rec.startTake(), true);
    assert.equal(rec.getState().mode, "take");
    const chunk = new Float32Array(256);
    chunk.fill(0.4);
    rec.pushMixChunk(chunk, 48_000);
    const take = await rec.stopTake(false);
    assert.ok(take !== null);
    assert.equal(take.sound, "recordings");
    assert.equal(take.variant, 0);
    assert.deepEqual(engineCalls, [true, false]);
    assert.deepEqual(uploads, [{ sound: "recordings", variant: 0, bytes: 44 + 256 * 2 }]);
    assert.deepEqual(saved, ["recordings:0"]);
    rec.dispose();
  });
});

describe("MIDI port gating, clock sync, Hydra webcam, and I/O prefs", () => {
  test("the first note for a port opens the ports, and a page with no output says why", async () => {
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const outputs = new Map<string, unknown>();
    let asked = 0;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        requestMIDIAccess: async () => {
          asked += 1;
          return { inputs: new Map(), outputs, onstatechange: null };
        },
      },
    });
    try {
      const unsent: string[] = [];
      const sent: number[][] = [];
      const bridge = new MidiBridge({
        onStateChange() {},
        onInput() {},
        onSilent: (reason) => unsent.push(reason),
      });
      const note: TraceEvent[] = [{ f: 0, d: 4800, g: 1, m: noteOut("0") }];
      const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
      bridge.scheduleTraces([{ f: 0, d: 4800, g: 1 }], 0, 48_000);
      assert.equal(asked, 0, "a score with no MIDI must not ask for the ports");
      bridge.scheduleTraces(note, 0, 48_000);
      bridge.scheduleTraces(note, 0, 48_000);
      await settled();
      assert.equal(asked, 1);
      bridge.scheduleTraces(note, 0, 48_000);
      bridge.scheduleTraces(note, 0, 48_000);
      assert.deepEqual(unsent, ["midi() sends no message. There is no MIDI output."]);
      outputs.set("a", {
        id: "a",
        name: "Synth",
        send: (data: Uint8Array) => sent.push([...data]),
      });
      bridge.scheduleTraces(note, 0, 48_000);
      assert.equal(sent.length, 2);
      bridge.dispose();

      // The first notes wait for the ports. One that is too late by then does not play.
      const waits = new MidiBridge({ onStateChange() {}, onInput() {} });
      waits.scheduleTraces(note, 48_000, 48_000);
      waits.scheduleTraces(note, 4800, 48_000);
      assert.equal(sent.length, 2, "the ports are not open yet");
      await settled();
      assert.equal(sent.length, 4);
      waits.dispose();

      // A clock port of an earlier visit opens the ports with the first play.
      const clocked = new MidiBridge({ onStateChange() {}, onInput() {} });
      clocked.setClockOut("Synth");
      clocked.setTransportClock(false, 0.5);
      assert.equal(asked, 2);
      sent.length = 0;
      clocked.setTransportClock(true, 0.5);
      await settled();
      assert.equal(asked, 3);
      assert.deepEqual(sent.slice(0, 2), [[0xfa], [0xf8]]);
      clocked.dispose();
      assert.deepEqual(sent.pop(), [0xfc]);
    } finally {
      if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  test("a gamepad gives a score each part that moved, and a pad that left is at rest", () => {
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    let pads: unknown[] = [];
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { getGamepads: () => pads },
    });
    const up = { value: 0, pressed: false };
    const down = { value: 1, pressed: true };
    const feed = new GamepadFeed();
    const moves = (generation: number, score = "n(0).mask(gamepad(1).b)") => {
      const sent: string[] = [];
      feed.sync(
        generation,
        () => score,
        (build) => {
          const message = build(0);
          if (message.type === "slider") sent.push(`${message.sliderId} = ${message.value}`);
        },
      );
      return sent;
    };
    try {
      assert.deepEqual(moves(1), []);
      pads = [null, { buttons: [up, down], axes: [0.004, -1] }];
      assert.deepEqual(moves(1, "s('bd')"), [], "a score with no gamepad gets nothing");
      assert.deepEqual(moves(1), ["pad 1 1 = 1", "pad 1 18 = -1"]);
      assert.deepEqual(moves(2), [], "the engine keeps the values for the next score");
      assert.deepEqual(moves(1), ["pad 1 1 = 1", "pad 1 18 = -1"], "a new engine knows no pad");
      pads = [null, null];
      assert.deepEqual(moves(1), ["pad 1 1 = 0", "pad 1 18 = 0"]);
    } finally {
      if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  test("a score that reads the keys gets each one that goes down or up", () => {
    const page = new EventTarget();
    Object.defineProperty(globalThis, "window", { configurable: true, value: page });
    const sent: string[] = [];
    const feed = new KeyFeed((build) => {
      const message = build(0);
      if (message.type === "slider") sent.push(`${message.sliderId} = ${message.value}`);
    });
    const moves = () => sent.splice(0);
    let app = 0;
    page.addEventListener("keydown", (e) => {
      if (!e.defaultPrevented) app += 1;
    });
    /** Moves a key. False when the browser must not take it. */
    const key = (type: "keydown" | "keyup", key: string, code: string, flags = {}) =>
      page.dispatchEvent(
        Object.assign(new Event(type, { cancelable: true }), { key, code, ...flags }),
      );
    const ctrlKey = true;
    try {
      key("keydown", "j", "KeyJ");
      feed.sync(1, "s('bd')");
      assert.deepEqual(moves(), [], "a score that reads no key gets nothing");
      feed.sync(2, "s('bd').whenKey('Control:d', (x) => x.fast(2))");
      assert.deepEqual(moves(), ["key j = 1"], "a new score gets the keys that are down");
      key("keyup", "j", "KeyJ");
      key("keydown", "Control", "ControlLeft", { ctrlKey });
      assert.deepEqual(moves(), ["key j = 0", "key Control = 1"]);
      app = 0;
      assert.equal(key("keydown", "d", "KeyD", { ctrlKey }), false, "the score has the chord");
      assert.equal(key("keydown", "d", "KeyD", { ctrlKey }), false);
      assert.equal(key("keydown", "u", "KeyU", { ctrlKey }), true, "the browser has this one");
      assert.equal(app, 3, "the shortcuts of the app still work");
      assert.deepEqual(moves(), ["key d = 1", "key u = 1"], "a key that repeats goes once");
      feed.sync(3, "s('bd').whenKey('d', (x) => x.fast(2))");
      assert.deepEqual(moves(), ["key Control = 1", "key d = 1", "key u = 1"]);
      page.dispatchEvent(new Event("blur"));
      assert.deepEqual(moves(), ["key Control = 0", "key d = 0", "key u = 0"]);

      // A Mac: Alt makes a sign of a letter, and Meta hides the end of the other keys.
      key("keydown", "∆", "KeyJ", { altKey: true });
      assert.deepEqual(moves(), ["key J = 1", "key Alt = 1"]);
      key("keydown", "Meta", "MetaLeft", { metaKey: true });
      assert.deepEqual(moves(), ["key Alt = 0", "key Meta = 1"]);
      key("keyup", "Meta", "MetaLeft");
      assert.deepEqual(moves(), ["key J = 0", "key Meta = 0"]);
      key("keydown", "d", "KeyD");
      feed.sync(3, "");
      assert.deepEqual(moves(), ["key d = 1", "key d = 0"], "a stop lets each key go");
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  test("MidiBridge gates per-port input/output and tracks 24 PPQN MIDI clock sync", async () => {
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const sentOut: { port: string; data: number[]; at: number }[] = [];
    const moves: [string, number][] = [];
    const clockCps: number[] = [];
    const silent: string[] = [];

    const mockInput = {
      id: "in-1",
      name: "KeyStep",
      onmidimessage: null as ((ev: MIDIMessageEvent) => void) | null,
    };
    const output = (port: string) => ({
      id: port,
      name: port,
      send(data: Uint8Array, at: number) {
        sentOut.push({ port, data: [...data], at });
      },
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        requestMIDIAccess: async () => ({
          inputs: new Map([["in-1", mockInput]]),
          outputs: new Map(
            ["KeyStep", "Digitakt", "Through 0"].map((port) => [port, output(port)]),
          ),
          onstatechange: null,
        }),
      },
    });
    try {
      const bridge = new MidiBridge({
        onStateChange() {},
        onInput: (names, move) => moves.push([names, move]),
        onClockCps(cps) {
          clockCps.push(cps);
        },
        onSilent: (reason) => silent.push(reason),
      });
      // A score that reads MIDI opens the ports, and it gets the controls that moved before it.
      await bridge.greet("note('c3').midi()");
      assert.equal(bridge.getState(), "idle");
      await bridge.greet("const kb = await midikeys(0)");
      assert.deepEqual(moves.splice(0).pop(), ["KeyStep", 0]);

      // A control works when enabled and is gated when toggled off
      mockInput.onmidimessage?.({
        data: new Uint8Array([0xb0, 74, 100]),
        timeStamp: 100,
      } as unknown as MIDIMessageEvent);
      assert.deepEqual(moves, [["KeyStep", 0xb04a64]]);
      await bridge.greet("const cc = await midin(0)");
      assert.deepEqual(moves.splice(0).pop(), ["KeyStep", 0xb04a64]);

      assert.equal(bridge.toggleInput("KeyStep"), false);
      mockInput.onmidimessage?.({
        data: new Uint8Array([0xb0, 74, 50]),
        timeStamp: 110,
      } as unknown as MIDIMessageEvent);
      assert.deepEqual(moves, [], "a MIDI input which is off gives no control");

      // The clock in takes the tempo of a port: 48 pulses per second are 0.5 cps.
      assert.deepEqual(bridge.clockPorts("in"), [], "a port which is off carries no clock");
      assert.equal(bridge.toggleInput("KeyStep"), true);
      assert.deepEqual(bridge.clockPorts("in"), ["KeyStep"]);
      bridge.setClockIn("KeyStep");
      const hear = (status: number, timeStamp: number) =>
        mockInput.onmidimessage?.({
          data: new Uint8Array([status]),
          timeStamp,
        } as unknown as MIDIMessageEvent);
      hear(0xfa, 200);
      for (let pulse = 1; pulse <= 20; pulse += 1) hear(0xf8, 200 + (pulse * 1000) / 48);
      assert.deepEqual(clockCps.splice(0), [0.5]);
      bridge.setScoreTempo(2);
      hear(0xfc, 640);
      assert.deepEqual(clockCps, [0.5, 2], "the clock leads until its Stop");

      // The clock out sends a Start, its pulses and a Stop, each at the offset of the port.
      bridge.setClockOut("KeyStep");
      for (const offset of [0, 400, -400]) {
        bridge.setOffsets(offset, {});
        const start = performance.now();
        bridge.setTransportClock(true, 0.5);
        bridge.setTransportClock(false, 0.5);
        const sent = sentOut.splice(0);
        const first = sent.findIndex(({ data }) => data[0] === 0xfa);
        const last = sent.findIndex(({ data }) => data[0] === 0xfc);
        assert.deepEqual([first, last], [0, sent.length - 1], "Start first, Stop last");
        assert.ok(sent[0].at >= start + Math.max(0, offset), "a Start waits for its offset");
        assert.ok(sent[last].at >= sent[0].at, "a Stop never comes before its Start");
        const pulses = sent.slice(1, -1).map(({ at }) => at - start);
        if (offset > 0) assert.equal(pulses.length, 0, "no pulse is due yet");
        else assert.ok(Math.abs(pulses[0] - offset) < 50, `first pulse at ${pulses[0]}`);
      }

      // A note plays earlier or later by the offset of its port, or by the one of all ports.
      const note: TraceEvent[] = [{ f: 48_000, d: 4800, g: 1, m: noteOut("0") }];
      for (const [all, own, expected] of [
        [-1400, {}, 0],
        [30, {}, 1030],
        [30, { KeyStep: -200 }, 800],
      ] as const) {
        bridge.setOffsets(all, own);
        const start = performance.now();
        bridge.scheduleTraces(note, 0, 48_000);
        const [on, off] = sentOut.splice(0).map(({ at }) => at - start);
        assert.ok(Math.abs(on - expected) < 50, `the note starts at ${on}`);
        assert.ok(Math.abs(off - on - 99) < 1e-6, "the note keeps its length");
      }

      // A port has a number, a name or a part of a name. Port 0 is the one that the panel names.
      const portOf = (p: string) => {
        bridge.scheduleTraces([{ f: 0, d: 4800, g: 1, m: noteOut(p) }], 0, 48_000);
        return sentOut.splice(0)[1]?.port;
      };
      for (const [name, port] of [
        ["0", "KeyStep"],
        [" 1 ", "Digitakt"],
        ["Through 0", "Through 0"],
        ["TAKT", "Digitakt"],
      ]) {
        assert.equal(portOf(name), port, name);
      }
      bridge.setSelectedOutput("Digitakt");
      assert.equal(portOf("0"), "Digitakt");
      // Any other name plays nothing, and so does a port which is off. The log tells each one once.
      assert.equal(bridge.toggleOutput("KeyStep"), false);
      for (const name of ["", " ", "3", "1.5", "nope", "step", "step"]) {
        assert.equal(portOf(name), undefined, name);
      }
      const ports = "available: KeyStep, Digitakt, Through 0";
      assert.deepEqual(silent, [
        `MIDI port "" not found; ${ports}`,
        `MIDI port " " not found; ${ports}`,
        `MIDI port index 3 is out of range; 3 port(s) ${ports}`,
        `MIDI port "1.5" not found; ${ports}`,
        `MIDI port "nope" not found; ${ports}`,
        "KeyStep is not enabled for MIDI out. Switch it on in the devices panel.",
      ]);
      bridge.dispose();
    } finally {
      if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  test("parseHydraFromScore detects initCam() and src(s0) webcam usage", () => {
    const camScore = "initCam()\nsrc(s0).kaleid(4).out()";
    const parsed = parseHydraFromScore(camScore);
    assert.equal(parsed.hasHydra, true);
    assert.equal(parsed.usesCam, true);
    assert.equal(parsed.state.kaleid, 4);

    const noCam = "osc(10).out()";
    assert.equal(parseHydraFromScore(noCam).usesCam, false);
  });

  test("a Hydra source without a picture draws nothing, and the camera needs initCam()", () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const origWin = g.window;
    g.window = { devicePixelRatio: 1 };
    try {
      const calls: string[] = [];
      const ctx = new Proxy({} as Record<string, unknown>, {
        get: (_, name) => () => {
          calls.push(String(name));
          return { addColorStop() {} };
        },
        set: () => true,
      });
      const canvas = {
        clientWidth: 320,
        clientHeight: 180,
        addEventListener() {},
        removeEventListener() {},
        getContext: (type: string) => (type === "2d" ? ctx : null),
      };
      const hydra = new HydraEngine(canvas as unknown as HTMLCanvasElement);
      hydra.setWebcamVideo({ readyState: 4, videoWidth: 640 } as HTMLVideoElement);
      const paint = (score: string) => {
        calls.length = 0;
        const draws = hydra.syncScore(score);
        hydra.render();
        return { draws, camera: calls.includes("drawImage"), generator: calls.includes("arc") };
      };

      for (const empty of [
        "await initHydra()\ns0.initScreen()\nsrc(s0).out()",
        "s0.initImage('a.png')\nsrc(s0).kaleid(4).out()\n$: s('bd').shape(0.5)",
        "s0.initCam()\nsrc(s1).out()",
        "mySource().out()",
      ]) {
        assert.deepEqual(paint(empty), { draws: false, camera: false, generator: false }, empty);
      }
      assert.deepEqual(paint("s1.initCam()\nsrc(s1).out()"), {
        draws: true,
        camera: true,
        generator: false,
      });
      assert.deepEqual(paint("osc(10).out()"), { draws: true, camera: false, generator: true });
      hydra.destroy();
    } finally {
      g.window = origWin;
    }
  });

  test("Hydra arguments follow the pointer, the clock and lists", (t) => {
    const g = globalThis as unknown as Record<string, unknown>;
    const origWin = g.window;
    const page = new EventTarget();
    g.window = Object.assign(page, { devicePixelRatio: 1 });
    let now = 0;
    t.mock.method(performance, "now", () => now * 1000);
    try {
      const shader: Record<string, number[]> = {};
      const gl: unknown = new Proxy({} as Record<string, unknown>, {
        get: (_, name) => {
          if (name === "getUniformLocation") return (_program: unknown, uniform: string) => uniform;
          if (name === "isContextLost") return () => false;
          if (name !== "uniform4f") return () => gl;
          return (uniform: string, ...values: number[]) => {
            shader[uniform] = values;
          };
        },
      });
      const canvas = {
        clientWidth: 800,
        clientHeight: 600,
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect: () => ({ left: 80, top: 40, width: 800, height: 600 }),
        getContext: () => gl,
      };
      const hydra = new HydraEngine(canvas as unknown as HTMLCanvasElement);
      const paint = (seconds: number) => {
        now = seconds;
        hydra.render();
        const round = (values: number[]) => values.map((n) => Math.round(n * 1e6) / 1e6);
        return { osc: round(shader.u_osc).slice(0, 3), rotate: round(shader.u_xform)[0] };
      };

      hydra.syncScore(`$: n("0 2").scale("C:minor")
        osc(() => mouse.x / width * 40, [0.5, 1.5].smooth(), () => mouse.y / height)
          .rotate(() => Math.sin(time) * 2)
          .out()`);
      assert.deepEqual(paint(1), { osc: [1, 0.5, 0], rotate: 1.682942 });
      page.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 480, clientY: 130 }));
      assert.deepEqual(paint(2), { osc: [20, 1, 0.15], rotate: 1.818595 });

      for (const [list, at, value] of [
        ["[4, 8, 12]", 3, 8],
        ["[4, 8].fast(4)", 0.5, 8],
        ["[4, 8].offset(1.5)", 1, 8],
        ["[4, 8].ease('easeInQuad')", 2, 5],
        ["[1, 2].fit(4, 8)", 2, 8],
      ] as const) {
        hydra.syncScore(`osc(${list}).out()`);
        assert.equal(paint(at).osc[0], value, list);
      }

      paint(10);
      hydra.syncScore("speed = 2; bpm = 60\nosc([4, 8]).rotate(() => time).out()");
      const { rotate } = paint(10);
      assert.deepEqual(paint(10.5), { osc: [8, 0.12, 0.8], rotate: rotate + 1 });
      hydra.syncScore("fps = 2 // slow\ntime = 7\nosc(4).rotate(() => time).out()");
      const times = [10.5, 10.9, 11, 11.4, 11.6, 11.9, 12].map((at) => paint(at).rotate);
      assert.deepEqual(times, [7, 7, 7.5, 7.5, 8.1, 8.1, 8.5]);
      hydra.destroy();
    } finally {
      g.window = origWin;
    }
  });

  test("the code area caps the picture behind it, and hides it when solid", () => {
    assert.equal(pictureStrength(65, 0), 0.65);
    assert.equal(pictureStrength(0, 0), 0);
    assert.equal(pictureStrength(100, 100), 0);
    const steps = [0, 25, 50, 75, 100].map((editor) => pictureStrength(100, editor));
    assert.deepEqual(
      steps.map((strength) => strength.toFixed(2)),
      ["1.00", "0.53", "0.22", "0.05", "0.00"],
    );
  });

  test("IoPrefs persistence validates and round-trips cleanly", () => {
    const store = new Map<string, string>();
    const origLs = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    });
    try {
      const def = loadIoPrefs();
      assert.equal(def.audioInputRaw, true);
      assert.equal(def.trimRecordings, true);
      saveIoPrefs({
        ...def,
        audioOutputId: "dev-out-1",
        midiClockIn: "KeyStep",
        midiClockOut: "Digitakt",
        midiOutDisabled: ["Digitakt"],
        midiOffsetMs: -7,
        midiPortOffsets: { Digitakt: 900, KeyStep: "2" as unknown as number },
        midiInDisabled: ["BrokenPort"],
      });
      const loaded = loadIoPrefs();
      assert.equal(loaded.audioOutputId, "dev-out-1");
      assert.equal(loaded.midiClockIn, "KeyStep");
      assert.equal(loaded.midiClockOut, "", "a port which is off carries no clock");
      assert.equal(loaded.midiOffsetMs, -7);
      assert.deepEqual(loaded.midiPortOffsets, { Digitakt: 500 });
      assert.deepEqual(loaded.midiInDisabled, ["BrokenPort"]);
    } finally {
      if (origLs) Object.defineProperty(globalThis, "localStorage", origLs);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  const TAPE: PerformanceTape = {
    id: 1,
    name: "take",
    createdAt: 0,
    durationMs: 4000,
    cues: [
      { tMs: 1000, kind: "eval", scene: "live", text: "bd" },
      { tMs: 1500, kind: "lane", action: "solo", lane: 0 },
      { tMs: 1800, kind: "slider", sliderId: "s0", value: 3 },
      { tMs: 2000, kind: "eval", scene: "live", text: "sd" },
      { tMs: 2200, kind: "mixer", master: 0.5, orbits: [1], muted: [false], solo: -1 },
      { tMs: 2400, kind: "slider", sliderId: "s0", value: 5 },
      { tMs: 2600, kind: "slider", sliderId: "s0", value: 7 },
    ],
  };

  /** The ids that the engine gives the sliders of a score. */
  function sliderIds(score: string): string[] {
    const { widgets = [] } = createTranspiler(transpilerMod).run(score);
    return widgets.map(({ id }) => id);
  }

  /** A page that writes down what a replay does to it. The player has muted lane 3. */
  function replayPage() {
    const log: string[] = [];
    const say = (text: string) => void log.push(text);
    const host: ReplayHost = {
      onShow: (_tape, { text }) => say(`show ${text}`),
      getText: () => null,
      onPlay: async () => say("play"),
      onStop: () => say("stop"),
      onSlider: (id, value) => say(`slider ${id} ${value}`),
      getDesk: () => ({
        mixer: { orbits: [1], muted: [false], solo: -1 },
        lanes: { muted: new Set([3]), solo: -1 },
      }),
      onMixer: ({ master }) => say(`mixer ${master ?? "own"}`),
      onLanes: ({ muted, solo }) => say(`lanes [${[...muted]}] ${solo}`),
      onClose: () => say("close"),
      onDownloadTape() {},
      onToast: say,
    };
    return { replayer: new PerformanceReplayer(host), take: () => log.splice(0) };
  }

  test("PerformanceRecorder captures cues, and round-trips a session file", () => {
    const store = new Map<string, string>();
    const origLs = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    try {
      const rec = new PerformanceRecorder();
      const text = 's("bd") // é\n  .lpf(slider(400, 100, 900)).gain(slider(1))';
      const [lpf, gain] = sliderIds(text);
      rec.start({ name: "live", text, lang: "strudel" });
      rec.recordSlider(lpf, 420);
      rec.recordSlider(gain, 0.25);
      rec.recordLane("mute", 0, 1);
      rec.recordMixer(0.5, new Array(16).fill(1), new Array(16).fill(false), -1);
      rec.recordEval({ name: "live", text: "s [bd sd]", lang: "mondo" });
      rec.recordStop();
      const tape = rec.stop("live", { sound: "recordings", variant: 0 });
      assert.ok(tape !== null);
      assert.equal(tape.cues.length, 7);
      assert.equal(tape.wavSound, "recordings");

      const file = writeSession(tape);
      // The terminal app plays a slider move as a save of the score with the new number.
      const sources = file.split("\n").flatMap((line) => {
        const { source } = line === "" ? {} : JSON.parse(line);
        return source === undefined ? [] : [Buffer.from(source, "base64").toString()];
      });
      assert.equal(sources[1], text.replace("400", "420"));
      assert.equal(sources[2], text.replace("400", "420").replace("slider(1)", "slider(0.25)"));

      const plain = (cues: readonly PerfCue[]) =>
        cues.map((cue) => (cue.kind === "eval" ? { ...cue, scene: "" } : cue));
      const reimported = parseImportedTape(file);
      assert.deepEqual(plain(reimported.cues), plain(tape.cues));
      assert.equal(reimported.durationMs, tape.durationMs);
      // The page exported this JSON before.
      const older = parseImportedTape(JSON.stringify({ version: 1, ...tape }, null, 2));
      assert.deepEqual(older.cues, tape.cues);
    } finally {
      if (origLs) Object.defineProperty(globalThis, "localStorage", origLs);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test("a session of the terminal app opens as a tape", () => {
    const source = (text: string) => ({ source: Buffer.from(text).toString("base64") });
    const lines = [
      { version: 2, recorded: "2026-12-23T01:28:00Z", keeps: "all-saves-and-diagnostics" },
      { t: 0, kind: "log", line: { engine: "rustel" } },
      { t: 0, kind: "control", fader_db: -20 },
      {
        t: 0.5,
        kind: "save",
        status: "installed",
        ...source('s("bd").lpf(slider(400, 0, 900))\r\n'),
      },
      { t: 1, kind: "save", status: "rejected", error: "no", ...source('s("bd"') },
      {
        t: 2,
        kind: "save",
        status: "installed",
        via: "slider",
        ...source('s("bd").lpf(slider(500, 0, 900))\r\n'),
      },
      { t: 3, kind: "save", status: "installed", via: "stop", ...source("silence") },
      { t: 4, kind: "save", status: "installed", language: "tidal", ...source('d1 $ s "bd"') },
      { t: 5, kind: "save", status: "installed", language: "mini", ...source("bd `sd") },
      { t: 6, kind: "save", status: "installed", ref: 0 },
    ];
    // A crash can cut the last line off.
    const raw = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n{"t":7,"kind":"sa`;
    const tape = parseImportedTape(raw, "gig");
    assert.equal(tape.name, "gig");
    assert.equal(tape.createdAt, Date.UTC(2026, 11, 23, 1, 28));
    const lpf = 's("bd").lpf(slider(400, 0, 900))\n';
    assert.deepEqual(
      tape.cues.map((cue) => {
        if (cue.kind === "eval") return [cue.tMs, cue.text, cue.lang, cue.rewind];
        if (cue.kind === "slider") return [cue.tMs, cue.sliderId, cue.value];
        return [cue.tMs, cue.kind === "mixer" ? cue.master : cue.kind];
      }),
      [
        [0, 0.1],
        [500, lpf, undefined, true],
        [2000, sliderIds(lpf)[0], 500],
        [3000, "stop"],
        [4000, 'd1 $ s "bd"', "tidal", true],
        [5000, "s(`bd \\`sd`)", undefined, undefined],
        [6000, lpf, undefined, undefined],
      ],
    );
    // A save that names no earlier one has no score to play.
    for (const ref of [7, -1, "0", true, null]) {
      const corrupt = lines.map((line) => JSON.stringify("ref" in line ? { ...line, ref } : line));
      assert.throws(() => parseImportedTape(corrupt.join("\n")), /Line 10 /, `${ref}`);
    }
  });

  test("a replay is silent before its first save, plays its last state on, and gives the lanes back", (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
    const { replayer, take } = replayPage();
    replayer.open(TAPE);
    assert.deepEqual(take(), ["show bd", "lanes [] -1", "stop"]);
    t.mock.timers.tick(1000);
    assert.deepEqual(take(), ["show bd", "play"]);
    t.mock.timers.tick(500);
    assert.deepEqual(take(), ["lanes [] 0"]);
    t.mock.timers.tick(3000);
    assert.deepEqual(take().at(-1), 'Finished replaying "take". The last state plays on.');
    replayer.close();
    assert.deepEqual(take(), ["mixer own", "lanes [3] -1", "close"]);
  });

  test("a paused replay shows the code of a moment, and plays from there", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
    const { replayer, take } = replayPage();
    replayer.open(TAPE, false);
    replayer.seek(2800);
    assert.deepEqual(take(), ["show sd"]);
    replayer.play();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(take(), ["show sd", "mixer 0.5", "lanes [] 0", "play", "slider s0 7"]);
    // Another score of the player ends the run, and has the desk of the player.
    replayer.playerPlays(false);
    t.mock.timers.tick(5000);
    assert.deepEqual(take(), ["mixer own", "lanes [3] -1"]);
  });
});
