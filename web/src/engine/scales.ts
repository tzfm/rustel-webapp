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
    const response = await fetch(new URL("scales.json.gz", import.meta.url));
    if (!response.ok || response.body === null) {
      throw new Error(`scales.json.gz HTTP ${response.status}`);
    }
    const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
    const text = await new Response(stream).text();
    JSON.parse(text);
    cachedJson = text;
    return text;
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}
