// What native Studio knows about the numbers of the reference: the travel of a slider on each, and
// the options that an object takes as numbers.

import type { RefOption, RefParamDoc } from "../web/src/app/browser.ts";
import { guessWithRoom, type Travel } from "../web/src/app/knob-ranges.ts";

/** The numbers in the tables that `crates/reference` prints. */
export interface NativeNumbers {
  travels: { entry: string; parameter: string; travel: Travel }[];
  painterOptions: { painter: string; option: string; number?: PainterNumber }[];
}

export interface ReferenceNumbers {
  travel(entry: string, parameter: string): Travel | undefined;
  options(entry: string, parameters: readonly RefParamDoc[]): RefOption[];
}

/** How a painter reads an option: its value when the score leaves it out, and its bounds. */
type PainterNumber = [value: number, min: number, max: number];

const DEFAULT_RE = /(?:defaults? to |\(default )(-?\d+(?:\.\d+)?)|(-?\d+(?:\.\d+)?) by default/i;
const SPAN_RE = /(?:^|[^\w.-])(-?\d+(?:\.\d+)?) to (-?\d+(?:\.\d+)?)/;
const ENDS_RE = /(-?\d+(?:\.\d+)?) = [^,()]+, (-?\d+(?:\.\d+)?) = /;
const CHOICE_RE = /\((\d+)\)/g;
const ALIASES_RE = /Alias(?:es)?: ([\w, ]+)/;

/** An option as its documentation has it: `0 to 1`, `-1 = relaxed, 1 = snappy`, or a list of
 * numbered choices. Undefined for one that takes no number. */
function numberOption(
  key: string,
  { type = "", desc = "" }: RefParamDoc,
  drawn: PainterNumber | undefined,
): RefOption | undefined {
  const types = type.split("|").map((name) => name.trim().toLowerCase());
  const [boolean, integer] = [types.includes("boolean"), types.includes("integer")];
  // A colour takes text. An FX index names a stage, so a move would send the signal elsewhere.
  if (!(boolean || integer || types.includes("number")) || /color$|^fxi$/i.test(key)) return;
  const text = DEFAULT_RE.exec(desc);
  const value = drawn?.[0] ?? (text ? Number(text[1] ?? text[2]) : undefined);
  const choices = [...desc.matchAll(CHOICE_RE)].map((choice) => Number(choice[1]));
  const ends =
    drawn?.slice(1) ??
    (SPAN_RE.exec(desc) ?? ENDS_RE.exec(desc))?.slice(1).map(Number) ??
    (choices.length > 1 ? choices : []);
  const [min, max] = [Math.min(...ends), Math.max(...ends)];
  let range = guessWithRoom(value ?? 0);
  if (boolean) range = [0, 1, 1];
  else if (min < max) {
    const whole = integer || choices.length > 1 || max - min > 100;
    range = [min, max, whole ? 1 : max - min > 10 ? 0.1 : 0.01];
  } else if (/midi/i.test(key)) range = [0, 127, 1];
  else if (integer) range = value ? [value < 1 ? range[0] : 1, range[1], 1] : [0, 10, 1];
  const aliases = ALIASES_RE.exec(desc)?.[1]
    .split(",")
    .map((name) => name.trim());
  return {
    key,
    ...(aliases && { aliases: aliases.filter((name) => name !== "") }),
    range,
    ...(value !== undefined && { value }),
  };
}

export function readReferenceNumbers(tables: NativeNumbers): ReferenceNumbers {
  // A name can differ from its entry by its capitals, as `setCpm` does.
  const keyOf = (entry: string, parameter: string) => `${entry} ${parameter}`.toLowerCase();
  const travels = new Map<string, Travel>();
  for (const { entry, parameter, travel } of tables.travels) {
    const key = keyOf(entry, parameter);
    if (!travels.has(key)) travels.set(key, travel);
  }
  // An option without a number is one that the painter does not draw.
  const painters = new Map<string, PainterNumber | false>(
    tables.painterOptions.map(({ painter, option, number }) => [
      keyOf(painter, option),
      number ?? false,
    ]),
  );
  return {
    travel: (entry, parameter) => travels.get(keyOf(entry, parameter)),
    options(entry, parameters) {
      const at = parameters.findIndex(
        ({ name, type }) => /^object$/i.test(type ?? "") && /^(?:options|config)$/.test(name),
      );
      if (at < 0) return [];
      // The keys are the parameters after the object, or the ones that carry its name.
      const prefix = `${parameters[at].name}.`;
      const rest = parameters.slice(at + 1);
      const named = rest.filter(({ name }) => name.startsWith(prefix));
      return (named.length > 0 ? named : rest).flatMap((parameter) => {
        const key = parameter.name.slice(named.length > 0 ? prefix.length : 0);
        const drawn = painters.get(keyOf(entry, key));
        return drawn === false ? [] : (numberOption(key, parameter, drawn) ?? []);
      });
    },
  };
}
