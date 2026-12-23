// The options of a painter, as in `_pianoroll({ cycles: 2, labels: 1 })`. They arrive as the
// text of the call, which is JavaScript and not JSON, and nothing here evaluates it. A value
// other than a plain number, flag or string counts as not given, so the painter keeps its default.

type Scalar = string | number | boolean;

/** A comment, a quoted string, or one other character. */
const TOKENS = /\/\/[^\n]*|\/\*.*?\*\/|(["'`])(?:\\.|(?!\1)[^\\])*\1|./gs;

/** Splits text at each comma outside of quotes and brackets, and drops the comments. */
function splitFields(text: string): string[] {
  const fields = [""];
  let depth = 0;
  for (const [token] of text.matchAll(TOKENS)) {
    if (/^\/[/*]/.test(token)) continue;
    if ("{[(".includes(token)) depth += 1;
    if ("}])".includes(token)) depth -= 1;
    if (token === "," && depth === 0) fields.push("");
    else fields[fields.length - 1] += token;
  }
  return fields;
}

function readScalar(text: string): Scalar | undefined {
  if (/^(["'`]).*\1$/s.test(text)) return text.slice(1, -1);
  if (text === "true" || text === "false") return text === "true";
  return text === "" || Number.isNaN(Number(text)) ? undefined : Number(text);
}

export class VizOptions {
  private readonly values = new Map<string, Scalar>();

  constructor(source: unknown) {
    const body = typeof source === "string" ? /^\s*\{(.*)\}\s*$/s.exec(source)?.[1] : undefined;
    for (const field of splitFields(body ?? "")) {
      const [, key, value] = /^\s*([^:]*?)\s*:\s*(.*?)\s*$/s.exec(field) ?? [];
      const scalar = readScalar(value ?? "");
      if (scalar !== undefined) this.values.set(key.replace(/["'`]/g, "").toLowerCase(), scalar);
    }
  }

  number(name: string): number | undefined {
    const value = this.values.get(name.toLowerCase());
    const number = value === "" ? Number.NaN : Number(value);
    return Number.isNaN(number) ? undefined : number;
  }

  /** A number inside a range, or the fallback when the score gives none. */
  within(name: string, fallback: number, low: number, high: number): number {
    const value = this.number(name);
    return value === undefined ? fallback : Math.max(low, Math.min(high, value));
  }

  flag(name: string): boolean | undefined {
    const value = this.values.get(name.toLowerCase());
    return value === undefined || typeof value === "string" ? undefined : Boolean(value);
  }

  text(name: string): string | undefined {
    const value = this.values.get(name.toLowerCase());
    return typeof value === "string" ? value : undefined;
  }
}
