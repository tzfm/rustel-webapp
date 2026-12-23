// Context-smart Strudel snippet insertion for Browser Enter & Drag-and-Drop.
// Inspects the surrounding string literal and enclosing call at the target caret offset.

export const INSERT_MIME = "application/x-rustel-insert";

export interface InsertPayload {
  kind: "sound" | "scale" | "chord" | "doc";
  name: string;
  variant?: number;
  root?: string;
  pitched?: boolean;
  snippet?: string;
}

export interface InsertResult {
  from: number;
  to: number;
  text: string;
}

interface StringContext {
  openQuote: number;
  closeQuote: number;
  callName: string;
}

/**
 * Chord symbols of the list that a score spells in another way. Mini-notation
 * has no `+`, and the default voicings have no `mM7`.
 */
const WRITTEN_CHORD: Record<string, string> = { "+": "aug", mM7: "m^7", M: "" };
export const writtenChord = (symbol: string): string => WRITTEN_CHORD[symbol] ?? symbol;

/** Finds whether `offset` sits inside a string literal and identifies the enclosing call name. */
function findStringContext(doc: string, offset: number): StringContext | null {
  const n = doc.length;
  let i = 0;
  while (i < n && i <= offset) {
    const ch = doc[i];
    if (ch === "/" && doc[i + 1] === "/") {
      const nl = doc.indexOf("\n", i + 2);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === "/" && doc[i + 1] === "*") {
      const end = doc.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const open = i;
      const quote = ch;
      i += 1;
      while (i < n) {
        const c = doc[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === quote) {
          break;
        }
        if (c === "\n" && quote !== "`") break;
        i += 1;
      }
      const close = i;
      if (offset > open && offset <= close) {
        // Walk backwards past whitespace and `(` to find the call identifier.
        let p = open - 1;
        while (p >= 0 && /\s/.test(doc[p])) p -= 1;
        let callName = "";
        if (p >= 0 && doc[p] === "(") {
          p -= 1;
          while (p >= 0 && /\s/.test(doc[p])) p -= 1;
          const idEnd = p + 1;
          while (p >= 0 && /[A-Za-z0-9_$]/.test(doc[p])) p -= 1;
          callName = doc.slice(p + 1, idEnd);
        }
        return { openQuote: open, closeQuote: close, callName };
      }
      i = close + 1;
      continue;
    }
    i += 1;
  }
  return null;
}

function insertTokenInString(doc: string, offset: number, token: string): InsertResult {
  const prev = offset > 0 ? doc[offset - 1] : "";
  const next = offset < doc.length ? doc[offset] : "";
  const needBefore = prev !== "" && !/[\s"'`<[\](,]/.test(prev);
  const needAfter = next !== "" && !/[\s"'`>\]),]/.test(next);
  return {
    from: offset,
    to: offset,
    text: `${needBefore ? " " : ""}${token}${needAfter ? " " : ""}`,
  };
}

function isAfterChain(doc: string, offset: number): boolean {
  let p = offset - 1;
  while (p >= 0 && (doc[p] === " " || doc[p] === "\t")) p -= 1;
  return p >= 0 && (doc[p] === ")" || doc[p] === '"' || doc[p] === "'" || doc[p] === "`");
}

export function soundToken(name: string, variant?: number): string {
  return variant === undefined ? name : `${name}:${variant}`;
}

export function computeSmartInsertion(
  doc: string,
  rawOffset: number,
  item: InsertPayload,
): InsertResult {
  const offset = Math.max(0, Math.min(doc.length, rawOffset));
  const ctx = findStringContext(doc, offset);

  if (item.kind === "sound") {
    const token = soundToken(item.name, item.variant);
    if (ctx !== null && (ctx.callName === "s" || ctx.callName === "sound")) {
      return insertTokenInString(doc, offset, token);
    }
    if (ctx !== null) {
      return insertTokenInString(doc, offset, token);
    }
    if (isAfterChain(doc, offset)) {
      return { from: offset, to: offset, text: `.s("${token}")` };
    }
    const lineSnippet = item.pitched ? `note("c3 e3 g3 c4").s("${token}")` : `s("${token}")`;
    return { from: offset, to: offset, text: lineSnippet };
  }

  if (item.kind === "scale") {
    const root = item.root ?? "C";
    const norm = item.name.trim().replace(/\s+/g, ":");
    const spec = `${root}:${norm}`;
    const needsSingleQuote = spec.includes("'");
    const quoted = needsSingleQuote ? `'${spec.replaceAll("'", "\\'")}'` : `"${spec}"`;
    if (ctx !== null && ctx.callName === "scale") {
      // Replace entire scale string content cleanly when dropping inside `.scale("...")`.
      // Scales containing apostrophes (e.g. Messiaen's modes) require a JS single-quoted string
      // because double-quoted mini-notation rejects apostrophes.
      if (needsSingleQuote) {
        const hasClose = doc[ctx.closeQuote] === doc[ctx.openQuote];
        return {
          from: ctx.openQuote,
          to: hasClose ? ctx.closeQuote + 1 : ctx.closeQuote,
          text: quoted,
        };
      }
      return { from: ctx.openQuote + 1, to: ctx.closeQuote, text: spec };
    }
    if (ctx !== null) {
      return insertTokenInString(doc, offset, spec);
    }
    if (isAfterChain(doc, offset)) {
      return { from: offset, to: offset, text: `.scale(${quoted})` };
    }
    return {
      from: offset,
      to: offset,
      text: `n("0 1 2 3 4 5 6 7").scale(${quoted}).s("piano")`,
    };
  }

  if (item.kind === "chord") {
    const root = item.root ?? "C";
    const sym = root + writtenChord(item.name);
    if (ctx !== null && ctx.callName === "chord") {
      return insertTokenInString(doc, offset, sym);
    }
    if (ctx !== null) {
      return insertTokenInString(doc, offset, sym);
    }
    if (isAfterChain(doc, offset)) {
      return { from: offset, to: offset, text: `\nchord("<${sym}>").voicing().s("piano")` };
    }
    return {
      from: offset,
      to: offset,
      text: `chord("<${sym}>").voicing().s("piano")`,
    };
  }

  // Documentation / reference entry
  const base = item.snippet ?? `${item.name}()`;
  if (isAfterChain(doc, offset) && !base.startsWith(".")) {
    return { from: offset, to: offset, text: `.${base}` };
  }
  return { from: offset, to: offset, text: base };
}
