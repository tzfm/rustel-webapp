// Native Tidal (`tidal`, `initTidal`) and Mondo (`mondo`, `mondolang`, `mondi`)
// notation evaluators backed by `rustel-transpiler` AST parsers in `transpiler.wasm`.
// The operators of Tidal and the words of Mondo are functions of the module,
// with a space in their name: `crates/engine/src/binding/languages.rs`.
// Semantics mirror `crates/jsruntime/src/install/{tidal,mondo}.rs`.

import type {
  LanguageParser,
  MondoExprNode,
  ParseResult,
  TidalExprNode,
  TidalStmtNode,
} from "../transpiler.ts";
import type { Binding, PatternObject } from "./binding.ts";
import { curry, type Surface } from "./surface.ts";

const MAX_DEPTH = 512;

const words = (text: string): Set<string> => new Set(text.split(" "));

/** The functions which take their patterns as one list in Tidal. */
const LIST_FNS = words(
  "stack stackLeft stackRight stackCenter stackCentre stackRepeat polymeter pm polyrhythm pr cat slowcat fastcat seq sequence timecat choose chooseCycles randcat stepcat stepalt zip tour",
);
/** The names which Tidal and the library spell in two ways. */
const LIBRARY_NAMES: Record<string, string> = { up: "note", fmap: "withValue" };
/** The functions Mondo calls at once. Any other one runs for each event. */
const UNREIFIED = words("! extend @ expand square angle all setcpm setcps vst vsti");

type Env = Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;
type PatLike = PatternObject & Record<string, Fn>;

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

/** The names of `parent`, and `names` with their values. */
function child(parent: Env, names: string[] = [], values: unknown[] = []): Env {
  const env = Object.assign(Object.create(null) as Env, parent);
  names.forEach((name, at) => {
    env[name] = values[at];
  });
  return env;
}

/** The items of a list, or the one value. */
const listed = (value: unknown): unknown[] => [value].flat();

export function installLanguages(
  surface: Surface,
  binding: Binding,
  getParser?: () => LanguageParser,
): void {
  const { scope, script, proto } = surface;
  const library = scope as Record<string, Fn>;
  const { silence } = scope;
  const parser = getParser as () => LanguageParser;
  const reify = (value: unknown) => library.reify(value) as PatLike;

  // The bound holds for both languages and for the functions of a score, so
  // `f x = f x` ends with a message.
  let depth = 0;
  function nested<T>(run: () => T): T {
    if (depth === MAX_DEPTH) throw new RangeError("evaluation depth exceeded");
    depth += 1;
    try {
      return run();
    } finally {
      depth -= 1;
    }
  }

  // ── Tidal evaluator ────────────────────────────────────────────────────────

  function apply(callee: unknown, arg: unknown): unknown {
    if (typeof callee !== "function") {
      throw new TypeError("tidal: attempted to call a non-function value");
    }
    return callee(arg);
  }

  // The app shows no theme for each event, so `# theme "nord"` keeps the pattern.
  const themed = (pattern: unknown) => pattern;

  function operate(symbol: string, left: unknown, right: unknown): unknown {
    switch (symbol) {
      case "$":
        return apply(left, right);
      case "&":
        return apply(right, left);
      case ".":
        return (value: unknown) => apply(left, apply(right, value));
      case "==":
        return left === right;
      case "/=":
        return left !== right;
    }
    return right === themed ? left : library["tidal op"](symbol, left, right);
  }

  const lane = (name: string) => (pattern: unknown) => {
    if (!(pattern instanceof binding.Pattern)) {
      throw new TypeError(`tidal: ${name} expects a pattern`);
    }
    return (pattern as PatLike).p(name);
  };
  const item = (name: string, at: number) => (pair: unknown) => {
    if (!Array.isArray(pair)) throw new TypeError(`tidal: ${name} expects a tuple`);
    return pair[at];
  };

  /** What Tidal has and the library does not, or has in another form. */
  const tidalWords: Env = {
    True: true,
    False: false,
    not: (value: unknown) => !value,
    fst: item("fst", 0),
    snd: item("snd", 1),
    within: (start: unknown) => library.within(...listed(start)),
    layer: (functions: unknown) => (pattern: unknown) => reify(pattern).layer(...listed(functions)),
    p: curry(
      (id: unknown, pattern: unknown) => lane(library["tidal lane"](id) as string)(pattern),
      2,
      undefined,
    ),
    theme: () => themed,
  };
  for (let at = 1; at <= 16; at += 1) {
    const name = `d${at}`;
    // A bare `d1` in Mondo is a note, so only a script and Tidal see the lanes.
    script[name] = tidalWords[name] = lane(name);
  }

  function tidalGet(name: string, env: Env): unknown {
    if (name in env) return env[name];
    const value = scope[LIBRARY_NAMES[name] ?? name];
    if (value === undefined) throw new ReferenceError(`tidal: unknown identifier ${name}`);
    return LIST_FNS.has(name) ? (list: unknown) => (value as Fn)(...listed(list)) : value;
  }

  scope.tidal = (...args: unknown[]) => {
    const [source, offset] = sourceOf(args);

    const bind = (params: string[], body: TidalExprNode, env: Env): unknown =>
      params.length === 0
        ? run(body, env)
        : curry(
            (...values: unknown[]) =>
              values
                .slice(params.length)
                .reduce(
                  (made: unknown, value) => apply(made, value),
                  run(body, child(env, params, values)),
                ),
            params.length,
            undefined,
          );

    const run = (node: TidalExprNode, env: Env): unknown =>
      nested(() => {
        const ev = (part: TidalExprNode) => run(part, env);
        switch (node[0]) {
          case "n":
            return node[1];
          case "-": {
            const value = ev(node[1]);
            return typeof value === "number" ? -value : operate("-", 0, value);
          }
          case "m":
            return library.m(node[1], offset === undefined ? -1 : offset + node[2]);
          case "v":
            return tidalGet(node[1], env);
          case "a": {
            const [, callee, arg] = node;
            // `p` takes a lane name as text, so spaces are no mini-notation.
            const text = arg[0] === "m" && callee[0] === "v" && callee[1] === "p";
            return apply(ev(callee), text && env.p === tidalWords.p ? arg[1] : ev(arg));
          }
          case "i":
            return operate(node[1], ev(node[2]), ev(node[3]));
          case "o":
            return curry((left, right) => operate(node[1], left, right), 2, undefined);
          case "ls": {
            const left = ev(node[1]);
            return (right: unknown) => operate(node[2], left, right);
          }
          case "rs": {
            const right = ev(node[2]);
            return (left: unknown) => operate(node[1], left, right);
          }
          case "fn":
            return bind(node[1], node[2], env);
          case "l":
          case "t":
            return node[1].map(ev);
          case "r":
            return operate("..", ev(node[1]), ev(node[2]));
          case "let": {
            const inner = child(env);
            for (const [name, params, body] of node[1]) inner[name] = bind(params, body, inner);
            return run(node[2], inner);
          }
          case "if":
            return ev(ev(node[1]) ? node[2] : node[3]);
          case "do":
            return statements(node[1], child(env));
          case "u":
            return undefined;
        }
      });

    function statements(list: TidalStmtNode[], env: Env): unknown {
      let result = silence;
      for (const statement of list) {
        if (statement[0] === "b") {
          result = env[statement[1]] = bind(statement[2], statement[3], env);
        } else {
          const value = run(statement[1], env);
          // On a line of its own `hush` is a call, and `theme "nord"` plays nothing.
          result = value === scope.hush ? library.hush() : value === themed ? silence : value;
        }
      }
      return result;
    }

    return statements(parsed(parser().parseTidal(source)), child(tidalWords));
  };
  scope.initTidal = () => Promise.resolve();

  // ── Mondo evaluator ────────────────────────────────────────────────────────

  /** One of Mondo's own words, a function the score registered, or a name of the library. */
  const mondoGet = (name: string): unknown =>
    scope[`mondo ${name}`] ??
    (Object.getOwnPropertyDescriptor(proto, name)?.value as { free?: unknown } | undefined)?.free ??
    scope[name];

  function mondoCall(callee: unknown, args: unknown[]): unknown {
    const isPattern = callee instanceof binding.Pattern;
    const first = isPattern
      ? ((callee as PatLike).queryArc(0, 1) as { value: unknown }[])[0]?.value
      : callee;
    if (typeof first !== "function") {
      throw new TypeError(`mondo: expected function, got ${first}`);
    }
    if (!isPattern) return first(...args);
    // Each event of a pattern of functions calls its own.
    const made = (callee as PatLike).fmap((fn: unknown) => (fn as Fn)(...args));
    return (made as PatLike).innerJoin();
  }

  const mondoBody = (body: MondoExprNode[], env: Env): unknown =>
    body.map((part) => mondoRun(part, env)).at(-1);

  const mondoRun = (node: MondoExprNode, env: Env): unknown =>
    nested(() => {
      const ev = (part: MondoExprNode) => mondoRun(part, env);
      const spanned = (value: unknown, start: number | null, end: number | null) =>
        start === null ? reify(value) : library["host span"](reify(value), start, end);
      switch (node[0]) {
        case "z":
          return silence;
        case "n":
        case "s":
          return spanned(node[1], node[2], node[3]);
        case "y": {
          const [, name, start, end] = node;
          if (env[name] !== undefined) return reify(env[name]);
          const value = mondoGet(name);
          if (value !== undefined && UNREIFIED.has(name)) return value;
          return spanned(value ?? name, start, end);
        }
        case "c": {
          const [, target, rest] = node;
          const callee = ev(target);
          const args = rest.map(ev);
          // A name no function holds is a method of the pattern a pipe adds last.
          if (target[0] === "y" && (env[target[1]] ?? mondoGet(target[1])) === undefined) {
            const last = args.at(-1) as PatLike;
            if (last instanceof binding.Pattern && typeof last[target[1]] === "function") {
              return last[target[1]](...args.slice(0, -1));
            }
          }
          return mondoCall(callee, args);
        }
        case "f":
          return (...args: unknown[]) => mondoBody(node[2], child(env, node[1], args));
        case "l": {
          const inner = child(env);
          for (const [name, value] of node[1]) inner[name] = ev(value);
          return mondoBody(node[2], inner);
        }
        case "d":
          env[node[1]] = ev(node[2]);
          return silence;
        case "m":
          for (const [test, branch] of node[1]) {
            if (test === null || ev(test)) return ev(branch);
          }
          return undefined;
        case "i":
          return ev(ev(node[1]) ? node[2] : node[3]);
      }
    });

  const mondo =
    (square: boolean) =>
    (...args: unknown[]) => {
      const [source, offset] = sourceOf(args);
      return mondoRun(parsed(parser().parseMondo(source, offset, square)), child({}));
    };
  scope.mondo = scope.mondolang = mondo(false);
  scope.mondi = mondo(true);
}
