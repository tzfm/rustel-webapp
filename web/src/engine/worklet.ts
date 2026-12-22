// AudioWorkletProcessor around `dsp.wasm`.
//
// Zero allocations and zero object creations inside `process()` hot path:
// all TypedArray views and scratch buffers are created once before quantum 0
// and rebuilt only if wasm linear memory grows.

import {
  bitsFloat,
  CONTROL,
  CONTROL_SEQ,
  CONTROL_WORDS,
  floatBits,
  LIVE_CTRL_BASE,
  LIVE_CTRL_HEAD,
  LIVE_CTRL_SLOTS,
  LIVE_CTRL_STRIDE,
  LIVE_CTRL_TAIL,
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
  openBridge,
  QUANTA,
  QUANTUM,
  RING_HEAD,
  RING_SLOTS,
  RING_TAIL,
  ringPending,
  ringRelease,
  SLOT_TAP_FRAMES,
  SLOT_TAP_IDS,
  SLOT_TAP_MAX,
  SLOT_TAP_WRITE,
  STOP,
  T_PEAK,
  T_QUANTA,
  TELEMETRY,
  TELEMETRY_SEQ,
  TELEMETRY_WORDS,
  tapWriteQuantum,
  wordsFloat64,
  wordsValue,
} from "./bridge.ts";

const INBOX_RECORDS = 64;
const VOICES = 128;
const STAGE_SLOTS = 2048;
const STAGE_MASK = STAGE_SLOTS - 1;
const PEAK_WINDOW = 32;
const MODULE_TELEMETRY_WORDS = 8;
const MODULE_CONTROL_WORDS = CONTROL_WORDS + 1;

export type ToWorklet =
  | { type: "c"; bytes: Uint8Array }
  | { type: "a" }
  | { type: "sb"; id: number; sr: number; ch: number; n: number }
  | { type: "sc"; id: number; o: number; d: Float32Array }
  | { type: "sk"; id: number; sequence: number }
  | { type: "sx"; id: number }
  | { type: "sa" }
  | { type: "rec"; on: boolean };

export type FromWorklet =
  | { type: "c"; ok: boolean }
  | { type: "a"; count: number }
  | { type: "sm"; sequence: number; ok: boolean }
  | { type: "rec"; pcm: Float32Array };

export interface WorkletOptions {
  module: WebAssembly.Module;
  buffer: SharedArrayBuffer;
  rb: number;
}

interface DspExports {
  memory: WebAssembly.Memory;
  dsp_init(sampleRate: number, voiceCapacity: number): number;
  dsp_render(frame: number, records: number): number;
  dsp_allocations(): number;
  dsp_canonical_matches(): number;
  dsp_service_reverb(): number;
  dsp_reverb_bytes(): number;
  dsp_sample_begin(id: number, sampleRate: number, channels: number, totalSamples: number): number;
  dsp_sample_commit(id: number): number;
  dsp_sample_clear(id: number): number;
  dsp_sample_bytes(): number;
  dsp_set_live_control(bindingLo: number, bindingHi: number, value: number, smooth: number): void;
  dsp_set_limiter(flags: number, ceilingDb: number): void;
  dsp_visual_mix(slot: number): number;
  dsp_is_idle_stopped(): number;
}

function createRenderer(
  options: WorkletOptions,
  port: MessagePort,
): (outputs: Float32Array[][]) => boolean {
  const { module, buffer, rb: recordBytes } = options;
  const dsp = new WebAssembly.Instance(module, {}).exports as unknown as DspExports;
  const address = dsp.dsp_init(sampleRate, VOICES);
  if (address === 0) {
    throw new Error("the renderer refused its arguments");
  }
  const f = new Uint32Array(dsp.memory.buffer, address, 17).slice();
  const inboxBase = f[1];
  const genW = f[14] >>> 2;
  const frameW = f[15] >>> 2;
  const visHiW = (f[16] >>> 2) + 1;

  let memBuf: ArrayBuffer | null = null;
  let vBytes!: Uint8Array;
  let vU32!: Uint32Array;
  let vF32!: Float32Array;
  let vControl!: Uint32Array;
  let vMix!: Float32Array;
  let vOutL!: Float32Array;
  let vOutR!: Float32Array;
  let vMeters!: Float32Array;
  let vSlotMono!: Float32Array;
  let vTelemetry!: Uint32Array;
  let vOrbitPeaksI32!: Int32Array;
  let vOrbitGainsI32!: Int32Array;
  let vMasterGainI32!: Int32Array;
  let vVisualMask!: Uint32Array;
  let vReverbNeed!: Uint32Array;

  const ensureViews = (): void => {
    const b = dsp.memory.buffer;
    if (b === memBuf) return;
    memBuf = b;
    vBytes = new Uint8Array(b);
    vU32 = new Uint32Array(b);
    vF32 = new Float32Array(b);
    vControl = new Uint32Array(b, f[2], MODULE_CONTROL_WORDS);
    vMix = new Float32Array(b, f[3], QUANTUM * 2);
    vTelemetry = new Uint32Array(b, f[4], MODULE_TELEMETRY_WORDS);
    vOrbitPeaksI32 = new Int32Array(b, f[5], MAX_ORBITS);
    vOrbitGainsI32 = new Int32Array(b, f[6], MAX_ORBITS);
    vMasterGainI32 = new Int32Array(b, f[7], 1);
    vVisualMask = new Uint32Array(b, f[8], 2);
    vReverbNeed = new Uint32Array(b, f[9], 1);
    vOutL = new Float32Array(b, f[10], QUANTUM);
    vOutR = new Float32Array(b, f[11], QUANTUM);
    vMeters = new Float32Array(b, f[12], 5);
    vSlotMono = new Float32Array(b, f[13], QUANTUM);
  };
  ensureViews();

  const bridge = openBridge(buffer, recordBytes);
  const ringU32 = new Uint32Array(buffer, bridge.ring.byteOffset, bridge.ring.byteLength >>> 2);
  const sameSize = f[0] === recordBytes;
  const recordWords = recordBytes >>> 2;
  const stage = new Uint8Array(STAGE_SLOTS * recordBytes);
  const stageU32 = new Uint32Array(stage.buffer);
  const copyWords = (
    src: Uint32Array,
    sOff: number,
    dst: Uint32Array,
    dOff: number,
    len: number,
  ) => {
    for (let i = 0; i < len; i += 1) dst[dOff + i] = src[sOff + i];
  };
  const stageFrame = new Float64Array(STAGE_SLOTS);
  const stageGen = new Float64Array(STAGE_SLOTS);
  let stageHead = 0;
  let stageTail = 0;
  let curGen = 0;
  let curTakeover = 0;
  const admitFrames = Math.round(sampleRate * 0.024);
  const snapshot = new Int32Array(CONTROL_WORDS);
  const telemetry = new Int32Array(TELEMETRY_WORDS);
  const mixerScratch = new Int32Array(MIXER_WORDS);
  const orbitPeakOut = new Int32Array(ORBIT_PEAKS_WORDS);
  let verified = false;
  let quanta = 0;
  let lastMixerSeq = -1;
  let lastControlSeq = -1;
  let needTap = false;
  const armedSlots = new Int32Array(SLOT_TAP_MAX);
  let armedSlotCount = 0;
  let silentStopped = false;
  let stopping = true;
  let prevStopped = 1;
  let auditionGrace = 0;
  let orbitPeaksCleared = false;
  let cachedSampleBytes = 0;
  let cachedReverbBytes = 0;
  let windowPeakL = 0;
  let lastWindowPeakL = 0;
  let windowPeakR = 0;
  let lastWindowPeakR = 0;
  let windowAuditionPeak = 0;
  let lastWindowAuditionPeak = 0;
  let dspLoad = 0;
  let windowDspPeak = 0;
  let lastDspPeak = 0;
  let dateAccMs = 0;
  let dateAccQuanta = 0;
  const invBudget = (100 * sampleRate) / (QUANTUM * 1000);
  const hasPerfClock = typeof performance !== "undefined" && typeof performance.now === "function";
  let stagingPtr = 0;
  let stagingId = 0;
  let stagingLen = 0;
  let recBuf: Float32Array | null = null;
  let recAt = 0;

  const reply = (message: FromWorklet): void => {
    port.postMessage(message);
  };

  port.onmessage = (event: MessageEvent<ToWorklet>): void => {
    const message = event.data;
    ensureViews();
    switch (message.type) {
      case "c":
        if (sameSize && message.bytes.length === recordBytes) {
          vBytes.set(message.bytes, inboxBase);
          verified = dsp.dsp_canonical_matches() === 1;
        }
        reply({ type: "c", ok: verified });
        break;
      case "a":
        reply({ type: "a", count: dsp.dsp_allocations() });
        break;
      case "sb": {
        const ptr = dsp.dsp_sample_begin(message.id, message.sr, message.ch, message.n);
        ensureViews();
        stagingPtr = ptr;
        stagingId = ptr ? message.id : 0;
        stagingLen = ptr ? message.n : 0;
        break;
      }
      case "sc": {
        if (stagingPtr === 0 || stagingId !== message.id) break;
        const end = message.o + message.d.length;
        if (message.o >= 0 && end <= stagingLen) {
          vF32.set(message.d, (stagingPtr >>> 2) + message.o);
        }
        break;
      }
      case "sk": {
        const ok = stagingId === message.id && dsp.dsp_sample_commit(message.id) >= 0;
        if (stagingId === message.id) {
          ensureViews();
          cachedSampleBytes = dsp.dsp_sample_bytes() >>> 0;
          stagingPtr = stagingId = stagingLen = 0;
        }
        reply({ type: "sm", sequence: message.sequence, ok });
        break;
      }
      case "sx":
        dsp.dsp_sample_clear(message.id);
        ensureViews();
        cachedSampleBytes = dsp.dsp_sample_bytes() >>> 0;
        break;
      case "sa":
        for (let id = 1; id < 2048; id += 1) dsp.dsp_sample_clear(id);
        ensureViews();
        stagingPtr = stagingId = stagingLen = cachedSampleBytes = 0;
        break;
      case "rec":
        if (message.on) {
          recBuf = new Float32Array(8192);
          recAt = 0;
        } else if (recBuf !== null) {
          if (recAt > 0) {
            const tail = recBuf.slice(0, recAt);
            port.postMessage({ type: "rec", pcm: tail } satisfies FromWorklet, [tail.buffer]);
          }
          recBuf = null;
        }
        break;
    }
  };

  const drainLiveControls = (words: Int32Array): void => {
    let head = Atomics.load(words, LIVE_CTRL_HEAD);
    const tail = Atomics.load(words, LIVE_CTRL_TAIL);
    if (tail === head) return;
    let processed = 0;
    while (((tail - head) | 0) > 0 && processed < LIVE_CTRL_SLOTS) {
      const base = LIVE_CTRL_BASE + (head & (LIVE_CTRL_SLOTS - 1)) * LIVE_CTRL_STRIDE;
      dsp.dsp_set_live_control(
        words[base] >>> 0,
        words[base + 1] >>> 0,
        wordsFloat64(words, base + 2),
        1,
      );
      head = (head + 1) | 0;
      processed += 1;
    }
    if (processed > 0) {
      Atomics.store(words, LIVE_CTRL_HEAD, head);
    }
  };

  return (outputs: Float32Array[][]): boolean => {
    if (!verified) {
      return true;
    }
    ensureViews();
    const words = bridge.words;

    // Drain lock-free mixer + visual mask snapshot only when sequence changed
    const mixerSeq = Atomics.load(words, MIXER_SEQ);
    if (
      mixerSeq !== lastMixerSeq &&
      (mixerSeq & 1) === 0 &&
      lockRead(words, MIXER_SEQ, MIXER, mixerScratch)
    ) {
      lastMixerSeq = mixerSeq;
      vMasterGainI32[0] = mixerScratch[MX_MASTER];
      for (let i = 0; i < MAX_ORBITS; i += 1) vOrbitGainsI32[i] = mixerScratch[MX_ORBITS + i];
      const vLo = mixerScratch[MX_VISUAL_LO] >>> 0;
      const vHi = mixerScratch[MX_VISUAL_HI] >>> 0;
      vVisualMask[0] = vLo;
      vVisualMask[1] = vHi;
      let sc = 0;
      for (let b = 0; b < 63 && sc < SLOT_TAP_MAX; b += 1) {
        if ((((b < 32 ? vLo : vHi) >>> (b & 31)) & 1) !== 0) armedSlots[sc++] = b;
      }
      armedSlotCount = sc;
      for (let k = 0; k < SLOT_TAP_MAX; k += 1) {
        Atomics.store(words, SLOT_TAP_IDS + k, k < sc ? armedSlots[k] : -1);
      }
      needTap = mixerScratch[MX_TAP_NEEDED] !== 0;
      dsp.dsp_set_limiter(
        mixerScratch[MX_LIMIT_FLAGS] >>> 0,
        bitsFloat(mixerScratch[MX_LIMIT_CEILING]),
      );
    }

    // Drain lock-free live slider updates (0 allocations)
    drainLiveControls(words);

    // Control snapshot (only when sequence changed) and paced event admission
    const tail = Atomics.load(words, RING_TAIL);
    let records = 0;
    const ctrlSeq = Atomics.load(words, CONTROL_SEQ);
    let controlOk = (ctrlSeq & 1) === 0;
    if (controlOk && ctrlSeq !== lastControlSeq) {
      if (lockRead(words, CONTROL_SEQ, CONTROL, snapshot)) {
        lastControlSeq = ctrlSeq;
        vControl.set(snapshot);
        const nextGen = wordsValue(snapshot, 0);
        const nextTakeover = wordsValue(snapshot, 2);
        if (nextGen !== curGen) {
          curGen = nextGen;
          curTakeover = nextTakeover;
          let w = stageHead;
          for (let r = stageHead; r !== stageTail; r = (r + 1) | 0) {
            const rs = r & STAGE_MASK;
            if (stageGen[rs] === nextGen || stageFrame[rs] < nextTakeover) {
              if (w !== r) {
                const ws = w & STAGE_MASK;
                stage.copyWithin(ws * recordBytes, rs * recordBytes, (rs + 1) * recordBytes);
                stageGen[ws] = stageGen[rs];
                stageFrame[ws] = stageFrame[rs];
              }
              w = (w + 1) | 0;
            }
          }
          stageTail = w;
        }
      } else {
        controlOk = false;
      }
    }
    const stopped = Atomics.load(words, STOP);
    vControl[CONTROL_WORDS] = stopped;
    // Keep auditions in the ring until the stop ramp finishes.
    if (stopped === 1 && prevStopped !== 1) stopping = true;
    prevStopped = stopped;
    if (stopping) stopping = stopped !== 0 && dsp.dsp_is_idle_stopped() === 0;
    const inboxWordBase = inboxBase >>> 2;
    if (stopped !== 0) {
      stageHead = stageTail = 0;
      if (controlOk && !stopping) {
        records = Math.min(ringPending(bridge, tail), INBOX_RECORDS);
        if (records > 0) {
          const rHead = Atomics.load(words, RING_HEAD);
          for (let i = 0; i < records; i += 1) {
            const sWord = ((rHead + i) & (RING_SLOTS - 1)) * recordWords;
            copyWords(ringU32, sWord, vU32, inboxWordBase + i * recordWords, recordWords);
          }
          ringRelease(bridge, records);
        }
      }
      if (records > 0) auditionGrace = 160;
    } else {
      if (controlOk) {
        const pending = ringPending(bridge, tail);
        if (pending > 0) {
          const rHead = Atomics.load(words, RING_HEAD);
          let consumed = 0;
          for (; consumed < pending; consumed += 1) {
            const uBase = ((rHead + consumed) & (RING_SLOTS - 1)) * recordWords;
            if ((ringU32[uBase + visHiW] & 0x8000_0000) !== 0) {
              if (records >= INBOX_RECORDS) break;
              copyWords(ringU32, uBase, vU32, inboxWordBase + records * recordWords, recordWords);
              records += 1;
            } else {
              const evGen = wordsValue(ringU32, uBase + genW);
              const evFrame = wordsValue(ringU32, uBase + frameW);
              if (evGen === curGen || evFrame < curTakeover) {
                if (((stageTail - stageHead) | 0) >= STAGE_SLOTS) break;
                const ts = stageTail & STAGE_MASK;
                copyWords(ringU32, uBase, stageU32, ts * recordWords, recordWords);
                stageGen[ts] = evGen;
                stageFrame[ts] = evFrame;
                stageTail = (stageTail + 1) | 0;
              }
            }
          }
          if (consumed > 0) ringRelease(bridge, consumed);
        }
      }
      const deadline = quanta * QUANTUM + admitFrames;
      while (records < INBOX_RECORDS && stageHead !== stageTail) {
        const hs = stageHead & STAGE_MASK;
        if (stageFrame[hs] > deadline) break;
        copyWords(
          stageU32,
          hs * recordWords,
          vU32,
          inboxWordBase + records * recordWords,
          recordWords,
        );
        records += 1;
        stageHead = (stageHead + 1) | 0;
      }
    }

    const idleStopped =
      stopped !== 0 &&
      records === 0 &&
      silentStopped &&
      auditionGrace === 0 &&
      dsp.dsp_is_idle_stopped() !== 0;
    if (idleStopped) {
      dspLoad = 0;
      Atomics.compareExchange(words, STOP, 2, 1);
    } else {
      const t0 = hasPerfClock ? performance.now() : Date.now();
      dsp.dsp_render(quanta * QUANTUM, records);
      if (hasPerfClock) {
        const pct = (performance.now() - t0) * invBudget;
        dspLoad = dspLoad * 0.92 + pct * 0.08;
        if (pct > windowDspPeak) windowDspPeak = pct;
      } else {
        const dt = Date.now() - t0;
        if (dt > 0) dateAccMs += dt;
        dateAccQuanta += 1;
        if (dateAccQuanta >= 128) {
          const pct = (dateAccMs * invBudget) / dateAccQuanta;
          dspLoad = dspLoad * 0.7 + pct * 0.3;
          if (pct > windowDspPeak) windowDspPeak = pct;
          dateAccMs = 0;
          dateAccQuanta = 0;
        }
      }
      // Native bulk memcpy of planar output computed inside dsp_render (zero JS sample loop!).
      outputs[0][0].set(vOutL);
      outputs[0][1].set(vOutR);
    }
    if (recBuf !== null) {
      if (!idleStopped) recBuf.set(vMix, recAt);
      recAt += 256;
      if (recAt >= 8192) {
        port.postMessage({ type: "rec", pcm: recBuf } satisfies FromWorklet, [recBuf.buffer]);
        recBuf = new Float32Array(8192);
        recAt = 0;
      }
    }

    const peakL = vMeters[0];
    const peakR = vMeters[1];
    const lufsDb = vMeters[2];
    const auditionPeak = vMeters[3];
    if (auditionPeak > 1e-5) {
      auditionGrace = 160;
    } else if (auditionGrace > 0) {
      auditionGrace -= 1;
    }
    windowPeakL = Math.max(windowPeakL, peakL);
    windowPeakR = Math.max(windowPeakR, peakR);
    windowAuditionPeak = Math.max(windowAuditionPeak, auditionPeak);
    const shownL = Math.max(windowPeakL, lastWindowPeakL);
    const shownR = Math.max(windowPeakR, lastWindowPeakR);
    const shown = Math.max(shownL, shownR);
    const shownAud = Math.max(windowAuditionPeak, lastWindowAuditionPeak);
    silentStopped = stopped !== 0 && auditionGrace === 0 && shown === 0 && shownAud === 0;

    // Push rendered audio into the lock-free visual tap ring only when a scope/spectrum/vectorscope wants it.
    if (needTap && !idleStopped) {
      tapWriteQuantum(bridge, vMix);
    }
    if (!idleStopped && armedSlotCount > 0) {
      const sw = Atomics.load(words, SLOT_TAP_WRITE) >>> 0;
      const startFrame = sw & (SLOT_TAP_FRAMES - 1);
      const dst = bridge.slotTap;
      for (let k = 0; k < armedSlotCount; k += 1) {
        const dBase = k * SLOT_TAP_FRAMES + startFrame;
        if (dsp.dsp_visual_mix(armedSlots[k]) !== 0) {
          dst.set(vSlotMono, dBase);
        } else {
          dst.fill(0, dBase, dBase + QUANTUM);
        }
      }
      Atomics.store(words, SLOT_TAP_WRITE, (sw + QUANTUM) | 0);
    }

    // Service on-demand reverb impulse build outside `audio_scope`
    if (vReverbNeed[0] !== 0) {
      dsp.dsp_service_reverb();
      ensureViews();
      cachedReverbBytes = dsp.dsp_reverb_bytes() >>> 0;
    }

    quanta += 1;
    if ((quanta & (PEAK_WINDOW - 1)) === 0) {
      lastWindowPeakL = windowPeakL;
      lastWindowPeakR = windowPeakR;
      lastWindowAuditionPeak = windowAuditionPeak;
      lastDspPeak = windowDspPeak;
      windowPeakL = windowPeakR = windowAuditionPeak = windowDspPeak = 0;
    }
    telemetry[T_QUANTA] = quanta | 0;
    telemetry.set(vTelemetry, 1);
    telemetry[T_PEAK] = floatBits(shown);
    lockWrite(words, TELEMETRY_SEQ, TELEMETRY, telemetry);

    // Publish orbit peaks, stereo L/R peaks, LUFS, audition peak, DSP load, and resident bytes every 4 quanta (~10.6 ms at 48 kHz)
    if ((quanta & 3) === 0) {
      const op = orbitPeakOut;
      if (!idleStopped) {
        op.set(vOrbitPeaksI32, 0);
        orbitPeaksCleared = false;
      } else if (!orbitPeaksCleared) {
        op.fill(0, 0, MAX_ORBITS);
        orbitPeaksCleared = true;
      }
      op[OP_SAMPLE_BYTES] = cachedSampleBytes | 0;
      op[OP_REVERB_BYTES] = cachedReverbBytes | 0;
      op[OP_DSP_LOAD] = floatBits(dspLoad);
      op[OP_DSP_PEAK_LOAD] = floatBits(Math.max(dspLoad, windowDspPeak, lastDspPeak));
      op[OP_DSP_MEM_BYTES] = dsp.memory.buffer.byteLength | 0;
      op[OP_PEAK_L] = floatBits(shownL);
      op[OP_PEAK_R] = floatBits(shownR);
      op[OP_LUFS] = floatBits(lufsDb);
      op[OP_AUDITION_PEAK] = floatBits(shownAud);
      op[OP_LIMIT_GR] = floatBits(idleStopped ? 0 : vMeters[4]);
      lockWrite(words, ORBIT_PEAKS_SEQ, ORBIT_PEAKS, op);
    }

    Atomics.store(words, QUANTA, quanta | 0);
    return true;
  };
}

class Renderer extends AudioWorkletProcessor {
  private readonly step: (outputs: Float32Array[][]) => boolean;

  constructor(options: AudioWorkletNodeOptions) {
    super();
    this.step = createRenderer(options.processorOptions as WorkletOptions, this.port);
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    return this.step(outputs);
  }
}

registerProcessor("renderer", Renderer);
