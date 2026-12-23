// The part of the pattern surface for haps and states: the objects
// of the pattern language as globals, `Pattern` as a constructor with a query
// function of the score, and the methods which query a pattern or work on its
// haps, spans and states. Those are objects of this side.
//
// Source: `pattern_implementation`, `native_query_method`, `with_haps`,
// `with_hap` (`surface/setup/pattern_surface.rs`, `pattern/mod.rs`), and the
// hap helpers of `install/compat/patterns.rs`.

import type { Binding, PatternObject } from "./binding.ts";
import { Fraction, FractionFunction, Hap, State, TimeSpan } from "./objects.ts";
import { define, type Surface } from "./surface.ts";
import { isScoreFunction, type ScoreFunction } from "./tape.ts";

type Whole = TimeSpan | undefined;
type Choose = (first: Whole, second: Whole) => Whole;

/** A pattern, as these methods use it. */
interface Queried extends PatternObject {
  query(state: State): Hap[];
  queryArc(begin: unknown, end: unknown, controls?: Record<string, unknown>): Hap[];
  firstCycle(withContext?: boolean): Hap[];
  withHaps(map: (haps: Hap[]) => Hap[]): Queried;
  withHap(map: (hap: Hap) => Hap): Queried;
  withHapSpan(map: (span: TimeSpan) => TimeSpan): Queried;
  withQuerySpan(map: (span: TimeSpan) => TimeSpan): Queried;
  withValue(map: unknown): Queried;
  bindWhole(choose: Choose, map: (value: unknown) => unknown): Queried;
  setSteps(steps: unknown): Queried;
  _steps: Fraction | undefined;
  stripContext(): Queried;
  discreteOnly(): Queried;
}

export function installQuery(binding: Binding, surface: Surface): void {
  const { proto, scope } = surface;
  const library = scope as Record<string, ScoreFunction>;

  // `new Pattern(query, steps)`: the pattern asks the function for its haps.
  // The function is also the `query` of the object. `Pattern` is an ordinary
  // function so `new Pattern(...)` answers the new pattern, and the
  // prototype is the one of every pattern, so `instanceof` holds.
  function construct(query?: unknown, steps?: unknown): Queried {
    if (!isScoreFunction(query)) {
      throw new TypeError("this.query is not a function");
    }
    const pattern = binding.patternFromQuery(query, steps);
    define(pattern, "query", query);
    return pattern as Queried;
  }
  construct.prototype = binding.Pattern.prototype;
  Object.freeze(construct);
  scope.Pattern = construct;
  scope.Fraction = FractionFunction;
  scope.TimeSpan = TimeSpan;
  scope.Hap = Hap;
  scope.State = State;

  const methods: object & ThisType<Queried> = {
    /** The haps of a pattern for a state. */
    query(state: unknown) {
      if (!(state instanceof State)) throw new TypeError("Pattern.query requires a State");
      return binding.queryState(this, state);
    },
    /** The haps of a span of time. */
    queryArc(begin: unknown, end: unknown, controls?: Record<string, unknown>) {
      return binding.queryState(this, new State(new TimeSpan(begin, end), controls));
    },
    /** A pattern whose haps are `f(haps)` of the haps of `pat`. */
    withHaps(map: (haps: Hap[]) => Hap[]) {
      if (map === undefined) throw new TypeError(".withHaps() expects 1 inputs but got 0.");
      return construct((state: State) => {
        if (typeof map !== "function") throw new TypeError("func is not a function");
        return map(this.query(state));
      });
    },
    /** Each hap becomes `f(hap)`. */
    withHap(map: (hap: Hap) => Hap) {
      if (map === undefined) throw new TypeError(".withHap() expects 1 inputs but got 0.");
      return this.withHaps((haps) => haps.map(map));
    },
    withHapSpan(map: (span: TimeSpan) => TimeSpan) {
      return this.withHap((hap) => hap.withSpan(map));
    },
    withHapTime(map: (time: unknown) => unknown) {
      return this.withHapSpan((span) => span.withTime(map));
    },
    withContext(map: (context: Hap["context"]) => Hap["context"]) {
      return this.withHap((hap) => hap.withContext(map));
    },
    setContext(context: Hap["context"]) {
      return this.withHap((hap) => hap.setContext(context));
    },
    /** The number of steps in a cycle, or undefined for a pattern with no steps. */
    get _steps() {
      const steps = library["host steps"](this) as string | undefined;
      return steps && new Fraction(steps);
    },
    get hasSteps() {
      return this._steps !== undefined;
    },
    withSteps(map: (steps: Fraction) => unknown) {
      return this.setSteps(this._steps && map(this._steps));
    },
    withLoc(start: unknown, end: unknown) {
      return library["host span"](this, start, end);
    },
    withQueryTime(map: (time: unknown) => unknown) {
      return this.withQuerySpan((span) => span.withTime(map));
    },
    /** A query for which the function answers nothing has no haps. */
    withQuerySpanMaybe(map: (span: TimeSpan) => Whole) {
      return construct((state: State) => {
        const span = map(state.span);
        return span ? this.query(state.setSpan(span)) : [];
      });
    },
    withState(map: (state: State) => State) {
      return construct((state: State) => this.query(map(state)));
    },
    firstCycle(withContext = false) {
      return (withContext ? this : this.stripContext()).queryArc(0, 1);
    },
    get firstCycleValues() {
      return this.firstCycle().map((hap) => hap.value);
    },
    get showFirstCycle() {
      return this.firstCycle().map((hap) => {
        const { begin, end } = hap.wholeOrPart();
        return `${hap.value}: ${begin.toFraction()} - ${end.toFraction()}`;
      });
    },
    /** The fragments of one event become one hap again. */
    defragmentHaps() {
      const add = (made: Hap[], hap: Hap): Hap[] => {
        const { whole, part, value } = hap;
        const at = made.findIndex(
          (other) =>
            (part.end.equals(other.part.begin) || part.begin.equals(other.part.end)) &&
            hap.showWhole() === other.showWhole(),
        );
        if (at < 0) return [...made, hap];
        const [other] = made.splice(at, 1);
        const joined = new TimeSpan(part.begin.min(other.part.begin), part.end.max(other.part.end));
        return add(made, new Hap(whole, joined, value, hap.combineContext(other)));
      };
      return this.discreteOnly().withHaps((haps) => haps.reduce(add, []));
    },
    /** The haps of the pattern `map(value)` inside each hap, with the whole that `choose` makes. */
    bindWhole(choose: Choose, map: (value: unknown) => unknown) {
      return construct((state: State) =>
        this.query(state).flatMap((outer) =>
          (library.reify(map(outer.value)) as Queried)
            .query(state.setSpan(outer.part))
            .map(
              (hap) =>
                new Hap(
                  choose(outer.whole, hap.whole),
                  hap.part,
                  hap.value,
                  outer.combineContext(hap),
                ),
            ),
        ),
      );
    },
    /** Each function of the pattern on each value, with the whole that `choose` makes. */
    appWhole(choose: Choose, values: unknown) {
      return this.bindWhole(choose, (map) => (library.reify(values) as Queried).withValue(map));
    },
  };
  for (const [name, method] of Object.entries(Object.getOwnPropertyDescriptors(methods))) {
    Object.defineProperty(proto, name, method);
    // The raw name, as `installSurface` gives one to the methods of the module.
    if (method.value && !(`_${name}` in proto)) Object.defineProperty(proto, `_${name}`, method);
  }
}
