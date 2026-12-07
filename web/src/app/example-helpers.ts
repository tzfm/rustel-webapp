// Pure helpers for Rustel Studio-parity Examples previewing & non-destructive insertion.
// Imported only by lazy studio-tools.ts (0 first-load bytes).

export interface ExampleEntry {
  id: string;
  title: string;
  kind: "music" | "hydra";
  section: string;
  category: string;
  description: string;
  change?: string;
  bpm?: number;
  tags?: string[];
  code: string;
}

const DECL_HEADS = new Set([
  "const",
  "let",
  "var",
  "function",
  "class",
  "import",
  "export",
  "return",
  "throw",
  "await",
  "setcps",
  "setcpm",
  "cps",
  "samples",
  "initHydra",
  "initCam",
  "hush",
]);

class Nest {
  lex: 0 | 1 | 2 = 0; // 0 = code, 1 = block comment, 2 = quote
  quote = 0;
  depth = 0;

  atStatement(): boolean {
    return this.lex === 0 && this.depth === 0;
  }

  feed(line: string): void {
    for (let i = 0; i < line.length; i += 1) {
      const c = line.charCodeAt(i);
      if (this.lex === 1) {
        if (c === 42 && line.charCodeAt(i + 1) === 47) {
          this.lex = 0;
          i += 1;
        }
        continue;
      }
      if (this.lex === 2) {
        if (c === 92) {
          i += 1;
        } else if (c === this.quote) {
          this.lex = 0;
        }
        continue;
      }
      if (c === 47 && line.charCodeAt(i + 1) === 47) break;
      if (c === 47 && line.charCodeAt(i + 1) === 42) {
        this.lex = 1;
        i += 1;
      } else if (c === 34 || c === 39 || c === 96) {
        this.lex = 2;
        this.quote = c;
      } else if (c === 40 || c === 91 || c === 123) {
        this.depth += 1;
      } else if ((c === 41 || c === 93 || c === 125) && this.depth > 0) {
        this.depth -= 1;
      }
    }
    if (this.lex === 2 && this.quote !== 96) {
      this.lex = 0;
    }
  }
}

function isIdentChar(c: number): boolean {
  return (
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
  );
}

/** True when any top-level statement opens with a Strudel/Rustel label (`$:` or `name:`). */
export function hasLabelStatement(text: string): boolean {
  const nest = new Nest();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (nest.atStatement()) {
      const trimmed = line.trimStart();
      if (!trimmed.startsWith("//") && !trimmed.startsWith("/*")) {
        let i = 0;
        while (i < trimmed.length && isIdentChar(trimmed.charCodeAt(i))) i += 1;
        if (i > 0 && trimmed.slice(i).trimStart().startsWith(":")) {
          return true;
        }
      }
    }
    nest.feed(line);
  }
  return false;
}

/** UTF-16 offset of the last top-level playable pattern expression, or null if none. */
export function playableStatementStart(text: string): number | null {
  const nest = new Nest();
  let at = 0;
  let candidate: number | null = null;
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx];
    const body = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (nest.atStatement()) {
      const trimmed = body.trimStart();
      if (
        trimmed.length > 0 &&
        !trimmed.startsWith("//") &&
        !trimmed.startsWith("/*") &&
        !trimmed.startsWith(".") &&
        body.charCodeAt(0) !== 32 &&
        body.charCodeAt(0) !== 9
      ) {
        let end = 0;
        while (end < trimmed.length && isIdentChar(trimmed.charCodeAt(end))) end += 1;
        const head = trimmed.slice(0, end);
        const starts = head.length > 0 || trimmed.startsWith("(");
        if (starts && !DECL_HEADS.has(head)) {
          candidate = at;
        }
      }
    }
    nest.feed(body);
    at += raw.length + 1;
  }
  return candidate;
}

function isTempoLine(trimmed: string): boolean {
  return (
    trimmed.startsWith("setcps(") || trimmed.startsWith("setcpm(") || trimmed.startsWith("cps(")
  );
}

/** Strips top-level tempo directives (`setcps`/`setcpm`/`cps`) from a snippet. */
export function stripTempoLines(code: string): string {
  const out: string[] = [];
  for (const raw of code.split("\n")) {
    const trimmed = raw.trimStart();
    if (isTempoLine(trimmed)) continue;
    out.push(raw);
  }
  while (out.length > 0 && out[0].trim() === "") out.shift();
  while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
  return out.join("\n");
}

/** Reads an explicit `// 140 bpm...` comment or optional `bpm` metadata into CPS. */
export function namedTempoCps(code: string, bpmHint?: number): number | null {
  const first = code.split("\n", 1)[0]?.trimStart() ?? "";
  if (first.startsWith("//")) {
    const m = /^\/\/\s*(\d+(?:\.\d+)?)\s*bpm\b/i.exec(first);
    if (m) {
      const bpm = Number(m[1]);
      if (bpm >= 40 && bpm <= 300) return bpm / 240;
    }
  }
  if (bpmHint !== undefined && bpmHint >= 40 && bpmHint <= 300) {
    return bpmHint / 240;
  }
  return null;
}

function matchingClose(code: string, openInside: number): number | null {
  let depth = 1;
  let quote = 0;
  let inBlock = false;
  let inLine = false;
  for (let i = openInside; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    if (inLine) {
      if (c === 10) inLine = false;
      continue;
    }
    if (inBlock) {
      if (c === 42 && code.charCodeAt(i + 1) === 47) {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (quote !== 0) {
      if (c === 92) i += 1;
      else if (c === quote) quote = 0;
      continue;
    }
    if (c === 47 && code.charCodeAt(i + 1) === 47) {
      inLine = true;
      i += 1;
    } else if (c === 47 && code.charCodeAt(i + 1) === 42) {
      inBlock = true;
      i += 1;
    } else if (c === 34 || c === 39 || c === 96) {
      quote = c;
    } else if (c === 40 || c === 91 || c === 123) {
      depth += 1;
    } else if (c === 41 || c === 93 || c === 125) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return null;
}

function splitTopArgs(slice: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote = 0;
  let inBlock = false;
  let inLine = false;
  let start = 0;
  for (let i = 0; i < slice.length; i += 1) {
    const c = slice.charCodeAt(i);
    if (inLine) {
      if (c === 10) inLine = false;
      continue;
    }
    if (inBlock) {
      if (c === 42 && slice.charCodeAt(i + 1) === 47) {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (quote !== 0) {
      if (c === 92) i += 1;
      else if (c === quote) quote = 0;
      continue;
    }
    if (c === 47 && slice.charCodeAt(i + 1) === 47) {
      inLine = true;
      i += 1;
    } else if (c === 47 && slice.charCodeAt(i + 1) === 42) {
      inBlock = true;
      i += 1;
    } else if (c === 34 || c === 39 || c === 96) {
      quote = c;
    } else if (c === 40 || c === 91 || c === 123) {
      depth += 1;
    } else if (c === 41 || c === 93 || c === 125) {
      if (depth > 0) depth -= 1;
    } else if (c === 44 && depth === 0) {
      const part = slice.slice(start, i).trim();
      if (part.length > 0) args.push(part);
      start = i + 1;
    }
  }
  const tail = slice.slice(start).trim();
  if (tail.length > 0) args.push(tail);
  return args;
}

/** Fold `$:` voices into a single `$: stack(...)` (matches Rustel Studio `examples::stacked`). */
export function stackedExample(code: string): string {
  const before: string[] = [];
  const voices: string[] = [];
  for (const raw of code.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("$:")) {
      voices.push(line.slice(2).trim());
    } else if (line.length > 0 && (line[0] === " " || line[0] === "\t") && line.trim().length > 0) {
      if (voices.length > 0) {
        voices[voices.length - 1] += `\n    ${line.trimStart()}`;
      } else {
        before.push(line);
      }
    } else if (line.trim().length === 0 && voices.length > 0) {
      // collapse inner blank lines between folded voices
    } else {
      before.push(line);
    }
  }
  if (voices.length === 0 || (voices.length === 1 && voices[0].startsWith("stack("))) {
    return code;
  }
  const out = before.length > 0 ? `${before.join("\n")}\n` : "";
  const body = voices.map((v, idx) => `  ${v}${idx + 1 < voices.length ? "," : ""}`).join("\n");
  return `${out}$: stack(\n${body}\n)`;
}

/** Expand a single `$: stack(...)` (or bare `stack(...)`) into one `$:` lane per voice. */
export function lanedExample(code: string): string {
  let seam: { lineStart: number; bodyStart: number } | null = null;
  let at = 0;
  for (const raw of code.split("\n")) {
    const trimmed = raw.trimStart();
    if (raw.startsWith("$:")) {
      const rest = raw.slice(2);
      const lead = rest.length - rest.trimStart().length;
      const bodyStart = at + 2 + lead;
      if (code.startsWith("stack(", bodyStart)) {
        if (seam !== null) return code;
        seam = { lineStart: at, bodyStart };
      }
    } else if (trimmed.startsWith("stack(") && raw === trimmed) {
      if (seam !== null) return code;
      seam = { lineStart: at, bodyStart: at };
    }
    at += raw.length + 1;
  }
  if (seam === null) return code;
  const inside = seam.bodyStart + 6;
  const close = matchingClose(code, inside);
  if (close === null) return code;
  const nl = code.indexOf("\n", close + 1);
  const after = nl < 0 ? code.slice(close + 1) : code.slice(close + 1, nl);
  const chain = after.trim();
  if (chain.includes("//")) return code;
  const voices = splitTopArgs(code.slice(inside, close));
  if (voices.length === 0) return code;
  const head = code.slice(0, seam.lineStart);
  const tail = nl < 0 ? "" : code.slice(nl + 1);
  const lanes = voices.map((v) => `$: ${v}${chain}`).join("\n");
  return tail.length > 0 ? `${head}${lanes}\n${tail}` : `${head}${lanes}`;
}

/** Prefix a bare playable score/snippet with `prefix` if it has no top-level label statement. */
export function ensureLabelled(text: string, prefix = "$: "): string {
  if (hasLabelStatement(text)) return text;
  const at = playableStatementStart(text);
  if (at === null) return text;
  return `${text.slice(0, at)}${prefix}${text.slice(at)}`;
}

/**
 * Builds the composite score to preview an example cleanly:
 * - When `playingScore !== null`: layers the example ON TOP of `playingScore` using the
 *   active tempo/clock (stripping example tempo lines, labeling bare score with `score: `,
 *   and labeling bare example with `$: `).
 * - When `playingScore === null`: previews the example standalone at its own tempo.
 */
export function composeExamplePreview(
  playingScore: string | null,
  exampleCode: string,
  bpmHint?: number,
): string {
  const cleanCode = exampleCode.trim();
  if (cleanCode.length === 0) return "";
  if (playingScore !== null && playingScore.trim().length > 0) {
    const block = ensureLabelled(stripTempoLines(cleanCode), "$: ");
    if (block.trim().length === 0) return "";
    const base = ensureLabelled(playingScore, "score: ").replace(/\n+$/, "");
    return `${base}\n// preview\n${block}`;
  }
  const hasExplicitTempo = cleanCode.split("\n").some((l) => isTempoLine(l.trimStart()));
  if (hasExplicitTempo) return cleanCode;
  const cps = namedTempoCps(cleanCode, bpmHint);
  if (cps !== null) return `setcps(${cps.toFixed(4)})\n${cleanCode}`;
  return `setcps(0.5)\n${cleanCode}`;
}

/** Finds a safe top-level insertion offset at/after `caret` so we never split a chain or string. */
function safeInsertOffset(text: string, caret: number): number {
  const clamped = Math.max(0, Math.min(caret, text.length));
  const lineStart = text.lastIndexOf("\n", Math.max(0, clamped - 1)) + 1;
  const lineEndRaw = text.indexOf("\n", clamped);
  const lineEnd = lineEndRaw < 0 ? text.length : lineEndRaw;
  if (text.slice(lineStart, lineEnd).trim() === "") {
    return lineStart;
  }
  // Walk lines from top so Nest depth is exact; stop at first line end >= lineEnd where
  // depth === 0 and the following non-empty line is not a chained `.method()` continuation.
  const lines = text.split("\n");
  const nest = new Nest();
  let at = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const body = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const end = at + raw.length;
    nest.feed(body);
    if (end >= lineEnd && nest.atStatement()) {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx].trim() === "") nextIdx += 1;
      const nextTrim = nextIdx < lines.length ? lines[nextIdx].trimStart() : "";
      if (!nextTrim.startsWith(".")) {
        return end;
      }
    }
    at = end + 1;
  }
  return text.length;
}

export interface InsertExampleResult {
  nextText: string;
  from: number;
  to: number;
  insert: string;
  nextCaret: number;
}

/**
 * Non-destructively inserts an example into `currentText` (NEVER replacing existing score code).
 * Returns minimal diff bounds `[from, to)` + `insert` for a single clean Undoable editor edit.
 */
export function insertExampleIntoScore(
  currentText: string,
  caret: number,
  exampleCode: string,
  opts: { asStack?: boolean; kind?: "music" | "hydra"; bpm?: number } = {},
): InsertExampleResult {
  const kind = opts.kind ?? "music";
  const raw = exampleCode.trim();
  const shaped = kind === "music" ? (opts.asStack ? stackedExample(raw) : lanedExample(raw)) : raw;

  if (currentText.trim().length === 0) {
    const hasTempo = shaped.split("\n").some((l) => isTempoLine(l.trimStart()));
    const cps = !hasTempo && kind === "music" ? namedTempoCps(shaped, opts.bpm) : null;
    const nextText = cps !== null ? `setcps(${cps.toFixed(4)})\n${shaped}` : shaped;
    return {
      nextText,
      from: 0,
      to: currentText.length,
      insert: nextText,
      nextCaret: nextText.length,
    };
  }

  let base = currentText;
  let adjCaret = Math.max(0, Math.min(caret, base.length));
  let snippet = kind === "music" ? stripTempoLines(shaped) : shaped;
  if (kind === "music") {
    snippet = ensureLabelled(snippet, "$: ");
    if (!hasLabelStatement(base)) {
      const startAt = playableStatementStart(base);
      if (startAt !== null) {
        base = `${base.slice(0, startAt)}$: ${base.slice(startAt)}`;
        if (adjCaret >= startAt) adjCaret += 3;
      }
    }
  }

  const insAt = safeInsertOffset(base, adjCaret);
  const before = base.slice(0, insAt);
  const after = base.slice(insAt);
  const prefix = before.length === 0 || before.endsWith("\n") ? "" : "\n";
  const suffix = after.length > 0 && !after.startsWith("\n") ? "\n" : "";
  const nextText = `${before}${prefix}${snippet}${suffix}${after}`;
  const nextCaret = before.length + prefix.length + snippet.length;

  // Minimal common prefix/suffix slice for single Undo snapshot + inline widget stability.
  let from = 0;
  const minLen = Math.min(currentText.length, nextText.length);
  while (from < minLen && currentText.charCodeAt(from) === nextText.charCodeAt(from)) from += 1;
  let oldEnd = currentText.length;
  let newEnd = nextText.length;
  while (
    oldEnd > from &&
    newEnd > from &&
    currentText.charCodeAt(oldEnd - 1) === nextText.charCodeAt(newEnd - 1)
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return {
    nextText,
    from,
    to: oldEnd,
    insert: nextText.slice(from, newEnd),
    nextCaret,
  };
}
