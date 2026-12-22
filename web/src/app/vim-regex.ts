// Vim searches use the regex syntax of Rust, as the terminal Studio does. This
// module writes such a pattern as a JavaScript one.

const MAX_SOURCE = 4096;
const WORD = "\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}";
const CLASSES: Record<string, string> = {
  d: "\\p{Nd}",
  D: "\\P{Nd}",
  s: "\\p{White_Space}",
  S: "\\P{White_Space}",
  w: `[${WORD}]`,
  W: `[^${WORD}]`,
};
const CONTROLS: Record<string, number> = { a: 7, t: 9, n: 10, v: 11, f: 12, r: 13 };
const POSIX: Record<string, string> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  ascii: "\\x00-\\x7F",
  blank: "\\t ",
  cntrl: "\\x00-\\x1F\\x7F",
  digit: "0-9",
  graph: "\\x21-\\x7E",
  lower: "a-z",
  print: "\\x20-\\x7E",
  punct: "\\x21-\\x2F\\x3A-\\x40\\x5B-\\x60\\x7B-\\x7E",
  space: "\\t\\n\\v\\f\\r ",
  upper: "A-Z",
  word: "0-9A-Za-z_",
  xdigit: "0-9A-Fa-f",
};
const START = "(?:(?<![^]))";
const END = "(?:(?![^]))";
const edges = (word: string): Record<string, string> => {
  const at = (before: boolean, after: boolean) =>
    `(?<${before ? "=" : "!"}[${word}])(?${after ? "=" : "!"}[${word}])`;
  return {
    b: `(?:${at(false, true)}|${at(true, false)})`,
    B: `(?:${at(false, false)}|${at(true, true)})`,
    "<": `(?:${at(false, true)})`,
    ">": `(?:${at(true, false)})`,
    "{start}": `(?:${at(false, true)})`,
    "{end}": `(?:${at(true, false)})`,
    "{start-half}": `(?:(?<![${word}]))`,
    "{end-half}": `(?:(?![${word}]))`,
  };
};
const EDGES = edges(WORD);
// Without the `u` flag, words, digits and blanks are those of ASCII.
const ASCII_EDGES = edges(POSIX.word);
const ASCII_CLASSES: Record<string, string> = {
  d: `[${POSIX.digit}]`,
  s: `[${POSIX.space}]`,
  w: `[${POSIX.word}]`,
};

class BadPattern extends Error {}

const literal = (char: string): string => (/[$(-+./?[-^{-}]/.test(char) ? `\\${char}` : char);
const unit = (code: number): string => `\\u{${code.toString(16)}}`;

function valid(source: string): boolean {
  try {
    new RegExp(source, "v");
    return true;
  } catch {
    return false;
  }
}

/** The name of a property as JavaScript spells it: `old_italic` is `Old_Italic`. */
const titled = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/(^|[ _-])([a-z])/g, (_, gap, c) => (gap ? "_" : "") + c.toUpperCase());

function property(text: string, negated: boolean): string {
  const [key, value] = text.split(/!=|[=:]/);
  const open = negated !== text.includes("!=") ? "\\P{" : "\\p{";
  const names =
    value === undefined
      ? [text, titled(text), text.toUpperCase(), `Script=${titled(text)}`]
      : [`${titled(key)}=${titled(value)}`, `${key.toLowerCase()}=${titled(value)}`];
  const name = names.find((candidate) => valid(`${open}${candidate}}`));
  if (name === undefined) throw new BadPattern();
  return `${open}${name}}`;
}

type Flag = "i" | "m" | "s" | "x" | "U" | "u" | "R";

class Translator {
  private readonly text: string;
  private at = 0;
  private flags: Record<Flag, boolean>;
  private readonly names = new Set<string>();

  constructor(pattern: string, ignoreCase: boolean) {
    this.text = pattern;
    // `R` only concerns carriage returns.
    this.flags = { i: ignoreCase, m: false, s: false, x: false, U: false, u: true, R: false };
  }

  run(): string {
    const out = this.alternatives();
    if (this.at < this.text.length) throw new BadPattern();
    return out;
  }

  /** Without the `u` flag a set could match one byte of a character. */
  private needsUnicode(): void {
    if (!this.flags.u) throw new BadPattern();
  }

  private peek(ahead = 0): string {
    return this.text[this.at + ahead] ?? "";
  }

  private take(): string {
    if (this.at >= this.text.length) throw new BadPattern();
    const char = String.fromCodePoint(this.text.codePointAt(this.at) ?? 0);
    this.at += char.length;
    return char;
  }

  private eat(token: string): boolean {
    if (!this.text.startsWith(token, this.at)) return false;
    this.at += token.length;
    return true;
  }

  /** The text up to `end`, and past it. */
  private until(end: string): string {
    const stop = this.text.indexOf(end, this.at);
    if (stop < 0) throw new BadPattern();
    const out = this.text.slice(this.at, stop);
    this.at = stop + end.length;
    return out;
  }

  /** With the `x` flag, blanks and comments have no meaning. */
  private skipSpace(): void {
    if (!this.flags.x) return;
    const gap = /^(?:\s|#[^\n]*)+/.exec(this.text.slice(this.at));
    if (gap) this.at += gap[0].length;
  }

  private alternatives(): string {
    const { i } = this.flags;
    let out = "";
    let atom = -1;
    // The group that carries a changed `i` flag to the end of this one.
    let scope = "";
    for (;;) {
      this.skipSpace();
      const c = this.peek();
      if (c === "" || c === ")") return scope ? `${out})` : out;
      if (c === "|") {
        this.at += 1;
        out += scope ? `)|${scope}` : "|";
        atom = -1;
      } else if (/[*+?{]/.test(c)) {
        if (atom < 0) throw new BadPattern();
        out = `${out.slice(0, atom)}(?:${out.slice(atom)})${this.quantifier()}`;
        if (out.length > MAX_SOURCE) throw new BadPattern();
        atom = -1;
      } else {
        const piece = this.atom();
        if (piece !== null) {
          atom = out.length;
          out += piece;
          continue;
        }
        // A flag setting takes no quantifier.
        atom = -1;
        const next = this.flags.i === i ? "" : i ? "(?-i:" : "(?i:";
        if (next !== scope) out += (scope ? ")" : "") + next;
        scope = next;
      }
    }
  }

  private quantifier(): string {
    let out = this.take();
    if (out === "{") {
      const range = /^(\d+)(,?)(\d*)$/.exec(this.until("}").replace(/\s/g, ""));
      if (range === null || (range[3] !== "" && Number(range[3]) < Number(range[1]))) {
        throw new BadPattern();
      }
      out = `{${range[0]}}`;
      this.skipSpace();
    }
    return this.eat("?") !== this.flags.U ? `${out}?` : out;
  }

  private atom(): string | null {
    const c = this.take();
    if (c === "(") return this.group();
    if (c === "[") return this.charClass();
    if (c === "\\") return this.escape();
    if (c === ".") {
      this.needsUnicode();
      return this.flags.s ? "[^]" : "[^\\n]";
    }
    if (c === "^") return this.flags.m ? "(?:(?<![^\\n]))" : START;
    if (c === "$") return this.flags.m ? "(?:(?![^\\n]))" : END;
    return literal(c);
  }

  /** The group after its `(`, or null for a flag setting such as `(?i)`. */
  private group(): string | null {
    const outer = { ...this.flags };
    this.skipSpace();
    if (/^\?<?[=!]/.test(this.text.slice(this.at))) throw new BadPattern();
    if (this.eat("?P<") || this.eat("?<")) {
      const name = this.until(">");
      if (!/^[\p{Alphabetic}_][\p{Alphabetic}\p{N}_.[\]]*$/u.test(name) || this.names.has(name)) {
        throw new BadPattern();
      }
      this.names.add(name);
    } else if (this.eat("?") && this.readFlags()) {
      return null;
    }
    const own = this.flags.i === outer.i ? "" : this.flags.i ? "i" : "-i";
    const body = this.alternatives();
    if (!this.eat(")")) throw new BadPattern();
    this.flags = outer;
    return `(?${own}:${body})`;
  }

  /** Reads `flags)` or `flags:`. True for the first form, which has a flag. */
  private readFlags(): boolean {
    const seen = new Set<string>();
    let last = "";
    for (;;) {
      const c = this.take();
      if ((c === ")" || c === ":") && last !== "-") {
        if (c === ")" && last === "") throw new BadPattern();
        return c === ")";
      }
      const off = seen.has("-");
      if (seen.has(c) || !(c === "-" || c in this.flags)) throw new BadPattern();
      seen.add(c);
      last = c;
      if (c !== "-") this.flags[c as Flag] = !off;
    }
  }

  private codePoint(digits: string): number {
    const code = /^[0-9A-Fa-f]+$/.test(digits) ? Number.parseInt(digits, 16) : -1;
    if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new BadPattern();
    return code;
  }

  /** The character or set an escape names. Null when it names a place. */
  private escaped(c: string): { source: string; code: number | null } | null {
    if (!this.flags.u && c in ASCII_CLASSES) return { source: ASCII_CLASSES[c], code: null };
    if (c in CLASSES || c === "p" || c === "P") this.needsUnicode();
    if (c in CLASSES) return { source: CLASSES[c], code: null };
    if (c === "p" || c === "P") {
      const name = this.eat("{") ? this.until("}") : this.take();
      return { source: property(name, c === "P"), code: null };
    }
    let code = CONTROLS[c] ?? c.charCodeAt(0);
    if (c === "x" || c === "u" || c === "U") {
      let digits: string;
      if (this.eat("{")) {
        digits = this.until("}");
      } else {
        const size = c === "x" ? 2 : c === "u" ? 4 : 8;
        digits = this.text.slice(this.at, this.at + size);
        if (digits.length < size) throw new BadPattern();
        this.at += size;
      }
      code = this.codePoint(digits);
    } else if (!(c in CONTROLS) && (/[0-9A-Za-z<>]/.test(c) || c.charCodeAt(0) > 0x7f)) {
      return null;
    }
    return { source: unit(code), code };
  }

  private escape(): string {
    const c = this.take();
    if (c === "A") return START;
    if (c === "z") return END;
    const table = this.flags.u ? EDGES : ASCII_EDGES;
    const edge = c === "b" ? /^\{[a-z-]+\}/.exec(this.text.slice(this.at))?.[0] : undefined;
    if (edge !== undefined && edge in table) {
      this.at += edge.length;
      return table[edge];
    }
    if (c in table) return table[c];
    const hit = this.escaped(c);
    if (hit === null) throw new BadPattern();
    return hit.source;
  }

  /** The class after its `[`. */
  private charClass(): string {
    const negated = this.eat("^");
    if (negated) this.needsUnicode();
    let out = "";
    let operator = "";
    let items = "";
    this.skipSpace();
    while (this.eat("-")) items += unit(45);
    if (items === "" && this.eat("]")) items = unit(93);
    for (;;) {
      this.skipSpace();
      const ended = this.eat("]");
      const next = ended ? "]" : (["&&", "--", "~~"].find((sign) => this.eat(sign)) ?? "");
      if (next !== "") {
        const set = `[${items}]`;
        if (operator === "") out = set;
        else if (operator === "~~") out = `[[${out}--${set}][${set}--${out}]]`;
        else out = `[${out}${operator}${set}]`;
        if (out.length > MAX_SOURCE) throw new BadPattern();
        if (ended) return `[${negated ? "^" : ""}${out}]`;
        operator = next;
        items = "";
        continue;
      }
      const posix = /^\[:(\^?)([a-z]+):\]/.exec(this.text.slice(this.at));
      if (posix !== null) {
        if (!Object.hasOwn(POSIX, posix[2])) throw new BadPattern();
        this.at += posix[0].length;
        if (posix[1] !== "") this.needsUnicode();
        items += `[${posix[1]}${POSIX[posix[2]]}]`;
      } else if (this.eat("[")) {
        items += this.charClass();
      } else {
        items += this.classRange();
      }
    }
  }

  private classRange(): string {
    const low = this.classItem();
    this.skipSpace();
    if (this.peek() !== "-" || this.peek(1) === "]" || this.peek(1) === "-") return low.source;
    this.at += 1;
    this.skipSpace();
    const high = this.classItem();
    if (low.code === null || high.code === null || high.code < low.code) throw new BadPattern();
    return `${low.source}-${high.source}`;
  }

  private classItem(): { source: string; code: number | null } {
    const c = this.take();
    const code = c.codePointAt(0) ?? 0;
    const item = c === "\\" ? this.escaped(this.take()) : { source: unit(code), code };
    if (item === null) throw new BadPattern();
    return item;
  }
}

/** A Rust regex as a JavaScript one, or null for a bad pattern. */
export function rustRegex(pattern: string): RegExp | null {
  // A leading flag becomes the flag of the whole pattern, which older browsers
  // can read too.
  const all = pattern.startsWith("(?i)");
  try {
    const source = new Translator(all ? pattern.slice(4) : pattern, all).run();
    return new RegExp(source, all ? "giv" : "gv");
  } catch (error) {
    if (
      error instanceof BadPattern ||
      error instanceof SyntaxError ||
      error instanceof RangeError
    ) {
      return null;
    }
    throw error;
  }
}

/** Each match of `pattern` in `text` that holds a character, or null for a bad
 * pattern. */
export function findAll(pattern: string, text: string): [number, number][] | null {
  const regex = rustRegex(pattern);
  if (regex === null) return null;
  const out: [number, number][] = [];
  for (const match of text.matchAll(regex)) {
    if (match[0] !== "") out.push([match.index, match.index + match[0].length]);
  }
  return out;
}
