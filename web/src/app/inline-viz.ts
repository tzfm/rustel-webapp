// Inline code-editor visual widget renderer for Strudel `_scope`, `_tscope`,
// `_pianoroll`, `_punchcard`, `_spectrum`, `_spiral`, `_pitchwheel`, `_wordfall`.
//
// Zero first-load bytes (lazy loaded alongside studio-tools) and zero inline styles:
// paints directly into the editor's HiDPI overlay canvas right beside each widget call
// (expanding into consecutive blank lines below when present) so <textarea> carets and
// selections stay 100% pixel-aligned.

import type { TraceEvent, WidgetInfo } from "../protocol.ts";
import type { EditorBlockWidget, OverlayMetrics } from "./editor.ts";
import { buildByteToUtf16, colorWithAlpha } from "./highlights.ts";
import { hasVisualSlot } from "./visuals.ts";

export type InlineVizKind =
  | "scope"
  | "tscope"
  | "spectrum"
  | "pianoroll"
  | "punchcard"
  | "spiral"
  | "pitchwheel"
  | "wordfall";

export interface InlineWidgetEntry {
  id: string;
  kind: InlineVizKind;
  slot: number | null;
  line: number;
  startOffset: number;
  endOffset: number;
  accent?: string;
  scale: number;
  fit: boolean;
  pos: number;
  align: boolean;
  trigger: number;
  log: boolean;
  thickness: number;
  tagLabel: string;
  lineTagLabel: string;
}

const VISUAL_KIND_MAP: Record<string, InlineVizKind> = {
  scope: "scope",
  tscope: "tscope",
  spectrum: "spectrum",
  pianoroll: "pianoroll",
  punchcard: "punchcard",
  spiral: "spiral",
  pitchwheel: "pitchwheel",
  wordfall: "wordfall",
};

/** Classifies a transpiler widget_type matching Rustel Studio (`ui_events.rs:671-686`):
 * `_`-prefixed painters are inline under their code line; bare painters and `all:*`
 * paint full-canvas behind the editor. Plain `punchcard`/`wordfall` see the whole stack. */
function classifyVisualWidget(
  widgetType: string,
): { kind: InlineVizKind; inline: boolean; wholeStack: boolean } | null {
  if (widgetType.startsWith("all:")) {
    const kind = VISUAL_KIND_MAP[widgetType.slice(4)];
    return kind ? { kind, inline: false, wholeStack: true } : null;
  }
  if (widgetType.startsWith("_")) {
    const kind = VISUAL_KIND_MAP[widgetType.slice(1)];
    return kind ? { kind, inline: true, wholeStack: false } : null;
  }
  const kind = VISUAL_KIND_MAP[widgetType];
  if (!kind) return null;
  return {
    kind,
    inline: false,
    wholeStack: kind === "punchcard" || kind === "wordfall",
  };
}

const AUDIO_KINDS = new Set<InlineVizKind>(["scope", "tscope", "spectrum"]);
const SPEC_BINS = 24;
const SPEC_N = 64;
const SPEC_COEFF = new Float32Array(SPEC_BINS);
for (let b = 0; b < SPEC_BINS; b += 1) {
  const freq = 1 + b * 1.25;
  SPEC_COEFF[b] = 2 * Math.cos((2 * Math.PI * freq) / SPEC_N);
}
const PC_COS = new Float32Array(12);
const PC_SIN = new Float32Array(12);
for (let pc = 0; pc < 12; pc += 1) {
  const angle = (pc / 12) * Math.PI * 2 - Math.PI / 2;
  PC_COS[pc] = Math.cos(angle);
  PC_SIN[pc] = Math.sin(angle);
}
const PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MIDI_NOTE_NAMES: readonly string[] = Array.from(
  { length: 128 },
  (_, m) => `${PITCH_NAMES[m % 12]}${Math.floor(m / 12) - 1}`,
);

function pushBucket3(
  buckets: Map<string, number[]>,
  key: string,
  a: number,
  b: number,
  c: number,
): void {
  let buf = buckets.get(key);
  if (buf === undefined) {
    if (buckets.size >= 32) buckets.clear();
    buf = [];
    buckets.set(key, buf);
  }
  buf.push(a, b, c);
}

function isBlankLine(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 32) return false;
  }
  return true;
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

const SOLID_COLOR_CACHE = new Map<string, string>();
const RGB_TUPLE_CACHE = new Map<string, readonly [number, number, number]>();

function parseRgbTuple(css: string): readonly [number, number, number] {
  const cached = RGB_TUPLE_CACHE.get(css);
  if (cached !== undefined) return cached;
  const rgba = colorWithAlpha(css, 1);
  // colorWithAlpha always returns `rgba(r, g, b, 1.00)`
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
  const tuple: readonly [number, number, number] = [r, g, b];
  if (RGB_TUPLE_CACHE.size < 256) RGB_TUPLE_CACHE.set(css, tuple);
  return tuple;
}

interface WaterfallSurface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  strip: ImageData | null;
  cursor: number;
}

interface InlineTheme {
  surface: string;
  rule: string;
  fg: string;
  muted: string;
  accent: string;
  ok: string;
  warn: string;
  error: string;
  rgbWarn: readonly [number, number, number];
  rgbError: readonly [number, number, number];
  isLight: boolean;
  palette: readonly string[];
}

function readInlineTheme(): InlineTheme {
  if (typeof document === "undefined") {
    return {
      surface: "#181b22",
      rule: "#303640",
      fg: "#e2e7ef",
      muted: "#5b6371",
      accent: "#55d6e8",
      ok: "#70d98b",
      warn: "#ffca28",
      error: "#ff6b6b",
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
    surface: v("--surface", isLight ? "#ffffff" : "#181b22"),
    rule: v("--rule", isLight ? "#d0d7de" : "#303640"),
    fg: v("--fg", isLight ? "#1f2328" : "#e2e7ef"),
    muted: v("--muted", isLight ? "#656d76" : "#5b6371"),
    accent,
    ok,
    warn,
    error,
    rgbWarn: parseRgbTuple(warn),
    rgbError: parseRgbTuple(error),
    isLight,
    palette: isLight ? PALETTE_LIGHT : [accent, tokFn, ok, tokNum, tokKw, error, warn, tokStr],
  };
}

const SCOPE_FIT_MOST = 12.0;
const SCOPE_FIT_HEADROOM = 0.78;
const SCOPE_FIT_FLOOR = 0.002;
const SCOPE_LOG_FLOOR_DB = -60.0;

interface ParsedWidgetOpts {
  accent?: string;
  scale: number;
  fit: boolean;
  pos: number;
  align: boolean;
  trigger: number;
  log: boolean;
  thickness: number;
}

function parseNum(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseBool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return undefined;
}

function parseWidgetOptions(raw: unknown): ParsedWidgetOpts {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      obj = null;
    }
  } else if (raw !== null && typeof raw === "object") {
    obj = raw as Record<string, unknown>;
  }
  const c = obj?.color ?? obj?.active ?? obj?.stroke;
  const accent = typeof c === "string" && c.trim().length > 0 ? c.trim() : undefined;
  const rawScale = parseNum(obj?.scale);
  const fitOpt = parseBool(obj?.fit);
  const alignOpt = parseBool(obj?.align);
  const logOpt = parseBool(obj?.log) ?? parseBool(obj?.db);
  const posRaw = parseNum(obj?.pos);
  const trigRaw = parseNum(obj?.trigger);
  const thickRaw = parseNum(obj?.thickness);
  return {
    accent,
    scale: Math.max(0.01, Math.min(8.0, rawScale ?? 1.0)),
    fit: fitOpt ?? rawScale === undefined,
    pos: Math.max(0.0, Math.min(1.0, posRaw ?? 0.5)),
    align: alignOpt ?? true,
    trigger: Math.max(-1.0, Math.min(1.0, trigRaw ?? 0.0)),
    log: logOpt ?? false,
    thickness: Math.max(0.6, Math.min(6.0, thickRaw ?? 2.0)),
  };
}

function lineOfOffset(text: string, offset: number): number {
  let ln = 0;
  const lim = Math.min(offset, text.length);
  for (let i = 0; i < lim; i += 1) {
    if (text.charCodeAt(i) === 10) ln += 1;
  }
  return ln;
}

export class InlineVizManager {
  private widgets: InlineWidgetEntry[] = [];
  private stageWidgets: InlineWidgetEntry[] = [];
  private events: TraceEvent[] = [];
  private colorCount = 0;
  private nowFrame = 0;
  private sampleRate = 48_000;
  private cps = 0.5;
  private masterTap: Float32Array | undefined;
  private slotTaps: Record<number, Float32Array> | undefined;
  private maskLo = 0;
  private maskHi = 0;
  private needsTap = false;
  private lineRightReserve:
    | ((line: number, lineForOffset: (off: number) => number) => number)
    | null = null;
  private readonly filteredScratch: TraceEvent[] = [];
  private readonly occupiedLines = new Set<number>();
  private readonly idleBuckets = new Map<string, number[]>();
  private readonly activeBuckets = new Map<string, number[]>();
  private readonly canvasContexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  private canvasSizes = new WeakMap<HTMLCanvasElement, { w: number; h: number }>();
  private readonly canvasRo: ResizeObserver | null =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver((entries) => {
          for (let i = 0; i < entries.length; i += 1) {
            const entry = entries[i];
            const cv = entry.target as HTMLCanvasElement;
            const cr = entry.contentRect;
            const prev = this.canvasSizes.get(cv);
            const w = Math.round(cr.width);
            const h = Math.round(cr.height);
            if (prev !== undefined) {
              prev.w = w;
              prev.h = h;
            } else {
              this.canvasSizes.set(cv, { w, h });
            }
          }
        })
      : null;
  private readonly scopeEnv = new Map<string, number>();
  private readonly waterfallCache = new Map<string, WaterfallSurface>();
  private theme: InlineTheme = readInlineTheme();
  private spectrumStyle: "spectrogram" | "bars" = "spectrogram";
  private scopeSamples: 512 | 1024 | 2048 = 1024;

  destroy(): void {
    this.canvasRo?.disconnect();
    this.canvasSizes = new WeakMap();
    this.clear();
  }

  refreshTheme(): void {
    this.theme = readInlineTheme();
    this.waterfallCache.clear();
  }

  setSpectrumStyle(style: "spectrogram" | "bars"): void {
    if (this.spectrumStyle === style) return;
    this.spectrumStyle = style;
    this.waterfallCache.clear();
  }

  setScopeSamples(n: 512 | 1024 | 2048): void {
    this.scopeSamples = n;
  }

  setLineRightReserve(
    fn: ((line: number, lineForOffset: (off: number) => number) => number) | null,
  ): void {
    this.lineRightReserve = fn;
  }

  setWidgets(rawWidgets: readonly WidgetInfo[], sourceText: string): void {
    const map = buildByteToUtf16(sourceText);
    const maxByte = map === null ? sourceText.length : map.length - 1;
    const nextInline: InlineWidgetEntry[] = [];
    const nextStage: InlineWidgetEntry[] = [];
    let lo = 0;
    let hi = 0;
    let tap = false;

    for (let i = 0; i < rawWidgets.length; i += 1) {
      const w = rawWidgets[i];
      const info = classifyVisualWidget(w.widget_type);
      if (info === null) continue;
      const { kind, inline, wholeStack } = info;
      const bFrom = Math.max(0, Math.min(w.call_from || w.from, maxByte));
      const bTo = Math.max(0, Math.min(w.call_to || w.to, maxByte));
      const startOffset = map === null ? bFrom : map[bFrom];
      const endOffset = map === null ? bTo : map[bTo];
      const line = lineOfOffset(sourceText, Math.max(0, endOffset - 1));
      const slot =
        !wholeStack &&
        typeof w.visual_slot === "number" &&
        w.visual_slot >= 0 &&
        w.visual_slot <= 62
          ? w.visual_slot
          : null;
      if (AUDIO_KINDS.has(kind)) {
        tap = true;
        if (slot !== null) {
          if (slot < 32) lo |= 1 << slot;
          else hi |= 1 << (slot - 32);
        }
      }
      const opts = parseWidgetOptions(w.options);
      const prefix = inline ? "_" : "";
      const entry: InlineWidgetEntry = {
        id: w.id,
        kind,
        slot,
        line,
        startOffset,
        endOffset,
        accent: opts.accent,
        scale: opts.scale,
        fit: opts.fit,
        pos: opts.pos,
        align: opts.align,
        trigger: opts.trigger,
        log: opts.log,
        thickness: opts.thickness,
        tagLabel: `${prefix}${kind}`,
        lineTagLabel: `L${line + 1} · ${prefix}${kind}`,
      };
      if (inline) nextInline.push(entry);
      else nextStage.push(entry);
    }

    const alive = new Set<string>();
    for (let i = 0; i < nextInline.length; i += 1) alive.add(nextInline[i].id);
    for (let i = 0; i < nextStage.length; i += 1) alive.add(nextStage[i].id);
    for (const id of this.scopeEnv.keys()) {
      if (!alive.has(id)) this.scopeEnv.delete(id);
    }
    for (const id of this.waterfallCache.keys()) {
      if (!alive.has(id)) this.waterfallCache.delete(id);
    }
    this.canvasRo?.disconnect();
    this.canvasSizes = new WeakMap();
    this.widgets = nextInline;
    this.stageWidgets = nextStage;
    this.occupiedLines.clear();
    for (let i = 0; i < nextInline.length; i += 1) this.occupiedLines.add(nextInline[i].line);
    this.maskLo = lo >>> 0;
    this.maskHi = hi >>> 0;
    this.needsTap = tap;
  }

  hasWidgets(): boolean {
    return this.widgets.length > 0;
  }

  hasStageWidgets(): boolean {
    return this.stageWidgets.length > 0;
  }

  getWidgets(): readonly InlineWidgetEntry[] {
    return this.widgets;
  }

  getStageWidgets(): readonly InlineWidgetEntry[] {
    return this.stageWidgets;
  }

  /** Returns Strudel-style under-line block widget descriptors for `editor.setBlockWidgets()` (inline `_` painters only). */
  getBlockWidgets(): EditorBlockWidget[] {
    return this.widgets.map((w) => ({ id: w.id, line: w.line, kind: w.kind }));
  }

  private remapList(
    list: InlineWidgetEntry[],
    from: number,
    to: number,
    insertLen: number,
    newText: string,
    isInline: boolean,
  ): { kept: InlineWidgetEntry[]; changed: boolean } {
    const delta = insertLen - (to - from);
    let changed = false;
    const kept: InlineWidgetEntry[] = [];
    const prefix = isInline ? "_" : "";
    for (let i = 0; i < list.length; i += 1) {
      const w = list[i];
      const overlaps = to > w.startOffset && from < w.endOffset;
      if (to <= w.startOffset) {
        w.startOffset = Math.max(0, w.startOffset + delta);
        w.endOffset = Math.max(w.startOffset, w.endOffset + delta);
      } else if (from < w.endOffset) {
        if (from < w.startOffset) w.startOffset = Math.max(0, from);
        w.endOffset = Math.max(w.startOffset, w.endOffset + delta);
      }
      const lineStart = newText.lastIndexOf("\n", Math.max(0, w.endOffset - 1)) + 1;
      const lineEndIdx = newText.indexOf("\n", Math.max(0, w.endOffset - 1));
      const lineText = newText.slice(lineStart, lineEndIdx < 0 ? newText.length : lineEndIdx);
      const callSlice = newText.slice(w.startOffset, w.endOffset);
      const commented = /^\s*\/\//.test(lineText);
      const intact =
        !commented &&
        w.endOffset > w.startOffset &&
        (!overlaps ||
          /\.?\s*_?(?:scope|tscope|spectrum|pianoroll|punchcard|spiral|pitchwheel|wordfall)\s*\([^)]*\)\s*$/.test(
            callSlice,
          ) ||
          /all\s*\(\s*(?:scope|tscope|spectrum|pianoroll|punchcard|spiral|pitchwheel|wordfall)/.test(
            callSlice,
          ));
      if (!intact) {
        this.scopeEnv.delete(w.id);
        this.waterfallCache.delete(w.id);
        changed = true;
        continue;
      }
      const nextLine = lineOfOffset(newText, Math.max(0, w.endOffset - 1));
      if (nextLine !== w.line) {
        w.line = nextLine;
        w.lineTagLabel = `L${nextLine + 1} · ${prefix}${w.kind}`;
        changed = true;
      }
      kept.push(w);
    }
    return { kept, changed };
  }

  /** Remaps widget line numbers live on edits and removes widgets whose call was edited away or commented out. */
  onEdit(from: number, to: number, insertLen: number, newText: string): boolean {
    if (this.widgets.length === 0 && this.stageWidgets.length === 0) return false;
    let changed = false;
    if (this.widgets.length > 0) {
      const res = this.remapList(this.widgets, from, to, insertLen, newText, true);
      if (res.kept.length !== this.widgets.length) this.widgets = res.kept;
      if (res.changed) changed = true;
      this.occupiedLines.clear();
      for (let i = 0; i < this.widgets.length; i += 1) this.occupiedLines.add(this.widgets[i].line);
    }
    if (this.stageWidgets.length > 0) {
      const res = this.remapList(this.stageWidgets, from, to, insertLen, newText, false);
      if (res.kept.length !== this.stageWidgets.length) this.stageWidgets = res.kept;
      if (res.changed) changed = true;
    }
    return changed;
  }

  audioMask(): { maskLo: number; maskHi: number; needsTap: boolean } {
    return { maskLo: this.maskLo, maskHi: this.maskHi, needsTap: this.needsTap };
  }

  setCps(cps: number): void {
    if (Number.isFinite(cps) && cps > 0) this.cps = cps;
  }

  pushTraces(batch: readonly TraceEvent[]): void {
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
      if (ev.c && ev.c.length > 0) this.colorCount += 1;
      this.events.push(ev);
    }
    if (this.events.length > 4096 && this.nowFrame > 0) {
      const keepFrom = this.nowFrame - this.sampleRate * 3.5;
      let drop = 0;
      while (drop < this.events.length && this.events[drop].f + this.events[drop].d < keepFrom) {
        const dropped = this.events[drop];
        if (dropped.c && dropped.c.length > 0) this.colorCount -= 1;
        drop += 1;
      }
      if (drop > 0) this.events.splice(0, drop);
    }
    if (this.events.length > 4096) {
      let write = 0;
      let nextColors = 0;
      const len = this.events.length;
      const keepEvery = Math.ceil(len / 3072);
      for (let i = 0; i < len; i += keepEvery) {
        const ev = this.events[i];
        if (ev.c && ev.c.length > 0) nextColors += 1;
        this.events[write++] = ev;
      }
      this.events.length = write;
      this.colorCount = nextColors;
    }
  }

  updateFrame(
    nowFrame: number,
    sampleRate: number,
    masterTap?: Float32Array,
    slotTaps?: Record<number, Float32Array>,
  ): void {
    this.nowFrame = nowFrame;
    this.sampleRate = sampleRate;
    this.masterTap = masterTap;
    this.slotTaps = slotTaps;
    const keepFrom = nowFrame - sampleRate * 3.5;
    let drop = 0;
    while (drop < this.events.length && this.events[drop].f + this.events[drop].d < keepFrom) {
      const dropped = this.events[drop];
      if (dropped.c && dropped.c.length > 0) this.colorCount -= 1;
      drop += 1;
    }
    if (drop > 0) this.events.splice(0, drop);
  }

  clear(): void {
    this.events.length = 0;
    this.colorCount = 0;
    this.masterTap = undefined;
    this.slotTaps = undefined;
    this.scopeEnv.clear();
    this.waterfallCache.clear();
  }

  private eventsForSlot(slot: number | null): readonly TraceEvent[] {
    if (slot === null) return this.events;
    const out = this.filteredScratch;
    out.length = 0;
    for (let i = 0; i < this.events.length; i += 1) {
      if (hasVisualSlot(this.events[i], slot)) out.push(this.events[i]);
    }
    // Fall back to all events when a slot had no directly tagged events (e.g. `all(...)._scope()`).
    return out.length > 0 ? out : this.events;
  }

  private tapForSlot(slot: number | null): Float32Array | undefined {
    if (slot !== null && this.slotTaps !== undefined) {
      const dedicated = this.slotTaps[slot];
      if (dedicated !== undefined) {
        for (let i = 0; i < dedicated.length; i += 4) {
          if (Math.abs(dedicated[i]) > 1e-5) return dedicated;
        }
      }
    }
    return this.masterTap;
  }

  private normalizeColor(raw: string | undefined, fallback: string): string {
    if (!raw || raw.length === 0) return fallback;
    let out = SOLID_COLOR_CACHE.get(raw);
    if (out === undefined) {
      out = colorWithAlpha(raw, 1);
      if (SOLID_COLOR_CACHE.size < 256) SOLID_COLOR_CACHE.set(raw, out);
    }
    return out;
  }

  private accentFor(entry: InlineWidgetEntry, evs: readonly TraceEvent[]): string {
    const idx = entry.slot ?? 0;
    const pal = this.theme.palette;
    const fallback = pal[idx % pal.length];
    if (entry.accent) return this.normalizeColor(entry.accent, fallback);
    for (let i = evs.length - 1; i >= 0; i -= 1) {
      const c = evs[i].c;
      if (c && c.length > 0) return this.normalizeColor(c, fallback);
    }
    return fallback;
  }

  /** Editor overlay painter callback: draws live Strudel-style frameless under-line visuals
   * directly into each DOM-embedded `.ed-viz-canvas` so scrolling stays 100% locked with the code. */
  paintEditorOverlay = (m: OverlayMetrics): void => {
    if (this.widgets.length === 0) return;
    const { ctx, width, height, gutterW, ox, oy, padX, padY, charW, lineH, lineCount } = m;
    const occupiedLines = this.occupiedLines;

    for (let i = 0; i < this.widgets.length; i += 1) {
      const w = this.widgets[i];
      if (w.line < 0 || w.line >= lineCount) continue;
      if (m.blockCanvas !== undefined) {
        const cv = m.blockCanvas(w.id);
        if (cv === null) continue;
        let sz = this.canvasSizes.get(cv);
        if (sz === undefined) {
          sz = { w: cv.clientWidth, h: cv.clientHeight };
          this.canvasSizes.set(cv, sz);
          this.canvasRo?.observe(cv);
        } else if (sz.w < 32 || sz.h < 16) {
          sz.w = cv.clientWidth;
          sz.h = cv.clientHeight;
        }
        const cw = sz.w;
        const ch = sz.h;
        if (cw < 32 || ch < 16) continue;
        let c2d = this.canvasContexts.get(cv);
        if (c2d === undefined) {
          const got = cv.getContext("2d");
          if (got === null) continue;
          this.canvasContexts.set(cv, got);
          c2d = got;
        }
        const rawDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
        const dpr = Math.min(rawDpr, cw * ch > 500_000 ? 1.5 : 2);
        const pw = Math.round(cw * dpr);
        const ph = Math.round(ch * dpr);
        if (cv.width !== pw || cv.height !== ph) {
          cv.width = pw;
          cv.height = ph;
        }
        c2d.setTransform(dpr, 0, 0, dpr, 0, 0);
        c2d.clearRect(0, 0, cw, ch);
        this.drawWidgetContent(c2d, w, 0, 0, cw, ch);
        continue;
      }
      if (m.blockRect !== undefined) {
        const rect = m.blockRect(w.id);
        if (rect !== null && rect.w >= 64 && rect.h >= 24) {
          this.drawWidgetContent(ctx, w, rect.x, rect.y, rect.w, rect.h);
        }
        continue;
      }
      // Fallback layout for mock metrics in unit tests without DOM block slots
      let spanLines = 1;
      while (
        spanLines < 3 &&
        w.line + spanLines < lineCount &&
        !occupiedLines.has(w.line + spanLines) &&
        isBlankLine(m.lineText(w.line + spanLines))
      ) {
        spanLines += 1;
      }

      const boxY = oy + padY + w.line * lineH + 1;
      const boxH = Math.max(16, spanLines * lineH - 2);
      if (boxY + boxH < 0 || boxY > height) continue;

      const text = m.lineText(w.line);
      const endCol = m.visualCol(w.line, text.length);
      const reserve = this.lineRightReserve?.(w.line, m.lineForOffset) ?? 0;
      const textRight = ox + padX + endCol * charW + reserve;
      const preferredW = spanLines > 1 ? 240 : 176;
      let boxX = Math.max(gutterW + 6, textRight + 14);
      let boxW = Math.min(preferredW, width - boxX - 10);
      if (boxW < 92) {
        boxW = Math.min(138, Math.max(76, width - gutterW - 18));
        boxX = Math.max(gutterW + 6, width - boxW - 10);
      }
      if (boxW < 64) continue;

      this.drawWidgetCard(ctx, w, boxX, boxY, boxW, boxH, false);
    }
  };

  private accentForAudioSlot(entry: InlineWidgetEntry): string {
    const slot = entry.slot;
    const pal = this.theme.palette;
    const defaultCol = pal[(slot ?? 0) % pal.length];
    if (entry.accent) return this.normalizeColor(entry.accent, defaultCol);
    if (this.colorCount <= 0) return defaultCol;
    const evs = this.events;
    for (let i = evs.length - 1; i >= 0; i -= 1) {
      const ev = evs[i];
      const c = ev.c;
      if (!c || c.length === 0) continue;
      if (slot === null || hasVisualSlot(ev, slot)) return this.normalizeColor(c, defaultCol);
    }
    return defaultCol;
  }

  /** Renders all non-`_` global stage painters (e.g. `.pianoroll()`, `.scope()`, `.spiral()`)
   * at full canvas size behind the editor, matching Strudel and Rustel Studio `stage_pictures()`. */
  paintStage(canvas: HTMLCanvasElement): void {
    if (this.stageWidgets.length === 0) return;
    let sz = this.canvasSizes.get(canvas);
    if (sz === undefined) {
      sz = { w: canvas.clientWidth, h: canvas.clientHeight };
      this.canvasSizes.set(canvas, sz);
      this.canvasRo?.observe(canvas);
    } else if (sz.w < 32 || sz.h < 16) {
      sz.w = canvas.clientWidth;
      sz.h = canvas.clientHeight;
    }
    const cw = sz.w;
    const ch = sz.h;
    if (cw < 32 || ch < 16) return;
    let c2d = this.canvasContexts.get(canvas);
    if (c2d === undefined) {
      const got = canvas.getContext("2d");
      if (got === null) return;
      this.canvasContexts.set(canvas, got);
      c2d = got;
    }
    const rawDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const dpr = Math.min(rawDpr, cw * ch > 500_000 ? 1.5 : 2);
    const pw = Math.round(cw * dpr);
    const ph = Math.round(ch * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    c2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    c2d.clearRect(0, 0, cw, ch);
    for (let i = 0; i < this.stageWidgets.length; i += 1) {
      this.drawWidgetContent(c2d, this.stageWidgets[i], 0, 0, cw, ch, true);
    }
  }

  /** Renders frameless widget visuals straight on the transparent code background (Strudel.cc style). */
  private drawWidgetContent(
    ctx: CanvasRenderingContext2D,
    entry: InlineWidgetEntry,
    x: number,
    y: number,
    w: number,
    h: number,
    fullStage = false,
  ): void {
    const isAudio = AUDIO_KINDS.has(entry.kind);
    const evs = isAudio ? this.events : this.eventsForSlot(entry.slot);
    const accent = isAudio ? this.accentForAudioSlot(entry) : this.accentFor(entry, evs);
    const tap = isAudio ? this.tapForSlot(entry.slot) : undefined;

    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();

    const ix = fullStage ? x : x + 1;
    const iy = fullStage ? y : y + 2;
    const iw = Math.max(8, fullStage ? w : w - 2);
    const ih = Math.max(8, fullStage ? h : h - 4);

    switch (entry.kind) {
      case "scope":
      case "tscope":
        this.drawMiniScope(ctx, ix, iy, iw, ih, tap, accent, entry, fullStage);
        break;
      case "spectrum":
        this.drawMiniSpectrum(ctx, ix, iy, iw, ih, tap, accent, entry.id);
        break;
      case "pianoroll":
        this.drawMiniPianoroll(ctx, ix, iy, iw, ih, evs, accent, fullStage);
        break;
      case "punchcard":
        this.drawMiniPunchcard(ctx, ix, iy, iw, ih, evs, accent, fullStage);
        break;
      case "spiral":
        this.drawMiniSpiral(ctx, ix, iy, iw, ih, evs, accent, fullStage);
        break;
      case "pitchwheel":
        this.drawMiniPitchwheel(ctx, ix, iy, iw, ih, evs, accent, fullStage);
        break;
      case "wordfall":
        this.drawMiniWordfall(ctx, ix, iy, iw, ih, evs, accent, fullStage);
        break;
    }
    ctx.restore();
  }

  /** Draws a single widget card into `(x, y, w, h)` — used in the docked Visuals deck. */
  drawWidgetCard(
    ctx: CanvasRenderingContext2D,
    entry: InlineWidgetEntry,
    x: number,
    y: number,
    w: number,
    h: number,
    showLineBadge: boolean,
  ): void {
    ctx.save();
    ctx.fillStyle = this.theme.surface;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = this.theme.rule;
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

    this.drawWidgetContent(ctx, entry, x + 2, y + 1, Math.max(8, w - 4), Math.max(8, h - 2));

    // Theme-matched corner tag pill (`_scope` or `L41 · _punchcard`)
    const tag = showLineBadge ? entry.lineTagLabel : entry.tagLabel;
    ctx.font = "10px ui-monospace, monospace";
    const tagW = tag.length * 6.1 + 10;
    ctx.fillStyle = this.theme.surface;
    ctx.globalAlpha = 0.92;
    ctx.fillRect(x + w - tagW - 3, y + 3, tagW, 15);
    ctx.strokeStyle = this.theme.rule;
    ctx.strokeRect(x + w - tagW - 2.5, y + 3.5, tagW - 1, 14);
    ctx.textAlign = "right";
    ctx.textBaseline = "top";
    ctx.fillStyle = this.theme.muted;
    ctx.globalAlpha = 1;
    ctx.fillText(tag, x + w - 7, y + 6);

    ctx.restore();
  }

  private drawMiniScope(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    tap: Float32Array | undefined,
    accent: string,
    entry: InlineWidgetEntry,
    fullStage = false,
  ): void {
    const mid = y + h * entry.pos;
    if (fullStage) {
      ctx.strokeStyle = this.theme.rule;
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, mid);
      ctx.lineTo(x + w, mid);
      ctx.stroke();
    }
    if (!tap || tap.length < 4) {
      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = fullStage ? Math.max(2, entry.thickness) : 1.5;
      ctx.beginPath();
      ctx.moveTo(x, mid);
      ctx.lineTo(x + w, mid);
      ctx.stroke();
      return;
    }
    let trigger = 0;
    const targetLen = Math.min(this.scopeSamples, tap.length);
    if (entry.align) {
      // Strudel / Rustel Studio falling zero-crossing trigger across up to half the ring
      // so bass fundamentals down to ~47 Hz phase-lock cleanly while preserving full window length.
      const thresh = -entry.trigger;
      const slack = tap.length - targetLen;
      const maxSearch = Math.min(
        tap.length >> 1,
        slack > 64 ? slack : Math.min(512, tap.length >> 1),
      );
      for (let i = 1; i < maxSearch; i += 1) {
        if (tap[i - 1] > thresh && tap[i] <= thresh) {
          trigger = i;
          break;
        }
      }
    }
    const len = Math.min(targetLen, tap.length - trigger);
    if (len < 2) return;

    // Auto-fit scaling matching Rustel Studio (`fit` on by default when no explicit `scale` is given)
    // with generous headroom so peaks curve smoothly without flat-top square clipping.
    let peak = 0;
    for (let i = 0; i < len; i += 1) {
      const a = Math.abs(tap[trigger + i]);
      if (a > peak) peak = a;
    }
    let gain = entry.scale;
    if (entry.fit) {
      const prev = this.scopeEnv.get(entry.id) ?? 0;
      const env = peak > prev ? peak : prev * 0.94;
      this.scopeEnv.set(entry.id, env < SCOPE_FIT_FLOOR * 0.5 ? 0 : env);
      gain =
        peak > SCOPE_FIT_FLOOR
          ? Math.min(SCOPE_FIT_MOST, SCOPE_FIT_HEADROOM / Math.max(env, SCOPE_FIT_FLOOR))
          : 1.0;
    }

    ctx.strokeStyle = accent;
    ctx.globalAlpha = fullStage ? 0.9 : 0.96;
    ctx.lineWidth = fullStage ? Math.max(2.5, entry.thickness * 1.25) : entry.thickness;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    const scaleY = h * (fullStage ? 0.42 : 0.44);
    const scaleX = w / (len - 1);
    for (let i = 0; i < len; i += 1) {
      let s = tap[trigger + i] * gain;
      if (entry.log) {
        const mag = Math.min(1, Math.abs(s));
        if (mag > 0) {
          const frac = 1 - Math.max(0, Math.min(1, (20 * Math.log10(mag)) / SCOPE_LOG_FLOOR_DB));
          s = s < 0 ? -frac : frac;
        } else {
          s = 0;
        }
      }
      const px = x + i * scaleX;
      const py = mid - s * scaleY;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  }

  private drawMiniSpectrum(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    tap: Float32Array | undefined,
    accent: string,
    widgetId: string,
  ): void {
    if (!tap || tap.length < SPEC_N) return;
    const invN = 2 / SPEC_N;
    const startIdx = Math.max(0, tap.length - SPEC_N);

    if (this.spectrumStyle === "bars" || typeof document === "undefined") {
      const barW = w / SPEC_BINS;
      const drawW = Math.max(1, barW - 1);
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.88;
      ctx.beginPath();
      for (let b = 0; b < SPEC_BINS; b += 1) {
        const c = SPEC_COEFF[b];
        let s1 = 0;
        let s2 = 0;
        for (let i = 0; i < SPEC_N; i += 1) {
          const s0 = tap[startIdx + i] + c * s1 - s2;
          s2 = s1;
          s1 = s0;
        }
        const power = s1 * s1 + s2 * s2 - c * s1 * s2;
        const amp = Math.sqrt(power > 0 ? power : 0) * invN;
        const db = amp > 1e-5 ? 20 * Math.log10(amp) : -100;
        const norm = Math.max(0, Math.min(1, (db + 56) / 52));
        const bh = Math.max(1, norm * (h - 2));
        ctx.rect(x + b * barW + 0.5, y + h - bh, drawW, bh);
      }
      ctx.fill();
      return;
    }

    // Rolling spectrogram waterfall (time scrolling left, log-frequency low->high bottom->top).
    // Cap the offscreen backing texture (SPEC_BINS=24 -> 5px/bin at 120px tall) so full-viewport
    // .spectrum() uses ~170 KB instead of 4 MB and shifts 22x fewer pixels per frame.
    const wfW = Math.min(360, Math.max(16, Math.round(w)));
    const wfH = Math.min(120, Math.max(16, Math.round(h)));
    const stepPx = wfW < w * 0.5 ? 1 : 2;
    let surf = this.waterfallCache.get(widgetId);
    if (
      !surf ||
      surf.canvas.width !== wfW ||
      surf.canvas.height !== wfH ||
      (surf.strip !== null && surf.strip.width !== stepPx)
    ) {
      const canvas = document.createElement("canvas");
      canvas.width = wfW;
      canvas.height = wfH;
      const wCtx = canvas.getContext("2d");
      if (!wCtx) return;
      const strip =
        typeof wCtx.createImageData === "function" ? wCtx.createImageData(stepPx, wfH) : null;
      surf = { canvas, ctx: wCtx, strip, cursor: 0 };
      this.waterfallCache.set(widgetId, surf);
    }
    const { canvas: wf, ctx: wCtx, strip } = surf;
    const writeX = surf.cursor;
    const drawCols = Math.min(stepPx, wfW - writeX);
    const cellH = wfH / SPEC_BINS;
    if (strip !== null && drawCols === stepPx) {
      const data = strip.data;
      data.fill(0);
      const rgbAccent = parseRgbTuple(accent);
      const rgbWarn = this.theme.rgbWarn;
      const rgbError = this.theme.rgbError;
      for (let b = 0; b < SPEC_BINS; b += 1) {
        const c = SPEC_COEFF[b];
        let s1 = 0;
        let s2 = 0;
        for (let i = 0; i < SPEC_N; i += 1) {
          const s0 = tap[startIdx + i] + c * s1 - s2;
          s2 = s1;
          s1 = s0;
        }
        const power = s1 * s1 + s2 * s2 - c * s1 * s2;
        const amp = Math.sqrt(power > 0 ? power : 0) * invN;
        const db = amp > 1e-5 ? 20 * Math.log10(amp) : -100;
        const norm = Math.max(0, Math.min(1, (db + 58) / 52));
        if (norm < 0.05) continue;
        const rgb = norm > 0.8 ? rgbError : norm > 0.55 ? rgbWarn : rgbAccent;
        const alpha = Math.min(255, Math.round((0.14 + norm * 0.92) * 255));
        const y0 = Math.max(0, Math.floor(wfH - (b + 1) * cellH));
        const y1 = Math.min(wfH, Math.max(y0 + 1, Math.ceil(wfH - b * cellH)));
        for (let row = y0; row < y1; row += 1) {
          let off = row * stepPx * 4;
          for (let col = 0; col < stepPx; col += 1) {
            data[off] = rgb[0];
            data[off + 1] = rgb[1];
            data[off + 2] = rgb[2];
            data[off + 3] = alpha;
            off += 4;
          }
        }
      }
      wCtx.putImageData(strip, writeX, 0);
    } else {
      wCtx.clearRect(writeX, 0, drawCols, wfH);
      for (let b = 0; b < SPEC_BINS; b += 1) {
        const c = SPEC_COEFF[b];
        let s1 = 0;
        let s2 = 0;
        for (let i = 0; i < SPEC_N; i += 1) {
          const s0 = tap[startIdx + i] + c * s1 - s2;
          s2 = s1;
          s1 = s0;
        }
        const power = s1 * s1 + s2 * s2 - c * s1 * s2;
        const amp = Math.sqrt(power > 0 ? power : 0) * invN;
        const db = amp > 1e-5 ? 20 * Math.log10(amp) : -100;
        const norm = Math.max(0, Math.min(1, (db + 58) / 52));
        if (norm < 0.05) continue;
        wCtx.fillStyle = norm > 0.8 ? this.theme.error : norm > 0.55 ? this.theme.warn : accent;
        wCtx.globalAlpha = Math.min(1, 0.14 + norm * 0.92);
        const cy = wfH - (b + 1) * cellH;
        wCtx.fillRect(writeX, cy, drawCols, Math.max(1, cellH + 0.5));
      }
      wCtx.globalAlpha = 1;
    }
    surf.cursor = (writeX + drawCols) % wfW;
    const split = surf.cursor;
    const tailW = wfW - split;
    const dstTailW = (tailW / wfW) * w;
    if (tailW > 0) ctx.drawImage(wf, split, 0, tailW, wfH, x, y, dstTailW, h);
    if (split > 0) ctx.drawImage(wf, 0, 0, split, wfH, x + dstTailW, y, w - dstTailW, h);
  }

  private flushRectBuckets(
    ctx: CanvasRenderingContext2D,
    buckets: Map<string, number[]>,
    alpha: number,
    rectH: number,
  ): void {
    let alphaSet = false;
    for (const [color, buf] of buckets) {
      const len = buf.length;
      if (len === 0) continue;
      if (!alphaSet) {
        ctx.globalAlpha = alpha;
        alphaSet = true;
      }
      ctx.fillStyle = color;
      ctx.beginPath();
      for (let j = 0; j < len; j += 3) {
        ctx.rect(buf[j], buf[j + 1], buf[j + 2], rectH);
      }
      ctx.fill();
      buf.length = 0;
    }
  }

  private flushArcBuckets(
    ctx: CanvasRenderingContext2D,
    buckets: Map<string, number[]>,
    cx: number,
    cy: number,
    alpha: number,
    lineWidth: number,
  ): void {
    let styled = false;
    for (const [color, buf] of buckets) {
      const len = buf.length;
      if (len === 0) continue;
      if (!styled) {
        ctx.globalAlpha = alpha;
        ctx.lineWidth = lineWidth;
        styled = true;
      }
      ctx.strokeStyle = color;
      ctx.beginPath();
      for (let j = 0; j < len; j += 3) {
        const er = buf[j];
        const a0 = buf[j + 1];
        ctx.moveTo(cx + Math.cos(a0) * er, cy + Math.sin(a0) * er);
        ctx.arc(cx, cy, er, a0, buf[j + 2]);
      }
      ctx.stroke();
      buf.length = 0;
    }
  }

  private drawMiniPianoroll(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    evs: readonly TraceEvent[],
    accent: string,
    fullStage = false,
  ): void {
    const windowSecs = fullStage ? 4.5 : 3.0;
    const playheadX = x + w * 0.72;
    const pxPerFrame = w / (windowSecs * this.sampleRate);

    let minM = 48;
    let maxM = 84;
    for (let i = 0; i < evs.length; i += 1) {
      const n = evs[i].n;
      if (n !== undefined) {
        if (n - 3 < minM) minM = Math.floor(n - 3);
        if (n + 3 > maxM) maxM = Math.ceil(n + 3);
      }
    }
    const span = Math.max(12, maxM - minM);
    const padY = fullStage ? 18 : 0;
    const noteH = fullStage
      ? Math.max(7, Math.min(20, (h - padY * 2) / span))
      : Math.max(2.5, Math.min(6, h / 6));
    const invSpan = Math.max(0.1, h - padY * 2 - noteH) / span;
    const yBase = y + h - padY - noteH;

    if (fullStage) {
      ctx.strokeStyle = this.theme.rule;
      ctx.globalAlpha = 0.32;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let m = Math.ceil(minM / 12) * 12; m <= maxM; m += 12) {
        const gy = yBase - (m - minM) * invSpan + noteH * 0.5;
        ctx.moveTo(x, gy);
        ctx.lineTo(x + w, gy);
      }
      ctx.stroke();
    }

    ctx.strokeStyle = this.theme.fg;
    ctx.globalAlpha = fullStage ? 0.42 : 0.35;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(playheadX, y);
    ctx.lineTo(playheadX, y + h);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const xMax = x + w;
    const now = this.nowFrame;
    for (let i = 0; i < evs.length; i += 1) {
      const ev = evs[i];
      const bx = playheadX + (ev.f - now) * pxPerFrame;
      const bw = Math.max(fullStage ? 4 : 2.5, ev.d * pxPerFrame);
      if (bx + bw < x || bx > xMax) continue;
      const midi = ev.n ?? 60;
      const by = yBase - (midi - minM) * invSpan;
      const active = now >= ev.f && now <= ev.f + ev.d;
      const col = ev.c ? this.normalizeColor(ev.c, accent) : accent;
      pushBucket3(active ? this.activeBuckets : this.idleBuckets, col, bx, by, bw);
    }
    this.flushRectBuckets(ctx, this.idleBuckets, fullStage ? 0.44 : 0.55, noteH);
    this.flushRectBuckets(ctx, this.activeBuckets, 1, noteH);
  }

  private drawMiniPunchcard(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    evs: readonly TraceEvent[],
    accent: string,
    fullStage = false,
  ): void {
    const windowSecs = fullStage ? 4.5 : 3.0;
    const playheadX = x + w * 0.72;
    const pxPerFrame = w / (windowSecs * this.sampleRate);

    ctx.strokeStyle = this.theme.fg;
    ctx.globalAlpha = fullStage ? 0.42 : 0.35;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(playheadX, y);
    ctx.lineTo(playheadX, y + h);
    ctx.stroke();
    ctx.globalAlpha = 1;

    let minM = 48;
    let maxM = 84;
    let hasPitch = false;
    for (let i = 0; i < evs.length; i += 1) {
      const n = evs[i].n;
      if (n !== undefined) {
        hasPitch = true;
        if (n - 2 < minM) minM = Math.floor(n - 2);
        if (n + 2 > maxM) maxM = Math.ceil(n + 2);
      }
    }
    const span = Math.max(12, maxM - minM);
    const invSpan = 1 / span;
    const padY = fullStage ? 18 : 0;
    const barH = fullStage
      ? Math.max(8, Math.min(22, (h - padY * 2) / Math.max(6, span * 0.5)))
      : Math.max(3, Math.min(8, h * 0.28));
    const innerH = Math.max(1, h - padY * 2 - barH);
    const xMax = x + w;
    const now = this.nowFrame;
    for (let i = 0; i < evs.length; i += 1) {
      const ev = evs[i];
      const bx = playheadX + (ev.f - now) * pxPerFrame;
      const bw = Math.max(fullStage ? 5 : 3, ev.d * pxPerFrame);
      if (bx + bw < x || bx > xMax) continue;
      const normY =
        hasPitch && ev.n !== undefined
          ? 1 - (ev.n - minM) * invSpan
          : ((i * 0.6180339887) % 1) * 0.78 + 0.11;
      const by = y + padY + Math.max(0, Math.min(innerH, normY * innerH));
      const active = now >= ev.f && now <= ev.f + ev.d;
      const col = ev.c ? this.normalizeColor(ev.c, accent) : accent;
      pushBucket3(active ? this.activeBuckets : this.idleBuckets, col, bx, by, bw);
    }
    this.flushRectBuckets(ctx, this.idleBuckets, fullStage ? 0.44 : 0.55, barH);
    this.flushRectBuckets(ctx, this.activeBuckets, 1, barH);
  }

  private drawMiniSpiral(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    evs: readonly TraceEvent[],
    accent: string,
    fullStage = false,
  ): void {
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const r = Math.min(w, h) * (fullStage ? 0.44 : 0.42);
    const cycleFrames = this.sampleRate / Math.max(0.05, this.cps);
    const invCycle = 1 / cycleFrames;
    const phase = (((this.nowFrame * invCycle) % 1) + 1) % 1;
    const hand = phase * Math.PI * 2 - Math.PI / 2;

    ctx.strokeStyle = this.theme.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = this.theme.fg;
    ctx.globalAlpha = 0.55;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(hand) * r, cy + Math.sin(hand) * r);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const now = this.nowFrame;
    const tau = Math.PI * 2;
    const halfPi = Math.PI * 0.5;
    for (let i = 0; i < evs.length; i += 1) {
      const ev = evs[i];
      const age = (now - ev.f) * invCycle;
      if (age < -1 || age > 2) continue;
      const er = r * Math.max(0.25, 1 - Math.max(0, age) * 0.35);
      const a0 = ((ev.f * invCycle) % 1) * tau - halfPi;
      const a1 = a0 + Math.min(Math.PI, Math.max(0.12, ev.d * invCycle * tau));
      const active = now >= ev.f && now <= ev.f + ev.d;
      const col = ev.c ? this.normalizeColor(ev.c, accent) : accent;
      pushBucket3(active ? this.activeBuckets : this.idleBuckets, col, er, a0, a1);
    }
    this.flushArcBuckets(ctx, this.idleBuckets, cx, cy, 0.5, fullStage ? 3.5 : 1.8);
    this.flushArcBuckets(ctx, this.activeBuckets, cx, cy, 1, fullStage ? 6.0 : 2.8);
  }

  private drawMiniPitchwheel(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    evs: readonly TraceEvent[],
    accent: string,
    fullStage = false,
  ): void {
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const r = Math.min(w, h) * (fullStage ? 0.38 : 0.38);
    let mask = 0;
    for (let i = 0; i < evs.length; i += 1) {
      const ev = evs[i];
      if (ev.n === undefined) continue;
      if (this.nowFrame < ev.f || this.nowFrame > ev.f + (ev.d > 2400 ? ev.d : 2400)) continue;
      mask |= 1 << (((Math.round(ev.n) % 12) + 12) % 12);
    }
    ctx.strokeStyle = this.theme.rule;
    ctx.lineWidth = fullStage ? 1.5 : 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    const idleDot = fullStage ? 3.5 : 1.5;
    const activeDot = fullStage ? 7 : 3;
    ctx.fillStyle = this.theme.muted;
    ctx.globalAlpha = 0.45;
    ctx.beginPath();
    for (let pc = 0; pc < 12; pc += 1) {
      if ((mask & (1 << pc)) !== 0) continue;
      const px = cx + PC_COS[pc] * r;
      const py = cy + PC_SIN[pc] * r;
      ctx.moveTo(px + idleDot, py);
      ctx.arc(px, py, idleDot, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.globalAlpha = 1;

    if (fullStage) {
      ctx.font = "12px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = this.theme.muted;
      for (let pc = 0; pc < 12; pc += 1) {
        ctx.fillText(PITCH_NAMES[pc], cx + PC_COS[pc] * (r + 18), cy + PC_SIN[pc] * (r + 18));
      }
    }

    if (mask !== 0) {
      if (fullStage) {
        ctx.strokeStyle = accent;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 2;
        ctx.beginPath();
        let first = true;
        for (let pc = 0; pc < 12; pc += 1) {
          if ((mask & (1 << pc)) === 0) continue;
          const px = cx + PC_COS[pc] * r;
          const py = cy + PC_SIN[pc] * r;
          if (first) {
            ctx.moveTo(px, py);
            first = false;
          } else {
            ctx.lineTo(px, py);
          }
        }
        ctx.closePath();
        ctx.stroke();
      }
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.95;
      ctx.beginPath();
      for (let pc = 0; pc < 12; pc += 1) {
        if ((mask & (1 << pc)) === 0) continue;
        const px = cx + PC_COS[pc] * r;
        const py = cy + PC_SIN[pc] * r;
        ctx.moveTo(px + activeDot, py);
        ctx.arc(px, py, activeDot, 0, Math.PI * 2);
      }
      ctx.fill();
    }
  }

  private drawMiniWordfall(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    evs: readonly TraceEvent[],
    accent: string,
    fullStage = false,
  ): void {
    const win = (fullStage ? 4.0 : 2.4) * this.sampleRate;
    const invWin = 1 / win;
    ctx.font = fullStage ? "14px ui-monospace, monospace" : "10px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    let lastFill = "";
    let lastAlpha = -1;
    if (fullStage) {
      for (let i = evs.length - 1; i >= 0; i -= 1) {
        const ev = evs[i];
        const age = this.nowFrame - ev.f;
        if (age < 0 || age > win) continue;
        let txt = ev.l;
        if (txt === undefined) {
          if (ev.n !== undefined) {
            const rn = Math.round(ev.n);
            txt =
              rn >= 0 && rn < 128
                ? MIDI_NOTE_NAMES[rn]
                : `${PITCH_NAMES[((rn % 12) + 12) % 12]}${Math.floor(ev.n / 12) - 1}`;
          } else {
            txt = ev.s ?? "";
          }
        }
        if (!txt) continue;
        const fill = ev.c ? this.normalizeColor(ev.c, accent) : accent;
        if (fill !== lastFill) {
          lastFill = fill;
          ctx.fillStyle = fill;
        }
        const frac = age * invWin;
        const alpha = Math.round(Math.max(0.18, 1 - frac) * 20) * 0.05;
        if (alpha !== lastAlpha) {
          lastAlpha = alpha;
          ctx.globalAlpha = alpha;
        }
        const normX =
          ev.n !== undefined
            ? Math.max(0.06, Math.min(0.9, (ev.n - 36) / 60))
            : ((i * 0.6180339887) % 1) * 0.8 + 0.08;
        ctx.fillText(txt, x + normX * w, y + 18 + frac * (h - 36));
      }
      return;
    }
    let px = x + 4;
    const textY = y + h * 0.55;
    for (let i = evs.length - 1; i >= 0 && px < x + w - 26; i -= 1) {
      const ev = evs[i];
      const age = this.nowFrame - ev.f;
      if (age < 0 || age > win) continue;
      let txt = ev.l;
      if (txt === undefined) {
        if (ev.n !== undefined) {
          const rn = Math.round(ev.n);
          txt =
            rn >= 0 && rn < 128
              ? MIDI_NOTE_NAMES[rn]
              : `${PITCH_NAMES[((rn % 12) + 12) % 12]}${Math.floor(ev.n / 12) - 1}`;
        } else {
          txt = ev.s ?? "";
        }
      }
      if (!txt) continue;
      const fill = ev.c ? this.normalizeColor(ev.c, accent) : accent;
      if (fill !== lastFill) {
        lastFill = fill;
        ctx.fillStyle = fill;
      }
      const alpha = Math.round(Math.max(0.25, 1 - age * invWin) * 20) * 0.05;
      if (alpha !== lastAlpha) {
        lastAlpha = alpha;
        ctx.globalAlpha = alpha;
      }
      ctx.fillText(txt, px, textY);
      px += txt.length * 6.5 + 8;
    }
  }
}
