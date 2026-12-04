// localStorage persistence for multi-scene sets and studio preferences, score metadata
// (`@title` sync), concise error formatting, and file download helpers.

const STORAGE_SCORE = "rustel.score.v1";
const STORAGE_SCENES = "rustel.scenes.v1";
const STORAGE_PREFS = "rustel.prefs.v2";

export type ThemeId =
  | "dark"
  | "catppuccin-mocha"
  | "dracula"
  | "tokyo"
  | "nord"
  | "gruvbox"
  | "ayu-mirage"
  | "one-dark"
  | "synthwave"
  | "strudel"
  | "ember"
  | "lavender"
  | "solarized"
  | "matrix"
  | "light"
  | "catppuccin-latte"
  | "solarized-light"
  | "system";
export type SpectrumStyle = "spectrogram" | "bars";
export type LimiterCharacter = "clean" | "punch" | "warm" | "hard";
export type EvalAnim = "flash" | "sweep" | "pulse" | "bar" | "off";
export type FormatMode = "off" | "manual" | "always";

export interface UserPrefs {
  theme: ThemeId;
  vim: boolean;
  vizMode: string;
  vizBackdrop: boolean;
  lineNumbers: boolean;
  minimap: boolean;
  wordWrap: boolean;
  showMenu: boolean;
  showHeader: boolean;
  showFooter: boolean;
  showScope: boolean;
  showMetrics: boolean;
  masterGain: number;
  masterMuted: boolean;
  intellisense: boolean;
  spectrumStyle: SpectrumStyle;
  scopeSamples: 512 | 1024 | 2048;
  limiterOn: boolean;
  limiterCeilingDb: number;
  limiterChar: LimiterCharacter;
  limiterBypass: boolean;
  limiterMakeup: boolean;
  autoSave: boolean;
  autoEvaluate: boolean;
  typingPauseMs: 250 | 500 | 1000 | 2000;
  syncNameFromTitle: boolean;
  highlights: boolean;
  highlightFadeMs: 90 | 300 | 700 | 1500;
  evalAnim: EvalAnim;
  formatMode: FormatMode;
  laneControls: boolean;
}

export interface SceneItem {
  id: number;
  name: string;
  text: string;
  savedText: string;
  rewind?: boolean;
}

export interface StoredSet {
  setName: string;
  activeId: number;
  nextId: number;
  scenes: SceneItem[];
}

const DEFAULT_PREFS: UserPrefs = {
  theme: "dark",
  vim: false,
  vizMode: "pianoroll",
  vizBackdrop: false,
  lineNumbers: true,
  minimap: false,
  wordWrap: true,
  showMenu: true,
  showHeader: true,
  showFooter: true,
  showScope: true,
  showMetrics: false,
  masterGain: 1.0,
  masterMuted: false,
  intellisense: true,
  spectrumStyle: "spectrogram",
  scopeSamples: 1024,
  limiterOn: false,
  limiterCeilingDb: -1.0,
  limiterChar: "clean",
  limiterBypass: false,
  limiterMakeup: true,
  autoSave: true,
  autoEvaluate: true,
  typingPauseMs: 500,
  syncNameFromTitle: true,
  highlights: true,
  highlightFadeMs: 90,
  evalAnim: "flash",
  formatMode: "manual",
  laneControls: false,
};

// ── Score Metadata & Scene Name Sync (matches rustel-studio/src/metadata.rs + scenes.rs) ──

/** Reads leading `//` and `/* ... *\/` comments (allowing blank lines between them) and returns `@title`. */
export function extractScoreTitle(text: string): string | null {
  let end = 0;
  const len = text.length;
  while (end < len) {
    while (end < len && /\s/.test(text[end])) end += 1;
    if (text.startsWith("//", end)) {
      const nl = text.indexOf("\n", end + 2);
      if (nl < 0) {
        end = len;
        break;
      }
      end = nl + 1;
    } else if (text.startsWith("/*", end)) {
      const close = text.indexOf("*/", end + 2);
      if (close < 0) {
        end = len;
        break;
      }
      end = close + 2;
    } else {
      break;
    }
  }
  const head = text.slice(0, end);
  for (const rawLine of head.split("\n")) {
    let line = rawLine.trim();
    if (line.startsWith("/*")) line = line.slice(2).trimStart();
    if (line.startsWith("//")) line = line.slice(2).trimStart();
    if (line.startsWith("*")) line = line.slice(1).trimStart();
    if (line.endsWith("*/")) line = line.slice(0, -2).trimEnd();
    if (!line.startsWith("@")) continue;
    const rest = line.slice(1);
    const sp = rest.search(/\s/);
    const key = sp < 0 ? rest : rest.slice(0, sp);
    const val = sp < 0 ? "" : rest.slice(sp).trim();
    if (key === "title" && val !== "") return val;
  }
  return null;
}

/** Sanitizes a `@title` into a scene name identically to `rustel-studio/src/scenes.rs:sanitize_name`. */
export function sanitizeSceneName(title: string): string | null {
  let out = "";
  let dash = false;
  for (const ch of title.trim()) {
    if (/[\p{L}\p{N} _]/u.test(ch)) {
      out += ch;
      dash = false;
    } else if (!dash) {
      out += "-";
      dash = true;
    }
  }
  out = Array.from(out)
    .slice(0, 40)
    .join("")
    .replace(/^[-\s]+|[-\s]+$/g, "");
  return out.length > 0 ? out : null;
}

/** Strips nested engine routing wrappers for concise footer errors (matches rustel-studio evaluation.rs). */
export function playerFacingError(message: string): string {
  let s = message.trim();
  const opening = "the new score could not be played (";
  if (s.startsWith(opening)) {
    const rest = s.slice(opening.length);
    let depth = 1;
    let deepest = 0;
    let start = 0;
    let inner: string | null = null;
    let closed = -1;
    for (let i = 0; i < rest.length; i += 1) {
      const c = rest[i];
      if (c === "(") {
        depth += 1;
        if (depth > deepest) {
          deepest = depth;
          start = i + 1;
        }
      } else if (c === ")") {
        if (depth === deepest && inner === null) inner = rest.slice(start, i);
        depth -= 1;
        if (depth === 0) {
          closed = i + 1;
          break;
        }
      }
    }
    const reason = inner ?? (closed > 0 ? rest.slice(0, closed - 1) : null);
    if (reason !== null) {
      const tail =
        closed > 0
          ? rest
              .slice(closed)
              .replace(/^[;.\s]+/, "")
              .trim()
          : "";
      s = tail ? `${reason} - ${tail}` : reason;
    }
  }
  while (s.startsWith("evaluation: ") || s.startsWith("javascript: ")) {
    s = s.slice(12);
  }
  const rep = "replacement query failed; last-good score kept (";
  if (s.startsWith(rep) && s.endsWith(")")) s = s.slice(rep.length, -1);
  s = s.replace(/^pattern callback \d+ failed: /, "");
  s = s.replace(/^(?:Type|Reference|Syntax|Range|Eval)?Error: /, "");
  return s;
}

export function loadSavedScore(): string | null {
  try {
    return localStorage.getItem(STORAGE_SCORE);
  } catch {
    return null;
  }
}

export const defaultSet = (text: string): StoredSet => ({
  setName: "web",
  activeId: 1,
  nextId: 2,
  scenes: [{ id: 1, name: "demo", text, savedText: text }],
});

export function loadStoredSet(fallbackText: string): StoredSet {
  try {
    const raw = localStorage.getItem(STORAGE_SCENES);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredSet>;
      if (Array.isArray(parsed.scenes) && parsed.scenes.length > 0) {
        const scenes: SceneItem[] = parsed.scenes
          .filter(
            (s): s is SceneItem =>
              typeof s?.id === "number" &&
              typeof s?.name === "string" &&
              typeof s?.text === "string",
          )
          .map((s) => ({
            id: s.id,
            name: s.name,
            text: s.text,
            savedText: typeof s.savedText === "string" ? s.savedText : s.text,
            ...(s.rewind ? { rewind: true } : {}),
          }));
        if (scenes.length > 0) {
          const activeId = scenes.some((s) => s.id === parsed.activeId)
            ? (parsed.activeId as number)
            : scenes[0].id;
          const maxId = Math.max(...scenes.map((s) => s.id), 1);
          return {
            setName: typeof parsed.setName === "string" && parsed.setName ? parsed.setName : "web",
            activeId,
            nextId: Math.max(parsed.nextId ?? maxId + 1, maxId + 1),
            scenes,
          };
        }
      }
    }
  } catch {
    // Fall through to single-scene default.
  }
  return defaultSet(loadSavedScore() ?? fallbackText);
}

export function saveStoredSet(set: StoredSet): boolean {
  try {
    localStorage.setItem(STORAGE_SCENES, JSON.stringify(set));
    const active = set.scenes.find((s) => s.id === set.activeId);
    if (active) localStorage.setItem(STORAGE_SCORE, active.text);
    return true;
  } catch {
    return false;
  }
}

export const isMobileViewport = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(max-width:760px),(pointer:coarse)").matches;

export function loadPrefs(): UserPrefs {
  const mob = isMobileViewport();
  try {
    const raw = localStorage.getItem(STORAGE_PREFS);
    const parsed = raw
      ? (JSON.parse(raw) as Partial<UserPrefs> & { evalFlash?: boolean; mobV3?: boolean })
      : null;
    const prefs = { ...DEFAULT_PREFS, ...parsed };
    if (mob) {
      prefs.vim = false;
      if (!parsed?.mobV3) {
        prefs.minimap = prefs.vizBackdrop = false;
        prefs.wordWrap = prefs.autoEvaluate = prefs.laneControls = true;
      }
    }
    if (!parsed) return prefs;
    if (parsed.evalAnim === undefined && parsed.evalFlash === false) prefs.evalAnim = "off";
    if (!["flash", "sweep", "pulse", "bar", "off"].includes(prefs.evalAnim)) {
      prefs.evalAnim = "flash";
    }
    if (!["off", "manual", "always"].includes(prefs.formatMode)) prefs.formatMode = "manual";
    for (const k of [
      "autoSave",
      "autoEvaluate",
      "syncNameFromTitle",
      "showMetrics",
      "laneControls",
    ] as const) {
      if (typeof prefs[k] !== "boolean")
        prefs[k] = mob && k === "laneControls" ? true : DEFAULT_PREFS[k];
    }
    if (![250, 500, 1000, 2000].includes(prefs.typingPauseMs)) {
      prefs.typingPauseMs = DEFAULT_PREFS.typingPauseMs;
    }
    const clampNum = (v: number, lo: number, hi: number, fb: number) =>
      Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fb;
    prefs.masterGain = clampNum(prefs.masterGain, 0, 2, 1);
    prefs.limiterCeilingDb = clampNum(prefs.limiterCeilingDb, -24, 0, -1);
    return prefs;
  } catch {
    return mob ? { ...DEFAULT_PREFS, laneControls: true } : { ...DEFAULT_PREFS };
  }
}

export function savePrefs(prefs: UserPrefs): void {
  try {
    localStorage.setItem(STORAGE_PREFS, JSON.stringify({ ...prefs, mobV3: true }));
  } catch {
    // Ignore storage errors.
  }
}
