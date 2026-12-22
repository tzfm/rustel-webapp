// The calls of a score with the numbers that a hand can move: the arguments of a call, and the
// entries of its options object. Half of an expression is no number, so no move writes a score
// that means something else.

import { type ParsedSliderCall, parseSlidersFromText } from "./inline-sliders.ts";
import { maskCommentsAndStrings } from "./score-text.ts";

export interface Span {
  from: number;
  to: number;
}

/** One replacement in a text. */
export interface Slice extends Span {
  insert: string;
}

export interface CallNumber extends Span {
  /** The argument that it is, from 0, or its key in the options. */
  place: number | string;
  value: number;
  /** The `slider(...)` around it. */
  slider?: ParsedSliderCall;
  /** Its entry in the options, and where the code of the entry starts. */
  entry?: { index: number; from: number };
}

export interface CallOptions {
  /** Where the `{` is. */
  open: number;
  /** The parts between the commas. */
  entries: Span[];
  /** The keys in the score, also those without a number. */
  keys: string[];
}

/** A call, from its name to the end of its brackets. */
export interface ScoreCall extends Span {
  name: string;
  /** Where the `(` is. */
  open: number;
  /** False while a bracket of the call is still open. */
  closed: boolean;
  numbers: CallNumber[];
  options?: CallOptions;
  /** The call around a slider that is no whole argument. */
  outer?: string;
}

interface Bracket extends Span {
  kind: string;
  closed: boolean;
  parts: Span[];
}

const OPENS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** The brackets of a text by their places, each with the parts between its commas. An open one
 * goes to the end. */
function readBrackets(code: string): Map<number, Bracket> {
  const all = new Map<number, Bracket>();
  const open: Bracket[] = [];
  const endPart = ({ from, parts }: Bracket, at: number) =>
    parts.push({ from: (parts.at(-1)?.to ?? from) + 1, to: at });
  const end = (bracket: Bracket, at: number, closed: boolean) => {
    endPart(bracket, at);
    Object.assign(bracket, { to: at, closed });
  };
  for (const { 0: kind, index: at } of code.matchAll(/[()[\]{},]/g)) {
    if (kind === ",") {
      const inner = open.at(-1);
      if (inner) endPart(inner, at);
    } else if (kind in OPENS) {
      const own = open.findLastIndex((bracket) => bracket.kind === OPENS[kind]);
      if (own < 0) continue;
      // What is still open in it ends with it.
      for (const [i, bracket] of open.splice(own).entries()) end(bracket, at, i === 0);
    } else {
      const bracket: Bracket = { kind, from: at, to: at, closed: false, parts: [] };
      all.set(at, bracket);
      open.push(bracket);
    }
  }
  for (const bracket of open) end(bracket, code.length, false);
  return all;
}

const GAP = "(?:\\s|\\/\\/[^\\n]*|\\/\\*.*?\\*\\/)*";
const GAP_RE = new RegExp(GAP, "sy");
const KEY_RE = new RegExp(`(?:([\\w$]+)|(["'])((?:\\\\.|(?!\\2).)*)\\2)${GAP}(:)?`, "sy");

/** Where the code of a part starts, after its spaces and comments. */
function codeStart(text: string, { from, to }: Span): number {
  GAP_RE.lastIndex = from;
  GAP_RE.test(text);
  return Math.min(GAP_RE.lastIndex, to);
}

/** Where the name before a `(` starts and ends. */
function nameBefore(code: string, open: number): Span {
  let to = open;
  while (/\s/.test(code[to - 1] ?? "")) to -= 1;
  let from = to;
  while (/[\w$]/.test(code[from - 1] ?? "")) from -= 1;
  return { from, to };
}

function parse(text: string): ScoreCall[] {
  const code = maskCommentsAndStrings(text);
  const brackets = readBrackets(code);
  const sliders = new Map(parseSlidersFromText(text).map((slider) => [slider.callFrom, slider]));

  /** The number that a part holds, or the slider that it is. */
  const numberIn = (part: Span): Omit<CallNumber, "place"> | undefined => {
    const from = codeStart(text, part);
    const written = code.slice(from, part.to).trimEnd();
    const slider = sliders.get(from);
    if (slider?.callTo === from + written.length) {
      sliders.delete(from);
      return { from: slider.from, to: slider.to, value: slider.value, slider };
    }
    const value = /^[\d.+\-eE]+$/.test(written) ? Number(written) : Number.NaN;
    return Number.isFinite(value) ? { from, to: from + written.length, value } : undefined;
  };

  const calls: ScoreCall[] = [];
  for (const bracket of brackets.values()) {
    if (bracket.kind !== "(") continue;
    const head = nameBefore(code, bracket.from);
    const name = code.slice(head.from, head.to);
    if (!/^[A-Za-z_$]/.test(name) || name === "slider") continue;
    const { from: open, to, closed, parts } = bracket;
    const call: ScoreCall = { name, from: head.from, to: to + 1, open, closed, numbers: [] };
    calls.push(call);
    for (const [place, part] of parts.entries()) {
      const object = call.options ? undefined : brackets.get(codeStart(text, part));
      if (object?.kind !== "{") {
        const number = numberIn(part);
        if (number) call.numbers.push({ place, ...number });
        continue;
      }
      const keys: string[] = [];
      call.options = { open: object.from, entries: object.parts, keys };
      call.closed &&= object.closed;
      for (const [index, entry] of object.parts.entries()) {
        const from = codeStart(text, entry);
        KEY_RE.lastIndex = from;
        const [, word, , quoted, colon] = KEY_RE.exec(text) ?? [];
        const key = word ?? quoted?.replace(/\\(.)/g, "$1");
        if (key === undefined) continue;
        keys.push(key);
        // Of two entries with one key, the score reads the last.
        call.numbers = call.numbers.filter((number) => number.place !== key);
        const number = colon && numberIn({ from: KEY_RE.lastIndex, to: entry.to });
        if (number) call.numbers.push({ place: key, ...number, entry: { index, from } });
      }
    }
  }
  for (const slider of sliders.values()) {
    const { callFrom: from, callTo: to, value } = slider;
    const number = { place: 0, from: slider.from, to: slider.to, value, slider };
    const outer = calls.findLast((call) => call.open < from && from < call.to)?.name;
    calls.push({ name: "slider", from, to, open: from, closed: true, numbers: [number], outer });
  }
  return calls.sort((a, b) => a.from - b.from);
}

let last: { text: string; calls: ScoreCall[] } | undefined;

/** The calls of a score, in the order of their names. */
export function readCalls(text: string): ScoreCall[] {
  if (last?.text !== text) last = { text, calls: parse(text) };
  return last.calls;
}

/** The call whose name the caret touches, or the innermost one around the caret. */
export function callAt(calls: readonly ScoreCall[], caret: number): ScoreCall | undefined {
  const named = calls.filter(({ name }) => name !== "slider");
  return (
    named.find(({ from, name }) => from <= caret && caret <= from + name.length) ??
    named.findLast(({ open, to }) => open < caret && caret < to)
  );
}

/** Takes an entry out of the options, with one comma, so the object stays a list. Comments stay.
 * A line that the entry had to itself goes. */
export function withoutEntry(
  text: string,
  { entries }: CallOptions,
  { to, slider, entry = { index: 0, from: 0 } }: CallNumber,
): Slice {
  const { index, from } = entry;
  const end = slider?.callTo ?? to;
  const lineFrom = text.lastIndexOf("\n", from - 1) + 1;
  const lineEnd = (at: number) => text.slice(at).search(/\n|$/) + at;
  const blank = (a: number, b: number) => text.slice(a, b).trim() === "";
  const pastSpaces = (at: number) => text.slice(at).search(/[^ \t]|$/) + at;
  if (index < entries.length - 1) {
    const comma = entries[index].to;
    if (!blank(end, comma)) {
      return { from, to: comma + 1, insert: text.slice(pastSpaces(end), comma) };
    }
    const next = pastSpaces(comma + 1);
    const ownLine = blank(lineFrom, from) && blank(next, lineEnd(next));
    if (!ownLine) return { from, to: next, insert: "" };
    return { from: lineFrom, to: Math.min(lineEnd(next) + 1, text.length), insert: "" };
  }
  // The last entry goes with the comma before it, and with the line break of its own line.
  const spaces = /[ \t]*$/.exec(text.slice(0, from))?.[0].length ?? 0;
  let start = from - spaces;
  if (start > 0 && start === lineFrom && blank(end, lineEnd(end))) {
    start -= text[start - 2] === "\r" ? 2 : 1;
  }
  if (index === 0) return { from: start, to: end, insert: "" };
  const comma = entries[index - 1].to;
  return { from: comma, to: end, insert: text.slice(comma + 1, Math.max(comma + 1, start)) };
}

/** Puts an entry in front of the others, or an object with it in a call that has nothing in it.
 * Undefined for a call that has no place for it. */
export function withEntry(text: string, call: ScoreCall, entry: string): Slice | undefined {
  const { closed, options, open, to } = call;
  if (!closed) return undefined;
  if (options) {
    const from = options.open + 1;
    const gap = /^\s*/.exec(text.slice(from))?.[0] ?? "";
    const at = from + gap.length;
    const empty = options.entries.length === 1 && at >= options.entries[0].to;
    const end = empty ? " " : gap === "" ? ", " : `,${gap}`;
    return { from: at, to: at, insert: `${gap === "" ? " " : ""}${entry}${end}` };
  }
  if (text.slice(open + 1, to - 1).trim() !== "") return undefined;
  return { from: open + 1, to: open + 1, insert: `{ ${entry} }` };
}

/** A key as a score writes it, in quotes when it is no name. */
export const scoreKey = (key: string): string =>
  /^(?:[A-Za-z_]\w*|\d+)$/.test(key) ? key : `'${key.replace(/[\\']/g, "\\$&")}'`;
