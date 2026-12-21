// Lazy-loaded Live Mix Take Recorder & Microphone Sample Recorder (0 first-load bytes).
// - Live Mix Take (Ctrl+Shift+R): captures lossless stereo PCM directly from the DSP worklet,
//   optionally trims leading/trailing silence, encodes 16-bit WAV, installs into `recordings:N`.
// - Record a Sample (Ctrl+H): captures microphone/line-in via getUserMedia with audiophile/DAW
//   raw input mode (AGC/EC/NS off by default), live dB metering, silence trim, WAV + `recordings:N`.

export interface RecordedTake {
  id: number;
  kind: "take" | "sample";
  sound: string;
  variant: number;
  name: string;
  durationSecs: number;
  sampleRate: number;
  channels: number;
  wav: ArrayBuffer;
  createdAt: number;
}

export type RecordingState =
  | { mode: "idle" }
  | { mode: "take"; startedAt: number }
  | { mode: "sample"; startedAt: number };

const MAX_TAKE_FLOATS = 48_000 * 2 * 600; // 10 minutes stereo @ 48 kHz ceiling
const MAX_SAVED_TAKES = 16;

/** Trims leading & trailing silence while preserving 5 ms pre-roll and 25 ms tail. */
export function trimSilence(
  pcm: Float32Array,
  channels: number,
  sampleRate: number,
  threshold = 0.0025,
): Float32Array {
  const ch = Math.max(1, channels | 0);
  const frames = Math.floor(pcm.length / ch);
  if (frames === 0) return pcm;
  let first = -1;
  let last = -1;
  for (let f = 0; f < frames; f += 1) {
    let peak = 0;
    const base = f * ch;
    for (let c = 0; c < ch; c += 1) {
      const a = Math.abs(pcm[base + c]);
      if (a > peak) peak = a;
    }
    if (peak >= threshold) {
      if (first < 0) first = f;
      last = f;
    }
  }
  if (first < 0 || last < first) return pcm;
  const pre = Math.round(sampleRate * 0.005);
  const post = Math.round(sampleRate * 0.025);
  const start = Math.max(0, first - pre);
  const end = Math.min(frames, last + 1 + post);
  if (start === 0 && end === frames) return pcm;
  return pcm.slice(start * ch, end * ch);
}

/** Encodes interleaved Float32 PCM (`[-1, 1]`) as a standard 16-bit RIFF WAVE file. */
export function encodeWav16(pcm: Float32Array, sampleRate: number, channels: number): ArrayBuffer {
  const ch = Math.max(1, Math.min(2, channels | 0));
  const sr = Math.max(8000, Math.min(192000, Math.round(sampleRate) || 48000));
  const samples = pcm.length - (pcm.length % ch);
  const dataBytes = samples * 2;
  const wav = new ArrayBuffer(44 + dataBytes);
  const blockAlign = ch * 2;
  new Uint32Array(wav, 0, 11).set([
    0x46464952, // "RIFF"
    36 + dataBytes,
    0x45564157, // "WAVE"
    0x20746d66, // "fmt "
    16,
    (ch << 16) | 1, // PCM format=1, channels=ch
    sr,
    sr * blockAlign,
    (16 << 16) | blockAlign, // bitsPerSample=16, blockAlign
    0x61746164, // "data"
    dataBytes,
  ]);
  const out = new Int16Array(wav, 44, samples);
  for (let i = 0; i < samples; i += 1) {
    const s = pcm[i];
    out[i] = (s < -1 ? -1 : s > 1 ? 1 : s) * 32767;
  }
  return wav;
}

export function formatRecDuration(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export interface StudioRecorderCallbacks {
  setEngineRec(on: boolean): Promise<void>;
  uploadTake(sound: string, variant: number, name: string, wav: ArrayBuffer): Promise<void>;
  onStateChange(state: RecordingState): void;
  onTakeSaved(take: RecordedTake): void;
  onInputLevel?(peak: number): void;
  onError(msg: string): void;
}

export class StudioRecorder {
  private readonly cb: StudioRecorderCallbacks;
  private state: RecordingState = { mode: "idle" };
  private takeChunks: Float32Array[] = [];
  private takeFloats = 0;
  private takeSampleRate = 48_000;
  private takes: RecordedTake[] = [];
  private nextVariant = 0;
  private nextId = 1;

  // Mic sample capture state
  private micStream: MediaStream | null = null;
  private micCtx: AudioContext | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private micAnalyserBuf: Float32Array<ArrayBuffer> | null = null;
  private micMeterRaf = 0;
  private mediaRec: MediaRecorder | null = null;
  private mediaBlobs: Blob[] = [];
  private fallbackProc: ScriptProcessorNode | null = null;
  private fallbackChunks: Float32Array[] = [];
  private fallbackSr = 48_000;
  private stoppingTake = false;
  private sampleSeq = 0;
  private samplePending = false;
  private stoppingSample = false;
  private disposed = false;

  constructor(callbacks: StudioRecorderCallbacks) {
    this.cb = callbacks;
  }

  getState(): RecordingState {
    return this.state;
  }

  getTakes(): readonly RecordedTake[] {
    return this.takes;
  }

  /** Receives zero-copy stereo Float32 PCM chunks from the engine worklet during live mix recording. */
  pushMixChunk(pcm: Float32Array, sampleRate: number): void {
    if (this.state.mode !== "take") return;
    if (sampleRate > 0) this.takeSampleRate = sampleRate;
    if (this.takeFloats + pcm.length > MAX_TAKE_FLOATS) {
      if (!this.stoppingTake) void this.stopTake(true);
      return;
    }
    this.takeChunks.push(pcm);
    this.takeFloats += pcm.length;
  }

  async startTake(): Promise<boolean> {
    if (
      this.state.mode !== "idle" ||
      this.stoppingTake ||
      this.samplePending ||
      this.stoppingSample ||
      this.disposed
    ) {
      this.cb.onError("Finish the current recording first.");
      return false;
    }
    this.takeChunks = [];
    this.takeFloats = 0;
    this.state = { mode: "take", startedAt: Date.now() };
    this.cb.onStateChange(this.state);
    try {
      await this.cb.setEngineRec(true);
      if (this.disposed) {
        this.state = { mode: "idle" };
        return false;
      }
      return true;
    } catch (e) {
      this.state = { mode: "idle" };
      if (!this.disposed) {
        this.cb.onStateChange(this.state);
        this.cb.onError(
          `Could not start live recording: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      return false;
    }
  }

  async stopTake(trim: boolean): Promise<RecordedTake | null> {
    if (this.state.mode !== "take" || this.stoppingTake) return null;
    this.stoppingTake = true;
    let chunks: Float32Array[] = [];
    let total = 0;
    let sr = this.takeSampleRate;
    let stillActive = false;
    try {
      try {
        await this.cb.setEngineRec(false);
      } catch {}
      // Allow final flushed worklet chunk to arrive across the iframe channel.
      await new Promise((r) => setTimeout(r, 120));
      stillActive = this.state.mode === "take" && !this.disposed;
      chunks = this.takeChunks;
      total = this.takeFloats;
      sr = this.takeSampleRate;
      this.takeChunks = [];
      this.takeFloats = 0;
      this.state = { mode: "idle" };
    } finally {
      this.stoppingTake = false;
    }
    if (!this.disposed) this.cb.onStateChange(this.state);
    if (!stillActive) return null;
    if (total === 0) {
      this.cb.onError("Recorded take was empty (start playback while recording).");
      return null;
    }
    const merged = new Float32Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    const finalPcm = trim ? trimSilence(merged, 2, sr) : merged;
    return this.commitRecording("take", finalPcm, sr, 2);
  }

  async startSample(deviceId: string, rawInput: boolean): Promise<boolean> {
    if (
      this.state.mode !== "idle" ||
      this.stoppingTake ||
      this.samplePending ||
      this.stoppingSample ||
      this.disposed
    ) {
      this.cb.onError("Finish the current recording first.");
      return false;
    }
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      this.cb.onError("Microphone recording is not available in this browser.");
      return false;
    }
    const token = ++this.sampleSeq;
    this.samplePending = true;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let rec: MediaRecorder | null = null;
    let proc: ScriptProcessorNode | null = null;
    try {
      const audio: MediaTrackConstraints = {
        echoCancellation: !rawInput,
        noiseSuppression: !rawInput,
        autoGainControl: !rawInput,
      };
      if (deviceId) audio.deviceId = { ideal: deviceId };
      stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
      if (token !== this.sampleSeq || this.disposed || this.state.mode !== "idle") {
        this.closeMicResources(null, null, stream, null);
        return false;
      }
      ctx = new AudioContext({ latencyHint: "interactive" });
      const sr = ctx.sampleRate;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const blobs: Blob[] = [];
      const fallbackChunks: Float32Array[] = [];

      if (typeof MediaRecorder !== "undefined") {
        rec = new MediaRecorder(stream);
        rec.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) blobs.push(ev.data);
        };
        rec.start(200);
      } else {
        // Fallback for browsers without MediaRecorder
        proc = ctx.createScriptProcessor(4096, 1, 1);
        proc.onaudioprocess = (ev) => {
          fallbackChunks.push(ev.inputBuffer.getChannelData(0).slice());
        };
        src.connect(proc);
        proc.connect(ctx.destination);
      }

      this.micStream = stream;
      this.micCtx = ctx;
      this.micAnalyser = analyser;
      this.micAnalyserBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
      this.mediaRec = rec;
      this.mediaBlobs = blobs;
      this.fallbackProc = proc;
      this.fallbackChunks = fallbackChunks;
      this.fallbackSr = sr;
      this.samplePending = false;

      this.state = { mode: "sample", startedAt: Date.now() };
      this.cb.onStateChange(this.state);
      this.pumpMicMeter();
      return true;
    } catch (e) {
      this.samplePending = false;
      this.closeMicResources(rec, proc, stream, ctx);
      if (token === this.sampleSeq && !this.disposed) {
        this.teardownMic();
        this.state = { mode: "idle" };
        this.cb.onStateChange(this.state);
        this.cb.onError(`Microphone access failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return false;
    } finally {
      if (token === this.sampleSeq) this.samplePending = false;
    }
  }

  private pumpMicMeter(): void {
    cancelAnimationFrame(this.micMeterRaf);
    const tick = () => {
      if (this.state.mode !== "sample" || !this.micAnalyser || !this.micAnalyserBuf) return;
      this.micAnalyser.getFloatTimeDomainData(this.micAnalyserBuf);
      let pk = 0;
      for (let i = 0; i < this.micAnalyserBuf.length; i += 1) {
        const a = Math.abs(this.micAnalyserBuf[i]);
        if (a > pk) pk = a;
      }
      this.cb.onInputLevel?.(Math.min(1, pk));
      this.micMeterRaf = requestAnimationFrame(tick);
    };
    this.micMeterRaf = requestAnimationFrame(tick);
  }

  async stopSample(trim: boolean): Promise<RecordedTake | null> {
    if (this.state.mode !== "sample" || this.stoppingSample) return null;
    this.stoppingSample = true;
    const token = ++this.sampleSeq;
    if (this.micMeterRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.micMeterRaf);
    }
    this.micMeterRaf = 0;
    this.cb.onInputLevel?.(0);

    // Detach capture references so a subsequent session cannot collide.
    const rec = this.mediaRec;
    const blobs = this.mediaBlobs;
    const proc = this.fallbackProc;
    const fallbackChunks = this.fallbackChunks;
    const fallbackSr = this.fallbackSr;
    const stream = this.micStream;
    const ctx = this.micCtx;
    this.mediaRec = null;
    this.mediaBlobs = [];
    this.fallbackProc = null;
    this.fallbackChunks = [];
    this.micAnalyser = null;
    this.micAnalyserBuf = null;
    this.micStream = null;
    this.micCtx = null;
    try {
      proc?.disconnect();
    } catch {}

    let pcm: Float32Array | null = null;
    let sr = fallbackSr;
    let ch = 1;
    let decodeFailed = false;

    try {
      if (rec !== null) {
        const blob = await new Promise<Blob>((resolve) => {
          const finish = () => resolve(new Blob(blobs, { type: rec.mimeType || "audio/webm" }));
          rec.onstop = finish;
          rec.onerror = finish;
          if (rec.state !== "inactive") rec.stop();
          else finish();
        });
        if (token !== this.sampleSeq || this.disposed) return null;
        const buf = await blob.arrayBuffer();
        if (token !== this.sampleSeq || this.disposed) return null;
        if (buf.byteLength > 0 && ctx !== null) {
          const decoded = await ctx.decodeAudioData(buf);
          sr = decoded.sampleRate;
          ch = decoded.numberOfChannels >= 2 ? 2 : 1;
          const frames = decoded.length;
          pcm = new Float32Array(frames * ch);
          if (ch === 1) {
            pcm.set(decoded.getChannelData(0));
          } else {
            const l = decoded.getChannelData(0);
            const r = decoded.getChannelData(1);
            for (let i = 0; i < frames; i += 1) {
              pcm[i * 2] = l[i];
              pcm[i * 2 + 1] = r[i];
            }
          }
        }
      } else if (fallbackChunks.length > 0) {
        let total = 0;
        for (const c of fallbackChunks) total += c.length;
        pcm = new Float32Array(total);
        let off = 0;
        for (const c of fallbackChunks) {
          pcm.set(c, off);
          off += c.length;
        }
      }
    } catch (e) {
      decodeFailed = true;
      if (!this.disposed) {
        this.cb.onError(
          `Could not decode recorded sample: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    } finally {
      this.closeMicResources(rec, proc, stream, ctx);
      this.stoppingSample = false;
      this.state = { mode: "idle" };
      if (!this.disposed) this.cb.onStateChange(this.state);
    }

    if (token !== this.sampleSeq || this.disposed || decodeFailed) return null;
    if (pcm === null || pcm.length === 0) {
      this.cb.onError("Recorded sample was empty.");
      return null;
    }
    const finalPcm = trim ? trimSilence(pcm, ch, sr) : pcm;
    return this.commitRecording("sample", finalPcm, sr, ch);
  }

  private closeMicResources(
    rec: MediaRecorder | null,
    proc: ScriptProcessorNode | null,
    stream: MediaStream | null,
    ctx: AudioContext | null,
  ): void {
    if (rec !== null) {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      try {
        if (rec.state !== "inactive") rec.stop();
      } catch {}
    }
    try {
      proc?.disconnect();
    } catch {}
    if (stream !== null) {
      for (const track of stream.getTracks()) track.stop();
    }
    if (ctx !== null) {
      void ctx.close().catch(() => {});
    }
  }

  private teardownMic(): void {
    if (this.micMeterRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.micMeterRaf);
    }
    this.micMeterRaf = 0;
    const rec = this.mediaRec;
    const proc = this.fallbackProc;
    const stream = this.micStream;
    const ctx = this.micCtx;
    this.mediaRec = null;
    this.mediaBlobs = [];
    this.fallbackProc = null;
    this.fallbackChunks = [];
    this.micAnalyser = null;
    this.micAnalyserBuf = null;
    this.micStream = null;
    this.micCtx = null;
    this.closeMicResources(rec, proc, stream, ctx);
  }

  private async commitRecording(
    kind: "take" | "sample",
    pcm: Float32Array,
    sampleRate: number,
    channels: number,
  ): Promise<RecordedTake> {
    const wav = encodeWav16(pcm, sampleRate, channels);
    const variant = this.nextVariant++;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(11, 19);
    const name = `rustel-${kind}-${variant}-${stamp}.wav`;
    const durationSecs = pcm.length / Math.max(1, channels) / Math.max(1, sampleRate);
    const take: RecordedTake = {
      id: this.nextId++,
      kind,
      sound: "recordings",
      variant,
      name,
      durationSecs,
      sampleRate,
      channels,
      wav,
      createdAt: Date.now(),
    };
    this.takes.unshift(take);
    if (this.takes.length > MAX_SAVED_TAKES) this.takes.pop();
    try {
      await this.cb.uploadTake("recordings", variant, name, wav.slice(0));
    } catch (e) {
      this.cb.onError(
        `Saved WAV locally, bank install failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    this.cb.onTakeSaved(take);
    return take;
  }

  dispose(): void {
    this.disposed = true;
    this.sampleSeq += 1;
    this.samplePending = false;
    this.state = { mode: "idle" };
    this.teardownMic();
    this.takeChunks = [];
    this.takeFloats = 0;
  }
}
