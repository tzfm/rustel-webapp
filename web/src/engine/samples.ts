// On-demand sample bank and General MIDI soundfont manager running strictly inside
// the isolated engine frame (never in the score Worker). Validates HTTPS URLs,
// parses webaudiofontdata zone tables without eval, decodes via AudioContext,
// releases AudioBuffers immediately, streams PCM in <=256 KiB chunks to the
// AudioWorklet, and enforces a 24 MiB LRU resident memory ceiling.

import type { SampleCatalogEntry } from "../protocol.ts";
import type { SampleSpec } from "./score/names.ts";

/** Hard resident PCM memory ceiling across all loaded samples and soundfonts (24 MiB). */
const MAX_RESIDENT_BYTES = 24 * 1024 * 1024;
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
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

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
    ? `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${tail.join("/") || "strudel.json"}`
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
  private readonly cb: SampleManagerCallbacks;
  private readonly catalog = new Map<string, string[]>();
  private readonly gmFonts = new Map<string, string[]>();
  private gmBase = "";
  private gmFontsPromise: Promise<void> | null = null;
  private readonly fetchedManifests = new Set<string>();
  private defaultsPromise: Promise<void> | null = null;
  private readonly states = new Map<string, SampleSlotState>();
  private readonly resident = new Map<string, ResidentEntry>();
  private readonly readyMeta = new Map<string, ReadySampleMeta>();
  private readonly readyFonts = new Map<string, ReadyFontMeta>();
  private readonly waveforms = new Map<string, { peaks: number[]; durationSecs: number }>();
  private readonly localNames = new Map<string, number>();
  private residentBytes = 0;
  private nextSlotId = 1;
  private freeSlotIds: number[] = [];
  private tick = 0;
  private epoch = 0;

  constructor(callbacks: SampleManagerCallbacks) {
    this.cb = callbacks;
  }

  private emitVariantsBatch(entries: [string, number][]): void {
    if (entries.length > 0) this.cb.notifyWorkersVariantsBatch(entries);
  }

  /** Replays known variant counts, ready samples, and ready fonts onto a freshly started Worker. */
  syncWorker(): void {
    const batch: [string, number][] = [];
    for (const [sound, urls] of this.catalog) {
      batch.push([sound, urls.length]);
    }
    for (const [sound, files] of this.gmFonts) {
      batch.push([sound, files.length]);
    }
    this.emitVariantsBatch(batch);
    for (const meta of this.readyMeta.values()) {
      this.cb.notifyWorkersReady(meta);
    }
    for (const font of this.readyFonts.values()) {
      this.cb.notifyWorkersFontReady(font);
    }
  }

  async registerSpecs(specs: readonly SampleSpec[]): Promise<void> {
    for (const spec of specs) {
      if (typeof spec.source === "string") {
        await this.loadManifestUrl(resolvePackShorthand(spec.source));
      } else if (spec.source !== null && typeof spec.source === "object") {
        this.ingestMap(spec.source as Record<string, unknown>, spec.baseUrl ?? "");
      }
    }
  }

  private async fetchManifest(url: string): Promise<Record<string, unknown> | null> {
    if (!isAllowedSampleUrl(url) || this.fetchedManifests.has(url)) return null;
    this.fetchedManifests.add(url);
    try {
      const json = JSON.parse(decoder.decode(await fetchCapped(url, MAX_MANIFEST_BYTES))) as Record<
        string,
        unknown
      >;
      if (!json || typeof json !== "object") throw 0;
      return json;
    } catch {
      this.fetchedManifests.delete(url);
      return null;
    }
  }

  private ingestFetched(url: string, json: Record<string, unknown> | null): void {
    if (json !== null) this.ingestMap(json, url.slice(0, url.lastIndexOf("/") + 1));
  }

  private async loadManifestUrl(url: string): Promise<void> {
    this.ingestFetched(url, await this.fetchManifest(url));
  }

  private ingestMap(map: Record<string, unknown>, fallbackBase: string): void {
    const base = typeof map._base === "string" ? map._base : fallbackBase;
    const batch: [string, number][] = [];
    for (const [key, value] of Object.entries(map)) {
      if (key.startsWith("_")) continue;
      const list: string[] = [];
      const add = (item: unknown) => {
        if (typeof item === "string") {
          const u = joinUrl(base, item);
          if (isAllowedSampleUrl(u)) list.push(u);
        }
      };
      if (typeof value === "string") {
        add(value);
      } else if (Array.isArray(value)) {
        for (const item of value) add(item);
      } else if (value !== null && typeof value === "object") {
        for (const item of Object.values(value as Record<string, unknown>)) add(item);
      }
      if (list.length > 0) {
        this.catalog.set(key, list);
        batch.push([key, list.length]);
      }
    }
    this.emitVariantsBatch(batch);
  }

  private ensureDefaults(): Promise<void> {
    if (this.defaultsPromise === null) {
      this.defaultsPromise = Promise.all(DEFAULT_PACKS.map((u) => this.fetchManifest(u))).then(
        (maps) => {
          maps.forEach((m, i) => {
            this.ingestFetched(DEFAULT_PACKS[i], m);
          });
          if (this.fetchedManifests.size === 0) this.defaultsPromise = null;
        },
      );
    }
    return this.defaultsPromise;
  }

  private ensureGmFonts(): Promise<void> {
    if (this.gmFontsPromise === null) {
      this.gmFontsPromise = (async () => {
        try {
          const response = await fetch(new URL("gm-fonts.json", import.meta.url));
          if (!response.ok) throw 0;
          const json = (await response.json()) as {
            base?: string;
            fonts?: Record<string, string[]>;
          };
          if (typeof json.base !== "string" || !isAllowedSampleUrl(json.base)) throw 0;
          this.gmBase = json.base.replace(/\/+$/, "");
          const batch: [string, number][] = [];
          for (const [name, files] of Object.entries(json.fonts ?? {})) {
            if (Array.isArray(files) && files.length > 0) {
              this.gmFonts.set(name, files);
              batch.push([name, files.length]);
            }
          }
          this.emitVariantsBatch(batch);
        } catch {
          this.gmFontsPromise = null;
        }
      })();
    }
    return this.gmFontsPromise;
  }

  /** Requests one or more `(sound, variant)` slots discovered during scheduling. */
  requestBatch(items: readonly [string, number][]): void {
    for (const [sound, variant] of items) {
      void this.ensureLoaded(sound, variant);
    }
  }

  private allocateSlotId(): number | null {
    const reused = this.freeSlotIds.pop();
    if (reused !== undefined) return reused;
    if (this.nextSlotId > MAX_SLOT_ID) return null;
    return this.nextSlotId++;
  }

  private releaseSlotIds(ids: readonly number[]): void {
    for (const id of ids) {
      this.cb.evictFromWorklet(id);
      this.freeSlotIds.push(id);
    }
  }

  private dropResident(key: string, previous: ResidentEntry, release = true): void {
    this.residentBytes = Math.max(0, this.residentBytes - previous.bytes);
    if (release) this.releaseSlotIds(previous.ids);
    this.resident.delete(key);
    this.readyMeta.delete(key);
    this.readyFonts.delete(key);
  }

  private evictToFit(neededBytes: number): void {
    while (this.residentBytes + neededBytes > MAX_RESIDENT_BYTES && this.resident.size > 0) {
      let oldest: ResidentEntry | undefined;
      for (const entry of this.resident.values()) {
        if (oldest === undefined || entry.lastUsed < oldest.lastUsed) oldest = entry;
      }
      if (oldest === undefined) break;
      this.dropResident(oldest.key, oldest);
      this.states.set(oldest.key, "absent");
      this.cb.notifyWorkersState(oldest.sound, oldest.variant, "absent");
      this.cb.onStatus(oldest.sound, oldest.variant, "evicted");
    }
  }

  private async stageAndCommit(
    key: string,
    sound: string,
    variant: number,
    bytes: number,
    items: readonly { sampleRate: number; channels: number; pcm: Float32Array }[],
    myEpoch: number,
  ): Promise<number[] | null> {
    const previous = this.resident.get(key);
    let ids: number[] | null = null;
    if (previous !== undefined) {
      if (previous.ids.length === items.length) ids = previous.ids;
      this.dropResident(key, previous, ids === null);
    }
    this.evictToFit(bytes);
    if (ids === null) {
      ids = [];
      for (let i = 0; i < items.length; i += 1) {
        const id = this.allocateSlotId();
        if (id === null) {
          this.releaseSlotIds(ids);
          throw new Error("sample bank full");
        }
        ids.push(id);
      }
    }
    const results = await Promise.all(
      items.map((it, i) =>
        this.cb.installToWorklet(ids[i], it.sampleRate, it.channels, it.pcm, CHUNK_FLOATS),
      ),
    );
    if (myEpoch !== this.epoch) return null;
    if (results.includes(false)) {
      this.releaseSlotIds(ids);
      throw new Error("commit failed");
    }
    this.resident.set(key, { key, sound, variant, ids, bytes, lastUsed: ++this.tick });
    this.residentBytes += bytes;
    this.states.set(key, "ready");
    return ids;
  }

  private markFailed(sound: string, variant: number, key: string, detail?: string): void {
    this.states.set(key, "failed");
    this.cb.notifyWorkersState(sound, variant, "failed");
    if (detail !== undefined) this.cb.onStatus(sound, variant, "failed", detail);
  }

  private beginLoad(sound: string, variant: number, url: string): string | null {
    const key = `${sound}:${variant}`;
    const current = this.states.get(key) ?? "absent";
    if (current === "loading" || current === "ready") {
      const existing = this.resident.get(key);
      if (existing !== undefined) existing.lastUsed = ++this.tick;
      return null;
    }
    if (!isAllowedSampleUrl(url)) {
      this.markFailed(sound, variant, key, "blocked URL");
      return null;
    }
    this.states.set(key, "loading");
    this.cb.notifyWorkersState(sound, variant, "loading");
    this.cb.onStatus(sound, variant, "loading");
    return key;
  }

  private async ensureLoaded(sound: string, rawVariant: number): Promise<void> {
    const myEpoch = this.epoch;
    if (sound.startsWith("gm_") && !this.catalog.has(sound)) {
      await this.ensureGmFonts();
      const files = this.gmFonts.get(sound);
      if (files !== undefined && files.length > 0) {
        await this.ensureFontLoaded(sound, rawVariant, files, myEpoch);
        return;
      }
    }

    let urls = this.catalog.get(sound);
    if (urls === undefined) {
      await this.ensureDefaults();
      urls = this.catalog.get(sound);
    }
    if (urls === undefined || urls.length === 0) {
      this.cb.notifyWorkersState(sound, rawVariant, "failed");
      return;
    }
    const variant = ((rawVariant % urls.length) + urls.length) % urls.length;
    const key = this.beginLoad(sound, variant, urls[variant]);
    if (key === null) return;
    try {
      const bytes = await fetchCapped(urls[variant], MAX_FETCH_BYTES);
      if (myEpoch === this.epoch) {
        await this.installDecoded(sound, variant, bytes.buffer as ArrayBuffer, myEpoch);
      }
    } catch (error) {
      if (myEpoch === this.epoch) this.markFailed(sound, variant, key, errText(error));
    }
  }

  private async ensureFontLoaded(
    sound: string,
    rawVariant: number,
    files: readonly string[],
    myEpoch = this.epoch,
  ): Promise<void> {
    const variant = ((rawVariant % files.length) + files.length) % files.length;
    const url = `${this.gmBase}/${files[variant]}.js`;
    const key = this.beginLoad(sound, variant, url);
    if (key === null) return;
    try {
      const rawBytes = await fetchCapped(url, MAX_FETCH_BYTES);
      if (myEpoch !== this.epoch) return;
      const rawZones = parseWebAudioFontZones(decoder.decode(rawBytes));

      interface StagedZone {
        keyLo: number;
        keyHi: number;
        baseDetune: number;
        durationSecs: number;
        loopStart: number;
        loopEnd: number;
        hasLoop: boolean;
        sampleRate: number;
        channels: number;
        pcm: Float32Array;
      }

      const fin = (v: unknown): v is number => Number.isFinite(v);
      const num = (v: unknown, fallback = 0) => (fin(v) ? v : fallback);
      // Decode all soundfont zones concurrently so multi-zone GM instruments load in parallel.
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
              const buf = await this.cb.decode(b.buffer as ArrayBuffer);
              ({ pcm, channels } = extractInterleaved(buf));
              sampleRate = buf.sampleRate;
              durationSecs = buf.duration;
            } else {
              const frames = b.byteLength >> 1;
              const i16 = new Int16Array(b.buffer, b.byteOffset, frames);
              pcm = new Float32Array(frames);
              for (let f = 0; f < frames; f += 1) pcm[f] = i16[f] * (1 / 32_768);
              durationSecs = frames / sampleRate;
            }
          } catch {
            return null;
          }
          if (pcm.byteLength > MAX_SINGLE_BYTES) return null;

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
      if (myEpoch !== this.epoch) return;
      const staged = decodedZones.filter((x): x is StagedZone => x !== null);
      let totalBytes = 0;
      for (const item of staged) totalBytes += item.pcm.byteLength;

      if (staged.length === 0) throw new Error("bad soundfont zones");
      if (totalBytes > MAX_RESIDENT_BYTES) throw new Error("size limit");

      const ids = await this.stageAndCommit(key, sound, variant, totalBytes, staged, myEpoch);
      if (ids === null) return;
      const zones: FontZoneMeta[] = staged.map(
        ({ sampleRate: _s, channels: _c, pcm: _p, ...meta }, i) => ({ id: ids[i], ...meta }),
      );
      const meta: ReadyFontMeta = { sound, variant, zones };
      this.readyFonts.set(key, meta);
      this.cb.notifyWorkersFontReady(meta);
      this.cb.onStatus(sound, variant, "ready", `${zones.length} zones`);
    } catch (error) {
      if (myEpoch === this.epoch) this.markFailed(sound, variant, key, errText(error));
    }
  }

  /** Loads default sample manifests + GM soundfont index and returns full catalog with variant counts. */
  async getCatalog(): Promise<SampleCatalogEntry[]> {
    await Promise.all([this.ensureDefaults(), this.ensureGmFonts()]);
    const entries: SampleCatalogEntry[] = [];
    for (const [name, count] of this.localNames) {
      entries.push({ name, count, kind: "local" });
    }
    for (const [name, urls] of this.catalog) {
      if (this.localNames.has(name)) continue;
      entries.push({ name, count: urls.length, kind: "sample" });
    }
    for (const [name, files] of this.gmFonts) {
      entries.push({ name, count: Math.max(1, files.length), kind: "gm" });
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return entries;
  }

  /** Re-emits cached waveform peaks if this sample:variant was already decoded. */
  emitCachedWaveform(sound: string, variant: number): void {
    const cached = this.waveforms.get(`${sound}:${variant}`);
    if (cached !== undefined) {
      this.cb.onWaveform?.(sound, variant, cached.peaks, cached.durationSecs);
    }
  }

  /** Installs a local drag-and-drop audio file directly into the bank. */
  async installLocalFile(sound: string, variant: number, bytes: ArrayBuffer): Promise<void> {
    const clean =
      sound
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "") || "local";
    const v = Math.max(0, variant | 0);
    await this.installDecoded(clean, v, bytes);
    const prevCount = this.localNames.get(clean) ?? 0;
    if (v + 1 > prevCount) this.localNames.set(clean, v + 1);
  }

  private async installDecoded(
    sound: string,
    variant: number,
    raw: ArrayBuffer,
    myEpoch = this.epoch,
  ): Promise<void> {
    const key = `${sound}:${variant}`;
    const audioBuffer = await this.cb.decode(raw);
    if (myEpoch !== this.epoch) return;
    const { pcm, channels } = extractInterleaved(audioBuffer);
    const durationSecs = audioBuffer.duration;
    const sampleRate = audioBuffer.sampleRate;
    const bytes = pcm.byteLength;
    if (bytes > MAX_SINGLE_BYTES) throw new Error("size limit");

    // Compute compact 96-bin peak waveform BEFORE installToWorklet transfers/detaches pcm.buffer.
    const bins = 96;
    const frames = Math.floor(pcm.length / channels);
    const peaks = new Array<number>(bins).fill(0);
    if (frames > 0) {
      const step = frames / bins;
      for (let b = 0; b < bins; b += 1) {
        const f0 = Math.floor(b * step);
        const f1 = Math.max(f0 + 1, Math.min(frames, Math.floor((b + 1) * step)));
        let maxAbs = 0;
        for (let k = f0 * channels; k < f1 * channels; k += 1) {
          const m = Math.abs(pcm[k]);
          if (m > maxAbs) maxAbs = m;
        }
        peaks[b] = Math.min(255, Math.round(maxAbs * 255));
      }
    }

    const ids = await this.stageAndCommit(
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
    this.readyMeta.set(key, meta);
    this.cb.notifyWorkersReady(meta);
    this.cb.onStatus(sound, variant, "ready");
    if (this.waveforms.size >= 64) {
      const oldest = this.waveforms.keys().next().value;
      if (oldest !== undefined) this.waveforms.delete(oldest);
    }
    this.waveforms.set(key, { peaks, durationSecs });
    this.cb.onWaveform?.(sound, variant, peaks, durationSecs);
  }

  clearAll(): void {
    this.epoch += 1;
    this.resident.clear();
    this.readyMeta.clear();
    this.readyFonts.clear();
    this.waveforms.clear();
    this.localNames.clear();
    this.states.clear();
    this.residentBytes = 0;
    this.nextSlotId = 1;
    this.freeSlotIds = [];
    this.cb.clearWorkletSamples();
  }
}
