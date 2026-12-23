// CSP-safe lazy WebGL2 Hydra audio-reactive shader synthesizer (0 first-load bytes).
// Zero eval / zero new Function: parses Hydra-style method chains (`osc().kaleid().color().out()`)
// into typed shader uniforms driven at 60 FPS by live 4-band audio FFT + peak + cycle.
// Gracefully falls back to Canvas 2D rendering if WebGL2 is unavailable.

import { HYDRA_CLOCK } from "../hydra-clock.ts";
import { type HydraFrame, MAX_ARGUMENT_LENGTH, readHydraArgument } from "./hydra-value.ts";

export type HydraPresetId = "kaleid" | "plasma" | "voronoi" | "tunnel" | "waves" | "score";

export interface HydraUniformState {
  oscFreq: number;
  oscSync: number;
  oscOffset: number;
  kaleid: number;
  /** The angle, and how fast it turns. */
  rotate: number;
  spin: number;
  scale: number;
  colorR: number;
  colorG: number;
  colorB: number;
  noiseScale: number;
  voronoiScale: number;
  modulate: number;
  pixelate: number;
  invert: number;
  contrast: number;
  saturate: number;
}

const PRESET_MAP: Record<HydraPresetId, number> = {
  kaleid: 0,
  plasma: 1,
  voronoi: 2,
  tunnel: 3,
  waves: 4,
  score: 5,
};

export const HYDRA_PRESETS: readonly [HydraPresetId, string][] = [
  ["kaleid", "kaleid"],
  ["plasma", "plasma"],
  ["voronoi", "voronoi"],
  ["tunnel", "tunnel"],
  ["waves", "waves"],
  ["score", "score"],
];

function defaultUniforms(): HydraUniformState {
  return {
    oscFreq: 14,
    oscSync: 0.12,
    oscOffset: 0.8,
    kaleid: 0,
    rotate: 0,
    spin: 0.08,
    scale: 1.0,
    colorR: 0.45,
    colorG: 0.92,
    colorB: 1.05,
    noiseScale: 3.5,
    voronoiScale: 6.0,
    modulate: 0.28,
    pixelate: 0,
    invert: 0,
    contrast: 1.12,
    saturate: 1.15,
  };
}

const STRIP_SCAN_RE = /\/\/|\/\*|["'`]/g;

/**
 * Blanks JS comments and quoted strings in linear O(n) time, using SIMD token jumps without
 * backtracking. The rest of the text keeps its place.
 */
function maskCommentsAndStrings(src: string): string {
  const len = src.length;
  STRIP_SCAN_RE.lastIndex = 0;
  let m = STRIP_SCAN_RE.exec(src);
  if (m === null) return src;
  const chunks: string[] = [];
  let segStart = 0;
  while (m !== null) {
    const at = m.index;
    const ch = src.charCodeAt(at);
    if (at > segStart) chunks.push(src.slice(segStart, at));
    let end: number;
    if (ch === 47) {
      if (src.charCodeAt(at + 1) === 47) {
        const nl = src.indexOf("\n", at + 2);
        end = nl < 0 ? len : nl;
      } else {
        const close = src.indexOf("*/", at + 2);
        end = close < 0 ? len : close + 2;
      }
    } else {
      const q = m[0];
      let p = at + 1;
      end = len;
      while (p < len) {
        const nextQ = src.indexOf(q, p);
        if (nextQ < 0) break;
        let bs = nextQ - 1;
        while (bs >= at + 1 && src.charCodeAt(bs) === 92) bs -= 1;
        if (((nextQ - 1 - bs) & 1) === 1) {
          p = nextQ + 1;
          continue;
        }
        end = nextQ + 1;
        break;
      }
    }
    chunks.push(" ".repeat(end - at));
    segStart = end;
    STRIP_SCAN_RE.lastIndex = end;
    m = STRIP_SCAN_RE.exec(src);
  }
  if (segStart < len) chunks.push(src.slice(segStart));
  return chunks.join("");
}

/** The steps that no pattern has. */
const HYDRA_STEPS = new Set(
  (
    "out kaleid pixelate contrast saturate " +
    "modulate modulateKaleid modulateRotate modulateScale"
  ).split(" "),
);

/**
 * Blanks all code but the chains of Hydra: a lane has a `scale`, a `color` and
 * an `invert` of its own. A chain of Hydra starts at a source or at a name
 * that stands for one, or it has a step that no pattern has.
 */
function hydraChains(code: string): string {
  const sources = new Set("osc noise voronoi shape gradient solid src prev".split(" "));
  // `pic = osc(6)`, and `pic = () => osc(6)`.
  const named = /(?<![\w$])([\w$]+)\s*=\s*(?:(?:\([^()]*\)|[\w$]+)\s*=>\s*)?([\w$]+)/g;
  for (const [, name, first] of code.matchAll(named)) if (sources.has(first)) sources.add(name);

  const open: number[] = [];
  const closed = new Map<number, number>();
  for (const { 0: sign, index } of code.matchAll(/[()]/g)) {
    if (sign === "(") open.push(index);
    else closed.set(open.pop() ?? -1, index + 1);
  }

  const step = /\s*(?:\(|\.\s*([\w$]+))/y;
  let chains = "";
  for (const { 0: first, index } of code.matchAll(/(?<![\w$.])[\w$]+/g)) {
    if (index < chains.length) continue;
    let isHydra = sources.has(first);
    let end = index + first.length;
    for (;;) {
      step.lastIndex = end;
      const next = step.exec(code);
      if (next === null) break;
      isHydra ||= HYDRA_STEPS.has(next[1]);
      end = step.lastIndex;
      if (next[1] === undefined) end = closed.get(end - 1) ?? code.length;
    }
    if (isHydra) chains = chains.padEnd(index) + code.slice(index, end);
  }
  return chains;
}

/** Where each argument of a call stands, from the place after its bracket. */
function argumentRanges(code: string, start: number): [from: number, to: number][] {
  const ranges: [number, number][] = [];
  const end = Math.min(code.length, start + MAX_ARGUMENT_LENGTH);
  let from = start;
  let depth = 0;
  for (let i = start; i < end; i += 1) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === "," && depth === 0) {
      ranges.push([from, i]);
      from = i + 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth < 0) {
        ranges.push([from, i]);
        break;
      }
    }
  }
  return ranges;
}

/** The most pixels that a sketch can ask for. */
const MAX_PICTURE_PIXELS = 4_194_304;

/** Which argument of which call sets each number of the shader. */
const SHADER_ARGUMENTS: readonly (readonly [
  name: keyof HydraUniformState,
  call: RegExp,
  index: number,
  low: number,
  high: number,
  /** The number for a call without this argument. */
  absent?: number,
])[] = [
  ["oscFreq", /(?:^|[^.\w$])osc\s*\(/g, 0, 1, 80],
  ["oscSync", /(?:^|[^.\w$])osc\s*\(/g, 1, -4, 4],
  ["oscOffset", /(?:^|[^.\w$])osc\s*\(/g, 2, 0, 4],
  ["kaleid", /\.kaleid\s*\(/g, 0, 0, 24],
  ["rotate", /\.rotate\s*\(/g, 0, -Infinity, Infinity],
  ["spin", /\.rotate\s*\(/g, 1, -6, 6, 0],
  ["scale", /\.scale\s*\(/g, 0, 0.15, 8],
  ["colorR", /\.color\s*\(/g, 0, 0, 2.5],
  ["colorG", /\.color\s*\(/g, 1, 0, 2.5],
  ["colorB", /\.color\s*\(/g, 2, 0, 2.5],
  ["noiseScale", /(?:^|[^.\w$])noise\s*\(/g, 0, 0.5, 30],
  ["voronoiScale", /(?:^|[^.\w$])voronoi\s*\(/g, 0, 1, 30],
  ["modulate", /\.modulate(?:Kaleid|Rotate|Scale)?\s*\(/g, 1, 0, 2, 0.35],
  ["pixelate", /\.pixelate\s*\(/g, 0, 4, 256],
  ["invert", /\.invert\s*\(/g, 0, 0, 1, 1],
  ["contrast", /\.contrast\s*\(/g, 0, 0.2, 4],
  ["saturate", /\.saturate\s*\(/g, 0, 0, 4],
];

/** Stands for a value that the page cannot compute, such as `slider(4, 1, 9)`. */
function firstNumber(text: string): number | undefined {
  const match = /(?:^|[^\w$.])(-?(?:\d+\.?\d*|\.\d+))/.exec(text);
  return match === null ? undefined : Number(match[1]);
}

/** What the clock names of a sketch stand for. */
interface HydraClock {
  speed: number;
  bpm: number;
  /** Without it, each frame of the page draws a picture. */
  fps?: number;
  /** Without it, the clock runs on across updates. */
  time?: number;
}

/** The clock of a preset, and of a sketch that sets nothing. */
const REAL_TIME: Readonly<HydraClock> = { speed: 1, bpm: 30 };

/** The size of the picture for `setResolution(width, height)`, as native rustel limits it. */
function pictureSize(width: number, height: number): [width: number, height: number] | undefined {
  if (!(width > 0 && height > 0)) return undefined;
  const edge = (pixels: number) => Math.max(64, Math.min(4096, pixels));
  const [w, h] = [edge(Math.round(width)), edge(Math.round(height))];
  const scale = Math.sqrt(Math.min(1, MAX_PICTURE_PIXELS / (w * h)));
  return [edge(Math.floor(w * scale)), edge(Math.floor(h * scale))];
}

/** A statement such as `speed = 0.5`. */
const CLOCK_RE = /(?:^|;)[ \t]*(speed|bpm|fps|time)[ \t]*=(?![=>])([^;\n]*)/gm;

/** What the text of a score asks Hydra to draw. */
export interface HydraSketch {
  /** The score calls Hydra, also when it draws nothing. */
  isSketch: boolean;
  /** The score draws a picture. */
  hasHydra: boolean;
  /** A camera is in the picture. */
  usesCam: boolean;
  /** The picture has more in it than a camera. */
  hasGenerator: boolean;
  state: HydraUniformState;
  clock: HydraClock;
  /** The pixels of the picture. Without it, the box on the page gives them. */
  size?: [width: number, height: number];
  /** Each one sets an argument that moves to its value in a frame. */
  moves: ((frame: HydraFrame) => void)[];
}

/** Parses Strudel/Hydra source chains safely without eval into uniform parameters. */
export function parseHydraFromScore(source: string): HydraSketch {
  const state = defaultUniforms();
  const sketch: HydraSketch = {
    isSketch: false,
    hasHydra: false,
    usesCam: false,
    hasGenerator: false,
    state,
    clock: { ...REAL_TIME },
    moves: [],
  };
  if (!source.includes(".out") && !source.includes("initCam") && !source.includes("initHydra")) {
    return sketch;
  }
  const code = maskCommentsAndStrings(source);
  const draws = /\.out\s*\(/.test(code);
  sketch.isSketch = draws || /\binit(?:Cam|Hydra)\s*\(/.test(code);
  if (!draws) return sketch;

  // Only `initCam` fills a source here. Another source stays empty, and so
  // does an output that nothing draws to.
  const cams = new Set<string>();
  for (const m of code.matchAll(/(?:\b(s[0-3])\s*\.\s*)?\binitCam\s*\(/g)) cams.add(m[1] ?? "s0");
  for (const m of code.matchAll(/\bsrc\s*\(\s*(s[0-3])\s*\)/g)) {
    if (cams.has(m[1])) sketch.usesCam = true;
  }
  sketch.hasGenerator = /(?:^|[^.\w$])(?:osc|noise|voronoi|shape|gradient|solid)\s*\(/.test(code);
  sketch.hasHydra = sketch.hasGenerator || sketch.usesCam;
  if (!sketch.hasHydra) return sketch;

  for (const [, setting, text] of code.matchAll(CLOCK_RE)) {
    const name = setting as keyof HydraClock;
    const value = readHydraArgument(text);
    const [low, high] = HYDRA_CLOCK[name];
    if (Number.isFinite(value)) {
      sketch.clock[name] = Math.max(low, Math.min(high, value as number));
    }
  }
  for (const { 0: call, index } of code.matchAll(/(?<![\w$.])setResolution\s*\(/g)) {
    const [width, height] = argumentRanges(code, index + call.length).map(([from, to]) =>
      Number(readHydraArgument(source.slice(from, to))),
    );
    sketch.size = pictureSize(width, height) ?? sketch.size;
  }
  const chains = hydraChains(code);
  for (const [name, call, index, low, high, absent] of SHADER_ARGUMENTS) {
    const set = (value: number) => {
      if (Number.isFinite(value)) state[name] = Math.max(low, Math.min(high, value));
    };
    for (const match of chains.matchAll(call)) {
      const ranges = argumentRanges(chains, match.index + match[0].length);
      const [from, to] = ranges[index] ?? [0, 0];
      const text = source.slice(from, to).trim();
      const value =
        text === "" ? absent : (readHydraArgument(text) ?? firstNumber(chains.slice(from, to)));
      if (value === undefined) continue;
      if (typeof value === "number") set(value);
      else sketch.moves.push((frame) => set(value(frame)));
      break;
    }
  }
  return sketch;
}

const VERT_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform vec2 u_res;
uniform float u_time;
uniform vec4 u_fft;
uniform float u_peak;
uniform int u_preset;
uniform vec4 u_osc;     // freq, sync, offset, kaleid
uniform vec4 u_xform;   // rotate, scale, modulate, pixelate
uniform float u_spin;   // how fast the rotation turns
uniform vec4 u_color;   // r, g, b, invert
uniform vec4 u_extra;   // noiseScale, voronoiScale, contrast, saturate
uniform sampler2D u_cam;
uniform float u_hasCam;

vec2 hash2(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(p) * 43758.5453123);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = fract(sin(dot(i, vec2(127.1, 311.7))) * 43758.5453);
  float b = fract(sin(dot(i + vec2(1.0, 0.0), vec2(127.1, 311.7))) * 43758.5453);
  float c = fract(sin(dot(i + vec2(0.0, 1.0), vec2(127.1, 311.7))) * 43758.5453);
  float d = fract(sin(dot(i + vec2(1.0, 1.0), vec2(127.1, 311.7))) * 43758.5453);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float voronoi(vec2 x, float t) {
  vec2 n = floor(x);
  vec2 f = fract(x);
  float md = 8.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = hash2(n + g);
      o = 0.5 + 0.45 * sin(t + 6.2831 * o);
      vec2 r = g + o - f;
      float d = dot(r, r);
      md = min(md, d);
    }
  }
  return sqrt(md);
}

vec2 kaleidUv(vec2 p, float sides) {
  if (sides < 1.5) return p;
  float r = length(p);
  float a = atan(p.y, p.x);
  float seg = 6.2831853 / sides;
  a = mod(a, seg);
  a = abs(a - seg * 0.5);
  return vec2(cos(a), sin(a)) * r;
}

vec2 rot2(vec2 p, float a) {
  float c = cos(a), s = sin(a);
  return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
}

void main() {
  vec2 uv = v_uv;
  if (u_xform.w > 2.0) {
    uv = floor(uv * u_xform.w) / u_xform.w;
  }
  vec2 p = (uv - 0.5) * vec2(u_res.x / max(1.0, u_res.y), 1.0);
  float t = u_time;
  float bass = u_fft.x;
  float lowMid = u_fft.y;
  float hiMid = u_fft.z;
  float treble = u_fft.w;

  vec3 col = vec3(0.0);

  if (u_preset == 0) {
    // Audio Kaleid
    vec2 k = kaleidUv(rot2(p, t * 0.2 + bass * 0.4), 6.0);
    float n = vnoise(k * 3.5 + t * 0.4);
    float w = k.x * (12.0 + bass * 10.0) + n * (2.5 + lowMid * 3.0) - t * 2.2;
    col = 0.5 + 0.5 * cos(vec3(w, w + 1.1 + hiMid, w + 2.3 + treble * 1.4));
    col *= vec3(0.38, 0.92, 1.08) * (0.65 + u_peak * 0.65);
  } else if (u_preset == 1) {
    // Neon Plasma
    vec2 q = rot2(p, t * 0.14);
    float v = sin(q.x * 7.0 + t * 1.5) + sin(q.y * 6.0 - t * 1.2);
    v += sin((q.x + q.y) * 5.0 + t * 1.8 + bass * 2.5);
    v += sin(length(q) * (10.0 + lowMid * 8.0) - t * 2.4);
    col = 0.5 + 0.5 * sin(vec3(v * 0.9, v * 0.9 + 2.1, v * 0.9 + 4.2));
    col *= 0.72 + hiMid * 0.5;
  } else if (u_preset == 2) {
    // Voronoi Pulse
    vec2 q = rot2(p * (3.8 + bass * 1.6), t * 0.12);
    float d = voronoi(q, t * 1.1 + lowMid * 2.0);
    float edge = smoothstep(0.04, 0.22, d);
    vec3 glow = mix(vec3(0.35, 0.88, 0.96), vec3(0.84, 0.45, 0.98), d + treble * 0.4);
    col = glow * (1.15 - edge * 0.72) * (0.7 + u_peak * 0.55);
  } else if (u_preset == 3) {
    // Tunnel Warp
    float r = max(0.05, length(p));
    float a = atan(p.y, p.x);
    float z = 0.65 / r + t * (1.3 + bass * 0.9);
    float stripes = 0.5 + 0.5 * sin(z * 10.0 + sin(a * 6.0 + t));
    float spokes = 0.5 + 0.5 * cos(a * 8.0 - t * 1.4 + lowMid * 3.0);
    col = mix(vec3(0.10, 0.14, 0.24), vec3(0.34, 0.84, 0.94), stripes * spokes);
    col += vec3(0.95, 0.45, 0.75) * pow(stripes, 4.0) * (0.3 + hiMid * 0.8);
    col *= smoothstep(0.03, 0.22, r);
  } else if (u_preset == 4) {
    // Feedback Waves
    vec2 q = p;
    for (int i = 0; i < 4; i++) {
      float fi = float(i + 1);
      q.x += (0.28 / fi) * sin(fi * 3.0 * q.y + t * (0.9 + 0.2 * fi) + bass * 2.0);
      q.y += (0.28 / fi) * cos(fi * 3.0 * q.x - t * (0.8 + 0.15 * fi) + lowMid * 2.0);
    }
    col = 0.5 + 0.5 * cos(vec3(q.x * 3.2, q.y * 3.2 + 1.4, (q.x + q.y) * 2.5 + 2.8));
    col *= 0.68 + treble * 0.5 + u_peak * 0.35;
  } else {
    // Score-parsed Hydra chain
    vec2 q = rot2(p / u_xform.y, bass * 0.35 - u_xform.x - t * u_spin);
    q = kaleidUv(q, u_osc.w);
    float n = vnoise(q * u_extra.x + vec2(t * 0.35, -t * 0.25));
    float v = voronoi(q * u_extra.y, t * 0.9);
    q += (n - 0.5) * u_xform.z * (1.0 + lowMid * 1.4);
    float ph = q.x * (u_osc.x + bass * 6.0) - t * u_osc.y * 8.0 + v * u_xform.z * 2.0;
    vec3 oscCol = vec3(
      0.5 + 0.5 * sin(ph),
      0.5 + 0.5 * sin(ph + u_osc.z * 2.09),
      0.5 + 0.5 * sin(ph + u_osc.z * 4.18)
    );
    if (u_hasCam > 0.5) {
      vec2 cuv = clamp(vec2(1.0 - (q.x + 0.5), 1.0 - (q.y + 0.5)), 0.0, 1.0);
      vec3 camCol = texture(u_cam, cuv).rgb;
      col = mix(camCol, camCol * oscCol * 1.4, clamp(u_xform.z * 0.5, 0.0, 0.6));
    } else {
      col = oscCol;
    }
    col *= u_color.rgb * (0.72 + u_peak * 0.45);
    col = mix(col, 1.0 - col, u_color.a);
  }
  if (u_hasCam > 0.5 && u_preset != 5) {
    vec2 cuv = vec2(1.0 - uv.x, 1.0 - uv.y);
    col = mix(col, texture(u_cam, cuv).rgb, 0.55);
  }

  // Contrast & saturation
  col = (col - 0.5) * u_extra.z + 0.5;
  float luma = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(luma), col, u_extra.w);
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

export class HydraEngine {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private camTex: WebGLTexture | null = null;
  private camVideo: HTMLVideoElement | null = null;
  private camRaf = 0;
  private lastExtRender = 0;
  private locs: Record<string, WebGLUniformLocation | null> = {};
  private preset: HydraPresetId = "kaleid";
  private sketch: HydraSketch = parseHydraFromScore("");
  private uniformsDirty = true;
  private lastPw = 0;
  private lastPh = 0;
  private readonly fft = new Float32Array(4);
  /** The seconds of Hydra's clock, up to `clockMs`. */
  private clockTime = 0;
  private clockMs = performance.now();
  /** When a sketch with an `fps` draws again. */
  private nextDrawMs = 0;
  private cachedW = 0;
  private cachedH = 0;
  private ro: ResizeObserver | null = null;
  private contextLost = false;
  private pointerAt: { x: number; y: number } | null = null;
  private pointerWatch: AbortController | null = null;
  private readonly onPointer = (e: PointerEvent): void => {
    this.pointerAt = { x: e.clientX, y: e.clientY };
  };
  /** Where the pointer is in the picture. The first frame that asks starts to follow it. */
  private readonly pointer = (): { x: number; y: number } => {
    if (this.pointerWatch === null) {
      this.pointerWatch = new AbortController();
      const options = { capture: true, passive: true, signal: this.pointerWatch.signal };
      window.addEventListener("pointermove", this.onPointer, options);
      window.addEventListener("pointerdown", this.onPointer, options);
    }
    if (this.pointerAt === null) return { x: 0, y: 0 };
    const box = this.canvas.getBoundingClientRect();
    const [width, height] = this.sketch.size ?? [box.width, box.height];
    return {
      x: Math.max(0, Math.min(width, ((this.pointerAt.x - box.left) * width) / box.width)),
      y: Math.max(0, Math.min(height, ((this.pointerAt.y - box.top) * height) / box.height)),
    };
  };
  private readonly onContextLost = (e: Event): void => {
    e.preventDefault();
    this.contextLost = true;
    this.gl = null;
    this.program = null;
    this.vao = null;
    this.vbo = null;
    this.camTex = null;
  };
  private readonly onContextRestored = (): void => {
    this.contextLost = false;
    this.initContext();
  };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.cachedW = canvas.clientWidth;
    this.cachedH = canvas.clientHeight;
    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver((entries) => {
        const cr = entries[0]?.contentRect;
        if (cr) {
          const wasZero = this.cachedW <= 0 || this.cachedH <= 0;
          this.cachedW = Math.round(cr.width);
          this.cachedH = Math.round(cr.height);
          if (wasZero && this.cachedW > 0 && this.cachedH > 0) this.renderFrame();
        }
      });
      this.ro.observe(canvas);
    }
    canvas.addEventListener("webglcontextlost", this.onContextLost);
    canvas.addEventListener("webglcontextrestored", this.onContextRestored);
    this.initContext();
  }

  private initContext(): void {
    try {
      const gl = this.canvas.getContext("webgl2", {
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: "low-power",
      });
      if (gl) {
        const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
        if (vs && fs) {
          const prog = gl.createProgram();
          if (prog) {
            gl.attachShader(prog, vs);
            gl.attachShader(prog, fs);
            gl.linkProgram(prog);
            if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
              gl.deleteShader(vs);
              gl.deleteShader(fs);
              const vao = gl.createVertexArray();
              const buf = gl.createBuffer();
              gl.bindVertexArray(vao);
              gl.bindBuffer(gl.ARRAY_BUFFER, buf);
              gl.bufferData(
                gl.ARRAY_BUFFER,
                new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
                gl.STATIC_DRAW,
              );
              const aPos = gl.getAttribLocation(prog, "a_pos");
              gl.enableVertexAttribArray(aPos);
              gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
              gl.useProgram(prog);
              this.gl = gl;
              this.program = prog;
              this.vao = vao;
              this.vbo = buf;
              this.uniformsDirty = true;
              this.lastPw = 0;
              this.lastPh = 0;
              for (const name of [
                "u_res",
                "u_time",
                "u_fft",
                "u_peak",
                "u_preset",
                "u_osc",
                "u_xform",
                "u_spin",
                "u_color",
                "u_extra",
                "u_cam",
                "u_hasCam",
              ]) {
                this.locs[name] = gl.getUniformLocation(prog, name);
              }
              const tex = gl.createTexture();
              gl.activeTexture(gl.TEXTURE0);
              gl.bindTexture(gl.TEXTURE_2D, tex);
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
              gl.texImage2D(
                gl.TEXTURE_2D,
                0,
                gl.RGBA,
                1,
                1,
                0,
                gl.RGBA,
                gl.UNSIGNED_BYTE,
                new Uint8Array([0, 0, 0, 255]),
              );
              gl.uniform1i(this.locs.u_cam, 0);
              gl.uniform1f(this.locs.u_hasCam, 0);
              this.camTex = tex;
              return;
            }
            gl.deleteProgram(prog);
          }
          gl.deleteShader(vs);
          gl.deleteShader(fs);
        }
      }
    } catch {
      // Fall back to Canvas 2D renderer.
    }
    this.ctx2d = this.canvas.getContext("2d");
  }

  setWebcamVideo(video: HTMLVideoElement | null): void {
    this.camVideo = video;
    if (video === null) {
      if (this.camRaf !== 0 && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.camRaf);
      }
      this.camRaf = 0;
      return;
    }
    if (this.camRaf === 0 && typeof requestAnimationFrame === "function") {
      const tick = () => {
        this.camRaf = 0;
        if (this.camVideo === null) return;
        if (!document.hidden && performance.now() - this.lastExtRender > 80) {
          this.renderFrame();
        }
        this.camRaf = requestAnimationFrame(tick);
      };
      this.camRaf = requestAnimationFrame(tick);
    }
  }

  getPreset(): HydraPresetId {
    return this.preset;
  }

  setPreset(preset: HydraPresetId): void {
    this.preset = preset;
    this.uniformsDirty = true;
  }

  /** Follows the sketch of a score. Returns whether the score draws a picture. */
  syncScore(source: string): boolean {
    this.moveClock(performance.now());
    this.sketch = parseHydraFromScore(source);
    this.clockTime = this.sketch.clock.time ?? this.clockTime;
    this.nextDrawMs = 0;
    if (this.sketch.isSketch) this.preset = "score";
    else if (this.preset === "score") this.preset = "kaleid";
    this.uniformsDirty = true;
    return this.sketch.hasHydra;
  }

  private clock(): Readonly<HydraClock> {
    return this.preset === "score" ? this.sketch.clock : REAL_TIME;
  }

  /** `speed` scales the time since the last move. */
  private moveClock(now: number): number {
    this.clockTime += (now - this.clockMs) * 0.001 * this.clock().speed;
    this.clockMs = now;
    return this.clockTime;
  }

  /**
   * Whether `fps` lets the sketch draw at `now`. A draw plans the next one a
   * period after the last plan, so the frames of the page do not change the rate.
   */
  private isDue(now: number): boolean {
    const { fps } = this.clock();
    if (fps === undefined) return true;
    if (now < this.nextDrawMs) return false;
    const period = 1000 / fps;
    const next = this.nextDrawMs + period;
    this.nextDrawMs = next < now ? now + period : next;
    return true;
  }

  /** The camera, when it has a frame and the picture reads it. */
  private camera(): HTMLVideoElement | null {
    const video = this.camVideo;
    if (video === null || video.readyState < 2 || video.videoWidth <= 0) return null;
    return this.preset !== "score" || this.sketch.usesCam ? video : null;
  }

  private updateAudioBands(audioTap?: Float32Array): number {
    if (!audioTap || audioTap.length < 32) {
      for (let i = 0; i < 4; i += 1) this.fft[i] *= 0.88;
      return 0;
    }
    // Fast 4-band energy estimate via zero-crossing / diff filters (0 allocations!)
    const n = Math.min(audioTap.length, 256);
    let lp = 0;
    let eSub = 0;
    let eLow = 0;
    let eMid = 0;
    let eHi = 0;
    let peak = 0;
    let prev = audioTap[0];
    let prevDiff = 0;
    for (let i = 0; i < n; i += 1) {
      const s = audioTap[i];
      const a = Math.abs(s);
      if (a > peak) peak = a;
      lp = lp * 0.92 + s * 0.08;
      const diff = s - prev;
      const diff2 = diff - prevDiff;
      prev = s;
      prevDiff = diff;
      eSub += lp * lp;
      eLow += (s - lp) * (s - lp);
      eMid += diff * diff;
      eHi += diff2 * diff2;
    }
    const inv = 1 / n;
    const raw0 = Math.min(1, Math.sqrt(eSub * inv) * 4.5);
    const raw1 = Math.min(1, Math.sqrt(eLow * inv) * 3.2);
    const raw2 = Math.min(1, Math.sqrt(eMid * inv) * 2.8);
    const raw3 = Math.min(1, Math.sqrt(eHi * inv) * 2.2);
    this.fft[0] = Math.max(raw0, this.fft[0] * 0.85);
    this.fft[1] = Math.max(raw1, this.fft[1] * 0.85);
    this.fft[2] = Math.max(raw2, this.fft[2] * 0.85);
    this.fft[3] = Math.max(raw3, this.fft[3] * 0.85);
    return peak;
  }

  render(audioTap?: Float32Array): void {
    this.lastExtRender = performance.now();
    this.renderFrame(audioTap);
  }

  private renderFrame(audioTap?: Float32Array): void {
    if (this.cachedW <= 0 || this.cachedH <= 0) {
      this.cachedW = this.canvas.clientWidth;
      this.cachedH = this.canvas.clientHeight;
    }
    const w = this.cachedW;
    const h = this.cachedH;
    if (w <= 0 || h <= 0) return;
    const rawDpr = Math.min(window.devicePixelRatio || 1, 1.5);
    // Cap internal shader pixel budget (~520k px) to cut GPU fragment load 2x-5x on Retina/iPad backdrops.
    const maxPixels = 520_000;
    const rawArea = w * h * rawDpr * rawDpr;
    const dpr = rawArea > maxPixels ? rawDpr * Math.sqrt(maxPixels / rawArea) : rawDpr;
    const size = this.preset === "score" ? this.sketch.size : undefined;
    const [pw, ph] = size ?? [w, h].map((edge) => Math.max(1, Math.round(edge * dpr)));
    const peak = this.updateAudioBands(audioTap);
    const now = performance.now();
    const t = this.moveClock(now);
    const isResized = this.canvas.width !== pw || this.canvas.height !== ph;
    // Between two draws the last picture stays. A new size clears it.
    if (!this.isDue(now) && !isResized) return;
    if (isResized) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
    const camera = this.camera();
    const isEmpty = this.preset === "score" && !this.sketch.hasGenerator && camera === null;

    if (!this.contextLost && this.gl && this.program && this.vao && !this.gl.isContextLost()) {
      const gl = this.gl;
      if (pw !== this.lastPw || ph !== this.lastPh) {
        this.lastPw = pw;
        this.lastPh = ph;
        gl.viewport(0, 0, pw, ph);
        gl.uniform2f(this.locs.u_res, pw, ph);
      }
      if (isEmpty) {
        gl.clear(gl.COLOR_BUFFER_BIT);
        return;
      }
      if (this.preset === "score" && this.sketch.moves.length > 0) {
        const { bpm } = this.sketch.clock;
        const [width, height] = size ?? [w, h];
        const frame = { time: t, bpm, width, height, pointer: this.pointer, fft: this.fft };
        for (const move of this.sketch.moves) move(frame);
        this.uniformsDirty = true;
      }
      if (this.uniformsDirty) {
        const st = this.sketch.state;
        gl.uniform1i(this.locs.u_preset, PRESET_MAP[this.preset]);
        gl.uniform4f(this.locs.u_osc, st.oscFreq, st.oscSync, st.oscOffset, st.kaleid);
        gl.uniform4f(this.locs.u_xform, st.rotate, st.scale, st.modulate, st.pixelate);
        gl.uniform1f(this.locs.u_spin, st.spin);
        gl.uniform4f(this.locs.u_color, st.colorR, st.colorG, st.colorB, st.invert);
        gl.uniform4f(this.locs.u_extra, st.noiseScale, st.voronoiScale, st.contrast, st.saturate);
        this.uniformsDirty = false;
      }
      if (camera !== null && this.camTex) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.camTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, camera);
        gl.uniform1f(this.locs.u_hasCam, 1);
      } else {
        gl.uniform1f(this.locs.u_hasCam, 0);
      }
      gl.uniform1f(this.locs.u_time, t);
      gl.uniform4f(this.locs.u_fft, this.fft[0], this.fft[1], this.fft[2], this.fft[3]);
      gl.uniform1f(this.locs.u_peak, peak);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return;
    }

    // Canvas 2D graceful fallback when WebGL2 is disabled
    const ctx = this.ctx2d;
    if (!ctx) return;
    ctx.setTransform(pw / w, 0, 0, ph / h, 0, 0);
    if (isEmpty) {
      ctx.clearRect(0, 0, w, h);
      return;
    }
    if (camera !== null) {
      ctx.save();
      ctx.scale(-1, 1);
      ctx.drawImage(camera, -w, 0, w, h);
      ctx.restore();
      return;
    }
    const cx = w * 0.5;
    const cy = h * 0.5;
    const grd = ctx.createRadialGradient(cx, cy, 4, cx, cy, Math.max(w, h) * 0.65);
    const hue = ((t * 42 + this.fft[0] * 120) | 0) % 360;
    const lum = (38 + peak * 26) | 0;
    grd.addColorStop(0, `hsl(${hue},82%,${lum}%)`);
    grd.addColorStop(0.55, `hsl(${(hue + 65) % 360},70%,24%)`);
    grd.addColorStop(1, "#0d1117");
    ctx.fillStyle = grd;
    ctx.fillRect(0, 0, w, h);
    const rings = 7;
    const maxR = Math.min(w, h) * 0.55;
    const phase = (t * 0.6) % 1;
    ctx.lineWidth = 2;
    for (let i = 0; i < rings; i += 1) {
      const r = ((i + phase) / rings) * maxR * (1 + this.fft[i & 3] * 0.35);
      ctx.strokeStyle = `hsla(${(hue + i * 32) % 360},85%,64%,.5)`;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  destroy(): void {
    if (this.camRaf !== 0 && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.camRaf);
    }
    this.camRaf = 0;
    this.ro?.disconnect();
    this.ro = null;
    this.pointerWatch?.abort();
    this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
    if (this.gl) {
      if (this.vbo) {
        this.gl.deleteBuffer(this.vbo);
        this.vbo = null;
      }
      if (this.vao) {
        this.gl.deleteVertexArray(this.vao);
        this.vao = null;
      }
      if (this.camTex) {
        this.gl.deleteTexture(this.camTex);
        this.camTex = null;
      }
      if (this.program) {
        this.gl.deleteProgram(this.program);
        this.program = null;
      }
      if (!this.gl.isContextLost()) {
        this.gl.getExtension("WEBGL_lose_context")?.loseContext();
      }
    }
    this.camVideo = null;
    this.gl = null;
    this.ctx2d = null;
    this.canvas.width = 0;
    this.canvas.height = 0;
  }
}
