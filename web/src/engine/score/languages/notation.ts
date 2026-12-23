// What Mondo and Tidal share: how a call reads its arguments, and what a pattern holds.
//
// A script tells a text from mini-notation by its quotes. Mondo and Tidal have no such quotes, so
// the call decides how it reads an argument. The parameter types of the reference entries say it,
// in `arguments.json`. A new call needs its entry and nothing here.
//
// Source: `install/notation.rs`.

import type { Binding, PatternObject } from "../binding.ts";
import type { Surface } from "../surface.ts";
import ARGUMENTS from "./arguments.json" with { type: "json" };

export type Fn = (...args: unknown[]) => unknown;
export type PatLike = PatternObject & Record<string, Fn>;
/** The names that a score binds, in an object with no prototype. */
export type Env = Record<string, unknown>;

/** How a call reads one argument. The default is a pattern. */
export interface Reading {
  /** The call takes the value itself, not a pattern of it. */
  value?: boolean;
  /** A string is one text, not mini-notation. */
  text?: boolean;
  /** Each string of a list is one text, not mini-notation. */
  texts?: boolean;
  /** The words `true` and `false` are flags. */
  flag?: boolean;
  /** The argument is a number and never a list. */
  number?: boolean;
  /** The type names a number, a text or other data, and may also name `Pattern`. A pattern of
   * notes is no such argument. */
  data?: boolean;
}

/** What some functions declare of their arguments. Dots before a type say that it stands for all
 * the arguments from its place on. */
export interface ArgumentRow {
  names: string;
  types: string[];
  /** How many arguments a combinator takes before its pattern. */
  takes?: number;
  /** The combinator makes a pattern of each argument. */
  patterns?: boolean;
}

/** Expressions inside each other, and calls of score functions that may be in progress at once. */
const MAX_DEPTH = 128;

/** What a parameter type says, such as `number | Pattern` or `string | string[]`. A word that is
 * no JavaScript type, such as `scale` or `midiout`, names a list of texts. */
function declared(written: string): Reading {
  const reading: Reading = { value: true };
  let list = false;
  // A `|` in parentheses belongs to a list item.
  for (const part of written.replace(/^\.+/, "").split(/\|(?![^(]*\))/)) {
    const type = part.trim();
    const word = type.split(/[ ,]/)[0].toLowerCase();
    if (type.endsWith("[]")) {
      reading.texts ||= declared(type.slice(0, -2).replace(/^\(|\)$/g, "")).text;
      list = true;
    } else if (/^(pattern|any|value|\*)$/.test(word)) {
      reading.value = false;
      continue;
    } else if (word === "function") continue;
    else if (word === "array") list = true;
    else if (/^(number|integer)$/.test(word)) reading.number = true;
    else if (/^bool(ean)?$/.test(word)) reading.flag = true;
    else if (!/^(object|timespan|fraction|hap)$/.test(word)) reading.text = true;
    reading.data = true;
  }
  reading.text &&= reading.value;
  if (list) reading.number = false;
  return reading;
}

/** Whether `value` is a set of controls, as `{ s: "bd" }`. */
const isControls = (value: unknown): boolean =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What an object itself holds under a name. An accessor has no value. */
export const own = (object: object, name: string): unknown =>
  Object.getOwnPropertyDescriptor(object, name)?.value;

/** The names of `parent`, and `names` with their values. */
export function child(parent: Env, names: string[] = [], values: unknown[] = []): Env {
  const env = Object.assign(Object.create(null) as Env, parent);
  names.forEach((name, at) => {
    env[name] = values[at];
  });
  return env;
}

export type Notation = ReturnType<typeof openNotation>;

export function openNotation({ scope, proto }: Surface, binding: Binding) {
  const library = scope as Record<string, Fn>;
  const rows = new Map<string, ArgumentRow>();
  for (const row of ARGUMENTS as ArgumentRow[]) {
    for (const name of row.names.split(" ")) rows.set(name, row);
  }

  /** A name of the library, or a global that the score made. */
  const globalOf = (name: string): unknown => own(scope, name) ?? own(globalThis, name);

  /** The function that the score registered under a name. */
  const registered = (name: string): Fn | undefined =>
    (own(proto, name) as { free?: Fn } | undefined)?.free;

  /** The type which stands for all the arguments from its place on. */
  const repeated = ({ types }: ArgumentRow): string | undefined => {
    const last = types.at(-1);
    return last?.startsWith("...") ? last : undefined;
  };

  /** How the call `name` reads its argument at `index`. The pattern that a call acts on comes
   * after its parameters, and is a pattern. */
  function reading(name: string, index: number): Reading {
    // A function that the score registers under the name takes patterns.
    if (registered(name)) return {};
    // These controls take code (`LITERAL_STRING_CONTROLS`).
    if (/^(byteBeatExpression|bbexpr|bb)$/.test(name)) return { text: index === 0 };
    const row = rows.get(name);
    const type = row && (row.types[index] ?? repeated(row));
    if (type === undefined) return {};
    const read = declared(type);
    if (row?.patterns) {
      // A combinator makes a pattern of data, and takes a function as it is.
      read.value &&= !read.data;
      read.text = false;
    }
    return read;
  }

  /** How many arguments the call `name` declares, without the pattern it acts on. Nothing when no
   * entry names it. */
  function takes(name: string): number | undefined {
    const row = rows.get(name);
    return row && (row.takes ?? (repeated(row) ? Number.POSITIVE_INFINITY : row.types.length));
  }

  /** Whether the function `name` joins any number of patterns, as `stack(a, b)`. `superimpose`
   * takes functions, and then its pattern. */
  function joins(name: string): boolean {
    const row = rows.get(name);
    const type = row?.types.length === 1 && repeated(row);
    return type ? !declared(type).value : false;
  }

  const isPattern = (value: unknown): value is PatLike => value instanceof binding.Pattern;
  const reify = (value: unknown) => library.reify(value) as PatLike;

  /** The value of the first event of a pattern in a list, which is empty when its first cycles
   * are. */
  const first = (pattern: unknown) => library["host first"](pattern) as unknown[];

  /** Whether `value` is a pattern whose first note is a set of controls, as `s bd` makes, rather
   * than a number or a text. A pattern with no note in its first cycles counts as one. */
  const holdsControls = (value: unknown): boolean =>
    isPattern(value) && first(value).every(isControls);

  /** The value of a pattern that never changes, in a list, which is empty for any other one. */
  const held = (pattern: unknown) => library["host held"](pattern) as unknown[];

  /** The value inside a pattern that never changes. Any other value stays as it is, and so do
   * controls: they are what a call acts on, not its argument. */
  function constant(value: unknown): unknown {
    const [inside] = isPattern(value) ? held(value) : [];
    return inside === undefined || isControls(inside) ? value : inside;
  }

  /** Whether a condition holds. A number, a text and a flag count by their value, also as a
   * pattern that never changes. Any other pattern holds when it has events. */
  function holds(value: unknown): boolean {
    const inside = constant(value);
    if (isPattern(inside)) return first(inside).length > 0;
    // Mondo and mini-notation have no flags, so `false` is a text there.
    return inside !== "false" && Boolean(inside);
  }

  let calls = 0;

  /** The two bounds end `f x = f x` with a message. */
  function check(language: string, depth: number): void {
    if (depth >= MAX_DEPTH) throw new RangeError(`${language}: evaluation depth exceeded`);
  }

  /** Runs the body of a function that the score defines. */
  function called<T>(language: string, body: () => T): T {
    check(language, calls);
    calls += 1;
    try {
      return body();
    } finally {
      calls -= 1;
    }
  }

  return {
    library,
    silence: scope.silence,
    globalOf,
    registered,
    reading,
    takes,
    joins,
    isPattern,
    isControls,
    reify,
    first,
    held,
    holdsControls,
    constant,
    holds,
    check,
    called,
  };
}
