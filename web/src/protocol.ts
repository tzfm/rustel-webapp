// Messages between the app page and the engine frame, plus the scripted bench handle.

/** Stretch-only wire value for the built-in kick. Catalog indices are below the u32 variant count. */
export const BUNDLED_STRETCH_VARIANT = 0xffff_ffff;

/** A place in the score text. Both numbers count from 1, column in UTF-16 code units. */
export interface Position {
  line: number;
  column: number;
}

/** A slider or inline visual widget reported by the transpiler. */
export interface WidgetInfo {
  id: string;
  widget_type: string;
  from: number;
  to: number;
  call_from: number;
  call_to: number;
  index: number;
  visual_slot: number | null;
  value: string | null;
  min: number | null;
  max: number | null;
  step: number | null;
  label: string | null;
  options: Record<string, unknown> | null;
  frequency?: boolean;
}

/** The MIDI output of an event. */
export interface MidiTrace {
  /** The name or the number of the port, as the score gives it. */
  p: string;
  /** The bytes of each message, after its time in frames from the start of the event. */
  b: [at: number, ...bytes: number[]][];
}

/** Compact scheduled hap trace from the engine Worker. */
export interface TraceEvent {
  /** Onset frame on the audio clock. */
  f: number;
  /** Duration in frames. */
  d: number;
  /** Generation. */
  g: number;
  /** MIDI note number (may be fractional for microtonal). */
  n?: number;
  /** Sound name. */
  s?: string;
  /** Color string. */
  c?: string;
  /** Display label. */
  l?: string;
  /** Gain / amplitude. */
  a?: number;
  /** UI visuals bitmask low 32 bits. */
  v?: number;
  /** UI visuals bitmask high 32 bits. */
  vh?: number;
  /** Flat source UTF-8 byte ranges `[from0, to0, from1, to1, ...]`. */
  x?: number[];
  /** 0-based score lane index if tagged. */
  ln?: number;
  /** The tuning of `edoScale`: the steps of an octave, the root as a MIDI note number, and the
   * steps of the scale. */
  t?: [edo: number, root: number, ...degrees: number[]];
  /** `.log()` text if present. */
  log?: string;
  /** `.midi()` payload if present. */
  m?: MidiTrace;
}

export type SampleCategory =
  | "mine"
  | "score"
  | "synth"
  | "drums"
  | "percussion"
  | "piano"
  | "orchestra"
  | "wavetable"
  | "dirt"
  | "gm"
  | "other";

export interface SampleCatalogEntry {
  name: string;
  count: number;
  kind: "local" | "sample" | "gm" | "synth";
  category: SampleCategory;
  origin?: "local" | "score" | "global" | "gm" | "default";
  import?: string;
  pitched?: boolean;
}

export interface SampleSourceConfig {
  spec: string;
  enabled: boolean;
}

export interface SampleSourceReport {
  spec: string;
  label: string;
  url?: string;
  enabled: boolean;
  shipped: boolean;
  status: "ready" | "loading" | "failed" | "off" | "cached" | "duplicate";
  count: number;
  detail?: string;
  owner?: string;
  category?: SampleCategory;
}

export interface SampleCacheStats {
  manifests: number;
  manifestBytes: number;
  audioFiles: number;
  audioBytes: number;
  /** The most bytes of audio to keep. 0 keeps none and `Infinity` sets no limit. */
  audioLimit: number;
  residentBytes: number;
  localBanks: { name: string; count: number }[];
}

export interface RawLintDiag {
  m: string;
  o: number;
  e?: number;
}

/** The gains and the limiter of the mixer. */
export interface Mix {
  master: number;
  orbits: number[];
  /** Bit 0 turns the limiter on. Bits 1 and 2 are its character, and bit 3 is its makeup gain. */
  limitFlags: number;
  limitCeiling: number;
}

/** The length of a WAV export. A cycle lasts as long as the exported score makes it. */
export type ExportLength = { seconds: number } | { cycles: number };

/** A MIDI file as a score. */
export interface MidiScore {
  source: string;
  bars: number;
  notes: number;
  /** What the score leaves out of the file. */
  warnings: string[];
}

/** How the formatter of native rustel lays out a score, in its own words. */
export interface FormatOptions {
  /** The spaces of an indent. */
  indent: 2 | 4 | "tabs";
  /** The columns of a line. */
  width: 60 | 80 | 100 | 120;
  chains: "auto" | "multiline" | "compact";
  /** The blank lines between two lanes. */
  lanes: "one" | "none" | "keep";
}

/** The new text for `from..to` of a score. */
export interface FormatEdit {
  from: number;
  to: number;
  text: string;
}

/**
 * What an evaluation does about sounds of its first two cycles that are still to come. With `wait`
 * it leaves the score that plays alone and answers `waits`, and `soundsReady` follows. With `load`
 * it does so in any case. `came` sends the score again after that. Without this, the score plays
 * now, and the notes of a sound that comes late are left out.
 */
export type SoundWait = "wait" | "load" | "came";

/** A score with the definitions that it uses from its prebakes. */
export interface ScoreCopy {
  source: string;
  /** The number of definitions in front of the score. */
  count: number;
  /** The score has a syntax error, so it stays as it is. */
  badScore: boolean;
  /** A prebake has a syntax error, so none of its definitions are in the copy. */
  badPrebake: boolean;
  /** A prebake has definitions that only a run shows. */
  dynamic: boolean;
}

/** App page to frame. Each request carries an id. */
export type ToFrame =
  /** With `line`, the score that plays goes on until that cycle. The next lines come each `unit`
   * cycles, and with `load` the sounds are the ones for this line and the next. */
  | {
      type: "play" | "set";
      id: number;
      text: string;
      line?: number;
      unit?: number;
      sounds?: SoundWait;
    }
  /** The prebakes that run before each later score, in place of the last ones. */
  | { type: "prebake"; id: number; prebakes: string[] }
  /** With `tail`, the voices and the effects of a playing score ring out. Without it, a cut. */
  | { type: "stop"; id: number; tail?: boolean }
  | { type: "allocations"; id: number }
  | { type: "slider"; id: number; sliderId: string; value: number }
  | ({ type: "mixer"; id: number } & Mix)
  | { type: "visuals"; id: number; maskLo: number; maskHi: number; tap: boolean; stereo?: boolean }
  | {
      type: "lane";
      id: number;
      action: "mute" | "solo" | "transpose" | "clear";
      lane?: number;
      value?: number;
    }
  /** `names` holds a MIDI input on each line, with a tab before one that is off. A `move` is a key
   * or a control: the line of its input, the status and two values, a byte each. No move, 0, tells
   * a new score of the inputs. */
  | { type: "midi"; id: number; names: string; move: number }
  | {
      type: "audition";
      id: number;
      sound: string;
      variant?: number;
      notes?: number[];
      stepMs?: number;
      durationMs?: number;
      gain?: number;
      choke?: boolean;
    }
  | { type: "auditionStop"; id: number }
  | { type: "auditionGain"; id: number; gain: number }
  | { type: "getSampleCatalog"; id: number }
  | { type: "setSampleSources"; id: number; sources: SampleSourceConfig[] }
  | { type: "refreshSampleSources"; id: number; spec?: string }
  | { type: "removeLocalSample"; id: number; sound: string; variant?: number }
  | { type: "clearSampleCache"; id: number }
  | { type: "setAudioCacheLimit"; id: number; bytes: number }
  | { type: "dropOffline"; id: number }
  | { type: "getSampleSources"; id: number }
  | {
      type: "restoreLocalSamples";
      id: number;
      items: { sound: string; variant: number; bytes: ArrayBuffer }[];
    }
  | {
      type: "uploadSample";
      id: number;
      sound: string;
      variant: number;
      name: string;
      bytes: ArrayBuffer;
    }
  | { type: "clearSamples"; id: number }
  | { type: "resetAudio"; id: number }
  | {
      type: "exportWav";
      id: number;
      text: string;
      prebakes: string[];
      length: ExportLength;
      mix: Mix;
    }
  | { type: "importMidi"; id: number; bytes: ArrayBuffer }
  | { type: "copyScore"; id: number; text: string; prebakes: [global: string, local: string] }
  | { type: "rec"; id: number; on: boolean }
  | { type: "sink"; id: number; sinkId: string }
  | { type: "cps"; id: number; cps: number }
  /** Checks a text in a language, or compares two scores. The numbers are those of `tp_lint`. */
  | { type: "lint"; id: number; text: string; lang: number }
  /** Formats the statements that the range touches, or the whole score for its whole range. */
  | {
      type: "format";
      id: number;
      text: string;
      from: number;
      to: number;
      options: Partial<FormatOptions>;
    };

/** One snapshot of the engine, sent once per animation frame. */
export interface Telemetry {
  type: "telemetry";
  isolated: boolean;
  audio: string;
  sampleRate: number;
  frame: number;
  playing?: boolean;
  /** A stop with a tail has not ended yet. */
  stopping?: boolean;
  cycle?: number | null;
  generation: number;
  accepted: number;
  stale: number;
  refused: number;
  late: number;
  ringRefused: number;
  roleConflicts: number;
  flushed: number;
  peak: number;
  peakL?: number;
  peakR?: number;
  lufs?: number;
  auditionPeak?: number;
  /** Master limiter gain reduction in dB (>= 0). */
  limitGr?: number;
  ahead: number;
  orbitPeaks?: number[];
  audioTap?: Float32Array;
  audioTapL?: Float32Array;
  audioTapR?: Float32Array;
  slotTaps?: Record<number, Float32Array>;
  sampleBytes?: number;
  reverbBytes?: number;
  dspLoad?: number;
  dspPeakLoad?: number;
  dspMemBytes?: number;
  outLatencyMs?: number;
}

export type Reason = "hang" | "trap" | "death";

export interface Recovered {
  type: "recovered";
  reason: Reason;
  kept: boolean;
  detectMs: number;
  promoteMs: number;
}

export function recoveryText(reason: Reason, kept: boolean): string {
  const cause = {
    hang: "did not end",
    trap: "made the engine module trap",
    death: "killed the engine Worker",
  }[reason];
  return `A score ${cause}. ${kept ? "The earlier score plays on." : "No score plays."}`;
}

export interface SampleStatusEvent {
  type: "sampleStatus";
  sound: string;
  variant: number;
  state: "loading" | "ready" | "failed" | "evicted";
  detail?: string;
  stretch?: boolean;
}

/** Frame to app page. */
export type FromFrame =
  | {
      type: "done";
      id: number;
      generation: number;
      widgets?: WidgetInfo[];
      miniLocations?: [number, number][];
      cps?: number;
    }
  /** `prebake` is the index of the prebake that failed. Then the last ones hold on. */
  | { type: "failed"; id: number; error: string; position?: Position; prebake?: number }
  | { type: "waits"; id: number }
  /** Each sound of the last score that waits has come or failed. */
  | { type: "soundsReady" }
  | { type: "allocations"; id: number; count: number }
  | { type: "traces"; events: TraceEvent[] }
  | SampleStatusEvent
  | { type: "sampleCatalog"; id: number; items: SampleCatalogEntry[] }
  | { type: "sampleSources"; id: number; sources: SampleSourceReport[]; stats: SampleCacheStats }
  | { type: "catalogChanged" }
  | {
      type: "sampleWaveform";
      sound: string;
      variant: number;
      peaks: number[];
      durationSecs: number;
    }
  | { type: "scalesStatus"; loaded: boolean; count?: number; error?: string }
  /** The WAV file, and the log lines which say what it does not hold. */
  | { type: "wavReady"; id: number; bytes: ArrayBuffer; refused: string[] }
  | { type: "linted"; id: number; diags: RawLintDiag[] }
  | ({ type: "midiScore"; id: number } & MidiScore)
  /** Without an edit, the range holds no code. */
  | { type: "formatted"; id: number; edit?: FormatEdit }
  | ({ type: "scoreCopy"; id: number } & ScoreCopy)
  | { type: "recChunk"; pcm: Float32Array; sampleRate: number }
  | { type: "audioGesture"; state: string; tapped?: boolean; reset?: boolean; preview?: boolean }
  | { type: "frameReady" }
  | { type: "generation"; generation: number; frame: number }
  | Recovered
  | { type: "fatal"; error: string }
  | Telemetry;

export type Refusal = Error & { position?: Position };

export interface Bench {
  evaluate(text: string): Promise<number>;
  play(text?: string): Promise<number>;
  stop(): Promise<void>;
  telemetry(): Telemetry | null;
  recovery(): Recovered | null;
  allocations(): Promise<number>;
}

declare global {
  interface Window {
    __rustelBench: Bench;
  }
}
