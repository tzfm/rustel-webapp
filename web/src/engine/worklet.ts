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
  ringCopyBatch,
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
const VOICES = 192;
const STAGE_SLOTS = 2048;
const STAGE_MASK = STAGE_SLOTS - 1;
const PEAK_WINDOW = 32;
const MODULE_TELEMETRY_WORDS = 8;
const MODULE_CONTROL_WORDS = CONTROL_WORDS + 1;
const REVERB_NEED_WORDS = 10;

export type ToWorklet =
  | { type: "canonical"; bytes: Uint8Array }
  | { type: "allocations" }
  | {
      type: "sample-begin";
      id: number;
      sampleRate: number;
      channels: number;
      totalSamples: number;
    }
  | { type: "sample-chunk"; id: number; offset: number; data: Float32Array }
  | { type: "sample-commit"; id: number }
  | { type: "sample-clear"; id: number }
  | { type: "samples-clear-all" }
  | { type: "reverbs-clear" };

export type FromWorklet =
  | { type: "canonical"; ok: boolean }
  | { type: "allocations"; count: number }
  | { type: "sample-committed"; id: number; ok: boolean };

export interface WorkletOptions {
  module: WebAssembly.Module;
  buffer: SharedArrayBuffer;
  recordBytes: number;
}

interface DspExports {
  memory: WebAssembly.Memory;
  dsp_init(sampleRate: number, voiceCapacity: number): number;
  dsp_render(frame: number, records: number): number;
  dsp_allocations(): number;
  dsp_canonical_matches(): number;
  dsp_service_reverb(): number;
  dsp_clear_reverbs(): number;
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

interface Layout {
  recordBytes: number;
  inbox: number;
  control: number;
  output: number;
  telemetry: number;
  orbitPeaks: number;
  orbitGains: number;
  masterGain: number;
  visualMask: number;
  reverbNeed: number;
  outL: number;
  outR: number;
  meters: number;
  slotMono: number;
}

interface Views {
  memory: ArrayBuffer;
  bytes: Uint8Array;
  f32: Float32Array;
  control: Uint32Array;
  mix: Float32Array;
  outL: Float32Array;
  outR: Float32Array;
  meters: Float32Array;
  slotMono: Float32Array;
  telemetry: Uint32Array;
  orbitPeaks: Float32Array;
  orbitGains: Float32Array;
  masterGain: Float32Array;
  visualMask: Uint32Array;
  reverbNeed: Uint32Array;
}

function makeViews(memory: WebAssembly.Memory, layout: Layout): Views {
  const buffer = memory.buffer;
  return {
    memory: buffer,
    bytes: new Uint8Array(buffer),
    f32: new Float32Array(buffer),
    control: new Uint32Array(buffer, layout.control, MODULE_CONTROL_WORDS),
    mix: new Float32Array(buffer, layout.output, QUANTUM * 2),
    outL: new Float32Array(buffer, layout.outL, QUANTUM),
    outR: new Float32Array(buffer, layout.outR, QUANTUM),
    meters: new Float32Array(buffer, layout.meters, 5),
    slotMono: new Float32Array(buffer, layout.slotMono, QUANTUM),
    telemetry: new Uint32Array(buffer, layout.telemetry, MODULE_TELEMETRY_WORDS),
    orbitPeaks: new Float32Array(buffer, layout.orbitPeaks, MAX_ORBITS),
    orbitGains: new Float32Array(buffer, layout.orbitGains, MAX_ORBITS),
    masterGain: new Float32Array(buffer, layout.masterGain, 1),
    visualMask: new Uint32Array(buffer, layout.visualMask, 2),
    reverbNeed: new Uint32Array(buffer, layout.reverbNeed, REVERB_NEED_WORDS),
  };
}

function createRenderer(
  options: WorkletOptions,
  port: MessagePort,
): (outputs: Float32Array[][]) => boolean {
  const { module, buffer, recordBytes } = options;
  const dsp = new WebAssembly.Instance(module, {}).exports as unknown as DspExports;
  const address = dsp.dsp_init(sampleRate, VOICES);
  if (address === 0) {
    throw new Error("the renderer refused its arguments");
  }
  const fields = new Uint32Array(dsp.memory.buffer, address, 17);
  const layout: Layout = {
    recordBytes: fields[0],
    inbox: fields[1],
    control: fields[2],
    output: fields[3],
    telemetry: fields[4],
    orbitPeaks: fields[5],
    orbitGains: fields[6],
    masterGain: fields[7],
    visualMask: fields[8],
    reverbNeed: fields[9],
    outL: fields[10],
    outR: fields[11],
    meters: fields[12],
    slotMono: fields[13],
  };
  const genW = fields[14] >>> 2;
  const frameW = fields[15] >>> 2;
  const visHiW = (fields[16] >>> 2) + 1;
  let views = makeViews(dsp.memory, layout);
  const bridge = openBridge(buffer, recordBytes);
  const ringU32 = new Uint32Array(buffer, bridge.ring.byteOffset, bridge.ring.byteLength >>> 2);
  const sameSize = layout.recordBytes === recordBytes;
  const stage = new Uint8Array(STAGE_SLOTS * recordBytes);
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
  let auditionGrace = 0;
  let orbitPeaksCleared = false;
  let cachedSampleBytes = 0;
  let cachedReverbBytes = 0;
  let windowPeak = 0;
  let lastWindowPeak = 0;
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

  const ensureViews = (): void => {
    if (dsp.memory.buffer !== views.memory) {
      views = makeViews(dsp.memory, layout);
    }
  };

  const reply = (message: FromWorklet): void => {
    port.postMessage(message);
  };

  port.onmessage = (event: MessageEvent<ToWorklet>): void => {
    const message = event.data;
    ensureViews();
    switch (message.type) {
      case "canonical":
        if (sameSize && message.bytes.length === recordBytes) {
          views.bytes.set(message.bytes, layout.inbox);
          verified = dsp.dsp_canonical_matches() === 1;
        }
        reply({ type: "canonical", ok: verified });
        break;
      case "allocations":
        reply({ type: "allocations", count: dsp.dsp_allocations() });
        break;
      case "sample-begin": {
        const ptr = dsp.dsp_sample_begin(
          message.id,
          message.sampleRate,
          message.channels,
          message.totalSamples,
        );
        ensureViews();
        stagingPtr = ptr;
        stagingId = ptr !== 0 ? message.id : 0;
        stagingLen = ptr !== 0 ? message.totalSamples : 0;
        break;
      }
      case "sample-chunk": {
        if (stagingPtr === 0 || stagingId !== message.id) break;
        const end = message.offset + message.data.length;
        if (message.offset >= 0 && end <= stagingLen) {
          views.f32.set(message.data, (stagingPtr >>> 2) + message.offset);
        }
        break;
      }
      case "sample-commit": {
        let ok = false;
        if (stagingId === message.id) {
          ok = dsp.dsp_sample_commit(message.id) >= 0;
          ensureViews();
          cachedSampleBytes = dsp.dsp_sample_bytes() >>> 0;
          stagingPtr = stagingId = stagingLen = 0;
        }
        reply({ type: "sample-committed", id: message.id, ok });
        break;
      }
      case "sample-clear":
        dsp.dsp_sample_clear(message.id);
        ensureViews();
        cachedSampleBytes = dsp.dsp_sample_bytes() >>> 0;
        break;
      case "samples-clear-all":
        for (let id = 1; id < 2048; id += 1) dsp.dsp_sample_clear(id);
        ensureViews();
        cachedSampleBytes = 0;
        break;
      case "reverbs-clear":
        dsp.dsp_clear_reverbs();
        ensureViews();
        cachedReverbBytes = 0;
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
    const { bytes, control, mix } = views;
    const words = bridge.words;

    // Drain lock-free mixer + visual mask snapshot only when sequence changed
    const mixerSeq = Atomics.load(words, MIXER_SEQ);
    if (
      mixerSeq !== lastMixerSeq &&
      (mixerSeq & 1) === 0 &&
      lockRead(words, MIXER_SEQ, MIXER, mixerScratch)
    ) {
      lastMixerSeq = mixerSeq;
      views.masterGain[0] = bitsFloat(mixerScratch[MX_MASTER]);
      for (let i = 0; i < MAX_ORBITS; i += 1) {
        views.orbitGains[i] = bitsFloat(mixerScratch[MX_ORBITS + i]);
      }
      const vLo = mixerScratch[MX_VISUAL_LO] >>> 0;
      const vHi = mixerScratch[MX_VISUAL_HI] >>> 0;
      views.visualMask[0] = vLo;
      views.visualMask[1] = vHi;
      let sc = 0;
      for (let b = 0; b < 32 && sc < SLOT_TAP_MAX; b += 1) {
        if ((vLo & (1 << b)) !== 0) armedSlots[sc++] = b;
      }
      for (let b = 0; b < 31 && sc < SLOT_TAP_MAX; b += 1) {
        if ((vHi & (1 << b)) !== 0) armedSlots[sc++] = 32 + b;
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
        control.set(snapshot);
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
    control[CONTROL_WORDS] = stopped;
    const inboxBase = layout.inbox;
    if (stopped !== 0) {
      stageHead = stageTail = 0;
      if (controlOk) {
        records = Math.min(ringPending(bridge, tail), INBOX_RECORDS);
        if (records > 0) {
          ringCopyBatch(bridge, records, bytes, inboxBase);
          ringRelease(bridge, records);
        }
      }
      if (records > 0) auditionGrace = 160;
    } else {
      if (controlOk) {
        const pending = ringPending(bridge, tail);
        if (pending > 0) {
          const rHead = Atomics.load(words, RING_HEAD);
          const ring = bridge.ring;
          let consumed = 0;
          for (; consumed < pending; consumed += 1) {
            const rOff = ((rHead + consumed) & (RING_SLOTS - 1)) * recordBytes;
            const uBase = rOff >>> 2;
            if ((ringU32[uBase + visHiW] & 0x8000_0000) !== 0) {
              if (records >= INBOX_RECORDS) break;
              bytes.set(ring.subarray(rOff, rOff + recordBytes), inboxBase + records * recordBytes);
              records += 1;
            } else {
              const evGen = wordsValue(ringU32, uBase + genW);
              const evFrame = wordsValue(ringU32, uBase + frameW);
              if (evGen === curGen || evFrame < curTakeover) {
                if (((stageTail - stageHead) | 0) >= STAGE_SLOTS) break;
                const ts = stageTail & STAGE_MASK;
                stage.set(ring.subarray(rOff, rOff + recordBytes), ts * recordBytes);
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
        const hOff = hs * recordBytes;
        bytes.set(stage.subarray(hOff, hOff + recordBytes), inboxBase + records * recordBytes);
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
      outputs[0][0].set(views.outL);
      outputs[0][1].set(views.outR);
    }

    const m = views.meters;
    const peakL = m[0];
    const peakR = m[1];
    const lufsDb = m[2];
    const auditionPeak = m[3];
    const peak = peakL > peakR ? peakL : peakR;
    if (auditionPeak > 1e-5) {
      auditionGrace = 160;
    } else if (auditionGrace > 0) {
      auditionGrace -= 1;
    }
    if (peak > windowPeak) windowPeak = peak;
    if (peakL > windowPeakL) windowPeakL = peakL;
    if (peakR > windowPeakR) windowPeakR = peakR;
    if (auditionPeak > windowAuditionPeak) windowAuditionPeak = auditionPeak;
    const shown = Math.max(windowPeak, lastWindowPeak);
    const shownL = Math.max(windowPeakL, lastWindowPeakL);
    const shownR = Math.max(windowPeakR, lastWindowPeakR);
    const shownAud = Math.max(windowAuditionPeak, lastWindowAuditionPeak);
    silentStopped = stopped !== 0 && auditionGrace === 0 && shown === 0 && shownAud === 0;

    // Push rendered audio into the lock-free visual tap ring only when a scope/spectrum/vectorscope wants it.
    if (needTap && !idleStopped) {
      tapWriteQuantum(bridge, mix);
    }
    if (!idleStopped && armedSlotCount > 0) {
      const sw = Atomics.load(words, SLOT_TAP_WRITE) >>> 0;
      const startFrame = sw & (SLOT_TAP_FRAMES - 1);
      const dst = bridge.slotTap;
      const mono = views.slotMono;
      for (let k = 0; k < armedSlotCount; k += 1) {
        const dBase = k * SLOT_TAP_FRAMES + startFrame;
        if (dsp.dsp_visual_mix(armedSlots[k]) !== 0) {
          dst.set(mono, dBase);
        } else {
          dst.fill(0, dBase, dBase + QUANTUM);
        }
      }
      Atomics.store(words, SLOT_TAP_WRITE, (sw + QUANTUM) | 0);
    }

    // Service on-demand reverb impulse build outside `audio_scope`
    if (views.reverbNeed[0] !== 0) {
      dsp.dsp_service_reverb();
      ensureViews();
      cachedReverbBytes = dsp.dsp_reverb_bytes() >>> 0;
    }

    quanta += 1;
    if ((quanta & (PEAK_WINDOW - 1)) === 0) {
      lastWindowPeak = windowPeak;
      lastWindowPeakL = windowPeakL;
      lastWindowPeakR = windowPeakR;
      lastWindowAuditionPeak = windowAuditionPeak;
      lastDspPeak = windowDspPeak;
      windowPeak = windowPeakL = windowPeakR = windowAuditionPeak = windowDspPeak = 0;
    }
    telemetry[T_QUANTA] = quanta | 0;
    telemetry.set(views.telemetry, 1);
    telemetry[T_PEAK] = floatBits(shown);
    lockWrite(words, TELEMETRY_SEQ, TELEMETRY, telemetry);

    // Publish orbit peaks, stereo L/R peaks, LUFS, audition peak, DSP load, and resident bytes every 4 quanta (~10.6 ms at 48 kHz)
    if ((quanta & 3) === 0) {
      const op = orbitPeakOut;
      if (!idleStopped) {
        const src = views.orbitPeaks;
        for (let i = 0; i < MAX_ORBITS; i += 1) {
          op[i] = floatBits(src[i]);
        }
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
      op[OP_LIMIT_GR] = floatBits(idleStopped ? 0 : views.meters[4]);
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
