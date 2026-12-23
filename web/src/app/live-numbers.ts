// The numbers of a score in the score that plays. A rail moves a number there and leaves the other
// edits of the text out, until the text is evaluated.

import { extractLocalNames } from "./complete.ts";
import { type CallNumber, readCalls, type ScoreCall, type Slice } from "./knob-calls.ts";
import { namesAt, type ScoreNames } from "./score-names.ts";
import { placeBefore, textEdits } from "./score-text.ts";

/** Whether a move of a number plays while auto-evaluate is off, as in native rustel: a slider, the
 * value of a control, or an argument that a function reads as a pattern. A number in an object, in
 * Hydra code, or of a function that the score defines waits for the next update. */
export function movesLive(
  text: string,
  names: ScoreNames | undefined,
  { name, from }: ScoreCall,
  { place, slider }: CallNumber,
): boolean {
  if (slider) return true;
  if (typeof place === "string" || names === undefined) return false;
  const live = namesAt(text, from, names).get(name)?.live ?? 0;
  return place < live && !extractLocalNames(text).all.includes(name);
}

/** Finds what the score that plays has in the place of a number of `text`, or of an option that
 * `text` leaves out. The call reads the same there up to it. */
export function numbersThatPlay(
  playing: string,
  text: string,
): (call: ScoreCall, place: number | string, number?: CallNumber) => CallNumber | undefined {
  const edits = textEdits(playing, text);
  const calls = new Map(readCalls(playing).map((call) => [call.from, call]));
  return (call, place, number) => {
    // The other options do not matter to an option.
    const options = (call.options?.open ?? call.open) + 1;
    const start = typeof place === "number" && number ? number.from : options;
    const head = placeBefore(edits, call.from, start);
    const there = head && calls.get(head[0])?.numbers.find((other) => other.place === place);
    if (!there || !number) return there;
    const own = placeBefore(edits, number.entry?.from ?? call.from, number.from);
    return own?.[1] === there.from ? there : undefined;
  };
}

/** The score that plays, with the numbers that a hand moved in `text`. */
export function withMovedNumbers(
  playing: string,
  text: string,
  moved: readonly { call: ScoreCall; number: CallNumber }[],
): string {
  const find = numbersThatPlay(playing, text);
  const slices = moved.flatMap(({ call, number }): Slice[] => {
    const at = find(call, number.place, number);
    const insert = text.slice(number.from, number.to);
    return at ? [{ from: at.from, to: at.to, insert }] : [];
  });
  return slices
    .sort((a, b) => b.from - a.from)
    .reduce(
      (score, { from, to, insert }) => score.slice(0, from) + insert + score.slice(to),
      playing,
    );
}
