import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHydraFromScore } from "../../src/app/hydra.ts";
import {
  dbToLinear,
  dbToTravel,
  formatGainDb,
  linearToDb,
  travelToDb,
} from "../../src/app/meter.ts";
import { MidiBridge } from "../../src/app/midi.ts";
import {
  extractAllKnobs,
  extractKnobsAtCaret,
  extractOutline,
  importMidiBytes,
  scanTextOrbitMask,
} from "../../src/app/studio-tools.ts";
import { VisualEngine } from "../../src/app/visuals.ts";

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

test("extractKnobsAtCaret finds chained numeric controls and slider() bounds", () => {
  const score = [
    "setcps(0.55)",
    "",
    '$: chord("<DM7 E69>").s("saw").lpf(900).resonance(0.9).room(0.5).orbit(2)',
    "  .gain(slider(0.7, 0, 1.2, 0.05))",
  ].join("\n");
  const caret = score.indexOf("lpf(900)");
  const knobs = extractKnobsAtCaret(score, caret);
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

test("importMidiBytes converts a valid Type 0 SMF into a Strudel gm_* score", () => {
  // Minimal valid SMF: format 0, 1 track, 480 ppq, tempo 120 bpm, prog 35 (fretless bass), C4 quarter note.
  const track = [
    0x00,
    0xff,
    0x51,
    0x03,
    0x07,
    0xa1,
    0x20, // tempo 500000 us = 120 bpm
    0x00,
    0xc0,
    35, // program change ch 0 -> 35 (gm_fretless_bass)
    0x00,
    0x90,
    60,
    100, // note on C4
    0x83,
    0x60,
    0x80,
    60,
    0, // delta 480 ticks, note off C4
    0x00,
    0xff,
    0x2f,
    0x00, // end of track
  ];
  const header = [
    0x4d,
    0x54,
    0x68,
    0x64, // MThd
    0x00,
    0x00,
    0x00,
    0x06,
    0x00,
    0x00, // format 0
    0x00,
    0x01, // 1 track
    0x01,
    0xe0, // 480 ppq
    0x4d,
    0x54,
    0x72,
    0x6b, // MTrk
    0x00,
    0x00,
    0x00,
    track.length,
  ];
  const bytes = new Uint8Array([...header, ...track]);
  const out = importMidiBytes(bytes.buffer, "test.mid");
  assert.ok(out.includes("setcpm(30.0000)"), out);
  assert.ok(out.includes('ch1: note("c4@4 ~@12").s("gm_fretless_bass").slow(1)'), out);
  assert.throws(() => importMidiBytes(new Uint8Array(16).buffer, "bad.mid"), /MThd/);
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
    onCcInput() {},
  });
  (bridge as unknown as { access: { outputs: Map<string, typeof fakeOut> } }).access = {
    outputs: new Map([["out-0", fakeOut]]),
  };
  bridge.setSelectedOutput("out-0");
  bridge.scheduleTraces(
    [{ f: 48000, d: 12000, g: 1, m: { ch: 2, v: 0.75, n: 60, ccn: 74, ccv: 0.5 } }],
    48000,
    48000,
  );
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0], [0xb1, 74, 64]);
  assert.deepEqual(sent[1], [0x91, 60, 95]);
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
    onCcInput() {},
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
      { f: 48000, d: 4800, g: 1, m: { ch: 1, v: 0.5, n: 60, p: "digitakt" } },
      { f: 48000, d: 4800, g: 1, m: { ch: 1, v: 0.5, n: 64, p: "1" } },
      { f: 48000, d: 4800, g: 1, m: { ch: 1, v: 0.5, n: 67 } },
    ],
    48000,
    48000,
  );
  assert.equal(sentB.length, 4);
  assert.equal(sentA.length, 2);
  bridge.setSelectedOutput("b");
  bridge.scheduleTraces([{ f: 48000, d: 4800, g: 1, m: { ch: 1, v: 0.5, n: 72 } }], 48000, 48000);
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
  const bridge = new MidiBridge({ onStateChange() {}, onCcInput() {} });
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
  bridge.scheduleTraces([{ f: 48000, d: 4800, g: 1, m: { ch: 1, v: 0.5, n: 60 } }], 48000, 48000);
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
