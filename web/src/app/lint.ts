// Fast client-side multi-diagnostic linter for Strudel / Rustel scores
// plus HiDPI canvas wavy squiggle painter (zero first-load bytes, zero inline styles).
//
// An unknown scale, sound, chord, or bank refuses the update. The last good score stays.
// A slider remark does not. Patterned scale arguments are not judged as names.
// - Unclosed strings/templates and unmatched (), [], {} delimiters
// - Unbalanced mini-notation brackets ([], <>, ()) inside pattern strings
// - Unknown sound & bank names with closest-name suggestions (Levenshtein, #366 parity)
// - Unknown scale & chord names with closest-name suggestions
// - Invalid slider(val, min, max, step) bounds/step & out-of-range orbit() literals

import type { RawLintDiag } from "../protocol.ts";
import type { OverlayMetrics } from "./editor.ts";

export type DiagnosticSeverity = "error" | "warning";

export interface LintDiagnostic {
  severity: DiagnosticSeverity;
  message: string;
  line: number; // 1-based
  column: number; // 1-based
  from: number; // UTF-16 offset
  to: number; // UTF-16 offset
  source: "lint" | "engine";
  /** This finding keeps the score from being installed. */
  refuse?: boolean;
}

export interface LintCatalog {
  sounds: ReadonlySet<string>;
  soundList: readonly string[];
  banks: ReadonlySet<string>;
  bankList: readonly string[];
  scales: ReadonlySet<string>;
  scaleList: readonly string[];
  chords: ReadonlySet<string>;
  chordList: readonly string[];
  /**
   * False until sample names have been merged.
   * An unknown sound is not judged before that, so a name still arriving is not refused.
   */
  soundsSettled?: boolean;
}

/** Synth and drum names the engine plays without a sample file. */
export const BASE_SOUNDS: readonly string[] = [
  "sine",
  "sawtooth",
  "saw",
  "square",
  "sqr",
  "triangle",
  "tri",
  "supersaw",
  "pulse",
  "sbd",
  "white",
  "pink",
  "brown",
  "crackle",
  "z_sine",
  "z_sawtooth",
  "z_square",
  "z_triangle",
  "z_noise",
  "z_tan",
  "zzfx",
  "bytebeat",
  "bd",
  "sd",
  "hh",
  "cp",
  "oh",
  "cb",
  "cr",
  "lt",
  "mt",
  "ht",
  "rim",
  "perc",
  "piano",
  "casio",
  "arpy",
  "pluck",
  "bass",
  "gtr",
  "talkit",
  "speak",
  "user",
];

/** Drum-machine banks shipped with the default library. Aliases come from sample names. */
export const BASE_BANKS: readonly string[] = [
  "RolandTR909",
  "RolandTR808",
  "RolandTR707",
  "AkaiLinn",
  "RhythmAce",
  "KorgDDM110",
  "ViscoSpaceDrum",
  "BossDR110",
  "BossDR55",
  "LinnDrum",
  "OberheimDMX",
  "YamahaRX5",
  "CasioRZ1",
];

export function lintCatalogOf(
  scales: readonly { name: string; aliases?: readonly string[] }[],
  chords: readonly { symbol: string }[],
  sampleNames: readonly string[],
  soundsSettled: boolean,
): LintCatalog {
  const sounds = new Set<string>();
  const soundList: string[] = [];
  const addSound = (name: string) => {
    const low = name.toLowerCase();
    if (sounds.has(low)) return;
    sounds.add(low);
    soundList.push(low);
  };
  const banks = new Set<string>();
  const bankList: string[] = [];
  for (const bank of BASE_BANKS) {
    banks.add(bank.toLowerCase());
    bankList.push(bank);
  }
  for (const name of BASE_SOUNDS) addSound(name);
  for (const name of sampleNames) {
    addSound(name);
    const low = name.toLowerCase();
    const split = low.indexOf("_");
    if (split <= 0) continue;
    const bank = low.slice(0, split);
    if (banks.has(bank)) continue;
    banks.add(bank);
    bankList.push(bank);
  }
  const scaleSet = new Set<string>();
  const scaleList: string[] = [];
  for (const scale of scales) {
    scaleSet.add(scale.name.toLowerCase());
    scaleList.push(scale.name);
    const aliases = scale.aliases;
    if (aliases === undefined) continue;
    for (const alias of aliases) {
      scaleSet.add(alias.toLowerCase());
      scaleList.push(alias);
    }
  }
  const chordSet = new Set<string>();
  const chordList: string[] = [];
  for (const chord of chords) {
    if (chordSet.has(chord.symbol)) continue;
    chordSet.add(chord.symbol);
    chordList.push(chord.symbol);
  }
  return {
    sounds,
    soundList,
    banks,
    bankList,
    scales: scaleSet,
    scaleList,
    chords: chordSet,
    chordList,
    soundsSettled,
  };
}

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
]);
const CHORD_TOKEN_RE = /\b([A-Ga-g][#b]?)([^\s<>[\](),*@!/~-]*)/g;
const NUM_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;

/** A scale tonic, the same shape the engine accepts before the scale type. */
function isTonic(word: string): boolean {
  if (word.length === 0) return false;
  const first = word.charCodeAt(0);
  if (first < 97 || first > 103) return false;
  let i = 1;
  while (i < word.length) {
    const c = word.charCodeAt(i);
    if (c !== 35 && c !== 98 && c !== 115 && c !== 102) break;
    i += 1;
  }
  if (i < word.length && word.charCodeAt(i) === 45) i += 1;
  while (i < word.length) {
    const c = word.charCodeAt(i);
    if (c < 48 || c > 57) return false;
    i += 1;
  }
  return true;
}

// Reusable DP scratch buffers for edit distance (avoids allocations per check)
let dpPrev = new Uint16Array(64);
let dpCurr = new Uint16Array(64);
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

function editDistance(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;
  if (dpPrev.length < n + 1) {
    dpPrev = new Uint16Array(n + 16);
    dpCurr = new Uint16Array(n + 16);
  }
  for (let j = 0; j <= n; j += 1) dpPrev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    dpCurr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const v = Math.min(dpPrev[j] + 1, dpCurr[j - 1] + 1, dpPrev[j - 1] + cost);
      dpCurr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = dpPrev;
    dpPrev = dpCurr;
    dpCurr = tmp;
  }
  return dpPrev[n];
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
  const tmplBraceDepths: number[] = [];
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
        tmplBraceDepths.push(stack.length);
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
          tmplBraceDepths[tmplBraceDepths.length - 1] === stack.length
        ) {
          tmplBraceDepths.pop();
          i += 1;
          scanString(-1, 96, true);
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
      if (c === 59 && stack.length === 0) stmtId += 1;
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

/** Visits clean word tokens in `text[contentStart..contentEnd]` without regex allocations. */
function forEachMiniWord(
  text: string,
  contentStart: number,
  contentEnd: number,
  fn: (word: string, from: number, to: number) => void,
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
    // Skip optional `:variant` digits
    if (i < contentEnd && text.charCodeAt(i) === 58) {
      let d = i + 1;
      while (d < contentEnd && text.charCodeAt(d) >= 48 && text.charCodeAt(d) <= 57) d += 1;
      if (d > i + 1) i = d;
    }
    if (!hasLetter) continue;
    const wLen = wordEnd - start;
    if (wLen === 1) {
      if (c === 95 || c === 120 || c === 111) continue;
    }
    fn(text.slice(start, wordEnd), start, wordEnd);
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
    const args = sc.arg.split(",");
    if (args.length >= 3) {
      const min = Number(args[1].trim());
      const max = Number(args[2].trim());
      if (Number.isFinite(min) && Number.isFinite(max) && min >= max) {
        const lc = offsetToLineCol(starts, sc.start);
        diags.push({
          severity: "warning",
          message: `slider min (${min}) must be less than max (${max})`,
          line: lc.line,
          column: lc.col,
          from: sc.start,
          to: sc.end,
          source: "lint",
        });
      }
      if (args.length >= 4) {
        const step = Number(args[3].trim());
        if (Number.isFinite(step) && step <= 0) {
          const lc = offsetToLineCol(starts, sc.start);
          diags.push({
            severity: "warning",
            message: `slider step (${step}) must be greater than 0`,
            line: lc.line,
            column: lc.col,
            from: sc.start,
            to: sc.end,
            source: "lint",
          });
        }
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

  const judgeSounds = catalog.soundsSettled !== false;
  const checkSoundsBase = judgeSounds && !hasCustomSamples && catalog.sounds.size > 0;
  const checkBanks = judgeSounds && !hasCustomSamples && catalog.banks.size > 0;
  const checkScales = catalog.scales.size > 0;
  const checkChords = catalog.chords.size > 0;

  for (let i = 0; i < stringCalls.length; i += 1) {
    const sc = stringCalls[i];
    if (!sc.isSoleArg) continue;
    const { callee, isMethod, stmtId, contentStart, contentEnd } = sc;

    if (checkSoundsBase && !bankStmts.has(stmtId) && (callee === "s" || callee === "sound")) {
      forEachMiniWord(text, contentStart, contentEnd, (word, from, to) => {
        const low = word.toLowerCase();
        if (catalog.sounds.has(low)) return;
        const hint = cachedSuggest("s", low, catalog.soundList);
        const lc = offsetToLineCol(starts, from);
        diags.push({
          severity: "warning",
          message: hint
            ? `unknown sound "${word}" — did you mean "${hint}"?`
            : `unknown sound "${word}"`,
          line: lc.line,
          column: lc.col,
          from,
          to,
          source: "lint",
          refuse: true,
        });
      });
    } else if (checkBanks && isMethod && callee === "bank") {
      forEachMiniWord(text, contentStart, contentEnd, (word, from, to) => {
        const low = word.toLowerCase();
        if (catalog.banks.has(low)) return;
        const hint = cachedSuggest("b", low, catalog.bankList);
        const lc = offsetToLineCol(starts, from);
        diags.push({
          severity: "warning",
          message: hint
            ? `unknown bank "${word}" — did you mean "${hint}"?`
            : `unknown bank "${word}"`,
          line: lc.line,
          column: lc.col,
          from,
          to,
          source: "lint",
          refuse: true,
        });
      });
    } else if (checkScales && isMethod && callee === "scale") {
      const rawContent = text.slice(contentStart, contentEnd);
      const content = rawContent.trim();
      if (content.length === 0 || /[<>[\],]/.test(content)) continue;
      const openQuote = text[contentStart - 1];
      const spaced = content.replaceAll(":", " ").replace(/\s+/g, " ").trim().toLowerCase();
      if (spaced.length === 0) continue;
      const gap = spaced.indexOf(" ");
      const head = gap > 0 ? spaced.slice(0, gap) : "";
      const scaleName = gap > 0 && isTonic(head) ? spaced.slice(gap + 1) : spaced;
      if (scaleName.length === 0) continue;
      const lead = rawContent.length - rawContent.trimStart().length;
      const sep = gap > 0 && isTonic(head) ? content.search(/[\s:]/) : -1;
      const from = contentStart + lead + (sep >= 0 ? sep + 1 : 0);
      if (catalog.scales.has(scaleName)) {
        // `scale("C major")` plays. The colon form is the spelling the engine documents.
        if (openQuote !== "'" && /\s/.test(content)) {
          const lc = offsetToLineCol(starts, from);
          diags.push({
            severity: "warning",
            message: `scale name "${content}" cannot contain spaces — use "${content.replace(/\s+/g, ":")}"`,
            line: lc.line,
            column: lc.col,
            from,
            to: contentEnd,
            source: "lint",
          });
        }
        continue;
      }
      const hint = cachedSuggest("sc", scaleName, catalog.scaleList);
      const to = contentEnd;
      const lc = offsetToLineCol(starts, from);
      const rawScale = content.slice(sep >= 0 ? sep + 1 : 0).trim();
      diags.push({
        severity: "warning",
        message: hint
          ? `unknown scale "${rawScale}" — did you mean "${hint.replaceAll(" ", ":")}"?`
          : `unknown scale "${rawScale}"`,
        line: lc.line,
        column: lc.col,
        from,
        to,
        source: "lint",
        refuse: true,
      });
    } else if (checkChords && callee === "chord") {
      const content = text.slice(contentStart, contentEnd);
      CHORD_TOKEN_RE.lastIndex = 0;
      for (const cm of content.matchAll(CHORD_TOKEN_RE)) {
        // `G:7b9` is mini-notation, not a chord symbol. The score plays.
        if (cm[0].includes(":")) continue;
        const quality = cm[2];
        if (quality === "" || catalog.chords.has(quality)) continue;
        const hint = cachedSuggest("ch", quality, catalog.chordList);
        const from = contentStart + (cm.index ?? 0);
        const to = from + cm[0].length;
        const lc = offsetToLineCol(starts, from);
        diags.push({
          severity: "warning",
          message: hint
            ? `unknown chord "${cm[0]}" — did you mean "${cm[1]}${hint}"?`
            : `unknown chord "${cm[0]}"`,
          line: lc.line,
          column: lc.col,
          from,
          to,
          source: "lint",
          refuse: true,
        });
      }
    }
  }

  diags.sort((a, b) => a.from - b.from || (a.severity === "error" ? -1 : 1));
  return diags.slice(0, 64);
}

/** The first finding that must keep this score from replacing the one that is playing. */
export function refusalOf(text: string, catalog: LintCatalog | null): LintDiagnostic | null {
  if (catalog === null) return null;
  const diags = lintScore(text, catalog);
  for (let i = 0; i < diags.length; i += 1) {
    const diag = diags[i];
    if (diag?.refuse === true) return diag;
  }
  return null;
}

export function refusedUpdate(diag: LintDiagnostic): {
  message: string;
  position: { line: number; column: number };
} {
  return {
    message: `refused - ${diag.message} · the last good score keeps playing`,
    position: { line: diag.line, column: diag.column },
  };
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
      if ((d.severity === "error") !== wantErr) continue;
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
