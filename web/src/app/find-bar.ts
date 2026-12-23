// The find bar of the score, for a player without the Vim keys. It searches as the find bar of
// the terminal Studio does: it starts empty, takes a regular expression in the syntax of Rust,
// and shows the first match from the caret on while the player types.

import type { Editor } from "./editor.ts";

export interface FindHost {
  /** The score with the focus. */
  getEditor(): Editor | undefined;
  /** Gives the keyboard to the score. */
  onFocusEditor(): void;
}

type Match = [start: number, end: number];

const MAX_PATTERN = 256;

export class FindBar {
  private readonly bar: HTMLElement;
  private readonly host: FindHost;
  private readonly input = document.createElement("input");
  private readonly count = document.createElement("span");
  /** The search of the Vim keys. It loads when the bar opens for the first time. */
  private findAll: ((pattern: string, text: string) => Match[] | null) | null = null;
  private matchCase = true;
  private regex = true;
  /** Where the caret was when the bar opened. */
  private anchor = 0;
  /** The last match, and the caret that it left. */
  private last: { match: Match; caret: number } | null = null;
  private selecting = false;

  constructor(bar: HTMLElement, host: FindHost) {
    this.bar = bar;
    this.host = host;
    const { input, count } = this;
    const label = document.createElement("span");
    label.className = "find-lbl";
    label.textContent = "find";
    input.type = "search";
    input.className = "find-input";
    input.maxLength = MAX_PATTERN;
    input.setAttribute("aria-label", "Find in the score");
    count.className = "find-count";
    count.setAttribute("role", "status");
    bar.append(
      label,
      input,
      count,
      this.option("Aa", "Match case", "matchCase"),
      this.option(".*", "Regular expression", "regex"),
      this.button("↑", "Previous match (Shift+Enter)", () => this.step(false)),
      this.button("↓", "Next match (Enter)", () => this.step(true)),
      this.button("×", "Close (Esc)", () => this.close(), "tui-x"),
    );
    this.hint();

    input.addEventListener("input", () => this.preview());
    bar.addEventListener("keydown", (event) => {
      const { key } = event;
      if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
      if (key === "Escape") this.close();
      else if (event.target === input && (key === "Enter" || key === "F3")) {
        this.step(!event.shiftKey);
      } else return;
      event.preventDefault();
    });
    // A click elsewhere closes the bar, and so does a key that goes to another part of the page.
    // It stays when a finger scrolls the score, and when the player goes to another window.
    const leaves = (to: EventTarget | null) => to instanceof Node && !bar.contains(to);
    document.addEventListener("click", ({ target }) => leaves(target) && this.hide(), true);
    bar.addEventListener("focusout", ({ relatedTarget }) => {
      if (leaves(relatedTarget) && !this.selecting) this.hide();
    });
  }

  isOpen(): boolean {
    return !this.bar.hidden;
  }

  /** Opens an empty bar. With the Vim keys on, the score opens its own search instead. */
  open(): void {
    const editor = this.host.getEditor();
    const field = editor?.page.parentElement?.querySelector("textarea");
    if (!editor || !field) return;
    if (!field.dispatchEvent(new Event("find", { cancelable: true }))) {
      this.close();
      return;
    }
    this.anchor = editor.caret();
    this.last = null;
    this.input.value = "";
    this.say("");
    this.bar.hidden = false;
    this.input.focus();
    if (this.findAll) return;
    import("./vim-host.ts").then(
      ({ findAll }) => {
        this.findAll = findAll;
        if (this.isOpen()) this.preview();
      },
      () => this.say("the search did not load"),
    );
  }

  /** Counts the matches again after an edit of the score. */
  refresh(): void {
    const matches = this.isOpen() ? this.matches() : null;
    if (matches) this.sayPlace(matches, this.last?.match[0] ?? this.anchor);
  }

  private hide(): void {
    this.bar.hidden = true;
  }

  private close(): void {
    this.hide();
    this.host.onFocusEditor();
  }

  private button(text: string, title: string, run: () => void, name = "tui-btn"): HTMLElement {
    const el = document.createElement("button");
    el.type = "button";
    el.className = name;
    el.textContent = text;
    el.title = title;
    el.addEventListener("click", run);
    return el;
  }

  private option(text: string, title: string, key: "matchCase" | "regex"): HTMLElement {
    const el = this.button(text, title, () => {
      this[key] = !this[key];
      el.setAttribute("aria-pressed", String(this[key]));
      this.hint();
      this.preview();
    });
    el.setAttribute("aria-pressed", String(this[key]));
    return el;
  }

  private hint(): void {
    this.input.placeholder = this.regex ? "Regular expression..." : "Search in score...";
  }

  private say(text: string): void {
    this.count.textContent = text;
  }

  /** Says which one of the matches is at `start`, or comes after it. */
  private sayPlace(matches: readonly Match[], start: number): void {
    const at = matches.findIndex((match) => match[0] >= start);
    this.say(`${Math.max(at, 0) + 1}/${matches.length}`);
  }

  /** Every match in the score. Null when there is none, or nothing to search for. */
  private matches(): Match[] | null {
    const { input, matchCase, regex, findAll } = this;
    const text = this.host.getEditor()?.text();
    if (!findAll || text === undefined || input.value === "") return null;
    const pattern = regex ? input.value : input.value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    const found = findAll(matchCase ? pattern : `(?i)${pattern}`, text);
    if (found?.length) return found;
    this.say(found ? "no match" : "bad pattern");
    return null;
  }

  /** Shows the first match from where the bar opened. Without a pattern the caret goes back. */
  private preview(): void {
    if (this.input.value === "") {
      this.last = null;
      this.say("");
      this.select(this.anchor, this.anchor);
      return;
    }
    const matches = this.matches();
    if (matches) this.show(matches, matches.find(([start]) => start >= this.anchor) ?? matches[0]);
  }

  /** Goes on from the last match, or back, and wraps. */
  private step(forward: boolean): void {
    const matches = this.matches();
    if (!matches) return;
    const caret = this.host.getEditor()?.caret() ?? 0;
    const on = this.last?.caret === caret ? this.last.match : null;
    const next = forward
      ? matches.find(([start]) => (on ? start >= on[1] : start > caret))
      : matches.findLast(([start]) => start < (on ? on[0] : caret));
    this.show(matches, next ?? matches[forward ? 0 : matches.length - 1]);
  }

  private show(matches: readonly Match[], match: Match): void {
    this.select(...match);
    this.last = { match, caret: this.host.getEditor()?.caret() ?? 0 };
    this.sayPlace(matches, match[0]);
  }

  /** Selects in the score. The keyboard stays in the bar. */
  private select(from: number, to: number): void {
    const active = document.activeElement;
    this.selecting = true;
    this.host.getEditor()?.selectRange(from, to);
    // Safari gives the keyboard to a field with a new selection.
    if (active instanceof HTMLElement && document.activeElement !== active) {
      active.focus({ preventScroll: true });
    }
    this.selecting = false;
  }
}
