// SharedArrayBuffer lock-free bridge between Worker, AudioWorklet, and Frame.
//
// Cache-line layout (16 words = 64 bytes per writer line):
//   words   0..15   Worker      control sequence, 8 control words, ring tail
//   words  16..31   Frame       stop word, producer word
//   words  32..47   Worklet     ring head, quantum count
//   words  48..63   Worklet     telemetry sequence, 10 telemetry words
//   words  64..79   Worker      position sequence, turn count, 13 position words
//   words  80..111  Worklet     orbit peaks seqlock (16 f32 bits), sample/reverb bytes
//   words 112..143  Frame       mixer seqlock (master + 16 orbit gains + 2 visual mask words)
//   words 144..159  Worklet     live-control ring head
//   words 160..175  Frame       live-control ring tail
//   words 176..303  Frame       live-control ring (32 slots x 4 i32 words)
//   words 304..319  Worklet     audio tap write frame counter
//   bytes 1280..17663 Worklet   audio tap stereo f32 ring (2048 stereo frames)
//   bytes 17664..     Worker    event ring (512 records of recordBytes)

const Atom = Atomics;

export const QUANTUM = 128;
export const RING_SLOTS = 512;
export const MAX_ORBITS = 16;

export const CONTROL_SEQ = 0;
export const CONTROL = 1;
export const CONTROL_WORDS = 8;
export const RING_TAIL = 9;
export const STOP = 16;
export const PRODUCER = 17;
const BUSY = 0x4000_0000;
const HAND_SPINS = 1_000_000;
export const RING_HEAD = 32;
export const QUANTA = 33;
export const TELEMETRY_SEQ = 48;
export const TELEMETRY = 49;
export const TELEMETRY_WORDS = 10;
export const POSITION_SEQ = 64;
export const TURNS = 65;
export const POSITION = 66;
export const POSITION_WORDS = 13;

export const P_GENERATION = 0;
export const P_COVERED = 2;
export const P_SECOND = 4;
export const P_CYCLE = 6;
export const P_CPS = 8;
export const P_PLAYING = 10;

export const T_QUANTA = 0;
export const T_ACCEPTED = 1;
export const T_STALE = 2;
export const T_REFUSED = 3;
export const T_LATE = 4;
export const T_RING_REFUSED = 5;
export const T_ROLE_CONFLICTS = 6;
export const T_FLUSHED = 7;
export const T_GENERATION = 8;
export const T_PEAK = 9;

// Orbit peaks, stereo master peaks, momentary LUFS, audition peak, limiter GR, DSP load, and resident memory telemetry (Worklet -> Frame).
export const ORBIT_PEAKS_SEQ = 80;
export const ORBIT_PEAKS = 81;
export const ORBIT_PEAKS_WORDS = MAX_ORBITS + 10;
export const OP_SAMPLE_BYTES = MAX_ORBITS;
export const OP_REVERB_BYTES = MAX_ORBITS + 1;
export const OP_DSP_LOAD = MAX_ORBITS + 2;
export const OP_DSP_PEAK_LOAD = MAX_ORBITS + 3;
export const OP_DSP_MEM_BYTES = MAX_ORBITS + 4;
export const OP_PEAK_L = MAX_ORBITS + 5;
export const OP_PEAK_R = MAX_ORBITS + 6;
export const OP_LUFS = MAX_ORBITS + 7;
export const OP_AUDITION_PEAK = MAX_ORBITS + 8;
export const OP_LIMIT_GR = MAX_ORBITS + 9;

export const AUDITION_GAIN_LO = 0x0000_0001;
export const AUDITION_GAIN_HI = 0xa0d1_710a;

// Mixer & visual mask controls (Frame -> Worklet).
export const MIXER_SEQ = 112;
export const MIXER = 113;
export const MIXER_WORDS = 1 + MAX_ORBITS + 5;
export const MX_MASTER = 0;
export const MX_ORBITS = 1;
export const MX_VISUAL_LO = 1 + MAX_ORBITS;
export const MX_VISUAL_HI = 2 + MAX_ORBITS;
export const MX_TAP_NEEDED = 3 + MAX_ORBITS;
export const MX_LIMIT_FLAGS = 4 + MAX_ORBITS;
export const MX_LIMIT_CEILING = 5 + MAX_ORBITS;

// Lock-free SPSC ring for live slider updates (Frame -> Worklet).
export const LIVE_CTRL_HEAD = 144;
export const LIVE_CTRL_TAIL = 160;
export const LIVE_CTRL_BASE = 176;
export const LIVE_CTRL_SLOTS = 32;
export const LIVE_CTRL_STRIDE = 4;

// Lock-free audio tap ring for Scope / Spectrum / Vectorscope visuals (Worklet -> Frame).
export const TAP_WRITE = 304;
export const SLOT_TAP_IDS = 305;
export const SLOT_TAP_MAX = 8;
export const SLOT_TAP_WRITE = 313;
export const SLOT_TAP_FRAMES = 2048;
export const SLOT_TAP_FLOATS = SLOT_TAP_MAX * SLOT_TAP_FRAMES;
export const TAP_FRAMES = 2048;
export const TAP_FLOATS = TAP_FRAMES * 2;

const HEADER_WORDS = 320;
const TAP_OFFSET_BYTES = HEADER_WORDS * 4;
const SLOT_TAP_OFFSET_BYTES = TAP_OFFSET_BYTES + TAP_FLOATS * 4;
const HEADER_BYTES = SLOT_TAP_OFFSET_BYTES + SLOT_TAP_FLOATS * 4;

export interface Bridge {
  words: Int32Array;
  tap: Float32Array;
  slotTap: Float32Array;
  ring: Uint8Array;
  recordBytes: number;
}

export function bridgeBytes(recordBytes: number): number {
  return HEADER_BYTES + RING_SLOTS * recordBytes;
}

export function openBridge(buffer: SharedArrayBuffer, recordBytes: number): Bridge {
  if (buffer.byteLength < bridgeBytes(recordBytes)) {
    throw new RangeError("the buffer is too small for the ring");
  }
  return {
    words: new Int32Array(buffer, 0, HEADER_WORDS),
    tap: new Float32Array(buffer, TAP_OFFSET_BYTES, TAP_FLOATS),
    slotTap: new Float32Array(buffer, SLOT_TAP_OFFSET_BYTES, SLOT_TAP_FLOATS),
    ring: new Uint8Array(buffer, HEADER_BYTES, RING_SLOTS * recordBytes),
    recordBytes,
  };
}

/** Initializes mixer defaults (master = 1.0, all orbits = 1.0) and clears slot tap IDs. */
export function initMixerDefaults(bridge: Bridge): Int32Array {
  const defaults = new Int32Array(MIXER_WORDS);
  defaults.fill(floatBits(1), 0, MAX_ORBITS + 1);
  defaults[MX_LIMIT_CEILING] = floatBits(-1);
  lockWrite(bridge.words, MIXER_SEQ, MIXER, defaults);
  bridge.words.fill(-1, SLOT_TAP_IDS, SLOT_TAP_IDS + SLOT_TAP_MAX);
  return defaults;
}

/**
 * The stop word is 0 in play and 1 at a stop. A stop with a tail sets 2: the renderer starts no
 * more notes, lets the sound ring out, and then sets 1.
 */
export function setStop(bridge: Bridge, stopped: boolean, tail = false): void {
  if (tail) Atom.compareExchange(bridge.words, STOP, 0, 2);
  else Atom.store(bridge.words, STOP, stopped ? 1 : 0);
}

export function controlGeneration(bridge: Bridge): number {
  return Atom.load(bridge.words, CONTROL) >>> 0;
}

export function enter(bridge: Bridge, owner: number): boolean {
  return Atom.compareExchange(bridge.words, PRODUCER, owner, owner | BUSY) === owner;
}

export function leave(bridge: Bridge, owner: number): void {
  Atom.compareExchange(bridge.words, PRODUCER, owner | BUSY, owner);
}

export function handOver(bridge: Bridge, from: number, to: number, spins = HAND_SPINS): boolean {
  for (let spin = 0; spin < spins; spin += 1) {
    if (Atom.compareExchange(bridge.words, PRODUCER, from, to) === from) return true;
  }
  Atom.store(bridge.words, PRODUCER, to);
  for (const sequence of [CONTROL_SEQ, POSITION_SEQ]) {
    if ((Atom.load(bridge.words, sequence) & 1) !== 0) {
      if (sequence === POSITION_SEQ) {
        Atom.store(bridge.words, POSITION + P_CPS, 0);
        Atom.store(bridge.words, POSITION + P_CPS + 1, 0);
      }
      Atom.add(bridge.words, sequence, 1);
    }
  }
  return false;
}

export function isStopped(bridge: Bridge): boolean {
  return Atom.load(bridge.words, STOP) !== 0;
}

export function audioFrame(bridge: Bridge): number {
  return (Atom.load(bridge.words, QUANTA) >>> 0) * QUANTUM;
}

export function ringFree(bridge: Bridge): number {
  const used = (Atom.load(bridge.words, RING_TAIL) - Atom.load(bridge.words, RING_HEAD)) | 0;
  return RING_SLOTS - used;
}

export function ringPush(bridge: Bridge, record: Uint8Array): boolean {
  if (ringFree(bridge) === 0) return false;
  const tail = Atom.load(bridge.words, RING_TAIL);
  bridge.ring.set(record, (tail & (RING_SLOTS - 1)) * bridge.recordBytes);
  Atom.store(bridge.words, RING_TAIL, (tail + 1) | 0);
  return true;
}

/** Pushes `count` contiguous records in 1-2 bulk copies with a single RING_TAIL release store. */
export function ringPushBatch(
  bridge: Bridge,
  source: Uint8Array,
  byteOffset: number,
  count: number,
): boolean {
  if (count <= 0) return true;
  if (ringFree(bridge) < count) return false;
  const tail = Atom.load(bridge.words, RING_TAIL);
  const size = bridge.recordBytes;
  const ring = bridge.ring;
  const startSlot = tail & (RING_SLOTS - 1);
  const firstCount = Math.min(count, RING_SLOTS - startSlot);
  const firstBytes = firstCount * size;
  ring.set(source.subarray(byteOffset, byteOffset + firstBytes), startSlot * size);
  const secondCount = count - firstCount;
  if (secondCount > 0) {
    ring.set(source.subarray(byteOffset + firstBytes, byteOffset + count * size), 0);
  }
  Atom.store(bridge.words, RING_TAIL, (tail + count) | 0);
  return true;
}

export function ringPending(bridge: Bridge, tail: number): number {
  return (tail - Atom.load(bridge.words, RING_HEAD)) | 0;
}

export function ringCopy(bridge: Bridge, index: number, into: Uint8Array, at: number): void {
  const head = Atom.load(bridge.words, RING_HEAD);
  const start = ((head + index) & (RING_SLOTS - 1)) * bridge.recordBytes;
  into.set(bridge.ring.subarray(start, start + bridge.recordBytes), at);
}

/** Copies `count` records from the ring head into `into` at `at` in 1-2 bulk memcpys. */
export function ringCopyBatch(bridge: Bridge, count: number, into: Uint8Array, at: number): void {
  if (count <= 0) return;
  const head = Atom.load(bridge.words, RING_HEAD);
  const size = bridge.recordBytes;
  const ring = bridge.ring;
  const startSlot = head & (RING_SLOTS - 1);
  const firstCount = Math.min(count, RING_SLOTS - startSlot);
  const firstStart = startSlot * size;
  const firstBytes = firstCount * size;
  into.set(ring.subarray(firstStart, firstStart + firstBytes), at);
  const secondCount = count - firstCount;
  if (secondCount > 0) {
    into.set(ring.subarray(0, secondCount * size), at + firstBytes);
  }
}

export function ringRelease(bridge: Bridge, count: number): void {
  const head = Atom.load(bridge.words, RING_HEAD);
  Atom.store(bridge.words, RING_HEAD, (head + count) | 0);
}

export function lockWrite(
  words: Int32Array,
  sequence: number,
  at: number,
  source: ArrayLike<number>,
): void {
  Atom.add(words, sequence, 1);
  words.set(source, at);
  Atom.add(words, sequence, 1);
}

export function lockRead(
  words: Int32Array,
  sequence: number,
  at: number,
  into: Int32Array,
): boolean {
  const before = Atom.load(words, sequence);
  if ((before & 1) !== 0) return false;
  const len = into.length;
  for (let index = 0; index < len; index += 1) {
    into[index] = Atom.load(words, at + index);
  }
  return Atom.load(words, sequence) === before;
}

export function isPlaying(bridge: Bridge): boolean {
  return Atom.load(bridge.words, POSITION + P_PLAYING) !== 0;
}

export function wordsValue(words: ArrayLike<number>, at: number): number {
  return (words[at + 1] >>> 0) * 2 ** 32 + (words[at] >>> 0);
}

export function countTurn(bridge: Bridge): void {
  Atom.add(bridge.words, TURNS, 1);
}

export function turnCount(bridge: Bridge): number {
  return Atom.load(bridge.words, TURNS) >>> 0;
}

export function writePosition(bridge: Bridge, words: ArrayLike<number>): void {
  lockWrite(bridge.words, POSITION_SEQ, POSITION, words);
}

export function readPosition(bridge: Bridge, into: Int32Array): boolean {
  return lockRead(bridge.words, POSITION_SEQ, POSITION, into);
}

const convBuf = new ArrayBuffer(8);
const convF32 = new Float32Array(convBuf);
const convI32 = new Int32Array(convBuf);
const convF64 = new Float64Array(convBuf);

export function floatBits(value: number): number {
  convF32[0] = value;
  return convI32[0];
}

export function bitsFloat(bits: number): number {
  convI32[0] = bits;
  return convF32[0];
}

export function wordsFloat64(words: ArrayLike<number>, at: number): number {
  convI32[0] = words[at] | 0;
  convI32[1] = words[at + 1] | 0;
  return convF64[0];
}

/** Frame -> Worklet: push a lock-free live slider update. */
export function liveControlPush(
  bridge: Bridge,
  bindingLo: number,
  bindingHi: number,
  value: number,
): boolean {
  const words = bridge.words;
  const tail = Atom.load(words, LIVE_CTRL_TAIL);
  const head = Atom.load(words, LIVE_CTRL_HEAD);
  if (((tail - head) | 0) >= LIVE_CTRL_SLOTS) return false;
  const base = LIVE_CTRL_BASE + (tail & (LIVE_CTRL_SLOTS - 1)) * LIVE_CTRL_STRIDE;
  convF64[0] = value;
  words[base] = bindingLo | 0;
  words[base + 1] = bindingHi | 0;
  words[base + 2] = convI32[0];
  words[base + 3] = convI32[1];
  Atom.store(words, LIVE_CTRL_TAIL, (tail + 1) | 0);
  return true;
}

/** Worklet -> Frame: write one stereo quantum (128 frames) into the lock-free audio tap. */
export function tapWriteQuantum(bridge: Bridge, interleaved: Float32Array): void {
  const write = Atom.load(bridge.words, TAP_WRITE) >>> 0;
  const startFrame = write & (TAP_FRAMES - 1);
  bridge.tap.set(interleaved, startFrame * 2);
  Atom.store(bridge.words, TAP_WRITE, (write + QUANTUM) | 0);
}

/** Frame side: read latest stereo frames into mono (and optional L/R) arrays without allocations. */
export function tapReadLatestStereo(
  bridge: Bridge,
  outMono: Float32Array,
  outL?: Float32Array,
  outR?: Float32Array,
): void {
  const frames = outMono.length;
  const write = Atom.load(bridge.words, TAP_WRITE) >>> 0;
  const start = (write - frames) & (TAP_FRAMES - 1);
  const tap = bridge.tap;
  for (let i = 0; i < frames; i += 1) {
    const idx = ((start + i) & (TAP_FRAMES - 1)) * 2;
    const l = tap[idx];
    const r = tap[idx + 1];
    if (outL) outL[i] = l;
    if (outR) outR[i] = r;
    outMono[i] = 0.5 * (l + r);
  }
}

/** Frame side: read latest `out.length` mono samples for per-slot index `slotIdx` via 1-2 bulk memcpys. */
export function slotTapReadLatest(bridge: Bridge, slotIdx: number, out: Float32Array): void {
  const frames = out.length;
  const write = Atom.load(bridge.words, SLOT_TAP_WRITE) >>> 0;
  const start = (write - frames) & (SLOT_TAP_FRAMES - 1);
  const base = slotIdx * SLOT_TAP_FRAMES;
  const src = bridge.slotTap;
  const first = Math.min(frames, SLOT_TAP_FRAMES - start);
  out.set(src.subarray(base + start, base + start + first), 0);
  if (first < frames) {
    out.set(src.subarray(base, base + (frames - first)), first);
  }
}

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
