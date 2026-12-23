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
import type { Answer, Question } from "./engine-host.ts";
import type { SampleRequest } from "./samples.ts";
import type { SampleSpec } from "./score/names.ts";
import type { Transpiled } from "./transpiler.ts";
import { look, type Pulse, pulseAt } from "./watchdog.ts";
import type { FromWorker, SliderBindings, ToWorker } from "./worker.ts";

const WATCH_MS = 20;
const HOLD_MS = 5000;

export type ToPlaying = Extract<ToFrame, { type: "play" | "set" | "prebake" | "stop" }>;

/** A score, with the prebakes in front of it and what the transpiler made of it. */
interface Held {
  text: string;
  prebakes: string[];
  tp?: Transpiled;
}

/** The prebakes that hold. They stay when the audio starts again. */
let prebakes: string[] = [];

export interface Parts {
  e: WebAssembly.Module;
  t: WebAssembly.Module;
  sr: number;
  first?: Worker;
  send: (message: FromFrame) => void;
  /** The sample packs of a score. With `waits`, it settles when the lists of all packs are in. */
  onSs: (specs: SampleSpec[], aliases?: unknown[], waits?: boolean) => Promise<void>;
  onSr: (items: SampleRequest[]) => void;
  answer: (question: Question) => Promise<Answer["value"]>;
  onSb: (bindings: SliderBindings) => void;
  onWs: (postToOne: (msg: ToWorker) => void) => void;
}

export interface Opened {
  buffer: SharedArrayBuffer;
  bridge: Bridge;
  mx: Int32Array;
  rb: number;
  cn: Uint8Array;
  post: (message: ToPlaying) => Promise<void>;
  /** Posts directly to the active Worker only (used for low-latency audition). */
  pa: (message: ToWorker) => void;
  /** Broadcasts state updates (samples, scales, sliders, lanes, MIDI CC) to active + standby. */
  bc: (message: ToWorker) => void;
  close: () => void;
}

interface Waiter {
  r: (reply: FromWorker) => void;
  j: (error: Error) => void;
}

interface Slot {
  w: Worker;
  id: number;
  g: boolean;
  h: Held | null;
  p: Promise<void>;
  s2: boolean;
  q: Map<string | number, Waiter>;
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
  let lastGood: Held | null = null;
  const inflight = new Map<number, { text?: string; prebakes: string[] }>();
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
      w: worker,
      id: ++ids,
      g: false,
      h: null,
      p: Promise.resolve(),
      s2: second,
      q: new Map(),
    };
    worker.onmessage = (event: MessageEvent<FromWorker>) => received(slot, event.data);
    worker.onerror = (event) => failed(slot, "death", `The engine Worker failed. ${event.message}`);
    const layout = ask(
      slot,
      "ly",
      {
        type: "init",
        e: parts.e,
        t: parts.t,
        sr: parts.sr,
        sb: isStandby,
      },
      isStandby ? HOLD_MS : 15_000,
    );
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
              slot.q.delete(key);
              reject(new Error("The standby gave no answer."));
            }, limit);
      slot.q.set(key, {
        r: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        j: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      slot.w.postMessage(message);
    });
  }

  const clearInflight = (id?: number) => {
    if (id === undefined) inflight.clear();
    else inflight.delete(id);
    if (inflight.size === 0) inflightSince = 0;
  };

  function answer(slot: Slot, key: string | number, reply: FromWorker): void {
    slot.q.get(key)?.r(reply);
    slot.q.delete(key);
  }

  function received(slot: Slot, data: FromWorker): void {
    if (slot.g) return;
    switch (data.type) {
      case "ly":
      case "ry":
        answer(slot, data.type, data);
        break;
      case "hl":
      case "pd":
        answer(slot, data.id, data);
        break;
      case "done": {
        const asked = inflight.get(data.id);
        clearInflight(data.id);
        if (asked !== undefined || data.ss?.length || data.ba?.length) {
          void parts.onSs(data.ss ?? [], data.ba);
        }
        if (data.sb) parts.onSb(data.sb);
        if (asked !== undefined) {
          const { text } = asked;
          ({ prebakes } = asked);
          if (text !== undefined) remember({ text, prebakes, tp: data.tp });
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
      case "generation":
        if (slot === active) send(data);
        break;
      case "sq":
        if (slot === active) parts.onSr(data.items);
        break;
      case "ask":
        // The score waits for a file, so its time limit waits too.
        inflightSince = 0;
        void parts.answer(data).then((value) => {
          if (inflight.size > 0) inflightSince = performance.now();
          postSlot(slot, { type: "told", value });
        });
        break;
      case "si":
        send({ type: "scalesStatus", loaded: true, count: data.count });
        break;
      case "waits":
        clearInflight(data.id);
        send({ type: "waits", id: data.id });
        void parts
          .onSs(data.ss, data.ba, true)
          .then(() => postSlot(slot, { type: "listed", id: data.id }));
        break;
      case "soundsReady":
        send(data);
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

  function end(slot: Slot | undefined, detail: string): void {
    if (!slot || slot.g) return;
    slot.g = true;
    slot.w.terminate();
    for (const { j } of slot.q.values()) j(new Error(detail));
    slot.q.clear();
  }

  function failed(slot: Slot, reason: Reason, detail: string): void {
    if (slot.g) return;
    end(slot, detail);
    if (!live) return;
    if (slot === active) {
      begin(reason, 0);
    } else if (slot === standby) {
      standby = undefined;
      if (!slot.s2) startStandby(true);
    }
  }

  async function hold(slot: Slot, held: Held): Promise<void> {
    if (slot.g) return;
    slot.h = null;
    try {
      const id = ++ids;
      const reply = await ask(slot, id, { type: "hd", id, ...held }, HOLD_MS);
      const error = reply.type === "hl" ? reply.error : undefined;
      if (error === undefined) {
        slot.h = held;
        slot.s2 = false;
      } else if (!slot.s2) {
        failed(slot, "trap", error);
      }
    } catch (error) {
      failed(slot, "trap", errText(error));
    }
  }

  let holdPending = false;

  function remember(held: Held): void {
    lastGood = held;
    if (standby !== undefined && !holdPending) {
      holdPending = true;
      const slot = standby;
      slot.p = slot.p.then(() => {
        holdPending = false;
        if (slot === standby && lastGood !== null) return hold(slot, lastGood);
      });
    }
  }

  const postSlot = (slot: Slot | undefined, msg: ToWorker): void => {
    if (slot && !slot.g) slot.w.postMessage(msg);
  };

  function startStandby(second = false): void {
    const held = lastGood;
    holdPending = false;
    const { slot, layout } = spawn(second, true);
    standby = slot;
    slot.p = (async () => {
      try {
        await layout;
        await ask(slot, "ry", { type: "at", b: buffer, sb: true, o: slot.id }, HOLD_MS);
        parts.onWs((msg) => postSlot(slot, msg));
        if (held !== null) await hold(slot, held);
        else slot.s2 = false;
      } catch (error) {
        failed(slot, "death", errText(error));
      }
    })();
  }

  async function standbyReady(): Promise<Slot> {
    if (!live || fatalDead) throw new Error("closed");
    if (standby === undefined) startStandby();
    for (;;) {
      if (!live || fatalDead) throw new Error("closed");
      const candidate = standby;
      if (candidate === undefined) {
        throw new Error("The engine Worker failed and no standby runs.");
      }
      await candidate.p;
      if (!live || fatalDead) throw new Error("closed");
      if (!candidate.g) return candidate;
      if (standby === candidate) {
        standby = undefined;
        throw new Error("The engine Worker failed and no standby runs.");
      }
    }
  }

  async function promoteSlot(
    next: Slot,
    plays: boolean,
  ): Promise<Extract<FromWorker, { type: "pd" }>> {
    const id = ++ids;
    return (await ask(next, id, { type: "pr", id, s: !plays }, HOLD_MS)) as Extract<
      FromWorker,
      { type: "pd" }
    >;
  }

  async function recover(reason: Reason, detectMs: number): Promise<void> {
    const decided = performance.now();
    const dead = active;
    end(dead, "The frame ended the Worker.");
    const blamed = inflight.size > 0;
    const refused = [...inflight];
    clearInflight();
    if (!blamed) lastGood = null;
    let next = await standbyReady();
    if (!live || fatalDead) return;
    handOver(bridge, dead.id, next.id, 0);
    let plays = blamed && lastGood !== null && next.h === lastGood;
    standby = undefined;
    active = next;
    let reply: Extract<FromWorker, { type: "pd" }>;
    try {
      reply = await promoteSlot(next, plays);
    } catch (error) {
      if (!live || fatalDead) return;
      end(next, errText(error));
      if (!plays) throw error;
      lastGood = null;
      plays = false;
      next = await standbyReady();
      if (!live || fatalDead) return;
      handOver(bridge, active.id, next.id, 0);
      standby = undefined;
      active = next;
      reply = await promoteSlot(next, false);
    }
    if (!live || fatalDead) return;
    pulse = pulseAt(turnCount(bridge), performance.now());
    // Each Worker names the sliders of its voices on its own.
    parts.onSb(reply.sb);
    const kept = plays && reply.type === "pd" && reply.playing;
    send({ type: "recovered", reason, kept, detectMs, promoteMs: performance.now() - decided });
    for (const [id, asked] of refused) {
      // A prebake that ends the Worker gives no answer. The first new one gets the blame.
      const at = asked.prebakes.findIndex((text, i) => text !== prebakes[i]);
      const prebake = at < 0 ? undefined : at;
      send({ type: "failed", id, error: recoveryText(reason, kept), prebake });
    }
    // This Worker looks for the sounds of no score that waits.
    send({ type: "soundsReady" });
    startStandby();
  }

  function begin(reason: Reason, detectMs: number): void {
    if (recovering !== undefined || fatalDead) return;
    recovering = recover(reason, detectMs)
      .catch((error) => {
        fatalDead = true;
        clearInterval(watchTimer);
        if (live) send({ type: "fatal", error: errText(error) });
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
  const { rb, cn } = (await layout) as Extract<FromWorker, { type: "ly" }>;
  buffer = new SharedArrayBuffer(bridgeBytes(rb));
  bridge = openBridge(buffer, rb);
  const mx = initMixerDefaults(bridge);
  setStop(bridge, true);
  handOver(bridge, 0, first.id);
  await ask(first, "ry", { type: "at", b: buffer, sb: false, o: first.id }, 15_000);
  parts.onWs((msg) => postSlot(first, msg));
  live = true;
  let stopSeq = 0;
  pulse = pulseAt(turnCount(bridge), performance.now());
  watchTimer = setInterval(watch, WATCH_MS);
  // Defer standby spawn slightly so active worker + audio worklet get full cold-start CPU.
  setTimeout(() => {
    if (!fatalDead && standby === undefined && recovering === undefined) {
      startStandby();
    }
  }, 60);

  return {
    buffer,
    bridge,
    mx,
    rb,
    cn,
    async post(message) {
      if (message.type === "stop") {
        stopSeq += 1;
        setStop(bridge, true, message.tail);
      }
      const myStop = stopSeq;
      while (recovering !== undefined) await recovering;
      if (fatalDead) throw new Error("The engine Worker failed.");
      if (message.type === "stop") {
        setStop(bridge, true, message.tail);
      } else if (message.type === "play") {
        if (stopSeq !== myStop) throw new Error("The sound was stopped while the score ran.");
        setStop(bridge, false);
      }
      const asked = { prebakes, ...message };
      if (message.type !== "stop") {
        if (inflight.size === 0) inflightSince = performance.now();
        inflight.set(message.id, asked);
      }
      active.w.postMessage(asked);
    },
    pa: (message) => postSlot(active, message),
    bc(message) {
      postSlot(active, message);
      postSlot(standby, message);
    },
    close() {
      live = false;
      fatalDead = true;
      clearInterval(watchTimer);
      end(active, "closed");
      end(standby, "closed");
      standby = undefined;
    },
  };
}
