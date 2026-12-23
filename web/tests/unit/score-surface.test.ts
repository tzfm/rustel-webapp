// The names of the surface, the callbacks and the install list.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import type { ScoreHost } from "../../src/engine/score/score.ts";
import { STAND_IN } from "../../src/engine/score/surface.ts";
import { open, type Pattern } from "./score-fixture.ts";

describe("a registered combinator", () => {
  test("several arguments to a one-input method are a sequence", async () => {
    const { scope, lines } = await open();
    const base = () => scope.s(scope.m("bd sd", 0)) as unknown as Pattern;
    const spoken = lines(base().fast(2, 4));
    assert.equal(spoken, lines(base().fast(scope.m("2 4", 0))));
    assert.equal(spoken, lines(base().fast(scope.seq(2, 4))));
    assert.notEqual(spoken, lines(base().fast(2)));
  });

  test("a wrong count throws", async () => {
    const { scope } = await open();
    const base = () => scope.s(scope.m("bd sd", 0)) as unknown as Pattern;
    assert.throws(() => base().fast(), {
      name: "TypeError",
      message: ".fast() expects 1 inputs but got 0.",
    });
    assert.throws(() => base().every(2), {
      name: "TypeError",
      message: ".every() expects 2 inputs but got 1.",
    });
    assert.throws(() => base().rev(1), {
      name: "TypeError",
      message: ".rev() expects 0 inputs but got 1.",
    });
    assert.throws(() => base().bite(2), {
      name: "TypeError",
      message: ".bite() expects 2 inputs but got 1.",
    });
    assert.throws(() => base().fast(() => 1), {
      name: "TypeError",
      message: /does not accept a function/,
    });
    assert.throws(() => (scope.note as () => unknown)(), {
      name: "TypeError",
      message: "note() needs a value",
    });
  });

  test("a time which is no number is an error of the query", async () => {
    const { scope, query } = await open();
    const base = scope.s(scope.m("bd sd", 0)) as unknown as Pattern;
    const wrong = scope.m("a", 0);
    const same = ((x: Pattern) => x) as never;
    assert.equal(query(base.loopAt(wrong)).thrown, 'loopAt: "a" is not a number');
    assert.equal(query(base.plyWith(wrong, same)).thrown, 'plyWith: "a" is not a number');
    assert.equal(query(base.plyForEach(wrong, same)).thrown, 'plyForEach: "a" is not a number');
  });

  test("a pair, a list of patterns and a pattern after the value", async () => {
    const { scope, lines } = await open();
    const m = (text: string) => scope.m(text, 0) as unknown as Pattern;
    // One step less each time, in two parts.
    assert.equal(lines(m("a b c d").shrink(m("1:2"))), lines(m("a b c d b c d")));
    // The tempo of this pattern, not of the score.
    assert.equal(lines(scope.cps(2, m("a b"))), lines(m("a b").cps(2)));
    // Each ratio of the scale is a pattern.
    assert.equal(
      lines(m("0 1 2").xen([m("1:1"), m("5:4"), m("3:2")])),
      lines(m("0 1 2").xen([1, 5 / 4, 3 / 2])),
    );
  });

  test("the free form is curried and takes the pattern last", async () => {
    const { scope, lines } = await open();
    const base = scope.s(scope.m("bd sd", 0)) as unknown as Pattern;
    const method = lines(base.fast(2));
    assert.equal(lines(scope.fast(2)(base)), method);
    assert.equal(lines(scope.fast(2, base)), method);
    assert.equal(lines(scope.fast()(2)(base)), method);
    assert.equal(typeof scope.fast(2), "function");
  });

  test("a tagged combinator as an argument needs no callback", async () => {
    const { scope, binding, lines } = await open();
    const base = () => scope.s(scope.m("a b c", 0)) as unknown as Pattern;
    const crossings = binding.crossings();
    const reference = lines(base().every(2, scope.rev as never));
    const partial = lines(base().jux(scope.fast(2) as never));
    assert.equal(binding.crossings(), crossings);
    // The same call with a function of the score crosses and gives the same haps.
    assert.equal(lines(base().every(2, ((x: Pattern) => x.rev()) as never)), reference);
    assert.equal(lines(base().jux(((x: Pattern) => x.fast(2)) as never)), partial);
    assert.ok(binding.crossings() > crossings);
  });

  test("a bound pattern keeps the function on the callback path", async () => {
    const { scope, binding, lines } = await open();
    const base = () => scope.s(scope.m("a b c", 0)) as unknown as Pattern;
    const crossings = binding.crossings();
    const bound = lines(base().off(0.25, scope.add(scope.n(scope.m("1 2", 0))) as never));
    assert.ok(binding.crossings() > crossings);
    assert.match(bound, /n:/);
  });
});

describe("a callback", () => {
  test("an exception inside fmap is an error of the query", async () => {
    const { scope, query } = await open();
    const failing = (scope.m("1 2", 0) as unknown as Pattern).fmap(() => {
      throw new Error("boom in the score");
    });
    const result = query(failing);
    assert.equal(result.count, 0);
    assert.match(result.thrown, /boom in the score/);
  });

  test("an exception inside a pattern function is an error of the query", async () => {
    const { scope, query } = await open();
    const base = scope.s(scope.m("a b", 0)) as unknown as Pattern;
    const failing = base.every(scope.m("<1 2>", 0), (() => {
      throw new RangeError("boom in a transformer");
    }) as never);
    assert.match(query(failing).thrown, /boom in a transformer/);
  });

  test("a value function maps every hap", async () => {
    const { scope, lines } = await open();
    const mapped = (scope.m("1 2", 0) as unknown as Pattern).fmap(
      ((value: number) => value * 10) as never,
    );
    assert.match(lines(mapped), /\| 10 \]\n.*\| 20 \]/);
  });

  test("a callback which calls back into the binding", async () => {
    const { scope, binding, lines } = await open();
    const crossings = binding.crossings();
    // A value function builds a pattern with m and the module joins the result.
    const joined = (scope.m("0 1", 0) as unknown as Pattern)
      .fmap(((value: number) => scope.fast(2, scope.m(`${value} ${value}`, 0))) as never)
      .innerJoin();
    assert.equal(lines(joined).trim().split("\n").length, 2 * 2 * 2);
    // A pattern function builds with m and composes with the argument.
    const base = scope.n(scope.m("0 1", 0)) as unknown as Pattern;
    const layered = base.superimpose(((x: Pattern) =>
      x.add(scope.n(scope.m("10 20", 0)))) as never);
    assert.match(lines(layered), /n:10/);
    assert.ok(binding.crossings() > crossings);
  });

  test("a callback nests through a second query", async () => {
    const { scope, binding, lines } = await open();
    const inner = scope.m("5", 0) as unknown as Pattern;
    const outer = (scope.m("1 2", 0) as unknown as Pattern).fmap(((value: number) => {
      // A query inside a callback, on a second pattern.
      return binding.query(inner as never, 0, 1).count + value;
    }) as never);
    assert.match(lines(outer), /\| 2 \]\n.*\| 3 \]/);
  });
});

describe("base", () => {
  test("gives the last digits of each number in one step", async () => {
    const { scope, lines } = await open();
    assert.equal(
      lines(scope.base(scope.m("7175 543", 0), 10, 3)),
      lines(scope.m("[1 7 5] [5 4 3]", 0)),
    );
    assert.equal(lines(scope.base(5, 2)), lines(scope.m("1 0 1", 0)));
  });
});

describe("the pick family", () => {
  /** The value of every hap, in the order of the lines. */
  const values = (lines: string): string[] =>
    lines
      .trim()
      .split("\n")
      .map((line) => (line.split("| ").pop() ?? "").replace(" ]", ""));

  test("a lookup is a list or an object, picked by index or by name", async () => {
    const { scope, lines } = await open();
    const base = () => scope.m("0 1", 0) as unknown as Pattern;
    const named = (scope.m("a b", 0) as unknown as Pattern).pick({
      a: scope.m("x", 0),
      b: scope.m("y", 0),
    } as never);
    assert.deepEqual(values(lines(named)).slice(0, 2), ["x", "y"]);
    assert.deepEqual(
      values(lines(base().pick([scope.m("x", 0), scope.m("y", 0)] as never))).slice(0, 2),
      ["x", "y"],
    );
    // A string reads as an object of its characters.
    assert.deepEqual(values(lines(base().pick("xy" as never))).slice(0, 2), ["x", "y"]);
  });

  test("pick clamps an index and pickmod takes the remainder", async () => {
    const { scope, lines } = await open();
    const lookup = () => [scope.m("x", 0), scope.m("y", 0), scope.m("z", 0)] as never;
    const selector = () => scope.m("5", 0) as unknown as Pattern;
    assert.equal(values(lines(selector().pick(lookup())))[0], "z");
    assert.equal(values(lines(selector().pickmod(lookup())))[0], "z");
    const four = () => scope.m("4", 0) as unknown as Pattern;
    assert.equal(values(lines(four().pick(lookup())))[0], "z");
    assert.equal(values(lines(four().pickmod(lookup())))[0], "y");
  });

  test("an empty call and a missing lookup are refused", async () => {
    const { scope, query } = await open();
    const base = scope.m("0", 0) as unknown as Pattern;
    assert.throws(() => base.pick(), { message: ".pick() expects 1 input but got 0." });
    assert.throws(() => base._pick(), { message: "Cannot convert undefined or null to object" });
    assert.throws(() => scope.squeeze(scope.m("0", 0), "xy"), {
      message: "xs.map is not a function",
    });
    assert.equal(query(base.pickF(scope.m("0", 0), [scope.rev] as never)).thrown, "");
    assert.throws(() => base.pickF(1), { message: ".pickF() expects 2 inputs but got 1." });
  });

  test("a curried free form waits for the selector", async () => {
    const { scope, lines } = await open();
    const lookup = [scope.m("x", 0), scope.m("y", 0)] as never;
    const selector = scope.m("0 1", 0);
    for (const name of ["pick", "pickRestart"]) {
      assert.equal(
        lines(scope[name](lookup)(selector)),
        lines(scope[name](lookup, selector)),
        name,
      );
      assert.equal(typeof scope[name](lookup), "function", name);
    }
    assert.equal(lines(scope.squeeze(selector)(lookup)), lines(scope.squeeze(selector, lookup)));
  });

  test("a free call with one pattern at its end acts on that pattern", async () => {
    const { scope, lines } = await open();
    const drum = () => scope.s("bd") as unknown as Pattern;
    const given: [string, ...unknown[]][] = [["asym"], ["asym", 2], ["zap", 2], ["noisehat", 4]];
    for (const [name, ...args] of [...given, ["superdirt"], ["superdirt", 57121]] as typeof given) {
      assert.equal(lines(scope[name](...args, drum())), lines(drum()[name](...args)), name);
    }
    // A pattern of numbers is the argument, not the pattern to change.
    assert.notEqual(lines(scope.asym(scope.m("2 3", 0))), "");
  });
});

describe("the output methods", () => {
  test("midi keeps the pattern and refuses what the engine runtime refuses", async () => {
    const { scope, lines } = await open();
    const base = () => scope.n(scope.m("0 1", 0)) as unknown as Pattern;
    // No device opens. The pattern gains the port of its output.
    assert.equal(lines(base().midi()), lines(base()).replaceAll(" ]", " midiport:0 ]"));
    assert.match(lines(base().midi(1, { velocity: 1 })), /midiport:1/);
    assert.throws(() => base().midi(scope.m("a b", 0)), {
      message: /needs a port name in SINGLE quotes/,
    });
    assert.throws(() => base().midi(1, 2), { message: ".midi() options must be an object" });
    assert.throws(() => base().midi(1, {}, 3), {
      message: ".midi() accepts at most a port and an options object",
    });
    assert.throws(() => base().midi(() => 1), {
      message:
        ".midi() needs a port name in SINGLE quotes - .midi('IAC Bus 1') - or an index, .midi(0). Double quotes are parsed as mini-notation before .midi() sees them, so the name never arrives. `rustel devices` lists what is plugged in.",
    });
    assert.throws(() => base().serial(1, 2, 3, 4, 5), { message: /accepts at most baud/ });
    assert.throws(() => base().serial(1, 2, 3, scope.m("p", 0)), {
      message: /port in SINGLE quotes/,
    });
  });

  test("a native-only name refuses with its reason", async () => {
    const { scope } = await open();
    const base = scope.n(scope.m("0 1", 0)) as unknown as Pattern;
    assert.throws(() => scope.loadCSound("instr a\nendin"), {
      name: "TypeError",
      message: "loadCSound() runs only in native rustel: the web app has no Csound.",
    });
    assert.throws(() => scope.websocket("ws://127.0.0.1:8080"), { message: /opens no socket/ });
    // A control is a method and a free function. Mondo and Tidal call the free function.
    for (const name of ["csound", "csoundm", "scsynth", "vst", "vsti", "speak"]) {
      const message = new RegExp(`^${name}\\(\\) runs only in native rustel`);
      assert.throws(() => base[name]("x"), { message });
      assert.throws(() => scope[name]("x"), { message });
    }
    for (const name of ["scd", "supercollider", "loadSuperCollider"]) {
      assert.throws(() => scope[name]("x"), { message: /has no SuperCollider/ });
    }
  });

  test("superdirt reads a default for each port left out", async () => {
    const { scope, lines } = await open();
    const base = () => scope.n(scope.m("0 1", 0)) as unknown as Pattern;
    assert.equal(lines(base().superdirt()), lines(base().superdirt(57120)));
    assert.match(lines(base().superdirt()), /57120/);
    assert.throws(() => base().superdirt(1, 2, 3), {
      message: ".superdirt() accepts at most oscPort and busPort",
    });
  });

  test("a named distortion takes its volume as the second argument", async () => {
    const { scope, lines } = await open();
    const base = () => scope.n(scope.m("0 1", 0)) as unknown as Pattern;
    const volume = scope.m("0.001 0.5", 0);
    for (const name of "soft hard cubic diode asym fold sinefold chebyshev".split(" ")) {
      assert.equal(lines(base()[name](5, volume)), lines(base()[name](5).distortvol(volume)));
    }
  });

  test("a MIDI channel which does not exist is refused", async () => {
    const { scope } = await open();
    const cc = (await scope.midin(0)) as unknown as (cc: number, channel?: number) => Pattern;
    for (const channel of [17, 0, -1, 1.5]) {
      assert.throws(() => cc(74, channel), {
        message: `cc() reads MIDI channels 1 to 16, got ${channel}; leave the channel out to read any channel`,
      });
    }
    for (const channel of [undefined, 1, 16]) assert.ok(cc(74, channel));
  });
});

describe("a score start", () => {
  test("resets the default alignment of the score before", async () => {
    const { host, lines } = await open();
    const result = async (body: string) => lines(await host.evaluate(body, false));
    const untouched = await result("return n(m('0 1', 0)).add(n(m('10 20 30', 0)));");
    await result("setDefaultJoin('out'); return silence;");
    assert.equal(await result("return n(m('0 1', 0)).add(n(m('10 20 30', 0)));"), untouched);
  });
});

describe("a name of another host", () => {
  /** The names of one list of the pinned engine, which cargo holds. */
  function listed(file: string): string[] {
    const { packages } = JSON.parse(
      execFileSync("cargo", ["metadata", "--format-version", "1"], {
        encoding: "utf8",
        maxBuffer: 2 ** 28,
      }),
    ) as { packages: { name: string; manifest_path: string }[] };
    const core = packages.find((entry) => entry.name === "rustel-core")?.manifest_path ?? "";
    const text = readFileSync(resolve(dirname(core), "../jsruntime/assets", file), "utf8");
    return text.split(/\r?\n/).filter((line) => line !== "" && !line.startsWith("#"));
  }

  test("is there when native rustel accepts the name", async () => {
    const { host, binding } = await open();
    const globals = listed("strudel-globals.txt");
    assert.ok(globals.length > 300, `${globals.length} names`);
    assert.deepEqual(
      globals.filter((name) => !host.defines(name)),
      [],
    );
    assert.deepEqual(
      listed("strudel-methods.txt").filter((name) => !(name in binding.Pattern.prototype)),
      [],
    );
  });

  test("hides no name of the engine", async () => {
    const { rows } = (await open()).host.surface;
    const standins = rows.filter((row) => row.flags & STAND_IN);
    assert.ok(standins.length > 200, `${standins.length} names`);
    for (const { name, flags } of standins) {
      const same = rows.filter((row) => row.name === name && row.flags & flags & ~STAND_IN);
      assert.equal(same.length, 1, name);
    }
  });
});

describe("a score which computes", () => {
  /** The value of an expression of a score. */
  async function answer(host: ScoreHost, expression: string): Promise<unknown> {
    const pattern = await host.evaluate(`return pure(JSON.stringify(${expression}))`, false);
    return JSON.parse((pattern as unknown as { firstCycleValues: string[] }).firstCycleValues[0]);
  }

  test("has the helper functions of native rustel", async () => {
    const { host } = await open();
    for (const [expression, expected] of [
      ["flatten([[1, 2], [3], 4, [[5]]])", [1, 2, 3, 4, [5]]],
      [
        "pairs([1, 2, 3])",
        [
          [1, 2],
          [2, 3],
        ],
      ],
      ["rotate([1, 2, 3], 1)", [2, 3, 1]],
      ["splitAt(1, [1, 2, 3])", [[1], [2, 3]]],
      ["zipWith((a, b) => a + b, [1, 2], [10, 20])", [11, 22]],
      ["listRange(2, 5)", [2, 3, 4, 5]],
      ["uniq([3, '3', 1, 3])", [3, 1]],
      ["uniqsort([3, 1, 1, 2])", [1, 2, 3]],
      ["uniqsortr([3, 1, 1].map((step) => Fraction(step))).map(Number)", [1, 3]],
      ["averageArray([1, 2, 6])", 3],
      ["objectMap({ a: 1 }, (value, key, at) => [value, key, at])", { a: [1, "a", 0] }],
      ["objectMap([3, 4], (value, at) => value * at)", [0, 4]],
      ["compose((x) => x + 1, (x) => x * 2)(3)", 8],
      ["pipe((x) => x + 1, (x) => x * 2)(3)", 7],
      ["curry((a, b, c) => [a, b, c])(1)(2, 3)", [1, 2, 3]],
      ["numeralArgs((a, b) => [a, b])('3', 'c3')", [3, 48]],
      ["fractionalArgs((a, b) => [a, b])('q', '2')", [0.25, 2]],
      ["[nanFallback('x', 7), nanFallback(5, 7)]", [7, 5]],
      ["stringifyValues({ a: 1, b: 'x' }, true)", "a:1 b:x"],
      ["[cycleToSeconds(2, 0.5), getEventOffsetMs(1.5, 1), getSoundIndex(-1, 3)]", [4, 500, 2]],
      ["[tokenizeNote('c#4'), tokenizeNote('x')]", [["c", "#", 4], []]],
      ["[isNoteWithOctave('c4'), isNoteWithOctave('c-1')]", [true, false]],
      ["[sol2note(61, 'solfeggio'), sol2note(60, 'indian')]", ["Reb4", "Sa4"]],
      ["[getAccidentalsOffset('##'), getControlName('lpf')]", [2, "cutoff"]],
      ["setDefaultValues({ gain: 1 }) ?? atob(btoa('hi'))", "hi"],
    ] as const) {
      assert.deepEqual(await answer(host, expression), expected, expression);
    }
  });

  test("reads and changes the number of steps of a pattern", async () => {
    const { host } = await open();
    for (const [expression, expected] of [
      ["m('a [b c] d', 0)._steps.toFraction()", "3"],
      ["m('a b', 0).withSteps((steps) => steps.mul(2))._steps.toFraction()", "4"],
      [
        "[m('a b', 0).hasSteps, saw.hasSteps, saw.withSteps((steps) => steps).hasSteps]",
        [true, false, false],
      ],
      ["m('a b', 0)._firstCycle().length", 2],
    ] as const) {
      assert.deepEqual(await answer(host, expression), expected, expression);
    }
  });

  test("voices chords with its own dictionaries", async () => {
    const { host } = await open();
    const notes = async (score: string): Promise<string> => {
      const pattern = (await host.evaluate(score, false)) as unknown as {
        firstCycleValues: { note: string }[];
      };
      return pattern.firstCycleValues.map(({ note }) => note).join(" ");
    };
    for (const [score, expected] of [
      ["setDefaultVoicings({ '^7': ['0 5 7 11'] }); return chord('C^7').voicing()", "C4 F4 G4 B4"],
      [
        "const own = { '^7': ['1P 3M 5P 7M'] }; voicingAlias('^7', 'M7', own);" +
          "setDefaultVoicings(own); return chord('CM7').voicing()",
        "C4 E4 G4 B4",
      ],
      [
        "addVoicings('quartz', { m7: ['0 3 7 10'] });" +
          "voicingAlias('m7', 'min', voicingRegistry.quartz.dictionary);" +
          "return chord('Cmin').dict('quartz').voicing()",
        "C4 Eb4 G4 Bb4",
      ],
      [
        "setDefaultVoicings(voicingRegistry.lefthand.dictionary); return chord('C^7').voicing()",
        "B3 D4 E4 G4",
      ],
      [
        "setVoicingRange('lefthand', ['C2', 'C4']);" +
          "return m('C^7', 0).voicings('lefthand').note()",
        "E2 G2 B2 D3",
      ],
    ] as const) {
      assert.equal(await notes(score), expected, score);
    }
    await assert.rejects(host.evaluate("setDefaultVoicings({ '^7': 5 })", false), {
      message: /voicings for "\^7" must be an array/,
    });
  });

  test("finds the names of the engine in window", async () => {
    const { host } = await open();
    const seen =
      "[typeof window.note, 'stack' in window, (window.mine = 4, mine), delete window.mine]";
    assert.deepEqual(await answer(host, seen), ["function", true, 4, true]);
  });
});

describe("the install list", () => {
  test("comes from the registries, in the order of the engine runtime", async () => {
    const { host, scope } = await open();
    const kinds = new Map<number, number>();
    for (const row of host.surface.rows) kinds.set(row.kind, (kinds.get(row.kind) ?? 0) + 1);
    // Combinators, controls, composers, alignments, shortcuts, reads, natives.
    for (const kind of [0, 1, 2, 3, 4, 5, 6]) assert.ok((kinds.get(kind) ?? 0) > 0, `kind ${kind}`);
    assert.equal(kinds.get(3), 8);
    assert.equal(kinds.get(2), 24);
    // The controls come after the pattern combinators, so `density` is the
    // control and not the alias of `fast`.
    const names = host.surface.rows.map((row) => `${row.kind}:${row.name}`);
    assert.ok(names.indexOf("1:density") > names.indexOf("0:fast"));
    // `reset` is both an alignment and a shortcut: the shortcut comes later.
    assert.ok(names.indexOf("4:reset") > names.indexOf("3:reset"));
    assert.equal(typeof scope.fast, "function");
    assert.equal(typeof scope.saw, "object");
  });

  test("a composer is a getter with a member for each alignment", async () => {
    const { scope, lines } = await open();
    const base = scope.n(scope.m("0 1 2", 0)) as Pattern;
    const add = base.add;
    for (const alignment of [
      "in",
      "out",
      "mix",
      "squeeze",
      "squeezein",
      "squeezeout",
      "reset",
      "restart",
      "poly",
    ]) {
      assert.equal(typeof add[alignment], "function", alignment);
    }
    assert.equal(
      lines(add.in(scope.n(scope.m("10 20", 0)))),
      lines(base.add(scope.n(scope.m("10 20", 0)))),
    );
  });
});
