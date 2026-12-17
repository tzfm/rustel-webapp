// Sample names, pack manifests and source URLs. The editor can list sounds without loading PCM.
import type { SampleCatalogEntry } from "../protocol.ts";
import { type Bank, isAllowedSampleUrl, parseBank } from "./sample-bank.ts";
import type { SampleSpec } from "./score/names.ts";

export { isAllowedSampleUrl };

/** Maximum manifest JSON fetch size (2 MiB). */
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const GH = "https://raw.githubusercontent.com/";
interface Defaults {
  synths: string[];
  banks: Record<string, Bank>;
  links: [string, string][];
}

export const decoder = new TextDecoder();

export async function fetchCapped(url: string, maxBytes: number): Promise<Uint8Array> {
  const res = await fetch(url, {
    mode: "cors",
    credentials: "omit",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  if (res.url && !isAllowedSampleUrl(res.url)) throw new Error("blocked URL");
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

/** Expands Strudel `github:owner/repo[/branch]` shorthands into raw GitHub HTTPS URLs. */
export function resolvePackShorthand(spec: string): string {
  if (!spec.startsWith("github:")) return spec;
  const [owner, repo, branch = "main", ...tail] = spec.slice(7).replace(/^\/+/, "").split("/");
  return owner && repo
    ? `${GH}${owner}/${repo}/${branch}/${tail.join("/") || "strudel.json"}`
    : spec;
}

export function createSampleCatalog(notify?: (entries: [string, number][]) => void) {
  const catalog = new Map<string, Bank>();
  const folded = new Map<string, Bank>();
  function put(name: string, bank: Bank) {
    catalog.set(name, bank);
    folded.set(name.toLowerCase(), bank);
  }
  let synths: string[] = [];
  const gmFonts = new Map<string, string[]>();
  let gmBase = "";
  let gmFontsPromise: Promise<void> | null = null;
  const fetchedManifests = new Set<string>();
  let defaultsPromise: Promise<void> | null = null;
  const localNames = new Map<string, number>();

  const tagKey = (k: string): string => {
    const keys = localNames.has(k) ? undefined : catalog.get(k)?.keys;
    return keys ? `${k}\0${keys.join(",")}` : k;
  };

  const fetchManifest = async (url: string): Promise<Record<string, unknown> | null> => {
    if (!isAllowedSampleUrl(url) || fetchedManifests.has(url)) return null;
    fetchedManifests.add(url);
    try {
      const json = JSON.parse(decoder.decode(await fetchCapped(url, MAX_MANIFEST_BYTES))) as Record<
        string,
        unknown
      >;
      if (!json || typeof json !== "object") throw 0;
      return json;
    } catch {
      fetchedManifests.delete(url);
      return null;
    }
  };

  let revision = 0;
  const ingestMap = (map: Record<string, unknown>, fallbackBase: string): void => {
    const base = typeof map._base === "string" ? map._base : fallbackBase;
    const batch: [string, number][] = [];
    for (const [name, value] of Object.entries(map)) {
      if (name.startsWith("_")) continue;
      const bank = parseBank(value, base, "score");
      if (!bank) continue;
      revision++;
      put(name, bank);
      if (!localNames.has(name)) batch.push([tagKey(name), bank.files.length]);
    }
    if (batch.length) notify?.(batch);
  };

  const ensureDefaults = (): Promise<void> =>
    (defaultsPromise ??= (async () => {
      try {
        const response = await fetch(new URL("banks.json", import.meta.url));
        if (!response.ok) throw Error();
        const data: Defaults = await response.json();
        synths = data.synths;
        for (const [alias, source] of data.links) data.banks[alias] = data.banks[source];
        const batch: [string, number][] = [];
        for (const [name, bank] of Object.entries(data.banks)) {
          if (catalog.has(name)) continue;
          put(name, bank);
          if (!localNames.has(name)) batch.push([tagKey(name), bank.files.length]);
        }
        notify?.(batch);
      } catch {
        defaultsPromise = null;
      }
    })());

  const ensureGmFonts = (): Promise<void> =>
    (gmFontsPromise ??= (async () => {
      try {
        const response = await fetch(new URL("gm-fonts.json", import.meta.url));
        if (!response.ok) throw 0;
        const json = (await response.json()) as {
          base?: string;
          fonts?: Record<string, string[]>;
        };
        if (typeof json.base !== "string" || !isAllowedSampleUrl(json.base)) throw 0;
        gmBase = json.base.replace(/\/+$/, "");
        const batch: [string, number][] = [];
        for (const [name, files] of Object.entries(json.fonts ?? {})) {
          if (Array.isArray(files) && files.length > 0) {
            gmFonts.set(name, files);
            batch.push([name, files.length]);
          }
        }
        notify?.(batch);
      } catch {
        gmFontsPromise = null;
      }
    })());

  const wrap = (v: number, n: number): number => ((v % n) + n) % n;

  const resolveSource = async (
    sound: string,
    rawVariant: number,
  ): Promise<[boolean, number, string] | null> => {
    if (sound.startsWith("gm_") && !catalog.has(sound)) {
      await ensureGmFonts();
      const files = gmFonts.get(sound);
      if (files && files.length > 0) {
        const variant = wrap(rawVariant, files.length);
        return [true, variant, `${gmBase}/${files[variant]}.js`];
      }
    }
    if (!catalog.has(sound)) await ensureDefaults();
    const bank = catalog.get(sound) ?? folded.get(sound.toLowerCase());
    if (!bank) return null;
    if (!catalog.has(sound))
      notify?.([[bank.keys ? `${sound}\0${bank.keys.join(",")}` : sound, bank.files.length]]);
    const variant = wrap(rawVariant, bank.files.length);
    return [false, variant, bank.files[variant]];
  };

  const allVariants = (): [string, number][] => {
    const out: [string, number][] = [];
    for (const [k, bank] of catalog)
      if (!localNames.has(k)) out.push([tagKey(k), bank.files.length]);
    for (const [k, f] of gmFonts)
      if (!catalog.has(k) && !localNames.has(k)) out.push([k, f.length]);
    for (const [k, n] of localNames) out.push([k, n]);
    return out;
  };

  const registerSpecs = async (specs: readonly SampleSpec[]) => {
    const before = revision;
    for (const spec of specs) {
      if (typeof spec.source === "string") {
        const url = resolvePackShorthand(spec.source);
        const map = await fetchManifest(url);
        if (map) ingestMap(map, url.slice(0, url.lastIndexOf("/") + 1));
      } else if (spec.source !== null && typeof spec.source === "object") {
        ingestMap(spec.source as Record<string, unknown>, spec.baseUrl ?? "");
      }
    }
    return before !== revision;
  };

  const entries = async (): Promise<SampleCatalogEntry[]> => {
    await Promise.all([ensureDefaults(), ensureGmFonts()]);
    const rows: SampleCatalogEntry[] = [];
    const free = (name: string) => !localNames.has(name) && !catalog.has(name);
    for (const name of synths)
      if (free(name)) rows.push({ name, count: 1, kind: "synth", category: "synth" });
    for (const [name, { count, category }] of catalog)
      if (!localNames.has(name)) rows.push({ name, count, category, kind: "sample" });
    for (const [name, files] of gmFonts)
      if (free(name)) rows.push({ name, count: files.length, kind: "gm", category: "gm" });
    for (const [name, count] of localNames)
      rows.push({ name, count, kind: "local", category: "mine" });
    return rows;
  };

  return {
    entries,
    registerSpecs,
    resolveSource,
    variants: allVariants,
    get size() {
      return catalog.size + gmFonts.size;
    },
    registerLocal(sound: string, variant: number) {
      const count = Math.max(localNames.get(sound) ?? 0, variant + 1);
      localNames.set(sound, count);
      notify?.([[sound, count]]);
    },
    removeLocal(sound: string, variant: number) {
      const count = localNames.get(sound) ?? 0;
      if (!Number.isInteger(variant) || variant < 0 || variant >= count) return 0;
      if (count > 1) localNames.set(sound, count - 1);
      else localNames.delete(sound);
      notify?.([
        [
          tagKey(sound),
          localNames.get(sound) ??
            catalog.get(sound)?.files.length ??
            gmFonts.get(sound)?.length ??
            0,
        ],
      ]);
      return count;
    },
    clearLocal() {
      localNames.clear();
    },
  };
}
