import assert from "node:assert/strict";
import test from "node:test";
import { ingestFilesIntoStudio } from "../../src/app/ingest.ts";
import { declaredLanguage } from "../../src/app/metadata.ts";
import { writeSession } from "../../src/app/session-file.ts";
import { parseImportedTape } from "../../src/app/session-tape.ts";
import { sanitizeStoredSet, wrapScoreLanguage } from "../../src/app/share.ts";
import { runLintForEditor } from "../../src/app/studio-tools.ts";

const text = "{ SinOsc.ar(220) * 0.1 }.play;";

test("a .scd file opens in its own language with plain source", async () => {
  const seen: unknown[] = [];
  await ingestFilesIntoStudio([new File([`${text}\r\n`], "tone.SCD")], {
    sanitizeSet: sanitizeStoredSet,
    onCreateScene: (...scene) => seen.push(scene),
    askFrame: () => assert.fail(),
    onLoadSet: () => assert.fail(),
    onSoundsUpdated: assert.fail,
    onLog: assert.fail,
    onToast() {},
  });
  assert.deepEqual(seen, [["tone", `${text}\n`, "scd"]]);
  assert.equal(declaredLanguage(`// @lang scd\n${text}`), "scd");
});

test("a SuperCollider scene shows engine errors without sending the score to another parser", () => {
  const seen: string[] = [];
  runLintForEditor(
    () => text,
    () => "scd",
    null,
    "unknown UGen",
    null,
    {} as HTMLElement,
    () => assert.fail(),
    (diags) => seen.push(...diags.map((diag) => diag.message)),
  );
  assert.deepEqual(seen, ["unknown UGen"]);
});

test("a session keeps the .scd language and sets an initial tempo outside the SC source", () => {
  const cue = { kind: "eval", tMs: 0, scene: "scene", text, lang: "scd", rewind: true } as const;
  const file = writeSession({ id: 1, name: "set", createdAt: 0, durationMs: 1000, cues: [cue] });
  assert.deepEqual(parseImportedTape(file).cues, [cue]);
  const withTempo = file.replace('{"version"', '{"baseline_cps":0.7,"version"');
  const [first] = parseImportedTape(withTempo).cues;
  assert.ok(first.kind === "eval");
  assert.equal(
    wrapScoreLanguage(first.text, first.lang),
    `setcps(0.7)\n${wrapScoreLanguage(text, "scd")}`,
  );
});
