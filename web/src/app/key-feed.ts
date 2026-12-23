// `whenKey` and `keyDown` read the keys that the player holds. The engine takes each key as a live
// value, as it takes a slider.

import type { ToFrame } from "../protocol.ts";

type Send = (build: (id: number) => ToFrame) => void;

const READS_KEYS = /\b(?:whenKey|_?keyDown)\b/;
/** The names of the modifiers, each with its flag in an event. */
const MODIFIERS = [
  ["Control", "ctrlKey"],
  ["Shift", "shiftKey"],
  ["Alt", "altKey"],
  ["Meta", "metaKey"],
] as const;
/** What stands before the last key of a chord in a score: `Control:` or `"Control", "`. */
const CHORD =
  "\\b(?:control|ctrl|shift|alt|option|meta|cmd|command|super|win)(?::|[\"'`], *[\"'`])";
/** With Ctrl or Cmd, these keys edit the text. */
const EDITS = "acvxyz";

/** The name of a key. On a Mac, Alt makes another character of a letter, so its place names it. */
function nameOf({ key, code, altKey }: KeyboardEvent): string {
  const typed = !altKey || (key <= "~" && key !== "Dead");
  return typed ? key : (/^(?:Key|Digit)(.)$/.exec(code)?.[1] ?? key);
}

export class KeyFeed {
  private readonly send: Send;
  /** The name of each key that is down, by its place on the keyboard. */
  private readonly held = new Map<string, string>();
  /** The names that the engine has. */
  private sent = new Set<string>();
  private generation = 0;
  private score = "";
  private readsKeys = false;

  constructor(send: Send) {
    this.send = send;
    const follow = (e: KeyboardEvent) => this.follow(e);
    window.addEventListener("keydown", follow, true);
    window.addEventListener("keyup", follow, true);
    window.addEventListener("blur", () => {
      this.held.clear();
      this.tell();
    });
  }

  /** Takes the score that plays, or "". Call it once for each picture. A new score gets each key
   * that is down. */
  sync(generation: number, score: string): void {
    if (generation === this.generation && score === this.score) return;
    this.generation = generation;
    this.score = score;
    this.readsKeys = READS_KEYS.test(score);
    this.tell(true);
  }

  private follow(e: KeyboardEvent): void {
    const { held } = this;
    // A key that the app presses itself has no place.
    if (!e.code) return;
    if (e.type === "keydown") {
      held.set(e.code, nameOf(e));
      if (this.isNamed(e)) this.keepFromBrowser(e);
    } else if (e.key === "Meta") {
      // A Mac does not say that a key goes up while Meta is down.
      held.clear();
    } else {
      held.delete(e.code);
    }
    // The window can get the keyboard while a modifier is down.
    for (const [name, flag] of MODIFIERS) {
      if (e[flag]) held.set(name, name);
      else held.delete(name);
    }
    this.tell();
  }

  /** Sends the keys that went down or up. With `again`, the ones that are still down go too. */
  private tell(again = false): void {
    const held = new Set(this.readsKeys ? this.held.values() : []);
    const move = (key: string, value: number): void =>
      this.send((id) => ({ type: "slider", id, sliderId: `key ${key}`, value }));
    for (const key of this.sent) if (!held.has(key)) move(key, 0);
    for (const key of held) if (again || !this.sent.has(key)) move(key, 1);
    this.sent = held;
  }

  /** Whether the score names a chord or an F key, such as `Control:d`. */
  private isNamed(e: KeyboardEvent): boolean {
    const key = nameOf(e);
    const isChord = /^\w$/.test(key) && (e.ctrlKey || e.metaKey || e.altKey);
    if (!this.readsKeys || !(isChord || /^F\d+$/.test(key))) return false;
    if (!e.altKey && EDITS.includes(key.toLowerCase())) return false;
    return new RegExp(`${isChord ? CHORD : "\\b"}${key}\\b`, "i").test(this.score);
  }

  /** Keeps a key from the browser, such as Ctrl+D. The app comes first, so this waits for it. */
  private keepFromBrowser(e: KeyboardEvent): void {
    const last = (event: Event) => {
      if (event === e) e.preventDefault();
    };
    window.addEventListener("keydown", last, { once: true });
  }
}
