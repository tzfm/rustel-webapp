// What a name in a score stands for. Hydra code has names of its own: `osc(10).out()` is a shader
// source, and `note("c").osc()` sends a pattern to a port. Native rustel decides it the same way.

import type { RefItem } from "./browser.ts";
import { maskCommentsAndStrings } from "./score-text.ts";

/** The entries of the reference, by name and by synonym. */
export type Reference = ReadonlyMap<string, RefItem>;

/** The names of a score. Only its Hydra code reads the ones of Hydra. */
export interface ScoreNames {
  refByName: Reference;
  hydraByName?: Reference;
}

/** Whether an entry stands behind a dot, as `kaleid` does. */
export const isMethod = ({ tags }: RefItem): boolean => tags?.includes("method") ?? false;

/** The page draws a sketch without `initHydra()` too. */
const SKETCH_RE = /\binit(?:Hydra|Cam)\s*\(|\.\s*out\s*\(/;
/** The first name of a statement, behind an `await` or a declaration, and the sign after it. */
const HEAD_RE = /^\s*(?:await\s+)?(?:(?:const|let|var)\s+[\w$]+\s*=\s*)?([\w$]*)\s*(=(?![=>])|:)?/;
/** These are controls of a pattern too, so only `speed = 2` sets the clock of Hydra. */
const CLOCK = new Set(["speed", "bpm", "fps", "time"]);

/** Where the statements of a score start. A line goes on with the statement above it when it starts
 * with a dot or a closing bracket, or when that statement ends open. A bracket that is open further
 * up changes nothing, so a score that someone types in keeps its statements. */
function readStarts(code: string): number[] {
  const starts: number[] = [];
  let above = "";
  let from = 0;
  let gap: number | undefined;
  for (const line of code.split("\n")) {
    if (line.trim() === "") gap ??= from;
    else {
      const goesOn = /^\s*[.)\]]/.test(line) || /(?:[(,.:=]|=>)\s*$/.test(above);
      if (above === "" || !goesOn) starts.push(...(gap === undefined ? [from] : [gap, from]));
      above = line;
      gap = undefined;
    }
    from += line.length + 1;
  }
  if (gap !== undefined) starts.push(gap);
  return starts.flatMap((start, i) => {
    const parts = [start];
    let depth = 0;
    for (const { 0: sign, index } of code.slice(start, starts[i + 1]).matchAll(/[([{}\]);]/g)) {
      if (sign !== ";") depth = Math.max(0, depth + ("([{".includes(sign) ? 1 : -1));
      else if (depth === 0) parts.push(start + index + 1);
    }
    return parts;
  });
}

interface Statement {
  from: number;
  isHydra: boolean;
}

/** The statements of a score. The ones of Hydra start with a name of Hydra. On an empty line, and
 * while someone types that name, the statement above decides. */
function readStatements(code: string, hydra: Reference): Statement[] {
  const starts = readStarts(code);
  let above = false;
  return starts.map((from, i) => {
    const text = code.slice(from, starts[i + 1]).replace(/[\s;]+$/, "");
    const [head, name, sign] = HEAD_RE.exec(text) as RegExpExecArray;
    const isTyped = head === text && sign === undefined && !name.startsWith("$");
    const entry = sign === ":" || (CLOCK.has(name) && sign !== "=") ? undefined : hydra.get(name);
    const opens = name === "initHydra";
    const own = !opens && entry !== undefined && !isMethod(entry);
    const isHydra = isTyped ? above : own;
    if (text !== "") above = own || opens;
    return { from, isHydra };
  });
}

/** Whether the code up to `at` leaves the bracket of an `H(` open. Its argument is a pattern. */
function isInPattern(code: string, from: number, at: number): boolean {
  let closed = 0;
  for (let i = at - 1; i >= from; i -= 1) {
    if (code[i] === ")") closed += 1;
    else if (code[i] === "(" && closed > 0) closed -= 1;
    else if (code[i] === "(" && /(?:^|[^.\w$])H\s*$/.test(code.slice(from, i))) return true;
  }
  return false;
}

let last: { text: string; hydra: Reference; code: string; statements: Statement[] } | undefined;

/** The names that the code at `at` reads. */
export function namesAt(text: string, at: number, names: ScoreNames): Reference {
  const { refByName, hydraByName: hydra } = names;
  if (hydra === undefined) return refByName;
  if (last?.text !== text || last.hydra !== hydra) {
    const code = maskCommentsAndStrings(text);
    const statements = SKETCH_RE.test(code) ? readStatements(code, hydra) : [];
    last = { text, hydra, code, statements };
  }
  const { code, statements } = last;
  const statement = statements.findLast(({ from }) => from <= at);
  return statement?.isHydra && !isInPattern(code, statement.from, at) ? hydra : refByName;
}

/** The names of a reference. Of two entries with one name, the first stays. */
export function scoreNames(refs: readonly RefItem[]): Required<ScoreNames> {
  const byName = (entries: readonly RefItem[]): Reference => {
    const names = new Map<string, RefItem>();
    for (const entry of entries) {
      for (const name of [entry.name, ...(entry.synonyms ?? [])]) {
        for (const key of [name, name.toLowerCase()]) if (!names.has(key)) names.set(key, entry);
      }
    }
    return names;
  };
  return {
    refByName: byName(refs),
    hydraByName: byName(refs.filter(({ tags }) => tags?.includes("hydra"))),
  };
}
