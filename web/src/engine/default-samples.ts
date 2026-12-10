// Studio's shipped sample set. Each manifest is pinned by sha256. A body
// that does not match is skipped. The other packs still load.
// The Dirt slice is inline. The full Dirt-Samples repo is not a default.
// A score loads it with samples().

interface DefaultSource {
  url: string;
  /** null marks an alias map. It names banks. It does not add files. */
  base: string | null;
  sha256: string;
}

const CDN = "https://strudel.b-cdn.net/";

const DEFAULT_SOURCES: readonly DefaultSource[] = [
  {
    url: `${CDN}piano.json`,
    base: `${CDN}piano/`,
    sha256: "635d7ca83500996eaf971db5e599008b730ea91f43bdeb040986806c3c04b824",
  },
  {
    url: `${CDN}vcsl.json`,
    base: `${CDN}VCSL/`,
    sha256: "e4b96ea8e57a94c9797a8251f166482ffa78b9ff9702e2716a97679069ab6e78",
  },
  {
    url: `${CDN}tidal-drum-machines.json`,
    base: `${CDN}tidal-drum-machines/machines/`,
    sha256: "0651f9335be81b75347ef4392ad3e20520c9935681d91092927f41669f240c94",
  },
  {
    url: `${CDN}uzu-drumkit.json`,
    base: `${CDN}uzu-drumkit/`,
    sha256: "212559ef6c856ab5e8b4357ca6ebc4085562885cccd407e259b7fd662a18ec04",
  },
  {
    url: `${CDN}uzu-wavetables.json`,
    base: `${CDN}uzu-wavetables/`,
    sha256: "c5c7ab0786ee1362c20ddfc944269a5bd427e9bcc7ff1c2bbd94a0f7a09f5add",
  },
  {
    url: `${CDN}mridangam.json`,
    base: `${CDN}mrid/`,
    sha256: "1b73ffc8e25d15d841ae9fc06a0e4d14cf2d0bc5cf0fb0e4485264f4f896945c",
  },
  {
    url: `${CDN}tidal-drum-machines-alias.json`,
    base: null,
    sha256: "2de712d34fa998ab7a9bc0811175dfe8f77334ba5b5a1708b2c119c873c8797e",
  },
  {
    url: "https://raw.githubusercontent.com/switchangel/pad/4f1b7bbddc72556a4246cc24e5ef282812f44d80/strudel.json",
    base: "https://raw.githubusercontent.com/switchangel/pad/4f1b7bbddc72556a4246cc24e5ef282812f44d80/",
    sha256: "a036d45dc249bd366c6e7d2a504c11083a332ace0e479e2cb458ddd114dedc75",
  },
  {
    url: "https://raw.githubusercontent.com/tzfm/akwf-waveforms/4630e06f96d342fee64faf662764ede07be4475e/strudel.json",
    base: "https://raw.githubusercontent.com/tzfm/akwf-waveforms/4630e06f96d342fee64faf662764ede07be4475e/",
    sha256: "9691f3859752d6f167acef5ece83463ea5d15ab3c33f9d42881d7ff313eb6da9",
  },
];

const DIRT_BASE = `${CDN}Dirt-Samples/`;

/** Relative file paths, joined onto DIRT_BASE. Same banks, same order. */
const DIRT_BANKS: Readonly<Record<string, readonly string[]>> = {
  casio: ["casio/high.wav", "casio/low.wav", "casio/noise.wav"],
  crow: ["crow/000_crow.wav", "crow/001_crow2.wav", "crow/002_crow3.wav", "crow/003_crow4.wav"],
  insect: [
    "insect/000_everglades_conehead.wav",
    "insect/001_robust_shieldback.wav",
    "insect/002_seashore_meadow_katydid.wav",
  ],
  wind: [
    "wind/000_wind1.wav",
    "wind/001_wind10.wav",
    "wind/002_wind2.wav",
    "wind/003_wind3.wav",
    "wind/004_wind4.wav",
    "wind/005_wind5.wav",
    "wind/006_wind6.wav",
    "wind/007_wind7.wav",
    "wind/008_wind8.wav",
    "wind/009_wind9.wav",
  ],
  jazz: [
    "jazz/000_BD.wav",
    "jazz/001_CB.wav",
    "jazz/002_FX.wav",
    "jazz/003_HH.wav",
    "jazz/004_OH.wav",
    "jazz/005_P1.wav",
    "jazz/006_P2.wav",
    "jazz/007_SN.wav",
  ],
  metal: [
    "metal/000_0.wav",
    "metal/001_1.wav",
    "metal/002_2.wav",
    "metal/003_3.wav",
    "metal/004_4.wav",
    "metal/005_5.wav",
    "metal/006_6.wav",
    "metal/007_7.wav",
    "metal/008_8.wav",
    "metal/009_9.wav",
  ],
  east: [
    "east/000_nipon_wood_block.wav",
    "east/001_ohkawa_mute.wav",
    "east/002_ohkawa_open.wav",
    "east/003_shime_hi.wav",
    "east/004_shime_hi_2.wav",
    "east/005_shime_mute.wav",
    "east/006_taiko_1.wav",
    "east/007_taiko_2.wav",
    "east/008_taiko_3.wav",
  ],
  space: [
    "space/000_0.wav",
    "space/001_1.wav",
    "space/002_11.wav",
    "space/003_12.wav",
    "space/004_13.wav",
    "space/005_14.wav",
    "space/006_15.wav",
    "space/007_16.wav",
    "space/008_17.wav",
    "space/009_18.wav",
    "space/010_2.wav",
    "space/011_3.wav",
    "space/012_4.wav",
    "space/013_5.wav",
    "space/014_6.wav",
    "space/015_7.wav",
    "space/016_8.wav",
    "space/017_9.wav",
  ],
  numbers: [
    "numbers/0.wav",
    "numbers/1.wav",
    "numbers/2.wav",
    "numbers/3.wav",
    "numbers/4.wav",
    "numbers/5.wav",
    "numbers/6.wav",
    "numbers/7.wav",
    "numbers/8.wav",
  ],
  num: [
    "num/00.wav",
    "num/01.wav",
    "num/02.wav",
    "num/03.wav",
    "num/04.wav",
    "num/05.wav",
    "num/06.wav",
    "num/07.wav",
    "num/08.wav",
    "num/09.wav",
    "num/10.wav",
    "num/11.wav",
    "num/12.wav",
    "num/13.wav",
    "num/14.wav",
    "num/15.wav",
    "num/16.wav",
    "num/17.wav",
    "num/18.wav",
    "num/19.wav",
    "num/20.wav",
  ],
};

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const copy = new Uint8Array(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
};

const readAliases = (json: Record<string, unknown>): [string, string][] => {
  const aliases: [string, string][] = [];
  for (const [canonical, value] of Object.entries(json)) {
    if (canonical.startsWith("_")) continue;
    if (typeof value === "string") aliases.push([canonical, value]);
    else if (Array.isArray(value)) {
      for (const alias of value) {
        if (typeof alias === "string") aliases.push([canonical, alias]);
      }
    }
  }
  return aliases;
};

const copyBank = (
  catalog: Map<string, string[]>,
  notes: Map<string, string>,
  key: string,
  from: string,
  batch: Map<string, number>,
): void => {
  if (catalog.has(key)) return;
  const urls = catalog.get(from);
  if (urls === undefined) return;
  catalog.set(key, urls);
  const note = notes.get(from);
  if (note !== undefined) notes.set(key, note);
  batch.set(key, urls.length);
};

// `RolandTR909_bd` also answers to `tr909_bd`. An existing name stays.
const expandAliases = (
  aliases: readonly [string, string][],
  catalog: Map<string, string[]>,
  notes: Map<string, string>,
  batch: Map<string, number>,
): void => {
  const lookup = new Map<string, string[]>();
  for (const [canonical, alias] of aliases) {
    const list = lookup.get(canonical.toLowerCase()) ?? [];
    list.push(alias);
    lookup.set(canonical.toLowerCase(), list);
  }
  const copies: [string, string][] = [];
  for (const key of catalog.keys()) {
    const split = key.indexOf("_");
    if (split <= 0) continue;
    const names = lookup.get(key.slice(0, split).toLowerCase());
    if (names === undefined) continue;
    const suffix = key.slice(split + 1);
    for (const alias of names) copies.push([`${alias}_${suffix}`.toLowerCase(), key]);
  }
  for (const [key, from] of copies) copyBank(catalog, notes, key, from, batch);
};

// `RolandTR909_bd` also answers to `rolandtr909_bd`. The first spelling keeps the key.
const expandCase = (
  catalog: Map<string, string[]>,
  notes: Map<string, string>,
  batch: Map<string, number>,
): void => {
  const copies: [string, string][] = [];
  for (const key of catalog.keys()) {
    const low = key.toLowerCase();
    if (low !== key) copies.push([low, key]);
  }
  for (const [key, from] of copies) copyBank(catalog, notes, key, from, batch);
};

/** File count studio shows for one note, not the whole bank. */
const count = (notes: string | undefined, fallback: number): number => {
  if (notes === undefined) return fallback;
  let max = 0;
  let run = 0;
  let prev = "";
  for (const note of notes.split(",")) {
    run = note === prev ? run + 1 : 1;
    prev = note;
    if (run > max) max = run;
  }
  return max > 0 ? max : fallback;
};

/** Lowercase copies of a mixed-case bank. Studio leaves them out of the sample list. */
const hide = (catalog: ReadonlyMap<string, readonly string[]>): Set<string> => {
  const hidden = new Set<string>();
  for (const [name, urls] of catalog) {
    const low = name.toLowerCase();
    if (low !== name && catalog.get(low) === urls) hidden.add(low);
  }
  return hidden;
};

function joinUrl(base: string, rel: string): string {
  if (rel.startsWith("https://") || !base) return rel;
  try {
    return new URL(rel, base.endsWith("/") ? base : `${base}/`).toString();
  } catch {
    return "";
  }
}

// Score maps and shipped packs share this. One note may name several files.
const ingest = (
  map: Record<string, unknown>,
  fallbackBase: string,
  catalog: Map<string, string[]>,
  noteKeys: Map<string, string>,
  allow: (url: string) => boolean,
  outBatch?: Map<string, number>,
  pinnedBase?: string,
): Map<string, number> => {
  // A shipped pack uses the pin's base. A score map may name its own `_base`.
  const base = pinnedBase ?? (typeof map._base === "string" ? map._base : fallbackBase);
  const target = outBatch ?? new Map<string, number>();
  for (const [key, value] of Object.entries(map)) {
    if (key.startsWith("_")) continue;
    const list: string[] = [];
    const add = (item: unknown): boolean => {
      const u = typeof item === "string" ? joinUrl(base, item) : "";
      return Boolean(u && allow(u) && list.push(u));
    };
    if (typeof value === "string") add(value);
    else if (Array.isArray(value)) for (const item of value) add(item);
    else if (value && typeof value === "object") {
      const played: string[] = [];
      let ok = true;
      for (const [nk, item] of Object.entries(value as Record<string, unknown>)) {
        if (!ok || nk.startsWith("_")) continue;
        const files = typeof item === "string" ? [item] : Array.isArray(item) ? item : null;
        const mark = list.length;
        const noteMark = played.length;
        ok =
          files !== null && files.length > 0 && files.every((file) => add(file) && played.push(nk));
        if (!ok) {
          list.length = mark;
          played.length = noteMark;
        }
      }
      if (ok && list.length > 0) {
        catalog.set(key, list);
        noteKeys.set(key, played.join(","));
        target.set(key, list.length);
      }
      continue;
    }
    if (list.length > 0) {
      catalog.set(key, list);
      noteKeys.delete(key);
      target.set(key, list.length);
    }
  }
  return target;
};

export interface Packs {
  load: (
    take: (url: string) => Promise<Uint8Array | null>,
    seen: Set<string>,
    decode: TextDecoder,
  ) => Promise<void>;
  add: (map: Record<string, unknown>, base: string) => void;
  hide: () => Set<string>;
  count: (name: string, fallback: number) => number;
}

/** Binds the frame's maps. Loaded for a score `samples()` map, or on the first sample miss. */
export const open = (
  catalog: Map<string, string[]>,
  noteKeys: Map<string, string>,
  allow: (url: string) => boolean,
  emit: (batch: Map<string, number>) => void,
): Packs => ({
  async load(take, seen, decode) {
    const maps = await Promise.all(
      DEFAULT_SOURCES.map(async (source) => {
        const bytes = await take(source.url);
        if (bytes === null) return null;
        if ((await sha256Hex(bytes)) !== source.sha256) {
          seen.delete(source.url);
          console.warn(`sample manifest pin mismatch: ${source.url}`);
          return null;
        }
        try {
          const json = JSON.parse(decode.decode(bytes)) as unknown;
          return json && typeof json === "object" ? (json as Record<string, unknown>) : null;
        } catch {
          seen.delete(source.url);
          return null;
        }
      }),
    );
    const merged = new Map<string, number>();
    ingest(
      DIRT_BANKS as Record<string, unknown>,
      DIRT_BASE,
      catalog,
      noteKeys,
      allow,
      merged,
      DIRT_BASE,
    );
    const aliases: [string, string][] = [];
    maps.forEach((json, index) => {
      const source = DEFAULT_SOURCES[index];
      if (json === null || source === undefined) return;
      if (source.base === null) aliases.push(...readAliases(json));
      else ingest(json, source.base, catalog, noteKeys, allow, merged, source.base);
    });
    expandAliases(aliases, catalog, noteKeys, merged);
    expandCase(catalog, noteKeys, merged);
    emit(merged);
  },
  add(map, base) {
    emit(ingest(map, base, catalog, noteKeys, allow));
  },
  hide: () => hide(catalog),
  count: (name, fallback) => count(noteKeys.get(name), fallback),
});
