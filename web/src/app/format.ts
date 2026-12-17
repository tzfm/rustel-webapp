// Zero-dependency Strudel/Rustel score formatter for small screens and quick code cleanup.
//
// Formats long chained `.method()` calls onto indented lines and expands multi-branch
// combinators (`stack(...)`, `cat(...)`, `seq(...)`, `arrange(...)`) without ever touching
// string literals, mini-notation contents, template literals, decimals, or comments.

const MAX_INLINE_CALL = 38;
const EXPAND_CALLS = new Set(["stack", "cat", "seq", "slowcat", "fastcat", "arrange", "layers"]);

interface ScanState {
  quote: "" | '"' | "'" | "`";
  blockComment: boolean;
}

function isIdentStart(c: number): boolean {
  const low = c | 32;
  return (low >= 97 && low <= 122) || c === 95 || c === 36;
}

function isIdentCont(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

/** Finds the matching closing bracket index for `open` at `from`, skipping strings & comments. */
function findMatchingClose(src: string, from: number, open: string, close: string): number {
  let depth = 0;
  let quote: "" | '"' | "'" | "`" = "";
  let i = from;
  while (i < src.length) {
    const ch = src[i];
    if (quote !== "") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = "";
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
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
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
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (quote !== "") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = "";
      i += 1;
      continue;
    }
    if (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) return null;
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(src.slice(start, i));
      start = i + 1;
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
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote !== "") {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        lastSig = quote;
        quote = "";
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
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      lastSig = ch;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      lastSig = ch;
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
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") lastSig = ch;
  }
  return false;
}

/** Formats a single code chunk at a given base indentation string. */
function formatExpr(src: string, baseIndent: string): string {
  let out = "";
  let depth = 0;
  let quote: "" | '"' | "'" | "`" = "";
  let lastSig = "";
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
      out += ch;
      if (ch === quote) {
        lastSig = quote;
        quote = "";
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

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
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
            i = closeIdx + 1;
            continue;
          }
        }
      }
      depth += 1;
      lastSig = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "[" || ch === "{") {
      depth += 1;
      lastSig = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      lastSig = ch;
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
      i += 1;
      continue;
    }

    out += ch;
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") lastSig = ch;
    i += 1;
  }

  return out;
}

/** Splits a full score into top-level statement blocks while keeping multi-line calls,
 * comments, strings, and blank lines intact. */
function splitTopStatements(text: string): { kind: "blank" | "code"; raw: string }[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: { kind: "blank" | "code"; raw: string }[] = [];
  const state: ScanState = { quote: "", blockComment: false };
  let depth = 0;
  let buf: string[] = [];

  const flush = () => {
    if (buf.length > 0) {
      blocks.push({ kind: "code", raw: buf.join("\n") });
      buf = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (depth === 0 && state.quote === "" && !state.blockComment && trimmed === "") {
      flush();
      blocks.push({ kind: "blank", raw: "" });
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
    }

    if (isLineComment) {
      buf.push(line);
      flush();
      continue;
    }

    // Only split statements outside strings, comments and nested expressions.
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
        if (ch === state.quote) state.quote = "";
        continue;
      }
      if (ch === "/" && line[i + 1] === "/") break;
      if (ch === "/" && line[i + 1] === "*") {
        state.blockComment = true;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        state.quote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === ";" && depth === 0) {
        const rest = line.slice(i + 1).trimStart();
        if (rest && !rest.startsWith("//")) {
          buf.push(line.slice(start, i).trimEnd());
          flush();
          start = line.length - rest.length;
        }
      }
    }
    buf.push(line.slice(start));

    if (state.quote !== "`") state.quote = "";
  }
  flush();
  return blocks;
}

/** Formats a Strudel/Rustel score for easy reading & editing on small screens.
 * Idempotent and preserves comments, mini-notation strings, decimals, and Tidal/Mondo blocks. */
export function formatScore(text: string): string {
  if (text.trim() === "") return text;
  const blocks = splitTopStatements(text);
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
