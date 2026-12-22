// The text of a score with its comments and strings out of the way, at the same offsets.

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
