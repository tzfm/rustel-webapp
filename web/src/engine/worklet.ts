// AudioWorkletProcessor around `dsp.wasm`.
//
// Zero allocations and zero object creations inside `process()` hot path:
// all TypedArray views and scratch buffers are created once before quantum 0
// and rebuilt only if wasm linear memory grows.

import {
  type Bridge,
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
} from "./bridge.ts";

const INBOX_RECORDS = 64;
const VOICES = 64;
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

class Renderer extends AudioWorkletProcessor {
  dsp: DspExports;
  layout: Layout;
  views: Views;
  bridge: Bridge;
  recordBytes: number;
  sameSize: boolean;
  snapshot = new Int32Array(CONTROL_WORDS);
  telemetry = new Int32Array(TELEMETRY_WORDS);
  mixerScratch = new Int32Array(MIXER_WORDS);
  orbitPeakOut = new Int32Array(ORBIT_PEAKS_WORDS);
  verified = false;
  quanta = 0;
  lastMixerSeq = -1;
  lastControlSeq = -1;
  needTap = false;
  armedSlots = new Int32Array(SLOT_TAP_MAX);
  armedSlotCount = 0;
  silentStopped = false;
  auditionGrace = 0;
  orbitPeaksCleared = false;
  cachedSampleBytes = 0;
  cachedReverbBytes = 0;
  windowPeak = 0;
  lastWindowPeak = 0;
  windowPeakL = 0;
  lastWindowPeakL = 0;
  windowPeakR = 0;
  lastWindowPeakR = 0;
  windowAuditionPeak = 0;
  lastWindowAuditionPeak = 0;
  dspLoad = 0;
  windowDspPeak = 0;
  lastDspPeak = 0;
  dateAccMs = 0;
  dateAccQuanta = 0;
  invBudget = (100 * sampleRate) / (QUANTUM * 1000);
  hasPerfClock = typeof performance !== "undefined" && typeof performance.now === "function";
  stagingPtr = 0;
  stagingId = 0;
  stagingLen = 0;

  constructor(options: AudioWorkletNodeOptions) {
    super();
    const { module, buffer, recordBytes } = options.processorOptions as WorkletOptions;
    const dsp = new WebAssembly.Instance(module, {}).exports as unknown as DspExports;
    const address = dsp.dsp_init(sampleRate, VOICES);
    if (address === 0) {
      throw new Error("the renderer refused its arguments");
    }
    const fields = new Uint32Array(dsp.memory.buffer, address, 14);
    this.dsp = dsp;
    this.layout = {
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
    this.views = makeViews(dsp.memory, this.layout);
    this.bridge = openBridge(buffer, recordBytes);
    this.recordBytes = recordBytes;
    this.sameSize = this.layout.recordBytes === recordBytes;
    this.port.onmessage = (event: MessageEvent<ToWorklet>) => this.handle(event.data);
  }

  ensureViews(): void {
    if (this.dsp.memory.buffer !== this.views.memory) {
      this.views = makeViews(this.dsp.memory, this.layout);
    }
  }

  handle(message: ToWorklet): void {
    this.ensureViews();
    switch (message.type) {
      case "canonical":
        if (this.sameSize && message.bytes.length === this.recordBytes) {
          this.views.bytes.set(message.bytes, this.layout.inbox);
          this.verified = this.dsp.dsp_canonical_matches() === 1;
        }
        this.reply({ type: "canonical", ok: this.verified });
        break;
      case "allocations":
        this.reply({ type: "allocations", count: this.dsp.dsp_allocations() });
        break;
      case "sample-begin": {
        const ptr = this.dsp.dsp_sample_begin(
          message.id,
          message.sampleRate,
          message.channels,
          message.totalSamples,
        );
        this.ensureViews();
        this.stagingPtr = ptr;
        this.stagingId = ptr !== 0 ? message.id : 0;
        this.stagingLen = ptr !== 0 ? message.totalSamples : 0;
        break;
      }
      case "sample-chunk": {
        if (this.stagingPtr === 0 || this.stagingId !== message.id) break;
        const end = message.offset + message.data.length;
        if (message.offset >= 0 && end <= this.stagingLen) {
          this.views.f32.set(message.data, (this.stagingPtr >>> 2) + message.offset);
        }
        break;
      }
      case "sample-commit": {
        let ok = false;
        if (this.stagingId === message.id) {
          ok = this.dsp.dsp_sample_commit(message.id) >= 0;
          this.ensureViews();
          this.cachedSampleBytes = this.dsp.dsp_sample_bytes() >>> 0;
          this.stagingPtr = 0;
          this.stagingId = 0;
          this.stagingLen = 0;
        }
        this.reply({ type: "sample-committed", id: message.id, ok });
        break;
      }
      case "sample-clear":
        this.dsp.dsp_sample_clear(message.id);
        this.ensureViews();
        this.cachedSampleBytes = this.dsp.dsp_sample_bytes() >>> 0;
        break;
      case "samples-clear-all":
        for (let id = 1; id < 2048; id += 1) {
          this.dsp.dsp_sample_clear(id);
        }
        this.ensureViews();
        this.cachedSampleBytes = 0;
        break;
      case "reverbs-clear":
        this.dsp.dsp_clear_reverbs();
        this.ensureViews();
        this.cachedReverbBytes = 0;
        break;
    }
  }

  reply(message: FromWorklet): void {
    this.port.postMessage(message);
  }

  drainLiveControls(words: Int32Array): void {
    let head = Atomics.load(words, LIVE_CTRL_HEAD);
    const tail = Atomics.load(words, LIVE_CTRL_TAIL);
    if (tail === head) return;
    let processed = 0;
    while (((tail - head) | 0) > 0 && processed < LIVE_CTRL_SLOTS) {
      const base = LIVE_CTRL_BASE + (head & (LIVE_CTRL_SLOTS - 1)) * LIVE_CTRL_STRIDE;
      this.dsp.dsp_set_live_control(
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
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (!this.verified) {
      return true;
    }
    this.ensureViews();
    const { bridge, views } = this;
    const { bytes, control, mix } = views;
    const words = bridge.words;

    // Drain lock-free mixer + visual mask snapshot only when sequence changed
    const mixerSeq = Atomics.load(words, MIXER_SEQ);
    if (
      mixerSeq !== this.lastMixerSeq &&
      (mixerSeq & 1) === 0 &&
      lockRead(words, MIXER_SEQ, MIXER, this.mixerScratch)
    ) {
      this.lastMixerSeq = mixerSeq;
      views.masterGain[0] = bitsFloat(this.mixerScratch[MX_MASTER]);
      for (let i = 0; i < MAX_ORBITS; i += 1) {
        views.orbitGains[i] = bitsFloat(this.mixerScratch[MX_ORBITS + i]);
      }
      const vLo = this.mixerScratch[MX_VISUAL_LO] >>> 0;
      const vHi = this.mixerScratch[MX_VISUAL_HI] >>> 0;
      views.visualMask[0] = vLo;
      views.visualMask[1] = vHi;
      let sc = 0;
      for (let b = 0; b < 32 && sc < SLOT_TAP_MAX; b += 1) {
        if ((vLo & (1 << b)) !== 0) this.armedSlots[sc++] = b;
      }
      for (let b = 0; b < 31 && sc < SLOT_TAP_MAX; b += 1) {
        if ((vHi & (1 << b)) !== 0) this.armedSlots[sc++] = 32 + b;
      }
      this.armedSlotCount = sc;
      for (let k = 0; k < SLOT_TAP_MAX; k += 1) {
        Atomics.store(words, SLOT_TAP_IDS + k, k < sc ? this.armedSlots[k] : -1);
      }
      this.needTap = this.mixerScratch[MX_TAP_NEEDED] !== 0;
      this.dsp.dsp_set_limiter(
        this.mixerScratch[MX_LIMIT_FLAGS] >>> 0,
        bitsFloat(this.mixerScratch[MX_LIMIT_CEILING]),
      );
    }

    // Drain lock-free live slider updates (0 allocations)
    this.drainLiveControls(words);

    // Control snapshot (only when sequence changed) and event ring drain
    const tail = Atomics.load(words, RING_TAIL);
    let records = 0;
    const ctrlSeq = Atomics.load(words, CONTROL_SEQ);
    let controlOk = (ctrlSeq & 1) === 0;
    if (controlOk && ctrlSeq !== this.lastControlSeq) {
      if (lockRead(words, CONTROL_SEQ, CONTROL, this.snapshot)) {
        this.lastControlSeq = ctrlSeq;
        control.set(this.snapshot);
      } else {
        controlOk = false;
      }
    }
    if (controlOk) {
      records = Math.min(ringPending(bridge, tail), INBOX_RECORDS);
      if (records > 0) {
        ringCopyBatch(bridge, records, bytes, this.layout.inbox);
        ringRelease(bridge, records);
      }
    }
    const stopped = Atomics.load(words, STOP);
    control[CONTROL_WORDS] = stopped;
    if (stopped !== 0 && records > 0) {
      // Keep render loop awake across LEAD_FRAMES and inter-note gaps of scale auditions.
      this.auditionGrace = 160;
    }

    const idleStopped =
      stopped !== 0 &&
      records === 0 &&
      this.silentStopped &&
      this.auditionGrace === 0 &&
      this.dsp.dsp_is_idle_stopped() !== 0;
    if (idleStopped) {
      this.dspLoad = 0;
    } else {
      const t0 = this.hasPerfClock ? performance.now() : Date.now();
      this.dsp.dsp_render(this.quanta * QUANTUM, records);
      if (this.hasPerfClock) {
        const pct = (performance.now() - t0) * this.invBudget;
        this.dspLoad = this.dspLoad * 0.92 + pct * 0.08;
        if (pct > this.windowDspPeak) this.windowDspPeak = pct;
      } else {
        const dt = Date.now() - t0;
        if (dt > 0) this.dateAccMs += dt;
        this.dateAccQuanta += 1;
        if (this.dateAccQuanta >= 128) {
          const pct = (this.dateAccMs * this.invBudget) / this.dateAccQuanta;
          this.dspLoad = this.dspLoad * 0.7 + pct * 0.3;
          if (pct > this.windowDspPeak) this.windowDspPeak = pct;
          this.dateAccMs = 0;
          this.dateAccQuanta = 0;
        }
      }
      // Native bulk memcpy of planar output computed inside dsp_render (zero JS sample loop!).
      outputs[0][0].set(views.outL);
      outputs[0][1].set(views.outR);
    }

    const peakL = views.meters[0];
    const peakR = views.meters[1];
    const lufsDb = views.meters[2];
    const auditionPeak = views.meters[3];
    const peak = peakL > peakR ? peakL : peakR;
    if (auditionPeak > 1e-5) {
      this.auditionGrace = 160;
    } else if (this.auditionGrace > 0) {
      this.auditionGrace -= 1;
    }
    this.silentStopped =
      stopped !== 0 &&
      this.auditionGrace === 0 &&
      peak === 0 &&
      auditionPeak === 0 &&
      this.windowPeak === 0 &&
      this.lastWindowPeak === 0 &&
      this.windowAuditionPeak === 0 &&
      this.lastWindowAuditionPeak === 0;

    // Push rendered audio into the lock-free visual tap ring only when a scope/spectrum/vectorscope wants it.
    if (this.needTap && !idleStopped) {
      tapWriteQuantum(bridge, mix);
    }
    if (!idleStopped && this.armedSlotCount > 0) {
      const sw = Atomics.load(words, SLOT_TAP_WRITE) >>> 0;
      const startFrame = sw & (SLOT_TAP_FRAMES - 1);
      const dst = bridge.slotTap;
      const mono = views.slotMono;
      for (let k = 0; k < this.armedSlotCount; k += 1) {
        const dBase = k * SLOT_TAP_FRAMES + startFrame;
        if (this.dsp.dsp_visual_mix(this.armedSlots[k]) !== 0) {
          dst.set(mono, dBase);
        } else {
          dst.fill(0, dBase, dBase + QUANTUM);
        }
      }
      Atomics.store(words, SLOT_TAP_WRITE, (sw + QUANTUM) | 0);
    }

    // Service on-demand reverb impulse build outside `audio_scope`
    if (views.reverbNeed[0] !== 0) {
      this.dsp.dsp_service_reverb();
      this.ensureViews();
      this.cachedReverbBytes = this.dsp.dsp_reverb_bytes() >>> 0;
    }

    this.quanta += 1;
    if (peak > this.windowPeak) this.windowPeak = peak;
    if (peakL > this.windowPeakL) this.windowPeakL = peakL;
    if (peakR > this.windowPeakR) this.windowPeakR = peakR;
    if (auditionPeak > this.windowAuditionPeak) this.windowAuditionPeak = auditionPeak;
    const shown = Math.max(this.windowPeak, this.lastWindowPeak);
    const shownL = Math.max(this.windowPeakL, this.lastWindowPeakL);
    const shownR = Math.max(this.windowPeakR, this.lastWindowPeakR);
    const shownAud = Math.max(this.windowAuditionPeak, this.lastWindowAuditionPeak);
    if ((this.quanta & (PEAK_WINDOW - 1)) === 0) {
      this.lastWindowPeak = this.windowPeak;
      this.windowPeak = 0;
      this.lastWindowPeakL = this.windowPeakL;
      this.windowPeakL = 0;
      this.lastWindowPeakR = this.windowPeakR;
      this.windowPeakR = 0;
      this.lastWindowAuditionPeak = this.windowAuditionPeak;
      this.windowAuditionPeak = 0;
      this.lastDspPeak = this.windowDspPeak;
      this.windowDspPeak = 0;
    }
    const telemetry = this.telemetry;
    telemetry[T_QUANTA] = this.quanta | 0;
    telemetry.set(this.views.telemetry, 1);
    telemetry[T_PEAK] = floatBits(shown);
    lockWrite(words, TELEMETRY_SEQ, TELEMETRY, telemetry);

    // Publish orbit peaks, stereo L/R peaks, LUFS, audition peak, DSP load, and resident bytes every 4 quanta (~10.6 ms at 48 kHz)
    if ((this.quanta & 3) === 0) {
      const op = this.orbitPeakOut;
      if (!idleStopped) {
        const src = this.views.orbitPeaks;
        for (let i = 0; i < MAX_ORBITS; i += 1) {
          op[i] = floatBits(src[i]);
        }
        this.orbitPeaksCleared = false;
      } else if (!this.orbitPeaksCleared) {
        op.fill(0, 0, MAX_ORBITS);
        this.orbitPeaksCleared = true;
      }
      op[OP_SAMPLE_BYTES] = this.cachedSampleBytes | 0;
      op[OP_REVERB_BYTES] = this.cachedReverbBytes | 0;
      op[OP_DSP_LOAD] = floatBits(this.dspLoad);
      op[OP_DSP_PEAK_LOAD] = floatBits(
        Math.max(this.dspLoad, this.windowDspPeak, this.lastDspPeak),
      );
      op[OP_DSP_MEM_BYTES] = this.dsp.memory.buffer.byteLength | 0;
      op[OP_PEAK_L] = floatBits(shownL);
      op[OP_PEAK_R] = floatBits(shownR);
      op[OP_LUFS] = floatBits(lufsDb);
      op[OP_AUDITION_PEAK] = floatBits(shownAud);
      op[OP_LIMIT_GR] = floatBits(idleStopped ? 0 : this.views.meters[4]);
      lockWrite(words, ORBIT_PEAKS_SEQ, ORBIT_PEAKS, op);
    }

    Atomics.store(words, QUANTA, this.quanta | 0);
    return true;
  }
}

registerProcessor("renderer", Renderer);
