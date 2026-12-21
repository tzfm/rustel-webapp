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
  packRgba32,
} from "./visuals.ts";

const VIZ_CSS =
  ".ed-viz-slot,.ed-gutter-pad{box-sizing:border-box;height:60px;margin:2px 0 4px}" +
  ".is-pianoroll,.is-punchcard{height:76px}" +
  ".is-spiral,.is-pitchwheel{height:96px}" +
  ".is-wordfall{height:44px}" +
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
  accent?: string;
  scale: number;
  fit: boolean;
  pos: number;
  hasPos?: boolean;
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
const COMPACT_HEAD = 512;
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
  fallback: number[],
  key: string,
  a: number,
  b: number,
  c: number,
): void {
  let buf = buckets.get(key);
  if (buf === undefined) {
    if (buckets.size >= 32) {
      fallback.push(a, b, c);
      return;
    }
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

const WF_120_BOUNDS = buildSpecRowBounds(120);

interface WaterfallSurface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  strip: ImageData | null;
  stripU32: Uint32Array | null;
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

interface ParsedWidgetOpts {
  accent?: string;
  scale: number;
  fit: boolean;
  pos: number;
  hasPos: boolean;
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

function parseLooseObject(src: string): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  const re = /([A-Za-z_$][\w$]*)\s*:\s*(?:"([^"]*)"|'([^']*)'|(-?\d+(?:\.\d+)?|true|false))/g;
  let m: RegExpExecArray | null = re.exec(src);
  let found = false;
  while (m !== null) {
    found = true;
    const key = m[1];
    if (m[2] !== undefined) out[key] = m[2];
    else if (m[3] !== undefined) out[key] = m[3];
    else if (m[4] === "true") out[key] = true;
    else if (m[4] === "false") out[key] = false;
    else out[key] = Number(m[4]);
    m = re.exec(src);
  }
  return found ? out : null;
}

function parseWidgetOptions(raw: unknown): ParsedWidgetOpts {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      obj = parseLooseObject(raw);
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
    hasPos: posRaw !== undefined,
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
  private eventsHead = 0;
  private eventsMonotonic = true;
  private lastEventFrame = 0;
  private maxEventDur = 0;
  private seenSlotLo = 0;
  private seenSlotHi = 0;
  private midiDirty = true;
  private cachedMinMidi = 48;
  private cachedMaxMidi = 84;
  private readonly midiHist = new Uint16Array(128);
  private colorCount = 0;
  private nowFrame = 0;
  private sampleRate = 48_000;
  private cps = 0.5;
  private frameTick = 0;
  private masterTap: Float32Array | undefined;
  private slotTaps: Record<number, Float32Array> | undefined;
  private specCacheTick = -1;
  private specCacheTap: Float32Array | undefined;
  private readonly specScratch = new Float32Array(LOG_SPEC_BINS);
  private readonly specHolds = new Map<string, Float32Array>();
  private maskLo = 0;
  private maskHi = 0;
  private needsTap = false;
  private lineRightReserve:
    | ((line: number, lineForOffset: (off: number) => number) => number)
    | null = null;
  private readonly visibleIdxScratch: number[] = [];
  private readonly occupiedLines = new Set<number>();
  private readonly defaultIdle: number[] = [];
  private readonly defaultActive: number[] = [];
  private readonly idleBuckets = new Map<string, number[]>();
  private readonly activeBuckets = new Map<string, number[]>();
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
        hasPos: opts.hasPos,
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
      if (ev.n !== undefined) {
        const rn = ev.n < 0 ? 0 : ev.n > 127 ? 127 : ev.n | 0;
        this.midiHist[rn] += 1;
        if (!this.midiDirty) {
          if (rn - 3 < this.cachedMinMidi) this.cachedMinMidi = rn - 3;
          if (rn + 3 > this.cachedMaxMidi) this.cachedMaxMidi = rn + 3;
        }
      }
      evs.push(ev);
    }
    if (evs.length - this.eventsHead > 4096 && this.nowFrame > 0) {
      this.pruneExpired(this.nowFrame, this.sampleRate);
    }
    if (evs.length - this.eventsHead > 4096) {
      let write = 0;
      let nextColors = 0;
      let mono = true;
      let prevF = 0;
      let maxD = 0;
      let lo = 0;
      let hi = 0;
      this.midiHist.fill(0);
      const start = this.eventsHead;
      const len = evs.length;
      const keepEvery = Math.ceil((len - start) / 3072);
      for (let i = start; i < len; i += keepEvery) {
        const ev = evs[i];
        if (write > 0 && ev.f < prevF) mono = false;
        prevF = ev.f;
        if (ev.d > maxD) maxD = ev.d;
        if (ev.n !== undefined) {
          const rn = ev.n < 0 ? 0 : ev.n > 127 ? 127 : ev.n | 0;
          this.midiHist[rn] += 1;
        }
        if (ev.c && ev.c.length > 0) nextColors += 1;
        if (ev.v !== undefined) lo |= ev.v;
        if (ev.vh !== undefined) hi |= ev.vh;
        evs[write++] = ev;
      }
      evs.length = write;
      this.eventsHead = 0;
      this.colorCount = nextColors;
      this.eventsMonotonic = mono;
      this.lastEventFrame = prevF;
      this.maxEventDur = maxD;
      this.seenSlotLo = lo >>> 0;
      this.seenSlotHi = hi >>> 0;
      this.midiDirty = true;
    }
  }

  private pruneExpired(nowFrame: number, sampleRate: number): void {
    const keepFrom = nowFrame - sampleRate * 3.5;
    const evs = this.events;
    const len = evs.length;
    let head = this.eventsHead;
    while (head < len) {
      const ev = evs[head];
      if (ev.f + ev.d >= keepFrom) break;
      if (ev.c && ev.c.length > 0) this.colorCount -= 1;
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
      evs.length = 0;
      this.eventsHead = 0;
      this.colorCount = 0;
      this.eventsMonotonic = true;
      this.lastEventFrame = 0;
      this.maxEventDur = 0;
      this.seenSlotLo = 0;
      this.seenSlotHi = 0;
      this.midiDirty = true;
      this.midiHist.fill(0);
      return;
    }
    this.eventsHead = head;
    if (head >= COMPACT_HEAD) this.compactEvents();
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
    this.frameTick += 1;
    this.pruneExpired(nowFrame, sampleRate);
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
    this.midiHist.fill(0);
    for (let i = this.eventsHead; i < evs.length; i += 1) {
      const ev = evs[i];
      if (ev.g < generation && ev.f >= takeoverFrame) continue;
      if (write > 0 && ev.f < prevF) mono = false;
      prevF = ev.f;
      if (ev.d > maxD) maxD = ev.d;
      if (ev.c && ev.c.length > 0) nextColors += 1;
      if (ev.v !== undefined) lo = (lo | ev.v) >>> 0;
      if (ev.vh !== undefined) hi = (hi | ev.vh) >>> 0;
      if (ev.n !== undefined) {
        const rn = ev.n < 0 ? 0 : ev.n > 127 ? 127 : ev.n | 0;
        this.midiHist[rn] += 1;
      }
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
    this.midiDirty = true;
  }

  clear(): void {
    this.events.length = 0;
    this.eventsHead = 0;
    this.eventsMonotonic = true;
    this.lastEventFrame = 0;
    this.maxEventDur = 0;
    this.seenSlotLo = 0;
    this.seenSlotHi = 0;
    this.midiDirty = true;
    this.cachedMinMidi = 48;
    this.cachedMaxMidi = 84;
    this.midiHist.fill(0);
    this.colorCount = 0;
    this.masterTap = undefined;
    this.slotTaps = undefined;
    this.specCacheTick = -1;
    this.specCacheTap = undefined;
    this.specScratch.fill(0);
    this.specHolds.clear();
    this.defaultIdle.length = 0;
    this.defaultActive.length = 0;
    this.idleBuckets.clear();
    this.activeBuckets.clear();
    this.visibleIdxScratch.length = 0;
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

  private accentFor(entry: InlineWidgetEntry, filterSlot: number | null): string {
    const idx = entry.slot ?? 0;
    const pal = this.theme.palette;
    const fallback = pal[idx % pal.length];
    if (entry.accent) return this.normalizeColor(entry.accent, fallback);
    if (this.colorCount <= 0) return fallback;
    const evs = this.events;
    const head = this.eventsHead;
    for (let i = evs.length - 1; i >= head; i -= 1) {
      const ev = evs[i];
      const c = ev.c;
      if (!c || c.length === 0) continue;
      if (filterSlot === null || hasVisualSlot(ev, filterSlot)) {
        return this.normalizeColor(c, fallback);
      }
    }
    return fallback;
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
        this.drawMiniSpectrum(ctx, ix, iy, iw, ih, tap, accent, entry.id);
        break;
      case "pianoroll":
        this.drawMiniPianoroll(ctx, ix, iy, iw, ih, filterSlot, accent, fullStage);
        break;
      case "punchcard":
        this.drawMiniPunchcard(ctx, ix, iy, iw, ih, filterSlot, accent, fullStage);
        break;
      case "spiral":
        this.drawMiniSpiral(ctx, ix, iy, iw, ih, filterSlot, accent, fullStage);
        break;
      case "pitchwheel":
        this.drawMiniPitchwheel(ctx, ix, iy, iw, ih, filterSlot, accent, fullStage);
        break;
      case "wordfall":
        this.drawMiniWordfall(ctx, ix, iy, iw, ih, filterSlot, accent, fullStage);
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
      if (Number.isFinite(a) && a > peak) peak = a;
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
    if (peak < 1e-6) {
      ctx.moveTo(x, mid);
      ctx.lineTo(x + w, mid);
      ctx.stroke();
      return;
    }
    const scaleY = h * (fullStage ? 0.42 : 0.44);
    const mapSample = (raw: number): number => {
      const s = raw * gain;
      if (!entry.log) return s;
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
    const baseY = entry.hasPos ? y + h * entry.pos : y + h - 2;
    const maxRise = Math.max(8, baseY - y - 2);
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
      ctx.lineWidth = fullStage ? Math.max(2, entry.thickness) : 1.5;
      ctx.beginPath();
      ctx.moveTo(x, baseY);
      ctx.lineTo(x + w, baseY);
      ctx.stroke();
      return;
    }
    if (this.specCacheTick !== this.frameTick || this.specCacheTap !== tap) {
      if (!computeLogSpectrum(tap, this.specScratch, 0, this.nowFrame)) return;
      this.specCacheTick = this.frameTick;
      this.specCacheTap = tap;
    }
    const bins = this.specScratch;
    let hold = this.specHolds.get(entry.id);
    if (hold === undefined) {
      hold = new Float32Array(LOG_SPEC_BINS);
      this.specHolds.set(entry.id, hold);
    }
    const scale = entry.scale;
    const stepX = w / (LOG_SPEC_BINS - 1);
    ctx.beginPath();
    for (let b = 0; b < LOG_SPEC_BINS; b += 1) {
      const db = bins[b];
      const prev = hold[b] * 0.86;
      const val = db > prev ? db : prev;
      hold[b] = val;
      const amp = Math.min(1, val * scale);
      const px = x + b * stepX;
      const py = baseY - amp * maxRise;
      if (b === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = accent;
    ctx.globalAlpha = fullStage ? 0.92 : 0.96;
    ctx.lineWidth = fullStage ? Math.max(2.2, entry.thickness * 1.15) : entry.thickness;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.stroke();

    // Subtle translucent area fill under the frequency curve for crisp readability.
    ctx.lineTo(x + w, baseY);
    ctx.lineTo(x, baseY);
    ctx.closePath();
    ctx.fillStyle = accent;
    ctx.globalAlpha = fullStage ? 0.14 : 0.22;
    ctx.fill();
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
    if (!tap || tap.length < 64) return;
    if (this.specCacheTick !== this.frameTick || this.specCacheTap !== tap) {
      if (!computeLogSpectrum(tap, this.specScratch, 0, this.nowFrame)) return;
      this.specCacheTick = this.frameTick;
      this.specCacheTap = tap;
    }
    const bins = this.specScratch;

    if (this.spectrumStyle === "bars" || typeof document === "undefined") {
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
    const stepPx = 2;
    let surf = this.waterfallCache.get(widgetId);
    if (!surf) {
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
      surf = { canvas, ctx: wCtx, strip, stripU32, cursor: 0 };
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
        const y0 = WF_120_BOUNDS[b * 2];
        const y1 = WF_120_BOUNDS[b * 2 + 1];
        for (let row = y0; row < y1; row += 1) {
          const off = row * 2;
          stripU32[off] = px;
          stripU32[off + 1] = px;
        }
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

  private flushRectBuckets(
    ctx: CanvasRenderingContext2D,
    defaultBuf: number[],
    accent: string,
    buckets: Map<string, number[]>,
    alpha: number,
    rectH: number,
  ): void {
    let alphaSet = false;
    if (defaultBuf.length > 0) {
      ctx.globalAlpha = alpha;
      alphaSet = true;
      ctx.fillStyle = accent;
      ctx.beginPath();
      for (let j = 0; j < defaultBuf.length; j += 3) {
        ctx.rect(defaultBuf[j], defaultBuf[j + 1], defaultBuf[j + 2], rectH);
      }
      ctx.fill();
      defaultBuf.length = 0;
    }
    if (buckets.size === 0) return;
    for (const [color, buf] of buckets) {
      const len = buf.length;
      if (len === 0) {
        buckets.delete(color);
        continue;
      }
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
    defaultBuf: number[],
    accent: string,
    buckets: Map<string, number[]>,
    cx: number,
    cy: number,
    alpha: number,
    lineWidth: number,
  ): void {
    let styled = false;
    if (defaultBuf.length > 0) {
      ctx.globalAlpha = alpha;
      ctx.lineWidth = lineWidth;
      styled = true;
      ctx.strokeStyle = accent;
      ctx.beginPath();
      for (let j = 0; j < defaultBuf.length; j += 3) {
        const er = defaultBuf[j];
        const a0 = defaultBuf[j + 1];
        ctx.moveTo(cx + Math.cos(a0) * er, cy + Math.sin(a0) * er);
        ctx.arc(cx, cy, er, a0, defaultBuf[j + 2]);
      }
      ctx.stroke();
      defaultBuf.length = 0;
    }
    if (buckets.size === 0) return;
    for (const [color, buf] of buckets) {
      const len = buf.length;
      if (len === 0) {
        buckets.delete(color);
        continue;
      }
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

  private ensureGlobalMidiBounds(): void {
    if (!this.midiDirty) return;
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

  private drawMiniPianoroll(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    filterSlot: number | null,
    accent: string,
    fullStage = false,
  ): void {
    const windowSecs = fullStage ? 4.5 : 3.0;
    const playheadX = x + w * 0.72;
    const pxPerFrame = w / (windowSecs * this.sampleRate);
    const xMax = x + w;
    const now = this.nowFrame;
    const leftFrame = now - (playheadX - x) / pxPerFrame;
    const rightFrame = now + (xMax - playheadX) / pxPerFrame;
    const evs = this.events;
    const startIdx = this.firstEventAtOrAfter(leftFrame - this.maxEventDur);
    const minBarW = fullStage ? 4 : 2.5;

    let minM = 48;
    let maxM = 84;
    const vis = this.visibleIdxScratch;
    vis.length = 0;
    if (filterSlot === null) {
      this.ensureGlobalMidiBounds();
      minM = this.cachedMinMidi;
      maxM = this.cachedMaxMidi;
    } else {
      for (let i = startIdx; i < evs.length; i += 1) {
        const ev = evs[i];
        if (this.eventsMonotonic && ev.f > rightFrame) break;
        if (!hasVisualSlot(ev, filterSlot)) continue;
        const bx = playheadX + (ev.f - now) * pxPerFrame;
        const bw = ev.d * pxPerFrame > minBarW ? ev.d * pxPerFrame : minBarW;
        if (bx + bw < x || bx > xMax) continue;
        vis.push(i);
        const n = ev.n;
        if (n !== undefined) {
          if (n - 3 < minM) minM = Math.floor(n - 3);
          if (n + 3 > maxM) maxM = Math.ceil(n + 3);
        }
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

    const defIdle = this.defaultIdle;
    const defAct = this.defaultActive;
    defIdle.length = 0;
    defAct.length = 0;
    if (filterSlot === null) {
      for (let i = startIdx; i < evs.length; i += 1) {
        const ev = evs[i];
        if (this.eventsMonotonic && ev.f > rightFrame) break;
        const bx = playheadX + (ev.f - now) * pxPerFrame;
        const bw = ev.d * pxPerFrame > minBarW ? ev.d * pxPerFrame : minBarW;
        if (bx + bw < x || bx > xMax) continue;
        const midi = ev.n ?? 60;
        const by = yBase - (midi - minM) * invSpan;
        const active = now >= ev.f && now <= ev.f + ev.d;
        if (!ev.c) {
          (active ? defAct : defIdle).push(bx, by, bw);
        } else {
          pushBucket3(
            active ? this.activeBuckets : this.idleBuckets,
            active ? defAct : defIdle,
            this.normalizeColor(ev.c, accent),
            bx,
            by,
            bw,
          );
        }
      }
    } else {
      for (let k = 0; k < vis.length; k += 1) {
        const ev = evs[vis[k]];
        const bx = playheadX + (ev.f - now) * pxPerFrame;
        const bw = ev.d * pxPerFrame > minBarW ? ev.d * pxPerFrame : minBarW;
        const midi = ev.n ?? 60;
        const by = yBase - (midi - minM) * invSpan;
        const active = now >= ev.f && now <= ev.f + ev.d;
        if (!ev.c) {
          (active ? defAct : defIdle).push(bx, by, bw);
        } else {
          pushBucket3(
            active ? this.activeBuckets : this.idleBuckets,
            active ? defAct : defIdle,
            this.normalizeColor(ev.c, accent),
            bx,
            by,
            bw,
          );
        }
      }
      vis.length = 0;
    }
    this.flushRectBuckets(ctx, defIdle, accent, this.idleBuckets, fullStage ? 0.44 : 0.55, noteH);
    this.flushRectBuckets(ctx, defAct, accent, this.activeBuckets, 1, noteH);
  }

  private drawMiniPunchcard(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    filterSlot: number | null,
    accent: string,
    fullStage = false,
  ): void {
    const windowSecs = fullStage ? 4.5 : 3.0;
    const playheadX = x + w * 0.72;
    const pxPerFrame = w / (windowSecs * this.sampleRate);
    const xMax = x + w;
    const now = this.nowFrame;
    const leftFrame = now - (playheadX - x) / pxPerFrame;
    const rightFrame = now + (xMax - playheadX) / pxPerFrame;
    const evs = this.events;
    const startIdx = this.firstEventAtOrAfter(leftFrame - this.maxEventDur);
    const minBarW = fullStage ? 5 : 3;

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
    const vis = this.visibleIdxScratch;
    vis.length = 0;
    for (let i = startIdx; i < evs.length; i += 1) {
      const ev = evs[i];
      if (this.eventsMonotonic && ev.f > rightFrame) break;
      if (filterSlot !== null && !hasVisualSlot(ev, filterSlot)) continue;
      const bx = playheadX + (ev.f - now) * pxPerFrame;
      const bw = ev.d * pxPerFrame > minBarW ? ev.d * pxPerFrame : minBarW;
      if (bx + bw < x || bx > xMax) continue;
      vis.push(i);
      const n = ev.n;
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
    const defIdle = this.defaultIdle;
    const defAct = this.defaultActive;
    defIdle.length = 0;
    defAct.length = 0;
    for (let k = 0; k < vis.length; k += 1) {
      const ev = evs[vis[k]];
      const bx = playheadX + (ev.f - now) * pxPerFrame;
      const bw = ev.d * pxPerFrame > minBarW ? ev.d * pxPerFrame : minBarW;
      const normY =
        hasPitch && ev.n !== undefined
          ? 1 - (ev.n - minM) * invSpan
          : ((ev.f * 0.0006180339887) % 1) * 0.78 + 0.11;
      const clampedY = normY * innerH;
      const by = y + padY + (clampedY < 0 ? 0 : clampedY > innerH ? innerH : clampedY);
      const active = now >= ev.f && now <= ev.f + ev.d;
      if (!ev.c) {
        (active ? defAct : defIdle).push(bx, by, bw);
      } else {
        pushBucket3(
          active ? this.activeBuckets : this.idleBuckets,
          active ? defAct : defIdle,
          this.normalizeColor(ev.c, accent),
          bx,
          by,
          bw,
        );
      }
    }
    vis.length = 0;
    this.flushRectBuckets(ctx, defIdle, accent, this.idleBuckets, fullStage ? 0.44 : 0.55, barH);
    this.flushRectBuckets(ctx, defAct, accent, this.activeBuckets, 1, barH);
  }

  private drawMiniSpiral(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    filterSlot: number | null,
    accent: string,
    fullStage = false,
  ): void {
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const r = Math.min(w, h) * (fullStage ? 0.44 : 0.42);
    const cycleFrames = this.sampleRate / Math.max(0.05, this.cps);
    const invCycle = 1 / cycleFrames;
    const now = this.nowFrame;
    const phase = (((now * invCycle) % 1) + 1) % 1;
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

    const tau = Math.PI * 2;
    const halfPi = Math.PI * 0.5;
    const evs = this.events;
    const startIdx = this.firstEventAtOrAfter(now - 2 * cycleFrames);
    const maxFuture = now + cycleFrames;
    const defIdle = this.defaultIdle;
    const defAct = this.defaultActive;
    defIdle.length = 0;
    defAct.length = 0;
    for (let i = startIdx; i < evs.length; i += 1) {
      const ev = evs[i];
      if (this.eventsMonotonic && ev.f > maxFuture) break;
      if (filterSlot !== null && !hasVisualSlot(ev, filterSlot)) continue;
      const age = (now - ev.f) * invCycle;
      if (age < -1 || age > 2) continue;
      const er = r * Math.max(0.25, 1 - Math.max(0, age) * 0.35);
      const a0 = ((ev.f * invCycle) % 1) * tau - halfPi;
      const a1 = a0 + Math.min(Math.PI, Math.max(0.12, ev.d * invCycle * tau));
      const active = now >= ev.f && now <= ev.f + ev.d;
      if (!ev.c) {
        (active ? defAct : defIdle).push(er, a0, a1);
      } else {
        pushBucket3(
          active ? this.activeBuckets : this.idleBuckets,
          active ? defAct : defIdle,
          this.normalizeColor(ev.c, accent),
          er,
          a0,
          a1,
        );
      }
    }
    this.flushArcBuckets(
      ctx,
      defIdle,
      accent,
      this.idleBuckets,
      cx,
      cy,
      0.5,
      fullStage ? 3.5 : 1.8,
    );
    this.flushArcBuckets(ctx, defAct, accent, this.activeBuckets, cx, cy, 1, fullStage ? 6.0 : 2.8);
  }

  private drawMiniPitchwheel(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    filterSlot: number | null,
    accent: string,
    fullStage = false,
  ): void {
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const r = Math.min(w, h) * 0.38;
    let mask = 0;
    const now = this.nowFrame;
    const evs = this.events;
    const lookback = this.maxEventDur > 2400 ? this.maxEventDur : 2400;
    const startIdx = this.firstEventAtOrAfter(now - lookback);
    for (let i = startIdx; i < evs.length; i += 1) {
      const ev = evs[i];
      if (this.eventsMonotonic && ev.f > now) break;
      if (ev.n === undefined) continue;
      if (filterSlot !== null && !hasVisualSlot(ev, filterSlot)) continue;
      if (now < ev.f || now > ev.f + (ev.d > 2400 ? ev.d : 2400)) continue;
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
    filterSlot: number | null,
    accent: string,
    fullStage = false,
  ): void {
    const win = (fullStage ? 4.0 : 2.4) * this.sampleRate;
    const invWin = 1 / win;
    const now = this.nowFrame;
    const evs = this.events;
    const head = this.eventsHead;
    const endIdx = this.lastEventAtOrBefore(now);
    ctx.font = fullStage ? "14px ui-monospace, monospace" : "10px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    let lastFill = "";
    let lastAlpha = -1;
    if (fullStage) {
      for (let i = endIdx; i >= head; i -= 1) {
        const ev = evs[i];
        const age = now - ev.f;
        if (age > win) {
          if (this.eventsMonotonic) break;
          continue;
        }
        if (age < 0) continue;
        if (filterSlot !== null && !hasVisualSlot(ev, filterSlot)) continue;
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
            : ((ev.f * 0.0006180339887) % 1) * 0.8 + 0.08;
        ctx.fillText(txt, x + normX * w, y + 18 + frac * (h - 36));
      }
      return;
    }
    let px = x + 4;
    const textY = y + h * 0.55;
    for (let i = endIdx; i >= head && px < x + w - 26; i -= 1) {
      const ev = evs[i];
      const age = now - ev.f;
      if (age > win) {
        if (this.eventsMonotonic) break;
        continue;
      }
      if (age < 0) continue;
      if (filterSlot !== null && !hasVisualSlot(ev, filterSlot)) continue;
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
