import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sampleBanks } from "../../../scripts/sample-banks.ts";

test("the build asks a busy server for a sample list again", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sample-banks-"));
  t.after(() => rmSync(root, { recursive: true }));
  for (const folder of ["core", "runtime/assets", "voice/src"]) {
    mkdirSync(join(root, folder), { recursive: true });
  }
  const list = JSON.stringify({ bd: ["bd.wav"] });
  const sha256 = createHash("sha256").update(list).digest("hex");
  const sources = [{ base: null, url: "https://samples.test/list.json", sha256 }];
  writeFileSync(
    join(root, "runtime/assets/sample-banks.json"),
    JSON.stringify({ sources, inline: {} }),
  );
  writeFileSync(
    join(root, "voice/src/lib.rs"),
    'pub const NATIVE_SYNTH_SOUNDS: &[&str] = &["sine"];',
  );

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let asked = 0;
  t.mock.method(globalThis, "fetch", async () => {
    asked += 1;
    return asked < 3 ? new Response("", { status: 429 }) : new Response(list);
  });
  let banks: Awaited<ReturnType<typeof sampleBanks>> | undefined;
  const task = sampleBanks(join(root, "core"), join(root, "cache")).then((answer) => {
    banks = answer;
  });
  for (let turn = 0; turn < 50 && banks === undefined; turn += 1) {
    await new Promise(setImmediate);
    t.mock.timers.tick(10_000);
  }
  await task;
  assert.deepEqual(banks?.sources[0].manifest, { bd: ["bd.wav"] });
  assert.equal(asked, 3);
});
