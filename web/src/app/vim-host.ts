// Joins Vim to the score editor: its keys, its pointer, its clipboard and the
// text the browser types on its own.

import type { EditorInlineWidget, EditorOptions } from "./editor.ts";
import { type VimBuffer, VimController } from "./vim.ts";
import { domKey, isChar, keyParts, parseVimrc } from "./vim-maps.ts";

export { sharedRegister } from "./vim.ts";
export { parseVimrc, VIM_ACTIONS } from "./vim-maps.ts";
export { findAll } from "./vim-regex.ts";

/** What the player sets for Vim. */
export interface VimPrefs {
  /** Key mappings, as lines of a vimrc. */
  vimrc: string;
  /** Yanks go to the system clipboard, and puts read it. */
  vimClipboard: boolean;
}

/** What the score editor gives to Vim. */
export interface VimHost {
  input: HTMLTextAreaElement;
  stage: HTMLElement;
  scroller: HTMLElement;
  options: EditorOptions;
  text(): string;
  /** Draws a changed selection and scrolls to it. */
  show(): void;
  replace(from: number, to: number, insert: string, caret: number): void;
  undo(): boolean;
  redo(): boolean;
  newline(): void;
  indent(outdent: boolean): void;
  indentAfter: VimBuffer["indentAfter"];
  commentEdit: VimBuffer["commentEdit"];
  matchBracket: VimBuffer["matchBracket"];
  widgets(): readonly EditorInlineWidget[];
  /** The top of a line in the scrolled text, and the line at a height. */
  lineTop(line: number): number;
  lineAt(y: number): number;
  rowHeight(): number;
  /** Vim changed what the bar says or how the caret looks. */
  changed(): void;
}

/** Whether Ctrl is down in a score with Vim on. */
let ctrlHeld = false;
let guarded = false;

/** Asks before the tab closes on Ctrl+W, which the browser takes before Vim. The
 * music would stop. */
function guardTab(): void {
  if (guarded) return;
  guarded = true;
  window.addEventListener("beforeunload", (event) => {
    if (!ctrlHeld) return;
    ctrlHeld = false;
    event.preventDefault();
  });
  window.addEventListener("blur", () => {
    ctrlHeld = false;
  });
}

export class EditorVim extends VimController {
  private readonly host: VimHost;
  private readonly ac = new AbortController();
  private disposed = false;
  private prefs: VimPrefs = { vimrc: "", vimClipboard: false };

  constructor(host: VimHost) {
    const { input, scroller } = host;
    const rows = () => Math.max(1, Math.floor(scroller.clientHeight / host.rowHeight()));
    super(
      {
        text: host.text,
        caret: () =>
          input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd,
        selection: () => [input.selectionStart, input.selectionEnd],
        setSelection(start, end, backward) {
          input.setSelectionRange(start, end, backward ? "backward" : "forward");
          host.show();
        },
        replace: host.replace,
        indentAfter: host.indentAfter,
        commentEdit: host.commentEdit,
        matchBracket: host.matchBracket,
        undo: host.undo,
        redo: host.redo,
        onPlay: () => host.options.onPlay(),
        onStop: () => host.options.onStop(),
        onCommand: (cmd) => host.options.onCommand?.(cmd),
        slider(offset) {
          const hit = host
            .widgets()
            .find(({ offset: start, endOffset = 0 }) => start <= offset && offset < endOffset);
          if (!hit?.endOffset) return null;
          const { offset: start, endOffset: end, deleteEndOffset: callEnd = end } = hit;
          return { start, end, callEnd };
        },
        pageRows: rows,
        lineBeyond(line, count) {
          const { scrollTop } = scroller;
          const height = host.rowHeight();
          const last = scrollTop + (rows() - 1) * height;
          const top = Math.min(Math.max(host.lineTop(line), scrollTop), last);
          // The middle of the row, since the browser rounds where a line starts.
          return host.lineAt(top + (count + 0.5) * height);
        },
        scrollRows(count) {
          scroller.scrollTop += count * host.rowHeight();
        },
        pressKey: (key) => this.replay(key),
        newline: host.newline,
        outdent: () => host.indent(true),
        copy: () => void document.execCommand("copy"),
        runAction: (action) => this.act(action),
        readClipboard: () =>
          this.prefs.vimClipboard ? (navigator.clipboard?.readText?.() ?? null) : null,
        writeClipboard: (text) => {
          if (this.prefs.vimClipboard) navigator.clipboard?.writeText(text).catch(() => {});
        },
      },
      host.changed,
    );
    this.host = host;
    this.listen();
  }

  use(enabled: boolean, prefs?: VimPrefs): void {
    if (prefs) {
      const vimrc = typeof prefs.vimrc === "string" ? prefs.vimrc : "";
      const vimClipboard = Boolean(prefs.vimClipboard);
      if (vimrc !== this.prefs.vimrc) this.maps = parseVimrc(vimrc).maps;
      this.prefs = { vimrc, vimClipboard };
    }
    if (!enabled) ctrlHeld = false;
    if (enabled !== this.isEnabled()) this.setEnabled(enabled);
  }

  destroy(): void {
    this.disposed = true;
    this.ac.abort();
    ctrlHeld = false;
    this.interrupt();
  }

  private get normal(): boolean {
    return this.isEnabled() && this.mode() !== "insert";
  }

  private listen(): void {
    const { input, stage, text } = this.host;
    const { signal } = this.ac;
    guardTab();
    for (const type of ["keydown", "keyup", "blur"]) {
      input.addEventListener(
        type,
        (event) => {
          ctrlHeld =
            event instanceof KeyboardEvent &&
            event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            !event.metaKey &&
            this.isEnabled();
        },
        { capture: true, signal },
      );
    }
    let composed = "";
    let compSel: [number, number] = [0, 0];
    let normalTyped = "";
    input.addEventListener(
      "compositionstart",
      () => {
        composed = text();
        compSel = [input.selectionStart, input.selectionEnd];
        normalTyped = "";
        this.compose(true);
      },
      { capture: true, signal },
    );
    input.addEventListener(
      "compositionend",
      (event) => {
        // Restore text in capture phase before editor.ts flushes undo, so
        // Normal-mode composition never corrupts undo/redo history.
        normalTyped = this.normal ? event.data : "";
        if (this.normal && input.value !== composed) {
          input.value = composed;
          input.setSelectionRange(compSel[0], compSel[1]);
        }
      },
      { capture: true, signal },
    );
    input.addEventListener(
      "compositionend",
      () => {
        const typed = normalTyped;
        normalTyped = "";
        this.compose(false);
        if (typed) this.typeText(typed);
      },
      { signal },
    );
    // The browser still pastes, cuts and drops. All other text is a command.
    input.addEventListener(
      "beforeinput",
      (event) => {
        const { inputType, data } = event;
        const passes = !event.cancelable || /Paste|Drop|Cut|Drag|Yank|^history/.test(inputType);
        if (!this.normal || passes) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (data) this.typeText(data);
      },
      { capture: true, signal },
    );
    input.addEventListener(
      "paste",
      (event) => {
        if (!this.normal) return;
        if (this.paste(event.clipboardData?.getData("text/plain") ?? "")) event.preventDefault();
        else this.interrupt();
      },
      { signal },
    );
    // The app looks for a search of the score before it opens its find bar.
    input.addEventListener(
      "find",
      (event) => {
        if (!this.isEnabled()) return;
        event.preventDefault();
        this.openSearch();
      },
      { signal },
    );
    input.addEventListener("blur", () => this.pause(), { signal });
    stage.addEventListener("pointerdown", () => this.pause(), { capture: true, signal });
    for (const type of ["pointerup", "pointercancel"]) {
      stage.addEventListener(type, () => this.pointer(), { signal });
    }
  }

  /** Presses a key as if Vim were off. */
  private replay(key: string): void {
    const { input } = this.host;
    const { base, ctrl, alt, shift } = keyParts(key);
    const event = new KeyboardEvent("keydown", {
      key: domKey(base),
      ctrlKey: ctrl,
      altKey: alt,
      shiftKey: shift,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    if (!input.dispatchEvent(event) || ctrl || alt) return;
    const root = input.getRootNode() as ShadowRoot;
    const type = (command: string, text = "") =>
      root.activeElement === input && document.execCommand(command, false, text);
    if (isChar(base)) {
      const { selectionStart: from, selectionEnd: to } = input;
      if (!type("insertText", base)) this.host.replace(from, to, base, from + base.length);
    } else if (base === "BS") {
      if (!type("delete")) {
        const { selectionStart: from, selectionEnd: to } = input;
        const start = from === to ? Math.max(0, from - 1) : from;
        if (to > start) this.host.replace(start, to, "", start);
      }
    } else if (base === "Del") {
      if (!type("forwardDelete")) {
        const { selectionStart: from, selectionEnd: to } = input;
        const end = from === to ? Math.min(input.value.length, to + 1) : to;
        if (end > from) this.host.replace(from, end, "", from);
      }
    } else {
      this.caretKey(base, shift);
    }
  }

  private act(action: string): boolean {
    const { input, options, show } = this.host;
    if (action === "edit:copy" || action === "edit:cut") {
      return document.execCommand(action.slice(5));
    }
    if (action === "edit:paste") {
      const clipboard = navigator.clipboard?.readText?.();
      if (!clipboard) return false;
      clipboard
        .then((raw) => {
          if (this.disposed || !raw) return;
          const text = raw.replace(/\r\n?/g, "\n");
          const { selectionStart: from, selectionEnd: to } = input;
          this.host.replace(from, to, text, from + text.length);
        })
        .catch(() => {});
      return true;
    }
    if (action === "edit:select-all") {
      input.select();
      show();
      return true;
    }
    options.onAction?.(action);
    return options.onAction !== undefined;
  }
}
