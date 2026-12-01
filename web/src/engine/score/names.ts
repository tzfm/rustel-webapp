// Host-state score names: `.p`/`.q`/`all` lanes, tempo setters, gain curve,
// `samples`, `midin`, and `setGainCurve`.

import type { Binding, PatternObject } from "./binding.ts";
import { define, type Surface } from "./surface.ts";

/** One recorded `samples(...)` specification from a score. */
export interface SampleSpec {
  source: unknown;
  baseUrl?: string;
}

/** What a score asked of its host. A failed score changes nothing. */
export interface Effects {
  /** Cycles per second, from the last tempo setter. */
  cps: number | undefined;
  /** How many calls of `samples` the score made. */
  samples: number;
  /** Recorded sample pack / map specs for the frame loader. */
  sampleSpecs: SampleSpec[];
}

export interface ScoreNames {
  effects: Effects;
  /** Forget the lanes and the effects of the last score. */
  reset: () => void;
  /** Put the lanes together after the score returned. */
  finish: (returned: unknown) => unknown;
}

const TEMPO_VALUE_POLICY = "setCps and setCpm need a finite tempo above zero";

interface MidiCcExports {
  bind_midi_cc?: (cc: number, channel: number) => number;
}

/**
 * Define the names on `surface`. The silence and the `stack` of the module
 * must already be there.
 */
export function installNames(surface: Surface, binding?: Binding): ScoreNames {
  const { scope, proto } = surface;
  const silence = scope.silence as PatternObject;
  const stack = scope.stack as (...patterns: unknown[]) => PatternObject;
  const effects: Effects = { cps: undefined, samples: 0, sampleSpecs: [] };
  let lanes: Record<string, PatternObject> = Object.create(null);
  let anonymous = 0;
  let allTransforms: unknown[] = [];
  let hydraActive = false;

  let gainCurve: unknown;

  function reset(): void {
    lanes = Object.create(null);
    anonymous = 0;
    allTransforms = [];
    hydraActive = false;
    gainCurve = undefined;
    effects.cps = undefined;
    effects.samples = 0;
    effects.sampleSpecs = [];
  }

  define(proto, "p", function (this: PatternObject, ...args: unknown[]) {
    let id = args[0];
    if (typeof id === "string") {
      if (id.startsWith("_") || id.endsWith("_")) return silence;
      if (id.includes("$")) {
        id = `${id}${anonymous}`;
        anonymous += 1;
      }
    }
    lanes[id as string] = this;
    return this;
  });

  define(proto, "q", () => silence);

  scope.all = (transform: unknown) => {
    allTransforms.push(transform);
    return silence;
  };

  scope.hush = () => {
    lanes = Object.create(null);
    anonymous = 0;
    allTransforms = [];
    return silence;
  };

  const tempo = (perMinute: boolean, allowLane: boolean) => (value?: unknown) => {
    if (value === null || value === undefined) {
      throw new TypeError(`Cannot read properties of ${value} (reading '_Pattern')`);
    }
    const isPattern = value instanceof surface.Pattern;
    if (allowLane && (isPattern || typeof value !== "number")) {
      const makeLane = scope.__cpsLane as ((arg: unknown) => PatternObject) | undefined;
      if (makeLane !== undefined) return makeLane(value);
    }
    const raw = isPattern ? undefined : value;
    let cps: unknown = perMinute ? Number(raw) / 60 : raw === undefined ? 0.5 : raw;
    if (typeof cps !== "number" || !Number.isFinite(cps) || cps <= 0) cps = undefined;
    if (cps === undefined) throw new RangeError(TEMPO_VALUE_POLICY);
    effects.cps = cps as number;
    return silence;
  };
  for (const name of ["setCps", "setcps"]) scope[name] = tempo(false, false);
  scope.cps = tempo(false, true);
  for (const name of ["setCpm", "setcpm"]) scope[name] = tempo(true, false);

  scope.setGainCurve = (curve?: unknown) => {
    gainCurve = curve;
  };

  // Records a sample pack URL or map for the frame loader and resolves immediately
  // so synchronous score evaluation never blocks on network I/O.
  scope.samples = (source?: unknown, baseUrl?: unknown) => {
    effects.samples += 1;
    let clean: unknown = typeof source === "string" ? source : undefined;
    if (clean === undefined && source && typeof source === "object" && !Array.isArray(source)) {
      try {
        clean = JSON.parse(JSON.stringify(source));
      } catch {
        // Ignore unserializable user objects (circular refs / BigInt).
      }
    }
    if (clean !== undefined) {
      effects.sampleSpecs.push({
        source: clean,
        baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
      });
    }
    return Promise.resolve();
  };

  // `midin`: resolves to a CC accessor function returning a native Rust pattern.
  scope.midin = (_selector?: unknown) => {
    const exports = binding?.exports as unknown as MidiCcExports | undefined;
    const ccAccessor = (cc: unknown, chan = 0) => {
      const c = Math.trunc(Number(cc) || 0);
      const ch = Math.trunc(Number(chan) || 0);
      if (binding !== undefined && typeof exports?.bind_midi_cc === "function") {
        const handle = exports.bind_midi_cc(c, ch);
        return new binding.Pattern(handle);
      }
      return silence;
    };
    return Promise.resolve(ccAccessor);
  };

  // Safe Hydra visual chain stubs (app-side WebGL2 HydraEngine parses and renders the chain).
  const hydraChain: Record<string, unknown> = Object.create(null);
  const hydraSelf = () => hydraChain;
  for (const m of "kaleid rotate scale color colorama contrast saturate invert pixelate posterize repeat scrollX scrollY modulate modulateKaleid modulateRotate modulateScale blend add mult diff layer mask luma thresh out".split(
    " ",
  )) {
    hydraChain[m] = hydraSelf;
  }
  Object.freeze(hydraChain);
  const noop = () => undefined;
  const hydraAudio = Object.freeze({
    fft: Object.freeze([0, 0, 0, 0]),
    setBins: noop,
    setSmooth: noop,
    setCutoff: noop,
    setScale: noop,
    show: noop,
    hide: noop,
  });
  scope.initHydra = () => {
    hydraActive = true;
    return Promise.resolve();
  };
  for (const fn of "osc noise voronoi gradient solid shape src render".split(" ")) {
    const orig = scope[fn];
    if (typeof orig === "function") {
      scope[fn] = function (this: unknown, ...args: unknown[]) {
        return hydraActive ? hydraChain : (orig as (...a: unknown[]) => unknown).apply(this, args);
      };
    } else if (orig === undefined) {
      scope[fn] = hydraSelf;
    }
  }
  for (const buf of "o0 o1 o2 o3 s0".split(" ")) {
    if (scope[buf] === undefined) scope[buf] = hydraChain;
  }
  if (scope.H === undefined) scope.H = (p: unknown) => p;
  if (scope.a === undefined) scope.a = hydraAudio;

  function finish(returned: unknown): unknown {
    const selected: PatternObject[] = [];
    let solo = false;
    for (const [id, pattern] of Object.entries(lanes)) {
      const isSolo = id.length > 1 && id.startsWith("S");
      if (isSolo && !solo) {
        selected.length = 0;
        solo = true;
      }
      if (!solo || isSolo) selected.push(pattern);
    }
    let result = selected.length === 0 ? returned : stack(...selected);
    for (const transform of allTransforms) {
      if (typeof transform !== "function") {
        throw new TypeError("all transform is not a function");
      }
      result = (transform as (pattern: unknown) => unknown)(result);
      if (result === undefined) {
        throw new TypeError("all transform returned undefined, not a pattern");
      }
    }
    if (typeof gainCurve === "function")
      result = shapeGain(result, gainCurve as (gain: unknown) => unknown);
    return result;
  }

  function shapeGain(result: unknown, curve: (gain: unknown) => unknown): unknown {
    const pattern = result as { withValue?: (map: (value: unknown) => unknown) => unknown };
    if (!pattern || typeof pattern.withValue !== "function") return result;
    return pattern.withValue((value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
      const members = value as Record<string, unknown>;
      const shaped: Record<string, unknown> = { ...members, gain: curve(members.gain ?? 0.8) };
      if (members.velocity !== undefined) shaped.velocity = curve(members.velocity);
      return shaped;
    });
  }

  return { effects, reset, finish };
}
