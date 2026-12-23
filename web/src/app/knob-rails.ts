// The rails of a score: which numbers have one, its name, and how far it travels.

import { isFrequency, isLogTravel } from "./inline-sliders.ts";
import { type CallNumber, callAt, readCalls, type ScoreCall, type Span } from "./knob-calls.ts";
import { isOption, type Travel, travelOf } from "./knob-ranges.ts";
import { namesAt, type Reference, type ScoreNames } from "./score-names.ts";

/** A number of the score, or an option that the score leaves out. */
export interface ParsedKnob extends Span {
  label: string;
  /** The call, when the label does not name it. */
  context?: string;
  line: number;
  call: ScoreCall;
  place: number | string;
  /** Undefined for an option that the score leaves out. */
  number?: CallNumber;
  value: number;
  min: number;
  max: number;
  step: number;
  log: boolean;
}

/** An option that a hand took out of a call. */
export interface AbsentOption {
  key: string;
  value: number;
  /** Where it was. */
  at: number;
}

/** What there is to know next to the score. */
export interface KnobSource {
  names?: ScoreNames;
  /** The call at the caret also has rails for the options that it leaves out. */
  caret?: number;
  /** The travel of a rail that has one already. */
  travel?(call: ScoreCall, place: number | string, value: number): Travel | undefined;
  absent?(call: ScoreCall): AbsentOption[];
}

/** How many options a call shows. */
const SUGGESTED = 10;

type Row = ParsedKnob & { at: number; order: number };

function railsOf(
  call: ScoreCall,
  reference: Reference | undefined,
  source: KnobSource,
  suggest: boolean,
): Row[] {
  const entry = reference?.get(call.name);
  const options = entry?.options ?? [];
  const home = (call.options?.open ?? call.open) + 1;
  const rows: Row[] = [];
  const add = (
    place: number | string,
    value: number,
    { from, to }: Span,
    number?: CallNumber,
  ): void => {
    const isKey = typeof place === "string";
    const known = isKey ? options.findIndex((option) => isOption(option, place)) : -1;
    const slider = number?.slider;
    const [min, max, step] = slider
      ? [slider.min, slider.max, slider.step]
      : (source.travel?.(call, place, value) ?? travelOf(value, reference, call.name, place));
    const control = isKey ? place : place === 0 ? call.name : "";
    const frequency = slider?.frequency || (known < 0 && isFrequency(control));
    rows.push({
      label: isKey
        ? (options[known]?.key ?? place)
        : entry?.paramDocs?.[place]?.name || `#${place}`,
      context: call.name,
      line: 0,
      call,
      place,
      number,
      from,
      to,
      value,
      min,
      max,
      step,
      log: isLogTravel(frequency, min, max),
      // The options of a documented call stand in the order of the reference.
      at: isKey && options.length > 0 ? home : from,
      order: known < 0 ? options.length : known,
    });
  };

  for (const number of call.numbers) {
    // A control takes a number. It reads no object.
    if (typeof number.place === "number" || !entry?.control)
      add(number.place, number.value, number, number);
  }
  const keys = [...(call.options?.keys ?? [])];
  for (const { key, value, at } of source.absent?.(call) ?? []) {
    if (keys.includes(key)) continue;
    keys.push(key);
    add(key, value, { from: at, to: at });
  }
  const named = suggest ? options.filter((option) => option.value !== undefined) : [];
  for (const option of named.slice(0, SUGGESTED)) {
    if (keys.some((key) => isOption(option, key))) continue;
    const [min, max] = option.range;
    const value = Math.min(max, Math.max(min, option.value ?? min));
    add(option.key, value, { from: home, to: home });
  }

  // The call names a number that is its only one.
  if (rows.length === 1 && rows[0].place === 0) {
    const slider = rows[0].number?.slider !== undefined;
    rows[0].label = slider ? "slider" : call.name;
    rows[0].context = call.name === "slider" ? call.outer : slider ? call.name : undefined;
  }
  return rows;
}

/** The rails of the whole score, in the order of their numbers. */
export function extractAllKnobs(text: string, source: KnobSource = {}): ParsedKnob[] {
  const calls = readCalls(text);
  const here = source.caret === undefined ? undefined : callAt(calls, source.caret);
  const { names } = source;
  const rows = calls.flatMap((call) =>
    railsOf(call, names && namesAt(text, call.from, names), source, call === here),
  );
  rows.sort((a, b) => a.at - b.at || a.order - b.order || a.from - b.from);
  let [line, read] = [1, 0];
  return rows.map(({ at, order: _, ...knob }) => {
    const from = Math.max(read, at);
    line += text.slice(read, from).split("\n").length - 1;
    read = from;
    return { ...knob, line };
  });
}

/** The lines around the caret, up to an empty one. */
function statementRangeAt(text: string, caret: number): [number, number] {
  const clamped = Math.max(0, Math.min(caret, text.length));
  let start = clamped;
  while (start > 0) {
    if (text[start - 1] === "\n" && (start < 2 || text[start - 2] === "\n")) break;
    start -= 1;
  }
  let end = clamped;
  while (end < text.length) {
    if (text[end] === "\n" && (end + 1 >= text.length || text[end + 1] === "\n")) break;
    end += 1;
  }
  return [start, end];
}

/** The rails of the pattern at the caret. */
export function extractKnobsAtCaret(
  text: string,
  caret: number,
  source: KnobSource = {},
): ParsedKnob[] {
  const [start, end] = statementRangeAt(text, caret);
  const all = extractAllKnobs(text, { ...source, caret });
  return all.filter(({ from }) => start <= from && from <= end);
}
