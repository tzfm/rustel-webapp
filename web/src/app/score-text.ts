// The text of a score: its comments and strings out of the way at the same offsets, and what
// changed from one text to the next.

function maskSpan(src: string, from: number, to: number): string {
  let nl = src.indexOf("\n", from);
  if (nl < 0 || nl >= to) return " ".repeat(to - from);
  let out = "";
  let cur = from;
  while (nl >= 0 && nl < to) {
    if (nl > cur) out += " ".repeat(nl - cur);
    out += "\n";
    cur = nl + 1;
    nl = src.indexOf("\n", cur);
  }
  if (cur < to) out += " ".repeat(to - cur);
  return out;
}

const MASK_SCAN_RE = /\/\/|\/\*|["'`]/g;

/** Where the quoted text that opens at `open` ends. */
export function skipQuotedEnd(src: string, open: number, quote: string): number {
  const len = src.length;
  const multiline = quote === "`";
  let p = open + 1;
  while (p < len) {
    const ch = src[p];
    if (ch === "\\") {
      p += 2;
      continue;
    }
    if (!multiline && (ch === "\n" || ch === "\r")) return p;
    if (ch === quote) return p + 1;
    p += 1;
  }
  return len;
}

/** Replaces comments and string literals with spaces (keeping newlines) to preserve exact UTF-16 indices. */
export function maskCommentsAndStrings(src: string): string {
  const len = src.length;
  MASK_SCAN_RE.lastIndex = 0;
  let m = MASK_SCAN_RE.exec(src);
  if (m === null) return src;
  const chunks: string[] = [];
  let segStart = 0;
  while (m !== null) {
    const at = m.index;
    const tok = m[0];
    let end: number;
    if (tok === "//") {
      const nl = src.indexOf("\n", at + 2);
      end = nl < 0 ? len : nl;
      if (at > segStart) chunks.push(src.slice(segStart, at));
      chunks.push(" ".repeat(end - at));
    } else if (tok === "/*") {
      const close = src.indexOf("*/", at + 2);
      end = close < 0 ? len : close + 2;
      if (at > segStart) chunks.push(src.slice(segStart, at));
      chunks.push(maskSpan(src, at, end));
    } else {
      end = skipQuotedEnd(src, at, tok);
      if (at > segStart) chunks.push(src.slice(segStart, at));
      chunks.push(maskSpan(src, at, end));
    }
    segStart = end;
    MASK_SCAN_RE.lastIndex = end;
    m = MASK_SCAN_RE.exec(src);
  }
  if (segStart < len) chunks.push(src.slice(segStart));
  return chunks.join("");
}

/** One change of a text. */
export interface TextEdit {
  /** The range it takes out. */
  from: number;
  to: number;
  /** How much text it puts there. */
  insertLen: number;
  /** The whole text after it. */
  text: string;
}

const MAX_COMPARED = 1_000_000;

/** The runs in which two lists differ, as `[aFrom, aTo, bFrom, bTo]`. */
function changedRuns(a: readonly string[], b: readonly string[]): number[][] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > head && bEnd > head && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }
  const rows = aEnd - head;
  const cols = bEnd - head;
  if (rows === 0 && cols === 0) return [];
  if (rows * cols === 0 || rows * cols > MAX_COMPARED) return [[head, aEnd, head, bEnd]];
  // The longest common part from each pair of places to the ends.
  const common = new Uint32Array((rows + 1) * (cols + 1));
  const at = (row: number, col: number) => row * (cols + 1) + col;
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let col = cols - 1; col >= 0; col -= 1) {
      common[at(row, col)] =
        a[head + row] === b[head + col]
          ? common[at(row + 1, col + 1)] + 1
          : Math.max(common[at(row + 1, col)], common[at(row, col + 1)]);
    }
  }
  const runs: number[][] = [];
  let row = 0;
  let col = 0;
  const same = () => row < rows && col < cols && a[head + row] === b[head + col];
  while (row < rows || col < cols) {
    const [rowFrom, colFrom] = [row, col];
    while ((row < rows || col < cols) && !same()) {
      if (col === cols || (row < rows && common[at(row + 1, col)] >= common[at(row, col + 1)]))
        row += 1;
      else col += 1;
    }
    if (row > rowFrom || col > colFrom)
      runs.push([head + rowFrom, head + row, head + colFrom, head + col]);
    while (same()) {
      row += 1;
      col += 1;
    }
  }
  return runs;
}

const LINE_RE = /[^\n]*\n|[^\n]+$/g;
/** A number or a name changes as a whole. */
const TOKEN_RE = /\d*\.?\d+(?:[eE][+-]?\d+)?|[\w$]+|\s+|[^\w\s$]/g;

const lengthOf = (parts: readonly string[], from: number, to: number): number => {
  let length = 0;
  for (let i = from; i < to; i += 1) length += parts[i].length;
  return length;
};

/** The edits that make `after` of `before`, the last in the text first, so each keeps the places
 * of the others. */
export function textEdits(before: string, after: string): TextEdit[] {
  if (before === after) return [];
  const [a, b] = [before.match(LINE_RE) ?? [], after.match(LINE_RE) ?? []];
  const edits: { from: number; to: number; insert: string }[] = [];
  let at = 0;
  let line = 0;
  for (const [aFrom, aTo, bFrom, bTo] of changedRuns(a, b)) {
    at += lengthOf(a, line, aFrom);
    const old = a.slice(aFrom, aTo).join("").match(TOKEN_RE) ?? [];
    const now = b.slice(bFrom, bTo).join("").match(TOKEN_RE) ?? [];
    for (const [from, to, nowFrom, nowTo] of changedRuns(old, now)) {
      const start = at + lengthOf(old, 0, from);
      edits.push({
        from: start,
        to: start + lengthOf(old, from, to),
        insert: now.slice(nowFrom, nowTo).join(""),
      });
    }
    line = aFrom;
  }
  let text = before;
  return edits.reverse().map(({ from, to, insert }) => {
    text = text.slice(0, from) + insert + text.slice(to);
    return { from, to, insertLen: insert.length, text };
  });
}

/** Where the text at `at` stands after the edits. Undefined when an edit took it. */
export function placeAfter(edits: readonly TextEdit[], at: number): number | undefined {
  let shift = 0;
  for (const { from, to, insertLen } of edits) {
    if (to <= at) shift += insertLen - (to - from);
    else if (from <= at) return undefined;
  }
  return at + shift;
}

/** Where the text at `[from, to)` stood before the edits. Undefined when an edit is in it. */
export function placeBefore(
  edits: readonly TextEdit[],
  from: number,
  to: number,
): [number, number] | undefined {
  let shift = 0;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const edit = edits[i];
    const start = edit.from + shift;
    if (start >= to) break;
    if (from < start || from < start + edit.insertLen) return undefined;
    shift += edit.insertLen - (edit.to - edit.from);
  }
  return [from - shift, to - shift];
}
