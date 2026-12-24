// The evaluator of the Worker: one score text in, one outcome out. The tests use
// the real transpiler module and the real engine module, and a player which
// records what the evaluator asks of the engine. Firefox gives the position of an
// exception on the error object, and Node does not: the browser test covers
// the exception of a real score, and these tests feed the evaluator the numbers.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  createEvaluator,
  errorPlace,
  type Outcome,
  type Player,
  placeOfByte,
} from "../../src/engine/evaluate.ts";
import { type Binding, messageOf } from "../../src/engine/score/binding.ts";
import { createTranspiler, type Exports } from "../../src/engine/transpiler.ts";
import type { TraceEvent } from "../../src/protocol.ts";
import { open } from "./score-fixture.ts";

const TRANSPILER = new URL(
  "../../../target/wasm32-unknown-unknown/release/rustel_web_transpiler.wasm",
  import.meta.url,
);
const module = new WebAssembly.Module(readFileSync(TRANSPILER));
const FRAME = 4096;

/** The evaluator on a new host, and the calls made on the engine. */
async function setup(make?: (module: WebAssembly.Module) => Exports) {
  const transpiler = createTranspiler(module, make);
  const { host, binding } = await open(() => transpiler);
  const calls: string[] = [];
  let lastHandle = 0;
  const player: Player = {
    setCps: (cps, frame) => calls.push(`cps ${cps} at ${frame}`),
    setScore: (handle, frame) => {
      lastHandle = handle;
      calls.push(`score at ${frame}`);
      return null;
    },
  };
  const evaluate = createEvaluator({ transpiler, host, player, frame: () => FRAME });
  const queryLast = (start: number, end: number) =>
    binding.query(new binding.Pattern(lastHandle), start, end);
  return { evaluate, calls, transpiler, queryLast, host, binding, handle: () => lastHandle };
}

/** The engine at 48 kHz, and what the page tells it of the hands of a player. */
function stage(binding: Binding) {
  const engine = binding.exports as unknown as {
    memory: WebAssembly.Memory;
    engine_init(rate: number): number;
    engine_scratch(bytes: number): number;
    engine_set_slider(idLength: number, value: number, frame: number): bigint;
    engine_midi(namesLength: number, move: number, frame: number): void;
    engine_set_score(handle: number, frame: number): number;
    engine_play(frame: number): void;
    engine_launch_at(cycle: number): void;
    engine_turn(frame: number, freeRecords: number): number;
    engine_trace_ptr(): number;
    engine_trace_len(): number;
  };
  engine.engine_init(48_000);
  const text = (value: string) => {
    const at = engine.engine_scratch(value.length);
    new TextEncoder().encodeInto(value, new Uint8Array(engine.memory.buffer, at, value.length));
    return value.length;
  };
  return {
    engine,
    slide: (id: string, value: number) => engine.engine_set_slider(text(id), value, 0),
    /** A message of the second of three inputs, or the names of the inputs alone. The third is off. */
    midi: (frame: number, [status, first, second] = [0, 0, 0]) => {
      const move = status && (1 << 24) | (status << 16) | (first << 8) | second;
      engine.engine_midi(text("Launchpad\nArturia KeyStep 32\n\tDigitakt"), move, frame);
    },
    /** The next turn: how many events go to the renderer, and their traces. */
    turn: (frame: number): { events: number; traces: TraceEvent[] } => {
      const events = engine.engine_turn(frame, 64);
      const length = engine.engine_trace_len();
      const bytes = new Uint8Array(engine.memory.buffer, engine.engine_trace_ptr(), length);
      return { events, traces: length ? JSON.parse(new TextDecoder().decode(bytes)) : [] };
    },
  };
}

function refusal(outcome: Outcome) {
  assert.equal(outcome.ok, false);
  return outcome as Extract<Outcome, { ok: false }>;
}

describe("a score text with a diagnostic", () => {
  test("is refused at the first diagnostic, with its place in the score text, and runs nothing", async () => {
    const { evaluate, calls } = await setup();
    // Byte offsets count UTF-8: the é takes 2 bytes, and the place counts UTF-16 units.
    const outcome = refusal(await evaluate('const é = 1;\nnote("c3 e3"'));
    assert.match(outcome.error, /Expected `\)`/);
    assert.deepEqual(outcome.position, { line: 2, column: 13 });
    assert.deepEqual(calls, []);
  });

  test("counts a byte offset in UTF-16 units", () => {
    assert.deepEqual(placeOfByte("aé\n😀x", 0), { line: 0, column: 0 });
    assert.deepEqual(placeOfByte("aé\n😀x", 3), { line: 0, column: 2 });
    assert.deepEqual(placeOfByte("aé\n😀x", 8), { line: 1, column: 2 });
    assert.deepEqual(placeOfByte("aé\n😀x", 99), { line: 1, column: 3 });
  });
});

describe("the position of an exception", () => {
  // Firefox counts lines and columns in the source of the Function from 1. The
  // source holds 2 lines of the Function constructor and 2 of the wrapper
  // before the body.
  const fromFunction = (bodyLine: number, bodyColumn: number) => ({
    fileName: "worker.js line 1 > Function",
    lineNumber: bodyLine + 5,
    columnNumber: bodyColumn + 1,
  });

  test("goes from the Function, through the final return, to the score text", async () => {
    const { transpiler } = await setup();
    const text = 'setcps(1)\nnote("c3 e3")';
    const transpiled = transpiler.run(text);
    assert.equal(transpiled.body, "setcps(1);\nreturn note(m('c3 e3', 15));");
    const place = (line: number, column: number) =>
      errorPlace(fromFunction(line, column), text, transpiled, transpiler);
    assert.deepEqual(place(0, 0), { line: 0, column: 0 });
    // `note` follows the 7 characters of `return `.
    assert.deepEqual(place(1, 7), { line: 1, column: 0 });
    // Inside the mini-notation string, the map goes by token.
    assert.deepEqual(place(1, 14), { line: 1, column: 7 });
    // Inside the added return, the place is the start of the expression.
    assert.deepEqual(place(1, 3), { line: 1, column: 0 });
    // A line the body does not have.
    assert.equal(place(9, 0), undefined);
  });

  test("is undefined for an error with no place, or from a file of the glue", async () => {
    const { transpiler } = await setup();
    const text = "note('c3')";
    const transpiled = transpiler.run(text);
    assert.equal(errorPlace(new Error("x"), text, transpiled, transpiler), undefined);
    assert.equal(errorPlace(null, text, transpiled, transpiler), undefined);
    const glue = { ...fromFunction(0, 0), fileName: "worker.js" };
    assert.equal(errorPlace(glue, text, transpiled, transpiler), undefined);
    // V8 stack frames match only genuine `at ... <anonymous>:line:col` stack lines.
    const v8 = new Error("v8 fail");
    v8.stack = "Error: ignore <anonymous>:99:99 in message\n    at eval (<anonymous>:5:13)";
    assert.deepEqual(errorPlace(v8, text, transpiled, transpiler), { line: 0, column: 5 });
  });

  test("reads the place and the words of WebKit", async () => {
    const { transpiler } = await setup();
    const text = 's("bd")\nnote(\'c3(3,8)\').s("bd").foo(1).gain(1)';
    const transpiled = transpiler.run(text);
    const last = transpiled.body.split("\n").length - 1;
    const callee = "note('c3(3,8)').s(m('bd', 27)).foo";
    const end = (transpiled.body.split("\n")[last] ?? "").indexOf(".foo") + ".foo".length;
    const inScore = {
      message: `${callee} is not a function. (In '${callee}(1)', '${callee}' is undefined)`,
      line: last + 5,
      column: end + 1,
      stack: "@\n@https://app.example/worker.js:5:374",
    };
    assert.deepEqual(errorPlace(inScore, text, transpiled, transpiler), { line: 1, column: 24 });
    const inGlue = { ...inScore, sourceURL: "https://app.example/worker.js" };
    assert.equal(errorPlace(inGlue, text, transpiled, transpiler), undefined);
    for (const [message, words] of [
      [inScore.message, "note(...).s(...).foo is not a function"],
      ["Can't find variable: kit", "kit is not defined"],
      [
        `undefined is not an object (evaluating '${callee}.x')`,
        "undefined is not an object (evaluating 'note(...).s(...).foo.x')",
      ],
      ["f is not a function", "f is not a function"],
      ["boom (at the end)", "boom (at the end)"],
    ]) {
      assert.equal(messageOf({ message }), words);
    }
  });

  test("is the place of the name that fails, in a line with a label too", async () => {
    const { evaluate } = await setup();
    for (const [text, line, column] of [
      ["s('bd').gain(kit())", 1, 14],
      ["setcps(1)\n$: s('bd')\n  .gain(kit())", 3, 9],
      ["$: s('bd').foo()", 1, 12],
      ["hats: stack(s('hh'), s('sd').foo())", 1, 30],
      ['note("c3 e3").foo(1).gain("0.1 0.2")', 1, 15],
      ['note("c3")\n  .lpf("400 800").foo("a")', 2, 19],
      ['stack(s("foo"), s("bd")).foo("a b")', 1, 26],
    ] as const) {
      assert.deepEqual(refusal(await evaluate(text)).position, { line, column }, text);
    }
  });

  test("is the one inside a callback that fails", async () => {
    const { evaluate } = await setup();
    for (const [text, line, column] of [
      ['setcps(1)\nnote("c3").lpf("400 800").every(2, (x) => x.foo("a")).gain(1)', 2, 45],
      ["note('c3')\n  .every(2, (x) => x\n    .fast(2)\n    .foo(1))\n  .gain(1)", 4, 6],
      ["const up = (x) => {\n  return x.foo(1);\n};\nnote('c3').every(2, up)", 2, 12],
      ["register('up', (n, pat) => {\n  return pat.foo(n);\n});\nnote('c3').up(1)", 2, 14],
      ["note('c3').every(2,\n  (x) => x.lpf(kit))", 2, 16],
      ["note('c3').every(2, (x) =>\n  x.superimpose((y) =>\n    y.foo(2)))", 3, 7],
      ["note('c3').superimpose(\n  (x) => x.foo(1),\n  (x) => x.fast(2).bar(1))", 2, 12],
      // A value which has no place of its own.
      ["note('c3')\n  .every(2, () => {\n    throw 'mine';\n  })", 2, 4],
    ] as const) {
      assert.deepEqual(refusal(await evaluate(text)).position, { line, column }, text);
    }
  });

  test("is added to the refusal of a score which throws", async () => {
    const { evaluate, calls } = await setup();
    const fake =
      "Object.assign(new Error('boom'), { fileName: 'w.js line 1 > Function', lineNumber: 7, columnNumber: 7 })";
    const outcome = refusal(await evaluate(`note('c3');\nnote('e3');\nthrow ${fake};`));
    assert.equal(outcome.error, "boom");
    // Function line 7 is body line 2, which is score line 3. Column 7 is index 6.
    assert.deepEqual(outcome.position, { line: 3, column: 7 });
    assert.deepEqual(calls, []);
    // A throw of a bare value has a message and no place.
    assert.deepEqual(refusal(await evaluate("throw 'bare';")), { ok: false, error: "bare" });
  });
});

describe("the tempo of a score", () => {
  test("reaches the engine before the pattern, with the current frame", async () => {
    const { evaluate, calls } = await setup();
    const out = await evaluate("setcps(1.5)\nnote('c3')");
    assert.equal(out.ok, true);
    assert.equal(out.cps, 1.5);
    assert.deepEqual(calls, [`cps 1.5 at ${FRAME}`, `score at ${FRAME}`]);
  });

  test("takes every spelling, and cycles per minute are divided by 60", async () => {
    const { evaluate, calls } = await setup();
    for (const [call, cps] of [
      ["setCps(2)", 2],
      ["setcps(0.25)", 0.25],
      ["cps(3)", 3],
      ["setCpm(90)", 1.5],
      ["setcpm(30)", 0.5],
      ["tidal`setcps 0.75`", 0.75],
      ["mondo`(setcpm 27)`", 0.45],
    ] as const) {
      calls.length = 0;
      await evaluate(`${call}\nnote('c3')`);
      assert.deepEqual(calls, [`cps ${cps} at ${FRAME}`, `score at ${FRAME}`], call);
    }
  });

  test("is left alone when the score sets none, or when the score fails", async () => {
    const { evaluate, calls } = await setup();
    await evaluate("note('c3')");
    assert.deepEqual(calls, [`score at ${FRAME}`]);
    calls.length = 0;
    refusal(await evaluate("setcps(2)\nthrow new Error('late');"));
    refusal(await evaluate("setcps(-1)\nnote('c3')"));
    assert.deepEqual(calls, []);
  });

  test("getCps reads the tempo of the score, else the tempo that plays", async () => {
    const { evaluate, queryLast } = await setup();
    const decay = async (score: string) => {
      assert.equal((await evaluate(score)).ok, true, score);
      return /decay: ?([\d.]+)/.exec(new TextDecoder().decode(queryLast(0, 1).bytes))?.[1];
    };
    assert.equal(await decay("setcpm(60)\nnote('c3').decay(0.25 / getCps())"), "0.25");
    assert.equal(await decay("note('c3').decay(0.25 / getCps())"), "0.5");
  });
});

describe("a setup call of native rustel", () => {
  test("theme, preload and clearHydra let the lanes play", async () => {
    const { evaluate, queryLast } = await setup();
    for (const setupCall of [
      'theme("night")',
      'await preload("bd sd")',
      "await initHydra()\nclearHydra()",
    ]) {
      const out = await evaluate(`${setupCall}\n$: s("bd sd")`);
      assert.equal(out.ok, true, setupCall);
      assert.equal(queryLast(0, 1).count, 2, setupCall);
    }
  });

  test("preload asks for each sound it names", async () => {
    const { evaluate } = await setup();
    const asked = async (score: string) => {
      const out = await evaluate(`${score}\n$: s("bd")`);
      return out.ok && out.preload;
    };
    const bdHh4 = [
      ["bd", 0],
      ["hh", 4],
    ];
    assert.deepEqual(await asked('await preload("bd hh:4")'), bdHh4);
    assert.deepEqual(await asked("preload('bd hh:4')"), bdHh4);
    assert.deepEqual(await asked("preload(['bd', 'hh:4'])"), bdHh4);
  });
});

describe("the hands of a player", () => {
  async function held(score: string) {
    const { evaluate, queryLast, binding } = await setup();
    const hands = stage(binding);
    assert.equal((await evaluate(score)).ok, true, score);
    return { ...hands, haps: () => new TextDecoder().decode(queryLast(0, 1).bytes) };
  }

  test("move a score which reads the pointer", async () => {
    const { haps, slide } = await held("n(0).pan(mousex).lpf(mousey.range(100, 500))");
    assert.match(haps(), /pan:0 cutoff:100/);
    slide("pointer x", 0.25);
    slide("pointer y", 0.5);
    assert.match(haps(), /pan:0.25 cutoff:300/);
  });

  test("move a score which reads a gamepad", async () => {
    const { haps, slide } = await held(
      "const gp = gamepad(0)\n$: note('c3').mask(gp.a).lpf(gp.x1.range(100, 4000)).pan(gp.y2_2)",
    );
    assert.equal(haps(), "", "a pad with no button down");
    slide("pad 0 0", 1);
    assert.match(haps(), /cutoff:2050 pan:0 /);
    slide("pad 0 17", 1);
    slide("pad 0 20", -1);
    assert.match(haps(), /cutoff:4000 pan:-1 /);
  });

  test("move a score which reads the keys", async () => {
    const { haps, slide } = await held(
      "$: n(0).whenKey('Control:j', (x) => x.n(1))\n$: n(2).mask(keyDown('Shift'))",
    );
    const played = () => haps().match(/n:\d/g);
    assert.deepEqual(played(), ["n:0"]);
    slide("key Control", 1);
    slide("key Shift", 1);
    assert.deepEqual(played(), ["n:0", "n:2"], "the chord has one more key");
    slide("key J", 1);
    assert.deepEqual(played(), ["n:1", "n:2"]);
    slide("key Shift", 0);
    slide("key Control", 0);
    assert.deepEqual(played(), ["n:0"]);
  });

  test("open a lane with a run of buttons", async () => {
    const { haps, slide } = await held("n(0).mask(gamepad(1).btnSequence('ab'))");
    for (const [part, down] of [
      ["pad 1 0", 1],
      ["pad 1 0", 0],
      ["pad 1 1", 1],
    ] as const) {
      assert.equal(haps(), "");
      slide(part, down);
    }
    assert.notEqual(haps(), "");
  });

  test("move a score which reads a control of a MIDI input", async () => {
    const { haps, midi } = await held(
      "const cc = await midin('KeyStep')\n$: n(0).pan(cc(74)).gain(cc(74, 2))",
    );
    assert.match(haps(), /pan:0 gain:0/);
    midi(0, [0xb0, 74, 127]);
    assert.match(haps(), /pan:1 gain:0/);
    midi(0, [0xb1, 74, 127]);
    assert.match(haps(), /pan:1 gain:1/);
  });
});

describe("a name of the reference", () => {
  // A score, then the haps of its first cycle as native rustel gives them.
  const SCORES: [string, ...string[]][] = [
    ['s(stackRight("bd sd", "hh"))', "0/1 → 1/2 | s:bd", "1/2 → 1/1 | s:sd", "1/2 → 1/1 | s:hh"],
    ['s(polymeter(["a b", "c"]))', "0/1 → 1/4 | s:a", "1/4 → 1/2 | s:b", "1/2 → 1/1 | s:c"],
    ["superimpose(x => x.rev(), n(0))", "0/1 → 1/1 | n:0", "0/1 → 1/1 | n:0"],
    ["plyWith(2, x => x.add(n(2)), n(0))", "0/1 → 1/2 | n:0", "1/2 → 1/1 | n:2"],
    ["n(0)._fast(2)", "0/1 → 1/2 | n:0", "1/2 → 1/1 | n:0"],
    ["all(pianoroll)\nn(0).video('clip.mp4')", "0/1 → 1/1 | n:0"],
    ["n(0).gain(getTime() + 0.25)", "0/1 → 1/1 | n:0 gain:0.25"],
    ["sliderWithID('cut', 900)\nn(0).lpf(sliderValues['cut'])", "0/1 → 1/1 | n:0 cutoff:900"],
    [
      "slider(0.4, 0, 1)\nsliderWithID('cut', 9)\nn(0).label(['cut' in sliderValues, ...Object.entries(sliderValues)].join(' '))",
      "0/1 → 1/1 | n:0 label:true 7:10 0.4 cut 9",
    ],
    ['n("0 2").bind(v => pure(v.n + 1))', "0/1 → 1/2 | 1", "1/2 → 1/1 | 3"],
    ['"0 1 2".fmap(x => "3 4").polyJoin()', "0/1 → 1/3 | 3", "1/3 → 2/3 | 4", "2/3 → 1/1 | 3"],
    ["fastcat(x => x + 1, x => x * 2).appLeft(pure(7))", "0/1 → 1/2 | 8", "1/2 → 1/1 | 14"],
    ["fold(2, n(0))", "0/1 → 1/1 | n:0 distort:2 distortvol:1 distorttype:fold"],
    ["const { knob } = createParams('knob')\nn(0).knob(3)", "0/1 → 1/1 | n:0 knob:3"],
    // Tidal: a call and a template, a section, an operator.
    [`tidal('d1 $ take 1 $ n "0 1"')`, "0/1 → 1/1 | n:0"],
    ['tidal`d1 $ n (stackLeft ["0", "1"])`', "0/1 → 1/1 | n:0", "0/1 → 1/1 | n:1"],
    ['tidal`d1 $ superimpose rev $ n "0"`', "0/1 → 1/1 | n:0", "0/1 → 1/1 | n:0"],
    ['tidal`d1 $ plyWith 2 (|+ n 2) $ n "0"`', "0/1 → 1/2 | n:0", "1/2 → 1/1 | n:2"],
    ['tidal`d1 $ n (withValue (+ 60) "0")`', "0/1 → 1/1 | n:60"],
    ['tidal`d1 $ 1.5 ~> n "<0 1>"`', "-1/2 ⇜ (0/1 → 1/2) | n:0", "(1/2 → 1/1) ⇝ 3/2 | n:1"],
    ['tidal`d1 $ n "5" ||+ n "1 2"`', "0/1 → 1/2 | n:6", "1/2 → 1/1 | n:7"],
    ['tidal`d1 $ n "7" |% n "3"`', "0/1 → 1/1 | n:1"],
    ["tidal`d1 $ n (cat (4 : [1..2]))`", "0/1 → 1/1 | n:4"],
    // Mondo: a word which is no function is a text.
    ["mondo`note [d4 e4] # vowel a`", "0/1 → 1/2 | note:d4 vowel:a", "1/2 → 1/1 | note:e4 vowel:a"],
    ["mondo`n 0 # layer (# rev) (# gain 2)`", "0/1 → 1/1 | n:0", "0/1 → 1/1 | n:0 gain:2"],
    ["mondo`n 0 # asym 2`", "0/1 → 1/1 | n:0 distort:2 distortvol:1 distorttype:asym"],
    ["mondo`n 0 # FX (lpf 900)`", "0/1 → 1/1 | n:0 FX:[{cutoff:900}]"],
    ["register('mine', (x, p) => p.pan(x))\nmondo`n 0 # mine .3`", "0/1 → 1/1 | n:0 pan:0.3"],
  ];

  test("plays as in native rustel, in a script, in Tidal and in Mondo", async () => {
    const { evaluate, queryLast } = await setup();
    for (const [score, ...haps] of SCORES) {
      assert.deepEqual({ score, ok: (await evaluate(score)).ok }, { score, ok: true });
      const text = new TextDecoder().decode(queryLast(0, 1).bytes);
      assert.equal(text, haps.map((hap) => `[ ${hap} ]\n`).join(""), score);
    }
  });
});

describe("a score which plays", () => {
  /** The events for the renderer and the lines of the log, over most of cycle 0. */
  async function played(score: string) {
    const { evaluate, binding, handle } = await setup();
    const { engine, turn } = stage(binding);
    assert.equal((await evaluate(score)).ok, true, score);
    engine.engine_set_score(handle(), 0);
    engine.engine_play(0);
    const log: string[] = [];
    let events = 0;
    for (let frame = 0; frame < 86_400; frame += 480) {
      const next = turn(frame);
      events += next.events;
      for (const { log: line } of next.traces) if (line !== undefined) log.push(line);
    }
    return { events, log };
  }

  test("plays each key of a MIDI input one time, at once, also when the score changes", async () => {
    const { evaluate, binding, handle } = await setup();
    const { engine, turn, midi } = stage(binding);
    const run = async (sound: string, frame: number) => {
      const score = `const kb = await midikeys('KeyStep')\n$: kb(0.5).s("${sound}")`;
      assert.equal((await evaluate(score)).ok, true);
      engine.engine_set_score(handle(), frame);
    };
    await run("sine", 0);
    engine.engine_play(0);
    const heard: string[] = [];
    for (let frame = 0; frame < 192_000; frame += 480) {
      if (frame === 24_000) midi(frame, [0x90, 60, 100]);
      if (frame === 96_000) await run("square", frame);
      if (frame === 120_000) midi(frame, [0x90, 64, 100]);
      if (frame === 121_440) midi(frame, [0x80, 64, 0]);
      for (const { s, n, f } of turn(frame).traces) {
        const late = f - (n === 60 ? 24_000 : 120_000);
        assert.ok(late > 0 && late < 960, `${n} sounds ${late} frames after the key`);
        heard.push(`${s} ${n}`);
      }
    }
    assert.deepEqual(heard, ["sine 60", "square 64"]);
  });

  test("keeps the start of a timeline until the music starts again", async () => {
    const { evaluate, binding, handle } = await setup();
    const { engine, turn } = stage(binding);
    let frame = 0;
    /** The note at each onset. The events of an edit take the place of the ones before. */
    const notes = new Map<number, number | undefined>();
    const until = (cycle: number) => {
      for (; frame < cycle * 96_000; frame += 4_800) {
        for (const { f, n } of turn(frame).traces) notes.set(f, n);
      }
    };
    const edit = async (score: string) => {
      assert.equal((await evaluate(score)).ok, true);
      engine.engine_set_score(handle(), frame);
    };
    await edit('note("<c3 d3 e3 f3>").timeline(1)');
    engine.engine_play(frame);
    until(5.2);
    await edit('note("<c4 d4 e4 f4>").timeline(1)');
    until(7.2);
    await edit('note("<c4 d4 e4 f4>").timeline(-1)');
    until(10.2);
    assert.deepEqual(
      [...notes.values()].slice(0, 11),
      [48, 50, 52, 53, 48, 50, 64, 65, 62, 64, 65],
    );
    notes.clear();
    engine.engine_play(frame);
    until(13);
    assert.deepEqual([...notes.values()].slice(0, 3), [60, 62, 64]);
  });

  test("names the MIDI input which is off or not there", async () => {
    const { evaluate, binding, handle } = await setup();
    const { engine, turn, midi } = stage(binding);
    await evaluate(
      "const kb = await midikeys('Rocket')\nconst cc = await midin('digitakt')\n$: kb().s('sine').gain(cc(7))",
    );
    engine.engine_set_score(handle(), 0);
    engine.engine_play(0);
    midi(0);
    assert.deepEqual(
      turn(0).traces.map((trace) => trace.log),
      [
        '[midi] MIDI input "Rocket" not found; available: Launchpad, Arturia KeyStep 32, Digitakt',
        "[midi] Digitakt is not enabled for MIDI in. Switch it on in the devices panel.",
      ],
    );
  });

  test("logs what the score prints", async () => {
    const { log } = await played("console.log('take', 2)\nconsole.warn('dry')\nn(0)");
    assert.deepEqual(log, ["take 2", "[warn] dry"]);
  });

  test("logs what a call of the score asks for", async () => {
    for (const [call, line] of [
      ["log()", "[hap] 0/1 → 1/1: s:bd"],
      ["logValues((value) => value.s)", "bd"],
      ["print({ round: 1 })", "[print(line:1)] 0    : s:bd"],
      ["_print({ round: 1 })", "[print(line:1)] 0    : s:bd"],
      ["video()", "[warn] video() draws only in native rustel: the web app plays no video clip."],
    ]) {
      assert.equal((await played(`s("bd").${call}`)).log[0], line, call);
    }
  });

  test("plays with the names of another host, and logs each one time", async () => {
    const said = (name: string) => `[warn] ${name} is not supported in rustel`;
    for (const [score, same, names] of [
      ['note("c3").draw(0).bypass(0).draw(1)._bypass(1)', 'note("c3")', ["draw", "bypass"]],
      [
        'stack(func(0.2).draw(0.3), superdough(), note("c3"))',
        'note("c3")',
        ["func", "draw", "superdough"],
      ],
      ['stack(note("c3"), note("e3").pan(accX.range(0, 1)))', 'note("c3")', ["accX"]],
      ["register('ratchet', (pat) => pat.fast(2))\nnote('c3').ratchet()", 'note("c3*2")', []],
      ['const x = 0.5\nnote("c3 e3").gain(x)', 'note("c3 e3")', []],
    ] as const) {
      const { events, log } = await played(score);
      assert.equal(events, (await played(same)).events, score);
      assert.deepEqual(log, names.map(said), score);
    }
  });

  test("logs a chord which nothing can voice", async () => {
    const { log } = await played("chord('CmM7').voicing()");
    assert.deepEqual(log, ['[query error] unknown chord "CmM7" in the ireal voicings']);
  });

  test("calls a function of the score with each event, or in place of the sound", async () => {
    const hook = (rest: string) =>
      `s("bd sd").onTrigger((hap, now, cps, at) => console.log(hap.value.s, cps, at > now)${rest})`;
    const beside = await played(hook(""));
    assert.deepEqual(beside.log, ["bd 0.5 true", "sd 0.5 true"]);
    assert.ok(beside.events > 0);
    assert.deepEqual(await played(hook(", true")), { events: 0, log: beside.log });
    const thrown = await played("s('bd*4').onTriggerTime(() => { throw new Error('no lamp') })");
    assert.deepEqual(thrown.log, ["[query error] no lamp"]);
  });

  test("calls the functions of a score until the line of the next one", async () => {
    const { host, binding, transpiler } = await setup();
    const { engine, turn } = stage(binding);
    let frame = 0;
    const setScore = (handle: number, at: number) => {
      engine.engine_set_score(handle, at);
      return null;
    };
    const player = { setCps: () => {}, setScore };
    const evaluate = createEvaluator({ transpiler, host, player, frame: () => frame });
    const log: string[] = [];
    const playTo = (seconds: number) => {
      for (; frame < seconds * 48_000; frame += 480) {
        for (const trace of turn(frame).traces) if (trace.log) log.push(trace.log);
      }
    };
    const score = (name: string) => `s("bd*8").onTrigger(() => console.log('${name}'))`;
    await evaluate(score("old"));
    engine.engine_play(0);
    playTo(3.7);
    // Cycle 2 starts at 4 seconds.
    engine.engine_launch_at(2);
    await evaluate(score("new"));
    playTo(4.9);
    assert.deepEqual(log, [...Array(16).fill("old"), ...Array(4).fill("new")]);
  });
});

describe("the transpiler instance", () => {
  test("is dropped after a trap, and the next score runs on a new instance", async () => {
    let made = 0;
    const { evaluate, calls } = await setup((module) => {
      const exports = new WebAssembly.Instance(module, {}).exports as unknown as Exports;
      made += 1;
      // A request the memory cannot hold traps inside the module.
      return made === 1
        ? { ...exports, tp_scratch: () => exports.tp_scratch(0xfffffff0) }
        : exports;
    });
    const outcome = refusal(await evaluate("note('c3')"));
    assert.match(outcome.error, /^The transpiler stopped on this score/);
    assert.equal(outcome.position, undefined);
    assert.equal(made, 2);
    const recovered = await evaluate("note('c3')");
    assert.equal(recovered.ok, true);
    assert.deepEqual(calls, [`score at ${FRAME}`]);
  });
});

describe("all() composition and hush()", () => {
  test("multiple all() calls compose in declaration order on all lanes", async () => {
    const { evaluate, queryLast } = await setup();
    const score = `
      all(x => x.fast(2))
      all(x => x.late(1).filterWhen(t => t.gte(1)))
      $: note("c3").s("sqr")
    `;
    const out = await evaluate(score);
    assert.equal(out.ok, true);
    const cycle0 = queryLast(0, 1);
    const cycle1 = queryLast(1, 2);
    // Second all() suppresses cycle 0 via filterWhen(t => t.gte(1)); first all() doubles density in cycle 1.
    assert.equal(cycle0.count, 0);
    assert.equal(cycle1.count, 2);
  });

  test("all(x => x.crib(...))._scope() followed by all(x => x.late(1).filterWhen(...)) works together", async () => {
    const { evaluate, queryLast } = await setup();
    const score = `
      register('crib', (intro, loop, repeats, end, pat) => stack(
        pat.filterWhen(t => t.lt(intro)),
        pat.rib(intro, loop).late(intro).filterWhen(t => t.gte(intro) && t.lt(intro + loop * repeats)),
        pat.rib(intro + loop, end).late(intro + loop * repeats).filterWhen(t => t.gte(intro + loop * repeats) && t.lt(intro + loop * repeats + end)),
      ))
      setCpm(140/4)
      all(x => x.crib(2, 62, 2, 17.25))._scope()
      all(x => x.late(1).filterWhen(t => t.gte(1)))
      $: note("<c3 e3 g3 c4>").s("sqr").color("blue")._punchcard()._scope()
    `;
    const out = await evaluate(score);
    assert.equal(out.ok, true);
    assert.equal(queryLast(0, 1).count, 0);
    assert.ok(queryLast(1, 3).count >= 2);
  });

  test("hush() silences prior lanes and transforms", async () => {
    const { evaluate, queryLast } = await setup();
    const out = await evaluate(`
      $: note("c3 e3").s("sqr")
      all(x => x.fast(2))
      hush()
    `);
    assert.equal(out.ok, true);
    assert.equal(queryLast(0, 2).count, 0);
  });
});

describe("score callback and registered body reclamation", () => {
  test("reclaims superseded closures and registered bodies across repeated re-evaluations", async () => {
    const { evaluate, queryLast, binding } = await setup();
    const liveBodies = () =>
      (binding.exports as unknown as { bind_live_bodies: () => number }).bind_live_bodies();
    for (let i = 0; i < 40; i += 1) {
      const score = `
        register('acid', (cut, pat) => pat.lpf(cut))
        stack(
          note("c3 e3").every(2, p => p.fast(2)),
          note("c2 g2").acid("<${400 + i} ${900 + i}>")
        ).withValue(v => v)
      `;
      const out = await evaluate(score);
      assert.equal(out.ok, true);
    }
    // The last score and the one before it, which plays until the last one takes over.
    assert.ok(
      binding.liveCallbacks() <= 6,
      `expected bounded callbacks, got ${binding.liveCallbacks()}`,
    );
    assert.ok(liveBodies() <= 4, `expected bounded bodies, got ${liveBodies()}`);
    assert.ok(queryLast(0, 2).count > 0);
  });

  test("failed re-evaluation preserves currently playing callbacks and discards failed ones", async () => {
    const { evaluate, queryLast, binding } = await setup();
    const liveBodies = () =>
      (binding.exports as unknown as { bind_live_bodies: () => number }).bind_live_bodies();
    const ok1 = await evaluate(`
      register('bump', (n, pat) => pat.fast(n))
      note("c3 e3").bump("<1 2>").withValue(v => v)
    `);
    assert.equal(ok1.ok, true);
    const cbBefore = binding.liveCallbacks();
    const bodiesBefore = liveBodies();

    const fail = await evaluate(`
      note("g3").withValue(v => v);
      throw new Error("bad edit");
    `);
    assert.equal(fail.ok, false);
    assert.equal(binding.liveCallbacks(), cbBefore);
    assert.equal(liveBodies(), bodiesBefore);
    // Previously committed pattern still queries cleanly through its callbacks and body.
    assert.equal(queryLast(0, 2).count, 6);
  });

  test("persistent register() stays live across scores and reclaims once overwritten", async () => {
    const { evaluate, queryLast, binding } = await setup();
    const ok1 = await evaluate(`
      const saved = note("c4").withValue(v => v);
      register('plusSaved', (n, pat) => stack(pat.fast(n), saved));
      note("c3").plusSaved("<1 2>")
    `);
    assert.equal(ok1.ok, true);
    const count1 = queryLast(0, 2).count;
    assert.ok(count1 >= 5);

    // Score 2 reuses Score 1's persistent register (which captures `saved` + its closure!).
    const ok2 = await evaluate(`note("e3").plusSaved("<1 2>")`);
    assert.equal(ok2.ok, true);
    assert.equal(queryLast(0, 2).count, count1);

    // Score 3 overwrites 'plusSaved'. Score 4 takes over from it, so nothing uses Score 1 now.
    const ok3 = await evaluate(`
      register('plusSaved', (n, pat) => pat.fast(n));
      note("g3").plusSaved("<1 2>")
    `);
    assert.equal(ok3.ok, true);
    assert.equal(queryLast(0, 2).count, 3);
    assert.equal((await evaluate(`note("b3").plusSaved("<1 2>")`)).ok, true);
    assert.ok(
      binding.liveCallbacks() <= 2,
      `expected reclaimed callbacks, got ${binding.liveCallbacks()}`,
    );
  });

  test("rustel main additions: each, groupmod, chunkBackInto, 2-arg controls, colour, flux, fscope", async () => {
    const { evaluate, queryLast } = await setup();
    const res = await evaluate(`
      each(x => x.fast(2))
      $: gain(0.5, note("c3 e3")).s("sawtooth").group(1).colour("cyan")._fscope().print()
      $: lpf("400 1600").groupmod(1)
      $: note("g3 b3").s("square").chunkBackInto(2, x => x.add(note(12))).flux(rev)
    `);
    assert.equal(res.ok, true);
    const q = queryLast(0, 2);
    assert.ok(q.count >= 16, `expected >= 16 haps from each(fast(2)) lanes, got ${q.count}`);
  });

  test("native tidal, initTidal, mondo, mondolang, and mondi frontends evaluate with source spans", async () => {
    const { evaluate, queryLast } = await setup();

    const t1 = await evaluate(`
      tidal\`
        f = fast 2 . rev
        d1 $ let g = gain 0.85 in every 2 f $ s "bd*2 ~ sd ~" # g
        d2 $ note "c3 e3 g3 b3" # s "sawtooth" |+ note "0 12"
      \`
    `);
    assert.equal(t1.ok, true);
    const qT = queryLast(0, 2);
    assert.ok(qT.count >= 12, `expected >= 12 tidal haps, got ${qT.count}`);
    assert.ok(qT.context > 0, "expected tidal mini-notation source spans");

    const branch = await evaluate(
      'tidal`if not True then s "bd" else if not False then snd (s "hh", s "sd*3") else silence`',
    );
    assert.equal(branch.ok, true);
    assert.equal(queryLast(0, 1).count, 3);

    const windowed = await evaluate('tidal`within (fst (0,1),1) (fast 2) (s "sd*4")`');
    assert.equal(windowed.ok, true);
    assert.equal(queryLast(0, 1).count, 8);

    const quiet = await evaluate('tidal`do { d1 $ s "bd"; hush }`');
    assert.equal(quiet.ok, true);
    assert.equal(queryLast(0, 1).count, 0);

    const t2 = await evaluate(`
      await initTidal()
      d1(s("bd sd"))
    `);
    assert.equal(t2.ok, true);
    assert.equal(queryLast(0, 1).count, 2);

    const m1 = await evaluate(`
      mondo\`
        $ s [bd*2 ~ sd ~] # gain 0.85
        $ note [c3 e3 g3 b3] # s sawtooth # lpf 1200
      \`
    `);
    assert.equal(m1.ok, true);
    const qM = queryLast(0, 2);
    assert.ok(qM.count >= 12, `expected >= 12 mondo haps, got ${qM.count}`);
    assert.ok(qM.context > 0, "expected mondo source spans");

    const m2 = await evaluate(`
      mondolang\`
        (let ((x [0..3])) (n x # s piano))
      \`
    `);
    assert.equal(m2.ok, true);
    assert.equal(queryLast(0, 1).count, 4);

    const m3 = await evaluate(`s(mondi\`bd:0 sd hh*2\`)`);
    assert.equal(m3.ok, true);
    assert.equal(queryLast(0, 1).count, 4);
  });

  test("Hydra chains work with or without initHydra(), support initCam() and s0.initCam(), and never throw on visual-only scores", async () => {
    const { evaluate, queryLast } = await setup();
    for (const score of [
      `initCam()\nsrc(s0).out()`,
      `s0.initCam()\nsrc(s0).out()`,
      `src(s0).out()`,
      `await initHydra()\ns0.initCam()\nsrc(s0).out()`,
      `osc(10, 0.1, 0.8).kaleid(4).out()`,
      `osc(20, 0.05, H(sine.range(2, 8))).out()`,
      `await initHydra()\ns0.initCam()\nsrc(s0).out()\nnote("c3 e3").s("sawtooth")`,
    ]) {
      const res = await evaluate(score);
      assert.equal(
        res.ok,
        true,
        `expected Hydra score to succeed: ${score} => ${JSON.stringify(res)}`,
      );
    }
    assert.equal(queryLast(0, 1).count, 2);
    const callback = refusal(await evaluate("osc(20, 0.05, H(sine.fmap((v) => v * 2))).out()"));
    assert.match(callback.error, /^H\(\.\.\.\) needs a pattern the engine can query on its own/);
  });
});

describe("a Hydra sketch", () => {
  const sketch = (code: string) => `await initHydra()\n${code}\n$: note("c3")`;

  test("runs with Hydra's lists, numbers, clock and named functions", async () => {
    const { evaluate } = await setup();
    for (const code of [
      "solid([0.8, 4].smooth(), [5, 3].ease('sin').offset(), [1, 20].fast(0.1).fit(0, 1)).out()",
      "const x = mouse.x / width; const y = mouse.y / height",
      "const w = width; const h = height",
      "speed = 0.5; bpm = 120; fps = 12; time = 0",
      "speed = 0.5\n$: speed(2).s('bd')",
      "time = 0\n$: note('c3').lpf(time.mul(200).add(400)).s('sawtooth')",
      "bpm = 120\n$: s('bd').gain(bpm / 240)",
      "bpm = (beats) => setcpm(beats / 4)\nbpm(60)",
      "prev().scale(1.01).blend(osc(10), 0.1).out()",
      "setFunction({ name: 'mine', type: 'src', glsl: '' }); mine().out()",
      "setFunction({ name: 'tint', type: 'color', glsl: '' }); osc(10).tint().out()",
    ]) {
      const outcome = await evaluate(sketch(code));
      assert.equal(outcome.ok, true, `${code}: ${JSON.stringify(outcome)}`);
    }
    // The next score does not have the source.
    assert.equal(refusal(await evaluate(sketch("mine().out()"))).error, "mine is not defined");
  });

  test("is refused for a number that Hydra cannot draw", async () => {
    const { evaluate } = await setup();
    for (const [code, error] of [
      ["osc(NaN).out()", /must be finite/],
      ["osc(9).rotate([0, Infinity]).out()", /must be finite/],
      ["osc([1, 'bad']).out()", /array entry must be a finite number/],
      ["osc([1, 2].ease((x) => x)).out()", /cannot run at render time/],
      ["speed = NaN", /^Hydra's speed takes a finite number$/],
      ["bpm = undefined", /^Hydra's bpm takes a finite number$/],
      ["fps = 'fast'", /^Hydra's fps takes a finite number$/],
      ["time = Infinity", /^Hydra's time takes a finite number$/],
      ["fps = 0", /^Hydra's fps takes a number from 1 to 240$/],
      ["setResolution(-1, 360)", /^setResolution\(width, height\) requires finite positive dim/],
      ["setResolution(NaN, 360)", /requires finite positive dimensions$/],
      ["setResolution(640)", /requires finite positive dimensions$/],
    ] as const) {
      assert.match(refusal(await evaluate(sketch(code))).error, error, code);
    }
  });

  test("runs its hooks while its score plays, and logs an error one time", async () => {
    const { evaluate, host, binding, queryLast } = await setup();
    const { engine, turn } = stage(binding);
    const count = "$: note('c3').fmap((v) => ({ ...v, n: u * 10 + au }))";
    const shown = () => /n:(\d+)/.exec(new TextDecoder().decode(queryLast(0, 1).bytes))?.[1];
    const run = (times: number) => {
      for (let i = 0; i < times; i += 1) host.names.runHooks();
    };
    const hooks = "let u = 0, au = 0\nafterUpdate = () => { au = u }\nupdate(() => { u += 1 })";
    assert.equal((await evaluate(sketch(`${hooks}\nosc(8).out()\n${count}`))).ok, true);
    run(3);
    assert.equal(shown(), "33", "afterUpdate runs after update");
    // The hooks of a refused score do not run, and those of the score that plays go on.
    refusal(await evaluate(sketch("update = () => { throw new Error('refused') }\nnope()")));
    run(1);
    assert.equal(shown(), "44");

    const broken = "update = () => { throw new Error('boom') }\nosc(8).out()";
    const outcome = await evaluate(sketch(broken));
    assert.equal(outcome.ok, true);
    run(3);
    engine.engine_play(0);
    const logs = turn(0).traces.flatMap(({ log }) => log ?? []);
    assert.deepEqual(logs, ["[error] Hydra update(): boom"]);
  });
});

describe("a name that only a callback reads", () => {
  test("is refused with its place when nothing defines it, and the callback does not run", async () => {
    const { evaluate, calls } = await setup();
    const outcome = refusal(await evaluate('const é = () => a0();\nnote("c3")'));
    assert.equal(outcome.error, "a0 is not defined");
    assert.deepEqual(outcome.position, { line: 1, column: 17 });
    assert.deepEqual(calls, []);
    const known = 'const f = () => { throw typeof a0 + Math.sin(time) };\nnote("c3")';
    assert.equal((await evaluate(known)).ok, true);
  });
});

describe("a sample source", () => {
  test("is refused when it names no scheme, as native rustel refuses it", async () => {
    const { evaluate } = await setup();
    const path = refusal(await evaluate('samples("./drums")\n$: s("bd")'));
    assert.equal(path.error, 'samples() URL is invalid: sample source "./drums" names no scheme');
    assert.equal((await evaluate('samples("github:user/kit")\n$: s("bd")')).ok, true);
  });
});

describe("the length of a sound", () => {
  test("comes from the page, with the packs that the score named", async () => {
    const asked: unknown[] = [];
    const transpiler = createTranspiler(module);
    const { host } = await open(
      () => transpiler,
      async (sound, n, ...packs) => {
        asked.push([sound, n, ...packs]);
        return sound === "loop" ? n + 0.5 : `unknown sample "${sound}"`;
      },
    );
    const player: Player = { setCps: () => {}, setScore: () => null };
    const evaluate = createEvaluator({ transpiler, host, player, frame: () => FRAME });
    const got = async (call: string) =>
      refusal(await evaluate(`const got = await ${call}\nthrow new Error('got ' + got)`)).error;

    assert.equal(await got("getDuration('loop')"), "got 0.5");
    assert.equal(await got("getDur('loop:2')"), "got 2.5");
    assert.equal(await got('getDuration(" loop ", 1.7)'), "got 1.5");
    assert.equal(
      await got("Promise.all([getDur('loop', 3), getDur('loop:x')])"),
      'getDuration(): unknown sample "loop:x"',
    );
    assert.match(await got("getDuration('bd')"), /^got 0\.\d+$/, "the module holds this one");
    assert.equal(await got("getDuration()"), "getDuration() requires a sample name");
    for (const n of [-1, "'1'"]) {
      const error = "getDuration() sample index must be a non-negative number";
      assert.equal(await got(`getDuration('loop', ${n})`), error);
    }
    asked.length = 0;
    await got("samples({ loop: ['a.wav'] }, 'https://a.b/').then(() => getDur('loop'))");
    const kit = { source: { loop: ["a.wav"] }, baseUrl: "https://a.b/" };
    assert.deepEqual(asked, [["loop", 0, [kit], []]]);
  });
});

describe("an update which is refused, or waits for something", () => {
  // A score, and an update which writes something that the score still reads.
  const UPDATES: [writes: string, score: string, update: string][] = [
    ["the default chords", "chord('C^7').voicing()", "setDefaultVoicings('lefthand')"],
    [
      "a dictionary of chords",
      "addVoicings('mine', { '^7': ['0 4 7'] })\nchord('C^7').dict('mine').voicing()",
      "addVoicings('mine', { '^7': ['0 5 7'] })",
    ],
    ["the random numbers", "note(irand(24).segment(4))", "useRNG('precise')"],
    [
      "the default join",
      "setDefaultJoin('mix')\npure(40).bind((v) => note(v).add(note(\"0 12\")))",
      "",
    ],
    ["a slider", "note(sliderWithID('key', 48, 0, 99))", "sliderWithID('key', 60, 0, 99)"],
    ["the MIDI map of all lanes", "note('c3').lpf(500).midi('a')", "defaultmidimap({ lpf: 74 })"],
    [
      "a MIDI map with a name",
      "midimaps({ lead: { lpf: 74 } })\nnote('c3').lpf(500).midi('a').midimap('lead')",
      "midimaps({ lead: { lpf: 20 } })",
    ],
  ];

  for (const [writes, score, update] of UPDATES) {
    test(`leaves ${writes} of the score that plays`, async () => {
      const { evaluate, binding, handle } = await setup();
      const { engine, turn } = stage(binding);
      /** The first events of a new start. */
      const start = () => {
        engine.engine_play(0);
        return turn(0).traces.map(({ g, ...event }) => event);
      };
      assert.equal((await evaluate(score)).ok, true);
      engine.engine_set_score(handle(), 0);
      const plays = start();
      assert.notEqual(plays.length, 0);
      refusal(await evaluate(`${update}\nnothing()`));
      assert.deepEqual(start(), plays, "refused");
      const waiting = evaluate(`${update}\nawait 0\n${score}`, [], undefined, () => true);
      assert.deepEqual(start(), plays, "loads");
      const outcome = await waiting;
      assert.equal(outcome.ok && outcome.waits, true);
      assert.deepEqual(start(), plays, "waits");
    });
  }
});

describe("a score which no voice can play", () => {
  test("is refused before the tempo and the sound change", async () => {
    const transpiler = createTranspiler(module);
    const { host } = await open(() => transpiler);
    const engine = host.binding.exports as unknown as {
      memory: WebAssembly.Memory;
      engine_init(sampleRate: number): number;
      engine_check_score(handle: number, cps: number): number;
      engine_set_cps(cps: number, frame: number): void;
      engine_set_score(handle: number, frame: number): number;
      engine_cps(): number;
      engine_play(frame: number): void;
    };
    const layout = engine.engine_init(48_000);
    const errorOf = (code: number) => {
      if (code >= 0) return null;
      const [text, length] = new Uint32Array(engine.memory.buffer, layout + 8, 2);
      return new TextDecoder().decode(new Uint8Array(engine.memory.buffer, text, length));
    };
    let installed = 0;
    const player: Player = {
      check: (handle, cps = 0) => errorOf(engine.engine_check_score(handle, cps)),
      setCps: (cps, frame) => engine.engine_set_cps(cps, frame),
      setScore: (handle, frame) => {
        installed += 1;
        return errorOf(engine.engine_set_score(handle, frame));
      },
    };
    const evaluate = createEvaluator({ transpiler, host, player, frame: () => FRAME });
    // A sound which no pack has refuses nothing: the rest of the score plays.
    const good = await evaluate('setcps(0.75)\nstack(s("bd*4").bus("x"), s("nosuchsound"))');
    assert.equal(good.ok, true);
    engine.engine_play(FRAME);
    for (const [score, reason] of [
      ['s("bd").begin(1.5)', "this plays the sound from 1.5 to 1, which ends before it starts"],
      ['s("sd").bank("tr808").begin(0.75).end(0.25)', "from 0.75 to 0.25, which ends"],
      ['s("sawtooth").cutoff(NaN)', "cutoff must be a finite number"],
      ['s("in:16")', "in:16 is outside the input channels 0 to 15"],
      ['s("bd").withValue(() => { throw new Error("boom"); })', "boom"],
      ['note("c3").fast(1e9)', "covers more than 1000000 cycles"],
      ['s("bd").euclid(3, 100000)', "the Euclidean rhythm requested 100000 steps"],
    ]) {
      const { error } = refusal(await evaluate(`setcps(3)\n${score}`));
      assert.match(error, /^replacement .*last-good score kept/);
      assert.ok(error.includes(reason), error);
    }
    assert.equal(installed, 1);
    assert.equal(engine.engine_cps(), 0.75);
    // Many short events are no reason: the scheduler plays them in small slices.
    assert.equal((await evaluate('s("hh*60000")')).ok, true);
  });
});
