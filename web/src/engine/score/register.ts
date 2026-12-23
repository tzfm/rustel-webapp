// The names a score adds. `register` takes a name and a function body: the
// name becomes a method of patterns and a curried function. The calling rules
// (which arguments become patterns, when the body runs) are in the module.
// `createParam` takes the name of a control. This file holds what is
// JavaScript state: the function, the surface, and the names the engine had
// before a score took them.
//
// Source: `register_one`, `remember_displaced`, `restore_surface`
// (`surface/setup/registration.rs`), `install_custom_param`
// (`install/compat/patterns.rs`).

import type { Binding, PatternObject } from "./binding.ts";
import { curry, define, STAND_IN, type Surface } from "./surface.ts";
import { isScoreFunction, type ScoreFunction } from "./tape.ts";

/** The options of `register`, after the defaults. */
interface Options {
  fn: ScoreFunction;
  patternify: boolean;
  preserveSteps: boolean;
  join: ScoreFunction | undefined;
}

export interface Registrations {
  /** The `register` function of the score surface. */
  register: (
    name: unknown,
    fn: unknown,
    patternify?: unknown,
    preserveSteps?: unknown,
    join?: unknown,
  ) => unknown;
  /** Commit the current score's registrations (promoting extensions to restore on next score). */
  commit: () => void;
  /** Revert any registrations made in the current unsuccessful score. */
  rollback: () => void;
  /** Give back the names the last committed score took from the engine. */
  restore: () => void;
  /** The names of the prebakes are names of the engine for each later score. */
  keep: (names: PropertyKey[]) => void;
}

/**
 * Define `register` on the surface. A name which a score takes from the
 * engine goes back at the start of the next score, and the log says so once.
 * A new name stays once committed, and rolls back if the score fails.
 */
export function installRegister(binding: Binding, surface: Surface): Registrations {
  const { proto, scope } = surface;
  const engine = Object.getOwnPropertyNames(proto);
  let builtin = new Set<PropertyKey>(engine);
  const unnoticed = new Set(engine);
  for (const { name, flags } of surface.rows) if (flags & STAND_IN) unnoticed.delete(name);
  // Engine descriptors replaced by the last committed score, restored before the next score.
  const displaced = new Map<string, PropertyDescriptor | undefined>();
  // Any descriptors touched during the in-progress score before commit.
  const staged = new Map<string, PropertyDescriptor | undefined>();

  function method(name: string, call: ScoreFunction): void {
    if (!staged.has(name)) staged.set(name, Object.getOwnPropertyDescriptor(proto, name));
    define(proto, name, call);
  }

  function one(name: unknown, options: Options): unknown {
    if (name && (name instanceof binding.Pattern || (name as { _Pattern?: unknown })._Pattern)) {
      throw new Error(
        "Name argument for register is a pattern, try using single quotes ('name') instead of double quotes (\"name\")",
      );
    }
    if (Array.isArray(name)) {
      // Entries are defined, not assigned: a name such as `toString` sits on
      // the frozen object prototype after the lockdown.
      return Object.fromEntries(name.map((item) => [String(item), one(item, options)]));
    }
    const text = String(name);
    if (text in Object.prototype) {
      throw new Error(
        `register('${text}') would replace the existing built-in '${text}'. Pick a different name.`,
      );
    }
    if (!builtin.has(text)) binding.pin(text);
    if (unnoticed.delete(text)) {
      (scope.logger as ScoreFunction)(
        `register('${text}') replaces the built-in '${text}'. remove the call to get it back.`,
      );
    }
    const registered = { name: text, ...options };
    const arity = Number(options.fn.length);
    const free = curry(
      (...args: unknown[]) => binding.callRegistered(registered, null, args),
      arity,
      undefined,
    );
    function call(this: PatternObject, ...args: unknown[]) {
      return binding.callRegistered(registered, this, args);
    }
    // Mondo reads the free form here, so the two come and go together.
    call.free = free;
    method(text, call);
    if (arity > 1) {
      method(`_${text}`, function (this: PatternObject, ...args: unknown[]) {
        return options.fn(...args, this);
      });
    }
    return free;
  }

  // A control of the score: `knob(1)`, `knob(1, pat)` and `pat.knob(1)`.
  const param = (name: unknown) => {
    if (!name || typeof name !== "string" || name in Object.prototype) {
      throw new TypeError(`createParam: invalid parameter name '${name}'`);
    }
    const library = scope as Record<string, (value: unknown) => Record<string, ScoreFunction>>;
    const named = (value: unknown) =>
      library.reify(value).fmap((inner: unknown) => ({ [name]: inner }));
    const free = (value: unknown, pattern: unknown) => {
      if (!pattern) return named(value);
      return value === undefined ? named(pattern) : library.reify(pattern).set(named(value));
    };
    function call(this: PatternObject, value: unknown) {
      return free(value, this);
    }
    method(name, call);
    method(`_${name}`, call);
    return free;
  };
  scope.createParam = param;
  scope.createParams = (...names: string[]) =>
    Object.fromEntries(names.map((name) => [name, param(name)]));

  const applyMap = (map: Map<string, PropertyDescriptor | undefined>, del: boolean) => {
    for (const [name, before] of map) {
      if (before !== undefined) Object.defineProperty(proto, name, before);
      else if (del) Reflect.deleteProperty(proto, name);
    }
    map.clear();
  };

  return {
    register(name, fn, patternify, preserveSteps, join) {
      if (!isScoreFunction(fn)) throw new TypeError("func is not a function");
      const options: Options = {
        fn,
        patternify: patternify === undefined ? true : Boolean(patternify),
        preserveSteps: preserveSteps === undefined ? false : Boolean(preserveSteps),
        join: isScoreFunction(join) ? join : undefined,
      };
      if (join !== undefined && options.join === undefined)
        throw new TypeError("join is not a function");
      return one(name, options);
    },
    commit() {
      for (const [name, before] of staged) {
        if (builtin.has(name)) displaced.set(name, before);
      }
      staged.clear();
    },
    rollback: () => applyMap(staged, true),
    restore: () => applyMap(displaced, false),
    keep(names) {
      staged.clear();
      builtin = new Set([...engine, ...names]);
    },
  };
}
