// The Knobs panel: a rail for each number of the score, beside the score.

import type { RefOption } from "./browser.ts";
import {
  type InlineSliderManager,
  railStepped,
  sliderTravelAt,
  sliderTravelRatio,
  snapSliderValue,
} from "./inline-sliders.ts";
import {
  type CallNumber,
  readCalls,
  type ScoreCall,
  type Slice,
  type Span,
  scoreKey,
  withEntry,
  withoutEntry,
} from "./knob-calls.ts";
import { optionList } from "./knob-options.ts";
import {
  type AbsentOption,
  extractAllKnobs,
  extractKnobsAtCaret,
  type KnobSource,
  type ParsedKnob,
} from "./knob-rails.ts";
import { isOption, startOf, type Travel, widened } from "./knob-ranges.ts";
import { movesLive, numbersThatPlay, withMovedNumbers } from "./live-numbers.ts";
import { arrowNames, keepFocus, listKey } from "./panel-keys.ts";
import { namesAt, type ScoreNames } from "./score-names.ts";
import { placeAfter, textEdits } from "./score-text.ts";

export type KnobsScope = "cursor" | "all";

/** What the panel reads from the studio, and what it asks of it. */
export interface KnobsHost {
  getText(): string;
  getCaret(): number;
  /** The scene in the editor. */
  activeScene(): unknown;
  getPrefs(): { autoEvaluate: boolean };
  isPlayingActiveScene?(): boolean;
  /** The text of the last evaluation, with the numbers that its sliders play now. */
  playingScore(): string | undefined;
  onReplaceSlice(from: number, to: number, insert: string, coalesceKey?: string): void;
  /** Evaluates what `read` gives, once no other evaluation is on its way. */
  onEvaluate(read: () => string | undefined): void;
  /** The sliders that play, when their score is the focused one. */
  liveSliders(): Pick<InlineSliderManager, "matchByRange" | "setById" | "setBounds"> | null;
  onJumpOffset(offset: number, selectEnd?: number, focus?: boolean): void;
  onToast(text: string): void;
}

/** Where the panel is, and what it knows. */
export interface KnobsFrame {
  body(): HTMLElement;
  names(): ScoreNames | undefined;
  savePrefs(): void;
  isMobile(): boolean;
  /** Tells that a rail moved numbers, just before the evaluation of the move if one follows.
   * `move` moves them in another text of the score. */
  onMove(move: (text: string) => string, evaluates: boolean): void;
}

/** An option that a hand took out of its call, and how it goes back. */
interface Taken {
  value: number;
  /** The call without it, from the `(`. */
  rest: string;
  /** Its place in that, the text that stands there, and the text that was there. */
  at: number;
  gap: string;
  piece: string;
  /** The number and the slider in the piece. */
  number: Span;
  slider?: Span;
}

/** What a hand did with a rail. It stays while the score has the call. */
interface Grip {
  call: string;
  from: number;
  place: number | string;
  /** The travel stays while the number is inside it. */
  travel?: Travel;
  /** The text that the last move wrote, and the number before the first one. */
  written?: string;
  initial?: number;
  taken?: Taken;
}

interface Row {
  knob: ParsedKnob;
  grip: Grip;
  range: HTMLInputElement;
  update(knob: ParsedKnob, state: "live" | "not live" | ""): void;
}

/** What a row shows next to its rail: its name, whether its line is with it, and whether it is the
 * first of a call that takes options, with a button to add one. */
type Head = [title: string, line: boolean, adds: boolean];

/** The positions of a rail. The one below them takes an option out of the score. */
const TRAVEL = 1000;
const OFF_STOP = -20;
/** The part of the way of the pointer that a fine drag goes. */
const FINE = 0.1;

const gripKey = (call: ScoreCall, place: number | string): string =>
  `${call.from} ${call.name} ${place}`;
const rangeKey = (call: string, place: number | string): string =>
  `${call}:${typeof place === "number" ? `#${place}` : place}`;

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text = "",
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function button(className: string, text: string, title: string, press: () => void) {
  const el = make("button", className, text);
  el.type = "button";
  el.title = title;
  el.addEventListener("click", press);
  return el;
}

export class KnobsPanel {
  scope: KnobsScope = "cursor";
  fineLock = false;
  /** The bounds that a hand typed for a number, by its call and its place. */
  readonly ranges = new Map<string, Travel>();
  private cursorTimer: ReturnType<typeof setTimeout> | undefined;
  private evalTimer: ReturnType<typeof setTimeout> | undefined;
  /** The rows on the page, below their bar, and their names. */
  private rows: Row[] = [];
  private layout = "";
  private barEl: HTMLElement | null = null;
  private hintEl: HTMLElement | null = null;
  private fineHeld = false;
  private fineIndicatorEl: HTMLButtonElement | null = null;
  /** A hand drags a rail, or types in its form. The rows wait for it. */
  private editing = false;
  /** Ends the form that is open. */
  private leaveForm: (() => void) | undefined;
  private writing = false;
  private readonly grips = new Map<string, Grip>();
  private names: ScoreNames | undefined;
  /** The scene and its text, as the grips know them. */
  private scene: unknown;
  private text = "";
  /** The text that only rails made of the score that plays, with moves that play too. */
  private own: { playing: string; text: string } | undefined;
  private readonly host: KnobsHost;
  private readonly frame: KnobsFrame;

  constructor(host: KnobsHost, frame: KnobsFrame) {
    this.host = host;
    this.frame = frame;
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", this.onWinKeyDown);
      window.addEventListener("keyup", this.onWinKeyUp);
      window.addEventListener("blur", this.onWinBlur);
    }
  }

  destroy(): void {
    clearTimeout(this.cursorTimer);
    clearTimeout(this.evalTimer);
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", this.onWinKeyDown);
      window.removeEventListener("keyup", this.onWinKeyUp);
      window.removeEventListener("blur", this.onWinBlur);
    }
  }

  /** Forgets the rows, so the next draw builds them again. */
  reset(): void {
    this.rows = [];
    this.layout = "";
  }

  /** Lets go of the rows of a panel that closes. */
  release(): void {
    this.reset();
    this.letGo();
  }

  /** The hand is off the rails, and off the form. */
  private letGo(): void {
    this.editing = false;
    this.leaveForm = undefined;
  }

  /** Draws the panel once the caret rests, while `shown` says that it is open. */
  onCaret(shown: () => boolean): void {
    clearTimeout(this.cursorTimer);
    this.cursorTimer = setTimeout(() => {
      if (shown()) this.render(false);
    }, 50);
  }

  private readonly onWinKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Shift" || e.key === "Alt") this.setFineHeld(true);
  };
  private readonly onWinKeyUp = (e: KeyboardEvent): void => {
    if (e.key === "Shift" || e.key === "Alt") this.setFineHeld(e.shiftKey || e.altKey);
  };
  private readonly onWinBlur = (): void => this.setFineHeld(false);

  private setFineHeld(held: boolean): void {
    if (this.fineHeld === held) return;
    this.fineHeld = held;
    this.syncFineIndicator();
  }

  private syncFineIndicator(): void {
    const el = this.fineIndicatorEl;
    if (!el) return;
    const active = this.fineLock || this.fineHeld;
    el.classList.toggle("is-active", active);
    el.setAttribute("aria-pressed", String(this.fineLock));
    el.textContent = this.fineLock
      ? "FINE · locked"
      : this.fineHeld
        ? "FINE · 0.1×"
        : "hold Shift: fine";
  }

  // ── The score ──────────────────────────────────────────────────────────────

  /** The score that plays, while it is the one in the editor. */
  private playing(): string | undefined {
    return this.host.isPlayingActiveScene?.() ? this.host.playingScore() : undefined;
  }

  /** Whether the score is the one that plays, but for a move that is on its way. */
  private isClean(): boolean {
    const playing = this.playing();
    const text = this.host.getText();
    return (
      playing !== undefined &&
      (text === playing || (this.own?.playing === playing && this.own.text === text))
    );
  }

  /** Takes the grips along to the text of now. */
  private follow(): void {
    const scene = this.host.activeScene();
    const text = this.host.getText();
    const names = this.frame.names();
    if (scene !== this.scene) {
      this.grips.clear();
      this.own = undefined;
    } else if (text !== this.text && this.grips.size > 0) {
      const edits = textEdits(this.text, text);
      const calls = new Map(readCalls(text).map((call) => [call.from, call]));
      const grips = [...this.grips.values()];
      this.grips.clear();
      for (const grip of grips) {
        const call = calls.get(placeAfter(edits, grip.from) ?? -1);
        if (call?.name !== grip.call) continue;
        if (call.numbers.some(({ place }) => place === grip.place)) delete grip.taken;
        grip.from = call.from;
        this.grips.set(gripKey(call, grip.place), grip);
      }
    }
    if (names !== this.names) for (const grip of this.grips.values()) delete grip.travel;
    this.scene = scene;
    this.text = text;
    this.names = names;
  }

  private gripOf({ call, place }: ParsedKnob): Grip {
    const key = gripKey(call, place);
    let grip = this.grips.get(key);
    if (grip === undefined) {
      grip = { call: call.name, from: call.from, place };
      this.grips.set(key, grip);
    }
    return grip;
  }

  /** The rails of the score as it is now. */
  private read(): { knobs: ParsedKnob[]; note: string } {
    this.follow();
    const { text } = this;
    const caret = this.host.getCaret();
    const absent = new Map<number, AbsentOption[]>();
    for (const { from, place, taken } of this.grips.values()) {
      if (!taken) continue;
      const option = { key: String(place), value: taken.value, at: taken.at };
      absent.set(from, [...(absent.get(from) ?? []), option]);
    }
    const source: KnobSource = {
      names: this.names,
      caret,
      travel: (call, place, value) => {
        const held = this.grips.get(gripKey(call, place))?.travel;
        if (held && value >= held[0] && value <= held[1]) return held;
        const typed = this.ranges.get(rangeKey(call.name, place));
        return typed && widened(typed, value);
      },
      absent: (call) =>
        (absent.get(call.from) ?? []).map((option) => ({ ...option, at: call.open + option.at })),
    };
    let knobs = this.scope === "cursor" ? extractKnobsAtCaret(text, caret, source) : [];
    let note = "";
    if (knobs.length === 0) {
      knobs = extractAllKnobs(text, source);
      const isFallback = this.scope === "cursor" && knobs.length > 0;
      if (isFallback) note = "cursor not on a control · showing all";
    }
    for (const knob of knobs) {
      // A slider has bounds of its own.
      if (!knob.number?.slider) this.gripOf(knob).travel = [knob.min, knob.max, knob.step];
    }
    return { knobs, note };
  }

  /** The rail of a row in the score as it is now. */
  private knobOf({ grip }: Row): ParsedKnob | undefined {
    return this.read().knobs.find((knob) => this.gripOf(knob) === grip);
  }

  /** Whether a number is as the hand left it. */
  private isMoved(call: ScoreCall, { place, from, to }: CallNumber): boolean {
    const written = this.grips.get(gripKey(call, place))?.written;
    return written !== undefined && written === this.text.slice(from, to);
  }

  /** Whether a move of a number is an update of its own. */
  private plays(call: ScoreCall, number: CallNumber): boolean {
    return this.host.getPrefs().autoEvaluate || movesLive(this.text, this.names, call, number);
  }

  /** What an evaluation takes after a move: the score, or, when it has other edits that nobody
   * evaluated, the score that plays with the moved numbers. */
  private nextScore(): string | undefined {
    const playing = this.playing();
    if (playing === undefined) return undefined;
    this.follow();
    const score = this.isClean() ? this.text : this.withMoves(playing);
    return score === playing ? undefined : score;
  }

  /** An earlier text of the score, with the moved numbers that play live. */
  private withMoves(earlier: string): string {
    this.follow();
    const moved = readCalls(this.text).flatMap((call) =>
      call.numbers
        .filter((number) => this.isMoved(call, number) && this.plays(call, number))
        .map((number) => ({ call, number })),
    );
    return withMovedNumbers(earlier, this.text, moved);
  }

  /** Tells which rails wait for the next update: their moves play only then, or the score that
   * plays has another number there, or none. Undefined when each edit is an update. */
  private waiting(): ((knob: ParsedKnob) => boolean) | undefined {
    const playing = this.playing();
    if (playing === undefined || this.host.getPrefs().autoEvaluate) return;
    const find = this.isClean() ? undefined : numbersThatPlay(playing, this.text);
    return ({ call, place, number }) => {
      if (number && !this.plays(call, number)) return true;
      if (find === undefined) return false;
      const there = find(call, place, number);
      // The number of a move is on its way.
      if (there && number) return there.value !== number.value && !this.isMoved(call, number);
      return (there ?? number) !== undefined;
    };
  }

  // ── The moves ──────────────────────────────────────────────────────────────

  /** Runs an edit of the hand on a rail. The sound of a pill changes with it. Any other edit
   * needs an evaluation: now, or with the next update of the score. */
  private write(knob: ParsedKnob, edit: () => void, isPill = false): void {
    const { host } = this;
    const grip = this.gripOf(knob);
    const clean = this.isClean();
    if (knob.number && grip.written !== this.text.slice(knob.from, knob.to)) {
      grip.initial = knob.value;
    }
    this.writing = true;
    try {
      edit();
    } finally {
      this.writing = false;
    }
    const { knobs, note } = this.read();
    const now = knobs.find((other) => this.gripOf(other) === grip);
    grip.written = now?.number && this.text.slice(now.from, now.to);
    // An option that comes or goes changes the score, and no number of it.
    const moved = knob.number && now?.number;
    const plays = isPill || (moved ? this.plays(now.call, moved) : host.getPrefs().autoEvaluate);
    const playing = this.playing();
    if (plays && clean && playing !== undefined) this.own = { playing, text: this.text };
    if (!this.update(knobs, note)) this.render(true);
    if (isPill || !plays) return;
    clearTimeout(this.evalTimer);
    const read = (): string | undefined => {
      const score = this.nextScore();
      this.frame.onMove((text) => this.withMoves(text), score !== undefined);
      return score;
    };
    this.evalTimer = setTimeout(() => host.onEvaluate(read), 50);
  }

  /** The edit that puts a number on a rail, with the bounds of its slider when they changed. */
  private editOf(knob: ParsedKnob, value: number, bounds: Travel | undefined): Slice | undefined {
    const { call, place, number, min, max, step } = knob;
    const slider = `slider(${[value, ...(bounds ?? [min, max, step])].join(", ")})`;
    if (number) {
      const { slider: own } = number;
      if (own && bounds) return { from: own.callFrom, to: own.callTo, insert: slider };
      return { from: number.from, to: number.to, insert: String(value) };
    }
    const { taken } = this.gripOf(knob);
    if (taken && this.text.slice(call.open, call.to) === taken.rest) {
      const { piece, gap } = taken;
      const from = call.open + taken.at;
      const whole = bounds && taken.slider;
      const { from: start, to: end } = whole ?? taken.number;
      const changed = piece.slice(0, start) + (whole ? slider : value) + piece.slice(end);
      const same = value === taken.value && !whole;
      return { from, to: from + gap.length, insert: same ? piece : changed };
    }
    const key = scoreKey(String(place));
    return withEntry(this.text, call, `${key}: ${taken?.slider ? slider : value}`);
  }

  /** Sets a rail to a number, as it is. New bounds go into the slider, or into the settings. */
  private put(knob: ParsedKnob, value: number, bounds?: Travel): void {
    const { host } = this;
    const { call, place, number, from, to } = knob;
    if (bounds && !number?.slider && !this.gripOf(knob).taken?.slider) {
      const key = rangeKey(call.name, place);
      this.ranges.set(key, bounds);
      for (const grip of this.grips.values()) {
        if (rangeKey(grip.call, grip.place) === key) delete grip.travel;
      }
      this.frame.savePrefs();
      if (number && value === knob.value) this.render(false);
    }
    if (number && value === knob.value && !(bounds && number.slider)) return;
    const sliders = number?.slider ? host.liveSliders() : null;
    const pill = sliders?.matchByRange(from, to);
    if (sliders && pill) {
      this.write(
        knob,
        () => {
          if (bounds) sliders.setBounds(pill.id, value, ...bounds);
          else sliders.setById(pill.id, value, true);
        },
        true,
      );
      return;
    }
    const edit = this.editOf(knob, value, bounds);
    if (edit === undefined) {
      host.onToast(`Could not add ${knob.label} here. Fix the call first`);
      return;
    }
    this.replace(knob, edit);
  }

  /** Edits the score for a rail. The edits of one drag are one step of the undo. */
  private replace(knob: ParsedKnob, { from, to, insert }: Slice): void {
    const step = `knob ${gripKey(knob.call, knob.place)}`;
    this.write(knob, () => this.host.onReplaceSlice(from, to, insert, step));
  }

  /** Takes an option out of the score. Its rail stays, to put it back. */
  private takeOut(knob: ParsedKnob): void {
    const { host, text } = this;
    const { call, number, value, from, to } = knob;
    if (!number || !call.options) return;
    if (!call.closed) {
      host.onToast("The call is still open. Close it first");
      return;
    }
    const cut = withoutEntry(text, call.options, number);
    const inPiece = (a: number, b: number): Span => ({ from: a - cut.from, to: b - cut.from });
    const { slider } = number;
    this.gripOf(knob).taken = {
      value,
      rest: text.slice(call.open, cut.from) + cut.insert + text.slice(cut.to, call.to),
      at: cut.from - call.open,
      gap: cut.insert,
      piece: text.slice(cut.from, cut.to),
      number: inPiece(from, to),
      ...(slider && { slider: inPiece(slider.callFrom, slider.callTo) }),
    };
    this.replace(knob, cut);
  }

  /** Moves a rail to a number between its ends, on its steps. */
  private slide(knob: ParsedKnob, to: number): void {
    this.put(knob, snapSliderValue(to, knob.min, knob.max, knob.step));
  }

  /** Moves a rail by a notch, or by one step. An option goes out of the score at its low end, and
   * comes back at the number that it had. */
  private nudge(knob: ParsedKnob, dir: number, fine: boolean): void {
    const { value, min, step, log, number, place } = knob;
    if (!number) {
      if (dir > 0) this.put(knob, value);
    } else if (dir < 0 && typeof place === "string" && value <= min) this.takeOut(knob);
    else this.slide(knob, fine ? value + dir * step : railStepped(knob, log, dir));
  }

  /** The options that a call can take. */
  private optionsOf({ name, from }: ScoreCall): readonly RefOption[] {
    return (this.names && namesAt(this.text, from, this.names).get(name)?.options) ?? [];
  }

  /** Puts an option into the call of a row, and gives its rail the keys. */
  private addOption(row: Row, option: RefOption): void {
    const knob = this.knobOf(row);
    if (!knob) {
      this.render(true);
      return;
    }
    const { call } = knob;
    const isIt = (key: number | string) => typeof key === "string" && isOption(option, key);
    const find = () =>
      this.rows.find((other) => other.knob.call.from === call.from && isIt(other.knob.place));
    if (call.options?.keys.some(isIt)) {
      this.host.onToast(`${option.key} is in the score already`);
    } else {
      const [min, max, step] = option.range;
      const place = { place: option.key, label: option.key, number: undefined };
      const off = find()?.knob ?? { ...knob, ...place, min, max, step, value: startOf(option) };
      this.put(off, off.value);
    }
    (find() ?? row).range.focus();
  }

  /** Lets go of an option that the hand took out. */
  private forget(knob: ParsedKnob): void {
    delete this.gripOf(knob).taken;
    this.render(false);
  }

  /** Puts a rail back to where it was before the hand moved it. */
  private restore(knob: ParsedKnob): void {
    const { initial, written, taken } = this.gripOf(knob);
    if (knob.number ? written !== this.text.slice(knob.from, knob.to) : !taken) return;
    if (initial !== undefined) this.put(knob, initial);
    else if (knob.number) this.takeOut(knob);
  }

  // ── The page ───────────────────────────────────────────────────────────────

  render(force: boolean): void {
    if (force) this.letGo();
    else if (this.editing || this.writing) return;
    const { knobs, note } = this.read();
    if (!force && this.update(knobs, note)) return;
    keepFocus(this.frame.body(), () => this.build(knobs, note));
  }

  private headsOf(knobs: readonly ParsedKnob[], note: string): Head[] {
    const titles = knobs.map(({ context, label }) => (context ? `${context} · ${label}` : label));
    const counts = new Map<string, number>();
    for (const title of titles) counts.set(title, (counts.get(title) ?? 0) + 1);
    const everywhere = this.scope === "all" || note !== "";
    return titles.map((title, i) => {
      const { call } = knobs[i];
      const isFirst = call.from !== knobs[i - 1]?.call.from;
      const adds = isFirst && this.optionsOf(call).length > 0;
      return [title, everywhere || counts.get(title) !== 1, adds];
    });
  }

  /** Brings the rows of the page to the numbers of now. They keep the focus and the scroll place.
   * False when the page has other rows. */
  private update(knobs: readonly ParsedKnob[], note: string): boolean {
    const layout = JSON.stringify([this.scope, note, this.headsOf(knobs, note)]);
    if (layout !== this.layout || this.barEl?.parentElement !== this.frame.body()) return false;
    const sliders = this.playing() === undefined ? null : this.host.liveSliders();
    const waiting = this.waiting();
    let anyWaits = false;
    for (const [i, knob] of knobs.entries()) {
      const waits = waiting?.(knob) ?? false;
      const pill = knob.number?.slider && sliders?.matchByRange(knob.from, knob.to);
      anyWaits ||= waits;
      this.rows[i].update(knob, waits ? "not live" : pill ? "live" : "");
    }
    if (this.hintEl) this.hintEl.textContent = this.hint(knobs, anyWaits);
    return true;
  }

  private hint(knobs: readonly ParsedKnob[], anyWaits: boolean): string {
    const [move, left, right] = arrowNames();
    const off = knobs.some(({ place }) => typeof place === "string");
    const keys = this.frame.isMobile()
      ? `drag${off ? ", far left is off" : ""} · double-tap reset · tap the value to type it`
      : `drag, wheel or ${left} ${right} · ${move} next · Shift/f fine · Enter value and range · r or dbl-click reset${off ? " · a add · ⌫ off" : ""} · Esc score`;
    return anyWaits ? `not live: plays after the next update of the score · ${keys}` : keys;
  }

  private build(knobs: readonly ParsedKnob[], note: string): void {
    const body = this.frame.body();
    const filterGroup = make("div", "knob-seg");
    for (const [scope, label, tip] of [
      ["cursor", "at cursor", "Show parameters for the pattern under your cursor"],
      ["all", "all", "Show all numeric parameters in the score"],
    ] as const) {
      const pick = button("knob-seg-btn", label, tip, () => {
        if (this.scope === scope) return;
        this.scope = scope;
        this.frame.savePrefs();
        this.render(true);
      });
      pick.setAttribute("aria-pressed", String(this.scope === scope));
      filterGroup.append(pick);
    }
    const fine = button(
      "knob-fine-ind",
      "",
      "Hold Shift (or Alt) while moving a knob for 10× finer control · click or press f to lock",
      () => this.toggleFine(),
    );
    this.fineIndicatorEl = fine;
    this.syncFineIndicator();
    this.barEl = make("div", "knob-bar");
    this.barEl.append(filterGroup, fine);
    const parts: HTMLElement[] = [this.barEl];
    if (note) parts.push(make("div", "knob-note", note));

    const heads = this.headsOf(knobs, note);
    this.rows = knobs.map((knob, i) => {
      const [el, row] = this.buildRow(knob, heads[i]);
      parts.push(el);
      return row;
    });
    if (this.rows.length > 0) {
      // The first rail takes the keyboard.
      this.rows[0].range.dataset.keys = "";
      this.hintEl = make("div", "knob-hint");
      parts.push(this.hintEl);
    } else {
      this.hintEl = null;
      const empty = "No numeric controls or sliders in this score yet.";
      parts.push(make("p", "panel-muted", empty));
    }
    body.replaceChildren(...parts);
    this.layout = JSON.stringify([this.scope, note, heads]);
    this.update(knobs, note);
  }

  private toggleFine(): void {
    this.fineLock = !this.fineLock;
    this.frame.savePrefs();
    this.syncFineIndicator();
  }

  private buildRow(first: ParsedKnob, [title, withLine, adds]: Head): [HTMLElement, Row] {
    const el = make("div", "knob-row");
    const head = make("div", "knob-head");
    const names = make("span", "knob-name-wrap");
    const name = button("knob-name", title, "", () => {
      this.host.onJumpOffset(row.knob.from, row.knob.to);
    });
    const badge = make("span", "knob-live");
    const value = button("knob-val", "", "Click to type the value and the range", () =>
      this.openForm(el, row, title),
    );
    name.dataset.tabOnly = value.dataset.tabOnly = "";
    names.append(name, badge);
    if (adds) {
      const tip = `Add an option of ${first.call.name} (a)`;
      const add = button("knob-add", "+", tip, () => this.openOptions(el, row));
      add.setAttribute("aria-label", tip);
      add.dataset.tabOnly = "";
      names.append(add);
    }
    head.append(names, value);

    const range = make("input", "knob-range");
    range.type = "range";
    range.min = String(typeof first.place === "string" ? OFF_STOP : 0);
    range.max = String(TRAVEL);
    range.step = "1";
    range.setAttribute("aria-label", title);
    el.append(head, range);

    const ratioOf = ({ value: at, min, max, log }: ParsedKnob) =>
      sliderTravelRatio(at, min, max, log);
    let shown = "";
    const row: Row = {
      knob: first,
      grip: this.gripOf(first),
      range,
      update: (knob, state) => {
        row.knob = knob;
        row.grip = this.gripOf(knob);
        const at = String(knob.number ? Math.round(ratioOf(knob) * TRAVEL) : OFF_STOP);
        if (range.value !== at) range.value = at;
        const text = knob.number ? String(knob.value) : "off";
        const next = [text, knob.line, knob.min, knob.max, state].join(" ");
        if (next === shown) return;
        shown = next;
        name.title = `Jump to line ${knob.line}`;
        if (withLine) name.textContent = `${title} L${knob.line}`;
        value.textContent = text;
        badge.hidden = state === "";
        badge.textContent = state;
        el.classList.toggle("is-off", !knob.number);
        el.classList.toggle("is-waiting", state === "not live");
        range.classList.toggle("is-live", state === "live");
        range.setAttribute("aria-valuemin", String(knob.min));
        range.setAttribute("aria-valuemax", String(knob.max));
        range.setAttribute("aria-valuenow", String(knob.value));
        range.setAttribute("aria-valuetext", state === "not live" ? `${text}, ${state}` : text);
      },
    };

    /** Runs a move of the hand on the rail of this row. */
    const move = (act: (knob: ParsedKnob) => void) => {
      const knob = this.knobOf(row);
      if (knob) act(knob);
      else this.render(true);
    };
    const isFine = (e: MouseEvent | KeyboardEvent) => this.fineLock || e.shiftKey || e.altKey;

    let drag: { fine: boolean; at: number; ratio: number; x: number; moved: boolean } | undefined;
    let tap = { at: 0, x: 0 };
    const grab = (fine: boolean) => ({ fine, at: Number(range.value), ratio: ratioOf(row.knob) });
    const endDrag = (e?: Event) => {
      if (!drag) return;
      const { moved, x } = drag;
      drag = undefined;
      this.editing = false;
      const tapped = e?.type === "pointerup" && (e as PointerEvent).pointerType !== "mouse";
      if (tapped && !moved) {
        const now = e.timeStamp || Date.now();
        if (tap.at > 0 && now - tap.at <= 340 && Math.abs(x - tap.x) < 28) {
          tap.at = 0;
          move((knob) => this.restore(knob));
          return;
        }
        tap = { at: now, x };
      } else if (moved) tap.at = 0;
      this.render(false);
    };
    range.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      this.leaveForm?.();
      this.editing = true;
      drag = { ...grab(isFine(e)), x: e.clientX, moved: false };
      try {
        range.setPointerCapture(e.pointerId);
      } catch {}
      window.addEventListener("blur", endDrag, { once: true });
    });
    range.addEventListener("pointermove", (e) => {
      if (!drag) return;
      if (Math.abs(e.clientX - drag.x) > 10) drag.moved = true;
      if (isFine(e) !== drag.fine) Object.assign(drag, grab(isFine(e)));
    });
    for (const end of ["pointerup", "pointercancel", "lostpointercapture", "change"]) {
      range.addEventListener(end, endDrag);
    }
    range.addEventListener("input", () => {
      const at = Number(range.value);
      const { fine, at: start, ratio } = drag ?? grab(false);
      move((knob) => {
        if (at < 0 && !fine) this.takeOut(knob);
        else {
          const to = fine ? ratio + ((at - start) / TRAVEL) * FINE : at / TRAVEL;
          this.slide(knob, sliderTravelAt(to, knob.min, knob.max, knob.log));
        }
      });
    });
    range.addEventListener("dblclick", () => move((knob) => this.restore(knob)));
    range.addEventListener(
      "wheel",
      (e) => {
        // Shift turns the wheel sideways in some browsers.
        const by = e.deltaY || e.deltaX;
        const { number, value: at, min, place } = row.knob;
        // An option that is out lets the list scroll. The wheel takes none out.
        if (!number || by === 0) return;
        e.preventDefault();
        if (by > 0 && typeof place === "string" && at <= min) return;
        move((knob) => this.nudge(knob, by < 0 ? 1 : -1, isFine(e)));
      },
      { passive: false },
    );
    // Up and Down go to the next knob, as in the terminal Studio. Alt is fine for the arrows, and
    // the keys of the transport for the rest.
    range.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || (e.altKey && !e.key.startsWith("Arrow"))) return;
      const key = listKey(e);
      const act = this.keyAct(key, isFine(e));
      if (act) move(act);
      else if (key === "f" || key === "F") this.toggleFine();
      else if (key === "a" || key === "A") this.openOptions(el, row);
      else if (/^(?:Enter|e|E)$/.test(key)) this.openForm(el, row, title);
      else if (/^[\d.-]$/.test(key)) this.openForm(el, row, title, key);
      else return;
      e.preventDefault();
    });
    return [el, row];
  }

  /** The move of a key on a rail. */
  private keyAct(key: string, fine: boolean): ((knob: ParsedKnob) => void) | undefined {
    const isOption = ({ place }: ParsedKnob) => typeof place === "string";
    switch (key) {
      case "ArrowRight":
        return (knob) => this.nudge(knob, 1, fine);
      case "ArrowLeft":
        return (knob) => this.nudge(knob, -1, fine);
      case "Home":
        return (knob) => (isOption(knob) ? this.takeOut(knob) : this.slide(knob, knob.min));
      case "End":
        return (knob) => this.slide(knob, knob.max);
      case "Backspace":
      case "Delete":
        return (knob) => {
          if (!isOption(knob)) this.restore(knob);
          else if (knob.number) this.takeOut(knob);
          else this.forget(knob);
        };
      case "r":
      case "R":
        return (knob) => this.restore(knob);
      default:
        return undefined;
    }
  }

  /** Puts a part below a row until its `leave` runs. The rows wait for it. Gives what closes it,
   * with the keys back on the rail or not. */
  private openPart(
    el: HTMLElement,
    row: Row,
    part: HTMLElement,
    leave: () => void,
  ): (toRail: boolean) => void {
    el.append(part);
    this.leaveForm = leave;
    this.editing = true;
    part.addEventListener("focusout", (e) => {
      if (this.leaveForm === leave && !part.contains(e.relatedTarget as Node | null)) leave();
    });
    return (toRail) => {
      this.letGo();
      if (toRail) this.rows.find(({ grip }) => grip === row.grip)?.range.focus();
      part.remove();
      this.render(false);
    };
  }

  /** Opens the list of the options that the call of a row takes. */
  private openOptions(el: HTMLElement, row: Row): void {
    this.leaveForm?.();
    if (!el.isConnected) return;
    const { call } = row.knob;
    const options = this.optionsOf(call);
    if (options.length === 0) {
      this.host.onToast(`${call.name} has no options to add`);
      return;
    }
    const list = optionList(call.name, options, (option) => {
      close(option === undefined);
      if (option) this.addOption(row, option);
    });
    const close = this.openPart(el, row, list, () => close(false));
    // A finger would open the keyboard of the screen.
    const first = matchMedia("(pointer:coarse)").matches ? "[role=listbox]" : "input";
    list.querySelector<HTMLElement>(first)?.focus();
    list.scrollIntoView({ block: "nearest" });
  }

  /** Opens fields for the value, the ends and the step of a rail. */
  private openForm(el: HTMLElement, row: Row, title: string, typed?: string): void {
    this.leaveForm?.();
    if (!el.isConnected) return;
    const { value, min, max, step } = row.knob;
    const start = [value, min, max, step].map(String);
    const names = ["value", "min", "max", "step"];
    const form = make("div", "knob-form");
    form.setAttribute("role", "group");
    form.setAttribute("aria-label", title);
    const fields = names.map((name, i) => {
      const label = make("label", "", name);
      const field = make("input", "knob-val-input");
      field.type = "text";
      field.inputMode = "decimal";
      field.autocomplete = "off";
      field.value = i === 0 ? (typed ?? start[0]) : start[i];
      label.append(field);
      form.append(label);
      return field;
    });
    const problem = make("p", "knob-form-problem");
    problem.setAttribute("role", "alert");
    form.append(problem);

    const refuse = (text: string, field = 0): false => {
      problem.textContent = text;
      problem.scrollIntoView({ block: "nearest" });
      for (const [i, other] of fields.entries()) {
        if (i === field) other.setAttribute("aria-invalid", "true");
        else other.removeAttribute("aria-invalid");
      }
      return false;
    };
    const apply = (): boolean => {
      const numbers = fields.map(({ value: text }) =>
        text.trim() === "" ? Number.NaN : Number(text),
      );
      const wrong = numbers.findIndex((number) => !Number.isFinite(number));
      if (wrong >= 0) return refuse(`${names[wrong]} is not a number`, wrong);
      // The number that was typed is the number that was meant, so it moves an end.
      const [to, low, high, by] = numbers;
      const bounds: Travel = [Math.min(low, to), Math.max(high, to), by];
      if (bounds[0] >= bounds[1]) return refuse("min has to be below max", 1);
      if (by <= 0) return refuse("step has to be above zero", 3);
      const knob = this.knobOf(row);
      if (!knob) return refuse("the score changed - Esc and open the form again");
      this.letGo();
      const isNew = bounds.some((bound, i) => bound !== [min, max, step][i]);
      this.put(knob, to, isNew ? bounds : undefined);
      return true;
    };
    // Whoever leaves the form keeps what is right in it.
    const close = this.openPart(el, row, form, () => {
      if (fields.some((field, i) => field.value.trim() !== start[i])) apply();
      close(false);
    });
    fields[0].focus();
    if (typed === undefined) fields[0].select();
    form.scrollIntoView({ block: "nearest" });

    form.addEventListener("keydown", (e) => {
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      const at = fields.indexOf(e.target as HTMLInputElement);
      const by = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (by !== 0) {
        const next = fields[(at + by + fields.length) % fields.length];
        next.focus();
        next.select();
      } else if (e.key === "Escape") close(true);
      else if (e.key !== "Enter") return;
      else if (apply()) close(true);
      e.preventDefault();
    });
  }
}
