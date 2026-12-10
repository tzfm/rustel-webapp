// On-demand sample bank and General MIDI soundfont manager running strictly inside
// the isolated engine frame (never in the score Worker). Validates HTTPS URLs,
// parses webaudiofontdata zone tables without eval, decodes via AudioContext,
// releases AudioBuffers immediately, streams PCM in <=256 KiB chunks to the
// AudioWorklet, and enforces a 64 MiB LRU resident memory ceiling.

import type { SampleCatalogEntry } from "../protocol.ts";
import { errText } from "./bridge.ts";
import { DEFAULT_SOURCES, DIRT_BANKS, DIRT_BASE } from "./default-samples.ts";
import type { SampleSpec } from "./score/names.ts";

/** Hard resident PCM memory ceiling across all loaded samples and soundfonts (64 MiB). */
const MAX_RESIDENT_BYTES = 64 * 1024 * 1024;
/** Maximum single decoded sample PCM size matching dsp.wasm MAX_SAMPLE_FLOATS (16 MiB). */
const MAX_SINGLE_BYTES = 16 * 1024 * 1024;
/** Maximum single audio or soundfont fetch size (8 MiB). */
const MAX_FETCH_BYTES = 8 * 1024 * 1024;
/** Maximum manifest JSON fetch size (2 MiB). */
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
/** Maximum PCM floats transferred in one chunk (16K floats = 64 KiB) to avoid audio thread stalls. */
const CHUNK_FLOATS = 16_384;
/** Valid sample slot IDs in rustel-audio: 1..2047 (0 = bundled bd). */
const MAX_SLOT_ID = 2047;

export type SampleSlotState = "absent" | "loading" | "ready" | "failed";

export interface ReadySampleMeta {
  sound: string;
  variant: number;
  id: number;
  ds: number;
  sr: number;
  ch: number;
  bytes: number;
}

export interface FontZoneMeta {
  id: number;
  lo: number;
  hi: number;
  bd: number;
  ds: number;
  ls: number;
  le: number;
  hl: boolean;
}

export interface ReadyFontMeta {
  sound: string;
  variant: number;
  zones: FontZoneMeta[];
}

export interface OfflineSamplePcm {
  sound: string;
  variant: number;
  sr: number;
  ch: number;
  ds: number;
  pcm: Float32Array;
}

export interface OfflineFontPcm {
  sound: string;
  variant: number;
  zones: (Omit<FontZoneMeta, "id"> & { sr: number; ch: number; pcm: Float32Array })[];
}

export interface OfflineSamplesResult {
  samples: OfflineSamplePcm[];
  fonts: OfflineFontPcm[];
  variants: [string, number][];
}

export interface SampleManagerCallbacks {
  decode(bytes: ArrayBuffer): Promise<AudioBuffer>;
  targetSampleRate?: number;
  installToWorklet(
    id: number,
    sampleRate: number,
    channels: number,
    pcm: Float32Array,
    chunkSize: number,
  ): Promise<boolean> | boolean | undefined;
  evictFromWorklet(id: number): void;
  clearWorkletSamples(): void;
  notifyWorkersVariantsBatch(entries: [string, number][]): void;
  notifyWorkersReady(meta: ReadySampleMeta): void;
  notifyWorkersFontReady(meta: ReadyFontMeta): void;
  notifyWorkersState(sound: string, variant: number, state: "absent" | "loading" | "failed"): void;
  onStatus(
    sound: string,
    variant: number,
    state: "loading" | "ready" | "failed" | "evicted",
    detail?: string,
  ): void;
  onWaveform?(sound: string, variant: number, peaks: number[], durationSecs: number): void;
}

interface ResidentEntry {
  key: string;
  sound: string;
  variant: number;
  ids: number[];
  bytes: number;
  t: number;
}

interface RawFontZone {
  originalPitch?: number;
  keyRangeLow?: number;
  keyRangeHigh?: number;
  coarseTune?: number;
  fineTune?: number;
  sampleRate?: number;
  loopStart?: number;
  loopEnd?: number;
  file?: string;
  sample?: string;
}

const GH = "https://raw.githubusercontent.com/";
export const decoder = new TextDecoder();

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

async function fetchCapped(url: string, maxBytes: number): Promise<Uint8Array> {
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

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const body = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(body).set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", body);
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
};

/** Expands Strudel `github:owner/repo[/branch]` shorthands into raw GitHub HTTPS URLs. */
export function resolvePackShorthand(spec: string): string {
  if (!spec.startsWith("github:")) return spec;
  const [owner, repo, branch = "main", ...tail] = spec.slice(7).replace(/^\/+/, "").split("/");
  return owner && repo
    ? `${GH}${owner}/${repo}/${branch}/${tail.join("/") || "strudel.json"}`
    : spec;
}

function joinUrl(base: string, rel: string): string {
  if (rel.startsWith("https://") || !base) return rel;
  try {
    return new URL(rel, base.endsWith("/") ? base : `${base}/`).toString();
  } catch {
    return "";
  }
}

function extractInterleaved(buffer: AudioBuffer): { pcm: Float32Array; channels: number } {
  const frames = buffer.length;
  const l = buffer.getChannelData(0);
  if (buffer.numberOfChannels < 2) return { pcm: l.slice(), channels: 1 };
  const r = buffer.getChannelData(1);
  const pcm = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    pcm[i * 2] = l[i];
    pcm[i * 2 + 1] = r[i];
  }
  return { pcm, channels: 2 };
}

const decodeBase64Bytes = (b64: string): Uint8Array =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

const WAF_END_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\/\/[^\n]*|[[\]]/g;
const WAF_TOK_RE =
  /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|\/\/[^\n]*|([,{]\s*)([A-Za-z0-9_]+)(?=:)|(\d+(?:\.\d+)?(?:\s*[+-]\s*\d+(?:\.\d+)?)+)/g;

/** Single-pass webaudiofontdata `zones:[...]` parser -> JSON without eval. */
function parseWebAudioFontZones(text: string): RawFontZone[] {
  const start = text.indexOf("zones:[");
  if (start < 0) throw new Error("bad soundfont zones");
  const from = start + 6;
  WAF_END_RE.lastIndex = from;
  let depth = 0;
  let end = -1;
  for (let m = WAF_END_RE.exec(text); m !== null; m = WAF_END_RE.exec(text)) {
    if (m[0] === "[") depth += 1;
    else if (m[0] === "]" && --depth === 0) {
      end = m.index;
      break;
    }
  }
  if (end < from) throw new Error("bad soundfont zones");
  const json = text.slice(from, end + 1).replace(WAF_TOK_RE, (m, sq, dq, lead, key, expr) => {
    if (sq !== undefined) {
      return `"${sq.replace(/\\\\|\\'|"/g, (x: string) => (x === "\\'" ? "'" : x === '"' ? '\\"' : x))}"`;
    }
    if (dq !== undefined) return m;
    if (key !== undefined) return `${lead}"${key}"`;
    if (expr !== undefined) {
      let total = 0;
      for (const t of expr.replace(/\s+/g, "").split(/(?=[+-])/)) total += Number(t);
      return String(total);
    }
    return "";
  });
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed)) throw new Error("bad soundfont zones");
  return parsed as RawFontZone[];
}

export class SampleManager {
  syncWorker: () => void;
  variants: () => [string, number][];
  registerSpecs: (specs: readonly SampleSpec[]) => Promise<void>;
  requestBatch: (items: readonly [string, number][]) => void;
  offline: (
    items: readonly [string, number][],
    specs?: readonly SampleSpec[],
  ) => Promise<OfflineSamplesResult>;
  getCatalog: () => Promise<SampleCatalogEntry[]>;
  emitCachedWaveform: (sound: string, variant: number) => void;
  installLocalFile: (sound: string, variant: number, bytes: ArrayBuffer) => Promise<void>;
  clearAll: () => void;

  constructor(cb: SampleManagerCallbacks) {
    const catalog = new Map<string, string[]>();
    const noteKeys = new Map<string, string>();
    const gmFonts = new Map<string, string[]>();
    let gmBase = "";
    let gmFontsPromise: Promise<void> | null = null;
    const fetchedManifests = new Set<string>();
    let defaultsPromise: Promise<void> | null = null;
    const states = new Map<string, SampleSlotState>();
    const resident = new Map<string, ResidentEntry>();
    const readyMeta = new Map<string, ReadySampleMeta>();
    const readyFonts = new Map<string, ReadyFontMeta>();
    const waveforms = new Map<string, [number[], number]>();
    const localNames = new Map<string, number>();
    const localRaw = new Map<string, ArrayBuffer>();
    let localRawBytes = 0;
    let residentBytes = 0;
    let nextSlotId = 1;
    let freeSlotIds: number[] = [];
    let tick = 0;
    let epoch = 0;

    const tagKey = (k: string): string => {
      const nk = noteKeys.get(k);
      return nk ? `${k}\0${nk}` : k;
    };

    const emitVariantsBatch = (entries: Iterable<[string, number]>): void => {
      const out: [string, number][] = [];
      for (const [k, n] of entries) out.push([tagKey(k), n]);
      if (out.length > 0) cb.notifyWorkersVariantsBatch?.(out);
    };

    const fetchManifest = async (
      url: string,
      sha256?: string,
    ): Promise<Record<string, unknown> | null> => {
      if (!isAllowedSampleUrl(url) || fetchedManifests.has(url)) return null;
      fetchedManifests.add(url);
      try {
        const bytes = await fetchCapped(url, MAX_MANIFEST_BYTES);
        // A shipped pack must match its pin. A score map has no pin.
        if (sha256 !== undefined && (await sha256Hex(bytes)) !== sha256) {
          fetchedManifests.delete(url);
          console.warn(`sample manifest pin mismatch: ${url}`);
          return null;
        }
        const json = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;
        if (!json || typeof json !== "object") throw 0;
        return json;
      } catch {
        fetchedManifests.delete(url);
        return null;
      }
    };

    const ingestMap = (
      map: Record<string, unknown>,
      fallbackBase: string,
      outBatch?: Map<string, number>,
      pinnedBase?: string,
    ): void => {
      // A shipped pack uses the pin's base. A score map may name its own `_base`.
      const base = pinnedBase ?? (typeof map._base === "string" ? map._base : fallbackBase);
      const target = outBatch ?? new Map<string, number>();
      for (const [key, value] of Object.entries(map)) {
        if (key.startsWith("_")) continue;
        const list: string[] = [];
        const add = (item: unknown): boolean => {
          const u = typeof item === "string" ? joinUrl(base, item) : "";
          return Boolean(u && isAllowedSampleUrl(u) && list.push(u));
        };
        if (typeof value === "string") add(value);
        else if (Array.isArray(value)) for (const item of value) add(item);
        else if (value && typeof value === "object") {
          // A note map. One note may name several files. `n` picks inside that note.
          const noteList: string[] = [];
          const noteUrls: string[] = [];
          let ok = true;
          for (const [nk, item] of Object.entries(value as Record<string, unknown>)) {
            if (nk.startsWith("_")) continue;
            const files = typeof item === "string" ? [item] : Array.isArray(item) ? item : null;
            if (files === null || files.length === 0) {
              ok = false;
              break;
            }
            for (const file of files) {
              if (typeof file !== "string") {
                ok = false;
                break;
              }
              const u = joinUrl(base, file);
              if (!u || !isAllowedSampleUrl(u)) {
                ok = false;
                break;
              }
              noteUrls.push(u);
              noteList.push(nk);
            }
            if (!ok) break;
          }
          if (ok && noteUrls.length > 0) {
            catalog.set(key, noteUrls);
            noteKeys.set(key, noteList.join(","));
            target.set(key, noteUrls.length);
          }
          continue;
        }
        if (list.length > 0) {
          catalog.set(key, list);
          noteKeys.delete(key);
          target.set(key, list.length);
        }
      }
      if (outBatch === undefined) emitVariantsBatch(target);
    };

    const ingestFetched = (
      url: string,
      json: Record<string, unknown> | null,
      outBatch?: Map<string, number>,
    ): void => {
      if (json !== null) ingestMap(json, url.slice(0, url.lastIndexOf("/") + 1), outBatch);
    };

    const copyBank = (key: string, from: string, batch: Map<string, number>): void => {
      if (catalog.has(key)) return;
      const urls = catalog.get(from);
      if (urls === undefined) return;
      catalog.set(key, urls);
      const notes = noteKeys.get(from);
      if (notes !== undefined) noteKeys.set(key, notes);
      batch.set(key, urls.length);
    };

    // `RolandTR909_bd` also answers to `tr909_bd`. An existing name stays.
    const expandAliases = (
      aliases: readonly [string, string][],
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
      for (const [key, from] of copies) copyBank(key, from, batch);
    };

    // `RolandTR909_bd` also answers to `rolandtr909_bd`. The first spelling keeps the key.
    const expandCase = (batch: Map<string, number>): void => {
      const copies: [string, string][] = [];
      for (const key of catalog.keys()) {
        const low = key.toLowerCase();
        if (low !== key) copies.push([low, key]);
      }
      for (const [key, from] of copies) copyBank(key, from, batch);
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

    const ensureDefaults = (): Promise<void> =>
      (defaultsPromise ??= Promise.all(
        DEFAULT_SOURCES.map((source) => fetchManifest(source.url, source.sha256)),
      ).then((maps) => {
        const merged = new Map<string, number>();
        ingestMap(DIRT_BANKS, DIRT_BASE, merged, DIRT_BASE);
        const aliases: [string, string][] = [];
        maps.forEach((json, index) => {
          const source = DEFAULT_SOURCES[index];
          if (json === null) return;
          if (source.base === null) aliases.push(...readAliases(json));
          else ingestMap(json, source.base, merged, source.base);
        });
        expandAliases(aliases, merged);
        expandCase(merged);
        emitVariantsBatch(merged);
        if (fetchedManifests.size === 0) defaultsPromise = null;
      }));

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
          emitVariantsBatch(batch);
        } catch {
          gmFontsPromise = null;
        }
      })());

    const allocateSlotId = (): number | null =>
      freeSlotIds.pop() ?? (nextSlotId > MAX_SLOT_ID ? null : nextSlotId++);

    const releaseSlotIds = (ids: readonly number[]): void => {
      for (const id of ids) cb.evictFromWorklet(id);
      freeSlotIds.push(...ids);
    };

    const dropResident = (key: string, previous: ResidentEntry, release = true): void => {
      residentBytes = Math.max(0, residentBytes - previous.bytes);
      if (release) releaseSlotIds(previous.ids);
      resident.delete(key);
      readyMeta.delete(key);
      readyFonts.delete(key);
    };

    const evictToFit = (neededBytes: number): void => {
      while (residentBytes + neededBytes > MAX_RESIDENT_BYTES && resident.size > 0) {
        let oldest: ResidentEntry | undefined;
        for (const entry of resident.values()) {
          if (oldest === undefined || entry.t < oldest.t) oldest = entry;
        }
        if (oldest === undefined) break;
        dropResident(oldest.key, oldest);
        states.set(oldest.key, "absent");
        cb.notifyWorkersState(oldest.sound, oldest.variant, "absent");
        cb.onStatus(oldest.sound, oldest.variant, "evicted");
      }
    };

    const stageAndCommit = async (
      key: string,
      sound: string,
      variant: number,
      bytes: number,
      items: readonly { sr: number; ch: number; pcm: Float32Array }[],
      myEpoch: number,
    ): Promise<number[] | null> => {
      const previous = resident.get(key);
      let ids: number[] | null = null;
      if (previous !== undefined) {
        if (previous.ids.length === items.length) ids = previous.ids;
        dropResident(key, previous, ids === null);
      }
      evictToFit(bytes);
      if (ids === null) {
        ids = [];
        for (let i = 0; i < items.length; i += 1) {
          const id = allocateSlotId();
          if (id === null) {
            releaseSlotIds(ids);
            throw new Error("sample bank full");
          }
          ids.push(id);
        }
      }
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        const ok =
          myEpoch === epoch &&
          (await cb.installToWorklet(ids[i], it.sr, it.ch, it.pcm, CHUNK_FLOATS)) !== false;
        if (myEpoch !== epoch || !ok) {
          releaseSlotIds(ids);
          if (myEpoch !== epoch) return null;
          throw new Error("commit failed");
        }
      }
      resident.set(key, { key, sound, variant, ids, bytes, t: ++tick });
      residentBytes += bytes;
      states.set(key, "ready");
      return ids;
    };

    const markFailed = (sound: string, variant: number, key: string, detail?: string): void => {
      states.set(key, "failed");
      cb.notifyWorkersState(sound, variant, "failed");
      if (detail !== undefined) cb.onStatus(sound, variant, "failed", detail);
    };

    const beginLoad = (sound: string, variant: number, url: string): string | null => {
      const key = `${sound}:${variant}`;
      const current = states.get(key);
      if (current === "loading" || current === "ready") {
        const existing = resident.get(key);
        if (existing) existing.t = ++tick;
        return null;
      }
      if (!isAllowedSampleUrl(url)) {
        markFailed(sound, variant, key, "blocked URL");
        return null;
      }
      states.set(key, "loading");
      cb.notifyWorkersState(sound, variant, "loading");
      cb.onStatus(sound, variant, "loading");
      return key;
    };

    const decodeOne = async (raw: ArrayBuffer) => {
      const buf = await cb.decode(raw);
      const { pcm, channels: ch } = extractInterleaved(buf);
      if (pcm.byteLength > MAX_SINGLE_BYTES) throw new Error("size limit");
      return { pcm, ch, sr: buf.sampleRate, ds: buf.duration };
    };

    const wrap = (v: number, n: number): number => ((v % n) + n) % n;

    const sumBytes = (items: readonly { pcm: Float32Array }[]): number => {
      let n = 0;
      for (const it of items) n += it.pcm.byteLength;
      return n;
    };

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
      const urlsFor = (name: string): string[] | undefined => {
        const found = catalog.get(name);
        if (found !== undefined) return found;
        const low = name.toLowerCase();
        return low === name ? undefined : catalog.get(low);
      };
      let urls = urlsFor(sound);
      if (urls === undefined) {
        await ensureDefaults();
        urls = urlsFor(sound);
      }
      if (!urls || urls.length === 0) return null;
      const variant = wrap(rawVariant, urls.length);
      return [false, variant, urls[variant]];
    };

    const installDecoded = async (
      sound: string,
      variant: number,
      raw: ArrayBuffer,
      myEpoch = epoch,
    ): Promise<void> => {
      const key = `${sound}:${variant}`;
      const { pcm, ch, sr, ds } = await decodeOne(raw);
      if (myEpoch !== epoch) return;
      const bytes = pcm.byteLength;

      // Compute compact 96-bin peak waveform BEFORE installToWorklet transfers/detaches pcm.buffer.
      const n = pcm.length;
      const peaks = new Array<number>(96).fill(0);
      for (let b = 0; n > 0 && b < 96; b += 1) {
        const s0 = ((b * n) / 96) | 0;
        const s1 = Math.max(s0 + 1, Math.min(n, (((b + 1) * n) / 96) | 0));
        const stride = ((s1 - s0) >> 6) | 1;
        let maxAbs = 0;
        for (let k = s0; k < s1; k += stride) {
          const m = Math.abs(pcm[k]);
          if (m > maxAbs) maxAbs = m;
        }
        peaks[b] = Math.min(255, Math.round(maxAbs * 255));
      }

      const ids = await stageAndCommit(key, sound, variant, bytes, [{ sr, ch, pcm }], myEpoch);
      if (ids === null) return;
      const meta: ReadySampleMeta = { sound, variant, id: ids[0], ds, sr, ch, bytes };
      readyMeta.set(key, meta);
      cb.notifyWorkersReady(meta);
      cb.onStatus(sound, variant, "ready");
      if (waveforms.size >= 64) waveforms.delete(waveforms.keys().next().value as string);
      waveforms.set(key, [peaks, ds]);
      cb.onWaveform?.(sound, variant, peaks, ds);
    };

    type StagedZone = OfflineFontPcm["zones"][number];

    const decodeFontUrl = async (url: string): Promise<StagedZone[]> => {
      const rawZones = parseWebAudioFontZones(
        decoder.decode(await fetchCapped(url, MAX_FETCH_BYTES)),
      );
      const fin = (v: unknown): v is number => Number.isFinite(v);
      const num = (v: unknown, fallback = 0) => (fin(v) ? v : fallback);
      const decodedZones = await Promise.all(
        rawZones.map(async (z): Promise<StagedZone | null> => {
          if (!fin(z.originalPitch) || !fin(z.keyRangeLow) || !fin(z.keyRangeHigh)) return null;
          const zoneRate = Math.max(1, num(z.sampleRate, 44_100));
          const loopStartRaw = num(z.loopStart);
          const loopEndRaw = num(z.loopEnd);
          const rawStr = z.file ?? z.sample;
          if (typeof rawStr !== "string" || !rawStr) return null;
          let d: { pcm: Float32Array; ch: number; sr: number; ds: number };
          try {
            const b = decodeBase64Bytes(rawStr);
            if (typeof z.file === "string") {
              d = await decodeOne(b.buffer as ArrayBuffer);
            } else {
              const srcN = b.byteLength >> 1;
              const toRate = cb.targetSampleRate || zoneRate;
              const dstN = Math.max(1, Math.round((srcN * toRate) / zoneRate));
              if (!srcN || dstN * 4 > MAX_SINGLE_BYTES) return null;
              const i16 = new Int16Array(b.buffer, b.byteOffset, srcN);
              const pcm = new Float32Array(dstN);
              const step = srcN / dstN;
              const last = srcN - 1;
              for (let f = 0; f < dstN; f += 1) {
                const p = f * step;
                const i0 = p < last ? p | 0 : last;
                pcm[f] = (i16[i0] + (i16[i0 < last ? i0 + 1 : last] - i16[i0]) * (p - i0)) / 32_768;
              }
              d = { pcm, ch: 1, sr: toRate, ds: srcN / zoneRate };
            }
          } catch {
            return null;
          }
          const hl = loopStartRaw > 1 && loopStartRaw < loopEndRaw;
          return {
            lo: z.keyRangeLow,
            hi: z.keyRangeHigh,
            bd: z.originalPitch - 100 * num(z.coarseTune) - num(z.fineTune),
            ls: hl ? loopStartRaw / zoneRate : 0,
            le: hl ? loopEndRaw / zoneRate : 0,
            hl,
            ...d,
          };
        }),
      );
      const staged = decodedZones.filter((x): x is StagedZone => x !== null);
      if (staged.length === 0) throw new Error("bad soundfont zones");
      return staged;
    };

    const ensureLoaded = async (sound: string, rawVariant: number): Promise<void> => {
      const myEpoch = epoch;
      const src = await resolveSource(sound, rawVariant);
      if (src === null) {
        cb.notifyWorkersState(sound, rawVariant, "failed");
        return;
      }
      const [isFont, variant, url] = src;
      const key = beginLoad(sound, variant, url);
      if (key === null) return;
      try {
        if (isFont) {
          const staged = await decodeFontUrl(url);
          if (myEpoch !== epoch) return;
          const totalBytes = sumBytes(staged);
          if (totalBytes > MAX_RESIDENT_BYTES) throw new Error("size limit");
          const ids = await stageAndCommit(key, sound, variant, totalBytes, staged, myEpoch);
          if (ids === null) return;
          const zones: FontZoneMeta[] = staged.map(({ sr: _s, ch: _c, pcm: _p, ...meta }, i) => ({
            id: ids[i],
            ...meta,
          }));
          const meta: ReadyFontMeta = { sound, variant, zones };
          readyFonts.set(key, meta);
          cb.notifyWorkersFontReady(meta);
          cb.onStatus(sound, variant, "ready", `${zones.length} zones`);
        } else {
          const bytes = await fetchCapped(url, MAX_FETCH_BYTES);
          if (myEpoch === epoch) {
            await installDecoded(sound, variant, bytes.buffer as ArrayBuffer, myEpoch);
          }
        }
      } catch (error) {
        if (myEpoch === epoch) markFailed(sound, variant, key, errText(error));
      }
    };

    const allVariants = (): [string, number][] => {
      const out: [string, number][] = [];
      for (const [k, u] of catalog) out.push([tagKey(k), u.length]);
      for (const [k, f] of gmFonts) out.push([tagKey(k), f.length]);
      for (const [k, n] of localNames) if (!catalog.has(k)) out.push([tagKey(k), n]);
      return out;
    };

    this.variants = allVariants;

    this.syncWorker = (): void => {
      const out = allVariants();
      if (out.length > 0) cb.notifyWorkersVariantsBatch(out);
      for (const meta of readyMeta.values()) cb.notifyWorkersReady(meta);
      for (const font of readyFonts.values()) cb.notifyWorkersFontReady(font);
    };

    this.registerSpecs = async (specs: readonly SampleSpec[]): Promise<void> => {
      for (const spec of specs) {
        if (typeof spec.source === "string") {
          const url = resolvePackShorthand(spec.source);
          ingestFetched(url, await fetchManifest(url));
        } else if (spec.source !== null && typeof spec.source === "object") {
          ingestMap(spec.source as Record<string, unknown>, spec.baseUrl ?? "");
        }
      }
    };

    this.requestBatch = (items: readonly [string, number][]): void => {
      for (const [sound, variant] of items) void ensureLoaded(sound, variant);
    };

    this.offline = async (
      items: readonly [string, number][],
      specs?: readonly SampleSpec[],
    ): Promise<OfflineSamplesResult> => {
      const before = catalog.size + gmFonts.size;
      if (specs?.length) await this.registerSpecs(specs);
      const samples: OfflineSamplePcm[] = [];
      const fonts: OfflineFontPcm[] = [];
      let total = 0;
      const seen = new Set<string>();
      const fit = (bytes: number): boolean => {
        if (total + bytes > MAX_RESIDENT_BYTES) return false;
        total += bytes;
        return true;
      };
      const addSample = async (sound: string, variant: number, raw: ArrayBuffer) => {
        const d = await decodeOne(raw);
        if (fit(d.pcm.byteLength)) samples.push({ sound, variant, ...d });
      };
      await Promise.all(
        items.map(async ([sound, rawVariant]) => {
          const dk = `${sound}:${rawVariant}`;
          if (seen.has(dk)) return;
          seen.add(dk);
          try {
            const local = localRaw.get(dk);
            if (local) return await addSample(sound, rawVariant, local.slice(0));
            const src = await resolveSource(sound, rawVariant);
            if (!src || !isAllowedSampleUrl(src[2])) return;
            const [isFont, variant, url] = src;
            if (isFont) {
              const zones = await decodeFontUrl(url);
              if (fit(sumBytes(zones))) fonts.push({ sound, variant, zones });
            } else {
              await addSample(
                sound,
                variant,
                (await fetchCapped(url, MAX_FETCH_BYTES)).buffer as ArrayBuffer,
              );
            }
          } catch {}
        }),
      );
      return {
        samples,
        fonts,
        variants: specs?.length || catalog.size + gmFonts.size !== before ? allVariants() : [],
      };
    };

    // Studio counts the files of one note, not every note in the bank.
    const shownVariantCount = (name: string, urls: readonly string[]): number => {
      const notes = noteKeys.get(name);
      if (notes === undefined) return urls.length;
      let max = 0;
      let run = 0;
      let prev = "";
      for (const note of notes.split(",")) {
        run = note === prev ? run + 1 : 1;
        prev = note;
        if (run > max) max = run;
      }
      return max > 0 ? max : urls.length;
    };

    this.getCatalog = async (): Promise<SampleCatalogEntry[]> => {
      await Promise.all([ensureDefaults(), ensureGmFonts()]);
      const entries: SampleCatalogEntry[] = [];
      const push = (name: string, count: number, kind: SampleCatalogEntry["kind"]) =>
        entries.push({ name, count, kind });
      // A lowercase copy of a mixed-case bank is only a lookup spelling.
      // Studio leaves it out of the sample list.
      const lookupCopies = new Set<string>();
      for (const [name, urls] of catalog) {
        const low = name.toLowerCase();
        if (low !== name && catalog.get(low) === urls) lookupCopies.add(low);
      }
      for (const [name, count] of localNames) push(name, count, "local");
      for (const [name, urls] of catalog)
        if (!localNames.has(name) && !lookupCopies.has(name))
          push(name, shownVariantCount(name, urls), "sample");
      for (const [name, files] of gmFonts) push(name, files.length, "gm");
      return entries.sort((a, b) => +(a.name > b.name) - +(a.name < b.name));
    };

    this.emitCachedWaveform = (sound: string, variant: number): void => {
      const cached = waveforms.get(`${sound}:${variant}`);
      if (cached !== undefined) cb.onWaveform?.(sound, variant, cached[0], cached[1]);
    };

    this.installLocalFile = async (
      sound: string,
      variant: number,
      bytes: ArrayBuffer,
    ): Promise<void> => {
      const clean = sound.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "local";
      const v = Math.max(0, variant | 0);
      const lk = `${clean}:${v}`;
      const raw = bytes.byteLength <= MAX_FETCH_BYTES >> 1 ? bytes.slice(0) : null;
      await installDecoded(clean, v, bytes);
      if (raw) {
        const delta = raw.byteLength - (localRaw.get(lk)?.byteLength ?? 0);
        if (localRawBytes + delta <= MAX_SINGLE_BYTES) {
          localRawBytes += delta;
          localRaw.set(lk, raw);
        }
      }
      localNames.set(clean, Math.max(localNames.get(clean) ?? 0, v + 1));
    };

    this.clearAll = (): void => {
      epoch += 1;
      for (const m of [resident, readyMeta, readyFonts, waveforms, localNames, localRaw, states]) {
        m.clear();
      }
      localRawBytes = residentBytes = 0;
      nextSlotId = 1;
      freeSlotIds = [];
      cb.clearWorkletSamples();
    };
  }
}
