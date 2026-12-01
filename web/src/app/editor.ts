// Zero-dependency shadow-DOM code editor with incremental syntax highlighting,
// active-event highlight canvas, bracket matching, error marks, undo/redo,
// autocomplete, and full Vim modal editing.
//
// Zero <style> elements and zero inline style attributes: all rules live in a
// single constructed CSSStyleSheet adopted by the open shadow root, so the app
// page's `style-src 'self'` CSP sees zero violations.

import {
  findPlainStringStarts,
  type LineToken,
  scoreParser,
  statesEqual,
  type TokenState,
  tokenizeLine,
} from "./tokens.ts";
import type { VimBuffer, VimController, VimStatus } from "./vim.ts";

function hasPairAt(text: string, idx: number): boolean {
  return (
    (text.charCodeAt(idx) & 0xfc00) === 0xd800 && (text.charCodeAt(idx + 1) & 0xfc00) === 0xdc00
  );
}

const VIM_OFF: VimStatus = {
  enabled: false,
  mode: "normal",
  pending: "",
  commandLine: "",
  message: "",
};

export interface OverlayPointerHandler {
  onHover?(x: number, y: number): boolean;
  onPointerDown?(x: number, y: number, fine: boolean): boolean;
  onPointerMove?(x: number, y: number, fine: boolean): boolean;
  onPointerUp?(): boolean;
  onWheel?(x: number, y: number, deltaY: number, fine: boolean): boolean;
  onDblClick?(x: number, y: number): boolean;
}

export interface EditorCompletionItem {
  label: string;
  insert: string;
  cursorBack?: number;
  kind?: string;
  detail?: string;
}

export type CompletionProvider = (
  text: string,
  caret: number,
) => { replaceFrom: number; replaceTo: number; items: readonly EditorCompletionItem[] } | null;

export interface EditorOptions {
  parent: HTMLElement;
  text: string;
  label: string;
  onPlay(): void;
  onStop(): void;
  onChange?(text: string): void;
  onEdit?(from: number, to: number, insertLen: number): void;
  onCursor?(line: number, col: number, offset: number, selStart: number, selEnd: number): void;
  onHover?(offset: number | null): void;
  onStepSlider?(dir: 1 | -1, fine: boolean): boolean;
  onVimStatus?(status: VimStatus): void;
  onCommand?(cmd: string): string | null;
  onDropInsert?(offset: number, rawPayload: string): void;
  completions?: string[];
}

export interface HighlightSpan {
  from: number;
  to: number;
  color?: string;
}

export interface EditorBlockWidget {
  id: string;
  line: number;
  kind: string;
}

export interface EditorInlineWidget {
  id: string;
  offset: number;
  endOffset?: number;
  deleteEndOffset?: number;
  el: HTMLElement;
  widthPx: number;
}

export interface EditorHoverTip {
  offset: number;
  message: string;
  severity: "error" | "warning" | "info";
  badge?: string;
}

export interface OverlayMetrics {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  gutterW: number;
  ox: number;
  oy: number;
  padX: number;
  padY: number;
  charW: number;
  lineH: number;
  lineCount: number;
  lineStart(line: number): number;
  lineText(line: number): string;
  lineForOffset(offset: number): number;
  visualCol(line: number, col: number): number;
  lineY?(line: number): number;
  colX?(line: number, col: number, afterWidget?: boolean): number;
  spanRects?(line: number, c0: number, c1: number): readonly number[];
  blockRect?(id: string): { x: number; y: number; w: number; h: number } | null;
  blockCanvas?(id: string): HTMLCanvasElement | null;
}

export interface Editor {
  text(): string;
  setText(text: string): void;
  caret(): number;
  focus(): void;
  mark(line: number, column: number): void;
  clearMark(): void;
  setHighlights(spans: readonly HighlightSpan[], forceRedraw?: boolean): void;
  setOverlayPainter(painter: ((m: OverlayMetrics) => void) | null): void;
  setBlockWidgets(widgets: readonly EditorBlockWidget[]): void;
  setInlineWidgets(widgets: readonly EditorInlineWidget[]): void;
  redrawOverlay(): void;
  setMiniLocations(ranges: readonly [number, number][] | null): void;
  setVimEnabled(enabled: boolean): void;
  vimStatus(): VimStatus;
  setCompletions(words: readonly string[]): void;
  setCompletionProvider(provider: CompletionProvider | null): void;
  setDocHint(text: string | null): void;
  setHoverTip(tip: EditorHoverTip | null): void;
  insertSnippet(text: string): void;
  replaceSlice(from: number, to: number, insert: string, coalesceKey?: string): void;
  offsetFromPoint(clientX: number, clientY: number): number;
  selectRange(from: number, to: number): void;
  jumpToLine(line: number, column?: number): void;
  toggleComment(): void;
  openAutocomplete(): void;
  closeAutocomplete?(): void;
  setAutoSuggest(on: boolean): void;
  refreshTheme(): void;
  flashEval(): void;
  setLineNumbers(show: boolean): void;
  setMinimap(show: boolean): void;
  setWordWrap(on: boolean): void;
  undo(): void;
  redo(): void;
  destroy?(): void;
}

interface Snapshot {
  text: string;
  start: number;
  end: number;
}

interface CachedLine {
  text: string;
  startState: TokenState;
  endState: TokenState;
  tokens: LineToken[];
  el: HTMLDivElement;
  marked: boolean;
  inlineSig: string;
}

const MAX_UNDO = 128;

const DEFAULT_COMPLETIONS =
  "s note sound n stack cat scale chord fast slow jux every lpf hpf gain slider".split(" ");

const SHEET_CSS = `:host{display:block;position:relative}
.ed-root{position:relative;display:flex;flex-direction:column;color:var(--editor-fg);background:var(--editor-bg);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow:hidden;min-height:100%;height:100%;box-sizing:border-box}
.ed-root.ed-focused{outline:none}
.ed-root.ed-eval-flash{box-shadow:inset 0 0 0 1px var(--ok)}
.ed-root.ed-no-gutter .ed-gutters{display:none}
.ed-minimap{display:none;flex:0 0 68px;width:68px;height:100%;background:var(--minimap-bg,var(--editor-gutter-bg));border-left:1px solid var(--border);cursor:default;touch-action:none;user-select:none}
.ed-root.ed-has-minimap .ed-minimap{display:block}
.ed-viewport{position:relative;flex:1 1 auto;min-height:0;display:flex;overflow:hidden}
.ed-scroller{position:relative;z-index:2;flex:1 1 auto;overflow:auto;overflow-anchor:none;font-size:var(--editor-font-size,0.9375rem);line-height:1.45;tab-size:2;min-height:0;scrollbar-color:var(--rule) transparent;scrollbar-width:thin}
.ed-scroller::-webkit-scrollbar{width:8px;height:8px}
.ed-scroller::-webkit-scrollbar-track,.ed-scroller::-webkit-scrollbar-corner{background:transparent}
.ed-scroller::-webkit-scrollbar-thumb{background:var(--rule);border:2px solid transparent;background-clip:content-box}
.ed-scroller::-webkit-scrollbar-thumb:hover{background:var(--muted)}
.ed-inner{display:flex;align-items:stretch;min-width:100%;width:max-content;min-height:100%}
.ed-wrap .ed-inner{width:100%;min-width:0}
.ed-gutters{position:sticky;left:0;z-index:3;flex:0 0 auto;min-width:2.3rem;padding:6px 8px 6px 6px;text-align:right;user-select:none;cursor:default;background:var(--editor-gutter-bg);color:var(--editor-gutter-fg);box-sizing:border-box}
.ed-gutter-line,.ed-line{height:1.45em;line-height:1.45em;contain:layout style}
.ed-wrap .ed-line{height:auto;min-height:1.45em}
.ed-gutter-line.ed-active-line{color:var(--editor-fg);font-weight:600}
.ed-line.ed-active-line{background:var(--editor-active-line,rgba(255,255,255,0.035))}
.ed-gutter-line.ed-err-line{color:var(--editor-error);font-weight:700}
.ed-stage{position:relative;flex:1 0 auto;min-width:max-content;padding:6px 10px 26px;box-sizing:border-box;cursor:text;user-select:none}
.ed-wrap .ed-stage{flex:1 1 0;min-width:0}
.ed-hl{position:absolute;top:0;left:0;pointer-events:none;z-index:1}
@keyframes ed-blink{0%,49%{opacity:1}50%,100%{opacity:0}}
.ed-caret{display:none;position:absolute;top:0;left:0;width:2px;background:var(--editor-fg);pointer-events:none;z-index:4;will-change:transform}
.ed-root.ed-focused .ed-caret{display:block;animation:ed-blink 1.06s step-end infinite}
.ed-root.ed-focused .ed-caret.ed-caret-solid{animation:none;opacity:1}
.ed-root.ed-focused .ed-caret.ed-caret-block{animation:none;opacity:0.48}
.ed-code{position:relative;z-index:2;white-space:pre;pointer-events:none;min-height:calc(6 * 1.45em)}
.ed-wrap .ed-code{white-space:pre-wrap;overflow-wrap:anywhere}
.ed-viz-slot,.ed-gutter-pad{height:60px;margin:2px 0 4px;box-sizing:border-box}
.is-pianoroll,.is-punchcard{height:76px}
.is-spiral,.is-pitchwheel{height:96px}
.is-wordfall{height:44px}
.ed-viz-canvas{display:block;width:min(480px,calc(100vw - 80px));max-width:100%;height:100%;pointer-events:none}
.ed-inline-slot{display:inline-flex;align-items:center;vertical-align:-0.2em;width:88px;height:1.08em;margin:0 3px 0 1px;padding:0;box-sizing:border-box;background:var(--meter-track,#242833);border:1px solid var(--border);border-radius:3px;cursor:ew-resize;pointer-events:auto;user-select:none;outline:none}
.ed-inline-slot:hover,.ed-inline-slot:focus-visible,.ed-inline-slot.is-drag{border-color:var(--accent)}
.ed-slider-cv{display:block;width:100%;height:100%;pointer-events:none}
.ed-ac,.ed-tip{display:none;position:absolute;left:10px;top:24px}
.ed-ac.ed-ac-open,.ed-tip.ed-tip-open{display:block}
.ed-tip{z-index:12;max-width:min(28rem,calc(100% - 20px));padding:4px 8px;background:var(--surface,#181b22);color:var(--editor-fg);border:1px solid var(--editor-error);font-size:0.78rem;line-height:1.35;white-space:pre-wrap;word-break:break-word;pointer-events:none}
.ed-tip.ed-tip-warn{border-color:var(--warn,#ffca28)}
.ed-tip.ed-tip-info{border-color:var(--accent,#55d6e8)}
.ed-tip-badge{font-weight:700;margin-right:6px;color:var(--editor-error)}
.ed-tip.ed-tip-warn .ed-tip-badge{color:var(--warn,#ffca28)}
.ed-tip.ed-tip-info .ed-tip-badge{color:var(--accent,#55d6e8)}
.ed-input{position:absolute;top:0;left:0;width:1px;height:1px;margin:0;padding:0;border:0;outline:none;resize:none;overflow:hidden;opacity:0;pointer-events:none}
.tok-comment{color:var(--tok-comment)}.tok-string{color:var(--tok-string)}.tok-number{color:var(--tok-number)}.tok-punctuation,.tok-structure{color:var(--tok-punctuation)}.tok-keyword{color:var(--tok-keyword)}.tok-function{color:var(--tok-function)}.tok-name{color:var(--tok-name)}
.ed-match,.ed-mismatch{border-radius:2px}
.ed-match{background:var(--editor-match)}
.ed-mismatch{background:var(--editor-mismatch)}
.score-error{background:var(--editor-error-bg);text-decoration:underline wavy var(--editor-error);text-underline-offset:3px}
.score-error-tick{display:inline-block;height:1.2em;vertical-align:text-bottom;border-left:2px solid var(--editor-error)}
.ed-bar{display:none;position:absolute;left:0;right:0;bottom:0;z-index:6;pointer-events:none;align-items:center;justify-content:space-between;gap:0.75rem;padding:2px 10px;font-size:0.75rem;background:var(--surface,var(--editor-gutter-bg));color:var(--editor-gutter-fg);border-top:1px solid var(--border);white-space:nowrap;overflow:hidden}
.ed-bar.ed-bar-open{display:flex}
.ed-bar-doc{overflow:hidden;text-overflow:ellipsis;color:var(--editor-fg);opacity:0.86}
.ed-vim-badge{font-weight:700;color:var(--editor-fg)}
.ed-ac{z-index:10;max-height:13rem;min-width:13rem;max-width:24rem;overflow:auto;background:var(--surface,var(--editor-gutter-bg));border:1px solid var(--border);border-radius:4px;box-shadow:0 6px 18px rgba(0,0,0,0.34);font-size:0.8125rem}
.ed-ac-item{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:3px 8px;cursor:pointer;color:var(--editor-fg)}
.ed-ac-item.ed-ac-sel{background:var(--focus);color:var(--accent-fg,#fff)}
.ed-ac-detail{font-size:0.72rem;opacity:0.72;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:13rem}
.ed-ac-item.ed-ac-sel .ed-ac-detail{opacity:0.92}`;

let sharedSheet: CSSStyleSheet | undefined;
function getSheet(): CSSStyleSheet {
  if (sharedSheet === undefined) {
    sharedSheet = new CSSStyleSheet();
    sharedSheet.replaceSync(SHEET_CSS);
  }
  return sharedSheet;
}

function lineOffsets(lines: string[]): number[] {
  const starts = new Array<number>(lines.length);
  let at = 0;
  for (let i = 0; i < lines.length; i += 1) {
    starts[i] = at;
    at += lines[i].length + 1;
  }
  return starts;
}

function findLineIndex(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const BRACKETS = "()[]{}<>";

function mk<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls !== undefined) e.className = cls;
  return e;
}

/** Matches a bracket at `offset` or `offset - 1` directly from cached line tokens. */
function matchBracketCached(
  docText: string,
  cached: readonly CachedLine[],
  lineStarts: readonly number[],
  offset: number,
): { a: number; b: number; matched: boolean } | null {
  let at = -1;
  let bIdx = -1;
  let atLine = 0;
  let atCol = 0;
  let targetKind: "punctuation" | "structure" = "punctuation";
  for (let pass = 0; pass < 2; pass += 1) {
    const pos = offset - pass;
    const ch = docText[pos];
    const idx = ch === undefined ? -1 : BRACKETS.indexOf(ch);
    if (idx < 0) continue;
    const ln = findLineIndex(lineStarts as number[], pos);
    const row = cached[ln];
    if (row === undefined) continue;
    const col = pos - lineStarts[ln];
    let kind: "punctuation" | "structure" | null = null;
    for (let t = 0; t < row.tokens.length; t += 1) {
      const tok = row.tokens[t];
      if (tok.to <= col) continue;
      if (tok.from > col) break;
      if (tok.kind === "punctuation" || tok.kind === "structure") kind = tok.kind;
      break;
    }
    if (kind === null || (idx >= 6 && kind !== "structure")) continue;
    at = pos;
    bIdx = idx;
    atLine = ln;
    atCol = col;
    targetKind = kind;
    break;
  }
  if (at < 0) return null;

  const ch = BRACKETS[bIdx];
  const isOpen = (bIdx & 1) === 0;
  const pair = BRACKETS[bIdx ^ 1];
  const step = isOpen ? 1 : -1;
  let depth = 0;
  for (let ln = atLine; ln >= 0 && ln < cached.length; ln += step) {
    const { text, tokens: toks } = cached[ln];
    for (let t = isOpen ? 0 : toks.length - 1; t >= 0 && t < toks.length; t += step) {
      const tok = toks[t];
      if (tok.kind !== targetKind) continue;
      const lo = ln === atLine && isOpen ? Math.max(tok.from, atCol) : tok.from;
      const hi = ln === atLine && !isOpen ? Math.min(tok.to - 1, atCol) : tok.to - 1;
      for (let p = isOpen ? lo : hi; p >= lo && p <= hi; p += step) {
        const c = text[p];
        if (c === ch) depth += 1;
        else if (c === pair && --depth === 0) {
          const hit = lineStarts[ln] + p;
          return isOpen ? { a: at, b: hit, matched: true } : { a: hit, b: at, matched: true };
        }
      }
    }
  }
  return { a: at, b: at, matched: false };
}

interface LineInlineSlot {
  col: number;
  endCol: number;
  widget: EditorInlineWidget;
}

function buildRangeFragment(
  lineText: string,
  tokens: LineToken[],
  rangeFrom: number,
  rangeTo: number,
  errC: number,
  m1: number,
  m2: number,
  mCls: string,
): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (rangeTo <= rangeFrom) return frag;
  const pushSpan = (cls: string, text: string) => {
    const s = mk("span", cls);
    s.textContent = text;
    frag.append(s);
  };
  const emit = (from: number, to: number, kind: string | null) => {
    let cur = from;
    while (cur < to) {
      const isErr = cur === errC;
      const isMatch = cur === m1 || cur === m2;
      let next = to;
      if (isErr || isMatch) {
        next = cur + 1;
      } else {
        if (errC > cur && errC < next) next = errC;
        if (m1 > cur && m1 < next) next = m1;
        if (m2 > cur && m2 < next) next = m2;
      }
      const piece = lineText.slice(cur, next);
      let cls = kind ? `tok-${kind}` : "";
      if (isErr) cls = cls ? `${cls} score-error` : "score-error";
      if (isMatch) cls = cls ? `${cls} ${mCls}` : mCls;
      if (cls === "") frag.append(piece);
      else pushSpan(cls, piece);
      cur = next;
    }
  };

  let pos = rangeFrom;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.to <= rangeFrom) continue;
    if (tok.from >= rangeTo) break;
    const tFrom = tok.from > rangeFrom ? tok.from : rangeFrom;
    const tTo = tok.to < rangeTo ? tok.to : rangeTo;
    if (tFrom > pos) emit(pos, tFrom, null);
    emit(tFrom, tTo, tok.kind);
    pos = tTo;
  }
  if (pos < rangeTo) emit(pos, rangeTo, null);
  return frag;
}

/** Renders syntax-highlighted tokens and preserves live inline widget elements in place. */
function renderLineNode(
  el: HTMLDivElement,
  lineText: string,
  tokens: LineToken[],
  errorCol: number | null,
  matchCol1: number | null,
  matchCol2: number | null,
  matchOk: boolean,
  inlineSlots?: readonly LineInlineSlot[],
): void {
  const len = lineText.length;
  const hasErrorAtEnd = errorCol !== null && errorCol >= len;
  const errC = errorCol !== null && errorCol < len ? errorCol : -1;
  const m1 = matchCol1 !== null && matchCol1 >= 0 && matchCol1 < len ? matchCol1 : -1;
  const m2 = matchCol2 !== null && matchCol2 >= 0 && matchCol2 < len ? matchCol2 : -1;
  const mCls = matchOk ? "ed-match" : "ed-mismatch";
  const fragAt = (a: number, b: number) => {
    const f = buildRangeFragment(lineText, tokens, a, b, errC, m1, m2, mCls);
    if (b === len && hasErrorAtEnd) f.append(mk("span", "score-error-tick"));
    return f;
  };

  if (inlineSlots !== undefined && inlineSlots.length > 0) {
    el.removeAttribute("aria-hidden");
    const n = inlineSlots.length;
    const expectedChildren = n * 2 + 1;
    let canPatchInPlace = el.childNodes.length === expectedChildren;
    if (canPatchInPlace) {
      for (let i = 0; i < n; i += 1) {
        const seg = el.childNodes[i * 2];
        if (
          !(seg instanceof HTMLSpanElement) ||
          !seg.classList.contains("ed-seg") ||
          el.childNodes[i * 2 + 1] !== inlineSlots[i].widget.el
        ) {
          canPatchInPlace = false;
          break;
        }
      }
      const tail = el.childNodes[n * 2];
      if (!(tail instanceof HTMLSpanElement) || !tail.classList.contains("ed-seg")) {
        canPatchInPlace = false;
      }
    }

    const frag = canPatchInPlace ? null : document.createDocumentFragment();
    const putSeg = (idx: number, f: DocumentFragment, widget?: HTMLElement) => {
      if (canPatchInPlace) {
        (el.childNodes[idx * 2] as HTMLSpanElement).replaceChildren(f);
        return;
      }
      const seg = mk("span", "ed-seg");
      seg.setAttribute("aria-hidden", "true");
      seg.append(f);
      frag?.append(seg);
      if (widget !== undefined) frag?.append(widget);
    };
    let prevCol = 0;
    for (let i = 0; i < n; i += 1) {
      const col = Math.max(prevCol, Math.min(len, inlineSlots[i].col));
      const endCol = Math.max(col, Math.min(len, inlineSlots[i].endCol));
      putSeg(i, fragAt(prevCol, col), inlineSlots[i].widget.el);
      prevCol = endCol;
    }
    putSeg(n, fragAt(prevCol, len));
    if (frag !== null) el.replaceChildren(frag);
    return;
  }

  el.setAttribute("aria-hidden", "true");
  if (len === 0 && !hasErrorAtEnd) {
    el.replaceChildren("\n");
    return;
  }
  el.replaceChildren(fragAt(0, len));
}

export function createEditor(options: EditorOptions): Editor {
  const root = options.parent.attachShadow({ mode: "open" });
  const dynSheet = new CSSStyleSheet();
  root.adoptedStyleSheets = [getSheet(), dynSheet];

  const frame = mk("div", "ed-root ed-wrap");
  const viewport = mk("div", "ed-viewport");
  const scroller = mk("div", "ed-scroller");
  const inner = mk("div", "ed-inner");
  const gutters = mk("div", "ed-gutters");
  const stage = mk("div", "ed-stage");
  const hlCanvas = mk("canvas", "ed-hl");
  const caretEl = mk("div", "ed-caret");
  const minimapCanvas = mk("canvas", "ed-minimap");
  const codeEl = mk("div", "ed-code");
  for (const e of [gutters, hlCanvas, caretEl, minimapCanvas])
    e.setAttribute("aria-hidden", "true");
  const input = mk("textarea", "ed-input ed-content");
  input.setAttribute("aria-label", options.label);
  input.spellcheck = false;
  input.autocapitalize = "off";
  input.setAttribute("autocorrect", "off");
  input.wrap = "off";
  const acEl = mk("div", "ed-ac");
  const tipEl = mk("div", "ed-tip");
  tipEl.setAttribute("role", "tooltip");
  const tipBadge = mk("span", "ed-tip-badge");
  const tipMsg = mk("span");
  tipEl.append(tipBadge, tipMsg);
  let hlCss = "";
  let caretCss = "";
  let acCss = "";
  let tipCss = "";
  let wrapCss = "";
  const syncDynSheet = () => dynSheet.replaceSync(hlCss + caretCss + acCss + tipCss + wrapCss);
  const bar = mk("div", "ed-bar");
  const barLeft = mk("span", "ed-vim-badge");
  const barRight = mk("span");
  bar.append(barLeft, barRight);

  stage.append(hlCanvas, codeEl, caretEl);
  inner.append(gutters, stage);
  scroller.append(inner);
  viewport.append(scroller, input, minimapCanvas);
  frame.append(viewport, acEl, tipEl, bar);
  root.append(frame);

  let docText = options.text;
  let cached: CachedLine[] = [];
  let lineStarts: number[] = [0];
  let lineTops: number[] = [6];
  let lineRows: number[] = [1];
  const gutterLines: HTMLDivElement[] = [];
  let blockWidgets: readonly EditorBlockWidget[] = [];
  const blockSlots = new Map<string, HTMLDivElement>();
  const blockCanvases = new Map<string, HTMLCanvasElement>();
  const activeBlockNodes: HTMLElement[] = [];
  let lastBlockSig = "";
  let inlineWidgets: EditorInlineWidget[] = [];
  const inlineByLine = new Map<number, LineInlineSlot[]>();
  const wrapRectCache = new Map<string, number[]>();
  let cachedCaretKey = "";
  let cachedCaretPos: [number, number] | null = null;
  let tileLayoutDirty = true;
  let scratchRange: Range | null = null;
  let lastSelStart = 0;
  let lastSelEnd = 0;
  let lastSelDir: string | null = null;
  let lastTipKey = "";
  let lastCoalesceKey = "";
  let lastCoalesceAt = 0;
  let caretBlinkTimer: ReturnType<typeof setTimeout> | undefined;
  let hadSelDrawn = false;
  let errorMark: { line: number; col: number } | null = null;
  let highlights: readonly HighlightSpan[] = [];
  let overlayPainter: ((m: OverlayMetrics) => void) | null = null;
  let completionProvider: CompletionProvider | null = null;
  let docHint: string | null = null;
  let plainStringStarts: Set<number> | null = null;
  let forceRetokenize = false;
  let lastGutterDigits = 1;
  let activeBracket: { a: number; b: number; matched: boolean } | null = null;
  let tabFocusMode = false;
  let escapeArmed = false;
  let completions: readonly string[] = options.completions ?? DEFAULT_COMPLETIONS;
  let acMatches: EditorCompletionItem[] = [];
  let acIndex = 0;
  let acPrefixStart = 0;
  let acPrefixEnd = 0;
  let autoSuggest = true;
  let minimapEnabled = false;
  let wordWrap = true;
  let composing = false;
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  let ro: ResizeObserver | undefined;
  const isFocused = () => frame.classList.contains("ed-focused");
  const activeCaret = () =>
    input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd;

  const undoStack: Snapshot[] = [];
  const redoStack: Snapshot[] = [];

  input.value = docText;

  function rememberSel(): void {
    lastSelStart = input.selectionStart;
    lastSelEnd = input.selectionEnd;
    lastSelDir = input.selectionDirection;
  }

  function pushUndo(prev: Snapshot, coalesceKey = ""): void {
    const now = performance.now();
    if (
      coalesceKey !== "" &&
      coalesceKey === lastCoalesceKey &&
      now - lastCoalesceAt < 450 &&
      undoStack.length > 0
    ) {
      lastCoalesceAt = now;
      redoStack.length = 0;
      return;
    }
    const top = undoStack.at(-1);
    if (top !== undefined && top.text === prev.text) {
      lastCoalesceKey = coalesceKey;
      lastCoalesceAt = now;
      return;
    }
    undoStack.push(prev);
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack.length = 0;
    lastCoalesceKey = coalesceKey;
    lastCoalesceAt = now;
  }

  function shiftInlineWidgetOffsets(from: number, to: number, insertLen: number): void {
    if (inlineWidgets.length === 0) return;
    const delta = insertLen - (to - from);
    if (delta === 0) return;
    const shiftPos = (p: number) =>
      to <= p ? Math.max(0, p + delta) : from < p ? Math.max(0, from + insertLen) : p;
    for (let i = 0; i < inlineWidgets.length; i += 1) {
      const w = inlineWidgets[i];
      if (w.deleteEndOffset !== undefined) {
        w.deleteEndOffset =
          to <= w.deleteEndOffset ? Math.max(0, w.deleteEndOffset + delta) : w.deleteEndOffset;
      }
      if (w.endOffset !== undefined) {
        if (to <= w.offset) {
          w.offset = Math.max(0, w.offset + delta);
          w.endOffset = Math.max(w.offset, w.endOffset + delta);
        } else if (from >= w.offset && to <= w.endOffset) {
          w.endOffset = Math.max(w.offset, w.endOffset + delta);
        } else if (from < w.endOffset) {
          if (from < w.offset) w.offset = Math.max(0, from + insertLen);
          w.endOffset = Math.max(w.offset, w.endOffset + delta);
        }
      } else {
        w.offset = shiftPos(w.offset);
      }
    }
  }

  function rebuildInlineIndex(): void {
    inlineByLine.clear();
    if (inlineWidgets.length === 0 || lineStarts.length === 0) return;
    for (let i = 0; i < inlineWidgets.length; i += 1) {
      const w = inlineWidgets[i];
      const off = Math.max(0, Math.min(w.offset, docText.length));
      const ln = findLineIndex(lineStarts, off);
      const col = off - lineStarts[ln];
      let endCol = col;
      if (w.endOffset !== undefined && w.endOffset > off) {
        const endOff = Math.max(off, Math.min(w.endOffset, docText.length));
        const endLn = findLineIndex(lineStarts, endOff);
        if (endLn === ln) endCol = endOff - lineStarts[ln];
      }
      let arr = inlineByLine.get(ln);
      if (arr === undefined) {
        arr = [];
        inlineByLine.set(ln, arr);
      }
      arr.push({ col, endCol, widget: w });
    }
    for (const arr of inlineByLine.values()) {
      if (arr.length > 1) arr.sort((a, b) => a.col - b.col);
    }
  }

  function slotSig(slots: readonly LineInlineSlot[] | undefined): string {
    if (slots === undefined || slots.length === 0) return "";
    let s = "";
    for (let i = 0; i < slots.length; i += 1) {
      const w = slots[i];
      s += `${w.col}:${w.endCol}:${w.widget.id}|`;
    }
    return s;
  }

  function slotsMatchLine(
    prev: CachedLine,
    slots: readonly LineInlineSlot[] | undefined,
    sig: string,
  ): boolean {
    if (prev.inlineSig !== sig) return false;
    if (slots === undefined) return true;
    for (let i = 0; i < slots.length; i += 1) {
      if (slots[i].widget.el.parentNode !== prev.el) return false;
    }
    return true;
  }

  function rerenderTouchedInlineLines(prevLines: Iterable<number>, focused: boolean): number {
    const touched = new Set<number>([...prevLines, ...inlineByLine.keys()]);
    let changed = 0;
    for (const ln of touched) {
      if (ln < 0 || ln >= cached.length) continue;
      const slots = inlineByLine.get(ln);
      const sig = slotSig(slots);
      if (slotsMatchLine(cached[ln], slots, sig)) continue;
      rerenderDecoratedLine(ln, focused);
      changed += 1;
    }
    return changed;
  }

  function shiftPlainStringStarts(from: number, to: number, insertLen: number): void {
    if (plainStringStarts === null || plainStringStarts.size === 0) return;
    const delta = insertLen - (to - from);
    if (delta === 0 && from === to) return;
    const shifted = new Set<number>();
    for (const pos of plainStringStarts) {
      if (pos < from) shifted.add(pos);
      else if (pos >= to) shifted.add(pos + delta);
    }
    plainStringStarts = shifted;
  }

  function finishEdit(from: number, to: number, insertLen: number, scroll = true): void {
    rememberSel();
    errorMark = null;
    if (from !== to || insertLen > 0) {
      shiftPlainStringStarts(from, to, insertLen);
      shiftInlineWidgetOffsets(from, to, insertLen);
      syncDOM();
      options.onEdit?.(from, to, insertLen);
    } else {
      syncDOM();
    }
    if (scroll) ensureCaretVisible();
    options.onChange?.(docText);
  }

  function emitDiffEdit(prev: string, next: string, forceFinish = false): void {
    let start = 0;
    const minLen = Math.min(prev.length, next.length);
    while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) start += 1;
    let prevEnd = prev.length;
    let nextEnd = next.length;
    while (
      prevEnd > start &&
      nextEnd > start &&
      prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
    ) {
      prevEnd -= 1;
      nextEnd -= 1;
    }
    if (forceFinish || prevEnd !== start || nextEnd !== start) {
      finishEdit(start, prevEnd, nextEnd - start);
    }
  }

  function visualColumn(line: string, col: number): number {
    const limit = col < line.length ? col : line.length;
    if (line.indexOf("\t") < 0) return limit;
    let v = 0;
    for (let i = 0; i < limit; i += 1) {
      if (line.charCodeAt(i) === 9) {
        v += 2 - (v & 1);
      } else {
        v += 1;
      }
    }
    return v;
  }

  function applySnapshot(snap: Snapshot): void {
    const prev = docText;
    docText = snap.text;
    input.value = docText;
    const s = Math.max(0, Math.min(snap.start, docText.length));
    const e = Math.max(s, Math.min(snap.end, docText.length));
    input.setSelectionRange(s, e);
    lastCoalesceKey = "";
    emitDiffEdit(prev, docText, true);
  }

  function doUndo(): void {
    const prev = undoStack.pop();
    if (prev === undefined) return;
    redoStack.push({ text: docText, start: input.selectionStart, end: input.selectionEnd });
    applySnapshot(prev);
  }

  function doRedo(): void {
    const next = redoStack.pop();
    if (next === undefined) return;
    undoStack.push({ text: docText, start: input.selectionStart, end: input.selectionEnd });
    applySnapshot(next);
  }

  function replaceRange(from: number, to: number, insert: string, nextCaret: number): void {
    pushUndo({ text: docText, start: input.selectionStart, end: input.selectionEnd });
    docText = docText.slice(0, from) + insert + docText.slice(to);
    input.value = docText;
    const clamped = Math.max(0, Math.min(nextCaret, docText.length));
    input.setSelectionRange(clamped, clamped);
    closeAutocomplete();
    finishEdit(from, to, insert.length);
  }

  const vimBuf: VimBuffer = {
    text: () => docText,
    caret: () => input.selectionStart,
    selection: () => [input.selectionStart, input.selectionEnd],
    setSelection(start, end) {
      input.setSelectionRange(start, end);
      updateCursorVisuals();
      ensureCaretVisible();
    },
    replace: replaceRange,
    matchBracket: (offset) => matchBracketCached(docText, cached, lineStarts, offset),
    undo: doUndo,
    redo: doRedo,
    onPlay: options.onPlay,
    onStop: options.onStop,
    onCommand: (cmd) => options.onCommand?.(cmd) ?? null,
  };

  let vim: VimController | null = null;
  let vimWanted = false;
  let vimLoading: Promise<void> | null = null;
  let destroyed = false;

  function getVimStatus(): VimStatus {
    return vim?.status() ?? (vimWanted ? { ...VIM_OFF, enabled: true } : VIM_OFF);
  }

  function syncBar(): void {
    const st = getVimStatus();
    const open = st.enabled || docHint !== null;
    bar.classList.toggle("ed-bar-open", open);
    if (st.enabled) {
      barLeft.textContent =
        st.commandLine !== "" ? st.commandLine : `-- ${st.mode.toUpperCase()} --`;
      barRight.className = docHint !== null && !st.pending && !st.message ? "ed-bar-doc" : "";
      barRight.textContent = [st.pending, st.message].filter(Boolean).join("  ") || (docHint ?? "");
    } else if (docHint !== null) {
      barLeft.textContent = "";
      barRight.className = "ed-bar-doc";
      barRight.textContent = docHint;
    }
  }

  const hlCtx = hlCanvas.getContext("2d");
  const minimapCtx = minimapCanvas.getContext("2d");
  const MAX_TILE = 3072;
  const TILE_STEP = 256;
  let cachedMetrics: { charW: number; lineH: number; padX: number; padY: number } | null = null;
  let cachedVpW = 0;
  let cachedVpH = 0;
  let cachedScrollerW = 0;
  let cachedScrollerH = 0;
  let cachedScrollTop = 0;
  let cachedScrollLeft = 0;
  let cachedScrollH = 0;
  let cachedMinimapW = 0;
  let cachedMinimapH = 0;
  let cachedGutterW = 0;
  let tileX = 0;
  let tileY = 0;
  let tileW = 0;
  let tileH = 0;
  let cachedStageW = 0;
  let cachedStageH = 0;
  let cachedFg = "";
  let cachedVpColor = "";
  let cachedGutterFg = "";
  let cachedErrColor = "";
  let overlayHasContent = false;
  let dropCaretOffset: number | null = null;
  let cachedAccent = "";
  let cachedTokColors: Record<string, string> = {};
  let minimapCodeCanvas: HTMLCanvasElement | null = null;
  let minimapCodeCtx: CanvasRenderingContext2D | null = null;
  let minimapCodeDirty = true;
  const minimapDirtyLines = new Set<number>();
  let minimapCodeW = 0;
  let minimapCodeDpr = 0;
  let minimapCodeLines = 0;
  let minimapHover = false;
  let minimapGrabOffset = 0;
  let lastActiveLine = -1;
  let lastErrorLine = -1;
  let bracketLinesRendered: number[] = [];
  let lastBracketFocused = false;
  let cachedSelColor = "";
  const overlayMetrics: OverlayMetrics = {
    ctx: hlCtx as CanvasRenderingContext2D,
    width: 0,
    height: 0,
    gutterW: 0,
    ox: 0,
    oy: 0,
    padX: 10,
    padY: 6,
    charW: 9,
    lineH: 20,
    lineCount: 0,
    lineStart: (ln) => lineStarts[ln] ?? 0,
    lineText: (ln) => cached[ln]?.text ?? "",
    lineForOffset: (off) => findLineIndex(lineStarts, off),
    visualCol: (ln, col) => visualColumn(cached[ln]?.text ?? "", col),
    lineY: (ln) => lineTopOf(ln) - tileY,
    colX: (ln, col, afterWidget = false) => colToStageX(ln, col, afterWidget) - tileX,
    spanRects: (ln, c0, c1) => {
      if ((lineRows[ln] ?? 1) <= 1) {
        const { lineH } = measureMetrics();
        const x0 = colToStageX(ln, c0, true);
        const x1 = colToStageX(ln, c1, false);
        return [x0 - tileX, lineTopOf(ln) - tileY, x1 - x0, lineH];
      }
      const raw = spanStageRects(ln, c0, c1);
      if (tileX === 0 && tileY === 0) return raw;
      const shifted = new Array<number>(raw.length);
      for (let k = 0; k < raw.length; k += 4) {
        shifted[k] = raw[k] - tileX;
        shifted[k + 1] = raw[k + 1] - tileY;
        shifted[k + 2] = raw[k + 2];
        shifted[k + 3] = raw[k + 3];
      }
      return shifted;
    },
    blockCanvas: (id) => visibleBlockCanvas(id),
  };

  function clearWrapCaches(): void {
    wrapRectCache.clear();
    cachedCaretKey = "";
    cachedCaretPos = null;
  }

  function needsTileShift(): boolean {
    const sl = cachedScrollLeft;
    const st = cachedScrollTop;
    const margin = TILE_STEP >> 1;
    const vw = Math.min(MAX_TILE, Math.max(0, cachedVpW - cachedGutterW));
    const vh = Math.min(MAX_TILE, cachedVpH);
    if (tileW <= 0 || tileH <= 0) return true;
    if (tileX > 0 && sl < tileX + margin) return true;
    if (tileX + tileW < cachedStageW && sl + vw > tileX + tileW - margin) return true;
    if (tileY > 0 && st < tileY + margin) return true;
    if (tileY + tileH < cachedStageH && st + vh > tileY + tileH - margin) return true;
    return false;
  }

  function syncOverlayTile(force = false): void {
    if (!force && !tileLayoutDirty && tileW > 0 && tileH > 0) return;
    tileLayoutDirty = false;
    const vw = Math.max(0, scroller.clientWidth - cachedGutterW);
    const vh = scroller.clientHeight;
    cachedScrollerW = scroller.clientWidth;
    cachedScrollerH = vh;
    const sw = Math.max(stage.clientWidth, vw);
    const sh = Math.max(stage.clientHeight, vh);
    cachedStageW = sw;
    cachedStageH = sh;
    if (sw <= 0 || sh <= 0) {
      tileW = 0;
      tileH = 0;
      return;
    }
    const capW = Math.min(MAX_TILE, Math.max(vw + TILE_STEP * 2, 768));
    const capH = Math.min(MAX_TILE, Math.max(vh + TILE_STEP * 2, 768));
    const nx =
      sw <= capW
        ? 0
        : Math.max(
            0,
            Math.min(
              sw - capW,
              Math.floor((scroller.scrollLeft - TILE_STEP) / TILE_STEP) * TILE_STEP,
            ),
          );
    const ny =
      sh <= capH
        ? 0
        : Math.max(
            0,
            Math.min(
              sh - capH,
              Math.floor((scroller.scrollTop - TILE_STEP) / TILE_STEP) * TILE_STEP,
            ),
          );
    const nw = Math.min(capW, sw - nx);
    const nh = Math.min(capH, sh - ny);
    if (nx !== tileX || ny !== tileY || nw !== tileW || nh !== tileH) {
      tileX = nx;
      tileY = ny;
      tileW = nw;
      tileH = nh;
      const nextCss = `.ed-hl{left:${nx}px;top:${ny}px;width:${nw}px;height:${nh}px}`;
      if (nextCss !== hlCss) {
        hlCss = nextCss;
        syncDynSheet();
      }
    }
  }

  function readThemeColors(): void {
    const cs = getComputedStyle(frame);
    cachedFg = cs.color || "#58a6ff";
    cachedVpColor = cs.getPropertyValue("--minimap-vp").trim() || "rgba(85,214,232,0.16)";
    cachedGutterFg = cs.getPropertyValue("--editor-gutter-fg").trim() || "#5b6371";
    cachedErrColor = cs.getPropertyValue("--editor-error").trim() || "#ff6b6b";
    cachedAccent = cs.getPropertyValue("--accent").trim() || "#55d6e8";
    cachedSelColor = cs.getPropertyValue("--editor-selection").trim() || "rgba(88,166,255,0.28)";
    const tok = (v: string, fb: string) => cs.getPropertyValue(v).trim() || fb;
    const punc = tok("--tok-punctuation", "#d986ff");
    cachedTokColors = {
      comment: tok("--tok-comment", cachedGutterFg),
      string: tok("--tok-string", "#70d98b"),
      number: tok("--tok-number", "#ffca28"),
      punctuation: punc,
      structure: punc,
      keyword: tok("--tok-keyword", "#d986ff"),
      function: tok("--tok-function", "#7491d2"),
      name: tok("--tok-name", "#70d98b"),
      "": cachedFg,
    };
    minimapCodeDirty = true;
    minimapDirtyLines.clear();
  }

  function refreshLineTops(): void {
    const { lineH, padY } = measureMetrics();
    const len = cached.length;
    if (lineTops.length !== len) lineTops = new Array<number>(len);
    if (lineRows.length !== len) lineRows = new Array<number>(len);
    const useDom = (wordWrap || blockSlots.size > 0) && len > 0 && cached[0].el.offsetHeight > 0;
    let multiRows: Set<number> | null = null;
    // Pass 1: pure layout reads (never interleave DOM attribute writes inside offsetTop/offsetHeight reads)
    for (let i = 0; i < len; i += 1) {
      const el = cached[i].el;
      lineTops[i] = useDom ? padY + el.offsetTop : padY + i * lineH;
      const rows = useDom && wordWrap ? Math.max(1, Math.round(el.offsetHeight / lineH)) : 1;
      lineRows[i] = rows;
      if (rows > 1) {
        multiRows ??= new Set();
        multiRows.add(rows);
      }
    }
    // Pass 2: batched DOM attribute & stylesheet writes
    for (let i = 0; i < len; i += 1) {
      const g = gutterLines[i];
      if (g !== undefined) {
        const want = lineRows[i] > 1 ? String(lineRows[i]) : "";
        if ((g.dataset.rows ?? "") !== want) g.dataset.rows = want;
      }
    }
    let nextWrap = "";
    if (multiRows !== null) {
      for (const r of multiRows)
        nextWrap += `.ed-gutter-line[data-rows="${r}"]{height:calc(${r} * 1.45em)}`;
    }
    if (nextWrap !== wrapCss) {
      wrapCss = nextWrap;
      syncDynSheet();
    }
    clearWrapCaches();
  }

  function lineTopOf(ln: number): number {
    const { lineH, padY } = measureMetrics();
    if (ln >= 0 && ln < lineTops.length) return lineTops[ln];
    return padY + Math.max(0, ln) * lineH;
  }

  function domPosForCol(ln: number, targetCol: number, preferAfter = false): [Node, number] | null {
    const el = cached[ln]?.el;
    if (el === undefined) return null;
    const ws = inlineByLine.get(ln);
    let cur = 0;
    let slotIdx = 0;
    const walkText = (node: Node): [Node, number] | null => {
      if (node.nodeType === 3) {
        const n = node.textContent?.length ?? 0;
        if (targetCol <= cur + n) return [node, Math.max(0, targetCol - cur)];
        cur += n;
        return null;
      }
      for (let c = node.firstChild; c !== null; c = c.nextSibling) {
        const hit = walkText(c);
        if (hit !== null) return hit;
      }
      return null;
    };
    const kids = el.childNodes;
    for (let i = 0; i < kids.length; i += 1) {
      const child = kids[i];
      if (ws !== undefined && slotIdx < ws.length && child === ws[slotIdx].widget.el) {
        const slot = ws[slotIdx++];
        if (targetCol < slot.col || (targetCol === slot.col && !preferAfter)) return [el, i];
        if (targetCol <= slot.endCol) return [el, i + 1];
        cur = slot.endCol;
        continue;
      }
      const hit = walkText(child);
      if (hit !== null) return hit;
    }
    return [el, kids.length];
  }

  function charStageRect(
    ln: number,
    col: number,
    stageRect: DOMRect,
  ): { l: number; r: number; t: number } | null {
    const ws = inlineByLine.get(ln);
    if (ws !== undefined) {
      for (let i = 0; i < ws.length; i += 1) {
        const s = ws[i];
        if (col >= s.col && col < s.endCol) {
          const br = s.widget.el.getBoundingClientRect();
          if (br.height > 0) {
            return {
              l: br.left - stageRect.left,
              r: br.right - stageRect.left,
              t: br.top - stageRect.top,
            };
          }
        }
      }
    }
    const text = cached[ln]?.text ?? "";
    if (col < 0 || col >= text.length) return null;
    const step = hasPairAt(text, col) ? 2 : 1;
    const a = domPosForCol(ln, col, true);
    const b = domPosForCol(ln, col + step, false);
    if (a === null || b === null) return null;
    scratchRange ??= document.createRange();
    scratchRange.setStart(a[0], a[1]);
    scratchRange.setEnd(b[0], b[1]);
    const rects = scratchRange.getClientRects();
    const r = rects[0] ?? scratchRange.getBoundingClientRect();
    if (r.height <= 0) return null;
    return { l: r.left - stageRect.left, r: r.right - stageRect.left, t: r.top - stageRect.top };
  }

  function caretStagePos(
    ln: number,
    col: number,
    stageRectOrFn?: DOMRect | (() => DOMRect),
    useCache = false,
  ): [number, number] {
    if ((lineRows[ln] ?? 1) <= 1) return [colToStageX(ln, col, false), lineTopOf(ln)];
    const ck = useCache ? `${ln}:${col}` : "";
    if (useCache && ck === cachedCaretKey && cachedCaretPos !== null) return cachedCaretPos;
    const { padX } = measureMetrics();
    const text = cached[ln]?.text ?? "";
    const len = text.length;
    if (len === 0) return [padX, lineTopOf(ln)];
    const sr =
      typeof stageRectOrFn === "function"
        ? stageRectOrFn()
        : (stageRectOrFn ?? stage.getBoundingClientRect());
    let pos: [number, number];
    if (col < len) {
      const r = charStageRect(ln, col, sr);
      if (r !== null) pos = [r.l, r.t];
      else {
        const lastCol = len >= 2 && hasPairAt(text, len - 2) ? len - 2 : len - 1;
        const rLast = charStageRect(ln, lastCol, sr);
        pos = rLast !== null ? [rLast.r, rLast.t] : [padX, lineTopOf(ln)];
      }
    } else {
      const lastCol = len >= 2 && hasPairAt(text, len - 2) ? len - 2 : len - 1;
      const r = charStageRect(ln, lastCol, sr);
      pos = r !== null ? [r.r, r.t] : [padX, lineTopOf(ln)];
    }
    if (useCache) {
      cachedCaretKey = ck;
      cachedCaretPos = pos;
    }
    return pos;
  }

  function spanStageRects(
    ln: number,
    c0: number,
    c1: number,
    stageRectOrFn?: DOMRect | (() => DOMRect),
  ): number[] {
    const { lineH } = measureMetrics();
    if ((lineRows[ln] ?? 1) <= 1) {
      const x0 = colToStageX(ln, c0, true);
      const x1 = colToStageX(ln, c1, false);
      return [x0, lineTopOf(ln), x1 - x0, lineH];
    }
    const key = `${ln}:${c0}:${c1}`;
    const hit = wrapRectCache.get(key);
    if (hit !== undefined) return hit;
    const a = domPosForCol(ln, c0, true);
    const b = domPosForCol(ln, c1, false);
    if (a === null || b === null) return [];
    scratchRange ??= document.createRange();
    scratchRange.setStart(a[0], a[1]);
    scratchRange.setEnd(b[0], b[1]);
    const sr =
      typeof stageRectOrFn === "function"
        ? stageRectOrFn()
        : (stageRectOrFn ?? stage.getBoundingClientRect());
    const rects = scratchRange.getClientRects();
    const out: number[] = [];
    for (let i = 0; i < rects.length; i += 1) {
      const r = rects[i];
      if (r.height > 0) out.push(r.left - sr.left, r.top - sr.top, r.width, r.height);
    }
    if (wrapRectCache.size > 512) wrapRectCache.clear();
    wrapRectCache.set(key, out);
    return out;
  }

  function colToStageX(ln: number, col: number, afterWidget = false): number {
    const { charW, padX } = measureMetrics();
    const text = cached[ln]?.text ?? "";
    const ws = inlineByLine.get(ln);
    if (ws === undefined || ws.length === 0) {
      return padX + visualColumn(text, col) * charW;
    }
    let x = padX;
    let prevVCol = 0;
    const targetVCol = visualColumn(text, col);
    for (let i = 0; i < ws.length; i += 1) {
      const slot = ws[i];
      const v0 = visualColumn(text, slot.col);
      const v1 = visualColumn(text, slot.endCol);
      if (col < slot.col || (col === slot.col && !afterWidget && slot.endCol === slot.col)) {
        return x + (targetVCol - prevVCol) * charW;
      }
      if (col === slot.col && slot.endCol > slot.col) {
        return x + (v0 - prevVCol) * charW;
      }
      x += (v0 - prevVCol) * charW + slot.widget.widthPx;
      prevVCol = v1;
      if (col <= slot.endCol) return x;
    }
    return x + (targetVCol - prevVCol) * charW;
  }

  function visibleBlockCanvas(id: string): HTMLCanvasElement | null {
    const slot = blockSlots.get(id);
    const cv = blockCanvases.get(id);
    if (slot === undefined || cv === undefined) return null;
    const { padY } = measureMetrics();
    const h = slot.offsetHeight;
    if (h <= 0) return null;
    const y = padY + slot.offsetTop - scroller.scrollTop;
    if (y + h < -40 || y > cachedVpH + 40) return null;
    return cv;
  }

  function syncBlockSlots(force = false): boolean {
    const len = cached.length;
    let sig = `${len}|`;
    for (let i = 0; i < blockWidgets.length; i += 1) {
      const b = blockWidgets[i];
      sig += `${b.id}@${b.line}:${b.kind},`;
    }
    if (!force && sig === lastBlockSig) return false;
    lastBlockSig = sig;
    const prevCanvases = new Map(blockCanvases);
    for (let i = 0; i < activeBlockNodes.length; i += 1) activeBlockNodes[i].remove();
    activeBlockNodes.length = 0;
    blockSlots.clear();
    blockCanvases.clear();
    if (blockWidgets.length === 0 || len === 0) {
      refreshLineTops();
      return true;
    }
    // Insert in reverse order per line so `.after()` preserves original declaration order
    for (let i = blockWidgets.length - 1; i >= 0; i -= 1) {
      const b = blockWidgets[i];
      const ln = Math.max(0, Math.min(len - 1, b.line));
      const slot = mk("div", `ed-viz-slot is-${b.kind}`);
      slot.dataset.vizId = b.id;
      const cv = prevCanvases.get(b.id) ?? mk("canvas", "ed-viz-canvas");
      slot.append(cv);
      cached[ln].el.after(slot);
      const pad = mk("div", `ed-gutter-pad is-${b.kind}`);
      gutterLines[ln]?.after(pad);
      blockSlots.set(b.id, slot);
      blockCanvases.set(b.id, cv);
      activeBlockNodes.push(slot, pad);
    }
    refreshLineTops();
    return true;
  }

  function resetCaretBlink(): void {
    clearTimeout(caretBlinkTimer);
    if (frame.classList.contains("ed-focused")) {
      caretEl.classList.add("ed-caret-solid");
      caretBlinkTimer = setTimeout(() => {
        caretEl.classList.remove("ed-caret-solid");
      }, 530);
    } else {
      caretEl.classList.remove("ed-caret-solid");
    }
  }

  function updateCaretLayer(): void {
    if (!isFocused()) return;
    const { charW, lineH } = measureMetrics();
    const showVimBlock = (vim?.isEnabled() ?? vimWanted) && (vim?.mode() ?? "normal") !== "insert";
    const caret = activeCaret();
    const ln = findLineIndex(lineStarts, caret);
    const col = caret - (lineStarts[ln] ?? 0);
    const [cx, cy] = caretStagePos(ln, col, undefined, true);
    caretEl.classList.toggle("ed-caret-block", showVimBlock);
    const wCss = showVimBlock ? `;width:${Math.max(Math.round(charW), 7)}px` : "";
    const nextCss = `.ed-caret{transform:translate3d(${Math.round(cx)}px,${Math.round(cy + 1)}px,0);height:${Math.max(4, Math.round(lineH - 2))}px${wCss}}`;
    if (nextCss !== caretCss) {
      caretCss = nextCss;
      syncDynSheet();
    }
  }

  function prepCanvas(
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
  ): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
  }

  function centerLine(ln: number): void {
    const { lineH } = measureMetrics();
    const top = lineTopOf(ln);
    const vh = cachedScrollerH > 0 ? cachedScrollerH : scroller.clientHeight;
    scroller.scrollTop = Math.max(0, top - vh / 2 + lineH / 2);
    cachedScrollTop = scroller.scrollTop;
  }

  function syncScrollCache(): void {
    cachedScrollerW = scroller.clientWidth;
    cachedScrollerH = scroller.clientHeight;
    cachedScrollTop = scroller.scrollTop;
    cachedScrollLeft = scroller.scrollLeft;
    cachedScrollH = 0;
    cachedMinimapW = 0;
    cachedMinimapH = 0;
  }

  function invalidateMetrics(): void {
    cachedMetrics = null;
    tileLayoutDirty = true;
    cachedVpW = Math.min(viewport.clientWidth, 4096);
    cachedVpH = Math.min(viewport.clientHeight, 4096);
    syncScrollCache();
    cachedGutterW = gutters.offsetWidth;
    readThemeColors();
    refreshLineTops();
  }

  function measureMetrics(): { charW: number; lineH: number; padX: number; padY: number } {
    if (cachedMetrics !== null) return cachedMetrics;
    const cs = getComputedStyle(scroller);
    const fontSize = Number.parseFloat(cs.fontSize) || 15;
    const lineH = Number.parseFloat(cs.lineHeight) || fontSize * 1.45;
    let charW = fontSize * 0.6;
    if (hlCtx !== null) {
      hlCtx.font = `${cs.fontSize} ${cs.fontFamily}`;
      const m = hlCtx.measureText("MMMMMMMMMM").width / 10;
      if (m > 0) charW = m;
    }
    cachedMetrics = { charW, lineH, padX: 10, padY: 6 };
    return cachedMetrics;
  }

  function offsetFromPoint(clientX: number, clientY: number): number {
    const rect = viewport.getBoundingClientRect();
    const { charW, lineH, padX } = measureMetrics();
    const ln = findLineIndex(lineTops, clientY - rect.top + scroller.scrollTop);
    const lineText = cached[ln]?.text ?? "";
    const ls = lineStarts[ln] ?? 0;
    if ((lineRows[ln] ?? 1) > 1 && lineText.length > 0) {
      const sr = stage.getBoundingClientRect();
      const relX = clientX - sr.left;
      const relY = clientY - sr.top;
      const baseTop = lineTopOf(ln);
      const targetRow = Math.max(
        0,
        Math.min((lineRows[ln] ?? 1) - 1, Math.floor((relY - baseTop) / lineH)),
      );
      const rowOf = (y: number) => Math.max(0, Math.round((y - baseTop) / lineH));
      let lo = 0;
      let hi = lineText.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const [mx, my] = caretStagePos(ln, mid, sr);
        const mr = rowOf(my);
        if (mr < targetRow || (mr === targetRow && mx < relX)) lo = mid + 1;
        else hi = mid;
      }
      let col = lo;
      if (col > 0) {
        const prevCol = col >= 2 && hasPairAt(lineText, col - 2) ? col - 2 : col - 1;
        const rPrev = charStageRect(ln, prevCol, sr);
        if (rPrev !== null) {
          const pr = rowOf(rPrev.t);
          if (pr === targetRow && relX < (rPrev.l + rPrev.r) * 0.5) col = prevCol;
          else if (pr > targetRow) col = prevCol;
        }
      }
      const ws = inlineByLine.get(ln);
      if (ws !== undefined) {
        for (let i = 0; i < ws.length; i += 1) {
          const s = ws[i];
          if (col > s.col && col < s.endCol) {
            const br = s.widget.el.getBoundingClientRect();
            col = clientX < (br.left + br.right) * 0.5 ? s.col : s.endCol;
            break;
          }
        }
      }
      if (hasPairAt(lineText, col - 1)) col -= 1;
      return ls + col;
    }
    const x = clientX - rect.left - cachedGutterW + scroller.scrollLeft - padX;
    const ws = inlineByLine.get(ln);
    let targetVCol = 0;
    if (ws !== undefined && ws.length > 0) {
      let px = 0;
      let prevVCol = 0;
      let resolved = false;
      for (let i = 0; i < ws.length; i += 1) {
        const slot = ws[i];
        const v0 = visualColumn(lineText, slot.col);
        const v1 = visualColumn(lineText, slot.endCol);
        const segEnd = px + (v0 - prevVCol) * charW;
        if (x <= segEnd) {
          targetVCol = Math.max(0, prevVCol + Math.round((x - px) / charW));
          resolved = true;
          break;
        }
        if (x <= segEnd + slot.widget.widthPx) {
          const snapCol = x < segEnd + slot.widget.widthPx * 0.5 ? slot.col : slot.endCol;
          return ls + snapCol;
        }
        px = segEnd + slot.widget.widthPx;
        prevVCol = v1;
      }
      if (!resolved) targetVCol = Math.max(0, prevVCol + Math.round((x - px) / charW));
    } else {
      targetVCol = Math.max(0, Math.round(x / charW));
    }
    let vcol = 0;
    let col = 0;
    while (col < lineText.length && vcol < targetVCol) {
      vcol = lineText.charCodeAt(col) === 9 ? vcol + (2 - (vcol & 1)) : vcol + 1;
      col += 1;
    }
    if (hasPairAt(lineText, col - 1)) col -= 1;
    return ls + col;
  }

  function ensureCaretVisible(): void {
    const caret = activeCaret();
    const lineIdx = findLineIndex(lineStarts, caret);
    const { charW, lineH, padX } = measureMetrics();
    const [caretX, top] = caretStagePos(lineIdx, caret - (lineStarts[lineIdx] ?? 0));
    const bottom = top + lineH;
    if (cachedScrollerH <= 0) cachedScrollerH = scroller.clientHeight;
    const viewH = cachedScrollerH;
    const bottomPad = 24;
    if (viewH > 0) {
      if (top < cachedScrollTop + 2) {
        scroller.scrollTop = Math.max(0, top - 4);
        cachedScrollTop = scroller.scrollTop;
      } else if (bottom > cachedScrollTop + viewH - bottomPad) {
        scroller.scrollTop = Math.max(0, bottom - viewH + bottomPad + 4);
        cachedScrollTop = scroller.scrollTop;
      }
    }
    if (wordWrap) {
      if (cachedScrollLeft !== 0) {
        scroller.scrollLeft = 0;
        cachedScrollLeft = 0;
      }
      return;
    }
    if (cachedScrollerW <= 0) cachedScrollerW = scroller.clientWidth;
    const visW = Math.max(1, cachedScrollerW - cachedGutterW);
    const marginX = Math.min(charW * 4, visW * 0.25);
    if (caretX < cachedScrollLeft + marginX) {
      scroller.scrollLeft =
        caretX <= padX + charW * 2 ? 0 : Math.max(0, Math.floor(caretX - marginX));
      cachedScrollLeft = scroller.scrollLeft;
    } else if (caretX + charW > cachedScrollLeft + visW - marginX) {
      scroller.scrollLeft = Math.max(0, Math.ceil(caretX + charW - visW + marginX));
      cachedScrollLeft = scroller.scrollLeft;
    }
  }

  function moveGutterClass(prev: number, next: number, cls: string, syncLine = false): number {
    if (prev === next) return prev;
    gutterLines[prev]?.classList.remove(cls);
    gutterLines[next]?.classList.add(cls);
    if (syncLine) {
      cached[prev]?.el.classList.remove(cls);
      cached[next]?.el.classList.add(cls);
    }
    return next;
  }

  function rerenderDecoratedLine(ln: number, focused: boolean): void {
    const row = cached[ln];
    if (row === undefined) return;
    const errCol = errorMark !== null && errorMark.line === ln ? errorMark.col : null;
    let m1: number | null = null;
    let m2: number | null = null;
    let ok = true;
    if (focused && activeBracket !== null) {
      const ls = lineStarts[ln];
      const le = ls + row.text.length;
      if (activeBracket.a >= ls && activeBracket.a < le) {
        m1 = activeBracket.a - ls;
        ok = activeBracket.matched;
      }
      if (
        activeBracket.matched &&
        activeBracket.b !== activeBracket.a &&
        activeBracket.b >= ls &&
        activeBracket.b < le
      ) {
        const colB = activeBracket.b - ls;
        if (m1 === null) m1 = colB;
        else m2 = colB;
      }
    }
    const slots = inlineByLine.get(ln);
    renderLineNode(row.el, row.text, row.tokens, errCol, m1, m2, ok, slots);
    row.marked = errCol !== null || m1 !== null;
    row.inlineSig = slotSig(slots);
  }

  function applyBracketDecorations(focused: boolean): void {
    const nextLines: number[] = [];
    if (focused && activeBracket !== null) {
      const la = findLineIndex(lineStarts, activeBracket.a);
      nextLines.push(la);
      if (activeBracket.matched && activeBracket.b !== activeBracket.a) {
        const lb = findLineIndex(lineStarts, activeBracket.b);
        if (lb !== la) nextLines.push(lb);
      }
    }
    for (let i = 0; i < bracketLinesRendered.length; i += 1) {
      const oldLn = bracketLinesRendered[i];
      if (!nextLines.includes(oldLn)) rerenderDecoratedLine(oldLn, focused);
    }
    for (let i = 0; i < nextLines.length; i += 1) {
      rerenderDecoratedLine(nextLines[i], focused);
    }
    bracketLinesRendered = nextLines;
    lastBracketFocused = focused;
  }

  function syncDOM(): void {
    const lines = docText.split("\n");
    const prevLen = cached.length;
    lineStarts = lineOffsets(lines);
    rebuildInlineIndex();
    const activeLine = findLineIndex(lineStarts, input.selectionStart);

    let state = scoreParser.startState();
    const nextCache: CachedLine[] = new Array(lines.length);
    const dirtyLines: number[] = [];
    let newCodeFrag: DocumentFragment | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const text = lines[i];
      const prev = cached[i];
      const errCol = errorMark !== null && errorMark.line === i ? errorMark.col : null;
      const slots = inlineByLine.get(i);
      const sig = slotSig(slots);

      if (
        !forceRetokenize &&
        prev !== undefined &&
        prev.text === text &&
        statesEqual(prev.startState, state) &&
        errCol === null &&
        !prev.marked &&
        slotsMatchLine(prev, slots, sig)
      ) {
        nextCache[i] = prev;
        state = prev.endState;
        continue;
      }

      dirtyLines.push(i);
      const { tokens, endState } = tokenizeLine(text, state, lineStarts[i], plainStringStarts);
      const el = prev?.el ?? mk("div", "ed-line");
      renderLineNode(el, text, tokens, errCol, null, null, true, slots);
      if (prev === undefined) {
        newCodeFrag ??= document.createDocumentFragment();
        newCodeFrag.append(el);
      }
      nextCache[i] = {
        text,
        startState: scoreParser.copyState(state),
        endState,
        tokens,
        el,
        marked: errCol !== null,
        inlineSig: sig,
      };
      state = endState;
    }
    if (newCodeFrag !== null) codeEl.append(newCodeFrag);

    while (cached.length > lines.length) {
      cached.pop()?.el.remove();
    }
    const wasForceRetokenize = forceRetokenize;
    cached = nextCache;
    forceRetokenize = false;
    if (
      !wasForceRetokenize &&
      !minimapCodeDirty &&
      minimapCodeCanvas !== null &&
      prevLen === lines.length &&
      dirtyLines.length <= 32
    ) {
      for (let d = 0; d < dirtyLines.length; d += 1) {
        minimapDirtyLines.add(dirtyLines[d]);
      }
    } else {
      minimapCodeDirty = true;
      minimapDirtyLines.clear();
    }
    bracketLinesRendered = [];

    // Match brackets from freshly cached tokens and decorate only the 1-2 touched lines.
    const focused = frame.classList.contains("ed-focused");
    activeBracket = matchBracketCached(docText, cached, lineStarts, input.selectionStart);
    if (focused && activeBracket !== null) {
      applyBracketDecorations(true);
    } else {
      lastBracketFocused = focused;
    }

    // Sync gutter line count + O(1) active/error class updates
    if (gutterLines.length < lines.length) {
      const gFrag = document.createDocumentFragment();
      for (let g = gutterLines.length; g < lines.length; g += 1) {
        const num = mk("div", "ed-gutter-line");
        num.textContent = String(g + 1);
        gutterLines.push(num);
        gFrag.append(num);
      }
      gutters.append(gFrag);
    }
    while (gutterLines.length > lines.length) {
      gutterLines.pop()?.remove();
    }
    const blocksChanged = syncBlockSlots();
    if (wordWrap && !blocksChanged) {
      const len = cached.length;
      if (
        prevLen === len &&
        lineTops.length === len &&
        lineRows.length === len &&
        blockSlots.size === 0 &&
        dirtyLines.length <= 8
      ) {
        // Incremental O(dirty) check: skip synchronous offsetHeight layout entirely for
        // ASCII single-row lines that fit comfortably within the wrap width.
        const { charW, lineH, padX } = measureMetrics();
        const availW = cachedScrollerW > 0 ? cachedScrollerW - cachedGutterW - padX * 2 - 24 : 0;
        let rowsChanged = false;
        let touchedWrapped = false;
        for (let d = 0; d < dirtyLines.length; d += 1) {
          const ln = dirtyLines[d];
          const rowText = cached[ln].text;
          if (lineRows[ln] === 1 && !inlineByLine.has(ln) && availW > 0) {
            let ascii = true;
            for (let k = 0; k < rowText.length; k += 1) {
              if (rowText.charCodeAt(k) >= 128) {
                ascii = false;
                break;
              }
            }
            if (ascii && visualColumn(rowText, rowText.length) * charW * 1.05 < availW) {
              continue;
            }
          }
          const oh = cached[ln].el.offsetHeight;
          if (oh <= 0) {
            rowsChanged = true;
            break;
          }
          const nr = Math.max(1, Math.round(oh / lineH));
          if (nr !== lineRows[ln]) {
            rowsChanged = true;
            break;
          }
          if (nr > 1) touchedWrapped = true;
        }
        if (rowsChanged) {
          tileLayoutDirty = true;
          cachedScrollH = 0;
          refreshLineTops();
        } else if (touchedWrapped) {
          clearWrapCaches();
        } else if (dirtyLines.length > 0) {
          cachedCaretKey = "";
          cachedCaretPos = null;
        }
      } else {
        tileLayoutDirty = true;
        cachedScrollH = 0;
        refreshLineTops();
      }
    } else if (prevLen !== lines.length || blocksChanged || !wordWrap) {
      tileLayoutDirty = true;
      cachedScrollH = 0;
    }
    const digits = String(lines.length).length;
    if (digits !== lastGutterDigits) {
      lastGutterDigits = digits;
      cachedGutterW = gutters.offsetWidth;
      tileLayoutDirty = true;
    }
    if (lastActiveLine >= lines.length) lastActiveLine = -1;
    if (lastErrorLine >= lines.length) lastErrorLine = -1;
    lastActiveLine = moveGutterClass(lastActiveLine, activeLine, "ed-active-line", true);
    cached[activeLine]?.el.classList.add("ed-active-line");
    lastErrorLine = moveGutterClass(
      lastErrorLine,
      errorMark !== null ? errorMark.line : -1,
      "ed-err-line",
    );
    updateCaretLayer();
    drawOverlay(true);
  }

  function updateCursorVisuals(): void {
    rememberSel();
    resetCaretBlink();
    const prevBracket = activeBracket;
    const focused = isFocused();
    const caret = activeCaret();
    activeBracket = matchBracketCached(docText, cached, lineStarts, caret);
    const bracketChanged =
      prevBracket?.a !== activeBracket?.a ||
      prevBracket?.b !== activeBracket?.b ||
      prevBracket?.matched !== activeBracket?.matched ||
      (activeBracket !== null && focused !== lastBracketFocused);
    const activeLine = findLineIndex(lineStarts, caret);
    options.onCursor?.(
      activeLine + 1,
      caret - lineStarts[activeLine] + 1,
      caret,
      input.selectionStart,
      input.selectionEnd,
    );
    lastActiveLine = moveGutterClass(lastActiveLine, activeLine, "ed-active-line", true);
    if (bracketChanged) {
      applyBracketDecorations(focused);
    }
    updateCaretLayer();
    const hasSel = input.selectionEnd > input.selectionStart;
    if (hasSel || hadSelDrawn || tileLayoutDirty) {
      drawOverlay(false);
    }
  }

  function syncCursorIfMoved(ensureVisible = true): void {
    if (
      input.selectionStart === lastSelStart &&
      input.selectionEnd === lastSelEnd &&
      input.selectionDirection === lastSelDir
    ) {
      return;
    }
    updateCursorVisuals();
    if (ensureVisible) ensureCaretVisible();
  }

  function drawOverlay(redrawMinimap = false, forceTile = false): void {
    if (cachedVpW <= 0 || cachedVpH <= 0) invalidateMetrics();
    syncOverlayTile(forceTile);
    const w = tileW;
    const h = tileH;
    const selStart = input.selectionStart;
    const selEnd = input.selectionEnd;
    const hasSel = selEnd > selStart;
    hadSelDrawn = hasSel;
    const hasDraw =
      highlights.length > 0 || hasSel || dropCaretOffset !== null || overlayPainter !== null;
    if (w > 0 && h > 0 && hlCtx !== null && (hasDraw || overlayHasContent)) {
      prepCanvas(hlCanvas, hlCtx, w, h);
      if (hasDraw) {
        const { charW, lineH } = measureMetrics();
        const ox = -tileX;
        const oy = -tileY;
        let sr: DOMRect | undefined;
        const stageRect = () => (sr ??= stage.getBoundingClientRect());

        const fillClip = (x0: number, x1: number, minW: number, y: number, rh: number) => {
          const left = Math.max(0, x0);
          const right = Math.min(w, Math.max(x0 + minW, x1));
          if (right > left && y + rh >= 0 && y <= h) hlCtx.fillRect(left, y, right - left, rh);
        };

        // Selection highlight rectangles + CodeMirror-style visible occurrence matches
        if (hasSel) {
          if (cachedSelColor === "") readThemeColors();
          hlCtx.fillStyle = cachedSelColor;
          const sLn = findLineIndex(lineStarts, selStart);
          const eLn = findLineIndex(lineStarts, Math.min(selEnd, docText.length));
          for (let ln = sLn; ln <= eLn; ln += 1) {
            const topY = lineTopOf(ln) + oy;
            const lnH = (lineRows[ln] ?? 1) * lineH;
            if (topY + lnH < 0 || topY > h) continue;
            const ls = lineStarts[ln];
            const lineLen = cached[ln]?.text.length ?? 0;
            const c0 = ln === sLn ? selStart - ls : 0;
            const c1 = ln === eLn ? Math.min(lineLen, selEnd - ls) : lineLen;
            if ((lineRows[ln] ?? 1) > 1 && c1 > c0) {
              const rs = spanStageRects(ln, c0, c1, stageRect);
              for (let k = 0; k < rs.length; k += 4) {
                const extra = ln < eLn && k + 4 >= rs.length ? Math.max(charW * 0.6, 5) : 0;
                fillClip(ox + rs[k], ox + rs[k] + rs[k + 2] + extra, 2, oy + rs[k + 1], rs[k + 3]);
              }
            } else {
              const x0 = ox + colToStageX(ln, c0, true);
              const x1 =
                ox + colToStageX(ln, c1, false) + (ln < eLn ? Math.max(charW * 0.6, 5) : 0);
              fillClip(x0, x1, 2, topY, lineH);
            }
          }
          // Subtle whole-word occurrence highlights across visible lines (like CodeMirror highlightSelectionMatches)
          const selLen = selEnd - selStart;
          if (sLn === eLn && selLen >= 2 && selLen <= 40) {
            const selWord = docText.slice(selStart, selEnd);
            if (/^[\w$]+$/.test(selWord)) {
              hlCtx.globalAlpha = 0.45;
              const firstVis = Math.max(0, findLineIndex(lineTops, Math.max(0, tileY - lineH)));
              for (let ln = firstVis; ln < cached.length; ln += 1) {
                const topY = lineTopOf(ln) + oy;
                if (topY > h) break;
                if (topY + (lineRows[ln] ?? 1) * lineH < 0) continue;
                const row = cached[ln].text;
                const ls = lineStarts[ln];
                let from = 0;
                while (from <= row.length - selLen) {
                  const at = row.indexOf(selWord, from);
                  if (at < 0) break;
                  from = at + selLen;
                  if (
                    ls + at === selStart ||
                    (at > 0 && /[\w$]/.test(row[at - 1])) ||
                    (at + selLen < row.length && /[\w$]/.test(row[at + selLen]))
                  ) {
                    continue;
                  }
                  if ((lineRows[ln] ?? 1) > 1) {
                    const rs = spanStageRects(ln, at, at + selLen, stageRect);
                    for (let k = 0; k < rs.length; k += 4) {
                      fillClip(ox + rs[k], ox + rs[k] + rs[k + 2], 2, oy + rs[k + 1], rs[k + 3]);
                    }
                  } else {
                    fillClip(
                      ox + colToStageX(ln, at, true),
                      ox + colToStageX(ln, at + selLen, false),
                      2,
                      topY,
                      lineH,
                    );
                  }
                }
              }
              hlCtx.globalAlpha = 1;
            }
          }
        }

        // Active mini-notation event highlights (compositor-locked & wrapped-line aware)
        let lastFill = "";
        for (let i = 0; i < highlights.length; i += 1) {
          const span = highlights[i];
          if (span.to <= span.from || span.from >= docText.length) continue;
          const startLine = findLineIndex(lineStarts, span.from);
          const endLine = findLineIndex(lineStarts, Math.min(span.to, docText.length));
          const fill = span.color ?? "rgba(86, 212, 221, 0.32)";
          if (fill !== lastFill) {
            lastFill = fill;
            hlCtx.fillStyle = fill;
          }
          for (let ln = startLine; ln <= endLine; ln += 1) {
            const topY = lineTopOf(ln) + oy;
            const lnH = (lineRows[ln] ?? 1) * lineH;
            if (topY + lnH < 0 || topY > h) continue;
            const ls = lineStarts[ln];
            const lineLen = cached[ln]?.text.length ?? 0;
            const c0 = ln === startLine ? span.from - ls : 0;
            const c1 = ln === endLine ? Math.min(lineLen, span.to - ls) : lineLen;
            if (c1 <= c0) continue;
            if ((lineRows[ln] ?? 1) > 1) {
              const rs = spanStageRects(ln, c0, c1, stageRect);
              for (let k = 0; k < rs.length; k += 4) {
                fillClip(
                  ox + rs[k],
                  ox + rs[k] + rs[k + 2],
                  charW * 0.6,
                  oy + rs[k + 1] + 1,
                  rs[k + 3] - 2,
                );
              }
            } else {
              fillClip(
                ox + colToStageX(ln, c0, true),
                ox + colToStageX(ln, c1, false),
                charW * 0.6,
                topY + 1,
                lineH - 2,
              );
            }
          }
        }

        // Live Browser drag-and-drop insertion caret
        if (dropCaretOffset !== null) {
          const at = Math.max(0, Math.min(dropCaretOffset, docText.length));
          const ln = findLineIndex(lineStarts, at);
          const col = at - (lineStarts[ln] ?? 0);
          const [dx, dy] = caretStagePos(ln, col, stageRect);
          const x = ox + dx;
          const y = dy + oy;
          if (x >= -2 && x <= w + 2 && y + lineH >= 0 && y <= h) {
            if (cachedAccent === "") readThemeColors();
            hlCtx.fillStyle = cachedAccent;
            hlCtx.fillRect(x - 1, y, 2.5, lineH);
            hlCtx.globalAlpha = 0.22;
            hlCtx.fillRect(x, y + 1, Math.max(charW * 2, 14), lineH - 2);
            hlCtx.globalAlpha = 1;
          }
        }
        if (overlayPainter !== null) {
          overlayMetrics.ctx = hlCtx;
          overlayMetrics.width = w;
          overlayMetrics.height = h;
          overlayMetrics.ox = ox;
          overlayMetrics.oy = oy;
          overlayMetrics.charW = charW;
          overlayMetrics.lineH = lineH;
          overlayMetrics.lineCount = cached.length;
          overlayPainter(overlayMetrics);
        }
        overlayHasContent = true;
      } else {
        overlayHasContent = false;
      }
    }
    if (redrawMinimap && minimapEnabled) drawMinimap();
  }

  const MINIMAP_LINE_H = 3;
  const MINIMAP_BAR_H = 2;
  const MINIMAP_CHAR_W = 1.25;
  const MINIMAP_PAD_X = 4;
  const MINIMAP_MAX_LINES = 4000;

  function paintMinimapLine(
    c: CanvasRenderingContext2D,
    i: number,
    maxX: number,
    lastCol: string,
  ): string {
    const line = cached[i];
    if (!line) return lastCol;
    const y = i * MINIMAP_LINE_H;
    const tokens = line.tokens;
    const text = line.text;
    let col = 0;
    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t];
      let s = tok.from;
      const e = tok.to;
      // Split token runs on whitespace so miniature code shows real token rhythm & indent.
      while (s < e) {
        while (s < e && text.charCodeAt(s) <= 32) {
          col += text.charCodeAt(s) === 9 ? 2 - (col % 2) : 1;
          s += 1;
        }
        const runStart = s;
        const colStart = col;
        while (s < e && text.charCodeAt(s) > 32) {
          col += 1;
          s += 1;
        }
        if (s <= runStart) break;
        const x = MINIMAP_PAD_X + colStart * MINIMAP_CHAR_W;
        if (x >= maxX) break;
        const rw = Math.min(maxX - x, Math.max(1.2, (col - colStart) * MINIMAP_CHAR_W));
        const fill = (tok.kind !== null && cachedTokColors[tok.kind]) || cachedFg;
        if (fill !== lastCol) {
          lastCol = fill;
          c.fillStyle = fill;
        }
        c.fillRect(x, y, rw, MINIMAP_BAR_H);
      }
      if (MINIMAP_PAD_X + col * MINIMAP_CHAR_W >= maxX) break;
    }
    return lastCol;
  }

  function ensureMinimapCodeBitmap(w: number, dpr: number): HTMLCanvasElement | null {
    const total = Math.min(Math.max(1, cached.length), MINIMAP_MAX_LINES);
    const needRebuild =
      minimapCodeDirty ||
      minimapCodeCanvas === null ||
      minimapCodeCtx === null ||
      minimapCodeW !== w ||
      minimapCodeDpr !== dpr ||
      minimapCodeLines !== total;
    const maxX = w - 3;
    if (!needRebuild) {
      if (minimapDirtyLines.size === 0 || minimapCodeCtx === null) return minimapCodeCanvas;
      const c = minimapCodeCtx;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.globalAlpha = 0.88;
      let lastCol = "";
      for (const ln of minimapDirtyLines) {
        if (ln < 0 || ln >= total) continue;
        c.clearRect(0, ln * MINIMAP_LINE_H, w, MINIMAP_LINE_H);
        lastCol = paintMinimapLine(c, ln, maxX, lastCol);
      }
      minimapDirtyLines.clear();
      return minimapCodeCanvas;
    }
    if (minimapCodeCanvas === null) {
      minimapCodeCanvas = document.createElement("canvas");
      minimapCodeCtx = minimapCodeCanvas.getContext("2d");
    }
    const cv = minimapCodeCanvas;
    const c = minimapCodeCtx;
    if (c === null) return null;
    const codeH = Math.max(MINIMAP_LINE_H, total * MINIMAP_LINE_H);
    const pw = Math.max(1, Math.round(w * dpr));
    const ph = Math.max(1, Math.round(codeH * dpr));
    if (cv.width !== pw || cv.height !== ph) {
      cv.width = pw;
      cv.height = ph;
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, codeH);
    c.globalAlpha = 0.88;
    let lastCol = "";
    for (let i = 0; i < total; i += 1) {
      lastCol = paintMinimapLine(c, i, maxX, lastCol);
    }
    minimapCodeDirty = false;
    minimapDirtyLines.clear();
    minimapCodeW = w;
    minimapCodeDpr = dpr;
    minimapCodeLines = total;
    return cv;
  }

  function minimapLayout(h: number): {
    totalCodeH: number;
    mapH: number;
    maxScroll: number;
    scrollFrac: number;
    srcY: number;
    thumbY: number;
    thumbH: number;
    thumbRange: number;
  } {
    const total = Math.min(Math.max(1, cached.length), MINIMAP_MAX_LINES);
    const totalCodeH = total * MINIMAP_LINE_H;
    const mapH = Math.min(h, totalCodeH);
    if (cachedScrollH <= 0) cachedScrollH = scroller.scrollHeight;
    if (cachedScrollerH <= 0) cachedScrollerH = scroller.clientHeight;
    const sh = Math.max(1, cachedScrollH);
    const vh = Math.max(1, cachedScrollerH);
    const maxScroll = Math.max(0, sh - vh);
    const scrollFrac = maxScroll > 0 ? Math.max(0, Math.min(1, cachedScrollTop / maxScroll)) : 0;
    const srcY = totalCodeH > h ? scrollFrac * (totalCodeH - h) : 0;
    const thumbH = maxScroll <= 0 ? mapH : Math.max(24, Math.min(mapH, (vh / sh) * mapH));
    const thumbRange = Math.max(0, mapH - thumbH);
    const thumbY = scrollFrac * thumbRange;
    return { totalCodeH, mapH, maxScroll, scrollFrac, srcY, thumbY, thumbH, thumbRange };
  }

  function drawMinimap(): void {
    if (cachedMinimapW <= 0) cachedMinimapW = minimapCanvas.clientWidth || 68;
    if (cachedMinimapH <= 0) cachedMinimapH = minimapCanvas.clientHeight;
    const w = cachedMinimapW;
    const h = cachedMinimapH;
    if (w <= 0 || h <= 0) return;
    if (cachedFg === "") readThemeColors();
    const ctx = minimapCtx;
    if (ctx === null) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    prepCanvas(minimapCanvas, ctx, w, h);

    const { mapH, srcY, thumbY, thumbH } = minimapLayout(h);
    const bitmap = ensureMinimapCodeBitmap(w, dpr);
    if (bitmap !== null && mapH > 0) {
      ctx.drawImage(bitmap, 0, srcY * dpr, w * dpr, mapH * dpr, 0, 0, w, mapH);
    }

    // Active cursor line indicator
    const curLine = findLineIndex(lineStarts, activeCaret());
    const curY = curLine * MINIMAP_LINE_H - srcY;
    if (curY >= -MINIMAP_LINE_H && curY < h) {
      ctx.fillStyle = cachedAccent;
      ctx.globalAlpha = 0.28;
      ctx.fillRect(0, curY, w, MINIMAP_LINE_H);
      ctx.globalAlpha = 0.9;
      ctx.fillRect(0, curY, 2, MINIMAP_LINE_H);
    }

    // Error line stripe
    if (errorMark !== null) {
      const errY = errorMark.line * MINIMAP_LINE_H - srcY;
      if (errY >= -MINIMAP_LINE_H && errY < h) {
        ctx.fillStyle = cachedErrColor;
        ctx.globalAlpha = 0.55;
        ctx.fillRect(0, errY, w, Math.max(3, MINIMAP_LINE_H));
      }
    }

    // VS Code viewport slider thumb (subtle at rest, brightens on hover & drag)
    ctx.globalAlpha = 1;
    ctx.fillStyle = cachedVpColor;
    ctx.fillRect(0, thumbY, w, thumbH);
    if (minimapDragging || minimapHover) {
      ctx.fillStyle = cachedFg;
      ctx.globalAlpha = minimapDragging ? 0.14 : 0.08;
      ctx.fillRect(0, thumbY, w, thumbH);
      ctx.globalAlpha = minimapDragging ? 0.45 : 0.24;
      ctx.fillRect(0, thumbY, w, 1);
      ctx.fillRect(0, thumbY + thumbH - 1, w, 1);
    }
    ctx.globalAlpha = 1;
  }

  let minimapDragging = false;
  const scrollMinimapTo = (clientY: number) => {
    const rect = minimapCanvas.getBoundingClientRect();
    if (rect.height <= 0) return;
    const { thumbRange, maxScroll } = minimapLayout(rect.height);
    if (maxScroll <= 0 || thumbRange <= 0) return;
    const localY = clientY - rect.top;
    const nextThumbY = Math.max(0, Math.min(thumbRange, localY - minimapGrabOffset));
    scroller.scrollTop = (nextThumbY / thumbRange) * maxScroll;
    cachedScrollTop = scroller.scrollTop;
    drawMinimap();
  };
  minimapCanvas.addEventListener("pointerenter", () => {
    minimapHover = true;
    if (minimapEnabled) drawMinimap();
  });
  minimapCanvas.addEventListener("pointerleave", () => {
    minimapHover = false;
    if (minimapEnabled && !minimapDragging) drawMinimap();
  });
  minimapCanvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = minimapCanvas.getBoundingClientRect();
    const localY = e.clientY - rect.top;
    const { thumbY, thumbH } = minimapLayout(rect.height);
    // VS Code behavior: grabbing inside the slider preserves grab offset (zero jump);
    // clicking outside centers the slider on the click point and starts immediate smooth drag.
    if (localY >= thumbY && localY <= thumbY + thumbH) {
      minimapGrabOffset = localY - thumbY;
    } else {
      minimapGrabOffset = thumbH * 0.5;
      scrollMinimapTo(e.clientY);
    }
    minimapDragging = true;
    try {
      minimapCanvas.setPointerCapture(e.pointerId);
    } catch {}
    drawMinimap();
  });
  minimapCanvas.addEventListener("pointermove", (e) => {
    if (minimapDragging) scrollMinimapTo(e.clientY);
  });
  const endMinimapDrag = (e: PointerEvent) => {
    if (!minimapDragging) return;
    minimapDragging = false;
    try {
      if (minimapCanvas.hasPointerCapture(e.pointerId)) {
        minimapCanvas.releasePointerCapture(e.pointerId);
      }
    } catch {}
    if (minimapEnabled) drawMinimap();
  };
  minimapCanvas.addEventListener("pointerup", endMinimapDrag);
  minimapCanvas.addEventListener("pointercancel", endMinimapDrag);
  minimapCanvas.addEventListener(
    "wheel",
    (e) => {
      if (scroller.scrollHeight <= scroller.clientHeight) return;
      e.preventDefault();
      scroller.scrollTop += e.deltaY;
      if (minimapEnabled) drawMinimap();
    },
    { passive: false },
  );

  // Exact-caret Drag-and-Drop for Browser Sounds/Scales/Chords/Docs
  const INSERT_MIME = "application/x-rustel-insert";
  viewport.addEventListener("dragover", (e) => {
    if (!e.dataTransfer?.types.includes(INSERT_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    const nextOff = offsetFromPoint(e.clientX, e.clientY);
    if (nextOff !== dropCaretOffset) {
      dropCaretOffset = nextOff;
      drawOverlay(false);
    }
  });
  viewport.addEventListener("dragleave", (e) => {
    if (dropCaretOffset !== null && !viewport.contains(e.relatedTarget as Node | null)) {
      dropCaretOffset = null;
      drawOverlay(false);
    }
  });
  viewport.addEventListener("drop", (e) => {
    if (!e.dataTransfer?.types.includes(INSERT_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    const raw = e.dataTransfer.getData(INSERT_MIME);
    const at = dropCaretOffset ?? offsetFromPoint(e.clientX, e.clientY);
    dropCaretOffset = null;
    drawOverlay(false);
    options.onDropInsert?.(at, raw);
  });

  function placeFloat(
    anchorOffset: number,
    estW: number,
    estH: number,
    preferAbove: boolean,
  ): [number, number] {
    const { lineH } = measureMetrics();
    const off = Math.max(0, Math.min(anchorOffset, docText.length));
    const ln = findLineIndex(lineStarts, off);
    const col = off - (lineStarts[ln] ?? 0);
    const vpW = cachedVpW > 0 ? cachedVpW : viewport.clientWidth || 400;
    const vpH = cachedVpH > 0 ? cachedVpH : viewport.clientHeight || 260;
    const [sx, sy] = caretStagePos(ln, col);
    const rawX = cachedGutterW - cachedScrollLeft + sx;
    const topY = sy - cachedScrollTop;
    const x = Math.max(4, Math.min(vpW - estW - 8, Math.round(rawX)));
    const belowY = topY + lineH + 2;
    const aboveY = topY - estH - 4;
    const useAbove = preferAbove ? aboveY >= 4 : belowY + estH > vpH - 4 && aboveY > 4;
    const y = Math.max(4, Math.min(vpH - estH - 4, Math.round(useAbove ? aboveY : belowY)));
    return [x, y];
  }

  function positionAutocomplete(anchorOffset: number): void {
    const [x, y] = placeFloat(
      anchorOffset,
      240,
      Math.min(208, Math.max(32, acMatches.length * 24 + 8)),
      false,
    );
    acCss = `.ed-ac{left:${x}px;top:${y}px}`;
    syncDynSheet();
  }

  function setHoverTip(tip: EditorHoverTip | null): void {
    if (tip === null) {
      if (lastTipKey === "") return;
      lastTipKey = "";
      tipEl.classList.remove("ed-tip-open");
      return;
    }
    const badge =
      tip.badge ??
      (tip.severity === "error" ? "✕ error " : tip.severity === "warning" ? "⚠ warning " : "");
    const key = `${tip.severity}|${tip.offset}|${badge}|${tip.message}`;
    if (key === lastTipKey) return;
    lastTipKey = key;
    const [x, y] = placeFloat(
      tip.offset,
      Math.min(440, Math.max(180, (badge.length + tip.message.length) * 7.5 + 36)),
      36,
      true,
    );
    tipBadge.textContent = badge;
    tipMsg.textContent = tip.message;
    tipEl.classList.toggle("ed-tip-warn", tip.severity === "warning");
    tipEl.classList.toggle("ed-tip-info", tip.severity === "info");
    tipCss = `.ed-tip{left:${x}px;top:${y}px}`;
    syncDynSheet();
    tipEl.classList.add("ed-tip-open");
  }

  function closeAutocomplete(): void {
    acMatches = [];
    acEl.classList.remove("ed-ac-open");
    acEl.replaceChildren();
  }

  function openAutocomplete(): void {
    const caret = input.selectionStart;
    if (caret !== input.selectionEnd) {
      closeAutocomplete();
      return;
    }
    const provided = completionProvider?.(docText, caret) ?? null;
    if (provided !== null) {
      if (provided.items.length === 0) {
        closeAutocomplete();
        return;
      }
      acPrefixStart = provided.replaceFrom;
      acPrefixEnd = provided.replaceTo;
      acMatches = [...provided.items];
    } else {
      let start = caret;
      while (start > 0 && /[\w$]/.test(docText[start - 1])) start -= 1;
      const prefix = docText.slice(start, caret);
      if (prefix.length < 1 && docText[caret - 1] !== ".") {
        closeAutocomplete();
        return;
      }
      const low = prefix.toLowerCase();
      const matches = completions
        .filter((w) => w.toLowerCase().startsWith(low) && w !== prefix)
        .slice(0, 12)
        .map((w): EditorCompletionItem => ({ label: w, insert: w }));
      if (matches.length === 0) {
        closeAutocomplete();
        return;
      }
      acPrefixStart = start;
      acPrefixEnd = caret;
      acMatches = matches;
    }
    acIndex = 0;
    positionAutocomplete(acPrefixStart);
    renderAutocomplete();
  }

  function renderAutocomplete(): void {
    acEl.replaceChildren();
    acMatches.forEach((entry, i) => {
      const item = mk("div", i === acIndex ? "ed-ac-item ed-ac-sel" : "ed-ac-item");
      const label = mk("span");
      label.textContent = entry.label;
      item.append(label);
      if (entry.detail) {
        const detail = mk("span", "ed-ac-detail");
        detail.textContent = entry.detail;
        item.append(detail);
      }
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        acceptAutocomplete(i);
      });
      acEl.append(item);
    });
    acEl.classList.add("ed-ac-open");
    const sel = acEl.children[acIndex] as HTMLElement | undefined;
    if (sel !== undefined) {
      const top = sel.offsetTop;
      const bot = top + sel.offsetHeight;
      if (top < acEl.scrollTop) acEl.scrollTop = top;
      else if (bot > acEl.scrollTop + acEl.clientHeight) acEl.scrollTop = bot - acEl.clientHeight;
    }
  }

  function acceptAutocomplete(index: number): void {
    const entry = acMatches[index];
    if (entry === undefined) return;
    const nextCaret = Math.max(
      acPrefixStart,
      acPrefixStart + entry.insert.length - (entry.cursorBack ?? 0),
    );
    replaceRange(acPrefixStart, acPrefixEnd, entry.insert, nextCaret);
  }

  function mapBlock(fn: (lines: string[]) => string[], preserveCaret: boolean): void {
    const s = input.selectionStart;
    const e = input.selectionEnd;
    const l0 = findLineIndex(lineStarts, s);
    const l1 = findLineIndex(lineStarts, Math.max(s, e > s ? e - 1 : e));
    const from = lineStarts[l0];
    const to = lineStarts[l1] + (cached[l1]?.text.length ?? 0);
    const next = fn(docText.slice(from, to).split("\n")).join("\n");
    const caret = preserveCaret
      ? Math.max(from, Math.min(s + next.length - (to - from), from + next.length))
      : from + next.length;
    replaceRange(from, to, next, caret);
  }

  function toggleLineComment(): void {
    mapBlock((slice) => {
      const all = slice.every((l) => l.trim() === "" || l.trimStart().startsWith("//"));
      return slice.map((l) =>
        all ? l.replace(/^(\s*)\/\/\s?/, "$1") : l.trim() !== "" ? `// ${l}` : l,
      );
    }, true);
  }

  function indentSelection(outdent: boolean): void {
    const s = input.selectionStart;
    if (s === input.selectionEnd && !outdent) {
      replaceRange(s, s, "  ", s + 2);
      return;
    }
    mapBlock(
      (slice) =>
        slice.map((line) =>
          !outdent
            ? `  ${line}`
            : line.startsWith("  ")
              ? line.slice(2)
              : line.startsWith("\t") || line.startsWith(" ")
                ? line.slice(1)
                : line,
        ),
      false,
    );
  }

  input.addEventListener("beforeinput", (e) => {
    if (e.inputType === "historyUndo") {
      e.preventDefault();
      doUndo();
    } else if (e.inputType === "historyRedo") {
      e.preventDefault();
      doRedo();
    }
  });

  input.addEventListener("input", () => {
    const prev = docText;
    pushUndo({ text: prev, start: lastSelStart, end: lastSelEnd });
    docText = input.value;
    resetCaretBlink();
    emitDiffEdit(prev, docText);
    if ((autoSuggest || acMatches.length > 0) && input.selectionStart === input.selectionEnd) {
      const c = input.selectionStart;
      const before = docText.slice(Math.max(0, c - 48), c);
      const shouldOpen =
        autoSuggest &&
        docText.length > prev.length &&
        (/(?:^|[^0-9.])\.$/.test(before) ||
          /(?:^|[^0-9.])\.[A-Za-z_$][\w$]*$/.test(before) ||
          /(?:^|[^\w$])(?:s|sound|bank|scale|chord|color|colour)\s*\(\s*["'`][^"'`]*$/.test(
            before,
          ) ||
          /(?:^|[^0-9A-Za-z_$.])[A-Za-z_$][\w$]+$/.test(before));
      if (shouldOpen || acMatches.length > 0) {
        openAutocomplete();
      }
    } else if (acMatches.length > 0) {
      closeAutocomplete();
    }
  });

  input.addEventListener("keydown", (event) => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    // Autocomplete navigation
    if (acMatches.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        acIndex = (acIndex + 1) % acMatches.length;
        renderAutocomplete();
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        acIndex = (acIndex - 1 + acMatches.length) % acMatches.length;
        renderAutocomplete();
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        acceptAutocomplete(acIndex);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeAutocomplete();
        return;
      }
    }

    // Play / Stop shortcuts always active (Ctrl, Cmd, or Alt like Strudel)
    const mod = event.ctrlKey || event.metaKey;
    if ((mod || event.altKey) && event.key === "Enter") {
      event.preventDefault();
      options.onPlay();
      return;
    }
    if ((mod || event.altKey) && (event.key === "." || event.code === "Period")) {
      event.preventDefault();
      options.onStop();
      return;
    }
    if (
      ((event.ctrlKey || event.altKey) && (event.key === " " || event.code === "Space")) ||
      (mod && !event.altKey && !event.shiftKey && event.code === "KeyI")
    ) {
      event.preventDefault();
      openAutocomplete();
      return;
    }
    if (event.altKey && !mod && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      const dir = event.key === "ArrowUp" ? 1 : -1;
      if (options.onStepSlider?.(dir, event.shiftKey)) {
        event.preventDefault();
        return;
      }
      // CodeMirror-style moveLineUp/Down (Alt+Up/Down) and copyLineUp/Down (Shift+Alt+Up/Down)
      event.preventDefault();
      const s = input.selectionStart;
      const e = input.selectionEnd;
      const startLn = findLineIndex(lineStarts, s);
      const endLn = findLineIndex(lineStarts, e > s && docText[e - 1] === "\n" ? e - 1 : e);
      const lines = docText.split("\n");
      const block = lines.slice(startLn, endLn + 1).join("\n");
      const endOff = lineStarts[endLn] + (lines[endLn]?.length ?? 0);
      const spliceSel = (from: number, to: number, next: string, shift: number) => {
        pushUndo({ text: docText, start: s, end: e });
        docText = docText.slice(0, from) + next + docText.slice(to);
        input.value = docText;
        input.setSelectionRange(s + shift, e + shift);
        finishEdit(from, to, next.length);
      };
      if (event.shiftKey) {
        const insAt = dir > 0 ? lineStarts[startLn] : endOff;
        spliceSel(
          insAt,
          insAt,
          dir > 0 ? `${block}\n` : `\n${block}`,
          dir > 0 ? 0 : block.length + 1,
        );
      } else if (dir > 0 && startLn > 0) {
        const above = lines[startLn - 1];
        spliceSel(lineStarts[startLn - 1], endOff, `${block}\n${above}`, -(above.length + 1));
      } else if (dir < 0 && endLn + 1 < lines.length) {
        const below = lines[endLn + 1];
        spliceSel(
          lineStarts[startLn],
          endOff + 1 + below.length,
          `${below}\n${block}`,
          below.length + 1,
        );
      }
      return;
    }

    // Vim mode intercepts before normal editing keys
    if (vim?.handleKeyDown(event, vimBuf)) return;

    // Standard editing shortcuts
    const low = event.key.toLowerCase();
    if (mod && !event.altKey && (low === "z" || event.code === "KeyZ")) {
      event.preventDefault();
      if (event.shiftKey) doRedo();
      else doUndo();
      return;
    }
    if (mod && !event.shiftKey && !event.altKey && (low === "y" || event.code === "KeyY")) {
      event.preventDefault();
      doRedo();
      return;
    }
    if (
      mod &&
      !event.altKey &&
      (event.key === "/" || event.code === "Slash" || (!event.shiftKey && event.code === "Digit7"))
    ) {
      event.preventDefault();
      toggleLineComment();
      return;
    }
    if (
      (event.ctrlKey && event.key === "m") ||
      (event.altKey && event.shiftKey && event.code === "KeyM")
    ) {
      event.preventDefault();
      tabFocusMode = !tabFocusMode;
      return;
    }
    if (event.key === "Escape") {
      escapeArmed = true;
      closeAutocomplete();
      return;
    }
    if (event.key === "Tab") {
      if (escapeArmed || tabFocusMode) {
        escapeArmed = false;
        return;
      }
      event.preventDefault();
      indentSelection(event.shiftKey);
      return;
    }
    // Rustel Studio newline auto-indent: carry leading spaces/tabs; clear whitespace-only line on bare Enter.
    if (event.key === "Enter" && !mod && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      const s = input.selectionStart;
      const e = input.selectionEnd;
      const ln = findLineIndex(lineStarts, s);
      const ls = lineStarts[ln] ?? 0;
      const row = cached[ln]?.text ?? "";
      if (s === e && row.length > 0 && /^[ \t]+$/.test(row)) {
        replaceRange(ls, ls + row.length, "", ls);
      } else {
        const head = s === e ? s : activeCaret();
        const hLn = findLineIndex(lineStarts, head);
        const hLs = lineStarts[hLn] ?? 0;
        const hRow = cached[hLn]?.text ?? "";
        const indent = /^[ \t]*/.exec(hRow.slice(0, Math.max(0, head - hLs)))?.[0] ?? "";
        const ins = `\n${indent}`;
        replaceRange(s, e, ins, s + ins.length);
      }
      return;
    }
    // Atomic navigation & whole-call Backspace/Delete around Rustel Studio inline slider pills.
    if (
      inlineWidgets.length > 0 &&
      !mod &&
      !event.altKey &&
      input.selectionStart === input.selectionEnd
    ) {
      const c = input.selectionStart;
      if (!event.shiftKey && (event.key === "Backspace" || event.key === "Delete")) {
        const back = event.key === "Backspace";
        const hit = inlineWidgets.find(
          (w) => w.deleteEndOffset !== undefined && (back ? w.endOffset === c : w.offset === c),
        );
        if (hit !== undefined && hit.deleteEndOffset !== undefined) {
          event.preventDefault();
          replaceRange(hit.offset, hit.deleteEndOffset, "", hit.offset);
          return;
        }
      }
      if (!event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        const left = event.key === "ArrowLeft";
        const hit = inlineWidgets.find(
          (w) =>
            w.endOffset !== undefined &&
            w.endOffset > w.offset &&
            (left ? w.endOffset === c : w.offset === c),
        );
        if (hit !== undefined && hit.endOffset !== undefined) {
          event.preventDefault();
          const dst = left ? hit.offset : hit.endOffset;
          input.setSelectionRange(dst, dst);
          updateCursorVisuals();
          ensureCaretVisible();
          return;
        }
      }
    }
    escapeArmed = false;

    // CodeMirror closeBrackets: auto-close pairs, wrap selections, skip-over closers, & pair backspace.
    if (!mod && !event.altKey && event.isTrusted) {
      const s = input.selectionStart;
      const e = input.selectionEnd;
      const OPENS = "([{\"'`";
      const CLOSES = ")]}\"'`";
      const k0 = event.key;
      const oi = k0.length === 1 ? OPENS.indexOf(k0) : -1;
      if (k0 === "Backspace" && s === e && s > 0 && s < docText.length) {
        const pi = OPENS.indexOf(docText[s - 1]);
        if (pi >= 0 && docText[s] === CLOSES[pi]) {
          event.preventDefault();
          replaceRange(s - 1, s + 1, "", s - 1);
          return;
        }
      } else if (s < e && oi >= 0) {
        event.preventDefault();
        const wrapped = k0 + docText.slice(s, e) + CLOSES[oi];
        pushUndo({ text: docText, start: s, end: e });
        docText = docText.slice(0, s) + wrapped + docText.slice(e);
        input.value = docText;
        input.setSelectionRange(s + 1, e + 1);
        closeAutocomplete();
        finishEdit(s, e, wrapped.length);
        return;
      } else if (s === e && k0.length === 1) {
        const nextCh = docText[s] ?? "";
        if (CLOSES.includes(k0) && nextCh === k0) {
          event.preventDefault();
          input.setSelectionRange(s + 1, s + 1);
          updateCursorVisuals();
          return;
        }
        if (oi >= 0 && (nextCh === "" || /[\s)\]},;:]/.test(nextCh))) {
          const prevCh = s > 0 ? docText[s - 1] : "";
          if (oi < 3 || (prevCh !== k0 && !/[\w$\\]/.test(prevCh))) {
            event.preventDefault();
            replaceRange(s, s, k0 + CLOSES[oi], s + 1);
            return;
          }
        }
      }
    }

    // Schedule immediate post-keydown cursor redraw for navigation keys & OS key-repeat
    // so holding or rapidly tapping arrows never waits for keyup.
    if (/^(Arrow|Home|End|Page)/.test(event.key)) scheduleNavSync();

    // Handle synthetic keyboard events dispatched by browser tests cleanly
    if (!event.isTrusted) {
      if (event.key === "End" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        input.setSelectionRange(docText.length, docText.length);
        updateCursorVisuals();
        return;
      }
      if (event.key === "Backspace") {
        event.preventDefault();
        const s = input.selectionStart;
        const e = input.selectionEnd;
        if (s !== e) replaceRange(s, e, "", s);
        else if (s > 0) replaceRange(s - 1, s, "", s - 1);
      }
    }
  });

  // Pointer selection, double/triple-click, inline-widget passthrough, & hover lookup on stage
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let stageSelecting = false;
  let stageAnchor = 0;

  function wordBoundsAt(off: number): [number, number] {
    const len = docText.length;
    const at = Math.max(0, Math.min(off, len));
    const isWord = (c: string | undefined) => c !== undefined && /[\w$]/.test(c);
    let a = at;
    let b = at;
    if (isWord(docText[a]) || (a > 0 && isWord(docText[a - 1]))) {
      while (a > 0 && isWord(docText[a - 1])) a -= 1;
      while (b < len && isWord(docText[b])) b += 1;
      return [a, b];
    }
    return [a, Math.min(len, a + 1)];
  }

  stage.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement | null)?.closest(".ed-inline-slot")) return;
    if (e.button !== 0) return;
    e.preventDefault();
    closeAutocomplete();
    if (e.detail < 2 && !e.shiftKey) setHoverTip(null);
    const off = offsetFromPoint(e.clientX, e.clientY);
    if (e.detail >= 3) {
      const ln = findLineIndex(lineStarts, off);
      const a = lineStarts[ln] ?? 0;
      const b = a + (cached[ln]?.text.length ?? 0);
      input.setSelectionRange(a, b);
      stageAnchor = a;
    } else if (e.detail === 2) {
      const [a, b] = wordBoundsAt(off);
      input.setSelectionRange(a, b);
      stageAnchor = a;
    } else if (e.shiftKey) {
      const anchor =
        input.selectionDirection === "backward" ? input.selectionEnd : input.selectionStart;
      stageAnchor = anchor;
      if (off < anchor) input.setSelectionRange(off, anchor, "backward");
      else input.setSelectionRange(anchor, off, "forward");
    } else {
      stageAnchor = off;
      input.setSelectionRange(off, off);
      stageSelecting = true;
      try {
        stage.setPointerCapture(e.pointerId);
      } catch {}
    }
    input.focus({ preventScroll: true });
    updateCursorVisuals();
  });

  stage.addEventListener("pointermove", (e) => {
    if (stageSelecting) {
      const vr = viewport.getBoundingClientRect();
      if (e.clientY < vr.top + 16) scroller.scrollTop = Math.max(0, scroller.scrollTop - 22);
      else if (e.clientY > vr.bottom - 16) scroller.scrollTop += 22;
      const cur = offsetFromPoint(e.clientX, e.clientY);
      if (cur < stageAnchor) input.setSelectionRange(cur, stageAnchor, "backward");
      else input.setSelectionRange(stageAnchor, cur, "forward");
      updateCursorVisuals();
      return;
    }
    if ((e.target as HTMLElement | null)?.closest(".ed-inline-slot")) return;
    if (options.onHover !== undefined) {
      clearTimeout(hoverTimer);
      const cx = e.clientX;
      const cy = e.clientY;
      hoverTimer = setTimeout(() => {
        options.onHover?.(offsetFromPoint(cx, cy));
      }, 90);
    }
  });

  const endStagePointer = (e: PointerEvent) => {
    if (stageSelecting) {
      stageSelecting = false;
      if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
      rememberSel();
    }
  };
  stage.addEventListener("pointerup", endStagePointer);
  stage.addEventListener("pointercancel", endStagePointer);
  stage.addEventListener("pointerleave", () => {
    clearTimeout(hoverTimer);
    if (input.selectionStart === input.selectionEnd) setHoverTip(null);
    options.onHover?.(null);
  });
  stage.addEventListener("click", (e) => {
    if ((e.target as HTMLElement | null)?.closest(".ed-inline-slot")) return;
    input.focus({ preventScroll: true });
  });

  let navSyncRaf = 0;
  function scheduleNavSync(): void {
    if (navSyncRaf !== 0) return;
    navSyncRaf = requestAnimationFrame(() => {
      navSyncRaf = 0;
      if (!destroyed && isFocused()) syncCursorIfMoved(true);
    });
  }
  const onSelChange = () => {
    if (!destroyed && isFocused()) syncCursorIfMoved(true);
  };
  input.addEventListener("selectionchange", onSelChange);
  document.addEventListener("selectionchange", onSelChange);

  input.addEventListener("compositionstart", () => {
    composing = true;
  });
  input.addEventListener("compositionend", () => {
    composing = false;
    ensureCaretVisible();
  });
  input.addEventListener("keyup", () => {
    syncCursorIfMoved(true);
  });
  input.addEventListener("click", () => {
    closeAutocomplete();
    updateCursorVisuals();
  });
  input.addEventListener("select", () => {
    syncCursorIfMoved(false);
  });
  input.addEventListener("focus", () => {
    frame.classList.add("ed-focused");
    updateCursorVisuals();
  });
  input.addEventListener("blur", () => {
    frame.classList.remove("ed-focused");
    clearTimeout(caretBlinkTimer);
    caretBlinkTimer = undefined;
    caretEl.classList.remove("ed-caret-solid");
    closeAutocomplete();
    setHoverTip(null);
    updateCursorVisuals();
  });

  let scrollRaf = false;
  scroller.addEventListener(
    "scroll",
    () => {
      cachedScrollTop = scroller.scrollTop;
      cachedScrollLeft = scroller.scrollLeft;
      setHoverTip(null);
      if (needsTileShift()) drawOverlay(false, true);
      if (minimapEnabled && !scrollRaf) {
        scrollRaf = true;
        requestAnimationFrame(() => {
          scrollRaf = false;
          drawMinimap();
        });
      }
    },
    { passive: true },
  );
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => {
      const vpW = Math.min(viewport.clientWidth, 4096);
      const vpH = Math.min(viewport.clientHeight, 4096);
      const gw = gutters.offsetWidth;
      const sw = stage.clientWidth;
      const sh = stage.clientHeight;
      if (
        vpW === cachedVpW &&
        vpH === cachedVpH &&
        gw === cachedGutterW &&
        sw === cachedStageW &&
        sh === cachedStageH
      ) {
        return;
      }
      const widthChanged = vpW !== cachedVpW || gw !== cachedGutterW;
      cachedVpW = vpW;
      cachedVpH = vpH;
      cachedGutterW = gw;
      syncScrollCache();
      tileLayoutDirty = true;
      if (widthChanged) {
        cachedMetrics = null;
        refreshLineTops();
      }
      updateCaretLayer();
      drawOverlay(true);
    });
    ro.observe(viewport);
    ro.observe(gutters);
    ro.observe(stage);
  }

  syncDOM();

  return {
    text: () => docText,
    setText(text) {
      if (text === docText && errorMark === null) return;
      docText = text;
      input.value = text;
      rememberSel();
      closeAutocomplete();
      errorMark = null;
      plainStringStarts = null;
      forceRetokenize = true;
      undoStack.length = 0;
      redoStack.length = 0;
      syncDOM();
    },
    caret: () => input.selectionStart,
    focus: () => input.focus({ preventScroll: true }),
    mark(line, column) {
      const clampedLine = Math.min(Math.max(line - 1, 0), Math.max(0, cached.length - 1));
      const rowLen = cached[clampedLine]?.text.length ?? 0;
      const clampedCol = Math.min(Math.max(column - 1, 0), rowLen);
      errorMark = { line: clampedLine, col: clampedCol };
      syncDOM();
      centerLine(clampedLine);
    },
    clearMark() {
      if (errorMark === null) return;
      errorMark = null;
      syncDOM();
    },
    setHighlights(spans, forceRedraw = false) {
      if (!forceRedraw && spans.length === highlights.length) {
        let same = true;
        for (let i = 0; i < spans.length; i += 1) {
          const a = spans[i];
          const b = highlights[i];
          if (a.from !== b.from || a.to !== b.to || a.color !== b.color) {
            same = false;
            break;
          }
        }
        if (same) return;
      }
      highlights = spans;
      drawOverlay(false);
    },
    setOverlayPainter(painter) {
      overlayPainter = painter;
      drawOverlay(false);
    },
    setBlockWidgets(widgets) {
      blockWidgets = widgets;
      if (syncBlockSlots()) {
        tileLayoutDirty = true;
        cachedScrollH = 0;
      }
      updateCaretLayer();
      drawOverlay(true);
    },
    setInlineWidgets(widgets) {
      const prevLines = new Set<number>(inlineByLine.keys());
      inlineWidgets = widgets.map((w) => ({ ...w }));
      rebuildInlineIndex();
      const changed = rerenderTouchedInlineLines(prevLines, isFocused());
      if (changed > 0) {
        tileLayoutDirty = true;
        cachedScrollH = 0;
        if (wordWrap) refreshLineTops();
        updateCaretLayer();
        drawOverlay(false);
      }
    },
    redrawOverlay() {
      drawOverlay(false);
    },
    setMiniLocations(ranges) {
      plainStringStarts = ranges === null ? null : findPlainStringStarts(docText, ranges);
      forceRetokenize = true;
      syncDOM();
    },
    setVimEnabled(enabled) {
      vimWanted = enabled;
      if (vim !== null) {
        vim.setEnabled(enabled, vimBuf);
        return;
      }
      if (!enabled) {
        syncBar();
        updateCaretLayer();
        drawOverlay();
        options.onVimStatus?.(VIM_OFF);
        return;
      }
      syncBar();
      updateCaretLayer();
      drawOverlay();
      options.onVimStatus?.(getVimStatus());
      if (vimLoading === null) {
        vimLoading = import("./vim.ts")
          .then(({ VimController: VC }) => {
            if (destroyed) return;
            const ctrl = new VC(() => {
              const st = ctrl.status();
              syncBar();
              updateCaretLayer();
              drawOverlay();
              options.onVimStatus?.(st);
            });
            vim = ctrl;
            if (vimWanted) ctrl.setEnabled(true, vimBuf);
          })
          .catch(() => {
            vimLoading = null;
          });
      }
    },
    vimStatus: getVimStatus,
    setCompletions(words) {
      completions = words;
    },
    setCompletionProvider(provider) {
      completionProvider = provider;
    },
    setDocHint(text) {
      if (docHint === text) return;
      docHint = text;
      syncBar();
    },
    setHoverTip,
    insertSnippet(snippet) {
      const s = input.selectionStart;
      const e = input.selectionEnd;
      replaceRange(s, e, snippet, s + snippet.length);
      input.focus({ preventScroll: true });
    },
    replaceSlice(from, to, insert, coalesceKey) {
      const prevStart = input.selectionStart;
      const prevEnd = input.selectionEnd;
      const delta = insert.length - (to - from);
      const nextStart =
        prevStart > to ? prevStart + delta : Math.min(prevStart, from + insert.length);
      const nextEnd = prevEnd > to ? prevEnd + delta : Math.min(prevEnd, from + insert.length);
      pushUndo({ text: docText, start: prevStart, end: prevEnd }, coalesceKey ?? "");
      docText = docText.slice(0, from) + insert + docText.slice(to);
      input.value = docText;
      input.setSelectionRange(
        Math.max(0, Math.min(nextStart, docText.length)),
        Math.max(0, Math.min(nextEnd, docText.length)),
      );
      finishEdit(from, to, insert.length, false);
    },
    offsetFromPoint,
    selectRange(from, to) {
      const a = Math.max(0, Math.min(from, docText.length));
      const b = Math.max(a, Math.min(to, docText.length));
      input.setSelectionRange(a, b);
      updateCursorVisuals();
      centerLine(findLineIndex(lineStarts, a));
    },
    jumpToLine(line, column = 1) {
      const ln = Math.min(Math.max(line - 1, 0), Math.max(0, lineStarts.length - 1));
      const rowLen = cached[ln]?.text.length ?? 0;
      const off = lineStarts[ln] + Math.min(Math.max(column - 1, 0), rowLen);
      input.setSelectionRange(off, off);
      input.focus({ preventScroll: true });
      updateCursorVisuals();
      centerLine(ln);
    },
    toggleComment: toggleLineComment,
    openAutocomplete,
    closeAutocomplete,
    setAutoSuggest(on) {
      autoSuggest = on;
      if (!on) closeAutocomplete();
    },
    refreshTheme() {
      readThemeColors();
      drawOverlay(true);
    },
    flashEval() {
      frame.classList.add("ed-eval-flash");
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => frame.classList.remove("ed-eval-flash"), 180);
    },
    setLineNumbers(show) {
      frame.classList.toggle("ed-no-gutter", !show);
      invalidateMetrics();
      updateCaretLayer();
      drawOverlay(true);
    },
    setMinimap(show) {
      minimapEnabled = show;
      frame.classList.toggle("ed-has-minimap", show);
      invalidateMetrics();
      updateCaretLayer();
      if (show) {
        minimapCodeDirty = true;
        minimapDirtyLines.clear();
        drawMinimap();
      } else {
        if (minimapCodeCanvas !== null) {
          minimapCodeCanvas.width = 0;
          minimapCodeCanvas.height = 0;
          minimapCodeCanvas = null;
          minimapCodeCtx = null;
        }
        minimapCodeDirty = true;
        minimapDirtyLines.clear();
        drawOverlay();
      }
    },
    setWordWrap(on) {
      if (wordWrap === on) return;
      wordWrap = on;
      frame.classList.toggle("ed-wrap", on);
      if (on) {
        scroller.scrollLeft = 0;
        cachedScrollLeft = 0;
      }
      invalidateMetrics();
      updateCaretLayer();
      drawOverlay(true);
    },
    undo: doUndo,
    redo: doRedo,
    destroy() {
      destroyed = true;
      cancelAnimationFrame(navSyncRaf);
      document.removeEventListener("selectionchange", onSelChange);
      clearTimeout(caretBlinkTimer);
      clearTimeout(flashTimer);
      clearTimeout(hoverTimer);
      ro?.disconnect();
      if (minimapCodeCanvas !== null) {
        minimapCodeCanvas.width = 0;
        minimapCodeCanvas.height = 0;
        minimapCodeCanvas = null;
        minimapCodeCtx = null;
      }
    },
  };
}
