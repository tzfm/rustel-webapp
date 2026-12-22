// Evaluates one score text for the Worker: transpile, run the body in the score
// host, apply the tempo, give the pattern to the engine. Supports both Firefox
// error metadata and Chrome V8 stack frames for source error locations.

import type { Position, WidgetInfo } from "../protocol.ts";
import type { SampleRequest } from "./samples.ts";
import type { SampleSpec } from "./score/names.ts";
import { type ScoreHost, WRAPPER_LINES } from "./score/score.ts";
import type { Place, Transpiled, Transpiler } from "./transpiler.ts";

/** Lines the `Function` constructor puts before the body: `function anonymous(` and `) {`. */
const FUNCTION_LINES = 2;

export interface Player {
  /** Why the score may not play. A score which gets a reason changes no tempo and no sound. */
  check?(handle: number, cps?: number): string | null;
  setCps(cps: number, frame: number): void;
  setScore(handle: number, frame: number): string | null;
}

export type Outcome =
  | {
      ok: true;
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

export function placeOfByte(text: string, offset: number): Place {
  let line = 0;
  let column = 0;
  let bytes = 0;
  for (let at = 0; at < text.length && bytes < offset; ) {
    const code = text.codePointAt(at) as number;
    const units = code > 0xffff ? 2 : 1;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    at += units;
    if (code === 10) {
      line += 1;
      column = 0;
    } else {
      column += units;
    }
  }
  return { line, column };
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

/** Matches V8/Chromium dynamic Function frames: `    at ... (<anonymous>:line:col)` or `    at <anonymous>:line:col`. */
const V8_FRAME = /^\s*at\s.*<anonymous>:(\d+):(\d+)/;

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
  let found: Located;
  try {
    const { fileName, lineNumber, columnNumber, stack } = error as Located;
    found = { fileName, lineNumber, columnNumber, stack };
  } catch {
    return undefined;
  }
  let rawLine: number | undefined;
  let rawCol: number | undefined;

  if (
    typeof found.fileName === "string" &&
    found.fileName.endsWith("> Function") &&
    typeof found.lineNumber === "number" &&
    typeof found.columnNumber === "number"
  ) {
    rawLine = found.lineNumber;
    rawCol = found.columnNumber;
  } else if (typeof found.stack === "string") {
    for (const line of found.stack.split("\n")) {
      const m = V8_FRAME.exec(line);
      if (m !== null) {
        rawLine = Number(m[1]);
        rawCol = Number(m[2]);
        break;
      }
    }
  }

  if (rawLine === undefined || rawCol === undefined) {
    return undefined;
  }
  const line = rawLine - 1 - FUNCTION_LINES - WRAPPER_LINES;
  const printed = outputPlace(transpiled, { line, column: Math.max(0, rawCol - 1) });
  return printed && transpiler.original(printed.line, printed.column);
}

export function createEvaluator(
  parts: Parts,
): (text: string, pre?: Transpiled) => Promise<Outcome> {
  const { transpiler, host, player, frame } = parts;
  const getTp = () => (typeof transpiler === "function" ? transpiler() : transpiler);

  return async function evaluate(text, pre) {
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
      const { cps, sampleSpecs, bankAliases, preload } = host.names.effects;
      const handle = host.binding.handleOf(pattern);
      let failure = player.check?.(handle, cps) ?? null;
      if (failure === null) {
        if (cps !== undefined) player.setCps(cps, frame());
        failure = player.setScore(handle, frame());
      }
      host.binding.endScore(failure === null);
      if (failure !== null) return refused(failure);
      return {
        ok: true,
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
