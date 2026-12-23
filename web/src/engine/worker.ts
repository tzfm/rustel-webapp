// Engine Worker around `engine.wasm`, `transpiler.wasm`, and the locked-down score host.
//
// Explicit Worker lifecycle state machine:
//   uninit -> active  (attached with standby=false, runs 10ms turns)
//   uninit -> standby (attached with standby=true, holds pre-transpiled score, lazy transpiler)
//   standby -> active (promoted on primary failure; reads bridge position and resumes turns)
//   * -> dead         (fatal error or stopped turns)

import type { FromFrame, ToFrame, TraceEvent, WidgetInfo } from "../protocol.ts";
import {
  audioFrame,
  type Bridge,
  CONTROL,
  CONTROL_SEQ,
  countTurn,
  enter,
  errText,
  isStopped,
  leave,
  lockWrite,
  openBridge,
  P_PLAYING,
  POSITION_WORDS,
  readPosition,
  ringFree,
  ringPushBatch,
  wordsValue,
  writePosition,
} from "./bridge.ts";
import {
  bytesAt,
  type EngineNews,
  engBytes,
  engCtrlView,
  engine,
  engineError,
  engPosView,
  ensureEngineViews,
  ensureTranspiler,
  errorOf,
  fail,
  type LengthAnswer,
  type LengthQuestion,
  makePlayer,
  openEngine,
  parseJsonBytes,
  post,
  recBytes,
  recPtr,
  refusal,
  scoreHost,
  secured,
  takeSampleReqs,
  tell,
  tellLength,
  turnTraces,
  writeScratchStr,
} from "./engine-host.ts";
import { createEvaluator } from "./evaluate.ts";
import type { SampleRequest } from "./samples.ts";
import type { PatternObject } from "./score/binding.ts";
import type { Effects, SampleSpec } from "./score/names.ts";
import type { Transpiled } from "./transpiler.ts";

const TURN_MS = 10;
const HOOKS_PER_SEC = 30;
const READ_TRIES = 100;

type WorkerPhase = "uninit" | "standby" | "active" | "dead";

export type SliderBindings = Record<string, [number, number]>;

export type ToWorker =
  | { type: "init"; e: WebAssembly.Module; t: WebAssembly.Module; sr: number; sb: boolean }
  | { type: "at"; b: SharedArrayBuffer; sb: boolean; o: number }
  | { type: "hd"; id: number; text: string; prebakes: string[]; tp?: Transpiled }
  | { type: "pr"; id: number; s: boolean }
  | { type: "is"; json: string }
  | { type: "sl"; sliderId: string; value: number }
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
  /** The lists of the packs are in, and with them those of the score of a `waits`. */
  | { type: "listed"; id: number }
  | LengthAnswer
  | EngineNews
  | (Extract<ToFrame, { type: "play" | "set" }> & { prebakes: string[] })
  | Extract<ToFrame, { type: "prebake" | "stop" | "midi" }>;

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
  | { type: "si"; count: number }
  | { type: "waits"; id: number; ss: SampleSpec[]; ba?: unknown[] }
  | LengthQuestion
  | Extract<FromFrame, { type: "soundsReady" | "failed" | "fatal" }>;

// Captured at module load before lockdown removes globals.
const scope = globalThis;
const send = post as (message: FromWorker) => void;
const every = setInterval.bind(scope);
const stopEvery = clearInterval.bind(scope);

let phase: WorkerPhase = "uninit";
let bridge: Bridge;
let owner = 0;
let evaluator: ReturnType<typeof createEvaluator>;
let turning: ReturnType<typeof every> | undefined;
let stops = 0;
let lastGen = 0;
/** The frames between two runs of the hooks of a sketch, and the frame of the next run. */
let hookFrames = 0;
let hooksAt = 0;
/** The packs of the last score whose lists are in. */
let listed = JSON.stringify([[], []]);
/** The request and the packs of a score that waits for the lists. */
let unlisted = { id: 0, packs: "" };
/** A score waits for the sounds that the engine asked for. */
let awaiting = false;

async function init(message: Extract<ToWorker, { type: "init" }>): Promise<void> {
  await secured;
  await openEngine(message, message.sr);
  hookFrames = message.sr / HOOKS_PER_SEC;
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

/** Tells the page from which frame on the newest score plays. */
function tellGeneration(): void {
  send({ type: "generation", generation: generation(), frame: wordsValue(engCtrlView, 2) });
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
  try {
    ensureEngineViews();
    nextGen = engCtrlView[0];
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
    if (notifyGen) tellGeneration();
  }

  // Drain bounded visual/MIDI/log trace events for this turn.
  const events = turnTraces();
  if (events?.length) send({ type: "traces", events });
  if (!playing && count === 0) return;

  // The answer to an evaluation names its packs, and it goes before the sounds they hold.
  if (!notifyGen) return;
  drainSampleRequests();
  const now = audioFrame(bridge);
  if (!playing || now < hooksAt) return;
  hooksAt = Math.max(hooksAt + hookFrames, now);
  scoreHost.names.runHooks();
}

function drainSampleRequests(): void {
  const items = takeSampleReqs();
  if (items?.length) send({ type: "sq", items });
}

type PendingAudition = Extract<ToWorker, { type: "audition" }>;
let pendingAudition: PendingAudition | null = null;

function runAudition(msg: PendingAudition): void {
  if (phase !== "active") return;
  const soundLen = writeScratchStr(msg.sound);
  const bothLen = writeScratchStr(msg.sound + (msg.notes?.join(",") ?? ""));
  const variant = msg.variant === undefined ? 0xffff_ffff : Math.max(0, msg.variant | 0);
  const rc = engine.engine_audition(
    soundLen,
    bothLen - soundLen,
    variant,
    msg.stepMs ?? 0,
    msg.durationMs ?? 520,
    msg.gain ?? 0.85,
    msg.choke === false ? 0 : 1,
    audioFrame(bridge),
  );
  pendingAudition = rc === 2 ? msg : null;
  if (pendingAudition) drainSampleRequests();
  turn();
}

function startTurns(): void {
  turning = every(() => {
    try {
      turn();
      if (awaiting) lookForSounds();
    } catch (error) {
      crash(error);
    }
  }, TURN_MS);
}

function stopTurns(): void {
  if (turning !== undefined) stopEvery(turning);
  turning = undefined;
}

/** Tells the page when the sounds of the score that waits are here. */
function lookForSounds(): void {
  // No score has this handle, so the engine looks for the sounds of the last one.
  awaiting = engine.engine_await_sounds(-1, 0, 0, 0) > 0;
  if (awaiting) drainSampleRequests();
  else send({ type: "soundsReady" });
}

async function evaluate(
  message: Extract<ToWorker, { type: "play" | "set" | "prebake" }>,
  before: number,
): Promise<void> {
  const starts = message.type === "play";
  const reason = refusal();
  if (reason !== null) {
    fail(message.id, reason);
    return;
  }
  if (starts && stops !== before) {
    fail(message.id, "The sound was stopped while the score ran.");
    return;
  }
  const {
    text,
    sounds,
    line = -1,
    unit = 2,
  }: Partial<Extract<ToWorker, { type: "play" | "set" }>> = message.type === "prebake"
    ? {}
    : message;
  // An update without a line comes late by the time of its wait, so the next cycles count too.
  if (line >= 0 && sounds !== "load") engine.engine_launch_at(line);
  const came = sounds === "came";
  let packs = "";
  // Another pack can bring another file for a sound that is here.
  const holds = (handle: number, { cps = 0, sampleSpecs, bankAliases }: Effects) => {
    packs = JSON.stringify([sampleSpecs, bankAliases]);
    if (came || !sounds) return false;
    const missing = engine.engine_await_sounds(handle, cps, starts ? 0 : line, starts ? 0 : unit);
    return missing > 0 || packs !== listed || sounds === "load";
  };
  const outcome = await evaluator(text, message.prebakes, undefined, holds);
  // The evaluation before the wait logged the same lines.
  if (came) engine.engine_forget_log();
  if (!outcome.ok) {
    fail(message.id, outcome.error, outcome.position, outcome.prebake);
    return;
  }
  if (outcome.waits) {
    awaiting = false;
    unlisted = { id: message.id, packs };
    send({ type: "waits", id: message.id, ss: outcome.sampleSpecs, ba: outcome.bankAliases });
    return;
  }
  if (packs !== listed) listed = "";
  if (starts) {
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
  tellGeneration();
  if (outcome.preload.length) send({ type: "sq", items: outcome.preload });
}

async function hold(message: Extract<ToWorker, { type: "hd" }>): Promise<void> {
  const reason = refusal();
  if (reason !== null) {
    send({ type: "hl", id: message.id, error: reason });
    return;
  }
  const outcome = await evaluator(message.text, message.prebakes, message.tp);
  // The Worker that plays logged the same lines.
  engine.engine_forget_log();
  send({ type: "hl", id: message.id, error: outcome.ok ? undefined : outcome.error });
}

function promote(message: Extract<ToWorker, { type: "pr" }>): void {
  const frame = audioFrame(bridge);
  const { binding, surface } = scoreHost;
  const silence = binding.handleOf(surface.scope.silence as PatternObject);
  if (message.s && engine.engine_set_score(silence, frame) < 0) {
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

function retryAudition(sound: string): void {
  if (pendingAudition?.sound === sound) runAudition(pendingAudition);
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
    case "prebake":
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
    case "listed":
      if (message.id !== unlisted.id) break;
      listed = unlisted.packs;
      lookForSounds();
      break;
    case "cps":
      if (message.cps > 0) {
        engine.engine_set_cps(message.cps, phase === "active" ? audioFrame(bridge) : 0);
        if (phase === "active") turn();
      }
      break;
    default:
      tell(message as EngineNews);
      if ("m" in message) retryAudition(message.m.sound);
      else if (phase === "active" && (message.type === "cs" || generation() !== lastGen)) turn();
  }
}

let line: Promise<void> = Promise.resolve();

addEventListener("message", (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  if (message.type === "len") {
    tellLength(message);
    return;
  }
  if (message.type === "stop") {
    stops += 1;
    engine?.engine_stop();
    awaiting = false;
    unlisted.id = 0;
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
