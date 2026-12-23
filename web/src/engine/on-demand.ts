// The modules that the frame loads with this file on their first use: the MIDI file importer of
// native rustel, and its score formatter with the copy of a score with its prebakes.

import type { FormatEdit, FromFrame, MidiScore, ScoreCopy, ToFrame } from "../protocol.ts";

export type OnDemandRequest = Extract<ToFrame, { type: "importMidi" | "format" | "copyScore" }>;

interface OnDemandExports {
  memory: WebAssembly.Memory;
  input: (bytes: number) => number;
  run: () => number;
  copy: () => number;
  reply: () => number;
}

/** Runs a call of a module on `input`. Returns its reply, or throws the reason in it. */
function run(module: WebAssembly.Module, input: Uint8Array, call: "run" | "copy" = "run"): string {
  const tool = new WebAssembly.Instance(module).exports as unknown as OnDemandExports;
  // A call can grow the memory, so each view is new.
  const at = tool.input(input.length);
  new Uint8Array(tool.memory.buffer, at).set(input);
  const length = tool[call]();
  const reply = new TextDecoder().decode(
    new Uint8Array(tool.memory.buffer, tool.reply(), Math.abs(length)),
  );
  if (length < 0) throw new Error(reply);
  return reply;
}

function importMidi(module: WebAssembly.Module, bytes: ArrayBuffer): MidiScore {
  const reply = run(module, new Uint8Array(bytes));
  const end = reply.indexOf("\n\n");
  const [counts, ...warnings] = reply.slice(0, end).split("\n");
  const [bars, notes] = counts.split(" ").map(Number);
  return { source: reply.slice(end + 2), bars, notes, warnings };
}

function formatScore(
  module: WebAssembly.Module,
  { text, from, to, options }: Extract<ToFrame, { type: "format" }>,
): FormatEdit | undefined {
  const { indent, width, chains, lanes } = options;
  const head = [from, to, indent, width, chains, lanes].join(" ");
  const reply = run(module, new TextEncoder().encode(`${head}\n${text}`));
  if (reply === "") return undefined;
  const end = reply.indexOf("\n");
  const [start, stop] = reply.slice(0, end).split(" ").map(Number);
  return { from: start, to: stop, text: reply.slice(end + 1) };
}

/** Puts what a score uses from its prebakes in front of it. */
function copyScore(
  module: WebAssembly.Module,
  { text, prebakes }: Extract<ToFrame, { type: "copyScore" }>,
): ScoreCopy {
  const encoder = new TextEncoder();
  const [score, global] = [text, prebakes[0]].map((part) => encoder.encode(part).length);
  const input = `${score} ${global}\n${text}${prebakes.join("")}`;
  const reply = run(module, encoder.encode(input), "copy");
  const end = reply.indexOf("\n");
  const [count, ...flags] = reply.slice(0, end).split(" ").map(Number);
  const [badScore, badPrebake, dynamic] = flags.map((flag) => flag === 1);
  return { source: reply.slice(end + 1), count, badScore, badPrebake, dynamic };
}

/** Answers `request` with the module that it needs, or throws the reason of the module. */
export async function answer(
  request: OnDemandRequest,
  load: (name: string) => Promise<WebAssembly.Module>,
): Promise<FromFrame> {
  const { id } = request;
  if (request.type === "format") {
    return { type: "formatted", id, edit: formatScore(await load("format.wasm"), request) };
  }
  if (request.type === "copyScore") {
    return { type: "scoreCopy", id, ...copyScore(await load("format.wasm"), request) };
  }
  return { type: "midiScore", id, ...importMidi(await load("midi.wasm"), request.bytes) };
}
