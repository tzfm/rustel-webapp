// What native Studio knows about the numbers of the reference, from the source of rustel: the
// travel of a slider on each, the options that an object takes as numbers, and the names of the
// controls. The build stops when it cannot read a table, so the page never falls behind it in
// silence.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { RefOption, RefParamDoc } from "../web/src/app/browser.ts";
import { guessWithRoom, type Travel } from "../web/src/app/knob-ranges.ts";

export interface ReferenceNumbers {
  travel(entry: string, parameter: string): Travel | undefined;
  options(entry: string, parameters: readonly RefParamDoc[]): RefOption[];
  isControl(name: string): boolean;
}

/** How a painter reads an option: its value when the score leaves it out, and its bounds. False
 * for an option that it does not draw. */
type PainterNumber = [value: number, min: number, max: number] | false;

const CALL_RE = /(\w+)\(\s*((?:(?:"[^"]*"|-?[\w.]+)\s*,\s*)*(?:"[^"]*"|-?[\w.]+)?)\s*\)/g;
const argsOf = (list: string): string[] =>
  [...list.matchAll(/"([^"]*)"|(-?[\w.]+)/g)].map(([, text, bare]) => text ?? bare);

/** The calls in the table `name`, each with its arguments. */
function tableRows(source: string, name: string): { call: string; args: string[] }[] {
  const at = source.search(new RegExp(`\\b${name}: &\\[\\w+\\] = &\\[`));
  const from = source.indexOf("= &[", at) + 4;
  const table = source.slice(from, source.indexOf("\n];", from)).replace(/\/\/.*/g, "");
  const rest = table.replace(CALL_RE, "").replace(/[\s,]/g, "");
  if (at < 0 || rest !== "") throw new Error(`Cannot read ${name} of rustel: ${rest}`);
  return [...table.matchAll(CALL_RE)].map(([, call, list]) => ({ call, args: argsOf(list) }));
}

/** The functions that make a row, such as `count` and `share`. Each gives the entry, the
 * parameter, the ends and the step for its own arguments. */
function rowBuilders(source: string): (call: string, args: string[]) => string[] {
  const bodies = new Map<string, { params: string[]; call?: string; values: string[] }>();
  const functions = /const fn (\w+)\(([^)]*)\) -> ReferenceNumber \{(.*?)\n\}/gs;
  for (const [, name, list, body] of source.matchAll(functions)) {
    const params = [...list.matchAll(/(\w+):/g)].map(([, param]) => param);
    const inner = new RegExp(CALL_RE.source).exec(body);
    const fields = [...body.matchAll(/(\w+)(?:: ([\w.]+))?,/g)];
    bodies.set(
      name,
      inner === null
        ? { params, values: fields.map(([, field, value]) => value ?? field) }
        : { params, call: inner[1], values: argsOf(inner[2]) },
    );
  }
  const build = (name: string, args: string[]): string[] => {
    const body = bodies.get(name);
    if (body === undefined) throw new Error(`Cannot read the range ${name} of rustel`);
    const values = body.values.map((value) => args[body.params.indexOf(value)] ?? value);
    return body.call === undefined ? values : build(body.call, values);
  };
  return build;
}

const DEFAULT_RE = /(?:defaults? to |\(default )(-?\d+(?:\.\d+)?)|(-?\d+(?:\.\d+)?) by default/i;
const SPAN_RE = /(?:^|[^\w.-])(-?\d+(?:\.\d+)?) to (-?\d+(?:\.\d+)?)/;
const ENDS_RE = /(-?\d+(?:\.\d+)?) = [^,()]+, (-?\d+(?:\.\d+)?) = /;
const CHOICE_RE = /\((\d+)\)/g;
const ALIASES_RE = /Alias(?:es)?: ([\w, ]+)/;

/** An option as its documentation has it: `0 to 1`, `-1 = relaxed, 1 = snappy`, or a list of
 * numbered choices. Undefined for one that takes no number. */
function numberOption(
  key: string,
  { type = "", desc = "" }: RefParamDoc,
  drawn: Exclude<PainterNumber, false> | undefined,
): RefOption | undefined {
  const types = type.split("|").map((name) => name.trim().toLowerCase());
  const [boolean, integer] = [types.includes("boolean"), types.includes("integer")];
  // A colour takes text. An FX index names a stage, so a move would send the signal elsewhere.
  if (!(boolean || integer || types.includes("number")) || /color$|^fxi$/i.test(key)) return;
  const text = DEFAULT_RE.exec(desc);
  const value = drawn?.[0] ?? (text ? Number(text[1] ?? text[2]) : undefined);
  const choices = [...desc.matchAll(CHOICE_RE)].map((choice) => Number(choice[1]));
  const ends =
    drawn?.slice(1) ??
    (SPAN_RE.exec(desc) ?? ENDS_RE.exec(desc))?.slice(1).map(Number) ??
    (choices.length > 1 ? choices : []);
  const [min, max] = [Math.min(...ends), Math.max(...ends)];
  let range = guessWithRoom(value ?? 0);
  if (boolean) range = [0, 1, 1];
  else if (min < max) {
    const whole = integer || choices.length > 1 || max - min > 100;
    range = [min, max, whole ? 1 : max - min > 10 ? 0.1 : 0.01];
  } else if (/midi/i.test(key)) range = [0, 127, 1];
  else if (integer) range = value ? [value < 1 ? range[0] : 1, range[1], 1] : [0, 10, 1];
  const aliases = ALIASES_RE.exec(desc)?.[1]
    .split(",")
    .map((name) => name.trim());
  return {
    key,
    ...(aliases && { aliases: aliases.filter((name) => name !== "") }),
    range,
    ...(value !== undefined && { value }),
  };
}

const rustFiles = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".rs"))
    .map((name) => join(dir, name));

export function readReferenceNumbers(coreDir: string): ReferenceNumbers {
  const read = (...path: string[]) => readFileSync(join(coreDir, ...path), "utf8");
  // A name can differ from its entry by its capitals, as `setCpm` does.
  const keyOf = (entry: string, parameter: string) => `${entry} ${parameter}`.toLowerCase();

  const core = read("src/reference/numbers.rs");
  const build = rowBuilders(core);
  const travels = new Map<string, Travel>();
  const extensions = rustFiles(join(coreDir, "../ext/src")).map((path) =>
    readFileSync(path, "utf8"),
  );
  for (const source of [core, ...extensions]) {
    if (!/\bREFERENCE_NUMBERS: &\[ReferenceNumber\]/.test(source)) continue;
    for (const { call, args } of tableRows(source, "REFERENCE_NUMBERS")) {
      const [entry, parameter, ...ends] = build(call, args);
      const travel = ends.map(Number);
      if (travel.length !== 3 || !travel.every(Number.isFinite) || travel[0] >= travel[1]) {
        throw new Error(`Cannot read the range of ${entry} ${parameter} of rustel`);
      }
      const key = keyOf(entry, parameter);
      if (!travels.has(key)) travels.set(key, travel as Travel);
    }
  }

  const painters = new Map<string, PainterNumber>();
  const drawn = read("../studio/src/visuals/painter.rs");
  const table = drawn.slice(drawn.indexOf("PAINTER_TERMINAL: &[PainterTerminal] = &["));
  for (const part of table.slice(0, table.indexOf("\n];")).split("PainterTerminal {").slice(1)) {
    const name = /painter: "(\w+)"/.exec(part)?.[1] ?? "";
    for (const [, option, note] of part.matchAll(/\(\s*"(\w+)",\s*"((?:[^"\\]|\\.)*)",?\s*\)/g)) {
      if (note.startsWith("ignored")) painters.set(keyOf(name, option), false);
    }
    const numbers = part.slice(part.indexOf("numbers: &["));
    for (const [, call, list] of numbers.matchAll(CALL_RE)) {
      const [option, ...values] = argsOf(list);
      if (call !== "number" || values.length !== 3)
        throw new Error(`Cannot read ${name} ${option}`);
      painters.set(keyOf(name, option), values.map(Number) as [number, number, number]);
    }
  }
  if (painters.size === 0) throw new Error("Cannot read PAINTER_TERMINAL of rustel");

  const controls = new Set<string>();
  for (const path of rustFiles(join(coreDir, "src/control_catalog"))) {
    // The first name sets the control. The names after it are what a compound value fills.
    const rows = /ControlRow \{\s*names: &\[([^\]]*)\],\s*aliases: &\[([^\]]*)\]/g;
    for (const [, names, aliases] of readFileSync(path, "utf8").matchAll(rows)) {
      for (const name of [argsOf(names)[0], ...argsOf(aliases)]) controls.add(name);
    }
  }
  if (controls.size === 0) throw new Error("Cannot read the control catalog of rustel");

  return {
    travel: (entry, parameter) => travels.get(keyOf(entry, parameter)),
    options(entry, parameters) {
      const at = parameters.findIndex(
        ({ name, type }) => /^object$/i.test(type ?? "") && /^(?:options|config)$/.test(name),
      );
      if (at < 0) return [];
      // The keys are the parameters after the object, or the ones that carry its name.
      const prefix = `${parameters[at].name}.`;
      const rest = parameters.slice(at + 1);
      const named = rest.filter(({ name }) => name.startsWith(prefix));
      return (named.length > 0 ? named : rest).flatMap((parameter) => {
        const key = parameter.name.slice(named.length > 0 ? prefix.length : 0);
        const drawn = painters.get(keyOf(entry, key));
        return drawn === false ? [] : (numberOption(key, parameter, drawn) ?? []);
      });
    },
    isControl: (name) => controls.has(name),
  };
}
