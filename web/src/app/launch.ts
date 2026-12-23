// Evaluations that wait. A score waits for the sounds of its first cycles, and
// an update of the score that plays waits for the next beat or cycle too. The
// header counts the cycles to it.

import type { SoundWait, Telemetry } from "../protocol.ts";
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

/** How the engine takes an evaluation. */
export interface Turn {
  sounds?: SoundWait;
  /** The cycle of the line on which an update plays. */
  line?: number;
  /** Settles on the line. */
  reached?: Promise<void>;
}

type Scene = Pick<SceneItem, "id" | "name">;
type Send = (text: string, turn?: Turn) => Promise<unknown>;

export interface LaunchHost {
  getPrefs(): Pick<UserPrefs, "launch" | "loadMode">;
  getCps(): number;
  getTelemetry(): Pick<Telemetry, "playing" | "cycle"> | null;
  isPlaying(): boolean;
  /** The scene in the editor. */
  activeScene(): Scene;
  hasScene(scene: Scene): boolean;
  /** Counts the evaluations and the stops. */
  evaluations(): number;
  onAction(action: string): void;
}

interface Held {
  scene: Scene;
  text: string;
  send: Send;
  /** The evaluation that it follows. Another one, or a stop, takes its place. */
  after: number;
  /** The engine still reads the score, its sounds are on their way, or they are here. */
  sounds: "asked" | "coming" | "here";
  /** The cycles from line to line, or 0 for a score that needs no line. */
  unit: number;
  line: number;
  /** The cycle of the last look at the clock. */
  cycle: number;
}

export class Launch {
  private readonly host: LaunchHost;
  /** Tells that a score begins or ends to wait for its sounds. */
  private readonly onWait: () => void;
  private readonly chip = document.createElement("span");
  private readonly name = document.createElement("span");
  private readonly count = document.createElement("span");
  private held: Held | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(host: LaunchHost, onWait: () => void) {
    this.host = host;
    this.onWait = onWait;
    this.chip.className = "launch-chip";
    this.chip.title = "Cycles until the update plays";
    this.chip.setAttribute("role", "timer");
    this.chip.hidden = true;
    this.name.className = "launch-name";
    this.chip.append(this.name, this.count);
    document.getElementById("problem-badge")?.before(this.chip);
  }

  /** Whether a score waits for its sounds. */
  get loads(): boolean {
    return this.held?.sounds === "coming";
  }

  /** Sends an update of a scene just before the next line, in place of one that waits, and loads
   * its sounds before that. It goes out now when the setting is off or no clock runs. */
  hold(scene: Scene, text: string, send: Send): Promise<unknown> | undefined {
    // One that is due still makes its line.
    this.tick();
    const { launch: unit, loadMode } = this.host.getPrefs();
    const cycle = this.cycle();
    const isUnit = LAUNCH_UNITS.some(([cycles]) => cycles > 0 && cycles === unit);
    if (!isUnit || cycle === null || scene.id < 0 || !this.host.isPlaying()) {
      this.clear();
      return send(text);
    }
    const line = this.lineAfter(cycle, unit);
    const sounds = loadMode === "async" ? "here" : "asked";
    const held = this.wait({ scene, text, send, sounds, unit, line, cycle });
    if (sounds === "here") return undefined;
    const task = send(text, { sounds: "load" });
    task.then(
      () => {
        held.sounds = "coming";
        this.onWait();
      },
      () => {
        if (this.held === held) this.clear();
      },
    );
    return task;
  }

  /** Sends a score when its sounds are here, in place of one that waits. */
  keep(scene: Scene, text: string, send: Send): void {
    this.wait({ scene, text, send, sounds: "coming", unit: 0, line: 0, cycle: 0 });
  }

  /** Tells that the sounds of the last score that waits are here. */
  arrived(): void {
    if (this.held?.sounds !== "coming") return;
    this.held.sounds = "here";
    this.onWait();
    this.tick();
  }

  /** Tells that a rail moved numbers of the score in the editor. The update that waits takes them
   * too, through `move`, and it stays when the rail now evaluates the score that plays. */
  onMove(move: (text: string) => string, evaluates: boolean): void {
    const { held, host } = this;
    if (held?.after !== host.evaluations()) return;
    if (evaluates) held.after += 1;
    if (held.scene === host.activeScene()) held.text = move(held.text);
  }

  private wait(score: Omit<Held, "after">): Held {
    this.clear();
    const held = { ...score, after: this.host.evaluations() };
    this.held = held;
    this.name.textContent = `» ${held.scene.name}`;
    this.chip.hidden = held.unit === 0;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.onWait();
    this.tick();
    return held;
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
    this.chip.hidden = true;
    if (this.held === null) return;
    this.held = null;
    this.onWait();
  }

  private tick(): void {
    const { held, host } = this;
    if (held === null) return;
    if (held.after !== host.evaluations()) {
      this.clear();
      return;
    }
    if (!host.hasScene(held.scene)) {
      this.clear();
      // It was a start.
      if (!host.isPlaying()) host.onAction("transport:stop");
      return;
    }
    const isHere = held.sounds === "here" || host.getPrefs().loadMode === "async";
    if (held.unit === 0) {
      if (!isHere) return;
      this.clear();
      void held.send(held.text, { sounds: "came" });
      return;
    }
    const cycle = this.cycle();
    if (cycle === null) {
      this.clear();
      return;
    }
    // A restart sets the clock back, and with it the line.
    if (cycle < held.cycle) held.line = this.lineAfter(cycle, held.unit);
    held.cycle = cycle;
    const secs = (held.line - cycle) / host.getCps();
    const isDue = secs <= LEAD_SECS;
    // A line passes while the sounds are on their way.
    if (isDue && !isHere) held.line = this.lineAfter(cycle, held.unit);
    this.count.textContent = `in ${(held.line - cycle).toFixed(1)}`;
    if (!isDue || !isHere) return;
    clearInterval(this.timer);
    this.held = null;
    const reached = new Promise<void>((done) => {
      setTimeout(done, secs * 1000);
    });
    void reached.then(() => {
      if (this.held === null) this.chip.hidden = true;
    });
    void held.send(held.text, { sounds: "came", line: held.line, reached });
  }
}
