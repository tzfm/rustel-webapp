// Cross-origin isolated engine frame: owns AudioContext, AudioWorkletNode,
// active/standby Workers, SampleManager, lazy Tune.js scale loader, and
// sandboxed offline WAV export.

import type { FromFrame, Telemetry, ToFrame } from "../protocol.ts";
import {
  AUDITION_GAIN_HI,
  AUDITION_GAIN_LO,
  type Bridge,
  bitsFloat,
  controlGeneration,
  floatBits,
  isStopped,
  liveControlPush,
  lockRead,
  lockWrite,
  MAX_ORBITS,
  MIXER,
  MIXER_SEQ,
  MIXER_WORDS,
  MX_LIMIT_CEILING,
  MX_LIMIT_FLAGS,
  MX_MASTER,
  MX_ORBITS,
  MX_TAP_NEEDED,
  MX_VISUAL_HI,
  MX_VISUAL_LO,
  OP_AUDITION_PEAK,
  OP_DSP_LOAD,
  OP_DSP_MEM_BYTES,
  OP_DSP_PEAK_LOAD,
  OP_LIMIT_GR,
  OP_LUFS,
  OP_PEAK_L,
  OP_PEAK_R,
  OP_REVERB_BYTES,
  OP_SAMPLE_BYTES,
  ORBIT_PEAKS,
  ORBIT_PEAKS_SEQ,
  ORBIT_PEAKS_WORDS,
  P_COVERED,
  P_CPS,
  P_CYCLE,
  P_PLAYING,
  P_SECOND,
  POSITION,
  POSITION_SEQ,
  POSITION_WORDS,
  QUANTUM,
  SLOT_TAP_FRAMES,
  SLOT_TAP_IDS,
  SLOT_TAP_MAX,
  setStop,
  slotTapReadLatest,
  T_ACCEPTED,
  T_FLUSHED,
  T_GENERATION,
  T_LATE,
  T_PEAK,
  T_QUANTA,
  T_REFUSED,
  T_RING_REFUSED,
  T_ROLE_CONFLICTS,
  T_STALE,
  TELEMETRY,
  TELEMETRY_SEQ,
  TELEMETRY_WORDS,
  tapReadLatestStereo,
  wordsFloat64,
  wordsValue,
} from "./bridge.ts";
import { type Opened, openPair } from "./pair.ts";
import { SampleManager } from "./samples.ts";
import { getLoadedScalesJson, hasLoadedScales, loadScalesJson } from "./scales.ts";
import type { FromWorker, SliderBindings, ToWorker } from "./worker.ts";
import type { FromWorklet, ToWorklet, WorkletOptions } from "./worklet.ts";

const APP_ORIGIN = __APP_ORIGIN__;
const TAP_SEND_SAMPLES = 2048;

interface Session {
  context: AudioContext;
  pair: Opened;
  node: AudioWorkletNode;
  bridge: Bridge;
  samples: SampleManager;
  sliderBindings: SliderBindings;
  mixerState: Int32Array;
  sendAudioTap: boolean;
  sendStereoTap: boolean;
}

interface Scratch {
  telemetry: Int32Array;
  position: Int32Array;
  orbitPeaks: Int32Array;
  orbitOut: number[];
  audioTap: Float32Array;
  audioTapL: Float32Array;
  audioTapR: Float32Array;
  slotTapBufs: Float32Array[];
  idleFrames: number;
  slotMap: Record<number, Float32Array>;
  tick: () => void;
  payload: Telemetry;
}

interface Started {
  context: AudioContext;
  ready: Promise<Session>;
}

let started: Started | undefined;
let readySession: Session | undefined;
let halted = false;
let scoreOp = 0;
let offlineSeq = 0;
const sReplays = new Map<string, ToWorker>();
const lReplays = new Map<string, ToWorker>();
let abortPort: ((err: Error) => void) | undefined;

const engineModP = compile("engine.wasm");
const dspModP = compile("dsp.wasm");
const transpilerModP = compile("transpiler.wasm");
const modules = Promise.all([engineModP, dspModP, transpilerModP]);
modules.catch(() => undefined);

function compile(name: string): Promise<WebAssembly.Module> {
  return WebAssembly.compileStreaming(fetch(new URL(name, import.meta.url)));
}

function send(message: FromFrame, transfer?: Transferable[]): void {
  if (parent === window) return;
  if (transfer !== undefined) {
    parent.postMessage(message, APP_ORIGIN, transfer);
  } else {
    parent.postMessage(message, APP_ORIGIN);
  }
}

const fin = (v: unknown, fb = 1): number => (Number.isFinite(v) ? (v as number) : fb);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function next<T extends { type: string }>(target: MessagePort, type: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const end = (err?: Error, val?: T) => {
      target.removeEventListener("message", listener);
      clearTimeout(timer);
      if (abortPort === end) abortPort = undefined;
      if (err) reject(err);
      else resolve(val as T);
    };
    const timer = setTimeout(() => end(new Error("Timeout")), 10_000);
    const listener = (event: Event) => {
      const data = (event as MessageEvent<T>).data;
      if (data?.type === type) end(undefined, data);
    };
    abortPort = end;
    target.addEventListener("message", listener);
  });
}

function scoreNeedsNamedScales(text: string): boolean {
  return /\btune\s*\(/.test(text);
}

async function bringUp(context: AudioContext): Promise<Session> {
  if (!crossOriginIsolated) {
    throw new Error(
      "The engine frame is not cross-origin isolated. Check the COOP and COEP headers.",
    );
  }
  // Load worklet script in parallel with Wasm streaming compilation and active Worker startup.
  const workletAdded = context.audioWorklet.addModule(new URL("worklet.js", import.meta.url));
  const [engineModule, transpilerModule] = await Promise.all([engineModP, transpilerModP]);

  let nodeRef: AudioWorkletNode | undefined;
  let pairRef: Opened | undefined;
  let sessionRef: Session | undefined;
  const commitWaiters = new Map<number, ((ok: boolean) => void)[]>();

  const bcast = (msg: ToWorker) => pairRef?.broadcast(msg);
  const postW = (msg: ToWorklet) => nodeRef?.port.postMessage(msg);

  const samples = new SampleManager({
    decode: (bytes) => context.decodeAudioData(bytes),
    installToWorklet(id, sampleRate, channels, pcm, chunkSize) {
      if (nodeRef === undefined) return Promise.resolve(false);
      const ack = new Promise<boolean>((resolve) => {
        const list = commitWaiters.get(id) ?? [];
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          const idx = list.indexOf(finish);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) commitWaiters.delete(id);
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), 3000);
        list.push(finish);
        commitWaiters.set(id, list);
      });
      postW({ type: "sample-begin", id, sampleRate, channels, totalSamples: pcm.length });
      const direct =
        pcm.length <= chunkSize && pcm.byteOffset === 0 && pcm.byteLength === pcm.buffer.byteLength;
      for (let offset = 0; offset < pcm.length; offset += chunkSize) {
        const chunk = direct ? pcm : pcm.slice(offset, Math.min(pcm.length, offset + chunkSize));
        nodeRef.port.postMessage({ type: "sample-chunk", id, offset, data: chunk }, [chunk.buffer]);
      }
      postW({ type: "sample-commit", id });
      return ack;
    },
    evictFromWorklet(id) {
      postW({ type: "sample-clear", id });
    },
    clearWorkletSamples() {
      postW({ type: "samples-clear-all" });
      bcast({ type: "clearSamples" });
    },
    notifyWorkersVariantsBatch: (entries) => bcast({ type: "sampleVariantsBatch", entries }),
    notifyWorkersReady: (meta) => bcast({ type: "sampleReady", meta }),
    notifyWorkersFontReady: (meta) => bcast({ type: "fontReady", meta }),
    notifyWorkersState: (sound, variant, state) =>
      bcast({ type: "sampleState", sound, variant, state }),
    onStatus(sound, variant, state, detail) {
      send({ type: "sampleStatus", sound, variant, state, detail });
    },
    onWaveform(sound, variant, peaks, durationSecs) {
      send({ type: "sampleWaveform", sound, variant, peaks, durationSecs });
    },
  });

  const [pair, dspModule] = await Promise.all([
    openPair({
      engine: engineModule,
      transpiler: transpilerModule,
      sampleRate: context.sampleRate,
      send,
      onSampleSpecs(specs) {
        void samples.registerSpecs(specs);
      },
      onSampleRequests(items) {
        samples.requestBatch(items);
      },
      onSliderBindings(bindings) {
        if (sessionRef !== undefined) sessionRef.sliderBindings = bindings;
      },
      onTraces(events) {
        send({ type: "traces", events });
      },
      onWorkerStarted(postToOne) {
        const scales = getLoadedScalesJson();
        if (scales !== null) postToOne({ type: "installScales", json: scales });
        samples.syncWorker();
        sReplays.forEach(postToOne);
        lReplays.forEach(postToOne);
      },
    }),
    dspModP,
    workletAdded,
  ]);
  pairRef = pair;

  const { buffer, bridge, recordBytes, canonical } = pair;
  const options: WorkletOptions = { module: dspModule, buffer, recordBytes };
  const node = new AudioWorkletNode(context, "renderer", {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: options,
  });
  nodeRef = node;
  node.onprocessorerror = () => {
    halted = true;
    const err = new Error("The renderer stopped.");
    abortPort?.(err);
    send({ type: "fatal", error: err.message });
  };
  node.port.addEventListener("message", (event: MessageEvent<FromWorklet>) => {
    const data = event.data;
    if (data?.type === "sample-committed") {
      commitWaiters.get(data.id)?.[0]?.(data.ok);
    }
  });
  node.port.start();
  const verdict = next<Extract<FromWorklet, { type: "canonical" }>>(node.port, "canonical");
  node.port.postMessage({ type: "canonical", bytes: canonical } satisfies ToWorklet);
  if (!(await verdict).ok) {
    throw new Error(
      "The engine module and the renderer module disagree on the event layout. Build both from one source.",
    );
  }
  node.connect(context.destination);

  const mixerState = new Int32Array(MIXER_WORDS);
  const one = floatBits(1.0);
  mixerState[MX_MASTER] = one;
  for (let i = 0; i < MAX_ORBITS; i += 1) mixerState[MX_ORBITS + i] = one;
  mixerState[MX_LIMIT_CEILING] = floatBits(-1.0);

  const session: Session = {
    context,
    pair,
    node,
    bridge,
    samples,
    sliderBindings: {},
    mixerState,
    sendAudioTap: false,
    sendStereoTap: false,
  };
  sessionRef = session;

  const orbitOut = new Array<number>(MAX_ORBITS).fill(0);
  const scratch: Scratch = {
    telemetry: new Int32Array(TELEMETRY_WORDS),
    position: new Int32Array(POSITION_WORDS),
    orbitPeaks: new Int32Array(ORBIT_PEAKS_WORDS),
    orbitOut,
    audioTap: new Float32Array(TAP_SEND_SAMPLES),
    audioTapL: new Float32Array(TAP_SEND_SAMPLES),
    audioTapR: new Float32Array(TAP_SEND_SAMPLES),
    slotTapBufs: Array.from({ length: SLOT_TAP_MAX }, () => new Float32Array(SLOT_TAP_FRAMES)),
    idleFrames: 0,
    slotMap: {},
    tick: () => pump(session, scratch),
    payload: {
      type: "telemetry",
      isolated: crossOriginIsolated,
      orbitPeaks: orbitOut,
      ahead: 0,
      playing: false,
      cycle: null,
      sampleBytes: 0,
      reverbBytes: 0,
      dspLoad: -1,
      dspPeakLoad: -1,
      dspMemBytes: 0,
      peakL: 0,
      peakR: 0,
      lufs: -120,
      auditionPeak: 0,
    } as Telemetry,
  };
  readySession = session;
  pump(session, scratch);
  return session;
}

function setPlaybackSession(): void {
  const nav = navigator as unknown as { audioSession?: { type: string } };
  if (nav.audioSession !== undefined) {
    try {
      nav.audioSession.type = "playback";
    } catch {
      // Older WebKit or restricted session.
    }
  }
}

function kickSilentBuffer(context: AudioContext): void {
  try {
    const buf = context.createBuffer(1, 1, context.sampleRate);
    const src = context.createBufferSource();
    src.buffer = buf;
    src.connect(context.destination);
    src.start(0);
  } catch {
    // Best-effort iOS CoreAudio wakeup.
  }
}

function start(): Started {
  if (started === undefined) {
    halted = false;
    setPlaybackSession();
    const context = new AudioContext({ latencyHint: "interactive" });
    context.addEventListener("statechange", () => {
      send({ type: "audioGesture", state: context.state });
    });
    const ready = bringUp(context);
    ready.catch((error) => {
      started = readySession = undefined;
      void context.close().catch(() => undefined);
      send({ type: "fatal", error: errorText(error) });
    });
    started = { context, ready };
  }
  return started;
}

function wakeAudio(context: AudioContext): void {
  setPlaybackSession();
  void context.resume().then(
    () => send({ type: "audioGesture", state: context.state }),
    () => undefined,
  );
  kickSilentBuffer(context);
}

// Direct synchronous user-gesture unlock inside the cross-origin engine frame (required by iOS Safari).
function unlockFromGesture(notifyTap: boolean): void {
  const { context } = start();
  wakeAudio(context);
  if (notifyTap) {
    send({ type: "audioGesture", state: context.state, tapped: true });
  }
}

const unlockBtn = document.getElementById("unlock");
if (unlockBtn !== null) {
  unlockBtn.addEventListener(
    "touchend",
    () => {
      // Never preventDefault() or trigger score playback on touchend: WebKit requires
      // the follow-up trusted `click` event for cross-origin WebAudio activation on iOS.
      unlockFromGesture(false);
    },
    { passive: true },
  );
  unlockBtn.addEventListener("click", () => {
    unlockFromGesture(true);
  });
}

async function allocations(node: AudioWorkletNode): Promise<number> {
  const answer = next<Extract<FromWorklet, { type: "allocations" }>>(node.port, "allocations");
  node.port.postMessage({ type: "allocations" } satisfies ToWorklet);
  return (await answer).count;
}

async function ensureScalesInstalled(session: Session): Promise<void> {
  if (hasLoadedScales()) return;
  try {
    const json = await loadScalesJson();
    session.pair.broadcast({ type: "installScales", json });
  } catch (error) {
    send({ type: "scalesStatus", loaded: false, error: errorText(error) });
  }
}

async function runOfflineExport(id: number, text: string, seconds: number): Promise<void> {
  const [engineModule, dspModule, transpilerModule] = await modules;
  let scalesJson = getLoadedScalesJson();
  if (scalesJson === null && scoreNeedsNamedScales(text)) {
    scalesJson = await loadScalesJson().catch(() => null);
  }
  const worker = new Worker(new URL(`worker.js?off=${++offlineSeq}`, import.meta.url), {
    type: "module",
  });
  try {
    const result = await new Promise<FromWorker>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Offline render timed out.")), 20_000);
      worker.onmessage = (event: MessageEvent<FromWorker>) => {
        clearTimeout(timer);
        resolve(event.data);
      };
      worker.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(event.message || "Offline export worker failed."));
      };
      worker.postMessage({
        type: "offlineWav",
        id,
        engine: engineModule,
        dsp: dspModule,
        transpiler: transpilerModule,
        text,
        seconds,
        sampleRate: started?.context.sampleRate ?? 48_000,
        scalesJson,
      } satisfies ToWorker);
    });
    if (result.type === "wavReady") {
      send({ type: "wavReady", id, bytes: result.bytes }, [result.bytes]);
    } else if (result.type === "failed") {
      send(result);
    } else if (result.type === "fatal") {
      send({ type: "failed", id, error: result.error });
    }
  } finally {
    worker.terminate();
  }
}

function applySlider(session: Session, sliderId: string, value: number, id: number): void {
  const safeVal = Number.isFinite(value) ? value : 0;
  const msg: ToWorker = { type: "setSlider", sliderId, value: safeVal };
  sReplays.set(sliderId, msg);
  const binding = session.sliderBindings[sliderId];
  if (binding !== undefined) {
    liveControlPush(session.bridge, binding[0], binding[1], safeVal);
  }
  session.pair.broadcast(msg);
  send({ type: "done", id, generation: controlGeneration(session.bridge) });
}

function fastHandle(session: Session, message: ToFrame): boolean {
  switch (message.type) {
    case "audition":
      session.samples.emitCachedWaveform(message.sound, message.variant ?? 0);
      session.pair.postActive(message);
      return true;
    case "auditionStop":
      session.pair.postActive(message);
      return true;
    case "auditionGain":
      liveControlPush(session.bridge, AUDITION_GAIN_LO, AUDITION_GAIN_HI, message.gain);
      return true;
    case "slider":
      applySlider(session, message.sliderId, message.value, message.id);
      return true;
    default:
      return false;
  }
}

async function handle(message: ToFrame): Promise<void> {
  const myOp =
    message.type === "play" || message.type === "set" || message.type === "stop"
      ? ++scoreOp
      : scoreOp;
  try {
    // Zero-await synchronous fast path once AudioContext is running & session is up.
    if (
      readySession !== undefined &&
      readySession.context.state === "running" &&
      fastHandle(readySession, message)
    ) {
      return;
    }
    if (message.type === "exportWav") {
      await runOfflineExport(message.id, message.text, message.seconds);
      return;
    }
    const { context, ready } = start();
    const needsWake =
      message.type === "play" || message.type === "set" || message.type === "audition";
    if (needsWake) {
      setPlaybackSession();
      void context.resume().catch(() => undefined);
    }
    const session = await ready;
    if (needsWake && context.state !== "running") {
      wakeAudio(context);
    }
    if (fastHandle(session, message)) return;
    const done = () =>
      send({ type: "done", id: message.id, generation: controlGeneration(session.bridge) });
    switch (message.type) {
      case "play":
      case "set":
        if (scoreNeedsNamedScales(message.text)) {
          await ensureScalesInstalled(session);
        }
        if (myOp !== scoreOp) throw new Error("superseded");
        sReplays.clear();
        await session.pair.post(message);
        break;
      case "stop":
        setStop(session.bridge, true);
        await session.pair.post(message);
        done();
        break;
      case "allocations":
        send({ type: "allocations", id: message.id, count: await allocations(session.node) });
        break;
      case "mixer":
      case "visuals": {
        if (message.type === "mixer") {
          session.mixerState[MX_MASTER] = floatBits(fin(message.master));
          const orbits = Array.isArray(message.orbits) ? message.orbits : [];
          for (let i = 0; i < MAX_ORBITS; i += 1) {
            session.mixerState[MX_ORBITS + i] = floatBits(fin(orbits[i]));
          }
          if (message.limitFlags !== undefined) {
            session.mixerState[MX_LIMIT_FLAGS] = message.limitFlags | 0;
          }
          if (message.limitCeiling !== undefined) {
            session.mixerState[MX_LIMIT_CEILING] = floatBits(fin(message.limitCeiling, -1));
          }
        } else {
          session.mixerState[MX_VISUAL_LO] = message.maskLo | 0;
          session.mixerState[MX_VISUAL_HI] = message.maskHi | 0;
          session.mixerState[MX_TAP_NEEDED] = message.tap ? 1 : 0;
          session.sendAudioTap = message.tap;
          session.sendStereoTap = message.stereo === true;
        }
        lockWrite(session.bridge.words, MIXER_SEQ, MIXER, session.mixerState);
        done();
        break;
      }
      case "lane":
        if (message.action === "clear") {
          lReplays.clear();
        } else {
          lReplays.set(`${message.action}:${message.lane ?? ""}`, message);
        }
        session.pair.broadcast(message);
        done();
        break;
      case "midiCc":
        session.pair.broadcast(message);
        break;
      case "getSampleCatalog": {
        const items = await session.samples.getCatalog();
        send({ type: "sampleCatalog", id: message.id, items });
        break;
      }
      case "uploadSample":
        await session.samples.installLocalFile(message.sound, message.variant, message.bytes);
        done();
        break;
      case "clearSamples":
        session.samples.clearAll();
        done();
        break;
    }
  } catch (error) {
    send({ type: "failed", id: message.id, error: errorText(error) });
  }
}

function readSeq(words: Int32Array, seq: number, at: number, into: Int32Array): boolean {
  for (let r = 0; r < 4; r += 1) if (lockRead(words, seq, at, into)) return true;
  return false;
}

function pump(session: Session, scratch: Scratch): void {
  const w = session.bridge.words;
  const words = scratch.telemetry;
  if (readSeq(w, TELEMETRY_SEQ, TELEMETRY, words)) {
    const p = scratch.payload;
    const frame = (words[T_QUANTA] >>> 0) * QUANTUM;
    const sr = session.context.sampleRate;
    let playing = 0;
    if (readSeq(w, POSITION_SEQ, POSITION, scratch.position)) {
      playing = isStopped(session.bridge) ? 0 : scratch.position[P_PLAYING];
      const covered = wordsValue(scratch.position, P_COVERED);
      p.ahead = playing === 0 ? 0 : Math.max(0, covered - frame);
      p.playing = playing !== 0;
      const anchorSecond = wordsFloat64(scratch.position, P_SECOND);
      const anchorCycle = wordsFloat64(scratch.position, P_CYCLE);
      const anchorCps = wordsFloat64(scratch.position, P_CPS);
      if (
        playing !== 0 &&
        sr > 0 &&
        Number.isFinite(anchorSecond + anchorCycle + anchorCps) &&
        anchorCps > 0
      ) {
        p.cycle = anchorCycle + Math.max(0, frame / sr - anchorSecond) * anchorCps;
      } else {
        p.cycle = null;
      }
    }
    if (
      Atomics.load(w, ORBIT_PEAKS_SEQ) !== 0 &&
      readSeq(w, ORBIT_PEAKS_SEQ, ORBIT_PEAKS, scratch.orbitPeaks)
    ) {
      const op = scratch.orbitPeaks;
      for (let i = 0; i < MAX_ORBITS; i += 1) scratch.orbitOut[i] = bitsFloat(op[i]);
      p.sampleBytes = op[OP_SAMPLE_BYTES] >>> 0;
      p.reverbBytes = op[OP_REVERB_BYTES] >>> 0;
      p.dspLoad = bitsFloat(op[OP_DSP_LOAD]);
      p.dspPeakLoad = bitsFloat(op[OP_DSP_PEAK_LOAD]);
      p.dspMemBytes = op[OP_DSP_MEM_BYTES] >>> 0;
      p.peakL = bitsFloat(op[OP_PEAK_L]);
      p.peakR = bitsFloat(op[OP_PEAK_R]);
      p.lufs = bitsFloat(op[OP_LUFS]);
      p.auditionPeak = bitsFloat(op[OP_AUDITION_PEAK]);
      p.limitGr = bitsFloat(op[OP_LIMIT_GR]);
    }
    const peak = bitsFloat(words[T_PEAK]);
    const isIdle = playing === 0 && peak === 0 && (p.auditionPeak ?? 0) === 0;
    scratch.idleFrames = isIdle ? scratch.idleFrames + 1 : 0;
    // When idle/silent, throttle telemetry posts from 60 Hz down to ~7.5 Hz to save CPU.
    if (!isIdle || scratch.idleFrames <= 4 || (scratch.idleFrames & 7) === 0) {
      p.audio = session.context.state;
      p.sampleRate = sr;
      p.frame = frame;
      p.generation = words[T_GENERATION] >>> 0;
      p.accepted = words[T_ACCEPTED] >>> 0;
      p.stale = words[T_STALE] >>> 0;
      p.refused = words[T_REFUSED] >>> 0;
      p.late = words[T_LATE] >>> 0;
      p.ringRefused = words[T_RING_REFUSED] >>> 0;
      p.roleConflicts = words[T_ROLE_CONFLICTS] >>> 0;
      p.flushed = words[T_FLUSHED] >>> 0;
      p.peak = peak;
      if (!isIdle && session.sendAudioTap && !document.hidden) {
        const includeStereo = session.sendStereoTap;
        tapReadLatestStereo(
          session.bridge,
          scratch.audioTap,
          includeStereo ? scratch.audioTapL : undefined,
          includeStereo ? scratch.audioTapR : undefined,
        );
        p.audioTap = scratch.audioTap;
        p.audioTapL = includeStereo ? scratch.audioTapL : undefined;
        p.audioTapR = includeStereo ? scratch.audioTapR : undefined;
        for (const k in scratch.slotMap) delete scratch.slotMap[k];
        let hasSlots = false;
        for (let k = 0; k < SLOT_TAP_MAX; k += 1) {
          const slotId = Atomics.load(w, SLOT_TAP_IDS + k);
          if (slotId < 0) continue;
          const buf = scratch.slotTapBufs[k];
          slotTapReadLatest(session.bridge, k, buf);
          scratch.slotMap[slotId] = buf;
          hasSlots = true;
        }
        p.slotTaps = hasSlots ? scratch.slotMap : undefined;
      } else {
        p.audioTap = p.audioTapL = p.audioTapR = p.slotTaps = undefined;
      }
      send(p);
    }
  }
  if (!halted && session.context.state !== "closed") requestAnimationFrame(scratch.tick);
}

addEventListener("message", (event: MessageEvent<ToFrame>) => {
  if (
    event.origin === APP_ORIGIN &&
    event.source === parent &&
    typeof event.data?.type === "string"
  ) {
    void handle(event.data);
  }
});
