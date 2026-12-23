// Evaluations that wait. A score waits for the sounds of its first cycles, and
// an update of the score that plays waits for the next beat or cycle too. The
// header counts the cycles to it.

import type { SoundWait, Telemetry } from "../protocol.ts";
import type { AskFrameFn } from "./ingest.ts";
import type { PlayedScore } from "./session-tape.ts";
import type { SceneItem, UserPrefs } from "./share.ts";
import type { Workstation } from "./workstation.ts";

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
/** Asks the check of a text whether two scores hold the same instructions. */
const COMPARE = 4;

/** How the engine takes an evaluation. */
export interface Turn {
  sounds?: SoundWait;
  /** The cycle of the line on which an update plays, and the cycles from line to line. */
  line?: number;
  unit?: number;
  /** Settles on the line. */
  reached?: Promise<void>;
}

type Scene = Pick<SceneItem, "id" | "name" | "lang" | "text" | "savedText">;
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
  /** The score that plays, and its text with the numbers that its sliders play now. */
  getPlaying(): PlayedScore | null;
  playingScore(): string | undefined;
  /** Ends when no evaluation is on its way. Without a text from `read`, it evaluates nothing. */
  onEvaluate(read: () => undefined): Promise<void>;
  /** Shows how an evaluation of a scene ends. */
  show(task: Promise<void>, sent: string, sceneId: number): unknown;
  /** Puts the marks, the sliders and the visuals of the last evaluation where `text` has them. */
  rebind(text: string): void;
  workstation(): Pick<Workstation, "languageOf" | "prebakes" | "refreshLabels"> | null;
  askFrame: AskFrameFn;
  onAction(action: string): void;
}

interface Held {
  scene: Scene;
  text: string;
  send: Send;
  /** Whether the score plays from its first cycle. */
  rewind: boolean;
  /** The engine still reads the score, its sounds are on their way, or they are here. */
  sounds: "asked" | "coming" | "here";
  /** The cycles from line to line, or 0 for a score that needs no line. */
  unit: number;
  line: number;
}

export class Launch {
  private readonly host: LaunchHost;
  /** Tells that a score begins or ends to wait for its sounds. */
  private readonly onWait: () => void;
  private readonly chip = document.createElement("span");
  private readonly name = document.createElement("span");
  private readonly count = document.createElement("span");
  /** The scores that wait, the newest last. The first one is next. A newer one takes its place when
   * the engine has read it, so a text that the engine refuses ends no wait. */
  private queue: Held[] = [];
  /** The last update that went out, until its line. A restart stays for half a unit more. */
  private sent: Held | null = null;
  /** The evaluation that all of them follow. Another one, or a stop, takes their place. */
  private after = 0;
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
    return this.queue[0]?.sounds === "coming";
  }

  /** Sends an update of a scene just before the next line, in place of one that waits. Its sounds
   * load before that. The same update again changes nothing. Without a line and with nothing that
   * waits, the score goes out now. A press tells whether the score begins again, and a pause in the
   * typing does not. */
  hold(scene: Scene, text: string, send: Send, rewind?: boolean): Promise<unknown> | undefined {
    if (rewind === undefined) return this.type(scene, text, send);
    // One that is due still makes its line.
    this.tick();
    const { host } = this;
    if (this.after !== host.evaluations()) this.sent = null;
    this.after = host.evaluations();
    const { launch } = host.getPrefs();
    const isUnit = LAUNCH_UNITS.some(([cycles]) => cycles > 0 && cycles === launch);
    const isUpdate = scene.id >= 0 && host.isPlaying();
    const cycle = isUnit && isUpdate ? this.cycle() : null;
    if (cycle === null && !(isUpdate && this.queue.length > 0)) {
      this.wait([]);
      return send(text);
    }
    const last = this.queue.at(-1) ?? this.sent;
    const isSame = last?.scene === scene && last.text === text && last.rewind === rewind;
    if (isSame && cycle !== null && last.unit === launch) return undefined;
    const place = cycle === null ? {} : { line: this.lineAfter(cycle, launch), unit: launch };
    const held: Held = { scene, text, send, rewind, sounds: "asked", unit: 0, line: 0, ...place };
    this.wait([...this.queue, held]);
    const task = send(text, { sounds: "load", ...place });
    task.then(
      () => {
        const at = this.queue.indexOf(held);
        if (at < 0) return;
        held.sounds = "coming";
        this.wait(this.queue.slice(at));
      },
      () => this.wait(this.queue.filter((it) => it !== held)),
    );
    return task;
  }

  /** Sends the score that plays once more, just before the next line. False when an update waits,
   * which plays soon in its place. */
  repeat(scene: Scene, send: Send): Promise<unknown> | undefined | false {
    this.tick();
    // One that is on its way to its line can come before a new setup.
    this.sent = null;
    return this.queue.length === 0 && this.hold(scene, "", send, false);
  }

  /** Sends an update after a pause in the typing. One without a new instruction, as a new line or
   * half a label, changes nothing: a `oneshot` lane does not play once more. */
  private async type(scene: Scene, text: string, send: Send): Promise<void> {
    const { host } = this;
    await host.onEvaluate(() => undefined);
    const evaluations = host.evaluations();
    const waits = this.queue.length > 0 || this.sent !== null;
    const isSilent = !waits && (await this.isSilent(scene, text));
    // Newer text gets a pause of its own.
    if (scene.text !== text || host.evaluations() !== evaluations || !host.isPlaying()) return;
    if (!isSilent) {
      void this.hold(scene, text, send, false);
      return;
    }
    scene.savedText = text;
    host.workstation()?.refreshLabels();
    // An edit can have broken a call or a note, and the next one mended it.
    host.rebind(text);
    host.show(Promise.resolve(), text, scene.id);
  }

  /** Whether a text holds the instructions of the score that plays, and no other one. */
  private async isSilent(scene: Scene, text: string): Promise<boolean> {
    const { host } = this;
    const { lang = "strudel", text: last } = host.getPlaying() ?? {};
    const workstation = host.workstation();
    const playing = host.playingScore() ?? last;
    if (playing === undefined || !workstation || workstation.prebakes.changed) return false;
    if (workstation.languageOf(scene, text) !== lang) return false;
    if (text === playing || lang !== "strudel") return text === playing;
    const both = `${playing}\0${text}`;
    const reply = await host
      .askFrame((id) => ({ type: "lint", id, text: both, lang: COMPARE }))
      .catch(() => null);
    return reply?.type === "linted" && reply.diags.length > 0;
  }

  /** Sends a score when its sounds are here, in place of one that waits. */
  keep(scene: Scene, text: string, send: Send): void {
    this.after = this.host.evaluations();
    this.wait([{ scene, text, send, rewind: false, sounds: "coming", unit: 0, line: 0 }]);
  }

  /** Tells that the sounds of the last score that waits are here. */
  arrived(): void {
    if (!this.loads) return;
    this.queue[0].sounds = "here";
    this.wait(this.queue);
  }

  /** Tells that a rail moved numbers of the score in the editor. The updates that wait take them
   * too, through `move`, and they stay when the rail now evaluates the score that plays. */
  onMove(move: (text: string) => string, evaluates: boolean): void {
    const { host, queue, sent } = this;
    if (this.after !== host.evaluations()) return;
    if (evaluates) this.after += 1;
    for (const held of sent ? [...queue, sent] : queue) {
      if (held.scene === host.activeScene()) held.text = move(held.text);
    }
  }

  /** Looks at the clock. The telemetry calls this too, as a hidden page has slow timers. */
  tick(): void {
    const { host, queue } = this;
    const [held] = queue;
    if (held === undefined) return;
    const { scene, text, unit } = held;
    const cycle = this.cycle();
    if (this.after !== host.evaluations() || (unit > 0 && cycle === null)) {
      this.wait([]);
      return;
    }
    if (!host.hasScene(scene)) {
      this.wait(queue.slice(1));
      // It was a start.
      if (!host.isPlaying()) host.onAction("transport:stop");
      return;
    }
    const cps = host.getCps();
    const turn: Turn = { sounds: "came" };
    let secs = 0;
    let isHere = held.sounds === "here";
    if (held.sounds === "coming") isHere = host.getPrefs().loadMode === "async";
    if (cycle !== null && unit > 0) {
      const next = this.lineAfter(cycle, unit);
      const isDue = cycle < held.line && held.line < next;
      // A line passes while the sounds are on their way. A restart sets the clock back.
      if (!isDue || !isHere) held.line = next;
      this.count.textContent = `in ${(held.line - cycle).toFixed(1)}`;
      if (!isDue) return;
      secs = (held.line - cycle) / cps;
      turn.line = held.line;
      turn.reached = new Promise((done) => {
        setTimeout(done, secs * 1000);
      });
    }
    if (!isHere) return;

    this.sent = held;
    void held.send(text, turn);
    // This evaluation takes the place of none that waits.
    this.after = host.evaluations();
    if (held.rewind) secs += unit / cps / 2;
    setTimeout(() => {
      if (this.sent === held) this.sent = null;
    }, secs * 1000);
    this.wait(queue.slice(1));
    if (unit === 0 || this.queue.length > 0) return;
    // The count stays in the header until the line.
    this.chip.hidden = false;
    void turn.reached?.then(() => {
      if (this.queue.length === 0) this.chip.hidden = true;
    });
  }

  /** Takes the scores that wait from now on. */
  private wait(queue: Held[]): void {
    clearInterval(this.timer);
    this.queue = queue;
    const [first] = queue;
    this.chip.hidden = !first?.unit;
    if (first) {
      this.name.textContent = `» ${first.scene.name}`;
      this.timer = setInterval(() => this.tick(), TICK_MS);
    }
    this.onWait();
    this.tick();
  }

  private cycle(): number | null {
    const clock = this.host.getTelemetry();
    return clock?.playing ? (clock.cycle ?? null) : null;
  }

  /** The first line that leaves the engine its time. */
  private lineAfter(cycle: number, unit: number): number {
    return (Math.floor((cycle + LEAD_SECS * this.host.getCps()) / unit) + 1) * unit;
  }
}
