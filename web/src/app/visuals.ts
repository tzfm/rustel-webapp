// Pure Canvas 2D HiDPI visualizers and active mini-notation highlight tracker.
// Modes: pianoroll, punchcard, scope, spectrum (pure radix-2 FFT), spiral,
// pitchwheel, wordfall, and off. Zero external libraries, zero DOM mutations per frame.

import type { TraceEvent } from "../protocol.ts";
import type { HighlightSpan } from "./editor.ts";
import { buildByteToUtf16, colorWithAlpha } from "./highlights.ts";

export type VisualMode =
  | "pianoroll"
  | "punchcard"
  | "scope"
  | "spectrum"
  | "vectorscope"
  | "spiral"
  | "pitchwheel"
  | "wordfall"
  | "events"
  | "hydra"
  | "off";

export function hasVisualSlot(ev: TraceEvent, slot: number): boolean {
  if (slot < 0 || slot > 62) return false;
  if (slot < 32) return (((ev.v ?? 0) >>> slot) & 1) !== 0;
  return (((ev.vh ?? 0) >>> (slot - 32)) & 1) !== 0;
}

const MAX_EVENTS = 6144;
const COMPACT_HEAD = 512;
const FFT_N = 512;
export const LOG_SPEC_BINS = 64;
const PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MIDI_NOTE_NAMES: readonly string[] = Array.from(
  { length: 128 },
  (_, m) => `${PITCH_NAMES[m % 12]}${Math.floor(m / 12) - 1}`,
);

function midiNoteName(n: number): string {
  const rn = Math.round(n);
  if (rn >= 0 && rn < 128) return MIDI_NOTE_NAMES[rn];
  return `${PITCH_NAMES[((rn % 12) + 12) % 12]}${Math.floor(n / 12) - 1}`;
}

function parseRgbTuple(css: string): readonly [number, number, number] {
  const rgba = colorWithAlpha(css, 1);
  let r = 85;
  let g = 214;
  let b = 232;
  if (rgba.startsWith("rgba(")) {
    const p1 = rgba.indexOf(",", 5);
    const p2 = p1 > 0 ? rgba.indexOf(",", p1 + 1) : -1;
    const p3 = p2 > 0 ? rgba.indexOf(",", p2 + 1) : -1;
    if (p3 > 0) {
      r = Number(rgba.slice(5, p1)) | 0;
      g = Number(rgba.slice(p1 + 1, p2)) | 0;
      b = Number(rgba.slice(p2 + 1, p3)) | 0;
    }
  }
  return [r, g, b];
}

function pushRectBucket(
  buckets: Map<string, number[]>,
  fallback: number[],
  key: string,
  x: number,
  y: number,
  w: number,
): void {
  let buf = buckets.get(key);
  if (buf === undefined) {
    if (buckets.size >= 32) {
      fallback.push(x, y, w);
      return;
    }
    buf = [];
    buckets.set(key, buf);
  }
  buf.push(x, y, w);
}

const PALETTE_DARK = [
  "#56d4dd",
  "#79c0ff",
  "#7ee787",
  "#ffa657",
  "#d2a8ff",
  "#ff7b72",
  "#f2cc60",
  "#a5d6ff",
];

const PALETTE_LIGHT = [
  "#0969da",
  "#0e7c86",
  "#1a7f37",
  "#bc4c00",
  "#8250df",
  "#cf222e",
  "#9a6700",
  "#0550ae",
];

interface VizTheme {
  bg: string;
  surface: string;
  rule: string;
  fg: string;
  muted: string;
  accent: string;
  accentFill16: string;
  accentGlow25: string;
  ok: string;
  warn: string;
  error: string;
  rgbAccent: readonly [number, number, number];
  rgbOk: readonly [number, number, number];
  rgbWarn: readonly [number, number, number];
  rgbError: readonly [number, number, number];
  isLight: boolean;
  palette: readonly string[];
}

function readVizTheme(): VizTheme {
  if (typeof document === "undefined") {
    return {
      bg: "#121419",
      surface: "#181b22",
      rule: "#303640",
      fg: "#e2e7ef",
      muted: "#5b6371",
      accent: "#55d6e8",
      accentFill16: colorWithAlpha("#55d6e8", 0.16),
      accentGlow25: colorWithAlpha("#55d6e8", 0.25),
      ok: "#70d98b",
      warn: "#ffca28",
      error: "#ff6b6b",
      rgbAccent: [85, 214, 232],
      rgbOk: [112, 217, 139],
      rgbWarn: [255, 202, 40],
      rgbError: [255, 107, 107],
      isLight: false,
      palette: PALETTE_DARK,
    };
  }
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;
  const dt = document.documentElement.getAttribute("data-theme");
  const isLight = dt === "light" || dt === "catppuccin-latte" || dt === "solarized-light";
  const accent = v("--accent", isLight ? "#0969da" : "#55d6e8");
  const ok = v("--ok", isLight ? "#1a7f37" : "#70d98b");
  const warn = v("--warn", isLight ? "#9a6700" : "#ffca28");
  const error = v("--error", isLight ? "#cf222e" : "#ff6b6b");
  const tokFn = v("--tok-function", isLight ? "#0550ae" : "#7491d2");
  const tokKw = v("--tok-keyword", isLight ? "#8250df" : "#d986ff");
  const tokNum = v("--tok-number", isLight ? "#953800" : "#ffca28");
  const tokStr = v("--tok-string", isLight ? "#116329" : "#70d98b");
  return {
    bg: v("--bg", isLight ? "#f6f8fa" : "#121419"),
    surface: v("--surface", isLight ? "#ffffff" : "#181b22"),
    rule: v("--rule", isLight ? "#d0d7de" : "#303640"),
    fg: v("--fg", isLight ? "#1f2328" : "#e2e7ef"),
    muted: v("--muted", isLight ? "#656d76" : "#5b6371"),
    accent,
    accentFill16: colorWithAlpha(accent, 0.16),
    accentGlow25: colorWithAlpha(accent, 0.25),
    ok,
    warn,
    error,
    rgbAccent: parseRgbTuple(accent),
    rgbOk: parseRgbTuple(ok),
    rgbWarn: parseRgbTuple(warn),
    rgbError: parseRgbTuple(error),
    isLight,
    palette: isLight ? PALETTE_LIGHT : [accent, tokFn, ok, tokNum, tokKw, error, warn, tokStr],
  };
}

function colorIdxFor(ev: TraceEvent, palLen: number): number {
  if (ev.c) return -1;
  if (ev.n !== undefined) {
    return (((Math.round(ev.n) % 12) + 12) % 12) % palLen;
  }
  if (ev.s) {
    let h = 0;
    for (let i = 0; i < ev.s.length; i += 1) h = (h * 31 + ev.s.charCodeAt(i)) | 0;
    return Math.abs(h) % palLen;
  }
  return 0;
}

function colorFor(ev: TraceEvent, palette: readonly string[]): string {
  const idx = colorIdxFor(ev, palette.length);
  return idx >= 0 ? palette[idx] : (ev.c as string);
}

// Precomputed Hann window, bit-reversal, twiddle, log-spectrum bins, and pitchwheel trig tables.
const SPEC_BINS = LOG_SPEC_BINS;
const SPEC_MAX_BIN = FFT_N / 2 - 1;
const SPEC_INV_NORM_SQ = 1 / (FFT_N * 0.25 * (FFT_N * 0.25));
const HANN = new Float32Array(FFT_N);
const BITREV = new Uint16Array(FFT_N);
const COS_TAB = new Float32Array(FFT_N / 2);
const SIN_TAB = new Float32Array(FFT_N / 2);
const SPEC_F0 = new Uint16Array(SPEC_BINS);
const SPEC_F1 = new Uint16Array(SPEC_BINS);
const SHARED_FFT_RE = new Float32Array(FFT_N);
const SHARED_FFT_IM = new Float32Array(FFT_N);
const PC_COS = new Float32Array(12);
const PC_SIN = new Float32Array(12);
for (let i = 0; i < FFT_N; i += 1) {
  HANN[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_N - 1)));
  let rev = 0;
  let x = i;
  for (let b = 0; b < 9; b += 1) {
    rev = (rev << 1) | (x & 1);
    x >>= 1;
  }
  BITREV[i] = rev;
}
for (let i = 0; i < FFT_N / 2; i += 1) {
  const a = (-2 * Math.PI * i) / FFT_N;
  COS_TAB[i] = Math.cos(a);
  SIN_TAB[i] = Math.sin(a);
}
for (let b = 0; b < SPEC_BINS; b += 1) {
  const f0 = Math.floor(SPEC_MAX_BIN ** (b / SPEC_BINS));
  const f1 = Math.min(
    SPEC_MAX_BIN + 1,
    Math.max(f0 + 1, Math.floor(SPEC_MAX_BIN ** ((b + 1) / SPEC_BINS))),
  );
  SPEC_F0[b] = f0;
  SPEC_F1[b] = f1;
}
for (let pc = 0; pc < 12; pc += 1) {
  const angle = (pc / 12) * Math.PI * 2 - Math.PI / 2;
  PC_COS[pc] = Math.cos(angle);
  PC_SIN[pc] = Math.sin(angle);
}

const EMPTY_HIGHLIGHTS: readonly HighlightSpan[] = [];
const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI * 0.5;
const SPEC_DB_SCALE = 10 / 72;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Packs 8-bit RGBA channels into a single native-endian `Uint32Array` pixel for `ImageData`. */
export function packRgba32(r: number, g: number, b: number, a: number): number {
  return IS_LITTLE_ENDIAN
    ? (((a & 255) << 24) | ((b & 255) << 16) | ((g & 255) << 8) | (r & 255)) >>> 0
    : (((r & 255) << 24) | ((g & 255) << 16) | ((b & 255) << 8) | (a & 255)) >>> 0;
}

/** Precomputes `[y0, y1]` pixel row bounds for each log-spectrum bin in a spectrogram of height `wfH`. */
export function buildSpecRowBounds(wfH: number): Uint16Array {
  const out = new Uint16Array(SPEC_BINS * 2);
  const cellH = wfH / SPEC_BINS;
  for (let b = 0; b < SPEC_BINS; b += 1) {
    const y0 = Math.max(0, Math.floor(wfH - (b + 1) * cellH));
    const y1 = Math.min(wfH, Math.max(y0 + 1, Math.ceil(wfH - b * cellH)));
    out[b * 2] = y0;
    out[b * 2 + 1] = y1;
  }
  return out;
}

const WF_128_BOUNDS = buildSpecRowBounds(128);
const SHARED_FFT_DB = new Float32Array(SPEC_BINS);
let lastFftTap: Float32Array | undefined;
let lastFftToken = Number.NaN;
let lastFftLen = 0;
let lastFftSilent = true;

function applySpectrumOut(outBins: Float32Array, holdDecay: number, silent: boolean): void {
  if (silent) {
    if (holdDecay > 0) {
      for (let b = 0; b < SPEC_BINS; b += 1) {
        const next = outBins[b] * holdDecay;
        outBins[b] = next < 1e-4 ? 0 : next;
      }
    } else {
      outBins.fill(0);
    }
    return;
  }
  if (holdDecay > 0) {
    for (let b = 0; b < SPEC_BINS; b += 1) {
      const db = SHARED_FFT_DB[b];
      const prev = outBins[b] * holdDecay;
      outBins[b] = db > prev ? db : prev;
    }
  } else {
    outBins.set(SHARED_FFT_DB);
  }
}

/** Computes a 64-bin Hann-windowed 512-point radix-2 log-frequency spectrum into `outBins` ([0..1]).
 * Shared by both docked/backdrop `VisualEngine` and inline/stage `InlineVizManager` (`_spectrum`/`spectrum`).
 * Pass a per-frame `cacheToken` (e.g. `nowFrame`) to reuse raw FFT bins across multiple visualizers reading the same tap. */
export function computeLogSpectrum(
  audioTap: Float32Array | undefined,
  outBins: Float32Array,
  holdDecay = 0,
  cacheToken?: number,
): boolean {
  if (audioTap === undefined || audioTap.length < 64) return false;
  const tapLen = audioTap.length;
  if (
    cacheToken !== undefined &&
    audioTap === lastFftTap &&
    cacheToken === lastFftToken &&
    tapLen === lastFftLen
  ) {
    applySpectrumOut(outBins, holdDecay, lastFftSilent);
    return true;
  }

  // Silent fast-path: breaks on index 0..1 for active audio and skips all 2,304 FFT butterflies on silence.
  const winStart = tapLen >= FFT_N ? tapLen - FFT_N : 0;
  const winEnd = tapLen >= FFT_N ? tapLen : tapLen;
  let silent = true;
  for (let i = winStart; i < winEnd; i += 1) {
    const s = audioTap[i];
    if (s >= 1e-6 || s <= -1e-6) {
      silent = false;
      break;
    }
  }
  if (silent) {
    if (cacheToken !== undefined) {
      lastFftTap = audioTap;
      lastFftToken = cacheToken;
      lastFftLen = tapLen;
      lastFftSilent = true;
    }
    applySpectrumOut(outBins, holdDecay, true);
    return true;
  }

  const re = SHARED_FFT_RE;
  const im = SHARED_FFT_IM;
  let invNormSq = SPEC_INV_NORM_SQ;
  if (tapLen >= FFT_N) {
    for (let i = 0; i < FFT_N; i += 1) {
      re[BITREV[i]] = audioTap[winStart + i] * HANN[i];
      im[i] = 0;
    }
  } else {
    // Zero-padded fallback for short synthetic taps (< 512 samples)
    const invDenom = tapLen > 1 ? TWO_PI / (tapLen - 1) : 0;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < tapLen; i += 1) {
      const w = 0.5 * (1 - Math.cos(invDenom * i));
      re[BITREV[i]] = audioTap[i] * w;
    }
    const halfSum = tapLen * 0.25;
    invNormSq = 1 / (halfSum * halfSum);
  }
  // Iterative radix-2 Cooley-Tukey FFT
  for (let size = 2; size <= FFT_N; size <<= 1) {
    const half = size >> 1;
    const step = FFT_N / size;
    for (let i = 0; i < FFT_N; i += size) {
      for (let j = 0; j < half; j += 1) {
        const k = j * step;
        const wr = COS_TAB[k];
        const wi = SIN_TAB[k];
        const u = i + j;
        const v = u + half;
        const tr = wr * re[v] - wi * im[v];
        const ti = wr * im[v] + wi * re[v];
        re[v] = re[u] - tr;
        im[v] = im[u] - ti;
        re[u] += tr;
        im[u] += ti;
      }
    }
  }
  for (let b = 0; b < SPEC_BINS; b += 1) {
    const f0 = SPEC_F0[b];
    const f1 = SPEC_F1[b];
    let magSq = 0;
    for (let k = f0; k < f1; k += 1) {
      const rk = re[k];
      const ik = im[k];
      const sq = rk * rk + ik * ik;
      if (sq > magSq) magSq = sq;
    }
    const normSq = magSq * invNormSq;
    const raw = normSq > 1e-12 ? Math.log10(normSq) * SPEC_DB_SCALE + 1 : 0;
    SHARED_FFT_DB[b] = raw > 0 ? raw : 0;
  }
  if (cacheToken !== undefined) {
    lastFftTap = audioTap;
    lastFftToken = cacheToken;
    lastFftLen = tapLen;
    lastFftSilent = false;
  }
  applySpectrumOut(outBins, holdDecay, false);
  return true;
}
const ACTIVE_BG_CACHE = new Map<string, string>();
const HL_COLOR_CACHE = new Map<string, string>();

function cachedActiveBg(col: string): string {
  let out = ACTIVE_BG_CACHE.get(col);
  if (out === undefined) {
    out = colorWithAlpha(col, 0.14);
    if (ACTIVE_BG_CACHE.size < 256) ACTIVE_BG_CACHE.set(col, out);
  }
  return out;
}

function cachedHighlightColor(col: string | undefined): string {
  const key = col ?? "";
  let out = HL_COLOR_CACHE.get(key);
  if (out === undefined) {
    out = colorWithAlpha(col, 0.34);
    if (HL_COLOR_CACHE.size < 256) HL_COLOR_CACHE.set(key, out);
  }
  return out;
}

export class VisualEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private cachedW = 0;
  private cachedH = 0;
  private mode: VisualMode = "pianoroll";
  private events: TraceEvent[] = [];
  private eventsHead = 0;
  private eventColors: string[] = [];
  private eventColorIdx: number[] = [];
  private eventLane: number[] = [];
  private locCount = 0;
  private lastNowFrame = 0;
  private lastSampleRate = 48_000;
  private eventsMonotonic = true;
  private lastEventFrame = 0;
  private maxEventDur = 0;
  private midiDirty = true;
  private cachedMinMidi = 48;
  private cachedMaxMidi = 84;
  private readonly midiHist = new Uint16Array(128);
  private cps = 0.5;
  private spectrumHold = new Float32Array(SPEC_BINS);
  private scopeEnv = 0;
  private theme: VizTheme = readVizTheme();
  private spectrumStyle: "spectrogram" | "bars" = "spectrogram";
  private scopeSamples: 512 | 1024 | 2048 = 1024;
  private waterfallCanvas: HTMLCanvasElement | null = null;
  private waterfallCtx: CanvasRenderingContext2D | null = null;
  private waterfallStrip: ImageData | null = null;
  private waterfallStripU32: Uint32Array | null = null;
  private waterfallCursor = 0;
  private ro: ResizeObserver | null = null;
  private lastSource = "";
  private byteMap: Int32Array<ArrayBuffer> | null = null;
  private readonly laneMap = new Map<string, number>();
  private lanesAssignedTo = 0;
  private readonly hlBufs: [HighlightSpan[], HighlightSpan[]] = [[], []];
  private hlFlip = 0;
  private readonly rollIdlePal: number[][] = Array.from({ length: 8 }, () => []);
  private readonly rollActivePal: number[][] = Array.from({ length: 8 }, () => []);
  private readonly rollIdle = new Map<string, number[]>();
  private readonly rollActive = new Map<string, number[]>();
  private readonly rollEdges: number[] = [];
  private readonly wordPal: number[][] = Array.from({ length: 8 }, () => []);
  private readonly wordBuckets = new Map<string, number[]>();
  private readonly spiralIdlePal: number[][] = Array.from({ length: 8 }, () => []);
  private readonly spiralActivePal: number[][] = Array.from({ length: 8 }, () => []);
  private readonly spiralInactive = new Map<string, number[]>();
  private readonly spiralActive = new Map<string, number[]>();
  private readonly eventRowIdx = new Int32Array(64);
  private readonly eventRowActive = new Uint8Array(64);

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.cachedW = canvas.clientWidth;
    this.cachedH = canvas.clientHeight;
    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver((entries) => {
        const cr = entries[0]?.contentRect;
        if (cr) {
          this.cachedW = Math.round(cr.width);
          this.cachedH = Math.round(cr.height);
        }
      });
      this.ro.observe(canvas);
    }
  }

  destroy(): void {
    this.ro?.disconnect();
    this.ro = null;
    this.clear();
  }

  getMode(): VisualMode {
    return this.mode;
  }

  setMode(mode: VisualMode): void {
    this.mode = mode;
    if (mode === "off" && this.ctx !== null) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  needsAudioTap(): boolean {
    return (
      this.mode === "scope" ||
      this.mode === "spectrum" ||
      this.mode === "vectorscope" ||
      this.mode === "hydra"
    );
  }

  setCps(cps: number): void {
    if (Number.isFinite(cps) && cps > 0) this.cps = cps;
  }

  private resetWaterfall(): void {
    this.waterfallCanvas = null;
    this.waterfallCtx = null;
    this.waterfallStrip = null;
    this.waterfallStripU32 = null;
    this.waterfallCursor = 0;
  }

  refreshTheme(): void {
    this.theme = readVizTheme();
    for (let i = this.eventsHead; i < this.events.length; i += 1) {
      this.eventColors[i] = colorFor(this.events[i], this.theme.palette);
    }
  }

  setSpectrumStyle(style: "spectrogram" | "bars"): void {
    if (this.spectrumStyle === style) return;
    this.spectrumStyle = style;
    this.resetWaterfall();
  }

  setScopeSamples(n: 512 | 1024 | 2048): void {
    this.scopeSamples = n;
  }

  clear(): void {
    this.events.length = 0;
    this.eventsHead = 0;
    this.eventColors.length = 0;
    this.eventColorIdx.length = 0;
    this.eventLane.length = 0;
    this.laneMap.clear();
    this.lanesAssignedTo = 0;
    for (let i = 0; i < 8; i += 1) {
      this.rollIdlePal[i].length = 0;
      this.rollActivePal[i].length = 0;
      this.spiralIdlePal[i].length = 0;
      this.spiralActivePal[i].length = 0;
      this.wordPal[i].length = 0;
    }
    this.rollIdle.clear();
    this.rollActive.clear();
    this.rollEdges.length = 0;
    this.wordBuckets.clear();
    this.spiralInactive.clear();
    this.spiralActive.clear();
    this.locCount = 0;
    this.lastNowFrame = 0;
    this.eventsMonotonic = true;
    this.lastEventFrame = 0;
    this.maxEventDur = 0;
    this.midiDirty = true;
    this.cachedMinMidi = 48;
    this.cachedMaxMidi = 84;
    this.midiHist.fill(0);
    this.spectrumHold.fill(0);
    this.scopeEnv = 0;
    this.resetWaterfall();
    if (this.ctx !== null && this.canvas.width > 0 && this.canvas.height > 0) {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  private compactEvents(): void {
    const head = this.eventsHead;
    if (head === 0) return;
    const len = this.events.length;
    const keep = len - head;
    for (let i = 0; i < keep; i += 1) {
      const src = head + i;
      this.events[i] = this.events[src];
      this.eventColors[i] = this.eventColors[src];
      this.eventColorIdx[i] = this.eventColorIdx[src];
    }
    this.events.length = keep;
    this.eventColors.length = keep;
    this.eventColorIdx.length = keep;
    this.eventsHead = 0;
    this.laneMap.clear();
    this.lanesAssignedTo = 0;
    this.eventLane.length = 0;
  }

  pushTraces(batch: readonly TraceEvent[]): void {
    const pal = this.theme.palette;
    for (let i = 0; i < batch.length; i += 1) {
      const ev = batch[i];
      if (
        ev.log !== undefined &&
        ev.d === 0 &&
        ev.n === undefined &&
        ev.s === undefined &&
        ev.x === undefined &&
        ev.l === undefined
      ) {
        continue;
      }
      if (ev.x !== undefined && ev.x.length >= 2) this.locCount += 1;
      if (this.events.length > this.eventsHead && ev.f < this.lastEventFrame) {
        this.eventsMonotonic = false;
      }
      this.lastEventFrame = ev.f;
      if (ev.d > this.maxEventDur) this.maxEventDur = ev.d;
      if (ev.n !== undefined) {
        const rn = ev.n < 0 ? 0 : ev.n > 127 ? 127 : ev.n | 0;
        this.midiHist[rn] += 1;
        if (!this.midiDirty) {
          if (rn - 3 < this.cachedMinMidi) this.cachedMinMidi = rn - 3;
          if (rn + 3 > this.cachedMaxMidi) this.cachedMaxMidi = rn + 3;
        }
      }
      this.events.push(ev);
      const ci = colorIdxFor(ev, pal.length);
      this.eventColorIdx.push(ci);
      this.eventColors.push(ci >= 0 ? pal[ci] : (ev.c as string));
    }
    if (this.events.length - this.eventsHead > MAX_EVENTS && this.lastNowFrame > 0) {
      this.prune(this.lastNowFrame, this.lastSampleRate);
    }
    if (this.events.length - this.eventsHead > MAX_EVENTS) {
      // Compact evenly across the active window instead of chopping the front so dense
      // 2s-ahead scores never evict playhead & recent-history events before nowFrame.
      let write = 0;
      let nextLocs = 0;
      let mono = true;
      let prevF = 0;
      let maxD = 0;
      this.midiHist.fill(0);
      const start = this.eventsHead;
      const len = this.events.length;
      const activeLen = len - start;
      const keepEvery = Math.ceil(activeLen / (MAX_EVENTS * 0.75));
      for (let i = start; i < len; i += keepEvery) {
        const ev = this.events[i];
        if (write > 0 && ev.f < prevF) mono = false;
        prevF = ev.f;
        if (ev.d > maxD) maxD = ev.d;
        if (ev.n !== undefined) {
          const rn = ev.n < 0 ? 0 : ev.n > 127 ? 127 : ev.n | 0;
          this.midiHist[rn] += 1;
        }
        this.events[write] = ev;
        this.eventColors[write] = this.eventColors[i];
        this.eventColorIdx[write] = this.eventColorIdx[i];
        if (ev.x !== undefined && ev.x.length >= 2) nextLocs += 1;
        write += 1;
      }
      this.events.length = write;
      this.eventColors.length = write;
      this.eventColorIdx.length = write;
      this.eventsHead = 0;
      this.locCount = nextLocs;
      this.eventsMonotonic = mono;
      this.lastEventFrame = prevF;
      this.maxEventDur = maxD;
      this.midiDirty = true;
      this.laneMap.clear();
      this.lanesAssignedTo = 0;
      this.eventLane.length = 0;
    }
  }

  private firstEventAtOrAfter(minFrame: number): number {
    if (!this.eventsMonotonic) return this.eventsHead;
    const evs = this.events;
    let lo = this.eventsHead;
    let hi = evs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (evs[mid].f < minFrame) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private lastEventAtOrBefore(maxFrame: number): number {
    const len = this.events.length;
    if (!this.eventsMonotonic) return len - 1;
    const evs = this.events;
    let lo = this.eventsHead;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (evs[mid].f <= maxFrame) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  pruneFuture(generation: number, takeoverFrame: number): void {
    if (this.events.length <= this.eventsHead) return;
    let write = 0;
    let nextLocs = 0;
    let mono = true;
    let prevF = 0;
    let maxD = 0;
    this.midiHist.fill(0);
    for (let i = this.eventsHead; i < this.events.length; i += 1) {
      const ev = this.events[i];
      if (ev.g < generation && ev.f >= takeoverFrame) continue;
      if (write > 0 && ev.f < prevF) mono = false;
      prevF = ev.f;
      if (ev.d > maxD) maxD = ev.d;
      if (ev.n !== undefined) {
        const rn = ev.n < 0 ? 0 : ev.n > 127 ? 127 : ev.n | 0;
        this.midiHist[rn] += 1;
      }
      this.events[write] = ev;
      this.eventColors[write] = this.eventColors[i];
      this.eventColorIdx[write] = this.eventColorIdx[i];
      if (ev.x !== undefined && ev.x.length >= 2) nextLocs += 1;
      write += 1;
    }
    this.events.length = write;
    this.eventColors.length = write;
    this.eventColorIdx.length = write;
    this.eventsHead = 0;
    this.locCount = nextLocs;
    this.eventsMonotonic = mono;
    this.lastEventFrame = prevF;
    this.maxEventDur = maxD;
    this.midiDirty = true;
    this.laneMap.clear();
    this.lanesAssignedTo = 0;
    this.eventLane.length = 0;
  }

  prune(nowFrame: number, sampleRate: number): void {
    this.lastNowFrame = nowFrame;
    this.lastSampleRate = sampleRate;
    const keepFrom = nowFrame - sampleRate * 3.5;
    const len = this.events.length;
    let head = this.eventsHead;
    while (head < len) {
      const ev = this.events[head];
      if (ev.f + ev.d >= keepFrom) break;
      if (ev.x !== undefined && ev.x.length >= 2) this.locCount -= 1;
      if (ev.n !== undefined) {
        const rn = ev.n < 0 ? 0 : ev.n > 127 ? 127 : ev.n | 0;
        const nextCount = this.midiHist[rn] > 0 ? this.midiHist[rn] - 1 : 0;
        this.midiHist[rn] = nextCount;
        if (
          nextCount === 0 &&
          !this.midiDirty &&
          (rn - 3 <= this.cachedMinMidi || rn + 3 >= this.cachedMaxMidi)
        ) {
          this.midiDirty = true;
        }
      }
      head += 1;
    }
    if (head === this.eventsHead) return;
    if (head >= len) {
      this.events.length = 0;
      this.eventColors.length = 0;
      this.eventColorIdx.length = 0;
      this.eventLane.length = 0;
      this.eventsHead = 0;
      this.locCount = 0;
      this.eventsMonotonic = true;
      this.lastEventFrame = 0;
      this.maxEventDur = 0;
      this.midiDirty = true;
      this.midiHist.fill(0);
      this.laneMap.clear();
      this.lanesAssignedTo = 0;
      return;
    }
    this.eventsHead = head;
    if (head >= COMPACT_HEAD) this.compactEvents();
  }

  /** Computes active editor highlight ranges at the current audio frame. */
  activeHighlights(nowFrame: number, sourceText: string): readonly HighlightSpan[] {
    if (this.locCount <= 0 || this.events.length <= this.eventsHead || sourceText.length === 0) {
      return EMPTY_HIGHLIGHTS;
    }
    if (sourceText !== this.lastSource) {
      this.lastSource = sourceText;
      this.byteMap = buildByteToUtf16(sourceText);
    }
    const map = this.byteMap;
    const textLen = sourceText.length;
    const maxByte = map === null ? textLen : map.length - 1;
    this.hlFlip ^= 1;
    const spans = this.hlBufs[this.hlFlip];
    let outLen = 0;
    const lookback = this.maxEventDur > 2400 ? this.maxEventDur : 2400;
    const startIdx = this.firstEventAtOrAfter(nowFrame - lookback);
    for (let i = startIdx; i < this.events.length; i += 1) {
      const ev = this.events[i];
      if (this.eventsMonotonic && ev.f > nowFrame) break;
      const locs = ev.x;
      if (locs === undefined || locs.length < 2) continue;
      if (nowFrame < ev.f || nowFrame > ev.f + (ev.d > 2400 ? ev.d : 2400)) continue;
      const color = cachedHighlightColor(ev.c);
      for (let j = 0; j + 1 < locs.length; j += 2) {
        const bFrom = locs[j];
        const bTo = locs[j + 1];
        const cFrom = bFrom < 0 ? 0 : bFrom > maxByte ? maxByte : bFrom;
        const cTo = bTo < 0 ? 0 : bTo > maxByte ? maxByte : bTo;
        const from = map === null ? cFrom : map[cFrom];
        const to = map === null ? cTo : map[cTo];
        if (to > from) {
          const slot = spans[outLen];
          if (slot !== undefined) {
            slot.from = from;
            slot.to = to;
            slot.color = color;
          } else {
            spans.push({ from, to, color });
          }
          outLen += 1;
        }
      }
    }
    spans.length = outLen;
    return outLen === 0 ? EMPTY_HIGHLIGHTS : spans;
  }

  render(
    nowFrame: number,
    sampleRate: number,
    audioTap?: Float32Array,
    audioTapL?: Float32Array,
    audioTapR?: Float32Array,
  ): void {
    if (this.mode === "off" || this.mode === "hydra") return;
    this.prune(nowFrame, sampleRate);
    if (this.ro === null && (this.cachedW <= 0 || this.cachedH <= 0)) {
      this.cachedW = this.canvas.clientWidth;
      this.cachedH = this.canvas.clientHeight;
    }
    const w = this.cachedW;
    const h = this.cachedH;
    const ctx = this.ctx;
    if (w <= 0 || h <= 0 || ctx === null) return;
    const rawDpr = window.devicePixelRatio || 1;
    const dpr = Math.min(rawDpr, w * h > 500_000 ? 1.5 : 2);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    switch (this.mode) {
      case "pianoroll":
        this.drawPianoroll(ctx, w, h, nowFrame, sampleRate);
        break;
      case "punchcard":
        this.drawPunchcard(ctx, w, h, nowFrame, sampleRate);
        break;
      case "scope":
        this.drawScope(ctx, w, h, audioTap);
        break;
      case "spectrum":
        this.drawSpectrum(ctx, w, h, nowFrame, audioTap);
        break;
      case "vectorscope":
        this.drawVectorscope(ctx, w, h, audioTapL ?? audioTap, audioTapR ?? audioTap);
        break;
      case "spiral":
        this.drawSpiral(ctx, w, h, nowFrame, sampleRate);
        break;
      case "pitchwheel":
        this.drawPitchwheel(ctx, w, h, nowFrame);
        break;
      case "wordfall":
        this.drawWordfall(ctx, w, h, nowFrame, sampleRate);
        break;
      case "events":
        this.drawEvents(ctx, w, h, nowFrame, sampleRate);
        break;
    }
  }

  private flushRectBuckets(
    ctx: CanvasRenderingContext2D,
    palBuckets: number[][],
    extraBuckets: Map<string, number[]>,
    alpha: number,
    rectH: number,
  ): void {
    let styled = false;
    const pal = this.theme.palette;
    for (let p = 0; p < palBuckets.length; p += 1) {
      const buf = palBuckets[p];
      const len = buf.length;
      if (len === 0) continue;
      if (!styled) {
        ctx.globalAlpha = alpha;
        styled = true;
      }
      ctx.fillStyle = pal[p];
      ctx.beginPath();
      for (let k = 0; k < len; k += 3) {
        ctx.rect(buf[k], buf[k + 1], buf[k + 2], rectH);
      }
      ctx.fill();
      buf.length = 0;
    }
    if (extraBuckets.size === 0) return;
    for (const [col, buf] of extraBuckets) {
      const len = buf.length;
      if (len === 0) {
        extraBuckets.delete(col);
        continue;
      }
      if (!styled) {
        ctx.globalAlpha = alpha;
        styled = true;
      }
      ctx.fillStyle = col;
      ctx.beginPath();
      for (let k = 0; k < len; k += 3) {
        ctx.rect(buf[k], buf[k + 1], buf[k + 2], rectH);
      }
      ctx.fill();
      buf.length = 0;
    }
  }

  private drawPianoroll(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    nowFrame: number,
    sr: number,
  ): void {
    const windowSecs = 4.0;
    const playheadX = w * 0.72;
    const pxPerFrame = w / (windowSecs * sr);
    const leftFrame = nowFrame - playheadX / pxPerFrame;
    const rightFrame = nowFrame + (w - playheadX) / pxPerFrame;

    if (this.midiDirty) {
      let minM = 48;
      let maxM = 84;
      const hist = this.midiHist;
      for (let m = 0; m < 128; m += 1) {
        if (hist[m] > 0) {
          if (m - 3 < minM) minM = m - 3;
          break;
        }
      }
      for (let m = 127; m >= 0; m -= 1) {
        if (hist[m] > 0) {
          if (m + 3 > maxM) maxM = m + 3;
          break;
        }
      }
      this.cachedMinMidi = minM;
      this.cachedMaxMidi = maxM;
      this.midiDirty = false;
    }
    const minMidi = this.cachedMinMidi;
    const maxMidi = this.cachedMaxMidi;
    const span = Math.max(12, maxMidi - minMidi);
    const invSpan = (h - 14) / span;

    // Subtle octave grid lines (single batched stroke)
    ctx.strokeStyle = this.theme.rule;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let m = Math.ceil(minMidi / 12) * 12; m <= maxMidi; m += 12) {
      const y = h - (m - minMidi) * invSpan - 7;
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();

    // Playhead
    ctx.strokeStyle = this.theme.fg;
    ctx.globalAlpha = 0.4;
    ctx.beginPath();
    ctx.moveTo(playheadX, 0);
    ctx.lineTo(playheadX, h);
    ctx.stroke();

    const noteH = Math.max(4, Math.min(14, invSpan));
    const yBase = h - 7 - noteH * 0.5;
    const edges = this.rollEdges;
    edges.length = 0;
    const startIdx = this.firstEventAtOrAfter(leftFrame - this.maxEventDur);
    const idlePal = this.rollIdlePal;
    const activePal = this.rollActivePal;
    const colorIdx = this.eventColorIdx;
    for (let i = startIdx; i < this.events.length; i += 1) {
      const ev = this.events[i];
      if (this.eventsMonotonic && ev.f > rightFrame) break;
      const x = playheadX + (ev.f - nowFrame) * pxPerFrame;
      const bw = Math.max(3, ev.d * pxPerFrame);
      if (x + bw < 0 || x > w) continue;
      const midi = ev.n ?? 60;
      const y = yBase - (midi - minMidi) * invSpan;
      const active = nowFrame >= ev.f && nowFrame <= ev.f + ev.d;
      const ci = colorIdx[i];
      if (ci >= 0) {
        (active ? activePal : idlePal)[ci].push(x, y, bw);
      } else {
        pushRectBucket(
          active ? this.rollActive : this.rollIdle,
          (active ? activePal : idlePal)[0],
          this.eventColors[i],
          x,
          y,
          bw,
        );
      }
      if (active) edges.push(x, y, bw < 3 ? bw : 3);
    }
    this.flushRectBuckets(ctx, idlePal, this.rollIdle, 0.42, noteH);
    this.flushRectBuckets(ctx, activePal, this.rollActive, 0.95, noteH);
    if (edges.length > 0) {
      ctx.fillStyle = this.theme.fg;
      ctx.globalAlpha = 0.3;
      ctx.beginPath();
      for (let k = 0; k < edges.length; k += 3) {
        ctx.rect(edges[k], edges[k + 1], edges[k + 2], noteH);
      }
      ctx.fill();
      edges.length = 0;
    }
    ctx.globalAlpha = 1;
  }

  private drawPunchcard(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    nowFrame: number,
    sr: number,
  ): void {
    const windowSecs = 4.0;
    const playheadX = w * 0.72;
    const pxPerFrame = w / (windowSecs * sr);

    const lanes = this.laneMap;
    const evLanes = this.eventLane;
    const evLen = this.events.length;
    if (this.lanesAssignedTo < evLen) {
      const start = this.lanesAssignedTo < this.eventsHead ? this.eventsHead : this.lanesAssignedTo;
      if (evLanes.length < evLen) evLanes.length = evLen;
      for (let i = start; i < evLen; i += 1) {
        const key = this.events[i].s ?? this.events[i].l ?? "note";
        let row = lanes.get(key);
        if (row === undefined) {
          row = lanes.size;
          lanes.set(key, row);
        }
        evLanes[i] = row;
      }
      this.lanesAssignedTo = evLen;
    }
    const laneCount = Math.max(1, lanes.size);
    const rowH = Math.max(8, Math.min(26, (h - 12) / laneCount));

    ctx.strokeStyle = this.theme.fg;
    ctx.globalAlpha = 0.38;
    ctx.beginPath();
    ctx.moveTo(playheadX, 0);
    ctx.lineTo(playheadX, h);
    ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.font = "11px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = this.theme.muted;
    for (const [name, row] of lanes) {
      const y = 6 + row * rowH;
      ctx.fillText(name, 8, y + rowH * 0.5);
    }

    const rectH = Math.max(4, rowH - 4);
    const leftFrame = nowFrame - playheadX / pxPerFrame;
    const rightFrame = nowFrame + (w - playheadX) / pxPerFrame;
    const startIdx = this.firstEventAtOrAfter(leftFrame - this.maxEventDur);
    const idlePal = this.rollIdlePal;
    const activePal = this.rollActivePal;
    const colorIdx = this.eventColorIdx;
    for (let i = startIdx; i < this.events.length; i += 1) {
      const ev = this.events[i];
      if (this.eventsMonotonic && ev.f > rightFrame) break;
      const x = playheadX + (ev.f - nowFrame) * pxPerFrame;
      const bw = Math.max(4, ev.d * pxPerFrame);
      if (x + bw < 0 || x > w) continue;
      const y = 6 + evLanes[i] * rowH + 2;
      const active = nowFrame >= ev.f && nowFrame <= ev.f + ev.d;
      const ci = colorIdx[i];
      if (ci >= 0) {
        (active ? activePal : idlePal)[ci].push(x, y, bw);
      } else {
        pushRectBucket(
          active ? this.rollActive : this.rollIdle,
          (active ? activePal : idlePal)[0],
          this.eventColors[i],
          x,
          y,
          bw,
        );
      }
    }
    this.flushRectBuckets(ctx, idlePal, this.rollIdle, 0.45, rectH);
    this.flushRectBuckets(ctx, activePal, this.rollActive, 0.95, rectH);
    ctx.globalAlpha = 1;
  }

  private drawScope(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    audioTap?: Float32Array,
  ): void {
    const mid = h * 0.5;
    ctx.strokeStyle = this.theme.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(w, mid);
    ctx.stroke();

    if (audioTap === undefined || audioTap.length < 4) return;
    // Strudel / Rustel Studio falling zero-crossing trigger across up to half the ring.
    const targetLen = Math.min(this.scopeSamples, audioTap.length);
    const slack = audioTap.length - targetLen;
    const searchMax = Math.min(
      audioTap.length >> 1,
      slack > 64 ? slack : Math.min(512, audioTap.length >> 1),
    );
    let trigger = 0;
    for (let i = 1; i < searchMax; i += 1) {
      if (audioTap[i - 1] > 0 && audioTap[i] <= 0) {
        trigger = i;
        break;
      }
    }
    const drawLen = Math.min(targetLen, audioTap.length - trigger);
    if (drawLen < 2) return;
    let peak = 0;
    for (let i = 0; i < drawLen; i += 1) {
      const a = Math.abs(audioTap[trigger + i]);
      if (a > peak) peak = a;
    }
    this.scopeEnv = peak > this.scopeEnv ? peak : this.scopeEnv * 0.94;
    if (this.scopeEnv < 0.001) this.scopeEnv = 0;
    const gain = peak > 0.002 ? Math.min(12.0, 0.78 / Math.max(this.scopeEnv, 0.002)) : 1.0;
    const scaleY = h * 0.44 * gain;
    ctx.save();
    ctx.strokeStyle = this.theme.accent;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    if (peak < 1e-6) {
      ctx.moveTo(0, mid);
      ctx.lineTo(w, mid);
    } else {
      const maxCols = Math.max(48, Math.ceil(w * 0.75));
      if (drawLen <= maxCols * 2) {
        const scaleX = w / (drawLen - 1);
        for (let i = 0; i < drawLen; i += 1) {
          const x = i * scaleX;
          const y = mid - audioTap[trigger + i] * scaleY;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
      } else {
        // Chronological min/max envelope decimation preserves every transient peak with <= 1.5x pixel vertices.
        const step = drawLen / maxCols;
        const scaleX = w / (maxCols - 1);
        let started = false;
        for (let c = 0; c < maxCols; c += 1) {
          const i0 = Math.floor(c * step);
          const i1 = Math.min(drawLen, Math.max(i0 + 1, Math.floor((c + 1) * step)));
          let lo = audioTap[trigger + i0];
          let hi = lo;
          let loAt = i0;
          let hiAt = i0;
          for (let i = i0 + 1; i < i1; i += 1) {
            const v = audioTap[trigger + i];
            if (v < lo) {
              lo = v;
              loAt = i;
            } else if (v > hi) {
              hi = v;
              hiAt = i;
            }
          }
          const x = c * scaleX;
          const yA = mid - (loAt <= hiAt ? lo : hi) * scaleY;
          const yB = mid - (loAt <= hiAt ? hi : lo) * scaleY;
          if (!started) {
            ctx.moveTo(x, yA);
            started = true;
          } else {
            ctx.lineTo(x, yA);
          }
          if (hi - lo > 1e-4) ctx.lineTo(x, yB);
        }
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawSpectrum(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    nowFrame: number,
    audioTap?: Float32Array,
  ): void {
    const useBars = this.spectrumStyle === "bars" || typeof document === "undefined";
    const hold = this.spectrumHold;
    if (!computeLogSpectrum(audioTap, hold, useBars ? 0.9 : 0, nowFrame)) return;

    if (useBars) {
      const barW = w / SPEC_BINS;
      const drawW = Math.max(2, barW - 2);
      const barMaxH = h - 10;
      const pal = this.theme.palette;
      ctx.globalAlpha = 0.88;
      let lastColor = "";
      let pathOpen = false;
      let bx = 1;
      for (let b = 0; b < SPEC_BINS; b += 1, bx += barW) {
        const bh = hold[b] * barMaxH;
        if (bh < 0.5) continue;
        const col = pal[Math.floor((b / SPEC_BINS) * pal.length) % pal.length];
        if (col !== lastColor) {
          if (pathOpen) ctx.fill();
          lastColor = col;
          ctx.fillStyle = col;
          ctx.beginPath();
          pathOpen = true;
        }
        ctx.rect(bx, h - bh, drawW, bh);
      }
      if (pathOpen) ctx.fill();
      ctx.globalAlpha = 1;
      return;
    }

    // Rolling spectrogram waterfall (time scrolling left, log frequency bottom -> top).
    // Fixed internal circular ring (360x128, ~184 KB) allocated once so window/panel resizes
    // never wipe spectrogram history; composite scales cleanly to any display (w, h).
    const wfW = 360;
    const wfH = 128;
    const stepPx = 2;
    if (this.waterfallCanvas === null) {
      const next = document.createElement("canvas");
      next.width = wfW;
      next.height = wfH;
      this.waterfallCanvas = next;
      this.waterfallCtx = next.getContext("2d");
      this.waterfallCursor = 0;
      this.waterfallStrip =
        this.waterfallCtx !== null && typeof this.waterfallCtx.createImageData === "function"
          ? this.waterfallCtx.createImageData(stepPx, wfH)
          : null;
      this.waterfallStripU32 =
        this.waterfallStrip !== null
          ? new Uint32Array(
              this.waterfallStrip.data.buffer,
              this.waterfallStrip.data.byteOffset,
              this.waterfallStrip.data.byteLength >>> 2,
            )
          : null;
    }
    const wf = this.waterfallCanvas;
    const wCtx = this.waterfallCtx;
    if (!wCtx) return;

    // Circular ring write: avoids WebKit/Metal self-blit drawImage glitches and shifts 0 pixels.
    const writeX = this.waterfallCursor;
    const drawCols = Math.min(stepPx, wfW - writeX);
    const strip = this.waterfallStrip;
    const u32 = this.waterfallStripU32;
    if (strip !== null && u32 !== null && drawCols === stepPx) {
      u32.fill(0);
      const rgbErr = this.theme.rgbError;
      const rgbWarn = this.theme.rgbWarn;
      const rgbOk = this.theme.rgbOk;
      const rgbAcc = this.theme.rgbAccent;
      for (let b = 0; b < SPEC_BINS; b += 1) {
        const norm = hold[b];
        if (norm < 0.04) continue;
        const rgb = norm > 0.78 ? rgbErr : norm > 0.52 ? rgbWarn : norm > 0.28 ? rgbOk : rgbAcc;
        const alpha = Math.min(255, ((0.14 + norm * 0.92) * 255 + 0.5) | 0);
        const px = packRgba32(rgb[0], rgb[1], rgb[2], alpha);
        const y0 = WF_128_BOUNDS[b * 2];
        const y1 = WF_128_BOUNDS[b * 2 + 1];
        for (let row = y0; row < y1; row += 1) {
          const off = row * 2;
          u32[off] = px;
          u32[off + 1] = px;
        }
      }
      wCtx.putImageData(strip, writeX, 0);
    } else {
      const cellH = wfH / SPEC_BINS;
      wCtx.clearRect(writeX, 0, drawCols, wfH);
      for (let b = 0; b < SPEC_BINS; b += 1) {
        const norm = hold[b];
        if (norm < 0.04) continue;
        wCtx.fillStyle =
          norm > 0.78
            ? this.theme.error
            : norm > 0.52
              ? this.theme.warn
              : norm > 0.28
                ? this.theme.ok
                : this.theme.accent;
        wCtx.globalAlpha = Math.min(1, 0.14 + norm * 0.92);
        const cy = wfH - (b + 1) * cellH;
        wCtx.fillRect(writeX, cy, drawCols, Math.max(1, cellH + 0.5));
      }
      wCtx.globalAlpha = 1;
    }
    this.waterfallCursor = (writeX + drawCols) % wfW;
    const split = this.waterfallCursor;
    const tailW = wfW - split;
    const dstTailW = (tailW / wfW) * w;
    if (tailW > 0) ctx.drawImage(wf, split, 0, tailW, wfH, 0, 0, dstTailW, h);
    if (split > 0) ctx.drawImage(wf, 0, 0, split, wfH, dstTailW, 0, w - dstTailW, h);

    // Subtle log-frequency guide ticks with legible backing chips (batched state switches)
    const y10k = h * 0.14;
    const y1k = h * 0.52;
    const y100 = h * 0.86;
    ctx.fillStyle = this.theme.bg;
    ctx.globalAlpha = 0.72;
    ctx.beginPath();
    ctx.rect(2, y10k - 6, 22, 12);
    ctx.rect(2, y1k - 6, 22, 12);
    ctx.rect(2, y100 - 6, 22, 12);
    ctx.fill();
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = this.theme.fg;
    ctx.globalAlpha = 0.82;
    ctx.fillText("10k", 4, y10k);
    ctx.fillText("1k", 4, y1k);
    ctx.fillText("100", 4, y100);
    ctx.globalAlpha = 1;
  }

  private drawSpiral(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    nowFrame: number,
    sr: number,
  ): void {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const maxR = Math.min(w, h) * 0.44;
    const invCycle = Math.max(0.05, this.cps) / sr;
    const phase = (((nowFrame * invCycle) % 1) + 1) % 1;
    const handAngle = phase * TWO_PI - HALF_PI;

    ctx.strokeStyle = this.theme.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let ring = 1; ring <= 4; ring += 1) {
      const rr = maxR * ring * 0.25;
      ctx.moveTo(cx + rr, cy);
      ctx.arc(cx, cy, rr, 0, TWO_PI);
    }
    ctx.stroke();

    // Playhead hand
    ctx.strokeStyle = this.theme.fg;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(handAngle) * maxR, cy + Math.sin(handAngle) * maxR);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const idlePal = this.spiralIdlePal;
    const activePal = this.spiralActivePal;
    for (let p = 0; p < 8; p += 1) {
      idlePal[p].length = 0;
      activePal[p].length = 0;
    }
    if (this.spiralInactive.size > 0) {
      for (const buf of this.spiralInactive.values()) buf.length = 0;
    }
    if (this.spiralActive.size > 0) {
      for (const buf of this.spiralActive.values()) buf.length = 0;
    }

    let hasInactive = false;
    let hasActive = false;
    const cycleFrames = 1 / invCycle;
    const startIdx = this.firstEventAtOrAfter(nowFrame - 3 * cycleFrames);
    const maxFutureFrame = nowFrame + cycleFrames;
    const colorIdx = this.eventColorIdx;
    for (let i = startIdx; i < this.events.length; i += 1) {
      const ev = this.events[i];
      if (this.eventsMonotonic && ev.f > maxFutureFrame) break;
      const ageCycles = (nowFrame - ev.f) * invCycle;
      if (ageCycles < -1 || ageCycles > 3) continue;
      const shrink = 1 - (ageCycles > 0 ? ageCycles : 0) * 0.25;
      const r = maxR * (shrink > 0.15 ? shrink : 0.15);
      const a0 = ((ev.f * invCycle) % 1) * TWO_PI - HALF_PI;
      const sweep = ev.d * invCycle * TWO_PI;
      const a1 = a0 + (sweep > Math.PI * 1.5 ? Math.PI * 1.5 : sweep < 0.08 ? 0.08 : sweep);
      const active = nowFrame >= ev.f && nowFrame <= ev.f + ev.d;
      if (active) hasActive = true;
      else hasInactive = true;
      const ci = colorIdx[i];
      if (ci >= 0) {
        (active ? activePal : idlePal)[ci].push(r, a0, a1);
      } else {
        pushRectBucket(
          active ? this.spiralActive : this.spiralInactive,
          (active ? activePal : idlePal)[0],
          this.eventColors[i],
          r,
          a0,
          a1,
        );
      }
    }

    if (hasInactive) this.flushSpiralBuckets(ctx, cx, cy, idlePal, this.spiralInactive, 2.5, 0.35);
    else if (this.spiralInactive.size > 0) this.spiralInactive.clear();
    if (hasActive) this.flushSpiralBuckets(ctx, cx, cy, activePal, this.spiralActive, 5, 0.95);
    else if (this.spiralActive.size > 0) this.spiralActive.clear();
    if (hasInactive || hasActive) ctx.globalAlpha = 1;
  }

  private flushSpiralBuckets(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    palBuckets: number[][],
    extraBuckets: Map<string, number[]>,
    width: number,
    alpha: number,
  ): void {
    ctx.lineWidth = width;
    ctx.globalAlpha = alpha;
    const pal = this.theme.palette;
    for (let p = 0; p < palBuckets.length; p += 1) {
      const buf = palBuckets[p];
      const len = buf.length;
      if (len === 0) continue;
      ctx.strokeStyle = pal[p];
      ctx.beginPath();
      for (let k = 0; k < len; k += 3) {
        const r = buf[k];
        const a0 = buf[k + 1];
        ctx.moveTo(cx + Math.cos(a0) * r, cy + Math.sin(a0) * r);
        ctx.arc(cx, cy, r, a0, buf[k + 2]);
      }
      ctx.stroke();
    }
    if (extraBuckets.size === 0) return;
    for (const [col, buf] of extraBuckets) {
      const len = buf.length;
      if (len === 0) {
        extraBuckets.delete(col);
        continue;
      }
      ctx.strokeStyle = col;
      ctx.beginPath();
      for (let k = 0; k < len; k += 3) {
        const r = buf[k];
        const a0 = buf[k + 1];
        ctx.moveTo(cx + Math.cos(a0) * r, cy + Math.sin(a0) * r);
        ctx.arc(cx, cy, r, a0, buf[k + 2]);
      }
      ctx.stroke();
    }
  }

  private drawPitchwheel(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    nowFrame: number,
  ): void {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const r = Math.min(w, h) * 0.38;

    ctx.strokeStyle = this.theme.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, TWO_PI);
    ctx.stroke();

    let seenMask = 0;
    let activeCount = 0;
    const lookback = this.maxEventDur > 2400 ? this.maxEventDur : 2400;
    const startIdx = this.firstEventAtOrAfter(nowFrame - lookback);
    for (let i = startIdx; i < this.events.length; i += 1) {
      const ev = this.events[i];
      if (this.eventsMonotonic && ev.f > nowFrame) break;
      if (ev.n === undefined) continue;
      if (nowFrame < ev.f || nowFrame > ev.f + (ev.d > 2400 ? ev.d : 2400)) continue;
      const pc = ((Math.round(ev.n) % 12) + 12) % 12;
      const bit = 1 << pc;
      if ((seenMask & bit) === 0) {
        seenMask |= bit;
        activeCount += 1;
      }
    }

    if (activeCount >= 2) {
      ctx.strokeStyle = this.theme.accent;
      ctx.fillStyle = this.theme.accentFill16;
      ctx.lineWidth = 2;
      ctx.beginPath();
      let first = true;
      for (let pc = 0; pc < 12; pc += 1) {
        if ((seenMask & (1 << pc)) === 0) continue;
        const x = cx + PC_COS[pc] * r;
        const y = cy + PC_SIN[pc] * r;
        if (first) {
          ctx.moveTo(x, y);
          first = false;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    const labelR = r + 16;
    ctx.font = "11px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    // Batch all inactive dots in one path and all inactive labels under one fillStyle.
    if (activeCount < 12) {
      ctx.fillStyle = this.theme.rule;
      ctx.beginPath();
      for (let pc = 0; pc < 12; pc += 1) {
        if ((seenMask & (1 << pc)) !== 0) continue;
        const x = cx + PC_COS[pc] * r;
        const y = cy + PC_SIN[pc] * r;
        ctx.moveTo(x + 4, y);
        ctx.arc(x, y, 4, 0, TWO_PI);
      }
      ctx.fill();

      ctx.fillStyle = this.theme.muted;
      for (let pc = 0; pc < 12; pc += 1) {
        if ((seenMask & (1 << pc)) !== 0) continue;
        ctx.fillText(PITCH_NAMES[pc], cx + PC_COS[pc] * labelR, cy + PC_SIN[pc] * labelR);
      }
    }

    if (activeCount > 0) {
      const pal = this.theme.palette;
      for (let pc = 0; pc < 12; pc += 1) {
        if ((seenMask & (1 << pc)) === 0) continue;
        ctx.fillStyle = pal[pc % pal.length];
        ctx.beginPath();
        ctx.arc(cx + PC_COS[pc] * r, cy + PC_SIN[pc] * r, 7, 0, TWO_PI);
        ctx.fill();
      }
      ctx.fillStyle = this.theme.fg;
      for (let pc = 0; pc < 12; pc += 1) {
        if ((seenMask & (1 << pc)) === 0) continue;
        ctx.fillText(PITCH_NAMES[pc], cx + PC_COS[pc] * labelR, cy + PC_SIN[pc] * labelR);
      }
    }
  }

  private drawWordfall(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    nowFrame: number,
    sr: number,
  ): void {
    const windowFrames = 3.5 * sr;
    const invWindow = 1 / windowFrames;
    const pxPerFrame = h * invWindow;
    const palBuckets = this.wordPal;
    for (let p = 0; p < palBuckets.length; p += 1) palBuckets[p].length = 0;
    const buckets = this.wordBuckets;
    if (buckets.size > 0) {
      for (const buf of buckets.values()) buf.length = 0;
    }

    let any = false;
    const startIdx = this.firstEventAtOrAfter(nowFrame - windowFrames);
    const colorIdx = this.eventColorIdx;
    for (let i = startIdx; i < this.events.length; i += 1) {
      const ev = this.events[i];
      if (this.eventsMonotonic && ev.f > nowFrame) break;
      const age = nowFrame - ev.f;
      if (age < 0 || age > windowFrames) continue;
      if (!ev.l && ev.n === undefined && !ev.s) continue;
      const ci = colorIdx[i];
      if (ci >= 0) {
        palBuckets[ci].push(i);
      } else {
        const fill = this.eventColors[i];
        const buf = buckets.get(fill);
        if (buf !== undefined) {
          buf.push(i);
        } else if (buckets.size >= 32) {
          palBuckets[0].push(i);
        } else {
          buckets.set(fill, [i]);
        }
      }
      any = true;
    }
    if (!any) {
      if (buckets.size > 0) buckets.clear();
      return;
    }

    ctx.font = "13px ui-monospace, monospace";
    ctx.textAlign = "center";
    const spanX = w - 80;
    let lastAlpha = -1;
    const pal = this.theme.palette;
    for (let p = 0; p < palBuckets.length; p += 1) {
      lastAlpha = this.flushWordGroup(
        ctx,
        pal[p],
        palBuckets[p],
        nowFrame,
        pxPerFrame,
        invWindow,
        spanX,
        lastAlpha,
      );
    }
    if (buckets.size > 0) {
      for (const [fill, idxs] of buckets) {
        if (idxs.length === 0) {
          buckets.delete(fill);
          continue;
        }
        lastAlpha = this.flushWordGroup(
          ctx,
          fill,
          idxs,
          nowFrame,
          pxPerFrame,
          invWindow,
          spanX,
          lastAlpha,
        );
      }
    }
    ctx.globalAlpha = 1;
  }

  private flushWordGroup(
    ctx: CanvasRenderingContext2D,
    fill: string,
    idxs: number[],
    nowFrame: number,
    pxPerFrame: number,
    invWindow: number,
    spanX: number,
    lastAlpha: number,
  ): number {
    const len = idxs.length;
    if (len === 0) return lastAlpha;
    ctx.fillStyle = fill;
    let curAlpha = lastAlpha;
    for (let k = 0; k < len; k += 1) {
      const i = idxs[k];
      const ev = this.events[i];
      const age = nowFrame - ev.f;
      const y = 18 + age * pxPerFrame;
      const label = ev.l ?? (ev.n !== undefined ? midiNoteName(ev.n) : (ev.s ?? ""));
      const laneHash = ev.n !== undefined ? (ev.n - 36) / 60 : (i * 0.6180339887) % 1;
      const x = 40 + (laneHash < 0 ? 0 : laneHash > 1 ? 1 : laneHash) * spanX;
      const alpha = Math.round(Math.max(0.1, 1 - age * invWindow) * 10) * 0.1;
      if (alpha !== curAlpha) {
        curAlpha = alpha;
        ctx.globalAlpha = alpha;
      }
      ctx.fillText(label, x, y);
    }
    idxs.length = 0;
    return curAlpha;
  }

  private drawVectorscope(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    tapL?: Float32Array,
    tapR?: Float32Array,
  ): void {
    const corrBarH = 14;
    const plotH = Math.max(32, h - corrBarH - 6);
    const cx = w * 0.5;
    const cy = plotH * 0.5;
    const rad = Math.min(w, plotH) * 0.44;
    const diag = rad * Math.SQRT1_2;

    // Stereo goniometer graticule (M/S axes + 45deg L/R diagonals)
    ctx.strokeStyle = this.theme.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.moveTo(cx + rad * 0.5, cy);
    ctx.arc(cx, cy, rad * 0.5, 0, Math.PI * 2);
    ctx.moveTo(cx, cy - rad);
    ctx.lineTo(cx, cy + rad);
    ctx.moveTo(cx - rad, cy);
    ctx.lineTo(cx + rad, cy);
    ctx.moveTo(cx - diag, cy - diag);
    ctx.lineTo(cx + diag, cy + diag);
    ctx.moveTo(cx + diag, cy - diag);
    ctx.lineTo(cx - diag, cy + diag);
    ctx.stroke();

    ctx.font = "10px ui-monospace, monospace";
    ctx.fillStyle = this.theme.muted;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("+M", cx, cy - rad - 6);
    ctx.fillText("L", cx - diag - 7, cy - diag - 3);
    ctx.fillText("R", cx + diag + 7, cy - diag - 3);

    let corr = 0;
    if (tapL && tapR && tapL.length >= 8) {
      const n = Math.min(tapL.length, tapR.length);
      // Fast silence probe: breaks on index 0 for active audio and skips 2x 2,048-vertex strokes on silence.
      let active = false;
      for (let i = 0; i < n; i += 1) {
        const l = tapL[i];
        const r = tapR[i];
        if (l >= 1e-5 || l <= -1e-5 || r >= 1e-5 || r <= -1e-5) {
          active = true;
          break;
        }
      }
      if (!active) {
        ctx.fillStyle = this.theme.accent;
        ctx.fillRect(cx - 1, cy - 1, 2, 2);
      } else {
        // Single-pass exact stereo correlation + spatially decimated goniometer polyline.
        const scale = rad * 0.75;
        const l0 = tapL[0];
        const r0 = tapR[0];
        let sumLR = l0 * r0;
        let sumLL = l0 * l0;
        let sumRR = r0 * r0;
        let lastX = cx + (r0 - l0) * scale;
        let lastY = cy - (l0 + r0) * scale;
        ctx.beginPath();
        ctx.moveTo(lastX, lastY);
        const lastIdx = n - 1;
        for (let i = 1; i < n; i += 1) {
          const l = tapL[i];
          const r = tapR[i];
          sumLR += l * r;
          sumLL += l * l;
          sumRR += r * r;
          const x = cx + (r - l) * scale;
          const y = cy - (l + r) * scale;
          const dx = x - lastX;
          const dy = y - lastY;
          if ((dx < 0 ? -dx : dx) + (dy < 0 ? -dy : dy) >= 1.25 || i === lastIdx) {
            ctx.lineTo(x, y);
            lastX = x;
            lastY = y;
          }
        }
        ctx.strokeStyle = this.theme.accentGlow25;
        ctx.lineWidth = 3.5;
        ctx.stroke();
        ctx.strokeStyle = this.theme.accent;
        ctx.lineWidth = 1.3;
        ctx.stroke();
        const denom = Math.sqrt(sumLL * sumRR);
        corr = denom > 1e-8 ? Math.max(-1, Math.min(1, sumLR / denom)) : 0;
      }
    }

    // Phase correlation meter bar (-1 .. +1)
    const barW = Math.min(220, w - 36);
    const barX = (w - barW) * 0.5;
    const barY = h - corrBarH + 2;
    ctx.fillStyle = this.theme.rule;
    ctx.fillRect(barX, barY, barW, 6);
    const midX = barX + barW * 0.5;
    ctx.fillStyle = corr < -0.1 ? this.theme.error : corr < 0.25 ? this.theme.warn : this.theme.ok;
    const fillW = Math.abs(corr) * (barW * 0.5);
    ctx.fillRect(corr >= 0 ? midX : midX - fillW, barY, Math.max(2, fillW), 6);
    ctx.fillStyle = this.theme.muted;
    ctx.textAlign = "left";
    ctx.fillText("-1", barX - 16, barY + 3);
    ctx.textAlign = "right";
    ctx.fillText("+1", barX + barW + 18, barY + 3);
  }

  private drawEvents(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    nowFrame: number,
    sr: number,
  ): void {
    const rowH = 16;
    const hdrH = 18;
    ctx.font = "11px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = this.theme.muted;
    ctx.fillText("TIME", 10, 9);
    ctx.fillText("SOUND", 72, 9);
    ctx.fillText("NOTE", 174, 9);
    ctx.fillText("GAIN", 232, 9);
    if (w > 320) ctx.fillText("LABEL", 282, 9);

    ctx.strokeStyle = this.theme.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, hdrH);
    ctx.lineTo(w, hdrH);
    ctx.stroke();

    const safeSr = Math.max(1, sr);
    const maxRows = Math.min(64, Math.max(1, Math.floor((h - hdrH - 4) / rowH)));
    const cutoff = nowFrame + safeSr * 0.25;
    let drawn = 0;
    let hasActive = false;
    let hasInactive = false;
    const startIdx = this.lastEventAtOrBefore(cutoff);
    for (let i = startIdx; i >= this.eventsHead && drawn < maxRows; i -= 1) {
      const ev = this.events[i];
      if (ev.f > cutoff) continue;
      const active = nowFrame >= ev.f && nowFrame <= ev.f + (ev.d > 2400 ? ev.d : 2400) ? 1 : 0;
      this.eventRowIdx[drawn] = i;
      this.eventRowActive[drawn] = active;
      if (active) hasActive = true;
      else hasInactive = true;
      drawn += 1;
    }
    if (drawn === 0) return;

    const showLabel = w > 320;
    const invSr = 1 / safeSr;

    // Pass 1: active row highlight backgrounds.
    if (hasActive) {
      let lastBg = "";
      for (let r = 0; r < drawn; r += 1) {
        if (this.eventRowActive[r] === 0) continue;
        const bg = cachedActiveBg(this.eventColors[this.eventRowIdx[r]]);
        if (bg !== lastBg) {
          lastBg = bg;
          ctx.fillStyle = bg;
        }
        ctx.fillRect(0, hdrH + 4 + r * rowH, w, rowH);
      }
    }

    // Pass 2: left color bars grouped by alpha.
    const drawBars = (activeFlag: number, alpha: number) => {
      ctx.globalAlpha = alpha;
      let lastCol = "";
      for (let r = 0; r < drawn; r += 1) {
        if (this.eventRowActive[r] !== activeFlag) continue;
        const col = this.eventColors[this.eventRowIdx[r]];
        if (col !== lastCol) {
          lastCol = col;
          ctx.fillStyle = col;
        }
        ctx.fillRect(2, hdrH + 4 + r * rowH + rowH * 0.5 - 4, 4, 8);
      }
    };
    if (hasInactive) drawBars(0, 0.45);
    if (hasActive) drawBars(1, 1);

    // Pass 3: on-demand formatted text columns grouped by active vs inactive fillStyle.
    const drawText = (activeFlag: number, alpha: number, color: string) => {
      ctx.globalAlpha = alpha;
      ctx.fillStyle = color;
      for (let r = 0; r < drawn; r += 1) {
        if (this.eventRowActive[r] !== activeFlag) continue;
        const ev = this.events[this.eventRowIdx[r]];
        const y = hdrH + 4 + r * rowH + rowH * 0.5;
        ctx.fillText(`${(ev.f * invSr).toFixed(2)}s`, 10, y);
        ctx.fillText(ev.s ? (ev.s.length > 13 ? ev.s.slice(0, 13) : ev.s) : "—", 72, y);
        ctx.fillText(ev.n !== undefined ? midiNoteName(ev.n) : "—", 174, y);
        ctx.fillText(ev.a !== undefined ? ev.a.toFixed(2) : "—", 232, y);
        if (showLabel && ev.l) {
          ctx.fillText(ev.l.length > 22 ? ev.l.slice(0, 22) : ev.l, 282, y);
        }
      }
    };
    if (hasInactive) drawText(0, 0.65, this.theme.muted);
    if (hasActive) drawText(1, 1, this.theme.fg);
    ctx.globalAlpha = 1;
  }
}
