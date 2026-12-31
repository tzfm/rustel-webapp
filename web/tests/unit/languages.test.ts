// Mondo and Tidal: each score plays what the script beside it plays. The pairs follow
// `crates/runtime/tests/{mondo,tidal}_frontend.rs`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { createEvaluator, type Player } from "../../src/engine/evaluate.ts";
import { openLanguages } from "../../src/engine/score/languages.ts";
import { openScoreHost, type ScoreHost } from "../../src/engine/score/score.ts";
import { createTranspiler } from "../../src/engine/transpiler.ts";
import { compiled, open } from "./score-fixture.ts";

const TRANSPILER = new URL(
  "../../../target/wasm32-unknown-unknown/release/rustel_web_transpiler.wasm",
  import.meta.url,
);
const transpiler = createTranspiler(new WebAssembly.Module(readFileSync(TRANSPILER)));

/** Runs scores, and gives the notes of the first two cycles or the message of a refusal. */
function player(host: ScoreHost) {
  const { binding } = host;
  let playing = 0;
  const player: Player = {
    setCps: () => {},
    setScore: (handle) => {
      playing = handle;
      return null;
    },
  };
  const evaluate = createEvaluator({ transpiler, host, player, frame: () => 0 });
  return async (score: string): Promise<string> => {
    const outcome = await evaluate(score);
    if (!outcome.ok) return outcome.error;
    const { bytes, thrown } = binding.query(new binding.Pattern(playing), 0, 2);
    return new TextDecoder().decode(bytes) + thrown;
  };
}

const run = player((await open(() => transpiler)).host);

test("scd preserves symbols and scopes named synths to the current score", async () => {
  const renders: string[] = [];
  const host = await openScoreHost(
    await compiled,
    () => transpiler,
    undefined,
    async () => openLanguages,
    async (source) => {
      renders.push(source);
      return JSON.stringify({ synths: [{ name: "bell", id: 1, play: false }] });
    },
  );
  const play = player(host);
  const synth = String.raw`SynthDef(\bell, { |freq=440| Out.ar(0, SinOsc.ar(freq) * 0.05) }).add;`;
  assert.match(await play(`scd\`${synth}\`\nnote('a4').scsynth('bell')`), /s:bell/);
  assert.deepEqual(renders, [`${synth}\n`]);
  assert.match(await play("note('a4').scsynth('bell')"), /Define a SuperCollider/);
  assert.match(await play("s('bd')"), /s:bd/);
  assert.deepEqual(host.names.effects.sampleSpecs, []);
  assert.equal(renders.length, 1);
});

/** Each score of the language plays what the script beside it plays. */
async function playsAs(language: string, rows: [string, string][]): Promise<void> {
  for (const [score, script] of rows) {
    const expected = await run(script);
    assert.match(expected, /^\[ /, script);
    assert.equal(await run(`${language}\`${score}\``), expected, score);
  }
}

/** Each score of the language is refused with the text beside it in the message. */
async function refuses(language: string, rows: [string, string][]): Promise<void> {
  for (const [score, reason] of rows) {
    const message = await run(`${language}\`${score}\``);
    assert.ok(message.includes(reason), `${score}: ${message}`);
  }
}

describe("a Tidal score", () => {
  test("spreads a list over the arguments of a list function, pairs included", () =>
    playsAs("tidal", [
      ['d1 $ s $ polymeter ["bd sd cp", "hh hh"]', 's(polymeter("bd sd cp", "hh hh"))'],
      ['d1 $ s $ timeCat [(3, "bd*2"), (1, "sd")]', 's(timeCat([3, "bd*2"], [1, "sd"]))'],
      [
        'd1 $ seg 4 $ wchoose [(s "bd", 3), (s "sd", 1)]',
        'wchoose([s("bd"), 3], [s("sd"), 1]).seg(4)',
      ],
      ['d1 $ arrange [(1, s "bd*2"), (1, s "sd")]', 'arrange([1, s("bd*2")], [1, s("sd")])'],
      // A list of functions stays one argument, and the pattern follows it.
      [
        'd1 $ superimpose [fast 2, fast 3] $ s "bd"',
        's("bd").superimpose(x => x.fast(2), x => x.fast(3))',
      ],
    ]));

  test("gives pick and squeeze their arguments one at a time", () =>
    playsAs("tidal", [
      [
        'd1 $ pick "0 1" $ [note "c3 e3", note "g3 b3"]',
        'pick([note("c3 e3"), note("g3 b3")])("0 1")',
      ],
      [
        'd1 $ squeeze "0 1" $ [note "c3 e3", note "g3 b3"]',
        'squeeze("0 1")([note("c3 e3"), note("g3 b3")])',
      ],
    ]));

  test("takes a text, a value and a span where the call documents one", () =>
    playsAs("tidal", [
      [
        'd1 $ note "c3" # s "bytebeat" # bbexpr "t*(t>>5|t>>8)"',
        "note('c3').s('bytebeat').bbexpr('t*(t>>5|t>>8)')",
      ],
      [
        'd1 $ edoScale ["C4", "LLsLLLs", 2, 1] $ n "0 1 2 3"',
        "n(\"0 1 2 3\").edoScale(['C4', 'LLsLLLs', 2, 1])",
      ],
      ['d1 $ as ["note", "clip"] $ "c:.5 a:1"', "\"c:.5 a:1\".as(['note', 'clip'])"],
      [
        'setDefaultVoicings "lefthand"\nd1 $ voicing $ chord "Cm7"',
        "setDefaultVoicings('lefthand')\nchord('Cm7').voicing()",
      ],
      ['d1 $ struct (binaryN 5 4) $ s "bd"', "s('bd').struct(binaryN(5, 4))"],
      ["d1 $ n (base 5 2 4)", "n(base(5, 2, 4))"],
      ['d1 $ zoom (0.25, 0.75) $ note "c3 d3 e3 f3"', 'note("c3 d3 e3 f3").zoom(0.25, 0.75)'],
      [
        'let span = (0.25, 0.75)\nd1 $ focus span $ note "c3 d3 e3 f3"',
        'note("c3 d3 e3 f3").focus(0.25, 0.75)',
      ],
    ]));

  test("compares the values of both sides of a condition", async () => {
    const rows: [string, boolean][] = [
      ['"a" == "a"', true],
      ['"a" /= "a"', false],
      ['"a" < "b"', true],
      ['"b" > "a" && not (2 < 1)', true],
      ['"2" < "10"', true],
      ['"2" <= 1 || "a" >= "b"', false],
      ['"0"', false],
      ['"~"', false],
      ['"1 2"', true],
    ];
    await playsAs(
      "tidal",
      rows.map(([condition, holds]) => [
        `d1 $ n (if ${condition} then 1 else 0)`,
        holds ? "n(1)" : "n(0)",
      ]),
    );
    // Between two patterns `<` takes the values of one side.
    await playsAs("tidal", [
      [
        'd1 $ s "sine" # note "c3 e3" < gain "0.2 0.8"',
        's("sine").note("c3 e3").keep(gain("0.2 0.8"))',
      ],
    ]);
  });

  test("maps a function which gives a value or a pattern", () =>
    playsAs("tidal", [
      ['d1 $ note ((+ 12) <$> "48 52")', 'note("60 64")'],
      ['d1 $ note (fmap (\\x -> x * 2) "24 26")', 'note("48 52")'],
      ['d1 $ (# gain 0.5) <$> s "bd sn"', 's("bd sn").gain(0.5)'],
      ['d1 $ note "c4 e4" # gain (ref (\\x -> 0.5))', 'note("c4 e4").gain(0.5)'],
    ]));

  test("hands the pattern to a function on either side of `#`", async () => {
    for (const [call, method] of [
      ["osc 57125", "osc(57125)"],
      ["osc", "osc()"],
      ["superdirt 57120 57110", "superdirt(57120, 57110)"],
      ['sdbus 0 "lpf" 500', "sdbus(0, 'lpf', 500)"],
      ['midi "IAC Bus 1"', "midi('IAC Bus 1')"],
      ['over (n "0 3")', 'over(n("0 3"))'],
      ["noisehat", "noisehat()"],
      ["fast 2", "fast(2)"],
      ['markcss "color:red"', "markcss('color:red')"],
    ]) {
      const script = `note("c3 e3").${method}`;
      await playsAs("tidal", [
        [`d1 $ note "c3 e3" # ${call}`, script],
        [`d1 $ note "c3 e3" |> ${call}`, script],
        [`d1 $ (# ${call}) $ note "c3 e3"`, script],
        [`d1 $ ${call} $ note "c3 e3"`, script],
      ]);
    }
    // Two patterns of numbers are no controls, so `#` takes the right ones.
    await playsAs("tidal", [['d1 $ n ("0 1" # "5")', 'n("5 5")']]);
  });

  test("refuses a right side which changes nothing", () =>
    refuses("tidal", [
      ['d1 $ note "c3 e3" # 5', "# expects controls on its right"],
      ['d1 $ note "c3 e3" # gain', "gain on the right of # needs a value"],
      ['d1 $ note "c3 e3" # run', "run on the right of # needs a value"],
      ['d1 $ note "c3 e3" # sdbus 0', "still needs an argument"],
      ['d1 $ fast 2 # note "c3"', "# expects a pattern on its left"],
      ['d1 $ n ("0 1" + fast 2)', "+ expects a pattern on its right"],
      ['d1 $ note "c3 e3" # p "lead"', "a lane goes before its pattern"],
      ["d1 $ fast 2", "d1 expects a pattern, not a function"],
      ["d1 $ [1, 2]", "d1 expects a pattern"],
      ['d1 $ 12 <$> "48 52"', "<$> expects a function"],
      ['d1 $ if "1 2" < "3" then n 1 else n 2', "< compares two values"],
      ["loop x = loop x\nd1 $ loop 1", "evaluation depth exceeded"],
    ]));
});

describe("a Mondo score", () => {
  test("gives a call its arguments as the method reads them", () =>
    playsAs("mondo", [
      ["note [c4 e4] # midi 0", 'note("c4 e4").midi(0)'],
      ['note [c4 e4] # midi "Midi Through"', "note(\"c4 e4\").midi('Midi Through')"],
      ["note c4 # osc", 'note("c4").osc()'],
      ["note c4 # superdirt 57125", 'note("c4").superdirt(57125)'],
      ["note c4 # superdirt", 'note("c4").superdirt()'],
      ["note c3 # s sawtooth # fold 2 0.5", 'note("c3").s("sawtooth").fold(2, 0.5)'],
      ["note <~ c3> # s sawtooth # fold 2", 'note("<~ c3>").s("sawtooth").fold(2)'],
      ["note c3 # s sawtooth # partials 1", 'note("c3").s("sawtooth").partials(1)'],
      ["s bd # noisehat", 's("bd").noisehat()'],
      ["s bd # zap 0.5", 's("bd").zap(0.5)'],
      ["s bd # markcss 'color:red'", "s(\"bd\").markcss('color:red')"],
      ["randrun 4 # note", "randrun(4).note()"],
      [
        "note [c3 e3] # bind (fn (x) (pure x # fast 2))",
        'note("c3 e3").bind(x => pure(x).fast(2))',
      ],
      ["s [bd sd] # every 2 (fast 2)", 's("bd sd").every(2, x => x.fast(2))'],
      ["s [bd sd] # superimpose rev", 's("bd sd").superimpose(rev)'],
    ]));

  test("finds the names which the score makes", () =>
    playsAs("mondo", [
      ["n [0 2 4] # sc", 'n("0 2 4").sc()'],
      ["let ((x 5)) (n [0 x])", 'n("0 5")'],
      ["let ((f (fn (p) (fast 2 p)))) (n [0 1] # f)", 'n("0 1").fast(2)'],
    ]));

  test("keeps the steps of the result of a call", () =>
    playsAs("mondo", [
      ["s {bd hh sd}%4", 's("{bd hh sd}%4")'],
      ["{{a b c} d}", 'stepcat(stepcat("a", "b", "c"), "d")'],
      ["[(replicate 2 a) b]", '"a!2 b"'],
    ]));

  test("rests where a pattern of functions rests", () =>
    playsAs("mondo", [
      ["note [c3 e3 g3] # <~ rev>", 'note("c3 e3 g3").rev().mask("<0 1>")'],
      ["note [c3 e3] # <~ (# fast 2)>", 'note("c3 e3").fast(2).mask("<0 1>")'],
    ]));

  test("runs a call on the whole score while it is read, and once", () =>
    playsAs("mondo", [
      ...["each (# fast 2)", "all (# fast 2)", "each (fast 2)"].map((call): [string, string] => [
        `$ (note [c3 e3])\n$ (note [g4 b4])\n$ (${call})`,
        '$: note("c3 e3").fast(2)\n$: note("g4 b4").fast(2)',
      ]),
      ["$ (note [c3 e3])\n$ (hush)\n$ (note [g4 b4])", 'note("g4 b4")'],
      ["$ (note [g4 b4])\n$ (note [c3 e3] # hush)", 'note("g4 b4")'],
      [
        "$ (setDefaultVoicings lefthand)\n$ (chord Cm7 # voicing)",
        "setDefaultVoicings('lefthand')\nchord(\"Cm7\").voicing()",
      ],
      ["$ (setGainCurve (# mul 0.5))\n$ (note c3 # gain 0.5)", 'note("c3").gain(0.25)'],
    ]));

  test("reads the value of a constant condition", () =>
    playsAs(
      "mondo",
      Object.entries({
        "1": 1,
        "0.5": 1,
        true: 1,
        bd: 1,
        "<~ 1>": 1,
        "0": 0,
        false: 0,
        "~": 0,
      }).map(([condition, holds]) => [
        `note (if ${condition} c3 g3)`,
        holds ? 'note("c3")' : 'note("g3")',
      ]),
    ));

  test("refuses what is no pattern", () =>
    refuses("mondo", [
      ["s bd # 5", "expected function, got 5"],
      ["$ s bd\n$ s hh # fast", "is a function, not a pattern"],
      ["$ s bd\n$ hush", "is a function, not a pattern"],
      ["setcpm # call 0 120", "expected function"],
      ["$ (def (again x) (again x))\n$ (again 1)", "evaluation depth exceeded"],
    ]));
});

test("a score in a language which did not load is refused, and a script plays", async () => {
  const loads: string[] = [];
  const host = await openScoreHost(
    await compiled,
    () => transpiler,
    undefined,
    async () => {
      loads.push("load");
      throw new Error("Mondo and Tidal did not load.");
    },
  );
  const play = player(host);
  assert.match(await play('s("bd")'), /s:bd/);
  assert.deepEqual(loads, []);
  assert.match(await play("mondo`s bd`"), /Mondo and Tidal did not load\./);
  assert.match(await play('tidal`d1 $ s "bd"`'), /Mondo and Tidal did not load\./);
  // The next play asks again.
  assert.equal(loads.length, 2);
});
