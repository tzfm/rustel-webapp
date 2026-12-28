// Builds the webapp's wasm modules, app and engine bundles, static assets,
// lazy scale table (`scales.json.gz`), curated examples, and the `reference.json` of
// `reference.ts` (all lazy-loaded, 0 first-load bytes).
//
//     node scripts/build.ts

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { build, transform } from "esbuild";

import { writtenChord } from "../web/src/app/insert.ts";
import { checkArguments } from "./arguments.ts";
import { buildReferenceJson, readNativeTables } from "./reference.ts";
import { sampleBanks } from "./sample-banks.ts";

export const root = join(import.meta.dirname, "..");
export const DEFAULT_APP_ORIGIN = "http://127.0.0.1:8080";
export const DEFAULT_ENGINE_ORIGIN = "http://localhost:8081";

const release = join(root, "target/wasm32-unknown-unknown/release");

export interface Options {
  outDir: string;
  appOrigin: string;
  engineOrigin: string;
}

export function buildWasm(): void {
  execFileSync(join(root, "scripts/wasm-build"), ["all"], { stdio: "inherit" });
}

interface TheoryScale {
  name: string;
  aliases?: string[];
  semis: number[];
}

interface TheoryChord {
  symbol: string;
  semis: number[];
}

const INTERVAL_BASE: Record<number, number> = {
  1: 0,
  2: 2,
  3: 4,
  4: 5,
  5: 7,
  6: 9,
  7: 11,
};

function intervalToSemitone(token: string): number | null {
  const m = /^(\d+)([PMAmd])$/.exec(token.trim());
  if (!m) return null;
  const deg = Number(m[1]);
  const qual = m[2];
  const baseDeg = ((deg - 1) % 7) + 1;
  const octaves = Math.floor((deg - 1) / 7);
  const base = INTERVAL_BASE[baseDeg];
  if (base === undefined) return null;
  const isPerfect = baseDeg === 1 || baseDeg === 4 || baseDeg === 5;
  let offset = 0;
  if (qual === "P" || qual === "M") offset = 0;
  else if (qual === "m") offset = -1;
  else if (qual === "A") offset = 1;
  else if (qual === "d") offset = isPerfect ? -1 : -2;
  return ((((base + offset) % 12) + 12) % 12) + octaves * 12;
}

/** Extracts Rustel's pinned scale & chord voicing tables into lazy `theory.json`. */
function buildTheoryJson(coreDir: string): {
  scales: TheoryScale[];
  chords: TheoryChord[];
  spellings: string[];
} {
  const scales: TheoryScale[] = [];
  const scalesFile = join(coreDir, "src/tonaljs_scales.rs");
  if (existsSync(scalesFile)) {
    const src = readFileSync(scalesFile, "utf8");
    const rowRe = /\(\s*"([^"]+)"\s*,\s*&\[([^\]]*)\]\s*,\s*&\[([^\]]*)\]\s*\)/g;
    for (const m of src.matchAll(rowRe)) {
      const name = m[1];
      const aliases = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
      const semis = [...m[3].matchAll(/"([^"]+)"/g)]
        .map((x) => intervalToSemitone(x[1]))
        .filter((n): n is number => n !== null);
      if (semis.length === 0) continue;
      const item: TheoryScale = { name, semis };
      if (aliases.length > 0) item.aliases = aliases;
      scales.push(item);
    }
  }

  const chords: TheoryChord[] = [];
  const seenChords = new Set<string>();
  const spellings = new Set<string>();
  const voicingsFile = join(coreDir, "assets/voicing-dicts.json");
  if (existsSync(voicingsFile)) {
    const parsed = JSON.parse(readFileSync(voicingsFile, "utf8")) as {
      default: string;
      dicts: Record<string, Record<string, number[][]>>;
    };
    const { dicts } = parsed;
    const priority = [
      "M",
      "m",
      "7",
      "M7",
      "m7",
      "sus",
      "dim",
      "o",
      "aug",
      "5",
      "6",
      "m6",
      "9",
      "M9",
      "m9",
      "add9",
      "madd9",
      "m7b5",
      "o7",
      "11",
      "m11",
      "13",
      "7sus",
      "7alt",
    ];
    // The default voicings play the chord that the list writes, so its notes come from there.
    const played = dicts[parsed.default];
    const pool = new Map<string, number[]>();
    for (const d of Object.values(dicts)) {
      for (const sym of Object.keys(d)) {
        if (!sym || sym.startsWith("^") || sym.startsWith("-") || sym === "h" || sym === "h7") {
          continue;
        }
        const first = played[writtenChord(sym)]?.[0];
        if (first) pool.set(sym, first);
      }
    }
    const pushChord = (sym: string) => {
      const semis = pool.get(sym);
      if (!semis || seenChords.has(sym)) return;
      seenChords.add(sym);
      chords.push({ symbol: sym, semis });
    };
    for (const p of priority) pushChord(p);
    for (const sym of [...pool.keys()].sort((a, b) => a.localeCompare(b))) pushChord(sym);
    // Every other symbol a dictionary knows, as `-7` or `^7`. The editor
    // accepts it in a chord but does not list it.
    for (const d of Object.values(dicts)) {
      for (const sym of Object.keys(d)) if (sym && !seenChords.has(sym)) spellings.add(sym);
    }
  }
  return { scales, chords, spellings: [...spellings].sort() };
}

function locateRustelCoreDir(): string | null {
  try {
    const metadata = JSON.parse(
      execFileSync("cargo", ["metadata", "--format-version", "1"], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 2 ** 28,
      }),
    ) as { packages: { name: string; manifest_path: string }[] };
    const pkg = metadata.packages.find((p) => p.name === "rustel-core");
    return pkg ? dirname(pkg.manifest_path) : null;
  } catch {
    return null;
  }
}

const BUILD_HASH_EXTS = [".wasm", ".js", ".css", ".json"];

function walkHashedFiles(dir: string, rootDir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkHashedFiles(full, rootDir, out);
    } else if (BUILD_HASH_EXTS.some((ext) => entry.name.endsWith(ext))) {
      out.push(relative(rootDir, full).split(sep).join("/"));
    }
  }
}

const isEmbedFile = (name: string): boolean => /^embed[.-]/.test(name);

/** Adds the build to each URL of `names` in the scripts of `dir`, so an open page gets no file of a later build. */
function stampUrls(dir: string, names: string[], buildId: string): void {
  const files = names.map((name) => name.replaceAll(".", "\\.")).join("|");
  const url = new RegExp(`(["'\`])((?:\\./)?(?:${files}))(["'\`?])`, "g");
  for (const name of names.filter((name) => name.endsWith(".js"))) {
    const path = join(dir, name);
    const code = readFileSync(path, "utf8");
    // An open template goes on with its own query.
    const stamped = code
      .replaceAll("__BUILD_ID__", buildId)
      .replace(
        url,
        (_match, open: string, file: string, end: string) =>
          `${open}${file}?v=${buildId}${end === "?" ? "&" : end}`,
      );
    writeFileSync(path, stamped);
  }
}

export async function bundle(options: Options): Promise<void> {
  const app = join(options.outDir, "app");
  const engine = join(options.outDir, "engine");
  rmSync(options.outDir, { recursive: true, force: true });
  mkdirSync(app, { recursive: true });
  mkdirSync(engine, { recursive: true });

  const common = {
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    legalComments: "none",
    define: {
      __APP_ORIGIN__: JSON.stringify(options.appOrigin),
      __ENGINE_ORIGIN__: JSON.stringify(options.engineOrigin),
    },
    logLevel: "warning",
  } as const;

  await build({
    ...common,
    entryPoints: ["main", "editor", "vim-host", "studio-tools", "workstation"].map((name) =>
      join(root, `web/src/app/${name}.ts`),
    ),
    splitting: true,
    outdir: app,
  });
  // Lean embeddable player bundles (0 first-load bytes on `/`; shares cached `editor.js`).
  await build({
    ...common,
    entryPoints: [join(root, "web/src/app/embed-app.ts")],
    outfile: join(app, "embed-app.js"),
    plugins: [
      {
        name: "embed-externals",
        setup(b) {
          b.onResolve({ filter: /^\.\/(editor|embed-widgets)\.ts$/ }, (args) => ({
            path: args.path.replace(/\.ts$/, ".js"),
            external: true,
          }));
        },
      },
    ],
  });
  await build({
    ...common,
    entryPoints: [join(root, "web/src/app/embed-widgets.ts")],
    outfile: join(app, "embed-widgets.js"),
  });
  await build({
    ...common,
    format: "iife",
    entryPoints: [join(root, "web/src/app/embed-loader.ts")],
    outfile: join(app, "embed.js"),
  });
  await build({
    ...common,
    entryPoints: ["frame", "samples", "on-demand", "export"].map((name) =>
      join(root, `web/src/engine/${name}.ts`),
    ),
    splitting: true,
    outdir: engine,
  });
  // Each worker boots from one bundle under its own content security policy.
  await build({
    ...common,
    entryPoints: ["worker", "worklet", "export-worker", "stretch-worker", "sc-worker"].map((name) =>
      join(root, `web/src/engine/${name}.ts`),
    ),
    outdir: engine,
  });
  // A worker cannot load a file, so the frame hands it the languages inside a score as a text.
  await build({
    ...common,
    format: "iife",
    globalName: "languages",
    entryPoints: [join(root, "web/src/engine/score/languages.ts")],
    outdir: engine,
  });

  // Compact inter-tag HTML indentation outside `<pre>` while preserving exact DOM & default score text.
  copyFileSync(join(root, "web/app/embed.html"), join(app, "embed.html"));
  const minCss = await transform(readFileSync(join(root, "web/app/style.css"), "utf8"), {
    loader: "css",
    minify: true,
    legalComments: "none",
  });
  writeFileSync(join(app, "style.css"), minCss.code);
  const minEmbedCss = await transform(readFileSync(join(root, "web/app/embed.css"), "utf8"), {
    loader: "css",
    minify: true,
    legalComments: "none",
  });
  writeFileSync(join(app, "embed.css"), minEmbedCss.code);
  const minToolsCss = await transform(readFileSync(join(root, "web/app/tools.css"), "utf8"), {
    loader: "css",
    minify: true,
    legalComments: "none",
  });
  writeFileSync(join(app, "tools.css"), minToolsCss.code);
  copyFileSync(join(root, "web/app/icon.svg"), join(app, "icon.svg"));
  copyFileSync(join(root, "web/app/icon-192.png"), join(app, "icon-192.png"));
  copyFileSync(join(root, "web/app/icon-512.png"), join(app, "icon-512.png"));
  copyFileSync(join(root, "web/app/manifest.webmanifest"), join(app, "manifest.webmanifest"));
  const minFrameCss = await transform(readFileSync(join(root, "web/engine/frame.css"), "utf8"), {
    loader: "css",
    minify: true,
    legalComments: "none",
  });
  writeFileSync(join(engine, "frame.css"), minFrameCss.code);
  copyFileSync(join(release, "rustel_web_stretch.wasm"), join(engine, "stretch.wasm"));
  copyFileSync(join(release, "rustel_web_sc.wasm"), join(engine, "sc.wasm"));
  copyFileSync(join(release, "rustel_web_midi.wasm"), join(engine, "midi.wasm"));
  copyFileSync(join(release, "rustel_web_format.wasm"), join(engine, "format.wasm"));
  copyFileSync(join(release, "rustel_web_dsp.wasm"), join(engine, "dsp.wasm"));
  copyFileSync(join(release, "rustel_web_engine.wasm"), join(engine, "engine.wasm"));
  copyFileSync(join(release, "rustel_web_transpiler.wasm"), join(engine, "transpiler.wasm"));

  // Lazy-loaded assets from pinned rustel-core crate (0 first-load bytes).
  const coreDir = locateRustelCoreDir();
  if (coreDir !== null) {
    const scalesPath = join(coreDir, "data/tuning_list.json.gz");
    if (existsSync(scalesPath)) {
      copyFileSync(scalesPath, join(engine, "scales.json.gz"));
    }
    writeFileSync(
      join(engine, "sample-banks.json"),
      JSON.stringify(await sampleBanks(coreDir, join(root, "target", "sample-manifests"))),
    );
    const gmFontsPath = join(coreDir, "../runtime/assets/gm-fonts.json");
    if (existsSync(gmFontsPath)) {
      copyFileSync(gmFontsPath, join(engine, "gm-fonts.json"));
    }
    const tables = readNativeTables(root);
    checkArguments(root, tables);
    writeFileSync(join(app, "reference.json"), JSON.stringify(buildReferenceJson(tables)));
    const theory = buildTheoryJson(coreDir);
    writeFileSync(join(app, "theory.json"), JSON.stringify(theory));
  }
  const examples = buildExamplesJson(coreDir);
  writeFileSync(join(app, "examples.json"), JSON.stringify(examples));

  // Hash all emitted wasm, script, style, and json files plus templates before stamping buildId.
  const indexTemplate = readFileSync(join(root, "web/app/index.html"), "utf8");
  const frameTemplate = readFileSync(join(root, "web/engine/frame.html"), "utf8");
  const swTemplate = readFileSync(join(root, "web/sw.js"), "utf8");
  const hashedFiles: string[] = [];
  walkHashedFiles(options.outDir, options.outDir, hashedFiles);
  hashedFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  for (const rel of hashedFiles) {
    hash
      .update(rel)
      .update("\0")
      .update(readFileSync(join(options.outDir, rel)))
      .update("\0");
  }
  hash
    .update("web/app/index.html\0")
    .update(indexTemplate)
    .update("\0web/engine/frame.html\0")
    .update(frameTemplate)
    .update("\0web/sw.js\0")
    .update(swTemplate)
    .update("\0");
  const buildId = hash.digest("hex").slice(0, 12);
  const indexHtml = indexTemplate
    .replaceAll("__ENGINE_ORIGIN__", options.engineOrigin)
    .replaceAll("__BUILD_ID__", buildId)
    .replace(/(<pre>[\s\S]*?<\/pre>)|>\s+</g, (_m, pre) => (pre ? pre : "><"));
  writeFileSync(join(app, "index.html"), indexHtml.trim());
  writeFileSync(join(engine, "frame.html"), frameTemplate.replaceAll("__BUILD_ID__", buildId));
  const appFiles = readdirSync(app).filter((name) => name !== "index.html" && !isEmbedFile(name));
  const engineFiles = readdirSync(engine).filter((name) => name !== "frame.html");
  stampUrls(app, appFiles, buildId);
  stampUrls(engine, engineFiles, buildId);
  const writeSw = (dir: string, prefix: string, page: string, names: string[]) =>
    writeFileSync(
      join(dir, "sw.js"),
      swTemplate
        .replace("__BUILD_ID__", buildId)
        .replace("__CACHE_PREFIX__", prefix)
        .replace("__PAGE__", page)
        .replace("__FILES__", JSON.stringify(names)),
    );
  writeSw(app, "rustel-app-", "index.html", appFiles);
  writeSw(engine, "rustel-engine-", "frame.html", engineFiles);
}

interface BuiltExampleItem {
  id: string;
  title: string;
  kind: "music" | "hydra";
  section: string;
  category: string;
  description: string;
  change?: string;
  bpm?: number;
  tags?: string[];
  code: string;
}

function buildExamplesJson(coreDir: string | null): BuiltExampleItem[] {
  const out: BuiltExampleItem[] = [];
  const seen = new Set<string>();
  const studioPath = coreDir !== null ? join(coreDir, "../studio/assets/examples.json") : "";
  if (studioPath && existsSync(studioPath)) {
    const raw = JSON.parse(readFileSync(studioPath, "utf8")) as {
      entries?: {
        id: string;
        name: string;
        kind?: string;
        section: string;
        category: string;
        explanation: string;
        change?: string;
        bpm?: number | null;
        tags?: string[];
        code: string;
      }[];
    };
    for (const e of raw.entries ?? []) {
      if (!e.id || !e.name || !e.code || seen.has(e.id)) continue;
      seen.add(e.id);
      const item: BuiltExampleItem = {
        id: e.id,
        title: e.name,
        kind: e.kind === "hydra" ? "hydra" : "music",
        section: e.section || "parts",
        category: e.category || "General",
        description: e.explanation || "",
        code: e.code,
      };
      if (e.change) item.change = e.change;
      if (typeof e.bpm === "number" && e.bpm > 0) item.bpm = e.bpm;
      if (e.tags && e.tags.length > 0) item.tags = e.tags;
      out.push(item);
    }
  }
  const webPath = join(root, "web/app/examples.json");
  if (existsSync(webPath)) {
    const webRaw = JSON.parse(readFileSync(webPath, "utf8")) as {
      title: string;
      category: string;
      description: string;
      code: string;
    }[];
    for (let i = 0; i < webRaw.length; i += 1) {
      const e = webRaw[i];
      const id = `web-${i}-${e.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        title: e.title,
        kind: "music",
        section: "featured",
        category: e.category,
        description: e.description,
        code: e.code,
      });
    }
  }
  return out;
}

export function origins(): { appOrigin: string; engineOrigin: string } {
  return {
    appOrigin: process.env.APP_ORIGIN ?? DEFAULT_APP_ORIGIN,
    engineOrigin: process.env.ENGINE_ORIGIN ?? DEFAULT_ENGINE_ORIGIN,
  };
}

if (import.meta.main) {
  buildWasm();
  await bundle({ outDir: join(root, "dist"), ...origins() });
  console.log("built dist/app and dist/engine");
}
