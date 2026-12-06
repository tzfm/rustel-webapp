// Lazy loader for the 3,304 Tune.js microtonal scales (`scales.json.gz`).
// Fetches and decompresses via native DecompressionStream only on first use so
// first page load pays 0 bytes.

let cachedJson: string | null = null;
let inflight: Promise<string> | null = null;

export function hasLoadedScales(): boolean {
  return cachedJson !== null;
}

export function getLoadedScalesJson(): string | null {
  return cachedJson;
}

/** Fetches and decompresses `scales.json.gz` from the engine origin once. */
export async function loadScalesJson(): Promise<string> {
  if (cachedJson !== null) return cachedJson;
  if (inflight !== null) return inflight;
  inflight = (async () => {
    const res = await fetch(new URL("scales.json.gz", import.meta.url));
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    cachedJson = await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).text();
    return cachedJson;
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}
