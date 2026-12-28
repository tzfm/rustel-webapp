// Host-state score names: `.p`/`.q`/`all` lanes, tempo setters and
// `getCps`, gain curve, `samples`, `preload`, `midin`, `midikeys`, `gamepad`,
// `sliderValues`, and `setGainCurve`. The rules of a tempo, a lane, a device and
// a slider are functions of the module, with a space in their name.

import { HYDRA_CLOCK } from "../../hydra-clock.ts";
import type { SampleRequest } from "../samples.ts";
import { type Binding, messageOf, type PatternObject } from "./binding.ts";
import { define, type Surface } from "./surface.ts";

/** One recorded `samples(...)` specification from a score. */
export interface SampleSpec {
  source: unknown;
  baseUrl?: string;
  /** Frame-local synth sounds. No score-provided address is fetched for these. */
  synths?: { name: string; id: number; play: boolean }[];
}

/** A pattern: `preload` reads its first cycle, `cps` calls its method. */
type Haps = {
  queryArc: (begin: number, end: number) => { value: unknown }[];
  cps: (value: unknown) => unknown;
};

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
  /** Keep the effects of the prebakes for each later score, or forget them. */
  keep: (prebakes: boolean) => void;
  /** A prebake runs before there is anything to play, so native rustel refuses some calls in it.
   * `refused` is the first one, which a prebake cannot catch. */
  prebake: { runs: boolean; refused?: Error };
  /** Put the lanes together after the score returned. */
  finish: (returned: unknown) => unknown;
  /** The score plays from now on, and with it the hooks of its sketch. */
  commit: () => void;
  /** Run Hydra's `update` and `afterUpdate` of the score that plays. */
  runHooks: () => void;
  /** The lanes of the score. A `hush` starts another object. */
  lanes: () => object;
}

/** The hooks of Hydra's render loop, in the order in which they run. */
const HYDRA_HOOKS = ["update", "afterUpdate"] as const;
type Hooks = Partial<Record<(typeof HYDRA_HOOKS)[number], unknown>>;

/** Refuses the numbers that Hydra cannot draw, in an argument or in a list. */
function checkHydraArgument(arg: unknown): void {
  const isList = Array.isArray(arg);
  for (const value of isList ? arg : [arg]) {
    if (typeof value === "number" ? !Number.isFinite(value) : isList) {
      throw new TypeError(
        typeof value === "number"
          ? "a hydra numeric argument must be finite (NaN and Infinity are not supported)"
          : "a hydra array entry must be a finite number",
      );
    }
  }
}

/** Hydra's list calls. The page draws a list from the score text, so `fit` alone changes it here. */
function hydraListCall(this: number[], setting: unknown): number[] {
  if (typeof setting === "function") {
    throw new TypeError(
      "array .ease(fn) cannot run at render time here - use one of hydra's easing names, like .ease('sin')",
    );
  }
  checkHydraArgument(setting);
  return this;
}

function fitHydraList(this: number[], low = 0, high = 1): number[] {
  const least = Math.min(...this);
  const share = (high - low) / (Math.max(...this) - least);
  return this.map((entry) => (entry - least) * share + low);
}

// The lockdown freezes the prototype, so the module defines the calls as it loads.
for (const name of ["fast", "smooth", "offset", "ease", "fit"]) {
  Object.defineProperty(Array.prototype, name, {
    value: name === "fit" ? fitHydraList : hydraListCall,
  });
}

/** The length of a sound in seconds, or why nobody knows it. The page finds it with the packs and
 * the aliases that the score named. */
export type LengthOf = (
  sound: string,
  n: number,
  ss: SampleSpec[],
  ba: unknown[],
) => Promise<number | string>;

interface HostExports {
  engine_cps?: () => number;
}

/**
 * Define the names on `surface`. The silence and the `stack` of the module
 * must already be there.
 */
export function installNames(surface: Surface, binding?: Binding, lengthOf?: LengthOf): ScoreNames {
  const { scope, script, proto } = surface;
  const silence = scope.silence as PatternObject;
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
  let hooks: Hooks = {};
  let playingHooks: Hooks = {};
  /** The hooks of the score that plays whose error is in the log. */
  const failedHooks = new Set<string>();
  /** The sources that `setFunction` named. Each is a global until the next score. */
  const hydraSources: string[] = [];
  const prebake: ScoreNames["prebake"] = { runs: false };

  let gainCurve: unknown;
  // What each score starts from: the prebakes can set it.
  let keptCurve: unknown;
  let keptClock: Record<string, unknown> = library;
  const none = JSON.stringify(effects);
  let kept = none;

  function clearLanes(): void {
    lanes = Object.create(null);
    anonymous = 0;
    allTransforms.length = eachTransforms.length = 0;
  }

  /**
   * Hydra's clock settings are globals, so the engine sees each write. The
   * control `speed` and the signal `time` keep their names after a number.
   */
  function openClock(): void {
    for (const [name, [low, high]] of Object.entries(HYDRA_CLOCK)) {
      const own = keptClock[name];
      let value = own;
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get: () => value,
        set(next: unknown) {
          value = next;
          if (!hydraActive || typeof next === "function") return;
          if (typeof next !== "number" || !Number.isFinite(next)) {
            throw new TypeError(`Hydra's ${name} takes a finite number`);
          }
          if (next < low || next > high) {
            throw new RangeError(`Hydra's ${name} takes a number from ${low} to ${high}`);
          }
          value = own ?? next;
        },
      });
    }
  }

  /** A score assigns a hook, as `update = fn`, or passes it, as `update(fn)`. */
  function openHooks(): void {
    const own: Hooks = {};
    hooks = own;
    for (const name of HYDRA_HOOKS) {
      const call = (hook: unknown) => {
        if (typeof hook === "function") own[name] = hook;
        return hydraSelf();
      };
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get: () => own[name] ?? call,
        set(hook: unknown) {
          own[name] = hook;
        },
      });
    }
  }

  function commit(): void {
    playingHooks = hydraActive ? hooks : {};
    failedHooks.clear();
  }

  function runHooks(): void {
    for (const name of HYDRA_HOOKS) {
      const hook = playingHooks[name];
      if (typeof hook !== "function") continue;
      try {
        hook();
      } catch (error) {
        if (binding?.poisoned()) throw error;
        if (!failedHooks.has(name)) library.logger(`Hydra ${name}(): ${messageOf(error)}`, "error");
        failedHooks.add(name);
      }
    }
  }

  function reset(): void {
    clearLanes();
    hydraActive = false;
    openClock();
    openHooks();
    for (const name of hydraSources.splice(0)) Reflect.deleteProperty(globalThis, name);
    gainCurve = keptCurve;
    Object.assign(effects, JSON.parse(kept), { cps: undefined });
  }

  function keep(prebakes: boolean): void {
    kept = prebakes ? JSON.stringify(effects) : none;
    keptCurve = prebakes ? gainCurve : undefined;
    keptClock = library;
    if (prebakes) {
      keptClock = {};
      for (const name in HYDRA_CLOCK) keptClock[name] = globalThis[name as never];
    }
  }

  define(proto, "p", function (this: PatternObject, id: unknown, lane: unknown) {
    if (typeof id === "string") {
      if (id.startsWith("_") || id.endsWith("_")) return silence;
      if (id.includes("$")) id = `${id}${anonymous++}`;
    }
    lanes[id as string] = (
      typeof lane === "number" ? library["host lane"](this, lane) : this
    ) as PatternObject;
    return this;
  });

  define(proto, "q", () => silence);

  const pushTransform = (list: unknown[]) => (t: unknown) => {
    list.push(t);
    return silence;
  };
  scope.all = pushTransform(allTransforms);
  scope.each = pushTransform(eachTransforms);
  // With a pattern, as in `every(2, hush)`, it is silence in place of that pattern.
  scope.hush = (...args: unknown[]) => {
    if (!args.some((arg) => arg instanceof surface.Pattern)) clearLanes();
    return silence;
  };

  const tempo = (perMinute: boolean, lane: boolean) => (value?: unknown, on?: unknown) => {
    // `cps(2, pattern)` is `pattern.cps(2)`, as `fast(2, pattern)` is.
    if (lane && typeof (on as Haps)?.queryArc === "function") return (on as Haps).cps(value);
    const cps = library["host tempo"](value, perMinute, lane);
    // Anything but a number is a lane of the `cps` control.
    if (typeof cps !== "number") return cps;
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
    if (curve != null && typeof curve !== "function") {
      throw new TypeError("setGainCurve requires a function, such as x => x * x");
    }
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

  scope.getDur = scope.getDuration = (...args: unknown[]) => {
    const [sound, n, own] = library["host sound"](...args) as [string, number, number];
    return lengthOf?.(sound, n, effects.sampleSpecs, effects.bankAliases).then((length) => {
      if (typeof length === "number") return length;
      if (own) return own;
      throw new Error(`getDuration(): ${length}`);
    });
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

  // A MIDI input: a function that gives a control, or the keys, as a pattern.
  for (const [name, read] of Object.entries({ midin: "host cc", midikeys: "host keys" })) {
    scope[name] = (input?: unknown) => {
      const device = library["host input"](name, input);
      return Promise.resolve((...args: unknown[]) => library[read](device, ...args));
    };
  }
  // A gamepad: a pattern for each button and stick, and one for a run of buttons.
  scope.gamepad = (index?: unknown) => {
    const pad = library["host pad"](index) as Record<string, unknown>;
    for (const name of ["btnSequence", "btnSeq", "btnseq", "checkSequence"]) {
      pad[name] = (buttons: unknown) => library["host sequence"](index, buttons);
    }
    return pad;
  };

  // The value of each slider and `sliderWithID` by its id, as it stands when read.
  const sliders = () => library["host sliders"]() as object;
  const slider = (_: object, id: PropertyKey) => Reflect.getOwnPropertyDescriptor(sliders(), id);
  script.sliderValues = new Proxy(Object.create(null), {
    get: (target, id) => slider(target, id)?.value,
    has: (target, id) => slider(target, id) !== undefined,
    ownKeys: () => Reflect.ownKeys(sliders()),
    getOwnPropertyDescriptor: slider,
    defineProperty: () => false,
  });

  // Safe Hydra visual chain stubs (app-side WebGL2 HydraEngine parses and renders the chain).
  // Only a script sees them: a bare `a` or `s0` in Mondo is a text.
  const hydraChain: Record<string, unknown> = new Proxy(Object.freeze(Object.create(null)), {
    get: (_, k) => (typeof k === "symbol" || k === "then" ? undefined : hydraSelf),
  });
  const hydraSelf = (...args: unknown[]) => {
    args.forEach(checkHydraArgument);
    hydraActive = true;
    return hydraChain;
  };
  scope.initHydra = () => {
    hydraActive = true;
    return Promise.resolve();
  };
  scope.clearHydra = () => {
    hydraActive = false;
    openHooks();
  };
  for (const fn of "osc noise voronoi gradient solid shape src prev render initCam".split(" ")) {
    const orig = library[fn];
    // `osc(57125, s("bd"))` is the output, and `osc(60, 0.1)` draws.
    const draws = (args: unknown[]) =>
      fn === "osc" && args.length > 1 && !surface.holdsControls(args.at(-1));
    script[fn] = orig
      ? (...args: unknown[]) =>
          hydraActive || args[0] === hydraChain || draws(args) ? hydraSelf(...args) : orig(...args)
      : hydraSelf;
  }
  script.setResolution = (width: unknown, height: unknown) => {
    if (![width, height].every((edge) => Number.isFinite(edge) && (edge as number) > 0)) {
      throw new TypeError("setResolution(width, height) requires finite positive dimensions");
    }
    return hydraSelf();
  };
  for (const buf of "o0 o1 o2 o3 s0 s1 s2 s3".split(" ")) script[buf] = hydraChain;
  script.a = Object.create(hydraChain, { fft: { value: Object.freeze([0, 0, 0, 0]) } });
  // The page draws, so a score reads the numbers of a still picture.
  script.mouse = Object.freeze({ x: 0, y: 0 });
  script.width = 640;
  script.height = 360;
  // The GLSL does not compile. A new transform leaves the chain, a new source draws nothing.
  script.setFunction = ({ name, type }: { name?: unknown; type?: unknown } = {}) => {
    if (typeof name !== "string") {
      throw new TypeError("setFunction({ name, type, glsl }) needs an object with a name");
    }
    if (type === "src" && !(name in scope) && !(name in script) && !(name in globalThis)) {
      (globalThis as Record<string, unknown>)[name] = hydraSelf;
      hydraSources.push(name);
    }
    return silence;
  };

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
        : library.stack(...selected.map((p) => applyList(eachTransforms, "each", p)));
    result = applyList(allTransforms, "all", result);
    if (typeof gainCurve === "function")
      result = shapeGain(result, gainCurve as (gain: unknown) => unknown);
    return result;
  }

  function shapeGain(result: unknown, curve: (gain: unknown) => unknown): unknown {
    const pattern = result as { withValue?: (map: (value: unknown) => unknown) => unknown };
    if (!pattern || typeof pattern.withValue !== "function") return result;
    // A curve that a notation writes, such as `(# mul 0.5)`, answers with a pattern of the level.
    const level = (gain: unknown): unknown => {
      const shaped = curve(gain) as { firstCycleValues?: unknown[] } | undefined;
      return shaped?.firstCycleValues?.[0] ?? shaped;
    };
    return pattern.withValue((value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
      const members = value as Record<string, unknown>;
      const shaped: Record<string, unknown> = { ...members, gain: level(members.gain ?? 0.8) };
      if (members.velocity !== undefined) shaped.velocity = level(members.velocity);
      return shaped;
    });
  }

  for (const name of "setcps setCps setcpm setCpm midin midikeys initHydra H".split(" ")) {
    const call = library[name];
    scope[name] = (...args: unknown[]) => {
      if (!prebake.runs) return call(...args);
      prebake.refused ??= new TypeError(`${name}() cannot run in a prebake. Call it in a score.`);
      throw prebake.refused;
    };
  }

  return { effects, reset, keep, prebake, finish, commit, runHooks, lanes: () => lanes };
}
