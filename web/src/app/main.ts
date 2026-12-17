// Rustel Studio Webapp entry point.
// Pure terminal rustel studio shell (menu bar, pulsing header, multi-scene strip, editor,
// lazy studio tools, 2-row studio footer with stereo Master Dock + LUFS + mini scope),
// direct cross-origin iOS Safari audio unlock, visualizers, Web MIDI, share links, and WAV export.

import {
  type Bench,
  type FromFrame,
  type Position,
  type RawLintDiag,
  type Recovered,
  type Refusal,
  recoveryText,
  type Telemetry,
  type ToFrame,
  type TraceEvent,
  type WidgetInfo,
} from "../protocol.ts";
import type { CompletionProvider, createEditor as CreateEditorFn, Editor } from "./editor.ts";
import type { HighlightTracker } from "./highlights.ts";
import { MasterDockMeter, renderOrbitChips } from "./meter.ts";
import {
  defaultSet,
  extractScoreTitle,
  isMobileViewport,
  loadPrefs,
  loadStoredSet,
  playerFacingError,
  type SceneItem,
  type ScoreLanguage,
  type StoredSet,
  sanitizeSceneName,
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
import type { Workstation } from "./workstation.ts";

type ToolsMod = typeof import("./studio-tools.ts");
let toolsMod: ToolsMod | null = null;
const loadToolsMod = (): Promise<ToolsMod> => import("./studio-tools.ts");

const ENGINE_ORIGIN = __ENGINE_ORIGIN__;
const ANSWER_MS = 20_000;
const MAX_LOGS = 200;

type AppPhase = "booting" | "ready" | "playing" | "broken";

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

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
const problemBadge = el<HTMLButtonElement>("problem-badge");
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
const exporting = signal(false);
const warnCount = signal(0);
const zenMode = signal(false);
const audioState = signal<string>("idle");

const logs: string[] = [];
const localSounds: string[] = [];
const orbitGains = new Array<number>(16).fill(1.0);
const orbitMuted = new Array<boolean>(16).fill(false);
let orbitSolo = -1;

let set: StoredSet = defaultSet(editorHost.textContent ?? "");
let playingSceneId: number | null = null;
let primarySceneId = 1;
let setLoaded = false;
let setDirty = false;
let evalSeq = 0;
let statusSeq = 0;
let lastEvalText = "";
let cancelHashSyncFn: (() => void) | null = null;
const recChunkSink: { fn: ((pcm: Float32Array, sr: number) => void) | null } = { fn: null };
const secondaryEditors = new Map<number, Editor>();
let pianoChordSnippet: string | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saveDirtyAt = 0;
let autoEvalTimer: ReturnType<typeof setTimeout> | undefined;
let bannerTimer: ReturnType<typeof setTimeout> | undefined;
let showUnlockBanner = false;

const sceneById = (id: number): SceneItem | undefined => set.scenes.find((s) => s.id === id);

const editorForScene = (id: number): Editor | undefined =>
  id === primarySceneId ? editor : secondaryEditors.get(id);

function activeScene(): SceneItem {
  return sceneById(set.activeId) ?? set.scenes[0];
}

function activeEditor(): Editor | undefined {
  return editorForScene(set.activeId) ?? editor;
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
  if (editor !== undefined) fn(editor);
  for (const s of secondaryEditors.values()) fn(s);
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

const frameUrl = `${ENGINE_ORIGIN}/frame.html`;
const frame = document.createElement("iframe");
frame.id = "engine";
frame.title = "audio engine";
frame.allow = "cross-origin-isolated; autoplay";
frame.src = frameUrl;
frame.className = "engine-parked";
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
      if (!frame.src.includes("?")) frame.src = `${frameUrl}?${Date.now()}`;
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
  if (!frameLoaded || st === "running") {
    showUnlockBanner = false;
    clearTimeout(bannerTimer);
    frame.className = "engine-parked";
    return;
  }
  workstationInstance?.syncEngineOverlay();
  if (showUnlockBanner || (isPlaying && st === "interrupted")) {
    frame.className = "engine-wake";
    return;
  }
  frame.className = "engine-cover";
}

let nextId = 1;
const waiting = new Map<number, (reply: FromFrame) => void>();

function ask(build: (id: number) => ToFrame, transfer?: Transferable[]): Promise<FromFrame> {
  const reason = broken.get();
  if (reason !== null) return Promise.reject(new Error(reason));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error("The engine frame does not answer."));
    }, ANSWER_MS);
    waiting.set(id, (reply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    loaded.then(() => {
      const payload = build(id);
      if (transfer !== undefined) {
        frame.contentWindow?.postMessage(payload, ENGINE_ORIGIN, transfer);
      } else {
        frame.contentWindow?.postMessage(payload, ENGINE_ORIGIN);
      }
    });
  });
}

function sendFireAndForget(build: (id: number) => ToFrame): void {
  if (broken.get() !== null) return;
  const id = nextId++;
  void loaded.then(() => frame.contentWindow?.postMessage(build(id), ENGINE_ORIGIN));
}

const LIMIT_CHARS = ["clean", "punch", "warm", "hard"];
function pushMixerToEngine(): void {
  const master = masterDock.getGain();
  const effective = orbitGains.map((g, i) => {
    if (orbitSolo >= 0) return i === orbitSolo ? g : 0;
    return orbitMuted[i] ? 0 : g;
  });
  const charIdx = Math.max(0, LIMIT_CHARS.indexOf(prefs.limiterChar));
  const limitFlags =
    (prefs.limiterOn && !prefs.limiterBypass ? 1 : 0) |
    (charIdx << 1) |
    (prefs.limiterMakeup ? 8 : 0);
  sendFireAndForget((id) => ({
    type: "mixer",
    id,
    master,
    orbits: effective,
    limitFlags,
    limitCeiling: prefs.limiterCeilingDb,
  }));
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
    prefs.masterGain = gain;
    savePrefs(prefs);
    pushMixerToEngine();
  },
);
applyThemeDom(prefs.theme);
syncChromeVisibility();

// ── Visuals & Live Sliders ───────────────────────────────────────────────────

let highlightTracker: HighlightTracker | null = null;
let pendingHighlightGen: {
  gen: number;
  text: string;
  miniLocations?: [number, number][];
  sceneId: number;
} | null = null;
const sceneMiniLocations = new Map<number, Set<number>>();
let visualsInstance: VisualEngine | null = null;
let inlineVizInstance: InlineVizManager | null = null;
let stageHydra: HydraEngine | null = null;
let stageHydraCanvas: HTMLCanvasElement | null = null;
let activeWebcamVideo: HTMLVideoElement | null = null;
let pendingWidgets: { widgets: WidgetInfo[]; text: string } | null = null;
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
const hydraSrc = (): string => previewHydra ?? (lastEvalText || editor?.text() || "");

function ensureStageHydra(): void {
  if (stageHydra !== null || stageHydraCanvas !== null) return;
  const cv = document.createElement("canvas");
  cv.className = "viz-canvas";
  cv.setAttribute("aria-hidden", "true");
  stageWrap.insertBefore(cv, vizCanvas);
  stageHydraCanvas = cv;
  void import("./hydra.ts").then(({ HydraEngine: Cls }) => {
    stageHydra = new Cls(cv);
    stageHydra.syncScore(hydraSrc());
    stageHydra.setWebcamVideo(activeWebcamVideo);
    if (previewHydra) stageHydra.render();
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

function renderSliders(widgets: readonly WidgetInfo[]): void {
  inlineSlidersInstance?.renderFallbackBar(slidersBar, widgets, (sliderId, value) =>
    sendFireAndForget((id) => ({ type: "slider", id, sliderId, value })),
  );
}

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

let lintSeq = 0;

function runLintNow(): void {
  lintTimer = undefined;
  if (editor === undefined || toolsMod === null) return;
  const mod = toolsMod;
  const text = editor.text();
  const lang = activeScene().lang ?? "strudel";
  const seq = ++lintSeq;
  const apply = (wasm?: readonly RawLintDiag[]) => {
    if (editor === undefined) return;
    const res = mod.lintAndSyncChip(
      text,
      intelCatalog?.lint ?? null,
      errorText.get(),
      errorPos.get(),
      problemsChip,
      lang,
      wasm,
    );
    activeDiagnostics = res.diags;
    toolsInstance?.setDiagnostics(activeDiagnostics);
    editor.setOverlayPainter(
      activeDiagnostics.length > 0
        ? (m) => mod.paintDiagnosticSquiggles(m, activeDiagnostics)
        : null,
    );
    lintErr.set(res.summary);
  };
  if (lang === "strudel") apply();
  void ask((id) => ({ type: "lint", id, text, lang: mod.LANG_IDS[lang] }))
    .then((r) => {
      if (
        r.type === "linted" &&
        seq === lintSeq &&
        editor?.text() === text &&
        (activeScene().lang ?? "strudel") === lang
      ) {
        apply(r.diags);
      }
    })
    .catch(() => {});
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
      intelCatalog?.complete.refByName ?? null,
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
    sceneCount: set.scenes.length,
    sceneRewinds: Boolean(activeScene().rewind),
    sceneLang: activeScene().lang ?? "strudel",
    hasError: errorText.get() !== "" || lintErr.get() !== null,
  };
}

let pendingManualAc = false;
const provideCompletions: CompletionProvider = (text, caret, auto) => {
  if (intelCatalog && toolsInstance) return toolsInstance.completions(text, caret, auto);
  if (!auto) {
    pendingManualAc = true;
    void ensureTools();
  }
  return null;
};

function applyMiniLocations(
  sceneId: number,
  text: string,
  locs: [number, number][] | undefined,
): void {
  const starts = toolsMod?.findPlainStringsFromBytes(text, locs) ?? null;
  if (starts !== null) {
    sceneMiniLocations.set(sceneId, starts);
    if (sceneId === primarySceneId) editor?.setMiniLocations(starts);
  }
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
        onLiveValue(sliderId, value) {
          sendFireAndForget((id) => ({ type: "slider", id, sliderId, value }));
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
      if (pendingWidgets !== null) {
        inlineSlidersInstance.setWidgets(pendingWidgets.widgets, pendingWidgets.text);
        inlineVizInstance.setWidgets(pendingWidgets.widgets, pendingWidgets.text);
        syncEditorWidgets();
        renderSliders(pendingWidgets.widgets);
        pendingWidgets = null;
      }
      if (pendingHighlightGen !== null) {
        highlightTracker.setGeneration(pendingHighlightGen.gen, pendingHighlightGen.text);
        applyMiniLocations(
          pendingHighlightGen.sceneId,
          pendingHighlightGen.text,
          pendingHighlightGen.miniLocations,
        );
        pendingHighlightGen = null;
      }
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
          singleDock: () => workstationInstance?.singleDock() ?? false,
          getText: () => activeEditor()?.text() ?? "",
          getCaret: () => activeEditor()?.caret() ?? 0,
          getCps: () => currentCps.get(),
          getSceneCount: () => set.scenes.length,
          getSceneBytes: () => set.scenes.reduce((acc, s) => acc + s.text.length, 0),
          getActiveSceneName: () => activeScene().name,
          getTelemetry: () => latest.get(),
          getLogs: () => logs,
          getLocalSounds: () => localSounds,
          getMixerState: () => ({
            master: masterDock.getGain(),
            orbits: orbitGains,
            muted: orbitMuted,
            solo: orbitSolo,
          }),
          getPrefs: () => prefs,
          onUpdatePrefs: updatePrefs,
          onReplaceSlice(from, to, insert, liveEval, coalesceKey) {
            const ed = activeEditor();
            if (ed === undefined) return;
            if (!liveEval) {
              ed.replaceSlice(from, to, insert, coalesceKey);
            } else if (phase.get() === "playing" && set.activeId === playingSceneId) {
              const text = ed.text();
              show(evaluate(text), text);
            }
          },
          hasLiveSlider(from, to) {
            return (
              set.activeId === primarySceneId &&
              inlineSlidersInstance?.matchByRange(from, to) !== null
            );
          },
          onSliderLive(from, to, value, fine) {
            if (set.activeId !== primarySceneId) return false;
            const matched = inlineSlidersInstance?.matchByRange(from, to);
            return matched
              ? (inlineSlidersInstance?.setById(matched.id, value, true, fine) ?? false)
              : false;
          },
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
            if (ed !== undefined && toolsMod !== null) {
              toolsMod.applySmartInsert(ed, ed.caret(), item, keepFocus);
            }
          },
          async onFetchSampleCatalog() {
            try {
              const reply = await ask((id) => ({ type: "getSampleCatalog", id }));
              return reply.type === "sampleCatalog" ? reply.items : [];
            } catch {
              return [];
            }
          },
          playingText: () =>
            wrapScoreLanguage(lastEvalText, sceneById(playingSceneId ?? set.activeId)?.lang),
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
            prefs.masterGain = master;
            savePrefs(prefs);
            pushMixerToEngine();
            toolsInstance?.onPerfMixer(master, orbitGains, orbitMuted, orbitSolo);
          },
          onUploadFiles(files) {
            void ingestFiles(files);
          },
          onClearSamples: clearSampleCache,
          onClearLogs() {
            logs.length = 0;
            warnCount.set(0);
          },
          onMidiClockCps: (cps) => currentCps.set(cps),
          onMidiClockTransport(action) {
            if (action === "start" && phase.get() !== "playing") sendScore(true);
            else if (action === "stop" && phase.get() === "playing") void stopScore();
          },
          isPlaying: () => phase.get() === "playing",
          sendFrame: sendFireAndForget,
          uploadSample: uploadSampleToEngine,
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
          getLaneState: () =>
            workstationInstance?.getLaneState() ?? {
              lanes: [],
              muted: new Set<number>(),
              solo: -1,
            },
          onToggleLaneMute: (lane) => workstationInstance?.toggleLaneMute(lane),
          onToggleLaneSolo: (lane) => workstationInstance?.toggleLaneSolo(lane),
          onReplayEval(text, rewind) {
            const ed = activeEditor();
            if (!ed) return;
            ed.setText(text);
            const cur = activeScene();
            cur.text = cur.savedText = text;
            workstationInstance?.syncLanes(text);
            const task: Promise<unknown> =
              phase.get() === "playing" && !rewind
                ? evaluate(text, cur.id, false)
                : play(text, cur.id);
            show(task, text, cur.id);
          },
          onReplayStop: () => void stopScore(),
          onReplayLane(action, lane, value) {
            if (action === "clear") workstationInstance?.clearLaneControls(true);
            else sendFireAndForget((id) => ({ type: "lane", id, action, lane, value }));
          },
          onExportWav(seconds, filename, limiter) {
            void exportWav(seconds, filename, limiter);
          },
          onRenameScene(name) {
            activeScene().name = name;
            setDirty = !saveStoredSet(set);
            renderSceneTabs();
            showToast(`Renamed to "${name}"`);
          },
          onPianoStatus(text, chord) {
            pianoChordSnippet = chord;
            pianoBar.hidden = text === null;
            pianoText.textContent = text ?? "";
            pianoInsertBtn.hidden = chord === null;
          },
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
        if (pendingManualAc) {
          pendingManualAc = false;
          activeEditor()?.openAutocomplete();
        }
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
  sendFireAndForget((id) => ({ type: "clearSamples", id }));
  localSounds.length = 0;
  toolsInstance?.onSoundsUpdated();
  appendLog("Cleared loaded sample cache.");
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

async function toggleDock(
  side: boolean,
  panel: SidePanelId | BottomPanelId,
  subTab?: "ref" | "sounds",
): Promise<void> {
  if (panel === "closed") {
    if (side) toolsInstance?.setSidePanel("closed");
    else toolsInstance?.setBottomPanel("closed");
  } else {
    const t = await ensureTools();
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
  const [{ createWorkstation }] = await Promise.all([workstationMod, toolsCssBoot]);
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
    getScenes: () => set.scenes,
    getActiveSceneId: () => set.activeId,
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
      if (playingSceneId === null || !secondaryEditors.has(set.activeId)) {
        set.activeId = sceneId;
      }
      const next = sceneById(sceneId);
      if (next) loadSceneIntoEditor(next, next.id === playingSceneId);
      syncVizVisibility();
    },
    isPlaying: () => phase.get() === "playing",
    getEditor: activeEditor,
    onPlay: sendScore,
    onStop: stopScore,
    onToast: showToast,
    getSidePanel: () => toolsInstance?.getSidePanel() ?? "closed",
    getBottomPanel: () => toolsInstance?.getBottomPanel() ?? "closed",
    onActivateScene: (id) => switchScene(id, true),
    onCloseScene: closeScene,
    onNewScene: () => createScene(),
    onRenameScene: (id) => {
      switchScene(id);
      void openSheet("rename");
    },
    onToggleSide: setSide,
    onToggleBottom: setBottom,
    onOpenVizMode: () => {
      if (vizMode === "off") setVizMode("pianoroll");
    },
    onOpenSettings: () => void openSheet("settings"),
    onAction: handleAction,
    getAutoEval: () => prefs.autoEvaluate,
    getLaneControls: () => prefs.laneControls,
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
    mountSecondaryScene(sceneId, container) {
      const scene = sceneById(sceneId);
      const wrap = document.createElement("div");
      wrap.className = "editor";
      container.replaceChildren(wrap);
      if (!scene || createEditorFactory === null) return () => wrap.remove();
      const secondary = createEditorFactory({
        parent: wrap,
        text: scene.text,
        label: scene.name,
        onPlay(rewind) {
          set.activeId = scene.id;
          sendScore(rewind);
        },
        onStop: stopScore,
        onChange(text) {
          clearStaleHash();
          set.activeId = scene.id;
          const flipped = setSceneText(scene, text);
          if (scene.id === primarySceneId && editor && editor.text() !== text) editor.setText(text);
          if (flipped) workstationInstance?.refreshLabels();
          scheduleAutoSave();
          scheduleAutoEval(scene.id);
        },
        onDropInsert(offset, rawPayload) {
          applyDropInsert(secondary, offset, rawPayload);
        },
      });
      secondaryEditors.set(sceneId, secondary);
      applyEditorPrefs(secondary);
      secondary.setVimEnabled(prefs.vim && !isMobileViewport());
      secondary.setCompletionProvider(provideCompletions);
      return () => {
        if (secondaryEditors.get(sceneId) === secondary) {
          scene.text = secondary.text();
          flushSet();
          secondaryEditors.delete(sceneId);
        }
        secondary.destroy?.();
        wrap.remove();
      };
    },
    mountPanelTab(panelId, container, tabId) {
      let disposed = false;
      let innerCleanup: (() => void) | null = null;
      const loading = document.createElement("p");
      loading.className = "panel-muted";
      loading.textContent = "Loading panel...";
      container.replaceChildren(loading);
      void ensureTools().then((tools) => {
        if (disposed) return;
        innerCleanup = tools.mountPanelTab(
          panelId,
          container,
          () => {
            syncVisualConfig();
            workstationInstance?.refreshLabels();
          },
          tabId,
        );
        workstationInstance?.refreshLabels();
        workstationInstance?.syncDockSplitters();
      });
      return () => {
        disposed = true;
        innerCleanup?.();
      };
    },
    getVisualsTabLabel: (tabId) => toolsInstance?.getVisualsTabLabel(tabId) ?? "visuals",
  });
  await workstationInstance.restored;
  restoring = false;
  workstationInstance.focusScene(set.activeId);
}

const openSheet = (sheet: SheetId, focusField?: "theme"): Promise<void> =>
  ensureTools().then((t) => t.openSheet(sheet, focusField));

// ── Multi-Scene Tab Strip ────────────────────────────────────────────────────

const setSceneText = (s: SceneItem, text: string): boolean => {
  const was = s.text !== s.savedText;
  s.text = text;
  if (prefs.autoSave) s.savedText = text;
  setDirty = true;
  return was !== (s.text !== s.savedText);
};

function renderSceneTabs(structural = false): void {
  const cur = activeScene();
  const dirty = cur.text !== cur.savedText;
  const lg = cur.lang && cur.lang !== "strudel" ? ` [${cur.lang}]` : "";
  hudScene.textContent = `${set.setName} ▸ ${cur.name}${lg}${dirty ? " ●" : ""}`;
  hudScene.classList.toggle("is-dirty", dirty);
  if (workstationInstance !== null) {
    if (structural) workstationInstance.syncScenes();
    else workstationInstance.refreshLabels();
  }
}

function applyEditorPrefs(ed: Editor): void {
  ed.setLineNumbers(prefs.lineNumbers);
  ed.setMinimap(prefs.minimap && !zenMode.get());
  ed.setWordWrap(prefs.wordWrap);
  ed.setAutoSuggest(prefs.intellisense);
}

function syncEditorWidgets(showForScene = primarySceneId === playingSceneId): void {
  if (editor === undefined) return;
  editor.setBlockWidgets(showForScene ? (inlineVizInstance?.getBlockWidgets() ?? []) : []);
  editor.setInlineWidgets(showForScene ? (inlineSlidersInstance?.getEditorWidgets() ?? []) : []);
  if (showForScene) inlineVizInstance?.paintBlockWidgets(editor.blockCanvas);
}

function loadSceneIntoEditor(scene: SceneItem, keepHighlights = false): void {
  primarySceneId = scene.id;
  editor?.setText(scene.text);
  editor?.setMiniLocations(sceneMiniLocations.get(scene.id) ?? null);
  if (!keepHighlights) editor?.setHighlights([]);
  syncEditorWidgets(keepHighlights);
  workstationInstance?.syncLanes(scene.text);
  scheduleLint(0);
}

function syncActiveText(): void {
  const ed = activeEditor();
  if (ed !== undefined) activeScene().text = ed.text();
}

function syncVimBtn(on: boolean): void {
  const active = on && !isMobileViewport();
  vimToggleBtn.hidden = !active;
  vimToggleBtn.setAttribute("aria-pressed", String(active));
}

function switchScene(id: number, fromDock = false): void {
  if (id === set.activeId) return;
  const target = sceneById(id);
  if (!target) return;
  if (id !== playingSceneId) clearAutoEval();
  clearStaleHash();
  syncActiveText();
  set.activeId = target.id;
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

function createScene(name?: string, text = "", lang?: ScoreLanguage): void {
  clearAutoEval();
  clearStaleHash();
  syncActiveText();
  const id = set.nextId++;
  const scene: SceneItem = {
    id,
    name: name ?? `scene${id}`,
    text,
    savedText: text,
    ...(lang && lang !== "strudel" ? { lang } : {}),
  };
  set.scenes.push(scene);
  set.activeId = id;
  if (workstationInstance === null) loadSceneIntoEditor(scene);
  setDirty = !saveStoredSet(set);
  renderSceneTabs(true);
  toolsInstance?.onEditorChanged();
  activeEditor()?.focus();
}

function duplicateScene(): void {
  const cur = activeScene();
  createScene(`${cur.name}-copy`, activeEditor()?.text() ?? cur.text, cur.lang);
}

function closeScene(id: number): void {
  if (set.scenes.length <= 1) return;
  const idx = set.scenes.findIndex((s) => s.id === id);
  if (idx < 0) return;
  clearAutoEval();
  clearStaleHash();
  flushSet();
  const wasPlaying = playingSceneId === id;
  set.scenes.splice(idx, 1);
  sceneMiniLocations.delete(id);
  if (set.activeId === id) {
    const next = set.scenes[Math.max(0, idx - 1)];
    set.activeId = next.id;
    loadSceneIntoEditor(next, next.id === playingSceneId);
  }
  setDirty = !saveStoredSet(set);
  if (wasPlaying) {
    playingSceneId = null;
    void stopScore();
  }
  renderSceneTabs(true);
  toolsInstance?.onEditorChanged();
}

function stepScene(delta: number): void {
  if (set.scenes.length <= 1) return;
  const idx = set.scenes.findIndex((s) => s.id === set.activeId);
  const next = set.scenes[(idx + delta + set.scenes.length) % set.scenes.length];
  switchScene(next.id);
}

// ── Telemetry & HUD ──────────────────────────────────────────────────────────

let lastStatMs = 0;
let lastHudPlaying = false;
let lastDotClass = "";
let lastTempoText = "";
let lastStatusText = "";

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
  const isPlaying = phase.get() === "playing";
  const clockPlaying = isPlaying && t.playing === true;
  const now = performance.now();
  const hudDue = now - lastStatMs >= 160 || isPlaying !== lastHudPlaying;
  masterDock.update(t.peak, t.peakL, t.peakR, t.lufs, t.audioTap, isPlaying, hudDue);
  if (!isNarrow.get()) renderOrbitChips(orbitStrip, t.orbitPeaks, isPlaying);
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
    stateDot.className = phase.get() === "broken" ? "pulse-dot is-broken" : "pulse-dot";
  }

  if (!hudDue) return;
  lastStatMs = now;
  lastHudPlaying = isPlaying;

  setStatusText(t.audio !== "running" ? `audio ${t.audio}` : isPlaying ? "playing" : "ready");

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
            p === "ready" ||
            p === "broken" ||
            (p === "playing" && (data.reset || !latest.get()?.playing))
          ) {
            sendScore();
          }
        });
      }
      break;
    case "generation":
      highlightTracker?.adoptGeneration(data.generation, data.frame);
      forViz((v) => v.pruneFuture(data.generation, data.frame));
      toolsInstance?.pruneDetachedVisuals(data.generation, data.frame);
      break;
    case "telemetry":
      hasTelemetry = true;
      latest.set(data);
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
    case "traces": {
      highlightTracker?.push(data.events);
      inlineVizInstance?.pushTraces(data.events);
      toolsInstance?.pushDetachedTraces(data.events);
      if (visualsInstance !== null) {
        visualsInstance.pushTraces(data.events);
      } else {
        for (let i = 0; i < data.events.length; i += 1) pendingTraces.push(data.events[i]);
        if (pendingTraces.length > 256) pendingTraces.splice(0, pendingTraces.length - 256);
      }
      const t = latest.get();
      if (t !== null) toolsInstance?.scheduleMidiTraces(data.events, t.frame, t.sampleRate);
      for (const ev of data.events) {
        if (ev.log !== undefined) appendLog(ev.log, ev.log.includes("[query error]"));
        if (ev.ln !== undefined && prefs.laneControls && !document.hidden) {
          workstationInstance?.pulseLane(ev.ln);
        }
      }
      break;
    }
    case "sampleStatus": {
      const { sound, variant, state, detail } = data;
      toolsInstance?.onSampleStatus(sound, variant, state);
      if (state !== "loading") {
        appendLog(
          `Sample ${state}: ${sound}:${variant}${state === "failed" ? ` (${detail ?? "error"})` : ""}`,
          state === "failed",
        );
      }
      break;
    }
    case "sampleWaveform":
      toolsInstance?.onSampleWaveform(data.sound, data.variant, data.peaks, data.durationSecs);
      break;
    case "scalesStatus":
      if (data.loaded) appendLog(`Loaded ${data.count ?? 0} Tune.js microtonal scales.`);
      else if (data.error) appendLog(`Scale table error: ${data.error}`, true);
      break;
    case "recChunk":
      recChunkSink.fn?.(data.pcm, data.sampleRate);
      break;
    case "recovered": {
      if (!data.kept) {
        playingSceneId = null;
        phase.set("ready");
      }
      recovered.set(data);
      const msg = recoveryText(data.reason, data.kept);
      errorText.set(msg);
      appendLog(msg, true);
      break;
    }
    case "fatal":
      clearTimeout(bannerTimer);
      showUnlockBanner = false;
      broken.set(data.error);
      phase.set("broken");
      errorText.set(data.error);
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

function handleDone(reply: FromFrame, evaluatedText?: string, targetId = set.activeId): number {
  if (reply.type !== "done") throw failureOf(reply);
  if (reply.widgets !== undefined) {
    if (evaluatedText !== undefined) {
      inlineSlidersInstance?.setWidgets(reply.widgets, evaluatedText);
      if (inlineVizInstance !== null) {
        inlineVizInstance.setWidgets(reply.widgets, evaluatedText);
      } else if (reply.widgets.length > 0) {
        pendingWidgets = { widgets: reply.widgets, text: evaluatedText };
        void ensureTools();
      }
      syncEditorWidgets(targetId === primarySceneId);
    }
    renderSliders(reply.widgets);
  }
  if (reply.cps !== undefined) {
    currentCps.set(reply.cps);
    forViz((v) => v.setCps(reply.cps as number));
    toolsInstance?.setDetachedCps(reply.cps);
  }
  if (evaluatedText !== undefined) {
    scoreHasHydra = /^\s*(?!\/\/).*(?:\binit(?:Hydra|Cam)\s*\(|\.out\s*\()/m.test(evaluatedText);
    stageHydra?.syncScore(evaluatedText);
    toolsInstance?.syncDetachedHydraScore(evaluatedText);
    if (highlightTracker !== null && toolsMod !== null) {
      highlightTracker.setGeneration(reply.generation, evaluatedText);
      applyMiniLocations(targetId, evaluatedText, reply.miniLocations);
    } else {
      pendingHighlightGen = {
        gen: reply.generation,
        text: evaluatedText,
        miniLocations: reply.miniLocations,
        sceneId: targetId,
      };
      void ensureTools();
    }
  }
  return reply.generation;
}

function clearStaleHash(): void {
  cancelHashSyncFn?.();
  if (location.hash.length > 1) {
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch {}
  }
}

function syncShareHash(text: string): void {
  void loadToolsMod().then((m) => {
    cancelHashSyncFn = m.cancelScoreUrlSync;
    m.syncScoreUrl(text, () => activeEditor()?.text() ?? "");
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
  if (playingSceneId === null) playingSceneId = ownerId;
  if (ownerId !== playingSceneId) return;
  clearAutoEval();
  autoEvalTimer = setTimeout(() => {
    autoEvalTimer = undefined;
    if (!prefs.autoEvaluate || phase.get() !== "playing" || ownerId !== playingSceneId) return;
    const text = editorForScene(ownerId)?.text() ?? sceneById(ownerId)?.text;
    if (text !== undefined) show(evaluate(text, ownerId, false), text, ownerId, true);
  }, prefs.typingPauseMs);
}

function titleSceneName(text: string): string | null {
  const raw = extractScoreTitle(text);
  return raw !== null ? sanitizeSceneName(raw) : null;
}

/** Syncs a scene's tab name from its leading `@title` comment (matches rustel-studio scene_strip.rs). */
function syncSceneNameFromTitle(scene: SceneItem): boolean {
  if (!prefs.syncNameFromTitle) return false;
  const next = titleSceneName(scene.text);
  if (next === null || next === scene.name) return false;
  if (set.scenes.some((other) => other.id !== scene.id && other.name === next)) return false;
  scene.name = next;
  return true;
}

async function runScore(
  type: "set" | "play",
  text: string,
  targetId = set.activeId,
  flash = true,
): Promise<number> {
  clearAutoEval();
  previewScore = previewHydra = null;
  const seq = ++evalSeq;
  const cur = sceneById(targetId) ?? activeScene();
  cur.text = text;
  const code = wrapScoreLanguage(text, cur.lang);
  const reply = await ask((id) => ({ type, id, text: code }));
  if (reply.type === "done" && type === "play" && phase.get() !== "broken") {
    playingSceneId = cur.id;
    phase.set("playing");
  }
  if (seq !== evalSeq) {
    if (reply.type === "done") return reply.generation;
    throw failureOf(reply);
  }
  const gen = handleDone(reply, text, cur.id);
  playingSceneId = cur.id;
  lastEvalText = text;
  const ed = editorForScene(cur.id);
  const liveText = ed?.text();
  const editedDuringEval = liveText !== undefined && liveText !== text;
  if (editedDuringEval) {
    cur.text = liveText;
    if (prefs.autoSave) cur.savedText = liveText;
  } else {
    cur.text = cur.savedText = text;
  }
  syncSceneNameFromTitle(cur);
  setDirty = !saveStoredSet(set);
  workstationInstance?.syncPrimary();
  if (type === "play") {
    void ensureTools();
    pushMixerToEngine();
  }
  toolsInstance?.onPerfEval(cur.name, text, type === "play");
  renderSceneTabs();
  if (flash && prefs.evalAnim !== "off") ed?.flashEval(prefs.evalAnim);
  syncShareHash(cur.text);
  scheduleLint();
  syncVisualConfig();
  if (editedDuringEval && prefs.autoEvaluate && phase.get() === "playing") {
    scheduleAutoEval(cur.id);
  }
  return gen;
}

const evaluate = (text: string, targetId = set.activeId, flash = true): Promise<number> =>
  runScore("set", text, targetId, flash);

async function play(text: string, targetId = set.activeId): Promise<void> {
  await runScore("play", text, targetId);
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => {
    if (phase.get() === "playing" && audioState.get() !== "running") {
      showUnlockBanner = true;
      syncEngineFramePlacement();
    }
  }, 180);
}

async function stop(): Promise<void> {
  clearAutoEval();
  previewScore = previewHydra = null;
  evalSeq += 1;
  lastEvalText = "";
  clearTimeout(bannerTimer);
  showUnlockBanner = false;
  handleDone(await ask((id) => ({ type: "stop", id })));
  playingSceneId = null;
  scoreHasHydra = false;
  phase.set("ready");
  pendingTraces.length = 0;
  pendingHighlightGen = null;
  highlightTracker?.clear();
  forViz((v) => v.clear());
  toolsInstance?.clearDetachedVisuals();
  editor?.setHighlights([]);
  toolsInstance?.midiPanic();
  toolsInstance?.onPerfStop();
  lastDotClass = "";
  lastTempoText = formatTempoText(currentCps.get(), 0);
  tempoEl.textContent = lastTempoText;
  syncEngineFramePlacement();
  renderSceneTabs();
}

async function allocations(): Promise<number> {
  const reply = await ask((id) => ({ type: "allocations", id }));
  if (reply.type !== "allocations") throw failureOf(reply);
  return reply.count;
}

function mustEditor(): Editor {
  const ed = activeEditor();
  if (ed === undefined) throw new Error("The editor has not arrived.");
  return ed;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function show<T>(
  task: Promise<T>,
  sent?: string,
  targetId = set.activeId,
  auto = false,
): Promise<T> {
  const seq = ++statusSeq;
  task.then(
    () => {
      if (seq !== statusSeq) return;
      errorText.set("");
      errorPos.set(null);
      editorForScene(targetId)?.clearMark();
    },
    async (error: Refusal) => {
      // Give incomplete edits the same grace period as lint without delaying playback.
      if (auto && isMobileViewport()) {
        await wait(MOBILE_LINT_MS - prefs.typingPauseMs);
        if (editorForScene(targetId)?.text() !== sent) return;
      }
      if (seq !== statusSeq || error.message === "superseded") return;
      errorText.set(describe(error));
      const { position } = error;
      errorPos.set(position ?? null);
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

function sendScore(rewind = false): void {
  if (phase.get() === "broken") {
    broken.set(null);
    phase.set("ready");
  }
  if (phase.get() === "playing" && audioState.get() !== "running") {
    showUnlockBanner = true;
    syncEngineFramePlacement();
  }
  const targetId = set.activeId;
  const text = mustEditor().text();
  const shouldRewind = rewind || Boolean(sceneById(targetId)?.rewind);
  const task: Promise<unknown> =
    phase.get() === "playing" && !shouldRewind && latest.get()?.playing
      ? evaluate(text, targetId)
      : play(text, targetId);
  show(task, text, targetId);
}

const stopScore = (): Promise<void> => show(stop());

const focusedText = (): string => mustEditor().text();

const saveFile = (name: string, data: BlobPart, mime: string) =>
  void loadToolsMod().then((m) => m.downloadBlob(name, data, mime));

async function exportWav(
  seconds = 8,
  filename = "rustel-export.wav",
  limiter = true,
): Promise<void> {
  if (exporting.get()) return;
  exporting.set(true);
  try {
    await (await loadToolsMod()).runExportWav(
      seconds,
      filename,
      () =>
        ask((id) => ({
          type: "exportWav",
          id,
          text: wrapScoreLanguage(focusedText(), activeScene().lang),
          seconds,
          limiter,
        })),
      (r) => {
        throw failureOf(r as FromFrame);
      },
      showToast,
    );
  } catch (error) {
    errorText.set(describe(error as Refusal));
  } finally {
    exporting.set(false);
  }
}

async function copyShareLink(asMarkdown = false): Promise<void> {
  const text = focusedText();
  const label = extractScoreTitle(text) ?? activeScene().name;
  const msg = await loadToolsMod()
    .then((m) => m.shareScore(text, label, asMarkdown))
    .catch(() => "Could not build share URL");
  showToast(msg);
}

async function uploadSampleToEngine(
  sound: string,
  variant: number,
  name: string,
  bytes: ArrayBuffer,
): Promise<void> {
  try {
    await ask((id) => ({ type: "uploadSample", id, sound, variant, name, bytes }), [bytes]);
  } catch (error) {
    throw new Error(`Sample upload failed: ${describe(error as Refusal)}`);
  }
  if (!localSounds.includes(sound)) localSounds.push(sound);
  toolsInstance?.onSoundsUpdated();
}

async function ingestFiles(files: FileList): Promise<void> {
  const { ingestFilesIntoStudio } = await loadToolsMod();
  await ingestFilesIntoStudio(files, {
    onCreateScene: createScene,
    onLoadSet(setName, scenes) {
      clearAutoEval();
      clearStaleHash();
      if (playingSceneId !== null) void stopScore();
      set = {
        setName,
        activeId: scenes[0].id,
        nextId: Math.max(...scenes.map((s) => s.id), 1) + 1,
        scenes: scenes.map((s) => ({
          id: s.id,
          name: s.name,
          text: s.text,
          savedText: s.text,
          ...(s.lang && s.lang !== "strudel" ? { lang: s.lang } : {}),
        })),
      };
      sceneMiniLocations.clear();
      loadSceneIntoEditor(activeScene());
      saveStoredSet(set);
      renderSceneTabs(true);
      showToast(`Loaded set "${set.setName}"`);
    },
    onUploadSample: uploadSampleToEngine,
    onLog: appendLog,
    onToast: showToast,
    onError: (msg) => errorText.set(msg),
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
    if (txt !== undefined && txt !== lastEvalText) scheduleAutoEval(playingSceneId);
  }
  if (patch.evalAnim !== undefined && patch.evalAnim !== "off") {
    editor?.flashEval(patch.evalAnim);
  }
  if (patch.theme !== undefined) applyThemeDom(prefs.theme);
  if (hasAny("lineNumbers", "minimap", "wordWrap", "intellisense")) eachEditor(applyEditorPrefs);
  if (patch.autoEvaluate !== undefined) workstationInstance?.syncAutoEval(prefs.autoEvaluate);
  if (patch.laneControls !== undefined) workstationInstance?.syncLaneControls(prefs.laneControls);
  if (patch.vim !== undefined) {
    if (isMobileViewport()) prefs.vim = false;
    syncVimBtn(prefs.vim);
    eachEditor((ed) => ed.setVimEnabled(prefs.vim));
  }
  if (patch.vizBackdrop !== undefined) {
    syncVizVisibility();
  }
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
  if (
    hasAny(
      "limiterOn",
      "limiterCeilingDb",
      "limiterChar",
      "limiterBypass",
      "limiterMakeup",
      "masterMuted",
    )
  ) {
    pushMixerToEngine();
    if (patch.limiterOn !== undefined) toolsInstance?.refreshMixer();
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
  "opt:autoeval": "autoEvaluate",
  "opt:intellisense": "intellisense",
  "opt:limiter": "limiterOn",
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
  "file:export-scene": () => {
    const cur = activeScene();
    const ext = cur.lang ?? "strudel";
    saveFile(`${cur.name}.${ext}`, editor?.text() ?? cur.text, "text/plain");
    showToast(`Exported ${cur.name}.${ext}`);
  },
  "file:export-set": () => {
    if (editor !== undefined) activeScene().text = editor.text();
    saveFile(`${set.setName}.rustel-set.json`, JSON.stringify(set, null, 2), "application/json");
    showToast(`Exported set "${set.setName}"`);
  },
  "file:share": () => void copyShareLink(false),
  "file:share-md": () => void copyShareLink(true),
  "file:clear-samples": clearSampleCache,
  "edit:undo": () => activeEditor()?.undo(),
  "edit:redo": () => activeEditor()?.redo(),
  "edit:comment": () => activeEditor()?.toggleComment(),
  "edit:format": () => workstationInstance?.formatActive(),
  "edit:find": () => {
    if (toolsInstance) return toolsInstance.openFind();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    void ensureTools().then((t) => t.openFind());
  },
  "edit:autocomplete": withTools(() => activeEditor()?.openAutocomplete()),
  "edit:jump-error": jumpToError,
  "scene:new": () => createScene(),
  "scene:duplicate": duplicateScene,
  "scene:close": () => closeScene(set.activeId),
  "scene:prev": () => stepScene(-1),
  "scene:next": () => stepScene(1),
  "scene:rewind": () => {
    const cur = activeScene();
    cur.rewind = !cur.rewind;
    setDirty = !saveStoredSet(set);
    renderSceneTabs();
    showToast(`Rewind on play ${cur.rewind ? "on" : "off"}`);
  },
  "transport:play": () => sendScore(false),
  "transport:rewind": () => sendScore(true),
  "transport:stop": stopScore,
  "transport:rec-perf": withTools((t) => t.toggleRecPerf()),
  "transport:rec-take": withTools((t) => t.toggleRecTake()),
  "transport:rec-sample": withTools((t) => t.toggleRecSample()),
  "opt:devices": withTools((t) => t.openDeviceDock("audio-out")),
  "master:up": () => masterDock.nudgeDb(1),
  "master:down": () => masterDock.nudgeDb(-1),
  "master:reset": () => masterDock.setGain(1.0, true),
  "master:mute": () => updatePrefs({ masterMuted: !masterDock.isMuted() }),
  "view:piano": withTools((t) => t.togglePianoMode()),
  "view:zen": () => setZen(!zenMode.get()),
  "view:reset-layout": () => workstationInstance?.resetLayout(),
  "opt:themes": () => void openSheet("settings", "theme"),
  "opt:vim": () => {
    if (isMobileViewport()) return;
    flipPref("vim");
    editor?.focus();
  },
  "side:docs": () => void toggleDocs(),
  "side:toggle": () =>
    void setSide((toolsInstance?.getSidePanel() ?? "closed") === "closed" ? "reference" : "closed"),
  "panel:toggle": () =>
    void setBottom((toolsInstance?.getBottomPanel() ?? "closed") === "closed" ? "mixer" : "closed"),
  "pane:split": () => workstationInstance?.splitRight(),
  "pane:hop": () => workstationInstance?.hopPane(),
  "viz:toggle": () => handleAction(vizMode === "off" ? "viz:pianoroll" : "viz:off"),
  "viz:tab": () => workstationInstance?.toggleVisualsPane(),
};

function handleAction(action: string): void {
  if (action in ACTIONS) ACTIONS[action]();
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
    const cur = activeScene();
    const lang = action.slice(5) as ScoreLanguage;
    cur.lang = lang === "strudel" ? undefined : lang;
    errorText.set("");
    errorPos.set(null);
    saveStoredSet(set);
    renderSceneTabs();
    scheduleLint(0);
    showToast(`Language: ${lang}`);
  }
}

// Lazy menu-bar hydration on first click/tap (0 first-load bytes; leaves touch swipe scrolling unblocked)
menuBarEl.addEventListener("click", (e) => {
  if (menuBarInstance !== null) return;
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".menu-trigger");
  if (!btn) return;
  const idx = Number(btn.dataset.m ?? "0");
  void ensureTools().then(() => menuBarInstance?.open(idx));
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
  [problemBadge, jumpToError],
  [errorBtn, jumpToError],
  [warnBadge, () => void setBottom("log")],
  [hudStats, () => void setBottom("memory")],
  [audioChip, withTools((t) => t.toggleDeviceDock("audio-out"))],
  [hudScene, () => void openSheet("rename")],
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
      void ingestFiles(picker.files);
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

const editorReady: Promise<Editor> = import("./editor.ts").then(async ({ createEditor }) => {
  createEditorFactory = createEditor;
  const fallbackText = editorHost.textContent ?? "";
  set = loadStoredSet(fallbackText);
  setLoaded = true;
  let selfHash = "";
  try {
    selfHash = localStorage.getItem("rustel.selfHash") ?? "";
  } catch {}
  if (location.hash.length > 1 && location.hash !== selfHash) {
    const ok = await loadToolsMod()
      .then((m) =>
        m.applyScoreHash(
          location.hash,
          set,
          fallbackText,
          titleSceneName,
          syncSceneNameFromTitle,
          () => {
            showToast("Invalid or corrupt share link");
            clearStaleHash();
          },
        ),
      )
      .catch(() => false);
    if (ok) saveStoredSet(set);
  }
  primarySceneId = set.activeId;
  const initialText = activeScene().text;
  const created = createEditor({
    parent: editorHost,
    text: initialText,
    label: el("score-label").textContent ?? "Score",
    onPlay(rewind) {
      set.activeId = primarySceneId;
      sendScore(rewind);
    },
    onStop: stopScore,
    onChange(text) {
      clearStaleHash();
      const owner = sceneById(primarySceneId) ?? activeScene();
      if (!inlineSlidersInstance?.isRewriting()) set.activeId = owner.id;
      if (setSceneText(owner, text)) renderSceneTabs();
      workstationInstance?.syncLanes(text);
      toolsInstance?.onEditorChanged();
      scheduleLint(isMobileViewport() ? MOBILE_LINT_MS : 260);
      scheduleAutoSave();
      scheduleAutoEval(owner.id);
    },
    onEdit(from, to, insertLen) {
      const txt = created.text();
      if (inlineSlidersInstance?.onEdit(from, to, insertLen, txt)) {
        created.setInlineWidgets(inlineSlidersInstance.getEditorWidgets());
      }
      if (primarySceneId === playingSceneId) {
        if (pendingHighlightGen?.sceneId === primarySceneId) pendingHighlightGen = null;
        highlightTracker?.onEdit(from, to, insertLen);
      }
      if (
        (playingSceneId === null || primarySceneId === playingSceneId) &&
        inlineVizInstance?.onEdit(from, to, insertLen, txt)
      ) {
        created.setBlockWidgets(inlineVizInstance.getBlockWidgets());
        syncVizVisibility();
      }
    },
    onHover(offset) {
      syncHoverAndDoc(offset);
    },
    onTipClick(tip) {
      if (tip.docName) {
        void ensureTools()
          .then((t) => t.openDocByName(tip.docName as string))
          .then(() => workstationInstance?.syncDockSplitters());
      } else {
        void setBottom("problems");
      }
    },
    onStepSlider(dir, fine) {
      return inlineSlidersInstance?.stepAtCaret(created.caret(), dir, fine) ?? false;
    },
    onDropInsert(offset, rawPayload) {
      applyDropInsert(editor, offset, rawPayload);
    },
    onCursor(line, col, _offset, selStart, selEnd) {
      cursorPos.textContent = `${line},${col}`;
      curSelStart = selStart;
      curSelEnd = selEnd;
      toolsInstance?.onCursorChanged();
      syncHoverAndDoc(null);
    },
    onVimStatus(st) {
      const en = st.enabled && !isMobileViewport();
      syncVimBtn(en);
      vimBadge.hidden = !en;
      vimBadge.textContent = `VIM ${st.mode.toUpperCase()}`;
      if (prefs.vim !== en) {
        prefs.vim = en;
        savePrefs(prefs);
      }
    },
    onCommand: (cmd) =>
      toolsInstance?.runExCommand(cmd, {
        text: () => created.text(),
        replaceSlice: (f, t, ins) => created.replaceSlice(f, t, ins),
        setCps: (cps) => {
          currentCps.set(cps);
          clearStaleHash();
        },
        play: () => sendScore(false),
        commitTheme,
        setViz: setVizMode,
        toggleZen: () => handleAction("view:zen"),
        saveScene: () => {
          const cur = activeScene();
          cur.text = cur.savedText = created.text();
          syncSceneNameFromTitle(cur);
          saveStoredSet(set);
          renderSceneTabs();
          return cur.name;
        },
        share: (md) => void copyShareLink(md),
        exportWav: (secs) => void exportWav(secs),
      }) ?? null,
  });
  editorHost.replaceChildren();
  editor = created;
  created.setCompletionProvider(provideCompletions);
  applyEditorPrefs(created);
  if (prefs.masterMuted && !masterDock.isMuted()) masterDock.toggleMute();
  const vimOn = prefs.vim && !isMobileViewport();
  syncVimBtn(vimOn);
  if (vimOn) created.setVimEnabled(true);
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
const flushSet = (refreshUi = false, force = false): void => {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  saveDirtyAt = 0;
  if (!setLoaded || (!setDirty && !force)) return;
  if (editor !== undefined) {
    const pScene = sceneById(primarySceneId);
    if (pScene) pScene.text = editor.text();
  }
  for (const [sid, sec] of secondaryEditors) {
    const sScene = sceneById(sid);
    if (sScene) sScene.text = sec.text();
  }
  let clearedDirty = false;
  if (prefs.autoSave) {
    for (const s of set.scenes) {
      if (s.savedText !== s.text) clearedDirty = true;
      s.savedText = s.text;
      if (syncSceneNameFromTitle(s)) clearedDirty = true;
    }
  }
  if (saveStoredSet(set)) setDirty = false;
  if (refreshUi || clearedDirty) renderSceneTabs();
  if (refreshUi) syncShareHash(activeEditor()?.text() ?? activeScene().text);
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
  errorText.set(`The editor does not load. ${error.message}`);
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
  const lint = err === "" ? lintErr.get() : null;
  const shown = err || lint?.msg || "";
  const ok = shown === "";
  errorBtn.hidden = ok;
  errorBtn.textContent = ok ? "" : `✗ ${shown}`;
  const count = err ? 1 : (lint?.count ?? 0);
  const narrow = isNarrow.get();
  problemBadge.className = ok ? "go-chip is-ok" : "go-chip is-err";
  problemBadge.textContent = ok
    ? narrow
      ? "✓"
      : "✓ ready"
    : narrow
      ? "✗"
      : `✗ ${count} problem${count === 1 ? "" : "s"}`;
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
    setStatusText("ready");
  }
  toolsInstance?.syncMetricsPlaying(p === "playing", a);
});

effect(() => {
  const cps = currentCps.get();
  lastTempoText = formatTempoText(cps, 0);
  tempoEl.textContent = lastTempoText;
  toolsInstance?.onTransportChange(phase.get() === "playing", cps);
});

effect(() => {
  const p = phase.get();
  const armed = engineArmed.get();
  const unavailable = p === "booting" || !armed;
  playBtn.disabled = unavailable;
  rewindBtn.disabled = unavailable;
  stopBtn.disabled = unavailable || p !== "playing";
  workstationInstance?.syncTransport(p === "playing", unavailable);
  playTag.textContent = p === "playing" ? "▶ eval" : "▶ play";
  stateWord.className = p === "playing" ? "state-word playing" : "state-word";
  stateWord.textContent =
    p === "playing"
      ? "PLAYING"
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
    return show(play(sent), sent);
  },
  stop: stopScore,
  telemetry: () => latest.get(),
  recovery: () => recovered.get(),
  allocations,
};
window.__rustelBench = bench;
