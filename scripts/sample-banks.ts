import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Bank, parseBank } from "../web/src/engine/sample-bank.ts";

interface Pin {
  base?: string;
  category: string;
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
  const maps = await Promise.all(pins.sources.map((pin) => manifest(pin, cache)));
  const banks = new Map<string, Bank>();
  const aliases = new Map<string, string[]>();
  function add(base: string, category: string, map: Manifest) {
    for (const [name, value] of Object.entries(map)) {
      if (name.startsWith("_")) continue;
      const bank = parseBank(value, base, category);
      if (!bank) throw Error(`Invalid pinned sample bank ${name}`);
      banks.set(name, bank);
    }
  }
  add(pins.inline.base, pins.inline.category, pins.inline.banks);
  pins.sources.forEach(({ base, category }, i) => {
    if (base) add(base, category, maps[i]);
    else
      for (const [name, alias] of Object.entries(maps[i])) {
        if (typeof alias === "string" || Array.isArray(alias))
          aliases.set(name.toLowerCase(), typeof alias === "string" ? [alias] : alias);
      }
  });
  const names = new Set([...banks.keys()].map((name) => name.toLowerCase()));
  const links: [string, string][] = [];
  for (const name of banks.keys()) {
    const cut = name.indexOf("_");
    if (cut < 0) continue;
    for (const alias of aliases.get(name.slice(0, cut).toLowerCase()) ?? []) {
      const key = (alias + name.slice(cut)).toLowerCase();
      if (!names.has(key)) links.push([key, name]);
      names.add(key);
    }
  }
  return { synths, banks: Object.fromEntries(banks), links };
}
