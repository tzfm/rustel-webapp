// Reads a MIDI file with the importer of the engine module. An instance of its own does the work,
// so the score that plays keeps its engine. The frame loads this file on the first import.

import type { MidiScore } from "../protocol.ts";

interface MidiExports {
  memory: WebAssembly.Memory;
  engine_init: (sampleRate: number) => number;
  engine_scratch: (bytes: number) => number;
  engine_scratch_ptr: () => number;
  engine_import_midi: (bytes: number) => number;
}

/** Reads the MIDI file in `bytes`, or throws the reason of the importer. */
export function importMidi(module: WebAssembly.Module, bytes: ArrayBuffer): MidiScore {
  const engine = new WebAssembly.Instance(module, { binding: { host_call: () => 0 } })
    .exports as unknown as MidiExports;
  // The rate has no effect: nothing plays.
  const layout = engine.engine_init(48_000);
  // A call can grow the memory, so each view is new.
  const view = (at: number, length: number) => new Uint8Array(engine.memory.buffer, at, length);
  const text = (at: number, length: number) => new TextDecoder().decode(view(at, length));
  view(engine.engine_scratch(bytes.byteLength), bytes.byteLength).set(new Uint8Array(bytes));
  const length = engine.engine_import_midi(bytes.byteLength);
  if (length < 0) {
    const [, , error, errorLength] = new Uint32Array(engine.memory.buffer, layout, 4);
    throw new Error(text(error, errorLength));
  }
  return JSON.parse(text(engine.engine_scratch_ptr(), length)) as MidiScore;
}
