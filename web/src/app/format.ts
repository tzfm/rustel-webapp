// Zero-dependency Strudel/Rustel score formatter for small screens and quick code cleanup.
//
// Formats long chained `.method()` calls onto indented lines and expands multi-branch
// combinators (`stack(...)`, `cat(...)`, `seq(...)`, `arrange(...)`) without ever touching
// string literals, mini-notation contents, template literals, decimals, or comments.

const MAX_INLINE_CALL = 38;
const EXPAND_CALLS = new Set(["stack", "cat", "seq", "slowcat", "fastcat", "arrange", "layers"]);

const REGEX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "await",
  "yield",
  "else",
]);
const REGEX_BEFORE = "([{:;,=!?&|^~+-*%<>/";
const ASI_SEMI_NEXT = "[(`+-/";

interface ScanState {
  quote: "" | '"' | "'" | "`";
  blockComment: boolean;
  regexAllowed: boolean;
  tmplDepths: number[];
}

function isIdentStart(c: number): boolean {
  const low = c | 32;
  return (low >= 97 && low <= 122) || c === 95 || c === 36;
}

function isIdentCont(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

function scanRegexEnd(src: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") return i;
    if (ch === "\\") {
      if (i + 1 < src.length && src[i + 1] === "\n") return i + 1;
      i += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i += 1;
      while (i < src.length) {
        const low = src.charCodeAt(i) | 32;
        if (low < 97 || low > 122) break;
        i += 1;
      }
      return i;
    }
    i += 1;
  }
  return src.length;
}

/** Finds the matching closing bracket index for `open` at `from`, skipping strings, regexes, and comments. */
function findMatchingClose(src: string, from: number, open: string, close: string): number {
  let depth = 0;
  let braceDepth = 0;
  let quote: "" | '"' | "'" | "`" = "";
  let regexAllowed = true;
  const tmplDepths: number[] = [];
  let i = from;
  while (i < src.length) {
    const ch = src[i];
    if (quote !== "") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (quote === "`" && ch === "$" && src[i + 1] === "{") {
        tmplDepths.push(braceDepth);
        braceDepth += 1;
        if (open === "{") depth += 1;
        quote = "";
        regexAllowed = true;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = "";
        regexAllowed = false;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      if (nl < 0) return -1;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) return -1;
      i = end + 2;
      continue;
    }
    if (ch === "/" && regexAllowed) {
      i = scanRegexEnd(src, i);
      regexAllowed = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    const cc = src.charCodeAt(i);
    if (isIdentStart(cc)) {
      let j = i + 1;
      while (j < src.length && isIdentCont(src.charCodeAt(j))) j += 1;
      regexAllowed = REGEX_KEYWORDS.has(src.slice(i, j));
      i = j;
      continue;
    }
    if (cc >= 48 && cc <= 57) {
      while (i < src.length && (isIdentCont(src.charCodeAt(i)) || src[i] === ".")) i += 1;
      regexAllowed = false;
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (tmplDepths.length > 0 && tmplDepths[tmplDepths.length - 1] === braceDepth) {
        tmplDepths.pop();
        quote = "`";
        if (close === "}") {
          depth -= 1;
          if (depth === 0) return i;
        }
        i += 1;
        continue;
      }
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      regexAllowed = REGEX_BEFORE.includes(ch);
    }
    i += 1;
  }
  return -1;
}

/** Keep commented groups intact. Rejoining arguments can put a comma inside a line comment. */
function splitTopCommas(src: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: "" | '"' | "'" | "`" = "";
  let regexAllowed = true;
  const tmplDepths: number[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (quote !== "") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (quote === "`" && ch === "$" && src[i + 1] === "{") {
        tmplDepths.push(depth);
        depth += 1;
        quote = "";
        regexAllowed = true;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = "";
        regexAllowed = false;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) return null;
    if (ch === "/" && regexAllowed) {
      i = scanRegexEnd(src, i);
      regexAllowed = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    const cc = src.charCodeAt(i);
    if (isIdentStart(cc)) {
      let j = i + 1;
      while (j < src.length && isIdentCont(src.charCodeAt(j))) j += 1;
      regexAllowed = REGEX_KEYWORDS.has(src.slice(i, j));
      i = j;
      continue;
    }
    if (cc >= 48 && cc <= 57) {
      while (i < src.length && (isIdentCont(src.charCodeAt(i)) || src[i] === ".")) i += 1;
      regexAllowed = false;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      regexAllowed = true;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      if (ch === "}" && tmplDepths.length > 0 && tmplDepths[tmplDepths.length - 1] === depth) {
        tmplDepths.pop();
        quote = "`";
      } else {
        regexAllowed = false;
      }
    } else if (ch === "," && depth === 0) {
      parts.push(src.slice(start, i));
      start = i + 1;
      regexAllowed = true;
    } else if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      regexAllowed = REGEX_BEFORE.includes(ch);
    }
    i += 1;
  }
  parts.push(src.slice(start));
  return parts;
}

/** Extracts the identifier immediately preceding `(` at `parenPos`, or empty string. */
function prevIdent(src: string, parenPos: number): string {
  let end = parenPos;
  while (end > 0 && (src[end - 1] === " " || src[end - 1] === "\t")) end -= 1;
  let start = end;
  while (start > 0 && isIdentCont(src.charCodeAt(start - 1))) start -= 1;
  return start < end && isIdentStart(src.charCodeAt(start)) ? src.slice(start, end) : "";
}

/** True if `expr` contains a top-level chained `.method(` call after `)` or `]` or `` ` ``. */
function hasChainedMethod(expr: string): boolean {
  let depth = 0;
  let quote: "" | '"' | "'" | "`" = "";
  let lastSig = "";
  let regexAllowed = true;
  const tmplDepths: number[] = [];
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote !== "") {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (quote === "`" && ch === "$" && expr[i + 1] === "{") {
        tmplDepths.push(depth);
        depth += 1;
        quote = "";
        lastSig = "{";
        regexAllowed = true;
        i += 1;
        continue;
      }
      if (ch === quote) {
        lastSig = quote;
        quote = "";
        regexAllowed = false;
      }
      continue;
    }
    if (ch === "/" && expr[i + 1] === "/") {
      const nl = expr.indexOf("\n", i + 2);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === "/" && expr[i + 1] === "*") {
      const end = expr.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === "/" && regexAllowed) {
      i = scanRegexEnd(expr, i) - 1;
      lastSig = "/";
      regexAllowed = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    const cc = expr.charCodeAt(i);
    if (isIdentStart(cc)) {
      let j = i + 1;
      while (j < expr.length && isIdentCont(expr.charCodeAt(j))) j += 1;
      regexAllowed = REGEX_KEYWORDS.has(expr.slice(i, j));
      lastSig = expr[j - 1];
      i = j - 1;
      continue;
    }
    if (cc >= 48 && cc <= 57) {
      let j = i + 1;
      while (j < expr.length && (isIdentCont(expr.charCodeAt(j)) || expr[j] === ".")) j += 1;
      regexAllowed = false;
      lastSig = "0";
      i = j - 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      lastSig = ch;
      regexAllowed = true;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      lastSig = ch;
      if (ch === "}" && tmplDepths.length > 0 && tmplDepths[tmplDepths.length - 1] === depth) {
        tmplDepths.pop();
        quote = "`";
      } else {
        regexAllowed = false;
      }
      continue;
    }
    if (
      depth === 0 &&
      ch === "." &&
      (lastSig === ")" || lastSig === "]" || lastSig === "`") &&
      isIdentStart(expr.charCodeAt(i + 1))
    ) {
      return true;
    }
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      lastSig = ch;
      regexAllowed = REGEX_BEFORE.includes(ch);
    }
  }
  return false;
}

/** Formats a single code chunk at a given base indentation string. */
function formatExpr(src: string, baseIndent: string): string {
  let out = "";
  let depth = 0;
  let quote: "" | '"' | "'" | "`" = "";
  let lastSig = "";
  let regexAllowed = true;
  const tmplDepths: number[] = [];
  let chainIndent = `${baseIndent}  `;
  let groupClose = -1;
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    // Inside string / template literal: emit verbatim.
    if (quote !== "") {
      if (ch === "\\" && i + 1 < src.length) {
        out += ch + src[i + 1];
        i += 2;
        continue;
      }
      if (quote === "`" && ch === "$" && src[i + 1] === "{") {
        tmplDepths.push(depth);
        depth += 1;
        quote = "";
        lastSig = "{";
        regexAllowed = true;
        out += "${";
        i += 2;
        continue;
      }
      out += ch;
      if (ch === quote) {
        lastSig = quote;
        quote = "";
        regexAllowed = false;
      }
      i += 1;
      continue;
    }

    // Line comment: emit to end of line verbatim.
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      if (nl < 0) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, nl);
      i = nl;
      continue;
    }

    // Block comment: emit verbatim.
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    if (ch === "/" && regexAllowed) {
      const end = scanRegexEnd(src, i);
      out += src.slice(i, end);
      lastSig = "/";
      regexAllowed = false;
      i = end;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    const cc = src.charCodeAt(i);
    if (isIdentStart(cc)) {
      let j = i + 1;
      while (j < src.length && isIdentCont(src.charCodeAt(j))) j += 1;
      const word = src.slice(i, j);
      out += word;
      lastSig = word[word.length - 1];
      regexAllowed = REGEX_KEYWORDS.has(word);
      i = j;
      continue;
    }
    if (cc >= 48 && cc <= 57) {
      let j = i + 1;
      while (j < src.length && (isIdentCont(src.charCodeAt(j)) || src[j] === ".")) j += 1;
      out += src.slice(i, j);
      lastSig = "0";
      regexAllowed = false;
      i = j;
      continue;
    }

    // Expand multi-pattern combinators (`stack(...)`, `cat(...)`, etc.) onto indented lines.
    if (ch === "(") {
      const fnName = prevIdent(src, i);
      if (EXPAND_CALLS.has(fnName)) {
        const closeIdx = findMatchingClose(src, i, "(", ")");
        if (depth === 0) groupClose = closeIdx;
        if (closeIdx > i + 1) {
          const inner = src.slice(i + 1, closeIdx);
          const args = splitTopCommas(inner);
          // Preserve deliberate spacing between groups of voices.
          if (args === null || !inner.trim() || /\n[ \t]*\n/.test(inner)) {
            out += src.slice(i, closeIdx + 1);
            lastSig = ")";
            regexAllowed = false;
            i = closeIdx + 1;
            continue;
          }
          const trimmedArgs = args.map((a) => a.trim());
          const trailingComma = trimmedArgs.length > 1 && trimmedArgs.at(-1) === "";
          if (trailingComma) trimmedArgs.pop();
          const shouldExpand =
            inner.includes("\n") ||
            (trimmedArgs.length > 1 &&
              (inner.length > MAX_INLINE_CALL || trimmedArgs.some(hasChainedMethod)));
          if (shouldExpand) {
            const argIndent = `${baseIndent}  `;
            const formattedArgs = trimmedArgs.map((a) => `${argIndent}${formatExpr(a, argIndent)}`);
            out += `(\n${formattedArgs.join(",\n")}${trailingComma ? "," : ""}\n${baseIndent})`;
            lastSig = ")";
            regexAllowed = false;
            i = closeIdx + 1;
            continue;
          }
        }
      }
      depth += 1;
      lastSig = ch;
      regexAllowed = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "[" || ch === "{") {
      depth += 1;
      lastSig = ch;
      regexAllowed = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      lastSig = ch;
      if (ch === "}" && tmplDepths.length > 0 && tmplDepths[tmplDepths.length - 1] === depth) {
        tmplDepths.pop();
        quote = "`";
      } else {
        regexAllowed = false;
      }
      out += ch;
      i += 1;
      continue;
    }

    // Trim redundant horizontal spaces after `,` or before `,` (outside strings/comments).
    if (ch === ",") {
      out = out.replace(/[ \t]+$/, "");
      out += ",";
      let j = i + 1;
      while (j < src.length && (src[j] === " " || src[j] === "\t")) j += 1;
      if (j < src.length && src[j] !== "\n" && src[j] !== ")" && src[j] !== "]" && src[j] !== "}") {
        out += " ";
      }
      lastSig = ",";
      regexAllowed = true;
      i = j;
      continue;
    }

    // Break top-level chained `.method` calls onto indented lines (only after `)`, `]`, or `` ` ``).
    if (
      depth === 0 &&
      ch === "." &&
      (lastSig === ")" || lastSig === "]" || lastSig === "`") &&
      isIdentStart(src.charCodeAt(i + 1))
    ) {
      // Keep the first effect on the closing parenthesis of its group.
      if (groupClose >= 0) chainIndent = baseIndent;
      if (groupClose >= 0 && src.slice(groupClose + 1, i).trim() === "") {
        out = out.trimEnd();
      } else {
        out = out.replace(/[ \t]+$/, "");
        if (!out.endsWith("\n")) out += "\n";
        out += chainIndent;
      }
      groupClose = -1;
      out += ".";
      lastSig = ".";
      regexAllowed = false;
      i += 1;
      continue;
    }

    out += ch;
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      lastSig = ch;
      regexAllowed = REGEX_BEFORE.includes(ch);
    }
    i += 1;
  }

  return out;
}

interface Block {
  kind: "blank" | "code";
  raw: string;
  from: number;
  to: number;
}

/** Splits a full score into top-level statement blocks while keeping multi-line calls,
 * comments, strings, and blank lines intact. */
function splitTopStatements(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  const state: ScanState = { quote: "", blockComment: false, regexAllowed: true, tmplDepths: [] };
  let depth = 0;
  let buf: string[] = [];
  let from = 0;
  let lineStart = 0;
  let nextLine = 0;

  const add = (code: string, col = 0) => {
    if (buf.length === 0) from = lineStart + col;
    buf.push(code);
  };
  const flush = () => {
    if (buf.length > 0) {
      const raw = buf.join("\n");
      blocks.push({ kind: "code", raw, from, to: from + raw.length });
      buf = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    lineStart = nextLine;
    nextLine += line.length + 1;

    if (depth === 0 && state.quote === "" && !state.blockComment && trimmed === "") {
      flush();
      blocks.push({ kind: "blank", raw: "", from: lineStart, to: nextLine - 1 });
      continue;
    }

    // A leading `.method` continuation belongs to the previous statement block.
    const isChainCont =
      depth === 0 &&
      state.quote === "" &&
      !state.blockComment &&
      trimmed.startsWith(".") &&
      isIdentStart(trimmed.charCodeAt(1)) &&
      buf.length > 0;

    // Comment-only lines at depth 0 stand on their own so they never merge with statements.
    const isLineComment =
      depth === 0 &&
      state.quote === "" &&
      !state.blockComment &&
      (trimmed.startsWith("//") || trimmed.startsWith("--"));

    if (depth === 0 && state.quote === "" && !state.blockComment && !isChainCont) {
      flush();
      state.regexAllowed = true;
    }

    if (isLineComment) {
      add(line);
      flush();
      continue;
    }

    // Only split statements outside strings, regexes, comments, and nested expressions.
    let start = 0;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (state.blockComment) {
        if (ch === "*" && line[i + 1] === "/") {
          state.blockComment = false;
          i += 1;
        }
        continue;
      }
      if (state.quote !== "") {
        if (ch === "\\") {
          i += 1;
          continue;
        }
        if (state.quote === "`" && ch === "$" && line[i + 1] === "{") {
          state.tmplDepths.push(depth);
          depth += 1;
          state.quote = "";
          state.regexAllowed = true;
          i += 1;
          continue;
        }
        if (ch === state.quote) {
          state.quote = "";
          state.regexAllowed = false;
        }
        continue;
      }
      if (ch === "/" && line[i + 1] === "/") break;
      if (ch === "/" && line[i + 1] === "*") {
        state.blockComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && state.regexAllowed) {
        i = scanRegexEnd(line, i) - 1;
        state.regexAllowed = false;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        state.quote = ch;
        continue;
      }
      const cc = line.charCodeAt(i);
      if (isIdentStart(cc)) {
        let j = i + 1;
        while (j < line.length && isIdentCont(line.charCodeAt(j))) j += 1;
        state.regexAllowed = REGEX_KEYWORDS.has(line.slice(i, j));
        i = j - 1;
        continue;
      }
      if (cc >= 48 && cc <= 57) {
        let j = i + 1;
        while (j < line.length && (isIdentCont(line.charCodeAt(j)) || line[j] === ".")) j += 1;
        state.regexAllowed = false;
        i = j - 1;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        depth += 1;
        state.regexAllowed = true;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth = Math.max(0, depth - 1);
        if (
          ch === "}" &&
          state.tmplDepths.length > 0 &&
          state.tmplDepths[state.tmplDepths.length - 1] === depth
        ) {
          state.tmplDepths.pop();
          state.quote = "`";
        } else {
          state.regexAllowed = false;
        }
      } else if (ch === ";" && depth === 0) {
        state.regexAllowed = true;
        const rest = line.slice(i + 1).trimStart();
        if (rest && !rest.startsWith("//")) {
          const keep = ASI_SEMI_NEXT.includes(rest[0]);
          add(line.slice(start, keep ? i + 1 : i).trimEnd(), start);
          flush();
          start = line.length - rest.length;
        }
      } else if (ch !== " " && ch !== "\t" && ch !== "\r") {
        state.regexAllowed = REGEX_BEFORE.includes(ch);
      }
    }
    add(line.slice(start), start);

    if (state.quote !== "`") state.quote = "";
  }
  flush();
  return blocks;
}

/** Formats a Strudel/Rustel score for easy reading & editing on small screens.
 * Idempotent and preserves comments, mini-notation strings, decimals, and Tidal/Mondo blocks. */
export function formatScore(text: string): string {
  return text.trim() === "" ? text : formatBlocks(splitTopStatements(text));
}

/** Formats the statements that a selection touches. All other code stays as it is written. */
export function formatSelection(text: string, from: number, to: number): string {
  const blocks = splitTopStatements(text);
  const touched = (block: Block) => block.kind === "code" && block.from < to && from < block.to;
  const first = blocks.findIndex(touched);
  if (first < 0) return text;
  const last = blocks.findLastIndex(touched);
  const formatted = formatBlocks(blocks.slice(first, last + 1));
  return text.slice(0, blocks[first].from) + formatted + text.slice(blocks[last].to);
}

function formatBlocks(blocks: readonly Block[]): string {
  const outLines: string[] = [];

  for (const blk of blocks) {
    if (blk.kind === "blank") {
      outLines.push("");
      continue;
    }
    const raw = blk.raw;
    const trimmed = raw.trim();
    if (
      trimmed.startsWith("//") ||
      trimmed.startsWith("--") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("`")
    ) {
      outLines.push(raw);
      continue;
    }
    const body = raw.trimStart().replace(/^(_?\$[A-Za-z0-9_]*)\s*:[ \t]*(\S)/, "$1: $2");
    const formatted = formatExpr(body, "");
    outLines.push(formatted);
  }

  return outLines.join("\n");
}
