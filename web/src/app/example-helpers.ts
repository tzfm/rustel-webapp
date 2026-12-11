// Pure helpers for Rustel Studio-parity Examples previewing & non-destructive insertion.
// Pulled in by lazy studio-tools only (0 first-load bytes). The docs browser uses the tokenizer.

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

// ── Syntax Coloring for Example Code (Matches Editor & All 16 Studio Themes) ──

export type ExampleTokenKind =
  | "comment"
  | "string"
  | "number"
  | "punctuation"
  | "keyword"
  | "function"
  | "name"
  | "structure";

export interface ExampleCodeSpan {
  text: string;
  kind: ExampleTokenKind | null;
}

const JS_KEYWORDS = new Set(
  "async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return static switch this throw true try typeof undefined var void while yield".split(
    " ",
  ),
);

const PLAIN_STRING_CALLS = new Set(["bank", "scale", "color", "colour", "tune", "samples", "midi"]);

const MINI_STRUCTURE = new Set([..."[]<>(){},|*/!?:@%"]);
const MINI_NUM_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;
const MINI_MARK_RE = /^[~\-._]+$/;

function pushSpan(out: ExampleCodeSpan[], text: string, kind: ExampleTokenKind | null): void {
  if (text.length === 0) return;
  const last = out[out.length - 1];
  if (last !== undefined && last.kind === kind) {
    last.text += text;
  } else {
    out.push({ text, kind });
  }
}

function tokenizeMiniInner(out: ExampleCodeSpan[], inner: string): void {
  let i = 0;
  const n = inner.length;
  while (i < n) {
    const ch = inner[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      const s = i;
      while (
        i < n &&
        (inner[i] === " " || inner[i] === "\t" || inner[i] === "\n" || inner[i] === "\r")
      ) {
        i += 1;
      }
      pushSpan(out, inner.slice(s, i), null);
      continue;
    }
    if (MINI_STRUCTURE.has(ch)) {
      pushSpan(out, ch, "structure");
      i += 1;
      continue;
    }
    const s = i;
    while (
      i < n &&
      inner[i] !== " " &&
      inner[i] !== "\t" &&
      inner[i] !== "\n" &&
      inner[i] !== "\r" &&
      !MINI_STRUCTURE.has(inner[i])
    ) {
      i += 1;
    }
    const word = inner.slice(s, i);
    const kind: ExampleTokenKind = MINI_NUM_RE.test(word)
      ? "number"
      : MINI_MARK_RE.test(word)
        ? "punctuation"
        : "name";
    pushSpan(out, word, kind);
  }
}

/**
 * Tokenizes Strudel/Rustel example code (JS + mini-notation) into theme-aware spans
 * matching `tokens.ts` without pulling a shared chunk into first-load bundles.
 */
export function tokenizeExampleCode(code: string): ExampleCodeSpan[] {
  const out: ExampleCodeSpan[] = [];
  const n = code.length;
  let i = 0;
  let lastCall = "";
  let afterDot = false;

  while (i < n) {
    const c = code.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      const s = i;
      while (
        i < n &&
        (code.charCodeAt(i) === 32 ||
          code.charCodeAt(i) === 9 ||
          code.charCodeAt(i) === 10 ||
          code.charCodeAt(i) === 13)
      ) {
        i += 1;
      }
      pushSpan(out, code.slice(s, i), null);
      continue;
    }
    // Line comment
    if (c === 47 && code.charCodeAt(i + 1) === 47) {
      const nl = code.indexOf("\n", i + 2);
      const end = nl < 0 ? n : nl;
      pushSpan(out, code.slice(i, end), "comment");
      i = end;
      continue;
    }
    // Block comment
    if (c === 47 && code.charCodeAt(i + 1) === 42) {
      const close = code.indexOf("*/", i + 2);
      const end = close < 0 ? n : close + 2;
      pushSpan(out, code.slice(i, end), "comment");
      i = end;
      continue;
    }
    // String / mini-notation literal
    if (c === 34 || c === 39 || c === 96) {
      const q = c;
      let j = i + 1;
      while (j < n) {
        const cj = code.charCodeAt(j);
        if (cj === 92) {
          j += 2;
          continue;
        }
        if (cj === q) {
          j += 1;
          break;
        }
        if (cj === 10 && q !== 96) break;
        j += 1;
      }
      const raw = code.slice(i, j);
      const isMini = q !== 39 && !PLAIN_STRING_CALLS.has(lastCall);
      if (isMini && raw.length >= 2 && raw.charCodeAt(raw.length - 1) === q) {
        pushSpan(out, raw[0], "string");
        tokenizeMiniInner(out, raw.slice(1, -1));
        pushSpan(out, raw[raw.length - 1], "string");
      } else {
        pushSpan(out, raw, "string");
      }
      i = j;
      afterDot = false;
      continue;
    }
    // Number
    if (
      (c >= 48 && c <= 57) ||
      (c === 46 && code.charCodeAt(i + 1) >= 48 && code.charCodeAt(i + 1) <= 57)
    ) {
      let j = i + 1;
      if (c === 48 && (code.charCodeAt(j) | 32) === 120) {
        j += 1;
        while (j < n && /[0-9a-fA-F]/.test(code[j])) j += 1;
      } else {
        while (j < n && code.charCodeAt(j) >= 48 && code.charCodeAt(j) <= 57) j += 1;
        if (
          code.charCodeAt(j) === 46 &&
          code.charCodeAt(j + 1) >= 48 &&
          code.charCodeAt(j + 1) <= 57
        ) {
          j += 2;
          while (j < n && code.charCodeAt(j) >= 48 && code.charCodeAt(j) <= 57) j += 1;
        }
      }
      pushSpan(out, code.slice(i, j), "number");
      i = j;
      afterDot = false;
      continue;
    }
    // Identifier / keyword / function / label
    if (isIdentChar(c) && !(c >= 48 && c <= 57)) {
      let j = i + 1;
      while (j < n && isIdentChar(code.charCodeAt(j))) j += 1;
      const word = code.slice(i, j);
      let k = j;
      while (k < n && (code.charCodeAt(k) === 32 || code.charCodeAt(k) === 9)) k += 1;
      const nextCh = code.charCodeAt(k);
      let kind: ExampleTokenKind | null = null;
      if (!afterDot && nextCh === 58) {
        kind = "keyword";
      } else if (!afterDot && JS_KEYWORDS.has(word)) {
        kind = "keyword";
      } else if (nextCh === 40) {
        kind = "function";
        lastCall = word;
      } else if (afterDot) {
        kind = "function";
      }
      pushSpan(out, word, kind);
      i = j;
      afterDot = false;
      continue;
    }
    // Punctuation & operators
    const ch = code[i];
    if (ch === ".") {
      afterDot = true;
      pushSpan(out, ch, "punctuation");
    } else if (".()[]{}<>*!@/:,=>+-".includes(ch)) {
      if (ch === ")") lastCall = "";
      afterDot = false;
      pushSpan(out, ch, "punctuation");
    } else {
      afterDot = false;
      pushSpan(out, ch, null);
    }
    i += 1;
  }
  return out;
}

// ── Live Example Preview Progress (Loading, Samples, Count-In, Cycle Bar) ─────

export type PreviewPhase = "loading" | "audio-locked" | "samples" | "countin" | "playing" | "hydra";

export interface PreviewProgressInput {
  kind: "music" | "hydra";
  layered: boolean;
  audio: string | null;
  playing: boolean;
  generation: number;
  startGen: number;
  frame: number;
  startFrame: number;
  cycle: number | null;
  elapsedMs: number;
  loadingSamples: readonly string[];
  loadedCount: number;
  failedCount: number;
  landed: boolean;
  countInTarget: number | null;
}

export interface PreviewProgressState {
  phase: PreviewPhase;
  label: string;
  btnText: string;
  /** 0..1 determinate fill, or -1 for indeterminate shimmer animation. */
  fraction: number;
  /** 0..1 bar playhead once playing, or -1 otherwise. */
  beatPos: number;
  nextLanded: boolean;
  nextCountInTarget: number | null;
}

export function computePreviewProgress(inp: PreviewProgressInput): PreviewProgressState {
  if (inp.kind === "hydra") {
    return {
      phase: "hydra",
      label: "hydra backdrop",
      btnText: "■ stop",
      fraction: 1,
      beatPos: -1,
      nextLanded: true,
      nextCountInTarget: null,
    };
  }
  if (inp.audio !== null && inp.audio !== "running") {
    return {
      phase: "audio-locked",
      label: "tap banner above to enable audio",
      btnText: "◌ unlock…",
      fraction: -1,
      beatPos: -1,
      nextLanded: false,
      nextCountInTarget: null,
    };
  }
  const loadingCount = inp.loadingSamples.length;
  if (loadingCount > 0) {
    const total = inp.loadedCount + loadingCount;
    const rawName = inp.loadingSamples[0] ?? "";
    const shortName = rawName.split(":")[0] || rawName;
    const label =
      total > 1
        ? `loading ${inp.loadedCount}/${total} (${shortName})…`
        : `loading ${shortName || "sample"}…`;
    const btnText =
      total > 1 && inp.loadedCount > 0 ? `◌ ${inp.loadedCount}/${total}` : "◌ loading…";
    const fraction =
      inp.loadedCount > 0 ? Math.max(0.12, Math.min(0.95, inp.loadedCount / total)) : -1;
    return {
      phase: "samples",
      label,
      btnText,
      fraction,
      beatPos: -1,
      nextLanded: inp.landed,
      nextCountInTarget: inp.countInTarget,
    };
  }

  const cutOver = inp.layered
    ? inp.generation > inp.startGen || inp.elapsedMs >= 1800
    : inp.playing &&
      (inp.generation > inp.startGen || inp.frame > inp.startFrame || inp.elapsedMs >= 1800);

  if (!cutOver) {
    return {
      phase: "loading",
      label: inp.layered ? "queuing over score…" : "starting preview…",
      btnText: "◌ loading…",
      fraction: -1,
      beatPos: -1,
      nextLanded: false,
      nextCountInTarget: null,
    };
  }

  let landed = inp.landed;
  let target = inp.countInTarget;
  if (!landed && inp.playing && inp.cycle !== null && Number.isFinite(inp.cycle)) {
    const cyc = inp.cycle;
    const frac = ((cyc % 1) + 1) % 1;
    if (target === null) {
      if (frac <= 0.03 || frac >= 0.98) {
        landed = true;
      } else {
        target = Math.ceil(cyc);
      }
    }
    if (!landed && target !== null) {
      if (cyc >= target) {
        landed = true;
      } else {
        const rem = Math.max(0, target - cyc);
        const beats = Math.max(1, Math.min(4, Math.ceil(rem * 4)));
        return {
          phase: "countin",
          label: `joining in ${beats}…`,
          btnText: `■ in ${beats}`,
          fraction: Math.max(0.06, Math.min(0.98, 1 - rem)),
          beatPos: -1,
          nextLanded: false,
          nextCountInTarget: target,
        };
      }
    }
  } else if (!landed) {
    landed = true;
  }

  const beatPos =
    inp.playing && inp.cycle !== null && Number.isFinite(inp.cycle)
      ? ((inp.cycle % 1) + 1) % 1
      : -1;
  const failPrefix = inp.failedCount > 0 ? `${inp.failedCount} sound failed · ` : "";
  const mode = inp.layered ? "playing over score" : "standalone";
  return {
    phase: "playing",
    label: `${failPrefix}${mode}`,
    btnText: "■ stop",
    fraction: 1,
    beatPos,
    nextLanded: true,
    nextCountInTarget: target,
  };
}
