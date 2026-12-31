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
import { LANES, laneOf } from "./languages/lane.ts";
import type { openLanguages, RenderSc } from "./languages.ts";
import { installNames, type LengthOf, type ScoreNames } from "./names.ts";
import { installQuery } from "./query.ts";
import { installRegister } from "./register.ts";
import { installSurface, type Surface } from "./surface.ts";

export { compile, messageOf };

/** Load the language helpers only when a score names one. */
export type LoadLanguages = () => Promise<typeof openLanguages>;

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
  /** Takes back all that the prebakes changed, so others can run. */
  openPrebakes: () => void;
  /** Runs the body of one prebake. Its names on `globalThis` and its registrations are for each
   * later score. */
  prebake: (body: string) => Promise<void>;
  /** Ends the prebakes. What they changed stays, or goes back when one of them failed. */
  closePrebakes: (keep: boolean) => void;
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
/** The empty lines before a prebake. So its lines are no lines of a score, which calls it. */
export const PREBAKE_LINES = 1e4;

type Names = Record<PropertyKey, PropertyDescriptor | undefined>;

const namesOf = (object: object): Names =>
  Object.assign(Object.create(null), Object.getOwnPropertyDescriptors(object));

const IDENT_RE = /[A-Za-z_$][\w$]*/g;
const LANGUAGES = [
  "tidal",
  "mondo",
  "mondolang",
  "mondi",
  "scd",
  "supercollider",
  "loadSuperCollider",
  "scsynth",
];
const LANGUAGES_RE = new RegExp(`\\b(?:${LANGUAGES.join("|")})\\b`);

export async function openScoreHost(
  module: WebAssembly.Module,
  getParser?: () => LanguageParser,
  lengthOf?: LengthOf,
  loadLanguages?: LoadLanguages,
  renderSc?: RenderSc,
): Promise<ScoreHost> {
  const binding = await openBinding(module);
  const surface = installSurface(binding);
  const silence = surface.scope.silence as PatternObject;
  const names = installNames(surface, binding, lengthOf);
  installQuery(binding, surface);
  installHelpers(surface);
  let languages: ReturnType<typeof openLanguages> | undefined;
  for (const name of LANGUAGES) {
    surface.scope[name] = function (this: unknown, ...args: unknown[]) {
      if (!languages) throw new ReferenceError(`${name} is not defined`);
      return languages.calls[name].apply(this, args);
    };
  }
  surface.proto.scsynth = surface.scope.scsynth;
  surface.scope.initTidal = () => Promise.resolve();
  // A bare `d1` in Mondo is a note, so only a script and Tidal see the lanes.
  for (const name of LANES) surface.script[name] = laneOf(binding, name);
  /** Makes the languages ready for a text that names one. */
  async function readLanguages(body: string): Promise<void> {
    if (languages || !getParser || !loadLanguages || !LANGUAGES_RE.test(body)) return;
    const open = await loadLanguages();
    languages = open(surface, binding, getParser, names, renderSc);
  }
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
  // The global object with the names of the surface. A prebake can replace those.
  const window: object = new Proxy(globalThis, {
    get: (own, name: string) => (name in own ? own[name as never] : paramMap.get(name)),
    has: (own, name: string) => name in own || paramMap.has(name),
    defineProperty(own, name: string, descriptor) {
      if (names.prebake.runs && paramMap.has(name)) {
        paramMap.set(name, descriptor.value);
        return true;
      }
      // A new name can go away again.
      const made = name in own ? descriptor : { configurable: true, ...descriptor };
      return Reflect.defineProperty(own, name, made);
    },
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
  const nameEngine = () => {
    for (const name of valid) paramMap.set(name, known[name]);
  };
  nameEngine();

  let allNames: string[] | undefined;

  function begin(): void {
    languages?.reset();
    registrations.rollback();
    registrations.restore();
    names.reset();
    binding.beginScore();
  }

  async function evaluate(body: string, awaits: boolean, hints?: Hints): Promise<PatternObject> {
    await readLanguages(body);
    begin();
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
    let result = names.finish(returned);
    if (languages) result = await languages.finish(result);
    if (result instanceof binding.Pattern) return result;
    // A score with nothing to play yet is silence: an empty score, and a score
    // which ends in a registration, as the engine session installs the score. Any
    // other value is a mistake of the score.
    if (result === undefined || hints?.final_expression_is_registration) return silence;
    throw new TypeError("the score does not end in a pattern");
  }

  const defines = (name: string) => name in window;

  /** The objects that a prebake can give a name, and what they held before the prebakes. */
  const open = [surface.proto, globalThis];
  let before: Names[] = [];
  /** Each name that the prebakes changed, with what it was. */
  let changes: [object, PropertyKey, PropertyDescriptor | undefined][] = [];
  let voiced = false;

  function undo(): void {
    for (const [object, name, was] of changes) {
      if (was) Object.defineProperty(object, name, was);
      else Reflect.deleteProperty(object, name);
    }
    changes = [];
    nameEngine();
    // The module keeps the voicings, and only a reset takes them back.
    if (voiced) (surface.scope.resetVoicings as () => void)();
    voiced = false;
  }

  return {
    binding,
    surface,
    names,
    evaluate,
    defines,
    openPrebakes() {
      names.keep(false);
      begin();
      undo();
      names.prebake.refused = undefined;
      names.prebake.runs = true;
      before = open.map(namesOf);
    },
    async prebake(body) {
      await readLanguages(body);
      voiced ||= /oicings?\(/.test(body);
      // The names are read as they are at each call: one prebake can replace what the other uses.
      const own: Record<string, unknown> = Object.assign(Object.create(null), {
        globalThis: window,
      });
      const scope = new Proxy(own, {
        get: (_, name: string) => (name in own ? own[name] : paramMap.get(name)),
        has: (_, name: string) => name in own || paramMap.has(name),
      });
      const wrapped = `with (scope) return (async function () {\n"use strict";\n${body}\n}).call(window);`;
      await new Function("scope", "\n".repeat(PREBAKE_LINES) + wrapped)(scope);
      if (names.prebake.refused) throw names.prebake.refused;
    },
    closePrebakes(keep) {
      names.prebake.runs = false;
      open.forEach((object, at) => {
        const now = namesOf(object);
        for (const name of Reflect.ownKeys({ ...before[at], ...now })) {
          const was = before[at][name];
          const is = now[name];
          if (was?.value !== is?.value || was?.get !== is?.get) changes.push([object, name, was]);
        }
      });
      if (!keep) undo();
      registrations.keep(changes.map(([, name]) => name));
      names.keep(keep);
      finishScore(keep, true);
    },
  };
}
