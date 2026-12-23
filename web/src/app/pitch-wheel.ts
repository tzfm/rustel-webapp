// One octave on a clock face. The root is at twelve o'clock, and pitch rises clockwise.

import type { TraceEvent } from "../protocol.ts";
import { PITCH_NAMES } from "./note-names.ts";

const TAU = Math.PI * 2;
/** The least time that a note stays lit, so that a short hit can be seen. */
const MIN_LIT_FRAMES = 2400;

export function isSounding(ev: TraceEvent, now: number): boolean {
  return now >= ev.f && now < ev.f + Math.max(ev.d, MIN_LIT_FRAMES);
}

/** How the octave is divided. */
interface Tuning {
  /** The steps of an octave. */
  edo: number;
  /** The pitch at twelve o'clock, as a MIDI note number. */
  root: number;
  /** The steps of the scale. Without them, each step belongs to it. */
  degrees?: readonly number[];
}

interface WheelNote {
  pitch: number;
  color: string;
}

export interface WheelLook {
  /** A large wheel names its steps. */
  isLarge: boolean;
  /** `flake` joins each note with the center, and `polygon` joins the notes. */
  mode: string;
  hasRing: boolean;
  hasDiscs: boolean;
  /** The colors of the polygon. Without them, an edge has the color of its note. */
  shape?: { edge: string; fill: string };
  theme: { rule: string; muted: string; fg: string };
}

/** The notes that sound at `now`, and the tuning that `edoScale` gave them. While no such note
 * sounds, the latest one gives the tuning. `colorOf` gives no color for a note of another picture. */
export function readWheel(
  events: readonly TraceEvent[],
  head: number,
  now: number,
  colorOf: (ev: TraceEvent, index: number) => string | undefined,
): { notes: WheelNote[]; tuning?: Tuning } {
  const notes: WheelNote[] = [];
  let latest: TraceEvent["t"];
  let sounding: TraceEvent["t"];
  for (let i = head; i < events.length; i += 1) {
    const ev = events[i];
    const color = ev.n === undefined ? undefined : colorOf(ev, i);
    if (ev.n === undefined || color === undefined) continue;
    latest = ev.t ?? latest;
    if (!isSounding(ev, now)) continue;
    sounding = ev.t ?? sounding;
    notes.push({ pitch: ev.n, color });
  }
  const written = sounding ?? latest;
  if (written === undefined) return { notes };
  const [edo, root, ...degrees] = written;
  return { notes, tuning: { edo, root, degrees } };
}

export function drawPitchWheel(
  ctx: CanvasRenderingContext2D,
  [x, y, w, h]: readonly [x: number, y: number, w: number, h: number],
  { edo, root, degrees }: Tuning,
  notes: readonly WheelNote[],
  { isLarge, mode, hasRing, hasDiscs, shape, theme }: WheelLook,
): void {
  const cx = x + w * 0.5;
  const cy = y + h * 0.5;
  const r = Math.min(w, h) * 0.38;
  const across = (turn: number, radius = r): number => cx + Math.sin(TAU * turn) * radius;
  const down = (turn: number, radius = r): number => cy - Math.cos(TAU * turn) * radius;
  const dot = (turn: number, size: number): void => {
    ctx.moveTo(across(turn) + size, down(turn));
    ctx.arc(across(turn), down(turn), size, 0, TAU);
  };
  const sounding = notes
    .map(({ pitch, color }) => {
      const octaves = (pitch - root) / 12;
      return { turn: octaves - Math.floor(octaves), color };
    })
    .sort((a, b) => a.turn - b.turn);

  if (hasRing) {
    ctx.strokeStyle = theme.rule;
    ctx.lineWidth = isLarge ? 1.5 : 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, TAU);
    ctx.stroke();
  }

  const isInScale = (step: number): boolean => degrees?.includes(step) ?? true;
  const hasNoteNames = edo === 12 && Number.isInteger(root);
  const nameOf = (step: number): string => {
    if (hasNoteNames) return PITCH_NAMES[(((root + step) % 12) + 12) % 12];
    return degrees && isInScale(step) ? String(step) : "";
  };
  ctx.fillStyle = theme.muted;
  for (const [isScale, alpha] of [
    [true, 0.45],
    [false, 0.15],
  ] as const) {
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    for (let step = 0; step < edo; step += 1) {
      if (isInScale(step) === isScale) dot(step / edo, isLarge ? 4 : 1.5);
    }
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  if (isLarge) {
    const lit = new Set(sounding.map(({ turn }) => Math.round(turn * edo) % edo));
    ctx.font = "12px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let step = 0; step < edo; step += 1) {
      ctx.fillStyle = lit.has(step) ? theme.fg : theme.muted;
      ctx.globalAlpha = isInScale(step) ? 1 : 0.5;
      ctx.fillText(nameOf(step), across(step / edo, r + 18), down(step / edo, r + 18));
    }
    ctx.globalAlpha = 1;
  }

  const joinsNotes = mode === "polygon" && sounding.length > 1;
  if (joinsNotes && shape) {
    ctx.fillStyle = shape.fill;
    ctx.beginPath();
    for (const { turn } of sounding) ctx.lineTo(across(turn), down(turn));
    ctx.fill();
  }
  ctx.lineWidth = isLarge ? 3 : 1.5;
  sounding.forEach(({ turn, color }, i) => {
    if (joinsNotes || mode === "flake") {
      const next = sounding[(i + 1) % sounding.length].turn;
      ctx.strokeStyle = (joinsNotes && shape?.edge) || color;
      ctx.globalAlpha = 0.6;
      ctx.beginPath();
      ctx.moveTo(across(turn), down(turn));
      if (joinsNotes) ctx.lineTo(across(next), down(next));
      else ctx.lineTo(cx, cy);
      ctx.stroke();
    }
    if (hasDiscs) {
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.95;
      ctx.beginPath();
      dot(turn, isLarge ? 7 : 3);
      ctx.fill();
    }
  });
  ctx.globalAlpha = 1;

  if (edo > 0 && edo !== 12) {
    ctx.font = `${isLarge ? 12 : 10}px ui-monospace, monospace`;
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    ctx.fillStyle = theme.muted;
    ctx.fillText(`${edo} edo`, x + w - 8, y + h - (isLarge ? 8 : 2));
  }
}
