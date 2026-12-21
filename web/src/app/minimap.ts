// Lazy-loaded VS Code-style incremental canvas minimap for the shadow-DOM editor.
// Bundled into studio-tools.js (0 first-load bytes when minimap is off).

import type { LineToken } from "./tokens.ts";

export interface MinimapColors {
  fg: string;
  vp: string;
  err: string;
  accent: string;
  toks: Record<string, string>;
}

export interface MinimapHost {
  canvas?: HTMLCanvasElement;
  viewport?: HTMLElement;
  root?: ShadowRoot;
  scroller: HTMLElement;
  getLines(): readonly { text: string; tokens: LineToken[] }[];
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
const MINIMAP_CSS =
  ".ed-minimap{display:none;flex:0 0 68px;width:68px;height:100%;background:var(--minimap-bg,var(--editor-gutter-bg));border-left:1px solid var(--border);cursor:default;touch-action:none;user-select:none}" +
  ".ed-has-minimap .ed-minimap{display:block}";
let minimapSheet: CSSStyleSheet | undefined;

export function createEditorMinimap(host: MinimapHost): MinimapController {
  if (
    host.root !== undefined &&
    typeof CSSStyleSheet === "function" &&
    "adoptedStyleSheets" in host.root
  ) {
    if (minimapSheet === undefined) {
      minimapSheet = new CSSStyleSheet();
      minimapSheet.replaceSync(MINIMAP_CSS);
    }
    if (!host.root.adoptedStyleSheets.includes(minimapSheet)) {
      host.root.adoptedStyleSheets = [...host.root.adoptedStyleSheets, minimapSheet];
    }
  }
  const ownedCanvas = host.canvas === undefined;
  const canvas =
    host.canvas ??
    (() => {
      const c = document.createElement("canvas");
      c.className = "ed-minimap";
      c.setAttribute("aria-hidden", "true");
      host.viewport?.append(c);
      return c;
    })();
  const { scroller } = host;
  const ctx = canvas.getContext("2d");
  let codeCanvas: HTMLCanvasElement | null = null;
  let codeCtx: CanvasRenderingContext2D | null = null;
  let codeDirty = true;
  const dirtyLines = new Set<number>();
  let codeW = 0;
  let codeDpr = 0;
  let codeLines = 0;
  let hover = false;
  let dragging = false;
  let activePointerId: number | null = null;
  let grabOffset = 0;
  let cachedW = canvas.clientWidth;
  let cachedH = canvas.clientHeight;
  let cachedVh = scroller.clientHeight;
  let cachedSh = scroller.scrollHeight;
  let shDirty = true;
  let dragTop = 0;
  let dragThumbRange = 0;
  let dragMaxScroll = 0;
  let cachedColors: MinimapColors | null = null;
  const colorBuckets = new Map<string, number[]>();
  const layoutOut = new Float64Array(6);

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const cr = entry.contentRect;
        if (entry.target === canvas) {
          cachedW = Math.round(cr.width);
          cachedH = Math.round(cr.height);
        } else if (entry.target === scroller) {
          cachedVh = Math.round(cr.height);
          shDirty = true;
        }
      }
    });
    ro.observe(canvas);
    ro.observe(scroller);
  }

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

  const collectLine = (
    line: { text: string; tokens: LineToken[] } | undefined,
    i: number,
    maxX: number,
    fg: string,
    toks: Record<string, string>,
  ): void => {
    if (!line) return;
    const y = i * LINE_H;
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
    const codeH = total * LINE_H;
    const mapDpr = Math.min(dpr, 16384 / Math.max(1, codeH));
    const rebuild =
      codeDirty ||
      !codeCanvas ||
      !codeCtx ||
      codeW !== w ||
      codeDpr !== mapDpr ||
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
      const pw = Math.max(1, Math.round(w * mapDpr));
      const ph = Math.max(1, Math.min(16384, Math.round(codeH * mapDpr)));
      if (codeCanvas.width !== pw || codeCanvas.height !== ph) {
        codeCanvas.width = pw;
        codeCanvas.height = ph;
      }
      c.setTransform(mapDpr, 0, 0, mapDpr, 0, 0);
      c.clearRect(0, 0, w, codeH);
    } else {
      c.setTransform(mapDpr, 0, 0, mapDpr, 0, 0);
    }
    c.globalAlpha = 0.88;
    if (rebuild) {
      for (let i = 0; i < total; i += 1) {
        collectLine(lines[i], i, maxX, fg, toks);
      }
      flushBuckets(c);
      codeDirty = false;
      codeW = w;
      codeDpr = mapDpr;
      codeLines = total;
    } else {
      for (const ln of dirtyLines) {
        if (ln >= 0 && ln < total) {
          c.clearRect(0, ln * LINE_H, w, LINE_H);
          collectLine(lines[ln], ln, maxX, fg, toks);
        }
      }
      flushBuckets(c);
    }
    dirtyLines.clear();
    return codeCanvas;
  };

  const computeLayout = (h: number, useCached = false): Float64Array => {
    const totalCodeH = Math.min(Math.max(1, host.getLines().length), MAX_LINES) * LINE_H;
    const mapH = Math.min(h, totalCodeH);
    if (!useCached && (shDirty || cachedSh <= 0)) {
      cachedSh = Math.max(1, scroller.scrollHeight);
      shDirty = false;
    }
    if (!useCached && cachedVh <= 0) {
      cachedVh = Math.max(1, scroller.clientHeight);
    }
    const sh = Math.max(1, cachedSh);
    const vh = Math.max(1, cachedVh);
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
    if (!dragging && (cachedW <= 0 || cachedH <= 0)) {
      cachedW = canvas.clientWidth;
      cachedH = canvas.clientHeight;
    }
    const w = cachedW || 68;
    const h = cachedH;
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
    const lay = computeLayout(h, dragging);
    const mapH = lay[0];
    const srcY = lay[1];
    const thumbY = lay[2];
    const thumbH = lay[3];
    const bitmap = ensureBitmap(w, dpr, fg, toks);
    if (bitmap !== null && mapH > 0) {
      const sy = Math.min(bitmap.height, srcY * codeDpr);
      const sw = Math.min(bitmap.width, w * codeDpr);
      const sh = Math.min(bitmap.height - sy, mapH * codeDpr);
      if (sw > 0 && sh > 0) ctx.drawImage(bitmap, 0, sy, sw, sh, 0, 0, w, mapH);
    }

    const curY = host.getActiveLine() * LINE_H - srcY;
    if (curY >= -LINE_H && curY < h) {
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.28;
      ctx.fillRect(0, curY, w, LINE_H);
      ctx.globalAlpha = 0.9;
      ctx.fillRect(0, curY, 2, LINE_H);
    }
    const errLn = host.getErrorLine();
    if (errLn >= 0) {
      const errY = errLn * LINE_H - srcY;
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
    if (dragMaxScroll <= 0 || dragThumbRange <= 0) return;
    const clamped = Math.max(0, Math.min(dragThumbRange, clientY - dragTop - grabOffset));
    host.setScrollTop((clamped / dragThumbRange) * dragMaxScroll);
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
    if (e.button !== 0 || dragging) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    cachedW = Math.round(rect.width) || 68;
    cachedH = Math.round(rect.height);
    cachedVh = Math.max(1, scroller.clientHeight);
    cachedSh = Math.max(1, scroller.scrollHeight);
    shDirty = false;
    const localY = e.clientY - rect.top;
    const lay = computeLayout(cachedH, true);
    const thumbY = lay[2];
    const thumbH = lay[3];
    dragTop = rect.top;
    dragThumbRange = lay[4];
    dragMaxScroll = lay[5];
    dragging = true;
    activePointerId = e.pointerId;
    if (localY >= thumbY && localY <= thumbY + thumbH) {
      grabOffset = localY - thumbY;
    } else {
      grabOffset = thumbH * 0.5;
      scrollTo(e.clientY);
    }
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    draw();
  };
  const onMove = (e: PointerEvent) => {
    if (dragging && e.pointerId === activePointerId) scrollTo(e.clientY);
  };
  const onEnd = (e: PointerEvent) => {
    if (!dragging || e.pointerId !== activePointerId) return;
    dragging = false;
    activePointerId = null;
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
  canvas.addEventListener("lostpointercapture", onEnd);
  canvas.addEventListener("wheel", onWheel, { passive: false });

  return {
    markAllDirty() {
      codeDirty = true;
      shDirty = true;
      cachedColors = null;
      dirtyLines.clear();
      colorBuckets.clear();
    },
    markLineDirty(ln: number) {
      shDirty = true;
      dirtyLines.add(ln);
    },
    draw,
    destroy() {
      ro?.disconnect();
      ro = null;
      canvas.removeEventListener("pointerenter", onEnter);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onEnd);
      canvas.removeEventListener("pointercancel", onEnd);
      canvas.removeEventListener("lostpointercapture", onEnd);
      canvas.removeEventListener("wheel", onWheel);
      if (codeCanvas !== null) {
        codeCanvas.width = 0;
        codeCanvas.height = 0;
        codeCanvas = null;
        codeCtx = null;
      }
      if (ownedCanvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.remove();
      }
      codeDirty = true;
      dirtyLines.clear();
      colorBuckets.clear();
    },
  };
}
