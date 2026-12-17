// Pointer-capture resizable splitters (mouse, pen, touch + keyboard accessible).
// Disables iframe pointer-events while dragging so motion never stalls over #engine.

export interface SplitterOptions {
  /** "col" drags horizontally (changes width); "row" drags vertically (changes height). May vary dynamically across portrait/landscape layouts. */
  axis: "col" | "row" | (() => "col" | "row");
  /** +1 when dragging right/down grows the target; -1 when dragging left/up grows it (right/bottom dock). */
  sign?: 1 | -1;
  getSize: () => number;
  setSize: (px: number) => void;
  min: number | (() => number);
  max: () => number;
  defaultSize: number | (() => number);
  snapCollapsePx?: number | (() => number | undefined);
  onDragStart?: () => void;
  onCollapse?: () => void;
  onDragEnd?: () => void;
}

export function attachSplitter(handle: HTMLElement, opts: SplitterOptions): () => void {
  const sign = opts.sign ?? 1;
  let active = false;
  let activeAxis: "col" | "row" = "col";
  let activeBodyClass = "is-resizing-col";
  let activeMin = 0;
  let activeMax = 0;
  let activeSnap: number | undefined;
  let lastApplied = Number.NaN;
  let startPos = 0;
  let startCross = 0;
  let startSize = 0;
  let moved = false;
  let lastTapMs = 0;

  const getAxis = (): "col" | "row" => (typeof opts.axis === "function" ? opts.axis() : opts.axis);
  const getMin = (): number => (typeof opts.min === "function" ? opts.min() : opts.min);
  const getSnapCollapse = (): number | undefined =>
    typeof opts.snapCollapsePx === "function" ? opts.snapCollapsePx() : opts.snapCollapsePx;
  const getDefault = (): number =>
    typeof opts.defaultSize === "function" ? opts.defaultSize() : opts.defaultSize;

  const resetToDefault = (): void => {
    const minPx = getMin();
    const maxPx = Math.max(minPx, opts.max());
    opts.setSize(Math.max(minPx, Math.min(maxPx, getDefault())));
    opts.onDragEnd?.();
  };

  const finishDrag = (e?: PointerEvent): void => {
    if (!active) return;
    active = false;
    if (e !== undefined) {
      try {
        if (handle.hasPointerCapture?.(e.pointerId)) {
          handle.releasePointerCapture(e.pointerId);
        }
      } catch {}
    }
    handle.classList.remove("is-dragging");
    document.documentElement.classList.remove(activeBodyClass);
    if (!moved && e !== undefined && e.type === "pointerup" && e.pointerType !== "mouse") {
      const now = e.timeStamp || Date.now();
      if (lastTapMs > 0 && now - lastTapMs <= 340) {
        lastTapMs = 0;
        resetToDefault();
        return;
      }
      lastTapMs = now;
    } else if (moved) {
      lastTapMs = 0;
    }
    opts.onDragEnd?.();
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    opts.onDragStart?.();
    active = true;
    moved = false;
    activeAxis = getAxis();
    activeBodyClass = activeAxis === "col" ? "is-resizing-col" : "is-resizing-row";
    startPos = activeAxis === "col" ? e.clientX : e.clientY;
    startCross = activeAxis === "col" ? e.clientY : e.clientX;
    startSize = opts.getSize();
    activeMin = getMin();
    activeMax = Math.max(activeMin, opts.max());
    activeSnap = getSnapCollapse();
    lastApplied = Math.round(startSize);
    try {
      handle.setPointerCapture?.(e.pointerId);
    } catch {}
    handle.classList.add("is-dragging");
    document.documentElement.classList.add(activeBodyClass);
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (!active) return;
    const pos = activeAxis === "col" ? e.clientX : e.clientY;
    const cross = activeAxis === "col" ? e.clientY : e.clientX;
    if (Math.abs(pos - startPos) > 4 || Math.abs(cross - startCross) > 12) moved = true;
    const raw = startSize + (pos - startPos) * sign;
    if (activeSnap !== undefined && raw < activeSnap && opts.onCollapse) {
      active = false;
      try {
        if (handle.hasPointerCapture?.(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      } catch {}
      handle.classList.remove("is-dragging");
      document.documentElement.classList.remove(activeBodyClass);
      opts.onCollapse();
      opts.onDragEnd?.();
      return;
    }
    const rounded = Math.round(Math.max(activeMin, Math.min(activeMax, raw)));
    if (rounded !== lastApplied) {
      lastApplied = rounded;
      opts.setSize(rounded);
    }
  };

  const endDrag = (e: PointerEvent): void => finishDrag(e);
  const onBlur = (): void => finishDrag();

  const onDblClick = (): void => {
    resetToDefault();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    const step = e.shiftKey ? 40 : 16;
    const cur = opts.getSize();
    const minPx = getMin();
    const maxPx = Math.max(minPx, opts.max());
    if (e.key === "Home" || e.key === "Enter") {
      e.preventDefault();
      resetToDefault();
      return;
    }
    const axis = getAxis();
    let delta = 0;
    if (axis === "col") {
      if (e.key === "ArrowRight") delta = step * sign;
      else if (e.key === "ArrowLeft") delta = -step * sign;
    } else {
      if (e.key === "ArrowDown") delta = step * sign;
      else if (e.key === "ArrowUp") delta = -step * sign;
    }
    if (delta !== 0) {
      e.preventDefault();
      opts.setSize(Math.max(minPx, Math.min(maxPx, cur + delta)));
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
    document.documentElement.classList.remove("is-resizing-col", "is-resizing-row");
  };
}
