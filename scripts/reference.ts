// Builds `reference.json`, the Docs list of the page: what rustel documents and a score on the
// page can use. `crates/reference` prints the tables of native rustel.

import { execFileSync } from "node:child_process";

import type { RefItem, RefParamDoc } from "../web/src/app/browser.ts";
import { hasKind } from "../web/src/app/reference-kinds.ts";
import { type NativeNumbers, readReferenceNumbers } from "./reference-numbers.ts";

/** An entry of a table of rustel. A list or a text can be empty. */
interface NativeEntry {
  name: string;
  synonyms: string[];
  summary: string;
  description: string;
  paramDocs: Required<Omit<RefParamDoc, "range">>[];
  examples: string[];
  tags: string[];
  noAutocomplete: boolean;
}

/** What `crates/reference` prints. */
export interface NativeTables extends NativeNumbers {
  functions: NativeEntry[];
  painters: NativeEntry[];
  hydra: NativeEntry[];
  sounds: NativeEntry[];
  controls: string[];
  patterns: Record<string, number>;
  /** How each function reads its arguments. `arguments.ts` groups them. */
  arguments: Record<string, { types: string[]; takes?: number; patterns?: boolean }>;
}

/** What only native rustel plays or draws. */
const NATIVE_ONLY = new Set(["K", "worklet", "loadCSound", "loadOrc", "video", "in"]);

/** The names of Hydra that the page reads from a sketch, in `hydra.ts` and `hydra-value.ts`. */
const HYDRA_NAMES = new Set(
  (
    "osc noise out kaleid rotate scale color modulate modulateKaleid modulateRotate " +
    "modulateScale pixelate invert contrast saturate fft width height time speed bpm " +
    "fast smooth offset ease fit setResolution"
  ).split(" "),
);

/** What the page does in its own way. These entries stand in for the ones of native rustel. */
const PAGE_ENTRIES: RefItem[] = [
  {
    name: "scd",
    synonyms: ["supercollider", "loadSuperCollider"],
    summary: "Define a SuperCollider synth or play a function.",
    description:
      "The browser repeats eight seconds of a playing function. Use native rustel for Pbind and live changes to synth parameters.",
    paramDocs: [{ name: "source", type: "string" }],
    examples: ["scd`{ SinOsc.ar(220) * 0.05 }.play;`"],
    tags: ["synth"],
  },
  {
    name: "scsynth",
    summary: "Play a named synth defined with scd in this score.",
    description: "The browser renders three seconds at C4 and shifts the pitch to each note.",
    paramDocs: [{ name: "name", type: "string" }],
    examples: [
      "scd`SynthDef(\\bell, { |freq=440| Out.ar(0, SinOsc.ar(freq)*0.05) }).add;`\nnote('a4').scsynth('bell')",
    ],
    tags: ["synth"],
    control: true,
  },
  {
    name: "initHydra",
    summary: "Built-in WebGL2 Hydra visual synth (optional; Hydra chains work directly).",
    description:
      "Initializes Hydra visuals. In Rustel, Hydra is always built-in so await initHydra() is optional and s0.initCam() / osc().out() also work directly.",
    tags: ["visuals", "hydra"],
    examples: ["await initHydra()\ns0.initCam()\nsrc(s0).kaleid(4).out()"],
  },
  {
    name: "initCam",
    summary: "Feeds the enabled webcam into Hydra source s0 for src(s0).out().",
    tags: ["visuals", "hydra", "method"],
    examples: ["s0.initCam()\nsrc(s0).out()"],
  },
  {
    name: "s0",
    synonyms: ["s1", "s2", "s3"],
    summary: "Hydra external visual source buffer (webcam input).",
    valueOnly: true,
    tags: ["visuals", "hydra"],
    examples: ["s0.initCam()\nsrc(s0).out()"],
  },
  {
    name: "voronoi",
    summary: "Hydra Voronoi cellular shader source.",
    params: ["scale", "speed", "blending"],
    tags: ["visuals", "hydra"],
    examples: ["voronoi(6, 0.3).color(0.4, 0.9, 1).out()"],
  },
  {
    name: "src",
    summary: "Start a chain from an input.",
    description: "Reads an input (s0 to s3) that initCam() fills.",
    paramDocs: [{ name: "tex", desc: "The input to read." }],
    tags: ["visuals", "hydra"],
    noAutocomplete: true,
    examples: ["await initHydra()\ns0.initCam()\nsrc(s0).out()"],
  },
  {
    name: "a",
    summary: "The audio analyser.",
    description:
      "Reads the sound that Rustel plays, never a microphone. a.fft[0] to a.fft[3] hold the level of four frequency bands, from low to high. Use them in a function argument.",
    valueOnly: true,
    tags: ["visuals", "hydra"],
    noAutocomplete: true,
    examples: ["await initHydra()\nosc(10, 0.1, () => a.fft[0] * 4).out()"],
  },
  {
    name: "mouse",
    summary: "The pointer position in pixels.",
    description:
      "mouse.x and mouse.y give the position of the pointer in pixels of the picture, from its top-left corner. Read them in a function argument, for example () => mouse.x / width.",
    valueOnly: true,
    tags: ["visuals", "hydra"],
    noAutocomplete: true,
    examples: ["await initHydra()\nosc(() => mouse.x / width * 40).out()"],
  },
  {
    name: "fps",
    summary: "The most frames a second Hydra draws.",
    description:
      "Assign a number from 1 to 240 to draw less often, for a stepped look. The last frame stays on screen between draws.",
    valueOnly: true,
    tags: ["visuals", "hydra"],
    noAutocomplete: true,
    examples: ["await initHydra()\nfps = 8\nnoise(4).out()"],
  },
  {
    name: "update",
    summary: "Runs a function 30 times a second while the sketch plays.",
    description:
      "Assign the function, as update = () => { ... }, or pass it, as update(() => { ... }). Each score starts without one. An error goes to the log, and the score plays on.",
    paramDocs: [{ name: "func", type: "function", desc: "The function to run." }],
    tags: ["visuals", "hydra"],
    noAutocomplete: true,
    examples: ["await initHydra()\nlet frame = 0\nupdate = () => { frame += 1 }\nosc(10).out()"],
  },
  {
    name: "afterUpdate",
    summary: "Runs a function after update, 30 times a second.",
    description: "Takes its function as update does.",
    paramDocs: [{ name: "func", type: "function", desc: "The function to run." }],
    tags: ["visuals", "hydra"],
    noAutocomplete: true,
    examples: ["await initHydra()\nlet done = 0\nafterUpdate = () => { done += 1 }\nosc(10).out()"],
  },
];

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

const INLINE_VISUAL_METHODS = new Set([
  "_pianoroll",
  "_punchcard",
  "_wordfall",
  "_spiral",
  "_pitchwheel",
  "_scope",
  "_fscope",
  "_tscope",
  "_spectrum",
]);

const filled = <T>(list: T[]): T[] | undefined => (list.length > 0 ? list : undefined);

/** Without a list or a text that is empty, or that says the same again. */
function refItem(entry: NativeEntry): RefItem {
  const { name, summary, description, tags } = entry;
  return {
    name,
    summary,
    description: description === summary ? undefined : description || undefined,
    synonyms: filled(entry.synonyms),
    paramDocs: filled(
      entry.paramDocs.map(({ name, type, desc }) => ({
        name,
        type: type || undefined,
        desc: desc || undefined,
      })),
    ),
    examples: filled(entry.examples),
    tags: filled(tags),
    valueOnly: VALUE_ONLY_NAMES.has(name) || tags.includes("value") || undefined,
    noAutocomplete: entry.noAutocomplete || undefined,
  };
}

/** The entry of a painter that draws below its call, as `_scope` does. */
function inlinePainter(item: RefItem): RefItem {
  const { name, summary, description, synonyms = [] } = item;
  const spellings = [name, ...synonyms];
  const inline = (example: string): string =>
    spellings.reduce((text, name) => text.replaceAll(`.${name}(`, `._${name}(`), example);
  return {
    ...item,
    name: `_${name}`,
    synonyms: filled(
      synonyms.map((name) => `_${name}`).filter((n) => INLINE_VISUAL_METHODS.has(n)),
    ),
    summary: `Inline ${name} visualization below the call.`,
    description: `Displays \`${name}\` inline below this call. It uses the same options as \`${name}\`.\n\n${description ?? summary}`,
    examples: item.examples?.map(inline),
  };
}

export const readNativeTables = (root: string): NativeTables =>
  JSON.parse(
    execFileSync("cargo", ["run", "--quiet", "-p", "rustel-web-reference"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 2 ** 28,
    }),
  );

export function buildReferenceJson(tables: NativeTables): RefItem[] {
  const numbers = readReferenceNumbers(tables);
  const controls = new Set(tables.controls);

  // Of two entries with one name, the first stays.
  const functions = new Map<string, RefItem>();
  for (const entry of [...tables.functions, ...tables.painters]) {
    const item = refItem(entry);
    const { name, synonyms = [], paramDocs = [] } = item;
    if (NATIVE_ONLY.has(name) || entry.tags.includes("hydra") || functions.has(name)) continue;
    item.options = filled(numbers.options(name, paramDocs));
    for (const param of paramDocs) param.range = numbers.travel(name, param.name);
    const names = [name, ...synonyms];
    if (names.some((name) => controls.has(name))) item.control = true;
    // A control reads its value as a pattern.
    const live = Math.max(
      ...names.map((name) => tables.patterns[name] ?? Number(controls.has(name))),
    );
    if (live > 0) item.live = live;
    // The editor offers a kind until the settings hide it.
    if (hasKind(item)) item.noAutocomplete = undefined;
    functions.set(name, item);
  }
  for (const { name } of tables.painters) {
    const item = functions.get(name);
    if (item === undefined || !INLINE_VISUAL_METHODS.has(`_${name}`)) continue;
    functions.set(`_${name}`, inlinePainter(item));
  }

  const hydra = new Map<string, RefItem>();
  for (const item of PAGE_ENTRIES) {
    if (functions.has(item.name)) functions.set(item.name, item);
    else hydra.set(item.name, item);
  }
  for (const entry of tables.hydra) {
    if (!HYDRA_NAMES.has(entry.name) || hydra.has(entry.name)) continue;
    hydra.set(entry.name, { ...refItem(entry), noAutocomplete: true });
  }
  const sounds = tables.sounds.filter(({ name }) => !NATIVE_ONLY.has(name));

  // The page looks a name up in this order, so a control comes before a sound or a call of Hydra
  // with the same name.
  return [
    ...functions.values(),
    ...hydra.values(),
    ...sounds.map((entry) => ({ ...refItem(entry), valueOnly: true })),
  ].sort((a, b) => a.name.localeCompare(b.name));
}
