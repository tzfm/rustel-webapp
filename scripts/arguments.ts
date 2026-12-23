// Writes `arguments.json`, what Mondo and Tidal know of the arguments of each function. The tables
// of native rustel hold it, so run this after an update of rustel:
//
//     node scripts/arguments.ts

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ArgumentRow } from "../web/src/engine/score/languages/notation.ts";
import { type NativeTables, readNativeTables } from "./reference.ts";

const FILE = "web/src/engine/score/languages/arguments.json";

/** One row for all the functions that take the same arguments. */
function argumentRows(tables: NativeTables): ArgumentRow[] {
  const rows = new Map<string, string[]>();
  for (const [name, row] of Object.entries(tables.arguments).sort()) {
    const key = JSON.stringify(row);
    rows.set(key, [...(rows.get(key) ?? []), name]);
  }
  return [...rows].map(([row, names]) => ({ names: names.join(" "), ...JSON.parse(row) }));
}

/** Throws when `arguments.json` is not what this version of rustel says. */
export function checkArguments(root: string, tables: NativeTables): void {
  const written = JSON.parse(readFileSync(join(root, FILE), "utf8"));
  if (JSON.stringify(written) !== JSON.stringify(argumentRows(tables))) {
    throw new Error(`${FILE} is out of date. Run \`node scripts/arguments.ts\`.`);
  }
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  writeFileSync(join(root, FILE), JSON.stringify(argumentRows(readNativeTables(root))));
  const biome = join(root, "node_modules/@biomejs/biome/bin/biome");
  execFileSync(process.execPath, [biome, "format", "--write", FILE], { cwd: root });
}
