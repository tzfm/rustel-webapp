// The Vim keys of the score editor. They follow the terminal Studio key by key:
// its counts, operators, text objects, register, repeats, searches and mappings.
// These keys exist only here: W B E, f F t T with ; and , { } % ~ * s S > <.

import {
  eventKey,
  isChar,
  keyParts,
  type MapMode,
  type MapStep,
  parseVimrc,
  VIM_ACTIONS,
  type VimMap,
  type VimMaps,
} from "./vim-maps.ts";
import { findAll } from "./vim-regex.ts";
import { Doc, paragraphTarget, type Range, textObject, wordTarget } from "./vim-text.ts";

export type VimMode = "normal" | "insert" | "visual" | "visual-line" | "command" | "search";

export interface VimStatus {
  enabled: boolean;
  mode: VimMode;
  pending: string;
  commandLine: string;
  message: string;
}

/** The newest yank or delete. Every score shares one. */
export interface VimRegister {
  text: string;
  linewise: boolean;
}

/** The score as Vim reads and edits it. Offsets are UTF-16 units. */
export interface VimBuffer {
  text(): string;
  /** The end of the selection that moves. */
  caret(): number;
  selection(): Range;
  /** Selects, and scrolls the caret into view. `backward` puts it at `start`. */
  setSelection(start: number, end: number, backward?: boolean): void;
  replace(from: number, to: number, insert: string, nextCaret: number): void;
  indentAfter(text: string, start: number, end: number): string;
  /** The edit that toggles the comment of the lines of a range. */
  commentEdit(
    start: number,
    end: number,
  ): { from: number; to: number; insert: string; map(at: number): number };
  matchBracket(offset: number): { a: number; b: number; matched: boolean } | null;
  /** False when no step is left. */
  undo(): boolean | undefined;
  redo(): boolean | undefined;
  onPlay(): void;
  onStop(): void;
  onCommand(cmd: string): string | null | undefined;
  /** The slider a caret at `offset` is on, up to the end of its chip and of its
   * call. */
  slider?(offset: number): { start: number; end: number; callEnd: number } | null;
  /** How many rows the view shows. */
  pageRows?(): number;
  /** The line `rows` screen rows below `line`, or above it. It counts from the
   * edge of the view when the view does not show `line`. */
  lineBeyond?(line: number, rows: number): number;
  scrollRows?(rows: number): void;
  /** Runs a key as if Vim were off. */
  pressKey?(key: string): void;
  newline?(): void;
  outdent?(): void;
  copy?(): void;
  /** False when the app has no such action. */
  runAction?(action: string): boolean;
  /** The system clipboard, for a player who shares it with Vim. */
  readClipboard?(): Promise<string> | null;
  writeClipboard?(text: string): void;
}

type Operator = "d" | "c" | "y" | "gc" | ">" | "<";

/** Visual covers both of its ends. */
interface Visual {
  anchor: number;
  head: number;
  linewise: boolean;
}

type Awaiting =
  | { kind: "g" }
  | { kind: "object"; around: boolean }
  | { kind: "find"; key: string }
  | { kind: "replace"; count: number }
  | { kind: "command"; text: string };

/** What the keys of a command gave so far. A count of 0 is no count. */
interface Pending {
  count: number;
  operator: { op: Operator; count: number } | null;
  /** A prefix that reads the next key before every other rule. */
  awaiting: Awaiting | null;
}

/** One step of an insert, as `.` types it again. An edit takes `before` and
 * `after` characters around the caret, and leaves it `back` units before the end
 * of `text`. */
type InsertStep =
  | { text: string; before: number; after: number; back: number }
  | { over: string }
  | "newline"
  | "outdent"
  | "word-back"
  | "word-forward";

/** A change that `.` repeats. */
interface Change {
  run(count: number): unknown;
  count: number;
  steps: InsertStep[];
  /** How a count repeats an insert: `o` opens a line each time, `i` types on. */
  insert?: "open" | "type";
  puts?: boolean;
}

/** The size of a Visual selection, for `.` to cover from another place. */
interface Shape {
  linewise: boolean;
  /** The lines of V-LINE, or the line breaks the characters cross. */
  lines: number;
  chars: number;
}

interface Prompt {
  forward: boolean;
  text: string;
  count: number;
  message: string;
}

const MAX_COUNT = 4 * 1024 * 1024;
const MAX_TEXT = 4 * 1024 * 1024;
const MAX_REPLAYS = 1000;
const MAX_PATTERN = 256;
const MAX_COMMAND = 64;
const MAP_WAIT_MS = 1000;
const NO_REGISTER_KEY = "Register insertion is not supported";

const CARET_KEY = /^(?:Left|Right|Up|Down|Home|End|PageUp|PageDown)$/;
const NAMED_KEYS: Record<string, string> = {
  Left: "h",
  Right: "l",
  Up: "k",
  Down: "j",
  Home: "0",
  End: "$",
  Del: "x",
};

export const sharedRegister: VimRegister = { text: "", linewise: false };
const shippedMaps = parseVimrc("").maps;

const noPending = (): Pending => ({ count: 0, operator: null, awaiting: null });
const bytes = (text: string): number => new TextEncoder().encode(text).length;
const chop = (text: string): string => text.replace(/\n$/, "");
const sorted = ([a, b]: Range): Range => (a <= b ? [a, b] : [b, a]);
/** The counts before and after an operator multiply. */
const times = (before: number, after: number): number =>
  before > 0 && after > 0 ? Math.min(before * after, MAX_COUNT) : before || after;

export function hasPairAt(text: string, idx: number): boolean {
  return (
    (text.charCodeAt(idx) & 0xfc00) === 0xd800 && (text.charCodeAt(idx + 1) & 0xfc00) === 0xdc00
  );
}

export class VimController {
  /** The mappings this score follows. */
  maps: VimMaps = shippedMaps;
  private readonly onChange: () => void;
  private readonly register: VimRegister;
  private readonly buf: VimBuffer;
  private cached = new Doc("");
  private enabled = false;
  private state: "normal" | "insert" | Visual = "normal";
  private pending = noPending();
  private prompt: Prompt | null = null;
  private message = "";
  /** The column `j` and `k` aim for. */
  private goal: number | null = null;
  /** The last motion went nowhere, so a mapping ends there. */
  private blocked = false;
  /** The Visual a chord of the Studio left, while its selection stands. */
  private lastVisual: (Visual & { text: string }) | null = null;
  /** The indent `o`, `O` or `cc` copied, until the next edit. */
  private autoindent: Range | null = null;
  private lastFind: { key: string; char: string } | null = null;
  private lastSearch: { pattern: string; forward: boolean } | null = null;
  /** The caret the last match left, and that match. */
  private lastMatch: { caret: number; range: Range } | null = null;

  private lastChange: Change | null = null;
  private recording: Change | null = null;
  private replaying = false;
  /** The caret after the last edit of the open undo step of Insert. */
  private step: number | null = null;
  /** An edit of Vim itself is under way. "join" adds it to the last step. */
  private own: "" | "edit" | "join" = "";
  /** The edit under way took an undo step, so a key or a paste made it. */
  private typed = false;
  private typedKey = "";
  /** The last key was an accent that joins the next one. */
  private accent = false;
  private seen: { text: string; caret: number; start: number; end: number } | null = null;
  private composing: { text: string; caret: number; start: number; end: number } | null = null;

  /** Keys that can still become a mapping. */
  private queue: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sending = false;
  /** Steps that wait for the system clipboard. */
  private waiting: (() => void)[] | null = null;

  constructor(buf: VimBuffer, onChange: () => void, register: VimRegister = sharedRegister) {
    this.buf = buf;
    this.onChange = onChange;
    this.register = register;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  mode(): VimMode {
    if (!this.enabled) return "insert";
    if (this.prompt) return "search";
    if (this.pending.awaiting?.kind === "command") return "command";
    if (typeof this.state === "string") return this.state;
    return this.state.linewise ? "visual-line" : "visual";
  }

  setEnabled(next: boolean): void {
    this.enabled = next;
    this.restart(next ? "VIM NORMAL" : "");
  }

  /** A new text is in the editor. */
  reset(): void {
    if (this.enabled) this.restart("");
  }

  private restart(message: string): void {
    this.state = "normal";
    this.pending = noPending();
    this.prompt = null;
    this.message = message;
    this.goal = null;
    this.lastVisual = null;
    this.autoindent = null;
    this.lastMatch = null;
    this.recording = null;
    this.step = null;
    this.waiting = null;
    this.queue = [];
    clearTimeout(this.timer);
    if (this.enabled) this.normalize();
    this.look();
    this.onChange();
  }

  status(): VimStatus {
    const { pending, prompt } = this;
    const { operator, awaiting } = pending;
    const parts: string[] = [];
    let commandLine = "";
    let message = this.message;
    const line = (text: string, note: string) => (note ? `${text} \u00b7 ${note}` : text);
    if (prompt) {
      commandLine = line(`${prompt.forward ? "/" : "?"}${prompt.text}`, prompt.message);
    } else if (awaiting?.kind === "command") {
      commandLine = line(`:${awaiting.text}`, message);
      message = "";
    } else {
      if (operator) parts.push(`${operator.count > 1 ? operator.count : ""}${operator.op}`);
      if (pending.count > 0) parts.push(String(pending.count));
      if (awaiting?.kind === "g") parts.push("g");
      else if (awaiting?.kind === "object") parts.push(awaiting.around ? "a" : "i");
      else if (awaiting?.kind === "find") parts.push(awaiting.key);
      else if (awaiting?.kind === "replace") {
        parts.push(`${awaiting.count > 1 ? awaiting.count : ""}r`);
      }
      if (this.state !== "insert")
        parts.push(...this.queue.map((key) => (key === " " ? "\u2423" : key)));
    }
    return {
      enabled: this.enabled,
      mode: this.mode(),
      pending: parts.join(" "),
      commandLine,
      message,
    };
  }

  /** Where the caret shows. Visual keeps it on a character it covers. */
  shownCaret(): number {
    const { buf, lastVisual, visual } = this;
    if (visual) return visual.head;
    const [start, end] = buf.selection();
    if (lastVisual && lastVisual.text === buf.text()) {
      const band = sorted(this.band(lastVisual));
      if (band[0] === start && band[1] === end) return lastVisual.head;
    }
    return buf.caret();
  }

  /** Whether held keys wait for the rest of a mapping. */
  get holding(): boolean {
    return this.queue.length > 0;
  }

  /** The two texts of the bar: the mode or the command line, then the rest. */
  bar(): [string, string] {
    const { mode, commandLine, pending, message } = this.status();
    return [
      commandLine || `-- ${mode.toUpperCase()} --`,
      [pending, message].filter(Boolean).join("  "),
    ];
  }

  /** Returns true when Vim consumed the key event. */
  handleKeyDown(event: KeyboardEvent): boolean {
    if (!this.enabled || this.sending) return false;
    if (event.isComposing || event.keyCode === 229) {
      this.typedKey = "";
      return false;
    }
    // The browser joins an accent key with the next one and types the result.
    const joined = this.accent && this.state !== "insert";
    this.accent = event.key === "Dead";
    if (joined) return true;
    const key = eventKey(event);
    if (key === null) return false;
    this.sync();
    const { state, message } = this;
    let handled = false;
    if (event.metaKey) {
      this.flush();
      if (this.state !== "insert") this.interrupt();
    } else if (this.waiting) {
      if (key === "<Esc>" || key === "<C-[>" || key === "<C-c>") {
        this.waiting = null;
        handled = this.feed([key], true);
      } else {
        this.waiting.push(() => this.feed([key], false));
        handled = true;
      }
    } else {
      handled = this.feed([key], true);
    }
    this.typedKey = handled ? "" : key;
    if (handled) event.preventDefault();
    this.look();
    if (handled || state !== this.state || message !== this.message) this.onChange();
    return handled;
  }

  /** Text that no key event named, such as a dead key gives. */
  typeText(text: string): void {
    if (!this.enabled) return;
    this.sync();
    this.feed([...text], false);
    this.look();
    this.onChange();
  }

  /** Runs held keys whose mapping did not come. */
  flush(): void {
    clearTimeout(this.timer);
    if (!this.enabled) return;
    this.sync();
    if (this.queue.length === 0) return;
    this.drain(true, false);
    this.look();
    this.onChange();
  }

  /** The pointer or another panel takes over. */
  pause(): void {
    this.waiting = null;
    this.flush();
    this.step = null;
  }

  /** Follows a released pointer: what it selected is Visual. */
  pointer(): void {
    if (!this.enabled) return;
    this.sync();
    this.step = null;
    if (this.state === "normal") this.adopt();
    this.look();
    this.onChange();
  }

  /** A paste while `:` or `/` reads its line types into it. */
  paste(text: string): boolean {
    const { awaiting } = this.pending;
    if (!this.enabled || !(this.prompt || awaiting?.kind === "command")) return false;
    for (const char of text) if (!/\p{Cc}/u.test(char)) this.run(char);
    this.onChange();
    return true;
  }

  /** Leaves Visual and drops a waiting command, for a chord of the Studio. The
   * selection stays for the chord to act on. */
  interrupt(): void {
    this.waiting = null;
    this.prompt = null;
    this.queue = [];
    clearTimeout(this.timer);
    this.cancel();
    const { visual } = this;
    if (visual) {
      this.lastVisual = { ...visual, text: this.buf.text() };
      this.state = "normal";
    }
  }

  /** Opens the prompt of `/` from any mode, for Find of the app. */
  openSearch(): void {
    this.sync();
    this.interrupt();
    if (this.state === "insert") this.escape();
    this.prompt = { forward: true, text: "", count: 0, message: "" };
    this.look();
    this.onChange();
  }

  /** Whether the edit to come belongs to the last undo step. An insert is one
   * step until the caret moves. */
  joins(start: number, end: number): boolean {
    if (!this.enabled) return false;
    this.typed = true;
    return (
      this.own === "join" ||
      (this.state === "insert" && start === end && this.step !== null && start === this.step)
    );
  }

  /** The editor replaced `from` to `to` with `length` units. */
  edited(from: number, to: number, length: number): void {
    if (!this.enabled || this.composing) return;
    const { typed, seen, visual } = this;
    this.typed = false;
    this.autoindent = null;
    if (this.state === "insert") {
      if (typed && !this.own) this.noteEdit(from, to, length);
      this.step = typed ? this.buf.caret() : null;
    } else if (visual && seen && !this.own) {
      this.followEdit(visual, seen.text, from, to, length);
    }
    this.look();
  }

  /** An input method composes text, or has it done. */
  compose(open: boolean): void {
    if (!this.enabled) return;
    if (open) {
      this.sync();
      this.composing = this.seen;
      return;
    }
    const before = this.composing;
    this.accent = false;
    this.composing = null;
    this.autoindent = null;
    if (!before || this.state !== "insert") return;
    const text = this.buf.text();
    let from = 0;
    const least = Math.min(before.text.length, text.length);
    while (from < least && text[from] === before.text[from]) from += 1;
    let to = before.text.length;
    let end = text.length;
    while (to > from && end > from && text[end - 1] === before.text[to - 1]) {
      to -= 1;
      end -= 1;
    }
    this.seen = before;
    this.typed = false;
    if (to > from || end > from) {
      this.noteEdit(from, to, end - from);
      this.step = this.buf.caret();
    }
    this.look();
  }

  // The state of the score

  private get doc(): Doc {
    const text = this.buf.text();
    if (this.cached.text !== text) this.cached = new Doc(text);
    return this.cached;
  }

  private get visual(): Visual | null {
    return typeof this.state === "object" ? this.state : null;
  }

  private get head(): number {
    return this.visual?.head ?? this.buf.caret();
  }

  /** Whether a count, an operator, a prefix or a search waits for a key. */
  private get waits(): boolean {
    const { count, operator, awaiting } = this.pending;
    return this.prompt !== null || count > 0 || operator !== null || awaiting !== null;
  }

  private look(): void {
    const { buf } = this;
    const [start, end] = buf.selection();
    this.seen = { text: buf.text(), caret: buf.caret(), start, end };
  }

  /** Takes in what a click or a browser key did since the last look. */
  private sync(): void {
    const { seen, buf, visual, typedKey } = this;
    this.typed = false;
    const [start, end] = buf.selection();
    const caret = buf.caret();
    const moved = seen && (caret !== seen.caret || start !== seen.start || end !== seen.end);
    if (visual) {
      const band = sorted(this.band(visual));
      if (moved && (band[0] !== start || band[1] !== end)) this.settle();
    } else if (this.state !== "insert") {
      if (start === end) this.normalize();
    } else if (moved) {
      const { text } = seen;
      // The editor steps over a closing bracket instead of typing it twice.
      const over =
        isChar(typedKey) &&
        start === end &&
        seen.start === seen.end &&
        text === buf.text() &&
        caret === seen.caret + typedKey.length &&
        text.startsWith(typedKey, seen.caret);
      if (over) {
        this.noteStep({ over: typedKey });
        if (this.step !== null) this.step = caret;
      } else {
        this.breakRecording();
        this.step = null;
      }
    } else if (typedKey === "<BS>" || typedKey === "<Del>") {
      // At an end of the text these change nothing, but `.` types them again.
      const back = typedKey === "<BS>" ? 1 : 0;
      this.noteStep({ text: "", before: back, after: 1 - back, back: 0 });
    }
    this.typedKey = "";
    this.look();
  }

  private settle(): void {
    const [start, end] = this.buf.selection();
    if (this.state === "insert") return;
    if (start === end) {
      this.state = "normal";
      this.normalize();
    } else {
      // The pointer picked characters, not lines.
      if (this.visual?.linewise) this.state = "normal";
      this.adopt();
    }
  }

  /** An edit from elsewhere, such as a slider, moves the ends of Visual. An edit
   * that made its own selection ends Visual. */
  private followEdit(
    { anchor, head, linewise }: Visual,
    before: string,
    from: number,
    to: number,
    length: number,
  ): void {
    const map = (at: number, after: boolean) => {
      if (at < from) return at;
      if (at > to) return at + length - (to - from);
      return after ? from + length : from;
    };
    const old = new Doc(before);
    const first = map(Math.min(anchor, head), false);
    const end = map(old.next(Math.max(anchor, head)), true);
    const last = Math.max(this.doc.prev(end), first);
    const moved: Visual =
      head >= anchor
        ? { anchor: first, head: last, linewise }
        : { anchor: last, head: first, linewise };
    const band = sorted(this.band(moved));
    const selection = this.buf.selection();
    if (band[0] === selection[0] && band[1] === selection[1]) {
      this.state = moved;
    } else {
      this.state = "normal";
      this.pending = noPending();
    }
  }

  private place(at: number): void {
    this.goal = null;
    this.step = null;
    this.buf.setSelection(at, at);
  }

  /** Rests the caret on a character. */
  private normalize(): void {
    if (this.visual) return;
    const { buf } = this;
    const at = this.doc.clamp(buf.caret());
    const [start, end] = buf.selection();
    if (start !== at || end !== at) buf.setSelection(at, at);
  }

  /** The selection Visual draws, from its anchor to its head. */
  private band({ anchor, head, linewise }: Visual): Range {
    const { doc } = this;
    if (linewise) {
      const [first, last] = sorted([anchor, head]);
      const [start, end] = doc.lines(doc.lineOf(first), doc.lineOf(last));
      return head >= anchor ? [start, end] : [end, start];
    }
    return head >= anchor ? [anchor, doc.next(head)] : [doc.next(anchor), head];
  }

  private selectVisual(anchor: number, head: number, linewise: boolean): void {
    this.state = { anchor, head, linewise };
    this.lastVisual = null;
    this.goal = null;
    this.step = null;
    const [from, to] = this.band(this.state);
    this.buf.setSelection(Math.min(from, to), Math.max(from, to), to < from);
  }

  /** Takes the selection into Visual. True when Normal became Visual. */
  private adopt(): boolean {
    if (this.state === "insert" || this.visual?.linewise) return false;
    const [start, end] = this.buf.selection();
    if (start === end) return false;
    const wasNormal = this.state === "normal";
    const last = Math.max(this.doc.prev(end), start);
    if (this.buf.caret() === start) this.selectVisual(last, start, false);
    else this.selectVisual(start, last, false);
    return wasNormal;
  }

  /** Takes back the Visual a chord left, while its selection stands. */
  private resumeVisual(): boolean {
    const last = this.lastVisual;
    this.lastVisual = null;
    if (!last || this.state !== "normal" || last.text !== this.buf.text()) return false;
    const band = sorted(this.band(last));
    const selection = this.buf.selection();
    if (band[0] !== selection[0] || band[1] !== selection[1]) return false;
    this.selectVisual(last.anchor, last.head, last.linewise);
    return true;
  }

  private cancel(): void {
    this.pending = noPending();
    this.message = "";
    this.step = null;
  }

  private escape(): void {
    const { state, buf } = this;
    this.dropIndent();
    if (state === "insert" && this.recording) {
      this.lastChange = this.recording;
      this.recording = null;
    }
    const { doc, head } = this;
    const at = state === "insert" ? Math.max(doc.prev(head), doc.start(doc.lineOf(head))) : head;
    this.state = "normal";
    this.lastVisual = null;
    this.cancel();
    const [start, end] = buf.selection();
    if (start !== at || end !== at) this.place(at);
    else if (state !== "normal") this.goal = null;
    this.normalize();
  }

  private beginInsert(): void {
    this.cancel();
    this.state = "insert";
  }

  private edit(from: number, to: number, insert: string, caret: number, join = false): void {
    this.goal = null;
    if (from === to && insert === "") {
      this.buf.setSelection(caret, caret);
      return;
    }
    this.own = join ? "join" : "edit";
    try {
      this.buf.replace(from, to, insert, caret);
    } finally {
      this.own = "";
    }
  }

  private noteIndent(length: number): void {
    const to = this.buf.caret();
    this.autoindent = length > 0 ? [to - length, to] : null;
  }

  /** Takes back a copied indent when nothing was typed after it. */
  private dropIndent(): void {
    const note = this.autoindent;
    this.autoindent = null;
    if (!note) return;
    const [from, to] = note;
    const caret = this.buf.caret();
    this.edit(from, to, "", caret >= to ? caret - (to - from) : Math.min(caret, from), true);
  }

  private fill(text: string, linewise: boolean): void {
    // An empty change or delete keeps the last yank.
    if (text === "") return;
    this.register.text = text;
    this.register.linewise = linewise;
    this.buf.writeClipboard?.(text);
  }

  // Mappings

  private get mapMode(): MapMode | null {
    if (this.prompt || this.pending.awaiting) return null;
    if (this.pending.operator) return "operator";
    return typeof this.state === "string" ? this.state : "visual";
  }

  private get mapsHere(): VimMap[] {
    const mode = this.mapMode;
    return mode ? this.maps[mode] : [];
  }

  /** Reads keys through the mappings. The last one is `live` when its event waits
   * for the answer: false leaves it to the editor and the browser. */
  private feed(keys: string[], live: boolean): boolean {
    let handled = true;
    for (const [at, key] of keys.entries()) {
      const last = live && at === keys.length - 1;
      if (this.waiting) {
        this.waiting.push(() => this.feed([key], false));
        handled = true;
      } else if (this.queue.length > 0 || this.mapsHere.some((map) => map.keys[0] === key)) {
        this.queue.push(key);
        handled = this.drain(false, last);
      } else if (last) {
        handled = this.run(key);
      } else {
        this.press(key);
      }
    }
    return handled;
  }

  private drain(force: boolean, live: boolean): boolean {
    clearTimeout(this.timer);
    let handled = true;
    while (this.queue.length > 0) {
      const { queue } = this;
      const starts = (long: string[], short: string[]) => short.every((key, i) => long[i] === key);
      const maps = this.mapsHere;
      if (!force && maps.some((map) => map.keys.length > queue.length && starts(map.keys, queue))) {
        this.timer = setTimeout(() => this.flush(), MAP_WAIT_MS);
        return true;
      }
      const hit = maps
        .filter((map) => starts(queue, map.keys))
        .reduce<VimMap | null>((a, b) => (a && a.keys.length >= b.keys.length ? a : b), null);
      const rest = queue.slice(hit?.keys.length ?? 1);
      this.queue = [];
      if (!hit && live && rest.length === 0) return this.run(queue[0]);
      this.runSteps(hit?.steps ?? [{ key: queue[0] }]);
      handled = rest.length > 0 ? this.feed(rest, live) : true;
    }
    return handled;
  }

  /** Runs a replacement. Its keys skip the mappings. */
  private runSteps(steps: MapStep[]): void {
    for (const [at, step] of steps.entries()) {
      if (this.waiting) {
        this.waiting.push(() => this.runSteps(steps.slice(at)));
        return;
      }
      if ("action" in step) {
        this.interrupt();
        const [label, action] = VIM_ACTIONS[step.action];
        if (action === "" || this.buf.runAction?.(action) === false) {
          this.message = `Not in the web app: ${label}`;
        }
      } else {
        this.press(step.key);
        if (this.blocked) return;
      }
    }
  }

  /** A key without an event of its own. */
  private press(key: string): void {
    if (this.run(key)) return;
    this.look();
    this.typedKey = key;
    this.sending = true;
    try {
      this.buf.pressKey?.(key);
    } finally {
      this.sending = false;
    }
    this.sync();
  }

  // Keys

  /** Runs a key that no mapping took. */
  private run(key: string): boolean {
    const clipboard = this.puts(key) ? this.buf.readClipboard?.() : null;
    if (clipboard) {
      this.waitForPut(key, clipboard);
      return true;
    }
    return this.runKey(key);
  }

  private runKey(key: string): boolean {
    const { waits } = this;
    const caret = this.buf.caret();
    let handled = this.key(key);
    if (!handled && waits) {
      this.cancel();
      handled = true;
    } else if (!handled && this.state !== "insert" && keyParts(key).base !== "Tab") {
      this.interrupt();
    }
    if (handled) this.leaveSlider(caret);
    return handled;
  }

  /** Whether the key puts the register, after any count. */
  private puts(key: string): boolean {
    const { operator, awaiting } = this.pending;
    if (this.state === "insert" || this.prompt || operator || awaiting) return false;
    if (key === "p" || key === "P") return true;
    return key === "." && this.state === "normal" && this.lastChange?.puts === true;
  }

  /** A newer copy from another app is what `p` puts. */
  private waitForPut(key: string, clipboard: Promise<string>): void {
    const waiting: (() => void)[] = [];
    this.waiting = waiting;
    clipboard
      .catch(() => "")
      .then((copied) => {
        if (this.waiting !== waiting) return;
        this.waiting = null;
        const text = copied.replace(/\r\n?/g, "\n");
        if (text !== "" && text !== this.register.text) {
          this.register.text = text;
          this.register.linewise = text.endsWith("\n");
        }
        this.sync();
        this.runKey(key);
        for (const step of waiting) step();
        this.look();
        this.onChange();
      });
  }

  private key(key: string): boolean {
    this.blocked = false;
    const parts = keyParts(key);
    const { ctrl, alt, shift } = parts;
    let { base } = parts;
    if (this.prompt) {
      this.promptKey(this.prompt, key);
      return true;
    }
    if (alt) return false;
    const { pending } = this;
    if (base === "Esc" || (key === "<C-[>" && (this.state !== "normal" || this.waits))) {
      this.escape();
      return true;
    }
    if (pending.awaiting) {
      const { awaiting } = pending;
      pending.awaiting = null;
      return this.complete(awaiting, key);
    }
    if (this.state === "insert") {
      if (/^<C-(?:S-)?c>$/i.test(key)) {
        const [start, end] = this.buf.selection();
        if (start !== end) this.buf.copy?.();
        this.escape();
        return true;
      }
      this.message = key === "<C-r>" ? NO_REGISTER_KEY : "";
      if (CARET_KEY.test(base)) {
        // A caret key starts another insert, even where the caret stays.
        this.breakRecording();
        this.step = null;
      }
      return key === "<C-r>";
    }
    if (key === "<C-r>") {
      if (pending.operator) this.cancel();
      else this.redo(this.takeCount() || 1);
      return true;
    }
    // A selection of the pointer or of the browser is still a selection. The
    // commands that act on one take it as Visual.
    const visualKey = base === "v" || base === "V";
    const acts = !ctrl && !shift && /^(?:[dcyxXDCYJpPvV<>~sS]|BS|Del)$/.test(base);
    const adopted = !this.waits && acts && ((!visualKey && this.resumeVisual()) || this.adopt());
    if (adopted && visualKey) return true;
    if (
      !adopted &&
      !this.waits &&
      this.state === "normal" &&
      shift &&
      !ctrl &&
      CARET_KEY.test(base)
    ) {
      this.caretKey(base, true);
      this.adopt();
      return true;
    }
    if (key === "<C-d>" || key === "<C-u>") {
      const count = this.takeCount();
      if (pending.operator) {
        this.cancel();
      } else {
        this.message = "";
        this.halfPage(base === "d", count);
      }
      return true;
    }
    if (ctrl) return false;
    this.message = "";
    this.normalize();
    if (base === "Tab") return this.waits;
    if (base === "CR") {
      if (pending.operator) {
        this.finishMotion("j");
      } else {
        this.move("j", this.takeCount());
        this.move("^", 1);
      }
      return true;
    }
    if (base === "BS") base = this.visual ? "x" : "h";
    else base = NAMED_KEYS[base] ?? base;
    if (!isChar(base)) {
      this.interrupt();
      return false;
    }
    if (/^\d$/.test(base) && (base !== "0" || pending.count > 0)) {
      pending.count = Math.min(pending.count * 10 + Number(base), MAX_COUNT);
      return true;
    }
    if (base === "g") {
      pending.awaiting = { kind: "g" };
      return true;
    }
    if ((base === "i" || base === "a") && (pending.operator || this.visual)) {
      pending.awaiting = { kind: "object", around: base === "a" };
      return true;
    }
    if (/^[fFtT]$/.test(base)) {
      pending.awaiting = { kind: "find", key: base };
      return true;
    }
    if (base === ";" || base === ",") {
      this.repeatFind(base === ",");
      return true;
    }
    if (/^[hl jk0^$wbeGWBE{}%]$/.test(base)) {
      this.finishMotion(base === " " ? "l" : base);
      return true;
    }
    if (/^[dcy<>]$/.test(base)) {
      this.operatorKey(base as Operator);
      return true;
    }
    if (pending.operator) {
      this.cancel();
      return true;
    }
    this.command(base, this.takeCount());
    return true;
  }

  private takeCount(): number {
    const { count } = this.pending;
    this.pending.count = 0;
    return count;
  }

  private operatorKey(op: Operator): void {
    const { pending, visual } = this;
    const { operator } = pending;
    if (visual) {
      this.visualOperator(op, this.buf.selection(), visual.linewise);
    } else if (!operator) {
      pending.operator = { op, count: this.takeCount() };
    } else if (operator.op === op || (operator.op === "gc" && op === "c")) {
      // `gcc` doubles the last key of its operator, as `dd` does.
      const count = times(operator.count, this.takeCount());
      const run = (n: number) => this.operateLines(operator.op, n);
      if (run(count)) this.record(run, count);
    } else {
      this.cancel();
    }
  }

  private command(key: string, count: number): void {
    const normal = this.state === "normal";
    switch (key) {
      case ".":
        if (normal) this.repeat(count);
        return;
      case "i":
      case "a":
      case "I":
      case "A":
        if (!normal) return;
        this.enterInsert(key);
        this.record(() => this.enterInsert(key), count, { insert: "type" });
        return;
      case "o":
      case "O":
        if (!normal) return;
        this.openLine(key === "O");
        this.record(() => this.openLine(key === "O"), count, { insert: "open" });
        return;
      case "v":
      case "V":
        this.toggleVisual(key === "V");
        return;
      case "x":
      case "X":
      case "D":
      case "C":
      case "Y":
      case "s":
      case "S":
        this.editKey(key, count);
        return;
      case "p":
      case "P":
        this.putKey(key === "P", count);
        return;
      case "J":
        this.join(true, count);
        return;
      case "r":
        this.pending.awaiting = { kind: "replace", count };
        return;
      case "u":
        this.escape();
        this.undo(count || 1);
        return;
      case "/":
      case "?":
        if (!normal) return;
        this.escape();
        this.prompt = { forward: key === "/", text: "", count, message: "" };
        return;
      case "n":
      case "N":
        if (normal) this.repeatSearch(key === "N", count);
        return;
      case "*":
        if (normal) this.searchWord(count);
        return;
      case "~":
        this.flipCase(count);
        return;
      case ":":
        this.escape();
        this.pending.awaiting = { kind: "command", text: "" };
    }
  }

  /** The key after a prefix. False cancels the prefix and drops the key. */
  private complete(awaiting: Awaiting, key: string): boolean {
    const { pending } = this;
    const { base, ctrl } = keyParts(key);
    this.message = "";
    if (awaiting.kind === "command") return this.commandKey(awaiting.text, key);
    if (awaiting.kind === "replace") {
      const { count } = awaiting;
      const band = this.visual ? this.buf.selection() : null;
      const linewise = this.visual?.linewise === true;
      this.cancel();
      if (ctrl || !isChar(base)) return true;
      if (!band) {
        const run = (n: number) => this.replaceChars(n, base);
        if (run(count)) this.record(run, count);
      } else if (band[0] !== band[1]) {
        const shape = this.shapeOf(band, linewise);
        this.state = "normal";
        this.replaceBand(band, base);
        this.record((n) => this.replaceBand(this.cover(shape, n), base), 0);
      }
      return true;
    }
    if (ctrl) return false;
    if (awaiting.kind === "g") {
      this.normalize();
      if (key === "g") {
        this.finishMotion("gg");
      } else if (key === "J" && !pending.operator) {
        this.join(false, this.takeCount());
      } else if (key === "c" && this.state === "normal" && !pending.operator) {
        pending.operator = { op: "gc", count: this.takeCount() };
      } else {
        this.cancel();
      }
    } else if (!isChar(base)) {
      this.cancel();
    } else if (awaiting.kind === "find") {
      this.lastFind = { key: awaiting.key, char: base };
      this.finishMotion(`${awaiting.key}:${base}`);
    } else {
      this.finishTextObject(awaiting.around, base);
    }
    return true;
  }

  // Motions

  private repeatFind(reverse: boolean): void {
    if (!this.lastFind) {
      this.cancel();
      return;
    }
    const { key, char } = this.lastFind;
    const flipped = key === key.toLowerCase() ? key.toUpperCase() : key.toLowerCase();
    this.finishMotion(`${reverse ? flipped : key};${char}`);
  }

  private finishMotion(motion: string): void {
    const { pending } = this;
    const { operator } = pending;
    const count = times(operator?.count ?? 0, this.takeCount());
    pending.operator = null;
    if (!operator) {
      this.move(motion, count);
      return;
    }
    const run = (n: number) => this.operate(operator.op, motion, n);
    if (run(count)) this.record(run, count);
  }

  private move(motion: string, count: number): void {
    const { doc, head, visual } = this;
    let goal: number | null = null;
    if (motion === "j" || motion === "k") goal = this.goal ?? doc.column(head);
    else if (motion === "$") goal = Number.POSITIVE_INFINITY;
    const target = this.target(motion, count, false);
    if (target === null) {
      this.blocked = true;
      return;
    }
    const at = doc.clamp(target);
    if (visual) {
      this.selectVisual(visual.anchor, at, visual.linewise);
    } else {
      this.place(at);
      this.normalize();
    }
    if (/^[hljk]$/.test(motion) && this.head === head) this.blocked = true;
    this.goal = goal;
  }

  /** Where a motion ends, or null when it cannot run. */
  private target(motion: string, count: number, operator: boolean): number | null {
    const { doc, head } = this;
    const line = doc.lineOf(head);
    const n = Math.max(1, count);
    switch (motion[0]) {
      case "h":
      case "l": {
        const left = motion === "h";
        const stop = left ? doc.start(line) : doc.end(line);
        let at = head;
        for (let i = 0; i < n && at !== stop; i += 1) at = left ? doc.prev(at) : doc.next(at);
        return at;
      }
      case "j":
      case "k": {
        const row = motion === "k" ? Math.max(0, line - n) : doc.lineBelow(line, n);
        return doc.clamp(doc.atColumn(row, this.goal ?? doc.column(head)));
      }
      case "0":
        return doc.start(line);
      case "^":
        return doc.clamp(doc.indentEnd(line));
      case "$":
        return doc.end(doc.lineBelow(line, n - 1));
      case "g":
      case "G":
        return doc.indentEnd(
          motion === "G" && count === 0 ? doc.lastLine : Math.min(n - 1, doc.lastLine),
        );
      case "{":
      case "}":
        return paragraphTarget(doc, head, n, motion === "}");
      case "%":
        return this.bracketTarget();
      case "f":
      case "F":
      case "t":
      case "T":
        return this.findTarget(motion[0], motion.slice(2), n, motion[1] === ";");
      default:
        return wordTarget(doc, head, motion, n, operator);
    }
  }

  private findTarget(key: string, char: string, count: number, again: boolean): number | null {
    const { doc, head } = this;
    const line = doc.lineOf(head);
    const start = doc.start(line);
    const end = doc.end(line);
    const right = key === "f" || key === "t";
    const till = key === "t" || key === "T";
    // A repeated `t` does not stop at the character it already rests before.
    let at = again && till ? (right ? doc.next(head) : doc.prev(head)) : head;
    if (at < start || at >= end) return null;
    for (let i = 0; i < count; i += 1) {
      let found = -1;
      for (let pos = right ? doc.next(at) : doc.prev(at); ; ) {
        if (right ? pos >= end : pos < start) break;
        const next = doc.next(pos);
        if (doc.text.slice(pos, next) === char) {
          found = pos;
          break;
        }
        if (right) {
          if (next <= pos) break;
          pos = next;
        } else {
          if (pos <= start) break;
          pos = doc.prev(pos);
        }
      }
      if (found < 0) return null;
      at = found;
    }
    if (!till) return at;
    return right ? doc.prev(at) : doc.next(at);
  }

  /** The bracket that pairs with the next one on the line. */
  private bracketTarget(): number | null {
    const { doc, head } = this;
    const end = doc.end(doc.lineOf(head));
    for (let at = head; at < end; at += 1) {
      if (!"()[]{}".includes(doc.text[at])) continue;
      const pair = this.buf.matchBracket(at);
      if (pair?.matched && pair.a === at) return pair.b;
      if (pair?.matched && pair.b === at) return pair.a;
    }
    return null;
  }

  private halfPage(down: boolean, count: number): void {
    const { buf, doc, head, visual } = this;
    const rows = (count || Math.max(1, Math.floor((buf.pageRows?.() ?? 20) / 2))) * (down ? 1 : -1);
    if (count > 0) {
      this.move(down ? "j" : "k", count);
      buf.scrollRows?.(rows);
      const [start, end] = buf.selection();
      buf.setSelection(start, end, buf.caret() < end);
    } else {
      const line = doc.lineOf(head);
      const goal = this.goal ?? doc.column(head);
      const row = buf.lineBeyond?.(line, rows) ?? line + rows;
      const at = doc.clamp(doc.atColumn(Math.max(0, Math.min(row, doc.lineCount - 1)), goal));
      buf.scrollRows?.(rows);
      if (visual) {
        this.selectVisual(visual.anchor, at, visual.linewise);
      } else {
        this.place(at);
        this.normalize();
      }
      this.goal = goal;
    }
    if (this.head === head) this.blocked = true;
  }

  /** Moves the caret as an arrow does without Vim. `extend` keeps the anchor. */
  caretKey(key: string, extend: boolean): void {
    const { buf, doc } = this;
    const [start, end] = buf.selection();
    const head = buf.caret();
    const anchor = head === start ? end : start;
    const line = doc.lineOf(head);
    let goal: number | null = null;
    let at = head;
    if (key === "Left") at = doc.prev(head);
    else if (key === "Right") at = doc.next(head);
    else if (key === "End") at = doc.end(line);
    else if (key === "Home") {
      const text = doc.isBlank(line) ? doc.start(line) : doc.indentEnd(line);
      at = head === text ? doc.start(line) : text;
    } else {
      const page = key.startsWith("Page");
      const size = page ? Math.max(1, buf.pageRows?.() ?? 20) : 1;
      const rows = key.endsWith("Up") ? -size : size;
      const row = (page ? buf.lineBeyond?.(line, rows) : null) ?? line + rows;
      goal = this.goal ?? doc.column(head);
      at = doc.atColumn(Math.max(0, Math.min(row, doc.lineCount - 1)), goal);
      if (page) buf.scrollRows?.(rows);
    }
    this.goal = goal;
    const from = extend ? anchor : at;
    buf.setSelection(Math.min(from, at), Math.max(from, at), at < from);
  }

  // Operators

  private operate(op: Operator, asked: string, count: number): boolean {
    const { doc, head } = this;
    let motion = asked;
    // `cw` on a word stops at its end.
    if (op === "c" && /^[wW]$/.test(motion) && !doc.isSpace(head)) motion = `c${motion}`;
    const target = this.target(motion, count, true);
    // A motion that fails takes its operator with it.
    if (target === null || (/^[jk]$/.test(motion) && doc.lineOf(target) === doc.lineOf(head))) {
      this.cancel();
      this.blocked = true;
      return false;
    }
    const [first, last] = sorted([head, target]);
    if (/^(?:[jkG]|gg)$/.test(motion)) {
      const lines = doc.lines(doc.lineOf(first), doc.lineOf(last));
      return this.apply(op, lines, true, true, first);
    }
    // An inclusive end takes the character it rests on, never a line break.
    const inclusive = /^(?:[eE%]|c[wW]|[ft][:;])/.test(motion);
    const end = inclusive ? Math.min(doc.next(last), doc.end(doc.lineOf(last))) : last;
    return this.apply(op, [first, end], false, motion !== "$", first);
  }

  private operateLines(op: Operator, count: number): boolean {
    const { doc, head } = this;
    const line = doc.lineOf(head);
    return this.apply(op, doc.lines(line, line + Math.max(1, count) - 1), true, false, head);
  }

  /** Runs `op` over a range. The caret of a yank goes to `start`. An `exclusive`
   * range that ends where a later line starts stops before that line. True when
   * the text changed or Insert began. */
  private apply(
    op: Operator,
    range: Range,
    lines: boolean,
    exclusive: boolean,
    start: number,
  ): boolean {
    const { doc, buf } = this;
    let [from, to] = range;
    let linewise = lines;
    this.cancel();
    if (!linewise && exclusive && !this.visual) {
      const first = doc.lineOf(from);
      const last = doc.lineOf(to);
      if (last > first && to === doc.start(last)) {
        if (from <= doc.indentEnd(first)) {
          linewise = true;
          [from, to] = doc.lines(first, last - 1);
        } else {
          to = doc.end(last - 1);
        }
      }
    }
    let text = doc.text.slice(from, to);
    const ended = from < to && to === doc.start(doc.lineOf(to));
    if (linewise && !ended) text += "\n";
    this.state = "normal";
    const empty = from === to;
    if (((empty && !linewise) || doc.text === "") && op !== "c") {
      this.place(start);
      this.normalize();
      return false;
    }
    // The drawn line after a final line break is no Vim line.
    if (linewise && empty) {
      this.place(start);
      if (op === "c") this.beginInsert();
      else this.normalize();
      return op === "c";
    }
    if (op === "gc" || op === ">" || op === "<") {
      const changed = op === "gc" ? this.comment(from, to) : this.indent(from, to, op === "<");
      this.normalize();
      return changed;
    }
    if (op === "y") {
      this.fill(text, linewise);
      this.place(start);
      this.normalize();
      return false;
    }
    let insert = "";
    let indent = 0;
    if (linewise && op === "c") {
      insert = doc.text.slice(from, doc.indentEnd(doc.lineOf(from)));
      indent = insert.length;
      if (to < doc.text.length || ended) insert += "\n";
    } else if (linewise && to === doc.text.length && from > 0 && !ended) {
      from = doc.end(doc.lineOf(from) - 1);
    }
    if (op === "c") this.beginInsert();
    this.edit(from, to, insert, from + indent);
    this.fill(text, linewise);
    if (op === "c") {
      this.noteIndent(indent);
    } else {
      if (linewise) {
        const after = this.doc;
        this.place(after.indentEnd(Math.min(after.lineOf(buf.caret()), after.lastLine)));
      }
      this.normalize();
    }
    return true;
  }

  private comment(start: number, end: number): boolean {
    const { from, to, insert, map } = this.buf.commentEdit(start, end);
    if (insert === this.doc.text.slice(from, to)) return false;
    // The caret stays with its text.
    this.edit(from, to, insert, map(this.buf.caret()));
    return true;
  }

  private indent(from: number, to: number, outdent: boolean): boolean {
    const { doc } = this;
    const first = doc.lineOf(from);
    const last = doc.lineOf(Math.max(from, to - 1));
    const start = doc.start(first);
    const old = doc.text.slice(start, doc.end(last));
    const text = outdent ? old.replace(/^(?: {1,2}|\t)/gm, "") : old.replace(/^(?=.)/gm, "  ");
    if (text !== old) this.edit(start, doc.end(last), text, start);
    this.place(this.doc.indentEnd(first));
    return text !== old;
  }

  private visualOperator(op: Operator, range: Range, linewise: boolean): void {
    const shape = this.shapeOf(range, linewise);
    if (!this.apply(op, range, linewise, false, range[0])) return;
    this.record((count) => {
      const again = this.cover(shape, count);
      return this.apply(op, again, linewise, false, again[0]);
    }, 0);
  }

  private shapeOf([from, to]: Range, linewise: boolean): Shape {
    const { doc } = this;
    const first = doc.lineOf(from);
    if (linewise) {
      const last = doc.lineOf(Math.max(from, to > from ? doc.prev(to) : from));
      return { linewise, lines: last - first + 1, chars: 0 };
    }
    const last = doc.lineOf(to);
    const chars = this.count(doc, last > first ? doc.start(last) : from, to);
    return { linewise, lines: last - first, chars: last > first ? chars : Math.max(1, chars) };
  }

  /** The range a shape covers from the caret. A count replaces its size. */
  private cover({ linewise, lines, chars }: Shape, count: number): Range {
    const { doc, head } = this;
    const line = doc.lineOf(head);
    if (linewise) return doc.lines(line, line + (count || lines) - 1);
    const last = lines > 0 ? doc.lineBelow(line, lines) : line;
    let to = lines > 0 ? doc.start(last) : head;
    const size = lines > 0 ? chars : count || chars;
    for (let i = 0; i < size && to < doc.end(last); i += 1) to = doc.next(to);
    return [head, Math.max(head, to)];
  }

  private count(doc: Doc, from: number, to: number): number {
    let count = 0;
    for (let at = from; at < to; at = doc.next(at)) count += 1;
    return count;
  }

  private finishTextObject(around: boolean, key: string): void {
    const { pending } = this;
    const { operator } = pending;
    const count = times(operator?.count ?? 0, this.takeCount());
    this.cancel();
    if (operator) {
      const run = (n: number) => {
        const hit = this.object(around, key, n);
        if (!hit) return false;
        const start = operator.op === "y" ? this.head : hit.range[0];
        return this.apply(operator.op, hit.range, hit.linewise, !hit.linewise, start);
      };
      if (run(count)) this.record(run, count);
      return;
    }
    const hit = this.object(around, key, count);
    if (!hit) return;
    const { doc } = this;
    const [from, to] = hit.range;
    const last = to > from ? Math.max(from, doc.prev(to)) : from;
    if (hit.linewise) {
      this.selectVisual(from, doc.start(doc.lineOf(last)), true);
    } else if (from === to) {
      this.state = { anchor: from, head: from, linewise: false };
      this.buf.setSelection(from, from);
    } else {
      this.selectVisual(from, last, false);
    }
  }

  private object(
    around: boolean,
    key: string,
    count: number,
  ): { range: Range; linewise: boolean } | null {
    const { doc, head, visual, buf } = this;
    const band = visual && { ...visual, range: buf.selection() };
    const hit = textObject(doc, head, key, around, Math.max(1, count), band);
    if (!hit) this.message = "Text object not found";
    return hit;
  }

  // Edits

  private enterInsert(key: string): void {
    const { doc, head } = this;
    const line = doc.lineOf(head);
    let at = head;
    if (key === "a") at = Math.min(doc.next(head), doc.end(line));
    else if (key === "I") at = doc.indentEnd(line);
    else if (key === "A") at = doc.end(line);
    this.place(at);
    this.beginInsert();
  }

  private openLine(above: boolean): void {
    const { doc, buf } = this;
    const line = doc.lineOf(this.head);
    const start = doc.start(line);
    const end = doc.end(line);
    const indent = above
      ? doc.text.slice(start, doc.indentEnd(line))
      : buf.indentAfter(doc.text, start, end);
    this.beginInsert();
    if (above) this.edit(start, start, `${indent}\n`, start + indent.length);
    else this.edit(end, end, `\n${indent}`, end + 1 + indent.length);
    this.noteIndent(indent.length);
  }

  /** `x X D C Y s S`. */
  private editKey(key: string, count: number): void {
    const { doc, visual, buf } = this;
    const op: Operator = /^[CsS]$/.test(key) ? "c" : key === "Y" ? "y" : "d";
    if (visual) {
      if (key === "x" || key === "s") {
        this.visualOperator(op, buf.selection(), visual.linewise);
      } else {
        // The others take the lines whole.
        const [first, last] = sorted([visual.anchor, visual.head]);
        this.visualOperator(op, doc.lines(doc.lineOf(first), doc.lineOf(last)), true);
      }
      return;
    }
    const run = (n: number) =>
      key === "Y" || key === "S" ? this.operateLines(op, n) : this.editHere(op, key, n);
    if (run(count)) this.record(run, count);
  }

  private editHere(op: Operator, key: string, count: number): boolean {
    const { doc, head, buf } = this;
    const slider = key === "x" || key === "s" ? buf.slider?.(head) : null;
    if (slider?.start === head) {
      // A slider goes whole. A count takes more characters after it.
      let to = slider.callEnd;
      const end = doc.end(doc.lineOf(to));
      for (let i = 1; i < count && to < end; i += 1) to = doc.next(to);
      return this.apply(op, [head, to], false, false, head);
    }
    const motion = key === "X" ? "h" : key === "x" || key === "s" ? "l" : "$";
    const range = sorted([head, this.target(motion, count, true) ?? head]);
    return this.apply(op, range, false, false, range[0]);
  }

  private toggleVisual(linewise: boolean): void {
    const { visual, head } = this;
    if (visual?.linewise === linewise) this.escape();
    else this.selectVisual(visual?.anchor ?? head, head, linewise);
  }

  private replaceChars(count: number, char: string): boolean {
    const { doc, head } = this;
    const end = doc.end(doc.lineOf(head));
    const n = Math.max(1, count);
    let to = head;
    for (let i = 0; i < n; i += 1) {
      if (to >= end) return false;
      to = doc.next(to);
    }
    this.edit(head, to, char.repeat(n), head + (n - 1) * char.length);
    this.normalize();
    return true;
  }

  /** Each character becomes `char`. Line breaks stay. */
  private replaceBand([from, to]: Range, char: string): void {
    const { doc } = this;
    let text = "";
    for (let at = from; at < to; at = doc.next(at)) text += doc.text[at] === "\n" ? "\n" : char;
    if (text !== "") this.edit(from, to, text, from);
    this.normalize();
  }

  private flipCase(count: number): void {
    const { doc, visual, head, buf } = this;
    const flip = (text: string) =>
      [...text].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
    const change = ([from, to]: Range, caret: "start" | "end") => {
      const orig = this.doc.text.slice(from, to);
      const text = flip(orig);
      if (text !== orig) this.edit(from, to, text, caret === "start" ? from : from + text.length);
      else if (caret === "end" && to > from) this.place(to);
      this.normalize();
      return orig !== "";
    };
    if (visual) {
      const band = buf.selection();
      const shape = this.shapeOf(band, visual.linewise);
      this.state = "normal";
      this.cancel();
      if (change(band, "start")) this.record((n) => change(this.cover(shape, n), "start"), 0);
      return;
    }
    const run = (n: number) => change([this.head, this.target("l", n, true) ?? this.head], "end");
    if (doc.end(doc.lineOf(head)) > head && run(count)) this.record(run, count);
  }

  private putKey(before: boolean, count: number): void {
    const { visual, buf } = this;
    if (!visual) {
      const run = (n: number) => this.put(before, n);
      if (run(count)) this.record(run, count, { puts: true });
      return;
    }
    const { linewise } = visual;
    const shape = this.shapeOf(buf.selection(), linewise);
    if (!this.put(before, count)) return;
    const run = (n: number) => {
      const [from, to] = this.cover(shape, n);
      this.state = { anchor: from, head: to > from ? this.doc.prev(to) : from, linewise };
      this.buf.setSelection(from, to);
      return this.put(before, 1);
    };
    this.record(run, 0, { puts: true });
  }

  private put(before: boolean, count: number): boolean {
    const { register, doc, visual, head, buf } = this;
    if (register.text === "") return false;
    const n = Math.max(1, count);
    if (doc.text.length + register.text.length * n > MAX_TEXT) {
      this.message = "The score would be too long";
      return false;
    }
    let text = register.text.repeat(n);
    let from: number;
    let to: number;
    let target: number;
    let cut: VimRegister | null = null;
    if (visual) {
      [from, to] = buf.selection();
      const ended = from < to && to === doc.start(doc.lineOf(to));
      const removed = doc.text.slice(from, to);
      if (!before) {
        cut = {
          text: visual.linewise && !ended ? `${removed}\n` : removed,
          linewise: visual.linewise,
        };
      }
      target = from;
      if (visual.linewise) {
        if (!register.linewise && ended) text += "\n";
        else if (register.linewise && !ended) text = chop(text);
      } else if (register.linewise) {
        text = `\n${text}`;
        target = from + 1;
      } else {
        target = from + text.length;
      }
    } else if (register.linewise) {
      const line = Math.min(doc.lineOf(head), doc.lastLine);
      from = 0;
      target = 0;
      if (doc.text === "") {
        text = chop(text);
      } else if (before || line + 1 < doc.lineCount) {
        from = doc.start(before ? line : line + 1);
        target = from;
      } else {
        text = `\n${chop(text)}`;
        from = doc.text.length;
        target = from + 1;
      }
      to = from;
    } else {
      from = before ? head : Math.min(doc.next(head), doc.end(doc.lineOf(head)));
      to = from;
      target = from + text.length;
    }
    this.state = "normal";
    this.step = null;
    this.edit(from, to, text, target);
    const after = this.doc;
    if (register.linewise || visual?.linewise) this.place(after.indentEnd(after.lineOf(target)));
    else if (target > 0) this.place(after.prev(target));
    if (cut) this.fill(cut.text, cut.linewise);
    this.normalize();
    return true;
  }

  private join(spaces: boolean, asked: number): void {
    const { doc, visual, head } = this;
    let line = doc.lineOf(head);
    let count = asked || 2;
    if (visual) {
      const [first, last] = sorted([visual.anchor, head]);
      line = doc.lineOf(first);
      count = doc.lineOf(last) - line + 1;
      this.escape();
    }
    const run = (n: number) => this.joinLines(this.doc.lineOf(this.head), n, spaces);
    if (this.joinLines(line, count, spaces)) this.record(run, count);
  }

  private joinLines(first: number, count: number, spaces: boolean): boolean {
    const { doc } = this;
    if (first >= doc.lastLine) return false;
    const last = Math.min(first + Math.max(count, 2) - 1, doc.lastLine);
    let text = doc.line(first);
    let caret = text.length;
    for (let line = first + 1; line <= last; line += 1) {
      const next = spaces ? doc.line(line).replace(/^[ \t]+/, "") : doc.line(line);
      caret = text.length;
      // No space goes after a blank, before `)`, or around an empty line.
      if (spaces && next !== "" && !next.startsWith(")") && /[^ \t]$/.test(text)) text += " ";
      text += next;
    }
    this.step = null;
    this.edit(doc.start(first), doc.end(last), text, doc.start(first) + caret);
    this.normalize();
    return true;
  }

  private undo(count: number): void {
    let done = false;
    for (let i = 0; i < count; i += 1) {
      if (this.buf.undo() === false) break;
      done = true;
    }
    // Vim puts the caret where the change starts.
    if (done) this.place(this.buf.selection()[0]);
    this.normalize();
  }

  private redo(count: number): void {
    this.escape();
    for (let i = 0; i < count; i += 1) if (this.buf.redo() === false) break;
    this.normalize();
  }

  /** A caret inside a slider goes on to its other side. */
  private leaveSlider(before: number): void {
    const [at, end] = this.buf.selection();
    const slider = at === end && !this.visual ? this.buf.slider?.(at) : null;
    if (!slider || at <= slider.start || at >= slider.end) return;
    const back = before >= slider.end || at - slider.start <= slider.end - at;
    const to = before > slider.start && back ? slider.start : slider.end;
    this.buf.setSelection(to, to);
  }

  // Repeats

  private record(
    run: (count: number) => unknown,
    count: number,
    extra: Pick<Change, "insert" | "puts"> = {},
  ): void {
    if (this.replaying) return;
    const change: Change = { run, count, steps: [], ...extra };
    if (this.state === "insert") this.recording = change;
    else this.lastChange = change;
  }

  /** A caret move in Insert starts another insert. */
  private breakRecording(): void {
    if (this.recording) this.record(() => this.enterInsert("i"), 0, { insert: "type" });
  }

  private noteStep(step: InsertStep): void {
    const steps = this.recording?.steps;
    const last = steps?.at(-1);
    const plain = (s: InsertStep | undefined): s is Extract<InsertStep, { text: string }> =>
      typeof s === "object" && "text" in s && s.before + s.after + s.back === 0;
    if (plain(last) && plain(step)) last.text += step.text;
    else steps?.push(step);
  }

  /** Records an edit the player typed. */
  private noteEdit(from: number, to: number, length: number): void {
    const { buf, seen, typedKey } = this;
    if (!seen || from > seen.end || to < seen.start) return;
    const { base, ctrl, alt, shift } = keyParts(typedKey);
    const text = buf.text().slice(from, from + length);
    this.typedKey = "";
    if (base === "CR" && /^(?:\n[ \t]*)?$/.test(text)) {
      this.noteStep("newline");
    } else if (base === "Tab" && shift) {
      this.noteStep("outdent");
    } else if ((ctrl || alt) && (base === "BS" || base === "Del") && length === 0) {
      this.noteStep(base === "BS" ? "word-back" : "word-forward");
    } else {
      const doc = new Doc(seen.text);
      const range = seen.start !== seen.end;
      this.noteStep({
        text,
        before: range ? 0 : this.count(doc, from, seen.caret),
        after: range ? 0 : this.count(doc, seen.caret, to),
        back: Math.max(0, from + length - buf.caret()),
      });
    }
  }

  private repeat(asked: number): void {
    const change = this.lastChange;
    if (!change) return;
    const count = asked || change.count;
    const { insert, steps } = change;
    this.replaying = true;
    this.step = null;
    try {
      const n = Math.min(Math.max(1, count), insert === "open" ? MAX_REPLAYS : MAX_COUNT);
      if (insert === "open") {
        for (let i = 0; i < n && this.doc.text.length < MAX_TEXT; i += 1) {
          change.run(count);
          this.typeSteps(steps, 1);
        }
      } else {
        change.run(count);
        if (this.state === "insert") this.typeSteps(steps, insert ? n : 1);
      }
      if (this.state === "insert") this.escape();
    } finally {
      this.replaying = false;
      this.step = null;
    }
  }

  private typeSteps(steps: InsertStep[], count: number): void {
    const [first] = steps;
    if (steps.length === 1 && typeof first === "object" && "text" in first) {
      const { text, before, after, back } = first;
      const room = Math.floor((MAX_TEXT - this.doc.text.length) / Math.max(1, text.length));
      if (before + after + back === 0) {
        if (room > 0) this.typeStep({ ...first, text: text.repeat(Math.min(count, room)) });
        return;
      }
    }
    for (let i = 0; i < Math.min(count, MAX_REPLAYS) && this.doc.text.length < MAX_TEXT; i += 1) {
      for (const step of steps) {
        if (this.doc.text.length >= MAX_TEXT) return;
        this.typeStep(step);
      }
    }
  }

  private typeStep(step: InsertStep): void {
    const { doc, buf } = this;
    const caret = buf.caret();
    if (step === "newline") {
      buf.newline?.();
    } else if (step === "outdent") {
      buf.outdent?.();
    } else if (step === "word-back") {
      const from = wordTarget(doc, caret, "b", 1, false);
      this.edit(from, caret, "", from);
    } else if (step === "word-forward") {
      this.edit(caret, wordTarget(doc, caret, "w", 1, false), "", caret);
    } else if ("over" in step) {
      const { over } = step;
      const to = doc.text.startsWith(over, caret) ? caret + over.length : caret;
      this.edit(caret, to, over, caret + over.length);
    } else {
      let from = caret;
      let to = caret;
      for (let i = 0; i < step.before; i += 1) from = doc.prev(from);
      for (let i = 0; i < step.after; i += 1) to = doc.next(to);
      if (doc.text.length + step.text.length - (to - from) > MAX_TEXT) return;
      this.edit(from, to, step.text, from + step.text.length - step.back);
    }
  }

  // Search

  private promptKey(prompt: Prompt, key: string): void {
    const { base, ctrl, alt } = keyParts(key);
    if (base === "Esc" || /^<C-(?:\[|(?:S-)?c)>$/i.test(key)) {
      this.prompt = null;
    } else if (ctrl || alt) {
      return;
    } else if (base === "CR") {
      this.commitSearch(prompt);
    } else if (base === "BS") {
      prompt.text = [...prompt.text].slice(0, -1).join("");
      prompt.message = "";
      if (prompt.text === "") this.prompt = null;
    } else if (isChar(base) && bytes(prompt.text + base) <= MAX_PATTERN) {
      prompt.text += base;
    }
  }

  private commitSearch(prompt: Prompt): void {
    this.prompt = null;
    // An empty search repeats the last one.
    const pattern = prompt.text || this.lastSearch?.pattern;
    if (!pattern) return;
    if (this.lastSearch?.pattern !== pattern) this.lastMatch = null;
    prompt.text = pattern;
    this.lastSearch = { pattern, forward: prompt.forward };
    this.message = this.search(pattern, prompt.forward, prompt.count);
    if (this.message === "Bad pattern") {
      prompt.message = "bad pattern";
      this.message = "";
      this.prompt = prompt;
    }
  }

  private repeatSearch(reverse: boolean, count: number): void {
    const last = this.lastSearch;
    this.message = last
      ? this.search(last.pattern, last.forward !== reverse, count)
      : "No previous search";
  }

  private searchWord(count: number): void {
    const { doc, head } = this;
    const hit = textObject(doc, head, "w", false, 1, null);
    const word = hit ? doc.text.slice(...hit.range) : "";
    if (word.trim() === "") return;
    const chars = [...word];
    const edge = (char: string) => (/[\p{Alphabetic}\p{Mark}\p{N}_]/u.test(char) ? "\\b" : "");
    const quoted = word.replace(/[\\^$.*+?()[\]{}|#&~-]/g, "\\$&");
    const pattern = `${edge(chars[0] ?? "")}${quoted}${edge(chars.at(-1) ?? "")}`;
    this.lastMatch = null;
    this.lastSearch = { pattern, forward: true };
    this.message = this.search(pattern, true, count);
  }

  /** Goes `count` matches on, and wraps. Gives what to say when it cannot. */
  private search(pattern: string, forward: boolean, count: number): string {
    const { buf, lastMatch } = this;
    const matches = findAll(pattern, buf.text());
    if (matches === null) return "Bad pattern";
    if (matches.length === 0) return "Pattern not found";
    const caret = buf.caret();
    // From the last match the search goes on past all of it.
    const on = lastMatch?.caret === caret ? lastMatch.range : null;
    const origin = on ? on[forward ? 1 : 0] : caret;
    const strict = on === null;
    let index = forward
      ? matches.findIndex(([start]) => (strict ? start > origin : start >= origin))
      : matches.findLastIndex(([start]) => start < origin);
    if (index < 0) index = forward ? 0 : matches.length - 1;
    const extra = (Math.max(1, count) - 1) % matches.length;
    index = (index + (forward ? extra : matches.length - extra)) % matches.length;
    const { doc } = this;
    let [start, end] = matches[index];
    if (!doc.isBoundary(start)) start = doc.prev(start);
    if (!doc.isBoundary(end)) end = doc.next(end);
    this.place(start);
    this.normalize();
    this.lastMatch = { caret: buf.caret(), range: [start, end] };
    return "";
  }

  // The command line

  private commandKey(text: string, key: string): boolean {
    const { base, ctrl } = keyParts(key);
    let line = text;
    if (key === "<C-u>") line = "";
    else if (key === "<C-r>") this.message = NO_REGISTER_KEY;
    else if (ctrl && key !== "<C-d>") return false;
    else if (base === "CR") {
      this.runCommand(text.trim());
      return true;
    } else if (base === "BS") {
      if (text === "") return true;
      line = [...text].slice(0, -1).join("");
    } else if (!ctrl && isChar(base) && bytes(text) < MAX_COMMAND) {
      line = text + base;
    }
    this.pending.awaiting = { kind: "command", text: line };
    return true;
  }

  private runCommand(cmd: string): void {
    const { buf } = this;
    if (/^\+?\d+$/.test(cmd)) {
      this.move("gg", Math.min(Math.max(1, Number(cmd)), MAX_COUNT));
      return;
    }
    switch (cmd) {
      case "":
        return;
      case "u":
      case "undo":
        this.undo(1);
        return;
      case "red":
      case "redo":
        this.redo(1);
        return;
      case "$":
        this.move("G", 0);
        return;
      case "play":
      case "eval":
      case "run":
        buf.onPlay();
        this.message = "evaluated";
        return;
      case "stop":
      case "hush":
      case "q":
        buf.onStop();
        this.message = "stopped";
        return;
      case "clear":
        this.edit(0, buf.text().length, "", 0);
        this.message = "cleared";
        return;
      case "vim":
      case "novim":
        this.setEnabled(false);
        return;
    }
    // Saving, tempo, theme and the rest are the app's.
    const reply = buf.onCommand(cmd);
    if (reply !== null && reply !== undefined) {
      this.message = reply;
      return;
    }
    if (cmd === "w" || cmd === "write") {
      if (buf.runAction?.("scene:save")) {
        this.message = "saved";
        return;
      }
    } else if (cmd === "wq" || cmd === "x" || cmd === "xit") {
      if (buf.runAction?.("scene:save")) {
        buf.runAction("scene:close");
        this.message = "saved";
        return;
      }
    }
    this.message = "Use :<line>, :w, :wq, :undo or :redo";
  }
}
