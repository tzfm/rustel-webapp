// The worker loads these helpers on the first use of Tidal, Mondo or SuperCollider.
// The frame only loads the SuperCollider module when a score calls it.

import type { LanguageParser, ParseResult } from "../transpiler.ts";
import type { Binding } from "./binding.ts";
import { openMondo } from "./languages/mondo.ts";
import { type Fn, openNotation, type PatLike } from "./languages/notation.ts";
import { openTidal } from "./languages/tidal.ts";
import type { SampleSpec, ScoreNames } from "./names.ts";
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

export type RenderSc = (source: string) => Promise<string | number | undefined>;

/** Compile all declarations together, once the score has run. Each evaluation
 * gets its own bank so a failed edit leaves the current sounds intact. */
export function openLanguages(
  surface: Surface,
  binding: Binding,
  getParser: () => LanguageParser,
  names: ScoreNames,
  renderSc?: RenderSc,
) {
  const notation = openNotation(surface, binding);
  const playTidal = openTidal(surface, binding, notation);
  const playMondo = openMondo(notation, names.lanes);
  const scope = surface.scope as Record<string, Fn>;
  let source = "";
  const used = new Set<string>();
  function scd(first: unknown, ...args: unknown[]) {
    if (names.prebake.runs) throw new Error("Put SuperCollider definitions in the score.");
    const text =
      Array.isArray(first) && "raw" in first
        ? String.raw(first as unknown as TemplateStringsArray, ...args)
        : first;
    if (typeof text !== "string" || !text.trim())
      throw new TypeError("scd expects SuperCollider code.");
    if (source.length + text.length > 65536)
      throw new RangeError("SuperCollider source exceeds 64 KiB.");
    source += `${text}\n`;
    return surface.scope.silence;
  }
  function scsynth(this: unknown, name: unknown) {
    if (typeof name !== "string" || !/^[a-zA-Z_]\w*$/.test(name))
      throw new TypeError("scsynth expects a synth name.");
    used.add(name);
    return this instanceof binding.Pattern ? (this as PatLike).s(name) : scope.s(name);
  }
  async function finish(result: unknown) {
    if (!source && !used.size) return result;
    if (!source || !renderSc)
      throw new Error("Define a SuperCollider synth in the score with scd.");
    const answer = await renderSc(source);
    if (typeof answer !== "string")
      throw new Error("SuperCollider could not load. Check the connection and try again.");
    const reply = JSON.parse(answer) as {
      error?: string;
      synths: NonNullable<SampleSpec["synths"]>;
    };
    if (reply.error) throw new SyntaxError(reply.error);
    const { synths } = reply;
    for (const name of used)
      if (!synths.some((s) => s.name === name && !s.play))
        throw new Error(`Unknown SuperCollider synth: ${name}`);
    names.effects.sampleSpecs.push({ source: null, synths });
    for (const { name, play } of synths) {
      if (!play) continue;
      const sound = scope.s(name) as PatLike;
      const drone = (sound.loop(1) as PatLike).slow(4);
      result = result === undefined ? drone : scope.stack(result, drone);
    }
    return result;
  }
  const mondo =
    (square: boolean) =>
    (...args: unknown[]) => {
      const [source, offset] = sourceOf(args);
      return playMondo(parsed(getParser().parseMondo(source, offset, square)));
    };
  const calls: Record<string, Fn> = {
    scd,
    supercollider: scd,
    loadSuperCollider: scd,
    scsynth,
    tidal(...args) {
      const [source, offset] = sourceOf(args);
      return playTidal(parsed(getParser().parseTidal(source)), offset);
    },
    mondo: mondo(false),
    mondolang: mondo(false),
    mondi: mondo(true),
  };
  return {
    calls,
    finish,
    reset() {
      source = "";
      used.clear();
    },
  };
}
