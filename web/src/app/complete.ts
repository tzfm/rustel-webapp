// Context-aware fuzzy autocomplete + hover/caret signature documentation engine.
// Zero first-load bytes (lazy loaded with studio-tools).
//
// Features (Studio parity):
// - String-role context detection: s("...") -> sounds, bank("...") -> banks,
//   scale("...") -> scales (ranked by scale name, preserving tonic prefix, #361),
//   chord("...") -> chords, color("...") -> palette, JS code -> functions + score register() names.
// - Match names and aliases first. Check spelling when only loose matches remain.
// - Live signature & description lookup for caret enclosing call or hovered identifier.

import type { RefItem, TheoryChord, TheoryScale } from "./browser.ts";
import { editDistance } from "./edit-distance.ts";
import type { EditorHoverTip } from "./editor.ts";
import { writtenChord } from "./insert.ts";
import type { LintDiagnostic } from "./lint.ts";
import { isHidden } from "./reference-kinds.ts";
import { readLastScaleName } from "./scale-name.ts";
import { isMethod, namesAt, type Reference, type ScoreNames } from "./score-names.ts";
import {
  appliedBanks,
  receiverPattern,
  type SoundChoice,
  type SoundLibrary,
} from "./sound-library.ts";

export type CompletionKind = "fn" | "sound" | "bank" | "scale" | "chord" | "color" | "local";

export interface CompletionItem {
  label: string;
  insert: string;
  cursorBack?: number;
  kind: CompletionKind;
  detail?: string;
  preview?:
    | { kind: "sound"; sound: { name: string; kind: string } }
    | { kind: "chord" | "scale"; root: string; semis: readonly number[] };
}

export interface CompletionResult {
  replaceFrom: number;
  replaceTo: number;
  items: CompletionItem[];
}

export interface CompletionCatalog extends ScoreNames {
  /** The kinds of entries that the settings leave out of the suggestions. */
  hiddenKinds?: () => readonly string[];
  library?: SoundLibrary;
  refs: readonly RefItem[];
  sounds: readonly SoundChoice[];
  banks: readonly string[];
  scales: readonly TheoryScale[];
  chords: readonly TheoryChord[];
}

const COLORS: readonly string[] = [
  "cyan",
  "magenta",
  "yellow",
  "red",
  "green",
  "blue",
  "orange",
  "purple",
  "pink",
  "white",
  "lime",
  "teal",
  "violet",
  "gold",
  "coral",
  "aqua",
  "crimson",
  "indigo",
];

type StringRole = "sound" | "bank" | "scale" | "chord" | "color" | null;

const TOP_DEFAULTS: readonly string[] = [
  "note",
  "s",
  "sound",
  "n",
  "stack",
  "cat",
  "seq",
  "chord",
  "setcps",
  "setcpm",
  "slider",
  "samples",
  "silence",
  "register",
];

const DOT_DEFAULTS: readonly string[] = [
  "s",
  "gain",
  "lpf",
  "hpf",
  "room",
  "delay",
  "pan",
  "fast",
  "slow",
  "scale",
  "bank",
  "orbit",
  "decay",
  "release",
  "fm",
  "crush",
  "color",
  "_scope",
  "_fscope",
  "_punchcard",
  "_pianoroll",
  "_spectrum",
];
const REG_RE = /\bregister\s*\(\s*(\[[^\]]*\]|["'`][\w$]+["'`])/g;
const REG_NAME_RE = /["'`]([a-zA-Z_$][\w$]*)["'`]/g;
const DECL_RE = /\b(?:const|let|var|function)\s+([a-zA-Z_$][\w$]*)/g;
const ROOT_RE = /^([A-Ga-g][#b]?)(.*)$/;

function isSpaceCode(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

function isDigitCode(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isWordCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36
  );
}

function isAtomSepCode(c: number): boolean {
  return c <= 32 || c === 60 || c === 62 || c === 91 || c === 93 || c === 44;
}

function isSoundCharCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 45
  );
}

function isMiniModifierAt(raw: string, atomStart: number): boolean {
  let depth = 0;
  for (let i = 0; i < atomStart; i += 1) {
    const c = raw.charCodeAt(i);
    if (c === 40) depth += 1;
    else if (c === 41 && depth > 0) depth -= 1;
  }
  if (depth > 0) return true;
  if (atomStart <= 0) return false;
  const prev = raw.charCodeAt(atomStart - 1);
  // Suppress sound/chord/bank/color completion after mini-notation modifiers: : * / ! @ ? % .
  return (
    prev === 58 ||
    prev === 42 ||
    prev === 47 ||
    prev === 33 ||
    prev === 64 ||
    prev === 63 ||
    prev === 37 ||
    prev === 46
  );
}

function isChordAtomSepCode(c: number): boolean {
  return (
    isAtomSepCode(c) ||
    c === 58 ||
    c === 42 ||
    c === 47 ||
    c === 33 ||
    c === 64 ||
    c === 63 ||
    c === 37 ||
    c === 40 ||
    c === 41
  );
}

type CaretLexContext = "comment" | { role: StringRole; strStart: number; strText: string } | null;

const CTX_SCAN_RE = /\/\/|\/\*|["'`]/g;

/** Determines whether `caret` lies inside a comment or a quoted string argument of a known call. */
function detectCaretContext(text: string, caret: number): CaretLexContext {
  const limit = Math.max(0, Math.min(caret, text.length));
  if (limit === 0) return null;
  let openQuote = 0;
  let strStart = -1;
  CTX_SCAN_RE.lastIndex = 0;

  for (;;) {
    const m = CTX_SCAN_RE.exec(text);
    if (m === null || m.index >= limit) break;
    const at = m.index;
    const ch = text.charCodeAt(at);
    if (ch === 47) {
      if (text.charCodeAt(at + 1) === 47) {
        const nl = text.indexOf("\n", at + 2);
        if (nl < 0 || nl >= limit) return "comment";
        CTX_SCAN_RE.lastIndex = nl + 1;
      } else {
        const end = text.indexOf("*/", at + 2);
        if (end < 0 || end + 2 > limit) return "comment";
        CTX_SCAN_RE.lastIndex = end + 2;
      }
      continue;
    }
    const q = m[0];
    let p = at + 1;
    let closed = false;
    while (p < limit) {
      const nextQ = text.indexOf(q, p);
      const nextNl = ch === 96 ? -1 : text.indexOf("\n", p);
      let stop = nextQ;
      if (nextNl >= 0 && (stop < 0 || nextNl < stop)) stop = nextNl;
      if (stop < 0 || stop >= limit) break;
      let bs = stop - 1;
      while (bs >= at + 1 && text.charCodeAt(bs) === 92) bs -= 1;
      if (((stop - 1 - bs) & 1) === 1) {
        p = stop + 1;
        continue;
      }
      CTX_SCAN_RE.lastIndex = stop + 1;
      closed = true;
      break;
    }
    if (!closed) {
      openQuote = ch;
      strStart = at + 1;
      break;
    }
  }

  if (openQuote === 0 || strStart < 0) return null;

  return { role: argumentRole(text, strStart - 2), strStart, strText: text.slice(strStart, limit) };
}

function argumentRole(text: string, offset: number): StringRole {
  let p = offset;
  while (p >= 0 && isSpaceCode(text.charCodeAt(p))) p -= 1;
  if (p < 0 || text.charCodeAt(p) !== 40) return null;
  p -= 1;
  while (p >= 0 && isSpaceCode(text.charCodeAt(p))) p -= 1;
  const endName = p + 1;
  while (p >= 0 && isWordCode(text.charCodeAt(p))) p -= 1;
  const callee = text.slice(p + 1, endName);

  let role: StringRole = null;
  if (callee === "s" || callee === "sound") role = "sound";
  else if (callee === "bank") role = "bank";
  else if (callee === "scale") role = "scale";
  else if (callee === "chord") role = "chord";
  else if (callee === "color" || callee === "colour") role = "color";

  return role;
}

/** Determines whether `caret` lies inside a quoted string argument of a known Strudel call. */
export function detectStringContext(
  text: string,
  caret: number,
): { role: StringRole; strStart: number; strText: string } | null {
  const ctx = detectCaretContext(text, caret);
  return ctx === "comment" ? null : ctx;
}

function lowerCode(c: number): number {
  return c >= 65 && c <= 90 ? c + 32 : c;
}

interface TopEntry {
  score: number;
  label: string;
  item: CompletionItem;
}

/** Returns true if `(score, label)` would enter the bounded sorted top-K list. */
function canEnterTopK(
  top: readonly TopEntry[],
  maxItems: number,
  score: number,
  label: string,
  byLabel: boolean,
): boolean {
  if (top.length < maxItems) return true;
  const worst = top[maxItems - 1];
  return score > worst.score || (score === worst.score && byLabel && label < worst.label);
}

/** Inserts an already-qualified item into the bounded sorted top-K list. */
function insertTopK(
  top: TopEntry[],
  maxItems: number,
  score: number,
  label: string,
  byLabel: boolean,
  item: CompletionItem,
): void {
  const len = top.length;
  let pos = len;
  while (pos > 0) {
    const prev = top[pos - 1];
    if (score < prev.score || (score === prev.score && (!byLabel || label >= prev.label))) break;
    pos -= 1;
  }
  const entry: TopEntry = { score, label, item };
  if (len < maxItems) {
    top.splice(pos, 0, entry);
  } else {
    for (let k = maxItems - 1; k > pos; k -= 1) top[k] = top[k - 1];
    top[pos] = entry;
  }
}

function finishTopK(
  replaceFrom: number,
  replaceTo: number,
  top: TopEntry[],
): CompletionResult | null {
  if (top.length === 0) return null;
  const items = new Array<CompletionItem>(top.length);
  for (let i = 0; i < top.length; i += 1) items[i] = top[i].item;
  return { replaceFrom, replaceTo, items };
}

function charMask(s: string): number {
  let m = 0;
  for (let i = 0; i < s.length; i += 1) m |= 1 << (s.charCodeAt(i) & 31);
  return m;
}

const EXACT_MATCH = 1050;
const MAX_LOOSE_SCORE = 300;
const LOCAL_BONUS = 40;
/** Puts `fmh2` to `fmh8` behind `fmattack` and the other names that most scores use. */
const OPERATOR_PENALTY = 40;

// Keep spelling suggestions above loose subsequences and below direct matches.
function spellingScore(query: string, name: string): number {
  const limit = Math.min(3, Math.floor(query.length / 2));
  if (Math.abs(query.length - name.length) > limit) return 0;
  let shared = 0;
  while (shared < query.length && query[shared] === name[shared]) shared += 1;
  // A more distant match needs a longer common prefix.
  const bound = Math.min(limit, shared + 1);
  const swapped =
    query.length === name.length &&
    query[shared] === name[shared + 1] &&
    query[shared + 1] === name[shared] &&
    query.slice(shared + 2) === name.slice(shared + 2);
  const distance = swapped ? 1 : editDistance(query, name, bound);
  if (distance > bound) return 0;
  return 480 - distance * 40 + Math.min(shared, 12);
}

function fuzzyScoreWithLower(
  q: string,
  q0Code: number,
  candLower: string,
  candOrig: string,
  minScore = 0,
): number {
  const qLen = q.length;
  if (qLen === 0) return 10;
  const cLen = candLower.length;
  if (cLen < qLen) return 0;

  // 1. Exact / prefix check guarded by first-char code (avoids startsWith on 95%+ misses).
  if (candLower.charCodeAt(0) === q0Code && (qLen === 1 || candLower.startsWith(q))) {
    return cLen === qLen ? EXACT_MATCH : 1000 - (cLen - qLen);
  }

  // Pass 2 max is < 720 and pass 3 max is < 300; skip them when top-K is already stronger.
  if (minScore >= 720) return 0;

  // 2. Mid-name contiguous match via V8 SIMD indexOf.
  if (qLen >= 2) {
    const idx = candLower.indexOf(q, 1);
    if (idx >= 1) {
      const prev = candOrig.charCodeAt(idx - 1);
      const orig = candOrig.charCodeAt(idx);
      const boundary = prev === 95 || prev === 32 || prev === 45 || (orig >= 65 && orig <= 90);
      return (boundary ? 720 : 560) - idx * 4 - cLen;
    }
  } else {
    if (minScore >= 300) return 0;
    let idx = candLower.indexOf(q, 1);
    while (idx >= 1) {
      const prev = candOrig.charCodeAt(idx - 1);
      const orig = candOrig.charCodeAt(idx);
      if (prev === 95 || prev === 32 || prev === 45 || (orig >= 65 && orig <= 90)) {
        return Math.max(1, 300 - idx * 4 - cLen);
      }
      idx = candLower.indexOf(q, idx + 1);
    }
    return 0;
  }

  if (minScore >= MAX_LOOSE_SCORE) return 0;

  // 3. Subsequence fuzzy match via native indexOf; gaps === (lastPos - firstHit) - (qLen - 1).
  const firstHit = candLower.indexOf(q[0]);
  if (firstHit < 0 || firstHit > cLen - qLen) return 0;
  let pos = firstHit;
  for (let qi = 1; qi < qLen; qi += 1) {
    pos = candLower.indexOf(q[qi], pos + 1);
    if (pos < 0) return 0;
  }
  const gaps = pos - firstHit - (qLen - 1);
  return Math.max(1, MAX_LOOSE_SCORE - gaps * 8 - cLen);
}

function fuzzyScoreLower(q: string, candidate: string, minScore = 0): number {
  const qLen = q.length;
  if (qLen === 0) return 10;
  const cLen = candidate.length;
  if (cLen < qLen) return 0;

  const q0 = q.charCodeAt(0);
  const c0 = lowerCode(candidate.charCodeAt(0));
  if (c0 === q0) {
    let prefixMatch = true;
    for (let i = 1; i < qLen; i += 1) {
      if (lowerCode(candidate.charCodeAt(i)) !== q.charCodeAt(i)) {
        prefixMatch = false;
        break;
      }
    }
    if (prefixMatch) return cLen === qLen ? EXACT_MATCH : 1000 - (cLen - qLen);
  }
  if (minScore >= 720) return 0;
  return fuzzyScoreWithLower(q, q0, candidate.toLowerCase(), candidate, minScore);
}

interface LowerCache {
  len: number;
  first: string;
  last: string;
  lowered: string[];
  masks: Int32Array;
}

const EMPTY_LOWER: LowerCache = {
  len: 0,
  first: "",
  last: "",
  lowered: [],
  masks: new Int32Array(0),
};
const lowerListCache = new WeakMap<object, LowerCache>();

function getLowered<T>(arr: readonly T[], pick: (item: T) => string): LowerCache {
  const len = arr.length;
  if (len === 0) return EMPTY_LOWER;
  const first = pick(arr[0]);
  const last = pick(arr[len - 1]);
  const hit = lowerListCache.get(arr);
  if (hit !== undefined && hit.len === len && hit.first === first && hit.last === last) {
    return hit;
  }
  const lowered = new Array<string>(len);
  const masks = new Int32Array(len);
  for (let i = 0; i < len; i += 1) {
    const low = pick(arr[i]).toLowerCase();
    lowered[i] = low;
    masks[i] = charMask(low);
  }
  const entry: LowerCache = { len, first, last, lowered, masks };
  lowerListCache.set(arr, entry);
  return entry;
}

interface RefLowerCache {
  len: number;
  first: string;
  last: string;
  names: string[];
  nameMasks: Int32Array;
  syns: (string[] | undefined)[];
  synMasks: (Int32Array | undefined)[];
  excluded: Uint8Array;
}

const refLowerCache = new WeakMap<object, RefLowerCache>();

function isVocabRef(r: RefItem): boolean {
  const tags = r.tags;
  if (tags === undefined) return false;
  for (let i = 0; i < tags.length; i += 1) {
    const t = tags[i];
    if (t === "chord" || t === "scale" || t === "sound") return true;
  }
  return false;
}

function getRefLowered(refs: readonly RefItem[]): RefLowerCache {
  const len = refs.length;
  const first = len > 0 ? refs[0].name : "";
  const last = len > 0 ? refs[len - 1].name : "";
  const hit = refLowerCache.get(refs);
  if (hit !== undefined && hit.len === len && hit.first === first && hit.last === last) {
    return hit;
  }
  const names = new Array<string>(len);
  const nameMasks = new Int32Array(len);
  const syns = new Array<string[] | undefined>(len);
  const synMasks = new Array<Int32Array | undefined>(len);
  const excluded = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    const r = refs[i];
    const low = r.name.toLowerCase();
    names[i] = low;
    nameMasks[i] = charMask(low);
    excluded[i] = r.noAutocomplete || isVocabRef(r) ? 1 : 0;
    if (r.synonyms !== undefined && r.synonyms.length > 0) {
      const sArr = new Array<string>(r.synonyms.length);
      const mArr = new Int32Array(r.synonyms.length);
      for (let j = 0; j < r.synonyms.length; j += 1) {
        const sl = r.synonyms[j].toLowerCase();
        sArr[j] = sl;
        mArr[j] = charMask(sl);
      }
      syns[i] = sArr;
      synMasks[i] = mArr;
    }
  }
  const entry: RefLowerCache = { len, first, last, names, nameMasks, syns, synMasks, excluded };
  refLowerCache.set(refs, entry);
  return entry;
}

/** Fuzzy scores `candidate` against lowercase `query` (higher = better; 0 = no match). */
export function fuzzyScore(query: string, candidate: string): number {
  return fuzzyScoreLower(query.toLowerCase(), candidate);
}

let cachedLocalText = "";
let cachedLocalResult: { reg: string[]; decl: string[]; all: string[] } = {
  reg: [],
  decl: [],
  all: [],
};

/** Extracts score-local `register('name', ...)`, `register(['name', 'synonym'], ...)` and
 * un-commented `const/let/function` definitions. */
export function extractLocalNames(text: string): { reg: string[]; decl: string[]; all: string[] } {
  if (text === cachedLocalText) return cachedLocalResult;
  const clean =
    text.includes("//") || text.includes("/*")
      ? text.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "")
      : text;
  const regSeen = new Set<string>();
  if (clean.includes("register")) {
    for (const call of clean.matchAll(REG_RE)) {
      for (const name of call[1].matchAll(REG_NAME_RE)) regSeen.add(name[1]);
    }
  }
  const declSeen = new Set<string>();
  DECL_RE.lastIndex = 0;
  let m = DECL_RE.exec(clean);
  while (m !== null) {
    if (!regSeen.has(m[1])) declSeen.add(m[1]);
    m = DECL_RE.exec(clean);
  }
  const reg = [...regSeen];
  const decl = [...declSeen];
  cachedLocalText = text;
  cachedLocalResult = { reg, decl, all: decl.length === 0 ? reg : [...reg, ...decl] };
  return cachedLocalResult;
}

const JS_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "delete",
  "else",
  "export",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "import",
  "instanceof",
  "let",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "yield",
]);

function rankMusic<T>(
  entries: readonly T[],
  nameOf: (entry: T) => string,
  query: string,
  maxItems: number,
  itemFor: (entry: T) => CompletionItem,
  chord = false,
  skip?: (entry: T) => boolean,
): TopEntry[] {
  const { lowered, masks } = getLowered(entries, nameOf);
  const low = query.toLowerCase();
  const mask = charMask(low);
  const first = low.charCodeAt(0);
  const top: TopEntry[] = [];
  const collect = (checkSpelling: boolean) => {
    for (let i = 0; i < entries.length; i += 1) {
      if (!checkSpelling && (masks[i] & mask) !== mask) continue;
      const entry = entries[i];
      if (skip?.(entry)) continue;
      const name = nameOf(entry);
      const cutoff = top.length >= maxItems ? top[maxItems - 1].score : 0;
      let score = fuzzyScoreWithLower(low, first, lowered[i], name, cutoff);
      if (checkSpelling) score = Math.max(score, spellingScore(low, lowered[i]));
      if (score <= 0) continue;
      // Uppercase M and lowercase m have different meanings in chord symbols.
      if (chord && name.startsWith(query)) score += 1;
      const byLabel = !chord && query !== "";
      if (canEnterTopK(top, maxItems, score, name, byLabel)) {
        insertTopK(top, maxItems, score, name, byLabel, itemFor(entry));
      }
    }
  };
  collect(false);
  if (low.length >= 3 && (!top.length || top[0].score < MAX_LOOSE_SCORE)) {
    top.length = 0;
    collect(true);
  }
  return top;
}

const shortSummary = ({ summary }: RefItem): string =>
  summary.length > 52 ? `${summary.slice(0, 51)}…` : summary;

/** Computes context-aware fuzzy completions at `caret`. */
export function computeCompletions(
  text: string,
  caret: number,
  catalog: CompletionCatalog,
  maxItems = 14,
  auto = false,
): CompletionResult | null {
  const nextCc = caret < text.length ? text.charCodeAt(caret) : 0;
  const emptyCall = text[caret - 1] === "(" && text[caret] === ")";
  let autoCode = true;
  if (auto && !emptyCall) {
    // Never auto-popup while editing in front of / inside an existing identifier (e.g. `.|fscope` -> `._|fscope`).
    if (nextCc !== 0 && isWordCode(nextCc)) return null;
    const before = text.slice(Math.max(0, caret - 48), caret);
    autoCode =
      /(?:^|[^0-9.])\._?[A-Za-z$][\w$]*$/.test(before) ||
      /(?:^|[^\w$])(?:s|sound|bank|scale|chord|color|colour)\s*\(\s*["'`](?:(?:\\.|[^"'`\\])*[A-Za-z0-9_#+: -])?$/.test(
        before,
      ) ||
      /(?:^|[^0-9A-Za-z_$.])[A-Za-z_$][\w$]{2,}$/.test(before);
    if (!autoCode) {
      const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
      const mayBeLongStr =
        caret > 48 &&
        /["'`A-Za-z0-9_#+: -]/.test(text[caret - 1] ?? "") &&
        (text.lastIndexOf('"', caret - 1) >= lineStart ||
          text.lastIndexOf("'", caret - 1) >= lineStart ||
          text.lastIndexOf("`", caret - 1) >= 0);
      if (!mayBeLongStr) return null;
    }
  }
  let lexCtx = detectCaretContext(text, caret);
  if (lexCtx === "comment") return null;
  const needsQuotes = emptyCall && lexCtx === null;
  if (needsQuotes) {
    const role = argumentRole(text, caret - 1);
    if (role === "sound" || role === "bank" || role === "chord" || role === "scale") {
      lexCtx = { role, strStart: caret, strText: "" };
    }
  }
  if (lexCtx !== null) {
    if (lexCtx.role === null) return null;
    if (auto && nextCc !== 0 && isSoundCharCode(nextCc)) return null;
    const strCtx = lexCtx;

    // Find the current atom before caret inside the string
    const raw = strCtx.strText;
    const finish = (from: number, top: TopEntry[]) => {
      if (needsQuotes) {
        for (const { item } of top) {
          item.insert = item.insert.includes("'")
            ? `'${item.insert.replaceAll("'", "\\'")}'`
            : JSON.stringify(item.insert);
        }
      }
      return finishTopK(from, caret, top);
    };
    if (strCtx.role === "scale") {
      const plain = text[strCtx.strStart - 1] === "'";
      const { root, name, from } = readLastScaleName(raw, plain);
      if (/[*/!@?%]/.test(name)) return null;
      const top = rankMusic(
        catalog.scales,
        (sc) => sc.name,
        name,
        maxItems,
        (sc) => {
          const label = sc.name.replaceAll(" ", ":");
          return {
            label,
            insert: plain ? label.replaceAll("'", "\\'") : label,
            kind: "scale",
            detail: sc.aliases?.length ? sc.aliases.join(", ") : `${sc.semis.length} notes`,
            preview: { kind: "scale", root, semis: sc.semis },
          };
        },
        false,
        !needsQuotes && !plain ? (sc) => sc.name.includes("'") : undefined,
      );
      return finish(strCtx.strStart + from, top);
    }

    if (strCtx.role === "chord") {
      let atomStart = raw.length;
      while (atomStart > 0 && !isChordAtomSepCode(raw.charCodeAt(atomStart - 1))) atomStart -= 1;
      if (isMiniModifierAt(raw, atomStart)) return null;
      const token = raw.slice(atomStart);
      const rootMatch = ROOT_RE.exec(token);
      const root = rootMatch ? rootMatch[1] : "";
      const qualQuery = rootMatch ? rootMatch[2] : token;
      const replaceFrom = strCtx.strStart + atomStart + root.length;
      const displayRoot = root || "C";

      const top = rankMusic(
        catalog.chords,
        (ch) => ch.symbol,
        qualQuery,
        maxItems,
        (ch) => {
          const written = writtenChord(ch.symbol) || ch.symbol;
          return {
            label: `${displayRoot}${ch.symbol}`,
            insert: root === "" ? `${displayRoot}${written}` : written,
            kind: "chord",
            detail: `${ch.semis.length} voices`,
            preview: { kind: "chord", root: displayRoot, semis: ch.semis },
          };
        },
        true,
      );
      return finish(replaceFrom, top);
    }

    // Sound / Bank / Color atom before caret
    let atomStart = raw.length;
    while (atomStart > 0 && isSoundCharCode(raw.charCodeAt(atomStart - 1))) atomStart -= 1;
    if (isMiniModifierAt(raw, atomStart)) return null;
    const prefix = raw.slice(atomStart).toLowerCase();
    const replaceFrom = strCtx.strStart + atomStart;
    const qMask = charMask(prefix);
    const q0 = prefix.length > 0 ? prefix.charCodeAt(0) : 0;

    if (strCtx.role === "sound") {
      const close = needsQuotes ? caret - 1 : text.indexOf(text[strCtx.strStart - 1], caret);
      const banks = close < 0 ? [] : appliedBanks(text, close + 1);
      const sounds =
        banks.length && catalog.library ? catalog.library.choices(banks) : catalog.sounds;
      const top = rankMusic(
        sounds,
        (snd) => snd.name,
        prefix,
        maxItems,
        (snd) => ({
          label: snd.name,
          insert: snd.name,
          kind: "sound",
          detail: snd.kind,
          preview: {
            kind: "sound",
            sound: snd.source ? { name: snd.source, kind: "sample" } : snd,
          },
        }),
      );
      return finish(replaceFrom, top);
    }
    const top: TopEntry[] = [];
    if (strCtx.role === "bank") {
      const banks =
        catalog.library?.compatible(
          receiverPattern(text, strCtx.strStart - (needsQuotes ? 0 : 1)),
        ) ?? catalog.banks;
      const { lowered, masks } = getLowered(banks, (b) => b);
      for (let i = 0; i < banks.length; i += 1) {
        if (qMask !== 0 && (masks[i] & qMask) !== qMask) continue;
        const b = banks[i];
        const cutoff = top.length >= maxItems ? top[maxItems - 1].score : 0;
        const s = prefix === "" ? 50 : fuzzyScoreWithLower(prefix, q0, lowered[i], b, cutoff);
        if (s > 0 && canEnterTopK(top, maxItems, s, b, true)) {
          insertTopK(top, maxItems, s, b, true, {
            label: b,
            insert: b,
            kind: "bank",
            detail: "bank",
          });
        }
      }
    } else if (strCtx.role === "color") {
      for (let i = 0; i < COLORS.length; i += 1) {
        const c = COLORS[i];
        const cutoff = top.length >= maxItems ? top[maxItems - 1].score : 0;
        const s = prefix === "" ? 50 : fuzzyScoreWithLower(prefix, q0, c, c, cutoff);
        if (s > 0 && canEnterTopK(top, maxItems, s, c, true)) {
          insertTopK(top, maxItems, s, c, true, {
            label: c,
            insert: c,
            kind: "color",
            detail: "color",
          });
        }
      }
    }

    return finish(replaceFrom, top);
  }

  if (!autoCode) return null;

  // Code context: identifier / method name before caret
  let start = caret;
  while (start > 0 && isWordCode(text.charCodeAt(start - 1))) start -= 1;
  const prefix = text.slice(start, caret);
  // Never complete numeric literals or decimal tails (`0.01`, `.5`, `1200`).
  if (prefix.length > 0 && isDigitCode(prefix.charCodeAt(0))) return null;
  const afterDot = start > 0 && text.charCodeAt(start - 1) === 46;
  // A dot immediately after a digit (`0.`) is a decimal point, never a method chain.
  if (afterDot && start >= 2 && isDigitCode(text.charCodeAt(start - 2))) return null;
  const allowTopDefaults =
    !auto &&
    !afterDot &&
    prefix.length === 0 &&
    (start === 0 || isSpaceCode(text.charCodeAt(start - 1)) || "(,;=[{:".includes(text[start - 1]));
  if (prefix.length < 1 && !afterDot && !allowTopDefaults) return null;
  const qLower = prefix.toLowerCase();
  if (auto && !afterDot && JS_KEYWORDS.has(qLower)) return null;
  const wantUnderscore = qLower.startsWith("_");

  // Match Rustel Studio Landing::Call: insert `name()` with caret inside unless `(` already follows.
  let after = caret;
  while (after < text.length && (text.charCodeAt(after) === 32 || text.charCodeAt(after) === 9)) {
    after += 1;
  }
  const hasParen = after < text.length && text.charCodeAt(after) === 40;
  const makeCodeItem = (
    name: string,
    kind: CompletionKind,
    detail: string,
    valueOnly = false,
  ): CompletionItem =>
    valueOnly || hasParen
      ? { label: name, insert: name, kind, detail }
      : { label: name, insert: `${name}()`, cursorBack: 1, kind, detail };

  const names = namesAt(text, caret, catalog);
  const hidden = catalog.hiddenKinds?.() ?? [];
  if (names !== catalog.refByName) {
    const entries = [...new Set(names.values())].filter(
      (ref) => isMethod(ref) === afterDot && !isHidden(ref, hidden),
    );
    const itemFor = (ref: RefItem) =>
      makeCodeItem(ref.name, "fn", shortSummary(ref), ref.valueOnly);
    return finishTopK(
      start,
      caret,
      rankMusic(entries, (ref) => ref.name, prefix, maxItems, itemFor),
    );
  }

  const seen = new Set<string>();
  const top: TopEntry[] = [];

  const extracted = extractLocalNames(text);
  const locals = afterDot ? extracted.reg : extracted.all;
  if (prefix.length === 0 && (afterDot || allowTopDefaults)) {
    for (let i = 0; i < locals.length; i += 1) {
      const name = locals[i];
      if (!seen.has(name)) {
        seen.add(name);
        const s = 200 - i;
        if (canEnterTopK(top, maxItems, s, name, true)) {
          insertTopK(top, maxItems, s, name, true, makeCodeItem(name, "local", "score"));
        }
      }
    }
    const defaults = afterDot ? DOT_DEFAULTS : TOP_DEFAULTS;
    for (let i = 0; i < defaults.length; i += 1) {
      const name = defaults[i];
      if (seen.has(name)) continue;
      seen.add(name);
      const s = 120 - i;
      if (!canEnterTopK(top, maxItems, s, name, true)) continue;
      const ref = catalog.refByName.get(name);
      const detail = ref ? shortSummary(ref) : afterDot ? "method" : "function";
      insertTopK(top, maxItems, s, name, true, makeCodeItem(name, "fn", detail, ref?.valueOnly));
    }
    return finishTopK(start, caret, top);
  }

  // Score-local definitions first
  const matchQ = wantUnderscore && qLower.length > 1 ? qLower.slice(1) : qLower;
  const matchQ0 = matchQ.charCodeAt(0);
  const method = afterDot
    ? (catalog.refByName.get(prefix) ?? catalog.refByName.get(qLower))
    : undefined;
  const spelling =
    !method || method.name === prefix || method.synonyms?.includes(prefix) ? prefix : qLower;
  const qMask = charMask(qLower);
  const cache = getRefLowered(catalog.refs);
  const collect = (checkSpelling: boolean): void => {
    const consider = (name: string, low: string, ref?: RefItem, mask?: number): void => {
      if (wantUnderscore && low.charCodeAt(0) !== 95) return;
      const alias = ref !== undefined && name !== ref.name;
      const adjustment = !ref ? LOCAL_BONUS : alias && low !== qLower ? -5 : 0;
      const expandsAlias = ref && ref === method && !alias && name !== spelling;
      let score = 0;
      if (expandsAlias) {
        score = EXACT_MATCH - 1;
      } else if (low === qLower) {
        score = name === spelling ? EXACT_MATCH : EXACT_MATCH - 2;
      } else if (qLower === "_") {
        score = 1000;
      } else if (mask === undefined || (mask & qMask) === qMask) {
        const cutoff = top.length >= maxItems ? top[maxItems - 1].score - adjustment : 0;
        if (cutoff >= 720 && low.charCodeAt(wantUnderscore ? 1 : 0) !== matchQ0) return;
        score = wantUnderscore
          ? fuzzyScoreWithLower(matchQ, matchQ0, low.slice(1), name.slice(1), cutoff)
          : fuzzyScoreWithLower(matchQ, matchQ0, low, name, cutoff);
      }
      if (checkSpelling) {
        score = Math.max(score, spellingScore(matchQ, wantUnderscore ? low.slice(1) : low));
      }
      if (score <= 0) return;
      score += adjustment;
      if (ref?.tags?.includes("fm") && /\d$/.test(name)) score -= OPERATOR_PENALTY;
      if (!canEnterTopK(top, maxItems, score, name, true) || seen.has(name)) return;
      seen.add(name);
      const detail = !ref ? "score" : alias ? `alias of ${ref.name}` : shortSummary(ref);
      const item = makeCodeItem(name, ref ? "fn" : "local", detail, ref?.valueOnly);
      insertTopK(top, maxItems, score, name, true, item);
    };

    for (const name of locals) consider(name, name.toLowerCase());
    for (let i = 0; i < catalog.refs.length; i += 1) {
      const ref = catalog.refs[i];
      if (cache.excluded[i] || isHidden(ref, hidden)) continue;
      consider(ref.name, cache.names[i], ref, cache.nameMasks[i]);
      const syns = cache.syns[i];
      const masks = cache.synMasks[i];
      if (!ref.synonyms || !syns || !masks) continue;
      for (let j = 0; j < syns.length; j += 1) {
        consider(ref.synonyms[j], syns[j], ref, masks[j]);
      }
    }
  };

  collect(false);
  // Keep the common prefix path cheap. Rerank loose matches alongside corrections.
  if (matchQ.length >= 3 && (!top.length || top[0].score < MAX_LOOSE_SCORE + LOCAL_BONUS)) {
    top.length = 0;
    seen.clear();
    collect(true);
  }

  return finishTopK(start, caret, top);
}

function lookupRefEntry(name: string, refByName: Reference): RefItem | null {
  const direct = refByName.get(name);
  if (direct !== undefined && !isVocabRef(direct)) return direct;
  const low = name.toLowerCase();
  if (low !== name) {
    const ci = refByName.get(low);
    if (ci !== undefined && !isVocabRef(ci)) return ci;
  }
  return null;
}

/** The entry of the name that starts at `at`. Hydra code can call a function of the score, such as
 * `slider`. After a dot it has methods of its own only. */
function entryAt(text: string, at: number, name: string, names: ScoreNames): RefItem | null {
  const own = namesAt(text, at, names);
  const entry = lookupRefEntry(name, own);
  if (entry !== null || own === names.refByName || /\.\s*$/.test(text.slice(0, at))) return entry;
  return lookupRefEntry(name, names.refByName);
}

/** Resolves the RefItem for the function under `offset` OR the enclosing call `callee(...)`.
 * Matches Rustel Studio Ctrl+D: works directly on a callee/value AND anywhere inside call arguments. */
export function resolveDocTarget(text: string, offset: number, names: ScoreNames): RefItem | null {
  if (names.refByName.size === 0 || offset < 0 || offset > text.length) return null;
  const lexCtx = detectCaretContext(text, offset);
  if (lexCtx === "comment") return null;

  // 1. Direct identifier touching caret (only in code context, not inside a quoted string).
  if (lexCtx === null) {
    let a = offset;
    let b = offset;
    while (a > 0 && isWordCode(text.charCodeAt(a - 1))) a -= 1;
    while (b < text.length && isWordCode(text.charCodeAt(b))) b += 1;
    if (b > a && !isDigitCode(text.charCodeAt(a))) {
      const hit = entryAt(text, a, text.slice(a, b), names);
      if (hit !== null) return hit;
    }
  }

  // 2. Scan forward from 0..offset tracking strings/comments/parens to find all open enclosing calls.
  // Innermost known reference callee wins (handles nested calls like `.lpf(slider(800, ...))` and multiline chains).
  const limit = Math.min(offset, text.length);
  const openCalls: { name: string; at: number }[] = [];
  let quote = 0;
  for (let i = 0; i < limit; i += 1) {
    const ch = text.charCodeAt(i);
    if (quote !== 0) {
      if (ch === 92) {
        i += 1;
        continue;
      }
      if (ch === quote || (ch === 10 && quote !== 96)) quote = 0;
      continue;
    }
    if (ch === 47) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        const nl = text.indexOf("\n", i + 2);
        if (nl < 0) break;
        i = nl;
        continue;
      }
      if (next === 42) {
        const end = text.indexOf("*/", i + 2);
        if (end < 0) break;
        i = end + 1;
        continue;
      }
    }
    if (ch === 34 || ch === 39 || ch === 96) {
      quote = ch;
      continue;
    }
    if (ch === 40) {
      let end = i;
      while (end > 0 && isSpaceCode(text.charCodeAt(end - 1))) end -= 1;
      let start = end;
      while (start > 0 && isWordCode(text.charCodeAt(start - 1))) start -= 1;
      const isName = end > start && !isDigitCode(text.charCodeAt(start));
      openCalls.push({ name: isName ? text.slice(start, end) : "", at: start });
    } else if (ch === 41) {
      if (openCalls.length > 0) openCalls.pop();
    }
  }

  for (let k = openCalls.length - 1; k >= 0; k -= 1) {
    const { name, at } = openCalls[k];
    if (name === "") continue;
    const hit = entryAt(text, at, name, names);
    if (hit !== null) return hit;
  }
  return null;
}

function formatRefSignature(item: RefItem): string {
  if (item.valueOnly) return item.name;
  const names = item.params ?? item.paramDocs?.map((p) => p.name);
  const params = names?.length ? `(${names.join(", ")})` : "()";
  return `${item.name}${params}`;
}

/** Looks up signature/doc text for the identifier at `offset` or its enclosing call. */
export function lookupSignatureDoc(text: string, offset: number, names: ScoreNames): string | null {
  const item = resolveDocTarget(text, offset, names);
  if (item === null) return null;
  return `${formatRefSignature(item)} — ${item.summary}`;
}

/** Checks if `offset` sits inside a JS comment or string literal (skipping non-code hovers). */
function isNonCodeAt(text: string, offset: number): boolean {
  const limit = Math.min(offset, text.length);
  let quote = 0;
  for (let i = 0; i < limit; i += 1) {
    const ch = text.charCodeAt(i);
    if (quote !== 0) {
      if (ch === 92) {
        i += 1;
        continue;
      }
      if (ch === quote || (ch === 10 && quote !== 96)) quote = 0;
      continue;
    }
    if (ch === 47) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        const nl = text.indexOf("\n", i + 2);
        if (nl < 0 || limit <= nl) return true;
        i = nl;
        continue;
      }
      if (next === 42) {
        const end = text.indexOf("*/", i + 2);
        if (end < 0 || limit < end + 2) return true;
        i = end + 1;
        continue;
      }
    }
    if (ch === 34 || ch === 39 || ch === 96) quote = ch;
  }
  return quote !== 0;
}

function directWordDocAt(
  text: string,
  offset: number,
  names: ScoreNames,
): { item: RefItem; start: number } | null {
  if (offset < 0 || offset > text.length) return null;
  let a = offset;
  let b = offset;
  while (a > 0 && isWordCode(text.charCodeAt(a - 1))) a -= 1;
  while (b < text.length && isWordCode(text.charCodeAt(b))) b += 1;
  if (b <= a || isDigitCode(text.charCodeAt(a)) || isNonCodeAt(text, a)) return null;
  const hit = entryAt(text, a, text.slice(a, b), names);
  return hit !== null ? { item: hit, start: a } : null;
}

function selectedDocTarget(
  text: string,
  selStart: number,
  selEnd: number,
  names: ScoreNames,
): { item: RefItem; start: number } | null {
  if (selEnd <= selStart) return null;
  const raw = text.slice(selStart, selEnd);
  if (raw.length > 36 || raw.includes("\n")) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) return null;
  // Only show a floating selection tooltip for an explicit symbol lookup (`lpf`, `.gain`, `note()`),
  // never when selecting arbitrary arguments or chunks of code to edit/delete.
  const leadStrip = trimmed.startsWith(".") ? trimmed.slice(1) : trimmed;
  const clean = leadStrip.endsWith("()") ? leadStrip.slice(0, -2) : leadStrip;
  if (!/^[A-Za-z_$][\w$]*$/.test(clean)) return null;
  if (isNonCodeAt(text, selStart)) return null;
  const direct = entryAt(text, text.indexOf(clean, selStart), clean, names);
  return direct !== null ? { item: direct, start: selStart } : null;
}

/** Resolves unified hover + text-selection tooltip & bottom doc hint for diagnostics and functions. */
export function resolveHoverTarget(
  text: string,
  hoverOffset: number | null,
  caret: number,
  selStart: number,
  selEnd: number,
  diagnostics: readonly LintDiagnostic[],
  names: ScoreNames | null,
): { tip: EditorHoverTip | null; docHint: string | null } {
  const diagAt = (a: number, b: number): LintDiagnostic | null => {
    let best: LintDiagnostic | null = null;
    for (let i = 0; i < diagnostics.length; i += 1) {
      const d = diagnostics[i];
      if (d.line === 0) continue;
      const dTo = Math.max(d.to, d.from + 1);
      if (b >= d.from && a <= dTo) {
        if (!best || (d.severity === "error" && best.severity !== "error")) best = d;
      }
    }
    return best;
  };

  if (hoverOffset !== null) {
    const d = diagAt(hoverOffset, hoverOffset);
    if (d !== null) {
      return {
        tip: { offset: d.from, message: d.message, severity: d.severity },
        docHint: `${d.severity}: ${d.message}`,
      };
    }
    if (names !== null) {
      const hit = directWordDocAt(text, hoverOffset, names);
      if (hit !== null) {
        const sig = formatRefSignature(hit.item);
        return {
          tip: {
            offset: hit.start,
            badge: sig,
            message: hit.item.summary,
            severity: "info",
            doc: hit.item,
          },
          docHint: `${sig} — ${hit.item.summary}`,
        };
      }
    }
  }

  // Treat a focused single-symbol or single-line diagnostic selection as hover.
  if (
    selEnd > selStart &&
    selEnd - selStart <= 64 &&
    !text.slice(selStart, selEnd).includes("\n")
  ) {
    const d = diagAt(selStart, selEnd);
    if (d !== null) {
      return {
        tip: { offset: d.from, message: d.message, severity: d.severity },
        docHint: `${d.severity}: ${d.message}`,
      };
    }
    if (names !== null) {
      const hit = selectedDocTarget(text, selStart, selEnd, names);
      if (hit !== null) {
        const sig = formatRefSignature(hit.item);
        return {
          tip: {
            offset: hit.start,
            badge: sig,
            message: hit.item.summary,
            severity: "info",
            doc: hit.item,
          },
          docHint: `${sig} — ${hit.item.summary}`,
        };
      }
    }
  }

  return {
    tip: null,
    docHint: names !== null ? lookupSignatureDoc(text, caret, names) : null,
  };
}
