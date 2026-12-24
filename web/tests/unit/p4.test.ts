import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  type CompletionCatalog,
  computeCompletions,
  detectStringContext,
  fuzzyScore,
  lookupSignatureDoc,
  resolveDocTarget,
  resolveHoverTarget,
} from "../../src/app/complete.ts";
import { HydraEngine, parseHydraFromScore } from "../../src/app/hydra.ts";
import {
  formatSliderValue,
  InlineSliderManager,
  parseSlidersFromText,
  remapSlidersOnEdit,
  sliderTravelAt,
  sliderTravelRatio,
  snapSliderValue,
} from "../../src/app/inline-sliders.ts";
import { InlineVizManager } from "../../src/app/inline-viz.ts";
import { extractAllKnobs } from "../../src/app/knob-rails.ts";
import { attachSplitter } from "../../src/app/layout/resize.ts";
import {
  type LintCatalog,
  lintScore,
  paintDiagnosticSquiggles,
  suggestClosest,
} from "../../src/app/lint.ts";
import { type MenuState, StudioMenuBar } from "../../src/app/menus.ts";
import { MasterDockMeter } from "../../src/app/meter.ts";
import { createEditorMinimap } from "../../src/app/minimap.ts";
import { scoreNames } from "../../src/app/score-names.ts";
import {
  buildSpecRowBounds,
  computeLogSpectrum,
  LOG_SPEC_BINS,
  packRgba32,
  VisualEngine,
} from "../../src/app/visuals.ts";
import {
  quietBank,
  type ReadySampleMeta,
  type ReadyStretchMeta,
  SampleManager,
} from "../../src/engine/samples.ts";
import { BUNDLED_STRETCH_VARIANT, type WidgetInfo } from "../../src/protocol.ts";

function makeWidget(
  id: string,
  src: string,
  needle: string,
  callNeedle: string,
  min: number,
  max: number,
  step: number,
): WidgetInfo {
  const from = src.indexOf(needle);
  const callFrom = src.indexOf(callNeedle);
  return {
    id,
    widget_type: "slider",
    from,
    to: from + needle.length,
    call_from: callFrom,
    call_to: callFrom + callNeedle.length,
    index: 0,
    visual_slot: null,
    value: needle,
    min,
    max,
    step,
    label: null,
    options: null,
  };
}

describe("P4 inline sliders", () => {
  test("formats slider values and snaps them to the step grid", () => {
    assert.equal(formatSliderValue(4000, 1), "4000");
    assert.equal(formatSliderValue(0.5, 0.05), "0.5");
    assert.equal(formatSliderValue(0.25, 0.05), "0.25");
    assert.equal(formatSliderValue(-0, 0.1), "0");
    assert.equal(snapSliderValue(0.37, 0, 1, 0.1), 0.4);
    // A slider without a step moves by a thousandth of its range.
    const [{ min, max, step }] = parseSlidersFromText("gain(slider(0.5, 0, 1.2))");
    assert.equal(snapSliderValue(0.6004, min, max, step), 0.6);
    assert.equal(snapSliderValue(0.601, min, max, step), 0.6012);
  });

  test("stepAtCaret updates DSP lock-free, rewrites source, and remaps sibling sliders", () => {
    const state = {
      doc: 's("bd").gain(slider(0.5, 0, 1, 0.05)).lpf(slider(400, 100, 4000, 50))',
    };
    const liveCalls: [string, number][] = [];
    const mgr = new InlineSliderManager({
      onLiveValue(id, val) {
        liveCalls.push([id, val]);
      },
      onRewriteLiteral(from, to, formatted) {
        state.doc = state.doc.slice(0, from) + formatted + state.doc.slice(to);
      },
      onRedraw() {},
    });

    const w0 = makeWidget("s0", state.doc, "0.5", "slider(0.5, 0, 1, 0.05)", 0, 1, 0.05);
    const w1 = makeWidget("s1", state.doc, "400", "slider(400, 100, 4000, 50)", 100, 4000, 50);
    mgr.setWidgets([w0, w1], state.doc);

    // Step the first slider (0.5 -> 0.55, changing literal length 3 -> 4)
    const ok = mgr.stepAtCaret(state.doc.indexOf("0.5"), 1);
    assert.equal(ok, true);
    assert.equal(
      state.doc,
      's("bd").gain(slider(0.55, 0, 1, 0.05)).lpf(slider(400, 100, 4000, 50))',
    );
    assert.deepEqual(liveCalls.at(-1), ["s0", 0.55]);

    // Sibling slider's offsets shifted by +1 and still steps cleanly!
    const ok2 = mgr.stepAtCaret(state.doc.indexOf("400"), 1);
    assert.equal(ok2, true);
    assert.equal(
      state.doc,
      's("bd").gain(slider(0.55, 0, 1, 0.05)).lpf(slider(450, 100, 4000, 50))',
    );
    assert.deepEqual(liveCalls.at(-1), ["s1", 450]);

    // matchByRange finds live slider for Knobs panel routing
    const curDoc = `${state.doc}`;
    const lpfFrom = curDoc.indexOf("450");
    assert.equal(mgr.matchByRange(lpfFrom, lpfFrom + 3)?.id, "s1");

    // Identical snapped setById skips redundant DSP/source writes
    const liveBefore = liveCalls.length;
    assert.equal(mgr.setById("s1", 450, true), true);
    assert.equal(liveCalls.length, liveBefore);

    // External edit before both sliders shifts both spans
    const entries = [...mgr.getEntries()];
    remapSlidersOnEdit(entries, 0, 0, 4);
    assert.equal(entries[1].from, lpfFrom + 4);
  });

  test("a slider plays the number that an undo brings back, and no typed one", () => {
    let doc = 's("bd").gain(slider(0.45, 0, 1, 0.01)).lpf(800)';
    const played: number[] = [];
    const mgr = new InlineSliderManager({
      onLiveValue: (_id, value) => played.push(value),
      onRewriteLiteral(from, to, text) {
        doc = doc.slice(0, from) + text + doc.slice(to);
        mgr.onEdit(from, to, text.length, doc);
      },
      onRedraw() {},
    });
    const edit = (was: string, now: string, history: boolean) => {
      const at = doc.indexOf(was);
      doc = doc.replace(was, now);
      mgr.onEdit(at, at + was.length, now.length, doc, history);
    };
    mgr.setWidgets([makeWidget("g", doc, "0.45", "slider(0.45, 0, 1, 0.01)", 0, 1, 0.01)], doc);
    mgr.setById("g", 0, true);
    assert.equal(doc, 's("bd").gain(slider(0, 0, 1, 0.01)).lpf(800)');
    edit("slider(0,", "slider(0.45,", true);
    assert.deepEqual(played, [0, 0.45]);
    // A typed number waits for the evaluation, also when an undo takes other text back.
    edit("0.45", "0.85", false);
    edit("800", "80", false);
    edit("80", "800", true);
    assert.deepEqual(played, [0, 0.45]);
    assert.equal(mgr.playingText(), 's("bd").gain(slider(0.45, 0, 1, 0.01)).lpf(800)');
  });

  test("sliders stay with their score while the editor shows another one", () => {
    const a = 'pad: s("saw").lpf(slider(1500, 300, 4200, 50)).gain(0.2)';
    const b = 's("sine").gain(0.25).pan(0.5).s("sine").gain(0.4)';
    const shown = { scene: "a", text: a };
    const written: string[] = [];
    const mgr = new InlineSliderManager({
      scene: () => shown.scene,
      text: () => shown.text,
      onLiveValue() {},
      onRewriteLiteral(from, to, text) {
        shown.text = shown.text.slice(0, from) + text + shown.text.slice(to);
        written.push(shown.text);
      },
      onRedraw() {},
    });
    mgr.setWidgets(
      [makeWidget("p", a, "1500", "slider(1500, 300, 4200, 50)", 300, 4200, 50)],
      a,
      "a",
    );
    const at = a.indexOf("1500");
    assert.equal(mgr.matchByRange(at, at + 4)?.id, "p");

    Object.assign(shown, { scene: "b", text: b });
    for (let i = 0; i < b.length; i += 1) assert.equal(mgr.matchByRange(i, i + 1), null);
    assert.equal(mgr.setById("p", 2000, true), false);
    assert.equal(mgr.stepAtCaret(at, 1), false);
    mgr.onEdit(0, 0, 3, `$: ${b}`);
    assert.deepEqual(written, []);

    // Its text took a line in another pane meanwhile.
    Object.assign(shown, { scene: "a", text: `setcpm(30)\n${a}` });
    assert.equal(mgr.setById("p", 2000, true), true);
    assert.equal(shown.text, `setcpm(30)\n${a.replace("1500", "2000")}`);
  });

  test("a slider that moved during an evaluation goes on from there", () => {
    let doc = 's("bd").gain(slider(0.45, 0, 1, 0.01))';
    const played: number[] = [];
    const mgr = new InlineSliderManager({
      text: () => doc,
      onLiveValue: (_id, value) => played.push(value),
      onRewriteLiteral(from, to, text) {
        doc = doc.slice(0, from) + text + doc.slice(to);
      },
      onRedraw() {},
    });
    const sent = doc;
    const widgets = [makeWidget("g", sent, "0.45", "slider(0.45, 0, 1, 0.01)", 0, 1, 0.01)];
    mgr.setWidgets(widgets, sent);
    mgr.setById("g", 0.3, true);
    mgr.setWidgets(widgets, sent);
    assert.deepEqual(played, [0.3, 0.3]);
    assert.equal(mgr.getEntries()[0].value, 0.3);
  });

  test("only spawns sliders when evaluated and valid, detects log travel, and drops invalid/deleted calls", () => {
    const src = [
      "// slider(0.5, 0, 1) commented out must be ignored",
      'const s = "slider(0.2, 0, 1)"',
      'note("c3").lpf(slider(800, 100, 10000, 10)).gain(slider(0.5, 0, 1, 0.05))',
    ].join("\n");
    const parsed = parseSlidersFromText(src);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].value, 800);
    assert.equal(parsed[0].min, 100);
    assert.equal(parsed[0].max, 10000);
    assert.equal(parsed[0].frequency, true);
    assert.equal(parsed[1].value, 0.5);
    assert.equal(parsed[1].frequency, false);

    // Invalid bounds (`min >= max`, `value` outside `[min, max]`, `step <= 0`) are strictly rejected
    const badSrc = 'note("c3").lpf(slider(1, 0.5, 0.5, 1)).gain(slider(2, 0, 1, 0.1))';
    assert.equal(parseSlidersFromText(badSrc).length, 0);

    // Logarithmic midpoint between 100 and 10000 is geometric mean 1000 (not linear 5050)
    assert.ok(Math.abs(sliderTravelAt(0.5, 100, 10000, true) - 1000) < 1e-6);
    assert.ok(Math.abs(sliderTravelRatio(1000, 100, 10000, true) - 0.5) < 1e-6);

    // Manager NEVER spawns pre-eval sliders from raw text; pills appear ONLY after valid setWidgets()
    const liveCalls: [string, number][] = [];
    const mgr = new InlineSliderManager({
      onLiveValue(id, val) {
        liveCalls.push([id, val]);
      },
      onRewriteLiteral() {},
      onRedraw() {},
    });
    assert.equal(mgr.syncFromText(src), false);
    assert.equal(mgr.getEntries().length, 0);

    // Invalid transpiler widget (`value=1, min=0.5, max=0.5`) is rejected even on eval
    mgr.setWidgets([makeWidget("bad", badSrc, "1", "slider(1, 0.5, 0.5, 1)", 0.5, 0.5, 1)], badSrc);
    assert.equal(mgr.getEntries().length, 0);

    // Bind valid live widgets from transpiler evaluation
    mgr.setWidgets(
      [
        {
          ...makeWidget("w0", src, "800", "slider(800, 100, 10000, 10)", 100, 10000, 10),
          frequency: true,
        },
        makeWidget("w1", src, "0.5", "slider(0.5, 0, 1, 0.05)", 0, 1, 0.05),
      ],
      src,
    );
    assert.equal(mgr.getEntries().length, 2);
    assert.equal(mgr.getEntries()[0].liveId, "w0");

    // Prepending a comment keeps live DSP bindings intact
    const prepended = `// hi\n${src}`;
    mgr.onEdit(0, 0, 6, prepended);
    assert.equal(mgr.getEntries().length, 2);
    assert.equal(mgr.getEntries()[0].liveId, "w0");
    assert.equal(mgr.setById("w0", 1000, false), true);
    assert.deepEqual(liveCalls.at(-1), ["w0", 1000]);

    // Deleting the second slider call immediately removes it (no zombie widget)
    const cutAt = prepended.indexOf(".gain(");
    const trimmed = prepended.slice(0, cutAt);
    assert.equal(mgr.onEdit(cutAt, prepended.length, 0, trimmed), true);
    assert.equal(mgr.getEntries().length, 1);

    // Editing remaining slider into invalid range (`min >= max`) drops its pill immediately
    const invalidated = trimmed.replace("100, 10000", "10000, 100");
    const editAt = trimmed.indexOf("100, 10000");
    assert.equal(mgr.onEdit(editAt, editAt + 10, 10, invalidated), true);
    assert.equal(mgr.getEntries().length, 0);
  });

  test("renderFallbackBar uses logarithmic travel for frequency sliders and clean formatting", () => {
    // Minimal DOM stub for Node unit test environment
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      const listeners = new Map<string, (() => void)[]>();
      const el = {
        tag,
        className: "",
        textContent: "",
        hidden: false,
        type: "",
        min: "",
        max: "",
        step: "",
        value: "",
        dataset: {} as Record<string, string>,
        children: [] as unknown[],
        replaceChildren(...nodes: unknown[]) {
          this.children = [...nodes];
        },
        append(...nodes: unknown[]) {
          this.children.push(...nodes);
        },
        setAttribute(k: string, v: string) {
          attrs.set(k, v);
        },
        getAttribute(k: string) {
          return attrs.get(k) ?? null;
        },
        addEventListener(ev: string, fn: () => void) {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        dispatch(ev: string) {
          for (const fn of listeners.get(ev) ?? []) fn();
        },
      };
      return el;
    };

    const direct: [string, number][] = [];
    const mgr = new InlineSliderManager({
      onLiveValue() {},
      onRewriteLiteral() {},
      onRedraw() {},
    });
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevWin = (globalThis as Record<string, unknown>).window;
    const prevMM = (globalThis as Record<string, unknown>).matchMedia;
    (globalThis as Record<string, unknown>).document = {
      createElement: makeEl,
    };
    (globalThis as Record<string, unknown>).window = { innerWidth: 390 };
    (globalThis as Record<string, unknown>).matchMedia = (q: string) => ({
      matches: q.includes("pointer: coarse"),
    });
    try {
      const bar = makeEl("div");
      mgr.renderFallbackBar(
        bar as unknown as HTMLElement,
        [
          {
            id: "s0",
            widget_type: "slider",
            label: "lpf",
            value: "1000",
            min: 100,
            max: 10000,
            step: 10,
            from: 0,
            to: 0,
            call_from: 0,
            call_to: 0,
            index: 0,
            visual_slot: null,
            options: null,
          },
          {
            id: "s1",
            widget_type: "slider",
            label: "gain",
            value: "0.5",
            min: 0,
            max: 1,
            step: 0.1,
            from: 0,
            to: 0,
            call_from: 0,
            call_to: 0,
            index: 1,
            visual_slot: null,
            options: null,
          },
        ],
        (id, val) => direct.push([id, val]),
      );
      assert.equal(bar.hidden, true);
      assert.equal(bar.children.length, 2);
      const lpfChip = bar.children[0] as ReturnType<typeof makeEl>;
      const lpfInput = lpfChip.children[1] as ReturnType<typeof makeEl>;
      const lpfVal = lpfChip.children[2] as ReturnType<typeof makeEl>;
      assert.equal(lpfInput.dataset.log, "1");
      // Geometric midpoint between 100 and 10000 is 1000 -> ratio 0.5 -> input value 500
      assert.equal(lpfInput.value, "500");
      assert.equal(lpfVal.textContent, "1000");
      // Moving log slider to 75% (750) should hit ~3160 Hz (not linear 7525 Hz)
      lpfInput.value = "750";
      lpfInput.dispatch("input");
      assert.deepEqual(direct.at(-1), ["s0", 3160]);
      assert.equal(lpfVal.textContent, "3160");

      const gainChip = bar.children[1] as ReturnType<typeof makeEl>;
      const gainInput = gainChip.children[1] as ReturnType<typeof makeEl>;
      const gainVal = gainChip.children[2] as ReturnType<typeof makeEl>;
      assert.equal(gainInput.dataset.log, undefined);
      assert.equal(gainVal.textContent, "0.5");
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
      if (prevMM === undefined) delete (globalThis as Record<string, unknown>).matchMedia;
      else (globalThis as Record<string, unknown>).matchMedia = prevMM;
    }
  });
});

describe("P4 background linter", () => {
  const catalog: LintCatalog = {
    sounds: new Set(["bd", "sd", "hh", "sawtooth", "gm_synth_bass_1", "gm_piano"]),
    soundList: ["bd", "sd", "hh", "sawtooth", "gm_synth_bass_1", "gm_piano"],
    banks: new Set(["rolandtr909", "rolandtr808"]),
    bankList: ["RolandTR909", "RolandTR808"],
    scales: new Set(["major", "minor", "phrygian", "dorian"]),
    scaleList: ["major", "minor", "phrygian", "dorian"],
    chords: new Set(["maj7", "m7", "7", "dim", "-7"]),
    chordList: ["maj7", "m7", "7", "dim"],
  };

  test("suggests closest sound, bank, scale, and chord names", () => {
    assert.equal(suggestClosest("gm_synth_bass", catalog.soundList), "gm_synth_bass_1");
    const src = [
      's("gm_synth_bass").orbit(16)',
      'n("0 2 4").scale("e2:phrygan").gain(slider(0.5, 1, 0, 0))',
    ].join("\n");
    const diags = lintScore(src, catalog);
    assert.ok(diags.some((d) => d.message.includes('did you mean "gm_synth_bass_1"')));
    assert.ok(diags.some((d) => d.message.includes("outside the orbits 0 to 15")));
    assert.ok(diags.some((d) => d.message.includes('did you mean "phrygian"')));
    assert.ok(diags.some((d) => d.message.includes("slider min")));
    assert.ok(diags.some((d) => d.message.includes("slider step")));
  });

  test("detects unclosed delimiters and mini-notation brackets, passes clean score", () => {
    const broken = 's("[bd sd")';
    const diags = lintScore(broken, catalog);
    assert.ok(diags.some((d) => d.message.includes("unclosed mini-notation '['")));

    const clean = 'note("c3 e3 g3").s("sawtooth").scale("e2:phrygian").orbit(1)';
    assert.equal(lintScore(clean, catalog).length, 0);

    // Custom samples(...) suppresses unknown-sound false positives
    const custom = 'samples("github:user/kit")\ns("my_custom_kick")';
    assert.equal(lintScore(custom, catalog).length, 0);

    // Comments do not trigger false positives; structural errors and bank/chord typos are reported
    const commented = [
      '// s("not_a_real_sound")',
      '/* s("also_ignored").orbit(99) */',
      's("bd").bank("rolandtr908")',
      'chord("Cmj7")',
      'chord("<C-7 F-m7>")',
      's("bd") /* unclosed',
    ].join("\n");
    const cDiags = lintScore(commented, catalog);
    assert.ok(!cDiags.some((d) => d.message.includes("not_a_real_sound")));
    assert.ok(!cDiags.some((d) => d.message.includes("also_ignored")));
    assert.ok(cDiags.some((d) => d.message.includes('unknown bank "rolandtr908"')));
    assert.ok(cDiags.some((d) => d.message.includes('unknown chord "Cmj7"')));
    assert.ok(cDiags.some((d) => d.message.includes('unknown chord "F-m7"')));
    assert.ok(!cDiags.some((d) => /"(C-7|m7)"/.test(d.message)));
    assert.ok(cDiags.some((d) => d.message.includes("unclosed block comment")));
  });

  test("handles digit-prefixed sounds, statement-scoped bank(), regex literals, and templates", () => {
    const extCatalog: LintCatalog = {
      ...catalog,
      sounds: new Set([...catalog.sounds, "808bd"]),
      soundList: [...catalog.soundList, "808bd"],
    };
    // 808bd matches intact; separate statement without .bank() still detects typos; regex/template clean.
    const score = [
      "const re = /['\"(]/g;",
      `const lbl = \`v=\${s("bd")}\`;`,
      's("808bd").bank("RolandTR909")',
      "",
      's("gm_synth_bass")',
    ].join("\n");
    const diags = lintScore(score, extCatalog);
    assert.ok(!diags.some((d) => d.message.includes("unclosed")));
    assert.ok(!diags.some((d) => d.message.includes("808bd")));
    assert.ok(diags.some((d) => d.message.includes('unknown sound "gm_synth_bass"')));

    // Colon-separated multi-word scales (e.g. a:minor:pentatonic) are valid identically to rustel-core!
    const pentCatalog: LintCatalog = {
      ...catalog,
      scales: new Set([...catalog.scales, "minor pentatonic"]),
      scaleList: [...catalog.scaleList, "minor pentatonic"],
    };
    const validScaleDiags = lintScore('n("0 2 4").scale("a:minor:pentatonic")', pentCatalog);
    assert.equal(validScaleDiags.length, 0);
    const badScaleDiags = lintScore('n("0 2 4").scale("a:minor:pentatonix")', pentCatalog);
    assert.ok(badScaleDiags.some((d) => d.message.includes("minor:pentatonic")));
  });

  test("paintDiagnosticSquiggles draws across wrapped row sub-rects when spanRects is provided", () => {
    const moveYs: number[] = [];
    const ctx = {
      save() {},
      restore() {},
      beginPath() {},
      stroke() {},
      moveTo(_x: number, y: number) {
        moveYs.push(y);
      },
      lineTo() {},
      lineWidth: 1,
      strokeStyle: "",
    } as unknown as CanvasRenderingContext2D;
    paintDiagnosticSquiggles(
      {
        ctx,
        width: 500,
        height: 200,
        gutterW: 0,
        ox: 0,
        oy: 0,
        padX: 10,
        padY: 6,
        charW: 9,
        lineH: 20,
        lineCount: 1,
        lineStart: () => 0,
        lineText: () => 's("wrapped_unknown_sound_name")',
        lineForOffset: () => 0,
        visualCol: (_ln, col) => col,
        spanRects: () => [200, 6, 80, 20, 10, 26, 70, 20],
      },
      [
        {
          severity: "warning",
          message: "unknown sound",
          line: 1,
          column: 4,
          from: 3,
          to: 29,
          source: "lint",
        },
      ],
    );
    assert.deepEqual(moveYs, [23.5, 43.5]);
  });
});

describe("P4 context-aware fuzzy autocomplete and signature docs", () => {
  const refs = [
    {
      name: "lpf",
      summary: "Low-pass filter cutoff frequency.",
      synonyms: ["cutoff"],
      params: ["freq"],
    },
    { name: "apitchbend", summary: "Pitch bend curve." },
    { name: "euclid", summary: "Euclidean rhythm.", params: ["pulses", "steps"] },
  ];
  const refByName = new Map(refs.map((r) => [r.name, r]));
  const catalog: CompletionCatalog = {
    refs,
    refByName,
    sounds: [
      { name: "sawtooth", kind: "synth" },
      { name: "gm_piano", kind: "gm" },
      { name: "bd", kind: "sample" },
    ],
    banks: ["RolandTR909", "RolandTR808"],
    scales: [
      { name: "dorian", semis: [0, 2, 3, 5, 7, 9, 10] },
      { name: "phrygian", semis: [0, 1, 3, 5, 7, 8, 10] },
    ],
    chords: [
      { symbol: "maj7", semis: [0, 4, 7, 11] },
      { symbol: "m7", semis: [0, 3, 7, 10] },
    ],
  };

  test("detects string roles and ranks scale names without tonic interference", () => {
    const s = 'n("0 2").scale("g:gian")';
    const caret = s.lastIndexOf('")');
    assert.equal(detectStringContext(s, caret)?.role, "scale");
    const res = computeCompletions(s, caret, catalog);
    assert.ok(res !== null);
    assert.equal(res.items[0].label, "phrygian");
    assert.equal(s.slice(0, res.replaceFrom), 'n("0 2").scale("g:');
  });

  test("fuzzy matches mid-name (3+ chars), local register() names, and lookupSignatureDoc", () => {
    assert.ok(fuzzyScore("pitch", "apitchbend") > 0);
    const code = 'register("crib", x => x)\ns("bd").cr';
    const res = computeCompletions(code, code.length, catalog);
    assert.ok(res !== null);
    assert.equal(res.items[0].label, "crib");
    assert.equal(res.items[0].kind, "local");

    const callCode = 's("bd").lpf(1200)';
    const docInside = lookupSignatureDoc(callCode, callCode.indexOf("1200"), { refByName });
    assert.ok(docInside?.startsWith("lpf(freq) — Low-pass filter"));

    // Top-K completion respects maxItems cap and exact ordering without dropping best matches
    assert.equal(detectStringContext("note(60).lpf(400)", 10), null);
    const soundRes = computeCompletions('s("p', 4, catalog, 2);
    assert.ok(soundRes !== null && soundRes.items.length === 1);
    assert.equal(soundRes.items[0].label, "gm_piano");
  });

  test("offers close spellings without changing existing arguments", () => {
    const names = ["chorus", "chord", "orbit", "gain"];
    const refs = names.map((name) => ({ name, summary: name }));
    const cat = { ...catalog, refs, refByName: new Map(refs.map((ref) => [ref.name, ref])) };
    for (const typo of ["chirds", "cheers", "chords"]) {
      const text = `${typo}("Am7")`;
      const match = computeCompletions(text, typo.length, cat, 2, true);
      assert.ok(match);
      assert.deepEqual(
        match.items.map((item) => item.label),
        ["chord", "chorus"],
      );
      assert.equal(match.items[0].insert + text.slice(match.replaceTo), 'chord("Am7")');
    }
    assert.equal(computeCompletions("s().gian", 8, cat, 1, true)?.items[0].insert, "gain()");
    assert.equal(computeCompletions("// chirds", 9, cat, 2, true), null);
    assert.equal(computeCompletions("xzqwx", 5, cat, 2, true), null);
  });

  test("completes empty calls and preserves the tonic when correcting a scale", () => {
    for (const text of ["chord()", "scale()", "s()"]) {
      const item = computeCompletions(text, text.length - 1, catalog, 14, true)?.items[0];
      assert.ok(item);
      assert.equal(item.insert, JSON.stringify(item.label));
    }
    const text = 'scale("D3:doiran")';
    const scale = computeCompletions(text, text.length - 2, catalog, 14, true);
    assert.equal(scale?.items[0].insert, "dorian");
    assert.equal(scale?.replaceFrom, 'scale("D3:'.length);
  });

  test("scores exact matches highest, supports multi-word scales, chord root defaults, and dot filtering", () => {
    assert.ok(fuzzyScore("lpf", "lpf") > fuzzyScore("lp", "lpf"));

    const mwCatalog: CompletionCatalog = {
      ...catalog,
      scales: [...catalog.scales, { name: "minor pentatonic", semis: [0, 3, 5, 7, 10] }],
      chords: [{ symbol: "m", semis: [0, 3, 7] }, ...catalog.chords],
    };
    const scaleCode = 'n("0").scale("D4:minor p")';
    const scaleCaret = scaleCode.lastIndexOf('")');
    const scaleRes = computeCompletions(scaleCode, scaleCaret, mwCatalog);
    assert.equal(scaleRes?.items[0].label, "minor:pentatonic");
    assert.equal(scaleRes?.items[0].insert, "minor:pentatonic");
    assert.equal(scaleCode.slice(0, scaleRes?.replaceFrom), 'n("0").scale("D4:');
    const colonScaleCode = 'n("0").scale("a:minor:p")';
    const colonScaleRes = computeCompletions(
      colonScaleCode,
      colonScaleCode.lastIndexOf('")'),
      mwCatalog,
    );
    assert.equal(colonScaleRes?.items[0].label, "minor:pentatonic");
    assert.equal(colonScaleRes?.items[0].insert, "minor:pentatonic");

    // The default voicings read `+` and `mM7` only in another spelling.
    const chords = ["+", "mM7", "M"].map((symbol) => ({ symbol, semis: [0] }));
    for (const [typed, written] of [
      ["C+", "Caug"],
      ["CmM", "Cm^7"],
      ["CM", "CM"],
    ]) {
      const text = `chord("${typed}`;
      const match = computeCompletions(text, text.length, { ...catalog, chords });
      assert.equal(text.slice(0, match?.replaceFrom) + match?.items[0].insert, `chord("${written}`);
    }

    // Empty chord("") inserts root + quality ("Cm"), not quality alone.
    const emptyChord = 'chord("")';
    const emptyRes = computeCompletions(emptyChord, emptyChord.indexOf('")'), mwCatalog);
    assert.equal(emptyRes?.items[0].label, "Cm");
    assert.equal(emptyRes?.items[0].insert, "Cm");

    // Typing after '.' excludes plain const variables (only shows register() extensions & methods).
    const dotCode = 'const bass = note("c2")\nregister("acid", x => x)\nnote("c3").';
    const dotRes = computeCompletions(dotCode, dotCode.length, mwCatalog);
    const dotLabels = dotRes?.items.map((x) => x.label) ?? [];
    assert.ok(dotLabels.includes("acid"));
    assert.ok(!dotLabels.includes("bass"));
  });

  test("matches Rustel Studio autocomplete rules: decimals blocked, no scales in JS, _ prefix, Landing::Call, and resolveDocTarget", () => {
    const richRefs = [
      {
        name: "lpf",
        summary: "Low-pass filter cutoff frequency.",
        synonyms: ["lp", "cutoff"],
        params: ["frequency"],
        tags: ["control", "filter"],
      },
      {
        name: "slider",
        summary: "Creates an interactive slider.",
        params: ["value", "min", "max", "step"],
        tags: ["widget"],
      },
      { name: "sine", summary: "Sine wave signal.", valueOnly: true, tags: ["signal"] },
      { name: "fm01", summary: "FM matrix 0->1.", tags: ["control"] },
      { name: "pianoroll", summary: "Full-canvas piano roll.", tags: ["visualizer"] },
      { name: "_pianoroll", summary: "Inline piano roll.", tags: ["visualizer"] },
      { name: "_punchcard", summary: "Inline punchcard.", tags: ["visualizer"] },
      { name: "_scope", summary: "Inline scope.", tags: ["visualizer"] },
      { name: "egyptian", summary: "the egyptian scale", tags: ["scale"] },
      { name: "note", summary: "Pitch pattern.", params: ["pattern"], tags: ["control"] },
    ];
    const richMap = new Map<string, (typeof richRefs)[number]>();
    for (const r of richRefs) {
      richMap.set(r.name, r);
      for (const s of r.synonyms ?? []) richMap.set(s, r);
    }
    const richCat: CompletionCatalog = { ...catalog, refs: richRefs, refByName: richMap };

    // 1. Decimal numbers & comments NEVER trigger bogus completions (e.g. `0.01` must NOT suggest `fm01`)
    assert.equal(computeCompletions("slider(0.5, 0, 1, 0.01", 22, richCat), null);
    assert.equal(computeCompletions("slider(0.", 9, richCat), null);
    assert.equal(computeCompletions("slider(.5", 9, richCat), null);
    assert.equal(computeCompletions("// .lpf", 7, richCat), null);

    // 1b. Mini-notation modifiers (: * / ! @ ? % Euclidean) NEVER suggest sounds for indices/multipliers
    const drumCat: CompletionCatalog = {
      ...richCat,
      sounds: [
        ...richCat.sounds,
        { name: "hh", kind: "sample" },
        { name: "808ht4", kind: "sample" },
        { name: "bd4", kind: "sample" },
      ],
    };
    assert.equal(computeCompletions('s("hh:4")', 7, drumCat), null);
    assert.equal(computeCompletions('s("hh:")', 6, drumCat), null);
    assert.equal(computeCompletions('s("bd*4")', 7, drumCat), null);
    assert.equal(computeCompletions('s("hh/2")', 7, drumCat), null);
    assert.equal(computeCompletions('s("hh!3")', 7, drumCat), null);
    assert.equal(computeCompletions('s("hh@2")', 7, drumCat), null);
    assert.equal(computeCompletions('s("hh?0.5")', 9, drumCat), null);
    assert.equal(computeCompletions('s("hh(3,8")', 9, drumCat), null);
    assert.equal(computeCompletions('chord("Cm7*4")', 12, drumCat), null);
    assert.equal(computeCompletions('scale("a:dorian*2")', 17, drumCat), null);
    // Sound atom AFTER a space following `hh:4` still completes cleanly
    const afterMod = computeCompletions('s("hh:4 b")', 9, drumCat);
    assert.ok(afterMod?.items.some((x) => x.label === "bd"));

    // 2. `.pian` suggests `pianoroll` & `_pianoroll` and NEVER leaks scale names (`egyptian`)
    const pianRes = computeCompletions('note("c3").pian', 15, richCat);
    const pianLabels = pianRes?.items.map((x) => x.label) ?? [];
    assert.ok(pianLabels.includes("pianoroll"));
    assert.ok(pianLabels.includes("_pianoroll"));
    assert.ok(!pianLabels.includes("egyptian"));

    // 3. Leading `_` lists ONLY `_`-prefixed functions; `._p` filters strictly to `_p*`
    const underAll = computeCompletions('note("c3")._', 12, richCat);
    const underLabels = underAll?.items.map((x) => x.label) ?? [];
    assert.ok(underLabels.includes("_pianoroll"));
    assert.ok(underLabels.includes("_punchcard"));
    assert.ok(underLabels.includes("_scope"));
    assert.ok(underLabels.every((l) => l.startsWith("_")));

    const underP = computeCompletions('note("c3")._p', 13, richCat);
    const underPLabels = underP?.items.map((x) => x.label) ?? [];
    assert.ok(underPLabels.includes("_pianoroll"));
    assert.ok(underPLabels.includes("_punchcard"));
    assert.ok(!underPLabels.includes("_scope"));
    assert.ok(!underPLabels.includes("pianoroll"));

    // 4. Inside `.lpf(sli` -> suggests `slider()` with caret inside parens; `sine` inserts bare
    const sliRes = computeCompletions('note("c3").lpf(sli)', 18, richCat);
    assert.equal(sliRes?.items[0].label, "slider");
    assert.equal(sliRes?.items[0].insert, "slider()");
    assert.equal(sliRes?.items[0].cursorBack, 1);

    const sineRes = computeCompletions('note("c3").lpf(sin)', 18, richCat);
    assert.equal(sineRes?.items[0].label, "sine");
    assert.equal(sineRes?.items[0].insert, "sine");
    assert.equal(sineRes?.items[0].cursorBack, undefined);

    // 5. `resolveDocTarget` works on identifier AND inside nested/string/empty call arguments
    const nested = 'note("c3 e3").lpf(slider(800, 100, 10000))';
    assert.equal(
      resolveDocTarget(nested, nested.indexOf("lpf") + 1, { refByName: richMap })?.name,
      "lpf",
    );
    assert.equal(
      resolveDocTarget(nested, nested.indexOf("800") + 1, { refByName: richMap })?.name,
      "slider",
    );
    assert.equal(
      resolveDocTarget(nested, nested.indexOf("c3") + 1, { refByName: richMap })?.name,
      "note",
    );
    assert.equal(resolveDocTarget("note().lpf()", 11, { refByName: richMap })?.name, "lpf");
    assert.equal(resolveDocTarget("note().lp(400)", 11, { refByName: richMap })?.name, "lpf");

    // 6. Automatic suggestions skip keywords, short top-level names and mid-word edits.
    assert.equal(computeCompletions('note("c3").', 11, richCat, 14, true), null);
    assert.equal(computeCompletions('note("c3")._', 12, richCat, 14, true), null);
    assert.equal(computeCompletions('note("c3")._pianoroll()', 12, richCat, 14, true), null);
    assert.equal(computeCompletions('s("bdrums")', 4, drumCat, 14, true), null);
    assert.equal(computeCompletions("sl", 2, richCat, 14, true), null);
    assert.equal(computeCompletions("const", 5, richCat, 14, true), null);
    // Keep a single exact match available to insert the call.
    const exact = computeCompletions('note("c3").slider', 17, richCat, 14, true);
    assert.equal(exact?.items[0].insert, "slider()");
    assert.ok(computeCompletions('note("c3").pi', 13, richCat, 14, true) !== null);
    assert.ok(computeCompletions('note("c3")._p', 13, richCat, 14, true) !== null);
    assert.ok(computeCompletions('s("b', 4, drumCat, 14, true) !== null);
    assert.ok(computeCompletions("sli", 3, richCat, 14, true) !== null);
    assert.equal(computeCompletions("s", 1, richCat, 14, true), null);
    assert.equal(computeCompletions("note( ", 6, richCat, 14, true), null);
    assert.equal(computeCompletions("0.", 2, richCat, 14, true), null);
    // Explicit manual trigger (`auto = false`) still opens on bare `.`, `._`, and blank/expression-start lines
    assert.ok(computeCompletions('note("c3").', 11, richCat, 14, false) !== null);
    assert.ok(computeCompletions('note("c3")._', 12, richCat, 14, false) !== null);
    assert.equal(computeCompletions("", 0, richCat, 14, true), null);
    assert.equal(computeCompletions("\n", 1, richCat, 14, true), null);
    const topBlank = computeCompletions("\n", 1, richCat, 14, false);
    assert.ok(topBlank?.items.some((i) => i.label === "note"));
    assert.equal(computeCompletions('note("c3")', 10, richCat, 14, false), null);
  });
});

describe("P4 inline visual widget batching", () => {
  test("batches spectrum, pianoroll, punchcard, and spiral draw calls per color/state", () => {
    const mgr = new InlineVizManager();
    const lines = [
      's("bd*4")._spectrum()',
      'note("c3 e3 g3")._pianoroll()',
      'note("c3 g3")._spiral()',
      'note("c3 e3")._wordfall()',
    ];
    const src = lines.join("\n");
    const starts: number[] = [];
    let pos = 0;
    const types = ["_spectrum", "_pianoroll", "_spiral", "_wordfall"];
    mgr.setWidgets(
      types.map((wt, i) => {
        starts.push(pos);
        const callTo = pos + lines[i].length;
        const w: WidgetInfo = {
          id: `v${i}`,
          widget_type: wt,
          from: pos,
          to: callTo,
          call_from: pos,
          call_to: callTo,
          index: i,
          visual_slot: i,
          value: null,
          min: null,
          max: null,
          step: null,
          label: null,
          options: null,
        };
        pos = callTo + 1;
        return w;
      }),
      src,
    );
    mgr.pushTraces(
      Array.from({ length: 48 }, (_, i) => ({
        f: 48_000 + i * 400,
        d: 1200,
        g: 1,
        n: 60 + (i % 12),
        c: i % 2 === 0 ? "#56d4dd" : "#ffa657",
        v0: 0x0f,
        v1: 0,
      })),
    );
    const tap = new Float32Array(256);
    for (let i = 0; i < tap.length; i += 1) tap[i] = Math.sin(i * 0.2) * 0.5;
    mgr.updateFrame(55_000, 48_000, tap, undefined);
    let fills = 0;
    let strokes = 0;
    const texts: string[] = [];
    const ctx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      globalAlpha: 1,
      font: "",
      textAlign: "left",
      textBaseline: "top",
      save() {},
      restore() {},
      clip() {},
      beginPath() {},
      rect() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      fill() {
        fills += 1;
      },
      stroke() {
        strokes += 1;
      },
      fillRect() {},
      strokeRect() {},
      fillText(t: string) {
        texts.push(t);
      },
    } as unknown as CanvasRenderingContext2D;
    mgr.paintEditorOverlay({
      ctx,
      width: 900,
      height: 400,
      gutterW: 40,
      ox: 40,
      oy: 0,
      padX: 10,
      padY: 6,
      charW: 9,
      lineH: 22,
      lineCount: lines.length,
      lineStart: (l) => starts[l] ?? 0,
      lineText: (l) => lines[l] ?? "",
      lineForOffset: () => 0,
      visualCol: (_l, c) => c,
    });
    // Batched: spectrum (1 fill) + pianoroll (<=4 fills for 2 colors x active/idle)
    assert.ok(fills > 0 && fills <= 6, `expected batched fills <= 6, got ${fills}`);
    // Batched: pianoroll playhead (1) + spiral ring/hand (2) + spiral arcs (<=4)
    assert.ok(strokes > 0 && strokes <= 8, `expected batched strokes <= 8, got ${strokes}`);
    assert.ok(
      texts.includes("_spectrum") && texts.includes("_spiral") && texts.includes("_wordfall"),
    );
    // Block widget descriptors & line remapping on newline edits
    assert.deepEqual(
      mgr.getBlockWidgets().map((b) => [b.id, b.line, b.kind]),
      [
        ["v0", 0, "spectrum"],
        ["v1", 1, "pianoroll"],
        ["v2", 2, "spiral"],
        ["v3", 3, "wordfall"],
      ],
    );
    const shiftedText = `\n\n${src}`;
    assert.equal(mgr.onEdit(0, 0, 2, shiftedText), true);
    assert.deepEqual(
      mgr.getBlockWidgets().map((b) => b.line),
      [2, 3, 4, 5],
    );
  });

  test("routes _-prefixed painters inline and non-_ painters to full-canvas stage backdrop", () => {
    const mgr = new InlineVizManager();
    const src = '$: note("c3 e3").pianoroll()\n$: s("bd")._scope()\n$: s("hh").punchcard()';
    const mk = (id: string, wt: string, needle: string, slot: number): WidgetInfo => {
      const i = src.indexOf(needle);
      return {
        id,
        widget_type: wt,
        from: i,
        to: i + needle.length,
        call_from: i,
        call_to: i + needle.length,
        index: slot,
        visual_slot: slot,
        value: null,
        min: null,
        max: null,
        step: null,
        label: null,
        options: null,
      };
    };
    mgr.setWidgets(
      [
        mk("g0", "pianoroll", ".pianoroll()", 0),
        mk("i1", "_scope", "._scope()", 1),
        mk("g2", "punchcard", ".punchcard()", 2),
      ],
      src,
    );
    // Only `_scope` becomes an inline block widget under its code line
    assert.deepEqual(
      mgr.getBlockWidgets().map((b) => [b.id, b.kind]),
      [["i1", "scope"]],
    );
    // Non-`_` `pianoroll` & `punchcard` go to full-canvas stage; plain `punchcard` sees whole stack (slot=null)
    assert.equal(mgr.hasStageWidgets(), true);
    assert.deepEqual(
      mgr.getStageWidgets().map((w) => [w.id, w.kind, w.slot]),
      [
        ["g0", "pianoroll", 0],
        ["g2", "punchcard", null],
      ],
    );
  });
});

describe("SampleManager waveform preview", () => {
  test("computes non-zero peaks even when installToWorklet transfers and detaches pcm.buffer", async () => {
    let peaks: number[] = [];
    const sm = new SampleManager({
      decode: async () =>
        ({
          length: 2048,
          numberOfChannels: 1,
          sampleRate: 48_000,
          duration: 2048 / 48_000,
          getChannelData: () => {
            const a = new Float32Array(2048);
            for (let i = 0; i < 2048; i += 1) a[i] = Math.sin(i * 0.1) * 0.8;
            return a;
          },
        }) as unknown as AudioBuffer,
      installToWorklet(_id, _sr, _ch, pcm, chunkSize) {
        if (pcm.length <= chunkSize) {
          structuredClone(pcm, { transfer: [pcm.buffer] });
        }
      },
      evictFromWorklet() {},
      clearWorkletSamples() {},
      notifyWorkersVariantsBatch() {},
      notifyWorkersReady() {},
      notifyWorkersFontReady() {},
      notifyWorkersState() {},
      onStatus() {},
      onWaveform(_s, _v, p) {
        peaks = p;
      },
    });
    await sm.installLocalFile("kick", 0, new ArrayBuffer(16));
    assert.equal(peaks.length, 96);
    assert.ok(
      Math.max(...peaks) >= 190,
      `expected non-zero waveform peak, got ${Math.max(...peaks)}`,
    );
  });

  test("fast-path manifest ingestion resolves relative URLs safely and rejects unsafe schemes/hosts", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const batches: [string, number][][] = [];
    let largePeaks: number[] = [];
    const sm = new SampleManager({
      decode: async () =>
        ({
          length: 240_000,
          numberOfChannels: 2,
          sampleRate: 48_000,
          duration: 5,
          getChannelData: (ch: number) => {
            const a = new Float32Array(240_000);
            for (let i = 0; i < 240_000; i += 1) a[i] = Math.sin(i * 0.05) * (ch === 0 ? 0.4 : 0.9);
            return a;
          },
        }) as unknown as AudioBuffer,
      installToWorklet() {
        return Promise.resolve(true);
      },
      evictFromWorklet() {},
      clearWorkletSamples() {},
      notifyWorkersVariantsBatch(entries) {
        batches.push(entries);
      },
      notifyWorkersReady() {},
      notifyWorkersFontReady() {},
      notifyWorkersState() {},
      onStatus() {},
      onWaveform(_s, _v, p) {
        largePeaks = p;
      },
    });
    await sm.registerSpecs([
      {
        source: {
          _base: "https://example.com/samples",
          ok: [
            "bd/kick01.wav",
            "bd/kick 02.wav",
            "bd/kick%2003.wav",
            "https://cdn.example.com/hat.wav",
          ],
          blocked: [
            "http://example.com/insecure.wav",
            "https://localhost/local.wav",
            "https://127.0.0.1/ip.wav",
            "https://user:pass@example.com/cred.wav",
            "//127.0.0.1/proto-rel.wav",
          ],
        },
      },
    ]);
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], [["ok", 4]]);

    const fetchedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: URL | RequestInfo) => {
      fetchedUrls.push(String(input));
      throw new Error("stubbed");
    }) as typeof fetch;
    try {
      sm.requestBatch([
        ["ok", 1],
        ["ok", 2],
      ]);
      await Promise.resolve();
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.deepEqual(fetchedUrls, [
      "https://example.com/samples/bd/kick%2002.wav",
      "https://example.com/samples/bd/kick%2003.wav",
    ]);

    // Large stereo sample uses strided 96-bin scan and still captures right-channel peaks accurately.
    await sm.installLocalFile("piano", 0, new ArrayBuffer(16));
    assert.equal(largePeaks.length, 96);
    assert.ok(
      Math.max(...largePeaks) >= 220,
      `expected >= 220 peak, got ${Math.max(...largePeaks)}`,
    );
  });

  test("lookupSignatureDoc derives signature from paramDocs when params array is omitted", () => {
    const refMap = new Map([
      [
        "lpf",
        {
          name: "lpf",
          summary: "Low-pass filter cutoff in Hz.",
          paramDocs: [{ name: "freq", type: "number" }],
        },
      ],
    ]);
    assert.equal(
      lookupSignatureDoc('s("saw").lpf(800)', 14, { refByName: refMap }),
      "lpf(freq) — Low-pass filter cutoff in Hz.",
    );

    // Mouse hover over function name shows floating info tooltip; comment hover stays quiet
    const src = '// lpf comment\ns("saw").lpf(800)';
    const lpfAt = src.indexOf(".lpf") + 2;
    const hoverHit = resolveHoverTarget(src, lpfAt, 0, 0, 0, [], { refByName: refMap });
    assert.equal(hoverHit.tip?.severity, "info");
    assert.equal(hoverHit.tip?.badge, "lpf(freq)");
    assert.equal(hoverHit.tip?.message, "Low-pass filter cutoff in Hz.");
    assert.equal(resolveHoverTarget(src, 4, 0, 0, 0, [], { refByName: refMap }).tip, null);

    // Selecting a focused symbol treats it as hover and attaches its entry; arbitrary args/multi-line do not spam tooltips
    const selStart = src.indexOf(".lpf");
    const selEnd = src.indexOf("(800)");
    const selHit = resolveHoverTarget(src, null, selEnd, selStart, selEnd, [], {
      refByName: refMap,
    });
    assert.equal(selHit.tip?.severity, "info");
    assert.equal(selHit.tip?.badge, "lpf(freq)");
    assert.equal(selHit.tip?.doc?.name, "lpf");
    assert.equal(selHit.tip?.offset, selStart);
    assert.equal(hoverHit.tip?.doc?.name, "lpf");

    // Selecting numeric argument `800` or multi-line text does NOT pop up an intrusive floating tooltip
    const argStart = src.indexOf("800");
    assert.equal(
      resolveHoverTarget(src, null, argStart + 3, argStart, argStart + 3, [], { refByName: refMap })
        .tip,
      null,
    );
    assert.equal(
      resolveHoverTarget(src, null, src.length, 0, src.length, [], { refByName: refMap }).tip,
      null,
    );

    // Diagnostic overlapping selection wins over info doc tip
    const diagHit = resolveHoverTarget(
      src,
      null,
      selEnd,
      selStart,
      selEnd,
      [
        {
          severity: "warning",
          message: "Cutoff out of range",
          line: 2,
          column: 10,
          from: selStart + 1,
          to: selEnd,
          source: "lint",
        },
      ],
      { refByName: refMap },
    );
    assert.equal(diagHit.tip?.severity, "warning");
    assert.equal(diagHit.tip?.message, "Cutoff out of range");
  });

  test("Hydra code reads the names of Hydra, and the other statements the ones of patterns", () => {
    const hydra = (name: string, ...tags: string[]) => ({
      name,
      summary: `Hydra ${name}`,
      tags: ["hydra", ...tags],
    });
    const pattern = ["osc", "color", "speed", "slider", "note"].map((name) => ({
      name,
      summary: `pattern ${name}`,
    }));
    const refs = [
      ...pattern,
      ...[hydra("osc"), hydra("speed"), hydra("color", "method"), hydra("kaleid", "method")],
    ];
    const names = scoreNames(refs);
    const hint = (marked: string) => {
      const [before = "", after = ""] = marked.split("|");
      const text = `await initHydra()\n${before}${after}`;
      return resolveDocTarget(text, text.length - after.length, names)?.summary;
    };
    for (const [marked, summary] of [
      ["o|sc(8, 0.05).out()", "Hydra osc"],
      ["osc(8)\n  .kaleid(4)\n  .col|or(1, 0, 0)", "Hydra color"],
      ["const pic = osc(sli|der(8, 1, 20))", "pattern slider"],
      ["osc(H(note(|))).out()", "pattern note"],
      ["$: note(3).col|or('red')", "pattern color"],
      ["osc(8).out(); note(3).o|sc()", "pattern osc"],
      ["speed = o|sc", "Hydra osc"],
      ["s|peed(2)", "pattern speed"],
      ["note((3)\nosc(8).col|or(1)", "Hydra color"],
    ])
      assert.equal(hint(marked), summary, marked);

    const catalog = { refs, ...names, sounds: [], banks: [], scales: [], chords: [] };
    const offered = (text: string) =>
      computeCompletions(text, text.length, catalog)?.items.map(({ detail }) => detail);
    assert.deepEqual(offered("await initHydra()\nos"), ["Hydra osc"]);
    assert.deepEqual(offered("await initHydra()\nosc(8).k"), ["Hydra kaleid"]);
    assert.deepEqual(offered("await initHydra()\n$: note(3)\nos"), ["pattern osc"]);

    const score = "initHydra()\nosc(8, 1).out()\n$: note(3).osc(9, 2)";
    const labels = extractAllKnobs(score, {
      names: scoreNames([
        { name: "osc", summary: "", paramDocs: [{ name: "port" }] },
        { ...hydra("osc"), paramDocs: [{ name: "frequency" }, { name: "sync" }] },
      ]),
    });
    assert.deepEqual(
      labels.map(({ label }) => label),
      ["frequency", "sync", "note", "port", "#1"],
    );
  });

  test("InlineVizManager caps full-canvas waterfall texture and backdrop DPR on HiDPI viewports", () => {
    const createdCanvases: { width: number; height: number }[] = [];
    const origDoc = globalThis.document;
    const origWin = globalThis.window;
    const makeCtx = () => ({
      globalCompositeOperation: "source-over",
      globalAlpha: 1,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      setTransform() {},
      clearRect() {},
      save() {},
      restore() {},
      beginPath() {},
      rect() {},
      clip() {},
      fill() {},
      fillRect() {},
      drawImage() {},
      createImageData(w: number, h: number) {
        return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
      },
      putImageData() {},
    });
    const mgr = new InlineVizManager();
    (globalThis as unknown as { document: unknown }).document = {
      createElement(tag: string) {
        assert.equal(tag, "canvas");
        const c = { width: 0, height: 0, getContext: () => makeCtx() };
        createdCanvases.push(c);
        return c;
      },
    };
    (globalThis as unknown as { window: unknown }).window = { devicePixelRatio: 2 };
    try {
      mgr.setWidgets(
        [
          {
            id: "w-spec",
            widget_type: "spectrum",
            from: 9,
            to: 19,
            call_from: 9,
            call_to: 19,
            index: 0,
            visual_slot: 0,
            value: null,
            min: null,
            max: null,
            step: null,
            label: null,
            options: null,
          },
        ],
        's("saw").spectrum()',
      );
      const tap = new Float32Array(512);
      for (let i = 0; i < tap.length; i += 1) tap[i] = Math.sin(i * 0.2) * 0.5;
      mgr.updateFrame(48000, 48000, tap);
      const stageCanvas = {
        clientWidth: 1330,
        clientHeight: 754,
        width: 0,
        height: 0,
        getContext: () => makeCtx(),
      };
      mgr.paintStage(stageCanvas as unknown as HTMLCanvasElement);
      // Full-viewport backdrop caps DPR at 1.5x instead of 2x (-44% GPU texture RAM)
      assert.equal(stageCanvas.width, Math.round(1330 * 1.5));
      assert.equal(stageCanvas.height, Math.round(754 * 1.5));
      // Offscreen waterfall canvas is capped at 360x120 instead of 1330x754 (-95% RAM)
      assert.equal(createdCanvases.length, 1);
      assert.equal(createdCanvases[0].width, 360);
      assert.equal(createdCanvases[0].height, 120);

      // Resizing the stage canvas or refreshing theme MUST NOT recreate or reset the spectrogram.
      stageCanvas.clientWidth = 640;
      stageCanvas.clientHeight = 360;
      mgr.paintStage(stageCanvas as unknown as HTMLCanvasElement);
      mgr.refreshTheme();
      stageCanvas.clientWidth = 1024;
      stageCanvas.clientHeight = 520;
      mgr.paintStage(stageCanvas as unknown as HTMLCanvasElement);
      assert.equal(
        createdCanvases.length,
        1,
        "spectrogram waterfall canvas must persist across window resizes and theme changes",
      );
    } finally {
      (globalThis as unknown as { document: unknown }).document = origDoc;
      (globalThis as unknown as { window: unknown }).window = origWin;
    }
  });

  test("SampleManager accepts a long local take over the old per-sample cap", async () => {
    // 86.8 s of stereo 44.1 kHz PCM: 29.2 MiB (30.6 MB) decoded, over the old 16 MiB cap.
    const frames = 3_830_000;
    const channel = new Float32Array(frames).fill(0.1);
    const ready = new Promise<ReadySampleMeta>((resolve, reject) => {
      const mgr = new SampleManager({
        decode: async () =>
          ({
            length: frames,
            numberOfChannels: 2,
            sampleRate: 44_100,
            duration: frames / 44_100,
            getChannelData: () => channel,
          }) as unknown as AudioBuffer,
        installToWorklet: () => true,
        evictFromWorklet() {},
        clearWorkletSamples() {},
        notifyWorkersVariantsBatch() {},
        notifyWorkersReady: resolve,
        notifyWorkersFontReady() {},
        notifyWorkersState() {},
        onStatus() {},
      });
      void mgr
        .installLocalFile("longtake", 0, new ArrayBuffer(64))
        .catch((error: unknown) => reject(error));
    });
    const meta = await ready;
    assert.equal(meta.sound, "longtake");
    assert.equal(meta.ch, 2);
    assert.ok(meta.bytes > 16 * 1024 * 1024, `${meta.bytes} bytes`);
    assert.ok(meta.bytes < 64 * 1024 * 1024, `${meta.bytes} bytes`);
  });

  test("a failed download gets another try", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls += 1;
      return new Response(new Uint8Array(4), { status: calls < 3 ? 503 : 200 });
    });
    const recording = {
      length: 4,
      numberOfChannels: 1,
      sampleRate: 48_000,
      duration: 4 / 48_000,
      getChannelData: () => new Float32Array(4),
    } as unknown as AudioBuffer;
    const states: string[] = [];
    const mgr = new SampleManager({
      ...quietBank(
        async () => recording,
        () => {},
      ),
      notifyWorkersState: (_sound, _variant, state) => states.push(state),
      notifyWorkersReady: () => states.push("ready"),
    });
    await mgr.registerSpecs([{ source: { _base: "https://example.com/kit/", pad: ["pad.wav"] } }]);
    // The engine asks for a sound at each note, and not while it is marked as failed.
    const ask = async (end: string) => {
      mgr.requestBatch([["pad", 0]]);
      while (states.at(-1) !== end) await new Promise((resolve) => setImmediate(resolve));
    };
    await ask("failed");
    t.mock.timers.tick(5000);
    assert.equal(states.at(-1), "absent");
    await ask("failed");
    t.mock.timers.tick(5000);
    assert.equal(states.at(-1), "failed", "the second rest is longer");
    t.mock.timers.tick(5000);
    await ask("ready");
  });

  test("a sound follows the sources of the score", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const files: string[] = [];
    let sendList = (_list: Response): void => undefined;
    t.mock.method(globalThis, "fetch", async (input: string | URL) => {
      const file = String(input).split("/").at(-1) ?? "";
      if (file === "sample-banks.json") return Response.json({ sources: [] });
      if (file === "late.json") return new Promise<Response>((resolve) => (sendList = resolve));
      files.push(file);
      return new Response(new Uint8Array(4), { status: file === "typo.wav" ? 404 : 200 });
    });
    const recording = {
      length: 4,
      numberOfChannels: 1,
      sampleRate: 48_000,
      duration: 4 / 48_000,
      getChannelData: () => new Float32Array(4),
    } as unknown as AudioBuffer;
    // What the engine knows of the sound. It forgets a sound that no source names.
    let state = "absent";
    const mgr = new SampleManager({
      ...quietBank(
        async () => recording,
        (names) => {
          if (names.some(([, takes]) => takes === 0)) state = "absent";
        },
      ),
      notifyWorkersState: (_sound, _variant, next) => {
        state = next;
      },
      notifyWorkersReady: () => {
        state = "ready";
      },
    });
    const from = (file: string) =>
      mgr.setScoreSpecs([{ source: { pad: `https://a.org/${file}` } }]);
    const note = async () => {
      // The engine asks for a sound that it does not have.
      if (state === "absent") mgr.requestBatch([["pad", 0]]);
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
      return state;
    };
    assert.equal(await note(), "failed");
    await from("typo.wav");
    assert.equal(await note(), "failed");
    await from("a.wav");
    assert.equal(await note(), "ready");
    await from("b.wav");
    // The old file plays until the new one has come.
    assert.equal(state, "ready");
    assert.equal(await note(), "ready");
    await mgr.setScoreSpecs([]);
    assert.equal(state, "absent");
    await from("b.wav");
    assert.equal(await note(), "ready");
    assert.deepEqual(files, ["typo.wav", "a.wav", "b.wav"]);

    // The list of an earlier score changes nothing when it comes late.
    const late = mgr.setScoreSpecs([{ source: "https://a.org/late.json" }]);
    await from("c.wav");
    sendList(Response.json({ pad: "old.wav" }));
    await late;
    assert.equal(await note(), "ready");
    assert.equal(files.at(-1), "c.wav");
  });

  test("a download can be as long as a local file, up to 64 MiB", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const originalFetch = globalThis.fetch;
    // The file of a low piano note has 10 MiB.
    globalThis.fetch = (async () =>
      new Response(new Uint8Array(10 * 1024 * 1024), { status: 200 })) as typeof fetch;
    const load = (frames: number) =>
      new Promise<string>((resolve) => {
        const recording = {
          length: frames,
          numberOfChannels: 2,
          sampleRate: 44_100,
          duration: frames / 44_100,
          getChannelData: () => new Float32Array(frames),
        } as unknown as AudioBuffer;
        const mgr = new SampleManager({
          ...quietBank(
            async () => recording,
            () => {},
          ),
          onStatus(_sound, _variant, state, detail = "") {
            if (state !== "loading") resolve(`${state} ${detail}`);
          },
        });
        void mgr
          .registerSpecs([{ source: { _base: "https://example.com/kit/", pad: ["pad.wav"] } }])
          .then(() => mgr.requestBatch([["pad", 0]]));
      });
    try {
      assert.equal(await load(2_300_000), "ready ");
      assert.match(await load(8_500_000), /^failed sample is 64.8 MiB decoded, over the 64 MiB/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("SampleManager preserves note-keyed manifest keys for engine pitch resolution", async () => {
    const batches: [string, number][][] = [];
    const mgr = new SampleManager({
      decode: async () => ({}) as AudioBuffer,
      installToWorklet: () => true,
      evictFromWorklet() {},
      clearWorkletSamples() {},
      notifyWorkersVariantsBatch: (entries) => batches.push(entries),
      notifyWorkersReady() {},
      notifyWorkersFontReady() {},
      notifyWorkersState() {},
      onStatus() {},
    });
    await mgr.registerSpecs([
      {
        source: {
          _base: "https://example.com/samples/",
          piano: { A0: "A0.mp3", C4: "C4.mp3", Fs4: "Fs4.mp3" },
          bd: ["bd0.wav", "bd1.wav"],
        },
        baseUrl: "https://example.com/samples/",
      },
    ]);
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], [
      ["piano\0A0,C4,Fs4", 3],
      ["bd", 2],
    ]);
    // Worker restart sync must also preserve the note-key mapping.
    batches.length = 0;
    mgr.syncWorker();
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], [
      ["piano\0A0,C4,Fs4", 3],
      ["bd", 2],
    ]);
    assert.deepEqual(mgr.variants(), [
      ["piano\0A0,C4,Fs4", 3],
      ["bd", 2],
    ]);
  });

  test("SampleManager renders a requested stretch in a worker from decoded source PCM", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })) as typeof fetch;
    try {
      const installed: number[] = [];
      let ask:
        | {
            pcm?: Float32Array;
            ch: number;
            sr: number;
            begin: number;
            end: number;
            ratio: number;
          }
        | undefined;
      let ready: ReadyStretchMeta | undefined;
      let failed = "";
      let sourceReady: (() => void) | undefined;
      const source = new Promise<void>((resolve) => {
        sourceReady = resolve;
      });
      const done = new Promise<void>((resolve) => {
        const mgr = new SampleManager({
          decode: async () =>
            ({
              length: 4800,
              numberOfChannels: 1,
              sampleRate: 48_000,
              duration: 0.1,
              getChannelData: () => new Float32Array(4800),
            }) as unknown as AudioBuffer,
          installToWorklet(id, _sr, _ch, pcm) {
            structuredClone(pcm, { transfer: [pcm.buffer] });
            installed.push(id);
            return true;
          },
          evictFromWorklet() {},
          clearWorkletSamples() {},
          notifyWorkersVariantsBatch() {},
          notifyWorkersReady() {
            sourceReady?.();
          },
          notifyWorkersFontReady() {},
          notifyWorkersState() {},
          notifyWorkersStretchReady(meta) {
            ready = meta;
            resolve();
          },
          notifyWorkersStretchState(_s, _v, _r, _b, _e, state) {
            failed = state;
            resolve();
          },
          stretchInWorker(job) {
            ask = job;
            return Promise.resolve({ pcm: new Float32Array(9600), ch: 1, sr: 48_000 });
          },
          onStatus() {},
        });
        void mgr
          .registerSpecs([
            {
              source: {
                _base: "https://example.com/kit/",
                kick: ["kick.wav"],
              },
            },
          ])
          .then(() => {
            mgr.requestBatch([["kick", 0]]);
            void source.then(() => mgr.requestBatch([["kick", 0, 2, 0, 1]]));
          });
      });
      await done;
      assert.equal(failed, "");
      // The source first, then the derived body through the same installer.
      assert.deepEqual(installed, [1, 2]);
      assert.ok(ask !== undefined);
      assert.equal(ask.pcm?.length, 4800);
      assert.equal(ask.ch, 1);
      assert.equal(ask.sr, 48_000);
      assert.equal(ask.begin, 0);
      assert.equal(ask.end, 1);
      assert.equal(ask.ratio, 2);
      assert.ok(ready !== undefined);
      assert.equal(ready.id, 2);
      assert.equal(ready.variant, 0);
      assert.equal(ready.ratio, 2);
      assert.ok(Math.abs(ready.ds - 0.2) < 1e-9, `${ready.ds}`);
      assert.equal(ready.sr, 48_000);
      assert.equal(ready.ch, 1);
      assert.equal(ready.bytes, 9600 * 4);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("SampleManager stretches local uploads and refetches them when replaced", async () => {
    const installed: number[] = [];
    const absent: string[] = [];
    const failed: string[] = [];
    const resolved: (() => void)[] = [];
    let workerCalls = 0;
    let ready: ReadyStretchMeta | undefined;
    const mgr = new SampleManager({
      decode: async () =>
        ({
          length: 4800,
          numberOfChannels: 1,
          sampleRate: 48_000,
          duration: 0.1,
          getChannelData: () => new Float32Array(4800),
        }) as unknown as AudioBuffer,
      installToWorklet(id) {
        installed.push(id);
        return true;
      },
      evictFromWorklet() {},
      clearWorkletSamples() {},
      notifyWorkersVariantsBatch() {},
      notifyWorkersReady() {},
      notifyWorkersFontReady() {},
      notifyWorkersState(_sound, _variant, state) {
        if (state === "failed") failed.push(String(state));
      },
      notifyWorkersStretchReady(meta) {
        ready = meta;
        resolved.shift()?.();
      },
      notifyWorkersStretchState(_s, _v, _r, _b, _e, state) {
        absent.push(state);
      },
      stretchInWorker() {
        workerCalls += 1;
        return Promise.resolve({
          pcm: new Float32Array(9600 * workerCalls),
          ch: 1,
          sr: 48_000,
        });
      },
      onStatus() {},
    });
    const waitForStretch = () => new Promise<void>((resolve) => resolved.push(resolve));

    await mgr.installLocalFile("myloop", 0, new Uint8Array([1, 2, 3]).buffer as ArrayBuffer);
    const first = waitForStretch();
    mgr.requestBatch([["myloop", 0, 2, 0, 1]]);
    await first;
    assert.deepEqual(failed, [], "a local upload is not looked up in the catalog");
    assert.equal(workerCalls, 1);
    assert.equal(ready?.id, 2);

    // A replacement take invalidates the body rendered from the old one.
    await mgr.installLocalFile("myloop", 0, new Uint8Array([4, 5, 6]).buffer as ArrayBuffer);
    assert.ok(absent.includes("absent"), "the old derived body is dismissed");
    const second = waitForStretch();
    mgr.requestBatch([["myloop", 0, 2, 0, 1]]);
    await second;
    assert.equal(workerCalls, 2, "the replacement is rendered again");
    assert.deepEqual(failed, []);
  });

  test("SampleManager.offline collects each distinct stretch of one decoded source", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })) as typeof fetch;
    try {
      let decodes = 0;
      const mgr = new SampleManager({
        decode: async () => {
          decodes += 1;
          return {
            length: 4800,
            numberOfChannels: 1,
            sampleRate: 48_000,
            duration: 0.1,
            getChannelData: () => new Float32Array(4800),
          } as unknown as AudioBuffer;
        },
        installToWorklet: () => true,
        evictFromWorklet() {},
        clearWorkletSamples() {},
        notifyWorkersVariantsBatch() {},
        notifyWorkersReady() {},
        notifyWorkersFontReady() {},
        notifyWorkersState() {},
        onStatus() {},
      });
      await mgr.registerSpecs([
        {
          source: {
            _base: "https://example.com/kit/",
            pad: ["pad.wav"],
          },
        },
      ]);
      const out = await mgr.offline([
        ["bd", BUNDLED_STRETCH_VARIANT, 2, 0, 1],
        ["pad", 0, 2, 0, 1],
        ["pad", 0, 0.5, 0.5, 1],
      ]);
      assert.equal(decodes, 1, "the source is decoded once");
      assert.equal(out.samples.length, 1);
      assert.deepEqual(out.stretches, [
        { sound: "bd", variant: BUNDLED_STRETCH_VARIANT, ratio: 2, begin: 0, end: 1 },
        { sound: "pad", variant: 0, ratio: 2, begin: 0, end: 1 },
        { sound: "pad", variant: 0, ratio: 0.5, begin: 0.5, end: 1 },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("SampleManager.lengthOf measures a sound of a pack, or tells why it cannot", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });
    // The name of a file is its length in frames.
    globalThis.fetch = (async (input: string | URL) => {
      const frames = parseInt(String(input).split("/").at(-1) ?? "", 10);
      return new Response(new Uint16Array([frames]), { status: frames ? 200 : 404 });
    }) as typeof fetch;
    const decode = async (bytes: ArrayBuffer) => {
      const [length] = new Uint16Array(bytes);
      return {
        length,
        numberOfChannels: 1,
        sampleRate: 48_000,
        duration: length / 48_000,
        getChannelData: () => new Float32Array(length),
      } as unknown as AudioBuffer;
    };
    const mgr = new SampleManager(quietBank(decode, () => {}));
    const source = {
      _base: "https://example.com/kit/",
      pad: ["4800.wav", "9600.wav"],
      piano: { A0: "480.wav", C2: ["960.wav", "1440.wav"], Ds2: "2400.wav" },
      gone: "gone.wav",
    };
    const lengthOf = (sound: string, n = 0) => mgr.lengthOf(sound, n, [{ source }], []);
    assert.deepEqual([await lengthOf("pad"), await lengthOf("pad", 3)], [0.1, 0.2]);
    // A sound with no note plays at MIDI note 36, which is C2.
    assert.deepEqual([await lengthOf("piano"), await lengthOf("piano", 5)], [0.02, 0.03]);
    assert.equal(await lengthOf("gone"), 'failed to load sample "gone"');
    assert.equal(await lengthOf("nothing"), 'unknown sample "nothing"');
  });

  test("all the recordings of a piano stay loaded", async () => {
    const pcm = new Float32Array(1_400_000);
    const recording = {
      length: pcm.length,
      numberOfChannels: 1,
      sampleRate: 48_000,
      duration: pcm.length / 48_000,
      getChannelData: () => pcm,
    } as unknown as AudioBuffer;
    const evicted: number[] = [];
    const mgr = new SampleManager({
      ...quietBank(
        async () => recording,
        () => {},
      ),
      evictFromWorklet: (id) => evicted.push(id),
    });
    for (let i = 0; i < 29; i += 1) {
      await mgr.installLocalFile("piano", i, new Uint8Array([1, 2, 3, 4]).buffer);
    }
    assert.deepEqual(evicted, []);
  });

  test("SampleManager.offline replays local samples repeatedly, dedupes, clears, and caps RAM", async (t) => {
    // A device with 1 GiB of memory holds 64 MiB of sounds.
    Object.defineProperty(navigator, "deviceMemory", { value: 1, configurable: true });
    t.after(() => Reflect.deleteProperty(navigator, "deviceMemory"));
    let decodeCalls = 0;
    let fakeFrames = 128;
    const mgr = new SampleManager({
      async decode(buf) {
        decodeCalls += 1;
        // Simulate decodeAudioData detaching/consuming the caller's ArrayBuffer.
        assert.ok(buf.byteLength > 0);
        structuredClone(buf, { transfer: [buf] });
        const ch0 = new Float32Array(fakeFrames).fill(0.5);
        return {
          sampleRate: 48_000,
          duration: fakeFrames / 48_000,
          length: fakeFrames,
          numberOfChannels: 1,
          getChannelData: () => ch0,
        } as unknown as AudioBuffer;
      },
      installToWorklet: () => true,
      evictFromWorklet() {},
      clearWorkletSamples() {},
      notifyWorkersVariantsBatch() {},
      notifyWorkersReady() {},
      notifyWorkersFontReady() {},
      notifyWorkersState() {},
      onStatus() {},
    });

    await mgr.installLocalFile("MyKick!", 0, new Uint8Array([1, 2, 3, 4]).buffer);
    assert.deepEqual(mgr.variants(), [["mykick", 1]]);

    // Deduplicates repeated items and succeeds on repeated offline exports without detached buffers.
    const first = await mgr.offline([
      ["mykick", 0],
      ["mykick", 0],
    ]);
    assert.equal(first.samples.length, 1);
    assert.equal(first.samples[0].sound, "mykick");
    assert.equal(first.samples[0].pcm.length, 128);
    assert.equal(first.variants.length, 0);

    const second = await mgr.offline(
      [["mykick", 0]],
      [{ source: { _base: "https://example.com/kit/", rim: "rim.wav" } }],
    );
    assert.equal(second.samples.length, 1);
    assert.ok(second.variants.some(([name]) => name === "rim"));
    assert.equal(decodeCalls, 3); // 1 live install + 2 offline exports (deduped)

    // Enforces 64 MiB offline resident budget cleanly across multiple local samples.
    fakeFrames = 3_900_000; // ~15.6 MB per sample (< 16 MiB single-sample limit)
    for (let i = 0; i < 5; i += 1) {
      await mgr.installLocalFile(`big${i}`, 0, new Uint8Array([9, 8, 7, 6]).buffer);
    }
    const capped = await mgr.offline([
      ["big0", 0],
      ["big1", 0],
      ["big2", 0],
      ["big3", 0],
      ["big4", 0],
    ]);
    assert.equal(capped.samples.length, 4); // 4 * 15.6 MB = 62.4 MB <= 64 MiB; 5th exceeds cap

    // clearAll() drops cached raw buffers so subsequent offline export returns empty.
    mgr.clearAll();
    const afterClear = await mgr.offline([["mykick", 0]]);
    assert.equal(afterClear.samples.length, 0);
  });

  test("SampleManager resamples mono Int16 GM fonts to targetSampleRate, stages zones sequentially, and refetches after clearAll", async () => {
    const origFetch = globalThis.fetch;
    const rawInt16 = new Int16Array([0, 16384, 32767, 16384, 0, -16384, -32768, -16384]);
    const b64 = Buffer.from(rawInt16.buffer).toString("base64");
    const fontJs = `var _tone={zones:[{originalPitch:6000,keyRangeLow:0,keyRangeHigh:60,sampleRate:24000,sample:'${b64}'},{originalPitch:7200,keyRangeLow:61,keyRangeHigh:127,sampleRate:24000,sample:'${b64}'}]};`;
    const gmJson = JSON.stringify({
      base: "https://example.com/sf/",
      fonts: { gm_test: ["test_font"] },
    });
    let sampleFetches = 0;
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("gm-fonts.json")) {
        return new Response(gmJson, { status: 200 });
      }
      if (url === "https://example.com/sf/test_font.js") {
        return new Response(fontJs, { status: 200 });
      }
      if (url === "https://example.com/kit/snare.wav") {
        sampleFetches += 1;
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    try {
      let activeInstalls = 0;
      let maxConcurrent = 0;
      const installed: { id: number; sr: number; len: number; chunkSize: number }[] = [];
      const readyEvents: string[] = [];
      let clearCalls = 0;
      const mgr = new SampleManager({
        targetSampleRate: 48_000,
        async decode() {
          const ch0 = new Float32Array(64).fill(0.25);
          return {
            sampleRate: 48_000,
            duration: 64 / 48_000,
            length: 64,
            numberOfChannels: 1,
            getChannelData: () => ch0,
          } as unknown as AudioBuffer;
        },
        async installToWorklet(id, sampleRate, _channels, pcm, chunkSize) {
          activeInstalls += 1;
          maxConcurrent = Math.max(maxConcurrent, activeInstalls);
          installed.push({ id, sr: sampleRate, len: pcm.length, chunkSize });
          await new Promise((r) => setTimeout(r, 5));
          activeInstalls -= 1;
          return true;
        },
        evictFromWorklet() {},
        clearWorkletSamples() {
          clearCalls += 1;
        },
        notifyWorkersVariantsBatch() {},
        notifyWorkersReady(meta) {
          readyEvents.push(`sample:${meta.sound}:${meta.variant}`);
        },
        notifyWorkersFontReady(meta) {
          readyEvents.push(`font:${meta.sound}:${meta.zones.length}`);
        },
        notifyWorkersState() {},
        onStatus() {},
      });

      await mgr.registerSpecs([{ source: { _base: "https://example.com/kit/", sd: "snare.wav" } }]);
      mgr.requestBatch([
        ["gm_test", 0],
        ["sd", 0],
      ]);
      for (let i = 0; i < 60 && readyEvents.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(readyEvents.includes("font:gm_test:2"));
      assert.ok(readyEvents.includes("sample:sd:0"));
      assert.equal(sampleFetches, 1);

      // Both 24 kHz mono Int16 zones were resampled off-thread to 48 kHz (8 -> 16 frames)
      // and installed with <= 16_384 float chunks.
      const fontZones = installed.filter((x) => x.len === 16);
      assert.equal(fontZones.length, 2);
      assert.ok(fontZones.every((x) => x.sr === 48_000 && x.chunkSize === 16_384));

      // Clear cache, then re-request the same sound without reloading: must refetch cleanly!
      mgr.clearAll();
      assert.equal(clearCalls, 1);
      readyEvents.length = 0;
      maxConcurrent = 0;
      mgr.requestBatch([["gm_test", 0]]);
      for (let i = 0; i < 60 && readyEvents.length < 1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.deepEqual(readyEvents, ["font:gm_test:2"]);
      // Zones of a single soundfont are installed strictly sequentially (no concurrent staging collision).
      assert.equal(maxConcurrent, 1);

      readyEvents.length = 0;
      mgr.requestBatch([["sd", 0]]);
      for (let i = 0; i < 60 && readyEvents.length < 1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.deepEqual(readyEvents, ["sample:sd:0"]);
      assert.equal(sampleFetches, 2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("computeLogSpectrum isolates 100Hz bass and 4kHz tones cleanly with Hann 512-pt FFT", () => {
    const sr = 48_000;
    const bassTap = new Float32Array(2048);
    const highTap = new Float32Array(2048);
    for (let i = 0; i < bassTap.length; i += 1) {
      bassTap[i] = Math.sin((2 * Math.PI * 100 * i) / sr) * 0.8;
      highTap[i] = Math.sin((2 * Math.PI * 4000 * i) / sr) * 0.8;
    }
    const bins = new Float32Array(LOG_SPEC_BINS);
    assert.equal(computeLogSpectrum(bassTap, bins, 0), true);
    let bassLowMax = 0;
    let bassHighMax = 0;
    for (let b = 0; b < 14; b += 1) bassLowMax = Math.max(bassLowMax, bins[b]);
    for (let b = 32; b < LOG_SPEC_BINS; b += 1) bassHighMax = Math.max(bassHighMax, bins[b]);
    assert.ok(bassLowMax > 0.7, `expected strong 100Hz bass bin (>0.7), got ${bassLowMax}`);
    assert.ok(bassHighMax < 0.05, `expected low HF leakage (<0.05), got ${bassHighMax}`);

    assert.equal(computeLogSpectrum(highTap, bins, 0), true);
    let hiLowMax = 0;
    let hiBandMax = 0;
    for (let b = 0; b < 14; b += 1) hiLowMax = Math.max(hiLowMax, bins[b]);
    for (let b = 34; b < 56; b += 1) hiBandMax = Math.max(hiBandMax, bins[b]);
    assert.ok(hiBandMax > 0.7, `expected strong 4kHz bin (>0.7), got ${hiBandMax}`);
    assert.ok(hiLowMax < 0.05, `expected low LF leakage (<0.05), got ${hiLowMax}`);

    // Short zero-padded fallback (256 samples) + peak-hold decay on silence
    const shortTap = highTap.subarray(0, 256);
    assert.equal(computeLogSpectrum(shortTap, bins, 0), true);
    const peakBefore = Math.max(...bins);
    assert.ok(peakBefore > 0.6, `expected short-tap peak > 0.6, got ${peakBefore}`);
    assert.equal(computeLogSpectrum(new Float32Array(512), bins, 0.9), true);
    const peakAfter = Math.max(...bins);
    assert.ok(
      Math.abs(peakAfter - peakBefore * 0.9) < 1e-4,
      `expected 0.9 peak-hold decay: before=${peakBefore} after=${peakAfter}`,
    );
  });

  test("InlineVizManager renders 64 log-FFT bass bars and compacts rolling events cleanly", () => {
    const mgr = new InlineVizManager();
    mgr.setSpectrumStyle("bars");
    const lines = [
      's("sine")._spectrum()',
      'note("c3 e3 g3")._pianoroll()',
      's("bd sd")._punchcard()',
      'note("a3 c4 e4")._pitchwheel()',
      'note("c4")._wordfall()',
    ];
    const src = lines.join("\n");
    let pos = 0;
    const types = ["_spectrum", "_pianoroll", "_punchcard", "_pitchwheel", "_wordfall"];
    mgr.setWidgets(
      types.map((wt, i) => {
        const start = pos;
        const end = pos + lines[i].length;
        pos = end + 1;
        return {
          id: `c${i}`,
          widget_type: wt,
          from: start,
          to: end,
          call_from: start,
          call_to: end,
          index: i,
          visual_slot: i,
          value: null,
          min: null,
          max: null,
          step: null,
          label: null,
          options: null,
        };
      }),
      src,
    );

    // Push 1,400 monotonic events across 5 slots, then advance past >600 expired events to trigger compaction
    const sr = 48_000;
    const batch = Array.from({ length: 1400 }, (_, i) => ({
      f: i * 500,
      d: 1800,
      g: 0.9,
      n: 48 + (i % 24),
      s: i % 2 === 0 ? "bd" : "sd",
      v: 1 << (i % 5),
      vh: 0,
    }));
    mgr.pushTraces(batch);
    const bassTap = new Float32Array(2048);
    for (let i = 0; i < bassTap.length; i += 1) {
      bassTap[i] = Math.sin((2 * Math.PI * 100 * i) / sr) * 0.8;
    }
    // Frame 500_000 -> keepFrom = 332_000 -> ~660 expired events -> triggers head compaction
    mgr.updateFrame(500_000, sr, bassTap, undefined);

    const specRects: { x: number; w: number; h: number }[] = [];
    const paintedCounts = new Map<string, number>();
    const makeMockCanvas = (id: string) => {
      const ctx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        globalAlpha: 1,
        font: "",
        textAlign: "left",
        textBaseline: "top",
        setTransform() {},
        clearRect() {},
        save() {},
        restore() {},
        beginPath() {},
        closePath() {},
        clip() {},
        moveTo() {},
        lineTo() {},
        arc() {},
        rect(x: number, _y: number, w: number, h: number) {
          if (id === "c0" && w < 50) specRects.push({ x, w, h });
        },
        fill() {
          paintedCounts.set(id, (paintedCounts.get(id) ?? 0) + 1);
        },
        stroke() {},
        fillRect() {},
        strokeRect() {},
        fillText() {
          paintedCounts.set(id, (paintedCounts.get(id) ?? 0) + 1);
        },
      };
      return {
        clientWidth: 320,
        clientHeight: 80,
        width: 320,
        height: 80,
        getContext: () => ctx,
      } as unknown as HTMLCanvasElement;
    };
    const canvases = new Map(types.map((_, i) => [`c${i}`, makeMockCanvas(`c${i}`)]));
    mgr.paintEditorOverlay({
      ctx: makeMockCanvas("overlay").getContext("2d") as CanvasRenderingContext2D,
      width: 900,
      height: 500,
      gutterW: 40,
      ox: 40,
      oy: 0,
      padX: 10,
      padY: 6,
      charW: 9,
      lineH: 22,
      lineCount: lines.length,
      lineStart: () => 0,
      lineText: (l) => lines[l] ?? "",
      lineForOffset: () => 0,
      visualCol: (_l, c) => c,
      blockCanvas: (id) => canvases.get(id) ?? null,
    });
    assert.equal(specRects.length, LOG_SPEC_BINS);
    const lowMax = Math.max(...specRects.slice(0, 14).map((r) => r.h));
    const highMax = Math.max(...specRects.slice(32).map((r) => r.h));
    assert.ok(lowMax > 55, `expected strong 100Hz inline spectrum bar (>55px), got ${lowMax}`);
    assert.ok(highMax <= 4, `expected quiet high bins for 100Hz sine (<=4px), got ${highMax}`);
    for (let i = 0; i < types.length; i += 1) {
      assert.ok((paintedCounts.get(`c${i}`) ?? 0) > 0, `expected widget c${i} to paint`);
    }
  });

  test("VisualEngine preserves highlights and all event modes across lazy head compaction", () => {
    const drawnTexts: string[] = [];
    let fills = 0;
    const ctx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      globalAlpha: 1,
      font: "",
      textAlign: "left",
      textBaseline: "top",
      setTransform() {},
      clearRect() {},
      save() {},
      restore() {},
      beginPath() {},
      closePath() {},
      rect() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      fill() {
        fills += 1;
      },
      stroke() {},
      fillRect() {},
      fillText(t: string) {
        drawnTexts.push(t);
      },
    };
    const cv = {
      clientWidth: 640,
      clientHeight: 200,
      width: 640,
      height: 200,
      getContext: () => ctx,
    } as unknown as HTMLCanvasElement;
    const origWin = globalThis.window;
    (globalThis as unknown as { window: unknown }).window = { devicePixelRatio: 1 };
    try {
      const vis = new VisualEngine(cv);
      const sr = 48_000;
      const src = 's("bd sd").note("c3 e3 g3")';
      vis.pushTraces(
        Array.from({ length: 1400 }, (_, i) => ({
          f: i * 500,
          d: 2000,
          g: 0.8,
          n: 48 + (i % 12),
          s: i % 2 === 0 ? "bd" : "sd",
          x: [3, 8],
        })),
      );
      // Advance past >600 expired events to trigger head compaction
      const now = 500_000;
      vis.setMode("pianoroll");
      vis.render(now, sr);
      vis.setMode("punchcard");
      vis.render(now, sr);
      vis.setMode("pitchwheel");
      vis.render(now, sr);
      vis.setMode("wordfall");
      vis.render(now, sr);
      vis.setMode("events");
      vis.render(now, sr);
      const hl = vis.activeHighlights(now, src);
      assert.ok(hl.length > 0, "expected active highlights after compaction");
      assert.equal(hl[0].from, 3);
      assert.equal(hl[0].to, 8);
      assert.ok(fills > 10, `expected batched fills across modes, got ${fills}`);
      assert.ok(
        drawnTexts.includes("bd") && drawnTexts.includes("sd"),
        "expected punchcard/events sound labels after compaction",
      );
    } finally {
      (globalThis as unknown as { window: unknown }).window = origWin;
    }
  });

  test("InlineSliderManager.onEdit fast-paths plain edits and rescans on adjacent or delimiter edits", () => {
    const src = 'note("c3 e3").lpf(slider(1200, 100, 8000, 10)).gain(0.8)';
    const mgr = new InlineSliderManager({
      onLiveValue() {},
      onRewriteLiteral() {},
      onRedraw() {},
    });
    mgr.setWidgets(
      [makeWidget("s0", src, "1200", "slider(1200, 100, 8000, 10)", 100, 8000, 10)],
      src,
    );
    assert.equal(mgr.getEntries().length, 1);
    const origCallFrom = mgr.getEntries()[0].callFrom;

    // 1. Plain insertion before the slider shifts offsets via fast path without dropping the slider.
    const insertAt = src.indexOf("e3");
    const afterPlain = `${src.slice(0, insertAt)}g3 ${src.slice(insertAt)}`;
    assert.equal(mgr.onEdit(insertAt, insertAt, 3, afterPlain), false);
    assert.equal(mgr.getEntries().length, 1);
    assert.equal(mgr.getEntries()[0].callFrom, origCallFrom + 3);
    assert.equal(afterPlain.slice(mgr.getEntries()[0].from, mgr.getEntries()[0].to), "1200");

    // 2. Editing the numeric literal inside the slider triggers rescan and updates value in place.
    const valFrom = mgr.getEntries()[0].from;
    const valTo = mgr.getEntries()[0].to;
    const afterValEdit = `${afterPlain.slice(0, valFrom)}2400${afterPlain.slice(valTo)}`;
    mgr.onEdit(valFrom, valTo, 4, afterValEdit);
    assert.equal(mgr.getEntries().length, 1);
    assert.equal(mgr.getEntries()[0].value, 2400);

    // 3. Typing '//' before the slider triggers rescan and drops the commented-out slider immediately.
    const afterComment = `// ${afterValEdit}`;
    assert.equal(mgr.onEdit(0, 0, 3, afterComment), true);
    assert.equal(mgr.getEntries().length, 0);

    // 4. Typing a letter directly adjacent to `slider(` invalidates the identifier and drops the slider.
    mgr.setWidgets(
      [makeWidget("s1", src, "1200", "slider(1200, 100, 8000, 10)", 100, 8000, 10)],
      src,
    );
    const adj = mgr.getEntries()[0].callFrom;
    const afterBrokenName = `${src.slice(0, adj)}x${src.slice(adj)}`;
    assert.equal(mgr.onEdit(adj, adj, 1, afterBrokenName), true);
    assert.equal(mgr.getEntries().length, 0);
  });

  test("a call that was broken and mended has its slider and its scope again", () => {
    const src = 's("saw").lpf(slider(1200, 100, 8000, 10))._scope()';
    const sliders = new InlineSliderManager({
      onLiveValue() {},
      onRewriteLiteral() {},
      onRedraw() {},
    });
    const visuals = new InlineVizManager();
    const at = src.indexOf("_scope");
    const slider = makeWidget("s0", src, "1200", "slider(1200, 100, 8000, 10)", 100, 8000, 10);
    const scope = {
      ...slider,
      id: "w0",
      widget_type: "_scope",
      call_from: at - 1,
      call_to: at + 8,
    };
    const managers = [sliders, visuals];
    for (const it of managers) it.setWidgets([slider, scope], src);
    const shown = () => [
      ...sliders.getEntries().map((e) => e.callFrom),
      ...visuals.getWidgets().map((w) => w.startOffset),
    ];
    const places = shown();
    assert.equal(places.length, 2);

    // The `d` of `slider` and the `p` of `_scope` go, and come back.
    let text = src;
    for (const from of [src.indexOf("der("), src.indexOf("pe()")]) {
      const broken = `${src.slice(0, from)}${src.slice(from + 1)}`;
      for (const it of managers) it.onEdit(from, from + 1, 0, broken);
      text = src;
      for (const it of managers) it.onEdit(from, from, 1, text);
    }
    assert.deepEqual(shown(), []);
    assert.equal(visuals.audioMask().needsTap, false);
    text = `// new\n${text}`;
    for (const it of managers) it.rebind(text);
    assert.deepEqual(
      shown(),
      places.map((place) => place + 7),
    );
    assert.equal(visuals.audioMask().needsTap, true);
  });

  test("detectStringContext handles escaped quotes, backslashes, comments, and multiline templates", () => {
    // Escaped quote inside string stays open; escaped backslash before quote closes string.
    const s1 = 'const a = "hi \\"there\\""; const b = "ok\\\\"; s("bd ';
    assert.equal(detectStringContext(s1, s1.length)?.role, "sound");
    assert.equal(detectStringContext(s1, s1.indexOf("there"))?.role, null); // inside string, non-Strudel callee
    assert.equal(detectStringContext(s1, s1.indexOf("const b")), null);

    // Unclosed single-line quote resets on newline, while backtick template stays open across newlines.
    const s2 = 'const bad = "unclosed\nbank("Roland';
    assert.equal(detectStringContext(s2, s2.length)?.role, "bank");
    const s3 = "scale(`c:major\n  dorian";
    assert.equal(detectStringContext(s3, s3.length)?.role, "scale");

    // Line & block comments ignore quotes inside them and suppress string context inside comments.
    const s4 = '// s("not_open\n/* chord("also_ignored */ chord("m7';
    assert.equal(detectStringContext(s4, 12), null);
    assert.equal(detectStringContext(s4, 30), null);
    assert.equal(detectStringContext(s4, s4.length)?.role, "chord");

    // Escaped newline inside double-quoted string keeps the string open (matching JS syntax).
    const s5 = 'color("cyan\\\nblue';
    assert.equal(detectStringContext(s5, s5.length)?.role, "color");
  });

  test("InlineVizManager.paintBlockWidgets paints directly without clipping and clear() wipes canvases", () => {
    const src = 'note("c3 e3")._pianoroll()\nnote("c2")._scope()';
    const mgr = new InlineVizManager();
    const lines = src.split("\n");
    const call0 = src.indexOf("._pianoroll()");
    const call1 = src.indexOf("._scope()");
    mgr.setWidgets(
      [
        {
          id: "w0",
          widget_type: "_pianoroll",
          from: call0,
          to: call0 + 12,
          call_from: call0,
          call_to: call0 + 12,
          index: 0,
          visual_slot: 0,
          value: null,
          min: null,
          max: null,
          step: null,
          label: null,
          options: null,
        },
        {
          id: "w1",
          widget_type: "_scope",
          from: call1,
          to: call1 + 8,
          call_from: call1,
          call_to: call1 + 8,
          index: 1,
          visual_slot: 1,
          value: null,
          min: null,
          max: null,
          step: null,
          label: null,
          options: null,
        },
      ],
      src,
    );
    mgr.pushTraces([{ f: 48_000, d: 12_000, g: 1, n: 60, v: 1 }]);
    const tap = new Float32Array(256);
    for (let i = 0; i < tap.length; i += 1) tap[i] = Math.sin((i / tap.length) * Math.PI * 4) * 0.6;
    mgr.updateFrame(48_000, 48_000, tap);

    let clips = 0;
    const clears = new Map<string, number>();
    const draws = new Map<string, number>();
    const makeCanvas = (id: string): HTMLCanvasElement => {
      const ctx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        lineJoin: "miter",
        lineCap: "butt",
        globalAlpha: 1,
        setTransform() {},
        clearRect() {
          clears.set(id, (clears.get(id) ?? 0) + 1);
        },
        save() {},
        restore() {},
        beginPath() {},
        rect() {},
        clip() {
          clips += 1;
        },
        moveTo() {},
        lineTo() {},
        fill() {
          draws.set(id, (draws.get(id) ?? 0) + 1);
        },
        stroke() {
          draws.set(id, (draws.get(id) ?? 0) + 1);
        },
      };
      return {
        clientWidth: 320,
        clientHeight: 60,
        width: 320,
        height: 60,
        getContext: () => ctx,
      } as unknown as HTMLCanvasElement;
    };
    assert.equal(lines.length, 2);
    const map = new Map<string, HTMLCanvasElement>([
      ["w0", makeCanvas("w0")],
      ["w1", makeCanvas("w1")],
    ]);

    mgr.paintBlockWidgets((id) => map.get(id) ?? null);
    assert.equal(clips, 0, "dedicated block canvases should skip redundant clip()");
    assert.equal(clears.get("w0"), 1);
    assert.equal(clears.get("w1"), 1);
    assert.ok((draws.get("w0") ?? 0) > 0, "pianoroll widget should paint");
    assert.ok((draws.get("w1") ?? 0) > 0, "scope widget should paint");

    // clear() wipes every previously painted canvas even if no longer visible in viewport.
    mgr.clear();
    assert.equal(clears.get("w0"), 2, "clear() should wipe w0 canvas");
    assert.equal(clears.get("w1"), 2, "clear() should wipe w1 canvas");
  });

  test("fscope() backdrop and _fscope() inline parse loose options, arm audio tap, and paint FFT curve", () => {
    const mgr = new InlineVizManager();
    const src = 's("sawtooth").fscope({ color: "cyan", scale: 1.5 })._fscope()';
    const c0 = src.indexOf(".fscope(");
    const c1 = src.indexOf("._fscope()");
    mgr.setWidgets(
      [
        {
          id: "fs-stage",
          widget_type: "fscope",
          from: 0,
          to: c1,
          call_from: c0,
          call_to: c1,
          index: 0,
          visual_slot: 0,
          value: null,
          min: null,
          max: null,
          step: null,
          label: null,
          options: '{ color: "#ff44aa", scale: 1.5 }' as unknown as Record<string, unknown>,
        },
        {
          id: "fs-inline",
          widget_type: "_fscope",
          from: 0,
          to: src.length,
          call_from: c1,
          call_to: src.length,
          index: 1,
          visual_slot: 1,
          value: null,
          min: null,
          max: null,
          step: null,
          label: null,
          options: null,
        },
      ],
      src,
    );
    assert.equal(mgr.hasStageWidgets(), true);
    assert.equal(mgr.getBlockWidgets().length, 1);
    const mask = mgr.audioMask();
    assert.equal(mask.needsTap, true);
    assert.equal(mask.maskLo & 0b11, 0b11);

    const tap = new Float32Array(256);
    for (let i = 0; i < tap.length; i += 1)
      tap[i] = Math.sin((i / tap.length) * Math.PI * 16) * 0.7;
    mgr.updateFrame(48_000, 48_000, tap);

    let strokes = 0;
    let fills = 0;
    let lastStrokeStyle = "";
    const mkCv = (): HTMLCanvasElement =>
      ({
        clientWidth: 320,
        clientHeight: 80,
        width: 320,
        height: 80,
        getContext: () => ({
          fillStyle: "",
          get strokeStyle() {
            return lastStrokeStyle;
          },
          set strokeStyle(v: string) {
            lastStrokeStyle = v;
          },
          lineWidth: 1,
          lineJoin: "miter",
          lineCap: "butt",
          globalAlpha: 1,
          setTransform() {},
          clearRect() {},
          save() {},
          restore() {},
          beginPath() {},
          closePath() {},
          moveTo() {},
          lineTo() {},
          fill() {
            fills += 1;
          },
          stroke() {
            strokes += 1;
          },
        }),
      }) as unknown as HTMLCanvasElement;

    mgr.paintStage(mkCv());
    assert.equal(
      lastStrokeStyle,
      "rgba(255, 68, 170, 1.00)",
      "loose JS object option color should apply to fscope()",
    );
    mgr.paintBlockWidgets((id) => (id === "fs-inline" ? mkCv() : null));
    assert.ok(strokes >= 2, "both backdrop fscope() and inline _fscope() should stroke curve");
    assert.ok(
      fills >= 2,
      "both backdrop fscope() and inline _fscope() should fill area under curve",
    );
  });

  test("VisualEngine and InlineVizManager pruneFuture drop stale prefetched events while keeping active ones", () => {
    const ve = new VisualEngine({ getContext: () => null } as unknown as HTMLCanvasElement);
    ve.pushTraces([
      { f: 1000, d: 4000, g: 1, n: 60, c: "blue" },
      { f: 20_000, d: 4000, g: 1, n: 72, c: "red" },
      { f: 20_000, d: 4000, g: 2, n: 64, c: "yellow" },
    ]);
    ve.pruneFuture(2, 10_000);
    const veEvents = (ve as unknown as { events: { f: number; g: number; n?: number }[] }).events;
    assert.deepEqual(
      veEvents.map((e) => [e.f, e.g, e.n]),
      [
        [1000, 1, 60],
        [20_000, 2, 64],
      ],
    );

    const iv = new InlineVizManager();
    iv.pushTraces([
      { f: 1000, d: 4000, g: 1, n: 60, v: 1 },
      { f: 20_000, d: 4000, g: 1, n: 72, v: 1 },
      { f: 20_000, d: 4000, g: 2, n: 64, v: 1 },
    ]);
    iv.pruneFuture(2, 10_000);
    const ivEvents = (iv as unknown as { events: { f: number; g: number; n?: number }[] }).events;
    assert.deepEqual(
      ivEvents.map((e) => [e.f, e.g, e.n]),
      [
        [1000, 1, 60],
        [20_000, 2, 64],
      ],
    );
  });

  test("InlineVizManager skips painting off-screen canvases via IntersectionObserver and resumes when visible", () => {
    const g = globalThis as unknown as { IntersectionObserver?: typeof IntersectionObserver };
    const origIo = g.IntersectionObserver;
    const ioBox: { cb?: (entries: { target: object; isIntersecting: boolean }[]) => void } = {};
    const observed = new Set<object>();
    g.IntersectionObserver = class {
      constructor(cb: (entries: { target: object; isIntersecting: boolean }[]) => void) {
        ioBox.cb = cb;
      }
      observe(el: object) {
        observed.add(el);
      }
      disconnect() {
        observed.clear();
      }
    } as unknown as typeof IntersectionObserver;
    try {
      const src = 'note("c3")._scope()';
      const mgr = new InlineVizManager();
      const call = src.indexOf("._scope()");
      mgr.setWidgets(
        [
          {
            id: "w-io",
            widget_type: "_scope",
            from: call,
            to: call + 9,
            call_from: call,
            call_to: call + 9,
            index: 0,
            visual_slot: 0,
            value: null,
            min: null,
            max: null,
            step: null,
            label: null,
            options: null,
          },
        ],
        src,
      );
      const tap = new Float32Array(256).fill(0.25);
      mgr.updateFrame(48_000, 48_000, tap);
      let paints = 0;
      const ctx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        lineJoin: "miter",
        lineCap: "butt",
        globalAlpha: 1,
        setTransform() {},
        clearRect() {
          paints += 1;
        },
        save() {},
        restore() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
      };
      const cv = {
        clientWidth: 240,
        clientHeight: 60,
        width: 0,
        height: 0,
        getContext: () => ctx,
      } as unknown as HTMLCanvasElement;

      mgr.paintBlockWidgets((id) => (id === "w-io" ? cv : null));
      assert.equal(paints, 1, "initial visible paint executes and registers observer");
      assert.equal(observed.has(cv), true);

      ioBox.cb?.([{ target: cv, isIntersecting: false }]);
      mgr.paintBlockWidgets((id) => (id === "w-io" ? cv : null));
      assert.equal(paints, 1, "off-screen canvas paint must be skipped");

      ioBox.cb?.([{ target: cv, isIntersecting: true }]);
      mgr.paintBlockWidgets((id) => (id === "w-io" ? cv : null));
      assert.equal(paints, 2, "scrolling canvas back into view resumes painting immediately");
      mgr.destroy();
    } finally {
      g.IntersectionObserver = origIo;
    }
  });

  test("VisualEngine and InlineVizManager avoid 60Hz layout reads on hidden canvases when ResizeObserver is active", () => {
    const g = globalThis as unknown as {
      ResizeObserver?: typeof ResizeObserver;
      window?: unknown;
    };
    const origRo = g.ResizeObserver;
    const origWin = g.window;
    const roCbs: ((
      entries: { target: object; contentRect: { width: number; height: number } }[],
    ) => void)[] = [];
    g.ResizeObserver = class {
      constructor(
        cb: (entries: { target: object; contentRect: { width: number; height: number } }[]) => void,
      ) {
        roCbs.push(cb);
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    g.window = { devicePixelRatio: 1 };
    try {
      let vizReads = 0;
      let vizPaints = 0;
      const vizCtx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        globalAlpha: 1,
        font: "",
        textAlign: "left",
        textBaseline: "alphabetic",
        setTransform() {},
        clearRect() {
          vizPaints += 1;
        },
        fillRect() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        fillText() {},
      };
      const vizCv = {
        get clientWidth() {
          vizReads += 1;
          return 0;
        },
        get clientHeight() {
          vizReads += 1;
          return 0;
        },
        width: 0,
        height: 0,
        getContext: () => vizCtx,
      } as unknown as HTMLCanvasElement;

      const ve = new VisualEngine(vizCv);
      ve.setMode("pianoroll");
      const readsAfterInit = vizReads;
      for (let i = 0; i < 60; i += 1) ve.render(48_000 + i * 800, 48_000);
      assert.equal(
        vizReads,
        readsAfterInit,
        "hidden VisualEngine canvas must not force synchronous layout reads at 60Hz",
      );
      assert.equal(vizPaints, 0);

      for (const cb of roCbs) cb([{ target: vizCv, contentRect: { width: 320, height: 120 } }]);
      ve.render(96_000, 48_000);
      assert.equal(
        vizPaints,
        1,
        "VisualEngine paints immediately once ResizeObserver reports size",
      );
      ve.destroy();

      let inlineReads = 0;
      let inlinePaints = 0;
      const inlineCtx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        lineJoin: "miter",
        lineCap: "butt",
        globalAlpha: 1,
        setTransform() {},
        clearRect() {
          inlinePaints += 1;
        },
        save() {},
        restore() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
      };
      const inlineCv = {
        get clientWidth() {
          inlineReads += 1;
          return 0;
        },
        get clientHeight() {
          inlineReads += 1;
          return 0;
        },
        width: 0,
        height: 0,
        getContext: () => inlineCtx,
      } as unknown as HTMLCanvasElement;

      const src = 'note("c3")._scope()';
      const mgr = new InlineVizManager();
      const call = src.indexOf("._scope()");
      mgr.setWidgets(
        [
          {
            id: "w-ro",
            widget_type: "_scope",
            from: call,
            to: call + 9,
            call_from: call,
            call_to: call + 9,
            index: 0,
            visual_slot: 0,
            value: null,
            min: null,
            max: null,
            step: null,
            label: null,
            options: null,
          },
        ],
        src,
      );
      mgr.updateFrame(48_000, 48_000, new Float32Array(256).fill(0.25));
      mgr.paintBlockWidgets((id) => (id === "w-ro" ? inlineCv : null));
      const inlineAfterFirst = inlineReads;
      for (let i = 0; i < 60; i += 1) {
        mgr.paintBlockWidgets((id) => (id === "w-ro" ? inlineCv : null));
      }
      assert.equal(
        inlineReads,
        inlineAfterFirst,
        "hidden InlineVizManager block canvas must not force synchronous layout reads at 60Hz",
      );
      assert.equal(inlinePaints, 0);
      for (const cb of roCbs) cb([{ target: inlineCv, contentRect: { width: 240, height: 60 } }]);
      mgr.paintBlockWidgets((id) => (id === "w-ro" ? inlineCv : null));
      assert.equal(inlinePaints, 1, "InlineVizManager paints once ResizeObserver reports size");
      mgr.destroy();
    } finally {
      g.ResizeObserver = origRo;
      g.window = origWin;
    }
  });

  test("MasterDockMeter skips redundant pixel-identical meter/scope repaints and decimates scope path", () => {
    const g = globalThis as unknown as {
      window?: unknown;
      document?: unknown;
      getComputedStyle?: unknown;
    };
    const origWin = g.window;
    const origDoc = g.document;
    const origGcs = g.getComputedStyle;
    g.window = { devicePixelRatio: 1 };
    g.document = { documentElement: {} };
    g.getComputedStyle = () => ({ getPropertyValue: () => "" });
    try {
      let meterRects = 0;
      let scopeClears = 0;
      let scopeLines = 0;
      const meterCtx = {
        fillStyle: "",
        globalAlpha: 1,
        setTransform() {},
        fillRect() {
          meterRects += 1;
        },
      };
      const scopeCtx = {
        strokeStyle: "",
        lineWidth: 1,
        lineJoin: "miter",
        lineCap: "butt",
        setTransform() {},
        clearRect() {
          scopeClears += 1;
        },
        beginPath() {},
        moveTo() {},
        lineTo() {
          scopeLines += 1;
        },
        stroke() {},
      };
      const mkCanvas = (w: number, h: number, ctx: object) =>
        ({
          clientWidth: w,
          clientHeight: h,
          width: 0,
          height: 0,
          getContext: () => ctx,
          addEventListener() {},
        }) as unknown as HTMLCanvasElement;
      const mkEl = () =>
        ({
          textContent: "",
          classList: { toggle() {} },
        }) as unknown as HTMLElement;

      const dock = new MasterDockMeter(
        mkCanvas(184, 14, meterCtx),
        mkCanvas(84, 28, scopeCtx),
        mkEl(),
        mkEl(),
        mkEl(),
        1.0,
        () => {},
      );
      const afterInitMeter = meterRects;
      const afterInitScope = scopeClears;

      // Silent audio tap while playing should not repaint resting scope or unchanged meter.
      const silentTap = new Float32Array(1024);
      for (let i = 0; i < 20; i += 1) {
        dock.update(0, 0, 0, -120, silentTap, true, false);
      }
      assert.equal(meterRects, afterInitMeter, "unchanged quiet meter must skip fillRects");
      assert.equal(scopeClears, afterInitScope, "silent scope tap must skip clearRects");

      // Steady active level: first frame draws, subsequent identical frames skip meter fillRects.
      const tone = new Float32Array(1024);
      for (let i = 0; i < tone.length; i += 1) tone[i] = Math.sin((i / 32) * Math.PI * 2) * 0.5;
      scopeLines = 0;
      dock.update(0.5, 0.5, 0.5, -14, tone, true, false);
      const afterFirstToneMeter = meterRects;
      assert.ok(afterFirstToneMeter > afterInitMeter, "level rise must paint meter");
      assert.ok(
        scopeLines <= 84 * 2 + 4,
        `84px scope should decimate 512-sample trace (got ${scopeLines} lineTo calls)`,
      );

      for (let i = 0; i < 10; i += 1) {
        dock.update(0.5, 0.5, 0.5, -14, tone, true, false);
      }
      assert.equal(
        meterRects,
        afterFirstToneMeter,
        "identical steady-level frames must skip redundant meter fillRects",
      );

      // Theme refresh must force repaint even with unchanged levels.
      dock.refreshTheme();
      assert.ok(meterRects > afterFirstToneMeter, "refreshTheme must invalidate meter cache");
    } finally {
      g.window = origWin;
      g.document = origDoc;
      g.getComputedStyle = origGcs;
    }
  });

  test("MasterDockMeter caches drag rect on pointerdown and resets drag state on pointercancel", () => {
    const g = globalThis as unknown as {
      window?: unknown;
      document?: unknown;
      getComputedStyle?: unknown;
    };
    const origWin = g.window;
    const origDoc = g.document;
    const origGcs = g.getComputedStyle;
    g.window = { devicePixelRatio: 1 };
    g.document = { documentElement: {} };
    g.getComputedStyle = () => ({ getPropertyValue: () => "" });
    try {
      let rectReads = 0;
      let captured = 0;
      let released = 0;
      const listeners = new Map<string, ((e: Record<string, unknown>) => void)[]>();
      const meterCv = {
        clientWidth: 184,
        clientHeight: 14,
        width: 0,
        height: 0,
        getContext: () => ({ fillStyle: "", globalAlpha: 1, setTransform() {}, fillRect() {} }),
        getBoundingClientRect() {
          rectReads += 1;
          return { left: 10, width: 184 };
        },
        setPointerCapture() {
          captured += 1;
        },
        releasePointerCapture() {
          released += 1;
        },
        addEventListener(type: string, fn: (e: Record<string, unknown>) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
      } as unknown as HTMLCanvasElement;
      const scopeCv = {
        clientWidth: 84,
        clientHeight: 28,
        width: 0,
        height: 0,
        getContext: () => null,
        addEventListener() {},
      } as unknown as HTMLCanvasElement;
      const mkEl = () =>
        ({ textContent: "", classList: { toggle() {} } }) as unknown as HTMLElement;
      const gains: number[] = [];
      new MasterDockMeter(meterCv, scopeCv, mkEl(), mkEl(), mkEl(), 1.0, (gain) =>
        gains.push(gain),
      );

      const fire = (type: string, ev: Record<string, unknown>) => {
        for (const fn of listeners.get(type) ?? []) fn(ev);
      };
      fire("pointerdown", { pointerId: 7, clientX: 102, preventDefault() {} });
      for (let i = 0; i < 20; i += 1) {
        fire("pointermove", { pointerId: 7, clientX: 60 + i * 5 });
      }
      assert.equal(rectReads, 1, "pointermove drag must reuse pointerdown rect without reflows");
      assert.equal(captured, 1);

      const countBeforeCancel = gains.length;
      fire("pointercancel", { pointerId: 7 });
      assert.equal(released, 1, "pointercancel must release pointer capture");
      fire("pointermove", { pointerId: 7, clientX: 180 });
      assert.equal(
        gains.length,
        countBeforeCancel,
        "pointermove after pointercancel must be ignored",
      );
    } finally {
      g.window = origWin;
      g.document = origDoc;
      g.getComputedStyle = origGcs;
    }
  });

  test("InlineSliderManager avoids layout reads during drag and resets on touch double-tap", () => {
    const g = globalThis as unknown as {
      window?: unknown;
      document?: unknown;
      ResizeObserver?: typeof ResizeObserver;
      getComputedStyle?: unknown;
    };
    const origWin = g.window;
    const origDoc = g.document;
    const origRo = g.ResizeObserver;
    const origGcs = g.getComputedStyle;
    g.window = { devicePixelRatio: 1 };
    g.getComputedStyle = () => ({ getPropertyValue: () => "" });
    g.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    let wrapClientReads = 0;
    const listeners = new Map<string, ((e: Record<string, unknown>) => void)[]>();
    const mkCanvas = () => ({
      className: "",
      width: 0,
      height: 0,
      getContext: () => ({
        fillStyle: "",
        globalAlpha: 1,
        setTransform() {},
        clearRect() {},
        fillRect() {},
      }),
    });
    const mkSpan = () => {
      const attrs = new Map<string, string>();
      return {
        className: "",
        dataset: {} as Record<string, string>,
        title: "",
        tabIndex: 0,
        classList: { toggle() {} },
        append() {},
        setAttribute(k: string, v: string) {
          attrs.set(k, v);
        },
        get clientWidth() {
          wrapClientReads += 1;
          return 88;
        },
        get clientHeight() {
          wrapClientReads += 1;
          return 18;
        },
        getBoundingClientRect: () => ({ left: 100, width: 88, height: 18 }),
        setPointerCapture() {},
        hasPointerCapture: () => true,
        releasePointerCapture() {},
        focus() {},
        addEventListener(type: string, fn: (e: Record<string, unknown>) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
      };
    };
    g.document = {
      documentElement: {},
      createElement(tag: string) {
        return tag === "canvas" ? mkCanvas() : mkSpan();
      },
    };
    try {
      let src = 'note("c3").lpf(slider(800, 200, 3200, 10))';
      const liveValues: number[] = [];
      const mgr = new InlineSliderManager({
        onLiveValue(_id, val) {
          liveValues.push(val);
        },
        onRewriteLiteral(from, to, formatted) {
          src = src.slice(0, from) + formatted + src.slice(to);
        },
        onRedraw() {},
      });
      mgr.setWidgets(
        [makeWidget("s0", src, "800", "slider(800, 200, 3200, 10)", 200, 3200, 10)],
        src,
      );
      mgr.getEditorWidgets();
      const readsBeforeDrag = wrapClientReads;
      const fire = (type: string, ev: Record<string, unknown>) => {
        for (const fn of listeners.get(type) ?? []) fn(ev);
      };

      // Drag 20 frames: zero synchronous clientWidth/clientHeight reads!
      fire("pointerdown", {
        pointerType: "mouse",
        button: 0,
        pointerId: 1,
        clientX: 120,
        shiftKey: false,
        altKey: false,
        preventDefault() {},
        stopPropagation() {},
      });
      for (let i = 0; i < 20; i += 1) {
        fire("pointermove", {
          pointerType: "mouse",
          pointerId: 1,
          clientX: 120 + i * 3,
          shiftKey: false,
          altKey: false,
          preventDefault() {},
          stopPropagation() {},
        });
      }
      fire("pointerup", { pointerType: "mouse", pointerId: 1 });
      assert.equal(
        wrapClientReads,
        readsBeforeDrag,
        "inline slider pointermove drag must perform 0 clientWidth/clientHeight layout reads",
      );
      assert.ok(liveValues.length > 5 && liveValues.at(-1) !== 800, "drag moved value off initial");

      // Quick touch double-tap resets slider back to initial (800) without drag.
      fire("pointerdown", {
        pointerType: "touch",
        pointerId: 2,
        clientX: 170,
        shiftKey: false,
        altKey: false,
        preventDefault() {},
        stopPropagation() {},
      });
      fire("pointerup", { pointerType: "touch", pointerId: 2 });
      fire("pointerdown", {
        pointerType: "touch",
        pointerId: 3,
        clientX: 172,
        shiftKey: false,
        altKey: false,
        preventDefault() {},
        stopPropagation() {},
      });
      assert.equal(liveValues.at(-1), 800, "touch double-tap must reset inline slider to initial");
    } finally {
      g.window = origWin;
      g.document = origDoc;
      g.ResizeObserver = origRo;
      g.getComputedStyle = origGcs;
    }
  });

  test("attachSplitter caches bounds once on pointerdown and deduplicates sub-pixel moves", () => {
    const g = globalThis as Record<string, unknown>;
    const origWin = g.window;
    const origDoc = g.document;
    const listeners = new Map<string, ((e: Record<string, unknown>) => void)[]>();
    const classes = new Set<string>();
    const docClasses = new Set<string>();
    g.window = {
      addEventListener() {},
      removeEventListener() {},
    };
    g.document = {
      documentElement: {
        classList: {
          add: (c: string) => docClasses.add(c),
          remove: (...cs: string[]) => {
            for (const c of cs) docClasses.delete(c);
          },
        },
      },
    };
    try {
      const handle = {
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
        },
        setPointerCapture() {},
        hasPointerCapture: () => true,
        releasePointerCapture() {},
        addEventListener(type: string, fn: (e: Record<string, unknown>) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        removeEventListener() {},
      };
      let dragStarts = 0;
      let axisCalls = 0;
      let minCalls = 0;
      let maxCalls = 0;
      let snapCalls = 0;
      let size = 300;
      const applied: number[] = [];
      const detach = attachSplitter(handle as unknown as HTMLElement, {
        axis: () => {
          axisCalls += 1;
          return "col";
        },
        sign: -1,
        onDragStart: () => {
          dragStarts += 1;
        },
        getSize: () => size,
        setSize: (px) => {
          size = px;
          applied.push(px);
        },
        min: () => {
          minCalls += 1;
          return 180;
        },
        max: () => {
          maxCalls += 1;
          return 600;
        },
        defaultSize: 300,
        snapCollapsePx: () => {
          snapCalls += 1;
          return 100;
        },
      });
      const fire = (type: string, ev: Record<string, unknown>) => {
        for (const fn of listeners.get(type) ?? []) fn(ev);
      };
      fire("pointerdown", {
        button: 0,
        pointerType: "mouse",
        pointerId: 1,
        clientX: 400,
        clientY: 100,
        preventDefault() {},
      });
      assert.equal(dragStarts, 1);
      assert.equal(axisCalls, 1);
      assert.equal(minCalls, 1);
      assert.equal(maxCalls, 1);
      assert.equal(snapCalls, 1);

      // Sub-pixel moves that round to the same px do not re-invoke setSize, and callbacks stay cached.
      fire("pointermove", { pointerId: 1, clientX: 399.8, clientY: 100 });
      fire("pointermove", { pointerId: 1, clientX: 399.6, clientY: 100 });
      assert.equal(applied.length, 0);
      for (let i = 1; i <= 20; i += 1) {
        fire("pointermove", { pointerId: 1, clientX: 400 - i * 2, clientY: 100 });
      }
      fire("pointerup", { pointerId: 1, type: "pointerup", pointerType: "mouse" });
      assert.equal(axisCalls, 1, "axis callback must not re-run during pointermove");
      assert.equal(minCalls, 1, "min callback must not re-run during pointermove");
      assert.equal(maxCalls, 1, "max callback must not re-run during pointermove");
      assert.equal(snapCalls, 1, "snapCollapsePx callback must not re-run during pointermove");
      assert.equal(size, 340);
      assert.equal(applied.length, 20);
      detach();
    } finally {
      g.window = origWin;
      g.document = origDoc;
    }
  });

  test("createEditorMinimap caches layout during drag with zero pointermove layout reads", () => {
    const g = globalThis as Record<string, unknown>;
    const origWin = g.window;
    const origDoc = g.document;
    const origRo = g.ResizeObserver;
    const origGcs = g.getComputedStyle;
    const noop = () => {};
    const mkCtx = () => ({
      fillStyle: "",
      globalAlpha: 1,
      setTransform: noop,
      clearRect: noop,
      beginPath: noop,
      rect: noop,
      fill: noop,
      fillRect: noop,
      drawImage: noop,
    });
    g.window = { devicePixelRatio: 1 };
    g.ResizeObserver = undefined;
    g.getComputedStyle = () => ({ color: "#e2e7ef", getPropertyValue: () => "" });
    g.document = {
      createElement: () => ({ width: 0, height: 0, getContext: () => mkCtx() }),
    };
    try {
      const listeners = new Map<string, ((e: Record<string, unknown>) => void)[]>();
      let rectReads = 0;
      let clientReads = 0;
      let scrollHReads = 0;
      let scrollTop = 0;
      const canvas = {
        width: 68,
        height: 300,
        get clientWidth() {
          clientReads += 1;
          return 68;
        },
        get clientHeight() {
          clientReads += 1;
          return 300;
        },
        getBoundingClientRect() {
          rectReads += 1;
          return { top: 20, height: 300, width: 68 };
        },
        getContext: () => mkCtx(),
        setPointerCapture: noop,
        hasPointerCapture: () => true,
        releasePointerCapture: noop,
        addEventListener(type: string, fn: (e: Record<string, unknown>) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        removeEventListener: noop,
      };
      const scroller = {
        get scrollHeight() {
          scrollHReads += 1;
          return 2400;
        },
        get clientHeight() {
          clientReads += 1;
          return 300;
        },
        get scrollTop() {
          return scrollTop;
        },
      };
      const lines = Array.from({ length: 120 }, () => ({ text: 'note("c3")', tokens: [] }));
      const ctrl = createEditorMinimap({
        canvas: canvas as unknown as HTMLCanvasElement,
        scroller: scroller as unknown as HTMLElement,
        getLines: () => lines,
        getActiveLine: () => 0,
        getErrorLine: () => -1,
        getScrollTop: () => scrollTop,
        setScrollTop: (top) => {
          scrollTop = top;
        },
      });
      const fire = (type: string, ev: Record<string, unknown>) => {
        for (const fn of listeners.get(type) ?? []) fn(ev);
      };
      fire("pointerdown", { button: 0, pointerId: 1, clientY: 40, preventDefault: noop });
      const rectBefore = rectReads;
      const clientBefore = clientReads;
      const scrollHBefore = scrollHReads;
      for (let i = 1; i <= 20; i += 1) {
        fire("pointermove", { pointerId: 1, clientY: 40 + i * 8 });
      }
      fire("pointerup", { pointerId: 1 });
      assert.equal(rectReads, rectBefore, "0 getBoundingClientRect calls during minimap drag");
      assert.equal(
        clientReads,
        clientBefore,
        "0 clientWidth/clientHeight reads during minimap drag",
      );
      assert.equal(scrollHReads, scrollHBefore, "0 scrollHeight reads during minimap drag");
      assert.ok(scrollTop > 0, "minimap drag updated scroller scrollTop");
      ctrl.destroy();
    } finally {
      g.window = origWin;
      g.document = origDoc;
      g.ResizeObserver = origRo;
      g.getComputedStyle = origGcs;
    }
  });

  test("StudioMenuBar leaves touch pointerdown uncanceled, opens on click, and clamps to visualViewport", () => {
    const g = globalThis as Record<string, unknown>;
    const origWin = g.window;
    const origDoc = g.document;
    const origSheet = g.CSSStyleSheet;
    let lastCss = "";
    class FakeSheet {
      replaceSync(css: string) {
        lastCss = css;
      }
    }
    interface FakeNode {
      tagName: string;
      type: string;
      className: string;
      textContent: string;
      disabled: boolean;
      scrollLeft: number;
      parentElement: FakeNode | null;
      dataset: Record<string, string>;
      children: FakeNode[];
      classList: {
        add(c: string): void;
        remove(c: string): void;
        toggle(c: string, f?: boolean): void;
        contains(c: string): boolean;
      };
      setAttribute(k: string, v: string): void;
      getAttribute(k: string): string | null;
      append(...items: (FakeNode | string)[]): void;
      remove(): void;
      contains(): boolean;
      focus(): void;
      getBoundingClientRect(): {
        left: number;
        top: number;
        width: number;
        height: number;
        bottom: number;
      };
      querySelectorAll(): FakeNode[];
      addEventListener(type: string, fn: (e: Record<string, unknown>) => void): void;
      fire(type: string, ev: Record<string, unknown>): void;
    }
    const mkNode = (tag: string): FakeNode => {
      const listeners = new Map<string, ((e: Record<string, unknown>) => void)[]>();
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      const children: FakeNode[] = [];
      const node: FakeNode = {
        tagName: tag.toUpperCase(),
        type: "",
        className: "",
        textContent: "",
        disabled: false,
        scrollLeft: 0,
        parentElement: null,
        dataset: {} as Record<string, string>,
        children,
        classList: {
          add: (c: string) => {
            classes.add(c);
          },
          remove: (c: string) => {
            classes.delete(c);
          },
          toggle: (c: string, f?: boolean) => {
            if (f) classes.add(c);
            else classes.delete(c);
          },
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => {
          attrs.set(k, v);
        },
        getAttribute: (k: string) => attrs.get(k) ?? null,
        append(...items: (FakeNode | string)[]) {
          for (const it of items) {
            if (typeof it !== "string") children.push(it);
          }
        },
        remove() {},
        contains: () => false,
        focus() {},
        getBoundingClientRect: () =>
          tag === "div"
            ? { left: 0, top: 28, width: 220, height: 320, bottom: 348 }
            : { left: 10, top: 0, width: 42, height: 28, bottom: 28 },
        querySelectorAll: () => [],
        addEventListener(type: string, fn: (e: Record<string, unknown>) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        fire(type: string, ev: Record<string, unknown>) {
          for (const fn of listeners.get(type) ?? []) fn(ev);
        },
      };
      return node;
    };
    const body = mkNode("body");
    const menuRow = mkNode("div");
    const nav = mkNode("nav");
    nav.parentElement = menuRow;
    g.CSSStyleSheet = FakeSheet;
    g.window = {
      innerWidth: 393,
      innerHeight: 852,
      visualViewport: { width: 393, height: 260, offsetLeft: 0, offsetTop: 0, scale: 1 },
      addEventListener() {},
    };
    g.document = {
      adoptedStyleSheets: [],
      body,
      createElement: (tag: string) => mkNode(tag),
      addEventListener() {},
    };
    try {
      const state: MenuState = {
        stopAction: "idle",
        vim: false,
        vizMode: "pianoroll",
        vizBackdrop: false,
        theme: "dark",
        sidePanel: "closed",
        bottomPanel: "closed",
        visualsOpen: false,
        pianoMode: false,
        lineNumbers: true,
        minimap: false,
        wordWrap: false,
        laneControls: false,
        inlineViz: true,
        recMode: "idle",
        zen: false,
        showMenu: true,
        showHeader: true,
        showFooter: true,
        showScope: false,
        showMetrics: false,
        masterMuted: false,
        autoEvaluate: true,
        intellisense: true,
        limiterOn: true,
        sceneRewinds: false,
        hasError: false,
      };
      const bar = new StudioMenuBar(
        nav as unknown as HTMLElement,
        () => state,
        () => {},
        () => {},
      );
      const firstBtn = nav.children[0].children[0];
      let prevented = false;
      firstBtn.fire("pointerdown", {
        pointerType: "touch",
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, false, "touch pointerdown must not prevent horizontal menu scroll");
      assert.equal(bar.isOpen(), false, "touch pointerdown must not open popup prematurely");

      firstBtn.fire("click", { preventDefault() {} });
      assert.equal(bar.isOpen(), true, "click/tap opens menu popup");
      assert.ok(
        lastCss.includes("max-height:224px"),
        `menu popup must clamp max-height to visualViewport (260 - 28 - 8 = 224px), got: ${lastCss}`,
      );
      // Residual horizontal touch-scroll jitter (<= 6px) must NOT snap the popup shut.
      menuRow.scrollLeft = 4;
      menuRow.fire("scroll", {});
      assert.equal(bar.isOpen(), true, "small <= 6px horizontal scroll jitter keeps menu open");
      // Intentional horizontal scroll (> 6px) closes the popup cleanly.
      menuRow.scrollLeft = 18;
      menuRow.fire("scroll", {});
      assert.equal(bar.isOpen(), false, "intentional > 6px horizontal scroll closes menu");

      firstBtn.fire("click", { preventDefault() {} });
      assert.equal(bar.isOpen(), true);
      firstBtn.fire("click", { preventDefault() {} });
      assert.equal(bar.isOpen(), false, "second click/tap toggles menu popup closed");

      bar.open(3); // Transport
      const popup = body.children.at(-1);
      const stop = popup?.children.find((n) => n.dataset.action === "transport:stop");
      assert.ok(stop?.disabled);
      bar.syncStop("cut");
      const label = stop.children.find((n) => n.className === "menu-label");
      assert.equal(label?.textContent, "Cut tail");
      stop.fire("click", { preventDefault() {} });
      assert.equal(bar.isOpen(), false, "a newly enabled Stop runs while the menu is open");
    } finally {
      g.window = origWin;
      g.document = origDoc;
      g.CSSStyleSheet = origSheet;
    }
  });

  test("VisualEngine and InlineVizManager decimate wide scope buffers and fast-path silent scopes", () => {
    const g = globalThis as Record<string, unknown>;
    const origWin = g.window;
    const origDoc = g.document;
    const origRo = g.ResizeObserver;
    g.window = { devicePixelRatio: 1 };
    g.document = undefined;
    g.ResizeObserver = undefined;
    try {
      let lineTos = 0;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      const noop = () => {};
      const mkCtx = () => ({
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        lineJoin: "miter",
        lineCap: "butt",
        globalAlpha: 1,
        font: "",
        textAlign: "left",
        textBaseline: "alphabetic",
        save: noop,
        restore: noop,
        setTransform: noop,
        clearRect: noop,
        fillRect: noop,
        beginPath: noop,
        moveTo(_x: number, y: number) {
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        },
        lineTo(_x: number, y: number) {
          lineTos += 1;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        },
        stroke: noop,
        fill: noop,
        rect: noop,
        closePath: noop,
        fillText: noop,
      });
      const activeTap = new Float32Array(2048);
      for (let i = 0; i < activeTap.length; i += 1) activeTap[i] = Math.sin(i * 0.08) * 0.5;
      // Inject a single-sample sharp transient spike to prove min/max decimation preserves peaks.
      activeTap[600] = 0.95;
      const silentTap = new Float32Array(2048);

      const veCanvas = {
        width: 390,
        height: 100,
        clientWidth: 390,
        clientHeight: 100,
        getContext: () => mkCtx(),
      };
      const ve = new VisualEngine(veCanvas as unknown as HTMLCanvasElement);
      ve.setMode("scope");
      ve.setScopeSamples(2048);
      lineTos = 0;
      minY = Number.POSITIVE_INFINITY;
      maxY = Number.NEGATIVE_INFINITY;
      ve.render(48_000, 48_000, activeTap);
      assert.ok(
        lineTos > 100 && lineTos <= 620,
        `expected decimated VisualEngine scope vertices <= 620, got ${lineTos}`,
      );
      assert.ok(maxY - minY > 50, "decimated VisualEngine scope must preserve full peak amplitude");

      lineTos = 0;
      ve.render(48_800, 48_000, silentTap);
      assert.ok(lineTos <= 2, `silent VisualEngine scope must draw <= 2 lineTos, got ${lineTos}`);

      const iv = new InlineVizManager();
      iv.setScopeSamples(1024);
      const src = 'note("c3")._scope()';
      iv.setWidgets(
        [
          {
            id: "w0",
            widget_type: "_scope",
            label: null,
            value: "",
            min: null,
            max: null,
            step: null,
            from: 0,
            to: 0,
            call_from: 10,
            call_to: 19,
            index: 0,
            visual_slot: null,
            options: null,
          },
        ],
        src,
      );
      const blkCanvas = {
        width: 240,
        height: 60,
        clientWidth: 240,
        clientHeight: 60,
        getContext: () => mkCtx(),
      };
      iv.updateFrame(48_000, 48_000, activeTap);
      lineTos = 0;
      minY = Number.POSITIVE_INFINITY;
      maxY = Number.NEGATIVE_INFINITY;
      iv.paintBlockWidgets(() => blkCanvas as unknown as HTMLCanvasElement);
      assert.ok(
        lineTos > 60 && lineTos <= 380,
        `expected decimated InlineVizManager scope vertices <= 380, got ${lineTos}`,
      );
      assert.ok(
        maxY - minY > 25,
        "decimated InlineVizManager scope must preserve full peak amplitude",
      );

      iv.updateFrame(48_800, 48_000, silentTap);
      lineTos = 0;
      iv.paintBlockWidgets(() => blkCanvas as unknown as HTMLCanvasElement);
      assert.equal(lineTos, 1, "silent InlineVizManager scope must emit exactly 1 lineTo");
    } finally {
      g.window = origWin;
      g.document = origDoc;
      g.ResizeObserver = origRo;
    }
  });

  test("computeLogSpectrum silent fast-path, cacheToken reuse, and packed RGBA32 row LUTs", () => {
    const silent = new Float32Array(1024);
    const active = new Float32Array(1024);
    for (let i = 0; i < active.length; i += 1) {
      active[i] = 0.6 * Math.sin((2 * Math.PI * 440 * i) / 48_000);
    }

    const outA = new Float32Array(LOG_SPEC_BINS);
    const outB = new Float32Array(LOG_SPEC_BINS);
    assert.equal(computeLogSpectrum(active, outA, 0, 1001), true);
    assert.equal(computeLogSpectrum(active, outB, 0, 1001), true);
    assert.deepEqual([...outA], [...outB], "same-frame cacheToken must return identical FFT bins");
    assert.ok(
      outA.some((v) => v > 0.3),
      "active 440 Hz tone must produce strong spectrum energy",
    );

    // Silent tap decays held bins cleanly and zeroes non-held bins
    const held = new Float32Array(outA);
    assert.equal(computeLogSpectrum(silent, held, 0.5, 1002), true);
    for (let b = 0; b < LOG_SPEC_BINS; b += 1) {
      assert.ok(held[b] <= outA[b] * 0.5 + 1e-6);
    }
    assert.equal(computeLogSpectrum(silent, outB, 0, 1002), true);
    assert.ok(
      outB.every((v) => v === 0),
      "non-held silent FFT must zero all output bins",
    );

    // Endian-safe RGBA32 packing matches byte layout of ImageData
    const u32 = new Uint32Array([packRgba32(12, 34, 56, 200)]);
    const bytes = new Uint8Array(u32.buffer);
    assert.deepEqual([...bytes], [12, 34, 56, 200]);

    const bounds = buildSpecRowBounds(128);
    assert.equal(bounds.length, LOG_SPEC_BINS * 2);
    assert.equal(bounds[1], 128);
    assert.equal(bounds[(LOG_SPEC_BINS - 1) * 2], 0);
  });

  test("VisualEngine drawVectorscope skips silent strokes, decimates dense paths, and separates graticule rings", () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const origWin = g.window;
    const origDoc = g.document;
    const origRo = g.ResizeObserver;
    g.window = { devicePixelRatio: 2 };
    g.document = undefined;
    g.ResizeObserver = undefined;
    try {
      let lineTos = 0;
      let strokes = 0;
      let moveToBeforeSecondArc = false;
      let arcCount = 0;
      let lastOp = "";
      const ctx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        globalAlpha: 1,
        font: "",
        textAlign: "left",
        textBaseline: "alphabetic",
        setTransform() {},
        clearRect() {},
        beginPath() {
          lastOp = "begin";
        },
        arc() {
          arcCount += 1;
          if (arcCount === 2 && lastOp === "moveTo") moveToBeforeSecondArc = true;
          lastOp = "arc";
        },
        moveTo() {
          lastOp = "moveTo";
        },
        lineTo() {
          lineTos += 1;
          lastOp = "lineTo";
        },
        stroke() {
          strokes += 1;
          lastOp = "stroke";
        },
        fillRect() {},
        fillText() {},
      };
      const canvas = {
        width: 640,
        height: 192,
        clientWidth: 320,
        clientHeight: 96,
        getContext: () => ctx,
      };
      const ve = new VisualEngine(canvas as unknown as HTMLCanvasElement);
      ve.setMode("vectorscope");

      const silent = new Float32Array(2048);
      ve.render(48_000, 48_000, silent, silent, silent);
      assert.equal(moveToBeforeSecondArc, true, "graticule inner ring must moveTo before arc");
      assert.equal(strokes, 1, "silent vectorscope must only stroke graticule (0 trace strokes)");
      assert.equal(lineTos, 4, "silent vectorscope must only emit the 4 graticule axis lines");

      const tapL = new Float32Array(2048);
      const tapR = new Float32Array(2048);
      for (let i = 0; i < 2048; i += 1) {
        const t = i / 48_000;
        tapL[i] = 0.5 * Math.sin(2 * Math.PI * 110 * t);
        tapR[i] = 0.5 * Math.cos(2 * Math.PI * 110 * t);
      }
      lineTos = 0;
      strokes = 0;
      ve.render(48_800, 48_000, tapL, tapL, tapR);
      assert.equal(strokes, 3, "active vectorscope strokes graticule + glow + core");
      assert.ok(
        lineTos > 30 && lineTos < 900,
        `expected spatially decimated vectorscope vertices < 900 (was 2051), got ${lineTos}`,
      );
    } finally {
      g.window = origWin;
      g.document = origDoc;
      g.ResizeObserver = origRo;
    }
  });

  test("HydraEngine caps large Retina pixel budget and parseHydraFromScore strips comments linearly", () => {
    const parsed = parseHydraFromScore(
      '// osc(99).out()\n/* noise(50).out() */\n"osc(77).out()"\nosc(20, 0.2, 1.1).kaleid(8).color(0.4, 0.8, 1.2).out()',
    );
    assert.equal(parsed.hasHydra, true);
    assert.equal(parsed.state.oscFreq, 20);
    assert.equal(parsed.state.kaleid, 8);
    assert.equal(parsed.state.colorG, 0.8);

    const commentedOnly = parseHydraFromScore('// osc(20).out()\n/* shape(4).out() */\nnote("c3")');
    assert.equal(commentedOnly.hasHydra, false);

    const g = globalThis as unknown as Record<string, unknown>;
    const origWin = g.window;
    const origRo = g.ResizeObserver;
    g.window = { devicePixelRatio: 2 };
    g.ResizeObserver = undefined;
    try {
      const ctx2d = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        setTransform() {},
        createRadialGradient: () => ({ addColorStop() {} }),
        fillRect() {},
        beginPath() {},
        arc() {},
        stroke() {},
      };
      const canvas = {
        width: 0,
        height: 0,
        clientWidth: 1440,
        clientHeight: 900,
        addEventListener() {},
        removeEventListener() {},
        getContext(type: string) {
          return type === "2d" ? ctx2d : null;
        },
      };
      const hydra = new HydraEngine(canvas as unknown as HTMLCanvasElement);
      hydra.render(new Float32Array(256));
      assert.ok(
        canvas.width * canvas.height <= 525_000,
        `large backdrop Hydra buffer must be capped near 520k px (got ${canvas.width}x${canvas.height} = ${canvas.width * canvas.height})`,
      );
      for (const [asked, width, height] of [
        ["setResolution(320, 180)", 320, 180],
        ["setResolution(64 * 10, 1)", 640, 64],
        ["setResolution(1e4, 1e4)", 2048, 2048],
        ["// setResolution(320, 180)", 912, 570],
      ] as const) {
        hydra.syncScore(`${asked}\nosc(8).out()`);
        hydra.render();
        assert.deepEqual([canvas.width, canvas.height], [width, height], asked);
      }
      hydra.destroy();
    } finally {
      g.window = origWin;
      g.ResizeObserver = origRo;
    }
  });

  test("parseSlidersFromText SIMD scanner skips comments/escapes/$slider and applyValue avoids duplicate redraw on rewrite", () => {
    const src = [
      "// slider(0.5, 0, 1)",
      "/* slider(0.2, 0, 1) */",
      'const a = "slider(0.3, 0, 1) \\"quoted\\""',
      'const b = "escaped\\\\"',
      "$slider(0.4, 0, 1)",
      's("bd").lpf(slider(440, 100, 2000, 1)).gain(slider(0.5, 0, 1, 0.05))',
      "`multiline\nslider(0.6, 0, 1)`",
    ].join("\n");
    const parsed = parseSlidersFromText(src);
    assert.deepEqual(
      parsed.map((p) => [p.value, p.min, p.max, p.step, p.frequency, src.slice(p.from, p.to)]),
      [
        [440, 100, 2000, 1, true, "440"],
        [0.5, 0, 1, 0.05, false, "0.5"],
      ],
    );

    let rewrites = 0;
    let redraws = 0;
    const score = 's("bd").lpf(slider(440, 100, 2000, 1))';
    const mgr = new InlineSliderManager({
      onLiveValue() {},
      onRewriteLiteral() {
        rewrites += 1;
      },
      onRedraw() {
        redraws += 1;
      },
    });
    mgr.setWidgets(
      [makeWidget("s0", score, "440", "slider(440, 100, 2000, 1)", 100, 2000, 1)],
      score,
    );
    // rewriteSource=true already triggers editor.replaceSlice() -> syncDOM() -> drawOverlay(),
    // so applyValue must NOT invoke redundant onRedraw().
    assert.equal(mgr.setById("s0", 880, true), true);
    assert.equal(rewrites, 1);
    assert.equal(redraws, 0);
    // rewriteSource=false still invokes onRedraw().
    assert.equal(mgr.setById("s0", 1200, false), true);
    assert.equal(rewrites, 1);
    assert.equal(redraws, 1);
  });
});
