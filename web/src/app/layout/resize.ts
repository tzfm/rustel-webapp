// Pointer-capture resizable splitters (mouse, pen, touch + keyboard accessible).
// Disables iframe pointer-events while dragging so motion never stalls over #engine.

export interface SplitterOptions {
  /** "col" drags horizontally (changes width); "row" drags vertically (changes height). */
  axis: "col" | "row";
  /** +1 when dragging right/down grows the target; -1 when dragging left/up grows it (right/bottom dock). */
  sign?: 1 | -1;
  getSize: () => number;
  setSize: (px: number) => void;
  min: number;
  max: () => number;
  defaultSize: number | (() => number);
  snapCollapsePx?: number;
  onCollapse?: () => void;
  onDragEnd?: () => void;
}

export function attachSplitter(handle: HTMLElement, opts: SplitterOptions): () => void {
  const sign = opts.sign ?? 1;
  const bodyClass = opts.axis === "col" ? "is-resizing-col" : "is-resizing-row";
  let active = false;
  let startPos = 0;
  let startSize = 0;

  const getDefault = (): number =>
    typeof opts.defaultSize === "function" ? opts.defaultSize() : opts.defaultSize;

  const finishDrag = (e?: PointerEvent): void => {
    if (!active) return;
    active = false;
    if (e !== undefined && handle.hasPointerCapture(e.pointerId)) {
      handle.releasePointerCapture(e.pointerId);
    }
    handle.classList.remove("is-dragging");
    document.documentElement.classList.remove(bodyClass);
    opts.onDragEnd?.();
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    active = true;
    startPos = opts.axis === "col" ? e.clientX : e.clientY;
    startSize = opts.getSize();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("is-dragging");
    document.documentElement.classList.add(bodyClass);
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (!active) return;
    const pos = opts.axis === "col" ? e.clientX : e.clientY;
    const raw = startSize + (pos - startPos) * sign;
    if (opts.snapCollapsePx !== undefined && raw < opts.snapCollapsePx && opts.onCollapse) {
      active = false;
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      handle.classList.remove("is-dragging");
      document.documentElement.classList.remove(bodyClass);
      opts.onCollapse();
      opts.onDragEnd?.();
      return;
    }
    const maxPx = Math.max(opts.min, opts.max());
    const clamped = Math.max(opts.min, Math.min(maxPx, raw));
    opts.setSize(clamped);
  };

  const endDrag = (e: PointerEvent): void => finishDrag(e);
  const onBlur = (): void => finishDrag();

  const onDblClick = (): void => {
    const maxPx = Math.max(opts.min, opts.max());
    opts.setSize(Math.max(opts.min, Math.min(maxPx, getDefault())));
    opts.onDragEnd?.();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    const step = e.shiftKey ? 40 : 16;
    const cur = opts.getSize();
    const maxPx = Math.max(opts.min, opts.max());
    if (e.key === "Home" || e.key === "Enter") {
      e.preventDefault();
      opts.setSize(Math.max(opts.min, Math.min(maxPx, getDefault())));
      opts.onDragEnd?.();
      return;
    }
    let delta = 0;
    if (opts.axis === "col") {
      if (e.key === "ArrowRight") delta = step * sign;
      else if (e.key === "ArrowLeft") delta = -step * sign;
    } else {
      if (e.key === "ArrowDown") delta = step * sign;
      else if (e.key === "ArrowUp") delta = -step * sign;
    }
    if (delta !== 0) {
      e.preventDefault();
      opts.setSize(Math.max(opts.min, Math.min(maxPx, cur + delta)));
      opts.onDragEnd?.();
    }
  };

  handle.addEventListener("pointerdown", onPointerDown);
  handle.addEventListener("pointermove", onPointerMove);
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
  handle.addEventListener("dblclick", onDblClick);
  handle.addEventListener("keydown", onKeyDown);
  window.addEventListener("blur", onBlur);

  return () => {
    handle.removeEventListener("pointerdown", onPointerDown);
    handle.removeEventListener("pointermove", onPointerMove);
    handle.removeEventListener("pointerup", endDrag);
    handle.removeEventListener("pointercancel", endDrag);
    handle.removeEventListener("dblclick", onDblClick);
    handle.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("blur", onBlur);
    document.documentElement.classList.remove(bodyClass);
  };
}
