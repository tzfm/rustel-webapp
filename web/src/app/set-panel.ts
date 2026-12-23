// The Set panel: the scores of the set, with a tab or without one, and the recorded sessions.
// Its keys are the ones of the terminal Studio.

import { editDistance } from "./edit-distance.ts";
import {
  arrowNames,
  COMMAND_NOTE,
  INSERT_NOTE,
  keepFocus,
  listKey,
  typeIn,
  vimListsOn,
} from "./panel-keys.ts";
import { formatRecDuration } from "./recorder.ts";
import type { PerformanceTape } from "./session-tape.ts";
import type { SetScore } from "./set-scores.ts";
import type { Workstation } from "./workstation.ts";

export interface SetPanelHost {
  workstation(): Workstation | null;
  /** The recorded sessions, the newest first. */
  getTapes(): readonly PerformanceTape[];
  onOpenTape(tape: PerformanceTape): void;
  onDeleteTape(tape: PerformanceTape): void;
  /** Gives the keyboard to the score. */
  onLeave(): void;
  onToast(text: string): void;
}

/** A line of the list. The line over the sessions has no score and no tape. */
interface Row {
  score?: SetScore;
  tape?: PerformanceTape;
}

/** The lines of details below the list. */
const MAX_DETAILS = 6;
/** How far `+` and `-` move the border: four columns. */
const SIZE_STEP = 28;
const FOLD: Row = {};

const make = (tag: string, className: string, text = ""): HTMLElement => {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
};

const nameOf = ({ score, tape }: Row): string => (score ?? tape)?.name ?? "sessions";

/** Whether two rows stand for the same thing. A score keeps its row when its tab opens or closes. */
function sameRow(a: Row, b: Row): boolean {
  const [one, other] = [a.score, b.score];
  if (!one || !other) return one === other && a.tape === b.tape;
  if (one.strip > 0 && other.strip > 0) return one.sceneId === other.sceneId;
  return one.name === other.name && one.text === other.text && one.lang === other.lang;
}

const stamp = (ms: number): string => {
  const date = String(new Date(ms));
  return `${date.slice(4, 10)} ${date.slice(16, 24)}`;
};

function detailsOf({ score, tape }: Row, tapes: number): string[] {
  if (tape) {
    const length = formatRecDuration(tape.durationMs);
    return [tape.name, `recorded ${stamp(tape.createdAt)} · ${length}`];
  }
  if (!score) return [`${tapes} recorded session${tapes === 1 ? "" : "s"}`];
  const { name, lang, strip, current, text, unsaved, fields, savedAt } = score;
  const state = [
    lang ?? "strudel",
    strip > 0 ? `open · strip ${strip}` : "not open",
    current && "on screen",
    text.trim() === "" && "empty",
    unsaved && "unsaved",
  ];
  const rows = [name, state.filter(Boolean).join(" · ")];
  rows.push(...fields.map(([key, value]) => `@${key} ${value}`.trim()));
  if (savedAt) rows.push(`saved ${stamp(savedAt)}`);
  if (rows.length <= MAX_DETAILS) return rows;
  const shown = rows.slice(0, MAX_DETAILS - 1);
  return [...shown, `+${rows.length - shown.length} more`];
}

/** Where the words of a name start: after a sign, at a capital, or at a number. */
const WORD = /^|(?<=[_:\- ./])|(?<=\p{Ll})(?=\p{Lu})|(?<=\D)(?=\d)/gu;

/** Whether a name answers a query, by the rules of the lists in the terminal Studio: its letters in
 * order from the start of a word, one slip for three letters, or three letters in one piece. */
export function answers(query: string, name: string): boolean {
  const whole = query.toLowerCase();
  const low = name.toLowerCase();
  const inOrder = (from: number): boolean => {
    let at = from;
    for (const letter of whole) {
      const next = low.indexOf(letter, at);
      if (next < 0 || (at === from && next !== from)) return false;
      at = next + letter.length;
    }
    return true;
  };
  if ([...name.matchAll(WORD)].some(({ index }) => inOrder(index))) return true;
  const slips = Math.max(1, Math.floor(whole.length / 3));
  if (editDistance(whole, low, slips) <= slips) return true;
  if (low.length === whole.length) {
    // Two letters in the wrong order are one slip.
    const swapped = Array.from(
      low,
      (letter, i) => low.slice(0, i) + low.charAt(i + 1) + letter + low.slice(i + 2),
    );
    if (swapped.includes(whole)) return true;
  }
  return whole.length >= 3 && (low.includes(whole) || low.startsWith(whole.slice(0, 3)));
}

export class SetPanel {
  private readonly host: SetPanelHost;
  private readonly wrap = make("div", "browser-wrap set-panel");
  private readonly box = document.createElement("input");
  private readonly list = make("div", "browser-list");
  private readonly question = make("div", "set-ask");
  private readonly foot = make("div", "set-foot");
  private readonly hint = make("div", "knob-hint");
  private rows: Row[] = [];
  private at = 0;
  /** The row that the list is on. */
  private row: Row | null = null;
  private query = "";
  private sessions = false;
  /** The question of a delete is up, for the row that the list is on. */
  private asks = false;
  private activeId: number | undefined;
  /** The list stays on its row while a change of its own gives another score the focus. */
  private still = false;
  private drawn = "";

  constructor(host: SetPanelHost) {
    this.host = host;
    const { wrap, box, list, question } = this;
    wrap.tabIndex = -1;
    box.type = "search";
    box.className = "panel-search browser-search";
    box.placeholder = "Filter by name or @field...";
    box.setAttribute("aria-label", "Filter the scores");
    box.setAttribute("aria-controls", "set-list");
    box.dataset.tabOnly = "";
    list.id = "set-list";
    list.tabIndex = 0;
    list.dataset.keys = "";
    list.setAttribute("role", "tree");
    list.setAttribute("aria-label", "Scores and sessions of the set");
    question.setAttribute("role", "alert");
    wrap.append(box, list, question, this.foot, this.hint);

    box.addEventListener("input", () => this.filter(box.value));
    list.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const at = Number(target.closest<HTMLElement>(".b-row")?.dataset.at ?? -1);
      if (at < 0) return;
      this.select(at);
      if (target.closest(".b-ins")) this.ask();
      else this.open();
    });
    wrap.addEventListener("keydown", (event) => {
      if (!event.defaultPrevented && !event.isComposing && this.onKey(event)) {
        event.preventDefault();
      }
    });
    // The text of a score and the keys can change while the panel waits.
    wrap.addEventListener("focusin", () => this.refresh());
  }

  mount(container: HTMLElement): void {
    const ws = this.host.workstation();
    if (ws) ws.setView = this;
    keepFocus(container, () => {
      container.replaceChildren(this.wrap);
      this.refresh();
      this.reveal();
    });
  }

  /** Takes the panel off the page. It forgets its row and its filter, but not when the layout only
   * builds its panes again and brings the panel back in the same turn. */
  unmount(container: HTMLElement): void {
    if (!container.contains(this.wrap)) return;
    this.wrap.remove();
    setTimeout(() => {
      if (this.wrap.isConnected) return;
      this.asks = this.sessions = false;
      this.row = null;
      this.query = this.box.value = "";
    });
  }

  /** Shows the set as it is now. */
  refresh(): void {
    const ws = this.host.workstation();
    if (!ws || !this.wrap.isConnected) return;
    const { query, row } = this;
    const all = ws.setScores();
    const scores = all.filter(
      ({ name, fields }) =>
        query === "" || [name, ...fields.map((field) => field[1])].some((s) => answers(query, s)),
    );
    const rows: Row[] = [...scores.map((score) => ({ score })), FOLD];
    if (this.sessions) rows.push(...this.host.getTapes().map((tape) => ({ tape })));

    const activeId = all.find(({ current }) => current)?.sceneId;
    const follow = row === null || (activeId !== this.activeId && !this.still);
    this.activeId = activeId;
    let at = follow ? rows.findIndex(({ score }) => score?.current) : -1;
    if (at < 0 && row) at = rows.findIndex((other) => sameRow(other, row));
    if (at < 0) {
      // The row that took its place, or the one before at the end of the scores.
      at = Math.min(this.at, rows.length - 1);
      if (row?.score && !rows[at].score) at = Math.max(0, at - 1);
    }
    // The question was about another row.
    if (!row || !sameRow(row, rows[at])) this.asks = false;
    this.rows = rows;
    this.at = at;
    this.row = rows[at];
    this.draw(scores.length === 0);
  }

  /** Puts up the question of a delete for an open score. */
  askFor(sceneId: number): void {
    this.query = this.box.value = "";
    this.refresh();
    const at = this.rows.findIndex(({ score }) => score?.sceneId === sceneId);
    if (at < 0) return;
    this.select(at);
    this.ask();
  }

  /** Closes the tab of the row, when the panel has the keyboard. */
  closeTab(): boolean {
    if (!this.wrap.contains(document.activeElement)) return false;
    const score = this.row?.score;
    this.withdraw();
    if (!score) this.host.onToast("select a score to close its tab");
    else if (score.strip === 0) this.host.onToast(`"${score.name}" is not open`);
    else this.change(() => this.host.workstation()?.closeScore(score));
    return true;
  }

  // ── The list ───────────────────────────────────────────────────────────────

  private draw(noScore: boolean): void {
    const { rows, list, sessions, query } = this;
    const drawn = JSON.stringify([
      query,
      sessions,
      this.host.getTapes().length,
      rows.map(({ score, tape }) => [
        score ? [score.name, score.strip, score.current, score.unsaved] : tape?.id,
      ]),
    ]);
    if (drawn !== this.drawn) {
      this.drawn = drawn;
      const els = rows.map((row, at) => this.rowEl(row, at));
      if (noScore && query !== "") els.unshift(make("p", "panel-muted", `no match: ${query}`));
      const { scrollTop } = list;
      list.replaceChildren(...els);
      list.scrollTop = scrollTop;
    }
    this.mark();
  }

  private rowEl(row: Row, at: number): HTMLElement {
    const { score, tape } = row;
    const el = make("div", "b-row");
    el.id = `set-row-${at}`;
    el.dataset.at = String(at);
    el.setAttribute("role", "treeitem");
    el.setAttribute("aria-level", tape ? "2" : "1");
    let sign = tape ? "" : "·";
    let name = nameOf(row);
    if (score) {
      if (score.strip > 0) sign = String(score.strip);
      if (score.unsaved) name += " ●";
      el.classList.toggle("is-current", score.current);
    } else if (!tape) {
      sign = this.sessions ? "▾" : "▸";
      name += ` (${this.host.getTapes().length})`;
      el.setAttribute("aria-expanded", String(this.sessions));
    }
    el.classList.toggle("is-closed", Boolean(tape) || score?.strip === 0);
    el.append(make("span", "set-num", sign), make("span", "b-name", name));
    el.append(make("span", "b-det", tape ? formatRecDuration(tape.durationMs) : ""));
    if (score || tape) {
      const del = make("button", "b-ins", "del") as HTMLButtonElement;
      del.type = "button";
      del.tabIndex = -1;
      del.title = "Delete (Del)";
      del.setAttribute("aria-label", `Delete ${nameOf(row)}`);
      el.append(del);
    }
    return el;
  }

  /** Marks the row that the list is on, and shows its details. */
  private mark(): void {
    const { row, list, question, asks } = this;
    if (!row) return;
    for (const el of list.querySelectorAll<HTMLElement>(".b-row")) {
      const on = el.dataset.at === String(this.at);
      el.classList.toggle("is-selected", on);
      el.setAttribute("aria-selected", String(on));
    }
    list.setAttribute("aria-activedescendant", `set-row-${this.at}`);
    const lines = detailsOf(row, this.host.getTapes().length);
    this.foot.replaceChildren(...lines.map((line) => make("div", "set-line", line)));
    question.hidden = !asks;
    if (!asks) question.replaceChildren();
    else if (!question.firstChild) {
      const button = (text: string, run: () => void): HTMLElement => {
        const el = make("button", "tui-act", text) as HTMLButtonElement;
        el.type = "button";
        el.addEventListener("click", run);
        return el;
      };
      question.append(
        make("span", "set-what", `delete ${nameOf(row)}?`),
        button("delete", () => this.remove()),
        button("keep", () => this.keep()),
      );
    }
    this.hint.textContent = this.hintText();
  }

  private hintText(): string {
    if (this.asks) return "Enter deletes · Esc keeps";
    const vim = vimListsOn();
    if (document.activeElement === this.box) {
      return `Enter keeps the filter · Esc ${vim ? "leaves insert" : "clears it"}`;
    }
    const [move] = arrowNames();
    return `${move} move · Enter or 1-9 open · Alt+W close · Del delete · / filter · Space sessions · + - size · Esc score`;
  }

  private select(at: number): void {
    const { rows } = this;
    this.at = Math.max(0, Math.min(rows.length - 1, at));
    this.row = rows[this.at];
    this.withdraw();
    this.mark();
    this.reveal();
  }

  private reveal(): void {
    this.list.querySelector(".is-selected")?.scrollIntoView({ block: "nearest" });
  }

  /** Goes to the row before or after, and from the last one to the first. */
  private step(by: number): void {
    this.select((this.at + by + this.rows.length) % this.rows.length);
  }

  /** Shows the scores that answer a query. Without a query the list stays on its row. */
  private filter(query: string): void {
    this.query = query;
    if (this.box.value !== query) this.box.value = query;
    this.refresh();
    if (query !== "") this.select(0);
    this.reveal();
  }

  private fold(open = !this.sessions): void {
    if (!open && this.row?.tape) this.row = FOLD;
    this.sessions = open;
    this.refresh();
    this.reveal();
  }

  // ── What a row does ────────────────────────────────────────────────────────

  private open(): void {
    const { score, tape } = this.row ?? FOLD;
    if (score) this.host.workstation()?.openScore(score);
    else if (tape) this.host.onOpenTape(tape);
    else this.fold();
  }

  /** Does something to the set. The list keeps its place and the keyboard. */
  private change(run: () => void): void {
    this.still = true;
    run();
    const done = (): void => {
      this.refresh();
      this.still = false;
      this.list.focus({ preventScroll: true });
    };
    // The layout builds the pane of the panel again when a tab goes, and fills it a moment later.
    if (this.wrap.isConnected) done();
    else setTimeout(done);
  }

  /** Asks before the score or the session of the row is deleted. */
  private ask(): void {
    if (!this.row?.score && !this.row?.tape) return;
    this.asks = true;
    this.mark();
    this.list.focus({ preventScroll: true });
    // The question takes room from the list.
    this.reveal();
  }

  private withdraw(): void {
    if (!this.asks) return;
    this.asks = false;
    this.mark();
  }

  private keep(): void {
    this.withdraw();
    this.host.onToast("kept");
    this.list.focus({ preventScroll: true });
  }

  private remove(): void {
    const { score, tape } = this.row ?? FOLD;
    this.withdraw();
    this.change(() => {
      if (score) this.host.workstation()?.deleteScore(score);
      else if (tape) this.host.onDeleteTape(tape);
    });
  }

  // ── Keys ───────────────────────────────────────────────────────────────────

  private onKey(event: KeyboardEvent): boolean {
    const chord = event.ctrlKey || event.altKey || event.metaKey;
    const key = event.target === this.box ? event.key : listKey(event);
    if (chord && key === event.key) return false;
    if (event.target === this.box) return this.boxKey(key);
    if (this.asks && key === "Escape") {
      this.keep();
      return true;
    }
    if (event.target !== this.list) return false;
    if (this.asks && key === "Enter") {
      this.remove();
      return true;
    }
    if (key !== "Tab" && key !== "Shift") this.withdraw();
    return this.rowKey(key);
  }

  private boxKey(key: string): boolean {
    if (key === "Enter") this.select(0);
    else if (key === "ArrowDown") this.step(1);
    else if (key === "ArrowUp") this.step(-1);
    else if (key !== "Escape") return false;
    else if (vimListsOn()) this.host.onToast(COMMAND_NOTE);
    else this.filter("");
    this.list.focus({ preventScroll: true });
    return true;
  }

  private rowKey(key: string): boolean {
    const { host, row, rows, box } = this;
    if (/^[1-9]$/.test(key)) {
      const ws = host.workstation();
      const score = ws?.setScores().find(({ strip }) => String(strip) === key);
      if (score) ws?.openScore(score);
      else host.onToast(`no scene ${key} on the strip`);
      return true;
    }
    switch (key) {
      case "ArrowDown":
      case "ArrowUp":
        this.step(key === "ArrowDown" ? 1 : -1);
        return true;
      case "PageDown":
      case "PageUp":
        this.select(this.at + (key === "PageDown" ? 1 : -1) * this.pageRows());
        return true;
      case "Home":
        this.select(0);
        return true;
      case "End":
        this.select(rows.length - 1);
        return true;
      case "ArrowRight":
      case "ArrowLeft":
        if (!row?.score) this.fold(key === "ArrowRight");
        return true;
      case " ":
        this.fold();
        return true;
      case "Enter":
        this.open();
        return true;
      case "Delete":
        this.ask();
        return true;
      case "Backspace":
        // With a filter this key never deletes a score.
        if (this.query === "") this.ask();
        else {
          this.filter(this.query.slice(0, -1));
          typeIn(box);
          if (vimListsOn()) host.onToast(INSERT_NOTE);
        }
        return true;
      case "+":
      case "=":
      case "-":
      case "_":
        host.workstation()?.widenSide("set", /[+=]/.test(key) ? SIZE_STEP : -SIZE_STEP);
        return true;
      case "Escape":
        if (this.query === "") host.onLeave();
        else this.filter("");
        return true;
    }
    return false;
  }

  private pageRows(): number {
    const height = this.list.querySelector(".b-row")?.clientHeight ?? 0;
    return height > 0 ? Math.max(1, Math.floor(this.list.clientHeight / height) - 1) : 10;
  }
}
