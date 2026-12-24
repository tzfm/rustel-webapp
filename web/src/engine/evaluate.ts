// Evaluates one score text for the Worker: transpile, run the body in the score
// host, apply the tempo, give the pattern to the engine. Supports both Firefox
// error metadata and Chrome V8 stack frames for source error locations.

import type { Position, WidgetInfo } from "../protocol.ts";
import type { SampleRequest } from "./samples.ts";
import type { Effects, SampleSpec } from "./score/names.ts";
import { messageOf, PREBAKE_LINES, type ScoreHost, WRAPPER_LINES } from "./score/score.ts";
import type { Place, Transpiled, Transpiler } from "./transpiler.ts";

/** Lines the `Function` constructor puts before the body: `function anonymous(` and `) {`. */
const FUNCTION_LINES = 2;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export interface Player {
  /** Why the score may not play. A score which gets a reason changes no tempo and no sound. */
  check?(handle: number, cps?: number): string | null;
  setCps(cps: number, frame: number): void;
  setScore(handle: number, frame: number): string | null;
}

export type Outcome =
  | {
      ok: true;
      /** The score waits for its sounds, and nothing plays it yet. */
      waits?: boolean;
      widgets: WidgetInfo[];
      miniLocations: [number, number][];
      cps?: number;
      sampleSpecs: SampleSpec[];
      bankAliases?: unknown[];
      preload: SampleRequest[];
      transpiled?: Transpiled;
    }
  /** `prebake` is the index of the prebake that failed. Then the score did not run. */
  | { ok: false; error: string; position?: Position; prebake?: number };

export interface Parts {
  transpiler: Transpiler | (() => Transpiler);
  host: ScoreHost;
  player: Player;
  frame: () => number;
}

function refused(error: string, place?: Place): Outcome {
  if (place === undefined) return { ok: false, error };
  return { ok: false, error, position: { line: place.line + 1, column: place.column + 1 } };
}

function offsetOf(text: string, place: Place): number {
  let start = 0;
  for (let line = 0; line < place.line; line += 1) {
    const next = text.indexOf("\n", start);
    if (next < 0) return -1;
    start = next + 1;
  }
  const offset = start + place.column;
  return offset <= text.length ? offset : -1;
}

function placeOf(text: string, offset: number): Place {
  const before = text.slice(0, offset);
  return { line: before.split("\n").length - 1, column: offset - (before.lastIndexOf("\n") + 1) };
}

/** The place of a byte offset, which counts the UTF-8 form of `text`. */
export function placeOfByte(text: string, offset: number): Place {
  const before = decoder.decode(encoder.encode(text).subarray(0, offset));
  return placeOf(before, before.length);
}

/** Where a word stands in a text. */
function placesOfWord(text: string, word: string): number[] {
  return [...text.matchAll(/[\w$]+/g)].filter(([w]) => w === word).map(({ index }) => index);
}

/** A place in the body as an offset in the output. */
function outputOffset(transpiled: Transpiled, place: Place): number | undefined {
  const { output, body } = transpiled;
  const added = body.length - output.length;
  let start = output.length;
  while (start > 0 && output[start - 1] === body[start - 1 + added]) start -= 1;
  while (start < output.length && body[start] === " ") start += 1;
  if (added < 0 || body.slice(0, start) !== output.slice(0, start)) return undefined;
  const offset = offsetOf(body, place);
  if (offset < 0) return undefined;
  return offset < start ? offset : Math.max(start, offset - added);
}

interface Located {
  fileName?: unknown;
  lineNumber?: unknown;
  columnNumber?: unknown;
  line?: unknown;
  column?: unknown;
  sourceURL?: unknown;
  stack?: unknown;
}

/** A place in a dynamic Function: `at ... (<anonymous>:line:col)` in the stack of V8, and
 * `...> Function:line:col` in Firefox. */
const FRAME = /^(?: +at .*<anonymous>|.*> Function):(\d+):(\d+)/gm;

/**
 * The place in the score text of an error from score code, or undefined.
 * Reads Firefox `fileName`/`lineNumber`/`columnNumber` first, then the frames
 * of the stack. WebKit gives `line` and `column`, with a `sourceURL` for an error
 * of a file only. The code starts after `skipped` lines. An error in a helper of
 * a prebake has the place of the call in the score.
 */
export function errorPlace(
  error: unknown,
  text: string,
  transpiled: Transpiled,
  transpiler: Transpiler,
  skipped = 0,
): Place | undefined {
  let at: number | undefined;
  try {
    const { fileName, lineNumber, columnNumber, line, column, sourceURL, stack } = error as Located;
    const own = sourceURL === undefined ? `> Function:${line}:${column}` : "";
    const places = `${fileName}:${lineNumber}:${columnNumber}\n${own}\n${stack}`;
    for (const [, printedLine, printedColumn] of places.matchAll(FRAME)) {
      const row = Number(printedLine) - skipped;
      if (row > 0 && row < PREBAKE_LINES) {
        at = outputOffset(transpiled, {
          line: row - 1 - FUNCTION_LINES - WRAPPER_LINES,
          column: Math.max(0, Number(printedColumn) - 1),
        });
        break;
      }
    }
  } catch {
    // A score can throw a value which has no text.
  }
  if (at === undefined) return undefined;
  const { output } = transpiled;
  // WebKit gives the end of a word.
  at = output.slice(0, at).search(/[\w$]*$/);
  const original = (offset: number) => {
    const { line, column } = placeOf(output, offset);
    return transpiler.original(line, column);
  };
  const place = original(at);
  if (!place) return undefined;
  // The columns of the map are those of the text after its rewrite, which moves them. So the word
  // is counted among its equals of the line.
  const word = output.slice(at).replace(/[^\w$].*/s, "");
  const nth = placesOfWord(output.slice(0, at), word).filter(
    (offset) => original(offset)?.line === place.line,
  ).length;
  const column = placesOfWord(text.split("\n")[place.line] ?? "", word)[nth];
  return column === undefined ? place : { ...place, column };
}

/** Runs the prebakes when their texts are new, and then the score. Without a text, the prebakes
 * run alone. When `holds` answers true, the score waits. */
export type Evaluator = (
  text: string | undefined,
  prebakes?: readonly string[],
  pre?: Transpiled,
  holds?: (handle: number, effects: Effects) => boolean,
) => Promise<Outcome>;

export function createEvaluator(parts: Parts): Evaluator {
  const { transpiler, host, player, frame } = parts;
  const getTp = () => (typeof transpiler === "function" ? transpiler() : transpiler);
  /** The texts of the prebakes that hold, as JSON. */
  let held = "[]";

  /** Transpiles a text and gives it to `run`. The answer of `run`, or a refusal. */
  async function attempt(
    text: string,
    run: (transpiled: Transpiled) => Promise<Outcome>,
    pre?: Transpiled,
    skipped = 0,
  ): Promise<Outcome> {
    let transpiled: Transpiled;
    try {
      transpiled = pre ?? getTp().run(text, skipped > 0);
    } catch (error) {
      return refused(messageOf(error));
    }
    const [first] = transpiled.diagnostics;
    if (first !== undefined) {
      return refused(
        first.message,
        first.offset === null ? undefined : placeOfByte(text, first.offset),
      );
    }
    try {
      return await run(transpiled);
    } catch (error) {
      if (host.binding.poisoned()) throw error;
      const message = messageOf(error);
      // The place that a browser gives is the call around a name that nothing defines.
      const unknown = transpiled.reads.find(([name]) => message === `${name} is not defined`);
      if (unknown) return refused(message, placeOfByte(text, unknown[1]));
      let place: Place | undefined;
      // The place inside a callback that failed comes before the place of the call around it.
      for (let at = error; at !== undefined && !pre; at = host.binding.originOf(at)) {
        place = errorPlace(at, text, transpiled, getTp(), skipped) ?? place;
      }
      return refused(message, place);
    }
  }

  function outcome(transpiled?: Transpiled): Outcome {
    const { cps, sampleSpecs, bankAliases, preload } = host.names.effects;
    return {
      ok: true,
      widgets: transpiled?.widgets ?? [],
      miniLocations: transpiled?.mini_locations ?? [],
      cps,
      sampleSpecs: [...sampleSpecs],
      bankAliases: bankAliases.length > 0 ? [...bankAliases] : undefined,
      preload,
      transpiled,
    };
  }

  /** Runs these prebakes in place of the last ones. When one fails, none of them holds. */
  async function prepare(texts: string): Promise<Outcome> {
    const run = async ({ body }: Transpiled) => {
      await host.prebake(body);
      return outcome();
    };
    host.openPrebakes();
    held = "[]";
    for (const [prebake, text] of (JSON.parse(texts) as string[]).entries()) {
      const answer = await attempt(text, run, undefined, PREBAKE_LINES);
      if (!answer.ok) {
        host.closePrebakes(false);
        return { ...answer, prebake };
      }
    }
    host.closePrebakes(true);
    held = texts;
    return outcome();
  }

  return async function evaluate(text, prebakes = [], pre, holds) {
    const texts = JSON.stringify(prebakes);
    if (texts !== held) {
      const last = held;
      const answer = await prepare(texts);
      if (!answer.ok) {
        // The score that plays goes on with the prebakes it knows.
        await prepare(last);
        return answer;
      }
    }
    if (text === undefined) return outcome();

    const run = async (transpiled: Transpiled) => {
      const pattern = await host.evaluate(
        transpiled.body,
        transpiled.awaits,
        transpiled.registrations,
      );
      // A callback which did not run yet can read a name that nothing defines.
      const unknown = transpiled.reads.find(([name]) => !host.defines(name));
      if (unknown) throw new Error(`${unknown[0]} is not defined`);
      const { effects } = host.names;
      const { cps } = effects;
      const handle = host.binding.handleOf(pattern);
      let failure = player.check?.(handle, cps) ?? null;
      const waits = failure === null && holds?.(handle, effects);
      if (failure === null && !waits) {
        if (cps !== undefined) player.setCps(cps, frame());
        failure = player.setScore(handle, frame());
      }
      if (failure !== null) return refused(failure);
      host.binding.endScore(!waits);
      return { ...outcome(transpiled), waits };
    };
    const answer = await attempt(text, run, pre);
    if (!answer.ok) host.binding.endScore(false);
    return answer;
  };
}
