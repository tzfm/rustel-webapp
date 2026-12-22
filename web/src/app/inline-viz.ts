// Inline code-editor visual widget renderer for Strudel `_scope`, `_tscope`, `_fscope`,
// `_pianoroll`, `_punchcard`, `_spectrum`, `_spiral`, `_pitchwheel`, `_wordfall`.
//
// Zero first-load bytes (lazy loaded alongside studio-tools) and zero inline styles:
// paints directly into the editor's HiDPI overlay canvas right beside each widget call
// (expanding into consecutive blank lines below when present) so <textarea> carets and
// selections stay 100% pixel-aligned.

import type { TraceEvent, WidgetInfo } from "../protocol.ts";
import type { EditorBlockWidget, OverlayMetrics } from "./editor.ts";
import { buildByteToUtf16, colorWithAlpha } from "./highlights.ts";
import {
  buildSpecRowBounds,
  computeLogSpectrum,
  hasVisualSlot,
  LOG_SPEC_BINS,
  midiNoteName,
  PITCH_NAMES,
  packRgba32,
} from "./visuals.ts";
import { VizOptions } from "./viz-options.ts";

const VIZ_CSS =
  ".ed-viz-slot,.ed-gutter-pad{box-sizing:border-box;height:60px;margin:2px 0 4px}" +
  ".is-pianoroll,.is-punchcard{height:76px}" +
  ".is-spiral,.is-pitchwheel,.is-wordfall{height:96px}" +
  ".ed-viz-canvas{pointer-events:none;display:block;width:min(480px,calc(100vw - 80px));max-width:100%;height:100%}";
let vizSheet: CSSStyleSheet | undefined;
const adoptedVizRoots = new WeakSet<object>();
function adoptVizSheet(el: Element): void {
  if (typeof CSSStyleSheet !== "function" || typeof el.getRootNode !== "function") return;
  const root = el.getRootNode() as ShadowRoot | null;
  if (!root || !("adoptedStyleSheets" in root) || adoptedVizRoots.has(root)) return;
  adoptedVizRoots.add(root);
  if (!vizSheet) {
    vizSheet = new CSSStyleSheet();
    vizSheet.replaceSync(VIZ_CSS);
  }
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, vizSheet];
}

export type InlineVizKind =
  | "scope"
  | "tscope"
  | "fscope"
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
  options: VizOptions;
  tagLabel: string;
  lineTagLabel: string;
}

const VISUAL_KIND_MAP: Record<string, InlineVizKind> = {
  scope: "scope",
  tscope: "tscope",
  fscope: "fscope",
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

const AUDIO_KINDS = new Set<InlineVizKind>(["scope", "tscope", "fscope", "spectrum"]);
const MAX_EVENTS = 4096;
const COMPACT_HEAD = 512;
const TAU = Math.PI * 2;
/** The least time that a note stays lit, so that a short hit can be seen. */
const MIN_LIT_FRAMES = 2400;
/** The cycles before and after now that the spiral fades over. It shows as much of the future. */
const SPIRAL_REACH = 2;
const FADE_STEPS = 4;

function isSounding(ev: TraceEvent, now: number): boolean {
  return now >= ev.f && now < ev.f + Math.max(ev.d, MIN_LIT_FRAMES);
}

/** The lane of a note is its pitch, or its sound when it has none. */
function laneOf(ev: TraceEvent): number | string {
  return ev.n ?? ev.s ?? "";
}

/** Sounds come first, by name. Pitches follow from low to high. */
function compareLanes(a: number | string, b: number | string): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === typeof b) return a < b ? -1 : 1;
  return typeof a === "string" ? -1 : 1;
}

/** The label of the pattern, else the name of the note or the sound. */
function labelOf(ev: TraceEvent): string {
  return ev.l || (ev.n === undefined ? (ev.s ?? "") : midiNoteName(ev.n));
}

/** The pitches at the two ends of a roll that has no lanes. */
function pitchRange(options: VizOptions, low: number, high: number): [number, number] {
  const auto = options.flag("autorange");
  const min = options.number("minMidi");
  const max = options.number("maxMidi");
  const pinned = auto === false || (auto === undefined && (min ?? max) !== undefined);
  if (pinned && (max ?? 90) > (min ?? 10)) return [min ?? 10, max ?? 90];
  if (auto && low <= high) return high - low < 1 ? [low - 12, low + 12] : [low - 2, high + 2];
  return [Math.min(48, low - 3), Math.max(84, high + 3)];
}

/** The pitch at twelve o'clock on the wheel. `root` is a frequency or the name of a note. */
function wheelRoot(options: VizOptions): number {
  const hertz = options.number("root") ?? 0;
  if (hertz > 0) return 69 + 12 * Math.log2(hertz / 440);
  const [, name, sign] = /^([a-g])([#sb]?)/i.exec(options.text("root") ?? "") ?? ["", "c", ""];
  return PITCH_NAMES.indexOf(name.toUpperCase()) + (sign === "b" ? -1 : sign === "" ? 0 : 1);
}

/** The shapes of each color, so that one path draws all shapes of a color. */
type Batches = Map<string, number[]>;

function batchOf(batches: Batches, color: string): number[] {
  let shapes = batches.get(color);
  if (shapes === undefined) {
    shapes = [];
    batches.set(color, shapes);
  }
  return shapes;
}

/** Draws and empties the batches, and forgets a color that no shape used. */
function drawBatches(batches: Batches, draw: (color: string, shapes: number[]) => void): void {
  for (const [color, shapes] of batches) {
    if (shapes.length === 0) batches.delete(color);
    else draw(color, shapes);
    shapes.length = 0;
  }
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

const WF_120_BOUNDS = buildSpecRowBounds(120);

interface WaterfallSurface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  strip: ImageData | null;
  stripU32: Uint32Array | null;
  stepPx: number;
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
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") {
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
  private eventsHead = 0;
  private eventsMonotonic = true;
  private lastEventFrame = 0;
  private maxEventDur = 0;
  private seenSlotLo = 0;
  private seenSlotHi = 0;
  private colorCount = 0;
  private nowFrame = 0;
  private sampleRate = 48_000;
  private cps = 0.5;
  private masterTap: Float32Array | undefined;
  private slotTaps: Record<number, Float32Array> | undefined;
  private readonly specScratch = new Float32Array(LOG_SPEC_BINS);
  private readonly specHolds = new Map<string, Float32Array>();
  private maskLo = 0;
  private maskHi = 0;
  private needsTap = false;
  private lineRightReserve:
    | ((line: number, lineForOffset: (off: number) => number) => number)
    | null = null;
  private readonly shown: number[] = [];
  private readonly occupiedLines = new Set<number>();
  private readonly idleBatches: Batches = new Map();
  private readonly activeBatches: Batches = new Map();
  private readonly fadeBatches = Array.from({ length: FADE_STEPS }, (): Batches => new Map());
  private readonly canvasContexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  private readonly paintedCanvases = new Set<HTMLCanvasElement>();
  private canvasSizes = new WeakMap<HTMLCanvasElement, { w: number; h: number }>();
  private offscreenCanvases = new WeakSet<HTMLCanvasElement>();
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
  private readonly canvasIo: IntersectionObserver | null =
    typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(
          (entries) => {
            for (let i = 0; i < entries.length; i += 1) {
              const entry = entries[i];
              const cv = entry.target as HTMLCanvasElement;
              if (entry.isIntersecting) this.offscreenCanvases.delete(cv);
              else this.offscreenCanvases.add(cv);
            }
          },
          { rootMargin: "120px 0px" },
        )
      : null;
  private readonly scopeEnv = new Map<string, number>();
  private readonly waterfallCache = new Map<string, WaterfallSurface>();
  private theme: InlineTheme = readInlineTheme();
  private spectrumStyle: "spectrogram" | "bars" = "spectrogram";
  private scopeSamples: 512 | 1024 | 2048 = 1024;

  destroy(): void {
    this.canvasRo?.disconnect();
    this.canvasIo?.disconnect();
    this.canvasSizes = new WeakMap();
    this.offscreenCanvases = new WeakSet();
    this.clear();
  }

  refreshTheme(): void {
    this.theme = readInlineTheme();
  }

  setSpectrumStyle(style: "spectrogram" | "bars"): void {
    if (this.spectrumStyle === style) return;
    this.spectrumStyle = style;
    this.waterfallCache.clear();
    this.specHolds.clear();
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

    for (let i = 0; i < rawWidgets.length; i += 1) {
      const w = rawWidgets[i];
      const info = classifyVisualWidget(w.widget_type);
      if (info === null) continue;
      const { kind, inline, wholeStack } = info;
      const bFrom = Math.max(0, Math.min(w.call_from ?? w.from, maxByte));
      const bTo = Math.max(0, Math.min(w.call_to ?? w.to, maxByte));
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
      const prefix = inline ? "_" : "";
      const entry: InlineWidgetEntry = {
        id: w.id,
        kind,
        slot,
        line,
        startOffset,
        endOffset,
        options: new VizOptions(w.options),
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
    this.paintedCanvases.clear();
    for (const id of this.specHolds.keys()) {
      if (!alive.has(id)) this.specHolds.delete(id);
    }
    this.canvasRo?.disconnect();
    this.canvasIo?.disconnect();
    this.canvasSizes = new WeakMap();
    this.offscreenCanvases = new WeakSet();
    this.widgets = nextInline;
    this.stageWidgets = nextStage;
    this.occupiedLines.clear();
    for (let i = 0; i < nextInline.length; i += 1) this.occupiedLines.add(nextInline[i].line);
    this.syncAudioMask();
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
          /\.?\s*_?(?:scope|tscope|fscope|spectrum|pianoroll|punchcard|spiral|pitchwheel|wordfall)\s*\([^)]*\)\s*$/.test(
            callSlice,
          ) ||
          /all\s*\(\s*(?:scope|tscope|fscope|spectrum|pianoroll|punchcard|spiral|pitchwheel|wordfall)/.test(
            callSlice,
          ));
      if (!intact) {
        this.scopeEnv.delete(w.id);
        this.waterfallCache.delete(w.id);
        this.specHolds.delete(w.id);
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

  private syncAudioMask(): void {
    let lo = 0;
    let hi = 0;
    let tap = false;
    const add = (list: readonly InlineWidgetEntry[]) => {
      for (let i = 0; i < list.length; i += 1) {
        const w = list[i];
        if (!AUDIO_KINDS.has(w.kind)) continue;
        tap = true;
        if (w.slot !== null) {
          if (w.slot < 32) lo |= 1 << w.slot;
          else hi |= 1 << (w.slot - 32);
        }
      }
    };
    add(this.widgets);
    add(this.stageWidgets);
    this.maskLo = lo >>> 0;
    this.maskHi = hi >>> 0;
    this.needsTap = tap;
  }

  /** Remaps widget line numbers live on edits and removes widgets whose call was edited away or commented out. */
  onEdit(from: number, to: number, insertLen: number, newText: string): boolean {
    if (this.widgets.length === 0 && this.stageWidgets.length === 0) return false;
    let changed = false;
    let removed = false;
    if (this.widgets.length > 0) {
      const res = this.remapList(this.widgets, from, to, insertLen, newText, true);
      if (res.kept.length !== this.widgets.length) {
        this.widgets = res.kept;
        removed = true;
      }
      if (res.changed) changed = true;
      this.occupiedLines.clear();
      for (let i = 0; i < this.widgets.length; i += 1) this.occupiedLines.add(this.widgets[i].line);
    }
    if (this.stageWidgets.length > 0) {
      const res = this.remapList(this.stageWidgets, from, to, insertLen, newText, false);
      if (res.kept.length !== this.stageWidgets.length) {
        this.stageWidgets = res.kept;
        removed = true;
      }
      if (res.changed) changed = true;
    }
    if (removed) this.syncAudioMask();
    return changed;
  }

  audioMask(): { maskLo: number; maskHi: number; needsTap: boolean } {
    return { maskLo: this.maskLo, maskHi: this.maskHi, needsTap: this.needsTap };
  }

  setCps(cps: number): void {
    if (Number.isFinite(cps) && cps > 0) this.cps = cps;
  }

  private compactEvents(): void {
    const head = this.eventsHead;
    if (head === 0) return;
    const evs = this.events;
    const len = evs.length;
    const keep = len - head;
    let lo = 0;
    let hi = 0;
    for (let i = 0; i < keep; i += 1) {
      const ev = evs[head + i];
      evs[i] = ev;
      if (ev.v !== undefined) lo |= ev.v;
      if (ev.vh !== undefined) hi |= ev.vh;
    }
    evs.length = keep;
    this.eventsHead = 0;
    this.seenSlotLo = lo >>> 0;
    this.seenSlotHi = hi >>> 0;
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

  private resolveFilterSlot(slot: number | null): number | null {
    if (slot === null) return null;
    const seen =
      slot < 32
        ? ((this.seenSlotLo >>> slot) & 1) !== 0
        : ((this.seenSlotHi >>> (slot - 32)) & 1) !== 0;
    // Fall back to all events when a slot had no directly tagged events (e.g. `all(...)._scope()`).
    return seen ? slot : null;
  }

  pushTraces(batch: readonly TraceEvent[]): void {
    const evs = this.events;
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
      if (evs.length > this.eventsHead && ev.f < this.lastEventFrame) {
        this.eventsMonotonic = false;
      }
      this.lastEventFrame = ev.f;
      if (ev.d > this.maxEventDur) this.maxEventDur = ev.d;
      if (ev.v !== undefined) this.seenSlotLo = (this.seenSlotLo | ev.v) >>> 0;
      if (ev.vh !== undefined) this.seenSlotHi = (this.seenSlotHi | ev.vh) >>> 0;
      evs.push(ev);
    }
    if (evs.length - this.eventsHead > MAX_EVENTS) this.pruneExpired();
  }

  /** The part of a roll that lies before now, and its whole length, in frames. A note is known
   * only shortly before it sounds, so the pianoroll shows more of the past. */
  private rollWindow(entry: InlineWidgetEntry, fullStage: boolean): [past: number, all: number] {
    const wordfall = entry.kind === "wordfall";
    const secs = wordfall ? (fullStage ? 4 : 2.4) : fullStage ? 4.5 : 3;
    const cycles = entry.options.within("cycles", secs * this.cps, 0.25, 64);
    const all = (cycles / this.cps) * this.sampleRate;
    return [all * entry.options.within("playhead", wordfall ? 0.5 : 0.72, 0, 1), all];
  }

  /** The cycles between the center of the spiral and its playhead. */
  private spiralInset(entry: InlineWidgetEntry): number {
    return entry.options.within("inset", 3, 0.5, 12);
  }

  /** How far back the painters look, in frames. */
  private pastFrames(): number {
    let past = this.sampleRate * 3.5;
    const measure = (entry: InlineWidgetEntry, fullStage: boolean): void => {
      if (entry.kind === "spiral") {
        past = Math.max(past, (this.spiralInset(entry) / this.cps) * this.sampleRate);
      } else if (!AUDIO_KINDS.has(entry.kind)) {
        past = Math.max(past, this.rollWindow(entry, fullStage)[0]);
      }
    };
    for (const entry of this.widgets) measure(entry, false);
    for (const entry of this.stageWidgets) measure(entry, true);
    return past;
  }

  /** Drops the events that no painter shows any more, and the oldest when there are too many. */
  private pruneExpired(): void {
    const keepFrom = this.nowFrame - this.pastFrames();
    const evs = this.events;
    const len = evs.length;
    let head = this.eventsHead;
    while (head < len) {
      const ev = evs[head];
      if (ev.f + ev.d >= keepFrom && len - head <= MAX_EVENTS) break;
      if (ev.c && ev.c.length > 0) this.colorCount -= 1;
      head += 1;
    }
    if (head === this.eventsHead) return;
    if (head >= len) {
      this.dropEvents();
      return;
    }
    this.eventsHead = head;
    if (head >= COMPACT_HEAD) this.compactEvents();
  }

  private dropEvents(): void {
    this.events.length = 0;
    this.eventsHead = 0;
    this.colorCount = 0;
    this.eventsMonotonic = true;
    this.lastEventFrame = 0;
    this.maxEventDur = 0;
    this.seenSlotLo = 0;
    this.seenSlotHi = 0;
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
    this.pruneExpired();
  }

  pruneFuture(generation: number, takeoverFrame: number): void {
    const evs = this.events;
    if (evs.length <= this.eventsHead) return;
    let write = 0;
    let nextColors = 0;
    let mono = true;
    let prevF = 0;
    let maxD = 0;
    let lo = 0;
    let hi = 0;
    for (let i = this.eventsHead; i < evs.length; i += 1) {
      const ev = evs[i];
      if (ev.g < generation && ev.f >= takeoverFrame) continue;
      if (write > 0 && ev.f < prevF) mono = false;
      prevF = ev.f;
      if (ev.d > maxD) maxD = ev.d;
      if (ev.c && ev.c.length > 0) nextColors += 1;
      if (ev.v !== undefined) lo = (lo | ev.v) >>> 0;
      if (ev.vh !== undefined) hi = (hi | ev.vh) >>> 0;
      evs[write] = ev;
      write += 1;
    }
    evs.length = write;
    this.eventsHead = 0;
    this.colorCount = nextColors;
    this.eventsMonotonic = mono;
    this.lastEventFrame = prevF;
    this.maxEventDur = maxD;
    this.seenSlotLo = lo;
    this.seenSlotHi = hi;
  }

  clear(): void {
    this.dropEvents();
    this.masterTap = undefined;
    this.slotTaps = undefined;
    this.specHolds.clear();
    this.scopeEnv.clear();
    this.waterfallCache.clear();
    for (const cv of this.paintedCanvases) {
      const c2d = this.canvasContexts.get(cv);
      if (c2d !== undefined && cv.width > 0 && cv.height > 0) {
        c2d.setTransform(1, 0, 0, 1, 0, 0);
        c2d.clearRect(0, 0, cv.width, cv.height);
      }
    }
    this.paintedCanvases.clear();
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

  /** The color of a painter: its `color` option, else the color of its lane in the palette. The
   * color that the pattern itself asks for wins, and each note of a roll carries its own. */
  private accentFor(entry: InlineWidgetEntry, filterSlot: number | null): string {
    const pal = this.theme.palette;
    const own = this.normalizeColor(
      entry.options.text("color"),
      pal[(entry.slot ?? 0) % pal.length],
    );
    if (this.colorCount <= 0 || !AUDIO_KINDS.has(entry.kind)) return own;
    const evs = this.events;
    for (let i = evs.length - 1; i >= this.eventsHead; i -= 1) {
      const ev = evs[i];
      if (ev.c && (filterSlot === null || hasVisualSlot(ev, filterSlot))) {
        return this.normalizeColor(ev.c, own);
      }
    }
    return own;
  }

  private paintBlockCanvas(cv: HTMLCanvasElement, w: InlineWidgetEntry, rawDpr: number): void {
    adoptVizSheet(cv);
    let sz = this.canvasSizes.get(cv);
    if (sz === undefined) {
      sz = { w: cv.clientWidth, h: cv.clientHeight };
      this.canvasSizes.set(cv, sz);
      this.canvasRo?.observe(cv);
      this.canvasIo?.observe(cv);
    } else if (this.offscreenCanvases.has(cv)) {
      return;
    } else if (this.canvasRo === null && (sz.w < 32 || sz.h < 16)) {
      sz.w = cv.clientWidth;
      sz.h = cv.clientHeight;
    }
    const cw = sz.w;
    const ch = sz.h;
    if (cw < 32 || ch < 16) return;
    let c2d = this.canvasContexts.get(cv);
    if (c2d === undefined) {
      const got = cv.getContext("2d");
      if (got === null) return;
      this.canvasContexts.set(cv, got);
      c2d = got;
    }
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
    this.paintedCanvases.add(cv);
  }

  /** Paints every visible DOM-embedded `.ed-viz-canvas` directly without touching the editor's
   * full-viewport highlight overlay canvas. */
  paintBlockWidgets(getCanvas: (id: string) => HTMLCanvasElement | null): void {
    if (this.widgets.length === 0) return;
    const rawDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    for (let i = 0; i < this.widgets.length; i += 1) {
      const w = this.widgets[i];
      const cv = getCanvas(w.id);
      if (cv !== null) this.paintBlockCanvas(cv, w, rawDpr);
    }
  }

  /** Editor overlay painter callback: draws live Strudel-style frameless under-line visuals
   * directly into each DOM-embedded `.ed-viz-canvas` so scrolling stays 100% locked with the code. */
  paintEditorOverlay = (m: OverlayMetrics): void => {
    if (this.widgets.length === 0) return;
    const { ctx, width, height, gutterW, ox, oy, padX, padY, charW, lineH, lineCount } = m;
    const occupiedLines = this.occupiedLines;
    const rawDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;

    for (let i = 0; i < this.widgets.length; i += 1) {
      const w = this.widgets[i];
      if (w.line < 0 || w.line >= lineCount) continue;
      if (m.blockCanvas !== undefined) {
        const cv = m.blockCanvas(w.id);
        if (cv !== null) this.paintBlockCanvas(cv, w, rawDpr);
        continue;
      }
      if (m.blockRect !== undefined) {
        const rect = m.blockRect(w.id);
        if (rect !== null && rect.w >= 64 && rect.h >= 24) {
          this.drawWidgetContent(ctx, w, rect.x, rect.y, rect.w, rect.h, false, true);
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

  /** Renders all non-`_` global stage painters (e.g. `.pianoroll()`, `.scope()`, `.spiral()`)
   * at full canvas size behind the editor, matching Strudel and Rustel Studio `stage_pictures()`. */
  paintStage(canvas: HTMLCanvasElement): void {
    if (this.stageWidgets.length === 0) return;
    let sz = this.canvasSizes.get(canvas);
    if (sz === undefined) {
      sz = { w: canvas.clientWidth, h: canvas.clientHeight };
      this.canvasSizes.set(canvas, sz);
      this.canvasRo?.observe(canvas);
    } else if (this.canvasRo === null && (sz.w < 32 || sz.h < 16)) {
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
    clip = false,
  ): void {
    const isAudio = AUDIO_KINDS.has(entry.kind);
    const filterSlot = isAudio ? entry.slot : this.resolveFilterSlot(entry.slot);
    const accent = this.accentFor(entry, filterSlot);
    const tap = isAudio ? this.tapForSlot(entry.slot) : undefined;

    ctx.save();
    if (clip) {
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
    }

    const ix = fullStage ? x : x + 1;
    const iy = fullStage ? y : y + 2;
    const iw = Math.max(8, fullStage ? w : w - 2);
    const ih = Math.max(8, fullStage ? h : h - 4);

    switch (entry.kind) {
      case "scope":
      case "tscope":
        this.drawMiniScope(ctx, ix, iy, iw, ih, tap, accent, entry, fullStage);
        break;
      case "fscope":
        this.drawMiniFscope(ctx, ix, iy, iw, ih, tap, accent, entry, fullStage);
        break;
      case "spectrum":
        this.drawMiniSpectrum(ctx, ix, iy, iw, ih, tap, accent, entry);
        break;
      case "pianoroll":
      case "punchcard":
      case "wordfall":
        this.drawRoll(ctx, ix, iy, iw, ih, filterSlot, accent, entry, fullStage);
        break;
      case "spiral":
        this.drawSpiral(ctx, ix, iy, iw, ih, filterSlot, accent, entry, fullStage);
        break;
      case "pitchwheel":
        this.drawPitchwheel(ctx, ix, iy, iw, ih, filterSlot, accent, entry, fullStage);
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

    this.drawWidgetContent(
      ctx,
      entry,
      x + 2,
      y + 1,
      Math.max(8, w - 4),
      Math.max(8, h - 2),
      false,
      true,
    );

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
    const { options } = entry;
    const scale = options.number("scale");
    const log = options.flag("log") ?? options.flag("db") ?? false;
    const thickness = options.within("thickness", 2, 0.6, 6);
    const mid = y + h * options.within("pos", 0.5, 0, 1);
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
      ctx.lineWidth = fullStage ? Math.max(2, thickness) : 1.5;
      ctx.beginPath();
      ctx.moveTo(x, mid);
      ctx.lineTo(x + w, mid);
      ctx.stroke();
      return;
    }
    let trigger = 0;
    const targetLen = Math.min(this.scopeSamples, tap.length);
    if (options.flag("align") ?? true) {
      // Strudel / Rustel Studio falling zero-crossing trigger across up to half the ring
      // so bass fundamentals down to ~47 Hz phase-lock cleanly while preserving full window length.
      const thresh = -options.within("trigger", 0, -1, 1);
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
      if (Number.isFinite(a) && a > peak) peak = a;
    }
    let gain = options.within("scale", 1, 0.01, 8);
    if (options.flag("fit") ?? scale === undefined) {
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
    ctx.lineWidth = fullStage ? Math.max(2.5, thickness * 1.25) : thickness;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    if (peak < 1e-6) {
      ctx.moveTo(x, mid);
      ctx.lineTo(x + w, mid);
      ctx.stroke();
      return;
    }
    const scaleY = h * (fullStage ? 0.42 : 0.44);
    const mapSample = (raw: number): number => {
      const s = raw * gain;
      if (!log) return s;
      const mag = Math.min(1, Math.abs(s));
      if (mag <= 0) return 0;
      const frac = 1 - Math.max(0, Math.min(1, (20 * Math.log10(mag)) / SCOPE_LOG_FLOOR_DB));
      return s < 0 ? -frac : frac;
    };
    const maxCols = Math.max(48, Math.ceil(w * 0.75));
    if (len <= maxCols * 2) {
      const scaleX = w / (len - 1);
      for (let i = 0; i < len; i += 1) {
        const px = x + i * scaleX;
        const py = mid - mapSample(tap[trigger + i]) * scaleY;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
    } else {
      const step = len / maxCols;
      const scaleX = w / (maxCols - 1);
      let started = false;
      for (let c = 0; c < maxCols; c += 1) {
        const i0 = Math.floor(c * step);
        const i1 = Math.min(len, Math.max(i0 + 1, Math.floor((c + 1) * step)));
        let lo = tap[trigger + i0];
        let hi = lo;
        let loAt = i0;
        let hiAt = i0;
        for (let i = i0 + 1; i < i1; i += 1) {
          const v = tap[trigger + i];
          if (v < lo) {
            lo = v;
            loAt = i;
          } else if (v > hi) {
            hi = v;
            hiAt = i;
          }
        }
        const px = x + c * scaleX;
        const yA = mid - mapSample(loAt <= hiAt ? lo : hi) * scaleY;
        const yB = mid - mapSample(loAt <= hiAt ? hi : lo) * scaleY;
        if (!started) {
          ctx.moveTo(px, yA);
          started = true;
        } else {
          ctx.lineTo(px, yA);
        }
        if (hi - lo > 1e-4) ctx.lineTo(px, yB);
      }
    }
    ctx.stroke();
  }

  /** Frequency-domain oscilloscope curve for `.fscope()` and `._fscope()` (Strudel parity). */
  private drawMiniFscope(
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
    // By default the curve stands on the lower edge. `pos` puts its base elsewhere, and `lean`
    // says how much of it rises above the base. The rest hangs below.
    const { options } = entry;
    const lean = options.within("lean", options.number("pos") === undefined ? 1 : 0.5, 0, 1);
    const thickness = options.within("thickness", 2, 0.6, 6);
    const rise = Math.max(8, h - 4);
    const baseY = y + 2 + rise * options.within("pos", lean, 0, 1);
    if (fullStage) {
      ctx.strokeStyle = this.theme.rule;
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, baseY);
      ctx.lineTo(x + w, baseY);
      ctx.stroke();
    }
    if (!tap || tap.length < 64) {
      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = fullStage ? Math.max(2, thickness) : 1.5;
      ctx.beginPath();
      ctx.moveTo(x, baseY);
      ctx.lineTo(x + w, baseY);
      ctx.stroke();
      return;
    }
    const bins = this.levelsOf(tap, options);
    let hold = this.specHolds.get(entry.id);
    if (hold === undefined) {
      hold = new Float32Array(LOG_SPEC_BINS);
      this.specHolds.set(entry.id, hold);
    }
    for (let b = 0; b < LOG_SPEC_BINS; b += 1) hold[b] = Math.max(bins[b], hold[b] * 0.86);
    const scale = options.within("scale", 1, 0.01, 8);
    const stepX = w / (LOG_SPEC_BINS - 1);
    ctx.strokeStyle = accent;
    ctx.fillStyle = accent;
    ctx.lineWidth = fullStage ? Math.max(2.2, thickness * 1.15) : thickness;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const side of [lean, lean - 1]) {
      if (side === 0) continue;
      ctx.beginPath();
      for (let b = 0; b < LOG_SPEC_BINS; b += 1) {
        const reach = baseY - Math.min(1, hold[b] * scale) * side * rise;
        const py = Math.max(y + 2, Math.min(y + 2 + rise, reach));
        if (b === 0) ctx.moveTo(x, py);
        else ctx.lineTo(x + b * stepX, py);
      }
      ctx.globalAlpha = fullStage ? 0.92 : 0.96;
      ctx.stroke();

      // Subtle translucent area fill under the frequency curve for crisp readability.
      ctx.lineTo(x + w, baseY);
      ctx.lineTo(x, baseY);
      ctx.closePath();
      ctx.globalAlpha = fullStage ? 0.14 : 0.22;
      ctx.fill();
    }
  }

  /** The level of each log band, where `min` decibels read as 0 and `max` as 1. */
  private levelsOf(tap: Float32Array, options: VizOptions): Float32Array {
    const min = options.within("min", -72, -180, -1);
    const max = options.within("max", 0, min + 1, 24);
    computeLogSpectrum(tap, this.specScratch, 0, this.nowFrame, min, max);
    return this.specScratch;
  }

  private drawMiniSpectrum(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    tap: Float32Array | undefined,
    accent: string,
    entry: InlineWidgetEntry,
  ): void {
    if (!tap || tap.length < 64) return;
    const { options, id: widgetId } = entry;
    const bins = this.levelsOf(tap, options);

    const scroll = options.flag("scroll") ?? this.spectrumStyle === "spectrogram";
    if (!scroll || typeof document === "undefined") {
      let hold = this.specHolds.get(widgetId);
      if (hold === undefined) {
        hold = new Float32Array(LOG_SPEC_BINS);
        this.specHolds.set(widgetId, hold);
      }
      const barW = w / LOG_SPEC_BINS;
      const drawW = Math.max(1, barW - (barW > 3 ? 1 : 0.4));
      const maxH = h - 2;
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.88;
      ctx.beginPath();
      for (let b = 0; b < LOG_SPEC_BINS; b += 1) {
        const db = bins[b];
        const prev = hold[b] * 0.9;
        const val = db > prev ? db : prev;
        hold[b] = val;
        const bh = Math.max(1, val * maxH);
        ctx.rect(x + b * barW + 0.5, y + h - bh, drawW, bh);
      }
      ctx.fill();
      return;
    }

    // Rolling spectrogram waterfall (time scrolling left, 64 log-frequency bins low->high bottom->top).
    // Fixed 360x120 circular ring (~170 KB) allocated once per widget so window/editor resizes
    // never wipe spectrogram history; composite scales cleanly to any display (w, h).
    const wfW = 360;
    const wfH = 120;
    const stepPx = Math.round(options.within("speed", 2, 1, 16));
    let surf = this.waterfallCache.get(widgetId);
    if (surf?.stepPx !== stepPx) {
      const canvas = document.createElement("canvas");
      canvas.width = wfW;
      canvas.height = wfH;
      const wCtx = canvas.getContext("2d");
      if (!wCtx) return;
      const strip =
        typeof wCtx.createImageData === "function" ? wCtx.createImageData(stepPx, wfH) : null;
      const stripU32 =
        strip !== null
          ? new Uint32Array(strip.data.buffer, strip.data.byteOffset, strip.data.byteLength >>> 2)
          : null;
      surf = { canvas, ctx: wCtx, strip, stripU32, stepPx, cursor: 0 };
      this.waterfallCache.set(widgetId, surf);
    }
    const { canvas: wf, ctx: wCtx, strip, stripU32 } = surf;
    const writeX = surf.cursor;
    const drawCols = Math.min(stepPx, wfW - writeX);
    if (strip !== null && stripU32 !== null && drawCols === stepPx) {
      stripU32.fill(0);
      const rgbAccent = parseRgbTuple(accent);
      const rgbWarn = this.theme.rgbWarn;
      const rgbError = this.theme.rgbError;
      for (let b = 0; b < LOG_SPEC_BINS; b += 1) {
        const norm = bins[b];
        if (norm < 0.04) continue;
        const rgb = norm > 0.78 ? rgbError : norm > 0.52 ? rgbWarn : rgbAccent;
        const alpha = Math.min(255, ((0.14 + norm * 0.92) * 255 + 0.5) | 0);
        const px = packRgba32(rgb[0], rgb[1], rgb[2], alpha);
        stripU32.fill(px, WF_120_BOUNDS[b * 2] * stepPx, WF_120_BOUNDS[b * 2 + 1] * stepPx);
      }
      wCtx.putImageData(strip, writeX, 0);
    } else {
      const cellH = wfH / LOG_SPEC_BINS;
      wCtx.clearRect(writeX, 0, drawCols, wfH);
      for (let b = 0; b < LOG_SPEC_BINS; b += 1) {
        const norm = bins[b];
        if (norm < 0.04) continue;
        wCtx.fillStyle = norm > 0.78 ? this.theme.error : norm > 0.52 ? this.theme.warn : accent;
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

  /** The pianoroll, the punchcard and the wordfall. Time runs along one axis under a playhead
   * that stands still, and each note has its place on the other axis: by pitch, or by lane when
   * the roll is folded or the note has no pitch. A vertical roll falls from the top. */
  private drawRoll(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    filterSlot: number | null,
    accent: string,
    entry: InlineWidgetEntry,
    fullStage: boolean,
  ): void {
    const { options } = entry;
    const wordfall = entry.kind === "wordfall";
    const labels = options.flag("labels") ?? wordfall;
    const fold = options.flag("fold") ?? wordfall;
    const vertical = options.flag("vertical") ?? wordfall;
    const timeReversed = vertical !== (options.flag("flipTime") ?? false);
    const valueReversed = vertical === (options.flag("flipValues") ?? false);
    const hideInactive = options.flag("hideInactive") ?? false;
    const colorizeInactive = options.flag("colorizeInactive") ?? true;
    const activeColor = this.normalizeColor(options.text("active"), accent);
    const inactiveColor = this.normalizeColor(
      options.text("inactive"),
      colorizeInactive ? accent : this.theme.muted,
    );
    const background = options.text("background");
    if (background !== undefined) {
      ctx.fillStyle = "transparent";
      ctx.fillStyle = background;
      ctx.fillRect(x, y, w, h);
    }

    const [past, all] = this.rollWindow(entry, fullStage);
    const now = this.nowFrame;
    const begin = now - past;
    const end = begin + all;
    const evs = this.events;
    const shown = this.shown;
    shown.length = 0;
    const lanes = new Map<number | string, number>();
    let low = Number.POSITIVE_INFINITY;
    let high = Number.NEGATIVE_INFINITY;
    for (let i = this.firstEventAtOrAfter(begin - this.maxEventDur); i < evs.length; i += 1) {
      const ev = evs[i];
      if (ev.f > end) {
        if (this.eventsMonotonic) break;
        continue;
      }
      if (ev.f + ev.d < begin || (filterSlot !== null && !hasVisualSlot(ev, filterSlot))) continue;
      shown.push(i);
      if (fold || ev.n === undefined) lanes.set(laneOf(ev), 0);
      if (ev.n !== undefined) {
        low = Math.min(low, ev.n);
        high = Math.max(high, ev.n);
      }
    }
    const order = [...lanes.keys()].sort(compareLanes);
    for (let i = 0; i < order.length; i += 1) lanes.set(order[i], i);
    [low, high] = pitchRange(options, low, high);

    const [timeLen, valueLen] = vertical ? [h, w] : [w, h];
    const pad = fullStage ? 18 : 0;
    const pitchLen = valueLen - pad * 2;
    const pitchBar = Math.max(
      labels ? 12 : fullStage ? 7 : 2.5,
      fullStage ? Math.min(20, pitchLen / (high - low)) : Math.min(6, valueLen / 6),
    );
    const laneLen = valueLen / Math.max(1, order.length);
    const laneBarMost = vertical ? valueLen * 0.2 : fullStage ? 22 : 14;
    const laneBar = Math.max(2, Math.min(laneLen * 0.66, laneBarMost));
    const pitchAt = (midi: number): number => {
      const share = Math.max(0, Math.min(1, (midi - low) / (high - low)));
      return pad + share * (pitchLen - pitchBar);
    };
    const lineAt = (at: number, across: boolean): void => {
      ctx.moveTo(across ? x : x + at, across ? y + at : y);
      ctx.lineTo(across ? x + w : x + at, across ? y + at : y + h);
    };
    if (fullStage && order.length === 0) {
      ctx.strokeStyle = this.theme.rule;
      ctx.globalAlpha = 0.32;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let octave = Math.ceil(low / 12) * 12; octave <= high; octave += 12) {
        const at = pitchAt(octave) + pitchBar * 0.5;
        lineAt(valueReversed ? valueLen - at : at, !vertical);
      }
      ctx.stroke();
    }

    ctx.font = `${fullStage ? 14 : 10}px ${options.text("fontFamily") ?? "ui-monospace, monospace"}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const index of shown) {
      const ev = evs[index];
      const active = isSounding(ev, now);
      if (hideInactive && !active) continue;
      const lane = lanes.get(laneOf(ev));
      const bar = lane === undefined ? pitchBar : laneBar;
      const fromLow =
        lane === undefined ? pitchAt(ev.n ?? low) : lane * laneLen + (laneLen - laneBar) / 2;
      const value = valueReversed ? valueLen - fromLow - bar : fromLow;
      // The bar stops short of the next note, so that a run of one pitch reads as separate hits.
      const onset = ((ev.f - begin) / all) * timeLen;
      const release = onset + Math.max(fullStage ? 4 : 2.5, (ev.d / all) * timeLen - 1);
      const from = Math.max(0, timeReversed ? timeLen - release : onset);
      const length = Math.min(timeLen, timeReversed ? timeLen - onset : release) - from;
      if (length <= 0) continue;
      const left = x + (vertical ? value : from);
      const top = y + (vertical ? from : value);
      const width = vertical ? bar : length;
      const height = vertical ? length : bar;
      const plain = active ? activeColor : inactiveColor;
      const color = active || colorizeInactive ? this.normalizeColor(ev.c, plain) : plain;
      if (labels) {
        ctx.fillStyle = color;
        ctx.globalAlpha = active ? 0.55 : 0.25;
        ctx.fillRect(left, top, width, height);
        ctx.fillStyle = this.theme.fg;
        ctx.globalAlpha = active ? 1 : 0.75;
        ctx.fillText(labelOf(ev), left + 2, top + height / 2);
      } else {
        const batches = active ? this.activeBatches : this.idleBatches;
        batchOf(batches, color).push(left, top, width, height);
      }
    }
    const fill = (color: string, bars: number[]): void => {
      ctx.fillStyle = color;
      ctx.beginPath();
      for (let j = 0; j < bars.length; j += 4) {
        ctx.rect(bars[j], bars[j + 1], bars[j + 2], bars[j + 3]);
      }
      ctx.fill();
    };
    ctx.globalAlpha = fullStage ? 0.44 : 0.55;
    drawBatches(this.idleBatches, fill);
    ctx.globalAlpha = 1;
    drawBatches(this.activeBatches, fill);

    const playhead = (past / all) * timeLen;
    const playheadColor = options.text("playheadColor");
    ctx.strokeStyle = this.normalizeColor(playheadColor, this.theme.fg);
    ctx.globalAlpha = playheadColor ? 1 : fullStage ? 0.42 : 0.35;
    ctx.lineWidth = 1;
    ctx.beginPath();
    lineAt(timeReversed ? timeLen - playhead : playhead, vertical);
    ctx.stroke();
  }

  /** Time winds outwards from the center, `stretch` turns for each cycle, and the playhead stands
   * `inset` cycles out. `steady` says how much of the turning the playhead does: with 1 the track
   * stands still, with 0 the playhead does. */
  private drawSpiral(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    filterSlot: number | null,
    accent: string,
    entry: InlineWidgetEntry,
    fullStage: boolean,
  ): void {
    const { options } = entry;
    const stretch = options.within("stretch", 1, 0.1, 4);
    const inset = this.spiralInset(entry);
    const padding = options.within("padding", 0, 0, 1);
    const fade = options.flag("fade") ?? true;
    const colorizeInactive = options.flag("colorizeInactive") ?? false;
    const activeColor = this.normalizeColor(options.text("activeColor"), accent);
    const inactiveColor = this.normalizeColor(options.text("inactiveColor"), this.theme.muted);
    const now = this.nowFrame;
    const cyclesPerFrame = this.cps / this.sampleRate;
    const spin = options.within("steady", 1, -4, 4) * now * cyclesPerFrame * stretch;
    const turns = (inset + SPIRAL_REACH) * stretch;
    const radius = Math.min(w, h) * (fullStage ? 0.44 : 0.47);
    const ring = radius / turns;
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const track = (from: number, to: number): void => {
      const steps = Math.ceil((to - from) * 64);
      for (let step = 0; step <= steps; step += 1) {
        const turn = from + ((to - from) * step) / steps;
        const angle = TAU * (turn + spin) - Math.PI / 2;
        const px = cx + Math.cos(angle) * ring * turn;
        const py = cy + Math.sin(angle) * ring * turn;
        if (step === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
    };

    ctx.strokeStyle = this.theme.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    track(0, turns);
    ctx.stroke();

    const evs = this.events;
    const first = now - inset / cyclesPerFrame - this.maxEventDur;
    for (let i = this.firstEventAtOrAfter(first); i < evs.length; i += 1) {
      const ev = evs[i];
      const age = (now - ev.f) * cyclesPerFrame;
      if (age < -SPIRAL_REACH) {
        if (this.eventsMonotonic) break;
        continue;
      }
      if (filterSlot !== null && !hasVisualSlot(ev, filterSlot)) continue;
      const strength = fade ? 1 - Math.abs(age) / SPIRAL_REACH : 1;
      const from = Math.max(0, (inset - age) * stretch);
      const to = Math.min(turns, (inset - age + ev.d * cyclesPerFrame - padding) * stretch);
      const active = isSounding(ev, now);
      if (to <= 0 || (strength <= 0 && !active)) continue;
      const own = this.normalizeColor(ev.c, activeColor);
      const batches = active
        ? this.activeBatches
        : this.fadeBatches[Math.ceil(strength * FADE_STEPS) - 1];
      batchOf(batches, active || colorizeInactive ? own : inactiveColor).push(
        from,
        Math.max(from + 1 / 64, to),
      );
    }
    const stroke = (color: string, arcs: number[]): void => {
      ctx.strokeStyle = color;
      ctx.beginPath();
      for (let j = 0; j < arcs.length; j += 2) track(arcs[j], arcs[j + 1]);
      ctx.stroke();
    };
    const width = Math.max(1.5, Math.min(10, ring * 0.3));
    ctx.lineWidth = width;
    for (let step = 0; step < FADE_STEPS; step += 1) {
      ctx.globalAlpha = (step + 1) / FADE_STEPS;
      drawBatches(this.fadeBatches[step], stroke);
    }
    ctx.globalAlpha = 1;
    ctx.lineWidth = width * 1.6;
    drawBatches(this.activeBatches, stroke);

    const angle = TAU * (inset * stretch + spin) - Math.PI / 2;
    const near = ring * (inset * stretch - 0.45);
    const far = ring * (inset * stretch + 0.45);
    ctx.strokeStyle = this.normalizeColor(options.text("playheadColor"), this.theme.fg);
    ctx.lineWidth = fullStage ? 3 : 1.5;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(angle) * near, cy + Math.sin(angle) * near);
    ctx.lineTo(cx + Math.cos(angle) * far, cy + Math.sin(angle) * far);
    ctx.stroke();
  }

  /** One octave on a clock face. The root is at twelve o'clock, pitch rises clockwise, and each
   * of the `edo` steps of the octave is a dot. */
  private drawPitchwheel(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    filterSlot: number | null,
    accent: string,
    entry: InlineWidgetEntry,
    fullStage: boolean,
  ): void {
    const { options } = entry;
    const edo = Math.floor(options.within("edo", 12, 0, 96));
    const mode = options.text("mode") ?? "flake";
    const root = wheelRoot(options);
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const r = Math.min(w, h) * 0.38;
    const across = (turn: number, radius = r): number => cx + Math.sin(TAU * turn) * radius;
    const down = (turn: number, radius = r): number => cy - Math.cos(TAU * turn) * radius;
    const dot = (turn: number, size: number): void => {
      ctx.moveTo(across(turn) + size, down(turn));
      ctx.arc(across(turn), down(turn), size, 0, TAU);
    };

    if (options.flag("circle")) {
      ctx.strokeStyle = this.theme.rule;
      ctx.lineWidth = fullStage ? 1.5 : 1;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, TAU);
      ctx.stroke();
    }
    ctx.fillStyle = this.theme.muted;
    ctx.globalAlpha = 0.45;
    ctx.beginPath();
    for (let step = 0; step < edo; step += 1) dot(step / edo, fullStage ? 3.5 : 1.5);
    ctx.fill();
    ctx.globalAlpha = 1;
    if (fullStage && edo === 12 && Number.isInteger(root)) {
      ctx.font = "12px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let step = 0; step < 12; step += 1) {
        const name = PITCH_NAMES[(((root + step) % 12) + 12) % 12];
        ctx.fillText(name, across(step / 12, r + 18), down(step / 12, r + 18));
      }
    }

    const now = this.nowFrame;
    const evs = this.events;
    const sounding: [turn: number, color: string][] = [];
    const longest = Math.max(this.maxEventDur, MIN_LIT_FRAMES);
    for (let i = this.firstEventAtOrAfter(now - longest); i < evs.length; i += 1) {
      const ev = evs[i];
      if (this.eventsMonotonic && ev.f > now) break;
      if (ev.n === undefined || !isSounding(ev, now)) continue;
      if (filterSlot !== null && !hasVisualSlot(ev, filterSlot)) continue;
      const octaves = (ev.n - root) / 12;
      sounding.push([octaves - Math.floor(octaves), this.normalizeColor(ev.c, accent)]);
    }
    sounding.sort((a, b) => a[0] - b[0]);
    ctx.lineWidth = fullStage ? 3 : 1.5;
    for (let i = 0; i < sounding.length; i += 1) {
      const [turn, color] = sounding[i];
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      if (mode === "flake" || (mode === "polygon" && sounding.length > 1)) {
        const next = sounding[(i + 1) % sounding.length][0];
        ctx.globalAlpha = 0.6;
        ctx.beginPath();
        ctx.moveTo(across(turn), down(turn));
        if (mode === "flake") ctx.lineTo(cx, cy);
        else ctx.lineTo(across(next), down(next));
        ctx.stroke();
      }
      if (options.flag("hapcircles") ?? true) {
        ctx.globalAlpha = 0.95;
        ctx.beginPath();
        dot(turn, fullStage ? 7 : 3);
        ctx.fill();
      }
    }
  }
}
