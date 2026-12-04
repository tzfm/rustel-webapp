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
  errText,
  floatBits,
  isStopped,
  liveControlPush,
  lockRead,
  lockWrite,
  MAX_ORBITS,
  MIXER,
  MIXER_SEQ,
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
import { BOOT_NONCE, engineUrl, type Opened, openPair, spawnWorker } from "./pair.ts";
import { SampleManager } from "./samples.ts";
import { getLoadedScalesJson, hasLoadedScales, loadScalesJson } from "./scales.ts";
import type { FromWorker, SliderBindings, ToWorker } from "./worker.ts";
import type { FromWorklet, ToWorklet, WorkletOptions } from "./worklet.ts";

const APP_ORIGIN = __APP_ORIGIN__;
const TAP_SEND_SAMPLES = 2048;

let startedCtx: AudioContext | undefined;
let startedReady: Promise<void> | undefined;
let ready = false;
let sPair!: Opened;
let sNode!: AudioWorkletNode;
let sBridge!: Bridge;
let sSamples: SampleManager | undefined;
let sSliders: SliderBindings = {};
let sMixer!: Int32Array;
let sAudioTap = false;
let sStereoTap = false;
let halted = false;
let scoreOp = 0;
let offlineSeq = 0;
const sReplays = new Map<string, Extract<ToWorker, { type: "sl" }>>();
const lReplays = new Map<string, Extract<ToWorker, { type: "lane" }>>();
let abortPort: ((err: Error) => void) | undefined;
let wakePump: (() => void) | undefined;

const WASMS = ["engine.wasm", "dsp.wasm", "transpiler.wasm"] as const;
const modCache: Record<string, Promise<WebAssembly.Module> | undefined> = {};

function getMod(name: string): Promise<WebAssembly.Module> {
  if (modCache[name] === undefined) {
    modCache[name] = WebAssembly.compileStreaming(fetch(engineUrl(name))).catch((err) => {
      modCache[name] = undefined;
      throw err;
    });
  }
  return modCache[name];
}

for (const name of WASMS) void getMod(name).catch(() => {});

function send(message: FromFrame, transfer?: Transferable[]): void {
  if (parent === window) return;
  if (transfer) parent.postMessage(message, APP_ORIGIN, transfer);
  else parent.postMessage(message, APP_ORIGIN);
}

const fin = (v: unknown, fb = 1): number => (Number.isFinite(v) ? (v as number) : fb);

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

async function bringUp(context: AudioContext, first?: Worker): Promise<void> {
  if (!crossOriginIsolated) {
    throw new Error("Cross-origin isolation required.");
  }
  // Load worklet script in parallel with Wasm streaming compilation and active Worker startup.
  const workletAdded = context.audioWorklet.addModule(engineUrl(`worklet.js?${BOOT_NONCE}`));
  const [engine, transpiler] = await Promise.all([getMod(WASMS[0]), getMod(WASMS[2])]);

  let nodeRef: AudioWorkletNode | undefined;
  let pairRef: Opened | undefined;
  const commitWaiters = new Map<number, (ok: boolean) => void>();

  const bcast = (msg: ToWorker) => pairRef?.broadcast(msg);
  const postW = (msg: ToWorklet) => nodeRef?.port.postMessage(msg);

  const samples = new SampleManager({
    decode: (bytes) => context.decodeAudioData(bytes),
    installToWorklet(id, sampleRate, channels, pcm, chunkSize) {
      if (nodeRef === undefined) return Promise.resolve(false);
      commitWaiters.get(id)?.(false);
      const ack = new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          if (commitWaiters.get(id) === finish) commitWaiters.delete(id);
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), 3000);
        commitWaiters.set(id, finish);
      });
      postW({ type: "sb", id, sampleRate, channels, totalSamples: pcm.length });
      const direct =
        pcm.length <= chunkSize && pcm.byteOffset === 0 && pcm.byteLength === pcm.buffer.byteLength;
      for (let offset = 0; offset < pcm.length; offset += chunkSize) {
        const chunk = direct ? pcm : pcm.slice(offset, Math.min(pcm.length, offset + chunkSize));
        nodeRef.port.postMessage({ type: "sc", id, offset, data: chunk }, [chunk.buffer]);
      }
      postW({ type: "sk", id });
      return ack;
    },
    evictFromWorklet(id) {
      postW({ type: "sx", id });
    },
    clearWorkletSamples() {
      postW({ type: "sa" });
      bcast({ type: "cs" });
    },
    notifyWorkersVariantsBatch: (entries) => bcast({ type: "vb", entries }),
    notifyWorkersReady: (meta) => bcast({ type: "sr", meta }),
    notifyWorkersFontReady: (meta) => bcast({ type: "fr", meta }),
    notifyWorkersState: (sound, variant, state) => bcast({ type: "ss", sound, variant, state }),
    onStatus(sound, variant, state, detail) {
      send({ type: "sampleStatus", sound, variant, state, detail });
    },
    onWaveform(sound, variant, peaks, durationSecs) {
      send({ type: "sampleWaveform", sound, variant, peaks, durationSecs });
    },
  });

  const [pair, dspModule] = await Promise.all([
    openPair({
      engine,
      transpiler,
      sampleRate: context.sampleRate,
      first,
      send,
      onSampleSpecs: (specs) => void samples.registerSpecs(specs),
      onSampleRequests: samples.requestBatch,
      onSliderBindings(bindings) {
        sSliders = bindings;
      },
      onWorkerStarted(postToOne) {
        const scales = getLoadedScalesJson();
        if (scales !== null) postToOne({ type: "is", json: scales });
        samples.syncWorker();
        sReplays.forEach(postToOne);
        lReplays.forEach(postToOne);
      },
    }),
    getMod(WASMS[1]),
    workletAdded,
  ]);
  pairRef = pair;

  const { buffer, bridge, mixerState, recordBytes, canonical } = pair;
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
    if (data?.type === "sm") commitWaiters.get(data.id)?.(data.ok);
    else if (data?.type === "rec") {
      send({ type: "recChunk", pcm: data.pcm, sampleRate: context.sampleRate }, [data.pcm.buffer]);
    }
  });
  node.port.start();
  if (!(await askWorklet(node, { type: "c", bytes: canonical }, "c")).ok) {
    throw new Error("Event layout mismatch.");
  }
  node.connect(context.destination);

  sPair = pair;
  sNode = node;
  sBridge = bridge;
  sSamples = samples;
  sSliders = {};
  sMixer = mixerState;
  sAudioTap = sStereoTap = false;
  ready = true;
  startPump(context);
}

function setPlaybackSession(): void {
  try {
    const s = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
    if (s) s.type = "playback";
  } catch {}
}

function kickSilentBuffer(context: AudioContext): void {
  try {
    const src = context.createBufferSource();
    src.buffer = context.createBuffer(1, 1, context.sampleRate);
    src.connect(context.destination);
    src.start(0);
  } catch {}
}

let pendingTap: ReturnType<typeof setTimeout> | undefined;

const emitAudio = (state: AudioContextState, tapped?: boolean): void => {
  if (tapped) send({ type: "audioGesture", state, tapped });
  else if (pendingTap === undefined) send({ type: "audioGesture", state });
};

function start(): { context: AudioContext; ready: Promise<void> } {
  if (!startedCtx || !startedReady || startedCtx.state === "closed") {
    halted = false;
    setPlaybackSession();
    const first = crossOriginIsolated ? spawnWorker("s=1") : undefined;
    const context = new AudioContext({ latencyHint: "interactive" });
    context.addEventListener("statechange", () => emitAudio(context.state));
    const p = bringUp(context, first);
    p.catch((error) => {
      startedCtx = startedReady = undefined;
      ready = false;
      sSamples = undefined;
      first?.terminate();
      void context.close().catch(() => undefined);
      send({ type: "fatal", error: errText(error) });
    });
    startedCtx = context;
    startedReady = p;
  }
  return { context: startedCtx, ready: startedReady };
}

function wakeAudio(context: AudioContext): void {
  setPlaybackSession();
  void context.resume().then(
    () => emitAudio(context.state),
    () => undefined,
  );
  kickSilentBuffer(context);
  wakePump?.();
}

// Direct synchronous user-gesture unlock inside the cross-origin engine frame (required by iOS Safari).
function unlockFromGesture(notifyTap: boolean): void {
  const { context } = start();
  clearTimeout(pendingTap);
  pendingTap = notifyTap
    ? undefined
    : setTimeout(() => {
        pendingTap = undefined;
        emitAudio(context.state, true);
      }, 140);
  wakeAudio(context);
  if (notifyTap) emitAudio(context.state, true);
}

const unlockBtn = document.getElementById("unlock");
if (unlockBtn !== null) {
  unlockBtn.addEventListener("touchend", () => unlockFromGesture(false), { passive: true });
  unlockBtn.addEventListener("click", () => unlockFromGesture(true));
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && ready && startedCtx !== undefined && startedCtx.state !== "running") {
    wakeAudio(startedCtx);
  }
});

function askWorklet<T extends FromWorklet["type"]>(
  node: AudioWorkletNode,
  msg: ToWorklet,
  type: T,
): Promise<Extract<FromWorklet, { type: T }>> {
  const p = next<Extract<FromWorklet, { type: T }>>(node.port, type);
  node.port.postMessage(msg);
  return p;
}

const doneMsg = (id: number) => send({ type: "done", id, generation: controlGeneration(sBridge) });

async function ensureScalesInstalled(): Promise<void> {
  if (hasLoadedScales()) return;
  try {
    const json = await loadScalesJson();
    sPair.broadcast({ type: "is", json });
  } catch (error) {
    send({ type: "scalesStatus", loaded: false, error: errText(error) });
  }
}

async function runOfflineExport(
  id: number,
  text: string,
  seconds: number,
  lim = true,
): Promise<void> {
  if (startedReady !== undefined && !ready) {
    await startedReady.catch(() => undefined);
  }
  const [engineModule, dspModule, transpilerModule] = await Promise.all(WASMS.map(getMod));
  let scalesJson = getLoadedScalesJson();
  if (scalesJson === null && scoreNeedsNamedScales(text)) {
    scalesJson = await loadScalesJson().catch(() => null);
  }
  const sr = startedCtx?.sampleRate ?? 48_000;
  let sampleMgr = sSamples;
  const ensureSampleMgr = (): SampleManager => {
    if (sampleMgr === undefined) {
      const ctx = new OfflineAudioContext(1, 1, sr);
      sampleMgr = new SampleManager({
        decode: (b) => ctx.decodeAudioData(b),
      } as ConstructorParameters<typeof SampleManager>[0]);
    }
    return sampleMgr;
  };
  const worker = spawnWorker(`off=${++offlineSeq}`);
  let done = false;
  try {
    const result = await new Promise<FromWorker>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Offline timeout.")), 45_000);
      const finish = (err?: Error, val?: FromWorker) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val as FromWorker);
      };
      worker.onmessage = (event: MessageEvent<FromWorker>) => {
        const data = event.data;
        if (data.type === "on") {
          void ensureSampleMgr()
            .offline(data.items, data.specs)
            .catch(() => ({ samples: [], fonts: [], variants: [] }))
            .then((res) => {
              if (done) return;
              const xfer: Transferable[] = [
                ...res.samples.map((s) => s.pcm.buffer),
                ...res.fonts.flatMap((f) => f.zones.map((z) => z.pcm.buffer)),
              ];
              worker.postMessage({ type: "or", ...res } satisfies ToWorker, xfer);
            });
          return;
        }
        finish(undefined, data);
      };
      worker.onerror = (event) => finish(new Error(event.message || "Offline worker failed."));
      const variants = sampleMgr?.variants();
      const replays: ToWorker[] = [...sReplays.values(), ...lReplays.values()];
      if (variants?.length) replays.push({ type: "vb", entries: variants });
      const mx = ready ? sMixer.slice() : new Int32Array(MX_LIMIT_CEILING + 1);
      if (!ready) {
        mx.fill(floatBits(1), 0, MAX_ORBITS + 1);
        mx[MX_LIMIT_CEILING] = floatBits(-1);
      }
      mx[MX_LIMIT_FLAGS] = lim ? mx[MX_LIMIT_FLAGS] | 1 : mx[MX_LIMIT_FLAGS] & ~1;
      worker.postMessage({
        type: "ow",
        id,
        engine: engineModule,
        dsp: dspModule,
        transpiler: transpilerModule,
        text,
        seconds,
        sampleRate: sr,
        scalesJson,
        mixer: mx,
        replays,
      } satisfies ToWorker);
    });
    if (result.type === "wavReady") {
      send({ type: "wavReady", id, bytes: result.bytes }, [result.bytes]);
    } else if (result.type === "failed" || result.type === "fatal") {
      send(result.type === "failed" ? result : { type: "failed", id, error: result.error });
    }
  } finally {
    done = true;
    worker.terminate();
  }
}

function fastHandle(message: ToFrame): boolean {
  switch (message.type) {
    case "audition":
      wakePump?.();
      sSamples?.emitCachedWaveform(message.sound, message.variant ?? 0);
      sPair.postActive(message);
      return true;
    case "auditionStop":
      sPair.postActive(message);
      return true;
    case "auditionGain":
      liveControlPush(sBridge, AUDITION_GAIN_LO, AUDITION_GAIN_HI, message.gain);
      return true;
    case "slider": {
      const value = fin(message.value, 0);
      const msg: Extract<ToWorker, { type: "sl" }> = {
        type: "sl",
        sliderId: message.sliderId,
        value,
      };
      sReplays.set(message.sliderId, msg);
      const binding = sSliders[message.sliderId];
      if (binding !== undefined) liveControlPush(sBridge, binding[0], binding[1], value);
      sPair.broadcast(msg);
      doneMsg(message.id);
      return true;
    }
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
    if (ready && startedCtx?.state === "running" && fastHandle(message)) {
      return;
    }
    if (message.type === "exportWav") {
      await runOfflineExport(message.id, message.text, message.seconds, message.limiter !== false);
      return;
    }
    const { context, ready: readyP } = start();
    const needsWake =
      message.type === "play" || message.type === "set" || message.type === "audition";
    if (needsWake) {
      wakePump?.();
      setPlaybackSession();
      void context.resume().catch(() => undefined);
    }
    await readyP;
    if (needsWake && context.state !== "running") wakeAudio(context);
    if (fastHandle(message)) return;
    switch (message.type) {
      case "play":
      case "set":
        if (scoreNeedsNamedScales(message.text)) await ensureScalesInstalled();
        if (myOp !== scoreOp) throw new Error("superseded");
        sReplays.clear();
        await sPair.post(message);
        return;
      case "stop":
        setStop(sBridge, true);
        await sPair.post(message);
        break;
      case "allocations":
        send({
          type: "allocations",
          id: message.id,
          count: (await askWorklet(sNode, { type: "a" }, "a")).count,
        });
        return;
      case "mixer": {
        const mx = sMixer;
        mx[MX_MASTER] = floatBits(fin(message.master));
        const orbits = Array.isArray(message.orbits) ? message.orbits : [];
        for (let i = 0; i < MAX_ORBITS; i += 1) mx[MX_ORBITS + i] = floatBits(fin(orbits[i]));
        if (message.limitFlags !== undefined) mx[MX_LIMIT_FLAGS] = message.limitFlags | 0;
        if (message.limitCeiling !== undefined) {
          mx[MX_LIMIT_CEILING] = floatBits(fin(message.limitCeiling, -1));
        }
        lockWrite(sBridge.words, MIXER_SEQ, MIXER, mx);
        break;
      }
      case "visuals":
        sMixer[MX_VISUAL_LO] = message.maskLo | 0;
        sMixer[MX_VISUAL_HI] = message.maskHi | 0;
        sMixer[MX_TAP_NEEDED] = message.tap ? 1 : 0;
        sAudioTap = message.tap;
        sStereoTap = message.stereo === true;
        lockWrite(sBridge.words, MIXER_SEQ, MIXER, sMixer);
        break;
      case "lane":
        if (message.action === "clear") lReplays.clear();
        else lReplays.set(`${message.action}:${message.lane ?? ""}`, message);
        sPair.broadcast(message);
        break;
      case "midiCc":
      case "cps":
        sPair.broadcast(message);
        return;
      case "rec":
        sNode.port.postMessage(message);
        break;
      case "sink":
        void (startedCtx as AudioContext & { setSinkId?: (id: string) => Promise<void> })
          ?.setSinkId?.(message.sinkId)
          .catch(() => {});
        break;
      case "getSampleCatalog":
        send({
          type: "sampleCatalog",
          id: message.id,
          items: (await sSamples?.getCatalog()) ?? [],
        });
        return;
      case "uploadSample":
        await sSamples?.installLocalFile(message.sound, message.variant, message.bytes);
        break;
      case "clearSamples":
        sSamples?.clearAll();
        break;
      default:
        return;
    }
    doneMsg(message.id);
  } catch (error) {
    send({ type: "failed", id: message.id, error: errText(error) });
  }
}

function readSeq(words: Int32Array, seq: number, at: number, into: Int32Array): boolean {
  for (let r = 0; r < 4; r += 1) if (lockRead(words, seq, at, into)) return true;
  return false;
}

function startPump(context: AudioContext): void {
  const words = new Int32Array(TELEMETRY_WORDS);
  const position = new Int32Array(POSITION_WORDS);
  const orbitPeaks = new Int32Array(ORBIT_PEAKS_WORDS);
  const orbitOut = new Array<number>(MAX_ORBITS).fill(0);
  const audioTap = new Float32Array(TAP_SEND_SAMPLES);
  const audioTapL = new Float32Array(TAP_SEND_SAMPLES);
  const audioTapR = new Float32Array(TAP_SEND_SAMPLES);
  const slotTapBufs = Array.from({ length: SLOT_TAP_MAX }, () => new Float32Array(SLOT_TAP_FRAMES));
  let idleFrames = 0;
  let pumpIdle = false;
  let lastPost = 0;
  const p = {
    type: "telemetry",
    isolated: crossOriginIsolated,
    orbitPeaks: orbitOut,
    ahead: 0,
    outLatencyMs: (context.baseLatency || 0) * 1000,
  } as Telemetry;

  let rafId = 0;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const alive = () => !halted && context.state !== "closed";
  const step = (): void => {
    cancelAnimationFrame(rafId);
    clearTimeout(timerId);
    tick();
    if (alive()) {
      if (!document.hidden && !pumpIdle) rafId = requestAnimationFrame(step);
      timerId = setTimeout(
        step,
        document.hidden ? 250 : idleFrames > 16 ? 500 : pumpIdle ? 120 : 50,
      );
    }
  };
  wakePump = () => {
    if (pumpIdle && alive()) {
      pumpIdle = false;
      idleFrames = 0;
      step();
    }
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && alive()) step();
  });
  const f = (i: number) => bitsFloat(orbitPeaks[i]);
  const u = (i: number) => orbitPeaks[i] >>> 0;
  const wu = (i: number) => words[i] >>> 0;
  const tick = (): void => {
    const w = sBridge.words;
    if (!readSeq(w, TELEMETRY_SEQ, TELEMETRY, words)) return;
    const frame = wu(T_QUANTA) * QUANTUM;
    const sr = context.sampleRate;
    let playing = 0;
    if (readSeq(w, POSITION_SEQ, POSITION, position)) {
      playing = isStopped(sBridge) ? 0 : position[P_PLAYING];
      p.ahead = playing === 0 ? 0 : Math.max(0, wordsValue(position, P_COVERED) - frame);
      p.playing = playing !== 0;
      const anchorSecond = wordsFloat64(position, P_SECOND);
      const anchorCycle = wordsFloat64(position, P_CYCLE);
      const anchorCps = wordsFloat64(position, P_CPS);
      p.cycle =
        playing !== 0 &&
        sr > 0 &&
        Number.isFinite(anchorSecond + anchorCycle + anchorCps) &&
        anchorCps > 0
          ? anchorCycle + Math.max(0, frame / sr - anchorSecond) * anchorCps
          : null;
    }
    if (
      Atomics.load(w, ORBIT_PEAKS_SEQ) !== 0 &&
      readSeq(w, ORBIT_PEAKS_SEQ, ORBIT_PEAKS, orbitPeaks)
    ) {
      for (let i = 0; i < MAX_ORBITS; i += 1) orbitOut[i] = f(i);
      p.sampleBytes = u(OP_SAMPLE_BYTES);
      p.reverbBytes = u(OP_REVERB_BYTES);
      p.dspLoad = f(OP_DSP_LOAD);
      p.dspPeakLoad = f(OP_DSP_PEAK_LOAD);
      p.dspMemBytes = u(OP_DSP_MEM_BYTES);
      p.peakL = f(OP_PEAK_L);
      p.peakR = f(OP_PEAK_R);
      p.lufs = f(OP_LUFS);
      p.auditionPeak = f(OP_AUDITION_PEAK);
      p.limitGr = f(OP_LIMIT_GR);
    }
    const peak = bitsFloat(words[T_PEAK]);
    const isIdle = playing === 0 && peak === 0 && (p.auditionPeak ?? 0) === 0;
    idleFrames = isIdle ? idleFrames + 1 : 0;
    // Sleep rAF when idle/silent (timer-only ~8.3 Hz) to eliminate 60-120 Hz idle wakeups.
    const wasIdle = pumpIdle;
    pumpIdle = isIdle && idleFrames > 4;
    if (pumpIdle && !wasIdle) return;
    const now = performance.now();
    if (!isIdle && now - lastPost < 14) return;
    lastPost = now;
    p.audio = context.state;
    p.sampleRate = sr;
    p.frame = frame;
    p.generation = wu(T_GENERATION);
    p.accepted = wu(T_ACCEPTED);
    p.stale = wu(T_STALE);
    p.refused = wu(T_REFUSED);
    p.late = wu(T_LATE);
    p.ringRefused = wu(T_RING_REFUSED);
    p.roleConflicts = wu(T_ROLE_CONFLICTS);
    p.flushed = wu(T_FLUSHED);
    p.peak = peak;
    if (!isIdle && sAudioTap && !document.hidden) {
      const stereo = sStereoTap;
      tapReadLatestStereo(
        sBridge,
        audioTap,
        stereo ? audioTapL : undefined,
        stereo ? audioTapR : undefined,
      );
      p.audioTap = audioTap;
      p.audioTapL = stereo ? audioTapL : undefined;
      p.audioTapR = stereo ? audioTapR : undefined;
      let slotMap: Record<number, Float32Array> | undefined;
      for (let k = 0; k < SLOT_TAP_MAX; k += 1) {
        const slotId = Atomics.load(w, SLOT_TAP_IDS + k);
        if (slotId < 0) continue;
        const buf = slotTapBufs[k];
        slotTapReadLatest(sBridge, k, buf);
        slotMap ??= {};
        slotMap[slotId] = buf;
      }
      p.slotTaps = slotMap;
    } else {
      p.audioTap = p.audioTapL = p.audioTapR = p.slotTaps = undefined;
    }
    send(p);
  };
  step();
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
send({ type: "frameReady" });
