// Measures brotli-11 size of every file in dist, groups first-load assets vs
// lazy on-demand assets, and checks first-load groups against size-budget.json.
//
//     node scripts/size.ts

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";

const root = join(import.meta.dirname, "..");
const dist = join(root, "dist");

const GROUPS: Record<string, string[]> = {
  "app script": ["app/main.js"],
  editor: ["app/editor.js"],
  "engine scripts": ["engine/frame.js", "engine/worker.js", "engine/worklet.js"],
  "dsp.wasm": ["engine/dsp.wasm"],
  "engine.wasm": ["engine/engine.wasm"],
  "transpiler.wasm": ["engine/transpiler.wasm"],
};
const LAZY = new Set([
  "app/embed.html",
  "app/embed.css",
  "app/embed.js",
  "app/embed-app.js",
  "app/embed-widgets.js",
  "app/hydra.js",
  "app/vim-host.js",
  "app/studio-tools.js",
  "app/workstation.js",
  "app/tools.css",
  "app/examples.json",
  "app/reference.json",
  "app/theory.json",
  "app/manifest.webmanifest",
  "app/sw.js",
  "app/icon-192.png",
  "app/icon-512.png",
  "engine/sw.js",
  "engine/scales.json.gz",
  "engine/export.js",
  "engine/export-worker.js",
  "engine/languages.js",
  "engine/gm-fonts.json",
  "engine/sample-banks.json",
  "engine/on-demand.js",
  "engine/midi.wasm",
  "engine/format.wasm",
  "engine/samples.js",
  "engine/stretch-worker.js",
  "engine/stretch.wasm",
  "engine/sc-worker.js",
  "engine/sc.wasm",
]);
const OTHER = "other";

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

// The build id is a hash of the build, so its bytes compress differently on
// each build. A fixed stand-in of the same length keeps the measure of a file
// the same for the same content.
const buildId = readFileSync(join(dist, "app/index.html"), "utf8").match(/data-v="(\w+)"/)?.[1];
const BUILD_ID_STAND_IN = "0123456789ab";

function brotli(path: string): number {
  const raw = readFileSync(path);
  const data =
    buildId !== undefined && raw.includes(buildId)
      ? Buffer.from(raw.toString("utf8").replaceAll(buildId, BUILD_ID_STAND_IN))
      : raw;
  const params = {
    [constants.BROTLI_PARAM_QUALITY]: 11,
    [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
  };
  return brotliCompressSync(data, { params }).length;
}

function groupOf(name: string): string {
  if (LAZY.has(name) || (name.startsWith("app/hydra-") && name.endsWith(".js"))) return "lazy";
  if (name.startsWith("app/chunk-") && name.endsWith(".js")) return "app script";
  if (name.startsWith("engine/chunk-") && name.endsWith(".js")) return "engine scripts";
  return Object.keys(GROUPS).find((group) => GROUPS[group].includes(name)) ?? OTHER;
}

const budget: Record<string, number> = JSON.parse(
  readFileSync(join(root, "size-budget.json"), "utf8"),
);
const sizes: Record<string, number> = {};
for (const path of files(dist).sort()) {
  const name = relative(dist, path).split(sep).join("/");
  const group = groupOf(name);
  sizes[group] = (sizes[group] ?? 0) + brotli(path);
}

let failed = false;
let firstLoad = 0;
let firstLoadBudget = 0;
console.log("group".padEnd(16), "brotli".padStart(10), "budget".padStart(10));
for (const group of [...Object.keys(GROUPS), OTHER]) {
  const size = sizes[group] ?? 0;
  const limit = budget[group];
  const over = limit === undefined || size > limit;
  failed ||= over;
  firstLoad += size;
  firstLoadBudget += limit ?? 0;
  const note = limit === undefined ? "no budget" : over ? "over budget" : "";
  console.log(group.padEnd(16), String(size).padStart(10), String(limit ?? "-").padStart(10), note);
}
console.log(
  "first load".padEnd(16),
  String(firstLoad).padStart(10),
  String(firstLoadBudget).padStart(10),
);
if ((sizes.lazy ?? 0) > 0) {
  console.log("lazy (on-demand)".padEnd(16), String(sizes.lazy).padStart(10), "-".padStart(10));
}
if (failed) {
  console.error("a group is over its size budget");
  process.exitCode = 1;
}
