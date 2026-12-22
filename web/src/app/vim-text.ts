// The text rules of Vim: lines, characters, words and text objects. The rules
// match the Vim keys of the terminal Studio. Offsets are UTF-16 units, and a
// caret moves by grapheme cluster.

export type Range = [number, number];

/** Rows between tab stops, as the editor draws them. */
const TAB = 2;

const segmenter =
  typeof Intl === "object" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Whether a unit at `at` can join its neighbor in one cluster. */
const joins = (text: string, at: number): boolean => text.charCodeAt(at) >= 0x300;

const WIDE =
  /\p{Emoji_Presentation}|\ufe0f|[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u;
const BLANKS = /^\p{White_Space}+$/u;
const WORD = /[\p{Alphabetic}\p{N}_]/u;

/** 0 for blanks, 1 for word characters, 2 for the rest. */
function wordClass(cluster: string, big: boolean): number {
  if (BLANKS.test(cluster)) return 0;
  return big || WORD.test(cluster) ? 1 : 2;
}

/** One version of the score, with its lines. */
export class Doc {
  readonly text: string;
  private readonly starts: number[];

  constructor(text: string) {
    this.text = text;
    this.starts = [0];
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
      this.starts.push(at + 1);
    }
  }

  /** The offset one character after `at`. */
  next(at: number): number {
    const { text } = this;
    if (at >= text.length) return text.length;
    if (text[at] === "\n" || (!joins(text, at) && !joins(text, at + 1))) return at + 1;
    return this.cluster(at)[1];
  }

  /** The offset one character before `at`. */
  prev(at: number): number {
    const { text } = this;
    if (at <= 0) return 0;
    if (text[at - 1] === "\n" || (!joins(text, at - 1) && !(at > 1 && joins(text, at - 2)))) {
      return at - 1;
    }
    return this.cluster(at - 1)[0];
  }

  private cachedLine = -1;
  private cachedSegs: Intl.Segments | null = null;

  /** The character that holds the unit at `at`, which is no line break. */
  private cluster(at: number): Range {
    const { text } = this;
    const line = this.lineOf(at);
    const from = this.start(line);
    if (segmenter) {
      if (this.cachedLine !== line) {
        this.cachedLine = line;
        this.cachedSegs = segmenter.segment(text.slice(from, this.end(line)));
      }
      const hit = this.cachedSegs?.containing(at - from);
      if (hit) return [from + hit.index, from + hit.index + hit.segment.length];
    }
    const low =
      at > 0 &&
      (text.charCodeAt(at) & 0xfc00) === 0xdc00 &&
      (text.charCodeAt(at - 1) & 0xfc00) === 0xd800;
    const start = low ? at - 1 : at;
    return [start, start + ((text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1)];
  }

  /** Whether a caret can rest at `at`. */
  isBoundary(at: number): boolean {
    return at <= 0 || at >= this.text.length || this.next(this.prev(at)) === at;
  }

  get lineCount(): number {
    return this.starts.length;
  }

  lineOf(offset: number): number {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  start(line: number): number {
    return this.starts[line] ?? this.text.length;
  }

  /** The end of the line, before its line break. */
  end(line: number): number {
    return line + 1 < this.starts.length ? this.starts[line + 1] - 1 : this.text.length;
  }

  line(line: number): string {
    return this.text.slice(this.start(line), this.end(line));
  }

  /** The offset of the first text on the line, or its end. */
  indentEnd(line: number): number {
    let at = this.start(line);
    while (this.text[at] === " " || this.text[at] === "\t") at += 1;
    return at;
  }

  /** The last line of Vim. No Vim line follows a final line break. */
  get lastLine(): number {
    const last = this.starts.length - 1;
    return last > 0 && this.start(last) === this.text.length ? last - 1 : last;
  }

  lineBelow(line: number, count: number): number {
    return Math.min(line + count, Math.max(this.lastLine, line));
  }

  /** Whole lines, with the last line break. */
  lines(first: number, last: number): Range {
    if (first > this.lastLine) return [this.start(first), this.start(first)];
    return [this.start(first), this.start(Math.min(last, this.lastLine) + 1)];
  }

  /** The nearest offset where a Normal caret rests on a character. */
  clamp(at: number): number {
    const line = this.lineOf(at);
    const end = this.end(line);
    return at >= end && end > this.start(line) ? this.prev(end) : at;
  }

  /** The screen column of `at` on its line. */
  column(at: number): number {
    let column = 0;
    for (let i = this.start(this.lineOf(at)); i < at; i = this.next(i)) {
      column += this.width(i, column);
    }
    return column;
  }

  /** The offset on `line` nearest to screen column `target`. */
  atColumn(line: number, target: number): number {
    const end = this.end(line);
    if (target === Number.POSITIVE_INFINITY) return end;
    let column = 0;
    for (let at = this.start(line); at < end; at = this.next(at)) {
      const width = this.width(at, column);
      if (Math.max(0, target - column) * 2 < width) return at;
      column += width;
      if (target < column) return this.next(at);
    }
    return end;
  }

  private width(at: number, column: number): number {
    const { text } = this;
    if (text[at] === "\t") return TAB - (column % TAB);
    if (!joins(text, at) && !joins(text, at + 1)) return 1;
    return WIDE.test(text.slice(at, this.next(at))) ? 2 : 1;
  }

  isBlank(line: number): boolean {
    return this.indentEnd(line) === this.end(line);
  }

  isSpace(at: number): boolean {
    return at >= this.text.length || BLANKS.test(this.text.slice(at, this.next(at)));
  }
}

/** The text as the word motions walk it. A line break ends its line, and the
 * break after the last line ends the text. */
class WordWalk {
  private readonly doc: Doc;
  private readonly big: boolean;
  /** Where the last line ends. */
  private readonly end: number;
  private readonly lastLine: number;
  at: number;

  constructor(doc: Doc, head: number, big: boolean) {
    this.doc = doc;
    this.big = big;
    this.end = doc.text.length - (doc.text.endsWith("\n") ? 1 : 0);
    this.lastLine = this.end > 0 ? doc.text.lastIndexOf("\n", this.end - 1) + 1 : 0;
    this.at = Math.min(head, this.end);
  }

  private atLineEnd(): boolean {
    return this.at >= this.end || this.doc.text[this.at] === "\n";
  }

  private onEmptyLine(): boolean {
    return this.atLineEnd() && (this.at === 0 || this.doc.text[this.at - 1] === "\n");
  }

  private get class(): number {
    if (this.atLineEnd()) return 0;
    return wordClass(this.doc.text.slice(this.at, this.doc.next(this.at)), this.big);
  }

  /** One character on. Null at the end of the text, otherwise whether the
   * step left a line or reached its end. */
  private forward(): boolean | null {
    if (this.at >= this.end) return null;
    const left = this.atLineEnd();
    this.at = this.doc.next(this.at);
    return left || this.atLineEnd();
  }

  private back(): boolean {
    const moved = this.at > 0;
    this.at = this.doc.prev(this.at);
    return moved;
  }

  /** One character on inside `w`. False where the motion ends. */
  private step(eol: boolean): boolean {
    const crossed = this.forward();
    return crossed !== null && !(crossed && eol);
  }

  /** Past each character of a class. False at the end of the text. */
  private skip(kind: number): boolean {
    while (this.class === kind) if (this.forward() === null) return false;
    return true;
  }

  /** `w`, which stops on an empty line. With `eol`, the last word ends at the
   * end of its line, as it does for an operator. */
  next(count: number, eol: boolean): void {
    for (let i = 0; i < count; i += 1) {
      const stop = eol && i + 1 === count;
      const kind = this.class;
      const onLastLine = this.at >= this.lastLine;
      if (!this.step(stop || onLastLine)) return;
      if (kind !== 0) while (this.class === kind) if (!this.step(stop)) return;
      while (this.class === 0 && !this.onEmptyLine()) if (!this.step(stop)) return;
    }
  }

  /** `b`, which stops on an empty line. */
  previous(count: number): void {
    for (let i = 0; i < count; i += 1) {
      if (!this.back()) return;
      while (this.class === 0 && !this.onEmptyLine()) if (!this.back()) return;
      if (this.onEmptyLine()) continue;
      const kind = this.class;
      while (this.class === kind) if (!this.back()) return;
      this.forward();
    }
  }

  /** `e`. With `stop`, a first word that already ends here counts as reached,
   * as it does for `cw`. */
  last(count: number, stop: boolean): void {
    for (let i = 0; i < count; i += 1) {
      const kind = this.class;
      if (this.forward() === null) return;
      if (this.class === kind && kind !== 0) {
        if (!this.skip(kind)) return;
      } else if (!stop || i > 0 || kind === 0) {
        if (!this.skip(0) || !this.skip(this.class)) return;
      }
      this.back();
    }
  }
}

/** Where a word motion ends. `cw` is `e` that counts a word end as reached. */
export function wordTarget(
  doc: Doc,
  head: number,
  motion: string,
  count: number,
  operator: boolean,
): number {
  const small = motion.toLowerCase();
  const walk = new WordWalk(doc, head, small !== motion);
  if (small === "b") walk.previous(count);
  else if (small === "e" || small === "cw") walk.last(count, small === "cw");
  else walk.next(count, operator);
  return walk.at;
}

/** Where `}` and `{` go: the blank line after or before this paragraph, or the
 * end of the text. Null when a count asks for more paragraphs than there are. */
export function paragraphTarget(
  doc: Doc,
  head: number,
  count: number,
  down: boolean,
): number | null {
  let line = Math.min(doc.lineOf(head), doc.lastLine);
  for (let left = count; left > 0; left -= 1) {
    let text = !doc.isBlank(line);
    for (;;) {
      const next = line + (down ? 1 : -1);
      if (next < 0 || next > doc.lastLine) {
        if (left > 1) return null;
        return down ? doc.end(line) : doc.start(line);
      }
      line = next;
      const blank = doc.isBlank(line);
      if (blank && text) break;
      text ||= !blank;
    }
  }
  return doc.start(line);
}

const PAIRS: Record<string, string> = {
  "(": "()",
  ")": "()",
  b: "()",
  "[": "[]",
  "]": "[]",
  "{": "{}",
  "}": "{}",
  B: "{}",
  "<": "<>",
  ">": "<>",
};

/** What Visual covers while it reads a text object. */
export interface VisualBand {
  anchor: number;
  head: number;
  linewise: boolean;
  range: Range;
}

/** The characters or lines of a text object, or null when none is here. */
export function textObject(
  doc: Doc,
  head: number,
  key: string,
  around: boolean,
  count: number,
  visual: VisualBand | null,
): { range: Range; linewise: boolean } | null {
  if (key === "p") {
    const lines = paragraphLines(doc, head, around, count, visual);
    return lines && { range: doc.lines(...lines), linewise: true };
  }
  let range: Range | null = null;
  const pair = PAIRS[key];
  if (pair !== undefined) {
    const selection = visual && visual.anchor !== visual.head ? visual.range : null;
    range = blockRange(doc.text, head, pair, around, count, selection);
  } else if (key === '"' || key === "'" || key === "`") {
    range = quoteRange(doc, head, key, around);
  } else if (key === "w" || key === "W") {
    range = wordRange(doc, head, key === "W", around, count);
  }
  if (range === null || !doc.isBoundary(range[0]) || !doc.isBoundary(range[1])) return null;
  return { range, linewise: false };
}

function paragraphLines(
  doc: Doc,
  head: number,
  around: boolean,
  count: number,
  visual: VisualBand | null,
): Range | null {
  const last = doc.lastLine;
  const line = doc.lineOf(head);
  if (line > last) return null;
  const blank = (row: number) => doc.isBlank(row);
  let visualStart = -1;
  let from = line;
  if (visual && (visual.linewise || visual.anchor !== visual.head)) {
    const first = doc.lineOf(Math.min(visual.anchor, visual.head));
    const end = Math.min(doc.lineOf(Math.max(visual.anchor, visual.head)), last);
    if (end < last && blank(end) !== blank(end + 1)) {
      visualStart = first;
      from = end + 1;
    }
  }
  const startBlank = blank(from);
  let first = from;
  while (first > 0 && blank(first - 1) === startBlank) first -= 1;
  let end = from;
  const grow = (kind: boolean) => {
    while (end < last && blank(end + 1) === kind) end += 1;
  };
  grow(startBlank);
  if (!around) {
    let kind = startBlank;
    for (let i = 1; i < count && end < last; i += 1) {
      kind = !kind;
      end += 1;
      grow(kind);
    }
  } else {
    for (let i = 0; i < count; i += 1) {
      if (i > 0) {
        if (end >= last) break;
        end += 1;
        grow(startBlank);
      }
      if (end < last && blank(end + 1) !== startBlank) {
        grow(!startBlank);
      } else if (!startBlank && i === 0 && visualStart < 0) {
        while (first > 0 && blank(first - 1)) first -= 1;
        break;
      }
    }
  }
  return [visualStart < 0 ? first : Math.min(visualStart, first), end];
}

const isQuote = (c: string): boolean => c === '"' || c === "'" || c === "`";

function blockRange(
  text: string,
  head: number,
  pair: string,
  around: boolean,
  count: number,
  selection: Range | null,
): Range | null {
  const stack: number[] = [];
  let left = count;
  let escaped = false;
  let next: Range | null = null;
  let enclosing = false;
  // Brackets inside a quoted span do not pair with brackets outside it.
  let quoteEnd = -1;
  let quoteDepth = 0;
  let skipQuoted = false;
  for (let i = 0; i < text.length; i += 1) {
    if (quoteEnd >= 0 && i > quoteEnd) {
      stack.length = Math.min(stack.length, quoteDepth);
      quoteEnd = -1;
    }
    if (quoteEnd >= 0 && skipQuoted) continue;
    const c = text[i];
    if (escaped) {
      escaped = false;
    } else if (c === "\\") {
      escaped = true;
    } else if (quoteEnd < 0 && isQuote(c)) {
      quoteEnd = closingQuote(text, i);
      quoteDepth = stack.length;
      skipQuoted = quoteEnd >= 0 && (head < i || head > quoteEnd);
    } else if (c === pair[0]) {
      stack.push(i);
    } else if (c === pair[1] && stack.length > (quoteEnd >= 0 ? quoteDepth : 0)) {
      const start = stack.pop() as number;
      const range: Range = around ? [start, i + 1] : innerBlock(text, start + 1, i);
      if (start <= head && head <= i) {
        enclosing = true;
        if (
          selection &&
          (range[0] > selection[0] ||
            range[1] < selection[1] ||
            (range[0] === selection[0] && range[1] === selection[1]))
        ) {
          continue;
        }
        left -= 1;
        if (left === 0) return range;
      } else if (
        start > head &&
        stack.filter((at) => at > head).length + 1 === count &&
        (next === null || range[0] < next[0])
      ) {
        next = range;
      }
    }
  }
  return enclosing ? null : next;
}

/** The inside of a block. A line break right after the opening bracket stays
 * out, and so does the indent before a closing bracket that starts its line. */
function innerBlock(text: string, from: number, end: number): Range {
  const start = from < end && text[from] === "\n" ? from + 1 : from;
  let indent = end;
  while (indent > start && (text[indent - 1] === " " || text[indent - 1] === "\t")) indent -= 1;
  return [start, text[indent - 1] === "\n" ? indent : end];
}

function closingQuote(text: string, start: number): number {
  for (let i = start + 1; i < text.length && text[i] !== "\n"; i += 1) {
    if (text[i] === "\\") {
      if (text[i + 1] === "\n") return -1;
      i += 1;
    } else if (text[i] === text[start]) return i;
  }
  return -1;
}

function quoteRange(doc: Doc, caret: number, quote: string, around: boolean): Range | null {
  const line = doc.lineOf(caret);
  const text = doc.line(line);
  const head = caret - doc.start(line);
  const quotes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === quote) quotes.push(i);
  }
  const next = quotes.filter((at) => at < head).length;
  const opening = quotes[next] === head ? next - (next % 2) : Math.max(0, next - 1);
  const open = quotes[opening];
  const close = quotes[opening + 1];
  if (open === undefined || close === undefined || close < head) return null;
  const base = doc.start(line);
  if (!around) return [base + open + 1, base + close];
  const blank = (at: number) => text[at] === " " || text[at] === "\t";
  let from = open;
  let to = close + 1;
  while (blank(to)) to += 1;
  if (to === close + 1) while (from > 0 && blank(from - 1)) from -= 1;
  return [base + from, base + to];
}

function wordRange(
  doc: Doc,
  head: number,
  big: boolean,
  around: boolean,
  count: number,
): Range | null {
  const line = doc.lineOf(head);
  const start = doc.start(line);
  const end = doc.end(line);
  if (start === end) return null;
  const kind = (at: number) => wordClass(doc.text.slice(at, doc.next(at)), big);
  const run = (at: number): number => {
    const own = kind(at);
    let to = at;
    while (to < end && kind(to) === own) to = doc.next(to);
    return to;
  };
  let from = Math.min(head, doc.prev(end));
  const own = kind(from);
  while (from > start && kind(doc.prev(from)) === own) from = doc.prev(from);
  let to = from;
  let trailing = false;
  for (let i = 0; i < count && to < end; i += 1) {
    to = run(to);
    trailing = around && to < end && (own === 0 || kind(to) === 0);
    if (trailing) to = run(to);
  }
  // With no blanks after the word, `aw` takes the blanks before it. The indent
  // of the line stays.
  if (around && own !== 0 && !trailing) {
    let at = from;
    while (at > start && kind(doc.prev(at)) === 0) at = doc.prev(at);
    if (at > start) from = at;
  }
  return [from, to];
}
