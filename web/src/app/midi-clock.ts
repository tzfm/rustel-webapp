// Clock in: the tempo of an outside MIDI clock leads the score while it runs.

/** A clock sends 24 pulses per beat, and a cycle has four beats. */
export const PULSES_PER_CYCLE = 96;

const CLOCK = 0xf8;
const START = 0xfa;
const CONTINUE = 0xfb;
const STOP = 0xfc;

/** A clock which is silent this long leads no more. */
const SILENCE_MS = 500;
/** How long after a Start went out it still comes back over a loop. */
const ECHO_MS = 100;
const TELL_MS = 150;
const SAME_TEMPO = 0.0025;

export interface ClockInHost {
  /** The tempo to play: the one of the clock, or the one of the score after it. */
  onTempo(cps: number): void;
  /** The port sends back the clock of this page. */
  onEcho(): void;
}

export class ClockIn {
  private readonly host: ClockInHost;
  /** A clock needs no Start before it. False after a Stop, and while the clock is an echo. */
  private follows = true;
  private lastPulse = Number.NEGATIVE_INFINITY;
  private pulseMs = 0;
  private toldAt = 0;
  /** The tempo of the clock while it leads, or 0. */
  private cps = 0;
  /** The tempo that plays when no clock leads. */
  private scoreCps = 0.5;
  private heardAt = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(host: ClockInHost) {
    this.host = host;
  }

  /** Takes the tempo of a new score. It plays when no clock leads. */
  setScoreTempo(cps: number): void {
    this.scoreCps = cps;
    if (this.cps > 0) this.tell();
  }

  /** Takes a clock message. `ownStart` is when the last Start of this page went out. */
  hear(status: number, at: number, ownStart: number): void {
    if (status === CLOCK) {
      if (this.follows) this.pulse(at);
    } else if (status === START || status === CONTINUE) {
      this.lastPulse = Number.NEGATIVE_INFINITY;
      this.follows = at < ownStart || at > ownStart + ECHO_MS;
      if (this.follows) return;
      this.release();
      this.host.onEcho();
    } else if (status === STOP) {
      this.follows = false;
      this.release();
    }
  }

  /** Forgets the port. */
  reset(): void {
    this.follows = true;
    this.release();
  }

  private pulse(at: number): void {
    const gap = at - this.lastPulse;
    this.lastPulse = at;
    this.heardAt = performance.now();
    if (gap <= 2 || gap >= 250) return;
    this.pulseMs = this.pulseMs > 0 ? this.pulseMs * 0.85 + gap * 0.15 : gap;
    const cps = 1000 / (this.pulseMs * PULSES_PER_CYCLE);
    if (cps < 0.05 || cps > 8 || at - this.toldAt < TELL_MS) return;
    if (this.cps > 0 && Math.abs(cps / this.cps - 1) <= SAME_TEMPO) return;
    this.cps = cps;
    this.toldAt = at;
    this.timer ??= setInterval(() => {
      if (performance.now() - this.heardAt > SILENCE_MS) this.release();
    }, SILENCE_MS / 2);
    this.tell();
  }

  private tell(): void {
    this.host.onTempo(Math.round(this.cps * 1000) / 1000);
  }

  /** The tempo of the score plays again. */
  private release(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.lastPulse = Number.NEGATIVE_INFINITY;
    this.pulseMs = this.toldAt = 0;
    if (this.cps === 0) return;
    this.cps = 0;
    this.host.onTempo(this.scoreCps);
  }
}
