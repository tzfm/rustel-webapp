// Lazy-loaded Rustel Studio Audio, Recording, MIDI Sync, Gamepad & Camera Dock (0 first-load bytes).
// Zero inline styles: strict `style-src 'self'` CSP compliant.

import type { Telemetry } from "../protocol.ts";
import { describeGamepad, gamepads } from "./gamepad.ts";
import type { MidiBridge, MidiDeviceInfo, MidiState } from "./midi.ts";
import { focusBack, keepFocus } from "./panel-keys.ts";
import { formatRecDuration, type RecordedTake, type StudioRecorder } from "./recorder.ts";
import { selectField } from "./select-field.ts";
import type { PerformanceRecorder, PerformanceTape } from "./session-tape.ts";
import type { UserPrefs } from "./share.ts";

export type DeviceDockTab = "audio-out" | "audio-in" | "midi" | "gamepad" | "camera";
export type WebcamStatus = "off" | "idle" | "opening" | "ready" | "error";

export interface IoPrefs {
  audioOutputId: string;
  audioInputId: string;
  audioInputRaw: boolean;
  trimRecordings: boolean;
  midiClockIn: string;
  midiClockOut: string;
  midiInDisabled: string[];
  midiOutDisabled: string[];
  /** Milliseconds that a MIDI output sends later. A negative number is earlier. */
  midiOffsetMs: number;
  /** The offset of a port in place of the one for all, by its name. */
  midiPortOffsets: Record<string, number>;
  hydraWebcam: boolean;
  webcamDeviceId: string;
}

const IO_PREFS_KEY = "rustel.io.v1";
const MAX_OFFSET_MS = 500;

/** A MIDI output offset within its limits, or undefined for a value that is no number. */
function readOffset(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(-MAX_OFFSET_MS, Math.min(MAX_OFFSET_MS, Math.round(value)));
}

export function defaultIoPrefs(): IoPrefs {
  return {
    audioOutputId: "",
    audioInputId: "",
    audioInputRaw: true,
    trimRecordings: true,
    midiClockIn: "",
    midiClockOut: "",
    midiInDisabled: [],
    midiOutDisabled: [],
    midiOffsetMs: 0,
    midiPortOffsets: {},
    hydraWebcam: false,
    webcamDeviceId: "",
  };
}

/** A port that is off carries no clock. */
export function releaseClocks(io: IoPrefs): void {
  if (io.midiInDisabled.includes(io.midiClockIn)) io.midiClockIn = "";
  if (io.midiOutDisabled.includes(io.midiClockOut)) io.midiClockOut = "";
}

export function loadIoPrefs(): IoPrefs {
  const base = defaultIoPrefs();
  try {
    const raw = localStorage.getItem(IO_PREFS_KEY);
    if (!raw) return base;
    const p = JSON.parse(raw) as Partial<IoPrefs>;
    if (typeof p.audioOutputId === "string") base.audioOutputId = p.audioOutputId;
    if (typeof p.audioInputId === "string") base.audioInputId = p.audioInputId;
    if (typeof p.audioInputRaw === "boolean") base.audioInputRaw = p.audioInputRaw;
    if (typeof p.trimRecordings === "boolean") base.trimRecordings = p.trimRecordings;
    if (typeof p.midiClockIn === "string") base.midiClockIn = p.midiClockIn;
    if (typeof p.midiClockOut === "string") base.midiClockOut = p.midiClockOut;
    if (Array.isArray(p.midiInDisabled)) {
      base.midiInDisabled = p.midiInDisabled.filter((x): x is string => typeof x === "string");
    }
    if (Array.isArray(p.midiOutDisabled)) {
      base.midiOutDisabled = p.midiOutDisabled.filter((x): x is string => typeof x === "string");
    }
    base.midiOffsetMs = readOffset(p.midiOffsetMs) ?? 0;
    for (const [port, value] of Object.entries(p.midiPortOffsets ?? {})) {
      const ms = readOffset(value);
      if (ms !== undefined) base.midiPortOffsets[port] = ms;
    }
    releaseClocks(base);
    if (typeof p.hydraWebcam === "boolean") base.hydraWebcam = p.hydraWebcam;
    if (typeof p.webcamDeviceId === "string") base.webcamDeviceId = p.webcamDeviceId;
  } catch {
    // Ignore corrupt localStorage entries.
  }
  return base;
}

export function saveIoPrefs(prefs: IoPrefs): void {
  try {
    localStorage.setItem(IO_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

// ── Hydra Webcam Manager ─────────────────────────────────────────────────────

export interface WebcamStateInfo {
  status: WebcamStatus;
  error: string;
  deviceLabel: string;
}

export class WebcamManager {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private previewVideo: HTMLVideoElement | null = null;
  private previewHost: HTMLElement | null = null;
  private status: WebcamStatus = "off";
  private error = "";
  private deviceLabel = "";
  private seq = 0;
  private readonly onChange: (info: WebcamStateInfo, video: HTMLVideoElement | null) => void;

  constructor(onChange: (info: WebcamStateInfo, video: HTMLVideoElement | null) => void) {
    this.onChange = onChange;
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => this.stop());
    }
  }

  getInfo(): WebcamStateInfo {
    return { status: this.status, error: this.error, deviceLabel: this.deviceLabel };
  }

  getVideo(): HTMLVideoElement | null {
    return this.status === "ready" ? this.video : null;
  }

  async setEnabled(on: boolean, deviceId = ""): Promise<boolean> {
    if (!on) {
      this.stop();
      return false;
    }
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      this.status = "error";
      this.error = "Camera access is not available in this browser.";
      this.deviceLabel = "";
      this.emit();
      return false;
    }
    const token = ++this.seq;
    this.releaseStreamOnly();
    this.status = "opening";
    this.error = "";
    this.emit();
    try {
      const videoConstraint: MediaTrackConstraints | boolean = deviceId
        ? { deviceId: { ideal: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
        : { width: { ideal: 1280 }, height: { ideal: 720 } };
      const stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraint,
        audio: false,
      });
      if (token !== this.seq) {
        for (const t of stream.getTracks()) t.stop();
        return false;
      }
      const track = stream.getVideoTracks()[0];
      if (track) {
        this.deviceLabel = track.label || "Camera";
        track.addEventListener("ended", () => {
          if (this.stream === stream) this.stop();
        });
      } else {
        this.deviceLabel = "Camera";
      }
      const v = document.createElement("video");
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      v.srcObject = stream;
      await v.play().catch(() => {});
      if (token !== this.seq) {
        for (const t of stream.getTracks()) t.stop();
        return false;
      }
      this.stream = stream;
      this.video = v;
      this.status = "ready";
      this.error = "";
      this.syncPreviewElement();
      this.emit();
      return true;
    } catch (err) {
      if (token !== this.seq) return false;
      this.releaseStreamOnly();
      this.status = "error";
      this.error = err instanceof Error ? err.message : String(err);
      this.deviceLabel = "";
      this.emit();
      return false;
    }
  }

  attachPreview(host: HTMLElement | null): void {
    this.previewHost = host;
    this.syncPreviewElement();
  }

  private syncPreviewElement(): void {
    if (this.previewVideo !== null) {
      this.previewVideo.srcObject = null;
      this.previewVideo.remove();
      this.previewVideo = null;
    }
    if (this.previewHost === null) return;
    if (this.stream === null || this.status !== "ready") {
      this.previewHost.replaceChildren();
      return;
    }
    const pv = document.createElement("video");
    pv.className = "webcam-preview";
    pv.muted = true;
    pv.playsInline = true;
    pv.autoplay = true;
    pv.srcObject = this.stream;
    void pv.play().catch(() => {});
    this.previewVideo = pv;
    this.previewHost.replaceChildren(pv);
  }

  private releaseStreamOnly(): void {
    if (this.previewVideo !== null) {
      this.previewVideo.srcObject = null;
      this.previewVideo.remove();
      this.previewVideo = null;
    }
    if (this.video !== null) {
      this.video.srcObject = null;
      this.video = null;
    }
    if (this.stream !== null) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
  }

  stop(): void {
    this.seq += 1;
    this.releaseStreamOnly();
    const changed = this.status !== "off" || this.error !== "";
    this.status = "off";
    this.error = "";
    this.deviceLabel = "";
    if (this.previewHost !== null) this.previewHost.replaceChildren();
    if (changed) this.emit();
  }

  private emit(): void {
    this.onChange(this.getInfo(), this.getVideo());
  }
}

// ── Media Device Enumeration ─────────────────────────────────────────────────

export interface EnumeratedDevices {
  outputs: MediaDeviceInfo[];
  inputs: MediaDeviceInfo[];
  cameras: MediaDeviceInfo[];
  sinkSupported: boolean;
}

export async function enumerateStudioDevices(): Promise<EnumeratedDevices> {
  const sinkSupported =
    typeof AudioContext !== "undefined" && "setSinkId" in AudioContext.prototype;
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return { outputs: [], inputs: [], cameras: [], sinkSupported };
  }
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return {
      outputs: all.filter((d) => d.kind === "audiooutput" && d.deviceId !== ""),
      inputs: all.filter((d) => d.kind === "audioinput" && d.deviceId !== ""),
      cameras: all.filter((d) => d.kind === "videoinput" && d.deviceId !== ""),
      sinkSupported,
    };
  } catch {
    return { outputs: [], inputs: [], cameras: [], sinkSupported };
  }
}

// ── MIDI fields of the dock, the MIDI panel and the settings ─────────────────

/** Picks the port of a MIDI clock, from the ports that are on. */
export function clockField(
  midi: MidiBridge,
  way: "in" | "out",
  label: string,
  onPick: (port: string) => void,
  extraClass = "",
): HTMLElement {
  const select = document.createElement("select");
  select.setAttribute("aria-label", label);
  const offer = (value: string, text: string) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    select.append(option);
  };
  const ports = midi.clockPorts(way);
  const port = way === "in" ? midi.getClockIn() : midi.getClockOut();
  offer("", "none");
  for (const name of ports) offer(name, name);
  if (port !== "" && !ports.includes(port)) offer(port, `${port} (offline)`);
  select.value = port;
  select.addEventListener("change", () => onPick(select.value));
  return selectField(select, extraClass);
}

/** Takes a MIDI output offset in milliseconds. An empty field stands for `empty`. */
export function offsetField(
  label: string,
  ms: number | undefined,
  empty: number,
  onChange: (ms: number | undefined) => void,
): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "number";
  input.className = "sheet-input dd-offset";
  input.min = String(-MAX_OFFSET_MS);
  input.max = String(MAX_OFFSET_MS);
  input.placeholder = String(empty);
  input.value = String(ms ?? "");
  input.title = "Milliseconds. A negative number sends earlier.";
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => {
    const next = readOffset(input.valueAsNumber);
    input.value = String(next ?? "");
    onChange(next);
  });
  return input;
}

// ── Bottom-Left Rustel Studio Audio & Devices Dock ───────────────────────────

export interface DeviceDockHost {
  getIoPrefs(): IoPrefs;
  onUpdateIoPrefs(patch: Partial<IoPrefs>): void;
  getUserPrefs(): UserPrefs;
  onUpdateUserPrefs(patch: Partial<UserPrefs>): void;
  getTelemetry(): Telemetry | null;
  getMidiBridge(): MidiBridge | null;
  getMidiInfo(): {
    state: MidiState;
    outputs: MidiDeviceInfo[];
    inputs: MidiDeviceInfo[];
    selectedOut: string | null;
  };
  onEnableMidi(): void;
  onMidiPanic(): void;
  onRefreshMidiUi(): void;
  getRecorder(): StudioRecorder;
  getPerfRecorder(): PerformanceRecorder;
  onToggleRecPerf(): void;
  onToggleRecTake(): void;
  onToggleRecSample(): void;
  onReplayTape(tape: PerformanceTape): void;
  onDownloadTape(tape: PerformanceTape): void;
  onDeleteTape(id: number): void;
  onImportTape(): void;
  onInsertTake(take: RecordedTake): void;
  onAuditionTake(take: RecordedTake): void;
  onDownloadTake(take: RecordedTake): void;
  getWebcam(): WebcamManager;
  onInsertCamSnippet(): void;
  onInsertGamepad(at: number): void;
  onOpenMemory(): void;
  onResetAudio(): void;
  onOpenMidiPanel(): void;
  onOpenSettings(tab?: string): void;
}

const TABS: readonly [DeviceDockTab, string][] = [
  ["audio-out", "audio out"],
  ["audio-in", "record / in"],
  ["midi", "midi"],
  ["gamepad", "gamepad"],
  ["camera", "camera"],
];

export class DeviceDockPopover {
  private readonly host: DeviceDockHost;
  private el: HTMLDivElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private tabBtns = new Map<DeviceDockTab, HTMLButtonElement>();
  private activeTab: DeviceDockTab = "audio-out";
  private openState = false;
  /** What had the keyboard before the dock. */
  private from: Element | null = null;
  private devices: EnumeratedDevices = {
    outputs: [],
    inputs: [],
    cameras: [],
    sinkSupported: false,
  };
  private recPerfBtn: HTMLButtonElement | null = null;
  private recTakeBtn: HTMLButtonElement | null = null;
  private recSampleBtn: HTMLButtonElement | null = null;
  private micCanvas: HTMLCanvasElement | null = null;
  private latencyEl: HTMLElement | null = null;
  private midiInLed: HTMLElement | null = null;
  private midiOutLed: HTMLElement | null = null;
  /** What a player holds on each gamepad, by its place. */
  private readonly padStates = new Map<number, HTMLElement>();
  private sinkError: string | null = null;

  constructor(host: DeviceDockHost) {
    this.host = host;
    if (typeof document !== "undefined") {
      document.addEventListener("pointerdown", this.onDocPointerDown, true);
      window.addEventListener("keydown", this.onWinKeyDown);
      for (const change of ["gamepadconnected", "gamepaddisconnected"]) {
        window.addEventListener(change, () => {
          if (this.activeTab === "gamepad") this.refresh();
        });
      }
    }
  }

  isOpen(): boolean {
    return this.openState;
  }

  getTab(): DeviceDockTab {
    return this.activeTab;
  }

  /** Closes an open dock, or opens it on `tab`. An open dock with another tab changes to it. */
  toggle(tab?: DeviceDockTab): void {
    if (this.openState && (tab === undefined || this.activeTab === tab)) {
      this.close();
      return;
    }
    this.open(tab);
  }

  open(tab: DeviceDockTab = this.activeTab): void {
    if (!this.openState) this.from = document.activeElement;
    this.activeTab = tab;
    this.openState = true;
    this.ensureDom();
    if (this.el !== null) this.el.hidden = false;
    this.syncTabButtons();
    this.renderBody();
    this.tabBtns.get(tab)?.focus();
    void this.refreshDevices();
  }

  /** Closes the dock. The keyboard goes back to what had it, if the dock had it. */
  close(): void {
    if (!this.openState) return;
    this.openState = false;
    const held = this.el?.contains(document.activeElement);
    if (this.el !== null) this.el.hidden = true;
    const { from } = this;
    this.from = null;
    if (held) focusBack(from);
  }

  refresh(): void {
    if (!this.openState) return;
    this.renderBody();
  }

  setSinkError(message: string | null): void {
    this.sinkError = message;
    if (this.openState && this.activeTab === "audio-out") this.renderBody();
  }

  tickLive(): void {
    if (!this.openState) return;
    const perf = this.host.getPerfRecorder();
    const rec = this.host.getRecorder().getState();
    if (this.recPerfBtn !== null) {
      const active = perf.isRecording();
      this.recPerfBtn.textContent = active
        ? `■ Stop performance ${formatRecDuration(Date.now() - perf.getStartedAt())} · ${perf.getCueCount()} cues`
        : "● Record live performance (tape + audio)";
      this.recPerfBtn.classList.toggle("is-rec", active);
    }
    if (this.recTakeBtn !== null) {
      const takeOnly = rec.mode === "take" && !perf.isRecording();
      this.recTakeBtn.textContent = takeOnly
        ? `■ Stop mix take ${formatRecDuration(Date.now() - rec.startedAt)}`
        : "● Record mix take";
      this.recTakeBtn.classList.toggle("is-rec", takeOnly);
    }
    if (this.recSampleBtn !== null) {
      this.recSampleBtn.textContent =
        rec.mode === "sample"
          ? `■ Stop sample ${formatRecDuration(Date.now() - rec.startedAt)}`
          : "● Record sample";
      this.recSampleBtn.classList.toggle("is-rec", rec.mode === "sample");
    }
    if (this.latencyEl !== null) {
      this.latencyEl.textContent = this.formatLatencyLine();
    }
    const bridge = this.host.getMidiBridge();
    if (this.midiInLed !== null && bridge !== null) {
      this.midiInLed.classList.toggle("is-lit", bridge.recentlyActiveIn());
    }
    if (this.midiOutLed !== null && bridge !== null) {
      this.midiOutLed.classList.toggle("is-lit", bridge.recentlyActiveOut());
    }
    if (this.padStates.size > 0) this.showPadStates();
  }

  private showPadStates(): void {
    const pads = gamepads();
    for (const [at, state] of this.padStates) {
      const pad = pads[at];
      if (pad !== null) state.textContent = describeGamepad(pad);
    }
  }

  setInputLevel(peak: number): void {
    const cv = this.micCanvas;
    if (!this.openState || cv === null) return;
    const ctx = cv.getContext("2d");
    if (ctx === null) return;
    const w = cv.width;
    const h = cv.height;
    const cs = getComputedStyle(document.documentElement);
    const track = cs.getPropertyValue("--meter-track").trim() || "#1a1f29";
    const low = cs.getPropertyValue("--ok").trim() || "#50fa7b";
    const warn = cs.getPropertyValue("--warn").trim() || "#f1fa8c";
    const err = cs.getPropertyValue("--error").trim() || "#ff5555";
    ctx.fillStyle = track;
    ctx.fillRect(0, 0, w, h);
    const clamped = Math.max(0, Math.min(1, peak));
    const fillW = Math.round(clamped * w);
    if (fillW > 0) {
      ctx.fillStyle = clamped > 0.9 ? err : clamped > 0.65 ? warn : low;
      ctx.fillRect(0, 0, fillW, h);
    }
  }

  private async refreshDevices(): Promise<void> {
    this.devices = await enumerateStudioDevices();
    if (this.openState) this.renderBody();
  }

  private onDocPointerDown = (e: PointerEvent): void => {
    if (!this.openState || this.el === null) return;
    const t = e.target as Node | null;
    if (t === null) return;
    if (this.el.contains(t)) return;
    const trigger = (t as Element).closest?.("#audio-chip, #midi-chip, #cam-chip, #rec-btn");
    if (trigger) return;
    this.close();
  };

  private onWinKeyDown = (e: KeyboardEvent): void => {
    if (!e.defaultPrevented && this.openState && e.key === "Escape") {
      e.preventDefault();
      this.close();
    }
  };

  private ensureDom(): void {
    if (this.el !== null) return;
    const root = document.createElement("div");
    root.id = "device-dock";
    root.className = "device-dock";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-label", "Audio, MIDI, Gamepad and Camera devices");
    root.hidden = true;

    const head = document.createElement("div");
    head.className = "dd-head";
    const title = document.createElement("span");
    title.className = "dd-title";
    title.textContent = "audio & devices";
    const headBtns = document.createElement("div");
    headBtns.className = "dd-head-acts";
    const settingsBtn = document.createElement("button");
    settingsBtn.type = "button";
    settingsBtn.className = "dd-mini-btn";
    settingsBtn.textContent = "settings";
    settingsBtn.addEventListener("click", () => {
      const targetTab = this.activeTab === "camera" ? "visuals" : "audio";
      this.close();
      this.host.onOpenSettings(targetTab);
    });
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tui-x";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Close device menu");
    closeBtn.addEventListener("click", () => this.close());
    headBtns.append(settingsBtn, closeBtn);
    head.append(title, headBtns);

    const tabs = document.createElement("div");
    tabs.className = "dd-tabs";
    tabs.setAttribute("role", "tablist");
    for (const [id, lbl] of TABS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "dd-tab";
      b.dataset.ddTab = id;
      b.setAttribute("role", "tab");
      b.textContent = lbl;
      b.addEventListener("click", () => {
        this.activeTab = id;
        this.syncTabButtons();
        this.renderBody();
      });
      this.tabBtns.set(id, b);
      tabs.append(b);
    }

    const body = document.createElement("div");
    body.className = "dd-body";
    this.bodyEl = body;

    root.append(head, tabs, body);
    const app = document.getElementById("app") ?? document.body;
    app.append(root);
    this.el = root;
  }

  private syncTabButtons(): void {
    for (const [id, btn] of this.tabBtns) {
      const active = id === this.activeTab;
      btn.setAttribute("aria-selected", String(active));
      btn.classList.toggle("is-active", active);
    }
  }

  private formatLatencyLine(): string {
    const io = this.host.getIoPrefs();
    const t = this.host.getTelemetry();
    const up = this.host.getUserPrefs();
    const sr = t?.sampleRate ?? 48_000;
    const srKhz = `${(sr / 1000).toFixed(1)} kHz`;
    if (io.audioOutputId === "__silent__") return `${srKhz} · output silent (muted)`;
    const frameMs = (128 / Math.max(8000, sr)) * 1000;
    const outMs = t?.outLatencyMs !== undefined ? t.outLatencyMs : frameMs;
    const lim = up.limiterOn && !up.limiterBypass ? " + limiter" : " (direct)";
    return `${srKhz} · out ${outMs.toFixed(1)} ms · 128 frames${lim}`;
  }

  private renderBody(): void {
    if (this.bodyEl !== null) keepFocus(this.bodyEl, () => this.drawBody());
  }

  private drawBody(): void {
    const body = this.bodyEl;
    if (body === null) return;
    this.recPerfBtn = null;
    this.recTakeBtn = null;
    this.recSampleBtn = null;
    this.micCanvas = null;
    this.latencyEl = null;
    this.midiInLed = null;
    this.midiOutLed = null;
    this.padStates.clear();
    body.replaceChildren();

    if (this.activeTab === "audio-out") this.renderAudioOut(body);
    else if (this.activeTab === "audio-in") this.renderAudioIn(body);
    else if (this.activeTab === "midi") this.renderMidi(body);
    else if (this.activeTab === "gamepad") this.renderGamepads(body);
    else this.renderCamera(body);
  }

  private renderAudioOut(body: HTMLElement): void {
    const io = this.host.getIoPrefs();
    const up = this.host.getUserPrefs();

    const outHead = document.createElement("div");
    outHead.className = "dd-sec-row";
    const outLbl = document.createElement("span");
    outLbl.className = "dd-sec-lbl";
    outLbl.textContent = "output device";
    const refBtn = document.createElement("button");
    refBtn.type = "button";
    refBtn.className = "dd-mini-btn";
    refBtn.textContent = "refresh";
    refBtn.addEventListener("click", () => void this.refreshDevices());
    outHead.append(outLbl, refBtn);
    body.append(outHead);

    const list = document.createElement("div");
    list.className = "dd-list";
    const entries: { id: string; label: string; tag?: string }[] = [
      { id: "", label: "Default (System Output)" },
    ];
    if (this.devices.sinkSupported) {
      for (let i = 0; i < this.devices.outputs.length; i += 1) {
        const d = this.devices.outputs[i];
        if (d.deviceId === "default") continue;
        entries.push({ id: d.deviceId, label: d.label || `Audio Output ${i + 1}` });
      }
    }
    entries.push({ id: "__silent__", label: "Silent (Mute Output)", tag: "muted" });

    for (const item of entries) {
      const btn = document.createElement("button");
      btn.type = "button";
      const active = io.audioOutputId === item.id;
      btn.className = `dd-item${active ? " is-active" : ""}`;
      btn.dataset.sinkId = item.id;
      const mark = document.createElement("span");
      mark.className = "dd-mark";
      mark.textContent = active ? "●" : "○";
      const name = document.createElement("span");
      name.className = "dd-item-name";
      name.textContent = item.label;
      btn.append(mark, name);
      if (item.tag) {
        const tag = document.createElement("span");
        tag.className = "dd-tag";
        tag.textContent = item.tag;
        btn.append(tag);
      }
      btn.addEventListener("click", () => {
        this.sinkError = null;
        this.host.onUpdateIoPrefs({ audioOutputId: item.id });
        this.renderBody();
      });
      list.append(btn);
    }
    body.append(list);

    if (this.sinkError !== null) {
      const err = document.createElement("div");
      err.className = "dd-hint is-err";
      err.setAttribute("role", "alert");
      err.textContent = this.sinkError;
      body.append(err);
    }

    if (!this.devices.sinkSupported) {
      const note = document.createElement("div");
      note.className = "dd-hint";
      note.textContent = "Output routing uses OS default in this browser (Silent still works).";
      body.append(note);
    }

    const limRow = document.createElement("div");
    limRow.className = "dd-inline-row";
    const limBtn = document.createElement("button");
    limBtn.type = "button";
    limBtn.className = "dd-toggle-chip";
    const limActive = up.limiterOn && !up.limiterBypass;
    limBtn.setAttribute("aria-pressed", String(limActive));
    limBtn.textContent = limActive ? `limiter: ${up.limiterChar}` : "limiter: off";
    limBtn.addEventListener("click", () => {
      const next = !(up.limiterOn && !up.limiterBypass);
      this.host.onUpdateUserPrefs({ limiterOn: next, limiterBypass: false });
      this.renderBody();
    });
    const memBtn = document.createElement("button");
    memBtn.type = "button";
    memBtn.className = "dd-mini-btn";
    memBtn.textContent = "memory & dsp";
    memBtn.addEventListener("click", () => {
      this.close();
      this.host.onOpenMemory();
    });
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "dd-mini-btn";
    resetBtn.dataset.audioReset = "1";
    resetBtn.textContent = "reset audio";
    resetBtn.title = "Rebuild audio engine and unlock mobile sound without reloading";
    resetBtn.addEventListener("click", () => {
      this.close();
      this.host.onResetAudio();
    });
    limRow.append(limBtn, memBtn, resetBtn);
    body.append(limRow);

    const lat = document.createElement("div");
    lat.className = "dd-latency";
    lat.textContent = this.formatLatencyLine();
    this.latencyEl = lat;
    body.append(lat);
  }

  private renderAudioIn(body: HTMLElement): void {
    const io = this.host.getIoPrefs();
    const recorder = this.host.getRecorder();
    const perf = this.host.getPerfRecorder();
    const rec = recorder.getState();
    const perfOn = perf.isRecording();

    const perfBtn = document.createElement("button");
    perfBtn.type = "button";
    perfBtn.className = `dd-rec-btn dd-rec-perf${perfOn ? " is-rec" : ""}`;
    perfBtn.dataset.recAction = "perf";
    perfBtn.textContent = perfOn
      ? `■ Stop performance ${formatRecDuration(Date.now() - perf.getStartedAt())} · ${perf.getCueCount()} cues`
      : "● Record live performance (tape + audio)";
    perfBtn.title =
      "Record live performance tape (code, sliders, mixer, lanes) + stereo audio WAV (Ctrl+Shift+P)";
    perfBtn.addEventListener("click", () => this.host.onToggleRecPerf());
    this.recPerfBtn = perfBtn;
    body.append(perfBtn);

    const recRow = document.createElement("div");
    recRow.className = "dd-rec-actions";

    const sampleBtn = document.createElement("button");
    sampleBtn.type = "button";
    sampleBtn.className = `dd-rec-btn${rec.mode === "sample" ? " is-rec" : ""}`;
    sampleBtn.dataset.recAction = "sample";
    sampleBtn.textContent =
      rec.mode === "sample"
        ? `■ Stop sample ${formatRecDuration(Date.now() - rec.startedAt)}`
        : "● Record sample";
    sampleBtn.title = "Record microphone or line-in sample into recordings bank (Ctrl+H)";
    sampleBtn.addEventListener("click", () => this.host.onToggleRecSample());
    this.recSampleBtn = sampleBtn;

    const takeOnly = rec.mode === "take" && !perfOn;
    const takeBtn = document.createElement("button");
    takeBtn.type = "button";
    takeBtn.className = `dd-rec-btn${takeOnly ? " is-rec" : ""}`;
    takeBtn.dataset.recAction = "take";
    takeBtn.textContent = takeOnly
      ? `■ Stop mix take ${formatRecDuration(Date.now() - rec.startedAt)}`
      : "● Record mix take";
    takeBtn.title = "Record live stereo DSP output take (Ctrl+Shift+R)";
    takeBtn.addEventListener("click", () => this.host.onToggleRecTake());
    this.recTakeBtn = takeBtn;

    recRow.append(sampleBtn, takeBtn);
    body.append(recRow);

    const meterRow = document.createElement("div");
    meterRow.className = "dd-meter-row";
    const mLbl = document.createElement("span");
    mLbl.className = "dd-hint";
    mLbl.textContent = "in level";
    const cv = document.createElement("canvas");
    cv.className = "mic-meter-cv";
    cv.width = 180;
    cv.height = 10;
    this.micCanvas = cv;
    meterRow.append(mLbl, cv);
    body.append(meterRow);
    this.setInputLevel(0);

    const inHead = document.createElement("div");
    inHead.className = "dd-sec-row";
    const inLbl = document.createElement("span");
    inLbl.className = "dd-sec-lbl";
    inLbl.textContent = "audio input (mic / line-in)";
    const refBtn = document.createElement("button");
    refBtn.type = "button";
    refBtn.className = "dd-mini-btn";
    refBtn.textContent = "refresh";
    refBtn.addEventListener("click", () => void this.refreshDevices());
    inHead.append(inLbl, refBtn);
    body.append(inHead);

    const sel = document.createElement("select");
    sel.setAttribute("aria-label", "Audio input device");
    const defOpt = document.createElement("option");
    defOpt.value = "";
    defOpt.textContent = "Default Microphone";
    sel.append(defOpt);
    for (let i = 0; i < this.devices.inputs.length; i += 1) {
      const d = this.devices.inputs[i];
      if (d.deviceId === "default") continue;
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = d.label || `Audio Input ${i + 1}`;
      sel.append(opt);
    }
    const noneOpt = document.createElement("option");
    noneOpt.value = "__none__";
    noneOpt.textContent = "None (Input Disabled)";
    sel.append(noneOpt);
    sel.value = io.audioInputId;
    sel.addEventListener("change", () => {
      this.host.onUpdateIoPrefs({ audioInputId: sel.value });
    });
    body.append(selectField(sel, "dd-select"));

    const optRow = document.createElement("div");
    optRow.className = "dd-inline-row";
    const rawBtn = document.createElement("button");
    rawBtn.type = "button";
    rawBtn.className = "dd-toggle-chip";
    rawBtn.setAttribute("aria-pressed", String(io.audioInputRaw));
    rawBtn.textContent = io.audioInputRaw ? "raw input: on" : "raw input: off";
    rawBtn.title = "Disable browser echo cancellation, noise suppression, and auto gain control";
    rawBtn.addEventListener("click", () => {
      this.host.onUpdateIoPrefs({ audioInputRaw: !io.audioInputRaw });
      this.renderBody();
    });

    const trimBtn = document.createElement("button");
    trimBtn.type = "button";
    trimBtn.className = "dd-toggle-chip";
    trimBtn.setAttribute("aria-pressed", String(io.trimRecordings));
    trimBtn.textContent = io.trimRecordings ? "trim silence: on" : "trim silence: off";
    trimBtn.addEventListener("click", () => {
      this.host.onUpdateIoPrefs({ trimRecordings: !io.trimRecordings });
      this.renderBody();
    });
    optRow.append(rawBtn, trimBtn);
    body.append(optRow);

    const tapes = perf.getTapes();
    const perfHdr = document.createElement("div");
    perfHdr.className = "dd-sec-row";
    const perfLbl = document.createElement("span");
    perfLbl.className = "dd-sec-lbl";
    perfLbl.textContent =
      tapes.length > 0 ? `live performances (${tapes.length})` : "live performances";
    const impBtn = document.createElement("button");
    impBtn.type = "button";
    impBtn.className = "dd-mini-btn";
    impBtn.textContent = "import tape";
    impBtn.addEventListener("click", () => this.host.onImportTape());
    perfHdr.append(perfLbl, impBtn);
    body.append(perfHdr);

    if (tapes.length > 0) {
      const tList = document.createElement("div");
      tList.className = "dd-list";
      for (const tape of tapes) {
        const row = document.createElement("div");
        row.className = "dd-take-row";
        const info = document.createElement("span");
        info.className = "dd-item-name";
        info.textContent = `${tape.name} · ${formatRecDuration(tape.durationMs)} · ${tape.cues.length}c`;
        const repBtn = document.createElement("button");
        repBtn.type = "button";
        repBtn.className = "dd-mini-btn";
        repBtn.textContent = "▶ replay";
        repBtn.addEventListener("click", () => {
          this.close();
          this.host.onReplayTape(tape);
        });
        const tapeBtn = document.createElement("button");
        tapeBtn.type = "button";
        tapeBtn.className = "dd-mini-btn";
        tapeBtn.textContent = "↓ tape";
        tapeBtn.addEventListener("click", () => this.host.onDownloadTape(tape));
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "dd-mini-btn";
        delBtn.textContent = "×";
        delBtn.setAttribute("aria-label", `Delete performance ${tape.name}`);
        delBtn.addEventListener("click", () => {
          this.host.onDeleteTape(tape.id);
          this.renderBody();
        });
        row.append(info, repBtn, tapeBtn, delBtn);
        tList.append(row);
      }
      body.append(tList);
    }

    const takes = recorder.getTakes();
    const takeHdr = document.createElement("div");
    takeHdr.className = "dd-sec-lbl";
    takeHdr.textContent =
      takes.length > 0 ? `session recordings (${takes.length})` : "session recordings";
    body.append(takeHdr);

    if (takes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "dd-hint";
      empty.textContent =
        'Recorded takes and samples register into s("recordings:0"), s("recordings:1"), ... and can be downloaded as WAV.';
      body.append(empty);
      return;
    }

    const list = document.createElement("div");
    list.className = "dd-list";
    for (const take of takes) {
      const row = document.createElement("div");
      row.className = "dd-take-row";
      const info = document.createElement("span");
      info.className = "dd-item-name";
      info.textContent = `${take.sound}:${take.variant} · ${take.durationSecs.toFixed(1)}s · ${take.kind}`;
      const insBtn = document.createElement("button");
      insBtn.type = "button";
      insBtn.className = "dd-mini-btn";
      insBtn.textContent = "insert";
      insBtn.addEventListener("click", () => this.host.onInsertTake(take));
      const playBtn = document.createElement("button");
      playBtn.type = "button";
      playBtn.className = "dd-mini-btn";
      playBtn.textContent = "▶";
      playBtn.setAttribute("aria-label", `Audition ${take.sound}:${take.variant}`);
      playBtn.addEventListener("click", () => this.host.onAuditionTake(take));
      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "dd-mini-btn";
      dlBtn.textContent = "↓ wav";
      dlBtn.addEventListener("click", () => this.host.onDownloadTake(take));
      row.append(info, insBtn, playBtn, dlBtn);
      list.append(row);
    }
    body.append(list);
  }

  private renderMidi(body: HTMLElement): void {
    const io = this.host.getIoPrefs();
    const info = this.host.getMidiInfo();
    const bridge = this.host.getMidiBridge();

    if (info.state === "unsupported") {
      const p = document.createElement("div");
      p.className = "dd-hint";
      p.textContent = "Web MIDI API is not available in this browser context.";
      body.append(p);
      return;
    }

    if (info.state !== "ready") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tui-act is-accent";
      btn.textContent = info.state === "denied" ? "[retry web midi]" : "[enable web midi]";
      btn.addEventListener("click", () => this.host.onEnableMidi());
      body.append(btn);

      const hint = document.createElement("div");
      hint.className = "dd-hint";
      hint.textContent =
        "Enable Web MIDI to configure MIDI controllers, per-port In/Out routing, and 24 PPQN MIDI Clock Sync In/Out.";
      body.append(hint);
      return;
    }

    const inSet = new Set(info.inputs.map((i) => i.name));
    const outSet = new Set(info.outputs.map((o) => o.name));
    const names = [...new Set([...inSet, ...outSet])].sort((a, b) => a.localeCompare(b));
    const portOffsets: HTMLInputElement[] = [];

    const devLbl = document.createElement("div");
    devLbl.className = "dd-sec-lbl";
    devLbl.textContent = "midi ports (in / out / offset ms)";
    body.append(devLbl);

    if (names.length === 0) {
      const empty = document.createElement("div");
      empty.className = "dd-hint";
      empty.textContent = "No MIDI devices detected. Connect a controller or virtual MIDI port.";
      body.append(empty);
    } else {
      const tbl = document.createElement("div");
      tbl.className = "dd-midi-tbl";
      for (const name of names) {
        const row = document.createElement("div");
        row.className = "dd-midi-row";
        const nm = document.createElement("span");
        nm.className = "dd-item-name";
        nm.textContent = name;
        row.append(nm);

        const mkPortToggle = (dir: "in" | "out", exists: boolean) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "dd-port-chk";
          if (!exists) {
            btn.disabled = true;
            btn.textContent = `${dir} -`;
            return btn;
          }
          const enabled =
            dir === "in"
              ? (bridge?.isInputEnabled(name) ?? !io.midiInDisabled.includes(name))
              : (bridge?.isOutputEnabled(name) ?? !io.midiOutDisabled.includes(name));
          btn.setAttribute("aria-pressed", String(enabled));
          btn.textContent = `${dir} ${enabled ? "✓" : "○"}`;
          btn.addEventListener("click", () => {
            if (bridge === null) return;
            if (dir === "in") bridge.toggleInput(name);
            else bridge.toggleOutput(name);
            const dis = bridge.getDisabledPorts();
            this.host.onUpdateIoPrefs({
              midiInDisabled: dis.inDisabled,
              midiOutDisabled: dis.outDisabled,
            });
            this.host.onRefreshMidiUi();
            this.renderBody();
          });
          return btn;
        };

        const offset = offsetField(
          `Offset of ${name}`,
          io.midiPortOffsets[name],
          io.midiOffsetMs,
          (ms) => {
            const { [name]: _, ...others } = io.midiPortOffsets;
            this.host.onUpdateIoPrefs({
              midiPortOffsets: ms === undefined ? others : { ...others, [name]: ms },
            });
          },
        );
        offset.disabled = !outSet.has(name);
        portOffsets.push(offset);
        row.append(
          mkPortToggle("in", inSet.has(name)),
          mkPortToggle("out", outSet.has(name)),
          offset,
        );
        tbl.append(row);
      }
      body.append(tbl);
    }

    const syncLbl = document.createElement("div");
    syncLbl.className = "dd-sec-lbl";
    syncLbl.textContent = "midi clock sync (24 ppqn)";
    body.append(syncLbl);

    if (bridge !== null) {
      const labelled = (label: string, field: HTMLElement) => {
        const row = document.createElement("label");
        row.className = "dd-sync-row";
        const name = document.createElement("span");
        name.className = "dd-sync-lbl";
        name.textContent = label;
        row.append(name, field);
        return row;
      };
      const update = (patch: Partial<IoPrefs>) => {
        this.host.onUpdateIoPrefs(patch);
        this.host.onRefreshMidiUi();
      };
      body.append(
        labelled(
          "clock in: its tempo leads the score",
          clockField(
            bridge,
            "in",
            "MIDI clock in",
            (v) => update({ midiClockIn: v }),
            "dd-sync-sel",
          ),
        ),
        labelled(
          "clock out",
          clockField(
            bridge,
            "out",
            "MIDI clock out",
            (v) => update({ midiClockOut: v }),
            "dd-sync-sel",
          ),
        ),
        labelled(
          "output offset in ms (- sends earlier)",
          offsetField("MIDI output offset", io.midiOffsetMs, 0, (ms = 0) => {
            this.host.onUpdateIoPrefs({ midiOffsetMs: ms });
            for (const field of portOffsets) field.placeholder = String(ms);
          }),
        ),
      );
    }

    const foot = document.createElement("div");
    foot.className = "dd-inline-row";
    const leds = document.createElement("span");
    leds.className = "dd-midi-leds";
    const inLed = document.createElement("span");
    inLed.className = `dd-led${bridge?.recentlyActiveIn() ? " is-lit" : ""}`;
    inLed.textContent = "IN";
    const outLed = document.createElement("span");
    outLed.className = `dd-led${bridge?.recentlyActiveOut() ? " is-lit" : ""}`;
    outLed.textContent = "OUT";
    this.midiInLed = inLed;
    this.midiOutLed = outLed;
    leds.append(inLed, outLed);

    const panicBtn = document.createElement("button");
    panicBtn.type = "button";
    panicBtn.className = "dd-mini-btn";
    panicBtn.textContent = "all notes off";
    panicBtn.addEventListener("click", () => this.host.onMidiPanic());

    const panelBtn = document.createElement("button");
    panelBtn.type = "button";
    panelBtn.className = "dd-mini-btn";
    panelBtn.textContent = "midi panel";
    panelBtn.addEventListener("click", () => {
      this.close();
      this.host.onOpenMidiPanel();
    });

    foot.append(leds, panicBtn, panelBtn);
    body.append(foot);
  }

  private renderGamepads(body: HTMLElement): void {
    const label = document.createElement("div");
    label.className = "dd-sec-lbl";
    label.textContent = "gamepads";
    body.append(label);

    const list = document.createElement("div");
    list.className = "dd-list";
    for (const [at, pad] of gamepads().entries()) {
      if (pad === null) continue;
      const row = document.createElement("div");
      row.className = "dd-take-row";
      const info = document.createElement("span");
      info.className = "dd-item-name";
      const name = document.createElement("div");
      name.textContent = pad.id;
      const state = document.createElement("div");
      state.className = "dd-hint";
      this.padStates.set(at, state);
      info.append(name, state);
      const insert = document.createElement("button");
      insert.type = "button";
      insert.className = "dd-mini-btn";
      insert.textContent = `insert gamepad(${at})`;
      insert.addEventListener("click", () => {
        this.host.onInsertGamepad(at);
        this.close();
      });
      row.append(info, insert);
      list.append(row);
    }
    this.showPadStates();

    const hint = document.createElement("div");
    hint.className = "dd-hint";
    hint.textContent =
      this.padStates.size > 0
        ? "Read a button with gamepad(0).a, its toggle with .tglA and a stick with .x1."
        : "No gamepad yet. Connect one, then press a button on it.";
    body.append(list, hint);
  }

  private renderCamera(body: HTMLElement): void {
    const io = this.host.getIoPrefs();
    const cam = this.host.getWebcam().getInfo();

    const topRow = document.createElement("div");
    topRow.className = "dd-inline-row";
    const lbl = document.createElement("span");
    lbl.className = "dd-sec-lbl";
    lbl.textContent = "hydra webcam (s0.initCam)";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "dd-toggle-chip";
    toggle.dataset.camToggle = "1";
    toggle.setAttribute("aria-pressed", String(io.hydraWebcam));
    toggle.textContent = io.hydraWebcam ? "camera: on" : "camera: off";
    toggle.addEventListener("click", () => {
      this.host.onUpdateIoPrefs({ hydraWebcam: !io.hydraWebcam });
      this.renderBody();
    });
    topRow.append(lbl, toggle);
    body.append(topRow);

    const status = document.createElement("div");
    status.className = `dd-cam-status is-${cam.status}`;
    status.textContent =
      cam.status === "ready"
        ? `● live · ${cam.deviceLabel}`
        : cam.status === "opening"
          ? "opening camera..."
          : cam.status === "error"
            ? `error · ${cam.error}`
            : "camera off (privacy protected)";
    body.append(status);

    const hint = document.createElement("div");
    hint.className = "dd-hint";
    hint.textContent =
      "Hydra is built-in (await initHydra() is optional). Use s0.initCam() + src(s0).out() in your score.";
    body.append(hint);

    const devHead = document.createElement("div");
    devHead.className = "dd-sec-row";
    const devLbl = document.createElement("span");
    devLbl.className = "dd-sec-lbl";
    devLbl.textContent = "camera device";
    const refBtn = document.createElement("button");
    refBtn.type = "button";
    refBtn.className = "dd-mini-btn";
    refBtn.textContent = "refresh";
    refBtn.addEventListener("click", () => void this.refreshDevices());
    devHead.append(devLbl, refBtn);
    body.append(devHead);

    const sel = document.createElement("select");
    sel.setAttribute("aria-label", "Camera device");
    const defOpt = document.createElement("option");
    defOpt.value = "";
    defOpt.textContent = "Default Camera";
    sel.append(defOpt);
    for (let i = 0; i < this.devices.cameras.length; i += 1) {
      const d = this.devices.cameras[i];
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = d.label || `Camera ${i + 1}`;
      sel.append(opt);
    }
    sel.value = io.webcamDeviceId;
    sel.addEventListener("change", () => {
      this.host.onUpdateIoPrefs({ webcamDeviceId: sel.value });
    });
    body.append(selectField(sel, "dd-select"));

    const acts = document.createElement("div");
    acts.className = "dd-inline-row";
    const snipBtn = document.createElement("button");
    snipBtn.type = "button";
    snipBtn.className = "dd-mini-btn";
    snipBtn.textContent = "insert s0.initCam()";
    snipBtn.addEventListener("click", () => {
      this.host.onInsertCamSnippet();
      this.close();
    });
    const setBtn = document.createElement("button");
    setBtn.type = "button";
    setBtn.className = "dd-mini-btn";
    setBtn.textContent = "visuals settings";
    setBtn.addEventListener("click", () => {
      this.close();
      this.host.onOpenSettings("visuals");
    });
    acts.append(snipBtn, setBtn);
    body.append(acts);
  }
}
