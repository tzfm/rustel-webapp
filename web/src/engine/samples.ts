// On-demand sample bank and General MIDI soundfont manager running strictly inside
// the isolated engine frame (never in the score Worker). Validates HTTPS URLs,
// parses webaudiofontdata zone tables without eval, decodes via AudioContext,
// releases AudioBuffers immediately, streams PCM in <=256 KiB chunks to the
// AudioWorklet, and enforces a 64 MiB LRU resident memory ceiling.

import type { SampleCatalogEntry } from "../protocol.ts";
import { errText } from "./bridge.ts";
import type { SampleSpec } from "./score/names.ts";

/** Hard resident PCM memory ceiling across all loaded samples and soundfonts (64 MiB). */
const MAX_RESIDENT_BYTES = 64 * 1024 * 1024;
/** Maximum single decoded sample PCM size matching dsp.wasm MAX_SAMPLE_FLOATS (16 MiB). */
const MAX_SINGLE_BYTES = 16 * 1024 * 1024;
/** Maximum single audio or soundfont fetch size (8 MiB). */
const MAX_FETCH_BYTES = 8 * 1024 * 1024;
/** Maximum manifest JSON fetch size (2 MiB). */
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
/** Maximum PCM floats transferred in one chunk (64K floats = 256 KiB). */
const CHUNK_FLOATS = 65_536;
/** Valid sample slot IDs in rustel-audio: 1..2047 (0 = bundled bd). */
const MAX_SLOT_ID = 2047;

export type SampleSlotState = "absent" | "loading" | "ready" | "failed";

export interface ReadySampleMeta {
  sound: string;
  variant: number;
  id: number;
  durationSecs: number;
  sampleRate: number;
  channels: number;
  bytes: number;
}

export interface FontZoneMeta {
  id: number;
  keyLo: number;
  keyHi: number;
  baseDetune: number;
  durationSecs: number;
  loopStart: number;
  loopEnd: number;
  hasLoop: boolean;
}

export interface ReadyFontMeta {
  sound: string;
  variant: number;
  zones: FontZoneMeta[];
}

export interface OfflineSamplePcm {
  sound: string;
  variant: number;
  sampleRate: number;
  channels: number;
  durationSecs: number;
  pcm: Float32Array;
}

export interface OfflineFontPcm {
  sound: string;
  variant: number;
  zones: (Omit<FontZoneMeta, "id"> & { sampleRate: number; channels: number; pcm: Float32Array })[];
}

export interface OfflineSamplesResult {
  samples: OfflineSamplePcm[];
  fonts: OfflineFontPcm[];
  variants: [string, number][];
}

export interface SampleManagerCallbacks {
  decode(bytes: ArrayBuffer): Promise<AudioBuffer>;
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
  lastUsed: number;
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
const DOUGH = `${GH}felixroos/dough-samples/main/`;
const DEFAULT_PACKS: readonly string[] = [
  `${GH}tidalcycles/Dirt-Samples/master/strudel.json`,
  `${DOUGH}tidal-drum-machines.json`,
  `${GH}tidalcycles/uzu-drumkit/main/strudel.json`,
  `${DOUGH}piano.json`,
  `${DOUGH}vcsl.json`,
];
const decoder = new TextDecoder();
const SIMPLE_REL_RE = /^[A-Za-z0-9_][A-Za-z0-9._/% -]*$/;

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
  return (
    host !== "localhost" &&
    !host.endsWith(".localhost") &&
    !host.endsWith(".local") &&
    !host.startsWith("[") &&
    !/^\d+\.\d+\.\d+\.\d+$/.test(host) &&
    host.includes(".")
  );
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

/** Expands Strudel `github:owner/repo[/branch]` shorthands into raw GitHub HTTPS URLs. */
export function resolvePackShorthand(spec: string): string {
  if (!spec.startsWith("github:")) return spec;
  const [owner, repo, branch = "main", ...tail] = spec.slice(7).replace(/^\/+/, "").split("/");
  return owner && repo
    ? `${GH}${owner}/${repo}/${branch}/${tail.join("/") || "strudel.json"}`
    : spec;
}

function joinUrl(base: string, rel: string): string {
  if (rel.startsWith("https://")) return rel;
  if (base === "") return rel;
  try {
    return new URL(rel, base.endsWith("/") ? base : `${base}/`).toString();
  } catch {
    return "";
  }
}

function extractInterleaved(buffer: AudioBuffer): { pcm: Float32Array; channels: number } {
  const frames = buffer.length;
  const ch = buffer.numberOfChannels >= 2 ? 2 : 1;
  const pcm = new Float32Array(frames * ch);
  if (ch === 1) {
    pcm.set(buffer.getChannelData(0));
  } else {
    const l = buffer.getChannelData(0);
    const r = buffer.getChannelData(1);
    for (let i = 0; i < frames; i += 1) {
      pcm[i * 2] = l[i];
      pcm[i * 2 + 1] = r[i];
    }
  }
  return { pcm, channels: ch };
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

const WAF_KEY_RE = /\s*([A-Za-z0-9_]+):/y;
const WAF_EXPR_RE = /\d+(?:\.\d+)?((?:\s*[+-]\s*\d+(?:\.\d+)?)*)/y;

/** Single-pass webaudiofontdata `zones:[...]` parser -> JSON without eval.
 * Uses native `indexOf` jumps over large base64 strings and folds `a+b`/`a-b` inline. */
function parseWebAudioFontZones(text: string): RawFontZone[] {
  const start = text.indexOf("zones:[");
  const from = start + 6;
  if (start < 0) throw new Error("bad soundfont zones");
  const limit = text.length;

  const chunks: string[] = [];
  let segStart = from;
  let i = from;
  let depth = 0;
  let end = -1;
  const flush = (to: number) => {
    if (to > segStart) chunks.push(text.slice(segStart, to));
  };

  while (i < limit) {
    const c = text.charCodeAt(i);
    if (c === 39 || c === 34) {
      const q = c === 39 ? "'" : '"';
      let close = i + 1;
      for (;;) {
        close = text.indexOf(q, close);
        if (close < 0) {
          close = limit;
          break;
        }
        let bs = close;
        while (text.charCodeAt(bs - 1) === 92) bs -= 1;
        if (((close - bs) & 1) === 0) break;
        close += 1;
      }
      if (c === 39) {
        flush(i);
        chunks.push(
          '"',
          text
            .slice(i + 1, close)
            .replace(/\\\\|\\'|"/g, (m) => (m === "\\'" ? "'" : m === '"' ? '\\"' : m)),
          '"',
        );
        segStart = close + 1;
      }
      i = close + 1;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 47) {
      flush(i);
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? limit : nl;
      segStart = i;
      continue;
    }
    if (c === 91) depth += 1;
    else if (c === 93 && --depth === 0) {
      end = i;
      break;
    }
    if (c === 123 || c === 44) {
      WAF_KEY_RE.lastIndex = i + 1;
      const km = WAF_KEY_RE.exec(text);
      if (km !== null) {
        flush(WAF_KEY_RE.lastIndex - 1 - km[1].length);
        chunks.push('"', km[1], '"');
        segStart = WAF_KEY_RE.lastIndex - 1;
        i = WAF_KEY_RE.lastIndex;
        continue;
      }
    } else if (c >= 48 && c <= 57) {
      WAF_EXPR_RE.lastIndex = i;
      const em = WAF_EXPR_RE.exec(text);
      if (em !== null) {
        if (em[1] !== "") {
          let total = 0;
          for (const t of em[0].replace(/\s+/g, "").split(/(?=[+-])/)) total += Number(t);
          flush(i);
          chunks.push(String(total));
          segStart = WAF_EXPR_RE.lastIndex;
        }
        i = WAF_EXPR_RE.lastIndex;
        continue;
      }
    }
    i += 1;
  }
  if (end < from) throw new Error("bad soundfont zones");
  flush(end + 1);

  const parsed = JSON.parse(chunks.join("")) as unknown;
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

    const fetchManifest = async (url: string): Promise<Record<string, unknown> | null> => {
      if (!isAllowedSampleUrl(url) || fetchedManifests.has(url)) return null;
      fetchedManifests.add(url);
      try {
        const json = JSON.parse(
          decoder.decode(await fetchCapped(url, MAX_MANIFEST_BYTES)),
        ) as Record<string, unknown>;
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
    ): void => {
      const base = typeof map._base === "string" ? map._base : fallbackBase;
      const fastBase =
        base !== "" && !base.includes("?") && !base.includes("#") && isAllowedSampleUrl(base)
          ? base.endsWith("/")
            ? base
            : `${base}/`
          : "";
      const target = outBatch ?? new Map<string, number>();
      for (const [key, value] of Object.entries(map)) {
        if (key.startsWith("_")) continue;
        const list: string[] = [];
        const add = (item: unknown): boolean => {
          if (typeof item !== "string") return false;
          if (
            fastBase !== "" &&
            SIMPLE_REL_RE.test(item) &&
            !item.includes("/.") &&
            !item.includes("//")
          ) {
            list.push(fastBase + (item.includes(" ") ? item.replace(/ /g, "%20") : item));
            return true;
          }
          const u = joinUrl(base, item);
          if (!isAllowedSampleUrl(u)) return false;
          list.push(u);
          return true;
        };
        let keysCsv = "";
        if (typeof value === "string") {
          add(value);
        } else if (Array.isArray(value)) {
          for (const item of value) add(item);
        } else if (value !== null && typeof value === "object") {
          const ks: string[] = [];
          for (const [nk, item] of Object.entries(value as Record<string, unknown>)) {
            if (add(item)) ks.push(nk);
          }
          if (ks.length === list.length) keysCsv = ks.join(",");
        }
        if (list.length > 0) {
          catalog.set(key, list);
          if (keysCsv) noteKeys.set(key, keysCsv);
          else noteKeys.delete(key);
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

    const ensureDefaults = (): Promise<void> => {
      if (defaultsPromise === null) {
        defaultsPromise = Promise.all(DEFAULT_PACKS.map(fetchManifest)).then((maps) => {
          const merged = new Map<string, number>();
          maps.forEach((m, i) => {
            ingestFetched(DEFAULT_PACKS[i], m, merged);
          });
          emitVariantsBatch(merged);
          if (fetchedManifests.size === 0) defaultsPromise = null;
        });
      }
      return defaultsPromise;
    };

    const ensureGmFonts = (): Promise<void> => {
      if (gmFontsPromise === null) {
        gmFontsPromise = (async () => {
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
        })();
      }
      return gmFontsPromise;
    };

    const allocateSlotId = (): number | null => {
      const reused = freeSlotIds.pop();
      if (reused !== undefined) return reused;
      if (nextSlotId > MAX_SLOT_ID) return null;
      return nextSlotId++;
    };

    const releaseSlotIds = (ids: readonly number[]): void => {
      for (const id of ids) {
        cb.evictFromWorklet(id);
        freeSlotIds.push(id);
      }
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
          if (oldest === undefined || entry.lastUsed < oldest.lastUsed) oldest = entry;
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
      items: readonly { sampleRate: number; channels: number; pcm: Float32Array }[],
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
      const results = await Promise.all(
        items.map((it, i) =>
          cb.installToWorklet(ids[i], it.sampleRate, it.channels, it.pcm, CHUNK_FLOATS),
        ),
      );
      if (myEpoch !== epoch) return null;
      if (results.includes(false)) {
        releaseSlotIds(ids);
        throw new Error("commit failed");
      }
      resident.set(key, { key, sound, variant, ids, bytes, lastUsed: ++tick });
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
      const current = states.get(key) ?? "absent";
      if (current === "loading" || current === "ready") {
        const existing = resident.get(key);
        if (existing !== undefined) existing.lastUsed = ++tick;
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
      const { pcm, channels } = extractInterleaved(buf);
      if (pcm.byteLength > MAX_SINGLE_BYTES) throw new Error("size limit");
      return { pcm, channels, sampleRate: buf.sampleRate, durationSecs: buf.duration };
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
      let urls = catalog.get(sound);
      if (urls === undefined) {
        await ensureDefaults();
        urls = catalog.get(sound);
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
      const { pcm, channels, sampleRate, durationSecs } = await decodeOne(raw);
      if (myEpoch !== epoch) return;
      const bytes = pcm.byteLength;

      // Compute compact 96-bin peak waveform BEFORE installToWorklet transfers/detaches pcm.buffer.
      const bins = 96;
      const frames = Math.floor(pcm.length / channels);
      const peaks = new Array<number>(bins).fill(0);
      if (frames > 0) {
        const step = frames / bins;
        for (let b = 0; b < bins; b += 1) {
          const f0 = Math.floor(b * step);
          const f1 = Math.max(f0 + 1, Math.min(frames, Math.floor((b + 1) * step)));
          const stride = Math.max(1, (f1 - f0) >> 6) * channels;
          let maxAbs = 0;
          for (let k = f0 * channels; k < f1 * channels; k += stride) {
            let m = Math.abs(pcm[k]);
            if (channels === 2) m = Math.max(m, Math.abs(pcm[k + 1]));
            if (m > maxAbs) maxAbs = m;
          }
          peaks[b] = Math.min(255, Math.round(maxAbs * 255));
        }
      }

      const ids = await stageAndCommit(
        key,
        sound,
        variant,
        bytes,
        [{ sampleRate, channels, pcm }],
        myEpoch,
      );
      if (ids === null) return;
      const meta: ReadySampleMeta = {
        sound,
        variant,
        id: ids[0],
        durationSecs,
        sampleRate,
        channels,
        bytes,
      };
      readyMeta.set(key, meta);
      cb.notifyWorkersReady(meta);
      cb.onStatus(sound, variant, "ready");
      if (waveforms.size >= 64) {
        const oldest = waveforms.keys().next().value;
        if (oldest !== undefined) waveforms.delete(oldest);
      }
      waveforms.set(key, [peaks, durationSecs]);
      cb.onWaveform?.(sound, variant, peaks, durationSecs);
    };

    type StagedZone = OfflineFontPcm["zones"][number];

    const decodeFontUrl = async (url: string): Promise<StagedZone[]> => {
      const rawBytes = await fetchCapped(url, MAX_FETCH_BYTES);
      const rawZones = parseWebAudioFontZones(decoder.decode(rawBytes));
      const fin = (v: unknown): v is number => Number.isFinite(v);
      const num = (v: unknown, fallback = 0) => (fin(v) ? v : fallback);
      const decodedZones = await Promise.all(
        rawZones.map(async (z): Promise<StagedZone | null> => {
          if (!fin(z.originalPitch) || !fin(z.keyRangeLow) || !fin(z.keyRangeHigh)) return null;
          const coarse = num(z.coarseTune);
          const fine = num(z.fineTune);
          const zoneRate = Math.max(1, num(z.sampleRate, 44_100));
          const loopStartRaw = num(z.loopStart);
          const loopEndRaw = num(z.loopEnd);
          let pcm: Float32Array;
          let channels = 1;
          let sampleRate = zoneRate;
          let durationSecs = 0;
          const rawStr =
            typeof z.file === "string" ? z.file : typeof z.sample === "string" ? z.sample : null;
          if (rawStr === null) return null;
          try {
            const b = decodeBase64Bytes(rawStr);
            if (typeof z.file === "string") {
              ({ pcm, channels, sampleRate, durationSecs } = await decodeOne(
                b.buffer as ArrayBuffer,
              ));
            } else {
              const frames = b.byteLength >> 1;
              const i16 = new Int16Array(b.buffer, b.byteOffset, frames);
              pcm = new Float32Array(frames);
              for (let f = 0; f < frames; f += 1) pcm[f] = i16[f] * (1 / 32_768);
              if (pcm.byteLength > MAX_SINGLE_BYTES) return null;
              durationSecs = frames / sampleRate;
            }
          } catch {
            return null;
          }
          const hasLoop = loopStartRaw > 1 && loopStartRaw < loopEndRaw;
          return {
            keyLo: z.keyRangeLow,
            keyHi: z.keyRangeHigh,
            baseDetune: z.originalPitch - 100 * coarse - fine,
            durationSecs,
            loopStart: hasLoop ? loopStartRaw / zoneRate : 0,
            loopEnd: hasLoop ? loopEndRaw / zoneRate : 0,
            hasLoop,
            sampleRate,
            channels,
            pcm,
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
          const zones: FontZoneMeta[] = staged.map(
            ({ sampleRate: _s, channels: _c, pcm: _p, ...meta }, i) => ({ id: ids[i], ...meta }),
          );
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

    this.getCatalog = async (): Promise<SampleCatalogEntry[]> => {
      await Promise.all([ensureDefaults(), ensureGmFonts()]);
      const entries: SampleCatalogEntry[] = [];
      for (const [name, count] of localNames) entries.push({ name, count, kind: "local" });
      for (const [name, urls] of catalog) {
        if (!localNames.has(name)) entries.push({ name, count: urls.length, kind: "sample" });
      }
      for (const [name, files] of gmFonts) {
        entries.push({ name, count: Math.max(1, files.length), kind: "gm" });
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return entries;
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
      const clean =
        sound
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]/g, "") || "local";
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
      const prevCount = localNames.get(clean) ?? 0;
      if (v + 1 > prevCount) localNames.set(clean, v + 1);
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
