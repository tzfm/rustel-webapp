// The voices that wait for their time. The engine sends them seconds ahead, and not
// always in order: a strummed chord has notes before its cycle.

/** The most voices the renderer takes at a time. */
export const INBOX_RECORDS = 64;
/** The seconds from the renderer's intake of a voice to its onset. */
const INTAKE_SECS = 0.024;
const SLOTS = 2048;
const MASK = SLOTS - 1;

export interface Stage {
  /** The voices it has room for. */
  room(): number;
  /** Takes in the record at word `at` of `from`. */
  add(from: Uint32Array, at: number, generation: number, frame: number): void;
  /** Adds the voices the renderer needs at `now` to the inbox at word `at` of `into`.
   *  Takes the count of its records, and gives the new one. */
  take(now: number, into: Uint32Array, at: number, count: number): number;
  /** Keeps the voices of `generation`, and the older ones before `takeover`. */
  flip(generation: number, takeover: number): void;
  clear(): void;
}

/** Copies `length` words, with no view made for the copy. */
export function copyWords(
  from: Uint32Array,
  at: number,
  into: Uint32Array,
  to: number,
  length: number,
): void {
  for (let i = 0; i < length; i += 1) into[to + i] = from[at + i];
}

export function createStage(recordWords: number, sampleRate: number): Stage {
  const intake = Math.round(sampleRate * INTAKE_SECS);
  const records = new Uint32Array(SLOTS * recordWords);
  const frames = new Float64Array(SLOTS);
  const generations = new Float64Array(SLOTS);
  // A ring of slots. From `head` to `tail` are the voices by their frames, then the free slots.
  const order = Uint16Array.from({ length: SLOTS }, (_, slot) => slot);
  let head = 0;
  let tail = 0;

  return {
    room: () => SLOTS - ((tail - head) | 0),
    add(from, at, generation, frame) {
      const slot = order[tail & MASK];
      copyWords(from, at, records, slot * recordWords, recordWords);
      frames[slot] = frame;
      generations[slot] = generation;
      let i = tail;
      for (; i !== head && frames[order[(i - 1) & MASK]] > frame; i = (i - 1) | 0) {
        order[i & MASK] = order[(i - 1) & MASK];
      }
      order[i & MASK] = slot;
      tail = (tail + 1) | 0;
    },
    take(now, into, at, count) {
      let filled = count;
      for (; filled < INBOX_RECORDS && head !== tail; filled += 1) {
        const slot = order[head & MASK];
        if (frames[slot] > now + intake) break;
        copyWords(records, slot * recordWords, into, at + filled * recordWords, recordWords);
        head = (head + 1) | 0;
      }
      return filled;
    },
    flip(generation, takeover) {
      let kept = head;
      for (let i = head; i !== tail; i = (i + 1) | 0) {
        const slot = order[i & MASK];
        if (generations[slot] !== generation && frames[slot] >= takeover) continue;
        order[i & MASK] = order[kept & MASK];
        order[kept & MASK] = slot;
        kept = (kept + 1) | 0;
      }
      tail = kept;
    },
    clear() {
      tail = head;
    },
  };
}
