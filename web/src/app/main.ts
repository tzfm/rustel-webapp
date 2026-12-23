// Rustel Studio Webapp entry point.
// Pure terminal rustel studio shell (menu bar, pulsing header, multi-scene strip, editor,
// lazy studio tools, 2-row studio footer with stereo Master Dock + LUFS + mini scope),
// direct cross-origin iOS Safari audio unlock, visualizers, Web MIDI, share links, and WAV export.

import {
  type Bench,
  type FromFrame,
  type Mix,
  type Position,
  type Recovered,
  type Refusal,
  recoveryText,
  type Telemetry,
  type ToFrame,
  type TraceEvent,
} from "../protocol.ts";
import type { CompletionProvider, createEditor as CreateEditorFn, Editor } from "./editor.ts";
import type { HighlightTracker } from "./highlights.ts";
import type { Turn } from "./launch.ts";
import { MasterDockMeter, renderOrbitChips } from "./meter.ts";
import {
  defaultSet,
  isMobileViewport,
  loadPrefs,
  loadStoredSet,
  playerFacingError,
  type SceneItem,
  type ScoreLanguage,
  type StoredSet,
  sanitizeStoredSet,
  savePrefs,
  saveStoredSet,
  type ThemeId,
  type UserPrefs,
  wrapScoreLanguage,
} from "./share.ts";
import { effect, signal } from "./signals.ts";
import type {
  BottomPanelId,
  CompletionCatalog,
  HydraEngine,
  InlineSliderManager,
  InlineVizManager,
  InsertPayload,
  LintCatalog,
  LintDiagnostic,
  MenuState,
  SheetId,
  SidePanelId,
  StudioMenuBar,
  StudioTools,
  VisualEngine,
  VisualMode,
} from "./studio-tools.ts";
import type { EditorHooks, Workstation } from "./workstation.ts";

type ToolsMod = typeof import("./studio-tools.ts");
let toolsMod: ToolsMod | null = null;
const loadToolsMod = (): Promise<ToolsMod> => import("./studio-tools.ts");

const ENGINE_ORIGIN = __ENGINE_ORIGIN__;
const ANSWER_MS = 20_000;
const MAX_LOGS = 200;

/** "loading" is a start that waits for its sounds, and "stopping" is a stopped score whose sound
 * still rings out. */
type AppPhase = "booting" | "ready" | "loading" | "playing" | "stopping" | "broken";

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const lsGet = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};

const appRoot = el("app");
const menuRow = el("menu-row");
const menuBarEl = el("menu-bar");
const presetBar = el("preset-bar");
const headerRow = el("header-row");
const footerEl = el("studio-footer");

const playBtn = el<HTMLButtonElement>("play");
const stopBtn = el<HTMLButtonElement>("stop");
const rewindBtn = el<HTMLButtonElement>("rewind");
const recBtn = el<HTMLButtonElement>("rec-btn");
const vimToggleBtn = el<HTMLButtonElement>("vim-toggle");

const stateDot = el("state-dot");
const stateWord = el("state-word");
const playTag = el("play-tag");
const warnBadge = el<HTMLButtonElement>("warn-badge");
const tempoEl = el("tempo");
const hudStats = el("hud-stats");
const hudScene = el<HTMLButtonElement>("hud-scene");

const slidersBar = el("sliders");
const findBar = el("find-bar");
const activityRail = el("activity-rail");
const splitRoot = el("split-root");
const stageWrap = el("stage-wrap");
const vizCanvas = el<HTMLCanvasElement>("viz-canvas");
const vizSplitter = el("viz-splitter");
const editorHost = el("editor");
const sideSplitter = el("side-splitter");
const sideDock = el("side-dock");
const sideHead = el("side-head");
const sideTitle = el("side-title");
const sideBody = el("side-body");
const sideClose = el<HTMLButtonElement>("side-close");
const bottomSplitter = el("bottom-splitter");
const bottomDock = el("bottom-dock");
const bottomHead = el("bottom-head");
const bottomTitle = el("bottom-title");
const bottomBody = el("bottom-body");
const bottomClose = el<HTMLButtonElement>("bottom-close");
const dropBanner = el("drop-banner");

const errorBtn = el<HTMLButtonElement>("error");
const pianoBar = el("piano-bar");
const pianoText = el("piano-text");
const pianoInsertBtn = el<HTMLButtonElement>("piano-insert");
const vimBadge = el("vim-badge");
const statusEl = el("status");
const cursorPos = el("cursor-pos");
const orbitStrip = el<HTMLButtonElement>("orbit-strip");
const audioChip = el<HTMLButtonElement>("audio-chip");
const midiChip = el<HTMLButtonElement>("midi-chip");
const problemsChip = el<HTMLButtonElement>("problems-chip");
const scopeCanvas = el<HTMLCanvasElement>("scope-canvas");
const masterCanvas = el<HTMLCanvasElement>("master-canvas");
const masterDbEl = el("master-db");
const masterPkEl = el("master-pk");
const masterLufsEl = el("master-lufs");
const toastEl = el("toast");
const modalHost = el("modal-host");

const pickScore = el<HTMLInputElement>("pick-score");
const pickMidi = el<HTMLInputElement>("pick-midi");
const pickSamples = el<HTMLInputElement>("pick-samples");
const pickSet = el<HTMLInputElement>("pick-set");

// ── State ────────────────────────────────────────────────────────────────────

const prefs: UserPrefs = loadPrefs();
const phase = signal<AppPhase>("booting");
const latest = signal<Telemetry | null>(null);
const errorText = signal("");
const errorPos = signal<Position | null>(null);
const lintErr = signal<{ count: number; msg: string; pos: Position } | null>(null);
const recovered = signal<Recovered | null>(null);
const broken = signal<string | null>(null);
const currentCps = signal(0.5);
const warnCount = signal(0);
const zenMode = signal(false);
const audioState = signal<string>("idle");

const logs: string[] = [];
const orbitGains = new Array<number>(16).fill(1.0);
const orbitMuted = new Array<boolean>(16).fill(false);
let orbitSolo = -1;

let set: StoredSet = defaultSet(editorHost.textContent ?? "");
/** The scene that plays. A score that lost its tab plays on under an id that no scene has. */
let playingSceneId: number | null = null;
let primarySceneId = 1;
/** The scene with the focus. The set knows only its own scenes, so it does not keep a replay. */
let activeId = 1;
let setLoaded = false;
let setDirty = false;
let evalSeq = 0;
let stopSeq = 0;
let statusSeq = 0;
/** The score of the last update, with the code that plays it in any language. */
let nowPlaying: { name: string; text: string; lang?: ScoreLanguage; code: string } | null = null;
let cancelHashSyncFn: (() => void) | null = null;
let hashSyncSeq = 0;
const recChunkSink: { fn: ((pcm: Float32Array, sr: number) => void) | null } = { fn: null };
const stageEditors: Editor[] = [];
const secondaryEditors = new Map<number, Editor>();
let pianoChordSnippet: string | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saveDirtyAt = 0;
let autoEvalTimer: ReturnType<typeof setTimeout> | undefined;
let bannerTimer: ReturnType<typeof setTimeout> | undefined;
let showUnlockBanner = false;

/** The scenes with a tab: the ones of the set, and the one of a replay. */
const tabScenes = (): readonly SceneItem[] => workstationInstance?.scenes() ?? set.scenes;
const sceneById = (id: number): SceneItem | undefined => tabScenes().find((s) => s.id === id);

function activate(id: number): void {
  activeId = id;
  if (id >= 0) set.activeId = id;
}

const editorForScene = (id: number): Editor | undefined =>
  id === primarySceneId ? editor : secondaryEditors.get(id);

function activeScene(): SceneItem {
  return sceneById(activeId) ?? set.scenes[0];
}

function activeEditor(): Editor | undefined {
  return editorForScene(activeId) ?? editor;
}

function showToast(text: string): void {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2200);
}

function appendLog(line: string, warn = false): void {
  const stamped = `${new Date().toLocaleTimeString()}  ${line}`;
  logs.push(stamped);
  if (logs.length > MAX_LOGS) logs.shift();
  if (warn) warnCount.set(warnCount.get() + 1);
  toolsInstance?.onLogAppended(stamped);
}

// ── Theme & Chrome Application ───────────────────────────────────────────────

let toolsCssPromise: Promise<void> | undefined;
function loadToolsStylesheet(): Promise<void> {
  if (!toolsCssPromise) {
    toolsCssPromise = new Promise((resolve) => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "tools.css";
      link.onload = () => resolve();
      link.onerror = () => {
        link.remove();
        toolsCssPromise = undefined;
        resolve();
      };
      document.head.append(link);
    });
  }
  return toolsCssPromise;
}

const lightMedia = matchMedia("(prefers-color-scheme: light)");

function eachEditor(fn: (ed: Editor) => void): void {
  for (const ed of [...stageEditors, ...secondaryEditors.values()]) fn(ed);
}

function forViz(fn: (v: VisualEngine | InlineVizManager) => void): void {
  if (visualsInstance) fn(visualsInstance);
  if (inlineVizInstance) fn(inlineVizInstance);
}

function refreshAllThemeConsumers(): void {
  toolsMod?.refreshHighlightTheme();
  masterDock?.refreshTheme();
  eachEditor((ed) => ed.refreshTheme());
  forViz((v) => v.refreshTheme());
  inlineSlidersInstance?.refreshTheme();
  toolsInstance?.refreshTheme();
}

function applyThemeDom(theme: ThemeId): void {
  const effective = theme === "system" ? (lightMedia.matches ? "light" : "dark") : theme;
  if (effective !== "dark" && effective !== "light") {
    void loadToolsStylesheet().then(refreshAllThemeConsumers);
  }
  if (effective === "dark") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", effective);
  }
  refreshAllThemeConsumers();
}

lightMedia.addEventListener("change", () => {
  if (prefs.theme === "system") applyThemeDom("system");
});

function commitTheme(theme: ThemeId): void {
  prefs.theme = theme;
  applyThemeDom(theme);
  savePrefs(prefs);
}

function syncChromeVisibility(): void {
  menuRow.hidden = !prefs.showMenu;
  headerRow.hidden = !prefs.showHeader;
  footerEl.hidden = !prefs.showFooter;
  scopeCanvas.hidden = !prefs.showScope;
  hudStats.hidden = !prefs.showMetrics;
  appRoot.classList.toggle("is-zen", zenMode.get());
}

// ── Cross-Origin Engine Frame (with direct iOS Safari gesture unlock) ────────

// The build fills in its id. An embedded player names none, so its frame keeps no offline files.
const frameUrl = `${ENGINE_ORIGIN}/frame.html?v=__BUILD_ID__`;
const frame = document.createElement("iframe");
frame.id = "engine";
frame.title = "audio engine";
frame.allow = "cross-origin-isolated; autoplay; speaker-selection";
frame.src = frameUrl;
frame.className = "engine-parked";
frame.tabIndex = -1;
let frameLoaded = false;
const engineArmed = signal(false);
let markFrameLoaded!: () => void;
const loaded = new Promise<void>((resolve) => {
  markFrameLoaded = () => {
    if (frameLoaded) return;
    frameLoaded = true;
    engineArmed.set(true);
    syncEngineFramePlacement();
    resolve();
  };
  frame.addEventListener("load", () => {
    setTimeout(() => {
      if (frameLoaded) return;
      if (frame.src === frameUrl) frame.src += "&retry";
      else markFrameLoaded();
    }, 1500);
  });
});
addEventListener("pageshow", (e) => {
  if (e.persisted) {
    audioState.set("suspended");
    syncEngineFramePlacement();
  }
});
setTimeout(() => engineArmed.set(true), 4000);
document.body.append(frame);

function syncEngineFramePlacement(): void {
  const st = audioState.get();
  const isPlaying = phase.get() === "playing";
  // Never reparent the iframe (HTML spec reloads cross-origin iframes on DOM move);
  // switch CSS positioning class only. Keep parked until frame.js has loaded its click handler.
  // Tab skips the frame, unless the frame shows its button. A parked frame lets go of the
  // keyboard, which a click on its button gave it.
  frame.tabIndex = -1;
  if (!frameLoaded || st === "running") {
    showUnlockBanner = false;
    clearTimeout(bannerTimer);
    frame.className = "engine-parked";
    frame.blur();
    return;
  }
  workstationInstance?.syncEngineOverlay();
  if (showUnlockBanner || (isPlaying && st === "interrupted")) {
    frame.className = "engine-wake";
    frame.tabIndex = 0;
    return;
  }
  frame.className = "engine-cover";
}

let nextId = 1;
const waiting = new Map<number, (reply: FromFrame) => void>();

async function post(message: ToFrame, transfer?: Transferable[]): Promise<void> {
  await loaded;
  frame.contentWindow?.postMessage(message, ENGINE_ORIGIN, transfer);
}

function ask(
  build: (id: number) => ToFrame,
  transfer?: Transferable[],
  timeoutMs = ANSWER_MS,
): Promise<FromFrame> {
  const reason = broken.get();
  if (reason !== null) return Promise.reject(new Error(reason));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error("The engine frame does not answer."));
    }, timeoutMs);
    waiting.set(id, (reply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    void post(build(id), transfer);
  });
}

function sendFireAndForget(build: (id: number) => ToFrame): void {
  if (broken.get() === null) void post(build(nextId++));
}

const sendSlider = (sliderId: string, value: number): void =>
  sendFireAndForget((id) => ({ type: "slider", id, sliderId, value }));

const LIMIT_CHARS = ["clean", "punch", "warm", "hard"];
function getMix(): Mix {
  const orbits = orbitGains.map((g, i) => {
    if (orbitSolo >= 0) return i === orbitSolo ? g : 0;
    return orbitMuted[i] ? 0 : g;
  });
  const charIdx = Math.max(0, LIMIT_CHARS.indexOf(prefs.limiterChar));
  const limitFlags =
    (prefs.limiterOn && !prefs.limiterBypass ? 1 : 0) |
    (charIdx << 1) |
    (prefs.limiterMakeup ? 8 : 0);
  return { master: masterDock.getGain(), orbits, limitFlags, limitCeiling: prefs.limiterCeilingDb };
}
function pushMixerToEngine(): void {
  sendFireAndForget((id) => ({ type: "mixer", id, ...getMix() }));
}

// ── Master Dock Meter & Mini Scope ───────────────────────────────────────────

const masterDock = new MasterDockMeter(
  masterCanvas,
  scopeCanvas,
  masterDbEl,
  masterPkEl,
  masterLufsEl,
  prefs.masterGain,
  (gain) => {
    const muted = masterDock.isMuted();
    prefs.masterMuted = muted;
    if (!muted) prefs.masterGain = gain;
    savePrefs(prefs);
    pushMixerToEngine();
    toolsInstance?.refreshMixer();
    toolsInstance?.onPerfMixer(gain, orbitGains, orbitMuted, orbitSolo);
  },
);
applyThemeDom(prefs.theme);
syncChromeVisibility();

// ── Visuals & Live Sliders ───────────────────────────────────────────────────

let highlightTracker: HighlightTracker | null = null;
type Evaluation = [reply: Extract<FromFrame, { type: "done" }>, text: string, sceneId: number];
/** What an evaluation gave, until the tools are there to show it. */
let unshown: Evaluation | null = null;
/** The last one that they showed. */
let shown: Evaluation | null = null;
const sceneMiniLocations = new Map<number, Set<number>>();
let visualsInstance: VisualEngine | null = null;
let inlineVizInstance: InlineVizManager | null = null;
let stageHydra: HydraEngine | null = null;
let stageHydraCanvas: HTMLCanvasElement | null = null;
let activeWebcamVideo: HTMLVideoElement | null = null;
let menuBarInstance: StudioMenuBar | null = null;
const pendingTraces: TraceEvent[] = [];
let scoreHasHydra = false;
let previewScore: string | null = null;
let previewHydra: string | null = null;
let vizMode: VisualMode = (prefs.vizMode as VisualMode) || "pianoroll";
if (vizMode === "hydra") {
  prefs.vizMode = vizMode = "pianoroll";
  savePrefs(prefs);
}
const hydraOn = (): boolean => scoreHasHydra || previewHydra !== null || vizMode === "hydra";
const hydraSrc = (): string => previewHydra ?? nowPlaying?.text ?? editor?.text() ?? "";

function ensureStageHydra(): void {
  if (stageHydra !== null || stageHydraCanvas !== null) return;
  const cv = document.createElement("canvas");
  cv.className = "viz-canvas";
  cv.setAttribute("aria-hidden", "true");
  stageWrap.insertBefore(cv, vizCanvas);
  stageHydraCanvas = cv;
  void import("./hydra.ts")
    .then(({ HydraEngine: Cls }) => {
      if (stageHydraCanvas !== cv) return;
      stageHydra = new Cls(cv);
      if (!stageHydra.syncScore(hydraSrc()) && previewHydra === null) {
        scoreHasHydra = false;
        syncVisualConfig();
      }
      stageHydra.setWebcamVideo(activeWebcamVideo);
      if (previewHydra) stageHydra.render();
    })
    .catch(() => {
      cv.remove();
      if (stageHydraCanvas === cv) stageHydraCanvas = null;
    });
}

function syncVizVisibility(): void {
  const playingPrimary =
    phase.get() === "playing" && (playingSceneId === null || primarySceneId === playingSceneId);
  const hasStage = playingPrimary && (inlineVizInstance?.hasStageWidgets() ?? false);
  const showHydra =
    activeWebcamVideo !== null || previewHydra !== null || (playingPrimary && hydraOn());
  stageWrap.classList.toggle("viz-backdrop", prefs.vizBackdrop || hasStage || showHydra);
  if (showHydra) ensureStageHydra();
  vizCanvas.classList.toggle(
    "viz-hidden",
    !playingPrimary || (!hasStage && (vizMode === "off" || showHydra)),
  );
  stageHydraCanvas?.classList.toggle("viz-hidden", !showHydra);
  workstationInstance?.syncDockSplitters();
}

function syncVisualConfig(): void {
  syncVizVisibility();
  const playing = phase.get() === "playing";
  const scopeVisible =
    prefs.showScope && prefs.showFooter && !zenMode.get() && window.innerWidth > 920;
  const detachedTap = toolsInstance?.needsDetachedAudioTap() ?? false;
  const stereo =
    playing && (vizMode === "vectorscope" || (toolsInstance?.needsDetachedStereoTap() ?? false));
  const inlineMask = inlineVizInstance?.audioMask() ?? { maskLo: 0, maskHi: 0, needsTap: false };
  const tap =
    playing &&
    (hydraOn() ||
      vizMode === "scope" ||
      vizMode === "spectrum" ||
      vizMode === "vectorscope" ||
      scopeVisible ||
      detachedTap ||
      inlineMask.needsTap);
  if (latest.get() !== null || playing) {
    sendFireAndForget((id) => ({
      type: "visuals",
      id,
      maskLo: playing ? inlineMask.maskLo : 0,
      maskHi: playing ? inlineMask.maskHi : 0,
      tap,
      stereo,
    }));
  }
}

window.matchMedia("(max-width: 920px)").addEventListener("change", syncVisualConfig);

// ── Lazy Studio Tools Loader (0 first-load bytes!) ───────────────────────────

let toolsInstance: StudioTools | null = null;
let toolsPromise: Promise<StudioTools> | null = null;
let inlineSlidersInstance: InlineSliderManager | null = null;
let curSelStart = 0;
let curSelEnd = 0;
let intelCatalog: { lint: LintCatalog; complete: CompletionCatalog } | null = null;
let activeDiagnostics: LintDiagnostic[] = [];
let lintTimer: ReturnType<typeof setTimeout> | undefined;
let workstationInstance: Workstation | null = null;
let createEditorFactory: typeof CreateEditorFn | null = null;

function runLintNow(): void {
  lintTimer = undefined;
  if (editor === undefined || toolsMod === null) return;
  toolsMod.runLintForEditor(
    () => editor?.text(),
    () => (sceneById(primarySceneId) ?? activeScene()).lang ?? "strudel",
    intelCatalog?.lint ?? null,
    errorText.get(),
    errorPos.get(),
    problemsChip,
    ask,
    (diags, painter, summary) => {
      activeDiagnostics = diags;
      toolsInstance?.setDiagnostics(diags);
      editor?.setOverlayPainter(painter);
      lintErr.set(summary);
    },
  );
}

const MOBILE_LINT_MS = 1000;
function scheduleLint(delayMs?: number): void {
  // Background updates must not shorten a pending typing pause.
  if (delayMs === undefined && lintTimer) return;
  if (toolsMod === null) void ensureTools();
  clearTimeout(lintTimer);
  lintTimer = setTimeout(runLintNow, delayMs);
}

function syncHoverAndDoc(hoverOffset: number | null): void {
  if (editor !== undefined && toolsMod !== null) {
    toolsMod.syncEditorHover(
      editor,
      hoverOffset,
      curSelStart,
      curSelEnd,
      activeDiagnostics,
      intelCatalog?.complete ?? null,
    );
  }
}

function buildMenuState(): MenuState {
  return {
    ...prefs,
    playing: phase.get() === "playing",
    vizMode,
    sidePanel: toolsInstance?.getSidePanel() ?? "closed",
    bottomPanel: toolsInstance?.getBottomPanel() ?? "closed",
    visualsOpen: workstationInstance?.hasVisualsPane() ?? false,
    pianoMode: toolsInstance?.isPianoMode() ?? false,
    recMode: toolsInstance?.getRecMode() ?? "idle",
    zen: zenMode.get(),
    isMobile: isMobileViewport(),
    masterMuted: masterDock.isMuted(),
    sceneRewinds: Boolean(activeScene().rewind),
    sceneLang: activeScene().lang ?? "strudel",
    hasError: errorText.get() !== "" || lintErr.get() !== null,
  };
}

const provideCompletions: CompletionProvider = (text, caret, auto) => {
  if (!toolsInstance) void ensureTools();
  return toolsInstance?.completions(text, caret, auto);
};

/** Puts what the last evaluation gave where the text of `now` has it. */
function rebind(now: string): void {
  for (const it of [highlightTracker, inlineVizInstance, inlineSlidersInstance]) it?.rebind(now);
  if (!shown || !toolsMod) return;
  const [{ miniLocations }, text, sceneId] = shown;
  const starts = toolsMod.findPlainStringsFromBytes(text, miniLocations, now);
  const isPrimary = sceneId === primarySceneId;
  if (starts !== null) {
    sceneMiniLocations.set(sceneId, starts);
    if (isPrimary) editor?.setMiniLocations(starts);
  }
  syncEditorWidgets(isPrimary);
  syncVisualConfig();
}

/** Shows what the last evaluation gave, at its places in the text of now. */
function showEvaluation(): void {
  if (!unshown || !toolsMod || !highlightTracker || !inlineVizInstance) return;
  const [{ generation, widgets = [] }, text, sceneId] = unshown;
  shown = unshown;
  unshown = null;
  inlineSlidersInstance?.setWidgets(widgets, text, sceneById(sceneId));
  inlineVizInstance.setWidgets(widgets, text);
  highlightTracker.setGeneration(generation, text, sceneId === playingSceneId);
  rebind(editorForScene(sceneId)?.text() ?? text);
  inlineSlidersInstance?.renderFallbackBar(slidersBar, widgets, sendSlider);
}

function ensureTools(): Promise<StudioTools> {
  if (toolsInstance !== null) return Promise.resolve(toolsInstance);
  if (toolsPromise !== null) return toolsPromise;
  toolsPromise = Promise.all([loadToolsMod(), loadToolsStylesheet()])
    .then(([mod]) => {
      toolsMod = mod;
      highlightTracker = new mod.HighlightTracker();
      highlightTracker.setFadeMs(prefs.highlightFadeMs);
      mod.refreshHighlightTheme();
      visualsInstance = new mod.VisualEngine(vizCanvas);
      visualsInstance.setMode(vizMode);
      inlineVizInstance = new mod.InlineVizManager();
      forViz((v) => {
        v.setCps(currentCps.get());
        v.setSpectrumStyle(prefs.spectrumStyle);
        v.setScopeSamples(prefs.scopeSamples);
      });
      inlineSlidersInstance = new mod.InlineSliderManager({
        scene: () => sceneById(primarySceneId),
        text: () => editor?.text(),
        onLiveValue(sliderId, value) {
          sendSlider(sliderId, value);
          toolsInstance?.onPerfSlider(sliderId, value);
        },
        onRewriteLiteral(from, to, formatted, coalesceKey) {
          editor?.replaceSlice(from, to, formatted, coalesceKey);
        },
        onRedraw() {
          editor?.redrawOverlay();
        },
        onEditCode(from, to) {
          editor?.focus();
          editor?.selectRange(from, to);
        },
      });
      editor?.setCompletionProvider(provideCompletions);
      showEvaluation();
      if (pendingTraces.length > 0) {
        highlightTracker.push(pendingTraces);
        visualsInstance.pushTraces(pendingTraces);
        inlineVizInstance.pushTraces(pendingTraces);
        pendingTraces.length = 0;
      }

      menuBarInstance = new mod.StudioMenuBar(menuBarEl, buildMenuState, handleAction, (preview) =>
        applyThemeDom(preview ?? prefs.theme),
      );

      toolsInstance = new mod.StudioTools(
        sideDock,
        sideTitle,
        sideBody,
        bottomDock,
        bottomTitle,
        bottomBody,
        findBar,
        modalHost,
        {
          workstation: () => workstationInstance,
          getEditor: activeEditor,
          getText: () => activeEditor()?.text() ?? "",
          getScore: wrappedText,
          getMix,
          describeFailure,
          getCaret: () => activeEditor()?.caret() ?? 0,
          getCps: () => currentCps.get(),
          getSceneCount: () => set.scenes.length,
          getSceneBytes: () => set.scenes.reduce((acc, s) => acc + s.text.length, 0),
          activeScene,
          hasScene: (scene) => sceneById(scene.id) === scene,
          evaluations: () => evalSeq,
          getProblems: () => (errorText.get() ? 1 : (lintErr.get()?.count ?? 0)),
          getTelemetry: () => latest.get(),
          getLogs: () => logs,
          getMixerState: () => ({
            master: masterDock.getGain(),
            savedMaster: masterDock.getSavedGain(),
            orbits: orbitGains,
            muted: orbitMuted,
            solo: orbitSolo,
          }),
          getPrefs: () => prefs,
          onUpdatePrefs: updatePrefs,
          onReplaceSlice(from, to, insert, coalesceKey) {
            activeEditor()?.replaceSlice(from, to, insert, coalesceKey);
          },
          async onEvaluate(read) {
            let last: unknown;
            do {
              last = settled;
              await last;
            } while (last !== settled);
            const text = read ? read() : activeEditor()?.text();
            if (text !== undefined && phase.get() === "playing" && activeId === playingSceneId) {
              // The moves of a rail play at once.
              show(evaluate(text, activeId, !read, read && {}), text);
            }
          },
          playingScore: () => inlineSlidersInstance?.playingText(),
          liveSliders: () => (activeId === primarySceneId ? inlineSlidersInstance : null),
          onJumpOffset(offset, selectEnd, focus = true) {
            const ed = activeEditor();
            if (ed === undefined) return;
            ed.selectRange(offset, selectEnd ?? offset);
            if (focus) ed.focus();
          },
          onInsertSnippet(snippet) {
            activeEditor()?.insertSnippet(snippet);
          },
          onInsertItem(item: InsertPayload, keepFocus: boolean) {
            const ed = activeEditor();
            if (ed) mod.applySmartInsert(ed, ed.caret(), item, keepFocus);
          },
          getPlaying: () => nowPlaying,
          show,
          rebind,
          onPreview(code, isHydra) {
            if (isHydra) {
              previewHydra = code;
              stageHydra?.syncScore(hydraSrc());
              syncVizVisibility();
              return stageHydra?.render();
            }
            previewScore = code;
            showUnlockBanner = Boolean(
              code && phase.get() !== "playing" && audioState.get() !== "running",
            );
            syncEngineFramePlacement();
          },
          onMixerChange(master, orbits, muted, solo) {
            for (let i = 0; i < 16; i += 1) {
              orbitGains[i] = orbits[i];
              orbitMuted[i] = muted[i];
            }
            orbitSolo = solo;
            masterDock.setGain(master, false);
            prefs.masterMuted = masterDock.isMuted();
            if (!prefs.masterMuted) prefs.masterGain = master;
            savePrefs(prefs);
            pushMixerToEngine();
            toolsInstance?.onPerfMixer(master, orbitGains, orbitMuted, orbitSolo);
          },
          onUploadFiles(files) {
            void ingestFiles(files, true);
          },
          onClearSamples: clearSampleCache,
          onClearLogs() {
            logs.length = 0;
            warnCount.set(0);
          },
          onMidiClockCps: showTempo,
          isPlaying: () => phase.get() === "playing",
          isPlayingActiveScene: () => phase.get() === "playing" && activeId === playingSceneId,
          sendFrame: sendFireAndForget,
          askFrame: ask,
          setRecChunkSink(fn) {
            recChunkSink.fn = fn;
          },
          onToast: showToast,
          onLog: appendLog,
          onSetWebcamVideo(video) {
            activeWebcamVideo = video;
            stageHydra?.setWebcamVideo(video);
            syncVizVisibility();
          },
          onReplayPlay: sendScore,
          onReplayStop: () => void show(stop()),
          onReplaySlider(sliderId, value) {
            // Only the editor of the stage shows the sliders, and only for the score that plays.
            if (
              primarySceneId !== playingSceneId ||
              !inlineSlidersInstance?.setById(sliderId, value, true)
            ) {
              sendSlider(sliderId, value);
            }
          },
          onRenameScene(name) {
            activeScene().name = name;
            saveSet();
            renderSceneTabs();
            showToast(`Renamed to "${name}"`);
          },
          onPianoStatus(text, chord) {
            pianoChordSnippet = chord;
            pianoBar.hidden = text === null;
            pianoText.textContent = text ?? "";
            pianoInsertBtn.hidden = chord === null;
          },
          onAction: handleAction,
          onCloseSide: () => void setSide("closed"),
          onCloseBottom: () => void setBottom("closed"),
          onFocusEditor: () => activeEditor()?.focus(),
        },
      );
      if (inlineVizInstance !== null) toolsInstance.setInlineViz(inlineVizInstance);
      toolsInstance.setMetricsEnabled(prefs.showMetrics, latest.get(), phase.get() === "playing");
      toolsInstance.ensureIntelligenceCatalog((cat) => {
        intelCatalog = cat;
        scheduleLint();
        syncHoverAndDoc(null);
        activeEditor()?.retryAutocomplete();
      });
      scheduleLint();
      syncVisualConfig();
      return toolsInstance;
    })
    .catch((err) => {
      toolsPromise = null;
      throw err;
    });
  return toolsPromise;
}

if (prefs.showMetrics) void ensureTools();

function clearSampleCache(): void {
  sendFireAndForget((id) => ({ type: "clearSampleCache", id }));
  toolsInstance?.onSoundsUpdated();
  appendLog("Sample cache cleared");
  showToast("Sample cache cleared");
}

function applyDropInsert(target: Editor | undefined, offset: number, rawPayload: string): void {
  if (target !== undefined && toolsMod !== null && rawPayload) {
    toolsMod.applySmartInsert(target, offset, rawPayload, false);
  }
}

function jumpToError(): void {
  const pos = errorPos.get() ?? lintErr.get()?.pos;
  if (pos) editor?.jumpToLine(pos.line, pos.column);
}

let sideDockSeq = 0;
let bottomDockSeq = 0;
async function toggleDock(
  side: boolean,
  panel: SidePanelId | BottomPanelId,
  subTab?: "ref" | "sounds",
): Promise<void> {
  const seq = side ? ++sideDockSeq : ++bottomDockSeq;
  if (panel === "closed") {
    if (side) toolsInstance?.setSidePanel("closed");
    else toolsInstance?.setBottomPanel("closed");
  } else {
    const t = await ensureTools();
    if (seq !== (side ? sideDockSeq : bottomDockSeq)) return;
    const cur = side ? t.getSidePanel() : t.getBottomPanel();
    const next = cur === panel && (!subTab || subTab === t.getBrowserTab()) ? "closed" : panel;
    if (next !== "closed") workstationInstance?.ensurePanelNotInTree(next);
    if (side) t.setSidePanel(next as SidePanelId, subTab);
    else t.setBottomPanel(next as BottomPanelId);
  }
  workstationInstance?.syncDockSplitters();
}

const setSide = (panel: SidePanelId, subTab?: "ref" | "sounds") => toggleDock(true, panel, subTab);
const setBottom = (panel: BottomPanelId) => toggleDock(false, panel);

const workstationMod = import("./workstation.ts");
const toolsCssBoot = loadToolsStylesheet();

async function initWorkstation(): Promise<void> {
  if (workstationInstance !== null) return;
  let restoring = true;
  const [{ createWorkstation, mountLazyPanelTab, mountScenePane }] = await Promise.all([
    workstationMod,
    toolsCssBoot,
  ]);
  workstationInstance = createWorkstation({
    splitRoot,
    stageWrap,
    vizCanvas,
    vizSplitter,
    sideDock,
    sideHead,
    sideSplitter,
    bottomDock,
    bottomHead,
    bottomSplitter,
    activityRail,
    presetBar,
    getSet: () => set,
    getActiveSceneId: () => activeId,
    getPlayingSceneId: () => playingSceneId,
    onPrimarySceneChanged(sceneId) {
      if (restoring || sceneId === null || sceneId === primarySceneId) {
        syncVizVisibility();
        return;
      }
      const prev = sceneById(primarySceneId);
      if (prev && editor !== undefined) prev.text = editor.text();
      flushSet();
      primarySceneId = sceneId;
      if (playingSceneId === null || !secondaryEditors.has(activeId)) activate(sceneId);
      const next = sceneById(sceneId);
      if (next) loadSceneIntoEditor(next, next.id === playingSceneId);
      syncVizVisibility();
    },
    isPlaying: () => phase.get() === "playing",
    getEditor: activeEditor,
    editorOf: editorForScene,
    stageEditors,
    mountStageEditor,
    clearAutoEval,
    askFrame: ask,
    onPlay: sendScore,
    onStop: stopScore,
    onToast: showToast,
    onLog: appendLog,
    describeFailure,
    playAgain,
    getSidePanel: () => toolsInstance?.getSidePanel() ?? "closed",
    getBottomPanel: () => toolsInstance?.getBottomPanel() ?? "closed",
    onActivateScene: (id) => switchScene(id, true),
    onCloseScene: closeScene,
    onNewScene: createScene,
    onRenameScene: (id) => {
      switchScene(id);
      handleAction("scene:rename");
    },
    onToggleSide: setSide,
    onToggleBottom: setBottom,
    onOpenVizMode: () => {
      if (vizMode === "off") setVizMode("pianoroll");
    },
    onOpenSettings: () => void openSheet("settings"),
    onAction: handleAction,
    prefs,
    onLaneControl(action, lane, value) {
      sendFireAndForget((id) => ({ type: "lane", id, action, lane, value }));
      toolsInstance?.onPerfLane(action, lane, value);
    },
    onLaneChanged: () => toolsInstance?.onLanesUpdated(),
    modalHost,
    dropBanner,
    onCloseModal: () => toolsInstance?.closeSheet(),
    onCloseMenu: () => menuBarInstance?.close(),
    onEscapeZen() {
      if (!zenMode.get()) return false;
      if (toolsInstance?.closeZenOverlay()) workstationInstance?.syncDockSplitters();
      else setZen(false);
      return true;
    },
    onDropFiles: (files) => void ingestFiles(files),
    mountSecondaryScene: (sceneId, container) =>
      mountScenePane(
        sceneId,
        container,
        sceneById(sceneId),
        createEditorFactory,
        secondaryEditors,
        provideCompletions,
        editorHooks,
        (id, rewind) => {
          activate(id);
          sendScore(rewind);
        },
        (scene, text) => {
          clearStaleHash();
          activate(scene.id);
          if (setSceneText(scene, text)) workstationInstance?.refreshLabels();
          if (scene.id === primarySceneId && editor && editor.text() !== text) editor.setText(text);
          scheduleAutoSave();
          scheduleAutoEval(scene.id);
        },
        applyDropInsert,
        applyEditorPrefs,
        flushSet,
      ),
    mountPanelTab: (panelId, container, tabId) =>
      mountLazyPanelTab(
        panelId,
        container,
        tabId,
        ensureTools,
        () => workstationInstance,
        syncVisualConfig,
      ),
    getVisualsTabLabel: (tabId) => toolsInstance?.getVisualsTabLabel(tabId) ?? "visuals",
  });
  try {
    await workstationInstance.restored;
  } finally {
    restoring = false;
  }
  workstationInstance.focusScene(activeId);
}

const openSheet = (sheet: SheetId, focusField?: "theme" | "samples"): Promise<void> =>
  ensureTools().then((t) => t.openSheet(sheet, focusField));

// ── Multi-Scene Tab Strip ────────────────────────────────────────────────────

const setSceneText = (s: SceneItem, text: string): boolean => {
  const was = s.text !== s.savedText;
  s.text = text;
  if (prefs.autoSave && !s.setup) s.savedText = text;
  setDirty = true;
  return was !== (s.text !== s.savedText);
};

const saveSet = (): void => {
  setDirty = !saveStoredSet(set);
};

function renderSceneTabs(structural = false): void {
  if (structural) workstationInstance?.syncScenes();
  else workstationInstance?.refreshLabels();
}

function applyEditorPrefs(ed: Editor): void {
  ed.setLineNumbers(prefs.lineNumbers);
  ed.setMinimap(prefs.minimap && !zenMode.get());
  ed.setWordWrap(prefs.wordWrap);
  ed.setAutoSuggest(prefs.intellisense);
  ed.setVimEnabled(prefs.vim && !isMobileViewport(), prefs);
}

function syncEditorWidgets(showForScene = primarySceneId === playingSceneId): void {
  if (editor === undefined) return;
  editor.setBlockWidgets(
    showForScene && prefs.inlineViz ? (inlineVizInstance?.getBlockWidgets() ?? []) : [],
  );
  editor.setInlineWidgets(inlineSlidersInstance?.getEditorWidgets() ?? []);
  if (showForScene) inlineVizInstance?.paintBlockWidgets(editor.blockCanvas);
}

/** Shows an error of the engine, or clears it. */
function setError(text = "", place: Position | null = null): void {
  errorText.set(text);
  errorPos.set(place);
}

function loadSceneIntoEditor(scene: SceneItem, keepHighlights = false): void {
  primarySceneId = scene.id;
  setError();
  editor = workstationInstance?.stageEditor(scene) ?? editor;
  editor?.clearMark();
  editor?.setText(scene.text);
  editor?.setMiniLocations(sceneMiniLocations.get(scene.id) ?? null);
  if (!keepHighlights) editor?.setHighlights([]);
  syncEditorWidgets(keepHighlights);
  workstationInstance?.syncLanes(scene.text);
  scheduleLint(0);
}

function syncActiveText(): void {
  const ed = editorForScene(activeId);
  if (ed !== undefined) activeScene().text = ed.text();
}

function switchScene(id: number, fromDock = false): void {
  if (id === activeId) return;
  const target = sceneById(id);
  if (!target) return;
  if (id !== playingSceneId) clearAutoEval();
  clearStaleHash();
  syncActiveText();
  activate(target.id);
  setDirty = true;
  if (workstationInstance === null) {
    loadSceneIntoEditor(target, target.id === playingSceneId);
  } else if (!fromDock) {
    workstationInstance.focusScene(target.id);
  }
  flushSet();
  renderSceneTabs(false);
  toolsInstance?.onEditorChanged();
}

function createScene(name = "scene 1", text = "", lang?: ScoreLanguage, rewind = false): void {
  clearAutoEval();
  clearStaleHash();
  syncActiveText();
  const id = set.nextId++;
  const scene: SceneItem = {
    id,
    name: workstationInstance?.newName(name) ?? name,
    text,
    savedText: text,
    ...(lang && lang !== "strudel" ? { lang } : {}),
    ...(rewind && { rewind }),
  };
  set.scenes.push(scene);
  activate(id);
  if (workstationInstance === null) loadSceneIntoEditor(scene);
  saveSet();
  renderSceneTabs(true);
  toolsInstance?.onEditorChanged();
  activeEditor()?.focus();
}

function duplicateScene(): void {
  const cur = activeScene();
  createScene(cur.name, activeText(), cur.lang);
}

/** Closes the tab of a scene. Its score stays in the set, except `forGood`. */
function closeScene(id: number, forGood = false): void {
  if (id < 0) toolsInstance?.replayer.close();
  const scene = set.scenes.find((s) => s.id === id);
  if (!scene) return;
  clearAutoEval();
  clearStaleHash();
  flushSet();
  if (!forGood && !workstationInstance?.keepScene(scene)) return;
  // One scene is always open.
  if (!set.scenes[1]) createScene(undefined, "", scene.lang);
  const idx = set.scenes.indexOf(scene);
  set.scenes.splice(idx, 1);
  sceneMiniLocations.delete(id);
  if (activeId === id) {
    const next = set.scenes[idx] ?? set.scenes[idx - 1];
    activate(next.id);
    if (workstationInstance === null || id === primarySceneId) {
      loadSceneIntoEditor(next, next.id === playingSceneId);
    }
  }
  saveSet();
  workstationInstance?.tabClosed(scene);
  renderSceneTabs(true);
  toolsInstance?.onEditorChanged();
}

function stepScene(delta: number): void {
  const scenes = tabScenes();
  const idx = scenes.findIndex((s) => s.id === activeId);
  switchScene(scenes[(idx + delta + scenes.length) % scenes.length].id);
}

// ── Telemetry & HUD ──────────────────────────────────────────────────────────

let lastStatMs = 0;
let lastHudPhase: AppPhase | undefined;
let lastDotClass = "";
let lastTempoText = "";
let lastStatusText = "";

const statusOf = (p: AppPhase): string =>
  p === "stopping" ? "ringing out, stop again to cut" : /ing$/.test(p) ? p : "ready";

function setStatusText(text: string): void {
  if (text !== lastStatusText) {
    lastStatusText = text;
    statusEl.textContent = text;
  }
}

const narrowMedia = matchMedia("(max-width: 519px)");
const isNarrow = signal(narrowMedia.matches);
narrowMedia.addEventListener("change", (e) => {
  lastTempoText = "";
  isNarrow.set(e.matches);
});

function formatTempoText(cps: number, cycle: number): string {
  const bpm = cps * 240;
  if (isNarrow.get()) return `${Math.round(bpm)}bpm`;
  return `${bpm.toFixed(1)} bpm · ${cps.toFixed(2)} cps · cycle ${Math.max(0, cycle).toFixed(2)}`;
}

function updateHud(t: Telemetry): void {
  if (audioState.get() !== t.audio) {
    audioState.set(t.audio);
    if (phase.get() === "playing" && (t.audio === "suspended" || t.audio === "interrupted")) {
      showUnlockBanner = true;
    }
    syncEngineFramePlacement();
  }
  if (document.hidden) return;
  const p = phase.get();
  const isPlaying = p === "playing";
  const sounds = isPlaying || p === "stopping";
  const clockPlaying = isPlaying && t.playing === true;
  const now = performance.now();
  const hudDue = now - lastStatMs >= 160 || p !== lastHudPhase;
  masterDock.update(t.peak, t.peakL, t.peakR, t.lufs, t.audioTap, sounds, hudDue);
  if (!isNarrow.get()) renderOrbitChips(orbitStrip, t.orbitPeaks, sounds);
  toolsInstance?.onTelemetry(t, isPlaying);

  const cps = currentCps.get();
  const cycle = clockPlaying && t.cycle != null ? Math.max(0, t.cycle) : 0;

  if (clockPlaying) {
    const beatPos = (cycle * 4) % 4;
    const phaseInBeat = beatPos % 1;
    const isDown = beatPos < 0.35;
    const isHit = phaseInBeat < 0.32;
    const dotClass = isDown ? "pulse-dot is-downbeat" : isHit ? "pulse-dot is-beat" : "pulse-dot";
    if (dotClass !== lastDotClass) {
      lastDotClass = dotClass;
      stateDot.className = dotClass;
    }
  } else if (!isPlaying && lastDotClass !== "") {
    lastDotClass = "";
    stateDot.className = p === "broken" ? "pulse-dot is-broken" : "pulse-dot";
  }

  if (!hudDue) return;
  lastStatMs = now;
  lastHudPhase = p;

  setStatusText(t.audio !== "running" ? `audio ${t.audio}` : statusOf(p));

  const tempoText = formatTempoText(cps, cycle);
  if (tempoText !== lastTempoText) {
    lastTempoText = tempoText;
    tempoEl.textContent = tempoText;
  }
}

// ── Engine Message Loop ──────────────────────────────────────────────────────

let editor: Editor | undefined;

addEventListener("message", (event: MessageEvent<FromFrame>) => {
  if (event.origin !== ENGINE_ORIGIN || event.source !== frame.contentWindow) return;
  const data = event.data;
  switch (data.type) {
    case "frameReady":
      markFrameLoaded();
      if (lsGet("rustel.sampleSources.v1") || lsGet("rustel.hasLocalSamples")) {
        void loadToolsMod().then((m) =>
          m.hydrateSamples(ask, sendFireAndForget, () => toolsInstance?.onSoundsUpdated()),
        );
      }
      break;
    case "audioGesture":
      audioState.set(data.state);
      if (data.preview !== undefined) showUnlockBanner = data.preview;
      if (data.reset) {
        hasTelemetry = false;
        latest.set(null);
      }
      if (phase.get() === "playing" && data.state !== "running" && !data.tapped) {
        showUnlockBanner = true;
      }
      syncEngineFramePlacement();
      if (data.tapped) {
        void editorReady.then(() => {
          const p = phase.get();
          if (previewScore && p !== "playing") {
            return sendFireAndForget((id) => ({ type: "play", id, text: previewScore as string }));
          }
          if (
            p === "playing"
              ? data.reset || !latest.get()?.playing
              : p !== "booting" && p !== "stopping"
          ) {
            sendScore();
          }
        });
      }
      break;
    case "generation":
      highlightTracker?.adoptGeneration(data.generation, data.frame);
      forViz((v) => v.pruneFuture(data.generation, data.frame));
      toolsInstance?.onGeneration(data.generation, data.frame);
      break;
    case "telemetry":
      hasTelemetry = true;
      latest.set(data);
      toolsInstance?.onClock(data);
      if (phase.get() === "stopping" && !data.stopping) phase.set("ready");
      updateHud(data);
      if (phase.get() === "playing" && !document.hidden) {
        const { frame: f, sampleRate: sr, audioTap, audioTapL, audioTapR, slotTaps } = data;
        const isPlayingScene = primarySceneId === playingSceneId;
        inlineVizInstance?.updateFrame(f, sr, audioTap, slotTaps);
        if (isPlayingScene) {
          const hy = hydraOn();
          if (hy || activeWebcamVideo !== null) stageHydra?.render(audioTap);
          if (inlineVizInstance?.hasStageWidgets()) {
            inlineVizInstance.paintStage(vizCanvas);
          } else if (!hy && vizMode !== "off") {
            visualsInstance?.render(f, sr, audioTap, audioTapL, audioTapR);
          }
        }
        toolsInstance?.renderDetachedVisuals(f, sr, audioTap, audioTapL, audioTapR);
        if (editor !== undefined) {
          editor.setHighlights(
            isPlayingScene && prefs.highlights && highlightTracker !== null
              ? highlightTracker.active(f, sr)
              : [],
          );
          if (isPlayingScene) inlineVizInstance?.paintBlockWidgets(editor.blockCanvas);
        }
      } else if (previewHydra && !document.hidden) {
        stageHydra?.render(data.audioTap);
      }
      break;
    case "traces":
      highlightTracker?.push(data.events);
      inlineVizInstance?.pushTraces(data.events);
      void ensureTools().then((t) => t.onTraces(data.events));
      if (visualsInstance !== null) {
        visualsInstance.pushTraces(data.events);
      } else {
        for (let i = 0; i < data.events.length; i += 1) pendingTraces.push(data.events[i]);
        if (pendingTraces.length > 256) pendingTraces.splice(0, pendingTraces.length - 256);
      }
      break;
    case "catalogChanged":
    case "sampleStatus":
    case "sampleWaveform":
    case "scalesStatus":
    case "soundsReady":
      void ensureTools().then((tools) => tools.onSoundNews(data));
      break;
    case "recChunk":
      recChunkSink.fn?.(data.pcm, data.sampleRate);
      break;
    case "recovered": {
      if (data.kept) {
        toolsInstance?.greetMidi();
      } else {
        playingSceneId = null;
        phase.set("ready");
      }
      recovered.set(data);
      const msg = recoveryText(data.reason, data.kept);
      setError(msg);
      appendLog(msg, true);
      break;
    }
    case "fatal":
      clearTimeout(bannerTimer);
      showUnlockBanner = false;
      broken.set(data.error);
      phase.set("broken");
      setError(data.error);
      syncEngineFramePlacement();
      for (const answer of waiting.values()) answer(data);
      waiting.clear();
      break;
    default:
      waiting.get(data.id)?.(data);
      waiting.delete(data.id);
      break;
  }
});

// ── Transport & Evaluation ───────────────────────────────────────────────────

function failureOf(reply: FromFrame): Refusal {
  if (reply.type === "failed") {
    return Object.assign(new Error(reply.error), { position: reply.position });
  }
  return new Error(
    reply.type === "fatal" ? reply.error : "The engine frame sent an unexpected answer.",
  );
}

function describe(error: Refusal): string {
  const { position } = error;
  const msg = playerFacingError(error.message);
  return position === undefined ? msg : `${position.line}:${position.column} · ${msg}`;
}

function showTempo(cps: number): void {
  currentCps.set(cps);
  forViz((v) => v.setCps(cps));
}

const describeFailure = (reply: FromFrame): string => describe(failureOf(reply));

function handleDone(reply: FromFrame, evaluatedText?: string): number {
  if (reply.type !== "done") throw failureOf(reply);
  if (reply.cps !== undefined) {
    showTempo(reply.cps);
    toolsInstance?.onScoreTempo(reply.cps);
  }
  if (evaluatedText !== undefined) {
    scoreHasHydra =
      (stageHydra?.syncScore(evaluatedText) ??
        toolsMod?.hasHydraCalls(evaluatedText) ??
        /^\s*(?!\/\/).*(?:\binit(?:Hydra|Cam)\s*\(|\.out\s*\()/m.test(evaluatedText)) &&
      !/^\s*clearHydra\(/m.test(evaluatedText);
    toolsInstance?.syncDetachedHydraScore(evaluatedText);
    void ensureTools();
  }
  return reply.generation;
}

function clearStaleHash(): void {
  hashSyncSeq += 1;
  cancelHashSyncFn?.();
  if (location.hash.length > 1) {
    try {
      history.replaceState(null, "", location.pathname + location.search);
      localStorage.removeItem("rustel.selfHash");
    } catch {}
  }
}

function syncShareHash(delayMs?: number): void {
  if (activeScene().setup) return;
  const seq = ++hashSyncSeq;
  const text = wrappedText();
  void loadToolsMod().then((m) => {
    if (seq !== hashSyncSeq) return;
    cancelHashSyncFn = m.cancelScoreUrlSync;
    m.syncScoreUrl(text, wrappedText, delayMs);
  });
}

function clearAutoEval(): void {
  clearTimeout(autoEvalTimer);
  autoEvalTimer = undefined;
}

function scheduleAutoEval(ownerId: number): void {
  if (inlineSlidersInstance?.isRewriting() || !prefs.autoEvaluate || phase.get() !== "playing") {
    return;
  }
  if (playingSceneId === null && !activeScene().setup) playingSceneId = ownerId;
  if (ownerId !== playingSceneId) return;
  clearAutoEval();
  autoEvalTimer = setTimeout(() => {
    autoEvalTimer = undefined;
    if (!prefs.autoEvaluate || phase.get() !== "playing" || ownerId !== playingSceneId) return;
    const text = editorForScene(ownerId)?.text() ?? sceneById(ownerId)?.text;
    if (text !== undefined) {
      launch(ownerId, text, (now, turn) =>
        show(evaluate(now, ownerId, false, turn), now, ownerId, true),
      );
    }
  }, prefs.typingPauseMs);
}

/** A score waits for its sounds, but a replay does not. */
const firstTurn = (sceneId: number): Turn => ({
  sounds: sceneId < 0 || prefs.loadMode === "async" ? undefined : "wait",
});

async function runScore(
  type: "set" | "play",
  text: string,
  targetId = activeId,
  flash = true,
  { sounds, line, unit, reached } = firstTurn(targetId),
): Promise<number> {
  clearAutoEval();
  previewScore = previewHydra = null;
  // The score that plays stays the last evaluation while an update loads its sounds.
  const seq = sounds === "load" ? evalSeq : ++evalSeq;
  const myStop = stopSeq;
  const cur = sceneById(targetId) ?? activeScene();
  cur.text = editorForScene(cur.id)?.text() ?? text;
  const lang = workstationInstance?.languageOf(cur, text) ?? cur.lang;
  const code = wrapScoreLanguage(text, lang);
  const setup = workstationInstance?.prebakes.before();
  if (setup) {
    await setup;
    if (stopSeq !== myStop) throw new Error("superseded");
  }
  const reply = await ask((id) => ({ type, id, text: code, line, unit, sounds }));
  // Another set can have taken the id in the meantime.
  const idNow = () => (sceneById(cur.id) === cur ? cur.id : -1);
  if (reply.type === "waits") {
    if (sounds === "load") return 0;
    const tools = await ensureTools();
    if (seq !== evalSeq) throw new Error("superseded");
    if (type === "play" && phase.get() !== "playing") phase.set("loading");
    armUnlockBanner();
    tools.launch.keep(cur, text, (now, turn) =>
      show(runScore(type, now, targetId, flash, turn), now, targetId, !flash),
    );
    return 0;
  }
  if (reply.type !== "done" && phase.get() === "loading") phase.set("ready");
  if (reply.type === "done" && seq === evalSeq) {
    unshown = [reply, text, idNow()];
    showEvaluation();
  }
  await reached;
  const playingId = idNow();
  if (reply.type === "done" && type === "play" && stopSeq === myStop && phase.get() !== "broken") {
    playingSceneId = playingId;
    phase.set("playing");
  }
  if (seq !== evalSeq) {
    if (reply.type === "done") return reply.generation;
    throw failureOf(reply);
  }
  const gen = handleDone(reply, text);
  playingSceneId = playingId;
  const ed = editorForScene(playingId);
  const liveText = ed?.text();
  const editedDuringEval = liveText !== undefined && liveText !== text;
  if (editedDuringEval) {
    cur.text = liveText;
    if (prefs.autoSave) cur.savedText = liveText;
  } else {
    cur.text = cur.savedText = text;
  }
  workstationInstance?.syncMetadata(cur, lang);
  nowPlaying = { name: cur.name, text, lang, code };
  saveSet();
  workstationInstance?.syncPrimary();
  if (type === "play") {
    void ensureTools();
    pushMixerToEngine();
    armUnlockBanner();
  }
  toolsInstance?.onPerfEval(nowPlaying, type === "play");
  renderSceneTabs();
  if (flash && prefs.evalAnim !== "off") ed?.flashEval(prefs.evalAnim);
  if (cur.id === activeId && !editedDuringEval) syncShareHash(0);
  scheduleLint();
  syncVisualConfig();
  // The sliders that moved play already.
  if (editedDuringEval && liveText !== inlineSlidersInstance?.playingText()) {
    scheduleAutoEval(cur.id);
  }
  return gen;
}

const evaluate = (text: string, targetId = activeId, flash = true, turn?: Turn): Promise<number> =>
  runScore("set", text, targetId, flash, turn);

/** Sends an update of the score that plays on its launch line. Anything else goes out now. */
function launch(
  id: number,
  text: string,
  send: (text: string, turn?: Turn) => Promise<unknown>,
  rewind?: boolean,
): Promise<unknown> | undefined {
  clearAutoEval();
  const scene = sceneById(id);
  return toolsInstance && scene ? toolsInstance.launch.hold(scene, text, send, rewind) : send(text);
}

/** Plays the score of now again with a new setup, on its launch line. An update that waits takes
 * the setup with it. */
async function playAgain(): Promise<void> {
  if (phase.get() !== "playing") return;
  const scene = sceneById(playingSceneId ?? -1);
  const sent = toolsInstance && scene ? toolsInstance.launch.repeat(scene, again) : again("");
  if (sent === false) showToast("setup applied - the waiting update takes it");
  await sent;
}

const again = (_: string, turn?: Turn): Promise<void> => show(sendAgain(turn));

async function sendAgain(turn?: Turn): Promise<void> {
  if (!nowPlaying) return;
  const { name, lang } = nowPlaying;
  const sceneId = playingSceneId ?? -1;
  const { sounds, line, unit, reached } = turn ?? firstTurn(sceneId);
  const seq = evalSeq;
  const text = inlineSlidersInstance?.playingText() ?? nowPlaying.text;
  const code = wrapScoreLanguage(text, lang);
  const reply = await ask((id) => ({ type: "set", id, text: code, line, unit, sounds }));
  if (reply.type === "waits") {
    const scene = sceneById(sceneId);
    if (scene && sounds !== "load") toolsInstance?.launch.keep(scene, "", again);
    return;
  }
  if (reply.type !== "done") {
    const { message } = failureOf(reply);
    throw new Error(message === "superseded" ? message : `${name}: ${describeFailure(reply)}`);
  }
  if (seq !== evalSeq) return;
  unshown = [reply, text, sceneId];
  showEvaluation();
  await reached;
  if (seq === evalSeq) handleDone(reply, text);
}

/** Asks for a tap when a start finds the audio blocked. */
function armUnlockBanner(): void {
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => {
    if (/playing|loading/.test(phase.get()) && audioState.get() !== "running") {
      showUnlockBanner = true;
      syncEngineFramePlacement();
    }
  }, 180);
}

/** The first stop of a score lets its sound ring out, and the next one cuts it. */
async function stop(): Promise<void> {
  const tail = phase.get() === "playing" && audioState.get() === "running";
  clearAutoEval();
  previewScore = previewHydra = null;
  evalSeq += 1;
  stopSeq += 1;
  nowPlaying = null;
  clearTimeout(bannerTimer);
  showUnlockBanner = false;
  try {
    handleDone(await ask((id) => ({ type: "stop", id, tail })));
  } finally {
    playingSceneId = null;
    scoreHasHydra = false;
    if (phase.get() !== "broken") phase.set(tail ? "stopping" : "ready");
    pendingTraces.length = 0;
    highlightTracker?.clear();
    forViz((v) => v.clear());
    editor?.setHighlights([]);
    toolsInstance?.onPerfStop();
    lastDotClass = "";
    lastTempoText = formatTempoText(currentCps.get(), 0);
    tempoEl.textContent = lastTempoText;
    syncEngineFramePlacement();
    renderSceneTabs();
  }
}

async function allocations(): Promise<number> {
  const reply = await ask((id) => ({ type: "allocations", id }));
  if (reply.type !== "allocations") throw failureOf(reply);
  return reply.count;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ends with the last evaluation. */
let settled: Promise<unknown> | undefined;

function show<T>(task: Promise<T>, sent?: string, targetId = activeId, auto = false): Promise<T> {
  const seq = ++statusSeq;
  settled = task.catch(() => {});
  task.then(
    () => {
      if (seq !== statusSeq) return;
      setError();
      editorForScene(targetId)?.clearMark();
    },
    async (error: Refusal) => {
      // Give incomplete edits the same grace period as lint without delaying playback.
      if (auto && isMobileViewport()) {
        await wait(MOBILE_LINT_MS - prefs.typingPauseMs);
        if (editorForScene(targetId)?.text() !== sent) return;
      }
      if (seq !== statusSeq || error.message === "superseded") return;
      const { position } = error;
      setError(describe(error), position);
      const ed = editorForScene(targetId);
      if (ed !== undefined && position !== undefined && ed.text() === sent) {
        ed.mark(position.line, position.column);
      } else {
        ed?.clearMark();
      }
    },
  );
  return task;
}

/** Goes on with a score, in its new layout when the settings ask for a format. */
const afterFormat = <T>(id: number, next: () => T): T | Promise<void> =>
  workstationInstance?.formatOnSave(id)?.then(() => void next()) ?? next();

const sendScore = (rewind = false, targetId = activeId): Promise<unknown> | undefined => {
  const myStop = stopSeq;
  return afterFormat(targetId, () => (stopSeq === myStop ? sendText(rewind, targetId) : undefined));
};

function sendText(rewind: boolean, targetId: number): Promise<unknown> | undefined {
  if (phase.get() === "broken") {
    broken.set(null);
    phase.set("ready");
  }
  const text = textOf(targetId);
  const setup = workstationInstance?.applySetup(targetId);
  if (setup) return show(setup, text, targetId);
  if (toolsInstance?.replayer.playerPlays(targetId < 0)) return;
  if (phase.get() === "playing" && audioState.get() !== "running") {
    showUnlockBanner = true;
    syncEngineFramePlacement();
  }
  const joins =
    phase.get() === "playing" && !(rewind || sceneById(targetId)?.rewind) && latest.get()?.playing;
  return launch(
    targetId,
    text,
    (text, turn) =>
      show(runScore(joins ? "set" : "play", text, targetId, true, turn), text, targetId),
    !joins,
  );
}

/** Stops the sound, and with it a replay. */
function stopScore(): Promise<void> {
  const task = show(stop());
  toolsInstance?.replayer.release();
  return task;
}

const textOf = (id: number): string => editorForScene(id)?.text() ?? sceneById(id)?.text ?? "";
/** The score with the focus, and the code that plays it anywhere. */
const activeText = (): string => textOf(activeId);
const wrappedText = (): string => wrapScoreLanguage(activeText(), activeScene().lang);

async function ingestFiles(files: FileList, samplesOnly = false): Promise<void> {
  // The picker clears its live list as soon as the change handler returns.
  const picked = [...files];
  const { ingestFilesIntoStudio, ingestSamples } = await loadToolsMod();
  await (samplesOnly ? ingestSamples : ingestFilesIntoStudio)(picked, {
    askFrame: ask,
    sanitizeSet: sanitizeStoredSet,
    onCreateScene: createScene,
    onLoadSet(clean, file) {
      if (!workstationInstance?.keepSet(clean, file)) return;
      clearAutoEval();
      clearStaleHash();
      if (playingSceneId !== null && playingSceneId >= 0) playingSceneId = -1;
      set = clean;
      activeId = set.activeId;
      sceneMiniLocations.clear();
      loadSceneIntoEditor(activeScene());
      saveSet();
      renderSceneTabs(true);
      showToast(`Loaded set "${set.setName}"`);
    },
    onSoundsUpdated: () => toolsInstance?.onSoundsUpdated(),
    onLog: appendLog,
    onToast: showToast,
  });
}

// ── Menu Actions Dispatch ────────────────────────────────────────────────────

function setVizMode(mode: VisualMode): void {
  vizMode = mode;
  visualsInstance?.setMode(mode);
  if (mode !== "hydra") {
    prefs.vizMode = mode;
    savePrefs(prefs);
  }
  syncVisualConfig();
}

function updatePrefs(patch: Partial<UserPrefs>): void {
  const hasAny = (...keys: (keyof UserPrefs)[]) => keys.some((k) => patch[k] !== undefined);
  Object.assign(prefs, patch);
  savePrefs(prefs);
  if (patch.autoSave === true) {
    setDirty = true;
    flushSet(true);
  }
  if (patch.autoEvaluate === false) {
    clearAutoEval();
  } else if (patch.autoEvaluate === true && phase.get() === "playing" && playingSceneId !== null) {
    const txt = editorForScene(playingSceneId)?.text();
    if (txt !== undefined && txt !== nowPlaying?.text) scheduleAutoEval(playingSceneId);
  }
  if (patch.evalAnim !== undefined && patch.evalAnim !== "off") {
    editor?.flashEval(patch.evalAnim);
  }
  if (patch.theme !== undefined) applyThemeDom(prefs.theme);
  if (
    hasAny("lineNumbers", "minimap", "wordWrap", "intellisense", "vim", "vimrc", "vimClipboard")
  ) {
    eachEditor(applyEditorPrefs);
  }
  if (patch.inlineViz !== undefined) syncEditorWidgets();
  if (patch.autoEvaluate !== undefined) workstationInstance?.syncAutoEval(prefs.autoEvaluate);
  if (patch.laneControls !== undefined) workstationInstance?.syncLaneControls(prefs.laneControls);
  if (patch.vizBackdrop !== undefined) {
    syncVizVisibility();
  }
  if (hasAny("vizOpacity", "editorOpacity")) workstationInstance?.syncPicture();
  if (hasAny("showHeader", "showFooter", "showScope", "showMetrics")) {
    syncChromeVisibility();
    syncVisualConfig();
  }
  if (patch.showMetrics !== undefined) {
    if (prefs.showMetrics) {
      void ensureTools().then((t) =>
        t.setMetricsEnabled(true, latest.get(), phase.get() === "playing"),
      );
    } else {
      toolsInstance?.setMetricsEnabled(false);
      statusEl.hidden = false;
    }
  }
  if (hasAny("spectrumStyle", "scopeSamples")) {
    forViz((v) => {
      v.setSpectrumStyle(prefs.spectrumStyle);
      v.setScopeSamples(prefs.scopeSamples);
    });
    toolsInstance?.syncVisualPrefs(prefs.spectrumStyle, prefs.scopeSamples);
  }
  if (patch.masterMuted !== undefined && masterDock.isMuted() !== prefs.masterMuted) {
    masterDock.toggleMute();
  }
  if (patch.highlightFadeMs !== undefined) {
    highlightTracker?.setFadeMs(prefs.highlightFadeMs);
  }
  if (patch.highlights !== undefined && !prefs.highlights) {
    editor?.setHighlights([]);
  }
  const mix = hasAny("limiterOn", "limiterChar", "limiterBypass", "limiterMakeup", "masterMuted");
  if (mix || hasAny("limiterCeilingDb")) {
    pushMixerToEngine();
    if (mix) toolsInstance?.refreshMixer();
  }
}

function flipPref<K extends keyof UserPrefs>(key: K): void {
  updatePrefs({ [key]: !prefs[key] } as Partial<UserPrefs>);
}

function setZen(on: boolean): void {
  if (on && isMobileViewport()) return;
  if (zenMode.get() === on) return;
  zenMode.set(on);
  toolsInstance?.setZenHidden(on);
  if (on) showToast("Zen Mode (F11 or Esc to restore)");
  eachEditor((ed) => ed.setMinimap(prefs.minimap && !on));
  syncChromeVisibility();
  syncVisualConfig();
}

const FLIP_ACTIONS: Record<string, keyof UserPrefs> = {
  "view:linenumbers": "lineNumbers",
  "view:minimap": "minimap",
  "view:wordwrap": "wordWrap",
  "view:lanes": "laneControls",
  "view:visualizers": "inlineViz",
  "opt:autoeval": "autoEvaluate",
  "opt:intellisense": "intellisense",
  "chrome:header": "showHeader",
  "chrome:footer": "showFooter",
  "chrome:scope": "showScope",
  "chrome:metrics": "showMetrics",
};

const SHEET_ACTIONS: Record<string, SheetId> = {
  "edit:clear": "clear",
  "scene:rename": "rename",
  "transport:export-wav": "export",
  "opt:settings": "settings",
  "help:keys": "help",
  "help:about": "about",
};

const withTools = (fn: (t: StudioTools) => void) => () => void ensureTools().then(fn);

const ACTIONS: Record<string, () => void> = {
  "file:import-score": () => pickScore.click(),
  "file:import-midi": () => pickMidi.click(),
  "file:import-samples": () => pickSamples.click(),
  "file:import-set": () => pickSet.click(),
  "file:clear-samples": clearSampleCache,
  "edit:undo": () => activeEditor()?.undo(),
  "edit:redo": () => activeEditor()?.redo(),
  "edit:comment": () => activeEditor()?.toggleComment(),
  "edit:find": () => {
    if (toolsInstance) return toolsInstance.find.open();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    void ensureTools().then((t) => t.find.open());
  },
  "edit:autocomplete": withTools(() => activeEditor()?.openAutocomplete()),
  "edit:jump-error": jumpToError,
  "edit:slider": () => editor && inlineSlidersInstance?.focusNear(editor.caret(), editor.text()),
  "scene:new": () => createScene(),
  "scene:duplicate": duplicateScene,
  "scene:prev": () => stepScene(-1),
  "scene:next": () => stepScene(1),
  "scene:save": () => {
    const cur = activeScene();
    return afterFormat(cur.id, () => {
      cur.text = cur.savedText = textOf(cur.id);
      workstationInstance?.syncMetadata(cur, workstationInstance.languageOf(cur, cur.text));
      saveSet();
      renderSceneTabs();
      syncShareHash(0);
    });
  },
  "scene:rewind": () => {
    const cur = activeScene();
    cur.rewind = !cur.rewind;
    saveSet();
    renderSceneTabs();
    showToast(`Rewind on play ${cur.rewind ? "on" : "off"}`);
  },
  "transport:play": () => sendScore(false),
  "transport:rewind": () => sendScore(true),
  "transport:stop": stopScore,
  "transport:rec-perf": withTools((t) => t.toggleRecPerf()),
  "transport:rec-take": withTools((t) => t.toggleRecTake()),
  "transport:rec-sample": withTools((t) => t.toggleRecSample()),
  "opt:devices": withTools((t) => t.toggleDeviceDock()),
  "master:up": () => masterDock.nudgeDb(1),
  "master:down": () => masterDock.nudgeDb(-1),
  "master:reset": () => masterDock.setGain(1.0, true),
  "master:mute": () => updatePrefs({ masterMuted: !masterDock.isMuted() }),
  "view:piano": withTools((t) => t.togglePianoMode()),
  "view:zen": () => setZen(!zenMode.get()),
  "opt:themes": () => void openSheet("settings", "theme"),
  "opt:vim": () => {
    if (isMobileViewport()) return;
    flipPref("vim");
    editor?.focus();
  },
  "side:docs": () => void toggleDocs(),
  "panel:toggle": () =>
    void setBottom((toolsInstance?.getBottomPanel() ?? "closed") === "closed" ? "mixer" : "closed"),
  "viz:toggle": () => handleAction(vizMode === "off" ? "viz:pianoroll" : "viz:off"),
};

function handleAction(action: string, menu?: boolean): unknown {
  if (workstationInstance?.run(action, menu)) return;
  if (action === "opt:limiter") {
    updatePrefs({ limiterOn: !(prefs.limiterOn && !prefs.limiterBypass), limiterBypass: false });
  } else if (action in ACTIONS) return ACTIONS[action]();
  else if (action in FLIP_ACTIONS) flipPref(FLIP_ACTIONS[action]);
  else if (action in SHEET_ACTIONS) void openSheet(SHEET_ACTIONS[action]);
  else if (action.startsWith("theme:")) commitTheme(action.slice(6) as ThemeId);
  else if (action.startsWith("viz:")) {
    const mode = action.slice(4);
    if (mode === "backdrop") flipPref("vizBackdrop");
    else setVizMode(mode as VisualMode);
  } else if (action.startsWith("side:")) void setSide(action.slice(5) as SidePanelId);
  else if (action.startsWith("panel:")) void setBottom(action.slice(6) as BottomPanelId);
  else if (action.startsWith("lang:")) {
    const lang = action.slice(5) as ScoreLanguage;
    workstationInstance?.setLanguage(activeScene(), lang);
    setError();
    saveSet();
    renderSceneTabs();
    syncShareHash(0);
    scheduleLint(0);
    showToast(`Language: ${lang}`);
  } else void ensureTools().then((t) => t.run(action));
}

// Lazy menu-bar hydration on first click/tap (0 first-load bytes; leaves touch swipe scrolling unblocked)
menuBarEl.addEventListener("click", (e) => {
  if (menuBarInstance !== null) return;
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".menu-trigger");
  if (!btn) return;
  const idx = Number(btn.dataset.m ?? "0");
  const fromKey = e.detail === 0;
  void ensureTools().then(() => menuBarInstance?.open(idx, fromKey));
});

// ── UI Wire-Up & Global Shortcuts ────────────────────────────────────────────

// Keep the keyboard open so the error stays under the tap until click.
errorBtn.addEventListener("mousedown", (event) => event.preventDefault());
for (const [node, fn] of [
  [playBtn, () => sendScore(false)],
  [rewindBtn, () => sendScore(true)],
  [recBtn, withTools((t) => t.onRecBtnClick())],
  [stopBtn, stopScore],
  [vimToggleBtn, () => handleAction("opt:vim")],
  [errorBtn, jumpToError],
  [warnBadge, () => void setBottom("log")],
  [hudStats, () => void setBottom("memory")],
  [audioChip, withTools((t) => t.toggleDeviceDock("audio-out"))],
  [hudScene, () => handleAction("scene:rename")],
  [midiChip, withTools((t) => t.toggleDeviceDock("midi"))],
  [problemsChip, () => void setBottom("problems")],
  [orbitStrip, () => void setBottom("mixer")],
  [sideClose, () => void setSide("closed")],
  [bottomClose, () => void setBottom("closed")],
  [pianoInsertBtn, () => pianoChordSnippet && editor?.insertSnippet(pianoChordSnippet)],
] as const) {
  node.addEventListener("click", fn);
}

for (const picker of [pickScore, pickMidi, pickSamples, pickSet]) {
  picker.addEventListener("change", () => {
    if (picker.files && picker.files.length > 0) {
      void ingestFiles(picker.files, picker === pickSamples);
      picker.value = "";
    }
  });
}

async function toggleDocs(): Promise<void> {
  const ed = activeEditor();
  ed?.closeAutocomplete?.();
  const t = await ensureTools();
  await t.toggleDocsAt(ed?.text() ?? "", ed?.caret() ?? 0);
  workstationInstance?.syncDockSplitters();
}

// ── Boot Editor ──────────────────────────────────────────────────────────────

const editorHooks: EditorHooks = {
  onStop: stopScore,
  onAction: handleAction,
  onCommand: (cmd) => toolsInstance?.runExCommand(cmd) ?? null,
  onVimStatus(on, mode) {
    const shown = on && !isMobileViewport();
    vimToggleBtn.hidden = vimBadge.hidden = !shown;
    vimToggleBtn.setAttribute("aria-pressed", String(shown));
    vimBadge.textContent = `VIM ${mode.toUpperCase()}`;
    if (prefs.vim !== on && !isMobileViewport()) updatePrefs({ vim: on });
  },
};

/** Makes an editor for the stage. */
function mountStageEditor(parent: HTMLElement, text = ""): Editor {
  const created = (createEditorFactory as typeof CreateEditorFn)({
    parent,
    text,
    label: el("score-label").textContent ?? "Score",
    ...editorHooks,
    onPlay(rewind) {
      activate(primarySceneId);
      sendScore(rewind);
    },
    onChange(text) {
      clearStaleHash();
      const owner = sceneById(primarySceneId) ?? activeScene();
      if (!inlineSlidersInstance?.isRewriting()) activate(owner.id);
      if (setSceneText(owner, text)) renderSceneTabs();
      workstationInstance?.syncLanes(text);
      toolsInstance?.onEditorChanged();
      scheduleLint(isMobileViewport() ? MOBILE_LINT_MS : 260);
      scheduleAutoSave();
      scheduleAutoEval(owner.id);
    },
    onEdit(from, to, insertLen, history) {
      // The sliders, the highlights and the visuals follow the text of the score that plays.
      if (playingSceneId !== null && primarySceneId !== playingSceneId) return;
      const txt = created.text();
      if (inlineSlidersInstance?.onEdit(from, to, insertLen, txt, history)) {
        created.setInlineWidgets(inlineSlidersInstance.getEditorWidgets());
      }
      if (playingSceneId !== null) highlightTracker?.onEdit(from, to, insertLen);
      if (inlineVizInstance?.onEdit(from, to, insertLen, txt)) {
        if (prefs.inlineViz) created.setBlockWidgets(inlineVizInstance.getBlockWidgets());
        syncVisualConfig();
      }
    },
    onHover(offset) {
      syncHoverAndDoc(offset);
    },
    onTipClick(tip) {
      const { doc } = tip;
      if (doc) {
        void ensureTools()
          .then((t) => t.openDoc(doc))
          .then(() => workstationInstance?.syncDockSplitters());
      } else {
        void setBottom("problems");
      }
    },
    onStepSlider(dir) {
      return inlineSlidersInstance?.stepAtCaret(created.caret(), dir) ?? false;
    },
    onDropInsert(offset, rawPayload) {
      applyDropInsert(created, offset, rawPayload);
    },
    onCursor(line, col, _offset, selStart, selEnd) {
      cursorPos.textContent = `${line},${col}`;
      curSelStart = selStart;
      curSelEnd = selEnd;
      toolsInstance?.onCursorChanged();
      syncHoverAndDoc(null);
    },
  });
  stageEditors.push(created);
  created.setCompletionProvider(provideCompletions);
  applyEditorPrefs(created);
  return created;
}

const editorReady: Promise<Editor> = import("./editor.ts").then(async ({ createEditor }) => {
  createEditorFactory = createEditor;
  const fallbackText = editorHost.textContent ?? "";
  set = loadStoredSet(fallbackText);
  setLoaded = true;
  const selfHash = lsGet("rustel.selfHash") ?? "";
  if (location.hash.length > 1 && location.hash !== selfHash) {
    const ok = await Promise.all([loadToolsMod(), workstationMod])
      .then(([m, { linkName }]) =>
        m.applyScoreHash(location.hash, set, fallbackText, linkName, () => {
          showToast("Invalid or corrupt share link");
          clearStaleHash();
        }),
      )
      .catch(() => false);
    if (ok) saveStoredSet(set);
  }
  primarySceneId = activeId = set.activeId;
  // Older versions gave an empty scene a link too.
  if (activeScene().text.trim() === "") clearStaleHash();
  const created = mountStageEditor(editorHost, activeScene().text);
  editorHost.replaceChildren();
  editor = created;
  if (prefs.masterMuted && !masterDock.isMuted()) masterDock.toggleMute();
  await initWorkstation().catch(() => {});
  if (toolsPromise !== null) {
    await toolsPromise.catch(() => {});
    await Promise.resolve();
  }
  renderSceneTabs();
  refreshAllThemeConsumers();
  if (activeScene().lang) scheduleLint(0);
  phase.set("ready");
  await Promise.race([new Promise((r) => requestAnimationFrame(r)), wait(50)]);
  clearTimeout(bootFallback);
  appRoot.classList.remove("is-booting");
  appRoot.classList.add("is-revealed");
  setTimeout(() => appRoot.classList.remove("is-revealed"), 260);
  return created;
});
editorHost.addEventListener("focusin", () => void ensureTools(), { once: true });
const syncAllEditors = (): void => {
  if (editor !== undefined) {
    const p = sceneById(primarySceneId);
    if (p) p.text = editor.text();
  }
  for (const [sid, sec] of secondaryEditors) {
    const s = sceneById(sid);
    if (s) s.text = sec.text();
  }
};
const flushSet = (refreshUi = false, force = false): void => {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  saveDirtyAt = 0;
  if (!setLoaded || (!setDirty && !force)) return;
  syncAllEditors();
  let clearedDirty = false;
  if (prefs.autoSave) {
    for (const s of set.scenes) {
      if (s.savedText !== s.text) clearedDirty = true;
      s.savedText = s.text;
      workstationInstance?.noteSave(s);
    }
  }
  saveSet();
  if (refreshUi || clearedDirty) renderSceneTabs();
  if (refreshUi) syncShareHash(force ? 0 : undefined);
};
const scheduleAutoSave = (): void => {
  const now = performance.now();
  if (saveDirtyAt === 0) saveDirtyAt = now;
  clearTimeout(saveTimer);
  const wait = now - saveDirtyAt >= 400 ? 0 : 80;
  saveTimer = setTimeout(() => flushSet(true), wait);
};
window.addEventListener("beforeunload", () => flushSet(false, true));
window.addEventListener("blur", () => flushSet(true, true));
window.addEventListener("pagehide", () => {
  flushSet(false, true);
  toolsInstance?.midiPanic();
});
let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    flushSet(false, true);
  } else if (hiddenAt > 0 && Date.now() - hiddenAt > 1500) {
    hiddenAt = 0;
    if (phase.get() !== "playing") {
      audioState.set("suspended");
      syncEngineFramePlacement();
    }
  }
});
const bootFallback = setTimeout(() => appRoot.classList.remove("is-booting"), 1500);
editorReady.catch((error: Error) => {
  setError(`The editor does not load. ${error.message}`);
  appRoot.classList.remove("is-booting");
});

// ── Reactive Chrome Effects ──────────────────────────────────────────────────

let prevErrText = "";
effect(() => {
  const err = errorText.get();
  if (err !== prevErrText) {
    prevErrText = err;
    if (toolsMod !== null) scheduleLint(0);
  }
  const shown = err || lintErr.get()?.msg || "";
  errorBtn.hidden = !shown;
  errorBtn.textContent = shown && `✗ ${shown}`;
  toolsInstance?.readiness.refresh();
});

effect(() => {
  const w = warnCount.get();
  warnBadge.hidden = w === 0;
  warnBadge.textContent = `⚠ ${w}`;
});

let hasTelemetry = false;

effect(() => {
  const p = phase.get();
  const a = audioState.get();
  if (!hasTelemetry) {
    setStatusText(isNarrow.get() ? "tap ▶ play" : "Alt+Enter play · Alt+. stop · F1 help");
  } else if (a !== "running") {
    setStatusText(`audio ${a}`);
  } else if (p !== "playing") {
    setStatusText(statusOf(p));
  }
  toolsInstance?.syncMetricsPlaying(p === "playing", a);
});

effect(() => {
  const cps = currentCps.get();
  const playing = phase.get() === "playing";
  lastTempoText = formatTempoText(cps, 0);
  tempoEl.textContent = lastTempoText;
  toolsInstance?.onTransportChange(playing, cps);
});

effect(() => {
  const p = phase.get();
  const armed = engineArmed.get();
  const unavailable = p === "booting" || !armed;
  playBtn.disabled = unavailable;
  rewindBtn.disabled = unavailable;
  const sounds = !unavailable && /ing$/.test(p);
  stopBtn.disabled = !sounds;
  workstationInstance?.syncTransport(p === "playing", unavailable, sounds);
  playTag.textContent = p === "playing" ? "▶ eval" : "▶ play";
  stateWord.className = sounds ? `state-word ${p}` : "state-word";
  stateWord.textContent = sounds
    ? p.toUpperCase()
    : p === "broken"
      ? "ERROR"
      : p === "booting" || !armed
        ? "BOOT"
        : "STOPPED";
  if (p !== "playing") {
    stateDot.className = p === "broken" ? "pulse-dot is-broken" : "pulse-dot";
  }
  syncVizVisibility();
  syncEngineFramePlacement();
});

const bench: Bench = {
  async evaluate(text) {
    const current = await editorReady;
    current.setText(text);
    const sent = current.text();
    return show(evaluate(sent), sent);
  },
  async play(text) {
    const current = await editorReady;
    if (text !== undefined) current.setText(text);
    const sent = current.text();
    return show(runScore("play", sent), sent);
  },
  stop: stopScore,
  telemetry: () => latest.get(),
  recovery: () => recovered.get(),
  allocations,
};
window.__rustelBench = bench;
