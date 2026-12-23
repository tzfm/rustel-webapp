// The evaluator of Tidal (`tidal`). The operators between two patterns are in the engine:
// `crates/engine/src/binding/languages.rs`.
//
// Source: `install/tidal.rs`.

import type { TidalExprNode, TidalStmtNode } from "../../transpiler.ts";
import type { Binding } from "../binding.ts";
import type { Surface } from "../surface.ts";
import { LANES, laneOf } from "./lane.ts";
import {
  child,
  type Env,
  type Fn,
  type Notation,
  own,
  type PatLike,
  type Reading,
} from "./notation.ts";

const MAX_RANGE_ITEMS = 1024;

/** The names which Tidal and the library spell in two ways. */
const LIBRARY_NAMES = { up: "note", fmap: "withValue" };
const libraryName = (name: string): string => (own(LIBRARY_NAMES, name) as string) ?? name;

/** What an operator between two numbers gives. */
const ARITHMETIC: Record<string, (left: number, right: number) => number> = {
  "+": (left, right) => left + right,
  "-": (left, right) => left - right,
  "*": (left, right) => left * right,
  // Haskell's `%` makes a ratio, so `1%8` is an eighth. With a bar it is Tidal's modulo.
  "/": (left, right) => left / right,
  "%": (left, right) => left / right,
  "**": (left, right) => left ** right,
};

/** A function that waits for its pattern, with what the operators need to know of it. */
interface Waiting extends Fn {
  /** A lane, `d1`..`d16` or `p "name"`. */
  lane?: true;
  /** A method of a pattern, as `midi` or `sc`, with the arguments it has so far. */
  method?: [string, unknown[]];
  /** What `theme` got: a name, or a pattern of names. */
  theme?: unknown;
}

/** An operator without its bars. A bar marks the side the structure comes from. */
const core = (symbol: string): string => symbol.replace(/^\|\|?|\|$/g, "") || symbol;
/** Whether an operator takes its values from the right: `#` is a spelling of `|>`. */
const takesRight = (symbol: string): boolean => /^[#>]$/.test(core(symbol));
/** Whether an operator puts the values of two patterns together. */
const composes = (symbol: string): boolean => /^(\*\*|[-#<>+*/%])$/.test(core(symbol));

/** The parts of a call: `every 2 rev $ p` is `every` and three words, and two of them are written
 * next to it. */
function callParts(node: TidalExprNode) {
  const words: TidalExprNode[] = [];
  let head = node;
  let adjacent = 0;
  for (;;) {
    if (head[0] === "a") {
      words.unshift(head[2]);
      adjacent += 1;
      head = head[1];
    } else if (head[0] === "i" && head[1] === "$") {
      words.unshift(head[3]);
      adjacent = 0;
      head = head[2];
    } else return { head, words, adjacent };
  }
}

export function openTidal(
  { rows }: Surface,
  binding: Binding,
  notation: Notation,
): (program: TidalStmtNode[], offset?: number) => unknown {
  const { library, silence, globalOf, isPattern, isControls, reify, first, constant, holds } =
    notation;
  /** The row kind `CONTROL` of `surface.ts`. */
  const controls = new Set(rows.filter(({ kind }) => kind === 1).map(({ name }) => name));

  function call(callee: unknown, ...args: unknown[]): unknown {
    if (typeof callee !== "function") {
      throw new TypeError("tidal: attempted to call a non-function value");
    }
    return callee(...args);
  }

  const lane = (name: string): Waiting =>
    Object.assign(laneOf(binding, name), { lane: true as const });

  /** The method `name` of a pattern, as a function that waits for the pattern. It comes after the
   * arguments, as in `midi 0 $ s "bd"`, or on the left of `#`. */
  function method(name: string, collected: unknown[] = []): Waiting {
    const waiting = (...args: unknown[]) => {
      const all = [...collected];
      for (const arg of args) {
        const { value, data } = notation.reading(name, all.length);
        // Notes are no value, so the other arguments are left out.
        const leftOut = (value || data) && notation.holdsControls(arg);
        if (leftOut || all.length >= (notation.takes(name) ?? 0)) return reify(arg)[name](...all);
        all.push(arg);
      }
      return method(name, all);
    };
    return Object.assign(waiting, { method: [name, collected] as [string, unknown[]] });
  }

  const hasMethod = (name: string): boolean =>
    notation.takes(name) !== undefined && typeof (silence as PatLike)[name] === "function";

  /** Maps a function over the values of a pattern. It can give a value, as `(+ 12) <$> "48 52"`,
   * or a pattern. */
  function map(run: unknown, over: unknown): unknown {
    if (typeof run !== "function") {
      throw new TypeError("tidal: <$> expects a function on its left");
    }
    return (reify(over).fmap((value: unknown) => reify(run(value))) as PatLike).outerJoin();
  }

  /** `left op right` for two values: equal, or in order. Texts are in the order of their letters,
   * and anything else counts as a number. */
  function compare(symbol: string, one: unknown, other: unknown): boolean {
    const [left, right] = [constant(one), constant(other)];
    if (isPattern(left) || isPattern(right)) {
      throw new TypeError(`tidal: ${symbol} compares two values, and a pattern can change`);
    }
    if (symbol === "==") return left === right;
    if (symbol === "/=") return left !== right;
    const texts = typeof left === "string" && typeof right === "string";
    const [low, high] = (texts ? [left, right] : [Number(left), Number(right)]) as number[];
    switch (symbol) {
      case "<":
        return low < high;
      case "<=":
        return low <= high;
      case ">":
        return low > high;
      default:
        return low >= high;
    }
  }

  /** `s "bd" # csound "triangle"`: the right side is a function that waits for the pattern, as
   * each output, `theme` and `fast 2` are. */
  function applyRight(symbol: string, left: PatLike, right: Waiting): unknown {
    if (right.lane) {
      throw new TypeError(`tidal: a lane goes before its pattern, not on the right of ${symbol}`);
    }
    // A method can have arguments left out, which the pattern is not.
    const applied = right.method ? left[right.method[0]](...right.method[1]) : right(left);
    if (typeof applied === "function") {
      throw new TypeError(`tidal: the function on the right of ${symbol} still needs an argument`);
    }
    return applied;
  }

  function operate(symbol: string, left: unknown, right: unknown): unknown {
    const numbers = typeof left === "number" && typeof right === "number";
    switch (symbol) {
      case "$":
        return call(left, right);
      case "&":
        return call(right, left);
      case ".":
        return (value: unknown) => call(left, call(right, value));
      // The time is on the left, as in TidalCycles.
      case "~>":
        return reify(right).late(left);
      case "<~":
        return reify(right).early(left);
      case "<$>":
        return map(left, right);
      case "<":
      case ">":
        // Between two patterns these take the values of one side.
        if (!numbers) break;
        return compare(symbol, left, right);
      case "==":
      case "/=":
      case "<=":
      case ">=":
        return compare(symbol, left, right);
      case "&&":
        return holds(left) ? right : left;
      case "||":
        return holds(left) ? left : right;
      case ":":
        return [left].concat(right);
      case "++":
        if (Array.isArray(left) && Array.isArray(right)) return left.concat(right);
        if (Array.isArray(left) || Array.isArray(right)) {
          throw new TypeError("tidal: ++ cannot combine a list with a non-list");
        }
        return library.fastcat(left, right);
    }
    if (numbers && symbol in ARITHMETIC) return ARITHMETIC[symbol](left, right);
    if (!composes(symbol)) throw new Error(`tidal: unsupported operator ${symbol}`);
    const sides = [left, right].map((side, at) => {
      if (typeof side !== "function") return reify(side);
      if (at === 1 && takesRight(symbol)) return side as Waiting;
      const name = at === 0 ? "left" : "right";
      throw new TypeError(`tidal: ${symbol} expects a pattern on its ${name}, not a function`);
    });
    const [onto, given] = sides as [PatLike, PatLike | Waiting];
    if (typeof given === "function") return applyRight(symbol, onto, given);
    // Controls take no bare number or text: `s "bd" # 0.5` names no control for the number.
    if (/^[#<>]$/.test(core(symbol))) {
      const values = first(given).filter((value) => !isControls(value));
      if (values.length > 0 && first(onto).some(isControls)) {
        throw new TypeError(
          `tidal: ${symbol} expects controls on its right, as gain 0.5, or a function, got ${values}`,
        );
      }
    }
    return library["tidal op"](symbol, onto, given);
  }

  const item = (name: string, at: number) => (pair: unknown) => {
    if (!Array.isArray(pair)) throw new TypeError(`tidal: ${name} expects a tuple`);
    return pair[at];
  };

  /** What Tidal has and the library does not, or has in another form. */
  const words: Env = {
    True: true,
    False: false,
    not: (value: unknown) => !holds(value),
    // The library has `layer` only as a method.
    layer: (functions: unknown) => {
      if (!Array.isArray(functions)) {
        throw new TypeError("tidal: layer expects a list of functions");
      }
      return (pattern: unknown) => reify(pattern).layer(...functions);
    },
    fmap: operator("<$>"),
    fst: item("fst", 0),
    snd: item("snd", 1),
    p: (id: unknown) => lane(library["tidal lane"](id) as string),
    // The app shows no theme for each event, so the pattern stays as it is.
    theme: (theme: unknown, pattern?: unknown) =>
      pattern == null ? Object.assign((notes: unknown) => reify(notes), { theme }) : reify(pattern),
  };
  for (const name of LANES) words[name] = lane(name);

  /** `(op)`, a function of its two sides. */
  function operator(symbol: string): Fn {
    return (...sides) =>
      sides.length > 1
        ? operate(symbol, sides[0], sides[1])
        : (right: unknown) => operate(symbol, sides[0], right);
  }

  function lookUp(name: string, env: Env): unknown {
    if (name in env) return env[name];
    if (Object.hasOwn(words, name)) return words[name];
    const found = globalOf(libraryName(name)) ?? notation.registered(name);
    if (found === undefined) {
      if (hasMethod(libraryName(name))) return method(libraryName(name));
      throw new ReferenceError(`tidal: unknown identifier ${name}`);
    }
    // Tidal gives such a function one list, as `stack [a, b]`.
    return notation.joins(name) && typeof found === "function"
      ? (list: unknown) => found(...[list].flat())
      : found;
  }

  /** How `name` reads its argument at `index`. A lane name is one text, so a space in it makes no
   * second lane. */
  const reading = (name: string, index: number): Reading =>
    name === "p"
      ? { value: index === 0, text: index === 0 }
      : notation.reading(libraryName(name), index);

  return (program, offset) => {
    const place = (at: number) => (offset === undefined ? undefined : offset + at);

    /** A function of the score, which takes its arguments one at a time or together. */
    function lambda(
      params: string[],
      body: TidalExprNode,
      env: Env,
      collected: unknown[] = [],
    ): Fn {
      return (...args) => {
        const all = collected.concat(args);
        // The host gives no argument to a function that it only runs, as `ref` does.
        if (args.length > 0 && all.length < params.length) return lambda(params, body, env, all);
        const made = notation.called("tidal", () => run(body, child(env, params, all)));
        return all.slice(params.length).reduce((result, extra) => call(result, extra), made);
      };
    }
    const bound = (params: string[], body: TidalExprNode, env: Env, depth: number): unknown =>
      params.length === 0 ? run(body, env, depth) : lambda(params, body, env);

    /** An argument as its call reads it: a string is mini-notation, unless the call takes a text
     * there. */
    function argument(node: TidalExprNode, read: Reading, env: Env, depth: number): unknown {
      if (node[0] === "m" && read.text) {
        return read.value ? node[1] : library["tidal text"](node[1], place(node[2]));
      }
      if (node[0] === "l" && read.texts) {
        return node[1].map((item) => argument(item, { value: true, text: true }, env, depth));
      }
      const value = run(node, env, depth);
      return read.value ? constant(value) : value;
    }

    function runCall(node: TidalExprNode, env: Env, depth: number): unknown {
      const { head, words, adjacent } = callParts(node);
      const callee = run(head, env, depth);
      if (head[0] !== "v" || head[1] in env) {
        // What the score binds takes its words one at a time, as they are.
        return words.reduce((made: unknown, word) => call(made, run(word, env, depth)), callee);
      }
      const name = head[1];
      const args: unknown[] = [];
      for (const word of words) {
        const at = args.length;
        const value = argument(word, reading(name, at), env, depth);
        // A tuple can stand for as many numbers, as in `zoom (0.25, 0.75)`.
        const spread =
          Array.isArray(value) &&
          value.length > 1 &&
          value.every((_, index) => reading(name, at + index).number);
        args.push(...(spread ? value : [value]));
      }
      // A Tidal function takes one word at a time, and so does each combinator. The other
      // functions of the library know what they got only when they get it in one call, as
      // `base 5 2` and `base 5 2 4`.
      const own = callee === globalOf(libraryName(name)) ? notation.takes(libraryName(name)) : 1;
      const together = Math.max(1, Math.min(adjacent, own ?? 1));
      return args
        .slice(together)
        .reduce((made: unknown, arg) => call(made, arg), call(callee, ...args.slice(0, together)));
    }

    /** The right side of an operator. A name alone there has none of its arguments, and the notes
     * on the left are not one of them. A call that is a method too is the method, as
     * `.noisehat()` for `# noisehat`. Any other one, and each control, needs its value. */
    function rightSide(symbol: string, node: TidalExprNode, env: Env, depth: number): unknown {
      const value = run(node, env, depth);
      if (node[0] !== "v" || !takesRight(symbol) || node[1] in env) return value;
      const name = libraryName(node[1]);
      if (value !== globalOf(name)) return value;
      if (!controls.has(name)) {
        if (!notation.reading(name, 0).data) return value;
        if (hasMethod(name)) return method(name);
      }
      throw new TypeError(`tidal: ${node[1]} on the right of ${symbol} needs a value`);
    }

    /** Whether the condition of an `if` holds. `<` and `>` compare here, while between two
     * patterns elsewhere they take the values of one side. */
    function condition(node: TidalExprNode, env: Env, depth: number): boolean {
      notation.check("tidal", depth);
      if (node[0] === "i") {
        const [, symbol, left, right] = node;
        if (symbol === "&&") {
          return condition(left, env, depth + 1) && condition(right, env, depth + 1);
        }
        if (symbol === "||") {
          return condition(left, env, depth + 1) || condition(right, env, depth + 1);
        }
        if (symbol === "<" || symbol === ">") {
          return compare(symbol, run(left, env, depth + 1), run(right, env, depth + 1));
        }
      }
      const { head, words } = callParts(node);
      if (head[0] === "v" && head[1] === "not" && words.length === 1 && !("not" in env)) {
        return !condition(words[0], env, depth + 1);
      }
      return holds(run(node, env, depth));
    }

    function run(node: TidalExprNode, env: Env, depth = 0): unknown {
      notation.check("tidal", depth);
      const ev = (part: TidalExprNode) => run(part, env, depth + 1);
      switch (node[0]) {
        case "n":
          return node[1];
        case "-": {
          const value = ev(node[1]);
          return typeof value === "number" ? -value : reify(0).sub(reify(value));
        }
        case "m":
          return library.m(node[1], place(node[2]) ?? -1);
        case "v":
          return lookUp(node[1], env);
        case "a":
          return runCall(node, env, depth + 1);
        case "i": {
          const [, symbol, left, right] = node;
          if (symbol === "$") return runCall(node, env, depth + 1);
          return operate(symbol, ev(left), rightSide(symbol, right, env, depth + 1));
        }
        case "o":
          return operator(node[1]);
        case "ls": {
          const left = ev(node[1]);
          return (right: unknown) => operate(node[2], left, right);
        }
        case "rs": {
          const right = rightSide(node[1], node[2], env, depth + 1);
          return (left: unknown) => operate(node[1], left, right);
        }
        case "fn":
          return bound(node[1], node[2], env, depth + 1);
        case "l":
        case "t":
          return node[1].map(ev);
        case "r": {
          const [from, to] = [ev(node[1]), ev(node[2])] as number[];
          if (!Number.isFinite(from) || !Number.isFinite(to)) {
            throw new TypeError("tidal: list range endpoints must be finite numbers");
          }
          const count = Math.floor(Math.abs(to - from)) + 1;
          if (count > MAX_RANGE_ITEMS) {
            throw new RangeError("tidal: list range exceeds 1024 items");
          }
          return Array.from({ length: count }, (_, at) => from + (from <= to ? at : -at));
        }
        case "let": {
          const inner = child(env);
          for (const [name, params, body] of node[1]) {
            inner[name] = bound(params, body, inner, depth + 1);
          }
          return run(node[2], inner, depth + 1);
        }
        case "if":
          return ev(condition(node[1], env, depth + 1) ? node[2] : node[3]);
        case "do":
          return statements(node[1], child(env), depth + 1);
        case "u":
          return undefined;
      }
    }

    function statements(list: TidalStmtNode[], env: Env, depth: number): unknown {
      let result = silence;
      for (const statement of list) {
        if (statement[0] === "b") {
          result = env[statement[1]] = bound(statement[2], statement[3], env, depth);
          continue;
        }
        const [, node] = statement;
        result = run(node, env, depth);
        // On a line of its own `hush` is a call, and `theme "nord"` plays nothing.
        if (node[0] === "v" && node[1] === "hush" && !("hush" in env)) result = library.hush();
        else if (typeof result === "function" && "theme" in result) {
          if (!/^\s*[\w-]+\s*$/.test(String(constant(result.theme)))) {
            throw new TypeError(
              "tidal: theme on its own line takes one name, use # theme for patterns",
            );
          }
          result = silence;
        }
      }
      return result;
    }

    return statements(program, child({}), 0);
  };
}
