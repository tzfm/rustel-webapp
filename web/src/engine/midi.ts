// Reads a MIDI file with the importer of native rustel. The frame loads this file and its module
// on the first import.

import type { MidiScore } from "../protocol.ts";

interface MidiExports {
  memory: WebAssembly.Memory;
  midi_file: (bytes: number) => number;
  midi_import: () => number;
  midi_reply: () => number;
}

/** Reads the MIDI file in `bytes`, or throws the reason of the importer. */
export function importMidi(module: WebAssembly.Module, bytes: ArrayBuffer): MidiScore {
  const midi = new WebAssembly.Instance(module).exports as unknown as MidiExports;
  // A call can grow the memory, so each view is new.
  const file = midi.midi_file(bytes.byteLength);
  new Uint8Array(midi.memory.buffer, file).set(new Uint8Array(bytes));
  const length = midi.midi_import();
  const reply = new TextDecoder().decode(
    new Uint8Array(midi.memory.buffer, midi.midi_reply(), Math.abs(length)),
  );
  if (length < 0) throw new Error(reply);
  const end = reply.indexOf("\n\n");
  const [counts, ...warnings] = reply.slice(0, end).split("\n");
  const [bars, notes] = counts.split(" ").map(Number);
  return { source: reply.slice(end + 2), bars, notes, warnings };
}
