// Lazy-loaded Live Performance Session Tape Recorder & Replay Timeline (0 first-load bytes).
// Mirrors Rustel Studio's session tape recording (`app/recording.rs`) and replay timeline
// (`replay.rs`): captures timestamped code evaluations, slider drags, mixer changes,
// lane solo/mute toggles, and stops, replays them live through the Wasm engine with a
// scrubbable timeline bar above the editor, and imports and exports session files.
// Zero inline styles: strict `style-src 'self'` CSP compliant.

import { focusBack, listKey } from "./panel-keys.ts";
import { formatRecDuration } from "./recorder.ts";
import { isWrappedLanguage, type ScoreLanguage } from "./score-language.ts";
import { readSession } from "./session-file.ts";

/** A score as an update read it: the name of its scene, its text and its language. */
export interface PlayedScore {
  name: string;
  text: string;
  lang?: ScoreLanguage;
}

export type PerfCue =
  | {
      tMs: number;
      kind: "eval";
      scene: string;
      text: string;
      /** Left out for Strudel. */
      lang?: ScoreLanguage;
      rewind?: boolean;
    }
  | { tMs: number; kind: "slider"; sliderId: string; value: number }
  | {
      tMs: number;
      kind: "mixer";
      master: number;
      orbits: number[];
      muted: boolean[];
      solo: number;
    }
  | {
      tMs: number;
      kind: "lane";
      action: "mute" | "solo" | "clear";
      lane?: number;
      value?: number;
    }
  | { tMs: number; kind: "stop" };

export interface PerformanceTape {
  id: number;
  name: string;
  createdAt: number;
  durationMs: number;
  cues: PerfCue[];
  wavSound?: string;
  wavVariant?: number;
}

const TAPES_STORAGE_KEY = "rustel.tapes.v1";
const MAX_STORED_TAPES = 6;
const MAX_STORED_BYTES = 240_000;
const MAX_CUES_PER_TAPE = 4000;

export function loadStoredTapes(): PerformanceTape[] {
  try {
    const raw = localStorage.getItem(TAPES_STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    const out: PerformanceTape[] = [];
    for (const item of arr) {
      const clean = sanitizeStoredTape(item);
      if (clean !== null) out.push(clean);
      if (out.length >= MAX_STORED_TAPES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveStoredTapes(tapes: readonly PerformanceTape[]): void {
  try {
    const list = tapes.slice(0, MAX_STORED_TAPES);
    while (list.length > 0) {
      const json = JSON.stringify(list);
      if (json.length <= MAX_STORED_BYTES || list.length === 1) {
        localStorage.setItem(TAPES_STORAGE_KEY, json);
        return;
      }
      list.pop();
    }
    localStorage.removeItem(TAPES_STORAGE_KEY);
  } catch {
    // Ignore storage quota errors.
  }
}

const clampGain = (v: number): number => Math.max(0, Math.min(2, v));

function sanitizeCues(rawCues: readonly unknown[]): PerfCue[] {
  const cues: PerfCue[] = [];
  for (const item of rawCues) {
    if (!item || typeof item !== "object") continue;
    const c = item as Partial<PerfCue> & Record<string, unknown>;
    if (typeof c.tMs !== "number" || !Number.isFinite(c.tMs)) continue;
    const tMs = Math.max(0, Math.round(c.tMs));
    if (c.kind === "eval" && typeof c.text === "string") {
      cues.push({
        tMs,
        kind: "eval",
        scene: typeof c.scene === "string" ? c.scene : "scene",
        text: c.text,
        ...(isWrappedLanguage(c.lang) ? { lang: c.lang } : {}),
        ...(c.rewind === true ? { rewind: true } : {}),
      });
    } else if (
      c.kind === "slider" &&
      typeof c.sliderId === "string" &&
      typeof c.value === "number" &&
      Number.isFinite(c.value)
    ) {
      cues.push({ tMs, kind: "slider", sliderId: c.sliderId, value: c.value });
    } else if (
      c.kind === "mixer" &&
      typeof c.master === "number" &&
      Number.isFinite(c.master) &&
      Array.isArray(c.orbits) &&
      Array.isArray(c.muted)
    ) {
      const orbits = new Array<number>(16);
      const muted = new Array<boolean>(16);
      for (let i = 0; i < 16; i += 1) {
        const rawO = c.orbits[i];
        orbits[i] = typeof rawO === "number" && Number.isFinite(rawO) ? clampGain(rawO) : 1;
        muted[i] = Boolean(c.muted[i]);
      }
      const solo =
        typeof c.solo === "number" && Number.isInteger(c.solo) && c.solo >= -1 && c.solo < 16
          ? c.solo
          : -1;
      cues.push({ tMs, kind: "mixer", master: clampGain(c.master), orbits, muted, solo });
    } else if (
      c.kind === "lane" &&
      (c.action === "mute" || c.action === "solo" || c.action === "clear")
    ) {
      const lane =
        typeof c.lane === "number" && Number.isInteger(c.lane) && c.lane >= -1 ? c.lane : undefined;
      const value = typeof c.value === "number" && Number.isFinite(c.value) ? c.value : undefined;
      cues.push({
        tMs,
        kind: "lane",
        action: c.action,
        ...(lane !== undefined ? { lane } : {}),
        ...(value !== undefined ? { value } : {}),
      });
    } else if (c.kind === "stop") {
      cues.push({ tMs, kind: "stop" });
    }
    if (cues.length >= MAX_CUES_PER_TAPE) break;
  }
  cues.sort((a, b) => a.tMs - b.tMs);
  return cues;
}

function sanitizeStoredTape(v: unknown): PerformanceTape | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Partial<PerformanceTape>;
  if (
    typeof o.id !== "number" ||
    !Number.isFinite(o.id) ||
    typeof o.name !== "string" ||
    typeof o.durationMs !== "number" ||
    !Number.isFinite(o.durationMs) ||
    !Array.isArray(o.cues)
  ) {
    return null;
  }
  const cues = sanitizeCues(o.cues);
  if (cues.length === 0) return null;
  const lastMs = cues[cues.length - 1].tMs;
  return {
    id: o.id,
    name: o.name,
    createdAt:
      typeof o.createdAt === "number" && Number.isFinite(o.createdAt) ? o.createdAt : Date.now(),
    durationMs: Math.max(500, Math.round(Math.max(o.durationMs, lastMs))),
    cues,
    ...(typeof o.wavSound === "string" ? { wavSound: o.wavSound } : {}),
    ...(typeof o.wavVariant === "number" && Number.isInteger(o.wavVariant)
      ? { wavVariant: o.wavVariant }
      : {}),
  };
}

/** Reads a session file, or the JSON that the page exported before. */
export function parseImportedTape(raw: string, fallbackName = "imported-set"): PerformanceTape {
  const parsed: { [key in keyof PerformanceTape]?: unknown } = readSession(raw) ?? JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.cues)) {
    throw new Error("Invalid performance tape JSON (missing cues array).");
  }
  const cues = sanitizeCues(parsed.cues);
  if (cues.length === 0) throw new Error("Performance tape contains no playable cues.");
  const lastMs = cues[cues.length - 1].tMs;
  const dur =
    typeof parsed.durationMs === "number" &&
    Number.isFinite(parsed.durationMs) &&
    parsed.durationMs > lastMs
      ? Math.round(parsed.durationMs)
      : lastMs + 1000;
  return {
    id: Date.now(),
    name: typeof parsed.name === "string" && parsed.name ? parsed.name : fallbackName,
    createdAt:
      typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)
        ? parsed.createdAt
        : Date.now(),
    durationMs: Math.max(500, dur),
    cues,
  };
}

const evalCue = (
  tMs: number,
  { name, text, lang }: PlayedScore,
  rewind: boolean,
): Extract<PerfCue, { kind: "eval" }> => ({
  tMs,
  kind: "eval",
  scene: name,
  text,
  ...(lang && lang !== "strudel" ? { lang } : {}),
  ...(rewind ? { rewind: true } : {}),
});

export class PerformanceRecorder {
  private tapes: PerformanceTape[] = loadStoredTapes();
  private active = false;
  private startedAt = 0;
  private cues: PerfCue[] = [];
  private lastSliderMs = new Map<string, number>();
  private lastMixerMs = 0;

  isRecording(): boolean {
    return this.active;
  }

  getStartedAt(): number {
    return this.startedAt;
  }

  getCueCount(): number {
    return this.cues.length;
  }

  getTapes(): readonly PerformanceTape[] {
    return this.tapes;
  }

  /** Starts a tape. It begins with the score that plays, if there is one. */
  start(playing: PlayedScore | null): void {
    this.active = true;
    this.startedAt = Date.now();
    this.cues = [];
    this.lastSliderMs.clear();
    this.lastMixerMs = 0;
    if (playing !== null && playing.text.trim() !== "") {
      this.cues.push(evalCue(0, playing, true));
    }
  }

  private elapsed(): number {
    return Math.max(0, Date.now() - this.startedAt);
  }

  recordEval(score: PlayedScore, rewind = false): void {
    if (!this.active || this.cues.length >= MAX_CUES_PER_TAPE) return;
    const cue = evalCue(this.elapsed(), score, rewind);
    const prev = this.cues[this.cues.length - 1];
    if (
      prev?.kind === "eval" &&
      prev.text === cue.text &&
      prev.lang === cue.lang &&
      cue.tMs - prev.tMs < 150
    ) {
      return;
    }
    this.cues.push(cue);
  }

  recordSlider(sliderId: string, value: number): void {
    if (!this.active || this.cues.length >= MAX_CUES_PER_TAPE) return;
    const tMs = this.elapsed();
    const prevMs = this.lastSliderMs.get(sliderId) ?? -999;
    if (tMs - prevMs < 45) {
      const last = this.cues[this.cues.length - 1];
      if (last && last.kind === "slider" && last.sliderId === sliderId) {
        last.tMs = tMs;
        last.value = value;
        return;
      }
    }
    this.lastSliderMs.set(sliderId, tMs);
    this.cues.push({ tMs, kind: "slider", sliderId, value });
  }

  recordMixer(
    master: number,
    orbits: readonly number[],
    muted: readonly boolean[],
    solo: number,
  ): void {
    if (!this.active || this.cues.length >= MAX_CUES_PER_TAPE) return;
    const tMs = this.elapsed();
    if (tMs - this.lastMixerMs < 60) {
      const last = this.cues[this.cues.length - 1];
      if (last && last.kind === "mixer") {
        last.tMs = tMs;
        last.master = master;
        last.orbits = [...orbits];
        last.muted = [...muted];
        last.solo = solo;
        return;
      }
    }
    this.lastMixerMs = tMs;
    this.cues.push({
      tMs,
      kind: "mixer",
      master,
      orbits: [...orbits],
      muted: [...muted],
      solo,
    });
  }

  recordLane(action: "mute" | "solo" | "clear", lane?: number, value?: number): void {
    if (!this.active || this.cues.length >= MAX_CUES_PER_TAPE) return;
    this.cues.push({
      tMs: this.elapsed(),
      kind: "lane",
      action,
      ...(lane !== undefined ? { lane } : {}),
      ...(value !== undefined ? { value } : {}),
    });
  }

  recordStop(): void {
    if (!this.active || this.cues.length >= MAX_CUES_PER_TAPE) return;
    this.cues.push({ tMs: this.elapsed(), kind: "stop" });
  }

  stop(
    sceneName: string,
    audioTake?: { sound: string; variant: number } | null,
  ): PerformanceTape | null {
    if (!this.active) return null;
    this.active = false;
    const durationMs = Math.max(500, this.elapsed());
    const cues = this.cues;
    this.cues = [];
    if (cues.length === 0) return null;
    const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "-");
    const tape: PerformanceTape = {
      id: Date.now(),
      name: `${sceneName || "live"}-${stamp}`,
      createdAt: Date.now(),
      durationMs,
      cues,
      ...(audioTake ? { wavSound: audioTake.sound, wavVariant: audioTake.variant } : {}),
    };
    this.tapes.unshift(tape);
    if (this.tapes.length > MAX_STORED_TAPES) this.tapes.pop();
    saveStoredTapes(this.tapes);
    return tape;
  }

  /** Stores the tapes as they are now. */
  store(): void {
    saveStoredTapes(this.tapes);
  }

  addImported(tape: PerformanceTape): PerformanceTape {
    this.tapes.unshift(tape);
    if (this.tapes.length > MAX_STORED_TAPES) this.tapes.pop();
    saveStoredTapes(this.tapes);
    return tape;
  }

  deleteTape(id: number): void {
    const next = this.tapes.filter((t) => t.id !== id);
    if (next.length !== this.tapes.length) {
      this.tapes = next;
      saveStoredTapes(this.tapes);
    }
  }
}

// ── Performance Replay Timeline Controller (mounted above the score) ─────────

type EvalCue = Extract<PerfCue, { kind: "eval" }>;
type MixerCue = Extract<PerfCue, { kind: "mixer" }>;

/** The mixer and the lanes of a moment. */
export interface Desk {
  /** Without `master`, the level that the player has set. */
  mixer: Omit<MixerCue, "tMs" | "kind" | "master"> & { master?: number };
  lanes: { muted: ReadonlySet<number>; solo: number };
}

export interface ReplayHost {
  /** Shows a save in the tab of the replay. With `front`, the tab opens or comes to the front. */
  onShow(tape: PerformanceTape, score: PlayedScore, front: boolean): void;
  /** What the tab shows, with the edits of the player. Null without a tab. */
  getText(): string | null;
  /** Plays what the tab shows. */
  onPlay(rewind: boolean): Promise<unknown>;
  onStop(): void;
  onSlider(sliderId: string, value: number): void;
  getDesk(): Desk;
  onMixer(mixer: Desk["mixer"]): void;
  onLanes(lanes: Desk["lanes"]): void;
  /** Closes the tab. */
  onClose(): void;
  onDownloadTape(tape: PerformanceTape): void;
  onToast(msg: string): void;
}

const playedScore = ({ scene, text, lang }: EvalCue): PlayedScore => ({ name: scene, text, lang });

/** The desk after a move of the performer. */
function moved(desk: Desk, cue: PerfCue): Desk {
  if (cue.kind === "mixer") return { ...desk, mixer: cue };
  if (cue.kind !== "lane") return desk;
  const { action, lane = -1, value } = cue;
  if (action === "clear") return { ...desk, lanes: { muted: new Set(), solo: -1 } };
  if (action === "solo") return { ...desk, lanes: { ...desk.lanes, solo: lane } };
  const muted = new Set(desk.lanes.muted);
  if (value === 0) muted.delete(lane);
  else muted.add(lane);
  return { ...desk, lanes: { ...desk.lanes, muted } };
}

/** Plays a tape in a tab of its own. From its start on, the mixer and the lanes are the ones of the
 * performance. The player gets them back at a pause, a stop, a close or a play of another score. */
export class PerformanceReplayer {
  private readonly host: ReplayHost;
  private tape: PerformanceTape | null = null;
  private playing = false;
  /** The desk of the player, while the replay has its own. */
  private own: Desk | null = null;
  private desk: Desk | null = null;
  /** False before the first save, and after a stop. */
  private sounds = false;
  /** Counts the saves. A slider move waits for its save, and does not go to a later one. */
  private save = 0;
  private saved: Promise<unknown> = Promise.resolve();
  private posMs = 0;
  private startedWallMs = 0;
  private nextCueIdx = 0;
  private cueTimer: ReturnType<typeof setTimeout> | undefined;
  private tickTimer: ReturnType<typeof setInterval> | undefined;

  private barEl: HTMLDivElement | null = null;
  private titleEl: HTMLSpanElement | null = null;
  private timeEl: HTMLSpanElement | null = null;
  private playBtn: HTMLButtonElement | null = null;
  private cvEl: HTMLCanvasElement | null = null;

  constructor(host: ReplayHost) {
    this.host = host;
  }

  rename(name: string): void {
    if (this.tape !== null) this.tape.name = name;
    this.syncUi();
  }

  open(tape: PerformanceTape, autoStart = true): void {
    this.close();
    this.tape = tape;
    this.posMs = 0;
    this.ensureBar();
    if (this.barEl !== null) this.barEl.hidden = false;
    this.syncUi();
    if (autoStart) this.play();
  }

  /** Closes the tape. What it plays plays on. */
  close(): void {
    if (this.tape === null) return;
    this.release();
    this.tape = null;
    this.host.onClose();
    if (this.barEl === null) return;
    const held = this.barEl.contains(document.activeElement);
    this.barEl.hidden = true;
    if (held) focusBack(null);
  }

  /** Plays on from the position, with the edits of the player in the tab. */
  play(): void {
    const { tape } = this;
    if (tape === null || this.playing) return;
    const ended = this.posMs >= tape.durationMs;
    if (ended) this.posMs = 0;
    this.playing = true;
    this.start(ended ? null : this.host.getText());
  }

  pause(): void {
    if (!this.playing) return;
    this.host.onStop();
    this.release();
  }

  /** Ends the run where it is, and gives the mixer and the lanes back. */
  release(): void {
    if (this.playing) this.posMs = this.now();
    this.playing = false;
    this.stopTimers();
    this.save += 1;
    if (this.own !== null) this.setDesk(this.own);
    this.own = this.desk = null;
    this.syncUi();
  }

  /** Changes what differs. A mixer that the tape does not touch keeps the moves of the player. */
  private setDesk(desk: Desk): void {
    if (desk.mixer !== (this.desk ?? this.own)?.mixer) this.host.onMixer(desk.mixer);
    this.host.onLanes(desk.lanes);
    this.desk = desk;
  }

  /** The player plays a score. One of another tab ends the run. The one of the replay starts a
   * paused tape. True when it does. */
  playerPlays(ownTab: boolean): boolean {
    if (!ownTab) this.release();
    else if (this.own !== null) this.sounds = true;
    else if (this.tape !== null) {
      this.play();
      return true;
    }
    return false;
  }

  seek(targetMs: number): void {
    const { tape } = this;
    if (tape === null || !Number.isFinite(targetMs)) return;
    this.posMs = Math.max(0, Math.min(tape.durationMs, Math.round(targetMs)));
    if (this.playing) {
      this.start(null);
      return;
    }
    const saves = tape.cues.filter((cue) => cue.kind === "eval");
    const shown = saves.findLast((cue) => cue.tMs <= this.posMs) ?? saves[0];
    if (shown) this.host.onShow(tape, playedScore(shown), true);
    this.syncUi();
  }

  private now(): number {
    return Math.min(this.tape?.durationMs ?? 0, Date.now() - this.startedWallMs);
  }

  /** Plays from the position: the save there, and the moves since. Before the first save it is
   * silent. `text` is that save as the player edited it. */
  private start(text: string | null): void {
    const { tape, host } = this;
    if (tape === null) return;
    this.stopTimers();
    this.own ??= host.getDesk();
    let desk: Desk = { mixer: this.own.mixer, lanes: { muted: new Set(), solo: -1 } };
    this.sounds = false;
    let shown: EvalCue | undefined;
    const sliders = new Map<string, number>();
    const next = tape.cues.findIndex((cue) => cue.tMs > this.posMs);
    this.nextCueIdx = next < 0 ? tape.cues.length : next;
    for (const cue of tape.cues.slice(0, this.nextCueIdx)) {
      if (cue.kind === "eval") {
        shown = cue;
        sliders.clear();
        this.sounds = true;
      } else if (cue.kind === "stop") this.sounds = false;
      else if (cue.kind === "slider") sliders.set(cue.sliderId, cue.value);
      else desk = moved(desk, cue);
    }
    shown ??= tape.cues.find((cue) => cue.kind === "eval");
    if (shown !== undefined) {
      const edited = text !== null && text !== shown.text;
      if (edited) {
        // The edit has the slider moves in it.
        sliders.clear();
        this.sounds = true;
      }
      host.onShow(tape, playedScore(edited ? { ...shown, text } : shown), true);
    }
    this.setDesk(desk);
    if (this.sounds) this.playSave(true);
    else host.onStop();
    for (const [sliderId, value] of sliders) this.moveSlider(sliderId, value);

    this.startedWallMs = Date.now() - this.posMs;
    this.scheduleNextCue();
    this.tickTimer = setInterval(() => this.onTick(), 80);
    this.syncUi();
  }

  private playSave(rewind: boolean): void {
    this.sounds = true;
    this.save += 1;
    this.saved = this.host.onPlay(rewind).catch(() => {});
  }

  private moveSlider(sliderId: string, value: number): void {
    const { save } = this;
    void this.saved.then(() => {
      if (save === this.save) this.host.onSlider(sliderId, value);
    });
  }

  private stopTimers(): void {
    clearTimeout(this.cueTimer);
    this.cueTimer = undefined;
    clearInterval(this.tickTimer);
    this.tickTimer = undefined;
  }

  private scheduleNextCue(): void {
    clearTimeout(this.cueTimer);
    this.cueTimer = undefined;
    const tape = this.tape;
    if (!this.playing || tape === null) return;
    while (this.nextCueIdx < tape.cues.length) {
      const cue = tape.cues[this.nextCueIdx];
      const nowPos = Date.now() - this.startedWallMs;
      const delay = cue.tMs - nowPos;
      if (delay <= 8) {
        this.nextCueIdx += 1;
        this.dispatchCue(tape, cue);
      } else {
        this.cueTimer = setTimeout(() => this.scheduleNextCue(), Math.min(delay, 2000));
        return;
      }
    }
  }

  private dispatchCue(tape: PerformanceTape, cue: PerfCue): void {
    if (cue.kind === "eval") {
      this.host.onShow(tape, playedScore(cue), false);
      this.playSave(cue.rewind === true);
    } else if (cue.kind === "slider") {
      this.moveSlider(cue.sliderId, cue.value);
    } else if (cue.kind === "stop") {
      this.sounds = false;
      this.host.onStop();
    } else if (this.desk !== null) {
      this.setDesk(moved(this.desk, cue));
    }
  }

  private onTick(): void {
    const tape = this.tape;
    if (!this.playing || tape === null) return;
    this.posMs = this.now();
    if (this.posMs >= tape.durationMs) {
      // A cue at the very end is still to come.
      this.scheduleNextCue();
      this.playing = false;
      this.stopTimers();
      this.host.onToast(
        `Finished replaying "${tape.name}"${this.sounds ? ". The last state plays on." : ""}`,
      );
    }
    this.syncUi();
  }

  private ensureBar(): void {
    if (this.barEl !== null || typeof document === "undefined") return;
    const stageWrap = document.getElementById("stage-wrap");
    if (stageWrap === null) return;
    const bar = document.createElement("div");
    bar.id = "replay-bar";
    bar.className = "replay-bar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Live performance replay timeline");
    bar.hidden = true;

    /** Runs a control. The tab of the replay can open under it, and the control keeps the keyboard. */
    const run = (act: () => void): void => {
      const held = document.activeElement;
      act();
      if (held instanceof HTMLElement && bar.contains(held)) held.focus();
    };

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "dd-mini-btn";
    playBtn.addEventListener("click", () =>
      run(() => {
        if (this.playing) this.pause();
        else this.play();
      }),
    );

    const restartBtn = document.createElement("button");
    restartBtn.type = "button";
    restartBtn.className = "dd-mini-btn";
    restartBtn.textContent = "↺";
    restartBtn.title = "Restart performance replay";
    restartBtn.addEventListener("click", () =>
      run(() => {
        this.seek(0);
        this.play();
      }),
    );

    const title = document.createElement("span");
    title.className = "replay-title";

    const cv = document.createElement("canvas");
    cv.className = "replay-cv";
    cv.width = 320;
    cv.height = 18;
    cv.title = "Click, or Left and Right, to jump to any moment of the performance";
    cv.tabIndex = 0;
    cv.dataset.keys = "";
    cv.setAttribute("role", "slider");
    cv.setAttribute("aria-label", "Position in the performance");
    cv.setAttribute("aria-valuemin", "0");
    cv.addEventListener("keydown", (e) => {
      if (this.tape === null || e.ctrlKey || e.altKey || e.metaKey) return;
      const key = listKey(e);
      const step = e.shiftKey ? 5000 : 1000;
      const go = (ms: number): void => run(() => this.seek(ms));
      if (key === "ArrowLeft") go(this.posMs - step);
      else if (key === "ArrowRight") go(this.posMs + step);
      else if (key === "Home") go(0);
      else if (key === "End") go(this.tape.durationMs);
      else if (key === "Enter" || key === " ") playBtn.click();
      else return;
      e.preventDefault();
    });
    cv.addEventListener("pointerdown", (e) => {
      if (this.tape === null) return;
      const r = cv.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      this.seek(frac * this.tape.durationMs);
    });

    const time = document.createElement("span");
    time.className = "replay-time";

    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "dd-mini-btn";
    dlBtn.textContent = "↓ tape";
    dlBtn.addEventListener("click", () => {
      if (this.tape !== null) this.host.onDownloadTape(this.tape);
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tui-x";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Close replay timeline");
    closeBtn.addEventListener("click", () => this.close());

    bar.append(playBtn, restartBtn, title, cv, time, dlBtn, closeBtn);
    const editorEl = document.getElementById("editor");
    if (editorEl && editorEl.parentNode === stageWrap) stageWrap.insertBefore(bar, editorEl);
    else stageWrap.append(bar);

    this.barEl = bar;
    this.playBtn = playBtn;
    this.titleEl = title;
    this.cvEl = cv;
    this.timeEl = time;
  }

  private syncUi(): void {
    const tape = this.tape;
    if (tape === null || this.barEl === null) return;
    if (this.playBtn !== null) this.playBtn.textContent = this.playing ? "⏸" : "▶";
    if (this.titleEl !== null) {
      this.titleEl.textContent = `replay: ${tape.name} (${tape.cues.length} cues)`;
    }
    if (this.timeEl !== null) {
      this.timeEl.textContent = `${formatRecDuration(this.posMs)} / ${formatRecDuration(tape.durationMs)}`;
      this.cvEl?.setAttribute("aria-valuemax", String(Math.round(tape.durationMs / 1000)));
      this.cvEl?.setAttribute("aria-valuenow", String(Math.round(this.posMs / 1000)));
      this.cvEl?.setAttribute("aria-valuetext", this.timeEl.textContent);
    }
    this.paintTimeline();
  }

  private paintTimeline(): void {
    const cv = this.cvEl;
    const tape = this.tape;
    if (cv === null || tape === null) return;
    const ctx = cv.getContext("2d");
    if (ctx === null) return;
    const w = cv.width;
    const h = cv.height;
    const cs = getComputedStyle(document.documentElement);
    const bg = cs.getPropertyValue("--bg").trim() || "#121419";
    const rule = cs.getPropertyValue("--rule").trim() || "#303640";
    const accent = cs.getPropertyValue("--accent").trim() || "#55d6e8";
    const ok = cs.getPropertyValue("--ok").trim() || "#70d98b";
    const warn = cs.getPropertyValue("--warn").trim() || "#ffca28";
    const err = cs.getPropertyValue("--error").trim() || "#ff6b6b";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    const dur = Math.max(1, tape.durationMs);
    const playX = Math.round((this.posMs / dur) * w);
    ctx.fillStyle = rule;
    ctx.fillRect(0, 0, playX, h);

    for (const c of tape.cues) {
      const x = Math.min(w - 2, Math.max(0, Math.round((c.tMs / dur) * w)));
      ctx.fillStyle =
        c.kind === "eval" ? accent : c.kind === "slider" ? ok : c.kind === "stop" ? err : warn;
      ctx.fillRect(
        x,
        c.kind === "eval" ? 2 : 5,
        c.kind === "eval" ? 3 : 2,
        c.kind === "eval" ? h - 4 : h - 10,
      );
    }

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(Math.min(w - 2, playX), 0, 2, h);
  }
}
