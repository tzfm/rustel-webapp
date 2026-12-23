// Evaluates one score text for the Worker: transpile, run the body in the score
// host, apply the tempo, give the pattern to the engine. Supports both Firefox
// error metadata and Chrome V8 stack frames for source error locations.

import type { Position, WidgetInfo } from "../protocol.ts";
import type { SampleRequest } from "./samples.ts";
import type { Effects, SampleSpec } from "./score/names.ts";
import { type ScoreHost, WRAPPER_LINES } from "./score/score.ts";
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
      transpiled: Transpiled;
    }
  | { ok: false; error: string; position?: Position };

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

function messageOf(error: unknown): string {
  try {
    return String((error as Error | undefined)?.message ?? error);
  } catch {
    return "The score threw a value which has no text.";
  }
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

function outputPlace(transpiled: Transpiled, place: Place): Place | undefined {
  const { output, body } = transpiled;
  const added = body.length - output.length;
  let start = output.length;
  while (start > 0 && output[start - 1] === body[start - 1 + added]) start -= 1;
  while (start < output.length && body[start] === " ") start += 1;
  if (added < 0 || body.slice(0, start) !== output.slice(0, start)) return undefined;
  const offset = offsetOf(body, place);
  if (offset < 0) return undefined;
  return placeOf(output, offset < start ? offset : offset < start + added ? start : offset - added);
}

interface Located {
  fileName?: unknown;
  lineNumber?: unknown;
  columnNumber?: unknown;
  stack?: unknown;
}

/** A frame of V8 in a dynamic Function: `    at ... (<anonymous>:line:col)` or `    at <anonymous>:line:col`. */
const V8_FRAME = /^ +at .*<anonymous>:(\d+):(\d+)/m;

/**
 * The place in the score text of an error from score code, or undefined.
 * Reads Firefox `fileName`/`lineNumber`/`columnNumber` first, then falls back
 * to Chrome V8 `<anonymous>:line:col` stack frames.
 */
export function errorPlace(
  error: unknown,
  transpiled: Transpiled,
  transpiler: Transpiler,
): Place | undefined {
  let line = 0;
  let column = 0;
  try {
    const { fileName, lineNumber, columnNumber, stack } = error as Located;
    const frame = V8_FRAME.exec(String(stack));
    const [atLine, atColumn] = String(fileName).endsWith("> Function")
      ? [lineNumber, columnNumber]
      : [frame?.[1], frame?.[2]];
    line = Number(atLine);
    column = Number(atColumn);
  } catch {
    return undefined;
  }
  // Without a place, the numbers are NaN.
  if (!(line > 0 && column >= 0)) return undefined;
  const printed = outputPlace(transpiled, {
    line: line - 1 - FUNCTION_LINES - WRAPPER_LINES,
    column: Math.max(0, column - 1),
  });
  return printed && transpiler.original(printed.line, printed.column);
}

export function createEvaluator(
  parts: Parts,
): (
  text: string,
  pre?: Transpiled,
  holds?: (handle: number, effects: Effects) => boolean,
) => Promise<Outcome> {
  const { transpiler, host, player, frame } = parts;
  const getTp = () => (typeof transpiler === "function" ? transpiler() : transpiler);

  return async function evaluate(text, pre, holds) {
    let transpiled: Transpiled;
    if (pre !== undefined) {
      transpiled = pre;
    } else {
      try {
        transpiled = getTp().run(text);
      } catch (error) {
        return refused(messageOf(error));
      }
    }
    const [first] = transpiled.diagnostics;
    if (first !== undefined) {
      return refused(
        first.message,
        first.offset === null ? undefined : placeOfByte(text, first.offset),
      );
    }

    try {
      const pattern = await host.evaluate(
        transpiled.body,
        transpiled.awaits,
        transpiled.registrations,
      );
      // A callback which did not run yet can read a name that nothing defines.
      const unknown = transpiled.reads.find(([name]) => !host.defines(name));
      if (unknown !== undefined) {
        host.binding.endScore(false);
        return refused(`${unknown[0]} is not defined`, placeOfByte(text, unknown[1]));
      }
      const { effects } = host.names;
      const { cps, sampleSpecs, bankAliases, preload } = effects;
      const handle = host.binding.handleOf(pattern);
      let failure = player.check?.(handle, cps) ?? null;
      const waits = failure === null && holds?.(handle, effects);
      if (failure === null && !waits) {
        if (cps !== undefined) player.setCps(cps, frame());
        failure = player.setScore(handle, frame());
      }
      host.binding.endScore(failure === null && !waits);
      if (failure !== null) return refused(failure);
      return {
        ok: true,
        waits,
        widgets: transpiled.widgets ?? [],
        miniLocations: transpiled.mini_locations ?? [],
        cps,
        sampleSpecs: [...sampleSpecs],
        bankAliases: bankAliases.length > 0 ? [...bankAliases] : undefined,
        preload,
        transpiled,
      };
    } catch (error) {
      if (host.binding.poisoned()) throw error;
      host.binding.endScore(false);
      return refused(messageOf(error), pre ? undefined : errorPlace(error, transpiled, getTp()));
    }
  };
}
