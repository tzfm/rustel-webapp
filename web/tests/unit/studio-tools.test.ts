import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { RefItem } from "../../src/app/browser.ts";
import { type ExportHost, exportCommand } from "../../src/app/export-wav.ts";
import { parseHydraFromScore } from "../../src/app/hydra.ts";
import { type FileIngestHost, ingestFilesIntoStudio, ingestSamples } from "../../src/app/ingest.ts";
import { InlineVizManager } from "../../src/app/inline-viz.ts";
import { readCalls, withEntry, withoutEntry } from "../../src/app/knob-calls.ts";
import { extractAllKnobs, extractKnobsAtCaret } from "../../src/app/knob-rails.ts";
import { movesLive, numbersThatPlay, withMovedNumbers } from "../../src/app/live-numbers.ts";
import {
  dbToLinear,
  dbToTravel,
  formatGainDb,
  linearToDb,
  MasterDockMeter,
  renderOrbitChips,
  travelToDb,
} from "../../src/app/meter.ts";
import { MidiBridge } from "../../src/app/midi.ts";
import { createEditorMinimap } from "../../src/app/minimap.ts";
import { sanitizeStoredSet } from "../../src/app/share.ts";
import { extractOutline, scanTextOrbitMask } from "../../src/app/studio-tools.ts";
import { VisualEngine } from "../../src/app/visuals.ts";
import { answer } from "../../src/engine/on-demand.ts";
import type { ToFrame, TraceEvent, WidgetInfo } from "../../src/protocol.ts";
import { noteOut } from "./midi-fixture.ts";

const MIDI = new WebAssembly.Module(
  readFileSync(
    new URL("../../../target/wasm32-unknown-unknown/release/rustel_web_midi.wasm", import.meta.url),
  ),
);

test("meter dB knee curve maps -60, -20, 0, +6 dB accurately and round-trips", () => {
  assert.equal(dbToTravel(-60), 0);
  assert.ok(Math.abs(dbToTravel(-20) - 0.4) < 1e-6);
  assert.equal(dbToTravel(6), 1);
  assert.ok(Math.abs(travelToDb(0.4) - -20) < 1e-6);
  for (const db of [-55, -35, -20, -12, -6, 0, 3, 6]) {
    assert.ok(Math.abs(travelToDb(dbToTravel(db)) - db) < 1e-6);
  }
  assert.equal(formatGainDb(1.0), "0.0dB");
  assert.equal(formatGainDb(0), "-inf");
  assert.ok(Math.abs(linearToDb(dbToLinear(-6)) - -6) < 1e-6);
});

/** The part of the reference that the rails read. */
const REFERENCE = new Map<string, RefItem>(
  [
    {
      name: "lpf",
      summary: "",
      control: true,
      live: 1,
      paramDocs: [{ name: "frequency", range: [20, 20000, 1] as const }],
    },
    { name: "chop", summary: "", live: 1, paramDocs: [{ name: "n", range: [1, 64, 1] as const }] },
    {
      name: "_pianoroll",
      summary: "",
      options: [
        { key: "cycles", range: [1, 10, 1] as const, value: 4 },
        { key: "playhead", range: [0, 1, 0.01] as const, value: 0.5 },
        { key: "id", range: [0, 10, 1] as const },
      ],
    },
  ].map((item) => [item.name, item as unknown as RefItem]),
);

test("extractKnobsAtCaret finds chained numeric controls and slider() bounds", () => {
  const score = [
    "setcps(0.55)",
    "",
    '$: chord("<DM7 E69>").s("saw").lpf(900).resonance(0.9).room(0.5).orbit(2)',
    "  .gain(slider(0.7, 0, 1.2, 0.05))",
  ].join("\n");
  const caret = score.indexOf("lpf(900)");
  const knobs = extractKnobsAtCaret(score, caret, { names: { refByName: REFERENCE } });
  const labels = knobs.map((k) => k.label);
  assert.deepEqual(labels, ["lpf", "resonance", "room", "orbit", "slider"]);
  assert.equal(knobs[0].log, true);
  assert.equal(knobs[0].value, 900);
  assert.equal(score.slice(knobs[0].from, knobs[0].to), "900");
  assert.equal(knobs[4].min, 0);
  assert.equal(knobs[4].max, 1.2);
  assert.equal(knobs[4].value, 0.7);
  assert.equal(knobs[4].context, "gain");
  assert.equal(knobs[4].line, 4);
});

test("extractKnobs ignores comments/strings, parses 1-2 arg slider(), and supports score-wide extraction", () => {
  const score = [
    "// lpf(123) gain(0.9)",
    '/* room(0.8) */ note("c3").s("lpf(456)").lpf(slider(0.5))',
    "",
    's("bd").gain(slider(0.4, 0.1)).pan(0.25)',
  ].join("\n");
  const all = extractAllKnobs(score);
  assert.deepEqual(
    all.map((k) => [k.context ?? k.label, k.value, k.line]),
    [
      ["lpf", 0.5, 2],
      ["gain", 0.4, 4],
      ["pan", 0.25, 4],
    ],
  );
  assert.equal(all[0].min, 0);
  assert.equal(all[0].max, 1);
  assert.equal(all[1].min, 0.1);
});

/** The text after an edit. */
const edited = (text: string, edit?: { from: number; to: number; insert: string }) => {
  assert.ok(edit);
  return text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
};

test("a number has a rail wherever it stands, and a count stays whole", () => {
  const score =
    'setcpm(26)\n$: gain(0.2, lpf(30000, chop(4, off(1/8, x => x.add(2.5), s("saw")))))';
  const rails = extractAllKnobs(score, { names: { refByName: REFERENCE } });
  assert.deepEqual(
    rails.map(({ label, value }) => [label, value]),
    [
      ["setcpm", 26],
      ["gain", 0.2],
      ["lpf", 30000],
      ["chop", 4],
      ["add", 2.5],
    ],
  );
  const [, , lpf, chop, add] = rails;
  assert.deepEqual([chop.min, chop.max, chop.step], [1, 64, 1]);
  assert.ok(lpf.max >= 30000 && lpf.log, "a number past its range widens it");
  assert.ok(add.max > 2.5, "a number that nothing documents has room above it");
});

test("the call at the caret offers its options, and an option goes back as it was", () => {
  const offered = (score: string, at: string) =>
    extractKnobsAtCaret(score, score.indexOf(at) + 1, { names: { refByName: REFERENCE } }).map(
      ({ label, value, number }) => [label, value, number !== undefined],
    );
  const score = 's("bd").lpf({ cycles: 4 })._pianoroll({ playhead: slider(0.3) /* now */ })';
  assert.deepEqual(offered(score, "slider"), [
    ["cycles", 4, false],
    ["playhead", 0.3, true],
  ]);
  assert.deepEqual(offered(score, "bd"), [["playhead", 0.3, true]]);

  const [first] = readCalls("_pianoroll()");
  const one = edited("_pianoroll()", withEntry("_pianoroll()", first, "cycles: 4"));
  assert.equal(one, "_pianoroll({ cycles: 4 })");
  const two = edited(one, withEntry(one, readCalls(one)[0], "playhead: 0.5"));
  assert.equal(two, "_pianoroll({ playhead: 0.5, cycles: 4 })");
  const [{ options, numbers }] = readCalls(two);
  assert.ok(options);
  assert.equal(edited(two, withoutEntry(two, options, numbers[0])), one);
  assert.equal(
    edited(two, withoutEntry(two, options, numbers[1])),
    "_pianoroll({ playhead: 0.5 })",
  );
});

test("a moved number plays without the edits that nobody evaluated", () => {
  const playing = '$: s("saw").lpf(1500).room(0.38)\nsetcpm(26)';
  const text = '$: s("saw").pan(0.3).lpf(1800).room(0.38)\nsetcpm(40)';
  const calls = new Map(readCalls(text).map((call) => [call.name, call]));
  const moved = (name: string) => {
    const call = calls.get(name);
    assert.ok(call);
    return { call, number: call.numbers[0] };
  };
  assert.equal(
    withMovedNumbers(playing, text, [moved("lpf")]),
    '$: s("saw").lpf(1800).room(0.38)\nsetcpm(26)',
  );
  const find = numbersThatPlay(playing, text);
  const plays = (name: string) => find(moved(name).call, 0, moved(name).number)?.value;
  assert.deepEqual([plays("room"), plays("pan")], [0.38, undefined]);
});

test("a number moves live where the engine reads a pattern", () => {
  const live = (score: string) =>
    readCalls(score).flatMap((call) =>
      call.numbers
        .filter((number) => movesLive(score, { refByName: REFERENCE }, call, number))
        .map(({ value }) => value),
    );
  const score =
    '$: s("saw").lpf(900, 3).chop(4).boost(2)._pianoroll({ cycles: 5 }).pan(slider(0.6))';
  assert.deepEqual(live(score), [900, 4, 0.6]);
  // The score has a chop of its own, which takes its number as it is.
  assert.deepEqual(live(`register("chop", (n, pat) => pat.fast(n))\n${score}`), [900, 0.6]);
});

test("extractOutline builds statement and method call tree", () => {
  const score = [
    "setcps(0.55)",
    '$: s("bd*4").bank("rolandtr909").orbit(1)',
    'bass: note("<d1 e1>").s("saw").lpf(800)',
  ].join("\n");
  const rows = extractOutline(score);
  assert.ok(rows.some((r) => r.depth === 0 && r.label === "setcps" && r.line === 1));
  assert.ok(rows.some((r) => r.depth === 0 && r.label === "$:" && r.line === 2));
  assert.ok(rows.some((r) => r.depth === 1 && r.label === ".bank" && r.line === 2));
  assert.ok(rows.some((r) => r.depth === 0 && r.label === "bass:" && r.line === 3));
  assert.ok(rows.some((r) => r.depth === 1 && r.label === ".lpf" && r.line === 3));
});

/** A host of the file import which keeps what the import does. The engine module reads MIDI. */
function importHost() {
  const seen = {
    scenes: [] as { name: string; text: string; rewind?: boolean }[],
    sets: 0,
    sounds: [] as string[],
    log: [] as string[],
    toasts: [] as string[],
  };
  const host: FileIngestHost = {
    askFrame: async (build) => {
      const message = build(1);
      if (message.type === "importMidi") {
        try {
          return await answer(message, async () => MIDI);
        } catch (error) {
          return { type: "failed", id: 1, error: (error as Error).message };
        }
      }
      if (message.type === "uploadSample") {
        seen.sounds.push(`${message.sound}:${message.variant}`);
      }
      return { type: "done", id: 1, generation: 0 };
    },
    sanitizeSet: sanitizeStoredSet,
    onCreateScene: (name, text, _lang, rewind) => seen.scenes.push({ name, text, rewind }),
    onLoadSet: () => {
      seen.sets += 1;
    },
    onSoundsUpdated: () => {},
    onLog: (line, warn) => seen.log.push(`${warn ? "!" : ""}${line}`),
    onToast: (text) => seen.toasts.push(text),
  };
  return { host, seen };
}

/** A MIDI file with one track, at 480 ticks for a quarter note. */
function midiFile(name: string, events: number[], format = 0): File {
  const track = [...events, 0, 0xff, 0x2f, 0];
  const bytes = new Uint8Array([
    ...Buffer.from("MThd"),
    ...[0, 0, 0, 6, 0, format, 0, 1, 1, 0xe0],
    ...Buffer.from("MTrk"),
    ...[0, 0, track.length >> 8, track.length & 0xff],
    ...track,
  ]);
  return new File([bytes], name, { type: "audio/mid" });
}

/** A note of `ticks` right after the last event, on a channel from 1. */
const midiNote = (key: number, ticks: number, channel = 1) => [
  ...[0, 0x8f + channel, key, 100],
  ...[0x80 | (ticks >> 7), ticks & 0x7f, 0x7f + channel, key, 0],
];

test("a MIDI file opens as the scene that native rustel writes", async () => {
  const { host, seen } = importHost();
  const waltz = [
    ...[0, 0xff, 0x58, 4, 3, 2, 24, 8], // 3/4
    ...[0, 0xff, 0x51, 3, 0x09, 0x27, 0xc0], // 100 bpm
    ...[60, 64, 67].flatMap((key) => midiNote(key, 480)),
    ...[0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20], // 120 bpm
    ...[36, 60, 75].flatMap((key) => midiNote(key, 480, 10)),
  ];
  const triplets = [60, 62, 64].flatMap((key) => midiNote(key, 160)).concat(midiNote(65, 1440));
  await ingestFilesIntoStudio(
    [midiFile("waltz.mid", waltz), midiFile("triplets.mid", triplets)],
    host,
  );
  assert.deepEqual(
    seen.scenes.map(({ name, text, rewind }) => [name, text.split("\n").slice(1), rewind]),
    [
      [
        "waltz",
        [
          "setcpm(33.333333333) // 100 bpm in 3/4",
          "",
          'ch1: note("c4@4 e4@4 g4@4 ~@12").s("gm_piano").midichan(1).slow(2)',
          'ch10: s("~@12 bd ~@11").midichan(10).slow(2)',
          "",
        ],
        true,
      ],
      [
        "triplets",
        [
          "setcpm(30) // 120 bpm in 4/4",
          "",
          'ch1: note("c4 d4 e4 f4@9").s("gm_piano").midichan(1)',
          "",
        ],
        false,
      ],
    ],
  );
  assert.equal(seen.toasts[0], "Imported waltz.mid: 2 bars, 4 notes");
  assert.ok(seen.log.includes("!waltz.mid: later tempo changes are not imported"));
});

test("a file that does not import is a message and changes no scene", async () => {
  const { host, seen } = importHost();
  await ingestFilesIntoStudio(
    [
      midiFile("empty.mid", []),
      midiFile("three.mid", midiNote(60, 480), 2),
      new File(['{"kick": ["kick.wav"]}'], "strudel.json"),
    ],
    host,
  );
  assert.deepEqual([seen.scenes, seen.sets], [[], 0]);
  assert.deepEqual(seen.toasts, [
    "Could not import empty.mid: the MIDI file has no notes",
    "Could not import three.mid: unsupported MIDI file format 2; use format 0 or 1",
    "Could not import strudel.json: the file is not a set with scenes",
  ]);
  assert.deepEqual(
    seen.log,
    seen.toasts.map((line) => `!${line}`),
  );
});

test("a sample folder loads its audio and opens no other file", async () => {
  const { host, seen } = importHost();
  const set = JSON.stringify({ scenes: [{ id: 1, name: "a", text: "" }] });
  const files = [
    new File(["wav"], "k0.wav"),
    new File(["# A pack"], "README.txt"),
    new File([set], "strudel.json"),
    new File(["MThd"], "loop.mid", { type: "audio/mid" }),
    new File([""], ".DS_Store"),
  ];
  for (const file of files) {
    Object.defineProperty(file, "webkitRelativePath", { value: `pack/${file.name}` });
  }
  await ingestSamples(files, host);
  assert.deepEqual([seen.scenes, seen.sets, seen.sounds], [[], 0, ["pack:0"]]);
  assert.ok(
    seen.log.includes("Skipped, not audio: pack/README.txt, pack/strudel.json, pack/loop.mid"),
    seen.log.join("\n"),
  );
});

test("the export command keeps its length as typed and the limiter of the mixer", async () => {
  const sent: ToFrame[] = [];
  const toasts: string[] = [];
  const host: ExportHost = {
    askFrame: async (build) => {
      sent.push(build(1));
      return { type: "failed", id: 1, error: "no such sound" };
    },
    workstation: () => null,
    activeScene: () => ({ name: "demo" }),
    getScore: () => 's("bd")',
    getMix: () => ({ master: 1, orbits: [], limitFlags: 4, limitCeiling: -1 }),
    describeFailure: (reply) => (reply.type === "failed" ? reply.error : ""),
    onLog: () => {},
    onToast: (text) => toasts.push(text),
  };
  for (const words of ["", " 0.25", " 1b", " 8 bars"]) {
    exportCommand(host, words);
    await new Promise(setImmediate);
  }
  assert.deepEqual(
    sent.map((message) => message.type === "exportWav" && [message.length, message.mix.limitFlags]),
    [
      [{ seconds: 8 }, 4],
      [{ seconds: 0.25 }, 4],
      [{ cycles: 1 }, 4],
    ],
  );
  assert.equal(toasts[0], "Could not export: no such sound");
});

test("VisualEngine decodes flat x trace byte ranges for ASCII and UTF-8 scores", () => {
  const canvas = {
    clientWidth: 100,
    clientHeight: 40,
    width: 100,
    height: 40,
    getContext: () => null,
  } as unknown as HTMLCanvasElement;
  const vis = new VisualEngine(canvas);
  vis.pushTraces([{ f: 1000, d: 3000, g: 1, x: [6, 8, 9, 11], c: "#56d4dd" }]);
  const asciiSpans = vis.activeHighlights(1500, 'note("c3 e3")');
  assert.equal(asciiSpans.length, 2);
  assert.deepEqual(
    asciiSpans.map((s) => [s.from, s.to]),
    [
      [6, 8],
      [9, 11],
    ],
  );
  // Multi-byte UTF-8 prefix (`é` = 2 bytes, 1 UTF-16 code unit): byte 7..9 maps to UTF-16 6..8.
  vis.clear();
  vis.pushTraces([{ f: 1000, d: 3000, g: 1, x: [7, 9] }]);
  const utf8Spans = vis.activeHighlights(1500, '//é\n"c3"');
  assert.equal(utf8Spans.length, 1);
  assert.deepEqual([utf8Spans[0].from, utf8Spans[0].to], [6, 8]);
});

test("MidiBridge schedules note and CC messages from trace m payload", () => {
  const sent: number[][] = [];
  const fakeOut = {
    id: "out-0",
    name: "Synth",
    send(data: Iterable<number>) {
      sent.push([...data]);
    },
  };
  const bridge = new MidiBridge({
    onStateChange() {},
    onInput() {},
  });
  (bridge as unknown as { access: { outputs: Map<string, typeof fakeOut> } }).access = {
    outputs: new Map([["out-0", fakeOut]]),
  };
  bridge.setSelectedOutput("out-0");
  bridge.scheduleTraces(
    [
      {
        f: 48000,
        d: 12000,
        g: 1,
        m: { p: "0", b: [[0, 0xb1, 74, 64], ...noteOut("0", 60, 0x91).b] },
      },
    ],
    48000,
    48000,
  );
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0], [0xb1, 74, 64]);
  assert.deepEqual(sent[1], [0x91, 60, 102]);
  assert.deepEqual(sent[2], [0x81, 60, 0]);
});

test("MidiBridge caches port selector lookups and invalidates on selection change", () => {
  const sentA: number[][] = [];
  const sentB: number[][] = [];
  const outA = {
    id: "a",
    name: "IAC Bus A",
    send(data: Iterable<number>) {
      sentA.push([...data]);
    },
  };
  const outB = {
    id: "b",
    name: "Elektron Digitakt",
    send(data: Iterable<number>) {
      sentB.push([...data]);
    },
  };
  const bridge = new MidiBridge({
    onStateChange() {},
    onInput() {},
  });
  (bridge as unknown as { access: { outputs: Map<string, typeof outA> } }).access = {
    outputs: new Map([
      ["a", outA],
      ["b", outB],
    ]),
  };
  bridge.setSelectedOutput("a");
  bridge.scheduleTraces(
    [
      { f: 48000, d: 4800, g: 1, m: noteOut("digitakt") },
      { f: 48000, d: 4800, g: 1, m: noteOut("1", 64) },
      { f: 48000, d: 4800, g: 1, m: noteOut("0", 67) },
    ],
    48000,
    48000,
  );
  assert.equal(sentB.length, 4);
  assert.equal(sentA.length, 2);
  bridge.setSelectedOutput("b");
  bridge.scheduleTraces([{ f: 48000, d: 4800, g: 1, m: noteOut("0", 72) }], 48000, 48000);
  assert.equal(sentB.length, 6);
  bridge.panic();
  assert.equal(sentA.length, 18);
  assert.equal(sentB.length, 22);
});

test("extractOutline ignores comments/strings, parseHydra handles nested parens, and MidiBridge survives device errors", () => {
  const outlineScore = [
    '// $: s("bd").orbit(9).lpf(200)',
    '/* bass: note("c2").room(0.5) */',
    '$: s("bd").s("bd.orbit(5)")',
  ].join("\n");
  const rows = extractOutline(outlineScore);
  assert.ok(!rows.some((r) => r.label === ".orbit" || r.label === ".lpf" || r.label === ".room"));

  const hydraIgnored = parseHydraFromScore('// osc(20).out()\ns("bd")');
  assert.equal(hydraIgnored.hasHydra, false);
  const hydraNested = parseHydraFromScore(
    "osc(12, 0.2, 0.5).color(0.4, slider(0.9, 0, 1), 1.2).out()",
  );
  assert.equal(hydraNested.hasHydra, true);
  assert.equal(hydraNested.state.colorG, 0.9);
  assert.equal(hydraNested.state.colorB, 1.2);

  // A lane has steps with the names of Hydra.
  const lanes = '$: n("0 2").scale(2).invert()\n$: note("c3").every(2, x => x.rotate(3))';
  const read = (sketch: string) => {
    const { scale, invert, rotate } = parseHydraFromScore(`${lanes}\n${sketch}`).state;
    return [scale, invert, rotate];
  };
  assert.deepEqual(read("osc(6).out()"), [1, 0, 0]);
  assert.deepEqual(read("osc(6)\n  .scale(3).invert().rotate(1)\n  .out()"), [3, 1, 1]);
  assert.deepEqual(read("const pic = () => osc(6)\npic().scale(3).out()"), [3, 0, 0]);
  assert.deepEqual(
    read("const twist = (pic) => pic.kaleid(5).rotate(1)\ntwist(osc(6)).out()"),
    [1, 0, 1],
  );

  let cleared = 0;
  let calls = 0;
  const throwingOut = {
    id: "dead",
    name: "Disconnected",
    clear() {
      cleared += 1;
    },
    send() {
      calls += 1;
      throw new Error("device disconnected");
    },
  };
  const bridge = new MidiBridge({ onStateChange() {}, onInput() {} });
  (
    bridge as unknown as {
      access: {
        outputs: Map<string, typeof throwingOut>;
        inputs: Map<string, unknown>;
        onstatechange: unknown;
      };
    }
  ).access = {
    outputs: new Map([["dead", throwingOut]]),
    inputs: new Map(),
    onstatechange: () => {},
  };
  bridge.setSelectedOutput("dead");
  bridge.scheduleTraces([{ f: 48000, d: 4800, g: 1, m: noteOut("0") }], 48000, 48000);
  bridge.panic();
  assert.ok(calls > 0);
  assert.equal(cleared, 1);
  bridge.dispose();
  assert.equal((bridge as unknown as { access: unknown }).access, null);
});

test("VisualEngine retains playhead history under dense 5000-event bursts and avoids waterfall self-blit", () => {
  const fillRectCalls: [number, number, number, number][] = [];
  let selfBlits = 0;
  let waterfallDrawCalls = 0;
  let wfCanvas: unknown = null;
  const makeCtx = (owner: unknown) => ({
    globalCompositeOperation: "source-over",
    globalAlpha: 1,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    setTransform() {},
    clearRect() {},
    save() {},
    restore() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    rect(x: number, y: number, w: number, h: number) {
      if (owner === mainCanvas) fillRectCalls.push([x, y, w, h]);
    },
    clip() {},
    fill() {},
    fillText() {},
    fillRect() {},
    drawImage(src: unknown) {
      if (owner === wfCanvas && src === wfCanvas) selfBlits += 1;
      if (owner === mainCanvas && src === wfCanvas) waterfallDrawCalls += 1;
    },
    createImageData(w: number, h: number) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    putImageData() {},
  });
  const mainCanvas = {
    clientWidth: 400,
    clientHeight: 120,
    width: 0,
    height: 0,
    getContext() {
      return makeCtx(mainCanvas);
    },
  };
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origGcs = globalThis.getComputedStyle;
  (globalThis as unknown as { document: unknown }).document = {
    documentElement: { getAttribute: () => null },
    createElement() {
      const c = {
        width: 0,
        height: 0,
        getContext() {
          return makeCtx(c);
        },
      };
      wfCanvas = c;
      return c;
    },
  };
  (globalThis as unknown as { window: unknown }).window = { devicePixelRatio: 1 };
  (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = () => ({
    getPropertyValue: () => "",
  });
  try {
    const engine = new VisualEngine(mainCanvas as unknown as HTMLCanvasElement);
    engine.setMode("pianoroll");
    engine.setCps(0.5);
    // Flood 7,200 events evenly spanning 4 seconds around playhead frame 96,000 (2.0s @ 48kHz)
    const batch = [];
    for (let i = 0; i < 7200; i += 1) {
      batch.push({
        f: Math.round((i / 7200) * 192_000),
        d: 1200,
        n: 48 + (i % 24),
        g: 0.7,
        o: i % 4,
      });
    }
    engine.pushTraces(batch);
    fillRectCalls.length = 0;
    engine.render(96_000, 48_000);
    // Playhead sits at x = 0.72 * 400 = 288. Verify notes draw on BOTH past (x < 280) and future (x > 296) sides!
    const noteRects = fillRectCalls.filter(
      ([_x, _y, w, h]) => w > 0 && w < 400 && h >= 2 && h <= 16,
    );
    assert.ok(
      noteRects.some(([x]) => x < 280),
      "expected past-history notes left of playhead",
    );
    assert.ok(
      noteRects.some(([x]) => x > 296),
      "expected future notes right of playhead",
    );

    // Spectrum spectrogram waterfall mode: must never self-blit waterfallCanvas onto itself.
    engine.setMode("spectrum");
    engine.setSpectrumStyle("spectrogram");
    const tap = new Float32Array(512);
    for (let i = 0; i < tap.length; i += 1) tap[i] = Math.sin(i * 0.15) * 0.6;
    for (let frame = 0; frame < 5; frame += 1) {
      engine.render(96_000 + frame * 1024, 48_000, tap);
    }
    assert.equal(selfBlits, 0, "waterfall must not self-blit offscreen canvas");
    assert.ok(waterfallDrawCalls >= 5, "waterfall must composite slices onto main canvas");

    // Resizing the display canvas or refreshing theme MUST NOT reset waterfallCanvas history.
    const wfBefore = wfCanvas;
    mainCanvas.clientWidth = 820;
    mainCanvas.clientHeight = 300;
    engine.render(104_000, 48_000, tap);
    engine.refreshTheme();
    mainCanvas.clientWidth = 260;
    mainCanvas.clientHeight = 110;
    engine.render(106_000, 48_000, tap);
    assert.equal(
      wfCanvas,
      wfBefore,
      "VisualEngine spectrogram must keep its waterfall ring across resizes and theme changes",
    );
  } finally {
    (globalThis as unknown as { document: unknown }).document = origDoc;
    (globalThis as unknown as { window: unknown }).window = origWin;
    (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = origGcs;
  }
});

test("scanTextOrbitMask extracts 0..15 orbits while ignoring comments, strings, and non-orbit calls", () => {
  const score = [
    "// commented .o(1) .orbit(2)",
    "/* block comment\n .o(3)\n .orbit(4) */",
    '$: s("bd .o(5) \\".orbit(6)\\"").o(0)',
    "$: note('c3 .o(7)').orbit( 15 )",
    "$: s(`hh\n.o(8)`).o( 2 ).other(9).orbit2(10).o(16).o(99).o(rand.range(1, 2))",
    '$: s("sd").orbit(\n  11\n)',
  ].join("\n");
  const mask = scanTextOrbitMask(score);
  assert.equal(mask, (1 << 0) | (1 << 2) | (1 << 11) | (1 << 15));
  assert.equal(scanTextOrbitMask('note("c3 e3")'), 0);
});

test("extractAllKnobs preserves exact UTF-16 offsets and line numbers across multiline comments and strings", () => {
  const score = [
    "/* line 1 comment .lpf(999)",
    "   line 2 comment .gain(0.9) */",
    '$: s("bd\\n.lpf(888)")',
    "  .lpf(slider(1200, 100, 8000, 10))",
    "  .gain(0.75) // trailing .room(0.99)",
    "  .room(0.4)",
  ].join("\n");
  const knobs = extractAllKnobs(score);
  assert.deepEqual(
    knobs.map((k) => ({
      label: k.label,
      context: k.context,
      line: k.line,
      slice: score.slice(k.from, k.to),
      value: k.value,
    })),
    [
      { label: "slider", context: "lpf", line: 4, slice: "1200", value: 1200 },
      { label: "gain", context: undefined, line: 5, slice: "0.75", value: 0.75 },
      { label: "room", context: undefined, line: 6, slice: "0.4", value: 0.4 },
    ],
  );
});

test("createEditorMinimap batches token fills by color and repaints dirty lines incrementally", () => {
  const offscreenOps = {
    beginPath: 0,
    rect: 0,
    fill: 0,
    clearRects: [] as number[][],
  };
  let drawImages = 0;
  const makeCtx = (isOffscreen: boolean) => ({
    fillStyle: "",
    globalAlpha: 1,
    setTransform() {},
    clearRect(x: number, y: number, w: number, h: number) {
      if (isOffscreen) offscreenOps.clearRects.push([x, y, w, h]);
    },
    beginPath() {
      if (isOffscreen) offscreenOps.beginPath += 1;
    },
    rect() {
      if (isOffscreen) offscreenOps.rect += 1;
    },
    fill() {
      if (isOffscreen) offscreenOps.fill += 1;
    },
    fillRect() {},
    drawImage() {
      if (!isOffscreen) drawImages += 1;
    },
  });
  const listeners = new Map<string, Set<unknown>>();
  const mainCanvas = {
    width: 0,
    height: 0,
    clientWidth: 68,
    clientHeight: 200,
    getContext() {
      return makeCtx(false);
    },
    addEventListener(type: string, fn: unknown) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: unknown) {
      listeners.get(type)?.delete(fn);
    },
    getBoundingClientRect: () => ({ top: 0, height: 200 }),
  };
  const scroller = { scrollHeight: 400, clientHeight: 200 };
  const lines = Array.from({ length: 10 }, () => ({
    text: 's("bd sd") .lpf(900) .gain(0.8)',
    tokens: [
      { from: 0, to: 1, kind: "function" as const },
      { from: 2, to: 9, kind: "string" as const },
      { from: 11, to: 15, kind: "function" as const },
      { from: 16, to: 19, kind: "number" as const },
      { from: 21, to: 26, kind: "function" as const },
      { from: 27, to: 30, kind: "number" as const },
    ],
  }));

  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  (globalThis as unknown as { document: unknown }).document = {
    createElement() {
      return {
        width: 0,
        height: 0,
        getContext() {
          return makeCtx(true);
        },
      };
    },
  };
  (globalThis as unknown as { window: unknown }).window = { devicePixelRatio: 1 };
  try {
    const mm = createEditorMinimap({
      canvas: mainCanvas as unknown as HTMLCanvasElement,
      scroller: scroller as unknown as HTMLElement,
      getLines: () => lines,
      getActiveLine: () => 2,
      getErrorLine: () => -1,
      getScrollTop: () => 0,
      setScrollTop() {},
      getColors: () => ({
        fg: "#ccc",
        vp: "#222",
        err: "#f00",
        accent: "#0ff",
        toks: { function: "#5af", string: "#7d8", number: "#fa5" },
      }),
    });
    mm.draw();
    // 10 lines x 7 word runs = 70 token rects, batched into exactly 3 color fills (kw, str, num).
    assert.equal(offscreenOps.fill, 3);
    assert.equal(offscreenOps.beginPath, 3);
    assert.equal(offscreenOps.rect, 70);
    assert.equal(drawImages, 1);

    // Clean redraw reuses cached bitmap with zero offscreen fills.
    mm.draw();
    assert.equal(offscreenOps.fill, 3);
    assert.equal(drawImages, 2);

    // Dirty single line only clears and repaints that line's strip (y = 3 * 3 = 9, h = 3).
    offscreenOps.clearRects.length = 0;
    mm.markLineDirty(3);
    mm.draw();
    assert.deepEqual(offscreenOps.clearRects, [[0, 9, 68, 3]]);
    assert.equal(offscreenOps.fill, 6);
    assert.equal(offscreenOps.rect, 77);

    mm.destroy();
    for (const set of listeners.values()) {
      assert.equal(set.size, 0, "destroy() must detach all canvas listeners");
    }
  } finally {
    (globalThis as unknown as { document: unknown }).document = origDoc;
    (globalThis as unknown as { window: unknown }).window = origWin;
  }
});

test("MasterDockMeter paints batched L/R zones and renderOrbitChips updates active chips", () => {
  const fills: { style: string; x: number; y: number; w: number; h: number }[] = [];
  const meterCtx = {
    fillStyle: "",
    globalAlpha: 1,
    setTransform() {},
    fillRect(x: number, y: number, w: number, h: number) {
      if (this.globalAlpha === 1) fills.push({ style: this.fillStyle, x, y, w, h });
    },
  };
  const scopeCtx = {
    strokeStyle: "",
    lineWidth: 1,
    lineJoin: "round",
    lineCap: "round",
    setTransform() {},
    clearRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
  };
  const makeFakeEl = (tag = "span") => {
    const el: {
      tagName: string;
      className: string;
      textContent: string;
      dataset: Record<string, string>;
      children: ReturnType<typeof makeFakeEl>[];
      classList: { toggle: (c: string, force?: boolean) => void };
      append: (...nodes: ReturnType<typeof makeFakeEl>[]) => void;
      replaceChildren: () => void;
      remove: () => void;
      parent: ReturnType<typeof makeFakeEl> | null;
      readonly firstElementChild: ReturnType<typeof makeFakeEl> | null;
      readonly lastElementChild: ReturnType<typeof makeFakeEl> | null;
      readonly nextElementSibling: ReturnType<typeof makeFakeEl> | null;
    } = {
      tagName: tag,
      className: "",
      textContent: "",
      dataset: {},
      children: [],
      parent: null,
      classList: { toggle() {} },
      append(...nodes) {
        for (const n of nodes) {
          n.parent = el;
          el.children.push(n);
        }
      },
      replaceChildren() {
        el.children.length = 0;
      },
      remove() {
        if (!el.parent) return;
        const idx = el.parent.children.indexOf(el);
        if (idx >= 0) el.parent.children.splice(idx, 1);
      },
      get firstElementChild() {
        return el.children[0] ?? null;
      },
      get lastElementChild() {
        return el.children[el.children.length - 1] ?? null;
      },
      get nextElementSibling() {
        if (!el.parent) return null;
        const idx = el.parent.children.indexOf(el);
        return idx >= 0 ? (el.parent.children[idx + 1] ?? null) : null;
      },
    };
    return el;
  };

  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origGcs = globalThis.getComputedStyle;
  (globalThis as unknown as { document: unknown }).document = {
    documentElement: {},
    createElement: (tag: string) => makeFakeEl(tag),
  };
  (globalThis as unknown as { window: unknown }).window = { devicePixelRatio: 1 };
  (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = () => ({
    getPropertyValue: () => "",
  });
  try {
    const canvas = {
      width: 0,
      height: 0,
      clientWidth: 184,
      clientHeight: 14,
      getContext: () => meterCtx,
      addEventListener() {},
      getBoundingClientRect: () => ({ left: 0, width: 184 }),
    };
    const scopeCanvas = {
      width: 0,
      height: 0,
      clientWidth: 84,
      clientHeight: 28,
      getContext: () => scopeCtx,
    };
    const dbEl = makeFakeEl();
    const pkEl = makeFakeEl();
    const lufsEl = makeFakeEl();
    let notifiedGain = -1;
    const meter = new MasterDockMeter(
      canvas as unknown as HTMLCanvasElement,
      scopeCanvas as unknown as HTMLCanvasElement,
      dbEl as unknown as HTMLElement,
      pkEl as unknown as HTMLElement,
      lufsEl as unknown as HTMLElement,
      1.0,
      (g) => {
        notifiedGain = g;
      },
    );
    fills.length = 0;
    const tap = new Float32Array(128);
    for (let i = 0; i < tap.length; i += 1) tap[i] = Math.sin(i * 0.2) * 0.5;
    meter.update(0.8, 0.8, 0.25, -14.2, tap, true, true);
    // Top L channel (y = 0, h = 6) and bottom R channel (y = 7, h = 7) both painted.
    assert.ok(fills.some((f) => f.y === 0 && f.h === 6 && f.style === "#70d98b"));
    assert.ok(fills.some((f) => f.y === 7 && f.h === 7 && f.style === "#70d98b"));
    // High zone (-6..0 dB) only reached by L (0.8 ~= -1.9 dB), not R (0.25 ~= -12 dB).
    assert.ok(fills.some((f) => f.y === 0 && f.h === 6 && f.style === "#ffca28"));
    assert.ok(!fills.some((f) => f.y === 7 && f.h === 7 && f.style === "#ffca28"));
    assert.equal(pkEl.textContent, "pk -1.9");
    // A stop clears the peak, also when the next reading is older than the stop.
    for (const old of [0.8, 0]) {
      meter.update(old, old, old, undefined, undefined, false);
      assert.equal(pkEl.textContent, "pk --");
    }
    // A sound of the browser shows its level while no score plays.
    meter.update(0.5, 0.5, 0.5, undefined, undefined, false);
    assert.equal(pkEl.textContent, "pk -6.0");
    meter.toggleMute();
    assert.equal(meter.getGain(), 0);
    assert.equal(notifiedGain, 0);
    assert.equal(dbEl.textContent, "MUTE");

    const container = makeFakeEl("div");
    let emptyWrites = 0;
    let emptyVal = "";
    Object.defineProperty(container.dataset, "empty", {
      configurable: true,
      enumerable: true,
      get: () => emptyVal,
      set: (v: string) => {
        emptyWrites += 1;
        emptyVal = v;
      },
    });
    renderOrbitChips(container as unknown as HTMLElement, [0, 0.9, 0, 0.1, 0, 0.0005]);
    assert.equal(container.dataset.empty, "0");
    assert.equal(emptyWrites, 1);
    // Repeated active frames must not rewrite data-empty on every 60 Hz telemetry tick.
    renderOrbitChips(container as unknown as HTMLElement, [0, 0.9, 0, 0.1, 0, 0.0005]);
    assert.equal(emptyWrites, 1);
    assert.equal(container.children.length, 2);
    assert.equal(container.children[0].firstElementChild?.textContent, "1");
    assert.equal(container.children[0].dataset.lit, "4");
    assert.equal(container.children[1].firstElementChild?.textContent, "3");
    assert.equal(container.children[1].dataset.lit, "2");

    renderOrbitChips(container as unknown as HTMLElement, [0, 0, 0, 0]);
    assert.equal(container.dataset.empty, "1");
    assert.equal(emptyWrites, 2);
    assert.equal(container.children.length, 0);

    // While playing, orbits that have sounded stay latched in place during rests (lit="0")
    // so chips never pop in/out between notes; stopping clears them cleanly.
    renderOrbitChips(container as unknown as HTMLElement, [0, 0.8, 0.4, 0.2, 0.1], true);
    assert.equal(container.children.length, 4);
    assert.deepEqual(
      container.children.map((c) => c.firstElementChild?.textContent),
      ["1", "2", "3", "4"],
    );
    renderOrbitChips(container as unknown as HTMLElement, [0, 0, 0.5, 0, 0], true);
    assert.equal(container.children.length, 4);
    assert.deepEqual(
      container.children.map((c) => c.dataset.lit),
      ["0", "3", "0", "0"],
    );
    renderOrbitChips(container as unknown as HTMLElement, [0, 0, 0, 0, 0], false);
    assert.equal(container.dataset.empty, "1");
    assert.equal(container.children.length, 0);
  } finally {
    (globalThis as unknown as { document: unknown }).document = origDoc;
    (globalThis as unknown as { window: unknown }).window = origWin;
    (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = origGcs;
  }
});

test("SIMD-jump scanners handle escaped quotes, comments, and outline line offsets accurately", () => {
  const src = [
    "// .o(5) .lpf(900)",
    "/* multi-line",
    '   .o(4) "nested" .gain(0.9) */',
    '$: s("bd\\\\").o(2).lpf(1200)',
    '$: s("sd\\".o(3)").orbit( 15 )',
    "$: note(`c3 .o(6)`).o(0).o(16).gain(0.5)",
    "",
    's("hh").room(0.4)',
  ].join("\n");

  // Orbit 5, 4, 3, 6 are inside comments/strings; orbit 16 is out of range; 0, 2, 15 are live.
  assert.equal(scanTextOrbitMask(src), (1 << 0) | (1 << 2) | (1 << 15));
  assert.equal(scanTextOrbitMask('s("bd sd").gain(0.8)'), 0);

  // Knobs skip comment/string calls while preserving exact UTF-16 slices for live numeric literals.
  const knobs = extractAllKnobs(src);
  assert.deepEqual(
    knobs.map((k) => [k.label, k.value, src.slice(k.from, k.to)]),
    [
      ["o", 2, "2"],
      ["lpf", 1200, "1200"],
      ["orbit", 15, "15"],
      ["o", 0, "0"],
      ["o", 16, "16"],
      ["gain", 0.5, "0.5"],
      ["room", 0.4, "0.4"],
    ],
  );

  // Single-pass outline preserves exact 1-based line numbers and skips comments/blank lines.
  const outline = extractOutline(src);
  assert.deepEqual(
    outline.map((e) => [e.line, e.depth, e.label]),
    [
      [4, 0, "$:"],
      [4, 1, ".lpf"],
      [5, 0, "$:"],
      [5, 1, ".orbit"],
      [6, 0, "$:"],
      [6, 1, ".gain"],
      [8, 0, "s"],
      [8, 1, ".room"],
    ],
  );
});

test("createEditorMinimap lazily creates and cleans up owned canvas and shadow sheet", () => {
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origSheet = globalThis.CSSStyleSheet;
  const origRo = globalThis.ResizeObserver;
  let removed = false;
  let appended: unknown = null;
  class FakeSheet {
    css = "";
    replaceSync(t: string) {
      this.css = t;
    }
  }
  const fakeCanvas = {
    className: "",
    width: 136,
    height: 400,
    clientWidth: 68,
    clientHeight: 200,
    attrs: new Map<string, string>(),
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    },
    addEventListener() {},
    removeEventListener() {},
    getContext: () => null,
    remove() {
      removed = true;
    },
  };
  const root = { adoptedStyleSheets: [] as unknown[] };
  const viewport = {
    append(el: unknown) {
      appended = el;
    },
  };
  (globalThis as unknown as Record<string, unknown>).CSSStyleSheet = FakeSheet;
  (globalThis as unknown as Record<string, unknown>).ResizeObserver = undefined;
  (globalThis as unknown as Record<string, unknown>).window = { devicePixelRatio: 1 };
  (globalThis as unknown as Record<string, unknown>).document = {
    createElement(tag: string) {
      assert.equal(tag, "canvas");
      return fakeCanvas;
    },
  };
  try {
    const mm = createEditorMinimap({
      viewport: viewport as unknown as HTMLElement,
      root: root as unknown as ShadowRoot,
      scroller: { scrollHeight: 400, clientHeight: 200 } as unknown as HTMLElement,
      getLines: () => [],
      getActiveLine: () => 0,
      getErrorLine: () => -1,
      getScrollTop: () => 0,
      setScrollTop() {},
    });
    assert.equal(appended, fakeCanvas);
    assert.equal(fakeCanvas.className, "ed-minimap");
    assert.equal(fakeCanvas.attrs.get("aria-hidden"), "true");
    assert.equal(root.adoptedStyleSheets.length, 1);
    mm.destroy();
    assert.equal(removed, true, "destroy() must remove lazily created minimap canvas");
    assert.equal(fakeCanvas.width, 0, "destroy() must release canvas backing bitmap");
    assert.equal(fakeCanvas.height, 0);
  } finally {
    (globalThis as unknown as { document: unknown }).document = origDoc;
    (globalThis as unknown as { window: unknown }).window = origWin;
    (globalThis as unknown as { CSSStyleSheet: unknown }).CSSStyleSheet = origSheet;
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = origRo;
  }
});

/** Draws an inline visual of two notes, C4 and then G4, and returns the calls to its canvas. */
function paintInline(
  type: string,
  options: string,
  frame: number,
  tuning?: TraceEvent["t"],
): [string, ...unknown[]][] {
  const calls: [string, ...unknown[]][] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (own, name: string) => own[name] ?? ((...args: unknown[]) => calls.push([name, ...args])),
  });
  const canvas = { clientWidth: 402, clientHeight: 104, getContext: () => ctx };
  const viz = new InlineVizManager();
  const widget = { id: "v", widget_type: type, call_from: 0, call_to: 4, visual_slot: 0, options };
  viz.setWidgets([widget as unknown as WidgetInfo], "call");
  viz.pushTraces([
    { f: 48_000, d: 12_000, g: 1, n: 60, v: 1, t: tuning },
    { f: 60_000, d: 12_000, g: 1, n: 67, v: 1 },
  ]);
  viz.updateFrame(frame, 48_000);
  viz.paintBlockWidgets(() => canvas as unknown as HTMLCanvasElement);
  return calls;
}

test("inline visuals follow the options of their call", () => {
  const drawn = (name: string, type: string, options: string) =>
    paintInline(type, options, 48_000).filter((call) => call[0] === name);
  const barSize = (options: string) => drawn("rect", "_pianoroll", options)[0].slice(3);
  // Each note lasts an eighth of a cycle, and the visual has 400 x 100 pixels.
  assert.deepEqual(barSize("{ cycles: 2, /* half, */ playhead: .5 }"), [24, 6]);
  assert.deepEqual(barSize("{ cycles: 1, playhead: 0 }"), [49, 6]);
  assert.deepEqual(barSize("{ cycles: 2, vertical: true }"), [6, 5.25]);
  assert.equal(drawn("fillText", "_pianoroll", "").length, 0);
  assert.equal(drawn("fillText", "_pianoroll", "{ labels: 1 }").length, 2);
  // One dot for each step of the octave, and one for the note that sounds.
  assert.equal(drawn("arc", "_pitchwheel", "").length, 13);
  assert.equal(drawn("arc", "_pitchwheel", "{ 'edo': 19 }").length, 20);
});

test("the pitch wheel takes the tuning of the notes before its own options", () => {
  const wheel = (frame: number, tuning?: TraceEvent["t"]) =>
    paintInline("_pitchwheel", "{ edo: 5, root: 'a' }", frame, tuning);
  const steps = (calls: [string, ...unknown[]][]) =>
    calls.filter(([name]) => name === "arc").map(([, x, y]) => [x, y] as [number, number]);
  const tuned = wheel(48_000, [19, 60, 0, 3, 6]);
  // The 19 steps of the octave, and the note that sounds. It is the root, at twelve o'clock.
  assert.equal(steps(tuned).length, 20);
  assert.deepEqual(steps(tuned)[19], steps(tuned)[0]);
  assert.ok(tuned.some(([name, text]) => name === "fillText" && text === "19 edo"));
  // The next note has no tuning, so the wheel keeps the last one.
  assert.equal(steps(wheel(60_000, [19, 60, 0, 3, 6])).length, 20);
  assert.equal(steps(wheel(48_000)).length, 6);
});

test("the inline wordfall lets each note fall in its own lane", () => {
  const places = (frame: number) =>
    paintInline("_wordfall", "", frame)
      .filter((call) => call[0] === "fillText")
      .map(([, , x, y]) => [x, y] as [number, number]);
  const before = places(48_000);
  const after = places(60_000);
  assert.equal(before.length, 2);
  assert.ok(before[0][0] < before[1][0]);
  assert.ok(after.every(([x, y], i) => x === before[i][0] && y > before[i][1]));
});
