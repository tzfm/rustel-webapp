// The engine of a Worker: `engine.wasm` with its score host, behind the policy
// proof and the lockdown. The Worker that plays and the one that writes a file
// each hold one, and the page tells both of sounds and lanes in the same way.
//
// All host globals needed by glue are captured at module load before lockdown.

import type { Position, TraceEvent } from "../protocol.ts";
import { CONTROL_WORDS, errText, POSITION_WORDS } from "./bridge.ts";
import type { Player } from "./evaluate.ts";
import type { ReadyFontMeta, ReadySampleMeta, ReadyStretchMeta, SampleRequest } from "./samples.ts";
import { ALLOWED_GLOBALS, lockdown, requireLockdown } from "./score/lockdown.ts";
import type { LengthOf } from "./score/names.ts";
import { type LoadLanguages, openScoreHost, type ScoreHost } from "./score/score.ts";
import { createTranspiler, type Transpiler } from "./transpiler.ts";

const PROBE = "data:text/javascript,export default 0";
const NO_POLICY = "Worker has no content security policy.";

/** What the frame tells an engine of its sounds and its lanes. */
export type EngineNews =
  | { type: "vb"; e: [string, number][] }
  | { type: "sr"; m: ReadySampleMeta }
  | { type: "fr"; m: ReadyFontMeta }
  | { type: "xs"; m: ReadyStretchMeta }
  | {
      type: "xs2";
      sound: string;
      variant: number;
      ratio: number;
      begin: number;
      end: number;
      state: "absent" | "loading" | "failed";
    }
  | { type: "ss"; sound: string; variant: number; state: "absent" | "loading" | "failed" }
  | { type: "cs" }
  | {
      type: "lane";
      action: "mute" | "solo" | "transpose" | "clear";
      lane?: number;
      value?: number;
    };

/** A score can ask the page for a duration, a synth render, or the language helpers.
 * A Worker has no network. */
export type Question = { type: "ask"; sound?: Parameters<LengthOf>; sc?: string };
/** The answer to a `Question`. No value means that the code did not load. */
export type Answer = { type: "told"; value?: number | string };

interface EngineExports {
  memory: WebAssembly.Memory;
  engine_init(sampleRate: number): number;
  engine_scratch(bytes: number): number;
  engine_scratch_ptr(): number;
  engine_check_score(handle: number, cps: number): number;
  engine_await_sounds(handle: number, cps: number, begin: number, step: number): number;
  engine_forget_log(): void;
  engine_set_score(handle: number, frame: number): number;
  engine_set_cps(cps: number, frame: number): void;
  engine_cycle_frame(cycle: number): number;
  engine_play(frame: number): number;
  engine_launch_at(cycle: number): void;
  engine_stop(): void;
  engine_turn(frame: number, freeRecords: number): number;
  engine_canonical_event(): number;
  engine_position(): void;
  engine_adopt(frame: number): number;
  engine_trace_len(): number;
  engine_trace_ptr(): number;
  engine_start_file(): void;
  engine_set_end(frame: number): void;
  engine_install_scales(len: number): number;
  engine_scales_loaded(): number;
  engine_set_sample_variants(nameLen: number, count: number): void;
  engine_register_sample(
    nameLen: number,
    variant: number,
    id: number,
    durationSecs: number,
    previewBegin: number,
  ): void;
  engine_register_stretched_sample(
    nameLen: number,
    variant: number,
    ratio: number,
    begin: number,
    end: number,
    id: number,
    durationSecs: number,
  ): void;
  engine_set_stretched_state(
    nameLen: number,
    variant: number,
    ratio: number,
    begin: number,
    end: number,
    state: number,
  ): void;
  engine_begin_font(): void;
  engine_push_font_zone(
    id: number,
    keyLo: number,
    keyHi: number,
    baseDetune: number,
    durationSecs: number,
    loopStart: number,
    loopEnd: number,
    hasLoop: number,
  ): void;
  engine_commit_font(nameLen: number, variant: number): void;
  engine_set_sample_state(nameLen: number, variant: number, state: number): void;
  engine_clear_samples(): void;
  engine_take_sample_requests(): number;
  engine_set_slider(nameLen: number, value: number, frame: number): bigint;
  engine_midi(namesLen: number, move: number, frame: number): void;
  engine_slider_bindings(): number;
  engine_set_lane_mute(lane: number, muted: number): void;
  engine_set_lane_solo(lane: number): void;
  engine_set_lane_transpose(lane: number, semitones: number): void;
  engine_clear_lane_controls(): void;
  engine_audition(
    soundLen: number,
    notesLen: number,
    variant: number,
    stepMs: number,
    durationMs: number,
    gain: number,
    choke: number,
    frame: number,
  ): number;
  engine_audition_stop(frame: number): number;
}

// Captured at module load before lockdown removes globals.
const scope = globalThis;
/** Sends a message to the page of the Worker. */
export const post: typeof postMessage = postMessage.bind(scope);
const makeFunction = scope.Function;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export let engine: EngineExports;
export let scoreHost: ScoreHost;
let errPtr = 0;
let errLenPtr = 0;
export let recPtr = 0;
export let recBytes = 0;
let ctrlPtr = 0;
let posPtr = 0;
let engMemBuf: ArrayBuffer | null = null;
export let engBytes!: Uint8Array;
export let engCtrlView!: Uint32Array;
export let engPosView!: Uint32Array;
let transpilerModule: WebAssembly.Module;
let transpilerInstance: Transpiler | undefined;
let policy = false;

export function ensureEngineViews(): void {
  const buf = engine.memory.buffer;
  if (engMemBuf === buf) return;
  engMemBuf = buf;
  engBytes = new Uint8Array(buf);
  engCtrlView = new Uint32Array(buf, ctrlPtr, CONTROL_WORDS);
  engPosView = new Uint32Array(buf, posPtr, POSITION_WORDS);
}
async function policyHolds(): Promise<boolean> {
  try {
    await import(PROBE);
    return false;
  } catch {
    return true;
  }
}

export const secured = (async () => {
  policy = await policyHolds();
  try {
    lockdown(scope, ALLOWED_GLOBALS);
  } catch {
    // `requireLockdown` refuses every score.
  }
})();

export function refusal(): string | null {
  if (!policy) return NO_POLICY;
  try {
    requireLockdown(scope);
    return null;
  } catch (error) {
    return errText(error);
  }
}

export function bytesAt(address: number, length: number): Uint8Array {
  ensureEngineViews();
  return engBytes.subarray(address, address + length);
}

export function writeScratchStr(text: string): number {
  const bytes = encoder.encode(text);
  bytesAt(engine.engine_scratch(bytes.length), bytes.length).set(bytes);
  return bytes.length;
}

export function parseJsonBytes<T>(len: number, ptr = 0): T | null {
  if (len <= 2) return null;
  try {
    return JSON.parse(decoder.decode(bytesAt(ptr || engine.engine_scratch_ptr(), len))) as T;
  } catch {
    return null;
  }
}

export function engineError(): string {
  const length = new Uint32Array(engine.memory.buffer, errLenPtr, 1)[0];
  return decoder.decode(bytesAt(errPtr, length));
}

export const errorOf = (code: number): string | null => (code >= 0 ? null : engineError());

export const makePlayer = (eng: EngineExports): Player => ({
  setCps: (cps, frame) => eng.engine_set_cps(cps, frame),
  setScore: (handle, frame) => errorOf(eng.engine_set_score(handle, frame)),
});

export const ensureTranspiler = (): Transpiler =>
  (transpilerInstance ??= createTranspiler(transpilerModule));

let asked: Promise<unknown> = Promise.resolve();
let onAnswer: ((value: Answer["value"]) => void) | undefined;

/** Asks the page, which answers one question at a time. */
function ask(sound?: Question["sound"], sc?: string): Promise<Answer["value"]> {
  const answer = asked.then(
    () =>
      new Promise<Answer["value"]>((resolve) => {
        onAnswer = resolve;
        post({ type: "ask", sound, sc } satisfies Question);
      }),
  );
  asked = answer;
  return answer;
}

/** Gives the score what it asked for. */
export const told = ({ value }: Answer): void => onAnswer?.(value);

const lengthOf = ((...sound) => ask(sound)) as LengthOf;

const loadLanguages: LoadLanguages = async () => {
  const code = await ask();
  if (code === undefined) {
    throw new Error("The score language did not load. Check the connection and try again.");
  }
  return makeFunction(`${code}return languages`)().openLanguages;
};

/** Opens the score host with its engine, and finds the fields that the engine shares. */
export async function openEngine(
  { e, t }: { e: WebAssembly.Module; t: WebAssembly.Module },
  sampleRate: number,
): Promise<void> {
  transpilerModule = t;
  scoreHost = await openScoreHost(e, ensureTranspiler, lengthOf, loadLanguages, (source) =>
    ask(undefined, source),
  );
  engine = scoreHost.binding.exports as unknown as EngineExports;
  const address = engine.engine_init(sampleRate);
  if (address === 0) {
    throw new Error("the engine refused the sample rate");
  }
  const fields = new Uint32Array(engine.memory.buffer, address, 10);
  errPtr = fields[2];
  errLenPtr = address + 12;
  recPtr = fields[4];
  recBytes = fields[5];
  ctrlPtr = fields[7];
  posPtr = fields[9];
}

export const turnTraces = () =>
  parseJsonBytes<TraceEvent[]>(engine.engine_trace_len(), engine.engine_trace_ptr());

export const takeSampleReqs = () =>
  parseJsonBytes<SampleRequest[]>(engine.engine_take_sample_requests());

export function fail(id: number, error: string, position?: Position, prebake?: number): void {
  post({ type: "failed", id, error, position, prebake });
}

/** Tells the engine of sounds and lanes. */
export function tell(message: EngineNews): void {
  switch (message.type) {
    case "vb":
      for (const [name, count] of message.e) {
        engine.engine_set_sample_variants(writeScratchStr(name), count);
      }
      break;
    case "sr": {
      const m = message.m;
      engine.engine_register_sample(
        writeScratchStr(m.sound),
        m.variant,
        m.id,
        m.ds,
        m.previewBegin,
      );
      break;
    }
    case "xs": {
      const m = message.m;
      engine.engine_register_stretched_sample(
        writeScratchStr(m.sound),
        m.variant,
        m.ratio,
        m.begin,
        m.end,
        m.id,
        m.ds,
      );
      break;
    }
    case "xs2":
      engine.engine_set_stretched_state(
        writeScratchStr(message.sound),
        message.variant,
        message.ratio,
        message.begin,
        message.end,
        message.state === "loading" ? 1 : message.state === "failed" ? 3 : 0,
      );
      break;
    case "fr": {
      const f = message.m;
      engine.engine_begin_font();
      for (const z of f.zones) {
        engine.engine_push_font_zone(z.id, z.lo, z.hi, z.bd, z.ds, z.ls, z.le, z.hl ? 1 : 0);
      }
      engine.engine_commit_font(writeScratchStr(f.sound), f.variant);
      break;
    }
    case "ss":
      engine.engine_set_sample_state(
        writeScratchStr(message.sound),
        message.variant,
        message.state === "loading" ? 1 : message.state === "failed" ? 3 : 0,
      );
      break;
    case "cs":
      engine.engine_clear_samples();
      break;
    case "lane": {
      const { action, lane, value } = message;
      if (action === "mute" && lane !== undefined) engine.engine_set_lane_mute(lane, value ? 1 : 0);
      else if (action === "solo") engine.engine_set_lane_solo(lane ?? -1);
      else if (action === "transpose" && lane !== undefined) {
        engine.engine_set_lane_transpose(lane, Math.trunc(value ?? 0));
      } else if (action === "clear") engine.engine_clear_lane_controls();
      break;
    }
  }
}
