// Builds the webapp: the three wasm modules, app & engine bundles, static assets,
// lazy scale table (`scales.json.gz`), curated examples, and build-time extracted
// `reference.json` from `rustel-core` (all lazy-loaded, 0 first-load bytes).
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
import { dirname, join } from "node:path";
import { build, transform } from "esbuild";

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

interface RefParamDoc {
  name: string;
  type?: string;
  desc?: string;
}

interface RefItem {
  name: string;
  synonyms?: string[];
  summary: string;
  description?: string;
  params?: string[];
  paramDocs?: RefParamDoc[];
  examples?: string[];
  tags?: string[];
  valueOnly?: boolean;
  noAutocomplete?: boolean;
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
function buildTheoryJson(coreDir: string): { scales: TheoryScale[]; chords: TheoryChord[] } {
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
  const voicingsFile = join(coreDir, "assets/voicing-dicts.json");
  if (existsSync(voicingsFile)) {
    const parsed = JSON.parse(readFileSync(voicingsFile, "utf8")) as {
      dicts?: Record<string, Record<string, number[][]>>;
    };
    const dicts = parsed.dicts ?? {};
    const order = ["triads", "lefthand", "ireal"];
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
    const pool = new Map<string, number[]>();
    for (const dictName of order) {
      const d = dicts[dictName];
      if (!d) continue;
      for (const [sym, voicings] of Object.entries(d)) {
        if (!sym || sym.startsWith("^") || sym.startsWith("-") || sym === "h" || sym === "h7") {
          continue;
        }
        const first = voicings[0];
        if (!Array.isArray(first) || first.length === 0) continue;
        if (!pool.has(sym)) pool.set(sym, first);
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
  }
  return { scales, chords };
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

function walkRustFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkRustFiles(full));
    else if (entry.name.endsWith(".rs")) out.push(full);
  }
  return out;
}

const VALUE_ONLY_NAMES = new Set([
  "sine",
  "cosine",
  "saw",
  "isaw",
  "tri",
  "square",
  "sine2",
  "cosine2",
  "saw2",
  "isaw2",
  "tri2",
  "square2",
  "rand",
  "rand2",
  "brand",
  "perlin",
  "silence",
  "time",
]);

function readRustString(src: string, i: number): { value: string; end: number } | null {
  if (src[i] === '"') {
    let out = "";
    let p = i + 1;
    while (p < src.length) {
      const ch = src[p];
      if (ch === "\\") {
        const n = src[p + 1];
        if (n === "n") {
          out += "\n";
          p += 2;
        } else if (n === "t") {
          out += "\t";
          p += 2;
        } else if (n === "r") {
          out += "\r";
          p += 2;
        } else if (n === '"' || n === "\\" || n === "'") {
          out += n;
          p += 2;
        } else if (n === "\n") {
          p += 2;
          while (p < src.length && (src[p] === " " || src[p] === "\t")) p += 1;
        } else {
          out += n ?? "";
          p += 2;
        }
      } else if (ch === '"') {
        return { value: out, end: p + 1 };
      } else {
        out += ch;
        p += 1;
      }
    }
    return null;
  }
  if (src[i] === "r") {
    let j = i + 1;
    while (src[j] === "#") j += 1;
    if (src[j] === '"') {
      const close = `"${"#".repeat(j - i - 1)}`;
      const end = src.indexOf(close, j + 1);
      if (end >= 0) return { value: src.slice(j + 1, end), end: end + close.length };
    }
  }
  return null;
}

function extractParenBlock(src: string, openIdx: number): { body: string; end: number } | null {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === '"' || (c === "r" && (src[i + 1] === '"' || src[i + 1] === "#"))) {
      const s = readRustString(src, i);
      if (s !== null) {
        i = s.end;
        continue;
      }
    }
    if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), end: i + 1 };
    }
    i += 1;
  }
  return null;
}

function skipRustGap(src: string, i: number): number {
  while (i < src.length) {
    if (src[i] === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (src[i] === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (!/\s/.test(src[i])) break;
    i += 1;
  }
  return i;
}

function readRustBracket(src: string, openIdx: number): { text: string; end: number } | null {
  if (src[openIdx] !== "[") return null;
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === '"' || (c === "r" && (src[i + 1] === '"' || src[i + 1] === "#"))) {
      const s = readRustString(src, i);
      if (s !== null) {
        i = s.end;
        continue;
      }
    }
    if (c === "[") depth += 1;
    else if (c === "]") {
      depth -= 1;
      if (depth === 0) return { text: src.slice(openIdx, i + 1), end: i + 1 };
    }
    i += 1;
  }
  return null;
}

/** `simple_reference!(...)` is a macro. Rewrite it so the ReferenceEntry scan can read it. */
function expandSimpleReferences(src: string): string {
  const needle = "simple_reference!";
  let out = "";
  let i = 0;
  while (i < src.length) {
    const at = src.indexOf(needle, i);
    if (at < 0) {
      out += src.slice(i);
      break;
    }
    let p = at + needle.length;
    while (p < src.length && /\s/.test(src[p])) p += 1;
    if (src[p] !== "(") {
      out += src.slice(i, at + needle.length);
      i = at + needle.length;
      continue;
    }
    const call = extractParenBlock(src, p);
    const entry = call === null ? null : simpleReferenceEntry(call.body);
    if (call === null || entry === null) {
      out += src.slice(i, at + 1);
      i = at + 1;
      continue;
    }
    out += src.slice(i, at);
    out += entry;
    i = call.end;
  }
  return out;
}

function simpleReferenceEntry(body: string): string | null {
  let i = skipRustGap(body, 0);
  const nameAt = i;
  const name = readRustString(body, i);
  if (name === null) return null;
  i = skipRustGap(body, name.end);
  if (body[i] !== ",") return null;
  i = skipRustGap(body, i + 1);
  const summaryAt = i;
  const summary = readRustString(body, i);
  if (summary === null) return null;
  i = skipRustGap(body, summary.end);
  if (body[i] !== ",") return null;
  i = skipRustGap(body, i + 1);
  const descriptionAt = i;
  const description = readRustString(body, i);
  if (description === null) return null;
  i = skipRustGap(body, description.end);
  if (body[i] !== ",") return null;
  i = skipRustGap(body, i + 1);
  if (!body.startsWith("params:", i)) return null;
  i = skipRustGap(body, i + "params:".length);
  const params = readRustBracket(body, i);
  if (params === null) return null;
  i = skipRustGap(body, params.end);
  if (body[i] !== ",") return null;
  i = skipRustGap(body, i + 1);
  if (!body.startsWith("examples:", i)) return null;
  i = skipRustGap(body, i + "examples:".length);
  const examples = readRustBracket(body, i);
  if (examples === null) return null;
  i = skipRustGap(body, examples.end);
  if (body[i] === ",") i = skipRustGap(body, i + 1);
  const tags = ['"switch angel"'];
  while (i < body.length && body[i] !== ")") {
    const tag = readRustString(body, i);
    if (tag === null) break;
    tags.push(body.slice(i, tag.end));
    i = skipRustGap(body, tag.end);
    if (body[i] === ",") i = skipRustGap(body, i + 1);
  }
  const nameLit = body.slice(nameAt, name.end);
  const summaryLit = body.slice(summaryAt, summary.end);
  const descriptionLit = body.slice(descriptionAt, description.end);
  const tagList = tags.join(", ");
  return (
    `ReferenceEntry { name: ${nameLit}, summary: ${summaryLit}, ` +
    `description: ${descriptionLit}, params: ${params.text}, ` +
    `examples: ${examples.text}, tags: [${tagList}] }`
  );
}

function extractBraceBlock(src: string, openIdx: number): { body: string; end: number } | null {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === '"' || (c === "r" && (src[i + 1] === '"' || src[i + 1] === "#"))) {
      const s = readRustString(src, i);
      if (s !== null) {
        i = s.end;
        continue;
      }
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), end: i + 1 };
    }
    i += 1;
  }
  return null;
}

function findFieldStart(body: string, field: string): number {
  let depth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (c === "/" && body[i + 1] === "/") {
      const nl = body.indexOf("\n", i + 2);
      i = nl < 0 ? body.length : nl;
      continue;
    }
    if (c === "/" && body[i + 1] === "*") {
      const end = body.indexOf("*/", i + 2);
      i = end < 0 ? body.length : end + 1;
      continue;
    }
    if (c === '"' || (c === "r" && (body[i + 1] === '"' || body[i + 1] === "#"))) {
      const s = readRustString(body, i);
      if (s !== null) {
        i = s.end - 1;
        continue;
      }
    }
    if (c === "{" || c === "[" || c === "(") depth += 1;
    else if (c === "}" || c === "]" || c === ")") depth -= 1;
    else if (depth === 0 && body.startsWith(field, i)) {
      const before = i > 0 ? body[i - 1] : " ";
      if (!/[A-Za-z0-9_#]/.test(before)) {
        let j = i + field.length;
        while (j < body.length && /\s/.test(body[j])) j += 1;
        if (body[j] === ":") {
          j += 1;
          while (j < body.length && /\s/.test(body[j])) j += 1;
          return j;
        }
      }
    }
  }
  return -1;
}

const INLINE_VISUAL_METHODS = new Set([
  "_pianoroll",
  "_punchcard",
  "_wordfall",
  "_spiral",
  "_pitchwheel",
  "_scope",
  "_tscope",
  "_spectrum",
]);

/** Extracts full ReferenceEntry records from rustel core, jsruntime, ext, and studio visuals for lazy Reference/Docs. */
function buildReferenceJson(coreDir: string): RefItem[] {
  const seen = new Map<string, RefItem>();
  const strField = (body: string, field: string): string | null => {
    const at = findFieldStart(body, field);
    if (at < 0) return null;
    return readRustString(body, at)?.value ?? null;
  };
  const boolField = (body: string, field: string): boolean => {
    const at = findFieldStart(body, field);
    return at >= 0 && body.startsWith("true", at);
  };
  const strListField = (body: string, field: string): string[] => {
    const at = findFieldStart(body, field);
    if (at < 0) return [];
    const br = body.indexOf("[", at);
    if (br < 0 || br > at + 4) return [];
    const out: string[] = [];
    let i = br + 1;
    while (i < body.length && body[i] !== "]") {
      if (body[i] === "/" && body[i + 1] === "/") {
        const nl = body.indexOf("\n", i + 2);
        i = nl < 0 ? body.length : nl + 1;
        continue;
      }
      if (body[i] === '"' || (body[i] === "r" && (body[i + 1] === '"' || body[i + 1] === "#"))) {
        const s = readRustString(body, i);
        if (s !== null) {
          out.push(s.value);
          i = s.end;
          continue;
        }
      }
      i += 1;
    }
    return out;
  };
  const paramDocsField = (body: string): RefParamDoc[] => {
    const at = findFieldStart(body, "params");
    if (at < 0) return [];
    const br = body.indexOf("[", at);
    if (br < 0 || br > at + 4) return [];
    let depth = 0;
    let end = br;
    for (let i = br; i < body.length; i += 1) {
      const c = body[i];
      if (c === '"' || (c === "r" && (body[i + 1] === '"' || body[i + 1] === "#"))) {
        const s = readRustString(body, i);
        if (s !== null) {
          i = s.end - 1;
          continue;
        }
      }
      if (c === "[") depth += 1;
      else if (c === "]") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const slice = body.slice(br + 1, end);
    const params: RefParamDoc[] = [];
    const re = /ReferenceParam\s*\{/g;
    let m = re.exec(slice);
    while (m !== null) {
      const blk = extractBraceBlock(slice, m.index + m[0].length - 1);
      if (blk === null) break;
      re.lastIndex = blk.end;
      const name = strField(blk.body, "name");
      if (name) {
        const type = strField(blk.body, "r#type") ?? strField(blk.body, "type") ?? undefined;
        const desc = strField(blk.body, "description") ?? undefined;
        const doc: RefParamDoc = { name };
        if (type) doc.type = type;
        if (desc) doc.desc = desc;
        params.push(doc);
      }
      m = re.exec(slice);
    }
    return params;
  };

  // Match Rustel Studio's exact ingestion order (catalogue.rs):
  // jsruntime host functions -> extensions -> core controls & combinators -> studio visualizers (+ inline `_` variants).
  // Scales (tonaljs_scales.rs) and chords (voicings.rs) live in theory.json and stay scoped to scale()/chord() strings.
  const visualsFile = join(coreDir, "../studio/src/visuals.rs");
  const files: { path: string; isVisuals: boolean }[] = [
    ...walkRustFiles(join(coreDir, "../jsruntime/src"))
      .filter((f) => !/\/(hydra|kabelsalat)\/|\/(csound|unsupported)\.rs$/.test(f))
      .map((path) => ({ path, isVisuals: false })),
    ...walkRustFiles(join(coreDir, "../ext/src")).map((path) => ({ path, isVisuals: false })),
    ...walkRustFiles(join(coreDir, "src"))
      .filter((f) => !/\/(tonaljs_scales|voicings)\.rs$/.test(f))
      .map((path) => ({ path, isVisuals: false })),
    ...(existsSync(visualsFile) ? [{ path: visualsFile, isVisuals: true }] : []),
  ];

  const entryRe = /ReferenceEntry\s*\{/g;
  for (const { path: file, isVisuals } of files) {
    const src = expandSimpleReferences(readFileSync(file, "utf8"));
    entryRe.lastIndex = 0;
    let m = entryRe.exec(src);
    while (m !== null) {
      const blk = extractBraceBlock(src, m.index + m[0].length - 1);
      if (blk === null) break;
      entryRe.lastIndex = blk.end;
      if (boolField(blk.body, "deprecated")) {
        m = entryRe.exec(src);
        continue;
      }
      const name = strField(blk.body, "name");
      const summary = strField(blk.body, "summary");
      if (!name || !summary || (isVisuals && name === "video")) {
        m = entryRe.exec(src);
        continue;
      }
      const tags = strListField(blk.body, "tags");
      if (tags.includes("scale") || tags.includes("chord") || tags.includes("sound")) {
        m = entryRe.exec(src);
        continue;
      }
      if (seen.has(name)) {
        m = entryRe.exec(src);
        continue;
      }
      const description = strField(blk.body, "description");
      const synonyms = strListField(blk.body, "synonyms");
      const paramDocs = paramDocsField(blk.body);
      const examples = strListField(blk.body, "examples");
      const noAutocomplete = boolField(blk.body, "no_autocomplete");
      const item: RefItem = { name, summary };
      if (description && description !== summary) item.description = description;
      if (synonyms.length > 0) item.synonyms = synonyms;
      if (paramDocs.length > 0) {
        item.paramDocs = paramDocs;
      }
      if (examples.length > 0) item.examples = examples;
      if (tags.length > 0) item.tags = tags;
      if (VALUE_ONLY_NAMES.has(name) || tags.includes("value")) item.valueOnly = true;
      if (noAutocomplete) item.noAutocomplete = true;
      seen.set(name, item);

      // Derive inline `_` painter entries exactly like Rustel Studio (`catalogue.rs:342-368`).
      if (isVisuals) {
        const inlineName = `_${name}`;
        if (INLINE_VISUAL_METHODS.has(inlineName) && !seen.has(inlineName)) {
          const spellings = [name, ...synonyms];
          const inlineExamples = examples.map((ex) => {
            let rewritten = ex;
            for (const sp of spellings) {
              rewritten = rewritten.replaceAll(`.${sp}(`, `._${sp}(`);
            }
            return rewritten;
          });
          const inlineSyns = synonyms
            .map((s) => `_${s}`)
            .filter((s) => INLINE_VISUAL_METHODS.has(s));
          const inlineItem: RefItem = {
            name: inlineName,
            summary: `Inline ${name} visualization below the call.`,
            description: `Displays \`${name}\` inline below this call. It uses the same options as \`${name}\`.\n\n${description || summary}`,
          };
          if (inlineSyns.length > 0) inlineItem.synonyms = inlineSyns;
          if (item.paramDocs) inlineItem.paramDocs = item.paramDocs;
          if (inlineExamples.length > 0) inlineItem.examples = inlineExamples;
          if (tags.length > 0) inlineItem.tags = tags;
          seen.set(inlineName, inlineItem);
        }
      }
      m = entryRe.exec(src);
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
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
    entryPoints: ["main", "editor", "vim", "studio-tools", "workstation"].map((name) =>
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
    entryPoints: ["frame", "worker", "worklet"].map((name) =>
      join(root, `web/src/engine/${name}.ts`),
    ),
    outdir: engine,
    plugins: [
      {
        name: "shipped-packs",
        setup(b) {
          // The pack list loads on the first sample miss. It is not part of first paint.
          b.onResolve({ filter: /^\.\/default-samples\.ts$/ }, () => ({
            path: "./default-samples.js",
            external: true,
          }));
        },
      },
    ],
  });
  await build({
    ...common,
    entryPoints: [join(root, "web/src/engine/default-samples.ts")],
    outfile: join(engine, "default-samples.js"),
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
  const buildId = createHash("sha256")
    .update(readFileSync(join(app, "main.js")))
    .update(readFileSync(join(app, "editor.js")))
    .update(readFileSync(join(app, "studio-tools.js")))
    .update(readFileSync(join(app, "workstation.js")))
    .update(minCss.code)
    .update(minToolsCss.code)
    .update(readFileSync(join(engine, "frame.js")))
    .update(readFileSync(join(engine, "worker.js")))
    .update(readFileSync(join(engine, "worklet.js")))
    .update(minFrameCss.code)
    .update(readFileSync(join(root, "web/app/index.html")))
    .update(readFileSync(join(root, "web/engine/frame.html")))
    .digest("hex")
    .slice(0, 11);
  const indexHtml = readFileSync(join(root, "web/app/index.html"), "utf8")
    .replaceAll("__ENGINE_ORIGIN__", options.engineOrigin)
    .replaceAll("__BUILD_ID__", buildId)
    .replace(/(<pre>[\s\S]*?<\/pre>)|>\s+</g, (_m, pre) => (pre ? pre : "><"));
  writeFileSync(join(app, "index.html"), indexHtml.trim());
  writeFileSync(
    join(engine, "frame.html"),
    readFileSync(join(root, "web/engine/frame.html"), "utf8").replaceAll("__BUILD_ID__", buildId),
  );
  writeFileSync(
    join(app, "sw.js"),
    readFileSync(join(root, "web/app/sw.js"), "utf8").replaceAll("__BUILD_ID__", buildId),
  );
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
    const gmFontsPath = join(coreDir, "../runtime/assets/gm-fonts.json");
    if (existsSync(gmFontsPath)) {
      copyFileSync(gmFontsPath, join(engine, "gm-fonts.json"));
    }
    const refItems = buildReferenceJson(coreDir);
    writeFileSync(join(app, "reference.json"), JSON.stringify(refItems));
    const theory = buildTheoryJson(coreDir);
    writeFileSync(join(app, "theory.json"), JSON.stringify(theory));
  }
  const examples = buildExamplesJson(coreDir);
  writeFileSync(join(app, "examples.json"), JSON.stringify(examples));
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
