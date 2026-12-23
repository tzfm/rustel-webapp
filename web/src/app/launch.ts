// Launch timing: an update of the score that plays waits for the next beat or
// cycle, and the header counts the cycles to it.

import type { Telemetry } from "../protocol.ts";
import type { SceneItem, UserPrefs } from "./share.ts";

/** The settings, in cycles from line to line. */
export const LAUNCH_UNITS: readonly [UserPrefs["launch"], string][] = [
  [0, "off"],
  [0.25, "beat"],
  [1, "cycle"],
  [2, "2 cycles"],
  [4, "4 cycles"],
  [8, "8 cycles"],
];

/** The engine gets an update this long before its line, to have the score ready on it. */
const LEAD_SECS = 0.3;
const TICK_MS = 50;

/** The line on which an update plays. */
export interface Line {
  cycle: number;
  /** Settles on the line. */
  reached: Promise<void>;
}

type Scene = Pick<SceneItem, "name">;

export interface LaunchHost {
  getPrefs(): Pick<UserPrefs, "launch">;
  getCps(): number;
  getTelemetry(): Pick<Telemetry, "playing" | "cycle"> | null;
  /** The scene in the editor. */
  activeScene(): Scene;
  /** Counts the evaluations and the stops. */
  evaluations(): number;
}

interface Held {
  scene: Scene;
  text: string;
  unit: number;
  line: number;
  /** The cycle of the last look at the clock. */
  cycle: number;
  /** The evaluation that it follows. Another one, or a stop, takes its place. */
  after: number;
  send(text: string, line: Line): unknown;
  /** False when its scene is gone. */
  stays(): boolean;
}

export class Launch {
  private readonly host: LaunchHost;
  private readonly chip = document.createElement("span");
  private readonly name = document.createElement("span");
  private readonly count = document.createElement("span");
  private held: Held | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(host: LaunchHost) {
    this.host = host;
    this.chip.className = "launch-chip";
    this.chip.title = "Cycles until the update plays";
    this.chip.setAttribute("role", "timer");
    this.chip.hidden = true;
    this.name.className = "launch-name";
    this.chip.append(this.name, this.count);
    document.getElementById("problem-badge")?.before(this.chip);
  }

  /** Sends an update of a scene just before the next line, in place of one that waits. The
   * update goes out now when the setting is off or no clock runs. */
  hold<T>(
    scene: Scene,
    text: string,
    send: (text: string, line?: Line) => T,
    stays: () => boolean,
  ): T | undefined {
    // One that is due still makes its line.
    this.tick();
    this.clear();
    const unit = this.host.getPrefs().launch;
    const cycle = this.cycle();
    if (cycle === null || !LAUNCH_UNITS.some(([cycles]) => cycles > 0 && cycles === unit)) {
      return send(text);
    }
    const line = this.lineAfter(cycle, unit);
    const after = this.host.evaluations();
    this.held = { scene, text, unit, line, cycle, after, send, stays };
    this.name.textContent = `» ${scene.name}`;
    this.chip.hidden = false;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
    return undefined;
  }

  /** Tells that a rail moved numbers of the score in the editor. The update that waits takes them
   * too, through `move`, and it stays when the rail now evaluates the score that plays. */
  onMove(move: (text: string) => string, evaluates: boolean): void {
    const { held } = this;
    if (held === null || !this.waits(held)) return;
    if (evaluates) held.after += 1;
    if (held.scene === this.host.activeScene()) held.text = move(held.text);
  }

  private waits({ after, stays }: Held): boolean {
    return after === this.host.evaluations() && stays();
  }

  private cycle(): number | null {
    const clock = this.host.getTelemetry();
    return clock?.playing ? (clock.cycle ?? null) : null;
  }

  /** The first line that leaves the engine its time. */
  private lineAfter(cycle: number, unit: number): number {
    return (Math.floor((cycle + LEAD_SECS * this.host.getCps()) / unit) + 1) * unit;
  }

  private clear(): void {
    clearInterval(this.timer);
    this.held = null;
    this.chip.hidden = true;
  }

  private tick(): void {
    const { held } = this;
    const cycle = this.cycle();
    if (held === null || cycle === null || !this.waits(held)) {
      this.clear();
      return;
    }
    // A restart sets the clock back, and with it the line.
    if (cycle < held.cycle) held.line = this.lineAfter(cycle, held.unit);
    held.cycle = cycle;
    const left = held.line - cycle;
    const secs = left / this.host.getCps();
    this.count.textContent = `in ${left.toFixed(1)}`;
    if (secs > LEAD_SECS) return;
    clearInterval(this.timer);
    this.held = null;
    const reached = new Promise<void>((done) => {
      setTimeout(done, secs * 1000);
    });
    void reached.then(() => {
      if (this.held === null) this.chip.hidden = true;
    });
    held.send(held.text, { cycle: held.line, reached });
  }
}
