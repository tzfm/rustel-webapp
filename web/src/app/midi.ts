// Web MIDI API input/output bridge with explicit state machine.
// Schedules `.midi()` trace events synced to audio clock and forwards incoming
// MIDI CC messages to the engine Worker for `midin()`. Works in Chrome and Firefox.

import type { TraceEvent } from "../protocol.ts";

export type MidiState = "unsupported" | "idle" | "ready" | "denied";

export interface MidiDeviceInfo {
  id: string;
  name: string;
}

export interface MidiCallbacks {
  onStateChange(state: MidiState, outputs: MidiDeviceInfo[], inputs: MidiDeviceInfo[]): void;
  onCcInput(channel: number, cc: number, value: number): void;
}

export class MidiBridge {
  private readonly cb: MidiCallbacks;
  private state: MidiState;
  private access: MIDIAccess | null = null;
  private selectedOutputId: string | null = null;
  private defaultOutput: MIDIOutput | null = null;
  private outputList: MIDIOutput[] = [];
  private outputNamesLower: string[] = [];
  private readonly selectorCache = new Map<string, MIDIOutput | null>();
  private readonly msg3 = new Uint8Array(3);
  private lastActivity = 0;

  constructor(callbacks: MidiCallbacks) {
    this.cb = callbacks;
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
    this.defaultOutput =
      this.selectedOutputId !== null
        ? (this.access.outputs.get(this.selectedOutputId) ?? null)
        : (this.outputList[0] ?? null);
  }

  recentlyActive(): boolean {
    return performance.now() - this.lastActivity < 250;
  }

  async enable(): Promise<boolean> {
    if (this.state === "unsupported") return false;
    if (this.access !== null) return true;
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
      inputs.push({ id: input.id, name: input.name || input.id });
      input.onmidimessage = (event: MIDIMessageEvent) => this.handleInput(event);
    }
    this.cb.onStateChange(this.state, outputs, inputs);
  }

  private handleInput(event: MIDIMessageEvent): void {
    const data = event.data;
    if (data === null || data.length < 3) return;
    const status = data[0];
    const kind = status & 0xf0;
    const channel = (status & 0x0f) + 1;
    if (kind === 0xb0) {
      this.lastActivity = performance.now();
      this.cb.onCcInput(channel, data[1] & 0x7f, data[2] & 0x7f);
    }
  }

  private resolveOutput(portSelector?: string): MIDIOutput | null {
    if (this.access === null) return null;
    if (portSelector === undefined || portSelector === "") {
      return this.defaultOutput;
    }
    const cached = this.selectorCache.get(portSelector);
    if (cached !== undefined) return cached;
    let found: MIDIOutput | null = null;
    const low = portSelector.toLowerCase();
    for (let i = 0; i < this.outputNamesLower.length; i += 1) {
      if (this.outputNamesLower[i].includes(low)) {
        found = this.outputList[i];
        break;
      }
    }
    if (found === null) {
      const idx = Number(portSelector);
      if (Number.isInteger(idx) && idx >= 0 && idx < this.outputList.length) {
        found = this.outputList[idx];
      }
    }
    const resolved = found ?? this.defaultOutput;
    if (this.selectorCache.size < 64) this.selectorCache.set(portSelector, resolved);
    return resolved;
  }

  /** Schedules MIDI note/CC messages from a batch of engine trace events. */
  scheduleTraces(events: readonly TraceEvent[], nowFrame: number, sampleRate: number): void {
    if (this.access === null) return;
    if (this.outputList.length === 0 && this.access.outputs.size > 0) {
      this.syncOutputsFromAccess();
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
      const ch = Math.max(0, Math.min(15, (midi.ch - 1) | 0));
      const deltaMs = (ev.f - nowFrame) * invSrMs;
      const onTime = nowMs + (deltaMs > 0 ? deltaMs : 0);
      if (midi.ccn !== undefined && midi.ccv !== undefined) {
        const ccn = Math.max(0, Math.min(127, Math.round(midi.ccn)));
        const rawCv = midi.ccv <= 1 ? midi.ccv * 127 : midi.ccv;
        const ccv = Math.max(0, Math.min(127, Math.round(rawCv)));
        msg[0] = 0xb0 | ch;
        msg[1] = ccn;
        msg[2] = ccv;
        try {
          out.send(msg, onTime);
          this.lastActivity = nowMs;
        } catch {
          // Ignore disconnected or invalid-timestamp device errors.
        }
      }
      if (midi.n !== undefined) {
        const note = Math.max(0, Math.min(127, Math.round(midi.n)));
        const vel = Math.max(1, Math.min(127, Math.round(midi.v * 127)));
        const rawDur = ev.d * invSrMs;
        const durMs = rawDur > 20 ? rawDur : 20;
        try {
          msg[0] = 0x90 | ch;
          msg[1] = note;
          msg[2] = vel;
          out.send(msg, onTime);
          msg[0] = 0x80 | ch;
          msg[2] = 0;
          out.send(msg, onTime + durMs);
          this.lastActivity = nowMs;
        } catch {
          // Ignore disconnected device errors during live playback.
        }
      }
    }
  }

  /** Sends All Notes Off (CC 123) on every channel of every connected output. */
  panic(): void {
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
