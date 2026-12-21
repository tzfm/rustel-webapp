// Remote audio files in the Cache API, up to a byte limit which the user sets.

import { fetchCapped } from "./sample-catalog.ts";

const CACHE_NAME = "rustel-samples-v1";
const LIMIT_KEY = "rustel.audioCacheLimit";
const DEFAULT_LIMIT = 1024 ** 3;

const noop = (): void => undefined;

/** Bytes in the cache. Unknown until the first write counts the entries. */
let total: number | undefined;
/** Changes run one at a time, so `total` stays right. */
let changes: Promise<void> = Promise.resolve();

function hasCacheApi(): boolean {
  try {
    return typeof caches !== "undefined" && typeof caches.open === "function";
  } catch {
    return false;
  }
}

function change(run: () => Promise<void>): Promise<void> {
  changes = changes.then(run).catch(noop);
  return changes;
}

/** The limit in bytes. 0 keeps no file and `Infinity` sets no limit. */
export function audioCacheLimit(): number {
  try {
    const limit = Number(localStorage.getItem(LIMIT_KEY) ?? DEFAULT_LIMIT);
    return limit >= 0 ? limit : DEFAULT_LIMIT;
  } catch {
    return DEFAULT_LIMIT;
  }
}

async function sizeOf(cache: Cache, key: Request): Promise<number> {
  const size = Number((await cache.match(key))?.headers.get("content-length") ?? 0);
  return size > 0 ? size : 0;
}

async function measure(cache: Cache): Promise<{ audioFiles: number; audioBytes: number }> {
  const keys = await cache.keys();
  let audioBytes = 0;
  for (const key of keys) audioBytes += await sizeOf(cache, key);
  return { audioFiles: keys.length, audioBytes };
}

/** Deletes the oldest files until `room` more bytes fit. */
async function trim(cache: Cache, room: number): Promise<void> {
  total ??= (await measure(cache)).audioBytes;
  const limit = audioCacheLimit();
  if (total + room <= limit) return;
  for (const key of await cache.keys()) {
    total -= await sizeOf(cache, key);
    await cache.delete(key);
    if (total + room <= limit) return;
  }
}

async function store(url: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  const size = bytes.byteLength;
  if (size > audioCacheLimit()) return;
  const cache = await caches.open(CACHE_NAME);
  if (await cache.match(url)) return;
  await trim(cache, size);
  await cache.put(url, new Response(bytes, { headers: { "content-length": String(size) } }));
  total = (total ?? 0) + size;
}

/** Fetches remote audio from the cache, or from the network into the cache. */
export async function fetchAudio(url: string, maxBytes: number): Promise<Uint8Array> {
  if (!hasCacheApi()) return fetchCapped(url, maxBytes);
  try {
    const hit = await caches.match(url, { cacheName: CACHE_NAME });
    const bytes = await hit?.arrayBuffer();
    if (bytes !== undefined && bytes.byteLength <= maxBytes) return new Uint8Array(bytes);
  } catch {}
  const bytes = await fetchCapped(url, maxBytes);
  // The caller can transfer its buffer to a Worker, so the cache takes a copy.
  const copy = bytes.slice();
  void change(() => store(url, copy));
  return bytes;
}

export function setAudioCacheLimit(limit: number): Promise<void> {
  try {
    localStorage.setItem(LIMIT_KEY, String(limit));
  } catch {}
  if (!hasCacheApi()) return Promise.resolve();
  return change(async () => trim(await caches.open(CACHE_NAME), 0));
}

export function clearAudioCache(): Promise<void> {
  if (!hasCacheApi()) return Promise.resolve();
  return change(async () => {
    await caches.delete(CACHE_NAME);
    total = 0;
  });
}

export async function audioCacheStats(): Promise<{ audioFiles: number; audioBytes: number }> {
  try {
    if (hasCacheApi() && (await caches.has(CACHE_NAME))) {
      return await measure(await caches.open(CACHE_NAME));
    }
  } catch {}
  return { audioFiles: 0, audioBytes: 0 };
}
