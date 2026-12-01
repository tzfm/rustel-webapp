// Score tokenizer and bracket matcher with zero runtime dependencies.
//
// Scores are JavaScript with double-quoted and backtick strings parsed as
// mini-notation. Token classes match terminal Studio: comment, string, number,
// punctuation, keyword, function, name, structure.

const KEYWORDS = new Set(
  (
    "async await break case catch class const continue default delete do else export extends " +
    "false finally for from function if import in instanceof let new null of return static " +
    "switch this throw true try typeof undefined var void while yield"
  ).split(" "),
);

const PUNCTUATION = ".()[]{}<>*!@/";
const STRUCTURE = "[]<>(){},|*/!?:@%";

const WORD = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
const STEP = /[\p{L}0-9~\-#.^_]+/uy;
const STEP_NUMBER = /^-?(\d+(\.\d*)?|\.\d+)$/;
const STEP_MARK = /^[~\-._]+$/;
const CALL = /\s*\(/y;

const isSpace = (c: number): boolean => c === 32 || c === 9 || (c >= 10 && c <= 13);
const isDig = (c: number): boolean => c >= 48 && c <= 57;
const isAlpha = (c: number): boolean => {
  const low = c | 32;
  return low >= 97 && low <= 122;
};
const isWordStart = (c: number): boolean => isAlpha(c) || c === 95 || c === 36;
const isWordCont = (c: number): boolean => isWordStart(c) || isDig(c);
const isHex = (c: number): boolean => isDig(c) || ((c | 32) >= 97 && (c | 32) <= 102);

function scanNumber(s: string, p0: number): number {
  let p = p0 + 1;
  if (s.charCodeAt(p0) === 48 && (s.charCodeAt(p) | 32) === 120 && isHex(s.charCodeAt(p + 1))) {
    p += 2;
    while (isHex(s.charCodeAt(p))) p += 1;
    return p;
  }
  while (isDig(s.charCodeAt(p))) p += 1;
  if (s.charCodeAt(p) === 46 && isDig(s.charCodeAt(p + 1))) {
    p += 2;
    while (isDig(s.charCodeAt(p))) p += 1;
  }
  if ((s.charCodeAt(p) | 32) === 101) {
    let q = p + 1;
    const sg = s.charCodeAt(q);
    if (sg === 43 || sg === 45) q += 1;
    if (isDig(s.charCodeAt(q))) {
      p = q + 1;
      while (isDig(s.charCodeAt(p))) p += 1;
    }
  }
  return p;
}

export type TokenKind =
  | "comment"
  | "string"
  | "number"
  | "punctuation"
  | "keyword"
  | "function"
  | "name"
  | "structure";

export interface TokenState {
  quote: "" | '"' | "'" | "`";
  block: boolean;
  /** True when inside a double-quoted/backtick string proven not to be mini-notation. */
  plainQuote?: boolean;
}

export interface LineToken {
  from: number;
  to: number;
  kind: TokenKind | null;
}

export class StringStream {
  readonly string: string;
  pos = 0;
  start = 0;

  constructor(line: string) {
    this.string = line;
  }

  eol(): boolean {
    return this.pos >= this.string.length;
  }

  current(): string {
    return this.string.slice(this.start, this.pos);
  }
}

function take(stream: StringStream, pattern: RegExp): string {
  pattern.lastIndex = stream.pos;
  const found = pattern.exec(stream.string);
  if (found === null) return "";
  stream.pos = pattern.lastIndex;
  return found[0];
}

function blockComment(stream: StringStream, state: TokenState): TokenKind {
  const close = stream.string.indexOf("*/", stream.pos);
  if (close >= 0) {
    stream.pos = close + 2;
    state.block = false;
  } else {
    stream.pos = stream.string.length;
  }
  return "comment";
}

function plainString(stream: StringStream, state: TokenState): TokenKind {
  const s = stream.string;
  const q = state.quote.charCodeAt(0);
  let p = stream.pos;
  while (p < s.length) {
    const c = s.charCodeAt(p++);
    if (c === 92) p += 1;
    else if (c === q) {
      state.quote = "";
      state.plainQuote = false;
      break;
    }
  }
  stream.pos = p < s.length ? p : s.length;
  return "string";
}

function mini(stream: StringStream, state: TokenState): TokenKind | null {
  const s = stream.string;
  const p0 = stream.pos;
  const c0 = s.charCodeAt(p0);
  if (c0 === 92) {
    stream.pos = p0 + 2 <= s.length ? p0 + 2 : s.length;
    return "string";
  }
  const ch = s[p0];
  if (ch === state.quote) {
    stream.pos = p0 + 1;
    state.quote = "";
    return "string";
  }
  if (STRUCTURE.includes(ch)) {
    stream.pos = p0 + 1;
    return "structure";
  }
  let p = p0;
  let mask = 0;
  for (let c = c0; ; c = s.charCodeAt(++p)) {
    if (isDig(c)) mask |= 3;
    else if (isAlpha(c) || c === 35 || c === 94) mask |= 9;
    else if (c === 45) {
      if (p !== p0) mask |= 8;
    } else if (c === 46) mask |= mask & 4 ? 8 : 4;
    else if (c === 126 || c === 95) mask |= 8;
    else {
      if (c >= 128) {
        const word = take(stream, STEP);
        if (word !== "") {
          return STEP_MARK.test(word) ? "structure" : STEP_NUMBER.test(word) ? "number" : "name";
        }
        p = p0;
      }
      break;
    }
  }
  if (p > p0) {
    stream.pos = p;
    return !(mask & 1) ? "structure" : !(mask & 8) && mask & 2 ? "number" : "name";
  }
  stream.pos = p0 + 1;
  return "string";
}

function code(
  stream: StringStream,
  state: TokenState,
  lineStart: number,
  plainStringStarts: ReadonlySet<number> | null,
): TokenKind | null {
  const s = stream.string;
  const p0 = stream.pos;
  const c0 = s.charCodeAt(p0);
  if (c0 === 47) {
    const c1 = s.charCodeAt(p0 + 1);
    if (c1 === 47) {
      stream.pos = s.length;
      return "comment";
    }
    if (c1 === 42) {
      stream.pos = p0 + 2;
      state.block = true;
      return blockComment(stream, state);
    }
  }
  if (c0 === 39 || c0 === 34 || c0 === 96) {
    stream.pos = p0 + 1;
    state.quote = s[p0] as "'" | '"' | "`";
    state.plainQuote = c0 === 39 || (plainStringStarts?.has(lineStart + p0) ?? false);
    return "string";
  }
  if (isDig(c0)) {
    stream.pos = scanNumber(s, p0);
    return "number";
  }
  let p = p0;
  if (isWordStart(c0)) {
    p += 1;
    while (isWordCont(s.charCodeAt(p))) p += 1;
    if (s.charCodeAt(p) >= 128) p = p0;
  }
  if (p === p0 && (c0 >= 128 || isWordStart(c0))) {
    take(stream, WORD);
    p = stream.pos;
  }
  if (p > p0) {
    stream.pos = p;
    if (p - p0 === 1 && c0 === 36) return "punctuation";
    if (s.charCodeAt(p0 - 1) !== 46 && KEYWORDS.has(s.slice(p0, p))) return "keyword";
    let q = p;
    while (isSpace(s.charCodeAt(q))) q += 1;
    if (s.charCodeAt(q) >= 128) {
      CALL.lastIndex = p;
      return CALL.test(s) ? "function" : null;
    }
    return s.charCodeAt(q) === 40 ? "function" : null;
  }
  stream.pos = p0 + 1;
  return PUNCTUATION.includes(s[p0]) ? "punctuation" : null;
}

function nextToken(
  stream: StringStream,
  state: TokenState,
  lineStart: number,
  plainStringStarts: ReadonlySet<number> | null,
): TokenKind | null {
  if (stream.pos === 0 && state.quote !== "`") {
    state.quote = "";
    state.plainQuote = false;
  }
  if (state.block) return blockComment(stream, state);
  if (state.quote !== "" && (state.quote === "'" || state.plainQuote === true)) {
    return plainString(stream, state);
  }
  const s = stream.string;
  const p0 = stream.pos;
  if (isSpace(s.charCodeAt(p0))) {
    let p = p0 + 1;
    while (isSpace(s.charCodeAt(p))) p += 1;
    stream.pos = p;
    return null;
  }
  return state.quote === ""
    ? code(stream, state, lineStart, plainStringStarts)
    : mini(stream, state);
}

export const scoreParser = {
  name: "score",
  startState: (): TokenState => ({ quote: "", block: false, plainQuote: false }),
  copyState: (state: TokenState): TokenState => ({ ...state }),
  token(stream: StringStream, state: TokenState): TokenKind | null {
    return nextToken(stream, state, 0, null);
  },
};

export function statesEqual(a: TokenState, b: TokenState): boolean {
  return (
    a.quote === b.quote && a.block === b.block && Boolean(a.plainQuote) === Boolean(b.plainQuote)
  );
}

export function tokenizeLine(
  line: string,
  initial: TokenState,
  lineStart = 0,
  plainStringStarts: ReadonlySet<number> | null = null,
): { tokens: LineToken[]; endState: TokenState } {
  const state = scoreParser.copyState(initial);
  const stream = new StringStream(line);
  const tokens: LineToken[] = [];
  if (line.length === 0 && state.quote !== "`") {
    state.quote = "";
    state.plainQuote = false;
  }
  while (!stream.eol()) {
    stream.start = stream.pos;
    const kind = nextToken(stream, state, lineStart, plainStringStarts);
    const last = tokens.at(-1);
    if (last !== undefined && last.kind === kind) {
      last.to = stream.pos;
    } else {
      tokens.push({ from: stream.start, to: stream.pos, kind });
    }
  }
  return { tokens, endState: state };
}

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
  let i = 0;
  let miniCursor = 0;
  while (i < n) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const open = i;
      const quote = ch;
      i += 1;
      while (i < n) {
        const c = text[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (c === "\n" && quote !== "`") break;
        i += 1;
      }
      if (quote !== "'") {
        const close = i;
        while (miniCursor < miniRanges.length && miniRanges[miniCursor][1] <= open) {
          miniCursor += 1;
        }
        const hasMini =
          miniCursor < miniRanges.length &&
          miniRanges[miniCursor][0] > open &&
          miniRanges[miniCursor][1] <= close;
        if (!hasMini) plain.add(open);
      }
      continue;
    }
    i += 1;
  }
  return plain;
}
