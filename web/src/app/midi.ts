// Web MIDI API input/output bridge with explicit state machine.
// Schedules `.midi()` trace events synced to audio clock and forwards incoming
// controls and keys to the engine Worker for `midin()` and `midikeys()`. Works
// in Chrome and Firefox.

import type { TraceEvent } from "../protocol.ts";
import { ClockIn, PULSES_PER_CYCLE } from "./midi-clock.ts";

export type MidiState = "unsupported" | "idle" | "ready" | "denied";

const READS_MIDI = /\bmidi(in|keys)\b/;
/** How long before its time a clock pulse goes to the port. */
const CLOCK_AHEAD_MS = 60;
/** Pulses this late stay out: the page slept. Later ones go out at once, so the hardware
 * keeps its place. */
const CLOCK_LOST_MS = 1000;

export interface MidiDeviceInfo {
  id: string;
  name: string;
}

export interface MidiCallbacks {
  onStateChange(state: MidiState, outputs: MidiDeviceInfo[], inputs: MidiDeviceInfo[]): void;
  /** A key or a control moved, as the engine takes it. `names` has an input on each line. */
  onInput(names: string, move: number): void;
  /** The tempo that a clock in asks for, or the one of the score when that clock ends. */
  onClockCps?(cps: number): void;
  /** Why the notes of a score reach no port, one time until the next stop, or
   * why it hears no input. */
  onSilent?(reason: string): void;
}

export class MidiBridge {
  private readonly cb: MidiCallbacks;
  private state: MidiState;
  private access: MIDIAccess | null = null;
  private opening: Promise<boolean> | undefined;
  private unsent = "";
  private selectedOutputId: string | null = null;
  private defaultOutput: MIDIOutput | null = null;
  private outputList: MIDIOutput[] = [];
  private outputNamesLower: string[] = [];
  private readonly selectorCache = new Map<string, MIDIOutput | null>();
  private inputNames = "";
  /** The last move of each control, for a score that starts after it. */
  private readonly controls = new Map<number, number>();
  private readonly inDisabled = new Set<string>();
  private readonly outDisabled = new Set<string>();
  /** Milliseconds that a message waits past its time. A negative number sends it earlier. */
  private offsetMs = 0;
  private portOffsets = new Map<string, number>();
  private clockInPort = "";
  private readonly clockIn: ClockIn;
  private echoTold = false;
  private clockOutPort = "";
  private clockOutPlaying = false;
  private clockOutCps = 0.5;
  private clockOutTimer: ReturnType<typeof setInterval> | undefined;
  private clockOutStartMs = Number.NEGATIVE_INFINITY;
  private clockOutNextMs = 0;
  private readonly msg1 = new Uint8Array(1);
  private readonly msg3 = new Uint8Array(3);
  private lastInActivity = 0;
  private lastOutActivity = 0;

  constructor(callbacks: MidiCallbacks) {
    this.cb = callbacks;
    this.clockIn = new ClockIn({
      onTempo: (cps) => callbacks.onClockCps?.(cps),
      onEcho: () => {
        if (!this.echoTold) {
          callbacks.onSilent?.("The clock in is the clock out of this app. It sets no tempo.");
        }
        this.echoTold = true;
      },
    });
    this.state =
      typeof navigator !== "undefined" && "requestMIDIAccess" in navigator ? "idle" : "unsupported";
  }

  getState(): MidiState {
    return this.state;
  }

  getSelectedOutputId(): string | null {
    return this.selectedOutputId;
  }

  setSelectedOutput(id: string | null): void {
    this.selectedOutputId = id;
    this.syncDefaultOutput();
    this.selectorCache.clear();
  }

  private syncDefaultOutput(): void {
    if (this.access === null) {
      this.defaultOutput = null;
      return;
    }
    const chosen =
      this.selectedOutputId !== null
        ? (this.access.outputs.get(this.selectedOutputId) ?? null)
        : null;
    if (chosen !== null && this.isOutputEnabled(chosen.name || chosen.id)) {
      this.defaultOutput = chosen;
      return;
    }
    this.defaultOutput = this.outputList.find((o) => this.isOutputEnabled(o.name || o.id)) ?? null;
  }

  setDisabledPorts(inOff: readonly string[], outOff: readonly string[]): void {
    this.inDisabled.clear();
    for (const n of inOff) if (n) this.inDisabled.add(n);
    this.outDisabled.clear();
    for (const n of outOff) if (n) this.outDisabled.add(n);
    this.selectorCache.clear();
    this.syncDefaultOutput();
  }

  getDisabledPorts(): { inDisabled: string[]; outDisabled: string[] } {
    return {
      inDisabled: [...this.inDisabled],
      outDisabled: [...this.outDisabled],
    };
  }

  isInputEnabled(name: string): boolean {
    return !this.inDisabled.has(name);
  }

  isOutputEnabled(name: string): boolean {
    return !this.outDisabled.has(name);
  }

  toggleInput(name: string): boolean {
    if (this.inDisabled.has(name)) {
      this.inDisabled.delete(name);
      return true;
    }
    this.inDisabled.add(name);
    return false;
  }

  toggleOutput(name: string): boolean {
    const enabled = this.outDisabled.has(name);
    if (enabled) this.outDisabled.delete(name);
    else this.outDisabled.add(name);
    this.selectorCache.clear();
    this.syncDefaultOutput();
    return enabled;
  }

  getClockIn(): string {
    return this.clockInPort;
  }

  setClockIn(portName: string): void {
    this.clockInPort = portName;
    this.echoTold = false;
    this.clockIn.reset();
  }

  /** Takes the tempo of a new score. A clock in that runs stays in front of it. */
  setScoreTempo(cps: number): void {
    this.clockIn.setScoreTempo(cps);
  }

  /** The names of the ports that a clock can use: the ones the user left on. */
  clockPorts(way: "in" | "out"): string[] {
    const ports = way === "in" ? this.access?.inputs : this.access?.outputs;
    const off = way === "in" ? this.inDisabled : this.outDisabled;
    const names = [...(ports?.values() ?? [])].map((port) => port.name || port.id);
    return [...new Set(names)].filter((name) => !off.has(name));
  }

  /** The offset of all outputs, and of single outputs in its place. */
  setOffsets(ms: number, ports: Readonly<Record<string, number>>): void {
    this.offsetMs = ms;
    this.portOffsets = new Map(Object.entries(ports));
  }

  private offsetOf(out: MIDIOutput): number {
    return this.portOffsets.get(out.name || out.id) ?? this.offsetMs;
  }

  getClockOut(): string {
    return this.clockOutPort;
  }

  setClockOut(portName: string): void {
    if (this.clockOutPort === portName) return;
    this.echoTold = false;
    if (this.clockOutPlaying) this.stopClockOut(true);
    this.clockOutPort = portName;
    if (this.clockOutPlaying && portName !== "") this.startClockOut();
  }

  /** Follows the transport of the page. With a clock port, the first play opens the ports. */
  setTransportClock(playing: boolean, cps: number): void {
    if (Number.isFinite(cps) && cps > 0) this.clockOutCps = cps;
    const wasPlaying = this.clockOutPlaying;
    this.clockOutPlaying = playing;
    if (playing && !wasPlaying) {
      if (this.clockInPort !== "" || this.clockOutPort !== "") void this.enable();
      this.startClockOut();
    } else if (!playing && wasPlaying) this.stopClockOut(true);
  }

  private resolveClockOut(): MIDIOutput | null {
    if (!this.clockOutPort || this.access === null) return null;
    for (const out of this.outputList) {
      if ((out.name || out.id) === this.clockOutPort) return out;
    }
    return null;
  }

  private sendRealtime(out: MIDIOutput, byte: number, atMs: number): void {
    this.msg1[0] = byte;
    try {
      out.send(this.msg1, atMs);
      this.lastOutActivity = performance.now();
    } catch {}
  }

  private startClockOut(): void {
    clearInterval(this.clockOutTimer);
    this.clockOutTimer = undefined;
    const out = this.resolveClockOut();
    if (!out) return;
    this.clockOutNextMs = performance.now();
    this.clockOutStartMs = this.clockOutNextMs + Math.max(0, this.offsetOf(out));
    this.sendRealtime(out, 0xfa, this.clockOutStartMs); // MIDI Start
    const pump = () => {
      const target = this.resolveClockOut();
      if (!this.clockOutPlaying || !target) {
        this.stopClockOut(false);
        return;
      }
      const stepMs = 1000 / Math.max(0.05, this.clockOutCps * PULSES_PER_CYCLE);
      const offset = this.offsetOf(target);
      const now = performance.now() - offset;
      if (this.clockOutNextMs < now - CLOCK_LOST_MS) this.clockOutNextMs = now;
      let sent = 0;
      while (this.clockOutNextMs <= now + CLOCK_AHEAD_MS && sent < 16) {
        this.sendRealtime(target, 0xf8, this.clockOutNextMs + offset);
        this.clockOutNextMs += stepMs;
        sent += 1;
      }
    };
    pump();
    this.clockOutTimer = setInterval(pump, 25);
  }

  private stopClockOut(sendStop: boolean): void {
    clearInterval(this.clockOutTimer);
    this.clockOutTimer = undefined;
    if (sendStop) {
      const out = this.resolveClockOut();
      // A Stop goes out now, and after a Start that still waits.
      if (out) this.sendRealtime(out, 0xfc, Math.max(performance.now(), this.clockOutStartMs));
    }
  }

  recentlyActive(): boolean {
    const now = performance.now();
    return now - this.lastInActivity < 250 || now - this.lastOutActivity < 250;
  }

  recentlyActiveIn(): boolean {
    return performance.now() - this.lastInActivity < 250;
  }

  recentlyActiveOut(): boolean {
    return performance.now() - this.lastOutActivity < 250;
  }

  async enable(): Promise<boolean> {
    if (this.state === "unsupported") return false;
    if (this.access !== null) return true;
    this.opening ??= this.open();
    const opened = await this.opening;
    this.opening = undefined;
    return opened;
  }

  private async open(): Promise<boolean> {
    try {
      const access = await navigator.requestMIDIAccess({ sysex: false });
      this.access = access;
      this.state = "ready";
      access.onstatechange = () => this.refreshPorts();
      this.refreshPorts();
      return true;
    } catch {
      this.state = "denied";
      this.cb.onStateChange(this.state, [], []);
      return false;
    }
  }

  /** Tells a new score that reads MIDI of the inputs and the controls. As in
   * native rustel, such a score opens the inputs. */
  async greet(score: string): Promise<void> {
    if (!READS_MIDI.test(score)) return;
    if (!(await this.enable())) {
      this.cb.onSilent?.(`midin() and midikeys() hear nothing. ${this.blocked()}`);
      return;
    }
    for (const move of [0, ...this.controls.values()]) this.cb.onInput(this.inputNames, move);
  }

  private syncOutputsFromAccess(): void {
    if (this.access === null) return;
    this.outputList = [];
    this.outputNamesLower = [];
    this.selectorCache.clear();
    for (const out of this.access.outputs.values()) {
      this.outputList.push(out);
      this.outputNamesLower.push((out.name ?? "").toLowerCase());
    }
    this.syncDefaultOutput();
  }

  private refreshPorts(): void {
    if (this.access === null) return;
    this.syncOutputsFromAccess();
    const outputs: MidiDeviceInfo[] = this.outputList.map((out) => ({
      id: out.id,
      name: out.name || out.id,
    }));
    if (
      (this.selectedOutputId === null || !this.access.outputs.has(this.selectedOutputId)) &&
      outputs.length > 0
    ) {
      this.selectedOutputId = outputs[0].id;
      this.syncDefaultOutput();
    } else if (outputs.length === 0) {
      this.selectedOutputId = null;
      this.syncDefaultOutput();
    }
    const inputs: MidiDeviceInfo[] = [];
    for (const input of this.access.inputs.values()) {
      const name = input.name || input.id;
      const line = inputs.push({ id: input.id, name }) - 1;
      input.onmidimessage = (event: MIDIMessageEvent) => this.handleInput(name, line, event);
    }
    const names = inputs.map((input) => input.name).join("\n");
    if (names !== this.inputNames) {
      this.inputNames = names;
      this.controls.clear();
      this.cb.onInput(names, 0);
    }
    if (this.clockOutPlaying) {
      if (this.resolveClockOut() === null) this.stopClockOut(false);
      else if (this.clockOutTimer === undefined) this.startClockOut();
    }
    this.cb.onStateChange(this.state, outputs, inputs);
  }

  private handleInput(portName: string, line: number, event: MIDIMessageEvent): void {
    const data = event.data;
    if (data === null || data.length < 1) return;
    const status = data[0];
    // The realtime messages belong to the clock.
    if (status >= 0xf8) {
      if (this.clockInPort === portName) {
        this.lastInActivity = performance.now();
        this.clockIn.hear(status, event.timeStamp || this.lastInActivity, this.clockOutStartMs);
      }
      return;
    }
    if (!this.isInputEnabled(portName) || data.length < 3) return;
    const kind = status & 0xf0;
    const isKey = kind === 0x90 && data[2] > 0;
    if (kind !== 0xb0 && !isKey) return;
    this.lastInActivity = performance.now();
    const control = (line << 16) | (status << 8) | data[1];
    const move = (control << 8) | data[2];
    if (!isKey) this.controls.set(control, move);
    this.cb.onInput(this.inputNames, move);
  }

  private resolveOutput(portSelector?: string): MIDIOutput | null {
    if (this.access === null) return null;
    if (portSelector === undefined || portSelector === "") {
      return this.defaultOutput;
    }
    const cached = this.selectorCache.get(portSelector);
    if (cached !== undefined) return cached;
    const low = portSelector.toLowerCase();
    const named = this.outputList.filter((_, i) => this.outputNamesLower[i].includes(low));
    const numbered = this.outputList[Number(portSelector)];
    if (named.length === 0 && numbered !== undefined) named.push(numbered);
    // A selector without a port plays on the default one. A port that is off plays nothing.
    let resolved = this.defaultOutput;
    if (named.length > 0) {
      resolved = named.find((out) => this.isOutputEnabled(out.name || out.id)) ?? null;
      if (resolved === null) {
        const port = named[0].name || named[0].id;
        this.cb.onSilent?.(
          `${port} is not enabled for MIDI out. Switch it on in the devices panel.`,
        );
      }
    }
    if (this.selectorCache.size < 64) this.selectorCache.set(portSelector, resolved);
    return resolved;
  }

  /** Why no message leaves the page, or an empty text. */
  private blocked(): string {
    if (this.state === "unsupported") return "This browser has no Web MIDI.";
    if (this.state === "denied") return "The browser gives this page no access to MIDI.";
    if (this.state === "ready" && this.outputList.length === 0) return "There is no MIDI output.";
    return "";
  }

  /**
   * Schedules MIDI note/CC messages from a batch of engine trace events. The
   * first one asks for the ports, as native rustel opens a port on first use.
   */
  scheduleTraces(events: readonly TraceEvent[], nowFrame: number, sampleRate: number): void {
    if (!events.some((ev) => ev.m !== undefined)) return;
    if (this.state === "idle") void this.enable();
    if (this.access !== null && this.outputList.length === 0 && this.access.outputs.size > 0) {
      this.syncOutputsFromAccess();
    }
    const blocked = this.blocked();
    if (blocked !== this.unsent) {
      this.unsent = blocked;
      if (blocked !== "") this.cb.onSilent?.(`midi() sends no message. ${blocked}`);
    }
    if (this.outputList.length === 0) return;
    const nowMs = performance.now();
    const invSrMs = 1000 / sampleRate;
    const msg = this.msg3;
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      const midi = ev.m;
      if (midi === undefined) continue;
      const out = this.resolveOutput(midi.p);
      if (out === null) continue;
      const ch = midi.ch - 1;
      const onTime = nowMs + Math.max(0, (ev.f - nowFrame) * invSrMs + this.offsetOf(out));
      if (midi.cc !== undefined) {
        msg[0] = 0xb0 | ch;
        msg.set(midi.cc, 1);
        try {
          out.send(msg, onTime);
          this.lastOutActivity = nowMs;
        } catch {
          // Ignore disconnected or invalid-timestamp device errors.
        }
      }
      if (midi.n !== undefined) {
        // The end leaves room for the next start of the same note.
        const gateMs = ev.d * invSrMs;
        const durMs = gateMs - Math.min(1, gateMs / 2);
        try {
          msg[0] = 0x90 | ch;
          msg.set(midi.n, 1);
          out.send(msg, onTime);
          msg[0] = 0x80 | ch;
          msg[2] = 0;
          out.send(msg, onTime + durMs);
          this.lastOutActivity = nowMs;
        } catch {
          // Ignore disconnected device errors during live playback.
        }
      }
    }
  }

  /** Sends All Notes Off (CC 123) on every channel of every connected output. */
  panic(): void {
    this.unsent = "";
    if (this.access === null) return;
    if (this.outputList.length === 0 && this.access.outputs.size > 0) {
      this.syncOutputsFromAccess();
    }
    const msg = this.msg3;
    msg[1] = 123;
    msg[2] = 0;
    for (let i = 0; i < this.outputList.length; i += 1) {
      const out = this.outputList[i];
      try {
        (out as { clear?: () => void }).clear?.();
      } catch {
        // Ignore clear() errors on partial drivers.
      }
      for (let ch = 0; ch < 16; ch += 1) {
        msg[0] = 0xb0 | ch;
        try {
          out.send(msg);
        } catch {
          // Ignore disconnected device errors.
        }
      }
    }
  }

  /** Detaches Web MIDI listeners and clears cached port references. */
  dispose(): void {
    this.stopClockOut(true);
    this.clockIn.reset();
    if (this.access !== null) {
      this.access.onstatechange = null;
      if (this.access.inputs) {
        for (const input of this.access.inputs.values()) {
          input.onmidimessage = null;
        }
      }
      this.access = null;
    }
    this.defaultOutput = null;
    this.outputList = [];
    this.outputNamesLower = [];
    this.selectorCache.clear();
  }
}
