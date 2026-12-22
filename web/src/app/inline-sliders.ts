// Inline Rustel Studio-parity draggable sliders covering only the `slider(` prefix
// while leaving `val, min, max, step)` visible, syntax-highlighted, and directly
// editable in place.
//
// Zero first-load bytes (lazy loaded alongside studio-tools), zero inline styles
// (`style-src 'self'` CSP compliant), HiDPI theme-aware Canvas 2D fader pills with
// pointer-captured drag, logarithmic travel for frequency parameters, live pre-eval
// parsing, instant removal on edit, and lock-free DSP updates without re-evaluation.

import type { WidgetInfo } from "../protocol.ts";
import type { EditorInlineWidget } from "./editor.ts";
import { buildByteToUtf16, colorWithAlpha } from "./highlights.ts";
import { listKey } from "./panel-keys.ts";
import { textEdits } from "./score-text.ts";

/** Total inline horizontal footprint of `.ed-inline-slot` (`88px` + `4px` margin). */
export const INLINE_SLIDER_WIDTH = 92;

const SLIDER_CSS =
  ".ed-inline-slot{position:relative;box-sizing:border-box;user-select:none;display:inline-flex;align-items:center;vertical-align:-.2em;width:88px;height:1.08em;margin:0 3px 0 1px;padding:0;background:var(--meter-track);border:1px solid var(--border);border-radius:3px;cursor:ew-resize;pointer-events:auto;outline:0;touch-action:none;-webkit-user-select:none;-webkit-touch-callout:none}" +
  ".ed-inline-slot:hover,.ed-inline-slot:focus-visible,.ed-inline-slot.is-drag{border-color:var(--accent)}" +
  ".ed-slider-cv{pointer-events:none;display:block;width:100%;height:100%}" +
  ".ed-slider-entry{position:absolute;inset:0;box-sizing:border-box;width:100%;height:100%;margin:0;padding:0 4px;border:0;border-radius:2px;outline:0;background:var(--bg);color:var(--fg);font:inherit;font-size:.86em}" +
  ".ed-slider-entry[aria-invalid=true]{color:var(--error)}" +
  ".ed-touch .ed-inline-slot{z-index:5;width:7ch;height:1.22em;margin:0}" +
  '.ed-touch .ed-inline-slot::after{content:"";position:absolute;inset:-6px -4px}';
let sliderSheet: CSSStyleSheet | undefined;
const adoptedSliderRoots = new WeakSet<object>();
function adoptSliderSheet(el: Element): void {
  if (typeof CSSStyleSheet !== "function" || typeof el.getRootNode !== "function") return;
  const root = el.getRootNode() as ShadowRoot | null;
  if (!root || !("adoptedStyleSheets" in root) || adoptedSliderRoots.has(root)) return;
  adoptedSliderRoots.add(root);
  if (!sliderSheet) {
    sliderSheet = new CSSStyleSheet();
    sliderSheet.replaceSync(SLIDER_CSS);
  }
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sliderSheet];
}

const FREQUENCIES = new Set("cutoff ctf lpf lp hcutoff hpf hp bandf bpf bp freq".split(" "));

/** Whether a control hears a frequency, as the transpiler lists them. */
export const isFrequency = (name: string): boolean => FREQUENCIES.has(name.toLowerCase());

interface SliderTheme {
  track: string;
  fill: string;
  accent: string;
  knob: string;
  muted: string;
}

function readSliderTheme(): SliderTheme {
  if (typeof document === "undefined") {
    return {
      track: "#242833",
      fill: "rgba(85, 214, 232, 0.34)",
      accent: "#55d6e8",
      knob: "#e2e7ef",
      muted: "#7b8495",
    };
  }
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;
  const accent = v("--accent", "#55d6e8");
  return {
    track: v("--meter-track", "#242833"),
    fill: colorWithAlpha(accent, 0.36),
    accent,
    knob: v("--meter-fader", v("--fg", "#e2e7ef")),
    muted: v("--muted", "#7b8495"),
  };
}

interface DomSliderSlot {
  wrap: HTMLSpanElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  id: string;
  hovered: boolean;
  dragging: boolean;
  focused: boolean;
  w: number;
  h: number;
  lastTitle: string;
  lastVal: string;
  lastMin: number;
  lastMax: number;
}

export interface InlineSliderEntry {
  id: string;
  /** Bound live DSP slider ID from the last evaluation, or null before evaluation. */
  liveId: string | null;
  label: string;
  /** UTF-16 range of the value literal inside `slider(val, ...)`. */
  from: number;
  to: number;
  /** UTF-16 range of the whole `slider(...)` call. */
  callFrom: number;
  callTo: number;
  value: number;
  initial: number;
  min: number;
  max: number;
  step: number;
  /** True when the slider feeds a frequency parameter (logarithmic travel when min > 0). */
  frequency: boolean;
  formatted: string;
}

/** A slider of the playing score. */
interface PlayingSlider {
  id: string;
  /** Its number in the evaluated text. */
  from: number;
  to: number;
  value: number;
  /** The number that it plays now, when a move changed it. */
  moved?: string;
}

export interface InlineSliderCallbacks {
  /** The score in the editor, and its text now. A page with one score needs neither. */
  scene?(): unknown;
  text?(): string | undefined;
  onLiveValue(sliderId: string, value: number): void;
  onRewriteLiteral(from: number, to: number, formatted: string, coalesceKey?: string): void;
  onRedraw(): void;
  /** Gives the keyboard back to the score, with this range selected. */
  onEditCode?(from: number, to: number): void;
}

/** Key steps closer together than this come from a held key. */
const KEY_RUN_MS = 150;
const KEYS_PER_DOUBLING = 3;
const MAX_KEY_SPEED = 8;

/** How far one notch goes: the step of a coarse slider, and for a fine one a round number of
 * steps near a hundredth of its range. */
function railNotch(min: number, max: number, step: number): number {
  const range = max - min;
  if (range / step <= 200) return step;
  const steps = Math.max(1, range / 100 / step);
  const decade = 10 ** Math.floor(Math.log10(steps));
  const off = (multiple: number) => Math.abs(Math.log((multiple * decade) / steps));
  return [1, 2, 5, 10].reduce((a, b) => (off(b) < off(a) ? b : a)) * decade * step;
}

/** The value `notches` away. A frequency moves by a hundredth of its travel. */
export function railStepped(
  { value, min, max, step }: { value: number; min: number; max: number; step: number },
  log: boolean,
  notches: number,
): number {
  if (log) {
    const ratio = sliderTravelRatio(value, min, max, true) + notches / 100;
    const target = sliderTravelAt(Math.max(0, Math.min(1, ratio)), min, max, true);
    return notches > 0 ? Math.max(target, value + step) : Math.min(target, value - step);
  }
  // A value between two notches goes to the next one.
  const notch = railNotch(min, max, step);
  const steps = min / step;
  const anchor = Math.abs(steps - Math.round(steps)) < 1e-9 ? 0 : min;
  const place = (value - anchor) / notch;
  const stop = Math.round(place);
  const from =
    Math.abs(place - stop) < 1e-6 ? stop : notches > 0 ? Math.floor(place) : Math.ceil(place);
  return anchor + (from + notches) * notch;
}

export function isLogTravel(frequency: boolean, min: number, max: number): boolean {
  return frequency && min > 0 && max > min && Number.isFinite(min) && Number.isFinite(max);
}

/** The step of a slider that gives none: a thousandth of its range, without the binary residue of
 * a difference of decimals. */
const defaultStep = (min: number, max: number): number =>
  Number(((max - min) / 1000).toPrecision(15));

function isValidSliderParams(value: number, min: number, max: number, step: number): boolean {
  return (
    Number.isFinite(min) &&
    Number.isFinite(max) &&
    max > min &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max &&
    Number.isFinite(step) &&
    step > 0
  );
}

function logRange(min: number, max: number): number {
  const rel = (max - min) / min;
  return Number.isFinite(rel) ? Math.log1p(rel) : Math.log(max) - Math.log(min);
}

/** Maps a normalized rail position `[0..1]` to its slider value (linear or logarithmic). */
export function sliderTravelAt(ratio: number, min: number, max: number, log: boolean): number {
  const r = Math.max(0, Math.min(1, ratio));
  if (r === 0) return min;
  if (r === 1) return max;
  if (!log || min <= 0 || max <= min) return min + r * (max - min);
  const exp = r * logRange(min, max);
  const rel = (max - min) / min;
  const val = Number.isFinite(rel) ? min + min * Math.expm1(exp) : Math.exp(Math.log(min) + exp);
  return Math.max(min, Math.min(max, val));
}

/** Maps a slider value into normalized rail position `[0..1]` (linear or logarithmic). */
export function sliderTravelRatio(value: number, min: number, max: number, log: boolean): number {
  if (max <= min) return 0;
  const v = Math.max(min, Math.min(max, value));
  if (!log || min <= 0) return Math.max(0, Math.min(1, (v - min) / (max - min)));
  return Math.max(0, Math.min(1, logRange(min, v) / logRange(min, max)));
}

function decimalPlaces(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const sci = Math.abs(value).toExponential();
  const eIdx = sci.indexOf("e");
  const mantissa = sci.slice(0, eIdx);
  const exp = Number.parseInt(sci.slice(eIdx + 1), 10);
  const dot = mantissa.indexOf(".");
  const frac = dot >= 0 ? mantissa.length - dot - 1 : 0;
  return Math.max(0, Math.min(6, frac - exp));
}

/** Formats a slider number cleanly to match its step precision without float noise. */
export function formatSliderValue(value: number, step: number): string {
  if (!Number.isFinite(value)) return "0";
  let decimals = 2;
  if (step > 0 && Number.isFinite(step)) {
    if (step >= 1 && Math.abs(step - Math.round(step)) < 1e-9) {
      decimals = 0;
    } else {
      decimals = Math.min(6, decimalPlaces(step));
    }
  }
  const fixed = value.toFixed(decimals);
  if (decimals === 0) return fixed === "-0" ? "0" : fixed;
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
  return trimmed === "-0" ? "0" : trimmed;
}

/** Clamps and snaps `raw` into `[min, max]` starting from `min`. */
export function snapSliderValue(raw: number, min: number, max: number, step: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  const clamped = Number.isFinite(raw) ? Math.max(lo, Math.min(hi, raw)) : lo;
  if (!(step > 0)) return clamped;
  const pos = (clamped - lo) / step;
  if (!Number.isFinite(pos)) return clamped;
  const lower = Math.floor(pos);
  const frac = pos - lower;
  const roundoff = Math.min(0.125, Number.EPSILON * Math.max(1, Math.abs(pos)) * 4);
  let steps = frac >= 0.5 || Math.abs(frac - 0.5) <= roundoff ? lower + 1 : lower;
  const dec = Math.min(6, Math.max(decimalPlaces(lo), decimalPlaces(step)));
  let snapped = Number((lo + steps * step).toFixed(dec));
  if (snapped > hi) {
    steps = Math.max(0, steps - 1);
    snapped = Number((lo + steps * step).toFixed(dec));
  }
  return Math.max(lo, Math.min(hi, snapped));
}

/** Remaps UTF-16 ranges of tracked sliders after an editor splice `[editFrom, editTo) -> insertLen`. */
export function remapSlidersOnEdit(
  entries: InlineSliderEntry[],
  editFrom: number,
  editTo: number,
  insertLen: number,
  skipIndex = -1,
): void {
  const delta = insertLen - (editTo - editFrom);
  if (delta === 0) return;
  for (let i = 0; i < entries.length; i += 1) {
    if (i === skipIndex) continue;
    const e = entries[i];
    if (editTo <= e.callFrom) {
      e.from += delta;
      e.to += delta;
      e.callFrom += delta;
      e.callTo += delta;
    } else if (editTo <= e.from) {
      e.from += delta;
      e.to += delta;
      if (editFrom < e.callTo) e.callTo += delta;
    } else if (editFrom >= e.to && editTo <= e.callTo) {
      e.callTo += delta;
    }
  }
}

function isIdentChar(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36
  );
}

const NUM_RE = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const SLIDER_SCAN_RE = /\/\/|\/\*|["'`]|\bslider(?=[ \t]*\()/g;

function skipQuotedEnd(text: string, open: number, quote: string): number {
  const len = text.length;
  const multi = quote === "`";
  let p = open + 1;
  while (p < len) {
    const nextQ = text.indexOf(quote, p);
    const nextNl = multi ? -1 : text.indexOf("\n", p);
    let stop = nextQ;
    if (nextNl >= 0 && (stop < 0 || nextNl < stop)) stop = nextNl;
    if (stop < 0) return len;
    let bs = stop - 1;
    while (bs > open && text.charCodeAt(bs) === 92) bs -= 1;
    if (((stop - 1 - bs) & 1) === 0) return stop + 1;
    p = stop + 1;
  }
  return len;
}

export interface ParsedSliderCall {
  callFrom: number;
  callTo: number;
  from: number;
  to: number;
  value: number;
  min: number;
  max: number;
  step: number;
  frequency: boolean;
}

/** Parses well-formed `slider(val[, min[, max[, step]]])` calls directly from score text. */
export function parseSlidersFromText(text: string): ParsedSliderCall[] {
  if (!text.includes("slider")) return [];
  const out: ParsedSliderCall[] = [];
  const len = text.length;
  SLIDER_SCAN_RE.lastIndex = 0;

  let m = SLIDER_SCAN_RE.exec(text);
  while (m !== null) {
    const at = m.index;
    const tok = m[0];
    // Skip comments and strings cleanly so commented-out sliders never spawn pills.
    if (tok === "//") {
      const nl = text.indexOf("\n", at + 2);
      if (nl < 0) break;
      SLIDER_SCAN_RE.lastIndex = nl + 1;
      m = SLIDER_SCAN_RE.exec(text);
      continue;
    }
    if (tok === "/*") {
      const end = text.indexOf("*/", at + 2);
      if (end < 0) break;
      SLIDER_SCAN_RE.lastIndex = end + 2;
      m = SLIDER_SCAN_RE.exec(text);
      continue;
    }
    if (tok.length === 1) {
      SLIDER_SCAN_RE.lastIndex = skipQuotedEnd(text, at, tok);
      m = SLIDER_SCAN_RE.exec(text);
      continue;
    }

    // Match word `slider` followed by `(` (reject `$slider(...)`).
    const callFrom = at;
    if (callFrom > 0 && isIdentChar(text.charCodeAt(callFrom - 1))) {
      m = SLIDER_SCAN_RE.exec(text);
      continue;
    }
    let p = callFrom + 6;
    while (p < len && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p += 1;
    if (p >= len || text.charCodeAt(p) !== 40) {
      m = SLIDER_SCAN_RE.exec(text);
      continue;
    }
    p += 1; // past `(`
    // Parse up to 4 numeric literal arguments inside single-line `slider(...)`.
    const nums: { from: number; to: number; val: number }[] = [];
    let valid = true;
    let closePos = -1;
    while (p < len) {
      while (p < len && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p += 1;
      if (p < len && text.charCodeAt(p) === 41) {
        closePos = p;
        break;
      }
      NUM_RE.lastIndex = p;
      const nm = NUM_RE.exec(text);
      if (nm === null) {
        valid = false;
        break;
      }
      const val = Number(nm[0]);
      if (!Number.isFinite(val)) {
        valid = false;
        break;
      }
      nums.push({ from: p, to: p + nm[0].length, val });
      p += nm[0].length;
      while (p < len && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p += 1;
      if (p < len && text.charCodeAt(p) === 44) {
        p += 1;
        if (nums.length >= 4) {
          valid = false;
          break;
        }
        continue;
      }
      if (p < len && text.charCodeAt(p) === 41) {
        closePos = p;
        break;
      }
      valid = false;
      break;
    }

    if (valid && closePos > callFrom && nums.length >= 1) {
      const value = nums[0].val;
      const min = nums.length >= 2 ? nums[1].val : 0;
      const max = nums.length >= 3 ? nums[2].val : 1;
      const step = nums.length >= 4 ? nums[3].val : defaultStep(min, max);
      if (isValidSliderParams(value, min, max, step)) {
        // Detect enclosing frequency callee (e.g. `.lpf(slider(...))`) for logarithmic travel.
        let b = callFrom - 1;
        while (b >= 0 && text.charCodeAt(b) <= 32) b -= 1;
        let frequency = false;
        if (b >= 0 && text.charCodeAt(b) === 40) {
          b -= 1;
          while (b >= 0 && text.charCodeAt(b) <= 32) b -= 1;
          const endName = b + 1;
          while (b >= 0 && isIdentChar(text.charCodeAt(b))) b -= 1;
          const callee = text.slice(b + 1, endName);
          frequency = isFrequency(callee);
        }
        out.push({
          callFrom,
          callTo: closePos + 1,
          from: nums[0].from,
          to: nums[0].to,
          value,
          min,
          max,
          step,
          frequency,
        });
      }
      SLIDER_SCAN_RE.lastIndex = closePos + 1;
    }
    m = SLIDER_SCAN_RE.exec(text);
  }

  return out;
}

export class InlineSliderManager {
  private entries: InlineSliderEntry[] = [];
  private readonly domSlots = new Map<string, DomSliderSlot>();
  private readonly slotByWrap = new WeakMap<Element, DomSliderSlot>();
  private readonly slotRo: ResizeObserver | null =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver((entries) => {
          for (let i = 0; i < entries.length; i += 1) {
            const entry = entries[i];
            const slot = this.slotByWrap.get(entry.target);
            if (slot === undefined) continue;
            const w = Math.round(entry.contentRect.width);
            const h = Math.round(entry.contentRect.height);
            if (w <= 0 || h <= 0) continue;
            const nw = Math.max(40, w);
            const nh = Math.max(12, h);
            if (nw !== slot.w || nh !== slot.h) {
              slot.w = nw;
              slot.h = nh;
              const idx = this.entryIndexById(slot.id);
              if (idx >= 0) this.paintSlot(this.entries[idx]);
            }
          }
        })
      : null;
  /** The score of the sliders, and the text that their places are in. */
  private scene: unknown;
  private text = "";
  /** What the last evaluation made of the score. */
  private evaluated: { text: string; entries: InlineSliderEntry[] } = { text: "", entries: [] };
  private playing = new Map<string, PlayingSlider>();
  private internalRewrite = false;
  private theme: SliderTheme = readSliderTheme();
  private readonly cb: InlineSliderCallbacks;

  constructor(cb: InlineSliderCallbacks) {
    this.cb = cb;
  }

  isRewriting(): boolean {
    return this.internalRewrite;
  }

  refreshTheme(): void {
    this.theme = readSliderTheme();
    for (let i = 0; i < this.entries.length; i += 1) {
      this.paintSlot(this.entries[i]);
    }
  }

  private entryIndexById(id: string): number {
    for (let i = 0; i < this.entries.length; i += 1) {
      if (this.entries[i].id === id) return i;
    }
    return -1;
  }

  /** Whether the score of the sliders is in the editor. Brings them to its text of now. */
  private inEditor(): boolean {
    if (this.cb.scene?.() !== this.scene) return false;
    this.follow(this.cb.text?.() ?? this.text);
    return true;
  }

  /** The place of a slider that a hand can move. */
  private liveIndex(id: string): number {
    return this.inEditor() ? this.entryIndexById(id) : -1;
  }

  /** Takes the sliders along to a newer text of their score. */
  private follow(text: string): boolean {
    if (text === this.text) return false;
    if (this.entries.length > 0) {
      for (const { from, to, insertLen } of textEdits(this.text, text)) {
        remapSlidersOnEdit(this.entries, from, to, insertLen);
      }
    }
    this.text = text;
    return this.syncFromText(text);
  }

  /** Puts each slider of the last evaluation where `text` has it. */
  private place(text: string): void {
    this.entries = this.evaluated.entries.map((e) => ({ ...e }));
    this.text = this.evaluated.text;
    this.follow(text);
  }

  /** Lets the sound play the number that the text has. */
  private play(e: InlineSliderEntry): void {
    const slider = this.playing.get(e.id);
    if (slider === undefined || slider.value === e.value) return;
    slider.value = e.value;
    slider.moved = e.formatted;
    this.cb.onLiveValue(slider.id, e.value);
  }

  /** The text of the last evaluation, with the numbers that its sliders play now. */
  playingText(): string {
    let { text } = this.evaluated;
    for (const s of [...this.playing.values()].sort((a, b) => b.from - a.from)) {
      if (s.moved !== undefined) text = text.slice(0, s.from) + s.moved + text.slice(s.to);
    }
    return text;
  }

  private ratioOf(e: InlineSliderEntry): number {
    return sliderTravelRatio(e.value, e.min, e.max, isLogTravel(e.frequency, e.min, e.max));
  }

  private paintSlot(entry: InlineSliderEntry): void {
    const slot = this.domSlots.get(entry.id);
    if (slot === undefined) return;
    adoptSliderSheet(slot.wrap);
    const isLog = isLogTravel(entry.frequency, entry.min, entry.max);
    if (slot.lastMin !== entry.min) {
      slot.lastMin = entry.min;
      slot.wrap.setAttribute("aria-valuemin", String(entry.min));
    }
    if (slot.lastMax !== entry.max) {
      slot.lastMax = entry.max;
      slot.wrap.setAttribute("aria-valuemax", String(entry.max));
    }
    if (slot.lastVal !== entry.formatted) {
      slot.lastVal = entry.formatted;
      slot.wrap.setAttribute("aria-valuenow", entry.formatted);
      const label = entry.label ? `${entry.label}: ` : "";
      const scaleHint = isLog ? " · log" : "";
      const nextTitle = `${label}${entry.formatted} [${entry.min}..${entry.max}${scaleHint}] · drag · Shift fine · wheel · dbl-click reset · ←/→ · Enter value · Esc score`;
      if (nextTitle !== slot.lastTitle) {
        slot.lastTitle = nextTitle;
        slot.wrap.title = nextTitle;
      }
    }
    slot.wrap.classList.toggle("is-drag", slot.dragging);

    const ctx = slot.ctx;
    if (ctx === null) return;
    const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    if (slot.w === 0 || (this.slotRo === null && !slot.dragging)) {
      const cw = Math.round(slot.wrap.clientWidth);
      const ch = Math.round(slot.wrap.clientHeight);
      if (cw > 0) slot.w = Math.max(40, cw);
      if (ch > 0) slot.h = Math.max(12, ch);
    }
    const w = slot.w || 86;
    const h = slot.h || 15;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (slot.canvas.width !== pw || slot.canvas.height !== ph) {
      slot.canvas.width = pw;
      slot.canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const ratio = this.ratioOf(entry);
    const padX = 5;
    const trackW = w - padX * 2;
    const midY = h * 0.5;
    const knobX = padX + ratio * trackW;

    // Subtle track rail
    ctx.fillStyle = this.theme.muted;
    ctx.globalAlpha = 0.35;
    ctx.fillRect(padX, midY - 1, trackW, 2);

    // Subtle log-scale tick dots on frequency sliders
    if (isLog) {
      ctx.globalAlpha = 0.4;
      for (const frac of [0.25, 0.5, 0.75]) {
        ctx.fillRect(Math.round(padX + frac * trackW), midY - 3, 1, 6);
      }
    }

    // Active filled range up to knob
    const fillW = Math.max(0, knobX - padX);
    if (fillW > 0.5) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = this.theme.fill;
      ctx.fillRect(1, 1, knobX - 1, h - 2);
      ctx.fillStyle = this.theme.accent;
      ctx.fillRect(padX, midY - 1.5, fillW, 3);
    }

    // Crisp vertical knob bar (widens slightly when hovered/dragged/focused)
    const active = slot.dragging || slot.hovered || slot.focused;
    const kw = active ? 4 : 3;
    const kh = active ? h - 3 : h - 5;
    ctx.globalAlpha = 1;
    ctx.fillStyle = active ? this.theme.knob : this.theme.accent;
    ctx.fillRect(Math.round(knobX - kw * 0.5), Math.round(midY - kh * 0.5), kw, kh);
  }

  private ensureDomSlot(entry: InlineSliderEntry): DomSliderSlot {
    const existing = this.domSlots.get(entry.id);
    if (existing !== undefined) {
      this.paintSlot(entry);
      return existing;
    }

    const wrap = document.createElement("span");
    wrap.className = "ed-inline-slot";
    wrap.dataset.sliderId = entry.id;
    wrap.setAttribute("contenteditable", "false");
    wrap.setAttribute("role", "slider");
    wrap.setAttribute("aria-label", entry.label || "slider");
    wrap.tabIndex = 0;

    const canvas = document.createElement("canvas");
    canvas.className = "ed-slider-cv";
    wrap.append(canvas);
    queueMicrotask(() => adoptSliderSheet(wrap));

    const slot: DomSliderSlot = {
      wrap,
      canvas,
      ctx: canvas.getContext("2d"),
      id: entry.id,
      hovered: false,
      dragging: false,
      focused: false,
      w: 0,
      h: 0,
      lastTitle: "",
      lastVal: "",
      lastMin: Number.NaN,
      lastMax: Number.NaN,
    };
    this.slotByWrap.set(wrap, slot);
    this.slotRo?.observe(wrap);

    let trackLeft = 0;
    let trackW = 76;
    let fineAnchorX = 0;
    let fineAnchorRatio = 0;
    let wasFine = false;
    let downX = 0;
    let activePointerId: number | null = null;
    let touchMoved = false;
    let lastTouchTapMs = 0;
    let lastTouchTapX = 0;

    const ratioFromClientX = (clientX: number, fine: boolean, cur: InlineSliderEntry): number => {
      if (fine !== wasFine) {
        fineAnchorX = clientX;
        fineAnchorRatio = this.ratioOf(cur);
        wasFine = fine;
      }
      if (fine) {
        const dx = (clientX - fineAnchorX) / Math.max(1, trackW);
        return Math.max(0, Math.min(1, fineAnchorRatio + dx * 0.1));
      }
      return Math.max(0, Math.min(1, (clientX - trackLeft) / Math.max(1, trackW)));
    };

    wrap.addEventListener("pointerenter", () => {
      slot.hovered = true;
      const idx = this.entryIndexById(slot.id);
      if (idx >= 0) this.paintSlot(this.entries[idx]);
    });
    wrap.addEventListener("pointerleave", () => {
      slot.hovered = false;
      const idx = this.entryIndexById(slot.id);
      if (idx >= 0) this.paintSlot(this.entries[idx]);
    });
    wrap.addEventListener("focus", () => {
      slot.focused = true;
      const idx = this.entryIndexById(slot.id);
      if (idx >= 0) this.paintSlot(this.entries[idx]);
    });
    wrap.addEventListener("blur", () => {
      slot.focused = false;
      const idx = this.entryIndexById(slot.id);
      if (idx >= 0) this.paintSlot(this.entries[idx]);
    });
    wrap.addEventListener("mousedown", (e) => e.stopPropagation());
    wrap.addEventListener("click", (e) => e.stopPropagation());
    wrap.addEventListener("touchstart", (e) => e.stopPropagation(), { passive: true });

    wrap.addEventListener("pointerdown", (e) => {
      if ((e.button ?? 0) !== 0 || slot.dragging) return;
      e.preventDefault();
      e.stopPropagation();
      const idx = this.liveIndex(slot.id);
      if (idx < 0) return;
      const cur = this.entries[idx];
      // Snapshot track geometry once on press so digit length edits never shift the drag rail.
      const rect = wrap.getBoundingClientRect();
      trackLeft = rect.left + 5;
      trackW = Math.max(12, rect.width - 10);
      if (rect.width > 0) slot.w = Math.max(40, Math.round(rect.width));
      if (rect.height > 0) slot.h = Math.max(12, Math.round(rect.height));
      if (
        e.pointerType === "touch" &&
        performance.now() - lastTouchTapMs <= 320 &&
        Math.abs(e.clientX - lastTouchTapX) <= 18
      ) {
        lastTouchTapMs = 0;
        this.applyValue(idx, cur.initial, true);
        return;
      }
      downX = e.clientX;
      touchMoved = false;
      slot.dragging = true;
      activePointerId = e.pointerId;
      wasFine = e.shiftKey || e.altKey;
      fineAnchorX = e.clientX;
      fineAnchorRatio = this.ratioOf(cur);
      try {
        wrap.setPointerCapture(e.pointerId);
      } catch {}
      if (e.pointerType !== "touch") wrap.focus({ preventScroll: true });
      const ratio = wasFine
        ? fineAnchorRatio
        : Math.max(0, Math.min(1, (e.clientX - trackLeft) / trackW));
      const log = isLogTravel(cur.frequency, cur.min, cur.max);
      const target = sliderTravelAt(ratio, cur.min, cur.max, log);
      this.applyValue(idx, target, true);
      this.paintSlot(cur);
    });

    wrap.addEventListener("pointermove", (e) => {
      if (!slot.dragging || e.pointerId !== activePointerId) return;
      e.preventDefault();
      e.stopPropagation();
      if (Math.abs(e.clientX - downX) > 6) touchMoved = true;
      const idx = this.liveIndex(slot.id);
      if (idx < 0) return;
      const cur = this.entries[idx];
      const fine = e.shiftKey || e.altKey;
      const ratio = ratioFromClientX(e.clientX, fine, cur);
      const log = isLogTravel(cur.frequency, cur.min, cur.max);
      const target = sliderTravelAt(ratio, cur.min, cur.max, log);
      this.applyValue(idx, target, true);
    });

    const endDrag = (e: PointerEvent, allowTap = false) => {
      if (!slot.dragging || e.pointerId !== activePointerId) return;
      slot.dragging = false;
      activePointerId = null;
      if (allowTap && e.pointerType === "touch" && !touchMoved) {
        lastTouchTapMs = performance.now();
        lastTouchTapX = downX;
      }
      try {
        if (wrap.hasPointerCapture?.(e.pointerId) !== false) {
          wrap.releasePointerCapture?.(e.pointerId);
        }
      } catch {}
      const idx = this.entryIndexById(slot.id);
      if (idx >= 0) this.paintSlot(this.entries[idx]);
    };
    wrap.addEventListener("pointerup", (e) => endDrag(e, true));
    wrap.addEventListener("pointercancel", (e) => endDrag(e));
    wrap.addEventListener("lostpointercapture", (e) => endDrag(e));

    wrap.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const idx = this.liveIndex(slot.id);
      if (idx < 0) return;
      this.applyValue(idx, this.entries[idx].initial, true);
    });

    wrap.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        // Shift turns the wheel sideways in some browsers.
        const by = e.deltaY || e.deltaX;
        if (by === 0) return;
        this.nudgeIndex(this.liveIndex(slot.id), by < 0 ? 1 : -1, e.shiftKey || e.altKey);
      },
      { passive: false },
    );

    wrap.addEventListener("keydown", (e) => {
      if (e.target === wrap && this.slotKey(slot, e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    });

    this.domSlots.set(entry.id, slot);
    this.paintSlot(entry);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        const idx = this.entryIndexById(slot.id);
        if (idx >= 0) this.paintSlot(this.entries[idx]);
      });
    }
    return slot;
  }

  private stepped(e: InlineSliderEntry, notches: number): number {
    return railStepped(e, isLogTravel(e.frequency, e.min, e.max), notches);
  }

  private nudgeIndex(idx: number, dir: 1 | -1, fine: boolean): void {
    const e = this.entries[idx];
    if (e === undefined) return;
    this.applyValue(idx, fine ? e.value + dir * e.step : this.stepped(e, dir), true);
  }

  private keyRun = { id: "", dir: 0, at: 0, count: 0 };

  /** How many notches one key goes. A held key speeds up. */
  private keyNotches(id: string, dir: number): number {
    const at = performance.now();
    const run = this.keyRun;
    const held = run.id === id && run.dir === dir && at - run.at <= KEY_RUN_MS;
    this.keyRun = { id, dir, at, count: held ? run.count + 1 : 0 };
    return dir * Math.min(MAX_KEY_SPEED, 2 ** Math.floor(this.keyRun.count / KEYS_PER_DOUBLING));
  }

  /** The keys of the slider that has the keyboard. False leaves the key to the app. */
  private slotKey(slot: DomSliderSlot, event: KeyboardEvent): boolean {
    const idx = this.liveIndex(slot.id);
    const cur = this.entries[idx];
    if (cur === undefined || event.ctrlKey || event.metaKey || event.altKey) return false;
    const key = listKey(event);
    const dir = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
    if (dir !== 0) {
      const notches = this.keyNotches(cur.id, dir);
      const next = event.shiftKey ? cur.value + notches * cur.step : this.stepped(cur, notches);
      this.applyValue(idx, next, true);
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      const order = [...this.entries].sort((a, b) => a.callFrom - b.callFrom);
      const at = order.indexOf(cur) + (key === "ArrowDown" ? 1 : -1) + order.length;
      this.focusEntry(order[at % order.length]);
    } else if (key === "Home" || key === "End") {
      this.applyValue(idx, key === "Home" ? cur.min : cur.max, true);
    } else if (key === "Backspace" || key === "Delete") {
      this.applyValue(idx, cur.initial, true);
    } else if (key === "Enter") this.openEntry(slot, cur.formatted, true);
    else if (/^[-.\d]$/.test(key)) this.openEntry(slot, key, false);
    else if (key === "Escape") this.cb.onEditCode?.(cur.callFrom, cur.callFrom);
    else return false;
    return true;
  }

  /** Opens a field over the slider to type its exact value. */
  private openEntry(slot: DomSliderSlot, text: string, selectAll = false): void {
    const input = document.createElement("input");
    input.className = "ed-slider-entry";
    input.inputMode = "decimal";
    input.setAttribute("aria-label", "slider value");
    input.value = text;
    let open = true;
    const close = (keep: boolean, returnFocus: boolean): void => {
      if (!open) return;
      const value = input.value.trim() === "" ? Number.NaN : Number(input.value);
      if (keep && !Number.isFinite(value)) {
        input.setAttribute("aria-invalid", "true");
        return;
      }
      open = false;
      input.remove();
      if (returnFocus) slot.wrap.focus({ preventScroll: true });
      const cur = this.entries[this.liveIndex(slot.id)];
      if (keep && cur !== undefined) this.setBounds(cur.id, value, cur.min, cur.max, cur.step);
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" || e.key === "Escape") {
        e.preventDefault();
        close(e.key === "Enter", true);
      }
    });
    input.addEventListener("pointerdown", (e) => e.stopPropagation());
    input.addEventListener("blur", () => close(false, false));
    slot.wrap.append(input);
    input.focus({ preventScroll: true });
    if (selectAll) input.select();
  }

  private focusEntry(entry: InlineSliderEntry): void {
    const wrap = this.domSlots.get(entry.id)?.wrap;
    wrap?.focus({ preventScroll: true });
    wrap?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  /** Gives the keyboard to the slider at `caret`, or to the nearest one: by lines first. False
   * without a slider. */
  focusNear(caret: number, text: string): boolean {
    if (!this.inEditor()) return false;
    const rows = (from: number, to: number) => text.slice(from, to).split("\n").length - 1;
    let best: { entry: InlineSliderEntry; lines: number; chars: number } | undefined;
    for (const entry of this.entries) {
      const { callFrom, callTo } = entry;
      const before = caret < callFrom;
      const [a, b] = before ? [caret, callFrom] : [Math.min(callTo, caret), caret];
      const [lines, chars] = [rows(a, b), b - a];
      if (!best || lines < best.lines || (lines === best.lines && chars < best.chars)) {
        best = { entry, lines, chars };
      }
    }
    if (best) this.focusEntry(best.entry);
    return best !== undefined;
  }

  /** Keeps hidden fallback slider inputs synced (inline sliders render directly in code on all devices). */
  renderFallbackBar(
    slidersBar: HTMLElement,
    widgets: readonly WidgetInfo[],
    onDirectValue: (sliderId: string, value: number) => void,
  ): void {
    const sliders = widgets.filter((w) => w.widget_type === "slider");
    slidersBar.replaceChildren();
    slidersBar.hidden = true;
    for (const w of sliders) {
      const min = w.min ?? 0;
      const max = w.max ?? 1;
      const step = w.step ?? defaultStep(min, max);
      const parsedInitial = Number(w.value ?? (min + max) / 2);
      const initial = Number.isFinite(parsedInitial) ? parsedInitial : min;
      const entry = this.entries.find((e) => e.liveId === w.id || e.id === w.id);
      const label = w.label || w.id;
      const log = isLogTravel(entry?.frequency ?? isFrequency(label), min, max);
      const group = document.createElement("label");
      group.className = "slider-chip";
      const title = document.createElement("span");
      title.className = "slider-name";
      title.textContent = label;
      const input = document.createElement("input");
      input.type = "range";
      input.setAttribute("aria-label", label);
      const readout = document.createElement("span");
      readout.className = "slider-val";
      if (log) {
        input.min = "0";
        input.max = "1000";
        input.step = "1";
        input.value = String(Math.round(sliderTravelRatio(initial, min, max, true) * 1000));
        input.dataset.log = "1";
      } else {
        input.min = String(min);
        input.max = String(max);
        input.step = String(step > 0 ? step : "any");
        input.value = String(initial);
      }
      const syncReadout = (val: number) => {
        const text = formatSliderValue(val, step);
        readout.textContent = text;
        input.setAttribute("aria-valuetext", text);
      };
      syncReadout(initial);
      input.addEventListener("input", () => {
        const raw = log
          ? sliderTravelAt(Number(input.value) / 1000, min, max, true)
          : Number(input.value);
        const val = log ? snapSliderValue(raw, min, max, step) : raw;
        syncReadout(val);
        if (!this.setById(w.id, val, true)) onDirectValue(w.id, val);
      });
      group.append(title, input, readout);
      slidersBar.append(group);
    }
  }

  /** Returns live DOM pills covering only `slider(` so `val, min, max, step)` stay editable text. */
  getEditorWidgets(): EditorInlineWidget[] {
    if (typeof document === "undefined" || !this.inEditor()) return [];
    const alive = new Set<string>();
    const out: EditorInlineWidget[] = [];
    for (let i = 0; i < this.entries.length; i += 1) {
      const e = this.entries[i];
      alive.add(e.id);
      const slot = this.ensureDomSlot(e);
      out.push({
        id: e.id,
        offset: e.callFrom,
        endOffset: Math.min(e.from, e.callFrom + 7),
        deleteEndOffset: e.callTo,
        el: slot.wrap,
        widthPx: INLINE_SLIDER_WIDTH,
      });
    }
    for (const [id, dead] of this.domSlots) {
      if (!alive.has(id)) {
        this.slotRo?.unobserve(dead.wrap);
        this.domSlots.delete(id);
      }
    }
    return out;
  }

  /** Syncs ONLY already-evaluated sliders against edited text; drops deleted or invalid calls immediately. */
  syncFromText(sourceText: string): boolean {
    if (this.entries.length === 0) return false;
    const parsed = parseSlidersFromText(sourceText);
    if (parsed.length === 0) {
      this.entries = [];
      return true;
    }
    const parsedByCall = new Map<number, ParsedSliderCall>();
    for (let i = 0; i < parsed.length; i += 1) {
      parsedByCall.set(parsed[i].callFrom, parsed[i]);
    }
    const next: InlineSliderEntry[] = [];
    let changed = false;
    for (let i = 0; i < this.entries.length; i += 1) {
      const prev = this.entries[i];
      const p = parsedByCall.get(prev.callFrom);
      if (p === undefined || !isValidSliderParams(p.value, p.min, p.max, p.step)) {
        changed = true;
        continue;
      }
      const formatted = String(p.value);
      const entry: InlineSliderEntry = {
        id: prev.id,
        liveId: prev.liveId,
        label: prev.label,
        from: p.from,
        to: p.to,
        callFrom: p.callFrom,
        callTo: p.callTo,
        value: p.value,
        initial: prev.initial,
        min: p.min,
        max: p.max,
        step: p.step,
        frequency: prev.frequency || p.frequency,
        formatted,
      };
      if (
        prev.callFrom !== entry.callFrom ||
        prev.from !== entry.from ||
        prev.callTo !== entry.callTo
      ) {
        changed = true;
      }
      if (
        prev.value !== entry.value ||
        prev.min !== entry.min ||
        prev.max !== entry.max ||
        prev.step !== entry.step ||
        prev.frequency !== entry.frequency ||
        prev.formatted !== entry.formatted
      ) {
        this.paintSlot(entry);
      }
      next.push(entry);
    }
    if (next.length !== this.entries.length) changed = true;
    this.entries = next;
    return changed;
  }

  /** Takes the sliders of an evaluation of `sourceText`, a text of `scene`. */
  setWidgets(rawWidgets: readonly WidgetInfo[], sourceText: string, scene?: unknown): void {
    // The numbers that the score shows and the sound plays.
    const heard = new Map<number, number>();
    if (scene === this.scene && this.inEditor()) {
      for (const e of this.entries) {
        if (this.playing.get(e.id)?.value === e.value) heard.set(e.callFrom, e.value);
      }
    }
    this.playing.clear();
    const map = buildByteToUtf16(sourceText);
    const maxByte = map === null ? sourceText.length : map.length - 1;
    const toUtf16 = (b: number) => {
      const clamped = Math.max(0, Math.min(b, maxByte));
      return map === null ? clamped : map[clamped];
    };

    const next: InlineSliderEntry[] = [];
    for (let i = 0; i < rawWidgets.length; i += 1) {
      const w = rawWidgets[i];
      if (w.widget_type !== "slider") continue;
      const min = w.min ?? 0;
      const max = w.max ?? 1;
      const step = w.step ?? defaultStep(min, max);
      const initial = Number(w.value);
      if (!isValidSliderParams(initial, min, max, step)) continue;
      const from = toUtf16(w.from);
      const to = toUtf16(w.to);
      const callFrom = toUtf16(w.call_from ?? w.from);
      const callTo = toUtf16(w.call_to ?? w.to);
      const entry: InlineSliderEntry = {
        id: w.id,
        liveId: w.id,
        label: w.label || "",
        from,
        to,
        callFrom,
        callTo,
        value: initial,
        initial,
        min,
        max,
        step,
        frequency: Boolean(w.frequency),
        formatted: String(initial),
      };
      next.push(entry);
      this.playing.set(w.id, { id: w.id, from, to, value: initial });
      this.paintSlot(entry);
    }
    this.scene = scene;
    this.evaluated = { text: sourceText, entries: next };
    this.place(sourceText);
    // A hand that moved a slider while the score was on its way still holds it.
    if (this.inEditor()) {
      for (const e of this.entries) if (heard.get(e.callFrom) === e.value) this.play(e);
    }
  }

  hasSliders(): boolean {
    return this.entries.length > 0;
  }

  getEntries(): readonly InlineSliderEntry[] {
    return this.entries;
  }

  /** Keeps evaluated slider UTF-16 spans synced on user edits and drops deleted/invalid sliders
   * immediately. A number that an undo or a redo brings back plays at once. True when the pills
   * have to be set again. */
  onEdit(from: number, to: number, insertLen: number, newText?: string, history = false): boolean {
    if (this.cb.scene?.() !== this.scene) return false;
    const { text } = this;
    if (newText !== undefined) this.text = newText;
    if (this.internalRewrite) return false;
    const shown = new Map(history ? this.entries.map((e) => [e.id, e.value]) : []);
    let changed: boolean;
    if (newText !== undefined && text.length + insertLen - (to - from) !== newText.length) {
      // The editor took a whole new text since the last edit.
      this.text = text;
      changed = this.follow(newText);
    } else {
      changed = this.shift(from, to, insertLen, newText);
    }
    if (history && newText !== undefined) {
      if (this.entries.length < this.evaluated.entries.length) {
        this.place(newText);
        changed = true;
      }
      for (const e of this.entries) if (shown.get(e.id) !== e.value) this.play(e);
    }
    return changed;
  }

  private shift(from: number, to: number, insertLen: number, newText?: string): boolean {
    if (this.entries.length === 0) return false;
    let canSkipRescan = to === from && insertLen > 0 && newText !== undefined;
    if (canSkipRescan) {
      for (let i = 0; i < this.entries.length; i += 1) {
        const e = this.entries[i];
        if (from >= e.callFrom - 1 && from <= e.callTo + 1) {
          canSkipRescan = false;
          break;
        }
      }
    }
    if (canSkipRescan && newText !== undefined) {
      const end = Math.min(newText.length, from + insertLen);
      for (let i = from; i < end; i += 1) {
        const c = newText.charCodeAt(i);
        // Comment, string, escape, or newline delimiters can change lexical visibility of sliders.
        if (
          c === 47 ||
          c === 42 ||
          c === 34 ||
          c === 39 ||
          c === 96 ||
          c === 92 ||
          c === 10 ||
          c === 13
        ) {
          canSkipRescan = false;
          break;
        }
      }
    }
    remapSlidersOnEdit(this.entries, from, to, insertLen);
    if (canSkipRescan || newText === undefined) return false;
    return this.syncFromText(newText);
  }

  /** Matches a Knobs panel literal range to an active live slider cell. */
  matchByRange(from: number, to: number): InlineSliderEntry | null {
    if (!this.inEditor()) return null;
    for (let i = 0; i < this.entries.length; i += 1) {
      const e = this.entries[i];
      if (e.from === from && e.to === to) return e;
      if (from >= e.callFrom && to <= e.callTo) return e;
    }
    return null;
  }

  /** Updates a live slider by ID (e.g., from the Knobs panel or mobile fallback bar). */
  setById(sliderId: string, nextValue: number, rewriteSource: boolean): boolean {
    const idx = this.liveIndex(sliderId);
    if (idx < 0) return false;
    this.applyValue(idx, nextValue, rewriteSource);
    return true;
  }

  /** Writes a slider with its bounds. A value past one of them moves it. */
  setBounds(sliderId: string, value: number, min: number, max: number, step: number): boolean {
    const e = this.entries[this.liveIndex(sliderId)];
    if (e === undefined) return false;
    const [lo, hi] = [Math.min(min, value), Math.max(max, value)];
    if (lo === e.min && hi === e.max && step === e.step) return this.setById(e.id, value, true);
    this.cb.onRewriteLiteral(e.callFrom, e.callTo, `slider(${[value, lo, hi, step].join(", ")})`);
    const written = this.entries[this.liveIndex(e.id)];
    if (written !== undefined) this.play(written);
    return true;
  }

  /** Steps the slider whose `slider(...)` call contains `caret` (Alt+Up / Alt+Down). */
  stepAtCaret(caret: number, dir: 1 | -1): boolean {
    if (!this.inEditor()) return false;
    const i = this.entries.findIndex((e) => caret >= e.callFrom && caret <= e.callTo);
    if (i < 0) return false;
    this.applyValue(i, this.entries[i].value + dir * this.entries[i].step, true);
    return true;
  }

  /** Returns the total horizontal space reserved on `line` by inline sliders (for inline-viz). */
  reservedWidthOnLine(line: number, lineForOffset: (off: number) => number): number {
    let count = 0;
    for (let i = 0; i < this.entries.length; i += 1) {
      if (lineForOffset(this.entries[i].callFrom) === line) count += 1;
    }
    return count > 0 ? count * INLINE_SLIDER_WIDTH : 0;
  }

  private applyValue(index: number, raw: number, rewriteSource: boolean): void {
    const e = this.entries[index];
    // A number off the step grid stays while nothing moves it.
    if (e === undefined || raw === e.value) return;
    const next = snapSliderValue(raw, e.min, e.max, e.step) || 0;
    if (next === e.value) return;
    const formatted = String(next);
    e.value = next;
    e.formatted = formatted;
    this.paintSlot(e);
    this.play(e);

    if (rewriteSource && e.to >= e.from) {
      const oldLen = e.to - e.from;
      const newLen = formatted.length;
      const editFrom = e.from;
      const editTo = e.to;
      e.to = editFrom + newLen;
      e.callTo += newLen - oldLen;
      remapSlidersOnEdit(this.entries, editFrom, editTo, newLen, index);
      this.text = this.text.slice(0, editFrom) + formatted + this.text.slice(editTo);
      this.internalRewrite = true;
      try {
        this.cb.onRewriteLiteral(editFrom, editTo, formatted, `slider:${e.id}`);
      } finally {
        this.internalRewrite = false;
      }
    } else {
      this.cb.onRedraw();
    }
  }
}
