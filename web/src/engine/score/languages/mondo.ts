// The evaluator of Mondo (`mondo`, `mondolang` and `mondi`). The operators `:` and `..` are in the
// engine: `crates/engine/src/binding/languages.rs`.
//
// Source: `install/mondo.rs`.

import type { MondoExprNode } from "../../transpiler.ts";
import {
  child,
  type Env,
  type Fn,
  type Notation,
  own,
  type PatLike,
  type Reading,
} from "./notation.ts";

/** The names of the library that Mondo spells in another way. */
const LIBRARY_NAMES: Record<string, string> = {
  _: "silence",
  "~": "silence",
  curly: "stepcat",
  "*": "fast",
  "/": "slow",
  "!": "replicate",
  "@": "expand",
  "%": "pace",
  "?": "degradeBy",
  "&": "bjork",
  ":": "mondo :",
  "..": "mondo ..",
  or: "chooseIn",
};

type Place = [start?: number | null, end?: number | null];

/** `lanes` gives the object with the lanes of the score. A `hush` starts a new one. */
export function openMondo(
  notation: Notation,
  lanes: () => object,
): (root: MondoExprNode) => unknown {
  const { library, silence, globalOf, isPattern, reify, constant, holds } = notation;

  /** Mondo's own words that are no other name of the library. */
  const words: Record<string, Fn> = {
    nope: (...args) => args.at(-1),
    "-": (time, pattern) => reify(pattern).early(time),
    "+": (time, pattern) => reify(pattern).late(time),
    square: (...steps) => (library.stepcat(...steps) as PatLike).setSteps(1),
    angle: (...steps) => (library.stepcat(...steps) as PatLike).pace(1),
    def: () => silence,
  };

  /** What a name outside the score's own bindings means: one of Mondo's own words, else a
   * function that the score registered, else a name of the library, else undefined. */
  function meaningOf(name: string): unknown {
    const word = own(LIBRARY_NAMES, name) as string | undefined;
    if (word !== undefined) return library[word];
    return own(words, name) ?? notation.registered(name) ?? globalOf(name);
  }

  const spanned = (value: unknown, [start, end]: Place): unknown =>
    start == null ? reify(value) : library["host span"](reify(value), start, end);

  function functionOf(callee: unknown): Fn {
    if (typeof callee === "function") return callee as Fn;
    throw new TypeError(`mondo: expected function, got ${callee}`);
  }

  /** The result of a call. A call that sets up the score, as `(setCpm 30)`, has nothing to play
   * and is silence. */
  function call(run: Fn, args: unknown[]): unknown {
    const result = run(...args);
    return result == null || result instanceof Promise ? silence : result;
  }

  /** Calls what a callee evaluates to: a function, or a pattern of functions as
   * `<rev (fast 2)>`, where a rest plays nothing. */
  function callValue(callee: unknown, args: unknown[], place: Place = []): unknown {
    const [run] = (isPattern(callee) ? notation.first(callee) : [callee]).map(functionOf);
    if (isPattern(callee) && notation.held(callee).length === 0) {
      const made = callee.fmap((each: unknown) => reify(call(functionOf(each), args)));
      return (made as PatLike).innerJoin();
    }
    const made = call(run, args);
    if (!isPattern(made)) return made;
    // Each event has the place of its function in the score.
    return library["mondo result"](made, ...(isPattern(callee) ? [callee] : place));
  }

  const body = (parts: MondoExprNode[], env: Env, depth: number): unknown =>
    parts.reduce((_: unknown, part) => run(part, env, depth), undefined);

  /** An argument as its call reads it. A bare word where the call takes a text is that text,
   * though a function can have the same name. */
  function argument(node: MondoExprNode, read: Reading, env: Env, depth: number): unknown {
    if (node[0] === "y") {
      const [, name, ...place] = node;
      const bound = env[name];
      if (bound !== undefined && read.value) return constant(bound);
      if (bound === undefined) {
        if (read.value && read.flag && /^(true|false)$/.test(name)) return name === "true";
        if (read.text) return read.value ? name : spanned(name, place);
      }
    }
    const value = run(node, env, depth);
    return read.value ? constant(value) : value;
  }

  /** A call. A name is called once, when the score is built, so its result keeps its steps, and a
   * call that sets the tempo runs while the score is read. Only a callee that changes, as
   * `<rev (fast 2)>`, is called for each of its events. */
  function runCall(target: MondoExprNode, parts: MondoExprNode[], env: Env, depth: number) {
    const bound = target[0] === "y" ? env[target[1]] : run(target, env, depth);
    if (target[0] !== "y" || bound !== undefined) {
      const args = parts.map((part) => run(part, env, depth));
      return callValue(bound, args);
    }
    const [, name, ...place] = target;
    const callee = meaningOf(name);
    const args = parts.map((part, at) => {
      // The last argument of a method is the pattern that it is of.
      const receiver = callee === undefined && at === parts.length - 1;
      return argument(part, receiver ? {} : notation.reading(name, at), env, depth);
    });
    if (callee !== undefined) return callValue(callee, args, place);
    // A name that no function holds is a method of the pattern that a pipe adds last.
    const last = args.pop();
    if (isPattern(last) && typeof last[name] === "function") return last[name](...args);
    return functionOf(name);
  }

  function run(node: MondoExprNode, env: Env, depth: number): unknown {
    notation.check("mondo", depth);
    const ev = (part: MondoExprNode) => run(part, env, depth + 1);
    switch (node[0]) {
      case "z":
        return silence;
      case "n":
      case "s":
        return spanned(node[1], [node[2], node[3]]);
      case "y": {
        const [, name, ...place] = node;
        const bound = env[name];
        // A function stays one, for a call that takes a function.
        if (bound !== undefined) return typeof bound === "function" ? bound : reify(bound);
        return spanned(meaningOf(name) ?? name, place);
      }
      case "c":
        return runCall(node[1], node[2], env, depth + 1);
      case "f":
        return (...args: unknown[]) =>
          notation.called("mondo", () => body(node[2], child(env, node[1], args), 0));
      case "l": {
        const values = node[1].map(([, value]) => ev(value));
        const names = node[1].map(([name]) => name);
        return body(node[2], child(env, names, values), depth + 1);
      }
      case "d":
        env[node[1]] = ev(node[2]);
        return silence;
      case "m": {
        const found = node[1].find(([test]) => test === null || holds(ev(test)));
        return found && ev(found[1]);
      }
      case "i":
        return ev(holds(ev(node[1])) ? node[2] : node[3]);
    }
  }

  /** The parts of a score, each after a `$`, in one stack. A `hush` drops the parts before it, as
   * it drops the lanes. */
  function playParts(parts: MondoExprNode[], env: Env): unknown {
    let playing: unknown[] = [];
    let before = lanes();
    for (const part of parts) {
      const played = run(part, env, 1);
      if (typeof constant(played) === "function") {
        throw new TypeError(
          "mondo: a part of the score is a function, not a pattern. Call it with all of its arguments, as `(fast 2 bd)` or `(hush)`",
        );
      }
      if (lanes() !== before) playing = [];
      before = lanes();
      // A call that sets up the score can return its argument, as `setDefaultVoicings` does. That
      // is nothing to play.
      if (isPattern(played)) playing.push(played);
    }
    return callValue(meaningOf("stack"), playing);
  }

  return (root) => {
    const env = child({});
    // The parser joins the parts of a score with a `stack` that has no place.
    const joined = root[0] === "c" && root[1][0] === "y" && root[1][1] === "stack";
    if (joined && root[1][2] === null) return playParts(root[2], env);
    return run(root, env, 0);
  };
}
