// A score editor without a browser: a text, a selection, undo steps, and what
// a key types when Vim leaves it to the editor.

import { commentEdit } from "../../src/app/comment.ts";
import { indentAfter } from "../../src/app/indent.ts";
import { type VimBuffer, VimController, type VimRegister } from "../../src/app/vim.ts";
import { domKey, isChar, keyParts, parseKeys, parseVimrc } from "../../src/app/vim-maps.ts";
import { Doc } from "../../src/app/vim-text.ts";

type Selection = [anchor: number, head: number];

interface Step {
  text: string;
  before: Selection;
  after: Selection;
}

/** The browser event of a key such as `a`, `<Esc>` or `<C-w>`. */
export function keyEvent(key: string, more: Partial<KeyboardEvent> = {}): KeyboardEvent {
  const { base, ctrl, alt, shift } = keyParts(key);
  const event = {
    key: domKey(base),
    code: "",
    ctrlKey: ctrl,
    altKey: alt,
    shiftKey: shift || (isChar(base) && /[A-Z~!@#$%^&*()_+{}|:"<>?]/.test(base)),
    metaKey: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    ...more,
  };
  return event as KeyboardEvent;
}

/** The indentation of the line that Enter leaves. */
export const lineIndent = (text: string, start: number, end: number): string =>
  text.slice(start, end).split(/[^ \t]/, 1)[0];

export class Score {
  text: string;
  selection: Selection;
  readonly vim: VimController;
  readonly register: VimRegister = { text: "", linewise: false };
  /** The Studio actions and the commands that the keys ran. */
  readonly actions: string[] = [];
  private readonly rows: number;
  private top = 0;
  private undos: Step[] = [];
  private redos: Step[] = [];

  constructor(
    text: string,
    caret = 0,
    { vimrc = "", rows = 20, indent = indentAfter, buffer = {} as Partial<VimBuffer> } = {},
  ) {
    this.text = text;
    this.selection = [caret, caret];
    this.rows = rows;
    const buf: VimBuffer = {
      text: () => this.text,
      caret: () => this.selection[1],
      selection: () => this.range,
      setSelection: (start, end, backward) => this.select(backward ? [end, start] : [start, end]),
      replace: (from, to, insert, at) => this.replace(from, to, insert, at),
      indentAfter: indent,
      commentEdit: (start, end) => commentEdit(this.text, start, end),
      matchBracket: () => null,
      undo: () => this.step(this.undos, this.redos),
      redo: () => this.step(this.redos, this.undos),
      onPlay: () => this.actions.push("play"),
      onStop: () => this.actions.push("stop"),
      onCommand: (command) => {
        this.actions.push(`:${command}`);
        return /^(?:w|write|wq|x|xit)$/.test(command) ? "" : null;
      },
      pageRows: () => rows,
      lineBeyond: (line, count) => Math.min(Math.max(line, this.top), this.top + rows - 1) + count,
      scrollRows: (count) => {
        this.top = Math.min(Math.max(this.top + count, 0), new Doc(this.text).lineCount - 1);
      },
      pressKey: (key) => this.type(key),
      newline: () => this.type("<CR>"),
      outdent: () => {},
      runAction: (action) => this.actions.push(action) > 0,
      ...buffer,
    };
    this.vim = new VimController(buf, () => {}, this.register);
    this.vim.maps = parseVimrc(vimrc).maps;
    this.vim.setEnabled(true);
  }

  /** Presses keys written as in a vimrc: `ciwbd<Esc>`. */
  keys(text: string): this {
    for (const key of parseKeys(text) ?? []) {
      const event = keyEvent(key);
      if (!this.vim.handleKeyDown(event) && !event.defaultPrevented) this.type(key);
    }
    return this;
  }

  /** What the bar says, without the name of Vim. */
  get label(): string {
    const { mode, pending, commandLine, message } = this.vim.status();
    const names: Record<string, string> = { "visual-line": "V-LINE" };
    const shown = [names[mode] ?? mode.toUpperCase(), pending].filter(Boolean).join(" ");
    return commandLine || message || shown;
  }

  get caret(): number {
    return this.selection[1];
  }

  private get range(): Selection {
    const [a, b] = this.selection;
    return [Math.min(a, b), Math.max(a, b)];
  }

  private select(selection: Selection): void {
    this.selection = selection;
    const line = new Doc(this.text).lineOf(this.caret);
    this.top = Math.min(Math.max(this.top, line - this.rows + 1), line);
  }

  private replace(from: number, to: number, insert: string, at: number): void {
    const before = this.selection;
    if (!this.vim.joins(...this.range) || this.undos.length === 0) {
      this.undos.push({ text: this.text, before, after: before });
    }
    this.redos = [];
    this.text = this.text.slice(0, from) + insert + this.text.slice(to);
    this.undos[this.undos.length - 1].after = [at, at];
    this.select([at, at]);
    this.vim.edited(from, to, insert.length);
  }

  private step(from: Step[], to: Step[]): boolean {
    const step = from.pop();
    if (!step) return false;
    to.push({ ...step, text: this.text });
    this.text = step.text;
    this.selection = from === this.undos ? step.before : step.after;
    this.vim.edited(0, 0, 0);
    return true;
  }

  /** Types a key as the editor does with Vim off. */
  private type(key: string): void {
    const { base, ctrl, alt, shift } = keyParts(key);
    if (ctrl || alt) return;
    const { text } = this;
    const doc = new Doc(text);
    const [start, end] = this.range;
    const line = doc.lineOf(start);
    const erase = (from: number, to: number) => {
      if (from !== to) this.replace(from, to, "", from);
    };
    if (isChar(base)) this.replace(start, end, base, start + base.length);
    else if (base === "CR") {
      if (start === end && doc.line(line) !== "" && doc.isBlank(line)) {
        this.replace(doc.start(line), doc.end(line), "", doc.start(line));
        return;
      }
      const insert = `\n${lineIndent(text, doc.start(line), start)}`;
      this.replace(start, end, insert, start + insert.length);
    } else if (base === "BS") erase(start === end ? doc.prev(start) : start, end);
    else if (base === "Del") erase(start, start === end ? doc.next(end) : end);
    else if (/^(?:Left|Right|Home|End)$/.test(base)) {
      const at = this.caret;
      const first = doc.indentEnd(line);
      let to = base === "End" ? doc.end(line) : at === first ? doc.start(line) : first;
      if (base === "Left") to = start === end || shift ? doc.prev(at) : start;
      if (base === "Right") to = start === end || shift ? doc.next(at) : end;
      this.select([shift ? this.selection[0] : to, to]);
    }
  }
}
