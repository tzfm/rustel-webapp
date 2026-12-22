// Reads one argument of a Hydra call from the text of the score: a number, a
// list that moves with the time, or a callback. The page runs no score code,
// so a callback is an expression of the small language that native rustel
// compiles for its shaders.

/** What an argument can read while a frame is drawn. */
export interface HydraFrame {
  /** Seconds since the picture started. */
  time: number;
  width: number;
  height: number;
  /** The pointer, in pixels from the top-left corner of the picture. */
  pointer: () => { x: number; y: number };
  /** The audio bands of `a.fft`. */
  fft: ArrayLike<number>;
}

/** The value of an argument in a frame. */
export type HydraValue = (frame: HydraFrame) => number;

// The limits of native rustel for one callback.
export const MAX_ARGUMENT_LENGTH = 4096;
const MAX_DEPTH = 24;

/** Hydra steps through a list at 30 beats a minute. */
const BEATS_PER_SECOND = 0.5;

const TOKEN_RE =
  /\s+|\/\/[^\n]*|\/\*.*?\*\/|((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|\.?[a-z_$][\w$]*(?:\.[a-z_$][\w$]*)*|'[^'\\\n]*'|"[^"\\\n]*"|=>|[=!]==?|[<>]=?|&&|\|\||[-+*/%!?:(),[\]])/gisy;

/** Each operator with its rank. A higher rank binds tighter. */
const OPERATORS = new Map<string, readonly [number, (a: number, b: number) => number]>([
  ["||", [1, (a, b) => a || b]],
  ["&&", [2, (a, b) => a && b]],
  ["==", [3, (a, b) => Number(a === b)]],
  ["===", [3, (a, b) => Number(a === b)]],
  ["!=", [3, (a, b) => Number(a !== b)]],
  ["!==", [3, (a, b) => Number(a !== b)]],
  ["<", [4, (a, b) => Number(a < b)]],
  [">", [4, (a, b) => Number(a > b)]],
  ["<=", [4, (a, b) => Number(a <= b)]],
  [">=", [4, (a, b) => Number(a >= b)]],
  ["+", [5, (a, b) => a + b]],
  ["-", [5, (a, b) => a - b]],
  ["*", [6, (a, b) => a * b]],
  ["/", [6, (a, b) => a / b]],
  ["%", [6, (a, b) => a % b]],
]);

const READS = new Map<string, HydraValue>([
  ["time", (f) => f.time],
  ["width", (f) => f.width],
  ["height", (f) => f.height],
  ["mouse.x", (f) => f.pointer().x],
  ["mouse.y", (f) => f.pointer().y],
]);

const MATH_CALLS = new Set(
  (
    "sin cos tan asin acos atan atan2 floor ceil round trunc abs sign sqrt exp " +
    "log log2 log10 pow min max hypot random"
  ).split(" "),
);

/** Hydra's curves for `.ease(name)`. */
const CURVES = new Map<string, (t: number) => number>([
  ["linear", (t) => t],
  ["sin", (t) => (1 - Math.cos(Math.PI * t)) / 2],
]);
for (const [index, name] of ["Quad", "Cubic", "Quart", "Quint"].entries()) {
  const power = index + 2;
  CURVES.set(`easeIn${name}`, (t) => t ** power);
  CURVES.set(`easeOut${name}`, (t) => 1 - (1 - t) ** power);
  CURVES.set(`easeInOut${name}`, (t) =>
    t < 0.5 ? (2 * t) ** power / 2 : 1 - (2 - 2 * t) ** power / 2,
  );
}

/** The frame for a value that is the same in each frame. */
const STILL: HydraFrame = {
  time: 0,
  width: 0,
  height: 0,
  pointer: () => ({ x: 0, y: 0 }),
  fft: [],
};

/**
 * Reads the text of one argument. The result is a number when each frame has
 * the same one, and null when the page cannot compute it, as for `H(pattern)`.
 */
export function readHydraArgument(text: string): number | HydraValue | null {
  if (text.length > MAX_ARGUMENT_LENGTH) return null;
  try {
    const reader = new ArgumentReader(text);
    const value = reader.argument();
    return reader.moves ? value : value(STILL);
  } catch {
    return null;
  }
}

class ArgumentReader {
  /** The next frame can have another value. */
  moves = false;
  private readonly tokens: string[] = [];
  private at = 0;

  constructor(text: string) {
    TOKEN_RE.lastIndex = 0;
    while (TOKEN_RE.lastIndex < text.length) {
      const match = TOKEN_RE.exec(text);
      if (match === null) throw new SyntaxError("not an argument");
      if (match[1] !== undefined) this.tokens.push(match[1]);
    }
  }

  argument(): HydraValue {
    if (this.tokens.slice(0, 3).join("") === "()=>") this.at = 3;
    const value = this.at === 0 && this.take("[") ? this.list() : this.expression(0, 0);
    if (this.at < this.tokens.length) throw new SyntaxError("more than one argument");
    return value;
  }

  private peek(): string {
    return this.tokens[this.at] ?? "";
  }

  private next(): string {
    this.at += 1;
    return this.tokens[this.at - 1] ?? "";
  }

  private take(token: string): boolean {
    if (this.peek() !== token) return false;
    this.at += 1;
    return true;
  }

  private expect(token: string): void {
    if (!this.take(token)) throw new SyntaxError(`expected ${token}`);
  }

  /** Values with commas between them, up to the bracket that closes them. */
  private values<T>(close: string, read: () => T): T[] {
    const values: T[] = [];
    while (!this.take(close)) {
      values.push(read());
      if (this.peek() !== close) this.expect(",");
    }
    return values;
  }

  /** The operators that bind tighter than `rank`, from left to right. */
  private expression(rank: number, depth: number): HydraValue {
    if (depth > MAX_DEPTH) throw new RangeError("nested too deep");
    let value = this.operand(depth);
    let operator = OPERATORS.get(this.peek());
    while (operator !== undefined && operator[0] > rank) {
      this.at += 1;
      const [own, apply] = operator;
      const left = value;
      const right = this.expression(own, depth);
      value = (f) => apply(left(f), right(f));
      operator = OPERATORS.get(this.peek());
    }
    if (rank > 0 || !this.take("?")) return value;
    const test = value;
    const yes = this.expression(0, depth + 1);
    this.expect(":");
    const no = this.expression(0, depth + 1);
    return (f) => (test(f) ? yes(f) : no(f));
  }

  private operand(depth: number): HydraValue {
    if (depth > MAX_DEPTH) throw new RangeError("nested too deep");
    const token = this.next();
    if (token === "(") {
      const value = this.expression(0, depth + 1);
      this.expect(")");
      return value;
    }
    if (token === "+") return this.operand(depth + 1);
    if (token === "-" || token === "!") {
      const value = this.operand(depth + 1);
      return token === "-" ? (f) => -value(f) : (f) => Number(!value(f));
    }
    if (token === "a.fft") {
      this.expect("[");
      const band = numberOf(this.next());
      this.expect("]");
      this.moves = true;
      return (f) => f.fft[band] ?? 0;
    }
    if (token.startsWith("Math.")) return this.math(token.slice(5), depth);
    const read = READS.get(token);
    if (read !== undefined) {
      this.moves = true;
      return read;
    }
    const number = numberOf(token);
    return () => number;
  }

  private math(name: string, depth: number): HydraValue {
    const member = (Math as unknown as Record<string, unknown>)[name];
    if (typeof member === "number") return () => member;
    if (!MATH_CALLS.has(name)) throw new SyntaxError(`Math.${name} is not in the language`);
    const call = member as (...values: number[]) => number;
    this.expect("(");
    const values = this.values(")", () => this.expression(0, depth + 1));
    if (name === "random") this.moves = true;
    return (f) => call(...values.map((value) => value(f)));
  }

  /** A list after its `[`, with the calls that say how it moves. */
  private list(): HydraValue {
    const number = () => this.expression(0, 0)(STILL);
    let entries = this.values("]", number);
    let speed = 1;
    let smooth = 0;
    let offset = 0;
    let curve = (t: number) => t;
    while (this.at < this.tokens.length) {
      const name = this.next();
      this.expect("(");
      if (name === ".ease") {
        const [ease = "'linear'"] = this.values(")", () => this.next());
        const known = CURVES.get(ease.slice(1, -1));
        if (known === undefined) continue;
        curve = known;
        smooth = 1;
        continue;
      }
      const [first, second = 1] = this.values(")", number);
      if (name === ".fast") speed = first || 1;
      else if (name === ".smooth") smooth = first ?? 1;
      else if (name === ".offset") offset = (first ?? 0.5) % 1;
      else if (name === ".fit") {
        const low = first ?? 0;
        const least = Math.min(...entries);
        const share = (second - low) / (Math.max(...entries) - least);
        entries = entries.map((entry) => (entry - least) * share + low);
        offset = 0;
      } else throw new SyntaxError(`a list has no ${name}`);
    }
    const count = entries.length;
    if (count === 0 || !entries.every(Number.isFinite)) throw new RangeError("not a list");
    const entry = (step: number) => entries[((step % count) + count) % count];
    this.moves = count > 1;
    return (f) => {
      const position = f.time * speed * BEATS_PER_SECOND + offset - smooth / 2;
      const step = Math.floor(position);
      const from = entry(step);
      if (smooth === 0) return from;
      const share = Math.min((position - step) / smooth, 1);
      return from + curve(share) * (entry(step + 1) - from);
    };
  }
}

function numberOf(token: string): number {
  const number = Number(token || Number.NaN);
  if (Number.isNaN(number)) throw new SyntaxError(`${token} is not a number`);
  return number;
}
