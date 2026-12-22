import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { computeSmartInsertion } from "../../src/app/insert.ts";

function apply(doc: string, res: { from: number; to: number; text: string }) {
  return doc.slice(0, res.from) + res.text + doc.slice(res.to);
}

describe("computeSmartInsertion", () => {
  test("inserts sound context-smartly inside s(), after a chain, or on a blank line", () => {
    const inS = 's("bd hh")';
    const at = inS.indexOf("hh");
    const r1 = computeSmartInsertion(inS, at, { kind: "sound", name: "sd", variant: 2 });
    assert.equal(apply(inS, r1), 's("bd sd:2 hh")');

    const chain = 'note("c3 e3")';
    const r2 = computeSmartInsertion(chain, chain.length, {
      kind: "sound",
      name: "sawtooth",
      pitched: true,
    });
    assert.equal(apply(chain, r2), 'note("c3 e3").s("sawtooth")');

    const blank = "";
    const first = computeSmartInsertion(blank, 0, { kind: "sound", name: "agogo", variant: 0 });
    assert.equal(first.text, 's("agogo:0")');
    const r3 = computeSmartInsertion(blank, 0, { kind: "sound", name: "bd", variant: 3 });
    assert.equal(r3.text, 's("bd:3")');

    const r4 = computeSmartInsertion(blank, 0, {
      kind: "sound",
      name: "gm_piano",
      pitched: true,
    });
    assert.equal(r4.text, 'note("c3 e3 g3 c4").s("gm_piano")');
  });

  test("inserts scales cleanly inside .scale(), chained after n(), or standalone", () => {
    const inScale = 'n("0 2 4").scale("C:major")';
    const inside = inScale.indexOf("major");
    const r1 = computeSmartInsertion(inScale, inside, {
      kind: "scale",
      root: "E",
      name: "phrygian",
    });
    assert.equal(apply(inScale, r1), 'n("0 2 4").scale("E:phrygian")');

    const chain = 'n("0 1 2 3")';
    const r2 = computeSmartInsertion(chain, chain.length, {
      kind: "scale",
      root: "D",
      name: "dorian",
    });
    assert.equal(apply(chain, r2), 'n("0 1 2 3").scale("D:dorian")');

    const r3 = computeSmartInsertion("", 0, { kind: "scale", root: "C", name: "minor" });
    assert.equal(r3.text, 'n("0 1 2 3 4 5 6 7").scale("C:minor").s("piano")');

    // Multi-word scales MUST replace spaces with colons so mini-notation does not split them.
    const r4 = computeSmartInsertion("", 0, {
      kind: "scale",
      root: "C",
      name: "neapolitan major pentatonic",
    });
    assert.equal(r4.text, 'n("0 1 2 3 4 5 6 7").scale("C:neapolitan:major:pentatonic").s("piano")');
    const r5 = computeSmartInsertion(inScale, inside, {
      kind: "scale",
      root: "F#",
      name: "harmonic minor",
    });
    assert.equal(apply(inScale, r5), 'n("0 2 4").scale("F#:harmonic:minor")');

    // Apostrophe scales (Messiaen's modes) use single-quoted JS strings to avoid mini-notation parse errors.
    const r6 = computeSmartInsertion(inScale, inside, {
      kind: "scale",
      root: "C",
      name: "messiaen's mode #5",
    });
    assert.equal(apply(inScale, r6), `n("0 2 4").scale('C:messiaen\\'s:mode:#5')`);
  });

  test("inserts chords inside chord() or as full voicing line", () => {
    const inChord = 'chord("<Dm7 G7>")';
    const at = inChord.indexOf(">");
    const r1 = computeSmartInsertion(inChord, at, { kind: "chord", root: "C", name: "M7" });
    assert.equal(apply(inChord, r1), 'chord("<Dm7 G7 CM7>")');

    const r2 = computeSmartInsertion("", 0, { kind: "chord", root: "F#", name: "m7" });
    assert.equal(r2.text, 'chord("<F#m7>").voicing().s("piano")');

    const spelled = (name: string) =>
      computeSmartInsertion("", 0, { kind: "chord", root: "C", name }).text;
    assert.equal(spelled("+"), 'chord("<Caug>").voicing().s("piano")');
    assert.equal(spelled("mM7"), 'chord("<Cm^7>").voicing().s("piano")');
  });
});
