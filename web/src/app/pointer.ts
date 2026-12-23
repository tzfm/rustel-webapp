// `mousex` and `mousey` read the pointer: 0 at the left and top edge of the
// window, 1 at the right and bottom edge. The engine takes each axis as a live
// value, as it takes a slider.

import type { ToFrame } from "../protocol.ts";

const READS_POINTER = /\bmouse[xy]\b/i;

const share = (at: number, size: number): number => Math.max(0, Math.min(1, at / size));

export class PointerFeed {
  private x = 0;
  private y = 0;
  private sent = "";

  constructor() {
    const follow = (e: PointerEvent): void => {
      this.x = share(e.clientX, window.innerWidth);
      this.y = share(e.clientY, window.innerHeight);
    };
    const options = { capture: true, passive: true };
    window.addEventListener("pointermove", follow, options);
    window.addEventListener("pointerdown", follow, options);
  }

  /** Call once for each picture while a score plays. A score that reads the
   * pointer gets it when the pointer moved or when the score is new. */
  sync(
    generation: number,
    score: () => string,
    send: (build: (id: number) => ToFrame) => void,
  ): void {
    const { x, y } = this;
    const next = `${generation} ${x} ${y}`;
    if (next === this.sent) return;
    this.sent = next;
    if (!READS_POINTER.test(score())) return;
    send((id) => ({ type: "slider", id, sliderId: "pointer x", value: x }));
    send((id) => ({ type: "slider", id, sliderId: "pointer y", value: y }));
  }
}
