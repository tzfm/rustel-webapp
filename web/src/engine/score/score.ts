// Evaluate a transpiled score against one instance of the module.
//
// The engine runtime wraps the score text in a function, runs the function,
// and reads the pattern the function returns (`wrap_score_scope`, `execute_score` in
// `crates/jsruntime/src/runtime/evaluation.rs`). A score which awaits runs in
// an async function and the engine pumps jobs until the promise settles. This
// file does the same with the engine of the host.

import { HYDRA_CLOCK } from "../../hydra-clock.ts";
import type { LanguageParser } from "../transpiler.ts";
import { type Binding, compile, messageOf, openBinding, type PatternObject } from "./binding.ts";
import { installHelpers } from "./helpers.ts";
import { installLanguages } from "./languages.ts";
import { installNames, type LengthOf, type ScoreNames } from "./names.ts";
import { installQuery } from "./query.ts";
import { installRegister } from "./register.ts";
import { installSurface, type Surface } from "./surface.ts";

export { compile, messageOf };

/** What the transpiler knows of the source before the run. */
export interface Hints {
  /** The last expression of the score is a call of `register`. */
  final_expression_is_registration: boolean;
}

export interface ScoreHost {
  binding: Binding;
  surface: Surface;
  names: ScoreNames;
  /**
   * Run the body of a transpiled score: the `body` field of the transpiler
   * result, which ends in `return`. A result with diagnostics has no body and
   * is not run. Resolves to the pattern the score names.
   */
  evaluate: (body: string, awaits: boolean, hints?: Hints) => Promise<PatternObject>;
  /** True for a name of the surface and for a global that a score made. */
  defines: (name: string) => boolean;
}

/** Keeps valid strict async parameter names via O(k log N) syntax checks. */
function filterParams(names: string[]): string[] {
  if (!names.length) return [];
  try {
    new Function(`"use strict";async function _(${names.join(",")}){}`);
    return names;
  } catch {
    if (names.length === 1) return [];
    const mid = names.length >> 1;
    return [...filterParams(names.slice(0, mid)), ...filterParams(names.slice(mid))];
  }
}

/** Lines the wrapper puts before the body: the function line and the directive. */
export const WRAPPER_LINES = 2;

const IDENT_RE = /[A-Za-z_$][\w$]*/g;

export async function openScoreHost(
  module: WebAssembly.Module,
  getParser?: () => LanguageParser,
  lengthOf?: LengthOf,
): Promise<ScoreHost> {
  const binding = await openBinding(module);
  const surface = installSurface(binding);
  const silence = surface.scope.silence as PatternObject;
  const names = installNames(surface, binding, lengthOf);
  installQuery(binding, surface);
  installHelpers(surface);
  installLanguages(surface, binding, getParser);
  const registrations = installRegister(binding, surface);
  surface.scope.register = registrations.register;
  const finishScore = binding.endScore;
  binding.endScore = (commit: boolean) => {
    if (commit) {
      registrations.commit();
      names.commit();
    } else registrations.rollback();
    finishScore(commit);
  };

  const paramMap = new Map<string, unknown>();
  const logger = surface.scope.logger as (line: string, kind?: string) => void;
  const print =
    (kind?: string) =>
    (...args: unknown[]) =>
      logger(args.map(String).join(" "), kind);
  const log = print();
  // The console of a score writes to the log of the page, not to the host.
  const console = Object.freeze({
    log,
    info: log,
    debug: log,
    warn: print("warn"),
    error: print("error"),
  });
  // The global object with the names of the surface.
  const window = new Proxy(globalThis, {
    get: (own, name: string) => (name in own ? own[name as never] : paramMap.get(name)),
    has: (own, name: string) => name in own || paramMap.has(name),
  });
  const known: Record<string, unknown> = {
    ...surface.scope,
    ...surface.script,
    window,
    strudelScope: window,
    rustelScope: window,
    console,
  };
  const valid = filterParams(
    Object.keys(known).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name) && !(name in HYDRA_CLOCK)),
  );
  for (const name of valid) paramMap.set(name, known[name]);

  let allNames: string[] | undefined;

  async function evaluate(body: string, awaits: boolean, hints?: Hints): Promise<PatternObject> {
    registrations.rollback();
    registrations.restore();
    names.reset();
    binding.beginScore();
    // The score text runs inside a function of its own, so a declaration of
    // the score shadows a name of the surface. The directive makes the text
    // strict, as the engine runs the text.
    // `WRAPPER_LINES` counts the two lines before the body.
    const wrapped = `return (${awaits ? "async " : ""}function () {\n"use strict";\n${body}\n})();`;
    // Pass only identifiers referenced in `body` (typically 5-25 vs ~1,150 globals),
    // falling back to the full scope if dynamic `eval` or unicode escapes appear.
    let used: string[];
    if (body.includes("eval") || body.includes("\\u")) {
      allNames ??= [...paramMap.keys()];
      used = allNames;
    } else {
      used = [...new Set(body.match(IDENT_RE))].filter((id) => paramMap.has(id));
    }
    const run = new Function(used.join(","), wrapped) as (...values: unknown[]) => unknown;
    const returned = await run(...used.map((id) => paramMap.get(id)));
    const result = names.finish(returned);
    if (result instanceof binding.Pattern) return result;
    // A score with nothing to play yet is silence: an empty score, and a score
    // which ends in a registration, as the engine session installs the score. Any
    // other value is a mistake of the score.
    if (result === undefined || hints?.final_expression_is_registration) return silence;
    throw new TypeError("the score does not end in a pattern");
  }

  const defines = (name: string) => name in window;

  return { binding, surface, names, evaluate, defines };
}
