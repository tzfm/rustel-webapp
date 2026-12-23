// How far the rail of a number travels, as native Studio decides it. The reference comes first. A
// number that it does not know travels a round guess around its value.

import type { RefOption } from "./browser.ts";
import type { Reference } from "./score-names.ts";

export type Travel = [min: number, max: number, step: number];

export const isTravel = (range: unknown): range is Travel =>
  Array.isArray(range) &&
  range.length === 3 &&
  range.every(Number.isFinite) &&
  range[0] < range[1] &&
  range[2] > 0;

/** Takes the binary residue off a sum of decimals. */
const tidy = (value: number): number => Number(value.toPrecision(12));

/** Zero to twice the number, on a round end. */
export function guessTravel(value: number): Travel {
  const size = Math.abs(value);
  let end = 1;
  if (size > 1) {
    const decade = 10 ** Math.floor(Math.log10(size * 2));
    const round = [1, 2, 2.5, 5, 10].find((multiple) => multiple * decade >= size * 2);
    end = round === undefined ? size * 2 : round * decade;
  }
  // The double of a number near the largest one is no bound. The number is.
  if (!Number.isFinite(end)) end = size;
  const step = end >= 100 ? 1 : end >= 10 ? 0.1 : 0.01;
  return value < 0 ? [-end, 0, step] : [0, end, step];
}

/** The same with room above a number at the end of it: `cps(1)` can still go up. */
export function guessWithRoom(value: number): Travel {
  const travel = guessTravel(value);
  return value > 0 && value >= travel[1] ? guessTravel(value * 2) : travel;
}

/** A travel that reaches the number in the score. The end that the number is past goes out to it.
 * A travel above zero stays above zero, on a step fine enough for the number, so no move writes
 * the `fast(0)` that silences a pattern. */
export function widened([min, max, step]: Travel, value: number): Travel {
  if (value < min && min > 0 && value > 0) {
    const whole = (number: number) => Math.abs(number - Math.round(number)) < 1e-9;
    let parts = 1;
    while (parts <= 1000 && !whole(value * parts)) parts += 1;
    [min, step] = [value, parts > 1000 ? step : Math.min(step, 1 / parts)];
  } else if (value < min) min = tidy(Math.floor(value / step) * step);
  if (value > max) max = Math.max(guessTravel(value)[1], tidy(Math.ceil(value / step) * step));
  return [min, max, step];
}

/** Whether a key in the score is this option. The engine reads a key in any case. */
export function isOption({ key, aliases = [] }: RefOption, written: string): boolean {
  const name = written.toLowerCase();
  return [key, ...aliases].some((spelling) => spelling.toLowerCase() === name);
}

/** The number that an option comes on at: what the call takes without it, which changes nothing, or
 * the middle of its travel. The low end of a rate can stop the call. */
export function startOf({ range: [min, max, step], value }: RefOption): number {
  const middle = min + Math.round((max - min) / 2 / step) * step;
  return Math.min(max, Math.max(min, value ?? tidy(middle)));
}

/** The travel of a number: argument `place` of `call`, or the entry `place` of its options. */
export function travelOf(
  value: number,
  reference: Reference | undefined,
  call: string,
  place: number | string,
): Travel {
  const entry = reference?.get(call);
  let number = typeof place === "number" ? entry?.paramDocs?.[place]?.range : undefined;
  if (typeof place === "string") {
    const range = entry?.options?.find((option) => isOption(option, place))?.range;
    if (range && value >= range[0] && value <= range[1]) return range;
    // A key can name a control, as in `set({ cutoff: 800 })`.
    const control = reference?.get(place);
    if (control?.control) number = control.paramDocs?.[0]?.range;
  }
  if (number) return widened(number, value);
  const [min, max, step] = guessWithRoom(value);
  // A count that nothing documents stays a count.
  return [min, max, Number.isInteger(value) && Math.abs(value) >= 2 ? 1 : step];
}
