// Authentic rustel studio Canvas 2D Master Dock meter + interactive fader,
// live mini Master Scope, and active orbit level chips.
// Matches studio's -60..+6 dB knee scale (-20 dB at 40% travel), 1.2 s peak hold
// with 24 dB/s fall, 2 s clip hold, and zero inline style mutations.

const FLOOR_DB = -60;
const KNEE_DB = -20;
const CEILING_DB = 6;
const KNEE_RATIO = 0.4;
const PEAK_HOLD_MS = 1200;
const PEAK_FALL_DB_PER_S = 24;
const CLIP_HOLD_MS = 2000;
const FALL_PER_S = 36;

export function linearToDb(amp: number): number {
  return amp > 1e-6 ? 20 * Math.log10(amp) : -120;
}

export function dbToLinear(db: number): number {
  return db <= FLOOR_DB + 0.05 ? 0 : 10 ** (db / 20);
}

/** Studio's piecewise dB travel: -60..-20 dB occupies 0..40%, -20..+6 dB occupies 40..100%. */
export function dbToTravel(db: number): number {
  if (!Number.isFinite(db) || db <= FLOOR_DB) return 0;
  if (db >= CEILING_DB) return 1;
  if (db <= KNEE_DB) {
    return ((db - FLOOR_DB) / (KNEE_DB - FLOOR_DB)) * KNEE_RATIO;
  }
  return KNEE_RATIO + ((db - KNEE_DB) / (CEILING_DB - KNEE_DB)) * (1 - KNEE_RATIO);
}

export function travelToDb(ratio: number): number {
  const t = Math.max(0, Math.min(1, ratio));
  if (t <= KNEE_RATIO) {
    return FLOOR_DB + (t / KNEE_RATIO) * (KNEE_DB - FLOOR_DB);
  }
  return KNEE_DB + ((t - KNEE_RATIO) / (1 - KNEE_RATIO)) * (CEILING_DB - KNEE_DB);
}

export function formatGainDb(gain: number): string {
  if (gain <= 1e-4) return "-inf";
  const db = 20 * Math.log10(gain);
  const clamped = Math.abs(db) < 0.05 ? 0 : db;
  return `${clamped >= 0 ? "+" : ""}${clamped.toFixed(1)}dB`.replace(/^\+0\.0dB$/, "0.0dB");
}

interface MeterPalette {
  low: string;
  mid: string;
  high: string;
  peak: string;
  track: string;
  fader: string;
  accent: string;
  rule: string;
}

function readPalette(): MeterPalette {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    low: v("--meter-low", "#70d98b"),
    mid: v("--meter-mid", "#c8e06a"),
    high: v("--meter-high", "#ffca28"),
    peak: v("--meter-peak", "#ff6b6b"),
    track: v("--meter-track", "#242833"),
    fader: v("--meter-fader", "#e2e7ef"),
    accent: v("--accent", "#55d6e8"),
    rule: v("--rule", "#303640"),
  };
}

function prepCanvas(
  cv: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  unchanged: boolean,
): boolean {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (cv.width !== pw || cv.height !== ph) {
    cv.width = pw;
    cv.height = ph;
  } else if (unchanged) {
    return false;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return true;
}

export class MasterDockMeter {
  private readonly canvas: HTMLCanvasElement;
  private readonly scopeCanvas: HTMLCanvasElement;
  private readonly meterCtx: CanvasRenderingContext2D | null;
  private readonly scopeCtx: CanvasRenderingContext2D | null;
  private meterW = 184;
  private meterH = 14;
  private scopeW = 84;
  private scopeH = 28;
  private readonly dbEl: HTMLElement;
  private readonly pkEl: HTMLElement;
  private readonly lufsEl: HTMLElement;
  private readonly onGain: (gain: number) => void;

  private palette: MeterPalette;
  private gain = 1.0;
  private muted = false;
  private savedGain = 1.0;

  private dispL = FLOOR_DB;
  private dispR = FLOOR_DB;
  private holdDb = FLOOR_DB;
  private holdEnd = 0;
  private clipEnd = 0;
  /** From the start of a score to the first silent reading after its stop. */
  private ofScore = false;
  private lastDraw = 0;
  private rested = false;
  private lastM0 = -1;
  private lastM1 = -1;
  private lastPk = "";
  private lastClip = false;
  private lastLufs = "";
  private lastRead = 0;
  private readonly zb = [0, 0, 0, 0];
  private readonly zc = ["", "", "", ""];

  constructor(
    canvas: HTMLCanvasElement,
    scopeCanvas: HTMLCanvasElement,
    dbEl: HTMLElement,
    pkEl: HTMLElement,
    lufsEl: HTMLElement,
    initialGain: number,
    onGain: (gain: number) => void,
  ) {
    this.canvas = canvas;
    this.scopeCanvas = scopeCanvas;
    this.meterCtx = canvas.getContext("2d");
    this.scopeCtx = scopeCanvas.getContext("2d");
    this.meterW = canvas.clientWidth || 184;
    this.meterH = canvas.clientHeight || 14;
    this.scopeW = scopeCanvas.clientWidth;
    this.scopeH = scopeCanvas.clientHeight;
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const w = Math.round(entry.contentRect.width);
          const h = Math.round(entry.contentRect.height);
          if (entry.target === canvas) {
            if (w <= 0 || h <= 0) continue;
            this.meterW = w;
            this.meterH = h;
            this.lastM0 = -1;
          } else if (entry.target === scopeCanvas) {
            this.scopeW = w;
            this.scopeH = h;
            this.rested = false;
          }
        }
      });
      ro.observe(canvas);
      ro.observe(scopeCanvas);
    }
    this.dbEl = dbEl;
    this.pkEl = pkEl;
    this.lufsEl = lufsEl;
    this.onGain = onGain;
    this.palette = readPalette();
    this.gain = Math.max(0, Math.min(2.0, Number.isFinite(initialGain) ? initialGain : 1.0));
    this.savedGain = this.gain > 1e-4 ? this.gain : 1.0;
    this.dbEl.textContent = formatGainDb(this.gain);

    this.bind();
    this.drawMeter(performance.now());
    this.drawScope(undefined);
  }

  refreshTheme(): void {
    this.palette = readPalette();
    this.lastM0 = -1;
    this.rested = false;
    this.drawMeter(performance.now());
    this.drawScope(undefined);
  }

  getGain(): number {
    return this.muted ? 0 : this.gain;
  }

  getSavedGain(): number {
    return this.muted ? this.savedGain : this.gain;
  }

  isMuted(): boolean {
    return this.muted;
  }

  private syncGain(): void {
    this.dbEl.textContent = this.muted ? "MUTE" : formatGainDb(this.gain);
    this.drawMeter(performance.now());
  }

  setGain(gain: number, notify = false): void {
    if (!Number.isFinite(gain)) return;
    const clamped = Math.max(0, Math.min(2.0, gain));
    if (clamped > 0) {
      this.muted = false;
      this.savedGain = clamped;
    } else if (!this.muted && this.gain > 1e-4) {
      this.savedGain = this.gain;
    }
    this.gain = clamped;
    this.syncGain();
    if (notify) this.onGain(this.getGain());
  }

  nudgeDb(deltaDb: number): void {
    const curDb = this.muted ? FLOOR_DB : Math.max(FLOOR_DB, linearToDb(this.gain));
    const nextDb = Math.max(FLOOR_DB, Math.min(CEILING_DB, Math.round(curDb + deltaDb)));
    this.setGain(dbToLinear(nextDb), true);
  }

  toggleMute(): void {
    if (this.muted) {
      this.muted = false;
      this.gain = this.savedGain > 1e-4 ? this.savedGain : 1.0;
    } else {
      if (this.gain > 1e-4) this.savedGain = this.gain;
      this.muted = true;
    }
    this.syncGain();
    this.onGain(this.getGain());
  }

  update(
    peak: number,
    peakL: number | undefined,
    peakR: number | undefined,
    lufs: number | undefined,
    audioTap: Float32Array | undefined,
    playing: boolean,
    syncText?: boolean,
  ): void {
    const now = performance.now();
    const dt = this.lastDraw > 0 ? Math.min(0.1, (now - this.lastDraw) / 1000) : 0.016;
    this.lastDraw = now;

    let dbL = linearToDb(peakL ?? peak);
    let dbR = linearToDb(peakR ?? peak);
    if (playing) {
      this.ofScore = true;
    } else if (this.ofScore) {
      // A stop clears the levels. The first readings after it can be older than the stop.
      this.ofScore = Math.max(dbL, dbR) > FLOOR_DB;
      dbL = dbR = this.dispL = this.dispR = this.holdDb = FLOOR_DB;
      this.clipEnd = 0;
    }
    const maxDb = Math.max(dbL, dbR);

    this.dispL = dbL >= this.dispL ? dbL : Math.max(FLOOR_DB, this.dispL - FALL_PER_S * dt);
    this.dispR = dbR >= this.dispR ? dbR : Math.max(FLOOR_DB, this.dispR - FALL_PER_S * dt);

    if (maxDb >= this.holdDb) {
      this.holdDb = maxDb;
      this.holdEnd = now + PEAK_HOLD_MS;
    } else if (now > this.holdEnd) {
      this.holdDb = Math.max(FLOOR_DB, this.holdDb - PEAK_FALL_DB_PER_S * dt);
    }

    if (maxDb >= -0.05) {
      this.clipEnd = now + CLIP_HOLD_MS;
    }

    this.drawMeter(now);

    if (this.scopeW > 0 && this.scopeH > 0) {
      this.drawScope(playing ? audioTap : undefined);
    }

    const isClip = now <= this.clipEnd;
    if (isClip !== this.lastClip) {
      this.lastClip = isClip;
      this.pkEl.classList.toggle("is-clip", isClip);
    }
    if (!playing || (syncText ?? now - this.lastRead >= 160)) {
      this.lastRead = now;
      const pkText = this.holdDb > FLOOR_DB + 0.5 ? `pk ${this.holdDb.toFixed(1)}` : "pk --";
      if (pkText !== this.lastPk) {
        this.lastPk = pkText;
        this.pkEl.textContent = pkText;
      }
      const lufsText =
        lufs !== undefined && lufs > -90 && Number.isFinite(lufs)
          ? `LUFS ${lufs.toFixed(1)}`
          : "LUFS --";
      if (lufsText !== this.lastLufs) {
        this.lastLufs = lufsText;
        this.lufsEl.textContent = lufsText;
      }
    }
  }

  private bind(): void {
    const cv = this.canvas;
    let left = 0;
    let width = 0;
    let ptrId: number | null = null;
    const apply = (x: number) => {
      if (width > 0) this.setGain(dbToLinear(travelToDb((x - left) / width)), true);
    };
    const end = (e: PointerEvent) => {
      if (e.pointerId !== ptrId) return;
      ptrId = null;
      try {
        cv.releasePointerCapture?.(e.pointerId);
      } catch {}
    };

    cv.addEventListener("pointerdown", (e) => {
      if ((e.button ?? 0) !== 0 || ptrId !== null) return;
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      left = r.left;
      width = r.width;
      ptrId = e.pointerId;
      try {
        cv.setPointerCapture(e.pointerId);
      } catch {}
      apply(e.clientX);
    });
    cv.addEventListener("pointermove", (e) => {
      if (e.pointerId === ptrId) apply(e.clientX);
    });
    cv.addEventListener("pointerup", end);
    cv.addEventListener("pointercancel", end);
    cv.addEventListener("lostpointercapture", end);
    this.canvas.addEventListener("dblclick", () => {
      this.setGain(1.0, true);
    });
    this.canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.nudgeDb(e.deltaY < 0 ? 1 : -1);
      },
      { passive: false },
    );
  }

  private drawMeter(now: number): void {
    const w = this.meterW;
    const h = this.meterH;
    const ctx = this.meterCtx;
    if (ctx === null) return;
    const endL = Math.round(w * dbToTravel(this.dispL));
    const endR = Math.round(w * dbToTravel(this.dispR));
    const hx =
      this.holdDb > FLOOR_DB + 0.5
        ? Math.min(w - 2, Math.max(0, Math.round(w * dbToTravel(this.holdDb))))
        : -1;
    const hc = this.holdDb >= -0.05 ? 2 : this.holdDb >= -6 ? 1 : 0;
    const clip = now <= this.clipEnd ? 1 : 0;
    const faderDb = this.muted ? FLOOR_DB : linearToDb(this.gain);
    const fx = Math.min(w - 3, Math.max(0, Math.round(w * dbToTravel(faderDb)) - 1));
    const k0 = (endL << 20) | (endR << 10) | (hx + 1);
    const k1 = (fx << 4) | (hc << 2) | (clip << 1) | (this.muted ? 1 : 0);
    if (!prepCanvas(this.canvas, ctx, w, h, k0 === this.lastM0 && k1 === this.lastM1)) return;
    this.lastM0 = k0;
    this.lastM1 = k1;

    const p = this.palette;
    const xMid = Math.round(w * dbToTravel(-12));
    const xHigh = Math.round(w * dbToTravel(-6));
    const xZero = Math.round(w * dbToTravel(0));

    // Dim tinted studio zone background (matches real rustel studio footer bar!)
    ctx.fillStyle = p.track;
    ctx.fillRect(0, 0, w, h);
    ctx.globalAlpha = 0.22;
    ctx.fillStyle = p.low;
    ctx.fillRect(0, 0, xMid, h);
    ctx.fillStyle = p.mid;
    ctx.fillRect(xMid, 0, xHigh - xMid, h);
    ctx.fillStyle = p.high;
    ctx.fillRect(xHigh, 0, xZero - xHigh, h);
    ctx.fillStyle = p.peak;
    ctx.fillRect(xZero, 0, w - xZero, h);
    ctx.globalAlpha = 1;

    // Stereo L (top) and R (bottom) active level bars batched per zone color (zero closures)
    const half = Math.max(1, Math.floor((h - 1) / 2));
    if (endL > 0 || endR > 0) {
      const yR = half + 1;
      const hR = h - yR;
      const bounds = this.zb;
      bounds[0] = xMid;
      bounds[1] = xHigh;
      bounds[2] = xZero;
      bounds[3] = w;
      const cols = this.zc;
      cols[0] = p.low;
      cols[1] = p.mid;
      cols[2] = p.high;
      cols[3] = p.peak;
      let x0 = 0;
      for (let z = 0; z < 4; z += 1) {
        const x1 = bounds[z];
        const toL = endL < x1 ? endL : x1;
        const toR = endR < x1 ? endR : x1;
        if (toL > x0 || toR > x0) {
          ctx.fillStyle = cols[z];
          if (toL > x0) ctx.fillRect(x0, 0, toL - x0, half);
          if (toR > x0) ctx.fillRect(x0, yR, toR - x0, hR);
        }
        if (endL <= x1 && endR <= x1) break;
        x0 = x1;
      }
    }

    // 1.2 s Peak hold tick
    if (hx >= 0) {
      ctx.fillStyle = hc === 2 ? p.peak : hc === 1 ? p.high : p.fader;
      ctx.fillRect(hx, 0, 2, h);
    }

    // Clip LED bar at right edge
    if (clip !== 0) {
      ctx.fillStyle = p.peak;
      ctx.fillRect(w - 3, 0, 3, h);
    }

    // Crisp vertical fader thumb notch at current master gain dB (like studio's white tick!)
    ctx.fillStyle = this.muted ? p.peak : p.fader;
    ctx.fillRect(fx, 0, 3, h);
  }

  private drawScope(audioTap: Float32Array | undefined): void {
    const w = this.scopeW;
    const h = this.scopeH;
    const ctx = this.scopeCtx;
    if (ctx === null || w <= 0 || h <= 0) return;
    let start = 0;
    let span = 0;
    let peak = 0;
    if (audioTap !== undefined && audioTap.length >= 4) {
      // Trigger on first rising zero crossing for rock-steady scope trace
      const half = audioTap.length >> 1;
      for (let i = 1; i < half; i += 1) {
        if (audioTap[i - 1] <= 0 && audioTap[i] > 0) {
          start = i;
          break;
        }
      }
      span = Math.min(512, audioTap.length - start);
      for (let i = 0; i < span; i += 1) {
        const a = Math.abs(audioTap[start + i]);
        if (a > peak) peak = a;
      }
    }
    const quiet = peak <= 1e-4;
    if (!prepCanvas(this.scopeCanvas, ctx, w, h, quiet && this.rested)) return;
    this.rested = quiet;
    ctx.clearRect(0, 0, w, h);

    const p = this.palette;
    const mid = h * 0.5;
    // Center hairline at rest (matches studio's "instrument at rest" rule)
    ctx.strokeStyle = p.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(w, mid);
    ctx.stroke();

    if (quiet || audioTap === undefined) return;
    const gain = peak > 0.002 ? Math.min(10.0, 0.78 / peak) : 1.0;
    const step = Math.max(1, (span / Math.max(32, w * 2)) | 0);
    const scaleX = w / (span - 1);
    const scaleY = h * 0.44;
    ctx.strokeStyle = p.accent;
    ctx.lineWidth = 1.4;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    for (let i = 0; i < span; i += step) {
      const y = mid - audioTap[start + i] * gain * scaleY;
      if (i === 0) ctx.moveTo(0, y);
      else ctx.lineTo(i * scaleX, y);
    }
    ctx.stroke();
  }
}

const orbitIdxScratch = new Int32Array(8);
const orbitPeakScratch = new Float32Array(8);
let orbitSeenMask = 0;

function makeOrbitChip(): HTMLSpanElement {
  const chip = document.createElement("span");
  chip.className = "orbit-chip";
  const idx = document.createElement("span");
  idx.className = "orbit-idx";
  const segs = document.createElement("span");
  segs.className = "orbit-segs";
  for (let i = 0; i < 4; i += 1) {
    const seg = document.createElement("i");
    seg.className = "orbit-seg";
    segs.append(seg);
  }
  chip.append(idx, segs);
  return chip;
}

/** Renders active studio-style segmented LED orbit chips without per-frame allocations or Unicode glyphs. */
export function renderOrbitChips(
  container: HTMLElement,
  peaks: readonly number[] | undefined,
  playing?: boolean,
): void {
  if (peaks === undefined) return;
  let count = 0;
  if (playing === false) {
    orbitSeenMask = 0;
  } else {
    for (let i = 0; i < peaks.length; i += 1) {
      const pk = peaks[i];
      const bit = 1 << i;
      if (pk > 0.002 && playing) orbitSeenMask |= bit;
      if (count < 8 && (pk > 0.002 || (playing && (orbitSeenMask & bit) !== 0))) {
        orbitIdxScratch[count] = i;
        orbitPeakScratch[count] = pk;
        count += 1;
      }
    }
  }
  if (count === 0) {
    if (container.dataset.empty !== "1") {
      container.dataset.empty = "1";
      container.replaceChildren();
    }
    return;
  }
  if (container.dataset.empty !== "0") container.dataset.empty = "0";
  while (container.children.length > count) container.lastElementChild?.remove();
  while (container.children.length < count) container.append(makeOrbitChip());
  for (let idx = 0; idx < count; idx += 1) {
    const peak = orbitPeakScratch[idx];
    const db = linearToDb(peak);
    const lit = peak <= 0.002 ? 0 : db >= -3 ? 4 : db >= -12 ? 3 : db >= -24 ? 2 : 1;
    const el = container.children[idx] as HTMLElement;
    const idxEl = el.firstElementChild as HTMLElement;
    const segsEl = idxEl.nextElementSibling as HTMLElement;
    const label = String(orbitIdxScratch[idx]);
    if (idxEl.textContent !== label) idxEl.textContent = label;
    const key = String(lit);
    if (el.dataset.lit !== key) {
      el.dataset.lit = key;
      for (let s = 0; s < 4; s += 1) {
        (segsEl.children[s] as HTMLElement).className =
          s >= lit
            ? "orbit-seg"
            : s === 3
              ? "orbit-seg is-peak"
              : s === 2
                ? "orbit-seg is-high"
                : "orbit-seg is-on";
      }
    }
  }
}
