import assert from "node:assert/strict";
import { test } from "node:test";
import { Readiness } from "../../src/app/readiness.ts";
import type { SampleStatusEvent } from "../../src/protocol.ts";

test("the chip tells of problems, failed sounds and sounds on their way", () => {
  const chip = {
    className: "",
    title: "",
    text: "",
    addEventListener() {},
    replaceChildren(sign: string, label: { textContent: string }) {
      chip.text = sign + label.textContent;
    },
  };
  globalThis.document = {
    getElementById: () => chip,
    createElement: () => ({ textContent: "" }),
  } as unknown as Document;
  const set = { text: 's("bd kick").bank("tr909")', problems: 0, evaluations: 1, waits: false };
  const readiness = new Readiness({
    getProblems: () => set.problems,
    getText: () => set.text,
    evaluations: () => set.evaluations,
    waits: () => set.waits,
    onOpen() {},
  });
  const sound = (sound: string, state: SampleStatusEvent["state"]) =>
    readiness.onSampleStatus({ type: "sampleStatus", sound, variant: 0, state });
  const says = (text: string) => {
    readiness.refresh();
    assert.equal(chip.text, text);
  };

  says("✓ ready");
  set.waits = true;
  says("◐ loading");
  sound("tr909_bd", "loading");
  sound("tr909_kick", "loading");
  says("◐ loading 0/2");
  sound("tr909_bd", "ready");
  says("◐ loading 1/2");
  set.waits = false;
  sound("tr909_kick", "failed");
  says("⚠ 1 sound failed");
  assert.match(chip.title, /tr909_kick/);
  set.problems = 2;
  says("✗ 2 problems");
  set.problems = 0;

  // The engine tells of a failure one time, and the next evaluations keep it in view.
  set.evaluations = 2;
  says("⚠ 1 sound failed");
  set.text = 's("bd").bank("tr909")';
  says("✓ ready");
  set.text = 's("tr909_kick")';
  says("⚠ 1 sound failed");
  sound("tr909_kick", "loading");
  says("◐ loading 0/1");
  sound("tr909_kick", "ready");
  says("✓ ready");
});
