// The Knobs panel: a rail for each number of the score, beside the score.

import type { InlineSliderManager } from "./inline-sliders.ts";
import { arrowNames, keepFocus, listKey } from "./panel-keys.ts";
import { maskCommentsAndStrings } from "./score-text.ts";

interface KnobSpec {
  min: number;
  max: number;
  step: number;
  log?: boolean;
}

const KNOWN_KNOBS: Record<string, KnobSpec> = {
  lpf: { min: 40, max: 16000, step: 1, log: true },
  lp: { min: 40, max: 16000, step: 1, log: true },
  cutoff: { min: 40, max: 16000, step: 1, log: true },
  hpf: { min: 20, max: 12000, step: 1, log: true },
  hp: { min: 20, max: 12000, step: 1, log: true },
  bpf: { min: 40, max: 12000, step: 1, log: true },
  bp: { min: 40, max: 12000, step: 1, log: true },
  roomlp: { min: 200, max: 16000, step: 1, log: true },
  roomdim: { min: 200, max: 16000, step: 1, log: true },
  roomfade: { min: 0.1, max: 10, step: 0.1 },
  resonance: { min: 0, max: 20, step: 0.1 },
  lpq: { min: 0, max: 20, step: 0.1 },
  hpq: { min: 0, max: 20, step: 0.1 },
  bpq: { min: 0, max: 20, step: 0.1 },
  lpenv: { min: -8, max: 8, step: 0.1 },
  lpa: { min: 0, max: 2, step: 0.01 },
  lpd: { min: 0, max: 2, step: 0.01 },
  lps: { min: 0, max: 1, step: 0.01 },
  lpr: { min: 0, max: 2, step: 0.01 },
  gain: { min: 0, max: 1.5, step: 0.01 },
  postgain: { min: 0, max: 1.5, step: 0.01 },
  pg: { min: 0, max: 1.5, step: 0.01 },
  velocity: { min: 0, max: 1, step: 0.01 },
  pan: { min: 0, max: 1, step: 0.01 },
  clip: { min: 0.05, max: 4, step: 0.05 },
  legato: { min: 0.05, max: 4, step: 0.05 },
  room: { min: 0, max: 1, step: 0.01 },
  sz: { min: 0, max: 1, step: 0.01 },
  roomsize: { min: 0, max: 1, step: 0.01 },
  delay: { min: 0, max: 1, step: 0.01 },
  delaytime: { min: 0.01, max: 1, step: 0.01 },
  delayfeedback: { min: 0, max: 0.95, step: 0.01 },
  attack: { min: 0, max: 2, step: 0.01 },
  att: { min: 0, max: 2, step: 0.01 },
  decay: { min: 0, max: 2, step: 0.01 },
  dec: { min: 0, max: 2, step: 0.01 },
  sustain: { min: 0, max: 1, step: 0.01 },
  sus: { min: 0, max: 1, step: 0.01 },
  release: { min: 0, max: 3, step: 0.01 },
  rel: { min: 0, max: 3, step: 0.01 },
  degradeBy: { min: 0, max: 1, step: 0.01 },
  duckatt: { min: 0.01, max: 1, step: 0.01 },
  duckattack: { min: 0.01, max: 1, step: 0.01 },
  duckdepth: { min: 0, max: 1, step: 0.01 },
  duckorbit: { min: 0, max: 15, step: 1 },
  orbit: { min: 0, max: 15, step: 1 },
  o: { min: 0, max: 15, step: 1 },
  fast: { min: 0.25, max: 8, step: 0.25 },
  slow: { min: 0.25, max: 16, step: 0.25 },
  speed: { min: -2, max: 4, step: 0.05 },
  pw: { min: 0.05, max: 0.95, step: 0.01 },
  detune: { min: -50, max: 50, step: 1 },
  unison: { min: 1, max: 9, step: 1 },
  spread: { min: 0, max: 1, step: 0.01 },
  phaser: { min: 0, max: 8, step: 0.1 },
  tremolo: { min: 0, max: 16, step: 0.1 },
  djf: { min: 0, max: 1, step: 0.01 },
  crush: { min: 1, max: 16, step: 0.25 },
  coarse: { min: 1, max: 32, step: 1 },
  shape: { min: 0, max: 1, step: 0.01 },
  sinefold: { min: 0, max: 8, step: 0.1 },
  distort: { min: 0, max: 10, step: 0.1 },
  drive: { min: 0, max: 10, step: 0.1 },
  diode: { min: 0, max: 1, step: 0.01 },
  fm: { min: 0, max: 16, step: 0.1 },
  fmi: { min: 0, max: 16, step: 0.1 },
  fmh: { min: 0.25, max: 12, step: 0.25 },
  vib: { min: 0, max: 16, step: 0.1 },
  vibmod: { min: 0, max: 2, step: 0.02 },
  seg: { min: 1, max: 32, step: 1 },
  segment: { min: 1, max: 32, step: 1 },
  setcps: { min: 0.1, max: 3, step: 0.01 },
  setcpm: { min: 20, max: 240, step: 1 },
};

export interface ParsedKnob {
  label: string;
  context?: string;
  line: number;
  from: number;
  to: number;
  value: number;
  min: number;
  max: number;
  step: number;
  log: boolean;
}

const KNOB_CALL_RE = /\b([a-zA-Z_$][\w$]*)\s*\(\s*([^()"'`]+?)\s*\)/g;
const SLIDER_NUM_RE = /-?(?:\d+\.?\d*|\.\d+)/g;
const SLIDER_CTX_RE = /\b([a-zA-Z_$][\w$]*)\s*\(\s*$/;
const NUM_ONLY_RE = /^-?(?:\d+\.?\d*|\.\d+)$/;

function statementRangeAt(text: string, caret: number): [number, number] {
  const clamped = Math.max(0, Math.min(caret, text.length));
  let start = clamped;
  while (start > 0) {
    if (text[start - 1] === "\n" && (start < 2 || text[start - 2] === "\n")) break;
    start -= 1;
  }
  let end = clamped;
  while (end < text.length) {
    if (text[end] === "\n" && (end + 1 >= text.length || text[end + 1] === "\n")) break;
    end += 1;
  }
  return [start, end];
}

function extractKnobsInRange(text: string, rangeStart: number, rangeEnd: number): ParsedKnob[] {
  const maskedAll = maskCommentsAndStrings(text);
  const masked =
    rangeStart === 0 && rangeEnd === text.length
      ? maskedAll
      : maskedAll.slice(rangeStart, rangeEnd);
  const out: ParsedKnob[] = [];
  let lineOff = 0;
  let lineNum = 1;
  const lineAt = (target: number): number => {
    const lim = target < text.length ? target : text.length;
    while (lineOff < lim) {
      const nl = text.indexOf("\n", lineOff);
      if (nl < 0 || nl >= lim) {
        lineOff = lim;
        break;
      }
      lineNum += 1;
      lineOff = nl + 1;
    }
    return lineNum;
  };
  KNOB_CALL_RE.lastIndex = 0;
  for (let m = KNOB_CALL_RE.exec(masked); m !== null; m = KNOB_CALL_RE.exec(masked)) {
    const name = m[1];
    const argStr = m[2];
    const matchIdx = m.index;
    const parenIdx = masked.indexOf("(", matchIdx + name.length);
    if (parenIdx < 0) continue;

    // Handle slider(value, min?, max?, step?)
    if (name === "slider") {
      SLIDER_NUM_RE.lastIndex = 0;
      const nums: RegExpExecArray[] = [];
      for (let nm = SLIDER_NUM_RE.exec(argStr); nm !== null; nm = SLIDER_NUM_RE.exec(argStr)) {
        nums.push(nm);
        if (nums.length >= 4) break;
      }
      if (nums.length >= 1) {
        const val = Number(nums[0][0]);
        if (!Number.isFinite(val)) continue;
        const min = nums[1] ? Number(nums[1][0]) : 0;
        const max = nums[2] ? Number(nums[2][0]) : nums[1] ? 1 : Math.max(1, val * 2);
        const span = Math.abs(max - min) || 1;
        const step = nums[3] ? Number(nums[3][0]) : span / 100;
        const innerOffset = masked.indexOf(argStr, parenIdx + 1);
        const litStart = rangeStart + innerOffset + nums[0].index;
        // Check enclosing call name, e.g. `.lpf(slider(...))` -> context "lpf"
        const before = masked.slice(Math.max(0, matchIdx - 28), matchIdx);
        const ctxMatch = SLIDER_CTX_RE.exec(before);
        const context = ctxMatch?.[1];
        out.push({
          label: "slider",
          context,
          line: lineAt(litStart),
          from: litStart,
          to: litStart + nums[0][0].length,
          value: val,
          min: Math.min(min, max),
          max: Math.max(min, max),
          step: step > 0 ? step : 0.01,
          log: false,
        });
      }
      continue;
    }

    const numMatch = NUM_ONLY_RE.exec(argStr.trim());
    if (!numMatch) continue;
    const val = Number(numMatch[0]);
    if (!Number.isFinite(val)) continue;
    const argPos = masked.indexOf(numMatch[0], parenIdx + 1);
    const known = KNOWN_KNOBS[name];
    let min = known?.min ?? (val < 0 ? val * 2 : 0);
    let max = known?.max ?? (val === 0 ? 1 : Math.abs(val) * 2.5);
    if (val < min) min = val;
    if (val > max) max = val;
    const step = known?.step ?? (max - min >= 20 ? 1 : 0.01);
    const from = rangeStart + argPos;
    out.push({
      label: name,
      line: lineAt(from),
      from,
      to: from + numMatch[0].length,
      value: val,
      min,
      max,
      step,
      log: known?.log ?? false,
    });
  }
  return out;
}

export function extractKnobsAtCaret(text: string, caret: number): ParsedKnob[] {
  const [stmtStart, stmtEnd] = statementRangeAt(text, caret);
  return extractKnobsInRange(text, stmtStart, stmtEnd);
}

export function extractAllKnobs(text: string): ParsedKnob[] {
  return extractKnobsInRange(text, 0, text.length);
}

function formatKnobNumber(value: number, step: number): string {
  if (!Number.isFinite(value)) return "0";
  let decimals = 2;
  if (step > 0 && Number.isFinite(step)) {
    if (step >= 1 && Math.abs(step - Math.round(step)) < 1e-9) {
      decimals = 0;
    } else {
      const s = step.toPrecision(6).replace(/0+$/, "");
      const dot = s.indexOf(".");
      decimals = dot >= 0 ? Math.min(4, s.length - dot - 1) : 0;
    }
  }
  const fixed = value.toFixed(decimals);
  if (decimals === 0) return fixed === "-0" ? "0" : fixed;
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
  return trimmed === "-0" ? "0" : trimmed;
}

// ── Panel ────────────────────────────────────────────────────────────────────

export type KnobsScope = "cursor" | "all";

/** What the panel reads from the studio, and what it asks of it. */
export interface KnobsHost {
  getText(): string;
  getCaret(): number;
  onReplaceSlice(
    from: number,
    to: number,
    insert: string,
    liveEval: boolean,
    coalesceKey?: string,
  ): void;
  /** The sliders that play, when their score is the focused one. */
  liveSliders(): Pick<InlineSliderManager, "matchByRange" | "setById"> | null;
  onJumpOffset(offset: number, selectEnd?: number, focus?: boolean): void;
}

interface KnobPool {
  body: HTMLElement;
  layoutSig: string;
  states: (ParsedKnob & { initial: number; formatted: string })[];
  rows: {
    nameBtn: HTMLButtonElement;
    valEl: HTMLButtonElement;
    range: HTMLInputElement;
    displayBase: string;
    showLine: boolean;
    toRatio: (v: number) => number;
  }[];
}

export class KnobsPanel {
  scope: KnobsScope = "cursor";
  fineLock = false;
  private cursorTimer: ReturnType<typeof setTimeout> | undefined;
  private evalTimer: ReturnType<typeof setTimeout> | undefined;
  private lastSig = "";
  private pool: KnobPool | null = null;
  private fineHeld = false;
  private fineIndicatorEl: HTMLButtonElement | null = null;
  private editing = false;
  private selfMutating = false;
  private readonly host: KnobsHost;
  private readonly body: () => HTMLElement;
  private readonly savePrefs: () => void;
  private readonly isMobile: () => boolean;

  constructor(
    host: KnobsHost,
    body: () => HTMLElement,
    savePrefs: () => void,
    isMobile: () => boolean,
  ) {
    this.host = host;
    this.body = body;
    this.savePrefs = savePrefs;
    this.isMobile = isMobile;
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", this.onWinKeyDown);
      window.addEventListener("keyup", this.onWinKeyUp);
      window.addEventListener("blur", this.onWinBlur);
    }
  }

  destroy(): void {
    clearTimeout(this.cursorTimer);
    clearTimeout(this.evalTimer);
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", this.onWinKeyDown);
      window.removeEventListener("keyup", this.onWinKeyUp);
      window.removeEventListener("blur", this.onWinBlur);
    }
  }

  /** Forgets the rows, so the next draw builds them again. */
  reset(): void {
    this.lastSig = "";
    this.pool = null;
  }

  /** Lets go of the rows of a panel that closes. */
  release(): void {
    this.pool = null;
    this.editing = false;
  }

  /** Draws the panel once the caret rests, while `shown` says that it is open. */
  onCaret(shown: () => boolean): void {
    clearTimeout(this.cursorTimer);
    this.cursorTimer = setTimeout(() => {
      if (shown()) this.render(false);
    }, 50);
  }

  private readonly onWinKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Shift" || e.key === "Alt") this.setFineHeld(true);
  };
  private readonly onWinKeyUp = (e: KeyboardEvent): void => {
    if (e.key === "Shift" || e.key === "Alt") this.setFineHeld(e.shiftKey || e.altKey);
  };
  private readonly onWinBlur = (): void => this.setFineHeld(false);

  private setFineHeld(held: boolean): void {
    if (this.fineHeld === held) return;
    this.fineHeld = held;
    this.syncFineIndicator();
  }

  private syncFineIndicator(): void {
    const el = this.fineIndicatorEl;
    if (!el) return;
    const active = this.fineLock || this.fineHeld;
    el.classList.toggle("is-active", active);
    el.setAttribute("aria-pressed", String(this.fineLock));
    el.textContent = this.fineLock
      ? "FINE · locked"
      : this.fineHeld
        ? "FINE · 0.1×"
        : "hold Shift: fine";
  }

  render(force: boolean): void {
    keepFocus(this.body(), () => this.draw(force));
  }

  private draw(force: boolean): void {
    if (force) this.editing = false;
    else if (this.editing || this.selfMutating) return;
    const body = this.body();
    const text = this.host.getText();
    let knobs =
      this.scope === "all"
        ? extractAllKnobs(text)
        : extractKnobsAtCaret(text, this.host.getCaret());
    let fellBackToAll = false;
    if (knobs.length === 0 && this.scope === "cursor") {
      const all = extractAllKnobs(text);
      if (all.length > 0) {
        knobs = all;
        fellBackToAll = true;
      }
    }
    const computeSig = (
      items: readonly { label: string; from: number; to: number; value: number }[],
    ) =>
      `${this.scope}:${fellBackToAll ? "fb" : ""}|${items
        .map((k) => `${k.label}@${k.from}:${k.to}=${k.value}`)
        .join("|")}`;
    const sig = computeSig(knobs);
    if (!force && sig === this.lastSig) return;
    this.lastSig = sig;

    const RANGE_STEPS = 1000;
    const liveFlags = new Array<boolean>(knobs.length);
    let layoutSig = `${this.scope}:${fellBackToAll ? "1" : "0"}:${knobs.length}`;
    for (let i = 0; i < knobs.length; i += 1) {
      const k = knobs[i];
      const live = Boolean(this.host.liveSliders()?.matchByRange(k.from, k.to));
      liveFlags[i] = live;
      layoutSig += `|${k.context ?? ""}:${k.label}:${k.min}:${k.max}:${k.step}:${k.log ? 1 : 0}:${live ? 1 : 0}`;
    }

    // Fast path: reconcile existing knob rows in-place when only values/offsets/lines changed
    // (preserves scroll position, focus, and avoids rebuilding DOM during live slider drags).
    if (
      !force &&
      this.pool !== null &&
      this.pool.body === body &&
      body.childElementCount > 0 &&
      this.pool.layoutSig === layoutSig &&
      this.pool.states.length === knobs.length
    ) {
      const pool = this.pool;
      for (let i = 0; i < knobs.length; i += 1) {
        const k = knobs[i];
        const st = pool.states[i];
        const row = pool.rows[i];
        st.from = k.from;
        st.to = k.to;
        if (st.line !== k.line) {
          st.line = k.line;
          row.nameBtn.title = `Jump to line ${k.line}`;
          if (row.showLine) row.nameBtn.textContent = `${row.displayBase} L${k.line}`;
        }
        if (st.value !== k.value) {
          st.value = k.value;
          const formatted = formatKnobNumber(k.value, k.step);
          if (formatted !== st.formatted) {
            st.formatted = formatted;
            row.valEl.textContent = formatted;
            row.range.setAttribute("aria-valuenow", formatted);
          }
          const nextPos = String(Math.round(row.toRatio(k.value) * RANGE_STEPS));
          if (row.range.value !== nextPos) row.range.value = nextPos;
        }
      }
      return;
    }

    this.pool = null;
    body.replaceChildren();

    const frag = document.createDocumentFragment();
    const topBar = document.createElement("div");
    topBar.className = "knob-bar";

    const filterGroup = document.createElement("div");
    filterGroup.className = "knob-seg";
    for (const [mode, label, tip] of [
      ["cursor", "at cursor", "Show parameters for the pattern under your cursor"],
      ["all", "all", "Show all numeric parameters in the score"],
    ] as const) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "knob-seg-btn";
      btn.textContent = label;
      btn.title = tip;
      btn.setAttribute("aria-pressed", String(this.scope === mode));
      btn.addEventListener("click", () => {
        if (this.scope === mode) return;
        this.scope = mode;
        this.savePrefs();
        this.render(true);
      });
      filterGroup.append(btn);
    }

    const fineBtn = document.createElement("button");
    fineBtn.type = "button";
    fineBtn.className = "knob-fine-ind";
    fineBtn.title =
      "Hold Shift (or Alt) while moving a knob for 10× finer control · click or press f to lock";
    this.fineIndicatorEl = fineBtn;
    this.syncFineIndicator();
    fineBtn.addEventListener("click", () => {
      this.fineLock = !this.fineLock;
      this.savePrefs();
      this.syncFineIndicator();
    });
    topBar.append(filterGroup, fineBtn);
    frag.append(topBar);

    if (fellBackToAll) {
      const note = document.createElement("div");
      note.className = "knob-note";
      note.textContent = "cursor not on a control · showing all";
      frag.append(note);
    }

    if (knobs.length === 0) {
      const p = document.createElement("p");
      p.className = "panel-muted";
      p.textContent = "No numeric controls or sliders in this score yet.";
      frag.append(p);
      body.append(frag);
      return;
    }

    const states = knobs.map((k) => ({
      ...k,
      initial: k.value,
      formatted: formatKnobNumber(k.value, k.step),
    }));
    const poolRows: KnobPool["rows"] = [];
    const labelCounts = new Map<string, number>();
    for (const s of states) {
      const base = s.context ? `${s.context} · ${s.label}` : s.label;
      labelCounts.set(base, (labelCounts.get(base) ?? 0) + 1);
    }

    for (let idx = 0; idx < states.length; idx += 1) {
      const st = states[idx];
      const card = document.createElement("div");
      card.className = "knob-row";

      const isLive = liveFlags[idx];
      const head = document.createElement("div");
      head.className = "knob-head";
      const nameWrap = document.createElement("span");
      nameWrap.className = "knob-name-wrap";

      const displayBase = st.context ? `${st.context} · ${st.label}` : st.label;
      const showLine =
        (labelCounts.get(displayBase) ?? 0) > 1 || this.scope === "all" || fellBackToAll;
      const nameBtn = document.createElement("button");
      nameBtn.type = "button";
      nameBtn.className = "knob-name";
      nameBtn.dataset.tabOnly = "";
      nameBtn.title = `Jump to line ${st.line}`;
      nameBtn.textContent = showLine ? `${displayBase} L${st.line}` : displayBase;
      nameBtn.addEventListener("click", () => {
        this.host.onJumpOffset(st.from, st.to);
      });
      nameWrap.append(nameBtn);
      if (isLive) {
        const badge = document.createElement("span");
        badge.className = "knob-live";
        badge.textContent = "live";
        nameWrap.append(badge);
      }

      const valEl = document.createElement("button");
      valEl.type = "button";
      valEl.className = "knob-val";
      valEl.dataset.tabOnly = "";
      valEl.title = "Click to type exact value";
      valEl.textContent = st.formatted;
      head.append(nameWrap, valEl);

      const useLog = st.log && st.min > 0 && st.max > st.min;
      const logMin = useLog ? Math.log(st.min) : 0;
      const logSpan = useLog ? Math.log(st.max) - logMin : 0;
      const invLogSpan = useLog && logSpan > 0 ? 1 / logSpan : 0;
      const linSpan = st.max - st.min;
      const invLinSpan = linSpan > 0 ? 1 / linSpan : 0;

      const toRatio = (v: number) => {
        if (linSpan <= 0) return 0;
        if (useLog) {
          const r = (Math.log(Math.max(st.min, v)) - logMin) * invLogSpan;
          return r < 0 ? 0 : r > 1 ? 1 : r;
        }
        const r = (v - st.min) * invLinSpan;
        return r < 0 ? 0 : r > 1 ? 1 : r;
      };

      const fromRatio = (r: number, fine: boolean) => {
        const c = r < 0 ? 0 : r > 1 ? 1 : r;
        const raw = useLog ? Math.exp(logMin + c * logSpan) : st.min + c * linSpan;
        const effStep = fine ? st.step * 0.1 : st.step;
        return effStep > 0 ? Math.round(raw / effStep) * effStep : raw;
      };

      const range = document.createElement("input");
      range.type = "range";
      range.className = isLive ? "knob-range is-live" : "knob-range";
      range.min = "0";
      range.max = String(RANGE_STEPS);
      range.step = "1";
      range.value = String(Math.round(toRatio(st.value) * RANGE_STEPS));
      range.setAttribute("aria-label", displayBase);
      if (idx === 0) range.dataset.keys = "";
      range.setAttribute("aria-valuemin", String(st.min));
      range.setAttribute("aria-valuemax", String(st.max));
      range.setAttribute("aria-valuenow", st.formatted);

      const applyVal = (nextVal: number, fine = false, immediateEval = false) => {
        const clamped = Math.max(st.min, Math.min(st.max, nextVal));
        const formatted = formatKnobNumber(clamped, fine ? st.step * 0.1 : st.step);
        if (formatted === st.formatted) return;
        const parsed = Number(formatted);
        const finalVal = Number.isFinite(parsed) ? parsed : clamped;
        const currentText = this.host.getText();
        if (currentText.slice(st.from, st.to) !== st.formatted) {
          this.editing = false;
          this.render(true);
          return;
        }
        const prevFrom = st.from;
        const prevTo = st.to;

        this.selfMutating = true;
        let handledLive = false;
        try {
          // If backed by a live slider cell, push straight to lock-free DSP without re-eval!
          const sliders = this.host.liveSliders();
          const slider = sliders?.matchByRange(prevFrom, prevTo);
          if (slider && sliders?.setById(slider.id, finalVal, true)) {
            handledLive = true;
          } else {
            this.host.onReplaceSlice(prevFrom, prevTo, formatted, false, `knob:${idx}`);
          }
        } finally {
          this.selfMutating = false;
        }

        // Re-sync offsets from actual editor text so live-slider snapping never skews siblings.
        let actualFormatted = formatted;
        let actualVal = finalVal;
        if (handledLive) {
          const after = this.host.getText();
          const refreshed =
            this.scope === "all"
              ? extractAllKnobs(after)
              : extractKnobsInRange(after, ...statementRangeAt(after, this.host.getCaret()));
          if (refreshed.length === states.length) {
            for (let j = 0; j < states.length; j += 1) {
              states[j].from = refreshed[j].from;
              states[j].to = refreshed[j].to;
              states[j].value = refreshed[j].value;
              states[j].formatted = after.slice(refreshed[j].from, refreshed[j].to);
            }
            actualFormatted = states[idx].formatted;
            actualVal = states[idx].value;
          } else {
            this.render(true);
            return;
          }
        } else {
          const delta = formatted.length - (prevTo - prevFrom);
          st.to = prevFrom + formatted.length;
          if (delta !== 0) {
            for (let j = 0; j < states.length; j += 1) {
              if (j !== idx && states[j].from >= prevTo) {
                states[j].from += delta;
                states[j].to += delta;
              }
            }
          }
          st.value = actualVal;
          st.formatted = actualFormatted;
        }
        valEl.textContent = actualFormatted;
        const nextPos = String(Math.round(toRatio(actualVal) * RANGE_STEPS));
        if (range.value !== nextPos) range.value = nextPos;
        range.setAttribute("aria-valuenow", actualFormatted);
        this.lastSig = computeSig(states);
        if (handledLive) return;

        clearTimeout(this.evalTimer);
        if (immediateEval) {
          this.host.onReplaceSlice(st.from, st.to, actualFormatted, true);
        } else {
          this.evalTimer = setTimeout(() => {
            this.host.onReplaceSlice(st.from, st.to, actualFormatted, true);
          }, 50);
        }
      };

      const typeValue = (text?: string) => {
        this.editing = true;
        const input = document.createElement("input");
        input.type = "text";
        input.inputMode = "decimal";
        input.className = "knob-val-input";
        input.setAttribute("aria-label", `Value of ${displayBase}`);
        input.value = text ?? valEl.textContent ?? "";
        valEl.replaceWith(input);
        input.focus();
        if (text === undefined) input.select();
        let finished = false;
        const commit = (apply: boolean) => {
          if (finished) return;
          finished = true;
          this.editing = false;
          if (apply) {
            const parsed = Number(input.value.trim());
            if (Number.isFinite(parsed)) applyVal(parsed, true, true);
          }
          if (input.isConnected) input.replaceWith(valEl);
        };
        input.addEventListener("keydown", (ev) => {
          if (ev.key !== "Enter" && ev.key !== "Escape") return;
          ev.preventDefault();
          commit(ev.key === "Enter");
          (this.pool?.rows[idx]?.range ?? range).focus();
        });
        input.addEventListener("blur", () => commit(true), { once: true });
      };
      valEl.addEventListener("click", () => typeValue());

      let dragShift = false;
      let dragStartPos = 0;
      let dragStartRatio = 0;
      let dragFineMode = false;
      let downX = 0;
      let touchMoved = false;
      let lastTapMs = 0;
      let lastTapX = 0;

      range.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        this.editing = true;
        dragShift = e.shiftKey || e.altKey;
        dragFineMode = this.fineLock || dragShift;
        dragStartPos = Number(range.value);
        dragStartRatio = toRatio(st.value);
        downX = e.clientX;
        touchMoved = false;
        try {
          range.setPointerCapture(e.pointerId);
        } catch {}
        window.addEventListener("blur", finishDrag, { once: true });
      });
      range.addEventListener("pointermove", (e) => {
        if (!this.editing) return;
        if (Math.abs(e.clientX - downX) > 10) touchMoved = true;
        const nextFine = this.fineLock || e.shiftKey || e.altKey;
        if (nextFine !== dragFineMode) {
          dragFineMode = nextFine;
          dragStartPos = Number(range.value);
          dragStartRatio = toRatio(st.value);
        }
      });
      const finishDrag = (e?: Event) => {
        if (!this.editing) return;
        this.editing = false;
        if (
          e &&
          e.type === "pointerup" &&
          (e as PointerEvent).pointerType !== "mouse" &&
          !touchMoved
        ) {
          const pe = e as PointerEvent;
          const now = pe.timeStamp || Date.now();
          if (lastTapMs > 0 && now - lastTapMs <= 340 && Math.abs(pe.clientX - lastTapX) < 28) {
            lastTapMs = 0;
            applyVal(st.initial, false, true);
            return;
          }
          lastTapMs = now;
          lastTapX = pe.clientX;
        } else if (touchMoved) {
          lastTapMs = 0;
        }
      };
      range.addEventListener("pointerup", finishDrag);
      range.addEventListener("pointercancel", finishDrag);
      range.addEventListener("lostpointercapture", finishDrag);
      range.addEventListener("change", finishDrag);

      range.addEventListener("input", () => {
        const curPos = Number(range.value);
        const fine = dragFineMode || this.fineLock;
        const ratio = fine
          ? Math.max(
              0,
              Math.min(1, dragStartRatio + ((curPos - dragStartPos) / RANGE_STEPS) * 0.15),
            )
          : curPos / RANGE_STEPS;
        applyVal(fromRatio(ratio, fine), fine, false);
      });

      range.addEventListener("dblclick", () => {
        applyVal(st.initial, false, true);
      });

      /** Moves by a notch, and by a whole step where a notch is less than one. */
      const nudge = (dir: number, fine: boolean) => {
        const step = fine ? st.step * 0.1 : st.step;
        const next = fromRatio(toRatio(st.value) + dir * (fine ? 0.005 : 0.04), fine);
        applyVal((next - st.value) * dir < step / 2 ? st.value + dir * step : next, fine, false);
      };

      // Up and Down go to the next knob, as in the terminal Studio.
      range.addEventListener("keydown", (e) => {
        if (e.ctrlKey || e.metaKey) return;
        const fine = this.fineLock || e.shiftKey || e.altKey;
        const key = listKey(e);
        if (key === "ArrowRight") nudge(1, fine);
        else if (key === "ArrowLeft") nudge(-1, fine);
        else if (key === "Home") applyVal(st.min);
        else if (key === "End") applyVal(st.max);
        else if (key === "r" || key === "Backspace" || key === "Delete")
          applyVal(st.initial, false, true);
        else if (key === "f" || key === "F") fineBtn.click();
        else if (key === "Enter") typeValue();
        else if (/^[\d.-]$/.test(key)) typeValue(key);
        else return;
        e.preventDefault();
      });

      range.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          nudge(e.deltaY < 0 ? 1 : -1, this.fineLock || e.shiftKey || e.altKey);
        },
        { passive: false },
      );

      card.append(head, range);
      frag.append(card);
      poolRows.push({ nameBtn, valEl, range, displayBase, showLine, toRatio });
    }

    const hint = document.createElement("div");
    hint.className = "knob-hint";
    const [move, left, right] = arrowNames();
    hint.textContent = this.isMobile()
      ? "drag · Shift/f fine · wheel · dbl-click reset · click value"
      : `drag, wheel or ${left} ${right} · ${move} next · Shift/f fine · Enter or click value · r or dbl-click reset · Esc score`;
    frag.append(hint);
    body.append(frag);
    this.pool = { body, layoutSig, states, rows: poolRows };
  }
}
