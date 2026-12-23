// Tidal (`tidal`) and Mondo (`mondo`, `mondolang`, `mondi`), the languages inside a score. A worker
// loads this file for the first score that names one of them. The parsers are in `transpiler.wasm`.

import type { LanguageParser, ParseResult } from "../transpiler.ts";
import type { Binding } from "./binding.ts";
import { openMondo } from "./languages/mondo.ts";
import { openNotation } from "./languages/notation.ts";
import { openTidal } from "./languages/tidal.ts";
import type { Surface } from "./surface.ts";

/** The text of a call or a template, and the place of the text in the score. */
function sourceOf([first, ...rest]: unknown[]): [string, number | undefined] {
  if (Array.isArray(first) && "raw" in first) {
    return [String.raw({ raw: first }, ...rest), undefined];
  }
  const [offset] = rest as number[];
  return [
    first === undefined ? "" : String(first),
    Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : undefined,
  ];
}

function parsed<T>(result: ParseResult<T>): T {
  if ("err" in result) throw new SyntaxError(result.err);
  return result.ok;
}

/** The functions of the languages by their names. */
export function openLanguages(
  surface: Surface,
  binding: Binding,
  getParser: () => LanguageParser,
  lanes: () => object,
): Record<string, (...args: unknown[]) => unknown> {
  const notation = openNotation(surface, binding);
  const playTidal = openTidal(surface, binding, notation);
  const playMondo = openMondo(notation, lanes);
  const mondo =
    (square: boolean) =>
    (...args: unknown[]) => {
      const [source, offset] = sourceOf(args);
      return playMondo(parsed(getParser().parseMondo(source, offset, square)));
    };
  return {
    tidal(...args) {
      const [source, offset] = sourceOf(args);
      return playTidal(parsed(getParser().parseTidal(source)), offset);
    },
    mondo: mondo(false),
    mondolang: mondo(false),
    mondi: mondo(true),
  };
}
