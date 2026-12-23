// The engine tells the page of a note up to two seconds before it sounds. MIDI, the light of a lane
// and the line of `.log()` wait here for the note. So an update or a stop takes back the ones of
// notes that did not sound yet.

import type { MidiTrace, Telemetry, TraceEvent } from "../protocol.ts";

/** MIDI goes to its port this many seconds early, so a short stall of the page delays no note. */
const MIDI_LEAD = 0.15;
/** The copies of a note in two versions of a score start this close together, in seconds. */
const SAME_START = 0.002;
/** How long a note that went out is known, in seconds. */
const SENT_SECS = 1;

/** What an event sends to MIDI. A note counts by its number, whatever its velocity and its length. */
function sends({ p, b }: MidiTrace): string {
  const note = b.find(([, status]) => (status & 0xf0) === 0x90);
  return [p, ...(note?.slice(1, 3) ?? b)].join();
}

export interface DueHost {
  /** A hidden page sleeps, for up to a minute at a time. */
  hidden(): boolean;
  /** How many seconds the offsets of the ports move a message, to the front and to the back. */
  offsets(): [early: number, late: number];
  /** Sends the MIDI messages of events. `frame` is the time of now on the audio clock. */
  onMidi(events: readonly TraceEvent[], frame: number, sampleRate: number): void;
  /** An event with a log line or a lane starts. */
  onStart(event: TraceEvent): void;
}

type Clock = Pick<Telemetry, "frame" | "sampleRate">;

export class DueEvents {
  private readonly host: DueHost;
  private midi: TraceEvent[] = [];
  private starts: TraceEvent[] = [];
  private sent: TraceEvent[] = [];
  private clock: (Clock & { ms: number }) | null = null;

  constructor(host: DueHost) {
    this.host = host;
  }

  /** Takes the time of the audio clock, and hands out what is due. */
  sync({ frame, sampleRate }: Clock, ms = performance.now()): void {
    // The clock of a new engine starts at zero.
    if (this.clock !== null && frame < this.clock.frame) this.clear();
    this.clock = { frame, sampleRate, ms };
    this.flush(ms);
  }

  push(events: readonly TraceEvent[], ms = performance.now()): void {
    for (const event of events) {
      if (event.m !== undefined) this.midi.push(event);
      if (event.log === undefined && event.ln === undefined) continue;
      // A line without a note tells about now.
      if (event.d === 0) this.host.onStart(event);
      else this.starts.push(event);
    }
    this.flush(ms);
  }

  /** A new version of the score plays from a frame on. */
  replace(generation: number, from: number): void {
    const stays = (event: TraceEvent) => event.g >= generation || event.f < from;
    this.midi = this.midi.filter(stays);
    this.starts = this.starts.filter(stays);
  }

  clear(): void {
    this.midi = [];
    this.starts = [];
    this.sent = [];
  }

  /** How many seconds a message that went to its port can wait there. */
  inPort(): number {
    const [early, late] = this.host.offsets();
    return MIDI_LEAD + early + late;
  }

  /** Hands out what is due. A hidden page sends all its MIDI, as it can miss the time of a note. */
  flush(ms = performance.now()): void {
    if (this.clock === null) return;
    const { sampleRate } = this.clock;
    const now = this.clock.frame + ((ms - this.clock.ms) * sampleRate) / 1000;
    const lead = this.host.hidden() ? Number.POSITIVE_INFINITY : MIDI_LEAD + this.host.offsets()[0];
    const until = now + lead * sampleRate;
    const midi = this.midi.filter((event) => event.f <= until);
    if (midi.length > 0) {
      this.midi = this.midi.filter((event) => event.f > until);
      this.sent = this.sent.filter((event) => event.f > now - SENT_SECS * sampleRate);
      const fresh = midi.filter((event) => !this.wentOut(event, SAME_START * sampleRate));
      this.sent.push(...fresh);
      this.host.onMidi(fresh, now, sampleRate);
    }
    const starts = this.starts.filter((event) => event.f <= now);
    if (starts.length === 0) return;
    this.starts = this.starts.filter((event) => event.f > now);
    for (const event of starts) this.host.onStart(event);
  }

  /** The last version of the score sent this event before the update. */
  private wentOut({ f, g, m }: TraceEvent, near: number): boolean {
    return this.sent.some(
      (old) => old.g < g && Math.abs(old.f - f) < near && m && old.m && sends(old.m) === sends(m),
    );
  }
}
