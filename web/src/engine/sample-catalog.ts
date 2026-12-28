// Sample catalog, pinned default packs, shorthands, aliases, and manifest cache.
// Matches Studio's runtime sample rules and loads lazily from `samples.ts`.

import type {
  SampleCatalogEntry,
  SampleCategory,
  SampleSourceConfig,
  SampleSourceReport,
} from "../protocol.ts";
import { errText } from "./bridge.ts";
import type { SampleSpec } from "./score/names.ts";

/** Why nothing loads from an address which `isAllowedSampleUrl` refuses. */
export const BLOCKED_URL = "only public https addresses are allowed";
const LOCAL_SOURCE = "use + Folder to import local audio in the browser";

/** Maximum manifest JSON fetch size (2 MiB). */
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
/** Maximum total bytes retained across cached manifests in localStorage (4 MiB). */
const MAX_MANIFEST_CACHE_BYTES = 4 * 1024 * 1024;
const MANIFEST_PREFIX = "rustel.manifest.v1:";
const MANIFEST_INDEX = "rustel.manifestIdx.v1";
const GH_RAW = "https://raw.githubusercontent.com/";
const GITHUB_MANIFEST = "strudel.json";

export const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

export interface Bank {
  urls: string[];
  noteKeys?: string[];
  shownCount: number;
  category?: SampleCategory;
  import?: string;
  pitched?: boolean;
}

interface PinnedSource {
  manifest?: Record<string, unknown>;
  name: string;
  url: string;
  base: string | null;
  category?: SampleCategory;
  sha256: string;
  bytes?: number;
}

interface SampleBanksPin {
  synths?: string[];
  sources: PinnedSource[];
  inline?: {
    base: string;
    category?: SampleCategory;
    banks: Record<string, unknown>;
  };
}

interface BankLayer {
  banks: Map<string, Bank>;
  lower: Map<string, string>;
}

interface GlobalRow {
  row: number;
  spec: string;
  enabled: boolean;
  url?: string;
  owner?: string;
  status: SampleSourceReport["status"];
  detail?: string;
  banks: Map<string, Bank>;
  retry?: ReturnType<typeof setTimeout>;
}

type IndexEntry = [url: string, touched: number, bytes: number];

export type ReadSourceResult = { kind: "local"; path: string } | { kind: "url"; url: string };

const SHORTHANDS: readonly {
  prefix: string;
  kind: "local" | "github" | "spelling" | "speech";
  pattern?: string;
  language?: string;
  gender?: string;
}[] = [
  { prefix: "local:", kind: "local" },
  { prefix: "github:", kind: "github" },
  { prefix: "bubo:", kind: "spelling", pattern: "github:Bubobubobubobubo/dough-{}" },
  { prefix: "shabda:", kind: "spelling", pattern: "https://shabda.ndre.gr/{}.json?strudel=1" },
  {
    prefix: "shabda/speech",
    kind: "speech",
    pattern:
      "https://shabda.ndre.gr/speech/{words}.json?gender={gender}&language={language}&strudel=1",
    language: "en-GB",
    gender: "f",
  },
];

function makeLayer(): BankLayer {
  return { banks: new Map(), lower: new Map() };
}

function clearLayer(layer: BankLayer): void {
  layer.banks.clear();
  layer.lower.clear();
}

function rebuildLower(layer: BankLayer): void {
  layer.lower.clear();
  for (const name of layer.banks.keys()) {
    const low = name.toLowerCase();
    if (low !== name && !layer.lower.has(low)) layer.lower.set(low, name);
  }
}

function findFolded(layer: BankLayer, low: string): Bank | undefined {
  const canonical = layer.lower.get(low);
  if (canonical !== undefined) return layer.banks.get(canonical);
  return layer.banks.get(low);
}

/** Rejects non-HTTPS, credentials, localhost, and raw IP literals. */
export function isAllowedSampleUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  return host.includes(".") && !/^(localhost|\d+(\.\d+){3})$|^\[|\.local(host)?$/.test(host);
}

/** The rest before a failed download gets another try: 5 s, 10 s, 20 s, and at most 1 min. */
export const nextRest = (rest = 2500): number => Math.min(2 * rest, 60_000);

export async function fetchCapped(url: string, maxBytes: number): Promise<Uint8Array> {
  const res = await fetch(url, {
    mode: "cors",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  if (res.url && !isAllowedSampleUrl(res.url)) throw new Error(BLOCKED_URL);
  if (Number(res.headers.get("content-length")) > maxBytes) throw new Error("size limit");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("size limit");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  for (let o = 0, i = 0; i < chunks.length; o += chunks[i++].byteLength) out.set(chunks[i], o);
  return out;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
  const digest = await crypto.subtle.digest("SHA-256", copy as BufferSource);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function repoPageSource(source: string): string | null {
  let url: URL;
  try {
    url = new URL(source.trim());
  } catch {
    return null;
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.port
  ) {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== "github.com") return null;
  const segments = url.pathname.split("/").filter((s) => s.length > 0);
  if (segments.length < 2) return null;
  const user = segments[0];
  const repo = segments[1].replace(/\.git$/, "");
  const path = [user, repo];
  if (segments.length > 2) {
    const kind = segments[2];
    if (kind !== "tree" && kind !== "blob" && kind !== "raw") return null;
    const rest = segments.slice(3);
    if (rest.length === 0) return null;
    const namesMap = rest[rest.length - 1].toLowerCase().endsWith(".json");
    if (kind !== "tree" && !namesMap) return null;
    path.push(...rest);
  }
  return `github:${path.join("/")}`;
}

function githubPath(raw: string, subpath: string): string {
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const parts = trimmed.split("/");
  const user = parts[0] ?? "";
  const repo = parts[1] ?? "samples";
  const branch = parts[2] ?? "main";
  const other = parts.slice(3);
  const namesMap = other.length > 0 && other[other.length - 1].toLowerCase().endsWith(".json");
  if (!namesMap) other.push(subpath);
  return `${GH_RAW}${user}/${repo}/${branch}/${other.join("/")}`;
}

function speechPath(rest: string, pattern: string, defLang: string, defGender: string): string {
  const clean = rest.startsWith("/") ? rest.slice(1) : rest;
  const colon = clean.indexOf(":");
  const params = colon >= 0 ? clean.slice(0, colon) : "";
  const words = colon >= 0 ? clean.slice(colon + 1) : clean;
  const parts = params.split("/").filter((p) => p.length > 0);
  const language = parts[0] ?? defLang;
  const gender = parts[1] ?? defGender;
  return pattern
    .replace("{words}", words)
    .replace("{language}", language)
    .replace("{gender}", gender);
}

/** Resolves repository URLs and Studio shorthands (`github:`, `bubo:`, `shabda:`, `local:`). */
export function readSource(source: string, subpath = GITHUB_MANIFEST): ReadSourceResult {
  let current = repoPageSource(source) ?? source;
  for (let step = 0; step < SHORTHANDS.length; step += 1) {
    let best: (typeof SHORTHANDS)[number] | undefined;
    let bestRest = "";
    for (const row of SHORTHANDS) {
      if (!current.startsWith(row.prefix)) continue;
      const rest = current.slice(row.prefix.length);
      if (!row.prefix.endsWith(":") && rest.length > 0 && rest[0] !== ":" && rest[0] !== "/") {
        continue;
      }
      if (!best || row.prefix.length > best.prefix.length) {
        best = row;
        bestRest = rest;
      }
    }
    if (!best) break;
    const trimmed = bestRest.trim();
    if (best.kind === "local") return { kind: "local", path: bestRest };
    if (best.kind === "github") {
      if (!trimmed || trimmed.startsWith("/")) return { kind: "url", url: current.trim() };
      return { kind: "url", url: githubPath(trimmed, subpath) };
    }
    if (best.kind === "speech") {
      return {
        kind: "url",
        url: speechPath(trimmed, best.pattern ?? "", best.language ?? "en-GB", best.gender ?? "f"),
      };
    }
    current = (best.pattern ?? "{}").replace("{}", trimmed);
  }
  return { kind: "url", url: current.trim() };
}

/** Expands Studio shorthands and GitHub repo pages into raw HTTPS URLs. */
export function resolvePackShorthand(spec: string, subpath = GITHUB_MANIFEST): string {
  const parsed = readSource(spec, subpath);
  return parsed.kind === "url" ? parsed.url : `local:${parsed.path}`;
}

export function baseUrl(url: string): string {
  const sep = url.indexOf("://");
  const after = sep >= 0 ? url.slice(sep + 3) : url;
  if (!after.includes("/")) return `${url}/`;
  const cut = url.lastIndexOf("/");
  return cut >= 0 ? url.slice(0, cut + 1) : `${url}/`;
}

export function expandBase(base: string): string {
  const parsed = readSource(base, "");
  return parsed.kind === "url" ? parsed.url : `local:${parsed.path}`;
}

/** Restores the missing `Membranophones/` parent in the pinned VCSL manifest. */
export function repairVcslRelative(base: string, entry: string): string {
  if (
    base.toLowerCase().includes("/vcsl/") &&
    (entry.startsWith("Struck%20Membranophones/") || entry.startsWith("Struck Membranophones/"))
  ) {
    return `Membranophones/${entry}`;
  }
  return entry;
}

function joinUrl(base: string, rel: string): string {
  const fixed = repairVcslRelative(base, rel);
  if (fixed.startsWith("https://") || fixed.startsWith("http://") || !base) return fixed;
  try {
    return new URL(fixed, base.endsWith("/") ? base : `${base}/`).toString();
  } catch {
    return "";
  }
}

function isLocalSpec(spec: string): boolean {
  const trimmed = spec.trim();
  const low = trimmed.toLowerCase();
  if (low.startsWith("file:")) return true;
  if (readSource(trimmed, "").kind === "local") return true;
  return /^[a-z]:[\\/]/i.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("~/");
}

function parseBank(
  entry: unknown,
  effectiveBase: string,
  category?: SampleCategory,
  importLabel?: string,
  refused?: string[],
): Bank | null {
  const urls: string[] = [];
  const add = (base: string, item: unknown): boolean => {
    const u = typeof item === "string" ? joinUrl(base, item) : "";
    if (isAllowedSampleUrl(u)) return urls.push(u) > 0;
    refused?.push(u || String(item));
    return false;
  };
  if (typeof entry === "string") {
    add(effectiveBase, entry);
    return urls.length > 0 ? { urls, shownCount: 1, category, import: importLabel } : null;
  }
  if (Array.isArray(entry)) {
    for (const item of entry) add(effectiveBase, item);
    return urls.length > 0
      ? { urls, shownCount: urls.length, category, import: importLabel }
      : null;
  }
  if (entry && typeof entry === "object") {
    const obj = entry as Record<string, unknown>;
    const ownBase =
      typeof obj._base === "string" && obj._base ? expandBase(obj._base) : effectiveBase;
    const keys: string[] = [];
    let maxRun = 0;
    for (const [nk, val] of Object.entries(obj)) {
      if (nk.startsWith("_")) continue;
      let run = 0;
      if (typeof val === "string") {
        if (add(ownBase, val)) {
          keys.push(nk);
          run = 1;
        }
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (add(ownBase, item)) {
            keys.push(nk);
            run += 1;
          }
        }
      }
      if (run > maxRun) maxRun = run;
    }
    if (urls.length === 0) return null;
    return {
      urls,
      noteKeys: keys.length === urls.length ? keys : undefined,
      shownCount: Math.max(1, maxRun),
      category,
      import: importLabel,
      pitched: true,
    };
  }
  return null;
}

export function collectBankAliasPairs(
  object: Record<string, unknown>,
  out: [string, string][],
): void {
  for (const [canonical, value] of Object.entries(object)) {
    if (canonical.startsWith("_")) continue;
    if (typeof value === "string") {
      out.push([canonical, value]);
    } else if (Array.isArray(value)) {
      for (const alias of value) {
        if (typeof alias === "string") out.push([canonical, alias]);
      }
    }
  }
}

/** Adds the sounds of the aliases. The last alias of a name wins, and a sound that is there stays. */
export function expandBankAliases<T>(
  banks: Map<string, T>,
  aliases: readonly [string, string][],
): void {
  if (aliases.length === 0) return;
  const lookup = new Map<string, [number, string][]>();
  for (const [at, [canonical, alias]] of aliases.entries()) {
    const key = canonical.toLowerCase();
    const list = lookup.get(key) ?? [];
    list.push([at, alias]);
    lookup.set(key, list);
  }
  const expanded: [number, string, T][] = [];
  for (const [key, bank] of banks) {
    const sep = key.indexOf("_");
    if (sep <= 0) continue;
    const prefix = key.slice(0, sep).toLowerCase();
    const suffix = key.slice(sep + 1);
    const names = lookup.get(prefix);
    if (!names) continue;
    for (const [at, alias] of names) {
      expanded.push([at, `${alias}_${suffix}`.toLowerCase(), bank]);
    }
  }
  expanded.sort((a, b) => b[0] - a[0]);
  for (const [, key, bank] of expanded) {
    if (!banks.has(key)) banks.set(key, bank);
  }
}

// --- localStorage manifest cache with LRU eviction ---

function storage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function readIndex(store: Storage): IndexEntry[] {
  try {
    const raw = store.getItem(MANIFEST_INDEX);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is IndexEntry =>
        Array.isArray(e) &&
        typeof e[0] === "string" &&
        typeof e[1] === "number" &&
        typeof e[2] === "number",
    );
  } catch {
    return [];
  }
}

function writeIndex(store: Storage, entries: IndexEntry[]): void {
  try {
    store.setItem(MANIFEST_INDEX, JSON.stringify(entries));
  } catch {}
}

function readCachedManifest(url: string): string | null {
  const store = storage();
  if (!store) return null;
  try {
    const text = store.getItem(MANIFEST_PREFIX + url);
    if (text === null) return null;
    const idx = readIndex(store);
    const hit = idx.find((e) => e[0] === url);
    if (hit) {
      hit[1] = Date.now();
      writeIndex(store, idx);
    }
    return text;
  } catch {
    return null;
  }
}

function removeCachedManifest(url: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(MANIFEST_PREFIX + url);
    const idx = readIndex(store).filter((e) => e[0] !== url);
    writeIndex(store, idx);
  } catch {}
}

function writeCachedManifest(url: string, text: string, bytes: number): void {
  if (bytes > MAX_MANIFEST_CACHE_BYTES) return;
  const store = storage();
  if (!store) return;
  try {
    const idx = readIndex(store).filter((e) => e[0] !== url);
    idx.sort((a, b) => a[1] - b[1]);
    let total = idx.reduce((sum, e) => sum + e[2], 0);
    while (idx.length > 0 && total + bytes > MAX_MANIFEST_CACHE_BYTES) {
      const oldest = idx.shift() as IndexEntry;
      store.removeItem(MANIFEST_PREFIX + oldest[0]);
      total -= oldest[2];
    }
    for (;;) {
      try {
        store.setItem(MANIFEST_PREFIX + url, text);
        idx.push([url, Date.now(), bytes]);
        writeIndex(store, idx);
        return;
      } catch {
        const oldest = idx.shift();
        if (!oldest) return;
        store.removeItem(MANIFEST_PREFIX + oldest[0]);
      }
    }
  } catch {}
}

export function clearManifestCache(): void {
  const store = storage();
  if (!store) return;
  try {
    const idx = readIndex(store);
    for (const [url] of idx) store.removeItem(MANIFEST_PREFIX + url);
    store.removeItem(MANIFEST_INDEX);
  } catch {}
}

export function manifestCacheStats(): { manifests: number; manifestBytes: number } {
  const store = storage();
  if (!store) return { manifests: 0, manifestBytes: 0 };
  const idx = readIndex(store);
  let manifestBytes = 0;
  for (const e of idx) manifestBytes += e[2];
  return { manifests: idx.length, manifestBytes };
}

function cmpAsciiCi(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al < bl) return -1;
  if (al > bl) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function labelOfSpec(spec: string): string {
  const trimmed = spec.trim();
  const gh = repoPageSource(trimmed);
  if (gh) return gh;
  return trimmed.length > 64 ? `${trimmed.slice(0, 61)}...` : trimmed;
}

function parseJsonObject(bytes: Uint8Array): { json: Record<string, unknown>; text: string } {
  const text = decoder.decode(bytes);
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("manifest must be a JSON object");
  }
  return { json: parsed as Record<string, unknown>, text };
}

function tagKey(name: string, bank?: Bank): string {
  return bank?.noteKeys?.length ? `${name}\0${bank.noteKeys.join(",")}` : name;
}

const wrap = (v: number, n: number): number => ((v % n) + n) % n;

/** The MIDI number of a note key such as `A0`, `Ds1` or `Bb4`. */
function midiOf(key: string): number {
  const [, step, marks, octave] = /^([a-g])([#sbf]*)(\d+)$/i.exec(key) ?? ["", "", "", ""];
  let midi = "c d ef g a b".indexOf(step.toLowerCase()) + 12 * (Number(octave) + 1);
  for (const mark of marks) midi += /[#s]/.test(mark) ? 1 : -1;
  return midi;
}

export function createSampleCatalog(
  notify?: (entries: [string, number][]) => void,
  onChange?: () => void,
  onFault?: (fault: string) => void,
) {
  const localNames = new Map<string, number>();
  let scoreRaw = makeLayer();
  const scoreLayer = makeLayer();
  const globalLayer = makeLayer();
  const defaultRaw = makeLayer();
  const defaultLayer = makeLayer();
  const gmFonts = new Map<string, string[]>();
  const gmLower = new Map<string, string>();
  let gmBase = "";
  let gmFontsPromise: Promise<void> | null = null;
  let gmStatus: SampleSourceReport["status"] = "loading";
  let gmDetail: string | undefined;

  let pin: SampleBanksPin | null = null;
  let pinPromise: Promise<SampleBanksPin | null> | null = null;
  let inlineLoaded = false;
  let defaultsPromise: Promise<void> | null = null;
  const loadedDefaults = new Map<
    string,
    { status: "ready" | "cached" | "failed" | "loading"; count: number; detail?: string }
  >();
  const defaultAliases = new Map<string, [string, string][]>();

  let globalRows: GlobalRow[] = [];
  const autoAliases = new Map<string, string>();
  let globalGen = 0;

  let scoreAliases: [string, string][] = [];
  let hadScoreLayer = false;
  /** The sources of the latest score, while they load. */
  let scoreNext = scoreRaw;
  /** The lists of the score that did not load. */
  const lost = new Set<string>();
  /** Each runs when the sources have changed. */
  const followers = new Set<() => void>();
  /** What the sources of the score did not bring. The app hears of each when it starts. */
  let faults = new Set<string>();
  /** The sources on their way. A name is unknown when none of them brings it. */
  let arriving: Promise<unknown> = Promise.resolve();

  const lastEmitted = new Map<string, string>();

  const effectiveEntries = (): Map<string, [string, number]> => {
    const merged = new Map<string, [string, number]>();
    const put = (name: string, tagged: string, count: number) => {
      if (!merged.has(name)) merged.set(name, [tagged, count]);
    };
    for (const [name, count] of localNames) put(name, name, count);
    for (const [name, bank] of scoreLayer.banks) put(name, tagKey(name, bank), bank.urls.length);
    for (const [name, bank] of globalLayer.banks) put(name, tagKey(name, bank), bank.urls.length);
    for (const [name, files] of gmFonts) put(name, name, files.length);
    for (const [name, bank] of defaultLayer.banks) put(name, tagKey(name, bank), bank.urls.length);
    return merged;
  };

  const emitDiff = (notifyUi = false): void => {
    const next = effectiveEntries();
    const diff: [string, number][] = [];
    for (const [name, [tagged, count]] of next) {
      const sig = `${tagged}\x01${count}`;
      if (lastEmitted.get(name) !== sig) {
        lastEmitted.set(name, sig);
        diff.push([tagged, count]);
      }
    }
    for (const name of [...lastEmitted.keys()]) {
      if (!next.has(name)) {
        lastEmitted.delete(name);
        diff.push([name, 0]);
      }
    }
    if (diff.length > 0) notify?.(diff);
    if (notifyUi) onChange?.();
    for (const follow of followers) follow();
  };

  const ingestIntoMap = (
    map: Record<string, unknown>,
    target: Map<string, Bank>,
    explicitBase?: string,
    fallbackBase?: string,
    category?: SampleCategory,
    importLabel?: string,
    refused?: string[],
  ): number => {
    const mapBase = typeof map._base === "string" && map._base ? map._base : "";
    const chosen = explicitBase || mapBase || fallbackBase || "";
    const effective = chosen ? expandBase(chosen) : "";
    let count = 0;
    for (const [key, value] of Object.entries(map)) {
      if (key.startsWith("_")) continue;
      const bank = parseBank(value, effective, category, importLabel, refused);
      if (bank) {
        target.set(key, bank);
        count += 1;
      }
    }
    return count;
  };

  const rebuildDefaultLayer = (): void => {
    clearLayer(defaultLayer);
    for (const [name, bank] of defaultRaw.banks) defaultLayer.banks.set(name, bank);
    const allAliases: [string, string][] = [];
    for (const pairs of defaultAliases.values()) allAliases.push(...pairs);
    expandBankAliases(defaultLayer.banks, allAliases);
    rebuildLower(defaultLayer);
  };

  const rebuildScoreLayer = (): void => {
    clearLayer(scoreLayer);
    for (const [name, bank] of scoreRaw.banks) scoreLayer.banks.set(name, bank);
    if (scoreAliases.length > 0) {
      // Score aliasBank expands against score, global, and default names matching Studio.
      const basis = new Map<string, Bank>();
      for (const [n, b] of defaultLayer.banks) basis.set(n, b);
      for (const [n, b] of globalLayer.banks) basis.set(n, b);
      for (const [n, b] of scoreLayer.banks) basis.set(n, b);
      const before = new Set(basis.keys());
      expandBankAliases(basis, scoreAliases);
      for (const [n, b] of basis) {
        if (!before.has(n) && !scoreLayer.banks.has(n)) scoreLayer.banks.set(n, b);
      }
    }
    rebuildLower(scoreLayer);
  };

  const rebuildGlobalLayer = (): void => {
    const flat = new Map<string, Bank>();
    const rows = [...globalRows].sort((a, b) => {
      const c = cmpAsciiCi(a.spec, b.spec);
      return c !== 0 ? c : a.row - b.row;
    });
    const usedAliases = new Set(autoAliases.values());
    for (const row of rows) {
      if (!row.enabled || row.status === "off" || row.status === "duplicate") continue;
      const names = [...row.banks.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const original of names) {
        const bank = row.banks.get(original);
        if (!bank) continue;
        const identity = `${row.spec}\0${original}`;
        const remembered = autoAliases.get(identity);
        let name: string;
        if (remembered && !flat.has(remembered)) {
          name = remembered;
        } else if (!flat.has(original)) {
          name = original;
        } else {
          let suffix = 1;
          for (;;) {
            const candidate = `${original}_${suffix}`;
            if (!flat.has(candidate) && !usedAliases.has(candidate)) {
              name = candidate;
              break;
            }
            suffix += 1;
          }
          autoAliases.set(identity, name);
          usedAliases.add(name);
        }
        flat.set(name, bank);
      }
    }
    globalLayer.banks = flat;
    rebuildLower(globalLayer);
    if (scoreAliases.length > 0) rebuildScoreLayer();
  };

  const ensurePin = (): Promise<SampleBanksPin | null> => {
    if (pin !== null) return Promise.resolve(pin);
    if (!pinPromise) {
      pinPromise = (async () => {
        try {
          const res = await fetch(new URL("sample-banks.json", import.meta.url));
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = (await res.json()) as SampleBanksPin;
          if (!data || !Array.isArray(data.sources)) throw new Error("invalid sample-banks.json");
          pin = data;
          if (!inlineLoaded && data.inline?.banks) {
            inlineLoaded = true;
            ingestIntoMap(
              data.inline.banks,
              defaultRaw.banks,
              data.inline.base,
              undefined,
              data.inline.category ?? "dirt",
            );
            rebuildDefaultLayer();
            emitDiff(true);
          }
          return pin;
        } catch {
          pinPromise = null;
          return null;
        }
      })();
    }
    return pinPromise;
  };

  const fetchJsonManifest = async (
    url: string,
    opts: { expectedSha?: string; force?: boolean; cache?: boolean } = {},
  ): Promise<{ json: Record<string, unknown>; cached: boolean }> => {
    if (!isAllowedSampleUrl(url)) throw new Error(BLOCKED_URL);
    const useCache = opts.cache !== false && !opts.force;
    if (useCache) {
      const cachedText = readCachedManifest(url);
      if (cachedText !== null) {
        try {
          if (opts.expectedSha) {
            const actual = await sha256Hex(encoder.encode(cachedText));
            if (actual !== opts.expectedSha) {
              removeCachedManifest(url);
            } else {
              const parsed = JSON.parse(cachedText) as Record<string, unknown>;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                return { json: parsed, cached: true };
              }
            }
          } else {
            const parsed = JSON.parse(cachedText) as Record<string, unknown>;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              return { json: parsed, cached: true };
            }
          }
        } catch {
          removeCachedManifest(url);
        }
      }
    }
    const bytes = await fetchCapped(url, MAX_MANIFEST_BYTES);
    if (opts.expectedSha) {
      const actual = await sha256Hex(bytes);
      if (actual !== opts.expectedSha) throw new Error("checksum mismatch");
    }
    const { json, text } = parseJsonObject(bytes);
    if (opts.cache !== false) writeCachedManifest(url, text, bytes.byteLength);
    return { json, cached: false };
  };

  const loadPinnedSource = async (src: PinnedSource, force = false): Promise<void> => {
    const prev = loadedDefaults.get(src.url);
    if (!force && prev && (prev.status === "ready" || prev.status === "cached")) return;
    loadedDefaults.set(src.url, { status: "loading", count: prev?.count ?? 0 });
    try {
      const { json, cached } =
        src.manifest && !force
          ? { json: src.manifest, cached: false }
          : await fetchJsonManifest(src.url, {
              expectedSha: src.sha256,
              force,
              cache: true,
            });
      if (src.base === null) {
        const pairs: [string, string][] = [];
        collectBankAliasPairs(json, pairs);
        defaultAliases.set(src.url, pairs);
        loadedDefaults.set(src.url, {
          status: cached ? "cached" : "ready",
          count: pairs.length,
        });
      } else {
        const added = ingestIntoMap(
          json,
          defaultRaw.banks,
          src.base,
          baseUrl(src.url),
          src.category ?? "other",
        );
        loadedDefaults.set(src.url, {
          status: cached ? "cached" : "ready",
          count: added,
        });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      loadedDefaults.set(src.url, { status: "failed", count: prev?.count ?? 0, detail });
    }
  };

  const ensureDefaults = (force = false): Promise<void> => {
    if (force) defaultsPromise = null;
    if (!defaultsPromise) {
      defaultsPromise = (async () => {
        const loadedPin = await ensurePin();
        if (!loadedPin) {
          defaultsPromise = null;
          return;
        }
        await Promise.all(loadedPin.sources.map((src) => loadPinnedSource(src, force)));
        rebuildDefaultLayer();
        if (scoreAliases.length > 0) rebuildScoreLayer();
        emitDiff(true);
        const allOk = loadedPin.sources.every((s) => {
          const st = loadedDefaults.get(s.url)?.status;
          return st === "ready" || st === "cached";
        });
        if (!allOk) defaultsPromise = null;
      })();
    }
    return defaultsPromise;
  };

  const ensureGmFonts = (): Promise<void> =>
    (gmFontsPromise ??= (async () => {
      gmStatus = "loading";
      gmDetail = undefined;
      try {
        const response = await fetch(new URL("gm-fonts.json", import.meta.url));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const json = (await response.json()) as {
          base?: string;
          fonts?: Record<string, string[]>;
        };
        if (typeof json.base !== "string" || !isAllowedSampleUrl(json.base)) {
          throw new Error("invalid gm-fonts.json");
        }
        gmBase = json.base.replace(/\/+$/, "");
        gmFonts.clear();
        gmLower.clear();
        for (const [name, files] of Object.entries(json.fonts ?? {})) {
          if (Array.isArray(files) && files.length > 0) {
            gmFonts.set(name, files);
            const low = name.toLowerCase();
            if (low !== name && !gmLower.has(low)) gmLower.set(low, name);
          }
        }
        gmStatus = "ready";
        emitDiff(true);
      } catch (error) {
        gmStatus = "failed";
        gmDetail = error instanceof Error ? error.message : String(error);
        gmFontsPromise = null;
      }
    })());

  const lookupRemote = (sound: string): [boolean, string[], string[]?] | null => {
    // Exact pass across layers: score -> global -> gm -> default.
    const sb = scoreLayer.banks.get(sound);
    if (sb) return [false, sb.urls, sb.noteKeys];
    const gb = globalLayer.banks.get(sound);
    if (gb) return [false, gb.urls, gb.noteKeys];
    const gf = gmFonts.get(sound);
    if (gf) return [true, gf];
    const db = defaultLayer.banks.get(sound);
    if (db) return [false, db.urls, db.noteKeys];

    // Case-folded pass across the same layer order.
    const low = sound.toLowerCase();
    const sf = findFolded(scoreLayer, low);
    if (sf) return [false, sf.urls, sf.noteKeys];
    const gbf = findFolded(globalLayer, low);
    if (gbf) return [false, gbf.urls, gbf.noteKeys];
    const gm = gmLower.get(low) ?? (gmFonts.has(low) ? low : undefined);
    if (gm) {
      const f = gmFonts.get(gm);
      if (f) return [true, f];
    }
    const df = findFolded(defaultLayer, low);
    if (df) return [false, df.urls, df.noteKeys];
    return null;
  };

  /** The file that the sources give a sound now: whether it is a font, its take and its address. */
  const lookup = (sound: string, rawVariant: number): [boolean, number, string] | null => {
    const [isFont, list] = lookupRemote(sound) ?? [false, []];
    if (list.length === 0) return null;
    const variant = wrap(rawVariant, list.length);
    return [isFont, variant, isFont ? `${gmBase}/${list[variant]}.js` : list[variant]];
  };

  /** The take `n` of a sound at MIDI note 36, where a sound with no note plays. */
  const takeOf = (sound: string, n: number): number => {
    const roots = lookupRemote(sound)?.[2]?.map(midiOf);
    if (!roots) return n;
    const away = roots.map((root) => Math.abs(root - 36));
    const first = away.indexOf(Math.min(...away));
    const next = roots.findIndex((root, at) => at > first && root !== roots[first]);
    return first + wrap(n, (next < 0 ? roots.length : next) - first);
  };

  const resolveSource = async (
    sound: string,
    rawVariant: number,
  ): Promise<[boolean, number, string] | null> => {
    const now = () => lookup(sound, rawVariant);
    if (now() === null && sound.toLowerCase().startsWith("gm_")) await ensureGmFonts();
    if (now() === null) await ensureDefaults();
    if (now() === null) await arriving;
    return now();
  };

  const noteFault =
    (known: ReadonlySet<string>) =>
    (source: string, reason: string): void => {
      const text = `${source}: ${reason}`;
      if (!known.has(text) && !faults.has(text)) onFault?.(text);
      faults.add(text);
    };

  /** The JSON file which a source of the score names. */
  const readScoreSource = async (
    source: string,
  ): Promise<{ json: Record<string, unknown>; url: string }> => {
    if (isLocalSpec(source)) throw new Error(LOCAL_SOURCE);
    const url = resolvePackShorthand(source, GITHUB_MANIFEST);
    if (isAllowedSampleUrl(url)) lost.add(url);
    const { json } = await fetchJsonManifest(url, { cache: true });
    lost.delete(url);
    return { json, url };
  };

  const applyScoreSpec = async (
    { source, baseUrl: base, synths }: SampleSpec,
    fault: (source: string, reason: string) => void,
    banks: Map<string, Bank>,
  ): Promise<void> => {
    if (synths) {
      for (const { name, id, play } of synths) {
        banks.set(name, { urls: [`sc:${id}`], shownCount: 1, noteKeys: play ? undefined : ["C4"] });
      }
      return;
    }
    const refused: string[] = [];
    if (typeof source === "string") {
      try {
        const { json, url } = await readScoreSource(source);
        const from = baseUrl(url);
        const added = ingestIntoMap(json, banks, base, from, "score", source, refused);
        if (added + refused.length === 0) fault(source, "brought no sounds");
      } catch (error) {
        // The other sources of the score stay intact.
        fault(source, errText(error));
      }
    } else if (source !== null && typeof source === "object" && !Array.isArray(source)) {
      const map = source as Record<string, unknown>;
      ingestIntoMap(map, banks, base, "", "score", undefined, refused);
    }
    const more = refused.length - 1;
    if (more >= 0) fault(more > 0 ? `${refused[0]} and ${more} more` : refused[0], BLOCKED_URL);
  };

  const registerSpecs = async (specs: readonly SampleSpec[]): Promise<void> => {
    if (specs.length === 0) return;
    hadScoreLayer = true;
    for (const spec of specs) await applyScoreSpec(spec, noteFault(faults), scoreRaw.banks);
    rebuildScoreLayer();
    emitDiff(true);
  };

  const setScoreSpecs = async (
    specs: readonly SampleSpec[],
    aliases?: readonly unknown[],
    rested?: number,
  ): Promise<void> => {
    const aliasList = aliases ?? [];
    if (!hadScoreLayer && specs.length === 0 && aliasList.length === 0) return;
    hadScoreLayer = specs.length > 0 || aliasList.length > 0;
    const layer = makeLayer();
    const pairs: [string, string][] = [];
    scoreNext = layer;
    lost.clear();
    const fault = noteFault(faults);
    faults = new Set();
    for (const spec of specs) await applyScoreSpec(spec, fault, layer.banks);
    for (const item of aliasList) {
      if (typeof item === "string") {
        try {
          collectBankAliasPairs((await readScoreSource(item)).json, pairs);
        } catch (error) {
          fault(item, errText(error));
        }
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        collectBankAliasPairs(item as Record<string, unknown>, pairs);
      }
    }
    // A list that comes late does not bring back the sources of an earlier score.
    if (scoreNext !== layer) return;
    scoreRaw = layer;
    scoreAliases = pairs;
    rebuildScoreLayer();
    emitDiff(true);
    if (lost.size === 0) return;
    const rest = nextRest(rested);
    setTimeout(() => {
      if (scoreNext === layer) void setScoreSpecs(specs, aliases, rest);
    }, rest);
  };

  const loadGlobalRow = async (
    row: GlobalRow,
    gen: number,
    force = false,
    rested?: number,
  ): Promise<void> => {
    if (!row.enabled || row.status === "off" || row.status === "duplicate" || !row.url) return;
    row.status = "loading";
    row.detail = undefined;
    try {
      const { json, cached } = await fetchJsonManifest(row.url, { force, cache: true });
      if (gen !== globalGen) return;
      const next = new Map<string, Bank>();
      const added = ingestIntoMap(json, next, undefined, baseUrl(row.url), "mine", row.spec);
      row.banks = next;
      row.status = cached ? "cached" : "ready";
      row.detail = added === 0 ? "brought no sounds" : undefined;
    } catch (error) {
      if (gen !== globalGen) return;
      row.status = "failed";
      row.detail = errText(error);
      if (row.detail === BLOCKED_URL) return;
      const rest = nextRest(rested);
      clearTimeout(row.retry);
      row.retry = setTimeout(async () => {
        if (gen !== globalGen || row.status !== "failed") return;
        await loadGlobalRow(row, gen, false, rest);
        if (gen !== globalGen) return;
        rebuildGlobalLayer();
        emitDiff(true);
      }, rest);
    }
  };

  const setGlobalSources = async (sources: readonly SampleSourceConfig[]): Promise<void> => {
    const gen = ++globalGen;
    const prevBySpec = new Map<string, GlobalRow>();
    for (const r of globalRows) prevBySpec.set(r.spec, r);

    const parsed: { spec: string; enabled: boolean; url?: string; local: boolean }[] = [];
    for (const s of sources) {
      const spec = typeof s.spec === "string" ? s.spec.trim() : "";
      if (!spec) continue;
      const local = isLocalSpec(spec);
      const url = local ? undefined : resolvePackShorthand(spec, GITHUB_MANIFEST);
      parsed.push({ spec, enabled: s.enabled !== false, url, local });
    }

    // Deduplicate rows that resolve to the same remote manifest URL; first enabled wins.
    const nextRows: GlobalRow[] = parsed.map((item, row) => {
      const prev = prevBySpec.get(item.spec);
      if (item.local) {
        return {
          row,
          spec: item.spec,
          enabled: item.enabled,
          status: item.enabled ? "failed" : "off",
          detail: item.enabled ? LOCAL_SOURCE : undefined,
          banks: new Map(),
        };
      }
      if (!item.url || !isAllowedSampleUrl(item.url)) {
        return {
          row,
          spec: item.spec,
          enabled: item.enabled,
          url: item.url,
          status: item.enabled ? "failed" : "off",
          detail: item.enabled ? BLOCKED_URL : undefined,
          banks: new Map(),
        };
      }
      if (!item.enabled) {
        return {
          row,
          spec: item.spec,
          enabled: false,
          url: item.url,
          status: "off",
          banks: prev?.banks ?? new Map(),
        };
      }
      const firstIdx = parsed.findIndex((other) => other.enabled && other.url === item.url);
      if (firstIdx >= 0 && firstIdx !== row) {
        return {
          row,
          spec: item.spec,
          enabled: true,
          url: item.url,
          owner: parsed[firstIdx].spec,
          status: "duplicate",
          detail: `same list as ${labelOfSpec(parsed[firstIdx].spec)}`,
          banks: new Map(),
        };
      }
      return {
        row,
        spec: item.spec,
        enabled: true,
        url: item.url,
        status: prev && prev.url === item.url && prev.banks.size > 0 ? prev.status : "loading",
        banks: prev && prev.url === item.url ? prev.banks : new Map(),
      };
    });

    globalRows = nextRows;
    rebuildGlobalLayer();
    emitDiff(true);

    await Promise.all(
      nextRows
        .filter((r) => r.enabled && r.url && r.status === "loading")
        .map((r) => loadGlobalRow(r, gen, false)),
    );
    if (gen !== globalGen) return;
    rebuildGlobalLayer();
    emitDiff(true);
  };

  const refreshSources = async (spec?: string): Promise<void> => {
    const gen = globalGen;
    if (spec !== undefined) {
      const target = spec.trim();
      const row = globalRows.find((r) => r.spec === target);
      if (row) {
        await loadGlobalRow(row, gen, true);
        if (gen !== globalGen) return;
        rebuildGlobalLayer();
        emitDiff(true);
        return;
      }
      const loadedPin = await ensurePin();
      const pinned = loadedPin?.sources.find((s) => s.name === target || s.url === target);
      if (pinned) {
        await loadPinnedSource(pinned, true);
        rebuildDefaultLayer();
        if (scoreAliases.length > 0) rebuildScoreLayer();
        emitDiff(true);
      }
      return;
    }
    await Promise.all([
      ensureDefaults(true),
      ...globalRows
        .filter((r) => r.enabled && r.url && r.status !== "duplicate")
        .map((r) => loadGlobalRow(r, gen, true)),
    ]);
    if (gen !== globalGen) return;
    rebuildGlobalLayer();
    emitDiff(true);
  };

  const allVariants = (): [string, number][] => [...effectiveEntries().values()];

  const entries = async (): Promise<SampleCatalogEntry[]> => {
    await Promise.all([ensureDefaults(), ensureGmFonts()]);
    const out: SampleCatalogEntry[] = [];
    const seen = new Set<string>();
    const push = (entry: SampleCatalogEntry) => {
      const low = entry.name.toLowerCase();
      if (seen.has(low)) return;
      seen.add(low);
      out.push(entry);
    };
    for (const [name, count] of localNames) {
      push({ name, count, kind: "local", category: "mine", origin: "local" });
    }
    for (const [name, bank] of scoreLayer.banks) {
      push({
        name,
        count: bank.shownCount,
        kind: "sample",
        category: "score",
        origin: "score",
        import: bank.import,
        pitched: bank.pitched,
      });
    }
    for (const [name, bank] of globalLayer.banks) {
      push({
        name,
        count: bank.shownCount,
        kind: "sample",
        category: "mine",
        origin: "global",
        import: bank.import,
        pitched: bank.pitched,
      });
    }
    for (const name of pin?.synths ?? [])
      push({ name, count: 1, kind: "synth", category: "synth" });
    for (const [name, files] of gmFonts) {
      push({
        name,
        count: files.length,
        kind: "gm",
        category: "gm",
        origin: "gm",
        pitched: true,
      });
    }
    for (const [name, bank] of defaultLayer.banks) {
      push({
        name,
        count: bank.shownCount,
        kind: "sample",
        category: bank.category ?? "other",
        origin: "default",
        pitched: bank.pitched,
      });
    }
    return out.sort((a, b) => cmpAsciiCi(a.name, b.name));
  };

  const sourceReports = async (): Promise<SampleSourceReport[]> => {
    const loadedPin = await ensurePin();
    const out: SampleSourceReport[] = [];
    for (const row of globalRows) {
      out.push({
        spec: row.spec,
        label: labelOfSpec(row.spec),
        url: row.url,
        enabled: row.enabled,
        shipped: false,
        status: row.status,
        count: row.banks.size,
        detail: row.detail,
        owner: row.owner,
        category: "mine",
      });
    }
    if (loadedPin) {
      for (const src of loadedPin.sources) {
        if (src.base === null) continue;
        const st = loadedDefaults.get(src.url);
        const hasCached = st === undefined && readCachedManifest(src.url) !== null;
        out.push({
          spec: src.url,
          label: src.name,
          url: src.url,
          enabled: true,
          shipped: true,
          status: st?.status ?? (hasCached ? "cached" : "loading"),
          count: st?.count ?? 0,
          detail: st?.detail,
          category: src.category ?? "other",
        });
      }
      if (loadedPin.inline?.banks) {
        out.push({
          spec: loadedPin.inline.base,
          label: "dirt-samples",
          url: loadedPin.inline.base,
          enabled: true,
          shipped: true,
          status: "ready",
          count: Object.keys(loadedPin.inline.banks).length,
          category: loadedPin.inline.category ?? "dirt",
        });
      }
    }
    out.push({
      spec: "gm-fonts.json",
      label: "gm soundfonts",
      enabled: true,
      shipped: true,
      status: gmFonts.size > 0 ? "ready" : gmStatus,
      count: gmFonts.size,
      detail: gmDetail,
      category: "gm",
    });
    return out;
  };

  /** Loads sources, and lets a lookup wait for them. */
  const arrives =
    <A extends unknown[]>(load: (...args: A) => Promise<void>) =>
    (...args: A): Promise<void> => {
      const loading = load(...args);
      arriving = Promise.allSettled([arriving, loading]);
      return loading;
    };

  /** Why no source holds a name: none has it, or a list did not load. */
  const unknownReason = (): string => {
    const missing = pin?.sources.find((src) => loadedDefaults.get(src.url)?.status === "failed");
    if (pin !== null && missing === undefined) return "unknown sound";
    return `unknown sound, the list ${missing?.name ?? "of the built-in banks"} did not load`;
  };

  return {
    followers,
    lookup,
    entries,
    /** Settles when no source is on its way. */
    arrived: () => arriving,
    registerSpecs: arrives(registerSpecs),
    setScoreSpecs: arrives(setScoreSpecs),
    setGlobalSources: arrives(setGlobalSources),
    refreshSources: arrives(refreshSources),
    sourceReports,
    resolveSource,
    takeOf,
    unknownReason,
    ensureDefaults,
    ensureGmFonts,
    variants: allVariants,
    get size() {
      return (
        scoreLayer.banks.size + globalLayer.banks.size + defaultLayer.banks.size + gmFonts.size
      );
    },
    registerLocal(sound: string, variant: number) {
      localNames.set(sound, Math.max(localNames.get(sound) ?? 0, variant + 1));
      emitDiff(true);
    },
    removeLocal(sound: string, variant?: number): number {
      const count = localNames.get(sound) ?? 0;
      if (!count || (variant !== undefined && (variant < 0 || variant >= count))) return 0;
      if (variant === undefined || count === 1) localNames.delete(sound);
      else localNames.set(sound, count - 1);
      emitDiff(true);
      return count;
    },
    clearLocal() {
      if (localNames.size === 0) return;
      localNames.clear();
      emitDiff(true);
    },
    localBanks(): { name: string; count: number }[] {
      return [...localNames.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => cmpAsciiCi(a.name, b.name));
    },
    clearRemoteCache() {
      clearManifestCache();
      loadedDefaults.clear();
      defaultsPromise = null;
    },
  };
}

export type SampleCatalog = ReturnType<typeof createSampleCatalog>;
