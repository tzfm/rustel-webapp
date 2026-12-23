export const PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

const MIDI_NOTE_NAMES: readonly string[] = Array.from(
  { length: 128 },
  (_, m) => `${PITCH_NAMES[m % 12]}${Math.floor(m / 12) - 1}`,
);

export function midiNoteName(n: number): string {
  const rn = Math.round(n);
  if (rn >= 0 && rn < 128) return MIDI_NOTE_NAMES[rn];
  return `${PITCH_NAMES[((rn % 12) + 12) % 12]}${Math.floor(n / 12) - 1}`;
}
