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

const TIDAL_LIST_FNS = new Set(
  "stack cat slowcat fastcat seq sequence timecat layer choose chooseCycles randcat".split(" "),
);
const MONDO_UNREIFIED = new Set("! extend @ expand square angle all setcpm setcps".split(" "));
const TIDAL_BASE_OPS: Record<string, string> = {
  ">": "set",
  "#": "set",
  "+": "add",
  "-": "sub",
  "*": "mul",
  "/": "div",
};
const MONDO_ALIASES: Record<string, string> = {
  curly: "stepcat",
  "*": "fast",
  "/": "slow",
  "!": "replicate",
  "@": "expand",
  "%": "pace",
  "?": "degradeBy",
  "&": "bjork",
  or: "chooseIn",
};
const LANES = "d1 d2 d3 d4 d5 d6 d7 d8 d9".split(" ");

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
      if (source.length > MAX_SOURCE_BYTES) throw new RangeError(`${label}: too large`);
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
    const unsigned = handle >>> 0;
    if (unsigned === NONE) throw new TypeError(binding.lastError());
    return new binding.Pattern(unsigned);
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
    if (typeof callee !== "function") throw new TypeError("tidal: not callable");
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
    throw new Error(`tidal: bad op ${sym}`);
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
    if (name === "True") return true;
    if (name === "False") return false;
    if (name === "not") return (value: unknown) => !value;
    if (name === "fst" || name === "snd") {
      return (pair: unknown) => {
        if (!Array.isArray(pair)) throw new TypeError(`tidal: ${name} expects a tuple`);
        return pair[name === "fst" ? 0 : 1];
      };
    }
    if (name === "within") {
      const within = scope.within as Fn;
      return (start: unknown) =>
        Array.isArray(start) && start.length === 2 ? within(...start) : within(start);
    }
    if (name === "layer" && scope.layer === undefined) {
      return (fns: unknown) => (pat: unknown) => {
        const list = Array.isArray(fns) ? fns : [fns];
        return (reify(pat).layer as Fn)(...list);
      };
    }
    const val = scope[name];
    if (val === undefined) throw new ReferenceError(`tidal: unknown ${name}`);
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
    if (depth >= MAX_DEPTH) throw new RangeError("tidal: depth");
    const next = depth + 1;
    const ev = (n: TidalExprNode, e = env) => evalTidal(n, e, baseOffset, next);
    switch (node[0]) {
      case "n":
        return node[1];
      case "-": {
        const v = ev(node[1]);
        return typeof v === "number" ? -v : (reify(0).sub as Fn)(reify(v));
      }
      case "m":
        return (scope.m as Fn)(node[1], baseOffset !== undefined ? baseOffset + node[2] : -1);
      case "v":
        return tidalGet(node[1], env);
      case "a":
        return tidalApp(ev(node[1]), ev(node[2]));
      case "i":
        return tidalOp(node[1], ev(node[2]), ev(node[3]));
      case "o":
        return tidalOpFn(node[1]);
      case "ls":
        return tidalOpFn(node[2], ev(node[1]), undefined, true);
      case "rs":
        return tidalOpFn(node[1], undefined, ev(node[2]), false, true);
      case "fn":
        return evalTidalBind(node[1], node[2], env, baseOffset, next);
      case "l":
      case "t":
        return node[1].map((item) => ev(item));
      case "r": {
        const a = ev(node[1]);
        const b = ev(node[2]);
        if (typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a + b)) {
          throw new TypeError("tidal: bad range");
        }
        const count = Math.floor(Math.abs(b - a)) + 1;
        if (count > MAX_RANGE) throw new RangeError("tidal: range limit");
        const step = a <= b ? 1 : -1;
        return Array.from({ length: count }, (_, i) => a + i * step);
      }
      case "let": {
        const child = cloneEnv(env);
        for (const [name, params, rhs] of node[1]) {
          child[name] = evalTidalBind(params, rhs, child, baseOffset, next);
        }
        return ev(node[2], child);
      }
      case "if":
        return ev(node[1]) ? ev(node[2]) : ev(node[3]);
      case "do":
        return evalTidalStmts(node[1], cloneEnv(env), baseOffset, next);
      case "u":
        return undefined;
    }
  }

  function evalTidalStmts(
    stmts: TidalStmtNode[],
    env: Env,
    offset: number | undefined,
    depth: number,
  ): unknown {
    let result = silence();
    for (const stmt of stmts) {
      if (stmt[0] === "b") {
        const value = evalTidalBind(stmt[2], stmt[3], env, offset, depth);
        env[stmt[1]] = value;
        result = value;
      } else {
        const expr = stmt[1];
        const value = evalTidal(expr, env, offset, depth);
        result =
          expr[0] === "v" && expr[1] === "hush" && !("hush" in env) ? (value as Fn)() : value;
      }
    }
    return result;
  }

  scope.tidal = (...args: unknown[]) => {
    const parser = getParser?.();
    if (!parser) throw new Error("tidal: no parser");
    const [source, offset] = extractSource(args, "tidal");
    const parsed = parser.parseTidal(source);
    if ("err" in parsed) throw new SyntaxError(parsed.err);
    return evalTidalStmts(parsed.ok, Object.create(null) as Env, offset, 0);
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
    if (binding.tape.isWriting()) throw new RangeError("re-entrant");
    return wrapHandle(exports.bind_with_span(binding.handleOf(val), start, end));
  }

  function mondoLib(name: string): unknown {
    const alias = MONDO_ALIASES[name];
    if (alias !== undefined) return scope[alias];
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
      case "square":
        return (...args: unknown[]) =>
          (((scope.stepcat as Fn)(...args) as PatLike).setSteps as Fn)(1);
      case "angle":
        return (...args: unknown[]) => (((scope.stepcat as Fn)(...args) as PatLike).pace as Fn)(1);
      case ":":
        return (friend: unknown, pat: unknown) => {
          if (!exports.bind_mondo_tail) throw new Error("mondo: no :");
          if (binding.tape.isWriting()) throw new RangeError("re-entrant");
          return wrapHandle(
            exports.bind_mondo_tail(binding.handleOf(reify(friend)), binding.handleOf(reify(pat))),
          );
        };
      case "..":
        return (maxVal: unknown, minVal: unknown) => {
          if (!exports.bind_mondo_range) throw new Error("mondo: no ..");
          if (binding.tape.isWriting()) throw new RangeError("re-entrant");
          return wrapHandle(
            exports.bind_mondo_range(
              binding.handleOf(reify(maxVal)),
              binding.handleOf(reify(minVal)),
            ),
          );
        };
      case "def":
        return silence;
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
        if (typeof firstVal !== "function") throw new TypeError("mondo: not fn");
        const mapped = (obj.fmap as Fn)((fn: unknown) => {
          if (typeof fn !== "function") throw new TypeError("mondo: not fn");
          return (fn as Fn)(...args);
        }) as PatLike;
        return (mapped.innerJoin as Fn)();
      }
    }
    throw new TypeError("mondo: not fn");
  }

  function evalMondoBody(body: MondoExprNode[], env: Env, depth: number): unknown {
    let last: unknown;
    for (const expr of body) last = evalMondo(expr, env, depth);
    return last;
  }

  function evalMondo(node: MondoExprNode, env: Env, depth: number): unknown {
    if (depth >= MAX_DEPTH) throw new RangeError("mondo: depth");
    const next = depth + 1;
    const ev = (n: MondoExprNode, e = env) => evalMondo(n, e, next);
    switch (node[0]) {
      case "z":
        return silence();
      case "n":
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
      case "c":
        return evalMondoCall(
          ev(node[1]),
          node[2].map((a) => ev(a)),
        );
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
        for (const [name, valExpr] of node[1]) child[name] = ev(valExpr);
        return evalMondoBody(node[2], child, next);
      }
      case "d": {
        env[node[1]] = ev(node[2]);
        return silence();
      }
      case "m": {
        for (const [pred, branch] of node[1]) {
          if (pred === null || ev(pred)) return ev(branch);
        }
        return undefined;
      }
      case "i":
        return ev(node[1]) ? ev(node[2]) : ev(node[3]);
    }
  }

  function makeMondo(wrapSquare: boolean): Fn {
    return (...args: unknown[]) => {
      const parser = getParser?.();
      if (!parser) throw new Error("mondo: no parser");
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
