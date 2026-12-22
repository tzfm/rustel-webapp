// Cross-origin isolated engine frame: owns AudioContext, AudioWorkletNode,
// active/standby Workers, SampleManager, lazy Tune.js scale loader, and
// sandboxed offline WAV export.

import { keepOffline } from "../offline.ts";
import { dropOffline } from "../offline-reset.ts";
import type {
  FromFrame,
  Mix,
  RawLintDiag,
  SampleSourceConfig,
  Telemetry,
  ToFrame,
} from "../protocol.ts";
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
  STOP,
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
import type {
  LocalSampleRaw,
  SampleCatalog,
  SampleManager,
  SampleManagerCallbacks,
  StretchPcm,
} from "./samples.ts";
import { getLoadedScalesJson, loadScalesJson } from "./scales.ts";
import type { StretchReply, ToStretch } from "./stretch-worker.ts";
import type { FromWorker, SliderBindings, ToWorker } from "./worker.ts";
import type { FromWorklet, ToWorklet, WorkletOptions } from "./worklet.ts";

const noop = (): void => undefined;
const APP_ORIGIN = __APP_ORIGIN__;
const TAP_SEND_SAMPLES = 2048;

let startedCtx: AudioContext | undefined;
let startedReady: Promise<void> | undefined;
let ready = false;
let sPair!: Opened;
let sNode!: AudioWorkletNode;
let sBridge!: Bridge;
let sSamples: ReturnType<typeof liveSampleBank> | undefined;
let sSliders: SliderBindings = {};
let sMixer!: Int32Array;
let sAudioTap = false;
let sStereoTap = false;
let halted = false;
let scoreOp = 0;
let offlineSeq = 0;
let stretchWorker: Worker | undefined;
let stretchWorkerSeq = 0;
let stretchSeq = 0;
let pendingStretch: { id: number; finish: (pcm: StretchPcm | null) => void } | undefined;

function closeStretchWorker(): void {
  stretchWorker?.terminate();
  stretchWorker = undefined;
  pendingStretch?.finish(null);
}

function openStretchWorker(module: WebAssembly.Module): Worker {
  if (stretchWorker !== undefined) return stretchWorker;
  const worker = new Worker(engineUrl(`stretch-worker.js?${BOOT_NONCE}&st=${++stretchWorkerSeq}`), {
    type: "module",
  });
  worker.onmessage = ({ data }: MessageEvent<StretchReply>) => {
    if (pendingStretch?.id === data.id) pendingStretch.finish(data.body);
  };
  worker.onerror = () => {
    if (worker === stretchWorker) closeStretchWorker();
  };
  worker.postMessage({ type: "init", module } satisfies ToStretch);
  stretchWorker = worker;
  return worker;
}

const sReplays = new Map<string, Extract<ToWorker, { type: "sl" }>>();
const lReplays = new Map<string, Extract<ToWorker, { type: "lane" }>>();
let abortPort: ((err: Error) => void) | undefined;
let wakePump: (() => void) | undefined;
const decoder = new TextDecoder();
let samplesMod: Promise<typeof import("./samples.ts")> | undefined;
let sharedCatalog: SampleCatalog | undefined;
let activeNotify: (entries: [string, number][]) => void = noop;
let pendingSources: SampleSourceConfig[] | undefined;
let pendingLocalRaw: LocalSampleRaw[] = [];
let catalogMgr: SampleManager | undefined;
let sScalesInstalled = false;
let silentSink = false;
let lastMasterBits = floatBits(1);
let hiddenAt = 0;
let staleAudio = false;
let ctxBornAt = 0;
let ctxGestured = false;
let ctxEverRan = false;
let pendingReset = false;
let workletSeq = 0;
let lastQuanta = 0;
let resumeWatch: ReturnType<typeof setTimeout> | undefined;

/** Writes a line to the log of the page. */
const say = (log: string) => send({ type: "traces", events: [{ f: 0, d: 0, g: 0, log }] });

const loadSamplesMod = () => (samplesMod ??= import("./samples.ts"));

async function getCatalog(): Promise<SampleCatalog> {
  if (sharedCatalog) return sharedCatalog;
  const { createSampleCatalog } = await loadSamplesMod();
  if (!sharedCatalog) {
    sharedCatalog = createSampleCatalog(
      (entries) => activeNotify(entries),
      () => send({ type: "catalogChanged" }),
      (fault) => say(`[samples] ${fault}`),
    );
    if (pendingSources) void sharedCatalog.setGlobalSources(pendingSources);
  }
  return sharedCatalog;
}

const WASMS = ["engine.wasm", "dsp.wasm", "transpiler.wasm"] as const;
const modCache: Record<string, Promise<WebAssembly.Module> | undefined> = {};

function getMod(name: string): Promise<WebAssembly.Module> {
  modCache[name] ??= WebAssembly.compileStreaming(fetch(engineUrl(name))).catch((err) => {
    modCache[name] = undefined;
    throw err;
  });
  return modCache[name];
}

for (const name of WASMS) void getMod(name).catch(noop);

type LintWasm = {
  memory: WebAssembly.Memory;
  tp_scratch: (n: number) => number;
  tp_lint: (n: number, lang: number) => number;
  tp_result: () => number;
};
let lintWasm: LintWasm | undefined;
const enc = new TextEncoder();

async function runLint(text: string, lang: number): Promise<RawLintDiag[]> {
  try {
    lintWasm ??= new WebAssembly.Instance(await getMod(WASMS[2]), {})
      .exports as unknown as LintWasm;
    const w = lintWasm;
    const b = enc.encode(text);
    const u8 = (p: number, n: number) => new Uint8Array(w.memory.buffer, p, n);
    u8(w.tp_scratch(b.length), b.length).set(b);
    const n = w.tp_lint(b.length, lang);
    return n < 0 ? [] : (JSON.parse(decoder.decode(u8(w.tp_result(), n))) as RawLintDiag[]);
  } catch {
    lintWasm = undefined;
    return [];
  }
}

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
  return /\b(?:tune|xen)\s*\(|#\s*(?:tune|xen)\b/.test(text);
}

// Only a sample request needs the bank and its decoders.
function liveSampleBank(callbacks: SampleManagerCallbacks) {
  let current: SampleManager | undefined;
  let loading: Promise<SampleManager> | undefined;
  return {
    get current() {
      return current;
    },
    async load() {
      if (current) return current;
      if (!loading) {
        loading = (async () => {
          const [{ SampleManager }, catalog] = await Promise.all([loadSamplesMod(), getCatalog()]);
          if (!current) {
            current = new SampleManager(callbacks, catalog);
            if (pendingLocalRaw.length > 0) {
              current.restoreLocalRaw(pendingLocalRaw);
            }
          }
          return current;
        })();
      }
      return loading;
    },
  };
}

async function bringUp(context: AudioContext, first?: Worker): Promise<void> {
  if (!crossOriginIsolated) {
    throw new Error("Cross-origin isolation required.");
  }
  // Load worklet script in parallel with Wasm streaming compilation and active Worker startup.
  const workletAdded = context.audioWorklet.addModule(
    engineUrl(`worklet.js?${BOOT_NONCE}&w=${++workletSeq}`),
  );
  const [engine, transpiler] = await Promise.all([getMod(WASMS[0]), getMod(WASMS[2])]);

  let nodeRef: AudioWorkletNode | undefined;
  let pairRef: Opened | undefined;
  let commitWaiter: { sequence: number; finish: (ok: boolean) => void } | undefined;
  let commitSequence = 0;
  let bankGeneration = 0;

  const bcast = (msg: ToWorker) => pairRef?.bc(msg);
  const postW = (msg: ToWorklet) => nodeRef?.port.postMessage(msg);

  let installChain: Promise<unknown> = Promise.resolve();
  const samples = liveSampleBank({
    decode: (bytes) => context.decodeAudioData(bytes),
    targetSampleRate: context.sampleRate,
    installToWorklet(id, sampleRate, channels, pcm, chunkSize) {
      const generation = bankGeneration;
      const job = async (): Promise<boolean> => {
        if (!nodeRef || context !== startedCtx || generation !== bankGeneration) return false;
        postW({ type: "sb", id, sr: sampleRate, ch: channels, n: pcm.length });
        const direct =
          pcm.length <= chunkSize && !pcm.byteOffset && pcm.byteLength === pcm.buffer.byteLength;
        for (let o = 0, step = 0; o < pcm.length; o += chunkSize, step += 1) {
          if (step > 0 && (step & 15) === 0) await new Promise((r) => setTimeout(r, 0));
          if (context !== startedCtx || generation !== bankGeneration) return false;
          const chunk = direct ? pcm : pcm.slice(o, o + chunkSize);
          nodeRef.port.postMessage({ type: "sc", id, o, d: chunk }, [chunk.buffer]);
        }
        return new Promise<boolean>((resolve) => {
          const sequence = ++commitSequence;
          const finish = (ok: boolean) => {
            clearTimeout(timer);
            commitWaiter = undefined;
            resolve(ok);
          };
          const timer = setTimeout(() => finish(false), 15_000);
          commitWaiter = { sequence, finish };
          postW({ type: "sk", id, sequence });
        });
      };
      const p = installChain.then(job, job);
      installChain = p;
      return p;
    },
    evictFromWorklet: (id) => postW({ type: "sx", id }),
    async stretchInWorker(job) {
      const generation = bankGeneration;
      if (context !== startedCtx) return null;
      const module = await getMod("stretch.wasm");
      if (context !== startedCtx || generation !== bankGeneration) return null;
      const worker = openStretchWorker(module);
      return new Promise<StretchPcm | null>((resolve) => {
        const id = ++stretchSeq;
        const finish = (pcm: StretchPcm | null): void => {
          clearTimeout(timer);
          pendingStretch = undefined;
          resolve(pcm);
        };
        const timer = setTimeout(closeStretchWorker, 60_000);
        pendingStretch = { id, finish };
        try {
          worker.postMessage(
            { ...job, type: "stretch", id } satisfies ToStretch,
            job.pcm ? [job.pcm.buffer] : [],
          );
        } catch {
          finish(null);
        }
      });
    },
    clearWorkletSamples() {
      bankGeneration += 1;
      commitWaiter?.finish(false);
      if (context === startedCtx) closeStretchWorker();
      postW({ type: "sa" });
      bcast({ type: "cs" });
    },
    notifyWorkersVariantsBatch: (e) => bcast({ type: "vb", e }),
    notifyWorkersReady: (m) => bcast({ type: "sr", m }),
    notifyWorkersFontReady: (m) => bcast({ type: "fr", m }),
    notifyWorkersStretchReady: (m) => bcast({ type: "xs", m }),
    notifyWorkersStretchState: (sound, variant, ratio, begin, end, state) =>
      bcast({ type: "xs2", sound, variant, ratio, begin, end, state }),
    notifyWorkersState: (sound, variant, state) => bcast({ type: "ss", sound, variant, state }),
    onStatus: (sound, variant, state, detail, stretch) =>
      send({ type: "sampleStatus", sound, variant, state, detail, stretch }),
    onWaveform: (sound, variant, peaks, durationSecs) =>
      send({ type: "sampleWaveform", sound, variant, peaks, durationSecs }),
  });

  const sampleError = (error: unknown) => {
    if (context === startedCtx) send({ type: "fatal", error: errText(error) });
  };
  let hadScoreSpecs = false;
  let scalesInstalled = false;
  const [pair, dspModule] = await Promise.all([
    openPair({
      e: engine,
      t: transpiler,
      sr: context.sampleRate,
      first,
      send,
      onSs: (specs, aliases) => {
        if (!hadScoreSpecs && specs.length === 0 && !aliases?.length) return;
        hadScoreSpecs = specs.length > 0 || Boolean(aliases?.length);
        void getCatalog()
          .then((cat) => cat.setScoreSpecs(specs, aliases))
          .catch(sampleError);
      },
      onSr: (items) =>
        void samples
          .load()
          .then((bank) => bank.requestBatch(items))
          .catch(sampleError),
      onSb(bindings) {
        sSliders = bindings;
      },
      onWs(postToOne) {
        const scales = getLoadedScalesJson();
        if (scales !== null) {
          postToOne({ type: "is", json: scales });
          scalesInstalled = true;
        }
        if (samples.current) samples.current.syncWorker();
        else if (sharedCatalog) {
          const counts = sharedCatalog.variants();
          if (counts.length) postToOne({ type: "vb", e: counts });
        }
        sReplays.forEach(postToOne);
        lReplays.forEach(postToOne);
      },
    }),
    getMod(WASMS[1]),
    workletAdded,
  ]);
  pairRef = pair;
  if (context !== startedCtx) {
    pair.close();
    return;
  }
  activeNotify = (e) => {
    if (context === startedCtx) bcast({ type: "vb", e });
  };

  let node: AudioWorkletNode;
  let bridge: Bridge;
  let mx: Int32Array;
  try {
    const opened = pair;
    bridge = opened.bridge;
    mx = opened.mx;
    const options: WorkletOptions = {
      module: dspModule,
      buffer: opened.buffer,
      rb: opened.rb,
    };
    node = new AudioWorkletNode(context, "renderer", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: options,
    });
    nodeRef = node;
    node.onprocessorerror = () => {
      if (context !== startedCtx) return;
      halted = true;
      const err = new Error("The renderer stopped.");
      abortPort?.(err);
      send({ type: "fatal", error: err.message });
    };
    node.port.addEventListener("message", (event: MessageEvent<FromWorklet>) => {
      const data = event.data;
      if (data?.type === "sm") {
        if (data.sequence === commitWaiter?.sequence) commitWaiter.finish(data.ok);
      } else if (data?.type === "rec") {
        send({ type: "recChunk", pcm: data.pcm, sampleRate: context.sampleRate }, [
          data.pcm.buffer,
        ]);
      }
    });
    node.port.start();
    if (!(await askWorklet(node, { type: "c", bytes: opened.cn }, "c")).ok) {
      throw new Error("Event layout mismatch.");
    }
    if (context !== startedCtx) {
      pair.close();
      return;
    }
    node.connect(context.destination);
  } catch (error) {
    pair.close();
    throw error;
  }

  sPair = pair;
  sNode = node;
  sBridge = bridge;
  sSamples = samples;
  sScalesInstalled = scalesInstalled;
  sSliders = {};
  sMixer = mx;
  if (silentSink) {
    mx[MX_MASTER] = 0;
    lockWrite(bridge.words, MIXER_SEQ, MIXER, mx);
  }
  sAudioTap = sStereoTap = false;
  ready = true;
  if (pendingLocalRaw.length > 0) void samples.load().catch(sampleError);
  startPump(context);
  resumePreview();
  watchAudio(context, 1200);
}

function setPlaybackSession(): void {
  try {
    const s = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
    if (s) s.type = "playback";
  } catch {}
}

let pendingTap: ReturnType<typeof setTimeout> | undefined;
let blockedPreview: Extract<ToFrame, { type: "audition" }> | undefined;

// Keep only the last preview while the browser waits for a direct audio gesture.
function resumePreview(): void {
  if (!blockedPreview || !ready || startedCtx?.state !== "running") return;
  fastHandle(blockedPreview);
}

const emitAudio = (state: AudioContextState, tapped?: boolean): void => {
  if (tapped) {
    send({ type: "audioGesture", state, tapped, reset: pendingReset });
    pendingReset = false;
  } else if (pendingTap === undefined) {
    send({ type: "audioGesture", state: staleAudio ? "interrupted" : state });
  }
};

function watchAudio(ctx: AudioContext, ms: number): void {
  clearTimeout(resumeWatch);
  const q0 = lastQuanta;
  resumeWatch = setTimeout(() => {
    if (ctx === startedCtx && ready && !document.hidden) {
      if (ctx.state === "running" && lastQuanta === q0) staleAudio = true;
      if (ctx.state !== "running" || staleAudio) emitAudio(ctx.state);
    }
  }, ms);
}

function resetAudio(): void {
  blockedPreview = undefined;
  if (sSamples?.current) pendingLocalRaw = sSamples.current.exportLocalRaw();
  staleAudio = ready = sScalesInstalled = ctxGestured = ctxEverRan = false;
  pendingReset = true;
  ctxBornAt = lastQuanta = 0;
  activeNotify = noop;
  clearTimeout(resumeWatch);
  wakePump = undefined;
  closeStretchWorker();
  try {
    sNode?.disconnect();
    sPair?.close();
    void startedCtx?.close().catch(noop);
  } catch {}
  startedCtx = startedReady = sSamples = undefined;
}

function start(fromGesture = false): { context: AudioContext; ready: Promise<void> } {
  if (!startedCtx || startedCtx.state === "closed") {
    halted = staleAudio = ctxGestured = ctxEverRan = false;
    setPlaybackSession();
    const context = new AudioContext({ latencyHint: "interactive" });
    ctxBornAt = Date.now();
    startedCtx = context;
    if (fromGesture) {
      ctxGestured = true;
      wakeAudio(context);
    }
    const first = crossOriginIsolated ? spawnWorker("s=1") : undefined;
    context.addEventListener("statechange", () => {
      if (context !== startedCtx) return;
      if (context.state === "running") {
        staleAudio = false;
        ctxEverRan = true;
        resumePreview();
      } else if (context.state === ("interrupted" as AudioContextState)) {
        staleAudio = true;
      }
      emitAudio(context.state);
    });
    const p = bringUp(context, first);
    p.catch((error) => {
      first?.terminate();
      if (context !== startedCtx) return;
      resetAudio();
      send({ type: "fatal", error: errText(error) });
    });
    startedReady = p;
  } else if (fromGesture) {
    ctxGestured = true;
    wakeAudio(startedCtx);
  }
  return { context: startedCtx, ready: startedReady as Promise<void> };
}

function wakeAudio(context: AudioContext): void {
  setPlaybackSession();
  void context
    .resume()
    .catch(() => context.suspend().then(() => context.resume(), noop))
    .then(() => context === startedCtx && emitAudio(context.state), noop);
  try {
    const src = context.createBufferSource();
    src.buffer = context.createBuffer(1, 1, context.sampleRate);
    src.connect(context.destination);
    src.start(0);
  } catch {}
  wakePump?.();
}

// Direct synchronous user-gesture unlock inside the cross-origin engine frame (required by iOS Safari).
function unlockFromGesture(notifyTap: boolean): void {
  const preview = blockedPreview;
  if (
    startedCtx &&
    Date.now() - ctxBornAt > 1200 &&
    (staleAudio ||
      startedCtx.state === ("interrupted" as AudioContextState) ||
      (!preview && (ctxGestured || ctxEverRan) && startedCtx.state !== "running"))
  ) {
    resetAudio();
    blockedPreview = preview;
  }
  const { context } = start(true);
  if (preview) {
    resumePreview();
    return;
  }
  clearTimeout(pendingTap);
  pendingTap = notifyTap
    ? undefined
    : setTimeout(() => {
        pendingTap = undefined;
        emitAudio(context.state, true);
      }, 140);
  watchAudio(context, 1200);
  if (notifyTap) emitAudio(context.state, true);
}

const unlockBtn = document.getElementById("unlock");
if (unlockBtn !== null) {
  unlockBtn.addEventListener("touchend", (event) => {
    // A second, synthetic click would start the score after unlocking a preview.
    if (blockedPreview) event.preventDefault();
    unlockFromGesture(false);
  });
  unlockBtn.addEventListener("click", () => unlockFromGesture(true));
}

addEventListener("pagehide", resetAudio);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  const away = hiddenAt && Date.now() - hiddenAt;
  hiddenAt = 0;
  wakePump?.();
  const ctx = startedCtx;
  if (ctx && ctx.state !== "closed") {
    const running = ctx.state === "running";
    if (!running && away >= 5000) staleAudio = true;
    emitAudio(ctx.state);
    if (!running && ready && !staleAudio) wakeAudio(ctx);
    else if (running && ready && away >= 5000) watchAudio(ctx, 450);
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

const doneMsg = (id: number) =>
  send({ type: "done", id, generation: ready ? controlGeneration(sBridge) : 0 });

async function ensureScalesInstalled(): Promise<void> {
  if (sScalesInstalled) return;
  const pair = sPair;
  try {
    const json = getLoadedScalesJson() ?? (await loadScalesJson());
    if (sPair === pair && ready) {
      pair.bc({ type: "is", json });
      sScalesInstalled = true;
    }
  } catch (error) {
    send({ type: "scalesStatus", loaded: false, error: errText(error) });
  }
}

async function getSampleMgr(sr = startedCtx?.sampleRate ?? 48_000): Promise<SampleManager> {
  if (sSamples) return sSamples.load();
  const [{ SampleManager }, catalog] = await Promise.all([loadSamplesMod(), getCatalog()]);
  if (!catalogMgr) {
    catalogMgr = new SampleManager(
      {
        decode: (b) => new OfflineAudioContext(1, 1, sr).decodeAudioData(b),
        installToWorklet: () => true,
        evictFromWorklet: noop,
        clearWorkletSamples: noop,
        notifyWorkersVariantsBatch: (e) => activeNotify(e),
        notifyWorkersReady: noop,
        notifyWorkersFontReady: noop,
        notifyWorkersState: noop,
        onStatus: noop,
      },
      catalog,
    );
    if (pendingLocalRaw.length > 0) catalogMgr.restoreLocalRaw(pendingLocalRaw);
  }
  return catalogMgr;
}

function writeMix(mx: Int32Array, mix: Mix): void {
  mx[MX_MASTER] = floatBits(fin(mix.master));
  for (let i = 0; i < MAX_ORBITS; i += 1) mx[MX_ORBITS + i] = floatBits(fin(mix.orbits[i]));
  mx[MX_LIMIT_FLAGS] = mix.limitFlags;
  mx[MX_LIMIT_CEILING] = floatBits(fin(mix.limitCeiling, -1));
}

async function runOfflineExport({
  id,
  text,
  length,
  mix,
}: Extract<ToFrame, { type: "exportWav" }>): Promise<void> {
  if (startedReady !== undefined && !ready) await startedReady.catch(noop);
  const [engineModule, dspModule, transpilerModule] = await Promise.all(WASMS.map(getMod));
  let scalesJson = getLoadedScalesJson();
  if (scalesJson === null && scoreNeedsNamedScales(text)) {
    scalesJson = await loadScalesJson().catch(() => null);
  }
  const sr = startedCtx?.sampleRate ?? 48_000;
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
          void getSampleMgr(sr)
            .then((bank) => bank.offline(data.items, data.ss, data.ba))
            .catch(() => ({ samples: [], fonts: [], stretches: [], variants: [] }))
            .then(async (res) => {
              if (done) return;
              const stretchModule = res.stretches.length ? await getMod("stretch.wasm") : undefined;
              if (done) return;
              const xfer: Transferable[] = [
                ...res.samples.map((s) => s.pcm.buffer),
                ...res.fonts.flatMap((f) => f.zones.map((z) => z.pcm.buffer)),
              ];
              worker.postMessage({ type: "or", ...res, stretchModule } satisfies ToWorker, xfer);
            })
            .catch((error) => finish(error));
          return;
        }
        finish(undefined, data);
      };
      worker.onerror = (event) => finish(new Error(event.message || "Offline worker failed."));
      const variants = sharedCatalog?.variants();
      // The text has the number of each slider.
      const replays: ToWorker[] = [...lReplays.values()];
      if (variants?.length) replays.push({ type: "vb", e: variants });
      const mx = new Int32Array(MX_LIMIT_CEILING + 1);
      writeMix(mx, mix);
      worker.postMessage({
        type: "ow",
        id,
        e: engineModule,
        d: dspModule,
        t: transpilerModule,
        text,
        length,
        sr,
        sj: scalesJson,
        mx,
        rp: replays,
      } satisfies ToWorker);
    });
    if (result.type === "wavReady") {
      const { bytes, refused } = result;
      refused.forEach(say);
      send({ type: "wavReady", id, bytes, refused }, [bytes]);
    } else if (result.type === "failed") {
      send(result);
    } else if (result.type === "fatal") {
      send({ type: "failed", id, error: result.error });
    }
  } finally {
    done = true;
    worker.terminate();
  }
}

function fastHandle(message: ToFrame): boolean {
  switch (message.type) {
    case "audition":
      blockedPreview = undefined;
      wakePump?.();
      sSamples?.current?.emitCachedWaveform(message.sound, message.variant ?? 0);
      sPair.pa(message);
      return true;
    case "auditionStop":
      sPair.pa(message);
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
      sPair.bc(msg);
      doneMsg(message.id);
      return true;
    }
    default:
      return false;
  }
}

async function handle(message: ToFrame, retried = false): Promise<void> {
  const myOp =
    message.type === "play" || message.type === "set" || message.type === "stop"
      ? ++scoreOp
      : scoreOp;
  try {
    if (
      blockedPreview &&
      (message.type === "auditionStop" ||
        message.type === "stop" ||
        message.type === "play" ||
        message.type === "resetAudio")
    ) {
      blockedPreview = undefined;
      send({ type: "audioGesture", state: startedCtx?.state ?? "closed", preview: false });
    }
    // Zero-await synchronous fast path once AudioContext is running & session is up.
    if (ready && startedCtx?.state === "running" && fastHandle(message)) {
      return;
    }
    switch (message.type) {
      case "lint":
        send({ type: "linted", id: message.id, diags: await runLint(message.text, message.lang) });
        return;
      case "importMidi": {
        const { importMidi } = await import("./midi.ts");
        const score = importMidi(await getMod(WASMS[0]), message.bytes);
        send({ type: "midiScore", id: message.id, ...score });
        return;
      }
      case "exportWav":
        await runOfflineExport(message);
        return;
      case "getSampleCatalog":
        send({
          type: "sampleCatalog",
          id: message.id,
          items: await (await getCatalog()).entries(),
        });
        return;
      case "setSampleSources":
        pendingSources = message.sources;
        if (message.sources.length > 0 || sharedCatalog) {
          await (await getCatalog()).setGlobalSources(message.sources);
        }
        doneMsg(message.id);
        return;
      case "refreshSampleSources":
        await (await getCatalog()).refreshSources(message.spec);
        doneMsg(message.id);
        return;
      case "removeLocalSample": {
        const clean = message.sound.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "local";
        const mgr = await getSampleMgr();
        mgr.removeLocal(clean, message.variant);
        pendingLocalRaw = pendingLocalRaw.filter((item) => {
          if (item.sound !== clean) return true;
          if (message.variant === undefined || item.variant === message.variant) return false;
          if (item.variant > message.variant) item.variant--;
          return true;
        });
        doneMsg(message.id);
        return;
      }
      case "clearSampleCache": {
        const mgr = await getSampleMgr();
        await mgr.clearCache();
        doneMsg(message.id);
        return;
      }
      case "setAudioCacheLimit":
        await (await loadSamplesMod()).setAudioCacheLimit(message.bytes);
        void navigator.storage?.persist().catch(noop);
        doneMsg(message.id);
        return;
      case "dropOffline":
        await (await getSampleMgr()).clearCache();
        await dropOffline();
        doneMsg(message.id);
        return;
      case "getSampleSources": {
        const mgr = await getSampleMgr();
        await Promise.race([
          Promise.all([mgr.catalog.ensureDefaults(), mgr.catalog.ensureGmFonts()]),
          new Promise<void>((r) => setTimeout(r, 1200)),
        ]);
        const [sources, stats] = await Promise.all([mgr.sourceReports(), mgr.cacheStats()]);
        send({ type: "sampleSources", id: message.id, sources, stats });
        return;
      }
      case "restoreLocalSamples": {
        if (message.items.length > 0) {
          const merged = new Map<string, LocalSampleRaw>();
          for (const item of pendingLocalRaw) merged.set(`${item.sound}:${item.variant}`, item);
          for (const item of message.items) merged.set(`${item.sound}:${item.variant}`, item);
          pendingLocalRaw = [...merged.values()];
          const mgr = await getSampleMgr();
          mgr.restoreLocalRaw(message.items);
        }
        doneMsg(message.id);
        return;
      }
      case "clearSamples":
        pendingLocalRaw = [];
        if (sSamples) (await sSamples.load()).clearAll();
        else if (catalogMgr) catalogMgr.clearAll();
        else if (sharedCatalog) sharedCatalog.clearLocal();
        doneMsg(message.id);
        return;
      case "resetAudio":
        resetAudio();
        staleAudio = true;
        emitAudio("interrupted");
        return;
    }
    const { context, ready: readyP } = start();
    const needsWake =
      message.type === "play" || message.type === "set" || message.type === "audition";
    if (needsWake) {
      wakePump?.();
      if (context.state !== "running") wakeAudio(context);
    }
    if (message.type === "audition" && context.state !== "running") {
      blockedPreview = message;
      send({ type: "audioGesture", state: context.state, preview: true });
      return;
    }
    await readyP;
    if (context !== startedCtx || !ready) {
      if (myOp === scoreOp && !retried) return handle(message, true);
      throw new Error("superseded");
    }
    if (needsWake && context.state !== "running") wakeAudio(context);
    if (fastHandle(message)) return;
    switch (message.type) {
      case "play":
      case "set":
        if (message.type === "play") watchAudio(context, 1200);
        if (scoreNeedsNamedScales(message.text)) await ensureScalesInstalled();
        if (myOp !== scoreOp) throw new Error("superseded");
        sReplays.clear();
        await sPair.post(message);
        return;
      case "stop":
        await sPair.post(message);
        break;
      case "allocations":
        send({
          type: "allocations",
          id: message.id,
          count: (await askWorklet(sNode, { type: "a" }, "a")).count,
        });
        return;
      case "mixer":
        writeMix(sMixer, message);
        lastMasterBits = sMixer[MX_MASTER];
        if (silentSink) sMixer[MX_MASTER] = 0;
        lockWrite(sBridge.words, MIXER_SEQ, MIXER, sMixer);
        break;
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
        // Only one lane is solo, so a solo takes the place of the one before it.
        else if (message.action === "solo") lReplays.set("solo", message);
        else lReplays.set(`${message.action}:${message.lane}`, message);
        sPair.bc(message);
        break;
      case "midiCc":
      case "cps":
        sPair.bc(message);
        return;
      case "rec":
        sNode.port.postMessage(message);
        break;
      case "sink": {
        const ctx = startedCtx as
          | (AudioContext & { setSinkId?: (id: string | { type: "none" }) => Promise<void> })
          | undefined;
        if (message.sinkId === "__silent__") {
          silentSink = true;
          sMixer[MX_MASTER] = 0;
          lockWrite(sBridge.words, MIXER_SEQ, MIXER, sMixer);
          void ctx?.setSinkId?.({ type: "none" }).catch(noop);
        } else {
          silentSink = false;
          sMixer[MX_MASTER] = lastMasterBits;
          lockWrite(sBridge.words, MIXER_SEQ, MIXER, sMixer);
          if (ctx?.setSinkId) await ctx.setSinkId(message.sinkId);
        }
        break;
      }
      case "uploadSample":
        await (await getSampleMgr()).installLocalFile(
          message.sound,
          message.variant,
          message.bytes,
        );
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
  const alive = () => !halted && context === startedCtx && context.state !== "closed";
  const step = (): void => {
    cancelAnimationFrame(rafId);
    clearTimeout(timerId);
    if (!alive()) return;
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
    if (alive()) {
      pumpIdle = false;
      idleFrames = 0;
      step();
    }
  };
  const f = (i: number) => bitsFloat(orbitPeaks[i]);
  const u = (i: number) => orbitPeaks[i] >>> 0;
  const wu = (i: number) => words[i] >>> 0;
  const tick = (): void => {
    const w = sBridge.words;
    if (!readSeq(w, TELEMETRY_SEQ, TELEMETRY, words)) return;
    const q = wu(T_QUANTA);
    if (q !== lastQuanta) {
      lastQuanta = q;
      if (context.state === "running") staleAudio = false;
    }
    const frame = lastQuanta * QUANTUM;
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
    p.stopping = Atomics.load(w, STOP) === 2;
    const isIdle = playing === 0 && !p.stopping && peak === 0 && (p.auditionPeak ?? 0) === 0;
    idleFrames = isIdle ? idleFrames + 1 : 0;
    // Sleep rAF when idle/silent (timer-only ~8.3 Hz) to eliminate 60-120 Hz idle wakeups.
    const wasIdle = pumpIdle;
    pumpIdle = isIdle && idleFrames > 4;
    if (pumpIdle && !wasIdle) return;
    const now = performance.now();
    if (!isIdle && now - lastPost < 14) return;
    lastPost = now;
    p.audio = staleAudio ? "interrupted" : context.state;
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
// The app names its build in the frame URL. An embedded player names none, and keeps no files.
if (location.search.includes("v=")) keepOffline();
