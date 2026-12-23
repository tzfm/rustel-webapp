// The transpiler module in the Worker: score text in, the text to evaluate and
// the diagnostics out. The exports are those of `crates/transpiler`.
//
// An exception out of an export is a trap, and a trap leaves the state of the
// module half written. The instance goes away and the score which trapped is
// refused. The next score meets a new instance made from the compiled module.

import type { WidgetInfo } from "../protocol.ts";
import type { Hints } from "./score/score.ts";

// Made when the module loads. The lockdown (`score/lockdown.ts`) removes these
// names from the global object before a score runs, and the glue must not look
// up a name on the global object after the lockdown.
const Wasm = WebAssembly;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What `tp_transpile` returns for bytes which are no text. */
const FAILED = 0xffffffff;
/** The 64-bit answer of `tp_original_position` when the line map has none. */
const NO_POSITION = 0xffffffffffffffffn;

export interface Diagnostic {
  message: string;
  /** UTF-8 byte offset in the score text, or null. */
  offset: number | null;
}

/** The part of the transpiler result the Worker reads. */
export interface Transpiled {
  /** The text every position of the result refers to. */
  output: string;
  /** The text to evaluate: the output with the final return. Empty with diagnostics. */
  body: string;
  /** True when the output holds an `await`. */
  awaits: boolean;
  /** `[from, to]` UTF-8 byte ranges for mini-notation atoms. */
  mini_locations?: [number, number][];
  /** Empty when the score runs. */
  diagnostics: Diagnostic[];
  /** Sliders and inline visual painters. */
  widgets?: WidgetInfo[];
  /** `[name, UTF-8 byte offset]` of each name the score reads and does not declare. */
  reads: [string, number][];
  registrations: Hints;
}

/** A place in a text. Both numbers count from 0. The column counts UTF-16 code units. */
export interface Place {
  line: number;
  column: number;
}

export type TidalExprNode =
  | ["n", number]
  | ["-", TidalExprNode]
  | ["m", string, number]
  | ["v", string]
  | ["a", TidalExprNode, TidalExprNode]
  | ["i", string, TidalExprNode, TidalExprNode]
  | ["o", string]
  | ["ls", TidalExprNode, string]
  | ["rs", string, TidalExprNode]
  | ["fn", string[], TidalExprNode]
  | ["l", TidalExprNode[]]
  | ["t", TidalExprNode[]]
  | ["r", TidalExprNode, TidalExprNode]
  | ["let", [string, string[], TidalExprNode][], TidalExprNode]
  | ["if", TidalExprNode, TidalExprNode, TidalExprNode]
  | ["do", TidalStmtNode[]]
  | ["u"];

export type TidalStmtNode = ["b", string, string[], TidalExprNode] | ["e", TidalExprNode];

export type MondoExprNode =
  | ["z"]
  | ["n", number, number | null, number | null]
  | ["s", string, number | null, number | null]
  | ["y", string, number | null, number | null]
  | ["c", MondoExprNode, MondoExprNode[]]
  | ["f", string[], MondoExprNode[]]
  | ["l", [string, MondoExprNode][], MondoExprNode[]]
  | ["d", string, MondoExprNode]
  | ["m", [MondoExprNode | null, MondoExprNode][]]
  | ["i", MondoExprNode, MondoExprNode, MondoExprNode];

export type ParseResult<T> = { ok: T } | { err: string };

export interface LanguageParser {
  parseTidal(code: string): ParseResult<TidalStmtNode[]>;
  parseMondo(code: string, offset?: number, wrapSquare?: boolean): ParseResult<MondoExprNode>;
}

export interface Transpiler extends LanguageParser {
  /** Transpiles one score, or the text of a prebake. Throws when the module trapped. */
  run(text: string, prebake?: boolean): Transpiled;
  /** The place in the score text of a place in `output`, or undefined. */
  original(line: number, column: number): Place | undefined;
}

/** The exports of the module. */
export interface Exports {
  memory: WebAssembly.Memory;
  tp_scratch: (bytes: number) => number;
  tp_transpile: (bytes: number, prebake: number) => number;
  tp_parse_tidal?: (bytes: number) => number;
  tp_parse_mondo?: (bytes: number, offset: number, wrapSquare: number) => number;
  tp_result: () => number;
  tp_original_position: (line: number, column: number) => bigint;
}

function instantiate(module: WebAssembly.Module): Exports {
  return new Wasm.Instance(module, {}).exports as unknown as Exports;
}

/** `make` gives a new instance. The tests replace the default to force a trap. */
export function createTranspiler(
  module: WebAssembly.Module,
  make: (module: WebAssembly.Module) => Exports = instantiate,
): Transpiler {
  let wasm = make(module);

  function callJson<T>(text: string, invoke: (byteLen: number) => number): T {
    const bytes = encoder.encode(text);
    // The memory grows during a call, so every view is made after the call.
    const scratch = wasm.tp_scratch(bytes.length);
    new Uint8Array(wasm.memory.buffer, scratch, bytes.length).set(bytes);
    const length = invoke(bytes.length) >>> 0;
    if (length === FAILED) throw new Error("the transpiler refused the bytes");
    const json = decoder.decode(new Uint8Array(wasm.memory.buffer, wasm.tp_result(), length));
    return JSON.parse(json) as T;
  }

  function tryParse<T>(
    code: string,
    invoke: ((n: number) => number) | undefined,
    label: string,
  ): ParseResult<T> {
    if (!invoke) return { err: `${label} parser unavailable` };
    try {
      return callJson<ParseResult<T>>(code, invoke);
    } catch (error) {
      wasm = make(module);
      return { err: String((error as Error | undefined)?.message ?? error) };
    }
  }

  return {
    run(text, prebake = false) {
      try {
        return callJson<Transpiled>(text, (n) => wasm.tp_transpile(n, Number(prebake)));
      } catch (error) {
        wasm = make(module);
        throw new Error(
          `The transpiler stopped on this score (${String((error as Error | undefined)?.message ?? error)}).`,
        );
      }
    },
    parseTidal: (code) => tryParse<TidalStmtNode[]>(code, wasm.tp_parse_tidal, "tidal"),
    parseMondo(code, offset, wrapSquare = false) {
      const fn = wasm.tp_parse_mondo;
      const off = offset !== undefined && offset >= 0 ? Math.floor(offset) : -1;
      return tryParse<MondoExprNode>(code, fn && ((n) => fn(n, off, wrapSquare ? 1 : 0)), "mondo");
    },
    original(line, column) {
      const packed = BigInt.asUintN(64, wasm.tp_original_position(line, column));
      if (packed === NO_POSITION) return undefined;
      return { line: Number(packed >> 32n), column: Number(packed & 0xffffffffn) };
    },
  };
}
