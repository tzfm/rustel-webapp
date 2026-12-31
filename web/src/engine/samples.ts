// On-demand sample bank and General MIDI soundfont manager running strictly inside
// the isolated engine frame (never in the score Worker). Validates HTTPS URLs,
// parses webaudiofontdata zone tables without eval, decodes via AudioContext,
// releases AudioBuffers immediately, streams PCM in <=256 KiB chunks to the
// AudioWorklet, and keeps all sounds under the memory limit of the device.

import {
  BUNDLED_STRETCH_VARIANT,
  type SampleCacheStats,
  type SampleCatalogEntry,
  type SampleSourceConfig,
  type SampleSourceReport,
} from "../protocol.ts";
import { audioCacheLimit, audioCacheStats, clearAudioCache, fetchAudio } from "./audio-cache.ts";
import { errText } from "./bridge.ts";
import {
  BLOCKED_URL,
  createSampleCatalog,
  decoder,
  isAllowedSampleUrl,
  manifestCacheStats,
  nextRest,
  type SampleCatalog,
} from "./sample-catalog.ts";
import { synthSound } from "./sc.ts";

export { setAudioCacheLimit } from "./audio-cache.ts";
export { liveBank, quietBank } from "./live-bank.ts";
export {
  createSampleCatalog,
  decoder,
  isAllowedSampleUrl,
  resolvePackShorthand,
  type SampleCatalog,
} from "./sample-catalog.ts";
export { renderSc } from "./sc.ts";

import type { LengthOf, SampleSpec } from "./score/names.ts";

/** What all loaded sounds can take: 512 MiB, and less on a device with less than 8 GiB of memory. */
const residentLimit = (): number =>
  64 * 1024 * 1024 * Math.min(8, (navigator as { deviceMemory?: number }).deviceMemory ?? 8);
/** What one sound can take, as a file and decoded. The renderer accepts no more. */
const MAX_SOUND_BYTES = 64 * 1024 * 1024;
/** Maximum PCM floats transferred in one chunk (16K floats = 64 KiB) to avoid audio thread stalls. */
const CHUNK_FLOATS = 16_384;
/** Valid sample slot IDs in rustel-audio: 1..2047 (0 = bundled bd). */
const MAX_SLOT_ID = 2047;
/** The engine sends its notes up to 2 seconds early. They still play a file that another replaces. */
const RETIRE_MS = 2500;
/** The active and standby score workers each admit 64 stretch requests. */
const MAX_OUTSTANDING_STRETCHES = 2 * 64;
/** How long a score waits for the length of a sound. */
const LENGTH_MS = 5000;

export interface LocalSampleRaw {
  sound: string;
  variant: number;
  bytes: ArrayBuffer;
}

export type SampleSlotState = "absent" | "loading" | "ready" | "failed";

export interface ReadySampleMeta {
  sound: string;
  variant: number;
  id: number;
  ds: number;
  sr: number;
  ch: number;
  bytes: number;
  previewBegin: number;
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

/** A stretch the worker renders: decoded source PCM, or the bundled `bd`. */
export interface StretchJob {
  pcm?: Float32Array;
  ch: number;
  sr: number;
  begin: number;
  end: number;
  ratio: number;
  bundled?: boolean;
}

/** The PCM the stretch worker produced, ready for the sample installer. */
export interface StretchPcm {
  pcm: Float32Array;
  ch: number;
  sr: number;
}

/** A sample the engine asked for: a plain body, or a stretch of one. */
export type SampleRequest =
  | [sound: string, variant: number]
  | [sound: string, variant: number, ratio: number, begin: number, end: number];

/** True for a request carrying a stretch: `[sound, variant, ratio, begin, end]`. */
export function isStretchRequest(
  item: SampleRequest,
): item is [string, number, number, number, number] {
  return item.length >= 5;
}

/** A body rendered by `timeStretch` and seated in a slot of its own. */
export interface ReadyStretchMeta {
  sound: string;
  variant: number;
  ratio: number;
  begin: number;
  end: number;
  id: number;
  ds: number;
  sr: number;
  ch: number;
  bytes: number;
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
  stretches: OfflineStretch[];
  variants: [string, number][];
}

/** A stretch the offline renderer still has to apply to its own DSP instance. */
export interface OfflineStretch {
  sound: string;
  variant: number;
  ratio: number;
  begin: number;
  end: number;
}

export interface SampleManagerCallbacks {
  /** Decodes at the rate of the audio, or at `rate`. */
  decode(bytes: ArrayBuffer, rate?: number): Promise<AudioBuffer>;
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
  /** Ends the jobs of an audio graph that goes away. */
  close?(): void;
  notifyWorkersVariantsBatch(entries: [string, number][]): void;
  notifyWorkersReady(meta: ReadySampleMeta): void;
  notifyWorkersFontReady(meta: ReadyFontMeta): void;
  notifyWorkersStretchReady?: (meta: ReadyStretchMeta) => void;
  notifyWorkersStretchState?: (
    sound: string,
    variant: number,
    ratio: number,
    begin: number,
    end: number,
    state: "absent" | "loading" | "failed",
  ) => void;
  stretchInWorker?: (job: StretchJob) => Promise<StretchPcm | null>;
  notifyWorkersState(sound: string, variant: number, state: "absent" | "loading" | "failed"): void;
  onStatus(
    sound: string,
    variant: number,
    state: "loading" | "ready" | "failed" | "evicted",
    detail?: string,
    stretch?: boolean,
  ): void;
  onWaveform?(sound: string, variant: number, peaks: number[], durationSecs: number): void;
}

type TrackedStretch = OfflineStretch & { failed?: boolean };

interface ResidentEntry {
  key: string;
  sound: string;
  variant: number;
  ids: number[];
  bytes: number;
  t: number;
  /** The file that a source names. */
  url?: string;
  /** Set for a body derived by `timeStretch`. */
  stretch?: { ratio: number; begin: number; end: number };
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

// Skip leading silence below -60 dBFS. Keep 10 ms before the first audible frame.
function previewBegin(pcm: Float32Array, channels: number, sampleRate: number): number {
  for (let i = 0; i < pcm.length; i++) {
    if (Math.abs(pcm[i]) >= 0.001) {
      const frame = Math.floor(i / channels);
      return Math.max(0, frame - Math.ceil(sampleRate / 100)) / (pcm.length / channels);
    }
  }
  return 0;
}

/** The sample rate in the header of a WAV file. */
function wavRate(raw: ArrayBuffer): number | undefined {
  const view = new DataView(raw);
  let size = 0;
  for (let at = 12; at + 16 <= raw.byteLength; at += 8 + size + (size & 1)) {
    if (view.getUint32(at) === 0x666d7420) return view.getUint32(at + 12, true);
    size = view.getUint32(at + 4, true);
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
  readonly catalog: SampleCatalog;
  syncWorker: () => void;
  variants: () => [string, number][];
  registerSpecs: (specs: readonly SampleSpec[]) => Promise<void>;
  setScoreSpecs: (specs: readonly SampleSpec[], aliases?: readonly unknown[]) => Promise<void>;
  setGlobalSources: (sources: readonly SampleSourceConfig[]) => Promise<void>;
  refreshSources: (spec?: string) => Promise<void>;
  sourceReports: () => Promise<SampleSourceReport[]>;
  requestBatch: (items: readonly SampleRequest[]) => void;
  offline: (
    items: readonly SampleRequest[],
    specs?: readonly SampleSpec[],
    aliases?: readonly unknown[],
  ) => Promise<OfflineSamplesResult>;
  lengthOf: LengthOf;
  getCatalog: () => Promise<SampleCatalogEntry[]>;
  emitCachedWaveform: (sound: string, variant: number) => void;
  installLocalFile: (sound: string, variant: number, bytes: ArrayBuffer) => Promise<void>;
  removeLocal: (sound: string, variant?: number) => void;
  exportLocalRaw: () => LocalSampleRaw[];
  restoreLocalRaw: (items: readonly LocalSampleRaw[]) => void;
  clearCache: () => Promise<void>;
  cacheStats: () => Promise<SampleCacheStats>;
  clearAll: () => void;
  close: () => void;

  constructor(
    cb: SampleManagerCallbacks,
    catalog: SampleCatalog = createSampleCatalog(cb.notifyWorkersVariantsBatch),
  ) {
    this.catalog = catalog;
    const { resolveSource } = catalog;
    const maxResident = residentLimit();
    this.registerSpecs = catalog.registerSpecs;
    this.setScoreSpecs = catalog.setScoreSpecs;
    this.setGlobalSources = catalog.setGlobalSources;
    this.refreshSources = catalog.refreshSources;
    this.sourceReports = catalog.sourceReports;
    this.getCatalog = catalog.entries;
    const states = new Map<string, SampleSlotState>();
    const resident = new Map<string, ResidentEntry>();
    const readyMeta = new Map<string, ReadySampleMeta>();
    const readyFonts = new Map<string, ReadyFontMeta>();
    const readyStretch = new Map<string, ReadyStretchMeta>();
    const outstanding = new Map<string, TrackedStretch>();
    const stretchQueue = new Map<string, TrackedStretch>();
    let rendering = false;
    const uploads = new Map<string, symbol>();
    const loads = new Map<string, Promise<void>>();
    /** The file of each sound that was asked for. A sound that no source names has none. */
    const origins = new Map<string, string | undefined>();
    /** How long each sound that failed rests before it can load again. */
    const rests = new Map<string, number>();
    const waveforms = new Map<string, [number[], number]>();
    const localRaw = new Map<string, ArrayBuffer | null>();
    let localRawBytes = 0;
    let residentBytes = 0;
    let nextSlotId = 1;
    let freeSlotIds: number[] = [];
    let tick = 0;
    let epoch = 0;

    const allocateSlotId = (): number | null =>
      freeSlotIds.pop() ?? (nextSlotId > MAX_SLOT_ID ? null : nextSlotId++);

    const releaseSlotIds = (ids: readonly number[]): void => {
      for (const id of ids) cb.evictFromWorklet(id);
      freeSlotIds.push(...ids);
    };

    const dropResident = (key: string, previous: ResidentEntry, afterMs = 0): void => {
      residentBytes = Math.max(0, residentBytes - previous.bytes);
      const myEpoch = epoch;
      if (afterMs === 0) releaseSlotIds(previous.ids);
      else setTimeout(() => myEpoch === epoch && releaseSlotIds(previous.ids), afterMs);
      resident.delete(key);
      readyMeta.delete(key);
      readyFonts.delete(key);
      readyStretch.delete(key);
    };

    const evictOldest = (except?: string): boolean => {
      let oldest: ResidentEntry | undefined;
      for (const entry of resident.values()) {
        if (entry.key !== except && (oldest === undefined || entry.t < oldest.t)) oldest = entry;
      }
      if (oldest === undefined) return false;
      dropResident(oldest.key, oldest);
      if (oldest.stretch !== undefined) {
        const { ratio, begin, end } = oldest.stretch;
        cb.notifyWorkersStretchState?.(oldest.sound, oldest.variant, ratio, begin, end, "absent");
        cb.onStatus(oldest.sound, oldest.variant, "evicted", undefined, true);
      } else {
        states.set(oldest.key, "absent");
        cb.notifyWorkersState(oldest.sound, oldest.variant, "absent");
        cb.onStatus(oldest.sound, oldest.variant, "evicted");
      }
      return true;
    };

    const evictToFit = (neededBytes: number, except?: string): void => {
      while (residentBytes + neededBytes > maxResident && evictOldest(except)) {}
    };

    const stageAndCommit = async (
      key: string,
      sound: string,
      variant: number,
      bytes: number,
      items: readonly { sr: number; ch: number; pcm: Float32Array }[],
      myEpoch: number,
      current: () => boolean,
      publish: (ids: number[]) => void,
    ): Promise<void> => {
      const previous = resident.get(key);
      evictToFit(bytes - (previous?.bytes ?? 0), key);
      const ids: number[] = [];
      try {
        for (const item of items) {
          let id = allocateSlotId();
          while (id === null && evictOldest(key)) id = allocateSlotId();
          if (id === null) throw new Error("sample bank full");
          ids.push(id);
          const ok = await cb.installToWorklet(id, item.sr, item.ch, item.pcm, CHUNK_FLOATS);
          if (myEpoch !== epoch) return;
          if (!current()) {
            releaseSlotIds(ids);
            return;
          }
          if (ok === false) throw new Error("commit failed");
        }
      } catch (error) {
        if (myEpoch !== epoch) return;
        releaseSlotIds(ids);
        throw error;
      }
      const displaced = resident.get(key);
      if (displaced !== undefined) dropResident(key, displaced, RETIRE_MS);
      resident.set(key, { key, sound, variant, ids, bytes, t: ++tick, url: origins.get(key) });
      residentBytes += bytes;
      states.set(key, "ready");
      rests.delete(key);
      publish(ids);
      // Other installs can finish while this one waits for the worklet.
      evictToFit(0);
    };

    const markFailed = (sound: string, variant: number, key: string, detail?: string): void => {
      states.set(key, "failed");
      cb.notifyWorkersState(sound, variant, "failed");
      if (detail !== undefined) cb.onStatus(sound, variant, "failed", detail);
    };

    const beginLoad = (sound: string, variant: number, url: string): boolean => {
      const key = `${sound}:${variant}`;
      if (states.get(key) === "loading") return false;
      if (!url.startsWith("sc:") && !isAllowedSampleUrl(url)) {
        markFailed(sound, variant, key, BLOCKED_URL);
        return false;
      }
      states.set(key, "loading");
      if (!resident.has(key)) cb.notifyWorkersState(sound, variant, "loading");
      cb.onStatus(sound, variant, "loading");
      return true;
    };

    const notifyStretch = (s: OfflineStretch, state: "absent" | "failed") =>
      cb.notifyWorkersStretchState?.(s.sound, s.variant, s.ratio, s.begin, s.end, state);

    /** A new recording invalidates finished, pending and failed stretches of the old one. */
    const discardStretches = (sound: string, variant: number): void => {
      for (const [key, job] of outstanding) {
        if (job.sound !== sound || job.variant !== variant) continue;
        outstanding.delete(key);
        stretchQueue.delete(key);
        notifyStretch(job, "absent");
      }
      for (const [key, meta] of readyStretch) {
        if (meta.sound !== sound || meta.variant !== variant) continue;
        const entry = resident.get(key);
        if (entry) dropResident(key, entry);
        notifyStretch(meta, "absent");
      }
    };

    /** Each sound that has another file now plays the old one until the new one has come. */
    const followSources = (): void => {
      for (const [key, url] of origins) {
        const at = key.lastIndexOf(":");
        const sound = key.slice(0, at);
        const variant = Number(key.slice(at + 1));
        const src = catalog.lookup(sound, variant);
        if (src === null || src[1] !== variant || src[2] === url || localRaw.has(key)) continue;
        discardStretches(sound, variant);
        for (const m of [origins, loads, rests, waveforms]) m.delete(key);
        states.set(key, "absent");
        // The next note asks for a sound that has no file.
        if (resident.has(key)) void ensureLoaded(sound, variant);
        else cb.notifyWorkersState(sound, variant, "absent");
      }
    };
    catalog.followers.add(followSources);
    this.close = () => {
      catalog.followers.delete(followSources);
      cb.close?.();
    };

    /** The engine forgets a sound while no source names it, and then asks for it again. */
    const tellReady = (key: string, url?: string): boolean => {
      const loaded = resident.get(key);
      if (loaded === undefined || (url !== undefined && loaded.url !== url)) return false;
      const meta = readyMeta.get(key);
      const font = readyFonts.get(key);
      loaded.t = ++tick;
      if (meta) cb.notifyWorkersReady(meta);
      if (font) cb.notifyWorkersFontReady(font);
      return true;
    };

    const decodeOne = async (raw: ArrayBuffer, sound = "") => {
      // A wavetable is a row of frames with 2048 samples each. Another rate breaks the frames.
      const table = sound.startsWith("wt_");
      const buf = await cb.decode(raw, table ? wavRate(raw) : undefined);
      const mib = (buf.length * Math.min(2, buf.numberOfChannels) * 4) / (1024 * 1024);
      if (mib > 64)
        throw new Error(`sample is ${mib.toFixed(1)} MiB decoded, over the 64 MiB limit`);
      const { pcm, channels: ch } = extractInterleaved(buf);
      return { pcm, ch, sr: table ? 0 : buf.sampleRate, ds: buf.duration };
    };

    const sumBytes = (items: readonly { pcm: Float32Array }[]): number => {
      let n = 0;
      for (const it of items) n += it.pcm.byteLength;
      return n;
    };

    const readSound = async (url: string, sound: string) => {
      if (url.startsWith("sc:")) return synthSound(url);
      const bytes = await fetchAudio(url, MAX_SOUND_BYTES);
      return decodeOne(bytes.buffer as ArrayBuffer, sound);
    };

    const installDecoded = async (
      sound: string,
      variant: number,
      raw: ArrayBuffer | string,
      myEpoch = epoch,
      current: () => boolean = () => true,
      onInstalled?: () => void,
    ): Promise<void> => {
      const key = `${sound}:${variant}`;
      const { pcm, ch, sr, ds } = await (typeof raw === "string"
        ? readSound(raw, sound)
        : decodeOne(raw, sound));
      if (myEpoch !== epoch || !current()) return;
      const bytes = pcm.byteLength;
      const begin = previewBegin(pcm, ch, sr);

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

      await stageAndCommit(
        key,
        sound,
        variant,
        bytes,
        [{ sr, ch, pcm }],
        myEpoch,
        current,
        (ids) => {
          onInstalled?.();
          const meta: ReadySampleMeta = {
            sound,
            variant,
            id: ids[0],
            ds,
            sr,
            ch,
            bytes,
            previewBegin: begin,
          };
          readyMeta.set(key, meta);
          cb.notifyWorkersReady(meta);
          cb.onStatus(sound, variant, "ready");
          if (waveforms.size >= 64) waveforms.delete(waveforms.keys().next().value as string);
          waveforms.set(key, [peaks, ds]);
          cb.onWaveform?.(sound, variant, peaks, ds);
        },
      );
    };

    type StagedZone = OfflineFontPcm["zones"][number];

    const decodeFontUrl = async (url: string): Promise<StagedZone[]> => {
      const rawZones = parseWebAudioFontZones(
        decoder.decode(await fetchAudio(url, MAX_SOUND_BYTES)),
      );
      const fin = (v: unknown): v is number => Number.isFinite(v);
      const num = (v: unknown, fallback = 0) => (fin(v) ? v : fallback);
      const staged: StagedZone[] = [];
      let runningBytes = 0;
      for (const z of rawZones) {
        if (!fin(z.originalPitch) || !fin(z.keyRangeLow) || !fin(z.keyRangeHigh)) continue;
        const zoneRate = Math.max(1000, num(z.sampleRate, 44_100));
        const loopStartRaw = num(z.loopStart);
        const loopEndRaw = num(z.loopEnd);
        const rawStr = z.file ?? z.sample;
        if (typeof rawStr !== "string" || !rawStr) continue;
        let d: { pcm: Float32Array; ch: number; sr: number; ds: number };
        try {
          const b = decodeBase64Bytes(rawStr);
          if (typeof z.file === "string") {
            d = await decodeOne(b.buffer as ArrayBuffer);
          } else {
            const srcN = b.byteLength >> 1;
            const toRate = cb.targetSampleRate || zoneRate;
            const dstN = Math.max(1, Math.round((srcN * toRate) / zoneRate));
            if (!srcN || dstN * 4 > MAX_SOUND_BYTES) continue;
            if (runningBytes + dstN * 4 > maxResident) throw new Error("size limit");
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
        } catch (err) {
          if (err instanceof Error && err.message === "size limit") throw err;
          continue;
        }
        runningBytes += d.pcm.byteLength;
        if (runningBytes > maxResident) throw new Error("size limit");
        const hl = loopStartRaw > 1 && loopStartRaw < loopEndRaw;
        staged.push({
          lo: z.keyRangeLow,
          hi: z.keyRangeHigh,
          bd: z.originalPitch - 100 * num(z.coarseTune) - num(z.fineTune),
          ls: hl ? loopStartRaw / zoneRate : 0,
          le: hl ? loopEndRaw / zoneRate : 0,
          hl,
          ...d,
        });
      }
      if (staged.length === 0) throw new Error("bad soundfont zones");
      return staged;
    };

    const loadSource = async (sound: string, rawVariant: number): Promise<void> => {
      const myEpoch = epoch;
      const localKey = `${sound}:${rawVariant}`;
      const local = localRaw.get(localKey);
      if (local !== undefined) {
        if (tellReady(localKey)) return;
        try {
          if (local === null) throw new Error("the local source is no longer cached");
          await installDecoded(
            sound,
            rawVariant,
            local.slice(0),
            myEpoch,
            () => localRaw.get(localKey) === local,
          );
        } catch (error) {
          if (myEpoch === epoch && localRaw.get(localKey) === local)
            markFailed(sound, rawVariant, localKey, errText(error));
        }
        return;
      }
      const src = await resolveSource(sound, rawVariant);
      if (myEpoch !== epoch || localRaw.has(localKey)) return;
      if (src === null) {
        origins.set(localKey, undefined);
        markFailed(sound, rawVariant, localKey, catalog.unknownReason());
        return;
      }
      const [isFont, variant, url] = src;
      const key = `${sound}:${variant}`;
      if (variant !== rawVariant) cb.notifyWorkersState(sound, rawVariant, "absent");
      if (localRaw.has(key)) return;
      origins.set(key, url);
      const current = () => !localRaw.has(key) && origins.get(key) === url;
      if (tellReady(key, url) || !beginLoad(sound, variant, url)) return;
      try {
        if (isFont) {
          const staged = await decodeFontUrl(url);
          if (myEpoch !== epoch) return;
          const totalBytes = sumBytes(staged);
          if (totalBytes > maxResident) throw new Error("size limit");
          await stageAndCommit(key, sound, variant, totalBytes, staged, myEpoch, current, (ids) => {
            const zones: FontZoneMeta[] = staged.map(({ sr: _s, ch: _c, pcm: _p, ...meta }, i) => ({
              id: ids[i],
              ...meta,
            }));
            const meta: ReadyFontMeta = { sound, variant, zones };
            readyFonts.set(key, meta);
            cb.notifyWorkersFontReady(meta);
            cb.onStatus(sound, variant, "ready", `${zones.length} zones`);
          });
        } else {
          await installDecoded(sound, variant, url, myEpoch, current);
        }
      } catch (error) {
        if (myEpoch !== epoch || !current()) return;
        const old = resident.get(key);
        if (old) dropResident(key, old);
        markFailed(sound, variant, key, errText(error));
        const rest = nextRest(rests.get(key));
        rests.set(key, rest);
        setTimeout(() => {
          if (states.get(key) !== "failed") return;
          // The next note asks for the sound again.
          states.set(key, "absent");
          cb.notifyWorkersState(sound, variant, "absent");
        }, rest);
      }
    };

    /** Loads a source once: a second ask joins the fetch already in flight. */
    const ensureLoaded = (sound: string, rawVariant: number): Promise<void> => {
      const lk = `${sound}:${rawVariant}`;
      const pending = loads.get(lk);
      if (pending !== undefined) return pending;
      const p = loadSource(sound, rawVariant);
      loads.set(lk, p);
      void p.finally(() => {
        if (loads.get(lk) === p) loads.delete(lk);
      });
      return p;
    };

    const stretchKey = (
      sound: string,
      variant: number,
      ratio: number,
      begin: number,
      end: number,
    ): string => `${sound}:${variant}#ts:${ratio}:${begin}:${end}`;

    const renderStretch = async (key: string, request: TrackedStretch): Promise<void> => {
      const { sound, variant, ratio, begin, end } = request;
      const myEpoch = epoch;
      const current = () => outstanding.get(key) === request;
      let id: number | null = null;
      try {
        const stretch = cb.stretchInWorker;
        if (!stretch) throw new Error("this host has no sample stretcher");
        let job: StretchJob;
        if (variant === BUNDLED_STRETCH_VARIANT) {
          job = { ch: 1, sr: cb.targetSampleRate ?? 48_000, begin, end, ratio, bundled: true };
        } else {
          const raw = localRaw.get(`${sound}:${variant}`);
          let data: Awaited<ReturnType<typeof decodeOne>>;
          if (raw === null) throw new Error("the local source is no longer cached");
          if (raw !== undefined) {
            data = await decodeOne(raw.slice(0));
          } else {
            const src = await resolveSource(sound, variant);
            if (current()) origins.set(`${sound}:${variant}`, src?.[2]);
            if (!src || src[0]) throw new Error("the source is not available");
            data = await readSound(src[2], "");
          }
          if (!current()) return;
          const { pcm, ch, sr } = data;
          job = { pcm, ch, sr, begin, end, ratio };
        }
        if (!current()) return;
        const body = await stretch(job);
        if (!current()) return;
        if (!body?.pcm.length) throw new Error("the stretch failed");
        const bytes = body.pcm.byteLength;
        const ds = body.pcm.length / body.ch / body.sr;
        const parentKey = variant === BUNDLED_STRETCH_VARIANT ? undefined : `${sound}:${variant}`;
        evictToFit(bytes, parentKey);
        if (residentBytes + bytes > maxResident) {
          throw new Error("stretch exceeds resident sample limit");
        }
        id = allocateSlotId();
        while (id === null && evictOldest(parentKey)) id = allocateSlotId();
        if (id === null) throw new Error("sample bank full");
        const ok = await cb.installToWorklet(id, body.sr, body.ch, body.pcm, CHUNK_FLOATS);
        if (!current()) return;
        if (ok === false) throw new Error("commit failed");
        const meta = { ...request, id, ds, sr: body.sr, ch: body.ch, bytes };
        readyStretch.set(key, meta);
        resident.set(key, { key, sound, variant, ids: [id], bytes, t: ++tick, stretch: request });
        id = null;
        residentBytes += bytes;
        outstanding.delete(key);
        cb.notifyWorkersStretchReady?.(meta);
        evictToFit(0, parentKey);
      } catch (error) {
        if (current()) {
          request.failed = true;
          notifyStretch(request, "failed");
          cb.onStatus(sound, variant, "failed", errText(error), true);
        }
      } finally {
        if (id !== null && myEpoch === epoch) releaseSlotIds([id]);
      }
    };

    const drainStretches = async (): Promise<void> => {
      if (rendering) return;
      rendering = true;
      try {
        for (const [key, request] of stretchQueue) {
          stretchQueue.delete(key);
          await renderStretch(key, request);
        }
      } finally {
        rendering = false;
      }
    };

    const queueStretch = (request: OfflineStretch): void => {
      const { sound, variant, ratio, begin, end } = request;
      const key = stretchKey(sound, variant, ratio, begin, end);
      const ready = readyStretch.get(key);
      const entry = resident.get(key);
      if (ready && entry) {
        entry.t = ++tick;
        cb.notifyWorkersStretchReady?.(ready);
        return;
      }
      const old = outstanding.get(key);
      if (old) {
        if (old.failed) notifyStretch(old, "failed");
        return;
      }
      if (outstanding.size >= MAX_OUTSTANDING_STRETCHES) {
        for (const [staleKey, stale] of outstanding) {
          if (stale.failed) {
            outstanding.delete(staleKey);
            notifyStretch(stale, "absent");
            break;
          }
        }
        if (outstanding.size >= MAX_OUTSTANDING_STRETCHES) {
          notifyStretch(request, "absent");
          return;
        }
      }
      outstanding.set(key, request);
      stretchQueue.set(key, request);
      void drainStretches();
    };

    this.variants = catalog.variants;

    this.syncWorker = (): void => {
      const out = catalog.variants();
      if (out.length > 0) cb.notifyWorkersVariantsBatch(out);
      for (const meta of readyMeta.values()) cb.notifyWorkersReady(meta);
      for (const font of readyFonts.values()) cb.notifyWorkersFontReady(font);
      for (const meta of readyStretch.values()) cb.notifyWorkersStretchReady?.(meta);
    };

    this.requestBatch = (items: readonly SampleRequest[]): void => {
      for (const item of items) {
        if (isStretchRequest(item)) {
          const [sound, variant, ratio, begin, end] = item;
          queueStretch({ sound, variant, ratio, begin, end });
        } else {
          void ensureLoaded(item[0], item[1]);
        }
      }
    };

    this.offline = async (
      items: readonly SampleRequest[],
      specs?: readonly SampleSpec[],
      aliases?: readonly unknown[],
    ): Promise<OfflineSamplesResult> => {
      const before = catalog.size;
      if (aliases?.length) await this.setScoreSpecs(specs ?? [], aliases);
      else if (specs?.length) await this.registerSpecs(specs);
      const samples: OfflineSamplePcm[] = [];
      const fonts: OfflineFontPcm[] = [];
      const stretches: OfflineStretch[] = [];
      let total = 0;
      const names = new Map<string, { sound: string; variant: number }>();
      for (const [sound, variant] of items) names.set(`${sound}:${variant}`, { sound, variant });
      const sources = new Map<string, { variant: number; font: boolean }>();
      const seenStretches = new Set<string>();
      const fit = (bytes: number): boolean => {
        if (total + bytes > maxResident) return false;
        total += bytes;
        return true;
      };
      const load = async (sound: string, rawVariant: number) => {
        let variant = rawVariant;
        let font = false;
        let sample: OfflineSamplePcm | undefined;
        let zones: OfflineFontPcm["zones"] | undefined;
        try {
          const raw = localRaw.get(`${sound}:${variant}`);
          if (variant !== BUNDLED_STRETCH_VARIANT && raw !== null) {
            if (raw !== undefined) {
              sample = { sound, variant, ...(await decodeOne(raw.slice(0), sound)) };
            } else {
              const src = await resolveSource(sound, rawVariant);
              if (src && (src[2].startsWith("sc:") || isAllowedSampleUrl(src[2]))) {
                [font, variant] = src;
                if (font) zones = await decodeFontUrl(src[2]);
                else sample = { sound, variant, ...(await readSound(src[2], sound)) };
              }
            }
          }
        } catch {
          // The export can still stretch a source installed in an earlier pass.
        }
        return { sound, rawVariant, variant, font, sample, zones };
      };
      // Fetch up to four sources at once. Admit them in score order under the byte budget.
      const batch: Promise<Awaited<ReturnType<typeof load>>>[] = [];
      const collect = async () => {
        for (const { sound, rawVariant, variant, font, sample, zones } of await Promise.all(
          batch,
        )) {
          sources.set(`${sound}:${rawVariant}`, { variant, font });
          if (zones && fit(sumBytes(zones))) fonts.push({ sound, variant, zones });
          if (sample && fit(sample.pcm.byteLength)) samples.push(sample);
        }
        batch.length = 0;
      };
      for (const { sound, variant } of names.values()) {
        batch.push(load(sound, variant));
        if (batch.length === 4) await collect();
      }
      if (batch.length) await collect();
      for (const item of items) {
        const [sound, rawVariant] = item;
        const source = sources.get(`${sound}:${rawVariant}`);
        if (!source) continue;
        if (isStretchRequest(item) && !source.font) {
          const [, , ratio, begin, end] = item;
          const key = stretchKey(sound, source.variant, ratio, begin, end);
          if (!seenStretches.has(key)) {
            seenStretches.add(key);
            stretches.push({ sound, variant: source.variant, ratio, begin, end });
          }
        }
      }
      return {
        samples,
        fonts,
        stretches,
        variants:
          specs?.length || aliases?.length || catalog.size !== before ? catalog.variants() : [],
      };
    };

    this.lengthOf = (sound, n, specs, aliases) => {
      const measure = async () => {
        await this.offline([], specs, aliases);
        const known = localRaw.has(`${sound}:${n}`) || (await resolveSource(sound, n)) !== null;
        if (!known) return `unknown sample "${sound}"`;
        const { samples, fonts } = await this.offline([[sound, catalog.takeOf(sound, n)]]);
        const zone = fonts[0]?.zones.find(({ lo, hi }) => lo <= 36 && 36 <= hi);
        return (samples[0] ?? zone)?.ds ?? `failed to load sample "${sound}"`;
      };
      const late = `sample "${sound}" timed out while loading`;
      return Promise.race([
        measure(),
        new Promise<string>((resolve) => setTimeout(() => resolve(late), LENGTH_MS)),
      ]);
    };

    this.emitCachedWaveform = (sound: string, variant: number): void => {
      const cached = waveforms.get(`${sound}:${variant}`);
      if (cached !== undefined) cb.onWaveform?.(sound, variant, cached[0], cached[1]);
    };

    const cleanSoundName = (sound: string): string =>
      sound.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "local";

    const storeLocalRaw = (clean: string, v: number, raw: ArrayBuffer | null): void => {
      const lk = `${clean}:${v}`;
      localRawBytes -= localRaw.get(lk)?.byteLength ?? 0;
      localRaw.delete(lk);
      if (raw) {
        for (const [key, prior] of localRaw) {
          if (localRawBytes + raw.byteLength <= MAX_SOUND_BYTES) break;
          if (prior) {
            localRawBytes -= prior.byteLength;
            localRaw.set(key, null);
          }
        }
        localRawBytes += raw.byteLength;
      }
      localRaw.set(lk, raw);
      catalog.registerLocal(clean, v);
    };

    this.installLocalFile = async (
      sound: string,
      variant: number,
      bytes: ArrayBuffer,
    ): Promise<void> => {
      const clean = cleanSoundName(sound);
      const v = Math.max(0, variant | 0);
      const lk = `${clean}:${v}`;
      const myEpoch = epoch;
      const upload = Symbol();
      uploads.set(lk, upload);
      const current = () => uploads.get(lk) === upload;
      // decodeAudioData consumes its input. Retain file bytes only after the new take is installed.
      const raw = bytes.byteLength <= MAX_SOUND_BYTES ? bytes : null;
      try {
        await installDecoded(clean, v, raw ? bytes.slice(0) : bytes, myEpoch, current, () => {
          discardStretches(clean, v);
          storeLocalRaw(clean, v, raw);
        });
      } finally {
        if (current()) uploads.delete(lk);
      }
    };

    this.removeLocal = (sound, variant) => {
      const clean = cleanSoundName(sound);
      const count = catalog.removeLocal(clean, variant);
      // Close the gap in the bank and reload shifted takes on demand.
      for (let i = variant ?? 0; i < count; i++) {
        const key = `${clean}:${i}`;
        if (variant === undefined || i === variant)
          localRawBytes -= localRaw.get(key)?.byteLength ?? 0;
        if (variant !== undefined && i + 1 < count)
          localRaw.set(key, localRaw.get(`${clean}:${i + 1}`) ?? null);
        else localRaw.delete(key);
        uploads.delete(key);
        loads.delete(key);
        waveforms.delete(key);
        discardStretches(clean, i);
        const res = resident.get(key);
        if (res) dropResident(key, res);
        states.delete(key);
        cb.notifyWorkersState(clean, i, "absent");
      }
    };

    this.exportLocalRaw = (): LocalSampleRaw[] => {
      const out: LocalSampleRaw[] = [];
      for (const [key, buf] of localRaw) {
        if (!buf) continue;
        const sep = key.lastIndexOf(":");
        if (sep <= 0) continue;
        out.push({
          sound: key.slice(0, sep),
          variant: Number(key.slice(sep + 1)) | 0,
          bytes: buf.slice(0),
        });
      }
      return out;
    };

    this.restoreLocalRaw = (items: readonly LocalSampleRaw[]): void => {
      for (const item of items) {
        const clean = cleanSoundName(item.sound);
        const v = Math.max(0, item.variant | 0);
        const raw = item.bytes.byteLength <= MAX_SOUND_BYTES ? item.bytes : null;
        storeLocalRaw(clean, v, raw);
      }
    };

    this.clearCache = async (): Promise<void> => {
      catalog.clearRemoteCache();
      for (const [key, job] of outstanding) {
        outstanding.delete(key);
        stretchQueue.delete(key);
        notifyStretch(job, "absent");
      }
      for (const [key, entry] of [...resident.entries()]) {
        if (entry.stretch !== undefined) {
          dropResident(key, entry);
          notifyStretch({ sound: entry.sound, variant: entry.variant, ...entry.stretch }, "absent");
        } else if (!localRaw.has(key)) {
          dropResident(key, entry);
          states.set(key, "absent");
          cb.notifyWorkersState(entry.sound, entry.variant, "absent");
          waveforms.delete(key);
        }
      }
      for (const [key, st] of [...states.entries()]) {
        if (st === "failed" && !localRaw.has(key)) {
          states.delete(key);
          const sep = key.lastIndexOf(":");
          if (sep > 0)
            cb.notifyWorkersState(key.slice(0, sep), Number(key.slice(sep + 1)) | 0, "absent");
        }
      }
      loads.clear();
      await clearAudioCache();
    };

    this.cacheStats = async (): Promise<SampleCacheStats> => {
      const m = manifestCacheStats();
      const a = await audioCacheStats();
      return {
        manifests: m.manifests,
        manifestBytes: m.manifestBytes,
        audioFiles: a.audioFiles,
        audioBytes: a.audioBytes,
        audioLimit: audioCacheLimit(),
        residentBytes,
        localBanks: catalog.localBanks(),
      };
    };

    this.clearAll = (): void => {
      epoch += 1;
      catalog.clearLocal();
      for (const m of [
        resident,
        readyMeta,
        readyFonts,
        readyStretch,
        outstanding,
        stretchQueue,
        uploads,
        loads,
        origins,
        rests,
        waveforms,
        localRaw,
        states,
      ]) {
        m.clear();
      }
      localRawBytes = residentBytes = 0;
      nextSlotId = 1;
      freeSlotIds = [];
      cb.clearWorkletSamples();
      void clearAudioCache();
    };
  }
}
