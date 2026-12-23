// What the engine gives the page for an event that plays on a MIDI port.

import type { MidiTrace } from "../../src/protocol.ts";

/** A note of 99 ms at 48 kHz. */
export function noteOut(port: string, note = 60, status = 0x90): MidiTrace {
  return {
    p: port,
    b: [
      [0, status, note, 102],
      [4752, status - 16, note, 0],
    ],
  };
}
