// `gamepad(0)` to `gamepad(3)` read the gamepads of the browser. The engine
// takes each button and each axis of a stick as a live value, as it takes a
// slider.

import type { ToFrame } from "../protocol.ts";

const READS_GAMEPAD = /\bgamepad\b/;
const PADS = 4;
const AXES = 4;
/** The names of the buttons, in the order of the browser. */
const BUTTONS = "a b x y lb rb lt rt back start l3 r3 up down left right home".split(" ");
/** A stick at rest trembles by less than this. */
const TREMBLE = 0.01;

/** The gamepad in each place that a score can name. */
export function gamepads(): (Gamepad | null)[] {
  let found: (Gamepad | null)[] = [];
  try {
    found = navigator.getGamepads();
  } catch {
    // The browser has no gamepads, or it keeps them from an embedded page.
  }
  return Array.from({ length: PADS }, (_, at) => found[at] ?? null);
}

/** What a player holds: `a lb · sticks 0.50 0.50 0.50 0.50`. */
export function describeGamepad({ buttons, axes }: Gamepad): string {
  const held = BUTTONS.filter((_, at) => buttons[at]?.pressed).join(" ") || "no button";
  const sticks = Array.from({ length: AXES }, (_, at) => (((axes[at] ?? 0) + 1) / 2).toFixed(2));
  return `${held} · sticks ${sticks.join(" ")}`;
}

export class GamepadFeed {
  /** What the engine has. A part which is not here is at 0. */
  private readonly sent = new Map<string, number>();
  private generation = 0;

  /** Call once for each picture while a score plays. A score that reads a
   * gamepad gets each part that moved. */
  sync(
    generation: number,
    score: () => string,
    send: (build: (id: number) => ToFrame) => void,
  ): void {
    // A new engine counts from the start, and it knows no gamepad.
    if (generation < this.generation) this.sent.clear();
    this.generation = generation;
    if (!READS_GAMEPAD.test(score())) return;
    for (const [at, pad] of gamepads().entries()) {
      for (let part = 0; part < BUTTONS.length + AXES; part += 1) {
        const value = pad?.buttons[part]?.value ?? pad?.axes[part - BUTTONS.length] ?? 0;
        const sliderId = `pad ${at} ${part}`;
        const move = Math.abs(value - (this.sent.get(sliderId) ?? 0));
        if (move === 0 || (move < TREMBLE && value !== 0 && value !== 1)) continue;
        this.sent.set(sliderId, value);
        send((id) => ({ type: "slider", id, sliderId, value }));
      }
    }
  }
}
