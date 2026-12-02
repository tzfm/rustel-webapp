// Lazy-loaded VS Code-style incremental canvas minimap for the shadow-DOM editor,
// with live moving inline widgets, stage/dock visualizer backdrop, and sounding token flashes.
// Bundled into studio-tools.js (0 first-load bytes when minimap is off).

import type { LineToken } from "./tokens.ts";

export interface MinimapBlockWidget {
  id: string;
  line: number;
  kind: string;
}

export interface MinimapHighlight {
  from: number;
  to: number;
  color?: string;
}

export interface MinimapColors {
  fg: string;
  vp: string;
  err: string;
  accent: string;
  toks: Record<string, string>;
}

export interface MinimapHost {
  canvas: HTMLCanvasElement;
  scroller: HTMLElement;
  getLines(): readonly { text: string; tokens: LineToken[] }[];
  getLineStarts?(): readonly number[];
  getHighlights?(): readonly MinimapHighlight[];
  getBlocks?(): readonly MinimapBlockWidget[];
  getBlockCanvas?(id: string): HTMLCanvasElement | null;
  getActiveLine(): number;
  getErrorLine(): number;
  getScrollTop(): number;
  setScrollTop(top: number): void;
  getColors?(): MinimapColors;
}

export interface MinimapController {
  markAllDirty(): void;
  markLineDirty(ln: number): void;
  draw(): void;
  destroy(): void;
}

const LINE_H = 3;
const BAR_H = 2;
const CHAR_W = 1.25;
const PAD_X = 4;
const MAX_LINES = 4000;
const WIDGET_H = 16;
const WIDGET_SLOT = 18;
const MAX_BITMAP_H = 16000;

interface PlacedBlock {
  id: string;
  y: number;
}

function findLineForOffset(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function visualCol(text: string, col: number): number {
  const end = Math.min(col, text.length);
  let v = 0;
  for (let i = 0; i < end; i += 1) {
    v += text.charCodeAt(i) === 9 ? 2 - (v % 2) : 1;
  }
  return v;
}

export function createEditorMinimap(host: MinimapHost): MinimapController {
  const { canvas, scroller } = host;
  const ctx = canvas.getContext("2d");
  let codeCanvas: HTMLCanvasElement | null = null;
  let codeCtx: CanvasRenderingContext2D | null = null;
  let codeDirty = true;
  const dirtyLines = new Set<number>();
  let codeW = 0;
  let codeDpr = 0;
  let codeLines = 0;
  let codeBlockSig = "";
  let lineYs = new Int32Array(0);
  let placedBlocks: PlacedBlock[] = [];
  let totalCodeH = LINE_H;
  let hover = false;
  let dragging = false;
  let grabOffset = 0;
  let cachedColors: MinimapColors | null = null;
  const colorBuckets = new Map<string, number[]>();
  const layoutOut = new Float64Array(6);

  const readColors = (): MinimapColors => {
    if (host.getColors !== undefined) return host.getColors();
    if (cachedColors !== null) return cachedColors;
    const cs = getComputedStyle(canvas);
    const css = (v: string, fb: string) => cs.getPropertyValue(v).trim() || fb;
    const fg = cs.color || "#58a6ff";
    const gFg = css("--editor-gutter-fg", "#5b6371");
    const punc = css("--tok-punctuation", "#d986ff");
    cachedColors = {
      fg,
      vp: css("--minimap-vp", "rgba(85,214,232,0.16)"),
      err: css("--editor-error", "#ff6b6b"),
      accent: css("--accent", "#55d6e8"),
      toks: {
        comment: css("--tok-comment", gFg),
        string: css("--tok-string", "#70d98b"),
        number: css("--tok-number", "#ffca28"),
        punctuation: punc,
        structure: punc,
        keyword: css("--tok-keyword", "#d986ff"),
        function: css("--tok-function", "#7491d2"),
        name: css("--tok-name", "#70d98b"),
        "": fg,
      },
    };
    return cachedColors;
  };

  const stageVizCanvas = (): HTMLCanvasElement | null => {
    if (typeof canvas.getRootNode === "function" && typeof ShadowRoot !== "undefined") {
      const root = canvas.getRootNode();
      const hostEl = root instanceof ShadowRoot ? root.host : null;
      const stageCv = hostEl
        ?.closest(".stage-wrap")
        ?.querySelector<HTMLCanvasElement>(".viz-canvas");
      if (
        stageCv !== null &&
        stageCv !== undefined &&
        !stageCv.classList.contains("viz-hidden") &&
        stageCv.width > 0 &&
        stageCv.height > 0
      ) {
        return stageCv;
      }
    }
    if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      const dockCvs = document.querySelectorAll<HTMLCanvasElement>(".pane-viz-cv");
      for (let i = 0; i < dockCvs.length; i += 1) {
        const cv = dockCvs[i];
        if (cv.width > 0 && cv.height > 0 && cv.clientWidth > 0 && cv.clientHeight > 0) {
          return cv;
        }
      }
    }
    return null;
  };

  const syncVerticalLayout = (total: number): boolean => {
    const blocks = host.getBlocks?.() ?? [];
    let sig = `${total}|`;
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i];
      sig += `${b.id}@${b.line},`;
    }
    if (sig === codeBlockSig && lineYs.length === total) return false;
    codeBlockSig = sig;
    if (lineYs.length !== total) lineYs = new Int32Array(total);
    let byLine: Map<number, MinimapBlockWidget[]> | null = null;
    if (blocks.length > 0) {
      byLine = new Map();
      for (let i = 0; i < blocks.length; i += 1) {
        const b = blocks[i];
        const ln = Math.max(0, Math.min(total - 1, b.line));
        let arr = byLine.get(ln);
        if (arr === undefined) {
          arr = [];
          byLine.set(ln, arr);
        }
        arr.push(b);
      }
    }
    const nextPlaced: PlacedBlock[] = [];
    let y = 0;
    for (let i = 0; i < total; i += 1) {
      lineYs[i] = y;
      y += LINE_H;
      const list = byLine?.get(i);
      if (list !== undefined) {
        for (let j = 0; j < list.length; j += 1) {
          nextPlaced.push({ id: list[j].id, y: y + 1 });
          y += WIDGET_SLOT;
        }
      }
    }
    placedBlocks = nextPlaced;
    totalCodeH = Math.max(LINE_H, Math.min(MAX_BITMAP_H, y));
    codeDirty = true;
    return true;
  };

  const collectLine = (
    line: { text: string; tokens: LineToken[] } | undefined,
    i: number,
    maxX: number,
    fg: string,
    toks: Record<string, string>,
  ): void => {
    if (!line || i >= lineYs.length) return;
    const y = lineYs[i];
    if (y >= MAX_BITMAP_H) return;
    const { tokens, text } = line;
    let col = 0;
    let lastCol = "";
    let lastBuf: number[] | undefined;
    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t];
      let s = tok.from;
      const e = tok.to;
      while (s < e) {
        while (s < e && text.charCodeAt(s) <= 32) {
          col += text.charCodeAt(s) === 9 ? 2 - (col % 2) : 1;
          s += 1;
        }
        const runStart = s;
        const colStart = col;
        while (s < e && text.charCodeAt(s) > 32) {
          col += 1;
          s += 1;
        }
        if (s <= runStart) break;
        const x = PAD_X + colStart * CHAR_W;
        if (x >= maxX) break;
        const rw = Math.min(maxX - x, Math.max(1.2, (col - colStart) * CHAR_W));
        const fill = (tok.kind !== null && toks[tok.kind]) || fg;
        if (fill !== lastCol) {
          lastCol = fill;
          lastBuf = colorBuckets.get(fill);
          if (lastBuf === undefined) {
            lastBuf = [];
            colorBuckets.set(fill, lastBuf);
          }
        }
        (lastBuf as number[]).push(x, y, rw);
      }
      if (PAD_X + col * CHAR_W >= maxX) break;
    }
  };

  const flushBuckets = (c: CanvasRenderingContext2D): void => {
    for (const [fill, buf] of colorBuckets) {
      const len = buf.length;
      if (len === 0) continue;
      c.fillStyle = fill;
      c.beginPath();
      for (let k = 0; k < len; k += 3) {
        c.rect(buf[k], buf[k + 1], buf[k + 2], BAR_H);
      }
      c.fill();
      buf.length = 0;
    }
  };

  const ensureBitmap = (
    w: number,
    dpr: number,
    fg: string,
    toks: Record<string, string>,
  ): HTMLCanvasElement | null => {
    const lines = host.getLines();
    const total = Math.min(Math.max(1, lines.length), MAX_LINES);
    const layoutChanged = syncVerticalLayout(total);
    const rebuild =
      layoutChanged ||
      codeDirty ||
      !codeCanvas ||
      !codeCtx ||
      codeW !== w ||
      codeDpr !== dpr ||
      codeLines !== total;
    if (!rebuild && dirtyLines.size === 0) return codeCanvas;
    if (codeCanvas === null) {
      codeCanvas = document.createElement("canvas");
      codeCtx = codeCanvas.getContext("2d");
    }
    const c = codeCtx;
    if (c === null) return null;
    const maxX = w - 3;
    if (rebuild) {
      const codeH = totalCodeH;
      const pw = Math.max(1, Math.round(w * dpr));
      const ph = Math.max(1, Math.round(codeH * dpr));
      if (codeCanvas.width !== pw || codeCanvas.height !== ph) {
        codeCanvas.width = pw;
        codeCanvas.height = ph;
      }
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, w, codeH);
    } else {
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    c.globalAlpha = 0.88;
    if (rebuild) {
      for (let i = 0; i < total; i += 1) {
        collectLine(lines[i], i, maxX, fg, toks);
      }
      flushBuckets(c);
      codeDirty = false;
      codeW = w;
      codeDpr = dpr;
      codeLines = total;
    } else {
      for (const ln of dirtyLines) {
        if (ln >= 0 && ln < total) {
          c.clearRect(0, lineYs[ln], w, LINE_H);
          collectLine(lines[ln], ln, maxX, fg, toks);
        }
      }
      flushBuckets(c);
    }
    dirtyLines.clear();
    return codeCanvas;
  };

  const computeLayout = (h: number): Float64Array => {
    const total = Math.min(Math.max(1, host.getLines().length), MAX_LINES);
    syncVerticalLayout(total);
    const mapH = Math.min(h, totalCodeH);
    const sh = Math.max(1, scroller.scrollHeight);
    const vh = Math.max(1, scroller.clientHeight);
    const maxScroll = Math.max(0, sh - vh);
    const frac = maxScroll > 0 ? Math.max(0, Math.min(1, host.getScrollTop() / maxScroll)) : 0;
    const srcY = totalCodeH > h ? frac * (totalCodeH - h) : 0;
    const thumbH = maxScroll <= 0 ? mapH : Math.max(24, Math.min(mapH, (vh / sh) * mapH));
    const thumbRange = Math.max(0, mapH - thumbH);
    layoutOut[0] = mapH;
    layoutOut[1] = srcY;
    layoutOut[2] = frac * thumbRange;
    layoutOut[3] = thumbH;
    layoutOut[4] = thumbRange;
    layoutOut[5] = maxScroll;
    return layoutOut;
  };

  const draw = (): void => {
    const w = canvas.clientWidth || 68;
    const h = canvas.clientHeight;
    if (w <= 0 || h <= 0 || ctx === null) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const { fg, vp, err, accent, toks } = readColors();
    const lay = computeLayout(h);
    const mapH = lay[0];
    const srcY = lay[1];
    const thumbY = lay[2];
    const thumbH = lay[3];

    // 1. Cached syntax-highlighted code lines
    const bitmap = ensureBitmap(w, dpr, fg, toks);
    if (bitmap !== null && mapH > 0) {
      ctx.drawImage(bitmap, 0, srcY * dpr, w * dpr, mapH * dpr, 0, 0, w, mapH);
    }

    // 2. Live stage / docked visualizer preview (aspect-preserved so waves/rolls stay crisp)
    const liveViz = stageVizCanvas();
    if (liveViz !== null) {
      const vizH = Math.min(Math.round(h * 0.38), Math.max(44, Math.round(w * 0.82)));
      const vizY = Math.max(0, h - vizH);
      const overlapsCode = mapH > vizY;
      ctx.save();
      ctx.fillStyle = "rgba(0,0,0,0.32)";
      ctx.fillRect(0, vizY, w, vizH);
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.45;
      ctx.fillRect(0, vizY, w, 1);
      ctx.globalAlpha = overlapsCode ? 0.55 : 0.92;
      ctx.drawImage(liveViz, 0, 0, liveViz.width, liveViz.height, 1, vizY + 2, w - 2, vizH - 3);
      ctx.restore();
    }

    // 3. Live inline under-line visualizations (`_scope`, `_fscope`, `_pianoroll`, `_spiral`, ...)
    if (placedBlocks.length > 0 && host.getBlockCanvas !== undefined) {
      const boxW = Math.max(8, w - PAD_X * 2);
      for (let i = 0; i < placedBlocks.length; i += 1) {
        const pb = placedBlocks[i];
        const by = pb.y - srcY;
        if (by + WIDGET_H < 0 || by > h) continue;
        ctx.fillStyle = "rgba(0,0,0,0.26)";
        ctx.fillRect(PAD_X, by, boxW, WIDGET_H);
        ctx.fillStyle = accent;
        ctx.globalAlpha = 0.55;
        ctx.fillRect(PAD_X - 2, by, 1.5, WIDGET_H);
        const cv = host.getBlockCanvas(pb.id);
        if (cv !== null && cv.width > 0 && cv.height > 0) {
          ctx.globalAlpha = 0.96;
          ctx.drawImage(cv, 0, 0, cv.width, cv.height, PAD_X + 1, by + 1, boxW - 2, WIDGET_H - 2);
        }
      }
      ctx.globalAlpha = 1;
    }

    // 4. Live sounding token flashes pulsing across minimap lines
    const spans = host.getHighlights?.();
    const starts = host.getLineStarts?.();
    if (spans !== undefined && spans.length > 0 && starts !== undefined && starts.length > 0) {
      const lines = host.getLines();
      const maxX = w - 2;
      for (let i = 0; i < spans.length; i += 1) {
        const sp = spans[i];
        if (sp.to <= sp.from) continue;
        const ln = findLineForOffset(starts, sp.from);
        if (ln < 0 || ln >= lineYs.length) continue;
        const hy = lineYs[ln] - srcY;
        if (hy + LINE_H < 0 || hy > h) continue;
        const row = lines[ln]?.text ?? "";
        const ls = starts[ln];
        const c0 = visualCol(row, Math.max(0, sp.from - ls));
        const c1 = visualCol(row, Math.min(row.length, sp.to - ls));
        const x = PAD_X + c0 * CHAR_W;
        const rw = Math.min(maxX - x, Math.max(3, (c1 - c0) * CHAR_W));
        const color = sp.color ?? accent;
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.34;
        ctx.fillRect(0, hy, w, LINE_H);
        ctx.globalAlpha = 0.95;
        ctx.fillRect(0, hy, 2, LINE_H);
        if (x < maxX && rw > 0) {
          ctx.fillRect(x, hy, rw, LINE_H);
        }
      }
      ctx.globalAlpha = 1;
    }

    const activeLn = host.getActiveLine();
    const curY = (lineYs[activeLn] ?? activeLn * LINE_H) - srcY;
    if (curY >= -LINE_H && curY < h) {
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.28;
      ctx.fillRect(0, curY, w, LINE_H);
      ctx.globalAlpha = 0.9;
      ctx.fillRect(0, curY, 2, LINE_H);
    }
    const errLn = host.getErrorLine();
    if (errLn >= 0) {
      const errY = (lineYs[errLn] ?? errLn * LINE_H) - srcY;
      if (errY >= -LINE_H && errY < h) {
        ctx.fillStyle = err;
        ctx.globalAlpha = 0.55;
        ctx.fillRect(0, errY, w, 3);
      }
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = vp;
    ctx.fillRect(0, thumbY, w, thumbH);
    if (dragging || hover) {
      ctx.fillStyle = fg;
      ctx.globalAlpha = dragging ? 0.14 : 0.08;
      ctx.fillRect(0, thumbY, w, thumbH);
      ctx.globalAlpha = dragging ? 0.45 : 0.24;
      ctx.fillRect(0, thumbY, w, 1);
      ctx.fillRect(0, thumbY + thumbH - 1, w, 1);
    }
    ctx.globalAlpha = 1;
  };

  const scrollTo = (clientY: number) => {
    const rect = canvas.getBoundingClientRect();
    if (rect.height <= 0) return;
    const lay = computeLayout(rect.height);
    const thumbRange = lay[4];
    const maxScroll = lay[5];
    if (maxScroll <= 0 || thumbRange <= 0) return;
    const clamped = Math.max(0, Math.min(thumbRange, clientY - rect.top - grabOffset));
    host.setScrollTop((clamped / thumbRange) * maxScroll);
    draw();
  };

  const onEnter = () => {
    hover = true;
    draw();
  };
  const onLeave = () => {
    hover = false;
    if (!dragging) draw();
  };
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const localY = e.clientY - rect.top;
    const lay = computeLayout(rect.height);
    const thumbY = lay[2];
    const thumbH = lay[3];
    if (localY >= thumbY && localY <= thumbY + thumbH) {
      grabOffset = localY - thumbY;
    } else {
      grabOffset = thumbH * 0.5;
      scrollTo(e.clientY);
    }
    dragging = true;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    draw();
  };
  const onMove = (e: PointerEvent) => {
    if (dragging) scrollTo(e.clientY);
  };
  const onEnd = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    try {
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    } catch {}
    draw();
  };
  const onWheel = (e: WheelEvent) => {
    if (scroller.scrollHeight <= scroller.clientHeight) return;
    e.preventDefault();
    host.setScrollTop(scroller.scrollTop + e.deltaY);
    draw();
  };

  canvas.addEventListener("pointerenter", onEnter);
  canvas.addEventListener("pointerleave", onLeave);
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onEnd);
  canvas.addEventListener("pointercancel", onEnd);
  canvas.addEventListener("wheel", onWheel, { passive: false });

  return {
    markAllDirty() {
      codeDirty = true;
      cachedColors = null;
      dirtyLines.clear();
      colorBuckets.clear();
    },
    markLineDirty(ln: number) {
      dirtyLines.add(ln);
    },
    draw,
    destroy() {
      canvas.removeEventListener("pointerenter", onEnter);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onEnd);
      canvas.removeEventListener("pointercancel", onEnd);
      canvas.removeEventListener("wheel", onWheel);
      if (codeCanvas !== null) {
        codeCanvas.width = 0;
        codeCanvas.height = 0;
        codeCanvas = null;
        codeCtx = null;
      }
      codeDirty = true;
      dirtyLines.clear();
      colorBuckets.clear();
    },
  };
}
