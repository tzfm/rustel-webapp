// Active + Standby Worker pair with explicit lifecycle states, watchdog recovery,
// zero-copy standby score holding (lazy transpiler on standby), and broadcast
// helpers for samples, scales, sliders, lanes, and MIDI CC.

import type { FromFrame, Reason, ToFrame } from "../protocol.ts";
import { recoveryText } from "../protocol.ts";
import {
  type Bridge,
  bridgeBytes,
  errText,
  handOver,
  initMixerDefaults,
  isPlaying,
  openBridge,
  setStop,
  turnCount,
} from "./bridge.ts";
import type { SampleSpec } from "./score/names.ts";
import type { Transpiled } from "./transpiler.ts";
import { look, type Pulse, pulseAt } from "./watchdog.ts";
import type { FromWorker, SliderBindings, ToWorker } from "./worker.ts";

const WATCH_MS = 20;
const HOLD_MS = 5000;

export type ToPlaying = Extract<ToFrame, { type: "play" | "set" | "stop" }>;

type SlotLifecycle = "starting" | "standby" | "active" | "gone";

export interface Parts {
  engine: WebAssembly.Module;
  transpiler: WebAssembly.Module;
  sampleRate: number;
  first?: Worker;
  send: (message: FromFrame) => void;
  onSampleSpecs: (specs: SampleSpec[]) => void;
  onSampleRequests: (items: [string, number][]) => void;
  onSliderBindings: (bindings: SliderBindings) => void;
  onWorkerStarted: (postToOne: (msg: ToWorker) => void) => void;
}

export interface Opened {
  buffer: SharedArrayBuffer;
  bridge: Bridge;
  mixerState: Int32Array;
  recordBytes: number;
  canonical: Uint8Array;
  post: (message: ToPlaying) => Promise<void>;
  /** Posts directly to the active Worker only (used for low-latency audition). */
  postActive: (message: ToWorker) => void;
  /** Broadcasts state updates (samples, scales, sliders, lanes, MIDI CC) to active + standby. */
  broadcast: (message: ToWorker) => void;
}

interface Waiter {
  resolve: (reply: FromWorker) => void;
  reject: (error: Error) => void;
}

interface Slot {
  worker: Worker;
  id: number;
  lifecycle: SlotLifecycle;
  held: string | null;
  settled: Promise<void>;
  second: boolean;
  waiting: Map<string | number, Waiter>;
}

// Per-document nonce prevents WebKit's COEP cache bug from blocking cached module workers across reloads.
export const BOOT_NONCE = Math.random().toString(36).slice(2);
export const engineUrl = (p: string): URL => new URL(p, import.meta.url);

export function spawnWorker(tag: string): Worker {
  return new Worker(engineUrl(`worker.js?${BOOT_NONCE}&${tag}`), { type: "module" });
}

export async function openPair(parts: Parts): Promise<Opened> {
  const { send } = parts;
  let bridge: Bridge;
  let buffer: SharedArrayBuffer;
  let active: Slot;
  let standby: Slot | undefined;
  let live = false;
  let lastGood: string | null = null;
  let lastTranspiled: Transpiled | undefined;
  const inflight = new Map<number, string>();
  let inflightSince = 0;
  let recovering: Promise<void> | undefined;
  let fatalDead = false;
  let watchTimer: ReturnType<typeof setInterval> | undefined;
  let pulse: Pulse = pulseAt(0, performance.now());
  let ids = 0;

  let spawnSeq = parts.first ? 1 : 0;

  function spawn(
    second: boolean,
    isStandby: boolean,
    pre?: Worker,
  ): { slot: Slot; layout: Promise<FromWorker> } {
    // Distinct query token avoids a WebKit COEP memory-cache error when spawning a second module worker.
    const worker = pre ?? spawnWorker(`s=${++spawnSeq}`);
    const slot: Slot = {
      worker,
      id: ++ids,
      lifecycle: "starting",
      held: null,
      settled: Promise.resolve(),
      second,
      waiting: new Map(),
    };
    worker.onmessage = (event: MessageEvent<FromWorker>) => received(slot, event.data);
    worker.onerror = (event) => failed(slot, "death", `The engine Worker failed. ${event.message}`);
    const layout = ask(slot, "layout", {
      type: "init",
      engine: parts.engine,
      transpiler: parts.transpiler,
      sampleRate: parts.sampleRate,
      standby: isStandby,
    });
    return { slot, layout };
  }

  function ask(
    slot: Slot,
    key: string | number,
    message: ToWorker,
    limit?: number,
  ): Promise<FromWorker> {
    return new Promise((resolve, reject) => {
      const timer =
        limit === undefined
          ? undefined
          : setTimeout(() => {
              slot.waiting.delete(key);
              reject(new Error("The standby gave no answer."));
            }, limit);
      slot.waiting.set(key, {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      slot.worker.postMessage(message);
    });
  }

  const clearInflight = (id?: number) => {
    if (id === undefined) inflight.clear();
    else inflight.delete(id);
    if (inflight.size === 0) inflightSince = 0;
  };

  function answer(slot: Slot, key: string | number, reply: FromWorker): void {
    slot.waiting.get(key)?.resolve(reply);
    slot.waiting.delete(key);
  }

  function received(slot: Slot, data: FromWorker): void {
    if (slot.lifecycle === "gone") return;
    switch (data.type) {
      case "layout":
      case "ready":
        answer(slot, data.type, data);
        break;
      case "held":
      case "promoted":
        answer(slot, data.id, data);
        break;
      case "done": {
        const text = inflight.get(data.id);
        clearInflight(data.id);
        if (data.sampleSpecs !== undefined && data.sampleSpecs.length > 0) {
          parts.onSampleSpecs(data.sampleSpecs);
        }
        if (data.sliderBindings !== undefined) {
          parts.onSliderBindings(data.sliderBindings);
        }
        if (text !== undefined) {
          remember(text, data.transpiled);
        }
        send({
          type: "done",
          id: data.id,
          generation: data.generation,
          widgets: data.widgets,
          miniLocations: data.miniLocations,
          cps: data.cps,
        });
        break;
      }
      case "traces":
        if (slot === active) send(data);
        break;
      case "sampleRequests":
        if (slot === active) parts.onSampleRequests(data.items);
        break;
      case "scalesInstalled":
        send({ type: "scalesStatus", loaded: true, count: data.count });
        break;
      case "failed":
        clearInflight(data.id);
        send(data);
        break;
      case "fatal":
        failed(slot, "trap", data.error);
        break;
    }
  }

  function end(slot: Slot, detail: string): void {
    if (slot.lifecycle === "gone") return;
    slot.lifecycle = "gone";
    slot.worker.terminate();
    for (const { reject } of slot.waiting.values()) reject(new Error(detail));
    slot.waiting.clear();
  }

  function failed(slot: Slot, reason: Reason, detail: string): void {
    if (slot.lifecycle === "gone") return;
    end(slot, detail);
    if (!live) return;
    if (slot === active) {
      begin(reason, 0);
    } else if (slot === standby) {
      standby = undefined;
      if (!slot.second) startStandby(lastGood, lastTranspiled, true);
    }
  }

  async function hold(slot: Slot, text: string, transpiled?: Transpiled): Promise<void> {
    if (slot.lifecycle === "gone") return;
    slot.held = null;
    try {
      const id = ++ids;
      const reply = await ask(slot, id, { type: "hold", id, text, transpiled }, HOLD_MS);
      const error = reply.type === "held" ? reply.error : undefined;
      if (error === undefined) {
        slot.held = text;
        slot.second = false;
      } else if (!slot.second) {
        failed(slot, "trap", error);
      }
    } catch (error) {
      failed(slot, "trap", errText(error));
    }
  }

  let holdPending = false;

  function remember(text: string, transpiled?: Transpiled): void {
    lastGood = text;
    lastTranspiled = transpiled;
    if (standby !== undefined && !holdPending) {
      holdPending = true;
      const slot = standby;
      slot.settled = slot.settled.then(() => {
        holdPending = false;
        if (slot === standby && lastGood !== null) return hold(slot, lastGood, lastTranspiled);
      });
    }
  }

  function startStandby(text: string | null, transpiled?: Transpiled, second = false): void {
    holdPending = false;
    const { slot, layout } = spawn(second, true);
    standby = slot;
    slot.settled = (async () => {
      try {
        await layout;
        await ask(slot, "ready", { type: "attach", buffer, standby: true, owner: slot.id });
        slot.lifecycle = "standby";
        parts.onWorkerStarted((msg) => {
          if (slot.lifecycle !== "gone") slot.worker.postMessage(msg);
        });
        if (text !== null) await hold(slot, text, transpiled);
        else slot.second = false;
      } catch (error) {
        failed(slot, "death", errText(error));
      }
    })();
  }

  async function standbyReady(): Promise<Slot> {
    if (standby === undefined) startStandby(lastGood, lastTranspiled);
    for (;;) {
      const candidate = standby;
      if (candidate === undefined) {
        throw new Error("The engine Worker failed and no standby runs.");
      }
      await candidate.settled;
      if (candidate.lifecycle !== "gone") return candidate;
    }
  }

  async function recover(reason: Reason, detectMs: number): Promise<void> {
    const decided = performance.now();
    const dead = active;
    end(dead, "The frame ended the Worker.");
    const blamed = inflight.size > 0;
    const refused = [...inflight.keys()];
    clearInflight();
    if (!blamed) {
      lastGood = null;
      lastTranspiled = undefined;
    }
    const next = await standbyReady();
    handOver(bridge, dead.id, next.id, 0);
    const plays = blamed && lastGood !== null && next.held === lastGood;
    standby = undefined;
    active = next;
    active.lifecycle = "active";
    const id = ++ids;
    const reply = await ask(next, id, { type: "promote", id, silent: !plays });
    pulse = pulseAt(turnCount(bridge), performance.now());
    const kept = plays && reply.type === "promoted" && reply.playing;
    send({ type: "recovered", reason, kept, detectMs, promoteMs: performance.now() - decided });
    for (const refusedId of refused) {
      send({ type: "failed", id: refusedId, error: recoveryText(reason, kept) });
    }
    startStandby(lastGood, lastTranspiled);
  }

  function begin(reason: Reason, detectMs: number): void {
    if (recovering !== undefined || fatalDead) return;
    recovering = recover(reason, detectMs)
      .catch((error) => {
        fatalDead = true;
        clearInterval(watchTimer);
        send({ type: "fatal", error: errText(error) });
      })
      .finally(() => {
        recovering = undefined;
      });
  }

  function watch(): void {
    if (recovering !== undefined) return;
    const now = performance.now();
    const seen = look(pulse, turnCount(bridge), now, inflight.size > 0 || isPlaying(bridge));
    pulse = seen.pulse;
    const stalledAt = seen.hung
      ? seen.pulse.since
      : inflight.size > 0 && inflightSince > 0 && now - inflightSince >= HOLD_MS
        ? inflightSince
        : 0;
    if (stalledAt > 0) begin("hang", now - stalledAt);
  }

  const { slot: first, layout } = spawn(false, false, parts.first);
  active = first;
  const { recordBytes, canonical } = (await layout) as Extract<FromWorker, { type: "layout" }>;
  buffer = new SharedArrayBuffer(bridgeBytes(recordBytes));
  bridge = openBridge(buffer, recordBytes);
  const mixerState = initMixerDefaults(bridge);
  setStop(bridge, true);
  handOver(bridge, 0, first.id);
  await ask(first, "ready", { type: "attach", buffer, standby: false, owner: first.id });
  first.lifecycle = "active";
  live = true;
  pulse = pulseAt(turnCount(bridge), performance.now());
  watchTimer = setInterval(watch, WATCH_MS);
  // Defer standby spawn slightly so active worker + audio worklet get full cold-start CPU.
  setTimeout(() => {
    if (!fatalDead && standby === undefined && recovering === undefined) {
      startStandby(lastGood, lastTranspiled);
    }
  }, 60);

  return {
    buffer,
    bridge,
    mixerState,
    recordBytes,
    canonical,
    async post(message) {
      while (recovering !== undefined) await recovering;
      if (fatalDead) throw new Error("The engine Worker failed.");
      if (message.type === "play") setStop(bridge, false);
      if (message.type !== "stop") {
        if (inflight.size === 0) inflightSince = performance.now();
        inflight.set(message.id, message.text);
      }
      active.worker.postMessage(message);
    },
    postActive(message) {
      if (active.lifecycle !== "gone") active.worker.postMessage(message);
    },
    broadcast(message) {
      if (active.lifecycle !== "gone") active.worker.postMessage(message);
      if (standby !== undefined && standby.lifecycle !== "gone") {
        standby.worker.postMessage(message);
      }
    },
  };
}
