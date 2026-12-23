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
  /** How many seconds a message for a port waits past its time. A negative number sends it early. */
  offset(port: string): number;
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

  /** The frame of the audio clock at a time of the page. */
  private frameAt({ frame, sampleRate, ms: then }: Clock & { ms: number }, ms: number): number {
    return frame + ((ms - then) * sampleRate) / 1000;
  }

  /** The frame at which the port of an event plays it. */
  private portFrame({ f, m }: TraceEvent, sampleRate: number): number {
    return f + this.host.offset(m?.p ?? "") * sampleRate;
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

  /** How many seconds the last note that went out waits at its port. */
  inPort(ms = performance.now()): number {
    if (this.clock === null) return 0;
    const { sampleRate } = this.clock;
    const now = this.frameAt(this.clock, ms);
    const last = Math.max(now, ...this.sent.map((event) => this.portFrame(event, sampleRate)));
    return (last - now) / sampleRate;
  }

  /** Hands out what is due. A hidden page sends all its MIDI, as it can miss the time of a note. */
  flush(ms = performance.now()): void {
    if (this.clock === null) return;
    const { sampleRate } = this.clock;
    const now = this.frameAt(this.clock, ms);
    const until = this.host.hidden() ? Number.POSITIVE_INFINITY : now + MIDI_LEAD * sampleRate;
    const waits = (event: TraceEvent) => this.portFrame(event, sampleRate) > until;
    const midi = this.midi.filter((event) => !waits(event));
    if (midi.length > 0) {
      this.midi = this.midi.filter(waits);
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
