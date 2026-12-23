import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  colorWithAlpha,
  convertByteRangesToUtf16,
  findPlainStringsFromBytes,
  HighlightTracker,
} from "../../src/app/highlights.ts";

describe("colorWithAlpha", () => {
  test("resolves CSS named colors, short/long hex, rgb(), and default fallback", () => {
    assert.equal(colorWithAlpha("blue", 0.5), "rgba(92, 168, 255, 0.50)");
    assert.equal(colorWithAlpha("YELLOW", 0.25), "rgba(242, 204, 96, 0.25)");
    assert.equal(colorWithAlpha("#f0a", 0.4), "rgba(255, 0, 170, 0.40)");
    assert.equal(colorWithAlpha("#112233", 0.38), "rgba(17, 34, 51, 0.38)");
    assert.equal(colorWithAlpha("rgb(10, 20, 30)", 1), "rgba(10, 20, 30, 1.00)");
    assert.equal(colorWithAlpha(undefined, 0.38), "rgba(86, 212, 221, 0.38)");
  });
});

describe("convertByteRangesToUtf16", () => {
  test("maps UTF-8 byte offsets accurately across multi-byte characters", () => {
    const text = '// café\nnote("c3")';
    // `é` is 2 bytes in UTF-8 (1 UTF-16 unit), so byte index of `c3` is +1 vs UTF-16.
    const u16 = text.indexOf("c3");
    const utf8Byte = new TextEncoder().encode(text.slice(0, u16)).length;
    assert.equal(utf8Byte, u16 + 1);
    assert.deepEqual(convertByteRangesToUtf16(text, [[utf8Byte, utf8Byte + 2]]), [[u16, u16 + 2]]);
  });

  test("findPlainStringsFromBytes identifies non-mini strings across UTF-8 byte offsets", () => {
    const text = '// café\nsamples("github:x/y")\nnote("c3 e3")';
    const c3U16 = text.indexOf("c3");
    const c3Byte = new TextEncoder().encode(text.slice(0, c3U16)).length;
    assert.equal(findPlainStringsFromBytes(text, undefined), null);
    const plain = findPlainStringsFromBytes(text, [[c3Byte, c3Byte + 5]]);
    assert.ok(plain !== null);
    assert.equal(plain.has(text.indexOf('"github:x/y"')), true);
    assert.equal(plain.has(text.indexOf('"c3 e3"')), false);
  });
});

describe("HighlightTracker", () => {
  test("filters old generations, buffers early traces, and prunes after decay", () => {
    const tracker = new HighlightTracker();
    const score = 'note("c3 e3").color("blue")';
    const c3 = score.indexOf("c3");
    const e3 = score.indexOf("e3");

    // Trace arrives before setGeneration(2, score) resolves: buffered and replayed!
    tracker.push([{ f: 1000, d: 4800, g: 2, c: "blue", x: [c3, c3 + 2] }]);
    tracker.setGeneration(2, score);

    // Older generation event must be dropped.
    tracker.push([{ f: 1000, d: 4800, g: 1, c: "red", x: [e3, e3 + 2] }]);

    // During hold window: full alpha, named color resolved.
    const mid = tracker.active(2000, 48_000);
    assert.equal(mid.length, 1);
    assert.equal(mid[0].from, c3);
    assert.equal(mid[0].to, c3 + 2);
    assert.equal(mid[0].color, "rgba(92, 168, 255, 0.28)");

    // Halfway through 90ms decay (4320 frames after hold end 5800): dimmer alpha.
    const decaying = tracker.active(5800 + 2160, 48_000);
    assert.equal(decaying.length, 1);
    assert.equal(decaying[0].color, "rgba(92, 168, 255, 0.14)");

    // Past decay window: pruned cleanly.
    const expired = tracker.active(5800 + 5000, 48_000);
    assert.equal(expired.length, 0);
  });

  test("remaps active and incoming highlight offsets across multiple edits", () => {
    const tracker = new HighlightTracker();
    const score = 'note("c3 e3 g3")';
    const c3 = score.indexOf("c3");
    const e3 = score.indexOf("e3");
    const g3 = score.indexOf("g3");

    tracker.setGeneration(1, score);
    tracker.push([{ f: 0, d: 4800, g: 1, c: "yellow", x: [c3, c3 + 2, g3, g3 + 2] }]);

    // Edit 1: prepend 4 chars before score (`$: ` + space).
    tracker.onEdit(0, 0, 4);
    // Edit 2: overwrite `e3` (now at e3+4..e3+6) with `f#3` (+1 char).
    tracker.onEdit(e3 + 4, e3 + 6, 3);

    // Newly arriving trace from original gen=1 should be shifted by both edits!
    tracker.push([{ f: 0, d: 4800, g: 1, c: "cyan", x: [e3, e3 + 2, g3, g3 + 2] }]);

    const spans = tracker.active(100, 48_000);
    // c3 shifted +4; g3 shifted +5 (deduplicated across events); overwritten e3 invalidated.
    assert.deepEqual(
      spans.map((s) => [s.from, s.to]),
      [
        [c3 + 4, c3 + 6],
        [g3 + 5, g3 + 7],
      ],
    );
  });

  test("gives a note that was broken and mended its mark again", () => {
    const tracker = new HighlightTracker();
    const score = 'note("c3 e3")';
    const e3 = score.indexOf("e3");
    const marks = (f: number) => tracker.active(f, 48_000).map((s) => [s.from, s.to]);
    tracker.setGeneration(1, score);
    tracker.push([{ f: 0, d: 4800, g: 1, x: [e3, e3 + 2] }]);
    tracker.onEdit(e3 + 1, e3 + 2, 0);
    tracker.onEdit(e3 + 1, e3 + 1, 1);
    assert.deepEqual(marks(100), []);

    tracker.rebind(`// new\n${score}`);
    assert.deepEqual(marks(200), [[e3 + 7, e3 + 9]], "a mark that is on its way");
    tracker.push([{ f: 9600, d: 4800, g: 1, x: [e3, e3 + 2] }]);
    tracker.onEdit(0, 7, 0);
    assert.deepEqual(marks(9700), [[e3, e3 + 2]], "and the next one, after one more edit");
  });

  test("retains active playhead highlights across dense 5000-event bursts and out-of-order arrivals", () => {
    const tracker = new HighlightTracker();
    const score = 's("bd*16 hh*16 sd*16 cp*16")';
    tracker.setGeneration(1, score);
    const burst = [];
    for (let i = 0; i < 5000; i += 1) {
      burst.push({ f: i * 40, d: 2400, g: 1, x: [3 + (i % 18), 5 + (i % 18)] });
    }
    tracker.push(burst);
    // Early playhead frames (previously wiped out by front-chopping splice!) must remain active.
    assert.ok(tracker.active(1000, 48_000).length > 0, "early playhead highlights dropped");
    assert.ok(tracker.active(96_000, 48_000).length > 0, "mid-window highlights dropped");
    assert.ok(tracker.active(195_000, 48_000).length > 0, "late-window highlights dropped");

    // Out-of-order trace arrival must cleanly fall back and still light up.
    tracker.push([{ f: 500, d: 4800, g: 1, c: "lime", x: [3, 5] }]);
    const ooo = tracker.active(600, 48_000);
    assert.ok(ooo.some((s) => s.from === 3 && s.to === 5));
  });

  test("adoptGeneration preserves active spans before takeover, drops stale future, and replays early traces", () => {
    const tracker = new HighlightTracker();
    const score = 'note("c3 e3 g3")';
    const c3 = score.indexOf("c3");
    const e3 = score.indexOf("e3");
    const g3 = score.indexOf("g3");

    tracker.setGeneration(1, score);
    // Past/active span before takeover (f=1000) and stale prefetched future span (f=20000).
    tracker.push([
      { f: 1000, d: 4800, g: 1, c: "blue", x: [c3, c3 + 2] },
      { f: 20_000, d: 4800, g: 1, c: "red", x: [e3, e3 + 2] },
    ]);
    // Early trace for gen=2 arrives before adoptGeneration(2, 10_000).
    tracker.push([{ f: 20_000, d: 4800, g: 2, c: "yellow", x: [g3, g3 + 2] }]);

    tracker.adoptGeneration(2, 10_000);

    // Active span at f=1000 survives seamlessly without flicker.
    const cur = tracker.active(2000, 48_000);
    assert.equal(cur.length, 1);
    assert.equal(cur[0].from, c3);

    // At f=21000, stale gen=1 e3 was pruned while replayed gen=2 g3 lights up.
    const fut = tracker.active(21_000, 48_000);
    assert.equal(fut.length, 1);
    assert.equal(fut[0].from, g3);
  });

  test("keeps the marks of the last score until the frame where the new one plays", () => {
    const tracker = new HighlightTracker();
    const score = 'note("c3 e3")';
    const c3 = score.indexOf("c3");
    const e3 = score.indexOf("e3");
    const marks = (frame: number) => tracker.active(frame, 48_000).map(({ from }) => from);

    tracker.setGeneration(1, score);
    tracker.push([
      { f: 1000, d: 4800, g: 1, x: [c3, c3 + 2] },
      { f: 20_000, d: 4800, g: 1, x: [c3, c3 + 2] },
    ]);
    // An edit during the evaluation of a score that plays from frame 10000 on, and one after it.
    tracker.onEdit(0, 0, 3);
    tracker.adoptGeneration(2, 10_000);
    tracker.setGeneration(2, score);
    tracker.rebind(`// ${score}`);
    tracker.onEdit(0, 0, 1);
    tracker.push([{ f: 20_000, d: 4800, g: 2, x: [e3, e3 + 2] }]);

    assert.deepEqual(marks(2000), [c3 + 4]);
    assert.deepEqual(marks(21_000), [e3 + 4]);

    // The text of another scene has no place for them.
    tracker.setGeneration(3, score, false);
    tracker.adoptGeneration(3, 30_000);
    assert.deepEqual(marks(22_000), []);
  });
});
