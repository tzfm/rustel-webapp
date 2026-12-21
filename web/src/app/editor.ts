// Zero-dependency shadow-DOM code editor with incremental syntax highlighting,
// active-event highlight canvas, bracket matching, error marks, undo/redo,
// autocomplete, and full Vim modal editing.
//
// Zero <style> elements and zero inline style attributes: all rules live in a
// single constructed CSSStyleSheet adopted by the open shadow root, so the app
// page's `style-src 'self'` CSP sees zero violations.

import { indentAfter } from "./indent.ts";
import type { MinimapController } from "./minimap.ts";
import {
  type LineToken,
  scoreParser,
  statesEqual,
  type TokenState,
  tokenizeLine,
} from "./tokens.ts";
import type { VimBuffer, VimController, VimStatus } from "./vim.ts";

const clamp = (v: number, lo: number, hi: number): number =>
  v < lo || hi <= lo ? lo : v > hi ? hi : v;
const normNl = (s: string): string => s.replace(/\r\n?/g, "\n");

function oddSlash(text: string, pos: number): boolean {
  let n = 0;
  while (text.charCodeAt(pos - 1 - n) === 92) n += 1;
  return (n & 1) === 1;
}

function hasPairAt(text: string, idx: number): boolean {
  return (text.codePointAt(idx) ?? 0) > 0xffff;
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

// undefined waits for the catalog. null has no matches.
export type CompletionProvider = (
  text: string,
  caret: number,
  auto?: boolean,
) =>
  | {
      replaceFrom: number;
      replaceTo: number;
      items: readonly EditorCompletionItem[];
      render(menu: HTMLElement): void;
      onClose?(): void;
    }
  | null
  | undefined;

export interface EditorOptions {
  parent: HTMLElement;
  text: string;
  label: string;
  onPlay(rewind?: boolean): void;
  onStop(): void;
  onChange?(text: string): void;
  onEdit?(from: number, to: number, insertLen: number): void;
  onCursor?(line: number, col: number, offset: number, selStart: number, selEnd: number): void;
  onHover?(offset: number | null): void;
  onTipClick?(tip: EditorHoverTip): void;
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
  docName?: string;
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
  selection?(): [number, number];
  focus(): void;
  blur?(): void;
  mark(line: number, column: number): void;
  clearMark(): void;
  setHighlights(spans: readonly HighlightSpan[]): void;
  setOverlayPainter(painter: ((m: OverlayMetrics) => void) | null): void;
  blockCanvas(id: string): HTMLCanvasElement | null;
  setBlockWidgets(widgets: readonly EditorBlockWidget[]): void;
  setInlineWidgets(widgets: readonly EditorInlineWidget[]): void;
  redrawOverlay(): void;
  setMiniLocations(starts: ReadonlySet<number> | null): void;
  setVimEnabled(enabled: boolean): void;
  vimStatus(): VimStatus;
  setCompletionProvider(provider: CompletionProvider | null): void;
  setDocHint(text: string | null): void;
  setHoverTip(tip: EditorHoverTip | null): void;
  insertSnippet(text: string, cursorBack?: number): void;
  replaceSlice(
    from: number,
    to: number,
    insert: string,
    coalesceKey?: string,
    nextCaret?: number,
  ): void;
  offsetFromPoint(clientX: number, clientY: number): number;
  selectRange(from: number, to: number): void;
  jumpToLine(line: number, column?: number): void;
  toggleComment(): void;
  openAutocomplete(): void;
  retryAutocomplete(): void;
  closeAutocomplete?(): void;
  setAutoSuggest(on: boolean): void;
  refreshTheme(): void;
  flashEval(anim?: string): void;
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

const SHEET_CSS =
  ":host{display:block;position:relative}" +
  ".ed-root{position:relative;display:flex;flex-direction:column;color:var(--editor-fg);background:var(--editor-bg);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow:hidden;height:100%}" +
  ".ed-root,.ed-gutters,.ed-stage,.ed-touch .ed-input{box-sizing:border-box}" +
  ".ed-hl,.ed-caret,.ed-code,.ed-input,.ed-bar,.ed-viewport::after{pointer-events:none}" +
  ".ed-hl,.ed-caret,.ed-input{position:absolute;top:0;left:0}" +
  ".ed-gutters,.ed-stage{user-select:none}" +
  "@keyframes ed-f{0%{opacity:.34}to{opacity:0}}" +
  "@keyframes ed-fc{0%{filter:invert(10%) brightness(1.18)}to{filter:none}}" +
  "@keyframes ed-sw{0%{opacity:.36;transform:translateX(-100%)}to{opacity:0;transform:translateX(100%)}}" +
  "@keyframes ed-br{0%{opacity:1;transform:scaleX(0)}60%{opacity:1;transform:scaleX(1)}to{opacity:0;transform:scaleX(1)}}" +
  '.ed-viewport::after{content:"";position:absolute;inset:0;z-index:8;opacity:0}' +
  ".ef-flash .ed-viewport::after{background:var(--editor-fg);animation:ed-f .22s ease-out}" +
  ".ef-flash .ed-code{animation:ed-fc .22s ease-out}" +
  ".ef-sweep .ed-viewport::after{background:linear-gradient(95deg,transparent 12%,var(--accent),var(--editor-fg),transparent 88%);animation:ed-sw .34s cubic-bezier(.2,.8,.2,1)}" +
  ".ef-pulse .ed-viewport::after{background:var(--accent);box-shadow:inset 0 0 0 3px var(--accent),inset 0 0 34px var(--accent);animation:ed-f .3s ease-out}" +
  ".ef-bar .ed-viewport::after{bottom:auto;height:3px;background:var(--accent);box-shadow:0 0 12px var(--accent);animation:ed-br .3s ease-out}" +
  ".ed-no-gutter .ed-gutters{display:none}" +
  ".ed-viewport{position:relative;flex:1 1 auto;min-height:0;display:flex;overflow:hidden}" +
  ".ed-scroller{position:relative;z-index:2;flex:1 1 auto;overflow:auto;overflow-anchor:none;overscroll-behavior:contain;font-size:var(--editor-font-size,.9375rem);line-height:1.45;tab-size:2;min-height:0;scrollbar-color:var(--rule) transparent;scrollbar-width:thin}" +
  ".ed-scroller::-webkit-scrollbar{width:8px;height:8px}" +
  ".ed-scroller::-webkit-scrollbar-track,.ed-scroller::-webkit-scrollbar-corner{background:none}" +
  ".ed-scroller::-webkit-scrollbar-thumb{background:var(--rule);border:2px solid transparent;background-clip:content-box}" +
  ".ed-scroller::-webkit-scrollbar-thumb:hover{background:var(--muted)}" +
  ".ed-inner{display:flex;align-items:stretch;min-width:100%;width:max-content;min-height:100%}" +
  ".ed-wrap .ed-inner{width:100%;min-width:0}" +
  ".ed-gutters{position:sticky;left:0;z-index:3;flex:0 0 auto;min-width:2.3rem;padding:6px 8px 6px 6px;text-align:right;cursor:default;background:var(--editor-gutter-bg);color:var(--editor-gutter-fg)}" +
  ".ed-gutter-line,.ed-line{height:1.45em;line-height:1.45em;contain:layout style}" +
  ".ed-line-w{contain:style}" +
  ".ed-wrap .ed-line{height:auto;min-height:1.45em}" +
  ".ed-gutters .ed-active-line{color:var(--editor-fg);font-weight:600}" +
  ".ed-line.ed-active-line{background:var(--editor-active-line,rgba(255,255,255,.035))}" +
  ".ed-gutters .ed-err-line{color:var(--editor-error);font-weight:700}" +
  ".ed-stage{position:relative;flex:1 0 auto;min-width:max-content;padding:6px 10px 26px;cursor:text}" +
  ".ed-wrap .ed-stage{flex:1 1 0;min-width:0}" +
  ".ed-hl{z-index:1}" +
  "@keyframes ed-blink{0%,49%{opacity:1}50%,to{opacity:0}}" +
  ".ed-caret{display:none;width:2px;background:var(--editor-fg);z-index:4;will-change:transform}" +
  ".ed-focused .ed-caret{display:block;animation:ed-blink 1.06s step-end infinite}" +
  ".ed-focused .ed-caret-solid{animation:none;opacity:1}" +
  ".ed-focused .ed-caret-block{animation:none;opacity:.48}" +
  ".ed-code{position:relative;z-index:2;white-space:pre;min-height:calc(6 * 1.45em)}" +
  ".ed-wrap .ed-code{white-space:pre-wrap;overflow-wrap:anywhere}" +
  ".ed-input{width:1px;height:1px;margin:0;padding:0;border:0;outline:0;resize:none;overflow:hidden;opacity:0;font-size:16px}" +
  ".ed-touch .ed-stage{user-select:auto;-webkit-user-select:auto;isolation:isolate}" +
  ".ed-touch .ed-hl{z-index:-1}.ed-touch .ed-code{z-index:auto}" +
  ".ed-touch .ed-caret{display:none}" +
  ".ed-touch .ed-code,.ed-touch .ed-input{font-kerning:none;font-variant-ligatures:none;letter-spacing:0;word-spacing:0}" +
  ".ed-touch .ed-input{width:100%;height:100%;padding:6px 10px 26px;font:inherit;line-height:1.45em;white-space:pre;color:transparent;-webkit-text-fill-color:transparent;caret-color:var(--editor-fg);background:none;opacity:1;pointer-events:auto;z-index:2;-webkit-user-select:text;user-select:text}" +
  ".ed-touch.ed-wrap .ed-input{white-space:pre-wrap;overflow-wrap:anywhere}" +
  ".ed-touch .ed-input::selection{background:color-mix(in srgb,var(--editor-selection) 65%,transparent);color:transparent;-webkit-text-fill-color:transparent}" +
  ".tok-comment{color:var(--tok-comment)}.tok-string{color:var(--tok-string)}.tok-number{color:var(--tok-number)}.tok-punctuation,.tok-structure{color:var(--tok-punctuation)}.tok-keyword{color:var(--tok-keyword)}.tok-function{color:var(--tok-function)}.tok-name{color:var(--tok-name)}" +
  ".ed-match,.ed-mismatch{border-radius:2px}" +
  ".ed-match{background:var(--editor-match)}" +
  ".ed-mismatch{background:var(--editor-mismatch)}" +
  ".score-error{background:var(--editor-error-bg);text-decoration:underline wavy var(--editor-error);text-underline-offset:3px}" +
  ".score-error-tick{display:inline-block;height:1.2em;vertical-align:text-bottom;border-left:2px solid var(--editor-error)}" +
  ".ed-bar{display:none;position:absolute;left:0;right:0;bottom:0;z-index:6;align-items:center;justify-content:space-between;gap:.75rem;padding:2px 10px;font-size:.75rem;background:var(--surface);color:var(--editor-gutter-fg);border-top:1px solid var(--border);white-space:nowrap;overflow:hidden}" +
  ".ed-bar-open{display:flex}" +
  ".ed-bar-doc{overflow:hidden;text-overflow:ellipsis;color:var(--editor-fg);opacity:.86}" +
  ".ed-vim-badge{font-weight:700;color:var(--editor-fg)}" +
  ".ed-ac{display:none}";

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
const OPENS = "([{\"'`";
const CLOSES = ")]}\"'`";
// The toolbar inserts angle pairs. A typed < or > can be a comparison.
const PAIR_STARTS = `${OPENS}<`;
const PAIR_ENDS = `${CLOSES}>`;

function mk<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls !== undefined) e.className = cls;
  return e;
}

const rectOf = (e: Element | Range): DOMRect => e.getBoundingClientRect();

function on<K extends keyof HTMLElementEventMap>(
  t: HTMLElement,
  ev: K,
  fn: (e: HTMLElementEventMap[K]) => void,
  opts?: AddEventListenerOptions,
): void;
function on(t: EventTarget, ev: string, fn: EventListener, opts?: AddEventListenerOptions): void;
function on(t: EventTarget, ev: string, fn: EventListener, opts?: AddEventListenerOptions): void {
  t.addEventListener(ev, fn, opts);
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
        next = Math.min(to, cur + (hasPairAt(lineText, cur) ? 2 : 1));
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
    el.classList.add("ed-line-w");
    el.removeAttribute("aria-hidden");
    const n = inlineSlots.length;
    const isSeg = (nd: Node | undefined): nd is HTMLSpanElement =>
      nd instanceof HTMLSpanElement && nd.classList.contains("ed-seg");
    let canPatchInPlace = el.childNodes.length === n * 2 + 1 && isSeg(el.childNodes[n * 2]);
    if (canPatchInPlace) {
      for (let i = 0; i < n; i += 1) {
        if (!isSeg(el.childNodes[i * 2]) || el.childNodes[i * 2 + 1] !== inlineSlots[i].widget.el) {
          canPatchInPlace = false;
          break;
        }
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
      const col = clamp(inlineSlots[i].col, prevCol, len);
      const endCol = clamp(inlineSlots[i].endCol, col, len);
      putSeg(i, fragAt(prevCol, col), inlineSlots[i].widget.el);
      prevCol = endCol;
    }
    putSeg(n, fragAt(prevCol, len));
    if (frag !== null) el.replaceChildren(frag);
    return;
  }

  el.classList.remove("ed-line-w");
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
  dynSheet.replaceSync(".ed-hl{}.ed-caret{}.ed-ac{}");
  const wrapSheet = new CSSStyleSheet();
  root.adoptedStyleSheets = [getSheet(), dynSheet, wrapSheet];
  const rule = (i: number) => (dynSheet.cssRules[i] as CSSStyleRule).style;
  const hlStyle = rule(0);
  const caretStyle = rule(1);
  const acStyle = rule(2);

  const touchNative =
    typeof matchMedia === "function" &&
    (matchMedia("(pointer:coarse)").matches ||
      (navigator.maxTouchPoints > 0 && matchMedia("(hover:none)").matches));
  const frame = mk("div", touchNative ? "ed-root ed-wrap ed-touch" : "ed-root ed-wrap");
  const viewport = mk("div", "ed-viewport");
  const scroller = mk("div", "ed-scroller");
  const inner = mk("div", "ed-inner");
  const gutters = mk("div", "ed-gutters");
  const stage = mk("div", "ed-stage");
  const hlCanvas = mk("canvas", "ed-hl");
  const caretEl = mk("div", "ed-caret");
  const codeEl = mk("div", "ed-code");
  for (const e of [gutters, hlCanvas, caretEl]) e.setAttribute("aria-hidden", "true");
  const input = mk("textarea", "ed-input ed-content");
  input.setAttribute("aria-label", options.label);
  input.spellcheck = false;
  input.autocapitalize = "off";
  input.setAttribute("autocorrect", "off");
  input.setAttribute("autocomplete", "off");
  input.setAttribute("enterkeyhint", "enter");
  input.wrap = touchNative ? "soft" : "off";
  const acEl = mk("div", "ed-ac");
  let wrapCss = "";
  let caretCss = "";
  const bar = mk("div", "ed-bar");
  const barLeft = mk("span", "ed-vim-badge");
  const barRight = mk("span");
  bar.append(barLeft, barRight);

  stage.append(hlCanvas, codeEl, caretEl);
  inner.append(gutters, stage);
  scroller.append(inner);
  if (touchNative) {
    stage.append(input);
    viewport.append(scroller);
  } else {
    viewport.append(scroller, input);
  }
  frame.append(viewport, acEl, bar);
  root.append(frame);

  let docText = normNl(options.text);
  const cached: CachedLine[] = [];
  let lineStarts: number[] = [0];
  let lineTops: number[] = [6];
  let lineRows: number[] = [1];
  const gutterLines: HTMLDivElement[] = [];
  let blockWidgets: readonly EditorBlockWidget[] = [];
  const blocks = new Map<
    string,
    [HTMLDivElement, HTMLCanvasElement, number, number, HTMLDivElement]
  >();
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
  let tipCtrl: { set(tip: EditorHoverTip | null): void; contains(node: Node): boolean } | null =
    null;
  let tipLoading = false;
  let pendingTip: EditorHoverTip | null = null;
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
  // undefined waits for the sound catalog. null closes the menu.
  let completion: ReturnType<CompletionProvider> = null;
  let acIndex = 0;
  let acAuto = false;
  let acPicked = false;
  let autoSuggest = true;
  let minimapEnabled = false;
  let wordWrap = true;
  let composing = false;
  let compSnap: Snapshot | null = null;
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  let ro: ResizeObserver | undefined;
  const isFocused = () => frame.classList.contains("ed-focused");
  const activeCaret = () =>
    input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd;
  const setSel = (a: number, b = a, dir?: "forward" | "backward" | "none") =>
    input.setSelectionRange(a, b, dir);

  function selectInDocument(from: number, to: number): number {
    const start = clamp(from, 0, docText.length);
    setSel(start, clamp(to, start, docText.length));
    return start;
  }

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
    const delta = insertLen - (to - from);
    if (inlineWidgets.length === 0 || delta === 0) return;
    const shift = (p: number) =>
      to <= p ? Math.max(0, p + delta) : from < p ? Math.max(0, from + insertLen) : p;
    for (const w of inlineWidgets) {
      if (w.deleteEndOffset !== undefined && to <= w.deleteEndOffset) {
        w.deleteEndOffset = Math.max(0, w.deleteEndOffset + delta);
      }
      if (w.endOffset !== undefined) {
        if (from < w.endOffset) {
          w.offset = shift(w.offset);
          w.endOffset = Math.max(w.offset, w.endOffset + delta);
        }
      } else {
        w.offset = shift(w.offset);
      }
    }
  }

  function rebuildInlineIndex(): void {
    inlineByLine.clear();
    if (inlineWidgets.length === 0 || lineStarts.length === 0) return;
    for (let i = 0; i < inlineWidgets.length; i += 1) {
      const w = inlineWidgets[i];
      const off = clamp(w.offset, 0, docText.length);
      const ln = findLineIndex(lineStarts, off);
      const col = off - lineStarts[ln];
      let endCol = col;
      if (w.endOffset !== undefined && w.endOffset > off) {
        const endOff = clamp(w.endOffset, off, docText.length);
        if (findLineIndex(lineStarts, endOff) === ln) endCol = endOff - lineStarts[ln];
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
    clearHover();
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

  const snapNow = (): Snapshot => ({
    text: docText,
    start: input.selectionStart,
    end: input.selectionEnd,
  });

  function stepHistory(src: Snapshot[], dst: Snapshot[]): void {
    const snap = src.pop();
    if (snap === undefined) return;
    dst.push(snapNow());
    const prev = docText;
    docText = snap.text;
    input.value = docText;
    selectInDocument(snap.start, snap.end);
    lastCoalesceKey = "";
    emitDiffEdit(prev, docText, true);
  }
  const doUndo = () => stepHistory(undoStack, redoStack);
  const doRedo = () => stepHistory(redoStack, undoStack);

  function replaceRange(
    from: number,
    to: number,
    rawInsert: string,
    nextA?: number,
    nextB?: number,
    coalesceKey = "",
    scroll = true,
  ): void {
    const insert = normNl(rawInsert);
    const caretA = nextA ?? from + insert.length;
    pushUndo(snapNow(), coalesceKey);
    docText = docText.slice(0, from) + insert + docText.slice(to);
    input.value = docText;
    selectInDocument(caretA, nextB ?? caretA);
    if (from !== to || insert.length > 0) closeAutocomplete();
    finishEdit(from, to, insert.length, scroll);
  }

  const vimBuf: VimBuffer = {
    text: () => docText,
    caret: () => input.selectionStart,
    selection: () => [input.selectionStart, input.selectionEnd],
    setSelection(start, end) {
      setSel(start, end);
      updateCursorVisuals();
      ensureCaretVisible();
    },
    replace: replaceRange,
    indentAfter,
    matchBracket: (offset) => matchBracketCached(docText, cached, lineStarts, offset),
    toggleComment(from, to) {
      setSel(from, to);
      toggleLineComment();
    },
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
  const MAX_TILE = 3072;
  const TILE_STEP = 256;
  let cachedMetrics: { charW: number; lineH: number; padX: number; padY: number } | null = null;
  let cachedVpW = 0;
  let cachedVpH = 0;
  let cachedScrollerW = 0;
  let cachedScrollerH = 0;
  let cachedScrollTop = 0;
  let cachedScrollLeft = 0;
  let cachedGutterW = 0;
  let tileX = 0;
  let tileY = 0;
  let tileW = 0;
  let tileH = 0;
  let cachedStageW = 0;
  let cachedStageH = 0;
  let overlayHasContent = false;
  let dropCaretOffset: number | null = null;
  let cachedAccent = "";
  let minimapCtrl: MinimapController | null = null;
  let minimapLoading: Promise<void> | null = null;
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
      const raw = spanStageRects(ln, c0, c1);
      return tileX === 0 && tileY === 0
        ? raw
        : raw.map((v, k) => (k & 2 ? v : v - (k & 1 ? tileY : tileX)));
    },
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

  const snapTile = (pos: number, size: number, cap: number) =>
    size <= cap ? 0 : clamp(Math.floor((pos - TILE_STEP) / TILE_STEP) * TILE_STEP, 0, size - cap);
  const tileCap = (v: number) => Math.min(MAX_TILE, Math.max(v + TILE_STEP * 2, 768));

  function syncOverlayTile(force = false, analytical = false): void {
    if (!analytical && !force && !tileLayoutDirty && tileW > 0 && tileH > 0) return;
    if (analytical) {
      if (cachedScrollerH <= 0 || tileW <= 0 || tileH <= 0) {
        tileLayoutDirty = true;
        return;
      }
      const { lineH, padY } = measureMetrics();
      const last = lineTops.length - 1;
      let estH = last >= 0 ? lineTops[last] + (lineRows[last] ?? 1) * lineH + padY : padY * 2;
      for (const b of blocks.values()) estH = Math.max(estH, b[2] + b[3] + padY);
      cachedStageH = Math.max(cachedScrollerH, Math.round(estH));
    } else {
      tileLayoutDirty = false;
      syncScrollCache();
      cachedStageW = Math.max(stage.clientWidth, Math.max(0, cachedScrollerW - cachedGutterW));
      cachedStageH = Math.max(stage.clientHeight, cachedScrollerH);
    }
    const vw = Math.max(0, cachedScrollerW - cachedGutterW);
    const vh = cachedScrollerH;
    const sw = cachedStageW;
    const sh = cachedStageH;
    if (sw <= 0 || sh <= 0) {
      tileW = tileH = 0;
      return;
    }
    const capW = tileCap(vw);
    const capH = tileCap(vh);
    const nx = snapTile(cachedScrollLeft, sw, capW);
    const ny = snapTile(cachedScrollTop, sh, capH);
    const nw = Math.min(capW, sw - nx);
    const nh = Math.min(capH, sh - ny);
    if (nx !== tileX || ny !== tileY || nw !== tileW || nh !== tileH) {
      tileX = nx;
      tileY = ny;
      tileW = nw;
      tileH = nh;
      hlStyle.cssText = `left:${nx}px;top:${ny}px;width:${nw}px;height:${nh}px`;
    }
  }

  const wrapRule = (r: number) => `.ed-gutter-line[data-rows="${r}"]{height:calc(${r} * 1.45em)}`;

  function syncGutterRow(i: number, r: number): void {
    const g = gutterLines[i];
    if (g !== undefined) {
      const want = r > 1 ? String(r) : "";
      if ((g.dataset.rows ?? "") !== want) g.dataset.rows = want;
    }
  }

  function shiftFrom(minLine: number, dPx: number, moveGutter = false, blkFrom = minLine): void {
    for (let j = minLine; j < lineTops.length; j += 1) lineTops[j] += dPx;
    for (let i = blockWidgets.length - 1; i >= 0; i -= 1) {
      const b = blockWidgets[i];
      if (b.line >= blkFrom) {
        const e = blocks.get(b.id);
        if (e !== undefined) {
          if (moveGutter) gutterLines[b.line]?.after(e[4]);
          e[2] += dPx;
        }
      }
    }
  }

  function readThemeColors(): void {
    const cs = getComputedStyle(frame);
    const css = (v: string, fb: string) => cs.getPropertyValue(v).trim() || fb;
    cachedAccent = css("--accent", "#55d6e8");
    cachedSelColor = css("--editor-selection", "rgba(88,166,255,0.28)");
    minimapCtrl?.markAllDirty();
  }

  function refreshLineTops(): void {
    const { lineH, padY } = measureMetrics();
    const len = cached.length;
    if (lineTops.length !== len) lineTops = new Array<number>(len);
    if (lineRows.length !== len) lineRows = new Array<number>(len);
    const useDom = (wordWrap || blocks.size > 0) && len > 0 && cached[0].el.offsetHeight > 0;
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
    for (const b of blocks.values()) {
      b[2] = padY + b[0].offsetTop;
      b[3] = b[0].offsetHeight;
    }
    // Pass 2: batched DOM attribute & stylesheet writes
    for (let i = 0; i < len; i += 1) syncGutterRow(i, lineRows[i]);
    let nextWrap = "";
    if (multiRows !== null) {
      for (const r of multiRows) nextWrap += wrapRule(r);
    }
    if (nextWrap !== wrapCss) {
      wrapCss = nextWrap;
      wrapSheet.replaceSync(nextWrap);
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
        if (targetCol < cur + n || (!preferAfter && targetCol === cur + n)) {
          return [node, Math.max(0, targetCol - cur)];
        }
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
          const br = rectOf(s.widget.el);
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
    const r = rects[0] ?? rectOf(scratchRange);
    if (r.height <= 0) return null;
    return { l: r.left - stageRect.left, r: r.right - stageRect.left, t: r.top - stageRect.top };
  }

  const getSr = (s?: DOMRect | (() => DOMRect)) =>
    typeof s === "function" ? s() : (s ?? rectOf(stage));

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
    const sr = getSr(stageRectOrFn);
    const r = col < len ? charStageRect(ln, col, sr) : null;
    let pos: [number, number];
    if (r !== null) pos = [r.l, r.t];
    else {
      const rLast = charStageRect(ln, len >= 2 && hasPairAt(text, len - 2) ? len - 2 : len - 1, sr);
      pos = rLast !== null ? [rLast.r, rLast.t] : [padX, lineTopOf(ln)];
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
    const sr = getSr(stageRectOrFn);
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
    if (touchNative || ws === undefined || ws.length === 0) {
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
    const b = blocks.get(id);
    if (b === undefined || b[3] <= 0) return null;
    const y = b[2] - cachedScrollTop;
    return y + b[3] < -40 || y > cachedVpH + 40 ? null : b[1];
  }

  function blockSig(len: number, list: readonly EditorBlockWidget[]): string {
    if (list.length === 0) return "";
    let sig = `${len}|`;
    for (let i = 0; i < list.length; i += 1) {
      const b = list[i];
      sig += `${b.id}@${b.line}:${b.kind},`;
    }
    return sig;
  }

  function syncBlockSlots(force = false): boolean {
    const len = cached.length;
    const sig = blockSig(len, blockWidgets);
    if (!force && sig === lastBlockSig) return false;
    lastBlockSig = sig;
    const prev = new Map(blocks);
    for (const b of blocks.values()) {
      b[0].remove();
      b[4].remove();
    }
    blocks.clear();
    if (blockWidgets.length === 0 || len === 0) {
      refreshLineTops();
      return true;
    }
    // Insert in reverse order per line so `.after()` preserves original declaration order
    for (let i = blockWidgets.length - 1; i >= 0; i -= 1) {
      const b = blockWidgets[i];
      const ln = clamp(b.line, 0, len - 1);
      const slot = mk("div", `ed-viz-slot is-${b.kind}`);
      slot.dataset.vizId = b.id;
      const cv = prev.get(b.id)?.[1] ?? mk("canvas", "ed-viz-canvas");
      slot.append(cv);
      cached[ln].el.after(slot);
      const pad = mk("div", `ed-gutter-pad is-${b.kind}`);
      gutterLines[ln]?.after(pad);
      blocks.set(b.id, [slot, cv, 0, 0, pad]);
    }
    refreshLineTops();
    return true;
  }

  function resetCaretBlink(): void {
    if (touchNative) return;
    clearTimeout(caretBlinkTimer);
    if (isFocused()) {
      caretEl.classList.add("ed-caret-solid");
      caretBlinkTimer = setTimeout(() => {
        caretEl.classList.remove("ed-caret-solid");
      }, 530);
    } else {
      caretEl.classList.remove("ed-caret-solid");
    }
  }

  function updateCaretLayer(): void {
    if (touchNative || !isFocused()) return;
    const { charW, lineH } = measureMetrics();
    const showVimBlock = (vim?.isEnabled() ?? vimWanted) && (vim?.mode() ?? "normal") !== "insert";
    const caret = activeCaret();
    const ln = findLineIndex(lineStarts, caret);
    const col = caret - (lineStarts[ln] ?? 0);
    const [cx, cy] = caretStagePos(ln, col, undefined, true);
    caretEl.classList.toggle("ed-caret-block", showVimBlock);
    const wCss = showVimBlock ? `;width:${Math.max(Math.round(charW), 7)}px` : "";
    const nextCss = `transform:translate3d(${Math.round(cx)}px,${Math.round(cy + 1)}px,0);height:${Math.max(4, Math.round(lineH - 2))}px${wCss}`;
    if (nextCss !== caretCss) {
      caretCss = nextCss;
      caretStyle.cssText = nextCss;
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

  const setScrollTop = (y: number): void => {
    scroller.scrollTop = y;
    cachedScrollTop = scroller.scrollTop;
  };
  const setScrollLeft = (x: number): void => {
    scroller.scrollLeft = x;
    cachedScrollLeft = scroller.scrollLeft;
  };

  function centerLine(ln: number): void {
    const { lineH } = measureMetrics();
    const top = lineTopOf(ln);
    const vh = cachedScrollerH > 0 ? cachedScrollerH : scroller.clientHeight;
    setScrollTop(Math.max(0, top - vh / 2 + lineH / 2));
  }

  function syncScrollCache(): void {
    cachedScrollerW = scroller.clientWidth;
    cachedScrollerH = scroller.clientHeight;
    cachedScrollTop = scroller.scrollTop;
    cachedScrollLeft = scroller.scrollLeft;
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
    const rect = rectOf(viewport);
    const { charW, lineH, padX } = measureMetrics();
    const ln = findLineIndex(lineTops, clientY - rect.top + scroller.scrollTop);
    const lineText = cached[ln]?.text ?? "";
    const ls = lineStarts[ln] ?? 0;
    if ((lineRows[ln] ?? 1) > 1 && lineText.length > 0) {
      const sr = rectOf(stage);
      const relX = clientX - sr.left;
      const relY = clientY - sr.top;
      const baseTop = lineTopOf(ln);
      const targetRow = clamp(Math.floor((relY - baseTop) / lineH), 0, (lineRows[ln] ?? 1) - 1);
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
            const br = rectOf(s.widget.el);
            col = clientX < (br.left + br.right) * 0.5 ? s.col : s.endCol;
            break;
          }
        }
      }
      if (hasPairAt(lineText, col - 1)) col -= 1;
      return ls + col;
    }
    const x = clientX - rect.left - cachedGutterW + scroller.scrollLeft - padX;
    const ws = touchNative ? undefined : inlineByLine.get(ln);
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
      if (top < cachedScrollTop + 2) setScrollTop(Math.max(0, top - 4));
      else if (bottom > cachedScrollTop + viewH - bottomPad) {
        setScrollTop(Math.max(0, bottom - viewH + bottomPad + 4));
      }
    }
    if (wordWrap) {
      if (cachedScrollLeft !== 0) setScrollLeft(0);
      return;
    }
    if (cachedScrollerW <= 0) cachedScrollerW = scroller.clientWidth;
    const visW = Math.max(1, cachedScrollerW - cachedGutterW);
    const marginX = Math.min(charW * 4, visW * 0.25);
    if (caretX < cachedScrollLeft + marginX) {
      setScrollLeft(caretX <= padX + charW * 2 ? 0 : Math.max(0, Math.floor(caretX - marginX)));
    } else if (caretX + charW > cachedScrollLeft + visW - marginX) {
      setScrollLeft(Math.max(0, Math.ceil(caretX + charW - visW + marginX)));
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

    // Prefix/suffix line splice: inserting or deleting lines reuses unchanged trailing
    // line DOM nodes & tokens in O(edited) instead of rebuilding the tail of the document.
    let tailRefEl: HTMLDivElement | null = null;
    let tail = 0;
    let delta = 0;
    let oldTail = 0;
    if (!forceRetokenize && prevLen > 0 && lines.length !== prevLen) {
      const minL = Math.min(prevLen, lines.length);
      let head = 0;
      while (head < minL && cached[head].text === lines[head]) head += 1;
      while (
        head + tail < minL &&
        cached[prevLen - 1 - tail].text === lines[lines.length - 1 - tail]
      ) {
        tail += 1;
      }
      delta = lines.length - prevLen;
      if (tail > 0 && Math.abs(delta) <= 4096) {
        lastActiveLine = moveGutterClass(lastActiveLine, -1, "ed-active-line", true);
        lastErrorLine = moveGutterClass(lastErrorLine, -1, "ed-err-line");
        oldTail = prevLen - tail;
        tailRefEl = cached[oldTail].el;
        if (delta > 0) {
          cached.splice(oldTail, 0, ...new Array<CachedLine>(delta));
        } else {
          for (let k = oldTail + delta; k < oldTail; k += 1) cached[k].el.remove();
          cached.splice(oldTail + delta, -delta);
        }
      } else tail = 0;
    }

    while (cached.length > lines.length) {
      cached.pop()?.el.remove();
    }
    let state = scoreParser.startState();
    const dirtyLines: number[] = [];
    let newCodeFrag: DocumentFragment | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const text = lines[i];
      const prev: CachedLine | undefined = cached[i];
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
      cached[i] = {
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
    if (newCodeFrag !== null) {
      if (tailRefEl !== null) tailRefEl.before(newCodeFrag);
      else codeEl.append(newCodeFrag);
    }

    const wasForceRetokenize = forceRetokenize;
    forceRetokenize = false;
    if (minimapCtrl !== null) {
      if (!wasForceRetokenize && prevLen === lines.length && dirtyLines.length <= 32) {
        for (let d = 0; d < dirtyLines.length; d += 1) minimapCtrl.markLineDirty(dirtyLines[d]);
      } else {
        minimapCtrl.markAllDirty();
      }
    }
    bracketLinesRendered = [];

    // Match brackets from freshly cached tokens and decorate only the 1-2 touched lines.
    const focused = isFocused();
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

    const newTail = oldTail + delta;
    if (
      tail > 0 &&
      blockWidgets.length > 0 &&
      !(delta < 0 && blockWidgets.some((b) => b.line >= newTail && b.line < oldTail))
    ) {
      blockWidgets = blockWidgets.map((b) =>
        b.line >= oldTail ? { ...b, line: b.line + delta } : b,
      );
      lastBlockSig = blockSig(lines.length, blockWidgets);
    }

    const blocksChanged = syncBlockSlots();
    const canSpliceRows =
      !blocksChanged && tail > 0 && lineTops.length === prevLen && lineRows.length === prevLen;
    let spliceShiftPx = 0;
    if (canSpliceRows) {
      const { lineH } = measureMetrics();
      if (delta > 0) {
        spliceShiftPx = delta * lineH;
        const baseTop = lineTops[oldTail];
        lineTops.splice(
          oldTail,
          0,
          ...Array.from({ length: delta }, (_, k) => baseTop + k * lineH),
        );
        lineRows.splice(oldTail, 0, ...new Array<number>(delta).fill(1));
      } else {
        spliceShiftPx = lineTops[newTail] - lineTops[oldTail];
        lineTops.splice(newTail, -delta);
        lineRows.splice(newTail, -delta);
      }
      shiftFrom(newTail, spliceShiftPx, true);
      if (wrapCss !== "") {
        for (let i = Math.min(oldTail, newTail); i < lines.length; i += 1) {
          syncGutterRow(i, lineRows[i]);
        }
      }
    } else if (tail > 0 && !blocksChanged && blockWidgets.length > 0) {
      shiftFrom(lineTops.length, 0, true, newTail);
    }

    let needRefresh = false;
    if (blocksChanged) {
      tileLayoutDirty = true;
    } else if (wordWrap) {
      const len = cached.length;
      if (
        (prevLen === len || canSpliceRows) &&
        lineTops.length === len &&
        lineRows.length === len &&
        dirtyLines.length <= 8
      ) {
        const { lineH, padX } = measureMetrics();
        const availW = cachedScrollerW > 0 ? cachedScrollerW - cachedGutterW - padX * 2 - 24 : 0;
        let heightChanged = canSpliceRows;
        for (const ln of dirtyLines) {
          const rowText = cached[ln].text;
          if (
            lineRows[ln] === 1 &&
            availW > 0 &&
            !/[^\x20-\x7e\t]/.test(rowText) &&
            (colToStageX(ln, rowText.length, false) - padX) * 1.05 < availW
          ) {
            continue;
          }
          const oh = cached[ln].el.offsetHeight;
          if (oh <= 0) {
            needRefresh = true;
            break;
          }
          const nr = Math.max(1, Math.round(oh / lineH));
          if (nr !== lineRows[ln]) {
            shiftFrom(ln + 1, (nr - lineRows[ln]) * lineH, false, ln);
            lineRows[ln] = nr;
            syncGutterRow(ln, nr);
            if (nr > 1) {
              const rule = wrapRule(nr);
              if (!wrapCss.includes(rule)) {
                wrapCss += rule;
                wrapSheet.replaceSync(wrapCss);
              }
            }
            heightChanged = true;
          }
        }
        if (!needRefresh) {
          if (heightChanged) syncOverlayTile(false, true);
          if (canSpliceRows || dirtyLines.length > 0) clearWrapCaches();
        }
      } else {
        needRefresh = true;
      }
    } else if (canSpliceRows) {
      syncOverlayTile(false, true);
    } else if (prevLen !== lines.length) {
      needRefresh = true;
    } else {
      const { padX } = measureMetrics();
      for (const ln of dirtyLines) {
        if (colToStageX(ln, cached[ln].text.length, false) + padX > cachedStageW) {
          tileLayoutDirty = true;
          break;
        }
      }
    }
    if (needRefresh) {
      tileLayoutDirty = true;
      refreshLineTops();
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
    if (touchNative && (input.scrollTop !== 0 || input.scrollLeft !== 0)) {
      input.scrollTop = 0;
      input.scrollLeft = 0;
    }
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
    if (stagePointerId === null) {
      options.onCursor?.(
        activeLine + 1,
        caret - lineStarts[activeLine] + 1,
        caret,
        input.selectionStart,
        input.selectionEnd,
      );
    }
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
        const stageRect = () => (sr ??= rectOf(stage));

        const fillClip = (x0: number, x1: number, minW: number, y: number, rh: number) => {
          const left = Math.max(0, x0);
          const right = Math.min(w, Math.max(x0 + minW, x1));
          if (right > left && y + rh >= 0 && y <= h) hlCtx.fillRect(left, y, right - left, rh);
        };
        const paintSpan = (
          ln: number,
          c0: number,
          c1: number,
          minW: number,
          insetY = 0,
          tail = 0,
        ) => {
          if ((lineRows[ln] ?? 1) > 1 && c1 > c0) {
            const rs = spanStageRects(ln, c0, c1, stageRect);
            for (let k = 0; k < rs.length; k += 4) {
              fillClip(
                ox + rs[k],
                ox + rs[k] + rs[k + 2] + (k + 4 >= rs.length ? tail : 0),
                minW,
                oy + rs[k + 1] + insetY,
                rs[k + 3] - insetY * 2,
              );
            }
          } else {
            fillClip(
              ox + colToStageX(ln, c0, true),
              ox + colToStageX(ln, c1, false) + tail,
              minW,
              lineTopOf(ln) + oy + insetY,
              lineH - insetY * 2,
            );
          }
        };

        const paintRange = (
          from: number,
          to: number,
          minW: number,
          insetY: number,
          nlTail: number,
          nonEmpty: boolean,
          draw = true,
        ) => {
          const sLn = findLineIndex(lineStarts, from);
          const eLn = findLineIndex(lineStarts, Math.min(to, docText.length));
          if (draw) {
            for (let ln = sLn; ln <= eLn; ln += 1) {
              const topY = lineTopOf(ln) + oy;
              if (topY + (lineRows[ln] ?? 1) * lineH < 0 || topY > h) continue;
              const ls = lineStarts[ln];
              const lineLen = cached[ln]?.text.length ?? 0;
              const c0 = ln === sLn ? from - ls : 0;
              const c1 = ln === eLn ? Math.min(lineLen, to - ls) : lineLen;
              if (!nonEmpty || c1 > c0) {
                paintSpan(ln, c0, c1, minW, insetY, ln < eLn ? nlTail : 0);
              }
            }
          }
          return [sLn, eLn] as const;
        };

        // Selection highlight rectangles (desktop custom layer; touch uses native ::selection)
        if (hasSel) {
          if (cachedSelColor === "") readThemeColors();
          hlCtx.fillStyle = cachedSelColor;
          const [sLn, eLn] = paintRange(
            selStart,
            selEnd,
            2,
            0,
            Math.max(charW * 0.6, 5),
            false,
            !touchNative,
          );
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
                  paintSpan(ln, at, at + selLen, 2);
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
          const fill = span.color ?? "rgba(86, 212, 221, 0.32)";
          if (fill !== lastFill) {
            lastFill = fill;
            hlCtx.fillStyle = fill;
          }
          paintRange(span.from, span.to, charW * 0.6, 1, 0, true);
        }

        // Live Browser drag-and-drop insertion caret
        if (dropCaretOffset !== null) {
          const at = clamp(dropCaretOffset, 0, docText.length);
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
    if (redrawMinimap) scheduleMinimap();
  }

  let minimapRaf = false;
  function scheduleMinimap(): void {
    if (!minimapEnabled || minimapCtrl === null || minimapRaf) return;
    minimapRaf = true;
    requestAnimationFrame(() => {
      minimapRaf = false;
      if (!destroyed && minimapEnabled) minimapCtrl?.draw();
    });
  }

  function ensureMinimapLoaded(): void {
    if (minimapCtrl !== null || minimapLoading !== null) return;
    minimapLoading = import("./studio-tools.ts")
      .then(({ createEditorMinimap }) => {
        minimapLoading = null;
        if (destroyed || !minimapEnabled) return;
        minimapCtrl = createEditorMinimap({
          viewport,
          root,
          scroller,
          getLines: () => cached,
          getActiveLine: () => findLineIndex(lineStarts, activeCaret()),
          getErrorLine: () => (errorMark !== null ? errorMark.line : -1),
          getScrollTop: () => cachedScrollTop,
          setScrollTop,
        });
        relayout(true);
        minimapCtrl.draw();
      })
      .catch(() => {
        minimapLoading = null;
      });
  }

  // Exact-caret Drag-and-Drop for Browser Sounds/Scales/Chords/Docs
  const INSERT_MIME = "application/x-rustel-insert";
  on(viewport, "dragover", (e) => {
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
  on(viewport, "dragleave", (e) => {
    if (dropCaretOffset !== null && !viewport.contains(e.relatedTarget as Node | null)) {
      dropCaretOffset = null;
      drawOverlay(false);
    }
  });
  on(viewport, "drop", (e) => {
    if (!e.dataTransfer?.types.includes(INSERT_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    const at = dropCaretOffset ?? offsetFromPoint(e.clientX, e.clientY);
    dropCaretOffset = null;
    drawOverlay(false);
    options.onDropInsert?.(at, e.dataTransfer.getData(INSERT_MIME));
  });

  function placeFloat(
    anchorOffset: number,
    estW: number,
    estH: number,
    preferAbove: boolean,
  ): [number, number] {
    const { lineH } = measureMetrics();
    const off = clamp(anchorOffset, 0, docText.length);
    const ln = findLineIndex(lineStarts, off);
    const vpW = cachedVpW || viewport.clientWidth || 400;
    const vpH = cachedVpH || viewport.clientHeight || 260;
    const [sx, sy] = caretStagePos(ln, off - (lineStarts[ln] ?? 0));
    const topY = sy - cachedScrollTop;
    const belowY = topY + lineH + 2;
    const aboveY = topY - estH - 4;
    const useAbove = preferAbove ? aboveY >= 4 : belowY + estH > vpH - 4 && aboveY > 4;
    return [
      clamp(Math.round(cachedGutterW - cachedScrollLeft + sx), 4, vpW - estW - 8),
      clamp(Math.round(useAbove ? aboveY : belowY), 4, vpH - estH - 4),
    ];
  }

  function setHoverTip(tip: EditorHoverTip | null): void {
    pendingTip = tip;
    if (tipCtrl !== null) {
      tipCtrl.set(tip);
      return;
    }
    if (tip === null || tipLoading) return;
    tipLoading = true;
    void import("./studio-tools.ts")
      .then(({ createEditorTip }) => {
        tipLoading = false;
        if (destroyed) return;
        tipCtrl = createEditorTip({
          root,
          frame,
          stage,
          placeFloat,
          clearHover,
          clearHoverTimer: () => clearTimeout(hoverTimer),
          isCollapsed: () => input.selectionStart === input.selectionEnd,
          onTipClick: options.onTipClick,
        });
        tipCtrl.set(pendingTip);
      })
      .catch(() => {
        tipLoading = false;
      });
  }
  const clearHover = () => {
    clearTimeout(hoverTimer);
    setHoverTip(null);
  };

  let acY = 0;
  let acSeq = 0;
  const pickAc = (e: Event) => {
    const target = e.target as HTMLElement | null;
    const item = target?.closest<HTMLElement>(".ed-ac-item");
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();
    // A preview uses the same touch and focus handling without inserting the row.
    if (!target?.closest("button")) acceptAutocomplete(Number(item.dataset.i));
    focusInput();
  };
  const resetAcY = () => {
    acY = 0;
    if (!isFocused()) closeAutocomplete();
  };
  on(acEl, "pointerdown", (e) => {
    if (e.pointerType === "touch") acY = ++acSeq;
    else pickAc(e);
  });
  on(acEl, "pointerup", () => {
    const id = acY;
    if (id !== 0) {
      setTimeout(() => {
        if (!destroyed && acY === id) resetAcY();
      }, 350);
    }
  });
  on(acEl, "pointercancel", resetAcY);
  on(acEl, "click", (e) => {
    // A preview click runs inside pointerup. Keep the blur guard until touch ends.
    if (!(e.target as HTMLElement | null)?.closest("button")) acY = 0;
    pickAc(e);
  });

  function closeAutocomplete(): void {
    acY = 0;
    const previous = completion;
    completion = null;
    if (!previous) return;
    acEl.classList.remove("ed-ac-open");
    acEl.replaceChildren();
    previous.onClose?.();
  }

  function openAutocomplete(auto = false): void {
    const caret = input.selectionStart;
    const provided =
      caret === input.selectionEnd && completionProvider !== null
        ? completionProvider(docText, caret, auto)
        : null;
    acAuto = auto;
    if (!provided?.items.length) {
      closeAutocomplete();
      if (provided === undefined) completion = undefined;
      return;
    }
    completion = provided;
    acIndex = 0;
    acPicked = !auto;
    provided.render(acEl);
    acEl.classList.add("ed-ac-open");
    acEl.scrollTop = 0;
    const acW = acEl.offsetWidth || 240;
    const acH = Math.min(
      acEl.offsetHeight || provided.items.length * 24 + 8,
      208,
      Math.max(48, (cachedVpH || viewport.clientHeight || 260) - 12),
    );
    const [x, y] = placeFloat(provided.replaceFrom, acW, acH, false);
    acStyle.cssText = `left:${x}px;top:${y}px`;
  }

  function acceptAutocomplete(index: number): void {
    if (!completion) return;
    const entry = completion.items[index];
    if (entry === undefined) return;
    insertAt(completion.replaceFrom, completion.replaceTo, entry.insert, entry.cursorBack);
    if (autoSuggest && entry.cursorBack) openAutocomplete(true);
  }

  function insertAt(start: number, end: number, text: string, back = 0): void {
    replaceRange(start, end, text, start + Math.max(0, text.length - back));
  }

  function wrap(start: number, end: number, open: string, close: string): void {
    replaceRange(
      start,
      end,
      open + docText.slice(start, end) + close,
      start + open.length,
      end + open.length,
    );
  }

  function mapBlock(fn: (lines: string[]) => string[], preserveCaret: boolean): void {
    const s = input.selectionStart;
    const e = input.selectionEnd;
    const l0 = findLineIndex(lineStarts, s);
    const l1 = findLineIndex(lineStarts, Math.max(s, e - 1));
    const from = lineStarts[l0];
    const to = lineStarts[l1] + (cached[l1]?.text.length ?? 0);
    const next = fn(docText.slice(from, to).split("\n")).join("\n");
    const end = from + next.length;
    replaceRange(from, to, next, preserveCaret ? Math.max(from, end - (to - s)) : end);
  }

  function toggleLineComment(): void {
    mapBlock((slice) => {
      if (slice.length === 1 && !slice[0].trim()) return [`${slice[0]}// `];
      const all = slice.every((l) => /^\s*(\/\/|$)/.test(l));
      return slice.map((l) => (all ? l.replace(/^(\s*)\/\/\s?/, "$1") : l.trim() ? `// ${l}` : l));
    }, true);
  }

  function indentSelection(outdent: boolean): void {
    const s = input.selectionStart;
    if (s === input.selectionEnd && !outdent) {
      replaceRange(s, s, "  ");
      return;
    }
    mapBlock(
      (slice) => slice.map((l) => (outdent ? l.replace(/^ {1,2}|^\t/, "") : `  ${l}`)),
      false,
    );
  }

  function insertNewline(): void {
    const s = input.selectionStart;
    const e = input.selectionEnd;
    const ln = findLineIndex(lineStarts, s);
    const start = lineStarts[ln];
    const row = cached[ln].text;
    // A second Enter clears the indent unless the chain continues.
    const blank = s === e && /^[ \t]+$/.test(row);
    const end = blank ? start + row.length : s;
    const indent = indentAfter(docText, blank ? end : start, end);
    replaceRange(blank ? start : s, blank ? end : e, `\n${indent}`);
  }

  on(input, "beforeinput", (e) => {
    const canEdit = e.cancelable && !composing && !e.isComposing;
    // Virtual keyboards can send a deletion without a Backspace keydown.
    if (e.inputType === "deleteContentBackward" && canEdit) {
      const s = input.selectionStart;
      if (s === input.selectionEnd && s > 0) {
        const ch = docText[s - 1];
        const i = PAIR_STARTS.indexOf(ch);
        if (i >= 0 && docText[s] === PAIR_ENDS[i] && !oddSlash(docText, s - 1)) {
          let odd = 0;
          if (ch === PAIR_ENDS[i]) {
            const from = ch === "`" ? 0 : lineStarts[findLineIndex(lineStarts, s - 1)];
            for (let k = from; k < s - 1; k += 1) {
              if (docText[k] === ch && !oddSlash(docText, k)) odd ^= 1;
            }
          }
          if (!odd) {
            e.preventDefault();
            replaceRange(s - 1, s + 1, "");
            if (autoSuggest) openAutocomplete(true);
          }
        }
      }
      return;
    }
    if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
      e.preventDefault();
      (e.inputType === "historyUndo" ? doUndo : doRedo)();
      return;
    }
    if ((e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") && canEdit) {
      e.preventDefault();
      insertNewline();
      return;
    }
    // Normalize iOS Smart Punctuation curly quotes while typing into straight ASCII quotes.
    if (
      canEdit &&
      (e.inputType === "insertText" || e.inputType === "insertReplacementText") &&
      e.data !== null &&
      /[\u2018\u2019\u201C\u201D]/.test(e.data)
    ) {
      e.preventDefault();
      const norm = e.data.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
      replaceRange(input.selectionStart, input.selectionEnd, norm);
    }
  });

  if (touchNative) {
    on(input, "scroll", () => {
      if (input.scrollTop !== 0) {
        scroller.scrollTop += input.scrollTop;
        input.scrollTop = 0;
      }
      if (input.scrollLeft !== 0) {
        scroller.scrollLeft += input.scrollLeft;
        input.scrollLeft = 0;
      }
    });
  }

  on(input, "input", (event) => {
    const ie = event instanceof InputEvent ? event : null;
    const isComp = composing || ie?.isComposing === true;
    const prev = docText;
    const next = input.value;
    const p = input.selectionStart;
    if (
      touchNative &&
      !isComp &&
      next.length === prev.length + 1 &&
      p === input.selectionEnd &&
      next[p - 1] === "\n" &&
      prev.startsWith(next.slice(0, p - 1)) &&
      next.slice(p) === prev.slice(p - 1)
    ) {
      setSel(p - 1);
      insertNewline();
      return;
    }
    const snap = { text: prev, start: lastSelStart, end: lastSelEnd };
    if (isComp) compSnap ??= snap;
    else pushUndo(snap);
    docText = next;
    resetCaretBlink();
    emitDiffEdit(prev, docText);
    if (isComp) return;
    if (completion) openAutocomplete(acAuto);
    else if (
      autoSuggest &&
      (next.length > prev.length || ie?.data || ie?.inputType === "deleteContentBackward")
    ) {
      openAutocomplete(true);
    }
  });

  on(input, "keydown", (event) => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    const { key, ctrlKey, altKey: alt, shiftKey: shift, code } = event;
    const mod = ctrlKey || event.metaKey;
    if (!/^(Shift|Control|Alt|Meta)$/.test(key)) clearHover();
    if (completion) {
      if (ctrlKey && shift && (key === " " || code === "Space")) {
        event.preventDefault();
        acEl.children[acIndex]?.querySelector("button")?.click();
        return;
      }
      const step = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
      if (step !== 0) {
        event.preventDefault();
        acPicked = true;
        acEl.children[acIndex]?.classList.remove("ed-ac-sel");
        acIndex = (acIndex + step + completion.items.length) % completion.items.length;
        const sel = acEl.children[acIndex] as HTMLElement | undefined;
        if (sel !== undefined) {
          sel.classList.add("ed-ac-sel");
          sel.scrollIntoView({ block: "nearest" });
        }
        return;
      }
      if (!mod && !alt && !shift && (key === "Tab" || (key === "Enter" && acPicked))) {
        event.preventDefault();
        acceptAutocomplete(acIndex);
        return;
      }
      if (key === "Enter") closeAutocomplete();
      if (key === "Escape") {
        closeAutocomplete();
        // Under Vim the same Escape also leaves Insert.
        if (!vim?.isEnabled()) {
          event.preventDefault();
          return;
        }
      }
    }

    // Play / Stop shortcuts always active (Ctrl, Cmd, or Alt like Strudel)
    if ((mod || alt) && key === "Enter") {
      event.preventDefault();
      options.onPlay(shift);
      return;
    }
    if ((mod || alt) && (key === "." || code === "Period")) {
      event.preventDefault();
      options.onStop();
      return;
    }
    if (
      ((event.ctrlKey || alt) && (key === " " || code === "Space")) ||
      (mod && !alt && !shift && code === "KeyI")
    ) {
      event.preventDefault();
      openAutocomplete();
      return;
    }
    if (alt && !mod && (key === "ArrowUp" || key === "ArrowDown")) {
      const dir = key === "ArrowUp" ? 1 : -1;
      if (options.onStepSlider?.(dir, shift)) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      const s = input.selectionStart;
      const e = input.selectionEnd;
      const sLn = findLineIndex(lineStarts, s);
      const eLn = findLineIndex(lineStarts, e > s && docText[e - 1] === "\n" ? e - 1 : e);
      const endOff = lineStarts[eLn] + (cached[eLn]?.text.length ?? 0);
      const block = docText.slice(lineStarts[sLn], endOff);
      if (shift) {
        const at = dir > 0 ? lineStarts[sLn] : endOff;
        const d = dir > 0 ? 0 : block.length + 1;
        replaceRange(at, at, dir > 0 ? `${block}\n` : `\n${block}`, s + d, e + d);
      } else if (dir > 0 && sLn > 0) {
        const up = cached[sLn - 1].text;
        const d = -(up.length + 1);
        replaceRange(lineStarts[sLn - 1], endOff, `${block}\n${up}`, s + d, e + d);
      } else if (dir < 0 && eLn + 1 < cached.length) {
        const dn = cached[eLn + 1].text;
        const d = dn.length + 1;
        replaceRange(lineStarts[sLn], endOff + 1 + dn.length, `${dn}\n${block}`, s + d, e + d);
      }
      return;
    }

    if (vim?.handleKeyDown(event, vimBuf)) return;

    const low = key.toLowerCase();
    if (mod && !alt) {
      if (low === "z" || code === "KeyZ") {
        event.preventDefault();
        (shift ? doRedo : doUndo)();
        return;
      }
      if (!shift && (low === "y" || code === "KeyY")) {
        event.preventDefault();
        doRedo();
        return;
      }
      if (key === "/" || code === "Slash" || (!shift && code === "Digit7")) {
        event.preventDefault();
        toggleLineComment();
        return;
      }
    }
    if ((event.ctrlKey && key === "m") || (alt && shift && code === "KeyM")) {
      event.preventDefault();
      tabFocusMode = !tabFocusMode;
      return;
    }
    if (key === "Escape") {
      escapeArmed = true;
      closeAutocomplete();
      return;
    }
    if (key === "Tab") {
      if (escapeArmed || tabFocusMode) {
        escapeArmed = false;
        return;
      }
      event.preventDefault();
      if (vimWanted && (!vim || vim.mode() === "normal")) return;
      indentSelection(shift);
      return;
    }
    const s = input.selectionStart;
    const e = input.selectionEnd;
    if (key === "Enter" && !mod && !alt && !shift) {
      event.preventDefault();
      insertNewline();
      return;
    }
    if (inlineWidgets.length > 0 && !mod && !alt && !shift && s === e) {
      const isDel = key === "Backspace" || key === "Delete";
      const isArr = key === "ArrowLeft" || key === "ArrowRight";
      if (isDel || isArr) {
        const back = key === "Backspace" || key === "ArrowLeft";
        const hit = inlineWidgets.find(
          (w) =>
            (isDel ? w.deleteEndOffset !== undefined : (w.endOffset ?? 0) > w.offset) &&
            (back ? w.endOffset === s : w.offset === s),
        );
        if (hit !== undefined) {
          event.preventDefault();
          if (isDel && hit.deleteEndOffset !== undefined) {
            replaceRange(hit.offset, hit.deleteEndOffset, "");
          } else if (hit.endOffset !== undefined) {
            const dst = back ? hit.offset : hit.endOffset;
            setSel(dst);
            updateCursorVisuals();
            ensureCaretVisible();
          }
          return;
        }
      }
    }
    escapeArmed = false;

    if (!mod && !alt && event.isTrusted && key.length === 1) {
      const oi = OPENS.indexOf(key);
      const nextCh = docText[s];
      if (s === e && nextCh === key && CLOSES.includes(key) && !oddSlash(docText, s)) {
        event.preventDefault();
        closeAutocomplete();
        setSel(s + 1);
        updateCursorVisuals();
        return;
      }
      if (oi < 0) return;
      const prev = docText[s - 1];
      const canOpen =
        (!nextCh || /[\s)\]},;:]/.test(nextCh)) &&
        (oi < 3 || !prev || (prev !== key && !/[\w$\\]/.test(prev)));
      if (s < e || canOpen) {
        event.preventDefault();
        wrap(s, e, key, CLOSES[oi]);
        if (autoSuggest && s === e) openAutocomplete(true);
        return;
      }
    }

    if (/^(Arrow|Home|End|Page)/.test(key)) scheduleNavSync();

    if (!event.isTrusted) {
      if (key === "End" && mod) {
        event.preventDefault();
        setSel(docText.length);
        updateCursorVisuals();
      } else if (key === "Backspace") {
        event.preventDefault();
        if (s !== e) replaceRange(s, e, "");
        else if (s > 0) replaceRange(s - 1, s, "");
      }
    }
  });

  // Pointer selection, double/triple-click (+ word/line drag), inline-widget passthrough, & hover lookup
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let stagePointerId: number | null = null;
  let stageSelectMode: 0 | 1 | 2 = 0;
  let stageAnchorA = 0;
  let stageAnchorB = 0;
  let lastDownTime = 0;
  let lastDownX = 0;
  let lastDownY = 0;
  let clickCount = 0;

  function unitBoundsAt(off: number, mode: 1 | 2): [number, number] {
    if (mode === 2) {
      const ln = findLineIndex(lineStarts, off);
      const a = lineStarts[ln] ?? 0;
      return [a, a + (cached[ln]?.text.length ?? 0)];
    }
    const len = docText.length;
    if (len === 0) return [0, 0];
    let at = clamp(off, 0, len);
    const cls = (c: string | undefined) =>
      c === undefined || c === "\n" ? 0 : /[\w$]/.test(c) ? 1 : /[ \t]/.test(c) ? 2 : 3;
    let k = cls(docText[at]);
    if (k === 0 && at > 0 && cls(docText[at - 1]) !== 0) k = cls(docText[--at]);
    if (k === 0) return [at, at];
    if (k === 3 && /[()[\]{}"'`.,;:]/.test(docText[at])) return [at, at + 1];
    let a = at;
    let b = at + 1;
    while (a > 0 && cls(docText[a - 1]) === k) a -= 1;
    while (b < len && cls(docText[b]) === k) b += 1;
    return [a, b];
  }

  const skipStagePtr = (e: PointerEvent) =>
    touchNative ||
    e.pointerType === "touch" ||
    Boolean((e.target as HTMLElement | null)?.closest(".ed-inline-slot"));

  const focusInput = () => input.focus({ preventScroll: true });
  on(stage, "pointerdown", (e) => {
    if (skipStagePtr(e) || e.button !== 0 || stagePointerId !== null) return;
    e.preventDefault();
    closeAutocomplete();
    clearHover();
    clickCount =
      !e.shiftKey &&
      e.timeStamp - lastDownTime < 450 &&
      Math.abs(e.clientX - lastDownX) < 8 &&
      Math.abs(e.clientY - lastDownY) < 8
        ? (clickCount % 3) + 1
        : 1;
    lastDownTime = e.timeStamp;
    lastDownX = e.clientX;
    lastDownY = e.clientY;
    const off = offsetFromPoint(e.clientX, e.clientY);
    if (clickCount >= 2) {
      stageSelectMode = clickCount === 3 ? 2 : 1;
      [stageAnchorA, stageAnchorB] = unitBoundsAt(off, stageSelectMode);
      setSel(stageAnchorA, stageAnchorB);
    } else {
      stageSelectMode = 0;
      const anchor = e.shiftKey
        ? input.selectionDirection === "backward"
          ? input.selectionEnd
          : input.selectionStart
        : off;
      stageAnchorA = stageAnchorB = anchor;
      setSel(Math.min(anchor, off), Math.max(anchor, off), off < anchor ? "backward" : "forward");
    }
    stagePointerId = e.pointerId;
    try {
      stage.setPointerCapture(e.pointerId);
    } catch {}
    focusInput();
    updateCursorVisuals();
  });

  on(stage, "pointermove", (e) => {
    if (stagePointerId !== null) {
      if (e.pointerId !== stagePointerId) return;
      const vr = rectOf(viewport);
      if (e.clientY < vr.top + 16) scroller.scrollTop = Math.max(0, scroller.scrollTop - 22);
      else if (e.clientY > vr.bottom - 16) scroller.scrollTop += 22;
      const cur = offsetFromPoint(e.clientX, e.clientY);
      const [a, b] = stageSelectMode ? unitBoundsAt(cur, stageSelectMode) : [cur, cur];
      setSel(
        Math.min(stageAnchorA, a),
        Math.max(stageAnchorB, b),
        a < stageAnchorA ? "backward" : "forward",
      );
      updateCursorVisuals();
      return;
    }
    if (skipStagePtr(e) || !options.onHover) return;
    clearTimeout(hoverTimer);
    const { clientX: cx, clientY: cy } = e;
    hoverTimer = setTimeout(() => {
      if (stagePointerId === null) options.onHover?.(offsetFromPoint(cx, cy));
    }, 240);
  });

  const endStageDrag = () => {
    const id = stagePointerId;
    stagePointerId = null;
    if (id !== null) {
      try {
        stage.releasePointerCapture(id);
      } catch {}
    }
  };
  const endStagePointer = (e: PointerEvent) => {
    if (stagePointerId === null || e.pointerId !== stagePointerId) return;
    endStageDrag();
    updateCursorVisuals();
  };
  on(stage, "pointerup", endStagePointer);
  on(stage, "pointercancel", endStagePointer);
  on(stage, "lostpointercapture", endStagePointer);
  on(stage, "pointerleave", (e) => {
    if (e.relatedTarget instanceof Node && tipCtrl?.contains(e.relatedTarget)) return;
    clearTimeout(hoverTimer);
    if (input.selectionStart === input.selectionEnd) setHoverTip(null);
    options.onHover?.(null);
  });
  on(stage, "click", (e) => {
    if ((e.target as HTMLElement | null)?.closest(".ed-inline-slot")) return;
    focusInput();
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
    if (!destroyed && isFocused()) {
      syncCursorIfMoved(!touchNative);
    }
  };
  on(input, "selectionchange", onSelChange);
  on(document, "selectionchange", onSelChange);

  const flushCompUndo = (next: string) => {
    const snap = compSnap;
    compSnap = null;
    if (snap !== null && snap.text !== next) pushUndo(snap);
  };
  on(input, "compositionstart", () => {
    composing = true;
    compSnap = snapNow();
  });
  on(input, "compositionend", () => {
    composing = false;
    const prev = docText;
    const next = input.value;
    compSnap ??= { text: prev, start: lastSelStart, end: lastSelEnd };
    flushCompUndo(next);
    if (next !== prev) {
      docText = next;
      emitDiffEdit(prev, docText);
    }
    ensureCaretVisible();
  });
  on(input, "keyup", () => {
    syncCursorIfMoved(true);
  });
  on(input, "click", (e) => {
    // Mobile browsers snap taps to word edges. Keep native range selection.
    if (
      touchNative &&
      e.detail === 1 &&
      !composing &&
      input.selectionStart === input.selectionEnd
    ) {
      setSel(offsetFromPoint(e.clientX, e.clientY));
    }
    closeAutocomplete();
    updateCursorVisuals();
  });
  on(input, "select", () => {
    syncCursorIfMoved(false);
  });
  on(input, "focus", () => {
    frame.classList.add("ed-focused");
    updateCursorVisuals();
  });
  on(input, "blur", () => {
    composing = false;
    flushCompUndo(docText);
    frame.classList.remove("ed-focused");
    clearTimeout(caretBlinkTimer);
    caretBlinkTimer = undefined;
    caretEl.classList.remove("ed-caret-solid");
    if (acY === 0) closeAutocomplete();
    clearHover();
    updateCursorVisuals();
  });

  on(
    scroller,
    "scroll",
    () => {
      cachedScrollTop = scroller.scrollTop;
      cachedScrollLeft = scroller.scrollLeft;
      clearHover();
      if (needsTileShift()) drawOverlay(false, true);
      scheduleMinimap();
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
      const heightShrank = vpH < cachedVpH && isFocused();
      cachedVpW = vpW;
      cachedVpH = vpH;
      cachedGutterW = gw;
      syncScrollCache();
      tileLayoutDirty = true;
      if (widthChanged || blocks.size > 0) refreshLineTops();
      if (heightShrank) ensureCaretVisible();
      updateCaretLayer();
      drawOverlay(true);
    });
    ro.observe(viewport);
    ro.observe(gutters);
    ro.observe(stage);
  }

  const dropMinimapBitmap = () => {
    minimapCtrl?.destroy();
    minimapCtrl = null;
  };
  const relayout = (redrawMap = true) => {
    invalidateMetrics();
    updateCaretLayer();
    drawOverlay(redrawMap);
  };

  syncDOM();

  return {
    text: () => docText,
    setText(rawText) {
      const text = normNl(rawText);
      if (text === docText && errorMark === null) return;
      docText = text;
      input.value = text;
      composing = false;
      compSnap = null;
      endStageDrag();
      clearHover();
      rememberSel();
      closeAutocomplete();
      errorMark = null;
      plainStringStarts = null;
      forceRetokenize = true;
      undoStack.length = 0;
      redoStack.length = 0;
      lastCoalesceKey = "";
      syncDOM();
      if (vim?.isEnabled()) vim.reset(vimBuf);
      updateCursorVisuals();
    },
    caret: () => input.selectionStart,
    selection: () => [input.selectionStart, input.selectionEnd],
    focus: focusInput,
    blur: () => input.blur(),
    mark(line, column) {
      const clampedLine = clamp(line - 1, 0, Math.max(0, cached.length - 1));
      errorMark = {
        line: clampedLine,
        col: clamp(column - 1, 0, cached[clampedLine]?.text.length ?? 0),
      };
      syncDOM();
      centerLine(clampedLine);
    },
    clearMark() {
      if (errorMark === null) return;
      errorMark = null;
      syncDOM();
    },
    setHighlights(spans) {
      let lo = 0;
      let hi = docText.length;
      if (
        !tileLayoutDirty &&
        tileW > 0 &&
        tileH > 0 &&
        lineTops.length === cached.length &&
        cached.length > 0
      ) {
        lo = lineStarts[findLineIndex(lineTops, tileY)] ?? 0;
        hi = lineStarts[findLineIndex(lineTops, tileY + tileH) + 1] ?? hi;
      }
      const nextVis = (arr: readonly HighlightSpan[], cur: { i: number }) => {
        while (cur.i < arr.length) {
          const s = arr[cur.i++];
          if (s.to > s.from && s.to > lo && s.from < hi) return s;
        }
        return undefined;
      };
      const ci = { i: 0 };
      const cj = { i: 0 };
      let same = true;
      for (;;) {
        const a = nextVis(spans, ci);
        const b = nextVis(highlights, cj);
        if (!a || !b) {
          same = a === b;
          break;
        }
        if (a.from !== b.from || a.to !== b.to || a.color !== b.color) {
          same = false;
          break;
        }
      }
      highlights = spans;
      if (!same) drawOverlay(false);
    },
    setOverlayPainter(painter) {
      if (overlayPainter === null && painter === null) return;
      overlayPainter = painter;
      drawOverlay(false);
    },
    blockCanvas: visibleBlockCanvas,
    setBlockWidgets(widgets) {
      blockWidgets = touchNative ? [] : widgets;
      if (syncBlockSlots()) {
        tileLayoutDirty = true;
        updateCaretLayer();
        drawOverlay(true);
      }
    },
    setInlineWidgets(widgets) {
      const prevLines = new Set<number>(inlineByLine.keys());
      inlineWidgets = widgets.map((w) => ({ ...w }));
      rebuildInlineIndex();
      const changed = rerenderTouchedInlineLines(prevLines, isFocused());
      if (changed > 0) {
        tileLayoutDirty = true;
        if (wordWrap) refreshLineTops();
        updateCaretLayer();
        drawOverlay(false);
      }
    },
    redrawOverlay() {
      drawOverlay(false);
    },
    setMiniLocations(starts) {
      if (
        starts === plainStringStarts ||
        (starts !== null &&
          plainStringStarts !== null &&
          starts.size === plainStringStarts.size &&
          [...starts].every((p) => plainStringStarts?.has(p)))
      ) {
        return;
      }
      plainStringStarts = starts === null ? null : new Set(starts);
      forceRetokenize = true;
      syncDOM();
    },
    setVimEnabled(enabled) {
      vimWanted = enabled;
      if (vim !== null) {
        vim.setEnabled(enabled, vimBuf);
        return;
      }
      const syncVimUi = (st: VimStatus) => {
        syncBar();
        updateCaretLayer();
        drawOverlay();
        options.onVimStatus?.(st);
      };
      syncVimUi(getVimStatus());
      if (enabled && vimLoading === null) {
        vimLoading = import("./vim.ts")
          .then(({ VimController: VC }) => {
            if (destroyed) return;
            const ctrl = new VC(() => syncVimUi(ctrl.status()));
            vim = ctrl;
            if (vimWanted) ctrl.setEnabled(true, vimBuf);
          })
          .catch(() => {
            vimLoading = null;
          });
      }
    },
    vimStatus: getVimStatus,
    setCompletionProvider(provider) {
      completionProvider = provider;
    },
    setDocHint(text) {
      if (docHint === text) return;
      docHint = text;
      syncBar();
    },
    setHoverTip,
    insertSnippet(snippet, cursorBack = 0) {
      const s = input.selectionStart;
      const e = input.selectionEnd;
      if (s < e && cursorBack > 0 && cursorBack < snippet.length) {
        wrap(s, e, snippet.slice(0, -cursorBack), snippet.slice(-cursorBack));
      } else {
        insertAt(s, e, snippet, cursorBack);
        if (autoSuggest && cursorBack > 0) openAutocomplete(true);
      }
      focusInput();
    },
    replaceSlice(from, to, rawInsert, coalesceKey = "", nextCaret) {
      const insert = normNl(rawInsert);
      const s = input.selectionStart;
      const e = input.selectionEnd;
      const d = insert.length - (to - from);
      const map = (p: number) => (p >= to ? p + d : Math.min(p, from + insert.length));
      replaceRange(from, to, insert, nextCaret ?? map(s), nextCaret ?? map(e), coalesceKey, false);
    },
    offsetFromPoint,
    selectRange(from, to) {
      const a = selectInDocument(from, to);
      updateCursorVisuals();
      centerLine(findLineIndex(lineStarts, a));
    },
    jumpToLine(line, column = 1) {
      const ln = clamp(line - 1, 0, Math.max(0, lineStarts.length - 1));
      const off = lineStarts[ln] + clamp(column - 1, 0, cached[ln]?.text.length ?? 0);
      setSel(off);
      focusInput();
      updateCursorVisuals();
      centerLine(ln);
    },
    toggleComment: toggleLineComment,
    openAutocomplete,
    retryAutocomplete() {
      if (completion === undefined && (!acAuto || (isFocused() && autoSuggest)))
        openAutocomplete(acAuto);
    },
    closeAutocomplete,
    setAutoSuggest(on) {
      autoSuggest = on;
      if (!on) closeAutocomplete();
    },
    refreshTheme() {
      readThemeColors();
      drawOverlay(true);
    },
    flashEval(anim = "flash") {
      frame.classList.remove("ef-flash", "ef-sweep", "ef-pulse", "ef-bar");
      clearTimeout(flashTimer);
      if (anim === "off") return;
      void frame.offsetWidth;
      const cls = `ef-${anim}`;
      frame.classList.add(cls);
      flashTimer = setTimeout(() => frame.classList.remove(cls), 360);
    },
    setLineNumbers(show) {
      frame.classList.toggle("ed-no-gutter", !show);
      relayout();
    },
    setMinimap(show) {
      minimapEnabled = show;
      frame.classList.toggle("ed-has-minimap", show);
      if (show) {
        ensureMinimapLoaded();
        minimapCtrl?.markAllDirty();
      } else {
        dropMinimapBitmap();
      }
      relayout(show);
    },
    setWordWrap(on) {
      if (wordWrap === on) return;
      wordWrap = on;
      frame.classList.toggle("ed-wrap", on);
      if (touchNative) input.wrap = on ? "soft" : "off";
      if (on) scroller.scrollLeft = cachedScrollLeft = 0;
      relayout();
    },
    undo: doUndo,
    redo: doRedo,
    destroy() {
      destroyed = true;
      closeAutocomplete();
      endStageDrag();
      cancelAnimationFrame(navSyncRaf);
      document.removeEventListener("selectionchange", onSelChange);
      clearTimeout(caretBlinkTimer);
      clearTimeout(flashTimer);
      clearTimeout(hoverTimer);
      ro?.disconnect();
      dropMinimapBitmap();
    },
  };
}
