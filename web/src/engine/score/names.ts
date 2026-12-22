// Host-state score names: `.p`/`.q`/`all` lanes, tempo setters and
// `getCps`, gain curve, `samples`, `preload`, `midin`, `sliderValues`, and
// `setGainCurve`.

import type { SampleRequest } from "../samples.ts";
import type { Binding, PatternObject } from "./binding.ts";
import { define, type Surface } from "./surface.ts";

/** One recorded `samples(...)` specification from a score. */
export interface SampleSpec {
  source: unknown;
  baseUrl?: string;
}

/** A pattern, as `preload` reads its first cycle. */
type Haps = { queryArc: (begin: number, end: number) => { value: unknown }[] };

/** What a score asked of its host. A failed score changes nothing. */
export interface Effects {
  /** Cycles per second, from the last tempo setter. */
  cps: number | undefined;
  /** How many calls of `samples` the score made. */
  samples: number;
  /** Recorded sample pack / map specs for the frame loader. */
  sampleSpecs: SampleSpec[];
  /** Recorded `aliasBank(...)` arguments (URL string or alias map object). */
  bankAliases: unknown[];
  /** Sounds to warm, from `preload`. */
  preload: SampleRequest[];
}

export interface ScoreNames {
  effects: Effects;
  /** Forget the lanes and the effects of the last score. */
  reset: () => void;
  /** Put the lanes together after the score returned. */
  finish: (returned: unknown) => unknown;
}

const TEMPO_VALUE_POLICY = "setCps and setCpm need a finite tempo above zero";

interface HostExports {
  bind_midi_cc?: (cc: number, channel: number) => number;
  bind_with_lane?: (handle: number, lane: number) => number;
  engine_cps?: () => number;
}

/**
 * Define the names on `surface`. The silence and the `stack` of the module
 * must already be there.
 */
export function installNames(surface: Surface, binding?: Binding): ScoreNames {
  const { scope, proto } = surface;
  const silence = scope.silence as PatternObject;
  const stack = scope.stack as (...patterns: unknown[]) => PatternObject;
  const library = scope as Record<string, (...args: unknown[]) => unknown>;
  const effects: Effects = {
    cps: undefined,
    samples: 0,
    sampleSpecs: [],
    bankAliases: [],
    preload: [],
  };
  let lanes: Record<string, PatternObject> = Object.create(null);
  let anonymous = 0;
  const allTransforms: unknown[] = [];
  const eachTransforms: unknown[] = [];
  let hydraActive = false;

  let gainCurve: unknown;

  function clearLanes(): void {
    lanes = Object.create(null);
    anonymous = 0;
    allTransforms.length = eachTransforms.length = 0;
  }

  function reset(): void {
    clearLanes();
    hydraActive = false;
    gainCurve = undefined;
    effects.cps = undefined;
    effects.samples = 0;
    effects.sampleSpecs = [];
    effects.bankAliases = [];
    effects.preload = [];
  }

  const FAILED = 0xffffffff;
  define(proto, "p", function (this: PatternObject, ...args: unknown[]) {
    let id = args[0];
    if (typeof id === "string") {
      if (id.startsWith("_") || id.endsWith("_")) return silence;
      if (id.includes("$")) id = `${id}${anonymous++}`;
    }
    const ln = args[1];
    const ex = binding?.exports as unknown as HostExports | undefined;
    if (
      binding &&
      typeof ln === "number" &&
      ln >= 0 &&
      Number.isInteger(ln) &&
      ex?.bind_with_lane
    ) {
      if (!(this instanceof binding.Pattern)) throw new TypeError("expected a live pattern");
      if (binding.tape.isWriting()) throw new RangeError("re-entrant");
      const tagged = ex.bind_with_lane(binding.handleOf(this), ln) >>> 0;
      if (tagged === FAILED) throw new TypeError(binding.lastError());
      lanes[id as string] = new binding.Pattern(tagged);
    } else {
      lanes[id as string] = this;
    }
    return this;
  });

  define(proto, "q", () => silence);

  const pushTransform = (list: unknown[]) => (t: unknown) => {
    list.push(t);
    return silence;
  };
  scope.all = pushTransform(allTransforms);
  scope.each = pushTransform(eachTransforms);
  scope.hush = () => {
    clearLanes();
    return silence;
  };

  const tempo = (perMinute: boolean, allowLane: boolean) => (value?: unknown) => {
    if (value == null) {
      throw new TypeError(`Cannot read properties of ${value} (reading '_Pattern')`);
    }
    const isPattern = value instanceof surface.Pattern;
    if (allowLane && (isPattern || typeof value !== "number")) {
      const makeLane = scope.__cpsLane as ((arg: unknown) => PatternObject) | undefined;
      if (makeLane !== undefined) return makeLane(value);
    }
    const raw = isPattern ? undefined : value;
    const cps = perMinute ? Number(raw) / 60 : raw === undefined ? 0.5 : raw;
    if (typeof cps !== "number" || !Number.isFinite(cps) || cps <= 0) {
      throw new RangeError(TEMPO_VALUE_POLICY);
    }
    effects.cps = cps;
    return silence;
  };
  scope.setCps = scope.setcps = tempo(false, false);
  scope.cps = tempo(false, true);
  scope.setCpm = scope.setcpm = tempo(true, false);
  // The tempo this score staged, else the tempo that plays.
  scope.getCps = () =>
    effects.cps ?? (binding?.exports as unknown as HostExports)?.engine_cps?.() ?? 0.5;

  scope.setGainCurve = (curve?: unknown) => {
    gainCurve = curve;
  };

  /** A source of the score: its text, or a copy of its map. */
  const plain = (source: unknown): unknown => {
    if (typeof source === "string") return source;
    if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
    try {
      return JSON.parse(JSON.stringify(source));
    } catch {
      // A map with a circle or a BigInt is no source.
      return undefined;
    }
  };

  // Records a sample pack URL or map for the frame loader and resolves immediately
  // so synchronous score evaluation never blocks on network I/O.
  scope.samples = (source?: unknown, baseUrl?: unknown) => {
    // A source is an address or a shorthand such as `github:`. A path such as
    // `./drums` is no source: the browser reads no folder.
    if (typeof source === "string" && !source.includes(":")) {
      throw new TypeError(`samples() URL is invalid: sample source "${source}" names no scheme`);
    }
    effects.samples += 1;
    const clean = plain(source);
    if (clean !== undefined) {
      effects.sampleSpecs.push({
        source: clean,
        baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
      });
    }
    return Promise.resolve();
  };

  scope.aliasBank = (source?: unknown, alias?: unknown) => {
    const clean = plain(source);
    if (typeof source === "string" && typeof alias === "string") {
      effects.bankAliases.push({ [source]: alias });
    } else if (clean !== undefined) effects.bankAliases.push(clean);
    return Promise.resolve();
  };

  // Records each sound to warm: a `name` or `name:variant` word, a list, or a
  // pattern of them, as native rustel takes. Like `samples`, it resolves at
  // once, so evaluation never waits on the network.
  const warm = (item: unknown): void => {
    // A mini-notation `hh:4` is the pair `["hh", 4]`.
    if (Array.isArray(item) && typeof item[1] === "number") item = item.join(":");
    if (Array.isArray(item)) item.forEach(warm);
    else if (typeof (item as Haps)?.queryArc === "function") {
      for (const hap of (item as Haps).queryArc(0, 1)) warm(hap.value);
    } else {
      for (const word of String(item ?? "").split(/\s+/)) {
        const [sound, variant] = word.split(":");
        if (sound) effects.preload.push([sound, Number(variant) || 0]);
      }
    }
  };
  scope.preload = (names?: unknown) => {
    warm(names);
    return Promise.resolve();
  };

  // `midin`: resolves to a CC accessor function returning a native Rust pattern.
  scope.midin = (_selector?: unknown) => {
    const exports = binding?.exports as unknown as HostExports | undefined;
    const ccAccessor = (cc: unknown, chan = 0) => {
      const c = Math.trunc(Number(cc) || 0);
      const ch = Math.trunc(Number(chan) || 0);
      if (binding !== undefined && typeof exports?.bind_midi_cc === "function") {
        if (binding.tape.isWriting()) throw new RangeError("re-entrant");
        const handle = exports.bind_midi_cc(c, ch) >>> 0;
        if (handle === FAILED) throw new TypeError(binding.lastError());
        return new binding.Pattern(handle);
      }
      return silence;
    };
    return Promise.resolve(ccAccessor);
  };

  // The value of each slider and `sliderWithID` by its id, as it stands when read.
  scope.sliderValues = new Proxy(Object.freeze({}), {
    get: (_, id) => (typeof id === "string" ? library["host slider"](id) : undefined),
  });

  // Safe Hydra visual chain stubs (app-side WebGL2 HydraEngine parses and renders the chain).
  const hydraChain: Record<string, unknown> = new Proxy(Object.freeze(Object.create(null)), {
    get: (_, k) => (typeof k === "symbol" || k === "then" ? undefined : hydraSelf),
  });
  const hydraSelf = () => {
    hydraActive = true;
    return hydraChain;
  };
  const noop = () => undefined;
  const fft = Object.freeze([0, 0, 0, 0]);
  const hydraAudio = new Proxy(Object.freeze({ fft }), {
    get: (_, k) => (k === "fft" ? fft : typeof k === "symbol" || k === "then" ? undefined : noop),
  });
  scope.initHydra = () => {
    hydraActive = true;
    return Promise.resolve();
  };
  scope.clearHydra = () => {
    hydraActive = false;
  };
  for (const fn of "osc noise voronoi gradient solid shape src render initCam".split(" ")) {
    const orig = scope[fn];
    if (typeof orig === "function") {
      scope[fn] = function (this: unknown, ...args: unknown[]) {
        if (hydraActive || args[0] === hydraChain || (fn === "osc" && args.length > 1)) {
          return hydraSelf();
        }
        return (orig as (...a: unknown[]) => unknown).apply(this, args);
      };
    } else if (orig === undefined) scope[fn] = hydraSelf;
  }
  for (const buf of "o0 o1 o2 o3 s0 s1 s2 s3".split(" ")) scope[buf] ??= hydraChain;
  scope.a ??= hydraAudio;

  function applyList(list: unknown[], label: string, pat: unknown): unknown {
    let cur = pat;
    for (const transform of list) {
      if (typeof transform !== "function")
        throw new TypeError(`${label} transform is not a function`);
      cur = (transform as (pattern: unknown) => unknown)(cur);
      if (cur === undefined)
        throw new TypeError(`${label} transform returned undefined, not a pattern`);
    }
    return cur;
  }

  function finish(returned: unknown): unknown {
    const selected: unknown[] = [];
    let solo = false;
    for (const [id, pattern] of Object.entries(lanes)) {
      const isSolo = id.length > 1 && id.startsWith("S");
      if (isSolo && !solo) {
        selected.length = 0;
        solo = true;
      }
      if (!solo || isSolo) selected.push(pattern);
    }
    const base = returned === hydraChain ? undefined : returned;
    let result =
      selected.length === 0
        ? applyList(eachTransforms, "each", base)
        : stack(...selected.map((p) => applyList(eachTransforms, "each", p)));
    result = applyList(allTransforms, "all", result);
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
