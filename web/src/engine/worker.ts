// Engine Worker around `engine.wasm`, `transpiler.wasm`, and the locked-down score host.
//
// Startup order: policy proof -> global lockdown -> wasm instantiation.
// All host globals needed by glue are captured at module load before lockdown.
//
// Explicit Worker lifecycle state machine:
//   uninit -> active  (attached with standby=false, runs 10ms turns)
//   uninit -> standby (attached with standby=true, holds pre-transpiled score, lazy transpiler)
//   standby -> active (promoted on primary failure; reads bridge position and resumes turns)
//   uninit -> offline (short-lived WAV render in sandbox, exits on completion)
//   * -> dead         (fatal error or stopped turns)

import type { FromFrame, Position, ToFrame, TraceEvent, WidgetInfo } from "../protocol.ts";
import {
  audioFrame,
  type Bridge,
  CONTROL,
  CONTROL_SEQ,
  CONTROL_WORDS,
  countTurn,
  enter,
  isStopped,
  leave,
  lockWrite,
  openBridge,
  P_PLAYING,
  POSITION_WORDS,
  readPosition,
  ringFree,
  ringPushBatch,
  writePosition,
} from "./bridge.ts";
import { createEvaluator, type Player } from "./evaluate.ts";
import type { ReadyFontMeta, ReadySampleMeta } from "./samples.ts";
import type { PatternObject } from "./score/binding.ts";
import { ALLOWED_GLOBALS, lockdown, requireLockdown } from "./score/lockdown.ts";
import type { SampleSpec } from "./score/names.ts";
import { openScoreHost, type ScoreHost } from "./score/score.ts";
import { createTranspiler, type Transpiled, type Transpiler } from "./transpiler.ts";

const TURN_MS = 10;
const READ_TRIES = 100;
const PROBE = "data:text/javascript,export default 0";
const NO_POLICY =
  "The engine Worker has no content security policy of its own, so the Worker refuses every score. Send the policy header with worker.js.";

type WorkerPhase = "uninit" | "standby" | "active" | "dead";

export type SliderBindings = Record<string, [number, number]>;

export type ToWorker =
  | {
      type: "init";
      engine: WebAssembly.Module;
      transpiler: WebAssembly.Module;
      sampleRate: number;
      standby: boolean;
    }
  | { type: "attach"; buffer: SharedArrayBuffer; standby: boolean; owner: number }
  | { type: "hold"; id: number; text: string; transpiled?: Transpiled }
  | { type: "promote"; id: number; silent: boolean }
  | { type: "installScales"; json: string }
  | { type: "sampleVariantsBatch"; entries: [string, number][] }
  | { type: "sampleReady"; meta: ReadySampleMeta }
  | { type: "fontReady"; meta: ReadyFontMeta }
  | { type: "sampleState"; sound: string; variant: number; state: "absent" | "loading" | "failed" }
  | { type: "clearSamples" }
  | { type: "setSlider"; sliderId: string; value: number }
  | {
      type: "lane";
      action: "mute" | "solo" | "transpose" | "clear";
      lane?: number;
      value?: number;
    }
  | { type: "midiCc"; channel: number; cc: number; value: number }
  | {
      type: "audition";
      sound: string;
      variant?: number;
      notes?: number[];
      stepMs?: number;
      durationMs?: number;
      gain?: number;
      choke?: boolean;
    }
  | { type: "auditionStop" }
  | {
      type: "offlineWav";
      id: number;
      engine: WebAssembly.Module;
      dsp: WebAssembly.Module;
      transpiler: WebAssembly.Module;
      text: string;
      seconds: number;
      sampleRate: number;
      scalesJson?: string | null;
    }
  | Extract<ToFrame, { type: "play" | "set" | "stop" }>;

export type FromWorker =
  | { type: "layout"; recordBytes: number; canonical: Uint8Array }
  | { type: "ready" }
  | { type: "held"; id: number; error?: string }
  | { type: "promoted"; id: number; playing: boolean }
  | {
      type: "done";
      id: number;
      generation: number;
      widgets?: WidgetInfo[];
      miniLocations?: [number, number][];
      cps?: number;
      sampleSpecs?: SampleSpec[];
      sliderBindings?: SliderBindings;
      transpiled?: Transpiled;
    }
  | { type: "traces"; events: TraceEvent[] }
  | { type: "sampleRequests"; items: [string, number][] }
  | { type: "scalesInstalled"; count: number }
  | { type: "wavReady"; id: number; bytes: ArrayBuffer }
  | Extract<FromFrame, { type: "failed" | "fatal" }>;

interface EngineExports {
  memory: WebAssembly.Memory;
  engine_init(sampleRate: number): number;
  engine_scratch(bytes: number): number;
  engine_scratch_ptr(): number;
  engine_set_score(handle: number, frame: number): number;
  engine_set_cps(cps: number, frame: number): void;
  engine_play(frame: number): void;
  engine_stop(): void;
  engine_turn(frame: number, freeRecords: number): number;
  engine_canonical_event(): number;
  engine_position(): void;
  engine_adopt(frame: number): number;
  engine_trace_len(): number;
  engine_trace_ptr(): number;
  engine_set_traces(enabled: number): void;
  engine_install_scales(len: number): number;
  engine_scales_loaded(): number;
  engine_set_sample_variants(nameLen: number, count: number): void;
  engine_register_sample(
    nameLen: number,
    variant: number,
    id: number,
    durationSecs: number,
    transpose: number,
    loopStart: number,
    loopEnd: number,
    hasLoop: number,
    soundfont: number,
  ): void;
  engine_begin_font(): void;
  engine_push_font_zone(
    id: number,
    keyLo: number,
    keyHi: number,
    baseDetune: number,
    durationSecs: number,
    loopStart: number,
    loopEnd: number,
    hasLoop: number,
  ): void;
  engine_commit_font(nameLen: number, variant: number): void;
  engine_set_sample_state(nameLen: number, variant: number, state: number): void;
  engine_clear_samples(): void;
  engine_take_sample_requests(): number;
  engine_set_slider(nameLen: number, value: number): bigint;
  engine_slider_bindings(): number;
  engine_set_lane_mute(lane: number, muted: number): void;
  engine_set_lane_solo(lane: number): void;
  engine_set_lane_transpose(lane: number, semitones: number): void;
  engine_clear_lane_controls(): void;
  engine_set_midi_cc(channel: number, cc: number, value: number): void;
  engine_audition(
    soundLen: number,
    notesLen: number,
    variant: number,
    stepMs: number,
    durationMs: number,
    gain: number,
    choke: number,
    frame: number,
  ): number;
  engine_audition_stop(frame: number): number;
}

interface OfflineDspExports {
  memory: WebAssembly.Memory;
  dsp_init(sampleRate: number, voiceCapacity: number): number;
  dsp_render(frame: number, records: number): number;
  dsp_service_reverb(): number;
}

interface Layout {
  error: number;
  errorLength: number;
  records: number;
  recordBytes: number;
  control: number;
  position: number;
}

// Captured at module load before lockdown removes globals.
const scope = globalThis;
const post = postMessage.bind(scope) as (message: unknown, transfer?: Transferable[]) => void;
const every = setInterval.bind(scope);
const stopEvery = clearInterval.bind(scope);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const Wasm = WebAssembly;

let phase: WorkerPhase = "uninit";
let engine: EngineExports;
let layout: Layout;
let engMemBuf: ArrayBuffer | null = null;
let engBytes = new Uint8Array(0);
let engCtrlView = new Uint32Array(0);
let engPosView = new Uint32Array(0);
let bridge: Bridge;

function ensureEngineViews(): void {
  const buf = engine.memory.buffer;
  if (engMemBuf === buf) return;
  engMemBuf = buf;
  engBytes = new Uint8Array(buf);
  engCtrlView = new Uint32Array(buf, layout.control, CONTROL_WORDS);
  engPosView = new Uint32Array(buf, layout.position, POSITION_WORDS);
}
let owner = 0;
let scoreHost: ScoreHost;
let transpilerModule: WebAssembly.Module;
let transpilerInstance: Transpiler | undefined;
let evaluator: ReturnType<typeof createEvaluator> | undefined;
let silence: PatternObject;
let turning: ReturnType<typeof every> | undefined;
let policy = false;
let stops = 0;

function send(message: FromWorker, transfer?: Transferable[]): void {
  if (transfer !== undefined) {
    post(message, transfer);
  } else {
    post(message);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function policyHolds(): Promise<boolean> {
  try {
    await import(PROBE);
    return false;
  } catch {
    return true;
  }
}

const secured = (async () => {
  policy = await policyHolds();
  try {
    lockdown(scope, ALLOWED_GLOBALS);
  } catch {
    // `requireLockdown` refuses every score.
  }
})();

function refusal(): string | null {
  if (!policy) return NO_POLICY;
  try {
    requireLockdown(scope);
    return null;
  } catch (error) {
    return errorText(error);
  }
}

function bytesAt(address: number, length: number): Uint8Array {
  ensureEngineViews();
  return engBytes.subarray(address, address + length);
}

function writeScratchStr(
  text: string,
  target: Pick<EngineExports, "engine_scratch" | "memory"> = engine,
): number {
  const bytes = encoder.encode(text);
  const ptr = target.engine_scratch(bytes.length);
  new Uint8Array(target.memory.buffer, ptr, bytes.length).set(bytes);
  return bytes.length;
}

function parseJsonBytes<T>(len: number, ptr = 0): T | null {
  if (len <= 2) return null;
  try {
    return JSON.parse(decoder.decode(bytesAt(ptr || engine.engine_scratch_ptr(), len))) as T;
  } catch {
    return null;
  }
}

function engineError(): string {
  const length = new Uint32Array(engine.memory.buffer, layout.errorLength, 1)[0];
  return decoder.decode(bytesAt(layout.error, length));
}

const makePlayer = (eng: EngineExports, onErr: () => string): Player => ({
  setCps: (cps, frame) => eng.engine_set_cps(cps, frame),
  setScore: (handle, frame) => (eng.engine_set_score(handle, frame) >= 0 ? null : onErr()),
});

const ensureTranspiler = (): Transpiler =>
  (transpilerInstance ??= createTranspiler(transpilerModule));

async function init(message: Extract<ToWorker, { type: "init" }>): Promise<void> {
  await secured;
  transpilerModule = message.transpiler;
  scoreHost = await openScoreHost(message.engine);
  silence = scoreHost.surface.scope.silence as PatternObject;
  engine = scoreHost.binding.exports as unknown as EngineExports;
  const address = engine.engine_init(message.sampleRate);
  if (address === 0) {
    throw new Error("the engine refused the sample rate");
  }
  const fields = new Uint32Array(engine.memory.buffer, address, 10);
  layout = {
    error: fields[2],
    errorLength: address + 3 * 4,
    records: fields[4],
    recordBytes: fields[5],
    control: fields[7],
    position: fields[9],
  };
  evaluator = createEvaluator({
    transpiler: ensureTranspiler,
    host: scoreHost,
    player: makePlayer(engine, engineError),
    frame: () => audioFrame(bridge),
  });
  // Active Worker instantiates transpiler immediately; standby instantiates lazily on promotion.
  if (!message.standby) ensureTranspiler();
  const canonical = bytesAt(engine.engine_canonical_event(), layout.recordBytes).slice();
  send({ type: "layout", recordBytes: layout.recordBytes, canonical });
}

function generation(): number {
  ensureEngineViews();
  return engCtrlView[0];
}

function readSliderBindings(): SliderBindings {
  return parseJsonBytes<SliderBindings>(engine.engine_slider_bindings()) ?? {};
}

function turn(): void {
  const count = engine.engine_turn(audioFrame(bridge), ringFree(bridge));
  if (!enter(bridge, owner)) {
    stopTurns();
    return;
  }
  let playing = false;
  try {
    ensureEngineViews();
    lockWrite(bridge.words, CONTROL_SEQ, CONTROL, engCtrlView);
    writePosition(bridge, engPosView);
    playing = engPosView[P_PLAYING] !== 0;
    if (count > 0 && !ringPushBatch(bridge, engBytes, layout.records, count)) {
      throw new Error("the ring overflowed");
    }
    countTurn(bridge);
  } finally {
    leave(bridge, owner);
  }

  if (!playing && count === 0) return;

  // Drain bounded visual/MIDI/log trace events for this turn.
  const events = parseJsonBytes<TraceEvent[]>(engine.engine_trace_len(), engine.engine_trace_ptr());
  if (events !== null && events.length > 0) send({ type: "traces", events });

  // Drain missing sample requests for the frame sample manager.
  drainSampleRequests();
}

function drainSampleRequests(): void {
  const items = parseJsonBytes<[string, number][]>(engine.engine_take_sample_requests());
  if (items !== null && items.length > 0) send({ type: "sampleRequests", items });
}

type PendingAudition = Extract<ToWorker, { type: "audition" }>;
let pendingAudition: PendingAudition | null = null;

function runAudition(msg: PendingAudition): void {
  if (phase !== "active") return;
  const sBytes = encoder.encode(msg.sound);
  const nBytes = encoder.encode(msg.notes?.join(",") ?? "");
  const ptr = engine.engine_scratch(sBytes.length + nBytes.length);
  ensureEngineViews();
  engBytes.set(sBytes, ptr);
  engBytes.set(nBytes, ptr + sBytes.length);
  const variant = msg.variant === undefined ? 0xffff_ffff : Math.max(0, msg.variant | 0);
  const rc = engine.engine_audition(
    sBytes.length,
    nBytes.length,
    variant,
    msg.stepMs ?? 0,
    msg.durationMs ?? 520,
    msg.gain ?? 0.85,
    msg.choke === false ? 0 : 1,
    audioFrame(bridge),
  );
  if (rc === 2) {
    pendingAudition = msg;
    drainSampleRequests();
  } else {
    pendingAudition = null;
  }
  turn();
}

function startTurns(): void {
  turning = every(() => {
    try {
      turn();
    } catch (error) {
      crash(error);
    }
  }, TURN_MS);
}

function stopTurns(): void {
  if (turning !== undefined) stopEvery(turning);
  turning = undefined;
}

function fail(id: number, error: string, position?: Position): void {
  send({ type: "failed", id, error, position });
}

async function evaluate(message: Extract<ToWorker, { type: "play" | "set" }>): Promise<void> {
  const reason = refusal();
  if (reason !== null || evaluator === undefined) {
    fail(message.id, reason ?? NO_POLICY);
    return;
  }
  const before = stops;
  const outcome = await evaluator(message.text);
  if (!outcome.ok) {
    fail(message.id, outcome.error, outcome.position);
    return;
  }
  if (message.type === "play") {
    if (stops !== before) {
      fail(message.id, "The sound was stopped while the score ran.");
      return;
    }
    engine.engine_play(audioFrame(bridge));
  }
  turn();
  send({
    type: "done",
    id: message.id,
    generation: generation(),
    widgets: outcome.widgets,
    miniLocations: outcome.miniLocations,
    cps: outcome.cps,
    sampleSpecs: outcome.sampleSpecs,
    sliderBindings: readSliderBindings(),
    transpiled: outcome.transpiled,
  });
}

async function hold(message: Extract<ToWorker, { type: "hold" }>): Promise<void> {
  const reason = refusal();
  if (reason !== null || evaluator === undefined) {
    send({ type: "held", id: message.id, error: reason ?? NO_POLICY });
    return;
  }
  const outcome = await evaluator(message.text, message.transpiled);
  send({ type: "held", id: message.id, error: outcome.ok ? undefined : outcome.error });
}

function promote(message: Extract<ToWorker, { type: "promote" }>): void {
  const frame = audioFrame(bridge);
  if (message.silent) engine.engine_set_score(silence.handle, frame);
  const words = new Int32Array(POSITION_WORDS);
  let whole = false;
  for (let tries = 0; tries < READ_TRIES && !whole; tries += 1) {
    whole = readPosition(bridge, words);
  }
  if (!whole) throw new Error("the position is not whole");
  if (isStopped(bridge)) words[P_PLAYING] = 0;
  ensureEngineViews();
  engPosView.set(words);
  if (engine.engine_adopt(frame) < 0) throw new Error(engineError());
  phase = "active";
  ensureTranspiler();
  startTurns();
  turn();
  send({ type: "promoted", id: message.id, playing: words[P_PLAYING] !== 0 });
}

function encodeWavPcm16(samples: Float32Array, sampleRate: number, channels: number): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, 36 + dataBytes, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint32(20, 1 | (channels << 16), true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint32(32, (channels * 2) | (16 << 16), true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, dataBytes, true);
  // Direct Int16Array bulk write on little-endian platforms (4x faster than DataView.setInt16).
  const pcm16 = new Int16Array(buf, 44, samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    if (s <= -1) pcm16[i] = -32768;
    else if (s >= 1) pcm16[i] = 32767;
    else pcm16[i] = s < 0 ? (s * 32768 - 0.5) | 0 : (s * 32767 + 0.5) | 0;
  }
  return buf;
}

/** Sandboxed faster-than-real-time offline WAV renderer using fresh engine + dsp instances. */
async function renderOfflineWav(message: Extract<ToWorker, { type: "offlineWav" }>): Promise<void> {
  await secured;
  const reason = refusal();
  if (reason !== null) {
    fail(message.id, reason);
    return;
  }
  const sr = Math.max(8000, Math.min(96000, Math.trunc(Number(message.sampleRate) || 48000)));
  const duration = Math.max(0.5, Math.min(120, Number(message.seconds) || 8));
  const host = await openScoreHost(message.engine);
  const eng = host.binding.exports as unknown as EngineExports;
  const engAddr = eng.engine_init(sr);
  if (engAddr === 0) throw new Error("engine init failed");
  // Skip JSON trace encoding during offline WAV export.
  eng.engine_set_traces(0);
  if (message.scalesJson) eng.engine_install_scales(writeScratchStr(message.scalesJson, eng));
  const ef = new Uint32Array(eng.memory.buffer, engAddr, 10);
  const engRecords = ef[4];
  const recordBytes = ef[5];
  const engControl = ef[7];

  const tp = createTranspiler(message.transpiler);
  const evalFn = createEvaluator({
    transpiler: tp,
    host,
    player: makePlayer(eng, () => "score rejected"),
    frame: () => 0,
  });
  const outcome = await evalFn(message.text);
  if (!outcome.ok) {
    fail(message.id, outcome.error, outcome.position);
    return;
  }
  eng.engine_play(0);

  const dsp = new Wasm.Instance(message.dsp, {}).exports as unknown as OfflineDspExports;
  const dspAddr = dsp.dsp_init(sr, 64);
  if (dspAddr === 0) throw new Error("dsp init failed");
  const df = new Uint32Array(dsp.memory.buffer, dspAddr, 10);
  const dspInbox = df[1];
  const dspControl = df[2];
  const dspOutput = df[3];
  const dspReverbNeed = df[9];

  const totalFrames = Math.ceil(duration * sr);
  const totalQuanta = Math.ceil(totalFrames / 128);
  const out = new Float32Array(totalQuanta * 128 * 2);

  // Hoist TypedArray views out of the inner quantum loop (rebuild only if wasm grows).
  let engBuf: ArrayBuffer | null = null;
  let ctrlSrc!: Uint32Array;
  let engU8!: Uint8Array;
  let dspBuf: ArrayBuffer | null = null;
  let ctrlDst!: Uint32Array;
  let dspU8!: Uint8Array;
  let revNeed!: Uint32Array;
  let mixView!: Float32Array;

  const syncEng = () => {
    if (eng.memory.buffer !== engBuf) {
      engBuf = eng.memory.buffer;
      ctrlSrc = new Uint32Array(engBuf, engControl, CONTROL_WORDS);
      engU8 = new Uint8Array(engBuf);
    }
  };
  const syncDsp = () => {
    if (dsp.memory.buffer !== dspBuf) {
      dspBuf = dsp.memory.buffer;
      ctrlDst = new Uint32Array(dspBuf, dspControl, CONTROL_WORDS + 1);
      dspU8 = new Uint8Array(dspBuf);
      revNeed = new Uint32Array(dspBuf, dspReverbNeed, 1);
      mixView = new Float32Array(dspBuf, dspOutput, 256);
    }
  };
  syncEng();
  syncDsp();

  for (let q = 0; q < totalQuanta; q += 1) {
    const frame = q * 128;
    let count = 0;
    if ((q & 15) === 0) {
      count = eng.engine_turn(frame, 64);
      syncEng();
      ctrlDst.set(ctrlSrc, 0);
      ctrlDst[CONTROL_WORDS] = 0;
      if (count > 0) {
        dspU8.set(engU8.subarray(engRecords, engRecords + count * recordBytes), dspInbox);
      }
    }
    dsp.dsp_render(frame, count);
    if (revNeed[0] !== 0) {
      dsp.dsp_service_reverb();
      syncDsp();
    }
    out.set(mixView, q * 256);
  }

  const trimmed = out.subarray(0, totalFrames * 2);
  const wav = encodeWavPcm16(trimmed, sr, 2);
  send({ type: "wavReady", id: message.id, bytes: wav }, [wav]);
}

function retryAudition(sound: string): void {
  if (pendingAudition !== null && pendingAudition.sound === sound) {
    const retry = pendingAudition;
    pendingAudition = null;
    runAudition(retry);
  }
}

function crash(error: unknown): void {
  stopTurns();
  phase = "dead";
  send({ type: "fatal", error: errorText(error) });
}

function runFast(message: ToWorker): boolean {
  if (message.type === "audition") {
    runAudition(message);
  } else if (message.type === "auditionStop") {
    pendingAudition = null;
    if (phase === "active") {
      engine.engine_audition_stop(audioFrame(bridge));
      turn();
    }
  } else if (message.type === "setSlider") {
    engine.engine_set_slider(writeScratchStr(message.sliderId), message.value);
  } else {
    return false;
  }
  return true;
}

async function handle(message: ToWorker): Promise<void> {
  if (runFast(message)) return;
  switch (message.type) {
    case "init":
      await init(message);
      break;
    case "attach":
      bridge = openBridge(message.buffer, layout.recordBytes);
      owner = message.owner;
      phase = message.standby ? "standby" : "active";
      if (!message.standby) {
        turn();
        startTurns();
      }
      send({ type: "ready" });
      break;
    case "hold":
      await hold(message);
      break;
    case "promote":
      promote(message);
      break;
    case "set":
    case "play":
      await evaluate(message);
      break;
    case "installScales": {
      if (engine.engine_scales_loaded() === 0) {
        const len = writeScratchStr(message.json);
        const count = engine.engine_install_scales(len);
        if (count >= 0) send({ type: "scalesInstalled", count });
      }
      break;
    }
    case "sampleVariantsBatch": {
      const entries = message.entries;
      for (let i = 0; i < entries.length; i += 1) {
        const len = writeScratchStr(entries[i][0]);
        engine.engine_set_sample_variants(len, entries[i][1]);
      }
      break;
    }
    case "sampleReady": {
      const m = message.meta;
      const len = writeScratchStr(m.sound);
      engine.engine_register_sample(len, m.variant, m.id, m.durationSecs, 0, 0, 0, 0, 0);
      retryAudition(m.sound);
      break;
    }
    case "fontReady": {
      const f = message.meta;
      engine.engine_begin_font();
      for (const z of f.zones) {
        engine.engine_push_font_zone(
          z.id,
          z.keyLo,
          z.keyHi,
          z.baseDetune,
          z.durationSecs,
          z.loopStart,
          z.loopEnd,
          z.hasLoop ? 1 : 0,
        );
      }
      const len = writeScratchStr(f.sound);
      engine.engine_commit_font(len, f.variant);
      retryAudition(f.sound);
      break;
    }
    case "sampleState": {
      const len = writeScratchStr(message.sound);
      const code = message.state === "loading" ? 1 : message.state === "failed" ? 3 : 0;
      engine.engine_set_sample_state(len, message.variant, code);
      break;
    }
    case "clearSamples":
      engine.engine_clear_samples();
      break;
    case "lane":
      if (message.action === "mute" && message.lane !== undefined) {
        engine.engine_set_lane_mute(message.lane, message.value ? 1 : 0);
      } else if (message.action === "solo") {
        engine.engine_set_lane_solo(message.lane ?? -1);
      } else if (message.action === "transpose" && message.lane !== undefined) {
        engine.engine_set_lane_transpose(message.lane, Math.trunc(message.value ?? 0));
      } else if (message.action === "clear") {
        engine.engine_clear_lane_controls();
      }
      break;
    case "midiCc":
      engine.engine_set_midi_cc(message.channel, message.cc, message.value);
      break;
    case "offlineWav":
      await renderOfflineWav(message);
      break;
  }
}

let line: Promise<void> = Promise.resolve();

addEventListener("message", (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  if (message.type === "stop") {
    stops += 1;
    engine?.engine_stop();
    return;
  }
  if (phase === "dead") return;
  // Zero-queue synchronous fast path for low-latency interactive controls while active.
  if (phase === "active") {
    try {
      if (runFast(message)) return;
    } catch (error) {
      crash(error);
      return;
    }
  }
  line = line.then(() => handle(message)).catch(crash);
});
