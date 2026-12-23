// localStorage persistence for multi-scene sets and studio preferences, and concise
// error formatting.

import type { FormatOptions } from "../protocol.ts";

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
export type ScoreLanguage = "strudel" | "mondo" | "tidal";

export interface UserPrefs {
  theme: ThemeId;
  vim: boolean;
  /** Vim key mappings, as lines of a vimrc. */
  vimrc: string;
  /** Vim yanks and puts use the system clipboard. */
  vimClipboard: boolean;
  /** Vim keys move through lists and panels while Vim is on. */
  vimLists: boolean;
  inlineViz: boolean;
  vizMode: string;
  vizBackdrop: boolean;
  /** How strongly a picture behind the code appears, in percent. */
  vizOpacity: number;
  /** How solid the code area is over it, in percent. */
  editorOpacity: number;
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
  /** Cycles between the lines that an update waits for. 0 is no wait. */
  launch: 0 | 0.25 | 1 | 2 | 4 | 8;
  /** With `wait` a score plays once the sounds of its first cycles are here. With `async` it
   * leaves out late notes. */
  loadMode: "wait" | "async";
  /** What native rustel does by default is not set. With `onSave`, an update and a save format the
   * score first. */
  format: Partial<FormatOptions & { onSave: boolean }>;
  /** The kinds of reference entries that the docs and the suggestions leave out. */
  hiddenKinds: string[];
  syncNameFromTitle: boolean;
  highlights: boolean;
  highlightFadeMs: 90 | 300 | 700 | 1500;
  evalAnim: EvalAnim;
  laneControls: boolean;
}

export interface SceneItem {
  id: number;
  name: string;
  text: string;
  savedText: string;
  /** When it was last saved, in milliseconds. */
  savedAt?: number;
  rewind?: boolean;
  lang?: ScoreLanguage;
  /** A prebake: setup that runs before the scores, and does not play. */
  setup?: true;
}

export function wrapScoreLanguage(text: string, lang?: ScoreLanguage): string {
  if (!lang || lang === "strudel") return text;
  const body = text.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
  return `${lang}\`\n${body}\n\``;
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
  vimrc: "",
  vimClipboard: false,
  vimLists: true,
  inlineViz: true,
  vizMode: "pianoroll",
  vizBackdrop: false,
  vizOpacity: 65,
  editorOpacity: 0,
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
  launch: 0,
  loadMode: "wait",
  format: {},
  hiddenKinds: [],
  syncNameFromTitle: true,
  highlights: true,
  highlightFadeMs: 90,
  evalAnim: "flash",
  laneControls: false,
};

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
  // What the engine says around a reason: which score it refused, and what plays now.
  s = s.replace(
    /^(?:replacement|score) (?:query failed; [^(]*|contains an invalid audio control )\((.*)\)(?:; [^)]*)?$/s,
    "$1",
  );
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

const isStr = (v: unknown): v is string => typeof v === "string";

export function sanitizeStoredSet(raw: unknown, fallbackName = "web"): StoredSet | null {
  if (!raw || typeof raw !== "object") return null;
  const parsed = raw as Partial<StoredSet>;
  if (!Array.isArray(parsed.scenes)) return null;
  const seen = new Set<number>();
  const scenes: SceneItem[] = [];
  let maxId = 1;
  for (const item of parsed.scenes) {
    if (!item || typeof item !== "object") continue;
    const s = item as Partial<SceneItem>;
    const id = s.id;
    if (
      !Number.isSafeInteger(id) ||
      (id as number) < 0 ||
      seen.has(id as number) ||
      !isStr(s.name) ||
      !isStr(s.text)
    ) {
      continue;
    }
    const nid = id as number;
    seen.add(nid);
    if (nid > maxId) maxId = nid;
    scenes.push({
      id: nid,
      name: s.name,
      text: s.text,
      savedText: isStr(s.savedText) ? s.savedText : s.text,
      ...(typeof s.savedAt === "number" ? { savedAt: s.savedAt } : {}),
      ...(s.rewind === true ? { rewind: true } : {}),
      ...(s.lang === "mondo" || s.lang === "tidal" ? { lang: s.lang } : {}),
    });
  }
  if (!scenes.length) return null;
  const activeId = seen.has(parsed.activeId as number) ? (parsed.activeId as number) : scenes[0].id;
  const nextId =
    Number.isSafeInteger(parsed.nextId) && (parsed.nextId as number) > maxId
      ? (parsed.nextId as number)
      : maxId + 1;
  return {
    setName: isStr(parsed.setName) && parsed.setName ? parsed.setName : fallbackName,
    activeId,
    nextId,
    scenes,
  };
}

export function loadStoredSet(fallbackText: string): StoredSet {
  try {
    const raw = localStorage.getItem(STORAGE_SCENES);
    const loaded = raw ? sanitizeStoredSet(JSON.parse(raw)) : null;
    if (loaded) return loaded;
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
    for (const k of [
      "autoSave",
      "autoEvaluate",
      "syncNameFromTitle",
      "showMetrics",
      "laneControls",
      "vim",
      "vimClipboard",
      "vimLists",
      "inlineViz",
    ] as const) {
      if (typeof prefs[k] !== "boolean")
        prefs[k] = mob && k === "laneControls" ? true : DEFAULT_PREFS[k];
    }
    if (typeof prefs.vimrc !== "string" || prefs.vimrc.length > 65536) {
      prefs.vimrc = DEFAULT_PREFS.vimrc;
    }
    if (![250, 500, 1000, 2000].includes(prefs.typingPauseMs)) {
      prefs.typingPauseMs = DEFAULT_PREFS.typingPauseMs;
    }
    const clampNum = (v: number, lo: number, hi: number, fb: number) =>
      Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fb;
    prefs.masterGain = clampNum(prefs.masterGain, 0, 2, 1);
    prefs.limiterCeilingDb = clampNum(prefs.limiterCeilingDb, -24, 0, -1);
    prefs.vizOpacity = clampNum(prefs.vizOpacity, 0, 100, 65);
    prefs.editorOpacity = clampNum(prefs.editorOpacity, 0, 100, 0);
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
