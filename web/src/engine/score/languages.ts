// Native Tidal (`tidal`, `initTidal`) and Mondo (`mondo`, `mondolang`, `mondi`)
// notation evaluators backed by `rustel-transpiler` AST parsers in `transpiler.wasm`.
// Semantics mirror `crates/jsruntime/src/install/{tidal,mondo}.rs`.

import type { LanguageParser, MondoExprNode, TidalExprNode, TidalStmtNode } from "../transpiler.ts";
import type { Binding, PatternObject } from "./binding.ts";
import type { Surface } from "./surface.ts";

const MAX_SOURCE_BYTES = 64 * 1024;
const MAX_DEPTH = 128;
const MAX_RANGE = 1024;
const NONE = 0xffffffff;

const TIDAL_LIST_FNS = new Set([
  "stack",
  "cat",
  "slowcat",
  "fastcat",
  "seq",
  "sequence",
  "timecat",
  "layer",
  "choose",
  "chooseCycles",
  "randcat",
]);
const MONDO_UNREIFIED = new Set([
  "!",
  "extend",
  "@",
  "expand",
  "square",
  "angle",
  "all",
  "setcpm",
  "setcps",
]);
const TIDAL_BASE_OPS: Record<string, string> = {
  ">": "set",
  "#": "set",
  "+": "add",
  "-": "sub",
  "*": "mul",
  "/": "div",
};
const LANES = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9"] as const;

type Env = Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;
type PatLike = PatternObject & Record<string, unknown>;

interface LangExports {
  bind_with_span?: (handle: number, start: number, end: number) => number;
  bind_mondo_tail?: (friend: number, pat: number) => number;
  bind_mondo_range?: (maxH: number, minH: number) => number;
}

function extractSource(args: unknown[], label: string): [string, number | undefined] {
  const first = args[0];
  if (first === undefined) return ["", undefined];
  if (Array.isArray(first) && "raw" in first) {
    let source = "";
    for (let i = 0; i < first.length; i += 1) {
      const part = first[i];
      if (part != null) source += String(part);
      if (i + 1 < args.length) source += String(args[i + 1]);
      if (source.length > MAX_SOURCE_BYTES) {
        throw new RangeError(`${label}: source exceeds ${MAX_SOURCE_BYTES} bytes`);
      }
    }
    return [source, undefined];
  }
  const source = String(first);
  const rawOff = args[1];
  const offset =
    typeof rawOff === "number" && Number.isFinite(rawOff) && rawOff >= 0
      ? Math.floor(rawOff)
      : undefined;
  return [source, offset];
}

function cloneEnv(parent: Env): Env {
  return Object.assign(Object.create(null) as Env, parent);
}

export function installLanguages(
  surface: Surface,
  binding: Binding,
  getParser?: () => LanguageParser,
): void {
  const { scope } = surface;
  const exports = binding.exports as unknown as LangExports;
  const reify = (v: unknown): PatLike => (scope.reify as Fn)(v) as PatLike;
  const silence = (): unknown => scope.silence;

  function wrapHandle(handle: number): PatternObject {
    if (handle === NONE) throw new TypeError(binding.lastError());
    return new binding.Pattern(handle);
  }

  function makeLane(name: string): Fn {
    return (pat: unknown) => {
      if (pat == null || typeof pat !== "object" || typeof (pat as PatLike).p !== "function") {
        throw new TypeError(`tidal: ${name} expects a pattern`);
      }
      return ((pat as PatLike).p as Fn).call(pat, name);
    };
  }

  // ── Tidal evaluator ────────────────────────────────────────────────────────

  function tidalApp(callee: unknown, arg: unknown): unknown {
    if (typeof callee !== "function") {
      throw new TypeError("tidal: attempted to call a non-function value");
    }
    return (callee as Fn)(arg);
  }

  function tidalOp(sym: string, left: unknown, right: unknown): unknown {
    switch (sym) {
      case "$":
        return tidalApp(left, right);
      case "&":
        return tidalApp(right, left);
      case ".":
        return (x: unknown) => tidalApp(left, tidalApp(right, x));
      case "~>":
        return (reify(left).late as Fn)(reify(right));
      case "<~":
        return (reify(left).early as Fn)(reify(right));
      case "<$>": {
        const mapped = (reify(right).fmap as Fn)(left) as PatLike;
        return (mapped.outerJoin as Fn)();
      }
      case "==":
        return left === right;
      case "/=":
        return left !== right;
      case "<":
        return Number(left) < Number(right);
      case "<=":
        return Number(left) <= Number(right);
      case ">=":
        return Number(left) >= Number(right);
      case "&&":
        return left ? right : left;
      case "||":
        return left ? left : right;
    }

    let core = sym;
    let align: string | undefined;
    if (sym.length === 3 && sym[0] === "|" && sym[2] === "|") {
      core = sym[1];
      align = "mix";
    } else if (sym.length === 2 && sym[0] === "|") {
      core = sym[1];
      align = "in";
    } else if (sym.length === 2 && sym[1] === "|") {
      core = sym[0];
      align = "out";
    }

    const method = TIDAL_BASE_OPS[core];
    if (method !== undefined) {
      const lhs = reify(left);
      const rhs = reify(right);
      const target = lhs[method] as Record<string, Fn> & Fn;
      return align ? target[align](rhs) : target.call(lhs, rhs);
    }
    throw new Error(`tidal: unsupported operator ${sym}`);
  }

  function tidalOpFn(op: string, left?: unknown, right?: unknown, hasL = false, hasR = false): Fn {
    return (...args: unknown[]) => {
      const a0 = args[0];
      if (hasL && !hasR) return tidalOp(op, left, a0);
      if (!hasL && hasR) return tidalOp(op, a0, right);
      if (!hasL && !hasR) {
        return args.length >= 2 ? tidalOp(op, a0, args[1]) : tidalOpFn(op, a0, undefined, true);
      }
      return tidalOp(op, left, right);
    };
  }

  function tidalGet(name: string, env: Env): unknown {
    if (name in env) return env[name];
    if ((LANES as readonly string[]).includes(name)) return makeLane(name);
    if (name === "layer" && scope.layer === undefined) {
      return (fns: unknown) => (pat: unknown) => {
        const list = Array.isArray(fns) ? fns : [fns];
        return (reify(pat).layer as Fn)(...list);
      };
    }
    const val = scope[name];
    if (val === undefined) throw new ReferenceError(`tidal: unknown identifier ${name}`);
    if (TIDAL_LIST_FNS.has(name) && typeof val === "function") {
      const target = val as Fn;
      return (arg: unknown) => (Array.isArray(arg) ? target(...arg) : target(arg));
    }
    return val;
  }

  function makeTidalLambda(
    params: string[],
    body: TidalExprNode,
    env: Env,
    baseOffset: number | undefined,
    collected: unknown[] = [],
  ): Fn {
    return (...more: unknown[]) => {
      const args = collected.concat(more);
      if (args.length < params.length) {
        return makeTidalLambda(params, body, env, baseOffset, args);
      }
      const child = cloneEnv(env);
      for (let i = 0; i < params.length; i += 1) child[params[i]] = args[i];
      let res = evalTidal(body, child, baseOffset, 0);
      for (let i = params.length; i < args.length; i += 1) res = tidalApp(res, args[i]);
      return res;
    };
  }

  function evalTidalBind(
    params: string[],
    body: TidalExprNode,
    env: Env,
    baseOffset: number | undefined,
    depth: number,
  ): unknown {
    return params.length === 0
      ? evalTidal(body, env, baseOffset, depth)
      : makeTidalLambda(params, body, env, baseOffset);
  }

  function evalTidal(
    node: TidalExprNode,
    env: Env,
    baseOffset: number | undefined,
    depth: number,
  ): unknown {
    if (depth >= MAX_DEPTH) throw new RangeError("tidal: evaluation depth exceeded");
    const next = depth + 1;
    switch (node[0]) {
      case "n":
        return node[1];
      case "-": {
        const v = evalTidal(node[1], env, baseOffset, next);
        return typeof v === "number" ? -v : (reify(0).sub as Fn)(reify(v));
      }
      case "m":
        return (scope.m as Fn)(node[1], baseOffset !== undefined ? baseOffset + node[2] : -1);
      case "v":
        return tidalGet(node[1], env);
      case "a":
        return tidalApp(
          evalTidal(node[1], env, baseOffset, next),
          evalTidal(node[2], env, baseOffset, next),
        );
      case "i":
        return tidalOp(
          node[1],
          evalTidal(node[2], env, baseOffset, next),
          evalTidal(node[3], env, baseOffset, next),
        );
      case "o":
        return tidalOpFn(node[1]);
      case "ls":
        return tidalOpFn(node[2], evalTidal(node[1], env, baseOffset, next), undefined, true);
      case "rs":
        return tidalOpFn(
          node[1],
          undefined,
          evalTidal(node[2], env, baseOffset, next),
          false,
          true,
        );
      case "fn":
        return evalTidalBind(node[1], node[2], env, baseOffset, next);
      case "l":
        return node[1].map((item) => evalTidal(item, env, baseOffset, next));
      case "r": {
        const a = evalTidal(node[1], env, baseOffset, next);
        const b = evalTidal(node[2], env, baseOffset, next);
        if (typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a + b)) {
          throw new TypeError("tidal: list range endpoints must be finite numbers");
        }
        const count = Math.floor(Math.abs(b - a)) + 1;
        if (count > MAX_RANGE) throw new RangeError("tidal: list range exceeds 1024 items");
        const step = a <= b ? 1 : -1;
        return Array.from({ length: count }, (_, i) => a + i * step);
      }
      case "let": {
        const child = cloneEnv(env);
        for (const [name, params, rhs] of node[1]) {
          child[name] = evalTidalBind(params, rhs, child, baseOffset, next);
        }
        return evalTidal(node[2], child, baseOffset, next);
      }
      case "u":
        return undefined;
    }
  }

  scope.tidal = (...args: unknown[]) => {
    const parser = getParser?.();
    if (!parser) throw new Error("tidal: parser unavailable");
    const [source, offset] = extractSource(args, "tidal");
    const parsed = parser.parseTidal(source);
    if ("err" in parsed) throw new SyntaxError(parsed.err);
    const stmts: TidalStmtNode[] = parsed.ok;
    let result = silence();
    if (stmts.length === 0) return result;
    const env = Object.create(null) as Env;
    for (const stmt of stmts) {
      if (stmt[0] === "b") {
        const value = evalTidalBind(stmt[2], stmt[3], env, offset, 0);
        env[stmt[1]] = value;
        result = value;
      } else {
        result = evalTidal(stmt[1], env, offset, 0);
      }
    }
    return result;
  };

  scope.initTidal = () => {
    for (const name of LANES) scope[name] = makeLane(name);
    return Promise.resolve();
  };
  for (const name of LANES) {
    if (scope[name] === undefined) scope[name] = makeLane(name);
  }

  // ── Mondo evaluator ────────────────────────────────────────────────────────

  function withSpan(val: unknown, start: number | null, end: number | null): unknown {
    if (start === null || end === null || !(val instanceof binding.Pattern)) return val;
    if (!exports.bind_with_span) return val;
    return wrapHandle(exports.bind_with_span(val.handle, start, end));
  }

  function mondoLib(name: string): unknown {
    switch (name) {
      case "nope":
        return (...args: unknown[]) => args[args.length - 1];
      case "-":
        return (a: unknown, b: unknown) => (reify(b).early as Fn)(a);
      case "+":
        return (a: unknown, b: unknown) => (reify(b).late as Fn)(a);
      case "_":
      case "~":
        return silence();
      case "curly":
        return scope.stepcat;
      case "square":
        return (...args: unknown[]) => {
          const cat = (scope.stepcat as Fn)(...args) as PatLike;
          return (cat.setSteps as Fn)(1);
        };
      case "angle":
        return (...args: unknown[]) => {
          const cat = (scope.stepcat as Fn)(...args) as PatLike;
          return (cat.pace as Fn)(1);
        };
      case "*":
        return scope.fast;
      case "/":
        return scope.slow;
      case "!":
        return scope.replicate;
      case "@":
        return scope.expand;
      case "%":
        return scope.pace;
      case "?":
        return scope.degradeBy;
      case "&":
        return scope.bjork;
      case ":":
        return (friend: unknown, pat: unknown) => {
          if (!exports.bind_mondo_tail) throw new Error("mondo: tail operator unavailable");
          return wrapHandle(exports.bind_mondo_tail(reify(friend).handle, reify(pat).handle));
        };
      case "..":
        return (maxVal: unknown, minVal: unknown) => {
          if (!exports.bind_mondo_range) throw new Error("mondo: range operator unavailable");
          return wrapHandle(exports.bind_mondo_range(reify(maxVal).handle, reify(minVal).handle));
        };
      case "def":
        return () => silence();
      case "or":
        return (...args: unknown[]) => (scope.chooseIn as Fn)(...args);
      default:
        return undefined;
    }
  }

  function evalMondoCall(callee: unknown, args: unknown[]): unknown {
    if (typeof callee === "function") return (callee as Fn)(...args);
    if (callee != null && typeof callee === "object") {
      const obj = callee as PatLike;
      if (typeof obj.queryArc === "function") {
        const haps = (obj.queryArc as Fn)(0, 1) as { value?: unknown }[];
        const firstVal = haps[0]?.value;
        if (typeof firstVal !== "function") {
          throw new TypeError(`mondo: expected function, got ${String(firstVal ?? "")}`);
        }
        const mapped = (obj.fmap as Fn)((fn: unknown) => {
          if (typeof fn !== "function") {
            throw new TypeError(`mondo: expected function, got ${String(fn ?? "")}`);
          }
          return (fn as Fn)(...args);
        }) as PatLike;
        return (mapped.innerJoin as Fn)();
      }
    }
    throw new TypeError("mondo: expected function or pattern of functions");
  }

  function evalMondoBody(body: MondoExprNode[], env: Env, depth: number): unknown {
    let last: unknown;
    for (const expr of body) last = evalMondo(expr, env, depth);
    return last;
  }

  function evalMondo(node: MondoExprNode, env: Env, depth: number): unknown {
    if (depth >= MAX_DEPTH) throw new RangeError("mondo: evaluation depth exceeded");
    const next = depth + 1;
    switch (node[0]) {
      case "z":
        return silence();
      case "n":
        return withSpan(reify(node[1]), node[2], node[3]);
      case "s":
        return withSpan(reify(node[1]), node[2], node[3]);
      case "y": {
        const name = node[1];
        if (name in env && env[name] !== undefined) return reify(env[name]);
        const variable = mondoLib(name) ?? scope[name];
        if (variable !== undefined) {
          if (MONDO_UNREIFIED.has(name)) return variable;
          return withSpan(reify(variable), node[2], node[3]);
        }
        return withSpan(reify(name), node[2], node[3]);
      }
      case "c": {
        const fn = evalMondo(node[1], env, next);
        const args = node[2].map((a) => evalMondo(a, env, next));
        return evalMondoCall(fn, args);
      }
      case "f": {
        const params = node[1];
        const body = node[2];
        return (...args: unknown[]) => {
          const child = cloneEnv(env);
          for (let i = 0; i < params.length; i += 1) child[params[i]] = args[i];
          return evalMondoBody(body, child, 0);
        };
      }
      case "l": {
        const child = cloneEnv(env);
        for (const [name, valExpr] of node[1]) child[name] = evalMondo(valExpr, env, next);
        return evalMondoBody(node[2], child, next);
      }
      case "d": {
        env[node[1]] = evalMondo(node[2], env, next);
        return silence();
      }
      case "m": {
        for (const [pred, branch] of node[1]) {
          if (pred === null || evalMondo(pred, env, next)) return evalMondo(branch, env, next);
        }
        return undefined;
      }
      case "i":
        return evalMondo(node[1], env, next)
          ? evalMondo(node[2], env, next)
          : evalMondo(node[3], env, next);
    }
  }

  function makeMondo(wrapSquare: boolean): Fn {
    return (...args: unknown[]) => {
      const parser = getParser?.();
      if (!parser) throw new Error("mondo: parser unavailable");
      const [source, offset] = extractSource(args, "mondo");
      const parsed = parser.parseMondo(source, offset, wrapSquare);
      if ("err" in parsed) throw new SyntaxError(parsed.err);
      return evalMondo(parsed.ok, Object.create(null) as Env, 0);
    };
  }

  scope.mondo = makeMondo(false);
  scope.mondolang = makeMondo(false);
  scope.mondi = makeMondo(true);
}
