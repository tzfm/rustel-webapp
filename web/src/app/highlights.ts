// Always-on, generation-filtered active mini-notation highlight tracker and
// CSS color resolver. Lives in the main bundle so playback highlighting runs
// from frame 0 even before lazy tools load and even when top visuals are off.

import type { TraceEvent } from "../protocol.ts";
import type { HighlightSpan } from "./editor.ts";
import { textEdits } from "./score-text.ts";

const MAX_HL_EVENTS = 4096;
const MIN_HOLD_FRAMES = 2400; // ~50 ms at 48 kHz
const DECAY_SECS = 0.09; // smooth 90 ms fade-out tail
const EMPTY_HIGHLIGHTS: readonly HighlightSpan[] = [];

const NAMED_HEX: Record<string, number> = {
  red: 0xff6b6b,
  blue: 0x5ca8ff,
  yellow: 0xf2cc60,
  green: 0x7ee787,
  cyan: 0x56d4dd,
  magenta: 0xe879f9,
  orange: 0xffa657,
  purple: 0xc084fc,
  violet: 0xa78bfa,
  pink: 0xf472b6,
  hotpink: 0xff69b4,
  white: 0xe6edf3,
  black: 0x828c9b,
  gray: 0x9ca3af,
  grey: 0x9ca3af,
  lime: 0xa3e635,
  teal: 0x2dd4bf,
  gold: 0xfacc15,
  coral: 0xfb7185,
  aqua: 0x56d4dd,
};

const makePal = (r: number, g: number, b: number): string[] => [`rgba(${r}, ${g}, ${b}, `];
const unpackRgb = (v: number): string[] => makePal((v >> 16) & 255, (v >> 8) & 255, v & 255);
const DEFAULT_PAL = unpackRgb(0x56d4dd);
let themePal = DEFAULT_PAL;
let peakAlphaStep = 28;

export function refreshHighlightTheme(): void {
  if (typeof document === "undefined") return;
  const cs = getComputedStyle(document.documentElement);
  const raw = cs.getPropertyValue("--editor-hl").trim() || cs.getPropertyValue("--accent").trim();
  themePal = raw ? parseCssPalette(raw) : DEFAULT_PAL;
  const dt = document.documentElement.getAttribute("data-theme");
  const isLight = dt === "light" || dt === "catppuccin-latte" || dt === "solarized-light";
  peakAlphaStep = isLight ? 20 : 28;
}

const rgbCache = new Map<string, string[]>();
let probeCtx: CanvasRenderingContext2D | null | undefined;

function parseCssPalette(raw: string): string[] {
  const key = raw.trim().toLowerCase();
  if (key === "") return DEFAULT_PAL;
  const cached = rgbCache.get(key);
  if (cached !== undefined) return cached;

  const named = NAMED_HEX[key];
  let pal: string[] | undefined = named !== undefined ? unpackRgb(named) : undefined;
  if (pal === undefined && key.startsWith("#")) {
    const hex = key.slice(1);
    const n = hex.length;
    if (n === 3 || n === 4 || n === 6 || n === 8) {
      const h6 = n < 6 ? hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2] : hex.slice(0, 6);
      if (/^[0-9a-f]{6}$/.test(h6)) pal = unpackRgb(Number.parseInt(h6, 16));
    }
  }
  if (pal === undefined && key.startsWith("rgb")) {
    const m = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/.exec(key);
    if (m !== null) {
      pal = makePal(
        Math.max(0, Math.min(255, Math.round(Number(m[1])))),
        Math.max(0, Math.min(255, Math.round(Number(m[2])))),
        Math.max(0, Math.min(255, Math.round(Number(m[3])))),
      );
    }
  }
  if (pal === undefined && typeof document !== "undefined") {
    if (probeCtx === undefined) {
      try {
        const c = document.createElement("canvas");
        c.width = 1;
        c.height = 1;
        probeCtx = c.getContext("2d", { willReadFrequently: true });
      } catch {
        probeCtx = null;
      }
    }
    if (probeCtx !== null) {
      probeCtx.clearRect(0, 0, 1, 1);
      probeCtx.fillStyle = "rgba(0,0,0,0)";
      probeCtx.fillStyle = key;
      probeCtx.fillRect(0, 0, 1, 1);
      const d = probeCtx.getImageData(0, 0, 1, 1).data;
      if (d[3] > 0) pal = makePal(d[0], d[1], d[2]);
    }
  }
  const resolved = pal ?? DEFAULT_PAL;
  if (rgbCache.size < 256) rgbCache.set(key, resolved);
  return resolved;
}

/** Converts any valid CSS color (`blue`, `#f0a`, `#56d4dd`, `rgb(...)`, `hsl(...)`) to `rgba(...)`. */
export function colorWithAlpha(color: string | undefined, alpha: number): string {
  const pal = color ? parseCssPalette(color) : DEFAULT_PAL;
  return `${pal[0]}${Math.max(0, Math.min(1, alpha)).toFixed(2)})`;
}

const utf8Encoder = new TextEncoder();

/** Maps UTF-8 byte offsets from Rust transpiler/engine to UTF-16 editor indices.
 * Returns null for pure ASCII text (byte offset === UTF-16 offset, zero allocation). */
export function buildByteToUtf16(text: string): Int32Array<ArrayBuffer> | null {
  let isAscii = true;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) >= 128) {
      isAscii = false;
      break;
    }
  }
  if (isAscii) return null;
  const byteLen = utf8Encoder.encode(text).length;
  const map = new Int32Array(byteLen + 1);
  let bytePos = 0;
  for (let u16 = 0; u16 < text.length; ) {
    const cp = text.codePointAt(u16) as number;
    const u16Units = cp > 0xffff ? 2 : 1;
    const utf8Bytes = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    for (let b = 0; b < utf8Bytes && bytePos + b <= byteLen; b += 1) {
      map[bytePos + b] = u16;
    }
    bytePos += utf8Bytes;
    u16 += u16Units;
  }
  map[byteLen] = text.length;
  return map;
}

/** Converts UTF-8 byte `[from, to]` pairs into sorted UTF-16 `[from, to]` pairs. */
export function convertByteRangesToUtf16(
  text: string,
  byteRanges: readonly [number, number][] | undefined,
): [number, number][] | null {
  if (byteRanges === undefined) return null;
  const map = buildByteToUtf16(text);
  const maxByte = map === null ? text.length : map.length - 1;
  const out: [number, number][] = [];
  for (let i = 0; i < byteRanges.length; i += 1) {
    const [bFrom, bTo] = byteRanges[i];
    const cFrom = bFrom < 0 ? 0 : bFrom > maxByte ? maxByte : bFrom;
    const cTo = bTo < 0 ? 0 : bTo > maxByte ? maxByte : bTo;
    const from = map === null ? cFrom : map[cFrom];
    const to = map === null ? cTo : map[cTo];
    if (to > from) out.push([from, to]);
  }
  out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return out;
}

const PLAIN_SCAN_RE = /\/\/|\/\*|["'`]/g;

/**
 * Given source text and transpiler-verified UTF-16 `miniRanges`, returns the
 * set of opening-quote offsets for double-quoted/backtick strings that are NOT
 * mini-notation (for example `samples("...")` or `register("foo", ...)`).
 */
export function findPlainStringStarts(
  text: string,
  miniRanges: readonly [number, number][],
): Set<number> {
  const plain = new Set<number>();
  const n = text.length;
  let miniCursor = 0;
  PLAIN_SCAN_RE.lastIndex = 0;
  let m = PLAIN_SCAN_RE.exec(text);
  while (m !== null) {
    const at = m.index;
    const tok = m[0];
    if (tok === "//") {
      const nl = text.indexOf("\n", at + 2);
      if (nl < 0) break;
      PLAIN_SCAN_RE.lastIndex = nl + 1;
      m = PLAIN_SCAN_RE.exec(text);
      continue;
    }
    if (tok === "/*") {
      const end = text.indexOf("*/", at + 2);
      if (end < 0) break;
      PLAIN_SCAN_RE.lastIndex = end + 2;
      m = PLAIN_SCAN_RE.exec(text);
      continue;
    }
    const multi = tok === "`";
    let p = at + 1;
    let close = n;
    while (p < n) {
      const nextQ = text.indexOf(tok, p);
      const nextNl = multi ? -1 : text.indexOf("\n", p);
      let stop = nextQ;
      const isNl = nextNl >= 0 && (stop < 0 || nextNl < stop);
      if (isNl) stop = nextNl;
      if (stop < 0) break;
      let bs = stop - 1;
      while (bs > at && text.charCodeAt(bs) === 92) bs -= 1;
      if (((stop - 1 - bs) & 1) === 0) {
        close = isNl ? stop : stop + 1;
        break;
      }
      p = stop + 1;
    }
    PLAIN_SCAN_RE.lastIndex = close;
    if (tok !== "'") {
      while (miniCursor < miniRanges.length && miniRanges[miniCursor][1] <= at) {
        miniCursor += 1;
      }
      const hasMini =
        miniCursor < miniRanges.length &&
        miniRanges[miniCursor][0] > at &&
        miniRanges[miniCursor][1] <= close;
      if (!hasMini) plain.add(at);
    }
    m = PLAIN_SCAN_RE.exec(text);
  }
  return plain;
}

/** Converts transpiler byte ranges directly into UTF-16 opening-quote offsets for plain strings,
 * at their places in the text of `now`. */
export function findPlainStringsFromBytes(
  text: string,
  byteRanges: readonly [number, number][] | undefined,
  now = text,
): Set<number> | null {
  const ranges = convertByteRangesToUtf16(text, byteRanges);
  if (ranges === null) return null;
  let starts = findPlainStringStarts(text, ranges);
  for (const { from, to, insertLen } of textEdits(text, now)) {
    const kept = [...starts].filter((at) => at < from || at >= to);
    starts = new Set(kept.map((at) => (at < from ? at : at + insertLen - (to - from))));
  }
  return starts;
}

interface TrackedHighlight {
  f: number;
  d: number;
  g: number;
  c: string[] | null;
  /** The byte ranges in the text of the last evaluation. A mark of the score before has none. */
  locs?: readonly number[];
  /** Flat UTF-16 `[from0, to0, ...]` ranges, remapped live on user edits. */
  spans: number[];
}

interface EditDelta {
  from: number;
  to: number;
  delta: number;
}

export class HighlightTracker {
  private events: TrackedHighlight[] = [];
  private head = 0;
  private monotonic = true;
  private lastPushedFrame = 0;
  private lastNowFrame = 0;
  private lastSampleRate = 48_000;
  private earlyTraces: TraceEvent[] = [];
  private activeGen = 0;
  private evalSource = "";
  private byteMap: Int32Array<ArrayBuffer> | null = null;
  private pendingEdits: EditDelta[] = [];
  private readonly bufs: [HighlightSpan[], HighlightSpan[]] = [[], []];
  private readonly spanIdx = new Map<number, number>();
  private readonly spanStep: number[] = [];
  private flip = 0;
  private decaySecs = DECAY_SECS;

  setFadeMs(ms: number): void {
    this.decaySecs = Math.max(0.05, Math.min(3.0, ms / 1000));
  }

  /** Takes the text of a new score. `adoptGeneration` tells from which frame on it plays, and
   * the marks of the last score stay until then. The marks of another scene have no place here. */
  setGeneration(generation: number, evaluatedText: string, isSameScene = true): void {
    if (!isSameScene) {
      this.events = [];
      this.head = 0;
      this.monotonic = true;
    }
    this.activeGen = generation;
    this.evalSource = evaluatedText;
    this.byteMap = buildByteToUtf16(evaluatedText);
    this.pendingEdits.length = 0;
    for (const event of this.events) event.locs = undefined;
    if (this.earlyTraces.length > 0) {
      const buffered = this.earlyTraces;
      this.earlyTraces = [];
      this.push(buffered);
    }
  }

  /** Advances generation on live slider requery without dropping active spans or pending edit offsets. */
  adoptGeneration(generation: number, takeoverFrame: number): void {
    if (generation < this.activeGen) return;
    this.activeGen = generation;
    let write = 0;
    let mono = true;
    let prevF = 0;
    for (let i = this.head; i < this.events.length; i += 1) {
      const ev = this.events[i];
      if (ev.g >= generation || ev.f < takeoverFrame) {
        if (ev.g < generation) ev.g = generation;
        if (write > 0 && ev.f < prevF) mono = false;
        prevF = ev.f;
        this.events[write] = ev;
        write += 1;
      }
    }
    this.events.length = write;
    this.head = 0;
    this.monotonic = mono;
    this.lastPushedFrame = prevF;
    if (this.earlyTraces.length > 0) {
      const buffered = this.earlyTraces;
      this.earlyTraces = [];
      this.push(buffered);
    }
  }

  clear(): void {
    this.events.length = 0;
    this.head = 0;
    this.monotonic = true;
    this.lastPushedFrame = 0;
    this.lastNowFrame = 0;
    this.earlyTraces.length = 0;
    this.pendingEdits.length = 0;
  }

  /** Shifts active highlight ranges when the user edits the score while playing. */
  onEdit(from: number, to: number, insertLen: number): void {
    const delta = insertLen - (to - from);
    if (delta === 0 && from === to) return;
    this.pendingEdits.push({ from, to, delta });
    for (let i = this.head; i < this.events.length; i += 1) {
      const { g, spans } = this.events[i];
      // The marks of the last score followed each edit already.
      if (g < this.activeGen) continue;
      for (let j = 0; j + 1 < spans.length; j += 2) {
        const s0 = spans[j];
        const s1 = spans[j + 1];
        if (s1 <= from) continue;
        if (s0 >= to) {
          spans[j] = s0 + delta;
          spans[j + 1] = s1 + delta;
        } else {
          // Edit overlapped this token: invalidate span cleanly instead of drifting.
          spans[j] = 0;
          spans[j + 1] = 0;
        }
      }
    }
  }

  /** Puts the marks where `text` has them. A note that was broken and mended has its mark again. */
  rebind(text: string): void {
    this.pendingEdits = textEdits(this.evalSource, text).map(({ from, to, insertLen }) => ({
      from,
      to,
      delta: insertLen - (to - from),
    }));
    for (const event of this.events) {
      if (event.locs !== undefined) event.spans = this.spansOf(event.locs);
    }
  }

  /** Byte ranges of the evaluated text as ranges of the text of now, without the broken ones. */
  private spansOf(locs: readonly number[]): number[] {
    const map = this.byteMap;
    const maxByte = map === null ? this.evalSource.length : map.length - 1;
    const edits = this.pendingEdits;
    const spans: number[] = [];
    for (let j = 0; j + 1 < locs.length; j += 2) {
      const bFrom = locs[j];
      const bTo = locs[j + 1];
      const cFrom = bFrom < 0 ? 0 : bFrom > maxByte ? maxByte : bFrom;
      const cTo = bTo < 0 ? 0 : bTo > maxByte ? maxByte : bTo;
      let u0 = map === null ? cFrom : map[cFrom];
      let u1 = map === null ? cTo : map[cTo];
      let valid = u1 > u0;
      for (let e = 0; e < edits.length && valid; e += 1) {
        const ed = edits[e];
        if (u1 <= ed.from) continue;
        if (u0 >= ed.to) {
          u0 += ed.delta;
          u1 += ed.delta;
        } else {
          valid = false;
        }
      }
      if (valid && u1 > u0) spans.push(u0, u1);
    }
    return spans;
  }

  private pruneExpired(nowFrame: number, decayFrames: number): void {
    let write = 0;
    let mono = true;
    let prevF = 0;
    for (let i = this.head; i < this.events.length; i += 1) {
      const ev = this.events[i];
      const holdEnd = ev.f + (ev.d > MIN_HOLD_FRAMES ? ev.d : MIN_HOLD_FRAMES);
      if (ev.g < this.activeGen || holdEnd + decayFrames < nowFrame) continue;
      if (write > 0 && ev.f < prevF) mono = false;
      prevF = ev.f;
      if (write !== i) this.events[write] = ev;
      write += 1;
    }
    this.events.length = write;
    this.head = 0;
    this.monotonic = mono;
    this.lastPushedFrame = prevF;
  }

  push(batch: readonly TraceEvent[]): void {
    for (let i = 0; i < batch.length; i += 1) {
      const ev = batch[i];
      if (ev.g < this.activeGen) continue;
      if (ev.g > this.activeGen) {
        // Trace arrived ahead of the async `done` reply for the new generation; hold until setGeneration.
        this.earlyTraces.push(ev);
        if (this.earlyTraces.length > MAX_HL_EVENTS) {
          this.earlyTraces.splice(0, this.earlyTraces.length - MAX_HL_EVENTS);
        }
        continue;
      }
      const locs = ev.x;
      if (locs === undefined || locs.length < 2) continue;
      const spans = this.spansOf(locs);
      if (spans.length === 0) continue;
      if (this.events.length > this.head && ev.f < this.lastPushedFrame) {
        this.monotonic = false;
      }
      this.lastPushedFrame = ev.f;
      this.events.push({
        f: ev.f,
        d: ev.d,
        g: ev.g,
        c: ev.c ? parseCssPalette(ev.c) : null,
        locs,
        spans,
      });
    }
    if (this.events.length - this.head > MAX_HL_EVENTS) {
      if (this.lastNowFrame > 0) {
        const decayFrames = Math.max(1, Math.round(this.lastSampleRate * this.decaySecs));
        this.pruneExpired(this.lastNowFrame, decayFrames);
      } else if (this.head > 0) {
        this.events.splice(0, this.head);
        this.head = 0;
      }
      if (this.events.length > MAX_HL_EVENTS) {
        // Compact evenly across the window instead of chopping the front so dense
        // 2s-ahead scores never evict imminent playhead highlights before nowFrame.
        const len = this.events.length;
        const keepEvery = Math.ceil(len / (MAX_HL_EVENTS * 0.75));
        let write = 0;
        let mono = true;
        let prevF = 0;
        for (let i = 0; i < len; i += keepEvery) {
          const ev = this.events[i];
          if (write > 0 && ev.f < prevF) mono = false;
          prevF = ev.f;
          this.events[write] = ev;
          write += 1;
        }
        this.events.length = write;
        this.head = 0;
        this.monotonic = mono;
        this.lastPushedFrame = prevF;
      }
    }
  }

  /** Computes active + smoothly decaying highlight spans at `nowFrame` with O(active) monotonic fast path. */
  active(nowFrame: number, sampleRate: number): readonly HighlightSpan[] {
    this.lastNowFrame = nowFrame;
    this.lastSampleRate = sampleRate;
    const events = this.events;
    const len = events.length;
    if (this.head >= len) return EMPTY_HIGHLIGHTS;
    const decayFrames = Math.max(1, Math.round(sampleRate * this.decaySecs));
    const invDecay = 1 / decayFrames;

    this.flip ^= 1;
    const out = this.bufs[this.flip];
    const seen = this.spanIdx;
    const steps = this.spanStep;
    seen.clear();
    let outLen = 0;
    const baseStep = peakAlphaStep;

    const emit = (ev: (typeof events)[number], holdEnd: number): void => {
      let step = baseStep;
      if (nowFrame > holdEnd) {
        const t = 1 - (nowFrame - holdEnd) * invDecay;
        if (t <= 0.04) return;
        step = Math.round(baseStep * t);
      }
      const pal = ev.c ?? themePal;
      let color = pal[step + 1];
      if (color === undefined) {
        color = `${pal[0]}${(step / 100).toFixed(2)})`;
        pal[step + 1] = color;
      }
      const spans = ev.spans;
      for (let j = 0; j + 1 < spans.length; j += 2) {
        const from = spans[j];
        const to = spans[j + 1];
        if (to <= from) continue;
        const key = from * 1_048_576 + to;
        const prevIdx = seen.get(key);
        if (prevIdx !== undefined) {
          if (step > steps[prevIdx]) {
            steps[prevIdx] = step;
            out[prevIdx].color = color;
          }
          continue;
        }
        seen.set(key, outLen);
        steps[outLen] = step;
        const slot = out[outLen];
        if (slot !== undefined) {
          slot.from = from;
          slot.to = to;
          slot.color = color;
        } else {
          out.push({ from, to, color });
        }
        outLen += 1;
      }
    };

    if (this.monotonic) {
      let head = this.head;
      while (head < len) {
        const ev = events[head];
        const holdEnd = ev.f + (ev.d > MIN_HOLD_FRAMES ? ev.d : MIN_HOLD_FRAMES);
        if (ev.g < this.activeGen || holdEnd + decayFrames < nowFrame) {
          head += 1;
        } else {
          break;
        }
      }
      this.head = head;
      for (let i = head; i < len; i += 1) {
        const ev = events[i];
        if (ev.f > nowFrame) break;
        const holdEnd = ev.f + (ev.d > MIN_HOLD_FRAMES ? ev.d : MIN_HOLD_FRAMES);
        if (ev.g < this.activeGen || holdEnd + decayFrames < nowFrame) continue;
        emit(ev, holdEnd);
      }
      if (this.head >= 256 || (this.head >= 64 && this.head >= len >> 1)) {
        events.splice(0, this.head);
        this.head = 0;
      }
    } else {
      let write = 0;
      let mono = true;
      let prevF = 0;
      for (let i = this.head; i < len; i += 1) {
        const ev = events[i];
        const holdEnd = ev.f + (ev.d > MIN_HOLD_FRAMES ? ev.d : MIN_HOLD_FRAMES);
        if (ev.g < this.activeGen || holdEnd + decayFrames < nowFrame) continue;
        if (write > 0 && ev.f < prevF) mono = false;
        prevF = ev.f;
        if (write !== i) events[write] = ev;
        write += 1;
        if (nowFrame < ev.f) continue;
        emit(ev, holdEnd);
      }
      events.length = write;
      this.head = 0;
      this.monotonic = mono;
      this.lastPushedFrame = prevF;
    }

    out.length = outLen;
    return outLen === 0 ? EMPTY_HIGHLIGHTS : out;
  }
}
