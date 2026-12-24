// The prebakes: score code that runs before each score, on the same host. The
// tests use the real transpiler module and the real engine module.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { createEvaluator, type Outcome } from "../../src/engine/evaluate.ts";
import { createTranspiler } from "../../src/engine/transpiler.ts";
import { open } from "./score-fixture.ts";

const TRANSPILER = new URL(
  "../../../target/wasm32-unknown-unknown/release/rustel_web_transpiler.wasm",
  import.meta.url,
);
const module = new WebAssembly.Module(readFileSync(TRANSPILER));

// All hosts of this file share one global object, so no test leaves a name on it.
const own = new Set(Reflect.ownKeys(globalThis));
afterEach(() => {
  for (const name of Reflect.ownKeys(globalThis)) {
    if (!own.has(name)) Reflect.deleteProperty(globalThis, name);
  }
});

interface Event {
  whole: { begin: number; end: number };
  value: unknown;
  context: { locations?: unknown[] };
}

async function setup() {
  const transpiler = createTranspiler(module);
  const { host, binding } = await open(() => transpiler);
  let handle = 0;
  let installed = 0;
  const player = {
    setCps() {},
    setScore(next: number) {
      handle = next;
      installed += 1;
      return null;
    },
  };
  const evaluate = createEvaluator({ transpiler, host, player, frame: () => 0 });
  /** The events of a cycle of the score that plays. */
  const events = (cycle = 0) =>
    (new binding.Pattern(handle) as unknown as { queryArc(from: number, to: number): Event[] })
      .queryArc(cycle, cycle + 1)
      .sort((one, other) => one.whole.begin - other.whole.begin);
  const values = (cycle = 0) => events(cycle).map(({ value }) => value);
  /** Plays a score, and gives the values of its first cycle or the reason of its refusal. */
  const play = async (score: string, ...prebakes: string[]) => {
    const outcome = await evaluate(score, prebakes);
    return outcome.ok ? values() : outcome.error;
  };
  return { evaluate, events, values, play, binding, installed: () => installed };
}

type Refused = Extract<Outcome, { ok: false }>;

const RIFF = 'globalThis.riff = () => note("c e")';
const SWELL = "register('swell', (amount, pat) => pat.gain(amount))";

describe("a prebake", () => {
  test("gives each later score its names, its methods and its settings, as in native rustel", async () => {
    const { play } = await setup();
    const c = [{ note: "c" }];
    const riff = [{ note: "c" }, { note: "e" }];
    const quiet = [{ s: "bd", gain: 0.5 }];
    for (const [prebake, score, expected] of [
      [RIFF, "riff()", riff],
      [RIFF, "globalThis.riff()", riff],
      ['window.riff = () => note("c e")', "window.riff()", riff],
      ['this.riff = () => note("c e")', "riff()", riff],
      ['Object.assign(globalThis, { riff: () => note("c e") })', "riff()", riff],
      ["Object.defineProperty(globalThis, 'riff', { value: () => note(\"c e\") })", "riff()", riff],
      ["eval('globalThis.riff = () => n(1)')", "riff()", [{ n: 1 }]],
      ["globalThis.three = await Promise.resolve(3)", "n(three)", [{ n: 3 }]],
      ["globalThis.count = 0", "count += 1; n(count)", [{ n: 1 }]],
      // Hydra has these names too.
      ["globalThis.bpm = (x) => n(x)", "bpm(2)", [{ n: 2 }]],
      ["globalThis.time = 3", "n(time)", [{ n: 3 }]],
      // One name can replace a name of the engine, also for the helpers above it.
      [`${RIFF}\nwindow.note = (x) => s(x)`, "riff()", [{ s: "c" }, { s: "e" }]],
      // An assignment alone stays in the prebake.
      ["note = (x) => s(x)", 'note("c")', c],
      [
        "const y = 2; let z = 3; function w() {}",
        "typeof w",
        "the score does not end in a pattern",
      ],
      ["riff = () => silence", "silence", "riff is not defined"],

      [SWELL, 's("bd").swell(0.5)', quiet],
      [SWELL, 'swell(0.5, s("bd"))', "swell is not defined"],
      ["register('fast', (by, pat) => pat.slow(by))", 's("bd*2").fast(2)', [{ s: "bd" }]],
      ["Pattern.prototype.half = function () { return this.gain(0.5) }", 's("bd").half()', quiet],
      ["createParam('knob')", 'note("c").knob(3)', [{ note: "c", knob: 3 }]],
      ["setGainCurve((x) => x * x)", 's("bd").gain(0.5)', [{ s: "bd", gain: 0.25 }]],
      [
        "addVoicings('house', { m: ['0 3 7 10'] })",
        "chord(\"Cm\").dict('house').voicing()",
        ["C4", "Eb4", "G4", "Bb4"].map((note) => ({ note })),
      ],
      ["globalThis.quiet = () => all((x) => x.gain(0.5))", 'quiet()\n$: s("bd")', quiet],
      // What plays in a prebake is no part of a score.
      ['$: s("bd")', 'note("c")', c],
      ["all((x) => x.gain(0.1)); hush()", 'note("c")', c],
      ['s("bd")', "// nothing yet", []],
      ["", 'note("c")', c],
    ] as [string, string, unknown][]) {
      assert.deepEqual(await play(score, prebake), expected, `${prebake}\n---\n${score}`);
    }
  });

  test("leaves nothing behind when another one takes its place", async () => {
    const { play } = await setup();
    const chords = 'chord("C7").voicing()';
    const plain = await play(chords);
    const all = [
      RIFF,
      SWELL,
      "register('fast', (by, pat) => pat.slow(by))",
      "window.s = () => silence",
      "Pattern.prototype.half = 1",
      "setGainCurve((x) => x * x)",
      "setDefaultVoicings('legacy')",
    ].join("\n");
    assert.notDeepEqual(await play(chords, all, ""), plain);
    assert.deepEqual(await play('s("bd*2").fast(2).gain(0.5)', "", ""), [
      { s: "bd", gain: 0.5 },
      { s: "bd", gain: 0.5 },
      { s: "bd", gain: 0.5 },
      { s: "bd", gain: 0.5 },
    ]);
    assert.deepEqual(await play(chords), plain);
    assert.equal(await play("riff()"), "riff is not defined");
    for (const name of ["swell", "half"]) {
      assert.match(String(await play(`s("bd").${name}(0.5)`)), /is not a function/);
    }
  });

  test("runs again only when a text of the prebakes is new", async () => {
    const { play } = await setup();
    const list = "globalThis.list = []";
    const score = "list.push(1)\nn(list.length)";
    assert.deepEqual(await play(score, list, ""), [{ n: 1 }]);
    assert.deepEqual(await play(score, list, ""), [{ n: 2 }]);
    assert.deepEqual(await play(score, list, "// new"), [{ n: 1 }]);
    // The second prebake builds on the first one.
    assert.deepEqual(await play(score, list, "list.push(1)"), [{ n: 2 }]);
  });

  test("gives its samples to each score, and no tempo", async () => {
    const { evaluate } = await setup();
    const prebake = "samples('github:a/b')\naliasBank({ TR: 'tr' })\npreload('bd')\ncps(3)";
    for (const text of [undefined, "samples('github:c/d')", "silence"]) {
      const outcome = await evaluate(text, [prebake]);
      assert.ok(outcome.ok);
      const sources = outcome.sampleSpecs.map(({ source }) => source);
      const own = text?.startsWith("samples") ? ["github:c/d"] : [];
      assert.deepEqual(sources, ["github:a/b", ...own]);
      assert.deepEqual(outcome.bankAliases, [{ TR: "tr" }]);
      assert.deepEqual(outcome.preload, [["bd", 0]]);
      if (text !== undefined) assert.equal(outcome.cps, undefined);
    }
  });

  test("marks no text in the score", async () => {
    const { evaluate, events } = await setup();
    await evaluate('stack(riff(), note("g"))', [RIFF]);
    const marked = events().map(({ value, context }) => [value, context.locations?.length ?? 0]);
    assert.deepEqual(marked.sort(), [
      [{ note: "c" }, 0],
      [{ note: "e" }, 0],
      [{ note: "g" }, 1],
    ]);
  });
});

describe("a score takes a name of a prebake", () => {
  test("and gives it back to the next score", async () => {
    const { play } = await setup();
    const own = "register('swell', (amount, pat) => pat.pan(amount))\ns('bd').swell(0.5)";
    assert.deepEqual(await play(own, SWELL), [{ s: "bd", pan: 0.5 }]);
    assert.deepEqual(await play("s('bd').swell(0.5)", SWELL), [{ s: "bd", gain: 0.5 }]);
  });
});

describe("a prebake that fails", () => {
  test("is named with its place, plays no score, and leaves the last ones", async () => {
    const { evaluate, play, installed } = await setup();
    await play("riff()", RIFF, SWELL);
    const place = (line: number, column: number) => ({ line, column });
    for (const [prebake, error, position] of [
      ["globalThis.a = (", /Expected `\)`/, place(1, 17)],
      ["const a = 1\nthrow new Error('boom')", /^boom$/, place(2, 7)],
      ["globalThis.x = foo(1)", /^foo is not defined$/, place(1, 16)],
      // Native rustel refuses these calls here, also when the prebake goes on after them.
      ["setcps(1)", /^setcps\(\) cannot run in a prebake/, place(1, 1)],
      ["try { setcpm(60) } catch {}", /^setcpm\(\) cannot run/, place(1, 7)],
      ["globalThis.quick = () => setCps(1)\nquick()", /^setCps\(\) cannot run/, place(1, 26)],
      ["await midin('pad')", /^midin\(\) cannot run/, place(1, 7)],
      ["await initHydra()", /^initHydra\(\) cannot run/, place(1, 7)],
    ] as [string, RegExp, object][]) {
      const outcome = (await evaluate("silence", [RIFF, prebake])) as Refused;
      assert.equal(outcome.ok, false, prebake);
      assert.match(outcome.error, error);
      assert.deepEqual([outcome.prebake, outcome.position], [1, position], prebake);
    }
    assert.equal(installed(), 1);
    assert.deepEqual(await play('riff().swell(0.5).s("bd")', RIFF, SWELL), [
      { note: "c", gain: 0.5, s: "bd" },
      { note: "e", gain: 0.5, s: "bd" },
    ]);
  });

  test("changes nothing for the score that plays", async () => {
    const { evaluate, values, play } = await setup();
    const score = "riff().fmap((value) => ({ ...value, gain: level })).every(2, (x) => x.fast(2))";
    await play(score, `${RIFF}\nglobalThis.level = 0.5`);
    const [first, second] = [values(0), values(1)];
    assert.equal(first.length, 4);
    for (const prebake of ["globalThis.level = 1; throw 1", "setcps(1)"]) {
      assert.equal((await evaluate(undefined, [prebake])).ok, false);
      assert.deepEqual([values(0), values(1)], [first, second]);
    }
    // Prebakes that run without a score change what its callbacks read.
    assert.equal((await evaluate(undefined, ["globalThis.level = 1"])).ok, true);
    assert.deepEqual(values(1), [
      { note: "c", gain: 1 },
      { note: "e", gain: 1 },
    ]);
  });
});

describe("a helper of a prebake", () => {
  test("can set the tempo for the score that calls it", async () => {
    const { evaluate } = await setup();
    const outcome = await evaluate("bpm(120)\nsilence", ["globalThis.bpm = (x) => setcpm(x / 4)"]);
    assert.equal(outcome.ok && outcome.cps, 0.5);
  });

  test("which throws marks its call in the score", async () => {
    const { evaluate } = await setup();
    const helper = "\n\n\n\nglobalThis.wrong = () => missing.at.all";
    const outcome = (await evaluate('note("c")\n  wrong()', [helper])) as Refused;
    assert.equal(outcome.error, "missing is not defined");
    assert.deepEqual([outcome.prebake, outcome.position], [undefined, { line: 2, column: 3 }]);
    const method = "register('wrong', (n, pat) => pat.missing(n))";
    const { position } = (await evaluate('note("c")\n  .wrong(1)', [method])) as Refused;
    assert.deepEqual(position, { line: 2, column: 4 });
  });

  test("leaves no callbacks when the prebakes change", async () => {
    const { play, binding } = await setup();
    const kick = (by: number) => `globalThis.kick = () => s("bd*2").every(2, (x) => x.fast(${by}))`;
    for (let by = 2; by < 30; by += 1) await play("kick()", kick(by), SWELL);
    assert.ok(binding.liveCallbacks() <= 3, `${binding.liveCallbacks()} callbacks live`);
  });
});
