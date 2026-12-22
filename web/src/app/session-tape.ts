// Lazy-loaded Live Performance Session Tape Recorder & Replay Timeline (0 first-load bytes).
// Mirrors Rustel Studio's session tape recording (`app/recording.rs`) and replay timeline
// (`replay.rs`): captures timestamped code evaluations, slider drags, mixer changes,
// lane solo/mute toggles, and stops, replays them live through the Wasm engine with a
// scrubbable timeline bar above the editor, and imports/exports `.rustel-session.json`.
// Zero inline styles: strict `style-src 'self'` CSP compliant.

import { listKey } from "./panel-keys.ts";
import { formatRecDuration } from "./recorder.ts";
import type { ScoreLanguage } from "./share.ts";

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
        ...(c.lang === "mondo" || c.lang === "tidal" ? { lang: c.lang } : {}),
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

export function parseImportedTape(raw: string, fallbackName = "imported-set"): PerformanceTape {
  const parsed = JSON.parse(raw) as Partial<PerformanceTape> & { version?: number };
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

// ── Performance Replay Timeline Controller (mounted above #editor) ───────────

export interface ReplayHost {
  onApplyEval(score: PlayedScore, rewind?: boolean): void;
  onApplySlider(sliderId: string, value: number): void;
  onApplyMixer(master: number, orbits: number[], muted: boolean[], solo: number): void;
  onApplyLane(action: "mute" | "solo" | "clear", lane?: number, value?: number): void;
  onApplyStop(): void;
  onDownloadTape(tape: PerformanceTape): void;
  onToast(msg: string): void;
}

const playedScore = ({ scene, text, lang }: Extract<PerfCue, { kind: "eval" }>): PlayedScore => ({
  name: scene,
  text,
  lang,
});

export class PerformanceReplayer {
  private readonly host: ReplayHost;
  private tape: PerformanceTape | null = null;
  private playing = false;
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

  isOpen(): boolean {
    return this.tape !== null;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  open(tape: PerformanceTape, autoStart = true): void {
    this.stopTimers();
    this.tape = tape;
    this.playing = false;
    this.posMs = 0;
    this.nextCueIdx = 0;
    this.ensureBar();
    if (this.barEl !== null) this.barEl.hidden = false;
    this.syncUi();
    if (autoStart) this.play();
  }

  close(): void {
    if (this.tape === null) return;
    this.stop(true);
    this.tape = null;
    if (this.barEl !== null) this.barEl.hidden = true;
  }

  play(): void {
    if (this.tape === null || this.playing) return;
    const resuming = this.posMs < this.tape.durationMs && (this.posMs > 0 || this.nextCueIdx > 0);
    if (this.posMs >= this.tape.durationMs) {
      this.posMs = 0;
      this.nextCueIdx = 0;
    }
    this.playing = true;
    if (resuming) this.applyStateAt(this.posMs, true);
    this.startedWallMs = Date.now() - this.posMs;
    this.scheduleNextCue();
    clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => this.onTick(), 80);
    this.syncUi();
  }

  pause(): void {
    if (!this.playing) return;
    this.posMs = Math.min(this.tape?.durationMs ?? 0, Date.now() - this.startedWallMs);
    this.playing = false;
    this.stopTimers();
    this.host.onApplyStop();
    this.syncUi();
  }

  stop(silence = true): void {
    // A replay at its end still plays its last state.
    const sounding = this.playing || (this.tape !== null && this.posMs >= this.tape.durationMs);
    this.playing = false;
    this.posMs = 0;
    this.nextCueIdx = 0;
    this.stopTimers();
    if (silence && sounding) this.host.onApplyStop();
    this.syncUi();
  }

  private applyStateAt(targetMs: number, applyPlayback: boolean): void {
    const tape = this.tape;
    if (tape === null) return;
    const clamped = Math.max(0, Math.min(tape.durationMs, Math.round(targetMs)));
    this.posMs = clamped;

    // Reconstruct latest score, mixer, and lane state up to clamped timestamp.
    let lastEval: Extract<PerfCue, { kind: "eval" }> | null = null;
    let lastMixer: Extract<PerfCue, { kind: "mixer" }> | null = null;
    let stoppedAtEnd = false;
    const lanes: Extract<PerfCue, { kind: "lane" }>[] = [];
    let idx = 0;
    while (idx < tape.cues.length && tape.cues[idx].tMs <= clamped) {
      const c = tape.cues[idx];
      if (c.kind === "eval") {
        lastEval = c;
        stoppedAtEnd = false;
      } else if (c.kind === "mixer") {
        lastMixer = c;
      } else if (c.kind === "lane") {
        if (c.action === "clear") lanes.length = 0;
        else lanes.push(c);
      } else if (c.kind === "stop") {
        stoppedAtEnd = true;
      }
      idx += 1;
    }
    this.nextCueIdx = idx;

    if (lastMixer) {
      this.host.onApplyMixer(lastMixer.master, lastMixer.orbits, lastMixer.muted, lastMixer.solo);
    }
    this.host.onApplyLane("clear");
    for (const l of lanes) this.host.onApplyLane(l.action, l.lane, l.value);
    if (applyPlayback) {
      if (stoppedAtEnd) {
        this.host.onApplyStop();
      } else if (lastEval) {
        this.host.onApplyEval(playedScore(lastEval), true);
      }
    }
  }

  seek(targetMs: number): void {
    if (this.tape === null || !Number.isFinite(targetMs)) return;
    const wasPlaying = this.playing;
    this.stopTimers();
    this.applyStateAt(targetMs, wasPlaying);

    if (wasPlaying) {
      this.startedWallMs = Date.now() - this.posMs;
      this.scheduleNextCue();
      this.tickTimer = setInterval(() => this.onTick(), 80);
    }
    this.syncUi();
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
        this.dispatchCue(cue);
      } else {
        this.cueTimer = setTimeout(() => this.scheduleNextCue(), Math.min(delay, 2000));
        return;
      }
    }
  }

  private dispatchCue(cue: PerfCue): void {
    if (cue.kind === "eval") this.host.onApplyEval(playedScore(cue), cue.rewind);
    else if (cue.kind === "slider") this.host.onApplySlider(cue.sliderId, cue.value);
    else if (cue.kind === "mixer") {
      this.host.onApplyMixer(cue.master, cue.orbits, cue.muted, cue.solo);
    } else if (cue.kind === "lane") {
      this.host.onApplyLane(cue.action, cue.lane, cue.value);
    } else if (cue.kind === "stop") {
      this.host.onApplyStop();
    }
  }

  private onTick(): void {
    const tape = this.tape;
    if (!this.playing || tape === null) return;
    this.posMs = Math.min(tape.durationMs, Date.now() - this.startedWallMs);
    if (this.posMs >= tape.durationMs) {
      this.playing = false;
      this.stopTimers();
      // The final state plays until you stop or close the replay.
      this.host.onToast(`Finished replaying "${tape.name}". The last state plays on.`);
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

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "dd-mini-btn";
    playBtn.addEventListener("click", () => {
      if (this.playing) this.pause();
      else this.play();
    });

    const restartBtn = document.createElement("button");
    restartBtn.type = "button";
    restartBtn.className = "dd-mini-btn";
    restartBtn.textContent = "↺";
    restartBtn.title = "Restart performance replay";
    restartBtn.addEventListener("click", () => {
      this.seek(0);
      if (!this.playing) this.play();
    });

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
      const at = this.posMs;
      if (key === "ArrowLeft") this.seek(Math.max(0, at - step));
      else if (key === "ArrowRight") this.seek(Math.min(this.tape.durationMs, at + step));
      else if (key === "Home") this.seek(0);
      else if (key === "End") this.seek(this.tape.durationMs);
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
    dlBtn.textContent = "↓ json";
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
