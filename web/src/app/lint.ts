// Fast client-side multi-diagnostic background linter for Strudel / Rustel scores
// plus HiDPI canvas wavy squiggle painter (zero first-load bytes, zero inline styles).
//
// Checks without interrupting playback:
// - Unclosed strings/templates and unmatched (), [], {} delimiters
// - Unbalanced mini-notation brackets ([], <>, ()) inside pattern strings
// - Unknown sound & bank names with closest-name suggestions (Levenshtein, #366 parity)
// - Unknown scale & chord names with closest-name suggestions
// - Sample numbers that a sound does not have, words that are no note, unknown LFO shapes
// - Invalid slider(val, min, max, step) bounds/step & out-of-range orbit() literals
// - Hydra pictures that the web app does not load

import type { RawLintDiag, SampleCatalogEntry } from "../protocol.ts";
import { editDistance } from "./edit-distance.ts";
import type { OverlayMetrics } from "./editor.ts";
import { readScaleName, readScaleNames } from "./scale-name.ts";
import { appliedBanks, replacesSampleNumber, type SoundLibrary } from "./sound-library.ts";

export type DiagnosticSeverity = "error" | "warning";

export interface LintDiagnostic {
  severity: DiagnosticSeverity;
  message: string;
  /** From 1, and 0 when the engine gives the error no place in the text. */
  line: number;
  column: number; // 1-based
  from: number; // UTF-16 offset
  to: number; // UTF-16 offset
  source: "lint" | "engine";
}

export interface LintCatalog {
  library?: SoundLibrary;
  sounds: ReadonlySet<string>;
  soundList: readonly string[];
  banks: ReadonlySet<string>;
  bankList: readonly string[];
  scales: ReadonlySet<string>;
  scaleList: readonly string[];
  chords: ReadonlySet<string>;
  chordList: readonly string[];
}

/** The LFO shapes of a filter and of a wavetable. A number picks a shape too. */
const SHAPE_CALLEES = new Set(["lpshape", "hpshape", "bpshape", "wtshape", "warpshape"]);
const SHAPES = ["tri", "triangle", "sine", "ramp", "saw", "square"];

const MINI_CALLEES = new Set([
  "s",
  "sound",
  "note",
  "n",
  "chord",
  "freq",
  "struct",
  "mask",
  "euclid",
  "scale",
  "gain",
  "pan",
  "lpf",
  "hpf",
  "bpf",
  "speed",
  "cut",
  "orbit",
  ...SHAPE_CALLEES,
]);
// A dash belongs to the symbol, as in `C-7`, so `F-mM7` is checked whole.
const CHORD_TOKEN_RE = /\b([A-Ga-g][#b]?)([^\s<>[\](),*@!/~]*)/g;
const NUM_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;
const TAKE_RE = /:[\w#.^-]+/y;
const SAMPLE_NUMBER_RE = /^-?(?:\d+|\d*\.\d+)$/;
/** What stands between the operators of mini-notation. */
const MINI_WORD_RE = /[^\s<>[\]{}(),|*/!?@%~]+/g;
const NOTE_RE = /^[a-gA-G][#bsf]*-?\d*$/;
/** The name of a lane, before its colon. */
const LABEL_RE = /^\s*[\w$]+\s*$/;

/** Hydra input that stays empty here, with the reason. The score plays on. */
const NATIVE_HYDRA_INPUT = new Map([
  ["initImage", "the web app loads no image for Hydra"],
  ["initVideo", "the web app loads no video for Hydra"],
  ["feedStrudel", "the web app has no terminal picture"],
]);
/** What follows such a name when it asks for the picture. */
const HYDRA_INPUT_USE_RE = /\s*(?:\(|:(?!\s*(?:0|false)\b))/y;

const lowerCache = new WeakMap<readonly string[], string[]>();

function isSpaceCode(c: number): boolean {
  return c === 32 || c === 9 || (c >= 10 && c <= 13);
}

function isIdentStart(c: number): boolean {
  const low = c | 32;
  return (low >= 97 && low <= 122) || c === 95;
}

function isIdentCont(c: number): boolean {
  const low = c | 32;
  return (low >= 97 && low <= 122) || (c >= 48 && c <= 57) || c === 95;
}

/** Finds the closest candidate name within bounded Levenshtein distance. */
export function suggestClosest(query: string, candidates: readonly string[]): string | null {
  const q = query.toLowerCase();
  const qLen = q.length;
  if (qLen < 2 || candidates.length === 0) return null;
  let lowers = lowerCache.get(candidates);
  if (lowers === undefined || lowers.length !== candidates.length) {
    lowers = new Array<string>(candidates.length);
    for (let i = 0; i < candidates.length; i += 1) lowers[i] = candidates[i].toLowerCase();
    lowerCache.set(candidates, lowers);
  }
  const maxDist = Math.max(1, Math.min(4, Math.floor(qLen / 2)));
  const q0 = q.charCodeAt(0);
  let best: string | null = null;
  let bestDist = maxDist + 1;
  for (let i = 0; i < candidates.length; i += 1) {
    const cl = lowers[i];
    if (Math.abs(cl.length - qLen) >= bestDist) continue;
    if (cl === q) return null;
    const d = editDistance(q, cl, bestDist - 1);
    if (d < bestDist) {
      bestDist = d;
      best = candidates[i];
      if (d === 1 && cl.charCodeAt(0) === q0) break;
    }
  }
  return best;
}

function offsetToLineCol(starts: readonly number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: Math.max(1, offset - starts[lo] + 1) };
}

interface StringCall {
  callee: string;
  isMethod: boolean;
  isSoleArg: boolean;
  stmtId: number;
  contentStart: number;
  contentEnd: number;
}

interface RawCallArg {
  start: number;
  end: number;
  arg: string;
}

interface ScanResult {
  starts: number[];
  stringCalls: StringCall[];
  sliderCalls: RawCallArg[];
  orbitCalls: RawCallArg[];
  hasCustomSamples: boolean;
  bankStmts: Set<number>;
}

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

/** Single-pass structural + call scanner: builds line starts, checks delimiter/string balance,
 * and collects string/slider/orbit call sites without comment-stripping copies or backtracking regexes. */
function scanScore(text: string, diags: LintDiagnostic[]): ScanResult {
  const len = text.length;
  const starts = [0];
  const stack: { ch: number; pos: number }[] = [];
  const tmplBraceDepths: { depth: number; open: number }[] = [];
  const stringCalls: StringCall[] = [];
  const sliderCalls: RawCallArg[] = [];
  const orbitCalls: RawCallArg[] = [];
  const bankStmts = new Set<number>();
  let hasCustomSamples = false;
  let stmtId = 0;
  let blankLinePending = false;
  let regexAllowed = true;
  let i = 0;

  const scanString = (open: number, q: number, resumingTemplate: boolean) => {
    let closed = false;
    let hasInterp = resumingTemplate;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 92) {
        if (i + 1 < len && text.charCodeAt(i + 1) === 10) starts.push(i + 2);
        i += 2;
        continue;
      }
      if (q === 96 && ch === 36 && i + 1 < len && text.charCodeAt(i + 1) === 123) {
        hasInterp = true;
        tmplBraceDepths.push({ depth: stack.length, open });
        stack.push({ ch: 123, pos: i + 1 });
        i += 2;
        regexAllowed = true;
        return;
      }
      if (ch === q) {
        i += 1;
        closed = true;
        break;
      }
      if (ch === 10) {
        if (q !== 96) break;
        starts.push(i + 1);
      }
      i += 1;
    }
    regexAllowed = false;
    if (resumingTemplate) {
      if (!closed && open >= 0) {
        const lc = offsetToLineCol(starts, open);
        diags.push({
          severity: "error",
          message: "unclosed template literal (`)",
          line: lc.line,
          column: lc.col,
          from: open,
          to: Math.min(len, open + 1),
          source: "lint",
        });
      }
      return;
    }
    if (!closed) {
      const lc = offsetToLineCol(starts, open);
      diags.push({
        severity: "error",
        message: `unclosed string literal (${text[open]})`,
        line: lc.line,
        column: lc.col,
        from: open,
        to: Math.min(len, open + 1),
        source: "lint",
      });
    } else if (!hasInterp) {
      let p = open - 1;
      while (p >= 0 && isSpaceCode(text.charCodeAt(p))) p -= 1;
      if (p >= 0 && text.charCodeAt(p) === 40) {
        p -= 1;
        while (p >= 0 && isSpaceCode(text.charCodeAt(p))) p -= 1;
        const idEnd = p + 1;
        while (p >= 0 && isIdentCont(text.charCodeAt(p))) p -= 1;
        const idStart = p + 1;
        if (idEnd > idStart && isIdentStart(text.charCodeAt(idStart))) {
          const callee = text.slice(idStart, idEnd);
          if (callee === "bank" || MINI_CALLEES.has(callee)) {
            let dotPos = idStart - 1;
            while (dotPos >= 0 && isSpaceCode(text.charCodeAt(dotPos))) dotPos -= 1;
            const isMethod = dotPos >= 0 && text.charCodeAt(dotPos) === 46;
            let after = i;
            while (after < len && isSpaceCode(text.charCodeAt(after))) after += 1;
            const isSoleArg = after < len && text.charCodeAt(after) === 41;
            stringCalls.push({
              callee,
              isMethod,
              isSoleArg,
              stmtId,
              contentStart: open + 1,
              contentEnd: i - 1,
            });
          }
        }
      }
    }
  };

  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      starts.push(i + 1);
      if (blankLinePending && stack.length === 0) stmtId += 1;
      blankLinePending = true;
      i += 1;
      continue;
    }
    if (isSpaceCode(c)) {
      i += 1;
      continue;
    }
    blankLinePending = false;
    if (c === 47) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        const nl = text.indexOf("\n", i + 2);
        if (nl < 0) break;
        starts.push(nl + 1);
        i = nl + 1;
        blankLinePending = true;
        continue;
      }
      if (next === 42) {
        const open = i;
        const close = text.indexOf("*/", i + 2);
        const end = close < 0 ? len : close + 2;
        let nl = text.indexOf("\n", i + 2);
        while (nl >= 0 && nl < end) {
          starts.push(nl + 1);
          nl = text.indexOf("\n", nl + 1);
        }
        if (close < 0) {
          const lc = offsetToLineCol(starts, open);
          diags.push({
            severity: "error",
            message: "unclosed block comment /*",
            line: lc.line,
            column: lc.col,
            from: open,
            to: Math.min(len, open + 2),
            source: "lint",
          });
        }
        i = end;
        continue;
      }
      if (regexAllowed) {
        i += 1;
        let inClass = false;
        while (i < len) {
          const rc = text.charCodeAt(i);
          if (rc === 10) break;
          if (rc === 92) {
            if (i + 1 < len && text.charCodeAt(i + 1) === 10) {
              i += 1;
              break;
            }
            i += 2;
            continue;
          }
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === 47 && !inClass) {
            i += 1;
            while (i < len && (text.charCodeAt(i) | 32) >= 97 && (text.charCodeAt(i) | 32) <= 122) {
              i += 1;
            }
            break;
          }
          i += 1;
        }
        regexAllowed = false;
        continue;
      }
    }
    if (c === 34 || c === 39 || c === 96) {
      const open = i;
      i += 1;
      scanString(open, c, false);
      continue;
    }
    if (isIdentStart(c)) {
      const idStart = i;
      i += 1;
      while (i < len && isIdentCont(text.charCodeAt(i))) i += 1;
      const idLen = i - idStart;
      const name = text.slice(idStart, i);
      regexAllowed = REGEX_KEYWORDS.has(name);
      const nativeInput = NATIVE_HYDRA_INPUT.get(name);
      HYDRA_INPUT_USE_RE.lastIndex = i;
      if (nativeInput !== undefined && HYDRA_INPUT_USE_RE.test(text)) {
        const lc = offsetToLineCol(starts, idStart);
        diags.push({
          severity: "warning",
          message: `${name} works only in native rustel: ${nativeInput}`,
          line: lc.line,
          column: lc.col,
          from: idStart,
          to: i,
          source: "lint",
        });
      }
      if (idLen === 7 || idLen === 6 || idLen === 5 || idLen === 4 || idLen === 1) {
        let p = i;
        while (p < len && isSpaceCode(text.charCodeAt(p))) p += 1;
        if (p < len && text.charCodeAt(p) === 40) {
          if (name === "samples") {
            hasCustomSamples = true;
          } else if (name === "bank" || name === "orbit" || name === "o") {
            let dp = idStart - 1;
            while (dp >= 0 && isSpaceCode(text.charCodeAt(dp))) dp -= 1;
            if (dp >= 0 && text.charCodeAt(dp) === 46) {
              if (name === "bank") {
                bankStmts.add(stmtId);
              } else {
                const close = text.indexOf(")", p + 1);
                if (close > p + 1) {
                  const raw = text.slice(p + 1, close).trim();
                  if (NUM_LITERAL_RE.test(raw)) {
                    orbitCalls.push({ start: dp, end: close + 1, arg: raw });
                  }
                }
              }
            }
          } else if (name === "slider") {
            let q = p + 1;
            let clean = true;
            while (q < len) {
              const ch = text.charCodeAt(q);
              if (ch === 41) break;
              if (ch === 40 || ch === 34 || ch === 39 || ch === 96) {
                clean = false;
                break;
              }
              q += 1;
            }
            if (clean && q < len && q > p + 1) {
              sliderCalls.push({ start: idStart, end: q + 1, arg: text.slice(p + 1, q).trim() });
            }
          }
        }
      }
      continue;
    }
    if (c >= 48 && c <= 57) {
      while (i < len && (isIdentCont(text.charCodeAt(i)) || text.charCodeAt(i) === 46)) i += 1;
      regexAllowed = false;
      continue;
    }
    if (c === 40 || c === 91 || c === 123) {
      stack.push({ ch: c, pos: i });
      regexAllowed = true;
    } else if (c === 41 || c === 93 || c === 125) {
      const expected = c === 41 ? 40 : c === 93 ? 91 : 123;
      const top = stack[stack.length - 1];
      if (top !== undefined && top.ch === expected) {
        stack.pop();
        if (
          c === 125 &&
          tmplBraceDepths.length > 0 &&
          tmplBraceDepths[tmplBraceDepths.length - 1].depth === stack.length
        ) {
          const tmpl = tmplBraceDepths.pop() as { depth: number; open: number };
          i += 1;
          scanString(tmpl.open, 96, true);
          continue;
        }
      } else {
        const lc = offsetToLineCol(starts, i);
        diags.push({
          severity: "error",
          message: `unexpected closing '${text[i]}'`,
          line: lc.line,
          column: lc.col,
          from: i,
          to: i + 1,
          source: "lint",
        });
      }
      regexAllowed = false;
    } else {
      const isLabel = c === 58 && LABEL_RE.test(text.slice(starts[starts.length - 1], i));
      if ((c === 59 || isLabel) && stack.length === 0) stmtId += 1;
      regexAllowed =
        c === 61 ||
        c === 44 ||
        c === 59 ||
        c === 58 ||
        c === 33 ||
        c === 63 ||
        c === 38 ||
        c === 124 ||
        c === 94 ||
        c === 126 ||
        c === 43 ||
        c === 45 ||
        c === 42 ||
        c === 37 ||
        c === 60 ||
        c === 62;
    }
    i += 1;
  }

  for (let s = 0; s < stack.length && s < 4; s += 1) {
    const unclosed = stack[s];
    const lc = offsetToLineCol(starts, unclosed.pos);
    diags.push({
      severity: "error",
      message: `unclosed '${String.fromCharCode(unclosed.ch)}'`,
      line: lc.line,
      column: lc.col,
      from: unclosed.pos,
      to: unclosed.pos + 1,
      source: "lint",
    });
  }

  return { starts, stringCalls, sliderCalls, orbitCalls, hasCustomSamples, bankStmts };
}

/** Checks mini-notation bracket balance inside a pattern string literal. */
function checkMiniBalance(
  text: string,
  contentStart: number,
  contentEnd: number,
  starts: readonly number[],
  diags: LintDiagnostic[],
): void {
  const stack: { ch: number; pos: number }[] = [];
  for (let i = contentStart; i < contentEnd; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 91 || c === 60 || c === 40) {
      stack.push({ ch: c, pos: i });
    } else if (c === 93 || c === 62 || c === 41) {
      const want = c === 93 ? 91 : c === 62 ? 60 : 40;
      const top = stack[stack.length - 1];
      if (top !== undefined && top.ch === want) {
        stack.pop();
      } else {
        const lc = offsetToLineCol(starts, i);
        diags.push({
          severity: "error",
          message: `unmatched mini-notation '${text[i]}'`,
          line: lc.line,
          column: lc.col,
          from: i,
          to: i + 1,
          source: "lint",
        });
      }
    }
  }
  for (let s = 0; s < stack.length && s < 2; s += 1) {
    const u = stack[s];
    const lc = offsetToLineCol(starts, u.pos);
    diags.push({
      severity: "error",
      message: `unclosed mini-notation '${String.fromCharCode(u.ch)}'`,
      line: lc.line,
      column: lc.col,
      from: u.pos,
      to: u.pos + 1,
      source: "lint",
    });
  }
}

/** Visits clean word tokens in `text[contentStart..contentEnd]` without regex allocations.
 * `take` is what follows the word and a colon, as the 3 of `bd:3`. */
function forEachMiniWord(
  text: string,
  contentStart: number,
  contentEnd: number,
  fn: (word: string, from: number, to: number, take: string) => void,
): void {
  let i = contentStart;
  while (i < contentEnd) {
    const c = text.charCodeAt(i);
    if (!isIdentCont(c)) {
      i += 1;
      continue;
    }
    const start = i;
    let hasLetter = (c | 32) >= 97 && (c | 32) <= 122;
    i += 1;
    while (i < contentEnd) {
      const k = text.charCodeAt(i);
      if (isIdentCont(k) || k === 45) {
        if ((k | 32) >= 97 && (k | 32) <= 122) hasLetter = true;
        i += 1;
      } else break;
    }
    const wordEnd = i;
    if (text.charCodeAt(i) === 58) {
      TAKE_RE.lastIndex = i;
      if (TAKE_RE.test(text)) i = TAKE_RE.lastIndex;
    }
    if (!hasLetter) continue;
    const wLen = wordEnd - start;
    if (wLen === 1) {
      if (c === 95 || c === 120 || c === 111) continue;
    }
    fn(text.slice(start, wordEnd), start, wordEnd, text.slice(wordEnd + 1, i));
  }
}

/** Runs fast background static checks over `text` using `catalog`. */
export function lintScore(text: string, catalog: LintCatalog | null): LintDiagnostic[] {
  const diags: LintDiagnostic[] = [];
  if (text.trim().length === 0) return diags;

  const { starts, stringCalls, sliderCalls, orbitCalls, hasCustomSamples, bankStmts } = scanScore(
    text,
    diags,
  );
  const warn = (message: string, from: number, to: number) => {
    const { line, col } = offsetToLineCol(starts, from);
    diags.push({ severity: "warning", message, line, column: col, from, to, source: "lint" });
  };

  // Mini-notation balance
  for (let i = 0; i < stringCalls.length; i += 1) {
    const sc = stringCalls[i];
    if (sc.callee !== "bank") {
      checkMiniBalance(text, sc.contentStart, sc.contentEnd, starts, diags);
    }
  }

  // slider(val, min, max, step) validation
  for (let i = 0; i < sliderCalls.length; i += 1) {
    const sc = sliderCalls[i];
    const args = sc.arg.split(",").map((a) => a.trim());
    if (args.length >= 3 && args[1] !== "" && args[2] !== "") {
      const min = Number(args[1]);
      const max = Number(args[2]);
      if (Number.isFinite(min) && Number.isFinite(max) && min >= max) {
        warn(`slider min (${min}) must be less than max (${max})`, sc.start, sc.end);
      }
    }
    if (args.length >= 4 && args[3] !== "") {
      const step = Number(args[3]);
      if (Number.isFinite(step) && step <= 0) {
        warn(`slider step (${step}) must be greater than 0`, sc.start, sc.end);
      }
    }
  }

  // orbit(n) bounds check (0..15)
  for (let i = 0; i < orbitCalls.length; i += 1) {
    const oc = orbitCalls[i];
    const n = Number(oc.arg);
    if (Number.isFinite(n) && (n < 0 || n > 15 || !Number.isInteger(n))) {
      const lc = offsetToLineCol(starts, oc.start);
      diags.push({
        severity: "error",
        message: `orbit ${oc.arg} is outside the orbits 0 to 15`,
        line: lc.line,
        column: lc.col,
        from: oc.start,
        to: oc.end,
        source: "lint",
      });
    }
  }

  // The words of a note and of an LFO shape
  for (const { callee, isSoleArg, contentStart, contentEnd } of stringCalls) {
    const isNote = callee === "note";
    if (!isSoleArg || !(isNote || SHAPE_CALLEES.has(callee))) continue;
    for (const { 0: found, index } of text.slice(contentStart, contentEnd).matchAll(MINI_WORD_RE)) {
      const word = isNote ? found.split(":")[0] : found;
      if (/^[-_.]+$|\.\.|[^\w#.:-]|^:|:$/.test(word) || !Number.isNaN(Number(word))) continue;
      if (isNote ? NOTE_RE.test(word) : SHAPES.includes(word)) continue;
      const shapes = `use ${SHAPES.slice(1).join(", ")} or a number`;
      const from = contentStart + index;
      warn(
        isNote ? `not a note: "${word}"` : `unknown ${callee} "${word}": ${shapes}`,
        from,
        from + word.length,
      );
    }
  }

  if (catalog === null) return diags;

  // Deduplicate fuzzy suggestion lookups when the same typo repeats across lanes.
  const hintCache = new Map<string, string | null>();
  const cachedSuggest = (bucket: string, query: string, list: readonly string[]): string | null => {
    const key = `${bucket}\0${query}`;
    let hit = hintCache.get(key);
    if (hit === undefined) {
      hit = suggestClosest(query, list);
      hintCache.set(key, hit);
    }
    return hit;
  };

  // After its last sample a sound starts again at 0. A pitched sample goes by the note, and the
  // number of a General MIDI sound picks a font.
  const checkTake = (word: string, from: number, take: string, sound?: SampleCatalogEntry) => {
    if (!sound || take === "" || take === "-" || take.includes("..")) return;
    const { name, count, kind, pitched } = sound;
    const to = from + word.length + 1 + take.length;
    const n = Number(take);
    if (!SAMPLE_NUMBER_RE.test(take) || !Number.isFinite(n)) {
      warn(`"${take}" is not a sample number: ${word}:0, ${word}:1 …`, from, to);
    } else if ((kind === "gm" || !pitched) && count > 0) {
      const index = ((Math.round(n) % count) + count) % count;
      if (index === n) return;
      const has = count > 1 ? `${count} samples: ${name}:0 … ${name}:${count - 1}` : "1 sample";
      const plays = `${name}:${index}`;
      warn(`${word}:${take} plays ${plays} ("${name}" has ${has})`, from, to);
    }
  };

  const checkSoundsBase = !hasCustomSamples && catalog.sounds.size > 0;
  const checkBanks = !hasCustomSamples && catalog.banks.size > 0;
  const checkScales = catalog.scales.size > 0;
  const checkChords = catalog.chords.size > 0;

  for (let i = 0; i < stringCalls.length; i += 1) {
    const sc = stringCalls[i];
    if (!sc.isSoleArg) continue;
    const { callee, isMethod, stmtId, contentStart, contentEnd } = sc;

    if (checkSoundsBase && (callee === "s" || callee === "sound")) {
      const banks = appliedBanks(text, contentEnd + 1);
      const replaced = replacesSampleNumber(text, contentEnd + 1);
      const library = catalog.library;
      if (banks.length && library) {
        if (text.slice(contentStart, contentEnd).includes("..")) continue;
        forEachMiniWord(text, contentStart, contentEnd, (word, from, to, take) => {
          if (library.synths.has(word.toLowerCase())) return;
          for (const bank of banks) {
            if (!catalog.banks.has(bank.toLowerCase())) continue;
            const sound = library.sound(bank, word);
            if (sound) {
              if (!replaced) checkTake(word, from, take, sound);
              continue;
            }
            const { line, col } = offsetToLineCol(starts, from);
            diags.push({
              severity: "error",
              message: `bank "${bank}" has no sample "${word}"`,
              line,
              column: col,
              from,
              to,
              source: "lint",
            });
          }
        });
        continue;
      }
      if (bankStmts.has(stmtId)) continue;
      forEachMiniWord(text, contentStart, contentEnd, (word, from, to, take) => {
        const low = word.toLowerCase();
        if (catalog.sounds.has(low)) {
          if (!replaced) checkTake(word, from, take, library?.sound("", low));
          return;
        }
        const hint = cachedSuggest("s", low, catalog.soundList);
        warn(
          hint ? `unknown sound "${word}" — did you mean "${hint}"?` : `unknown sound "${word}"`,
          from,
          to,
        );
      });
    } else if (checkBanks && isMethod && callee === "bank") {
      forEachMiniWord(text, contentStart, contentEnd, (word, from, to) => {
        const low = word.toLowerCase();
        if (catalog.banks.has(low)) return;
        const hint = cachedSuggest("b", low, catalog.bankList);
        warn(
          hint ? `unknown bank "${word}" — did you mean "${hint}"?` : `unknown bank "${word}"`,
          from,
          to,
        );
      });
    } else if (checkScales && isMethod && callee === "scale") {
      const content = text.slice(contentStart, contentEnd);
      const plain = text[contentStart - 1] === "'";
      const spaced = content.trim();
      const joined = spaced.replace(/\s+/g, ":");
      if (!plain && joined !== spaced && catalog.scales.has(readScaleName(joined).name)) {
        const from = contentStart + content.indexOf(spaced);
        warn(
          `scale name "${spaced}" cannot contain spaces — use "${joined}"`,
          from,
          from + spaced.length,
        );
        continue;
      }
      for (const { name, from, to } of readScaleNames(content, plain)) {
        if (name === "" || catalog.scales.has(name)) continue;
        const hint = cachedSuggest("sc", name, catalog.scaleList);
        const written = content.slice(from, to);
        warn(
          hint
            ? `unknown scale "${written}" — did you mean "${hint.replaceAll(" ", ":")}"?`
            : `unknown scale "${written}"`,
          contentStart + from,
          contentStart + to,
        );
      }
    } else if (checkChords && callee === "chord") {
      const content = text.slice(contentStart, contentEnd);
      CHORD_TOKEN_RE.lastIndex = 0;
      for (const cm of content.matchAll(CHORD_TOKEN_RE)) {
        const quality = cm[2];
        if (quality === "" || catalog.chords.has(quality)) continue;
        const hint = cachedSuggest("ch", quality, catalog.chordList);
        const from = contentStart + (cm.index ?? 0);
        warn(
          hint
            ? `unknown chord "${cm[0]}" — did you mean "${cm[1]}${hint}"?`
            : `unknown chord "${cm[0]}"`,
          from,
          from + cm[0].length,
        );
      }
    }
  }

  diags.sort((a, b) => a.from - b.from || (a.severity === "error" ? -1 : 1));
  return diags.slice(0, 64);
}

function utf8ByteToUtf16(text: string, byteOffset: number): number {
  let bytes = 0;
  let at = 0;
  while (at < text.length && bytes < byteOffset) {
    const code = text.codePointAt(at) as number;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    at += code > 0xffff ? 2 : 1;
  }
  return at;
}

/** Converts UTF-8 byte diagnostics from `transpiler.wasm` `tp_lint` into editor UTF-16 diagnostics. */
export function convertRawLintDiags(text: string, raw: readonly RawLintDiag[]): LintDiagnostic[] {
  if (raw.length === 0) return [];
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return raw.map((r) => {
    const from = Math.min(text.length, utf8ByteToUtf16(text, Math.max(0, r.o)));
    const to =
      r.e !== undefined
        ? Math.max(from, Math.min(text.length, utf8ByteToUtf16(text, Math.max(0, r.e))))
        : Math.min(text.length, from + 1);
    const lc = offsetToLineCol(starts, from);
    return {
      severity: "error",
      message: r.m,
      line: lc.line,
      column: lc.col,
      from,
      to,
      source: "lint",
    };
  });
}

let cachedSquiggleTheme = "";
let cachedErrColor = "#ff6b6b";
let cachedWarnColor = "#f2cc60";

function squiggleColors(): [string, string] {
  if (typeof document === "undefined") return [cachedErrColor, cachedWarnColor];
  const theme = document.documentElement.getAttribute("data-theme") ?? "dark";
  if (theme !== cachedSquiggleTheme) {
    cachedSquiggleTheme = theme;
    const cs = getComputedStyle(document.documentElement);
    cachedErrColor = cs.getPropertyValue("--editor-error").trim() || "#ff6b6b";
    cachedWarnColor = cs.getPropertyValue("--warn").trim() || "#f2cc60";
  }
  return [cachedErrColor, cachedWarnColor];
}

/** Paints crisp wavy theme-aware error/warning diagnostic squiggles in at most 2 batched strokes. */
export function paintDiagnosticSquiggles(
  m: OverlayMetrics,
  diagnostics: readonly LintDiagnostic[],
): void {
  if (diagnostics.length === 0) return;
  const [errCol, warnCol] = squiggleColors();
  const { ctx, width, height, gutterW, ox, oy, padX, padY, charW, lineH, lineCount } = m;
  ctx.save();
  ctx.lineWidth = 1.4;
  const step = 3.5;

  for (let pass = 0; pass < 2; pass += 1) {
    const wantErr = pass === 0;
    let started = false;
    for (let i = 0; i < diagnostics.length; i += 1) {
      const d = diagnostics[i];
      if (d.line === 0 || (d.severity === "error") !== wantErr) continue;
      const firstLn = Math.max(0, Math.min(lineCount - 1, d.line - 1));
      for (let ln = firstLn; ln < lineCount; ln += 1) {
        const lineStart = m.lineStart(ln);
        if (ln > firstLn && lineStart >= d.to) break;
        const lineText = m.lineText(ln);
        if (ln > firstLn && lineText.trim().length === 0) continue;
        const lineEnd = lineStart + lineText.length;
        const c0 = ln === firstLn ? Math.max(0, Math.min(lineText.length, d.from - lineStart)) : 0;
        const rawC1 = d.to > d.from ? Math.min(lineEnd, d.to) - lineStart : c0 + 1;
        const c1 = Math.max(c0 + 1, Math.min(lineText.length + 1, rawC1));
        const c1Clamped = Math.min(lineText.length, c1);

        const drawWave = (x0: number, x1: number, yBase: number) => {
          if (yBase < -4 || yBase > height + 4 || x1 < gutterW || x0 > width) return;
          if (!started) {
            ctx.strokeStyle = wantErr ? errCol : warnCol;
            ctx.beginPath();
            started = true;
          }
          const startX = Math.max(gutterW, x0);
          const endX = Math.min(width, x1);
          let x = startX;
          let up = true;
          ctx.moveTo(x, yBase);
          while (x < endX) {
            x = Math.min(endX, x + step);
            ctx.lineTo(x, up ? yBase - 2 : yBase + 1.5);
            up = !up;
          }
        };

        if (m.spanRects !== undefined && c1Clamped > c0) {
          const rs = m.spanRects(ln, c0, c1Clamped);
          for (let k = 0; k < rs.length; k += 4) {
            const rx = rs[k];
            const rw = Math.max(charW, rs[k + 2]);
            drawWave(rx, rx + rw, rs[k + 1] + rs[k + 3] - 2.5);
          }
        } else {
          const yBase = (m.lineY ? m.lineY(ln) : oy + padY + ln * lineH) + lineH - 2.5;
          const x0 = m.colX ? m.colX(ln, c0, true) : ox + padX + m.visualCol(ln, c0) * charW;
          const x1Raw = m.colX
            ? m.colX(ln, c1Clamped, false)
            : ox + padX + m.visualCol(ln, c1Clamped) * charW;
          drawWave(x0, Math.max(x0 + charW, x1Raw), yBase);
        }
        if (d.to <= lineEnd) break;
      }
    }
    if (started) ctx.stroke();
  }

  ctx.restore();
}
