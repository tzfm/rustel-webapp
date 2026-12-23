// The score surface. At start the host reads the install list of the module
// and defines one name per row. The names, their order and their surface (a
// method, a global, both) come from the engine registries. The calling rules
// stay in the module. A method here encodes its arguments and makes one call.

import { type Binding, DEFAULT_ALIGNMENT, type InstallRow, type PatternObject } from "./binding.ts";
import type { ScoreFunction, TaggedFunction } from "./tape.ts";

// The row kinds and flags of `crates/engine/src/binding/install.rs`.
const COMBINATOR = 0;
const CONTROL = 1;
const COMPOSER = 2;
const ALIGNMENT = 3;
const SHORTCUT = 4;
const READ = 5;
const NATIVE = 6;
const FALLBACK = 7;
const EFFECT = 8;
const VALUE = 9;
const METHOD = 2;
const GLOBAL = 4;
const PLAIN_CURRY = 8;
const WAITS = 16;
export const STAND_IN = 32;

/** The outputs with a default for each argument, which the free form can leave out. */
const DEFAULTED = new Set(["osc", "superdirt"]);

/** What a score sees: the names of the global scope and the pattern class. */
export interface Surface {
  Pattern: Binding["Pattern"];
  /** The prototype of pattern objects. */
  proto: Record<string, unknown>;
  /** The global names. */
  scope: Record<string, unknown>;
  /** More global names for the script of a score. The languages inside a score
   * read such a name as text or not at all. */
  script: Record<string, unknown>;
  rows: InstallRow[];
  /** Whether a value is a set of controls, as `{ s: "bd" }`. */
  isControls: (value: unknown) => boolean;
  /** Whether a value is a pattern whose first note is a set of controls, as `s("bd")` makes, and
   * not a number or a text. A pattern with no note in its first cycles counts too. */
  holdsControls: (value: unknown) => boolean;
}

const isControls = (value: unknown): boolean =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Method = (this: PatternObject, ...args: unknown[]) => unknown;

// A name which a later row replaces must be replaceable: define, never assign.
export function define(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function setLength(fn: ScoreFunction, name: string, length: number): void {
  if (fn.name !== name) {
    Object.defineProperty(fn, "name", { value: name, configurable: true });
  }
  if (fn.length !== length) {
    Object.defineProperty(fn, "length", { value: length, configurable: true });
  }
}

/**
 * The free form of a registered combinator is curried: `fast(2)` waits for a
 * pattern. The function carries a tag with its name and the arguments so far,
 * so the module reads `every(2, fast(2))` as a reference with no callback.
 * `made` sees each function that waits, with its arguments so far. `ends` tells whether an
 * argument is the pattern, for a call which can leave out the ones before it.
 * Source: the curry text inside `install_combinator` (`surface/mod.rs`).
 */
export function curry(
  raw: ScoreFunction,
  arity: number,
  name: string | undefined,
  made?: (fn: ScoreFunction, collected: unknown[]) => void,
  ends?: (last: unknown) => boolean,
): TaggedFunction {
  const make = (collected: unknown[]): TaggedFunction => {
    const fn: TaggedFunction = (...more) => {
      const args = collected.concat(more);
      return args.length >= arity || ends?.(args.at(-1)) ? raw(...args) : make(args);
    };
    if (name !== undefined) fn.__rustel_combinator = { name, args: collected };
    made?.(fn, collected);
    return fn;
  };
  return make([]);
}

export function installSurface(binding: Binding): Surface {
  const proto: Record<string, unknown> = binding.Pattern.prototype as unknown as Record<
    string,
    unknown
  >;
  const scope: Record<string, unknown> = {};
  // Pre-convert large dynamic property bags to dictionary mode so installing
  // ~1,140 rows skips ~1,000 intermediate V8 hidden-class transitions.
  proto.__d = 0;
  delete proto.__d;
  scope.__d = 0;
  delete scope.__d;
  const rows = binding.installList();
  // The alignments come before the composers, so a getter lists them.
  const alignments = rows.filter((row) => row.kind === ALIGNMENT);
  const accessors = new Set<string>();

  function setProto(name: string, value: unknown): void {
    if (accessors.has(name)) {
      define(proto, name, value);
      accessors.delete(name);
    } else {
      proto[name] = value;
    }
  }

  function method(name: string, call: Method): void {
    setProto(name, call);
  }

  const holdsControls = (value: unknown): boolean =>
    value instanceof binding.Pattern &&
    ((scope["host first"] as ScoreFunction)(value) as unknown[]).every(isControls);

  for (const row of rows) {
    const { name, index } = row;
    switch (row.kind) {
      case COMBINATOR: {
        if (row.flags & METHOD) {
          method(name, function (...args) {
            return binding.callCombinator(index, this, args, false);
          });
        }
        if (row.flags & GLOBAL) {
          const raw = (...args: unknown[]) => binding.callCombinator(index, null, args, true);
          // A compatibility registration curries with no tag, so the function
          // passes as a callback and not as a reference.
          const tag = row.flags & PLAIN_CURRY ? undefined : name;
          const ends = DEFAULTED.has(name) ? holdsControls : undefined;
          scope[name] = curry(raw, row.arity, tag, undefined, ends);
        }
        break;
      }
      case CONTROL: {
        if (row.flags & METHOD) {
          method(name, function (...args) {
            return binding.callControl(index, this, args, false);
          });
        }
        if (row.flags & GLOBAL) {
          // `gain(0.5, pattern)` sets the control of the pattern.
          const free: ScoreFunction = (...args) => {
            if (args.length === 0) throw new TypeError(`${name}() needs a value`);
            return binding.callControl(index, null, args.slice(0, args[1] ? 2 : 1), true);
          };
          setLength(free, name, 1);
          scope[name] = free;
        }
        break;
      }
      case COMPOSER: {
        // `pat.add(x)` and `pat.add.squeeze(x)`: the getter returns a callable
        // which closes over the pattern and carries one member for each
        // alignment.
        accessors.add(name);
        Object.defineProperty(proto, name, {
          configurable: true,
          get(this: PatternObject) {
            const wrapper = (...args: unknown[]) =>
              binding.callComposer(index, DEFAULT_ALIGNMENT, this, args);
            const members = wrapper as unknown as Record<string, unknown>;
            for (const alignment of alignments) {
              members[alignment.name] = (...args: unknown[]) =>
                binding.callComposer(index, alignment.index, this, args);
            }
            members.squeezein = members.squeeze;
            return wrapper;
          },
        });
        break;
      }
      case SHORTCUT: {
        method(name, function (...args) {
          return binding.callShortcut(index, this, args);
        });
        break;
      }
      case EFFECT: {
        const effect = (...args: unknown[]) => {
          binding.callEffect(index, args);
        };
        setLength(effect, name, row.arity);
        scope[name] = effect;
        break;
      }
      case FALLBACK: {
        // `install_method_fallback` (`install/compat/bindings.rs`): when no
        // global has the name, `add(1, pattern)` calls `pattern.add(1)`. The
        // last argument is the receiver. `superimpose` takes one function or a
        // list.
        const arity = row.arity;
        if (scope[name] !== undefined || typeof proto[name] !== "function") break;
        const raw = (...args: unknown[]) => {
          if (args.length < arity) return undefined;
          const terminal = args[arity - 1];
          const receiver = (
            terminal instanceof binding.Pattern ? terminal : (scope.pure as ScoreFunction)(terminal)
          ) as Record<string, ScoreFunction>;
          const method = receiver[name];
          const given = args.slice(0, arity - 1);
          return method.apply(receiver, name === "superimpose" ? given.flat() : given);
        };
        scope[name] = curry(raw, arity, undefined);
        break;
      }
      case READ: {
        scope[name] = binding.read(index);
        break;
      }
      case VALUE:
      case NATIVE: {
        const run = (receiver: PatternObject | null, args: unknown[]) =>
          row.kind === NATIVE
            ? binding.callNative(index, receiver, args)
            : binding.callValue(index, receiver ? [receiver, ...args] : args);
        if (row.flags & METHOD) {
          method(name, function (...args) {
            return run(this, args);
          });
        }
        if (row.flags & GLOBAL) {
          // `all(pianoroll({ labels: 1 }))`: with no pattern the call answers the function.
          const global: ScoreFunction = (...args) =>
            row.flags & WAITS && !(args[0] instanceof binding.Pattern) ? global : run(null, args);
          setLength(global, name, row.arity);
          // A native curried like the pick family waits for all its arguments.
          scope[name] = row.flags & PLAIN_CURRY ? curry(global, row.arity, undefined) : global;
        }
        break;
      }
      default:
        break;
    }
  }
  // The raw methods: `_fast` is `fast`, for each hand-written method and each
  // combinator which takes an argument. A name which is there keeps its method.
  // Source: `install_aliases` (`install/compat/strudel_surface.rs`).
  for (const { kind, name, arity, flags } of rows) {
    const takes = kind === COMPOSER || kind >= NATIVE || (kind === COMBINATOR && arity > 1);
    if (takes && flags & METHOD && name[0] !== "_" && !(`_${name}` in proto)) {
      const found = Object.getOwnPropertyDescriptor(proto, name) as PropertyDescriptor;
      Object.defineProperty(proto, `_${name}`, found);
    }
  }
  return { Pattern: binding.Pattern, proto, scope, script: {}, rows, isControls, holdsControls };
}
