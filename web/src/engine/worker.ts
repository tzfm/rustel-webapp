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

import {
  BUNDLED_STRETCH_VARIANT,
  type ExportLength,
  type FromFrame,
  type Position,
  type ToFrame,
  type TraceEvent,
  type WidgetInfo,
} from "../protocol.ts";
import {
  audioFrame,
  type Bridge,
  bitsFloat,
  CONTROL,
  CONTROL_SEQ,
  CONTROL_WORDS,
  countTurn,
  enter,
  errText,
  isStopped,
  leave,
  lockWrite,
  MAX_ORBITS,
  MX_LIMIT_CEILING,
  MX_LIMIT_FLAGS,
  MX_MASTER,
  MX_ORBITS,
  openBridge,
  P_PLAYING,
  POSITION_WORDS,
  readPosition,
  ringFree,
  ringPushBatch,
  wordsValue,
  writePosition,
} from "./bridge.ts";
import { createEvaluator, type Player } from "./evaluate.ts";
import type {
  OfflineFontPcm,
  OfflineSamplePcm,
  OfflineStretch,
  ReadyFontMeta,
  ReadySampleMeta,
  ReadyStretchMeta,
  SampleRequest,
} from "./samples.ts";
import type { PatternObject } from "./score/binding.ts";
import { ALLOWED_GLOBALS, lockdown, requireLockdown } from "./score/lockdown.ts";
import type { SampleSpec } from "./score/names.ts";
import { openScoreHost, type ScoreHost } from "./score/score.ts";
import { createStage, INBOX_RECORDS } from "./stage.ts";
import { createStretchRenderer } from "./stretch.ts";
import { createTranspiler, type Transpiled, type Transpiler } from "./transpiler.ts";

const TURN_MS = 10;
const READ_TRIES = 100;
const PROBE = "data:text/javascript,export default 0";
const NO_POLICY = "Worker has no content security policy.";
const MAX_EXPORT_SECS = 120;

type WorkerPhase = "uninit" | "standby" | "active" | "dead";

export type SliderBindings = Record<string, [number, number]>;

export type ToWorker =
  | { type: "init"; e: WebAssembly.Module; t: WebAssembly.Module; sr: number; sb: boolean }
  | { type: "at"; b: SharedArrayBuffer; sb: boolean; o: number }
  | { type: "hd"; id: number; text: string; tp?: Transpiled }
  | { type: "pr"; id: number; s: boolean }
  | { type: "is"; json: string }
  | { type: "vb"; e: [string, number][] }
  | { type: "sr"; m: ReadySampleMeta }
  | { type: "fr"; m: ReadyFontMeta }
  | { type: "xs"; m: ReadyStretchMeta }
  | {
      type: "xs2";
      sound: string;
      variant: number;
      ratio: number;
      begin: number;
      end: number;
      state: "absent" | "loading" | "failed";
    }
  | { type: "ss"; sound: string; variant: number; state: "absent" | "loading" | "failed" }
  | { type: "cs" }
  | { type: "sl"; sliderId: string; value: number }
  | {
      type: "lane";
      action: "mute" | "solo" | "transpose" | "clear";
      lane?: number;
      value?: number;
    }
  | { type: "cps"; cps: number }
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
      type: "ow";
      id: number;
      e: WebAssembly.Module;
      d: WebAssembly.Module;
      t: WebAssembly.Module;
      text: string;
      length: ExportLength;
      sr: number;
      sj?: string | null;
      mx?: Int32Array;
      rp?: ToWorker[];
    }
  | {
      type: "or";
      samples: OfflineSamplePcm[];
      fonts: OfflineFontPcm[];
      stretches: OfflineStretch[];
      stretchModule?: WebAssembly.Module;
      variants: [string, number][];
    }
  | Extract<ToFrame, { type: "play" | "set" | "stop" | "midi" }>;

export type FromWorker =
  | { type: "ly"; rb: number; cn: Uint8Array }
  | { type: "ry" }
  | { type: "hl"; id: number; error?: string }
  | { type: "pd"; id: number; playing: boolean; sb: SliderBindings }
  | {
      type: "done";
      id: number;
      generation: number;
      widgets?: WidgetInfo[];
      miniLocations?: [number, number][];
      cps?: number;
      ss?: SampleSpec[];
      ba?: unknown[];
      sb?: SliderBindings;
      tp?: Transpiled;
    }
  | { type: "traces"; events: TraceEvent[] }
  | { type: "generation"; generation: number; frame: number }
  | { type: "sq"; items: SampleRequest[] }
  | { type: "on"; ss: SampleSpec[]; ba?: unknown[]; items: SampleRequest[] }
  | { type: "si"; count: number }
  | { type: "wavReady"; id: number; bytes: ArrayBuffer; refused: string[] }
  | Extract<FromFrame, { type: "failed" | "fatal" }>;

interface EngineExports {
  memory: WebAssembly.Memory;
  engine_init(sampleRate: number): number;
  engine_scratch(bytes: number): number;
  engine_scratch_ptr(): number;
  engine_check_score(handle: number, cps: number): number;
  engine_set_score(handle: number, frame: number): number;
  engine_set_cps(cps: number, frame: number): void;
  engine_cycle_frame(cycle: number): number;
  engine_play(frame: number): number;
  engine_stop(): void;
  engine_turn(frame: number, freeRecords: number): number;
  engine_canonical_event(): number;
  engine_position(): void;
  engine_adopt(frame: number): number;
  engine_trace_len(): number;
  engine_trace_ptr(): number;
  engine_set_traces(enabled: number): void;
  engine_set_end(frame: number): void;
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
    previewBegin: number,
  ): void;
  engine_register_stretched_sample(
    nameLen: number,
    variant: number,
    ratio: number,
    begin: number,
    end: number,
    id: number,
    durationSecs: number,
  ): void;
  engine_set_stretched_state(
    nameLen: number,
    variant: number,
    ratio: number,
    begin: number,
    end: number,
    state: number,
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
  engine_set_slider(nameLen: number, value: number, frame: number): bigint;
  engine_midi(namesLen: number, move: number, frame: number): void;
  engine_slider_bindings(): number;
  engine_set_lane_mute(lane: number, muted: number): void;
  engine_set_lane_solo(lane: number): void;
  engine_set_lane_transpose(lane: number, semitones: number): void;
  engine_clear_lane_controls(): void;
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
  dsp_set_limiter(flags: number, ceilingDb: number): void;
  dsp_sample_begin(id: number, sampleRate: number, channels: number, totalSamples: number): number;
  dsp_sample_commit(id: number): number;
  dsp_sample_pcm(id: number): number;
  dsp_sample_frames(id: number): number;
  dsp_sample_channels(id: number): number;
  dsp_sample_rate(id: number): number;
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
let errPtr = 0;
let errLenPtr = 0;
let recPtr = 0;
let recBytes = 0;
let ctrlPtr = 0;
let posPtr = 0;
let engMemBuf: ArrayBuffer | null = null;
let engBytes!: Uint8Array;
let engCtrlView!: Uint32Array;
let engPosView!: Uint32Array;
let bridge: Bridge;

function ensureEngineViews(): void {
  const buf = engine.memory.buffer;
  if (engMemBuf === buf) return;
  engMemBuf = buf;
  engBytes = new Uint8Array(buf);
  engCtrlView = new Uint32Array(buf, ctrlPtr, CONTROL_WORDS);
  engPosView = new Uint32Array(buf, posPtr, POSITION_WORDS);
}
let owner = 0;
let scoreHost: ScoreHost;
let transpilerModule: WebAssembly.Module;
let transpilerInstance: Transpiler | undefined;
let evaluator: ReturnType<typeof createEvaluator> | undefined;
let silence: PatternObject;
let silenceHandle = 0;
let turning: ReturnType<typeof every> | undefined;
let policy = false;
let stops = 0;
let lastGen = 0;

function send(message: FromWorker, transfer?: Transferable[]): void {
  if (transfer) post(message, transfer);
  else post(message);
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
    return errText(error);
  }
}

function bytesAt(address: number, length: number): Uint8Array {
  ensureEngineViews();
  return engBytes.subarray(address, address + length);
}

function writeScratchStr(text: string): number {
  const bytes = encoder.encode(text);
  bytesAt(engine.engine_scratch(bytes.length), bytes.length).set(bytes);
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

let offlineWaiter: ((reply: Extract<ToWorker, { type: "or" }>) => void) | null = null;

function engineError(): string {
  const length = new Uint32Array(engine.memory.buffer, errLenPtr, 1)[0];
  return decoder.decode(bytesAt(errPtr, length));
}

const errorOf = (code: number): string | null => (code >= 0 ? null : engineError());

const makePlayer = (eng: EngineExports): Player => ({
  setCps: (cps, frame) => eng.engine_set_cps(cps, frame),
  setScore: (handle, frame) => errorOf(eng.engine_set_score(handle, frame)),
});

const ensureTranspiler = (): Transpiler =>
  (transpilerInstance ??= createTranspiler(transpilerModule));

async function init(message: Extract<ToWorker, { type: "init" }>): Promise<void> {
  await secured;
  transpilerModule = message.t;
  scoreHost = await openScoreHost(message.e, ensureTranspiler);
  silence = scoreHost.surface.scope.silence as PatternObject;
  silenceHandle = scoreHost.binding.handleOf(silence);
  engine = scoreHost.binding.exports as unknown as EngineExports;
  const address = engine.engine_init(message.sr);
  if (address === 0) {
    throw new Error("the engine refused the sample rate");
  }
  const fields = new Uint32Array(engine.memory.buffer, address, 10);
  errPtr = fields[2];
  errLenPtr = address + 12;
  recPtr = fields[4];
  recBytes = fields[5];
  ctrlPtr = fields[7];
  posPtr = fields[9];
  evaluator = createEvaluator({
    transpiler: ensureTranspiler,
    host: scoreHost,
    player: {
      ...makePlayer(engine),
      check: (handle, cps = 0) => errorOf(engine.engine_check_score(handle, cps)),
    },
    frame: () => audioFrame(bridge),
  });
  // Active Worker instantiates transpiler immediately; standby instantiates lazily on promotion.
  if (!message.sb) ensureTranspiler();
  const cn = bytesAt(engine.engine_canonical_event(), recBytes).slice();
  send({ type: "ly", rb: recBytes, cn });
}

function generation(): number {
  ensureEngineViews();
  return engCtrlView[0];
}

function readSliderBindings(): SliderBindings {
  return parseJsonBytes<SliderBindings>(engine.engine_slider_bindings()) ?? {};
}

function turn(notifyGen = true): void {
  const count = engine.engine_turn(audioFrame(bridge), ringFree(bridge));
  if (!enter(bridge, owner)) {
    stopTurns();
    return;
  }
  let playing = false;
  let nextGen = lastGen;
  let nextTakeover = 0;
  try {
    ensureEngineViews();
    nextGen = engCtrlView[0];
    nextTakeover = wordsValue(engCtrlView, 2);
    lockWrite(bridge.words, CONTROL_SEQ, CONTROL, engCtrlView);
    writePosition(bridge, engPosView);
    playing = engPosView[P_PLAYING] !== 0;
    if (count > 0 && !ringPushBatch(bridge, engBytes, recPtr, count)) {
      throw new Error("the ring overflowed");
    }
    countTurn(bridge);
  } finally {
    leave(bridge, owner);
  }

  if (nextGen !== lastGen) {
    lastGen = nextGen;
    if (notifyGen) send({ type: "generation", generation: nextGen, frame: nextTakeover });
  }

  if (!playing && count === 0) return;

  // Drain bounded visual/MIDI/log trace events for this turn.
  const events = turnTraces();
  if (events?.length) send({ type: "traces", events });

  // The answer to an evaluation names its packs, and it goes before the sounds they hold.
  if (notifyGen) drainSampleRequests();
}

const turnTraces = () =>
  parseJsonBytes<TraceEvent[]>(engine.engine_trace_len(), engine.engine_trace_ptr());

const takeSampleReqs = () => parseJsonBytes<SampleRequest[]>(engine.engine_take_sample_requests());

function drainSampleRequests(): void {
  const items = takeSampleReqs();
  if (items?.length) send({ type: "sq", items });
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

async function evaluate(
  message: Extract<ToWorker, { type: "play" | "set" }>,
  before: number,
): Promise<void> {
  const reason = refusal();
  if (reason !== null || evaluator === undefined) {
    fail(message.id, reason ?? NO_POLICY);
    return;
  }
  if (message.type === "play" && stops !== before) {
    fail(message.id, "The sound was stopped while the score ran.");
    return;
  }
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
  turn(false);
  send({
    type: "done",
    id: message.id,
    generation: generation(),
    widgets: outcome.widgets,
    miniLocations: outcome.miniLocations,
    cps: outcome.cps,
    ss: outcome.sampleSpecs,
    ba: outcome.bankAliases,
    sb: readSliderBindings(),
    tp: outcome.transpiled,
  });
  if (outcome.preload.length) send({ type: "sq", items: outcome.preload });
}

async function hold(message: Extract<ToWorker, { type: "hd" }>): Promise<void> {
  const reason = refusal();
  if (reason !== null || evaluator === undefined) {
    send({ type: "hl", id: message.id, error: reason ?? NO_POLICY });
    return;
  }
  const outcome = await evaluator(message.text, message.tp);
  send({ type: "hl", id: message.id, error: outcome.ok ? undefined : outcome.error });
}

function promote(message: Extract<ToWorker, { type: "pr" }>): void {
  const frame = audioFrame(bridge);
  if (message.s && engine.engine_set_score(silenceHandle, frame) < 0) {
    throw new Error(engineError());
  }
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
  turn(false);
  send({
    type: "pd",
    id: message.id,
    playing: words[P_PLAYING] !== 0,
    sb: readSliderBindings(),
  });
}

/** Sandboxed faster-than-real-time offline WAV renderer using fresh engine + dsp instances. */
async function renderOfflineWav(message: Extract<ToWorker, { type: "ow" }>): Promise<void> {
  await secured;
  const reason = refusal();
  if (reason !== null) {
    fail(message.id, reason);
    return;
  }
  const sr = Math.min(96000, Math.max(8000, message.sr | 0 || 48000));
  const { length } = message;
  const tp = createTranspiler(message.t);
  const host = await openScoreHost(message.e, () => tp);
  engine = host.binding.exports as unknown as EngineExports;
  const engAddr = engine.engine_init(sr);
  if (engAddr === 0) throw new Error("engine init failed");
  // No page follows the notes of a file.
  engine.engine_set_traces(0);
  if (message.sj) engine.engine_install_scales(writeScratchStr(message.sj));
  const ef = new Uint32Array(engine.memory.buffer, engAddr, 10);
  errPtr = ef[2];
  errLenPtr = engAddr + 12;
  const engRecords = ef[4];
  const recordBytes = ef[5];
  ctrlPtr = ef[7];
  posPtr = ef[9];
  engMemBuf = null;

  const evalFn = createEvaluator({
    transpiler: tp,
    host,
    player: makePlayer(engine),
    frame: () => 0,
  });
  const outcome = await evalFn(message.text);
  if (!outcome.ok) {
    fail(message.id, outcome.error, outcome.position);
    return;
  }
  if (message.rp) for (const m of message.rp) await handle(m);

  const dsp = new Wasm.Instance(message.d, {}).exports as unknown as OfflineDspExports;
  const dspAddr = dsp.dsp_init(sr, 128);
  if (dspAddr === 0) throw new Error("dsp init failed");
  const df = new Uint32Array(dsp.memory.buffer, dspAddr, 16);
  const [, dspInbox, dspControl, dspOutput, , , dspOrbitGains, dspMasterGain, , dspReverbNeed] = df;
  const recordFrame = df[15] >>> 2;

  let nextSlot = 1;
  const installPcm = (sampleRate: number, channels: number, pcm: Float32Array): number => {
    const id = nextSlot++;
    if (id > 2047) return 0;
    const ptr = dsp.dsp_sample_begin(id, sampleRate, channels, pcm.length);
    if (ptr === 0) return 0;
    new Float32Array(dsp.memory.buffer, ptr, pcm.length).set(pcm);
    return dsp.dsp_sample_commit(id) >= 0 ? id : 0;
  };
  const installed = new Map<string, number>();
  const stretchedBodies = new Set<string>();
  const fontsDone = new Set<string>();
  let renderStretch: ReturnType<typeof createStretchRenderer> | undefined;
  const fetchAndApply = async (ss: SampleSpec[], items: SampleRequest[], ba?: unknown[]) => {
    const reply = await new Promise<Extract<ToWorker, { type: "or" }>>((resolve) => {
      offlineWaiter = resolve;
      send({ type: "on", ss, ba, items });
    });
    if (reply.variants.length > 0) {
      await handle({ type: "vb", e: reply.variants });
    }
    let installedNow = 0;
    for (const s of reply.samples) {
      const key = `${s.sound}:${s.variant}`;
      if (installed.has(key)) continue;
      const id = installPcm(s.sr, s.ch, s.pcm);
      if (id > 0) {
        installed.set(key, id);
        installedNow += 1;
        await handle({ type: "sr", m: { ...s, id, bytes: 0, previewBegin: 0 } });
      }
    }
    for (const f of reply.fonts) {
      const key = `${f.sound}:${f.variant}`;
      if (fontsDone.has(key)) continue;
      const zones = f.zones
        .map((z) => ({ ...z, id: installPcm(z.sr, z.ch, z.pcm) }))
        .filter((z) => z.id > 0);
      if (zones.length > 0) {
        fontsDone.add(key);
        installedNow += 1;
        await handle({ type: "fr", m: { ...f, zones } });
      }
    }
    if (reply.stretchModule) renderStretch ??= createStretchRenderer(reply.stretchModule);
    for (const st of reply.stretches) {
      const key = `${st.sound}:${st.variant}#${st.ratio}:${st.begin}:${st.end}`;
      if (stretchedBodies.has(key)) continue;
      // The bundled `bd` lives in slot 0 of every renderer.
      const sourceId =
        st.variant === BUNDLED_STRETCH_VARIANT ? 0 : installed.get(`${st.sound}:${st.variant}`);
      if (sourceId === undefined || !renderStretch) continue;
      const ch = dsp.dsp_sample_channels(sourceId);
      const frames = dsp.dsp_sample_frames(sourceId);
      const ptr = dsp.dsp_sample_pcm(sourceId);
      if (!ptr || !frames || !ch) continue;
      const pcm = new Float32Array(dsp.memory.buffer, ptr, frames * ch);
      const body = renderStretch({ ...st, pcm, ch, sr: dsp.dsp_sample_rate(sourceId) }, sr);
      if (!body) continue;
      const id = installPcm(body.sr, body.ch, body.pcm);
      if (!id) continue;
      const ds = body.pcm.length / body.ch / body.sr;
      stretchedBodies.add(key);
      installedNow += 1;
      await handle({
        type: "xs",
        m: { ...st, id, ds, sr: body.sr, ch: body.ch, bytes: body.pcm.byteLength },
      });
    }
    return installedNow;
  };

  if (outcome.sampleSpecs.length > 0 || outcome.bankAliases?.length) {
    await fetchAndApply(outcome.sampleSpecs, [], outcome.bankAliases);
  }
  // Cycle 0 comes after a lead, in which the reverb gets ready. The file starts at cycle 0.
  let first = 0;
  let frames = 0;
  const maxFrames = MAX_EXPORT_SECS * sr;
  const measure = () => {
    frames =
      "cycles" in length
        ? engine.engine_cycle_frame(length.cycles) - first
        : Math.round(length.seconds * sr);
  };
  for (let pass = 0; pass < 8; pass += 1) {
    const needed: SampleRequest[] = [];
    first = engine.engine_play(0);
    measure();
    for (let f = 0; f < first + Math.min(frames, maxFrames); f += 512) {
      for (let g = 0; engine.engine_turn(f, 64) === 64 && g < 7; g += 1) {}
      const reqs = takeSampleReqs();
      if (reqs) needed.push(...reqs);
      // A score can set its tempo as it plays, which moves the end.
      measure();
    }
    engine.engine_stop();
    if (frames > maxFrames) {
      const secs = Math.ceil(frames / sr);
      fail(message.id, `An export holds up to ${MAX_EXPORT_SECS} s, and this one takes ${secs} s.`);
      return;
    }
    if (!needed.length) break;
    // A source arrives in one pass and its stretch is asked for in the next,
    // so keep turning while a pass installs anything new.
    if ((await fetchAndApply([], needed)) === 0) break;
  }

  if (message.mx !== undefined) {
    const mx = message.mx;
    new Int32Array(dsp.memory.buffer, dspMasterGain, 1)[0] = mx[MX_MASTER];
    new Int32Array(dsp.memory.buffer, dspOrbitGains, MAX_ORBITS).set(
      mx.subarray(MX_ORBITS, MX_ORBITS + MAX_ORBITS),
    );
    dsp.dsp_set_limiter(mx[MX_LIMIT_FLAGS] >>> 0, bitsFloat(mx[MX_LIMIT_CEILING]));
  }
  engine.engine_play(0);
  const lead = first * 2;
  const totalSamples = frames * 2;
  const refused: string[] = [];
  const dataBytes = totalSamples * 2;
  const wav = new ArrayBuffer(44 + dataBytes);
  new Uint32Array(wav, 0, 11).set([
    0x46464952,
    36 + dataBytes,
    0x45564157,
    0x20746d66,
    16,
    0x20001,
    sr,
    sr * 4,
    0x100004,
    0x61746164,
    dataBytes,
  ]);
  const pcm16 = new Int16Array(wav, 44, totalSamples);

  // Hoist TypedArray views out of the inner quantum loop (rebuild only if wasm grows).
  let dspBuf: ArrayBuffer | null = null;
  let ctrlDst!: Uint32Array;
  let dspU32!: Uint32Array;
  let revNeed!: Uint32Array;
  let mixView!: Float32Array;

  const syncDsp = () => {
    if (dsp.memory.buffer !== dspBuf) {
      dspBuf = dsp.memory.buffer;
      ctrlDst = new Uint32Array(dspBuf, dspControl, CONTROL_WORDS + 1);
      dspU32 = new Uint32Array(dspBuf);
      revNeed = new Uint32Array(dspBuf, dspReverbNeed, 1);
      mixView = new Float32Array(dspBuf, dspOutput, 256);
    }
  };
  ensureEngineViews();
  syncDsp();

  engine.engine_set_end(first + frames);
  const recordWords = recordBytes >>> 2;
  const stage = createStage(recordWords, sr);
  let more = false;
  for (let q = 0; q * 256 < lead + totalSamples; q += 1) {
    const frame = q * 128;
    if (((q & 3) === 0 || more) && stage.room() >= INBOX_RECORDS) {
      const count = engine.engine_turn(frame, INBOX_RECORDS);
      more = count === INBOX_RECORDS;
      for (const { log } of turnTraces() ?? []) refused.push(log as string);
      ensureEngineViews();
      ctrlDst.set(engCtrlView, 0);
      ctrlDst[CONTROL_WORDS] = 0;
      const sent = new Uint32Array(engine.memory.buffer, engRecords, count * recordWords);
      for (let at = 0; at < sent.length; at += recordWords) {
        stage.add(sent, at, 0, wordsValue(sent, at + recordFrame));
      }
    }
    dsp.dsp_render(frame, stage.take(frame, dspU32, dspInbox >>> 2, 0));
    while (revNeed[0] !== 0) {
      dsp.dsp_service_reverb();
      syncDsp();
    }
    const base = q * 256 - lead;
    const end = Math.min(256, totalSamples - base);
    for (let i = Math.max(0, -base); i < end; i += 1) {
      const s = mixView[i];
      pcm16[base + i] = (s < -1 ? -1 : s > 1 ? 1 : s) * 32767;
    }
  }

  send({ type: "wavReady", id: message.id, bytes: wav, refused }, [wav]);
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
  send({ type: "fatal", error: errText(error) });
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
  } else if (message.type === "sl" || message.type === "midi") {
    const frame = phase === "active" ? audioFrame(bridge) : 0;
    if (message.type === "sl") {
      engine.engine_set_slider(writeScratchStr(message.sliderId), message.value, frame);
    } else {
      engine.engine_midi(writeScratchStr(message.names), message.move, frame);
    }
    if (phase === "active" && generation() !== lastGen) turn();
  } else {
    return false;
  }
  return true;
}

async function handle(message: ToWorker, queuedStops = stops): Promise<void> {
  if (runFast(message)) return;
  switch (message.type) {
    case "init":
      await init(message);
      break;
    case "at":
      bridge = openBridge(message.b, recBytes);
      owner = message.o;
      phase = message.sb ? "standby" : "active";
      if (!message.sb) {
        turn();
        startTurns();
      }
      send({ type: "ry" });
      break;
    case "hd":
      await hold(message);
      break;
    case "pr":
      promote(message);
      break;
    case "set":
    case "play":
      await evaluate(message, queuedStops);
      break;
    case "is": {
      if (engine.engine_scales_loaded() === 0) {
        const len = writeScratchStr(message.json);
        const count = engine.engine_install_scales(len);
        if (count >= 0) send({ type: "si", count });
      }
      break;
    }
    case "vb":
      for (const [name, count] of message.e) {
        engine.engine_set_sample_variants(writeScratchStr(name), count);
      }
      break;
    case "sr": {
      const m = message.m;
      engine.engine_register_sample(
        writeScratchStr(m.sound),
        m.variant,
        m.id,
        m.ds,
        0,
        0,
        0,
        0,
        0,
        m.previewBegin,
      );
      retryAudition(m.sound);
      break;
    }
    case "xs": {
      const m = message.m;
      engine.engine_register_stretched_sample(
        writeScratchStr(m.sound),
        m.variant,
        m.ratio,
        m.begin,
        m.end,
        m.id,
        m.ds,
      );
      retryAudition(m.sound);
      break;
    }
    case "xs2": {
      const code = message.state === "loading" ? 1 : message.state === "failed" ? 3 : 0;
      engine.engine_set_stretched_state(
        writeScratchStr(message.sound),
        message.variant,
        message.ratio,
        message.begin,
        message.end,
        code,
      );
      break;
    }
    case "fr": {
      const f = message.m;
      engine.engine_begin_font();
      for (const z of f.zones) {
        engine.engine_push_font_zone(z.id, z.lo, z.hi, z.bd, z.ds, z.ls, z.le, z.hl ? 1 : 0);
      }
      engine.engine_commit_font(writeScratchStr(f.sound), f.variant);
      retryAudition(f.sound);
      break;
    }
    case "ss": {
      const code = message.state === "loading" ? 1 : message.state === "failed" ? 3 : 0;
      engine.engine_set_sample_state(writeScratchStr(message.sound), message.variant, code);
      break;
    }
    case "cs":
      engine.engine_clear_samples();
      if (phase === "active") turn();
      break;
    case "lane": {
      const { action, lane, value } = message;
      if (action === "mute" && lane !== undefined) engine.engine_set_lane_mute(lane, value ? 1 : 0);
      else if (action === "solo") engine.engine_set_lane_solo(lane ?? -1);
      else if (action === "transpose" && lane !== undefined) {
        engine.engine_set_lane_transpose(lane, Math.trunc(value ?? 0));
      } else if (action === "clear") engine.engine_clear_lane_controls();
      if (phase === "active" && generation() !== lastGen) turn();
      break;
    }
    case "cps":
      if (message.cps > 0) {
        engine.engine_set_cps(message.cps, phase === "active" ? audioFrame(bridge) : 0);
        if (phase === "active") turn();
      }
      break;
    case "ow":
      await renderOfflineWav(message);
      break;
  }
}

let line: Promise<void> = Promise.resolve();

addEventListener("message", (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  if (message.type === "or") {
    offlineWaiter?.(message);
    offlineWaiter = null;
    return;
  }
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
  const queuedStops = stops;
  line = line.then(() => handle(message, queuedStops)).catch(crash);
});
