// The helper functions of a score which computes with lists and functions, and
// the voicing dictionaries of a score. The engine module has the helpers for
// numbers and notes. A language inside a score reads such a word as text.
//
// Source: `install/core_utils.rs`, `runtime/evaluation/voicing_surface.rs`.

import { curry, type Surface } from "./surface.ts";

type Step = (...args: unknown[]) => unknown;
type List = unknown[];
/** A number of the engine, which compares itself. */
type Rational = { compare: (other: unknown) => number; ne: (other: unknown) => boolean };

// The lockdown deletes these names, so the module takes them as it loads.
const { atob, btoa } = globalThis;
const start = Date.now();

/** `compose(f, g)(x)` is `g(f(x))`. */
const compose =
  (...steps: Step[]): Step =>
  (...args) =>
    steps.length === 0
      ? args[0]
      : steps.slice(1).reduce((value, step) => step(value), steps[0](...args));

const mapArgs =
  (run: Step, map: Step): Step =>
  (...args) =>
    run(...args.map(map));

/** The voicing sets of the engine, and by name the ones a score adds. */
function voicingHelpers(library: Record<string, Step>): object {
  const { registry } = JSON.parse(String(library.voicingRegistry()));
  const sets = { ...registry };
  const keep = (call: string) => ({
    [call](name: string, dictionary: unknown, ...rest: unknown[]) {
      library[call](name, dictionary, ...rest);
      sets[name] = { dictionary };
    },
  });
  return {
    voicingRegistry: registry,
    ...keep("addVoicings"),
    ...keep("registerVoicings"),
    setVoicingRange(name: string, range: unknown) {
      if (!sets[name]) throw new Error(`setVoicingRange: there are no '${name}' voicings`);
      library.addVoicings(name, sets[name].dictionary, range);
    },
    voicingAlias(symbol: string, alias: string, dictionaries: object | object[]) {
      for (const dictionary of [dictionaries].flat() as Record<string, unknown>[]) {
        dictionary[alias] = dictionary[symbol];
      }
    },
  };
}

export function installHelpers({ scope, script }: Surface): void {
  const library = scope as Record<string, Step>;
  Object.assign(script, voicingHelpers(library));
  Object.assign(script, {
    atob: (text: string) => atob(text),
    btoa: (text: string) => btoa(text),
    performance: { now: () => Date.now() - start },

    compose,
    pipe: (...steps: Step[]) => compose(...steps.reverse()),
    curry: (run: Step, overload?: Step, arity = run.length) =>
      curry(run, arity, undefined, overload),
    mapArgs,
    numeralArgs: (run: Step) => mapArgs(run, library.parseNumeral),
    fractionalArgs: (run: Step) => mapArgs(run, library.parseFractional),
    id: (value: unknown) => value,
    constant: (value: unknown) => value,

    flatten: (list: List) => list.flat(),
    pairs: (list: List) => list.slice(1).map((item, at) => [list[at], item]),
    rotate: (list: List, by: number) => list.slice(by).concat(list.slice(0, by)),
    splitAt: (at: number, list: List) => [list.slice(0, at), list.slice(at)],
    zipWith: (run: Step, list: List, other: List) => list.map((item, at) => run(item, other[at])),
    listRange: (low: number, high: number) =>
      Array.from({ length: high - low + 1 }, (_, at) => at + Number(low)),
    uniq(list: List) {
      const seen = new Set<string>();
      return list.filter((item) => seen.size < seen.add(String(item)).size);
    },
    uniqsort: (list: List) =>
      // biome-ignore lint/suspicious/noDoubleEquals: 1 and "1" are one item, as in native rustel.
      list.sort().filter((item, at) => at === 0 || item != list[at - 1]),
    uniqsortr: (list: Rational[]) =>
      list
        .sort((one, other) => one.compare(other))
        .filter((item, at) => at === 0 || item.ne(list[at - 1])),
    averageArray: (list: List) => list.map(Number).reduce((sum, item) => sum + item) / list.length,
    objectMap: (object: object, run: Step) =>
      Array.isArray(object)
        ? object.map(run)
        : Object.fromEntries(
            Object.entries(object).map(([key, value], at) => [key, run(value, key, at)]),
          ),

    nanFallback(value: unknown, fallback: unknown = 0) {
      if (!Number.isNaN(Number(value))) return value;
      library.logger(`"${value}" is not a number, falling back to ${fallback}`, "warn");
      return fallback;
    },
    stringifyValues(value: unknown, compact?: unknown) {
      if (value === null || typeof value !== "object") return value;
      const text = JSON.stringify(value);
      return compact ? text.slice(1, -1).replaceAll('"', "").replaceAll(",", " ") : text;
    },
    cycleToSeconds: (cycle: number, cps: number) => cycle / cps,
    getEventOffsetMs: (target: number, now: number) => (target - now) * 1000,
  });
}
