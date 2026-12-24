import type { SampleCatalogEntry } from "../protocol.ts";

const order = [
  "synth",
  "drums",
  "percussion",
  "piano",
  "orchestra",
  "wavetable",
  "dirt",
  "gm",
  "score",
  "set",
  "mine",
  "other",
];
function compare(a: string, b: string) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

export interface SoundChoice {
  name: string;
  kind: string;
  source?: string;
}

export class SoundLibrary {
  readonly entries: SampleCatalogEntry[];
  readonly names = new Set<string>();
  readonly synths = new Set<string>(["saw", "sqr", "tri", "one", "bus"]);
  readonly banks = new Map<string, string>();
  /** The sounds of each bank. The bank "" has each sample by its whole name. */
  private readonly members = new Map<string, Map<string, SampleCatalogEntry>>();

  constructor(entries: SampleCatalogEntry[]) {
    this.entries = entries.sort(
      (a, b) =>
        order.indexOf(a.category) - order.indexOf(b.category) ||
        +(b.kind === "synth") - +(a.kind === "synth") ||
        compare(a.name, b.name),
    );
    const plain = new Map<string, SampleCatalogEntry>();
    this.members.set("", plain);
    for (const item of entries) {
      const name = item.name.toLowerCase();
      this.names.add(name);
      if (item.kind === "synth") {
        this.synths.add(name);
        continue;
      }
      plain.set(name, item);
      // Either side of the separator can itself contain underscores.
      for (let i = name.indexOf("_"); i > 0; i = name.indexOf("_", i + 1)) {
        const key = name.slice(0, i);
        this.banks.set(key, item.name.slice(0, i));
        let group = this.members.get(key);
        if (!group) {
          group = new Map();
          this.members.set(key, group);
        }
        group.set(name.slice(i + 1), item);
      }
    }
    if (entries.length) for (const synth of this.synths) this.names.add(synth);
  }

  sound(bank: string, name: string) {
    return this.members.get(bank.toLowerCase())?.get(name.toLowerCase());
  }

  compatible(pattern: string): string[] {
    const required = Array.from(pattern.matchAll(/([\w-]+)(?::(\d+))?/g)).filter(
      ([, name]) => /[a-z]/i.test(name) && !this.synths.has(name.toLowerCase()),
    );
    return [...this.banks.values()]
      .filter((bank) =>
        required.length
          ? required.every(
              ([, name, index]) => (this.sound(bank, name)?.count ?? 0) > Number(index ?? 0),
            )
          : !bank.includes("_"),
      )
      .sort(compare);
  }

  choices(banks: string[]): SoundChoice[] {
    const group = this.members.get(banks[0]?.toLowerCase());
    if (!group) return this.entries;
    const out: SoundChoice[] = [];
    for (const [suffix, item] of group) {
      if (banks.every((bank) => this.sound(bank, suffix)))
        out.push({
          name: item.name.slice(banks[0].length + 1),
          kind: banks[0],
          source: item.name,
        });
    }
    return out;
  }
}

// Follow only literal receivers and simple control calls. A computed chain may replace the sound.
const link = String.raw`\s*\.(?:gain|pan|lpf|hpf|room|delay|orbit|o|speed|fast|slow|dec|decay|attack|release|cut|velocity|vel|n)\s*\([^()]*\)`;
const receiver = new RegExp(
  "\\b(?:s|sound)\\s*\\(\\s*([\"'\x60])([^\"'\x60\\\\]*)\\1\\s*\\)((?:" +
    link +
    ")*)\\s*\\.bank\\s*\\(\\s*$",
);
const applied = new RegExp(
  `^\\s*\\)(?:${link})*\\s*\\.bank\\s*\\(\\s*(["'\x60])([^"'\x60\\\\]*)\\1\\s*\\)`,
);

const numbered = new RegExp(String.raw`^\s*\)(?:${link}|\s*\.bank\s*\([^()]*\))*\s*\.n\s*\(`);

/** A later n() on this chain sets the sample number for every sound. */
export function replacesSampleNumber(text: string, afterQuote: number): boolean {
  return numbered.test(text.slice(afterQuote));
}

export function receiverPattern(text: string, beforeQuote: number): string {
  const match = receiver.exec(text.slice(0, beforeQuote));
  if (!match || match[2].includes("${") || match[2].includes("..")) return "";
  return /\.n\s*\(/.test(match[3]) ? match[2].replace(/:\d+/g, "") : match[2];
}

export function appliedBanks(text: string, afterQuote: number): string[] {
  const pattern = applied.exec(text.slice(afterQuote))?.[2];
  if (!pattern || pattern.includes("${")) return [];
  return pattern.replace(/[*?!@/]\d+/g, "").match(/[\w-]+/g) ?? [];
}

export function groups<T>(items: readonly T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}
