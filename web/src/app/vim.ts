// Explicit Vim modal state machine for the score editor.
// Supports Normal, Insert, Visual, Visual-Line, Command (:), and Search (/) modes,
// numeric counts, operators (d, c, y, >, <), text objects (iw, aw, i", a", i', i(, i[, i{, i<),
// bracket jump (%), undo/redo, repeat (.), and studio ex commands.

export type VimMode = "normal" | "insert" | "visual" | "visual-line" | "command" | "search";

export interface VimStatus {
  enabled: boolean;
  mode: VimMode;
  pending: string;
  commandLine: string;
  message: string;
}

export interface VimBuffer {
  text(): string;
  caret(): number;
  selection(): [number, number];
  setSelection(start: number, end: number): void;
  replace(from: number, to: number, insert: string, nextCaret: number): void;
  indentAfter(text: string, start: number, end: number): string;
  matchBracket(offset: number): { a: number; b: number; matched: boolean } | null;
  /** Comments the selected lines, or uncomments them when all are comments. */
  toggleComment(): void;
  undo(): void;
  redo(): void;
  onPlay(): void;
  onStop(): void;
  onCommand(cmd: string): string | null | undefined;
}

interface NormalState {
  mode: "normal";
  count: string;
  op:
    | ""
    | "d"
    | "c"
    | "y"
    | ">"
    | "<"
    | "g"
    | "gc"
    | "r"
    | "f"
    | "F"
    | "t"
    | "T"
    | "i_obj"
    | "a_obj";
  opCount: string;
  objOp: "" | "d" | "c" | "y";
}

interface InsertState {
  mode: "insert";
}

interface VisualState {
  mode: "visual" | "visual-line";
  anchor: number;
  head: number;
  pendingObj: "" | "i" | "a" | "g";
}

interface CommandState {
  mode: "command";
  buffer: string;
}

interface SearchState {
  mode: "search";
  direction: 1 | -1;
  buffer: string;
}

type State = NormalState | InsertState | VisualState | CommandState | SearchState;

interface Repeatable {
  run: (buf: VimBuffer, count: number) => void;
}

const MAX_COUNT_DIGITS = 6;
const MAX_COUNT = 1_000_000;
const MAX_REPEAT_LEN = 1024 * 1024;

function normalState(): NormalState {
  return { mode: "normal", count: "", op: "", opCount: "", objOp: "" };
}

function lineBounds(text: string, offset: number): { start: number; end: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const prevNl = text.lastIndexOf("\n", Math.max(0, clamped - 1));
  const start = clamped === 0 ? 0 : prevNl < 0 ? 0 : prevNl + 1;
  const nextNl = text.indexOf("\n", clamped);
  const end = nextNl < 0 ? text.length : nextNl;
  return { start, end };
}

export function hasPairAt(text: string, idx: number): boolean {
  return (
    (text.charCodeAt(idx) & 0xfc00) === 0xd800 && (text.charCodeAt(idx + 1) & 0xfc00) === 0xdc00
  );
}

function stepChar(text: string, pos: number, dir: 1 | -1, bound: number, count = 1): number {
  let p = pos;
  for (let i = 0; i < count; i += 1) {
    if (dir > 0) {
      if (p >= bound) return bound;
      p = Math.min(bound, p + (hasPairAt(text, p) ? 2 : 1));
    } else {
      if (p <= bound) return bound;
      p = Math.max(bound, p - (hasPairAt(text, p - 2) ? 2 : 1));
    }
  }
  return p;
}

function firstNonBlank(text: string, start: number, end: number): number {
  let at = start;
  while (at < end && (text[at] === " " || text[at] === "\t")) at += 1;
  return at;
}

function lineCol(text: string, offset: number): { line: number; col: number } {
  let line = 0;
  let lastNl = -1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === "\n") {
      line += 1;
      lastNl = i;
    }
  }
  return { line, col: offset - (lastNl + 1) };
}

function offsetOfLineCol(text: string, targetLine: number, targetCol: number): number {
  let line = 0;
  let start = 0;
  while (line < targetLine && start < text.length) {
    const nl = text.indexOf("\n", start);
    if (nl < 0) break;
    start = nl + 1;
    line += 1;
  }
  const nl = text.indexOf("\n", start);
  const end = nl < 0 ? text.length : nl;
  const maxCol = Math.max(0, end - start);
  return start + Math.min(Math.max(0, targetCol), maxCol);
}

function isWordChar(ch: string): boolean {
  return /[\p{L}\p{N}_]/u.test(ch);
}

function charClass(ch: string): number {
  if (/\s/.test(ch)) return 0;
  if (isWordChar(ch)) return 1;
  return 2;
}

function nextWord(text: string, offset: number, big: boolean, forOperator = false): number {
  let i = offset;
  const n = text.length;
  if (i >= n) return forOperator ? n : Math.max(0, n - 1);
  if (big) {
    while (i < n && !/\s/.test(text[i])) i += 1;
  } else {
    const c = charClass(text[i]);
    if (c !== 0) {
      while (i < n && charClass(text[i]) === c) i += 1;
    }
  }
  while (i < n && /\s/.test(text[i])) i += 1;
  return forOperator ? i : Math.min(i, Math.max(0, n - 1));
}

function prevWord(text: string, offset: number, big: boolean): number {
  let i = Math.max(0, offset - 1);
  while (i > 0 && /\s/.test(text[i])) i -= 1;
  if (big) {
    while (i > 0 && !/\s/.test(text[i - 1])) i -= 1;
  } else {
    const c = charClass(text[i]);
    while (i > 0 && charClass(text[i - 1]) === c) i -= 1;
  }
  return i;
}

function endWord(text: string, offset: number, big: boolean): number {
  const n = text.length;
  if (n === 0) return 0;
  let i = Math.min(n - 1, offset + 1);
  while (i < n && /\s/.test(text[i])) i += 1;
  if (i >= n) return Math.max(0, n - 1);
  if (big) {
    while (i + 1 < n && !/\s/.test(text[i + 1])) i += 1;
  } else {
    const c = charClass(text[i]);
    while (i + 1 < n && charClass(text[i + 1]) === c) i += 1;
  }
  return i;
}

function textObjectRange(
  text: string,
  offset: number,
  key: string,
  around: boolean,
): [number, number] | null {
  if (key === "w" || key === "W") {
    if (text.length === 0) return null;
    const i = Math.min(offset, text.length - 1);
    const big = key === "W";
    const match = (ch: string) => (big ? !/\s/.test(ch) : isWordChar(ch));
    if (!match(text[i])) return null;
    let from = i;
    let to = i + 1;
    while (from > 0 && match(text[from - 1])) from -= 1;
    while (to < text.length && match(text[to])) to += 1;
    if (around) {
      if (to < text.length && (text[to] === " " || text[to] === "\t")) {
        while (to < text.length && (text[to] === " " || text[to] === "\t")) to += 1;
      } else {
        while (from > 0 && (text[from - 1] === " " || text[from - 1] === "\t")) from -= 1;
      }
    }
    return [from, to];
  }
  if (key === '"' || key === "'" || key === "`") {
    const { start, end } = lineBounds(text, offset);
    const line = text.slice(start, end);
    const rel = offset - start;
    const quotes: number[] = [];
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (line[i] === key) quotes.push(i);
    }
    for (let q = 0; q + 1 < quotes.length; q += 2) {
      const a = quotes[q];
      const b = quotes[q + 1];
      if (rel <= b) {
        return around ? [start + a, start + b + 1] : [start + a + 1, start + b];
      }
    }
    return null;
  }
  const pairs: Record<string, [string, string]> = {
    "(": ["(", ")"],
    ")": ["(", ")"],
    b: ["(", ")"],
    "[": ["[", "]"],
    "]": ["[", "]"],
    "{": ["{", "}"],
    "}": ["{", "}"],
    B: ["{", "}"],
    "<": ["<", ">"],
    ">": ["<", ">"],
  };
  const pair = pairs[key];
  if (pair === undefined) return null;
  const [open, close] = pair;
  let depth = 0;
  let left = -1;
  for (let i = Math.min(offset, text.length - 1); i >= 0; i -= 1) {
    if (text[i] === close && i !== offset) depth += 1;
    else if (text[i] === open) {
      if (depth === 0) {
        left = i;
        break;
      }
      depth -= 1;
    }
  }
  if (left < 0) return null;
  depth = 0;
  let right = -1;
  for (let i = left + 1; i < text.length; i += 1) {
    if (text[i] === open) depth += 1;
    else if (text[i] === close) {
      if (depth === 0) {
        right = i;
        break;
      }
      depth -= 1;
    }
  }
  if (right < 0) return null;
  return around ? [left, right + 1] : [left + 1, right];
}

function indentLines(buf: VimBuffer, from: number, to: number, outdent: boolean): void {
  const text = buf.text();
  const start = lineBounds(text, from).start;
  const end = lineBounds(text, Math.max(from, to - 1)).end;
  const block = text.slice(start, end);
  const next = block
    .split("\n")
    .map((line) => {
      if (!outdent) return line.length > 0 ? `  ${line}` : line;
      if (line.startsWith("  ")) return line.slice(2);
      if (line.startsWith("\t") || line.startsWith(" ")) return line.slice(1);
      return line;
    })
    .join("\n");
  buf.replace(start, end, next, firstNonBlank(next, 0, next.length) + start);
}

export class VimController {
  private enabled = false;
  private state: State = normalState();
  private register = "";
  private registerLinewise = false;
  private lastFind: { kind: "f" | "F" | "t" | "T"; ch: string } | null = null;
  private lastSearch = "";
  private lastSearchDir: 1 | -1 = 1;
  private lastEdit: Repeatable | null = null;
  private message = "";
  private desiredCol: number | null = null;
  private readonly onChange: () => void;

  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  mode(): VimMode {
    return this.enabled ? this.state.mode : "insert";
  }

  setEnabled(next: boolean, buf: VimBuffer): void {
    this.enabled = next;
    this.state = next ? normalState() : { mode: "insert" };
    this.message = next ? "VIM NORMAL" : "";
    this.desiredCol = null;
    if (next) {
      const pos = this.clampNormal(buf.text(), buf.caret());
      buf.setSelection(pos, pos);
    }
    this.onChange();
  }

  reset(buf: VimBuffer): void {
    if (!this.enabled) return;
    this.state = normalState();
    this.message = "";
    this.desiredCol = null;
    const pos = this.clampNormal(buf.text(), buf.caret());
    const [a, b] = buf.selection();
    if (a !== pos || b !== pos) buf.setSelection(pos, pos);
    this.onChange();
  }

  status(): VimStatus {
    let pending = "";
    let commandLine = "";
    if (this.state.mode === "normal") {
      pending = `${this.state.count}${this.state.opCount}${this.state.objOp}${this.state.op}`;
    } else if (this.state.mode === "command") {
      commandLine = `:${this.state.buffer}`;
    } else if (this.state.mode === "search") {
      commandLine = `${this.state.direction === 1 ? "/" : "?"}${this.state.buffer}`;
    }
    return {
      enabled: this.enabled,
      mode: this.mode(),
      pending,
      commandLine,
      message: this.message,
    };
  }

  /** Returns true when Vim consumed the key event. */
  handleKeyDown(event: KeyboardEvent, buf: VimBuffer): boolean {
    if (!this.enabled || event.isComposing || event.keyCode === 229) return false;
    // Play/stop and OS/Meta/Alt shortcuts always pass through to the editor.
    if (event.metaKey || event.altKey) return false;
    if (event.ctrlKey && (event.key === "Enter" || event.key === ".")) return false;

    if (event.key === "Escape" || (event.ctrlKey && event.key === "[")) {
      event.preventDefault();
      if (this.state.mode === "insert") {
        const text = buf.text();
        const caret = buf.caret();
        const { start } = lineBounds(text, caret);
        const pos = this.clampNormal(text, stepChar(text, caret, -1, start));
        this.desiredCol = null;
        buf.setSelection(pos, pos);
      } else if (this.state.mode === "visual" || this.state.mode === "visual-line") {
        const pos = this.clampNormal(buf.text(), this.state.head);
        buf.setSelection(pos, pos);
      }
      this.message = "";
      this.state = normalState();
      this.onChange();
      return true;
    }

    if (this.state.mode === "insert") return false;

    if (this.state.mode === "command" || this.state.mode === "search") {
      if (event.ctrlKey) return false;
      event.preventDefault();
      if (this.state.mode === "command") this.handleCommandKey(event, buf);
      else this.handleSearchKey(event, buf);
      this.onChange();
      return true;
    }

    if (event.key === "Shift" || event.key === "Control" || event.key === "CapsLock") {
      return false;
    }
    if (
      event.ctrlKey &&
      !(
        this.state.mode === "normal" &&
        (event.key === "r" || event.key === "d" || event.key === "u")
      )
    ) {
      return false;
    }

    event.preventDefault();
    this.message = "";
    if (this.state.mode === "visual" || this.state.mode === "visual-line") {
      this.handleVisualKey(event, buf);
    } else {
      this.handleNormalKey(event, buf);
    }
    this.onChange();
    return true;
  }

  private clampNormal(text: string, offset: number): number {
    let pos = Math.max(0, Math.min(offset, text.length));
    const { start, end } = lineBounds(text, pos);
    if (end > start && pos === end) pos = stepChar(text, end, -1, start);
    if (pos > start && hasPairAt(text, pos - 1)) pos -= 1;
    return pos;
  }

  private handleCommandKey(event: KeyboardEvent, buf: VimBuffer): void {
    const st = this.state as CommandState;
    if (event.key === "Backspace") {
      if (st.buffer.length === 0) {
        this.state = normalState();
      } else {
        st.buffer = st.buffer.slice(0, -1);
      }
      return;
    }
    if (event.key === "Enter") {
      const cmd = st.buffer.trim();
      this.state = normalState();
      this.runExCommand(cmd, buf);
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey) {
      st.buffer += event.key;
    }
  }

  private runExCommand(cmd: string, buf: VimBuffer): void {
    if (cmd === "") return;
    if (/^\d+$/.test(cmd)) {
      const line = Math.max(0, Number(cmd) - 1);
      const pos = offsetOfLineCol(buf.text(), line, 0);
      buf.setSelection(pos, pos);
      return;
    }
    if (cmd === "w" || cmd === "play" || cmd === "eval" || cmd === "run") {
      buf.onPlay();
      this.message = "evaluated";
      return;
    }
    if (cmd === "stop" || cmd === "hush" || cmd === "q") {
      buf.onStop();
      this.message = "stopped";
      return;
    }
    if (cmd === "clear") {
      buf.replace(0, buf.text().length, "", 0);
      this.message = "cleared";
      return;
    }
    if (cmd === "vim" || cmd === "novim") {
      this.setEnabled(false, buf);
      return;
    }
    const reply = buf.onCommand(cmd);
    this.message = reply ?? `unknown command :${cmd}`;
  }

  private handleSearchKey(event: KeyboardEvent, buf: VimBuffer): void {
    const st = this.state as SearchState;
    if (event.key === "Backspace") {
      if (st.buffer.length === 0) {
        this.state = normalState();
      } else {
        st.buffer = st.buffer.slice(0, -1);
      }
      return;
    }
    if (event.key === "Enter") {
      if (st.buffer !== "") {
        this.lastSearch = st.buffer;
        this.lastSearchDir = st.direction;
        this.jumpSearch(buf, st.direction);
      }
      this.state = normalState();
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey) {
      st.buffer += event.key;
    }
  }

  private jumpSearch(buf: VimBuffer, dir: 1 | -1): void {
    if (this.lastSearch === "") return;
    const text = buf.text();
    const cur = buf.caret();
    let idx = -1;
    if (dir === 1) {
      idx = text.indexOf(this.lastSearch, cur + 1);
      if (idx < 0) idx = text.indexOf(this.lastSearch, 0);
    } else {
      idx = cur > 0 ? text.lastIndexOf(this.lastSearch, cur - 1) : -1;
      if (idx < 0) idx = text.lastIndexOf(this.lastSearch);
    }
    if (idx >= 0) {
      buf.setSelection(idx, idx);
    } else {
      this.message = `pattern not found: ${this.lastSearch}`;
    }
  }

  private computeMotion(
    buf: VimBuffer,
    text: string,
    caret: number,
    key: string,
    count: number,
    forOperator: boolean,
    hasCount = false,
  ): { to: number; inclusive: boolean; linewise: boolean } | null {
    if (key === "h" || key === "ArrowLeft") {
      this.desiredCol = null;
      const { start } = lineBounds(text, caret);
      return { to: stepChar(text, caret, -1, start, count), inclusive: false, linewise: false };
    }
    if (key === "l" || key === "ArrowRight") {
      this.desiredCol = null;
      const { start, end } = lineBounds(text, caret);
      const limit = forOperator ? end : stepChar(text, end, -1, start);
      return { to: stepChar(text, caret, 1, limit, count), inclusive: false, linewise: false };
    }
    if (key === "j" || key === "ArrowDown" || key === "k" || key === "ArrowUp") {
      const { line, col } = lineCol(text, caret);
      if (this.desiredCol === null) this.desiredCol = col;
      const delta = key === "j" || key === "ArrowDown" ? count : -count;
      const target = Math.max(0, line + delta);
      const raw = offsetOfLineCol(text, target, this.desiredCol);
      const pos = forOperator ? raw : this.clampNormal(text, raw);
      return { to: pos, inclusive: false, linewise: true };
    }
    if (key === "0" || key === "Home") {
      this.desiredCol = null;
      return { to: lineBounds(text, caret).start, inclusive: false, linewise: false };
    }
    if (key === "^") {
      this.desiredCol = null;
      const { start, end } = lineBounds(text, caret);
      return { to: firstNonBlank(text, start, end), inclusive: false, linewise: false };
    }
    if (key === "$" || key === "End") {
      this.desiredCol = null;
      const { start, end } = lineBounds(text, caret);
      return {
        to: forOperator ? end : stepChar(text, end, -1, start),
        inclusive: !forOperator,
        linewise: false,
      };
    }
    if (key === "w" || key === "W") {
      this.desiredCol = null;
      let at = caret;
      for (let i = 0; i < count; i += 1) {
        const next = nextWord(text, at, key === "W", forOperator);
        if (next === at) break;
        at = next;
      }
      return { to: at, inclusive: false, linewise: false };
    }
    if (key === "b" || key === "B") {
      this.desiredCol = null;
      let at = caret;
      for (let i = 0; i < count; i += 1) {
        const next = prevWord(text, at, key === "B");
        if (next === at) break;
        at = next;
      }
      return { to: at, inclusive: false, linewise: false };
    }
    if (key === "e" || key === "E") {
      this.desiredCol = null;
      let at = caret;
      for (let i = 0; i < count; i += 1) {
        const next = endWord(text, at, key === "E");
        if (next === at) break;
        at = next;
      }
      return { to: at, inclusive: true, linewise: false };
    }
    if (key === "G") {
      this.desiredCol = null;
      if (hasCount) {
        return { to: offsetOfLineCol(text, count - 1, 0), inclusive: false, linewise: true };
      }
      const lines = text.split("\n").length;
      return { to: offsetOfLineCol(text, lines - 1, 0), inclusive: false, linewise: true };
    }
    if (key === "%") {
      this.desiredCol = null;
      const match = buf.matchBracket(caret);
      if (match?.matched && (match.a === caret || match.b === caret)) {
        const dest = match.a === caret ? match.b : match.a;
        return { to: dest, inclusive: true, linewise: false };
      }
      return null;
    }
    if (key === "{" || key === "}") {
      this.desiredCol = null;
      const lines = text.split("\n");
      const lastLine = Math.max(0, lines.length - 1);
      let { line } = lineCol(text, caret);
      const step = key === "}" ? 1 : -1;
      for (let i = 0; i < count; i += 1) {
        const prev = line;
        line = Math.max(0, Math.min(lastLine, line + step));
        while (line > 0 && line < lastLine && lines[line].trim() !== "") {
          line += step;
        }
        if (line === prev) break;
      }
      return { to: offsetOfLineCol(text, line, 0), inclusive: false, linewise: true };
    }
    if (key === ";" || key === ",") {
      if (this.lastFind === null) return null;
      const flip: Record<"f" | "F" | "t" | "T", "f" | "F" | "t" | "T"> = {
        f: "F",
        F: "f",
        t: "T",
        T: "t",
      };
      const kind = key === ";" ? this.lastFind.kind : flip[this.lastFind.kind];
      const pos = this.findCharOnLine(text, caret, kind, this.lastFind.ch, count);
      return pos === null
        ? null
        : { to: pos, inclusive: kind === "f" || kind === "t", linewise: false };
    }
    return null;
  }

  private findCharOnLine(
    text: string,
    caret: number,
    kind: "f" | "F" | "t" | "T",
    ch: string,
    count: number,
  ): number | null {
    const { start, end } = lineBounds(text, caret);
    const forward = kind === "f" || kind === "t";
    let pos = caret;
    for (let k = 0; k < count; k += 1) {
      let found = -1;
      if (forward) {
        for (let i = pos + 1; i < end; i += 1) {
          if (text[i] === ch) {
            found = i;
            break;
          }
        }
      } else {
        for (let i = pos - 1; i >= start; i -= 1) {
          if (text[i] === ch) {
            found = i;
            break;
          }
        }
      }
      if (found < 0) return null;
      pos = found;
    }
    if (kind === "t") return Math.max(start, pos - 1);
    if (kind === "T") return Math.min(end - 1, pos + 1);
    return pos;
  }

  private applyOperator(
    op: "d" | "c" | "y" | ">" | "<" | "gc",
    buf: VimBuffer,
    from: number,
    to: number,
    linewise: boolean,
  ): void {
    const text = buf.text();
    let start = Math.min(from, to);
    let end = Math.max(from, to);
    let regStart = start;
    if (linewise) {
      start = lineBounds(text, start).start;
      const last = lineBounds(text, Math.max(start, end)).end;
      end = last < text.length ? last + 1 : last;
      regStart = start;
      if (end === text.length && start > 0 && text[start - 1] === "\n" && op === "d") {
        start -= 1;
      }
    }
    if (op === ">") {
      indentLines(buf, start, end, false);
      return;
    }
    if (op === "<") {
      indentLines(buf, start, end, true);
      return;
    }
    if (op === "gc") {
      buf.setSelection(start, end);
      buf.toggleComment();
      const pos = this.clampNormal(buf.text(), start);
      buf.setSelection(pos, pos);
      return;
    }
    const rawReg = text.slice(regStart, end);
    this.register = linewise && !rawReg.endsWith("\n") ? `${rawReg}\n` : rawReg;
    this.registerLinewise = linewise;
    if (op === "y") {
      const pos = this.clampNormal(text, start);
      buf.setSelection(pos, pos);
      return;
    }
    if (op === "c" && linewise) {
      end = lineBounds(text, Math.max(start, end - 1)).end;
    }
    buf.replace(
      start,
      end,
      "",
      op === "c" ? start : this.clampNormal(text.slice(0, start) + text.slice(end), start),
    );
    if (op === "c") {
      this.state = { mode: "insert" };
    }
  }

  private handleNormalKey(event: KeyboardEvent, buf: VimBuffer): void {
    const st = this.state as NormalState;
    const key = event.key;
    const text = buf.text();
    const caret = buf.caret();

    if (event.ctrlKey) {
      if (key === "r") {
        buf.redo();
        this.state = normalState();
        return;
      }
      if (key === "d" || key === "u") {
        const move = this.computeMotion(buf, text, caret, key === "d" ? "j" : "k", 10, false);
        if (move !== null) buf.setSelection(move.to, move.to);
        this.state = normalState();
        return;
      }
      return;
    }

    // Waiting for single character (r, f, F, t, T)
    if (st.op === "r") {
      if (Array.from(key).length === 1 && caret < text.length && text[caret] !== "\n") {
        const ch = key;
        const exec = (b: VimBuffer, n: number) => {
          const cur = b.caret();
          const t = b.text();
          const { end } = lineBounds(t, cur);
          let p = cur;
          let replaced = 0;
          while (replaced < n && p < end) {
            p = stepChar(t, p, 1, end);
            replaced += 1;
          }
          if (replaced > 0) {
            const ins = ch.repeat(replaced);
            b.replace(cur, p, ins, cur + ins.length - ch.length);
          }
        };
        const count = Math.min(MAX_COUNT, Number(st.count) || 1);
        exec(buf, count);
        this.lastEdit = { run: exec };
      }
      this.state = normalState();
      return;
    }

    if (st.op === "f" || st.op === "F" || st.op === "t" || st.op === "T") {
      if (key.length === 1) {
        const kind = st.op;
        const count = Math.min(MAX_COUNT, (Number(st.count) || 1) * (Number(st.opCount) || 1));
        this.lastFind = { kind, ch: key };
        const dest = this.findCharOnLine(text, caret, kind, key, count);
        if (dest !== null) {
          if (st.objOp !== "") {
            const from = Math.min(caret, dest);
            const to = Math.max(caret, dest) + (kind === "f" || kind === "t" ? 1 : 0);
            this.applyOperator(st.objOp, buf, from, to, false);
          } else {
            buf.setSelection(dest, dest);
          }
        }
      }
      this.state = normalState();
      return;
    }

    // Text object second char (iw, i", a(, etc.)
    if (st.op === "i_obj" || st.op === "a_obj") {
      const around = st.op === "a_obj";
      const op = st.objOp;
      this.state = normalState();
      if (op !== "" && key.length === 1) {
        const range = textObjectRange(text, caret, key, around);
        if (range !== null) {
          this.applyOperator(op, buf, range[0], range[1], false);
          if (op !== "y" && op !== "c") {
            this.lastEdit = {
              run: (b) => {
                const r = textObjectRange(b.text(), b.caret(), key, around);
                if (r !== null) this.applyOperator(op, b, r[0], r[1], false);
              },
            };
          }
        }
      }
      return;
    }

    // Prefix 'g'
    if (st.op === "g") {
      const objOp = st.objOp;
      this.state = normalState();
      // `gc` comments: `gcc` the line, `gc` with a motion the lines it covers.
      if (key === "c" && objOp === "") {
        this.state = { ...normalState(), count: st.count, op: "gc" };
        return;
      }
      if (key === "g") {
        const line = Math.max(0, (Number(st.opCount || st.count) || 1) - 1);
        const dest = offsetOfLineCol(text, line, 0);
        if (objOp !== "") {
          this.applyOperator(objOp, buf, caret, dest, true);
        } else {
          buf.setSelection(dest, dest);
        }
      }
      return;
    }

    // Numeric count prefix (0 starts line motion if active count is empty).
    const activeCount = st.op === "" ? st.count : st.opCount;
    if ((key >= "1" && key <= "9") || (key === "0" && activeCount !== "")) {
      if (activeCount.length < MAX_COUNT_DIGITS) {
        if (st.op === "") st.count += key;
        else st.opCount += key;
      }
      return;
    }

    const hasCount = st.count !== "" || st.opCount !== "";
    const totalCount = Math.min(MAX_COUNT, (Number(st.count) || 1) * (Number(st.opCount) || 1));

    // Operator-pending mode (d, c, y, >, <, gc)
    if (
      st.op === "d" ||
      st.op === "c" ||
      st.op === "y" ||
      st.op === ">" ||
      st.op === "<" ||
      st.op === "gc"
    ) {
      const op = st.op;
      if (key === op || (op === "gc" && key === "c")) {
        // Linewise dd / cc / yy / >> / << / gcc
        const exec = (b: VimBuffer, n: number) => {
          const t = b.text();
          const { line } = lineCol(t, b.caret());
          this.applyOperator(
            op,
            b,
            offsetOfLineCol(t, line, 0),
            offsetOfLineCol(t, line + n - 1, 0),
            true,
          );
        };
        this.state = normalState();
        exec(buf, totalCount);
        if (op !== "y" && op !== "c") this.lastEdit = { run: exec };
        return;
      }
      if ((key === "i" || key === "a") && (op === "d" || op === "c" || op === "y")) {
        st.objOp = op;
        st.op = key === "i" ? "i_obj" : "a_obj";
        return;
      }
      if (
        (key === "f" || key === "F" || key === "t" || key === "T" || key === "g") &&
        (op === "d" || op === "c" || op === "y")
      ) {
        st.objOp = op;
        st.op = key;
        return;
      }
      const motion = this.computeMotion(buf, text, caret, key, totalCount, true, hasCount);
      this.state = normalState();
      if (motion !== null) {
        const from = Math.min(caret, motion.to);
        const hi = Math.max(caret, motion.to);
        const to = motion.inclusive ? stepChar(text, hi, 1, text.length) : hi;
        this.applyOperator(op, buf, from, Math.min(to, text.length), motion.linewise);
      }
      return;
    }

    // Motions in clean Normal mode
    const motion = this.computeMotion(buf, text, caret, key, totalCount, false, hasCount);
    if (motion !== null) {
      buf.setSelection(motion.to, motion.to);
      this.state = normalState();
      return;
    }

    // Operators & mode transitions
    switch (key) {
      case "d":
      case "c":
      case "y":
      case ">":
      case "<":
      case "g":
      case "r":
      case "f":
      case "F":
      case "t":
      case "T":
        st.op = key;
        return;
      case "i":
        this.state = { mode: "insert" };
        return;
      case "I": {
        const { start, end } = lineBounds(text, caret);
        const pos = firstNonBlank(text, start, end);
        buf.setSelection(pos, pos);
        this.state = { mode: "insert" };
        return;
      }
      case "a": {
        const pos = stepChar(text, caret, 1, lineBounds(text, caret).end);
        buf.setSelection(pos, pos);
        this.state = { mode: "insert" };
        return;
      }
      case "A": {
        const { end } = lineBounds(text, caret);
        buf.setSelection(end, end);
        this.state = { mode: "insert" };
        return;
      }
      case "o":
      case "O": {
        const { start, end } = lineBounds(text, caret);
        const up = key === "O";
        const indent = up
          ? text.slice(start, firstNonBlank(text, start, end))
          : buf.indentAfter(text, start, end);
        const at = up ? start : end;
        buf.replace(
          at,
          at,
          up ? `${indent}\n` : `\n${indent}`,
          up ? start + indent.length : end + 1 + indent.length,
        );
        this.state = { mode: "insert" };
        return;
      }
      case "x":
      case "X": {
        const exec = (b: VimBuffer, n: number) => {
          const t = b.text();
          const c = b.caret();
          const { start, end } = lineBounds(t, c);
          if (key === "x") {
            const to = stepChar(t, c, 1, end, n);
            if (to > c) {
              this.register = t.slice(c, to);
              this.registerLinewise = false;
              b.replace(c, to, "", this.clampNormal(t.slice(0, c) + t.slice(to), c));
            }
          } else {
            const from = stepChar(t, c, -1, start, n);
            if (c > from) {
              this.register = t.slice(from, c);
              this.registerLinewise = false;
              b.replace(from, c, "", from);
            }
          }
        };
        exec(buf, totalCount);
        this.lastEdit = { run: exec };
        this.state = normalState();
        return;
      }
      case "s": {
        const to = stepChar(text, caret, 1, lineBounds(text, caret).end, totalCount);
        this.register = text.slice(caret, to);
        this.registerLinewise = false;
        buf.replace(caret, to, "", caret);
        this.state = { mode: "insert" };
        return;
      }
      case "S": {
        const { start, end } = lineBounds(text, caret);
        this.register = `${text.slice(start, end)}\n`;
        this.registerLinewise = true;
        buf.replace(start, end, "", start);
        this.state = { mode: "insert" };
        return;
      }
      case "D": {
        const { end } = lineBounds(text, caret);
        this.applyOperator("d", buf, caret, end, false);
        this.state = normalState();
        return;
      }
      case "C": {
        const { end } = lineBounds(text, caret);
        this.applyOperator("c", buf, caret, end, false);
        return;
      }
      case "Y": {
        const { start, end } = lineBounds(text, caret);
        this.register = `${text.slice(start, end)}\n`;
        this.registerLinewise = true;
        this.state = normalState();
        return;
      }
      case "p":
      case "P": {
        if (this.register === "") {
          this.state = normalState();
          return;
        }
        const rep = this.register;
        const lw = this.registerLinewise;
        const after = key === "p";
        const exec = (b: VimBuffer, n: number) => {
          const t = b.text();
          const c = b.caret();
          const copies = Math.min(n, Math.max(1, Math.floor(MAX_REPEAT_LEN / rep.length)));
          const content = rep.repeat(copies);
          if (lw) {
            const { start, end } = lineBounds(t, c);
            const clean = content.endsWith("\n") ? content.slice(0, -1) : content;
            if (after) {
              b.replace(end, end, `\n${clean}`, end + 1);
            } else {
              b.replace(start, start, `${clean}\n`, start);
            }
          } else {
            const { end } = lineBounds(t, c);
            const at = after ? stepChar(t, c, 1, end) : c;
            const nextCaret = at + stepChar(content, content.length, -1, 0);
            b.replace(at, at, content, nextCaret);
          }
        };
        exec(buf, totalCount);
        this.lastEdit = { run: exec };
        this.state = normalState();
        return;
      }
      case "J": {
        const { end } = lineBounds(text, caret);
        if (end < text.length) {
          buf.replace(end, firstNonBlank(text, end + 1, text.length), " ", end);
        }
        this.state = normalState();
        return;
      }
      case "~": {
        if (caret < text.length && text[caret] !== "\n") {
          const end = stepChar(text, caret, 1, text.length);
          const ch = text.slice(caret, end);
          const flipped = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
          const nextText = text.slice(0, caret) + flipped + text.slice(end);
          buf.replace(caret, end, flipped, this.clampNormal(nextText, caret + flipped.length));
        }
        this.state = normalState();
        return;
      }
      case "u":
        for (let i = 0; i < totalCount; i += 1) {
          const before = buf.text();
          buf.undo();
          if (buf.text() === before) break;
        }
        this.state = normalState();
        return;
      case ".":
        this.state = normalState();
        if (this.lastEdit !== null) this.lastEdit.run(buf, totalCount);
        return;
      case "v":
        this.state = { mode: "visual", anchor: caret, head: caret, pendingObj: "" };
        buf.setSelection(caret, stepChar(text, caret, 1, text.length));
        return;
      case "V": {
        const { start, end } = lineBounds(text, caret);
        this.state = { mode: "visual-line", anchor: start, head: caret, pendingObj: "" };
        buf.setSelection(start, Math.min(text.length, end + 1));
        return;
      }
      case ":":
        this.state = { mode: "command", buffer: "" };
        return;
      case "/":
      case "?":
        this.state = { mode: "search", direction: key === "/" ? 1 : -1, buffer: "" };
        return;
      case "n":
      case "N":
        this.jumpSearch(buf, key === "n" ? this.lastSearchDir : this.lastSearchDir === 1 ? -1 : 1);
        this.state = normalState();
        return;
      case "*": {
        const word = textObjectRange(text, caret, "w", false);
        if (word !== null) {
          this.lastSearch = text.slice(word[0], word[1]);
          this.lastSearchDir = 1;
          this.jumpSearch(buf, 1);
        }
        this.state = normalState();
        return;
      }
      default:
        this.state = normalState();
    }
  }

  private handleVisualKey(event: KeyboardEvent, buf: VimBuffer): void {
    const st = this.state as VisualState;
    const key = event.key;
    const text = buf.text();
    const [selStart, selEnd] = buf.selection();
    const head = st.head;

    if ((key === "v" && st.mode === "visual") || (key === "V" && st.mode === "visual-line")) {
      const pos = this.clampNormal(text, head);
      buf.setSelection(pos, pos);
      this.state = normalState();
      return;
    }

    if (st.pendingObj === "i" || st.pendingObj === "a") {
      const around = st.pendingObj === "a";
      st.pendingObj = "";
      const range = textObjectRange(text, head, key, around);
      if (range !== null) {
        st.anchor = range[0];
        st.head = range[1] > range[0] ? stepChar(text, range[1], -1, range[0]) : range[0];
        buf.setSelection(range[0], range[1]);
      }
      return;
    }
    if (st.pendingObj === "g") {
      st.pendingObj = "";
      if (key === "g") this.updateVisualSelection(st, buf, 0);
      return;
    }

    if (key === "i" || key === "a" || key === "g") {
      st.pendingObj = key;
      return;
    }

    if (key === "d" || key === "x" || key === "c" || key === "y" || key === ">" || key === "<") {
      const op = key === "x" ? "d" : key;
      const lw = st.mode === "visual-line";
      this.state = normalState();
      this.applyOperator(op, buf, lw ? st.anchor : selStart, lw ? st.head : selEnd, lw);
      return;
    }

    const motion = this.computeMotion(buf, text, head, key, 1, false);
    if (motion !== null) {
      this.updateVisualSelection(st, buf, motion.to);
    }
  }

  private updateVisualSelection(st: VisualState, buf: VimBuffer, dest: number): void {
    const text = buf.text();
    st.head = dest;
    const lo = Math.min(st.anchor, dest);
    const hi = Math.max(st.anchor, dest);
    if (st.mode === "visual-line") {
      const start = lineBounds(text, lo).start;
      const end = lineBounds(text, hi).end;
      buf.setSelection(start, Math.min(text.length, end + 1));
    } else {
      buf.setSelection(lo, stepChar(text, hi, 1, text.length));
    }
  }
}
