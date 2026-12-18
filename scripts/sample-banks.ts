import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Pin {
  base: string | null;
  category?: string;
  url: string;
  sha256: string;
}

type Manifest = Record<string, string | string[] | Record<string, string | string[]>>;

// Cache by content so a new pin never reuses a previous response.
async function manifest(pin: Pin, cache: string): Promise<Manifest> {
  const path = join(cache, pin.sha256);
  const matches = (data: Buffer) => createHash("sha256").update(data).digest("hex") === pin.sha256;
  if (existsSync(path)) {
    const data = readFileSync(path);
    if (matches(data)) return JSON.parse(data.toString());
  }
  const response = await fetch(pin.url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error(`Sample manifest HTTP ${response.status}: ${pin.url}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (!matches(data)) throw Error(`Sample manifest hash mismatch: ${pin.url}`);
  writeFileSync(path, data);
  return JSON.parse(data.toString());
}

// Keep the pinned bases. A manifest's own _base can point at a moving branch.
export async function sampleBanks(core: string, cache: string) {
  const pins: { sources: Pin[]; inline: { base: string; category: string; banks: Manifest } } =
    JSON.parse(readFileSync(join(core, "../runtime/assets/sample-banks.json"), "utf8"));
  const voice = readFileSync(join(core, "../voice/src/lib.rs"), "utf8");
  const list = /pub const NATIVE_SYNTH_SOUNDS[^=]*=\s*&(\[[^\]]*\])/.exec(voice);
  if (!list) throw Error("Missing native synth names");
  const synths: string[] = JSON.parse(list[1].replace(/,\s*\]/, "]"));
  synths.push("in");
  mkdirSync(cache, { recursive: true });
  const sources = await Promise.all(
    pins.sources.map(async (pin) => ({ ...pin, manifest: await manifest(pin, cache) })),
  );
  return { synths, sources, inline: pins.inline };
}
