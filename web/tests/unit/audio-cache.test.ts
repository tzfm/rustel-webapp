import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  audioCacheStats,
  clearAudioCache,
  fetchAudio,
  setAudioCacheLimit,
} from "../../src/engine/audio-cache.ts";

const store = new Map<string, Response>();
const cache = {
  match: async (key: string | { url: string }) =>
    store.get(typeof key === "string" ? key : key.url)?.clone(),
  put: async (url: string, res: Response) => void store.set(url, res),
  delete: async (key: { url: string }) => store.delete(key.url),
  keys: async () => [...store.keys()].map((url) => ({ url })),
};
const settings = new Map<string, string>();
let online = true;

Object.assign(globalThis, {
  caches: {
    open: async () => cache,
    has: async () => true,
    match: cache.match,
    delete: async () => store.clear(),
  },
  fetch: async () => {
    if (!online) throw new TypeError("offline");
    return new Response(new Uint8Array(100));
  },
});
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => settings.get(key) ?? null,
    setItem: (key: string, value: string) => void settings.set(key, value),
  },
});

const url = (name: string) => `https://example.com/${name}.wav`;
const names = () => [...store.keys()].map((key) => key.replace(/.*\/|\.wav/g, "")).join();

async function load(...files: string[]): Promise<void> {
  for (const file of files) await fetchAudio(url(file), 1000);
}

beforeEach(async () => {
  online = true;
  await clearAudioCache();
  await setAudioCacheLimit(Infinity);
});

test("a loaded file plays offline", async () => {
  await load("a");
  // A change runs after each earlier write.
  await setAudioCacheLimit(Infinity);
  online = false;
  assert.equal((await fetchAudio(url("a"), 1000)).byteLength, 100);
  await assert.rejects(fetchAudio(url("b"), 1000));
});

test("the oldest files make room at the limit", async () => {
  await setAudioCacheLimit(250);
  await load("a", "b", "c");
  await setAudioCacheLimit(250);
  assert.equal(names(), "b,c");
  await setAudioCacheLimit(100);
  assert.equal(names(), "c");
  assert.deepEqual(await audioCacheStats(), { audioFiles: 1, audioBytes: 100 });
});

test("a limit of 0 keeps no file", async () => {
  await load("a");
  await setAudioCacheLimit(0);
  await load("b");
  await setAudioCacheLimit(0);
  assert.equal(names(), "");
});
