// Rustel Studio Webapp entry point.
// Pure terminal rustel studio shell (menu bar, pulsing header, multi-scene strip, editor,
// lazy studio tools, 2-row studio footer with stereo Master Dock + LUFS + mini scope),
// direct cross-origin iOS Safari audio unlock, visualizers, Web MIDI, share links, and WAV export.

import {
  type Bench,
  type FromFrame,
  type Position,
  type Recovered,
  type Refusal,
  recoveryText,
  type Telemetry,
  type ToFrame,
  type TraceEvent,
  type WidgetInfo,
} from "../protocol.ts";
import type { createEditor as CreateEditorFn, Editor } from "./editor.ts";
import type {
  convertByteRangesToUtf16 as ConvertByteRangesFn,
  HighlightTracker,
} from "./highlights.ts";
import { MasterDockMeter, renderOrbitChips } from "./meter.ts";
import {
  downloadBlob,
  extractScoreTitle,
  loadPrefs,
  loadStoredSet,
  playerFacingError,
  type SceneItem,
  type StoredSet,
  sanitizeSceneName,
  savePrefs,
  saveStoredSet,
  type ThemeId,
  type UserPrefs,
} from "./share.ts";
import { effect, signal } from "./signals.ts";
import type {
  BottomPanelId,
  CompletionCatalog,
  computeCompletions as ComputeCompletionsFn,
  computeSmartInsertion as ComputeSmartInsertionFn,
  HydraEngine,
  InlineSliderManager,
  InlineVizManager,
  InsertPayload,
  LintCatalog,
  LintDiagnostic,
  lintScore as LintScoreFn,
  MenuState,
  MidiBridge,
  MidiDeviceInfo,
  MidiState,
  paintDiagnosticSquiggles as PaintSquigglesFn,
  resolveHoverTarget as ResolveHoverTargetFn,
  SheetId,
  SidePanelId,
  StudioMenuBar,
  StudioTools,
  VisualEngine,
  VisualMode,
} from "./studio-tools.ts";
import type { Workstation } from "./workstation.ts";

const ENGINE_ORIGIN = __ENGINE_ORIGIN__;
const ANSWER_MS = 20_000;
const MAX_LOGS = 200;

type AppPhase = "booting" | "ready" | "playing" | "broken";

function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`The page has no element ${id}.`);
  return found as T;
}

const appRoot = el("app");
const menuRow = el("menu-row");
const menuBarEl = el("menu-bar");
const presetBar = el("preset-bar");
const headerRow = el("header-row");
const transportWrap = el("transport-wrap");
const sceneRow = el("scene-row");
const footerEl = el("studio-footer");

const playBtn = el<HTMLButtonElement>("play");
const stopBtn = el<HTMLButtonElement>("stop");
const vimToggleBtn = el<HTMLButtonElement>("vim-toggle");

const stateDot = el("state-dot");
const stateWord = el("state-word");
const playTag = el("play-tag");
const problemBadge = el<HTMLButtonElement>("problem-badge");
const warnBadge = el<HTMLButtonElement>("warn-badge");
const tempoEl = el("tempo");
const hudStats = el<HTMLButtonElement>("hud-stats");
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
const recovered = signal<Recovered | null>(null);
const broken = signal<string | null>(null);
const currentCps = signal(0.5);
const exporting = signal(false);
const warnCount = signal(0);
const zenMode = signal(false);
const audioState = signal<string>("idle");

const logs: string[] = [];
const localSounds: string[] = [];
let midiState: MidiState = "idle";
let midiOutputs: MidiDeviceInfo[] = [];
let midiInputs: MidiDeviceInfo[] = [];
const orbitGains = new Array<number>(16).fill(1.0);
const orbitMuted = new Array<boolean>(16).fill(false);
let orbitSolo = -1;

let set: StoredSet = {
  setName: "web",
  activeId: 1,
  nextId: 2,
  scenes: [
    {
      id: 1,
      name: "demo",
      text: editorHost.textContent ?? "",
      savedText: editorHost.textContent ?? "",
    },
  ],
};
let playingSceneId: number | null = null;
let primarySceneId = 1;
let setLoaded = false;
let setDirty = false;
const secondaryEditors = new Map<number, Editor>();
let pianoChordSnippet: string | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saveDirtyAt = 0;
let autoEvalTimer: ReturnType<typeof setTimeout> | undefined;
let bannerTimer: ReturnType<typeof setTimeout> | undefined;
let showUnlockBanner = false;

function activeScene(): SceneItem {
  return set.scenes.find((s) => s.id === set.activeId) ?? set.scenes[0];
}

function activeEditor(): Editor | undefined {
  return set.activeId === primarySceneId ? editor : (secondaryEditors.get(set.activeId) ?? editor);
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

// Enable iOS 17+ WebAudio playback even when hardware silent switch is toggled on.
function primeAudioSession(): void {
  const nav = navigator as unknown as { audioSession?: { type: string } };
  if (nav.audioSession !== undefined) {
    try {
      nav.audioSession.type = "playback";
    } catch {
      // Ignore unsupported environments.
    }
  }
}
window.addEventListener("pointerdown", primeAudioSession, { passive: true });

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

const lightMedia =
  typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : null;

function refreshAllThemeConsumers(): void {
  refreshHighlightThemeFn?.();
  masterDock?.refreshTheme();
  editor?.refreshTheme();
  for (const sec of secondaryEditors.values()) sec.refreshTheme();
  visualsInstance?.refreshTheme();
  inlineVizInstance?.refreshTheme();
  inlineSlidersInstance?.refreshTheme();
  toolsInstance?.refreshTheme();
}

function applyThemeDom(theme: ThemeId): void {
  const effective = theme === "system" ? (lightMedia?.matches ? "light" : "dark") : theme;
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

lightMedia?.addEventListener("change", () => {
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
  appRoot.classList.toggle("is-zen", zenMode.get());
}

// ── Cross-Origin Engine Frame (with direct iOS Safari gesture unlock) ────────

const frame = document.createElement("iframe");
frame.id = "engine";
frame.title = "audio engine";
frame.allow = "cross-origin-isolated; autoplay";
frame.src = `${ENGINE_ORIGIN}/frame.html`;
frame.className = "engine-cover";
const loaded = new Promise<void>((resolve) => {
  frame.addEventListener("load", () => resolve(), { once: true });
});
transportWrap.append(frame);

function syncEngineFramePlacement(): void {
  const st = audioState.get();
  const isPlaying = phase.get() === "playing";
  // Never reparent the iframe (HTML spec reloads cross-origin iframes on DOM move);
  // switch CSS positioning class only.
  if (st === "running") {
    showUnlockBanner = false;
    clearTimeout(bannerTimer);
    frame.className = "engine-parked";
    return;
  }
  if (isPlaying && showUnlockBanner) {
    frame.className = "engine-banner";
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
let convertByteRangesFn: typeof ConvertByteRangesFn | null = null;
let refreshHighlightThemeFn: (() => void) | null = null;
let pendingHighlightGen: {
  gen: number;
  text: string;
  miniLocations?: [number, number][];
  sceneId: number;
} | null = null;
const sceneMiniLocations = new Map<number, [number, number][]>();
let visualsInstance: VisualEngine | null = null;
let inlineVizInstance: InlineVizManager | null = null;
let stageHydra: HydraEngine | null = null;
let stageHydraCanvas: HTMLCanvasElement | null = null;
let pendingWidgets: { widgets: WidgetInfo[]; text: string } | null = null;
let midiInstance: MidiBridge | null = null;
let menuBarInstance: StudioMenuBar | null = null;
const pendingTraces: TraceEvent[] = [];
let vizMode: VisualMode = (prefs.vizMode as VisualMode) || "pianoroll";
stageWrap.classList.toggle("viz-backdrop", prefs.vizBackdrop);

function ensureStageHydra(): void {
  if (stageHydra !== null || stageHydraCanvas !== null) return;
  const cv = document.createElement("canvas");
  cv.className = "viz-canvas";
  cv.setAttribute("aria-hidden", "true");
  stageWrap.insertBefore(cv, vizCanvas);
  stageHydraCanvas = cv;
  void import("./hydra.ts").then(({ HydraEngine: Cls }) => {
    stageHydra = new Cls(cv);
    stageHydra.syncScore(editor?.text() ?? "");
  });
}

function syncVizVisibility(): void {
  const showPrimaryViz =
    phase.get() === "playing" && (playingSceneId === null || primarySceneId === playingSceneId);
  const hasStage = showPrimaryViz && (inlineVizInstance?.hasStageWidgets() ?? false);
  stageWrap.classList.toggle("viz-backdrop", prefs.vizBackdrop || hasStage);
  const isHydra = !hasStage && vizMode === "hydra";
  if (isHydra && showPrimaryViz) ensureStageHydra();
  vizCanvas.classList.toggle(
    "viz-hidden",
    !showPrimaryViz || (!hasStage && (vizMode === "off" || isHydra)),
  );
  if (stageHydraCanvas !== null) {
    stageHydraCanvas.classList.toggle("viz-hidden", !showPrimaryViz || !isHydra);
  }
  workstationInstance?.syncDockSplitters();
}

function syncVisualConfig(): void {
  syncVizVisibility();
  const playing = phase.get() === "playing";
  const scopeVisible = prefs.showScope && window.innerWidth > 920;
  const detachedTap = toolsInstance?.needsDetachedAudioTap() ?? false;
  const stereo =
    playing && (vizMode === "vectorscope" || (toolsInstance?.needsDetachedStereoTap() ?? false));
  const inlineMask = inlineVizInstance?.audioMask() ?? { maskLo: 0, maskHi: 0, needsTap: false };
  const tap =
    playing &&
    (vizMode === "scope" ||
      vizMode === "spectrum" ||
      vizMode === "vectorscope" ||
      vizMode === "hydra" ||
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
  if (inlineSlidersInstance !== null) {
    inlineSlidersInstance.renderFallbackBar(slidersBar, widgets, (sliderId, value) =>
      sendFireAndForget((id) => ({ type: "slider", id, sliderId, value })),
    );
  } else {
    slidersBar.replaceChildren();
    slidersBar.hidden = true;
  }
}

// ── Lazy Studio Tools Loader (0 first-load bytes!) ───────────────────────────

let toolsInstance: StudioTools | null = null;
let toolsPromise: Promise<StudioTools> | null = null;
let smartInsertFn: typeof ComputeSmartInsertionFn | null = null;
let inlineSlidersInstance: InlineSliderManager | null = null;
let lintScoreFn: typeof LintScoreFn | null = null;
let paintSquigglesFn: typeof PaintSquigglesFn | null = null;
let computeCompletionsFn: typeof ComputeCompletionsFn | null = null;
let resolveHoverFn: typeof ResolveHoverTargetFn | null = null;
let curSelStart = 0;
let curSelEnd = 0;
let intelCatalog: { lint: LintCatalog; complete: CompletionCatalog } | null = null;
let activeDiagnostics: LintDiagnostic[] = [];
let lintTimer: ReturnType<typeof setTimeout> | undefined;
let workstationInstance: Workstation | null = null;
let createEditorFactory: typeof CreateEditorFn | null = null;

function runLintNow(): void {
  if (editor === undefined || lintScoreFn === null) return;
  const text = editor.text();
  const diags = lintScoreFn(text, intelCatalog?.lint ?? null);
  const err = errorText.get();
  if (err !== "") {
    const pos = errorPos.get();
    const line = pos?.line ?? 1;
    const col = pos?.column ?? 1;
    let at = 0;
    let curLine = 1;
    while (curLine < line && at < text.length) {
      if (text.charCodeAt(at) === 10) curLine += 1;
      at += 1;
    }
    const from = Math.min(text.length, at + Math.max(0, col - 1));
    diags.unshift({
      severity: "error",
      message: err,
      line,
      column: col,
      from,
      to: Math.min(text.length, from + 1),
      source: "engine",
    });
  }
  activeDiagnostics = diags;
  let errs = 0;
  let warns = 0;
  for (let i = 0; i < diags.length; i += 1) {
    if (diags[i].severity === "error") errs += 1;
    else warns += 1;
  }
  problemsChip.textContent =
    errs > 0
      ? warns > 0
        ? `✕ ${errs} · ⚠ ${warns}`
        : `✕ ${errs}`
      : warns > 0
        ? `⚠ ${warns}`
        : "✓ 0";
  problemsChip.className =
    errs > 0 ? "chip-link has-err" : warns > 0 ? "chip-link has-warn" : "chip-link";
  toolsInstance?.setDiagnostics(diags);
  editor.redrawOverlay();
}

function scheduleLint(delayMs = 260): void {
  if (lintScoreFn === null) void ensureTools();
  clearTimeout(lintTimer);
  lintTimer = setTimeout(runLintNow, delayMs);
}

function syncHoverAndDoc(hoverOffset: number | null): void {
  if (editor === undefined || resolveHoverFn === null) return;
  const { tip, docHint } = resolveHoverFn(
    editor.text(),
    hoverOffset,
    editor.caret(),
    curSelStart,
    curSelEnd,
    activeDiagnostics,
    intelCatalog?.complete.refByName ?? null,
  );
  editor.setHoverTip(tip);
  editor.setDocHint(docHint);
}

function buildMenuState(): MenuState {
  return {
    ...prefs,
    playing: phase.get() === "playing",
    vizMode,
    sidePanel: toolsInstance?.getSidePanel() ?? "closed",
    bottomPanel: toolsInstance?.getBottomPanel() ?? "closed",
    pianoMode: toolsInstance?.isPianoMode() ?? false,
    zen: zenMode.get(),
    masterMuted: masterDock.isMuted(),
    sceneCount: set.scenes.length,
    hasError: errorText.get() !== "",
  };
}

function ensureTools(): Promise<StudioTools> {
  if (toolsInstance !== null) return Promise.resolve(toolsInstance);
  if (toolsPromise !== null) return toolsPromise;
  toolsPromise = Promise.all([import("./studio-tools.ts"), loadToolsStylesheet()])
    .then(
      ([
        {
          StudioTools: Cls,
          VisualEngine: VisCls,
          InlineVizManager: InlineCls,
          InlineSliderManager: SliderCls,
          HighlightTracker: HighlightCls,
          convertByteRangesToUtf16: convRangesFn,
          refreshHighlightTheme: refreshHlFn,
          MidiBridge: MidiCls,
          StudioMenuBar: MenuCls,
          computeSmartInsertion: insertFn,
          lintScore: lintFn,
          paintDiagnosticSquiggles: squiggleFn,
          computeCompletions: compFn,
          resolveHoverTarget: hoverFn,
        },
      ]) => {
        highlightTracker = new HighlightCls();
        highlightTracker.setFadeMs(prefs.highlightFadeMs);
        convertByteRangesFn = convRangesFn;
        refreshHighlightThemeFn = refreshHlFn;
        refreshHighlightThemeFn();
        smartInsertFn = insertFn;
        lintScoreFn = lintFn;
        paintSquigglesFn = squiggleFn;
        computeCompletionsFn = compFn;
        resolveHoverFn = hoverFn;
        visualsInstance = new VisCls(vizCanvas);
        visualsInstance.setMode(vizMode);
        visualsInstance.setCps(currentCps.get());
        visualsInstance.setSpectrumStyle(prefs.spectrumStyle);
        visualsInstance.setScopeSamples(prefs.scopeSamples);
        inlineVizInstance = new InlineCls();
        inlineVizInstance.setCps(currentCps.get());
        inlineVizInstance.setSpectrumStyle(prefs.spectrumStyle);
        inlineVizInstance.setScopeSamples(prefs.scopeSamples);
        inlineSlidersInstance = new SliderCls({
          onLiveValue(sliderId, value) {
            sendFireAndForget((id) => ({ type: "slider", id, sliderId, value }));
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
        editor?.setOverlayPainter((m) => {
          paintSquigglesFn?.(m, activeDiagnostics);
          inlineVizInstance?.paintEditorOverlay(m);
        });
        editor?.setCompletionProvider((text, caret) =>
          intelCatalog && computeCompletionsFn
            ? computeCompletionsFn(text, caret, intelCatalog.complete)
            : null,
        );
        if (pendingWidgets !== null) {
          inlineSlidersInstance.setWidgets(pendingWidgets.widgets, pendingWidgets.text);
          inlineVizInstance.setWidgets(pendingWidgets.widgets, pendingWidgets.text);
          syncEditorWidgets();
          renderSliders(pendingWidgets.widgets);
          pendingWidgets = null;
        }
        if (pendingHighlightGen !== null) {
          highlightTracker.setGeneration(pendingHighlightGen.gen, pendingHighlightGen.text);
          const utf16Mini = convertByteRangesFn(
            pendingHighlightGen.text,
            pendingHighlightGen.miniLocations,
          );
          if (utf16Mini !== null) {
            sceneMiniLocations.set(pendingHighlightGen.sceneId, utf16Mini);
            if (pendingHighlightGen.sceneId === primarySceneId) editor?.setMiniLocations(utf16Mini);
          }
          pendingHighlightGen = null;
        }
        if (pendingTraces.length > 0) {
          highlightTracker.push(pendingTraces);
          visualsInstance.pushTraces(pendingTraces);
          inlineVizInstance.pushTraces(pendingTraces);
          pendingTraces.length = 0;
        }

        midiInstance = new MidiCls({
          onStateChange(state, outputs, inputs) {
            midiState = state;
            midiOutputs = outputs;
            midiInputs = inputs;
            if (state === "ready") {
              midiChip.textContent = `⌁ ${outputs.length} out · ${inputs.length} in`;
              midiChip.className =
                outputs.length > 0 || inputs.length > 0 ? "chip-link is-accent" : "chip-link";
              appendLog(`Web MIDI ready (${outputs.length} out, ${inputs.length} in)`);
            } else {
              midiChip.textContent = "⌁ no midi";
              midiChip.className = "chip-link";
            }
            toolsInstance?.onMidiUpdated();
          },
          onCcInput(channel, cc, value) {
            sendFireAndForget((id) => ({ type: "midiCc", id, channel, cc, value }));
          },
        });

        menuBarInstance = new MenuCls(menuBarEl, buildMenuState, handleAction, (preview) =>
          applyThemeDom(preview ?? prefs.theme),
        );

        toolsInstance = new Cls(
          sideDock,
          sideTitle,
          sideBody,
          bottomDock,
          bottomTitle,
          bottomBody,
          findBar,
          modalHost,
          {
            getText: () => activeEditor()?.text() ?? "",
            getCaret: () => activeEditor()?.caret() ?? 0,
            getCps: () => currentCps.get(),
            getSceneCount: () => set.scenes.length,
            getSceneBytes: () => set.scenes.reduce((acc, s) => acc + s.text.length, 0),
            getActiveSceneName: () => activeScene().name,
            getTelemetry: () => latest.get(),
            getLogs: () => logs,
            getLocalSounds: () => localSounds,
            getMidiInfo: () => ({
              state: midiState,
              outputs: midiOutputs,
              inputs: midiInputs,
              selectedOut: midiInstance?.getSelectedOutputId() ?? null,
            }),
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
            onJumpOffset(offset, selectEnd) {
              const ed = activeEditor();
              if (ed === undefined) return;
              ed.selectRange(offset, selectEnd ?? offset);
              ed.focus();
            },
            onInsertSnippet(snippet) {
              activeEditor()?.insertSnippet(snippet);
            },
            onInsertItem(item: InsertPayload, keepFocus: boolean) {
              const ed = activeEditor();
              if (ed === undefined || smartInsertFn === null) return;
              const res = smartInsertFn(ed.text(), ed.caret(), item);
              ed.replaceSlice(res.from, res.to, res.text);
              ed.selectRange(res.from + res.text.length, res.from + res.text.length);
              if (!keepFocus) ed.focus();
            },
            onAudition(req) {
              primeAudioSession();
              sendFireAndForget((id) => ({ type: "audition", id, ...req }));
            },
            onAuditionStop() {
              sendFireAndForget((id) => ({ type: "auditionStop", id }));
            },
            onAuditionGain(gain) {
              sendFireAndForget((id) => ({ type: "auditionGain", id, gain }));
            },
            async onFetchSampleCatalog() {
              try {
                const reply = await ask((id) => ({ type: "getSampleCatalog", id }));
                return reply.type === "sampleCatalog" ? reply.items : [];
              } catch {
                return [];
              }
            },
            onLoadExample(code) {
              const ed = activeEditor();
              if (ed === undefined) return;
              clearStaleHash();
              ed.setText(code);
              const cur = activeScene();
              cur.text = code;
              cur.savedText = code;
              syncSceneNameFromTitle(cur);
              setDirty = !saveStoredSet(set);
              renderSceneTabs();
              show(play(code), code);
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
            },
            onUploadFiles(files) {
              void ingestFiles(files);
            },
            onClearSamples: clearSampleCache,
            onClearLogs() {
              logs.length = 0;
              warnCount.set(0);
            },
            onEnableMidi() {
              void midiInstance?.enable();
            },
            onSelectMidiOutput(id) {
              midiInstance?.setSelectedOutput(id);
            },
            onMidiPanic() {
              midiInstance?.panic();
              appendLog("Sent MIDI All Notes Off.");
            },
            onExportWav(seconds, filename) {
              void exportWav(seconds, filename);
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
            onFocusEditor: () => editor?.focus(),
          },
        );
        if (inlineVizInstance !== null) toolsInstance.setInlineViz(inlineVizInstance);
        toolsInstance.ensureIntelligenceCatalog((cat) => {
          intelCatalog = cat;
          scheduleLint(0);
          syncHoverAndDoc(null);
        });
        scheduleLint(0);
        syncVisualConfig();
        return toolsInstance;
      },
    )
    .catch((err) => {
      toolsPromise = null;
      throw err;
    });
  return toolsPromise;
}

function clearSampleCache(): void {
  sendFireAndForget((id) => ({ type: "clearSamples", id }));
  localSounds.length = 0;
  toolsInstance?.onSoundsUpdated();
  appendLog("Cleared loaded sample cache.");
  showToast("Sample cache cleared");
}

function applyDropInsert(target: Editor | undefined, offset: number, rawPayload: string): void {
  if (target === undefined || smartInsertFn === null || !rawPayload) return;
  try {
    const item = JSON.parse(rawPayload) as InsertPayload;
    const res = smartInsertFn(target.text(), offset, item);
    target.replaceSlice(res.from, res.to, res.text);
    const caret = res.from + res.text.length;
    target.selectRange(caret, caret);
    target.focus();
  } catch {
    // Ignore malformed drag payload.
  }
}

function jumpToError(): void {
  const pos = errorPos.get();
  if (pos) editor?.jumpToLine(pos.line, pos.column);
}

async function setSide(panel: SidePanelId, subTab?: "ref" | "sounds"): Promise<void> {
  if (panel === "closed") {
    toolsInstance?.setSidePanel("closed");
    workstationInstance?.syncDockSplitters();
    return;
  }
  const t = await ensureTools();
  const next = t.getSidePanel() === panel && subTab === undefined ? "closed" : panel;
  if (next !== "closed") workstationInstance?.ensurePanelNotInTree(next);
  t.setSidePanel(next, subTab);
  workstationInstance?.syncDockSplitters();
}

async function setBottom(panel: BottomPanelId): Promise<void> {
  if (panel === "closed") {
    toolsInstance?.setBottomPanel("closed");
    workstationInstance?.syncDockSplitters();
    return;
  }
  const t = await ensureTools();
  const next = t.getBottomPanel() === panel ? "closed" : panel;
  if (next !== "closed") workstationInstance?.ensurePanelNotInTree(next);
  t.setBottomPanel(next);
  workstationInstance?.syncDockSplitters();
}

const workstationMod = import("./workstation.ts");

async function initWorkstation(): Promise<void> {
  if (workstationInstance !== null) return;
  const [{ createWorkstation }] = await Promise.all([workstationMod, loadToolsStylesheet()]);
  workstationInstance = createWorkstation({
    sceneRow,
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
      if (sceneId === null || sceneId === primarySceneId) {
        syncVizVisibility();
        return;
      }
      const prev = set.scenes.find((s) => s.id === primarySceneId);
      if (prev && editor !== undefined) prev.text = editor.text();
      flushSet();
      primarySceneId = sceneId;
      if (playingSceneId === null) set.activeId = sceneId;
      const next = set.scenes.find((s) => s.id === sceneId);
      if (next) loadSceneIntoEditor(next, next.id === playingSceneId);
      syncVizVisibility();
    },
    isPlaying: () => phase.get() === "playing",
    getSidePanel: () => toolsInstance?.getSidePanel() ?? "closed",
    getBottomPanel: () => toolsInstance?.getBottomPanel() ?? "closed",
    onActivateScene: (id) => switchScene(id, true),
    onCloseScene: (id) => closeScene(id),
    onNewScene: () => createScene(),
    onRenameScene: (id) => {
      switchScene(id);
      void openSheet("rename");
    },
    onToggleSide: (p) => setSide(p),
    onToggleBottom: (p) => setBottom(p),
    onOpenVizMode: () => {
      if (vizMode === "off") setVizMode("pianoroll");
    },
    onOpenSettings: () => void openSheet("settings"),
    mountSecondaryScene(sceneId, container) {
      const scene = set.scenes.find((s) => s.id === sceneId);
      const wrap = document.createElement("div");
      wrap.className = "editor";
      container.replaceChildren(wrap);
      if (!scene || createEditorFactory === null) return () => wrap.remove();
      const secondary = createEditorFactory({
        parent: wrap,
        text: scene.text,
        label: scene.name,
        onPlay() {
          set.activeId = scene.id;
          sendScore();
        },
        onStop: () => show(stop()),
        onChange(text) {
          clearStaleHash();
          const wasDirty = scene.text !== scene.savedText;
          scene.text = text;
          setDirty = true;
          if (scene.id === primarySceneId && editor && editor.text() !== text) {
            editor.setText(text);
          }
          if (wasDirty !== (scene.text !== scene.savedText)) {
            workstationInstance?.refreshLabels();
          }
          scheduleAutoSave();
          scheduleAutoEval(scene.id);
        },
        onDropInsert(offset, rawPayload) {
          applyDropInsert(secondary, offset, rawPayload);
        },
      });
      secondaryEditors.set(sceneId, secondary);
      applyEditorPrefs(secondary);
      secondary.setVimEnabled(prefs.vim);
      secondary.setCompletionProvider((text, caret) =>
        intelCatalog && computeCompletionsFn
          ? computeCompletionsFn(text, caret, intelCatalog.complete)
          : null,
      );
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
  workstationInstance.focusScene(set.activeId);
}

async function openSheet(sheet: SheetId, focusField?: "theme"): Promise<void> {
  const t = await ensureTools();
  t.openSheet(sheet, focusField);
}

// ── Multi-Scene Tab Strip ────────────────────────────────────────────────────

function renderSceneTabs(structural = false): void {
  const cur = activeScene();
  const dirty = cur.text !== cur.savedText;
  hudScene.textContent = `${set.setName} ▸ ${cur.name}${dirty ? " ●" : ""}`;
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
}

function loadSceneIntoEditor(scene: SceneItem, keepHighlights = false): void {
  primarySceneId = scene.id;
  editor?.setText(scene.text);
  editor?.setMiniLocations(sceneMiniLocations.get(scene.id) ?? null);
  if (!keepHighlights) editor?.setHighlights([]);
  syncEditorWidgets(keepHighlights);
  scheduleLint(0);
}

function switchScene(id: number, fromDock = false): void {
  if (id === set.activeId) return;
  const target = set.scenes.find((s) => s.id === id);
  if (!target) return;
  clearStaleHash();
  const prevEd = activeEditor();
  if (prevEd !== undefined) activeScene().text = prevEd.text();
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

function createScene(name?: string, text = 'setcps(0.5)\nnote("c3 e3 g3 c4").s("sawtooth")'): void {
  clearStaleHash();
  const prevEd = activeEditor();
  if (prevEd !== undefined) activeScene().text = prevEd.text();
  const id = set.nextId++;
  const scene: SceneItem = { id, name: name ?? `scene${id}`, text, savedText: text };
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
  createScene(`${cur.name}-copy`, editor?.text() ?? cur.text);
}

function closeScene(id: number): void {
  if (set.scenes.length <= 1) return;
  const idx = set.scenes.findIndex((s) => s.id === id);
  if (idx < 0) return;
  flushSet();
  set.scenes.splice(idx, 1);
  sceneMiniLocations.delete(id);
  if (set.activeId === id) {
    const next = set.scenes[Math.max(0, idx - 1)];
    set.activeId = next.id;
    loadSceneIntoEditor(next, next.id === playingSceneId);
  }
  setDirty = !saveStoredSet(set);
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
let fpsFrames = 0;
let fpsStartMs = performance.now();
let shownFps = 0;
let lastDotClass = "";
let lastHudStats = "";
let lastTempoText = "";
let lastAudioChip = "";
let lastStatusText = "";

function setStatusText(text: string): void {
  if (text !== lastStatusText) {
    lastStatusText = text;
    statusEl.textContent = text;
  }
}

const narrowMedia = typeof matchMedia === "function" ? matchMedia("(max-width: 519px)") : null;
let isNarrow = narrowMedia ? narrowMedia.matches : window.innerWidth < 520;
narrowMedia?.addEventListener("change", (e) => {
  isNarrow = e.matches;
});

function formatTempoText(cps: number, cycle: number): string {
  const bpm = cps * 240;
  if (isNarrow) return `${Math.round(bpm)}bpm`;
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
  const isPlaying = phase.get() === "playing";
  const clockPlaying = isPlaying && t.playing === true;
  masterDock.update(t.peak, t.peakL, t.peakR, t.lufs, t.audioTap, isPlaying);
  renderOrbitChips(orbitStrip, t.orbitPeaks);
  toolsInstance?.onTelemetry(t);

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

  const now = performance.now();
  if (isPlaying) {
    fpsFrames += 1;
    const elapsed = now - fpsStartMs;
    if (elapsed >= 500) {
      shownFps = Math.round((fpsFrames * 1000) / elapsed);
      fpsFrames = 0;
      fpsStartMs = now;
    }
  } else {
    shownFps = 0;
    fpsFrames = 0;
    fpsStartMs = now;
  }

  if (now - lastStatMs < 160 && isPlaying === lastHudPlaying) return;
  lastStatMs = now;
  lastHudPlaying = isPlaying;

  if (t.audio !== "running") {
    setStatusText(`audio ${t.audio}`);
  } else if (isPlaying) {
    const aheadMs = Math.round((t.ahead / Math.max(1, t.sampleRate)) * 1000);
    setStatusText(`${aheadMs}ms · ${t.late} late`);
  } else {
    setStatusText("ready");
  }

  const dspStr = t.dspLoad !== undefined && t.dspLoad >= 0 ? `${t.dspLoad.toFixed(1)}%` : t.audio;
  const totalMb = (t.dspMemBytes ?? 0) / 1_048_576;
  const statsText = `dsp ${dspStr} · mem ${totalMb.toFixed(1)}MB · ${shownFps}fps`;
  if (statsText !== lastHudStats) {
    lastHudStats = statsText;
    hudStats.textContent = statsText;
  }
  const tempoText = formatTempoText(cps, cycle);
  if (tempoText !== lastTempoText) {
    lastTempoText = tempoText;
    tempoEl.textContent = tempoText;
  }
  const audioText = `♪ ${(t.sampleRate / 1000).toFixed(1)}kHz`;
  if (audioText !== lastAudioChip) {
    lastAudioChip = audioText;
    audioChip.textContent = audioText;
  }
}

// ── Engine Message Loop ──────────────────────────────────────────────────────

let editor: Editor | undefined;

addEventListener("message", (event: MessageEvent<FromFrame>) => {
  if (event.origin !== ENGINE_ORIGIN || event.source !== frame.contentWindow) return;
  const data = event.data;
  switch (data.type) {
    case "audioGesture":
      audioState.set(data.state);
      syncEngineFramePlacement();
      // Only a direct user tap on the engine overlay starts playback when stopped.
      if (data.tapped === true && editor !== undefined && phase.get() === "ready") {
        sendScore();
      }
      break;
    case "telemetry":
      hasTelemetry = true;
      latest.set(data);
      updateHud(data);
      if (phase.get() === "playing" && !document.hidden) {
        if (inlineVizInstance !== null) {
          inlineVizInstance.updateFrame(data.frame, data.sampleRate, data.audioTap, data.slotTaps);
        }
        if (inlineVizInstance?.hasStageWidgets()) {
          inlineVizInstance.paintStage(vizCanvas);
        } else if (vizMode === "hydra") {
          stageHydra?.render(data.audioTap);
        } else if (visualsInstance !== null && vizMode !== "off") {
          visualsInstance.render(
            data.frame,
            data.sampleRate,
            data.audioTap,
            data.audioTapL,
            data.audioTapR,
          );
        }
        toolsInstance?.renderDetachedVisuals(
          data.frame,
          data.sampleRate,
          data.audioTap,
          data.audioTapL,
          data.audioTapR,
        );
        if (editor !== undefined) {
          const isPlayingScene = primarySceneId === playingSceneId;
          editor.setHighlights(
            isPlayingScene && prefs.highlights && highlightTracker !== null
              ? highlightTracker.active(data.frame, data.sampleRate)
              : [],
            isPlayingScene && (inlineVizInstance?.hasWidgets() ?? false),
          );
        }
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
      if (t !== null) midiInstance?.scheduleTraces(data.events, t.frame, t.sampleRate);
      for (const ev of data.events) {
        if (ev.log !== undefined) appendLog(ev.log, ev.log.includes("[query error]"));
      }
      break;
    }
    case "sampleStatus":
      if (data.state === "ready") {
        appendLog(`Sample ready: ${data.sound}:${data.variant}`);
      } else if (data.state === "failed") {
        appendLog(`Sample failed: ${data.sound}:${data.variant} (${data.detail ?? "error"})`, true);
      } else if (data.state === "evicted") {
        appendLog(`Sample evicted (LRU cap): ${data.sound}:${data.variant}`);
      }
      break;
    case "sampleWaveform":
      toolsInstance?.onSampleWaveform(data.sound, data.variant, data.peaks, data.durationSecs);
      break;
    case "scalesStatus":
      if (data.loaded) appendLog(`Loaded ${data.count ?? 0} Tune.js microtonal scales.`);
      else if (data.error) appendLog(`Scale table error: ${data.error}`, true);
      break;
    case "recovered":
      recovered.set(data);
      errorText.set(recoveryText(data.reason, data.kept));
      appendLog(recoveryText(data.reason, data.kept), true);
      break;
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

function handleDone(reply: FromFrame, evaluatedText?: string): number {
  if (reply.type !== "done") throw failureOf(reply);
  if (reply.widgets !== undefined) {
    if (evaluatedText !== undefined) {
      if (inlineSlidersInstance !== null) {
        inlineSlidersInstance.setWidgets(reply.widgets, evaluatedText);
      }
      if (inlineVizInstance !== null) {
        inlineVizInstance.setWidgets(reply.widgets, evaluatedText);
      } else if (reply.widgets.length > 0) {
        pendingWidgets = { widgets: reply.widgets, text: evaluatedText };
        void ensureTools();
      }
      syncEditorWidgets(true);
    }
    renderSliders(reply.widgets);
    editor?.redrawOverlay();
  }
  if (reply.cps !== undefined) {
    currentCps.set(reply.cps);
    visualsInstance?.setCps(reply.cps);
    inlineVizInstance?.setCps(reply.cps);
    toolsInstance?.setDetachedCps(reply.cps);
  }
  if (evaluatedText !== undefined) {
    stageHydra?.syncScore(evaluatedText);
    toolsInstance?.syncDetachedHydraScore(evaluatedText);
    if (highlightTracker !== null && convertByteRangesFn !== null) {
      highlightTracker.setGeneration(reply.generation, evaluatedText);
      const utf16Mini = convertByteRangesFn(evaluatedText, reply.miniLocations);
      if (utf16Mini !== null) {
        sceneMiniLocations.set(set.activeId, utf16Mini);
        editor?.setMiniLocations(utf16Mini);
      }
    } else {
      pendingHighlightGen = {
        gen: reply.generation,
        text: evaluatedText,
        miniLocations: reply.miniLocations,
        sceneId: set.activeId,
      };
      void ensureTools();
    }
  }
  return reply.generation;
}

function clearStaleHash(): void {
  if (location.hash.length > 1) {
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch {}
  }
}

function syncShareHash(text: string): void {
  void import("./studio-tools.ts").then((m) =>
    m.syncScoreUrl(text, () => activeEditor()?.text() ?? ""),
  );
}

function scheduleAutoEval(ownerId: number): void {
  if (
    !inlineSlidersInstance?.isRewriting() &&
    prefs.autoEvaluate &&
    phase.get() === "playing" &&
    ownerId === playingSceneId
  ) {
    clearTimeout(autoEvalTimer);
    autoEvalTimer = setTimeout(() => {
      if (phase.get() === "playing" && ownerId === playingSceneId) sendScore();
    }, prefs.typingPauseMs);
  }
}

/** Syncs a scene's tab name from its leading `@title` comment (matches rustel-studio scene_strip.rs). */
function syncSceneNameFromTitle(scene: SceneItem): boolean {
  if (!prefs.syncNameFromTitle) return false;
  const raw = extractScoreTitle(scene.text);
  const next = raw !== null ? sanitizeSceneName(raw) : null;
  if (next === null || next === scene.name) return false;
  if (set.scenes.some((other) => other.id !== scene.id && other.name === next)) return false;
  scene.name = next;
  return true;
}

async function runScore(type: "set" | "play", text: string): Promise<number> {
  const targetId = set.activeId;
  const cur = set.scenes.find((s) => s.id === targetId) ?? activeScene();
  cur.text = text;
  cur.savedText = text;
  syncSceneNameFromTitle(cur);
  setDirty = !saveStoredSet(set);
  const gen = handleDone(await ask((id) => ({ type, id, text })), text);
  playingSceneId = targetId;
  workstationInstance?.syncPrimary();
  if (type === "play") {
    phase.set("playing");
    void ensureTools();
    pushMixerToEngine();
  }
  renderSceneTabs();
  if (prefs.evalAnim !== "off") editor?.flashEval(prefs.evalAnim);
  syncShareHash(text);
  scheduleLint(0);
  syncVisualConfig();
  return gen;
}

const evaluate = (text: string): Promise<number> => runScore("set", text);

async function play(text: string): Promise<void> {
  primeAudioSession();
  await runScore("play", text);
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => {
    if (phase.get() === "playing" && audioState.get() !== "running") {
      showUnlockBanner = true;
      syncEngineFramePlacement();
    }
  }, 350);
}

async function stop(): Promise<void> {
  clearTimeout(bannerTimer);
  showUnlockBanner = false;
  handleDone(await ask((id) => ({ type: "stop", id })));
  playingSceneId = null;
  phase.set("ready");
  pendingTraces.length = 0;
  pendingHighlightGen = null;
  highlightTracker?.clear();
  visualsInstance?.clear();
  inlineVizInstance?.clear();
  toolsInstance?.clearDetachedVisuals();
  editor?.setHighlights([]);
  editor?.redrawOverlay();
  midiInstance?.panic();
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

function theEditor(): Editor {
  if (editor === undefined) throw new Error("The editor has not arrived.");
  return editor;
}

function show<T>(task: Promise<T>, sent?: string): Promise<T> {
  task.then(
    () => {
      errorText.set("");
      errorPos.set(null);
      editor?.clearMark();
    },
    (error: Refusal) => {
      errorText.set(describe(error));
      const { position } = error;
      errorPos.set(position ?? null);
      if (editor !== undefined && position !== undefined && editor.text() === sent) {
        editor.mark(position.line, position.column);
      } else {
        editor?.clearMark();
      }
    },
  );
  return task;
}

function sendScore(): void {
  const ed = activeEditor() ?? theEditor();
  const text = ed.text();
  const task: Promise<unknown> = phase.get() === "playing" ? evaluate(text) : play(text);
  show(task, text);
}

const focusedText = (): string => (activeEditor() ?? theEditor()).text();

async function exportWav(seconds = 8, filename = "rustel-export.wav"): Promise<void> {
  if (exporting.get()) return;
  exporting.set(true);
  showToast(`Rendering ${seconds}s WAV...`);
  try {
    const reply = await ask((id) => ({
      type: "exportWav",
      id,
      text: focusedText(),
      seconds,
    }));
    if (reply.type === "wavReady") {
      downloadBlob(filename, reply.bytes, "audio/wav");
      showToast(`Exported ${filename} (${Math.round(reply.bytes.byteLength / 1024)} KB)`);
    } else {
      throw failureOf(reply);
    }
  } catch (error) {
    errorText.set(describe(error as Refusal));
  } finally {
    exporting.set(false);
  }
}

async function copyShareLink(asMarkdown = false): Promise<void> {
  const text = focusedText();
  const label = extractScoreTitle(text) ?? activeScene().name;
  const msg = await import("./studio-tools.ts")
    .then((m) => m.shareScore(text, label, asMarkdown))
    .catch(() => "Could not build share URL");
  showToast(msg);
}

async function ingestFiles(files: FileList): Promise<void> {
  const { ingestFilesIntoStudio } = await import("./studio-tools.ts");
  await ingestFilesIntoStudio(files, {
    onCreateScene: createScene,
    onLoadSet(setName, scenes) {
      clearStaleHash();
      set = {
        setName,
        activeId: scenes[0].id,
        nextId: Math.max(...scenes.map((s) => s.id), 1) + 1,
        scenes: scenes.map((s) => ({ id: s.id, name: s.name, text: s.text, savedText: s.text })),
      };
      sceneMiniLocations.clear();
      loadSceneIntoEditor(activeScene());
      saveStoredSet(set);
      renderSceneTabs(true);
      showToast(`Loaded set "${set.setName}"`);
    },
    async onUploadSample(sound, variant, name, bytes) {
      try {
        await ask((id) => ({ type: "uploadSample", id, sound, variant, name, bytes }), [bytes]);
      } catch (error) {
        throw new Error(`Sample upload failed: ${describe(error as Refusal)}`);
      }
      if (!localSounds.includes(sound)) localSounds.push(sound);
      toolsInstance?.onSoundsUpdated();
    },
    onLog: appendLog,
    onToast: showToast,
    onError: (msg) => errorText.set(msg),
  });
}

// ── Menu Actions Dispatch ────────────────────────────────────────────────────

function setVizMode(mode: VisualMode): void {
  vizMode = mode;
  visualsInstance?.setMode(mode);
  prefs.vizMode = mode;
  savePrefs(prefs);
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
  if (patch.evalAnim !== undefined && patch.evalAnim !== "off") {
    editor?.flashEval(patch.evalAnim);
  }
  if (patch.theme !== undefined) applyThemeDom(prefs.theme);
  if (hasAny("lineNumbers", "minimap", "wordWrap", "intellisense")) {
    if (editor !== undefined) applyEditorPrefs(editor);
    for (const s of secondaryEditors.values()) applyEditorPrefs(s);
  }
  if (patch.vim !== undefined) {
    vimToggleBtn.hidden = !prefs.vim;
    vimToggleBtn.setAttribute("aria-pressed", String(prefs.vim));
    editor?.setVimEnabled(prefs.vim);
    for (const s of secondaryEditors.values()) s.setVimEnabled(prefs.vim);
  }
  if (patch.vizBackdrop !== undefined) {
    syncVizVisibility();
  }
  if (hasAny("showHeader", "showFooter", "showScope")) {
    syncChromeVisibility();
    syncVisualConfig();
  }
  if (hasAny("spectrumStyle", "scopeSamples")) {
    visualsInstance?.setSpectrumStyle(prefs.spectrumStyle);
    visualsInstance?.setScopeSamples(prefs.scopeSamples);
    inlineVizInstance?.setSpectrumStyle(prefs.spectrumStyle);
    inlineVizInstance?.setScopeSamples(prefs.scopeSamples);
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
  if (zenMode.get() === on) return;
  zenMode.set(on);
  toolsInstance?.setZenHidden(on);
  if (on) showToast("Zen Mode (F11 or Esc to restore)");
  editor?.setMinimap(prefs.minimap && !on);
  for (const s of secondaryEditors.values()) s.setMinimap(prefs.minimap && !on);
  syncChromeVisibility();
  syncVizVisibility();
}

const ACTIONS: Record<string, () => void> = {
  "file:import-score": () => pickScore.click(),
  "file:import-midi": () => pickMidi.click(),
  "file:import-samples": () => pickSamples.click(),
  "file:import-set": () => pickSet.click(),
  "file:export-scene": () => {
    const cur = activeScene();
    downloadBlob(`${cur.name}.strudel`, editor?.text() ?? cur.text, "text/plain");
    showToast(`Exported ${cur.name}.strudel`);
  },
  "file:export-set": () => {
    if (editor !== undefined) activeScene().text = editor.text();
    downloadBlob(
      `${set.setName}.rustel-set.json`,
      JSON.stringify(set, null, 2),
      "application/json",
    );
    showToast(`Exported set "${set.setName}"`);
  },
  "file:share": () => void copyShareLink(false),
  "file:share-md": () => void copyShareLink(true),
  "file:clear-samples": clearSampleCache,
  "edit:undo": () => editor?.undo(),
  "edit:redo": () => editor?.redo(),
  "edit:comment": () => editor?.toggleComment(),
  "edit:find": () => void ensureTools().then((t) => t.openFind()),
  "edit:autocomplete": () => void ensureTools().then(() => activeEditor()?.openAutocomplete()),
  "edit:jump-error": jumpToError,
  "scene:new": () => createScene(),
  "scene:duplicate": duplicateScene,
  "scene:rename": () => void openSheet("rename"),
  "scene:close": () => closeScene(set.activeId),
  "scene:prev": () => stepScene(-1),
  "scene:next": () => stepScene(1),
  "transport:play": sendScore,
  "transport:stop": () => show(stop()),
  "transport:export-wav": () => void openSheet("export"),
  "master:up": () => masterDock.nudgeDb(1),
  "master:down": () => masterDock.nudgeDb(-1),
  "master:reset": () => masterDock.setGain(1.0, true),
  "master:mute": () => updatePrefs({ masterMuted: !masterDock.isMuted() }),
  "view:piano": () => void ensureTools().then((t) => t.togglePianoMode()),
  "view:linenumbers": () => flipPref("lineNumbers"),
  "view:minimap": () => flipPref("minimap"),
  "view:wordwrap": () => flipPref("wordWrap"),
  "view:zen": () => setZen(!zenMode.get()),
  "opt:settings": () => void openSheet("settings"),
  "opt:themes": () => void openSheet("settings", "theme"),
  "opt:intellisense": () => flipPref("intellisense"),
  "opt:limiter": () => flipPref("limiterOn"),
  "opt:vim": () => {
    flipPref("vim");
    editor?.focus();
  },
  "chrome:header": () => flipPref("showHeader"),
  "chrome:footer": () => flipPref("showFooter"),
  "chrome:scope": () => flipPref("showScope"),
  "help:keys": () => void openSheet("help"),
  "help:about": () => void openSheet("about"),
  "side:docs": () => void toggleDocs(),
  "side:toggle": () =>
    void setSide((toolsInstance?.getSidePanel() ?? "closed") === "closed" ? "reference" : "closed"),
  "panel:toggle": () =>
    void setBottom((toolsInstance?.getBottomPanel() ?? "closed") === "closed" ? "mixer" : "closed"),
  "pane:split": () => workstationInstance?.splitRight(),
  "pane:hop": () => workstationInstance?.hopPane(),
  "viz:toggle": () => handleAction(vizMode === "off" ? "viz:pianoroll" : "viz:off"),
  "viz:tab": () => workstationInstance?.openPanelAsTab("visuals", "row"),
};

function handleAction(action: string): void {
  if (action in ACTIONS) {
    ACTIONS[action]();
  } else if (action.startsWith("theme:")) {
    commitTheme(action.slice(6) as ThemeId);
  } else if (action.startsWith("viz:")) {
    const mode = action.slice(4);
    if (mode === "backdrop") {
      flipPref("vizBackdrop");
    } else {
      setVizMode(mode as VisualMode);
    }
  } else if (action.startsWith("side:")) {
    void setSide(action.slice(5) as SidePanelId);
  } else if (action.startsWith("panel:")) {
    void setBottom(action.slice(6) as BottomPanelId);
  }
}

// Lazy menu-bar hydration on first click/tap (0 first-load bytes for dropdown menus!)
menuBarEl.addEventListener("pointerdown", (e) => {
  if (menuBarInstance !== null) return;
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".menu-trigger");
  if (!btn) return;
  e.preventDefault();
  const idx = Number(btn.dataset.m ?? "0");
  void ensureTools().then(() => menuBarInstance?.open(idx));
});

// ── UI Wire-Up & Global Shortcuts ────────────────────────────────────────────

for (const [node, fn] of [
  [playBtn, sendScore],
  [stopBtn, () => show(stop())],
  [vimToggleBtn, () => handleAction("opt:vim")],
  [problemBadge, jumpToError],
  [errorBtn, jumpToError],
  [warnBadge, () => void setBottom("log")],
  [hudStats, () => void setBottom("memory")],
  [audioChip, () => void setBottom("memory")],
  [hudScene, () => void openSheet("rename")],
  [midiChip, () => void setBottom("midi")],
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

// Best-effort Rustel Studio chord table (M=Ctrl/Cmd, A=Alt/Option, S=Shift)
const CHORDS = new Map<string, string>();
for (const [act, keys] of Object.entries({
  "help:keys": "F1",
  "viz:toggle": "S+F1",
  "viz:tab": "S+F2",
  "scene:rename": "F2",
  "scene:duplicate": "F3",
  "scene:new": "M+n A+n",
  "scene:close": "M+w A+w",
  "scene:prev": "F6 M+[ A+[",
  "scene:next": "F7 M+] A+]",
  "edit:jump-error": "S+F3 F8",
  "edit:comment": "M+/ M+7",
  "edit:find": "M+f MS+f MS+y",
  "transport:play": "M+Enter A+Enter M+s MS+s",
  "transport:stop": "M+. A+. M+g",
  "transport:export-wav": "MS+x S+F12",
  "master:up": "MS+ArrowUp M+F12",
  "master:down": "MS+ArrowDown M+F11",
  "panel:mixer": "F4 A+m",
  "panel:log": "F9 A+l",
  "panel:midi": "M+p",
  "panel:problems": "A+e",
  "panel:toggle": "M+j",
  "side:docs": "M+d A+d",
  "side:knobs": "MS+k A+k",
  "side:outline": "A+o",
  "side:reference": "A+r",
  "side:toggle": "M+b",
  "pane:split": "M+e M+\\",
  "pane:hop": "F10",
  "view:zen": "F11 M+k",
  "view:piano": "A+p",
  "file:import-score": "M+o",
  "file:import-set": "MS+o",
  "file:share": "A+s",
  "file:share-md": "AS+s",
  "opt:settings": "M+,",
})) {
  for (const ch of keys.split(" ")) CHORDS.set(ch, act);
}

function normKey(e: KeyboardEvent): string {
  if (e.key.length > 1 && e.key !== "Dead") return e.key;
  const low = e.key.toLowerCase();
  if (/^[a-z0-9[\].,/\\]$/.test(low)) return low;
  const c = e.code;
  if (c.startsWith("Key")) return c[3].toLowerCase();
  if (c.startsWith("Digit")) return c[5];
  return (
    (
      {
        BracketLeft: "[",
        BracketRight: "]",
        Period: ".",
        Comma: ",",
        Slash: "/",
        Backslash: "\\",
      } as Record<string, string>
    )[c] ?? low
  );
}

window.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || editor === undefined) return;
  const { key, shiftKey, altKey } = event;
  const mod = event.ctrlKey || event.metaKey;
  if (!modalHost.hidden) {
    if (key === "Escape") {
      event.preventDefault();
      toolsInstance?.closeSheet();
    }
    return;
  }
  if (zenMode.get() && key === "Escape") {
    event.preventDefault();
    if (toolsInstance?.closeZenOverlay()) workstationInstance?.syncDockSplitters();
    else setZen(false);
    return;
  }
  const k = normKey(event);
  if (mod && !altKey && (k === "z" || (k === "y" && !shiftKey))) {
    const t = event.composedPath()[0];
    const inText =
      t instanceof HTMLTextAreaElement ||
      (t instanceof HTMLInputElement && !/^(range|button|checkbox)$/.test(t.type)) ||
      (t instanceof HTMLElement && t.isContentEditable);
    if (!inText) {
      event.preventDefault();
      if (k === "y" || shiftKey) editor.redo();
      else editor.undo();
      return;
    }
  }
  if (altKey && !mod && !shiftKey && k >= "1" && k <= "9" && set.scenes[Number(k) - 1]) {
    event.preventDefault();
    menuBarInstance?.close();
    switchScene(set.scenes[Number(k) - 1].id);
    return;
  }
  const mods = `${mod ? "M" : ""}${altKey ? "A" : ""}${shiftKey ? "S" : ""}`;
  const action = CHORDS.get(mods ? `${mods}+${k}` : k);
  if (action !== undefined) {
    event.preventDefault();
    if (altKey) menuBarInstance?.close();
    handleAction(action);
  }
});

function isExternalFileDrag(e: DragEvent): boolean {
  const types = e.dataTransfer?.types;
  if (!types) return false;
  if (types.includes("application/x-rustel-tab") || types.includes("application/x-rustel-insert")) {
    return false;
  }
  return types.includes("Files");
}

let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (!isExternalFileDrag(e)) return;
  e.preventDefault();
  dragDepth += 1;
  dropBanner.hidden = false;
});
window.addEventListener("dragover", (e) => {
  if (!isExternalFileDrag(e)) return;
  e.preventDefault();
});
window.addEventListener("dragleave", (e) => {
  if (!isExternalFileDrag(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropBanner.hidden = true;
});
for (const ev of ["dragend", "blur"]) {
  window.addEventListener(ev, () => {
    dragDepth = 0;
    dropBanner.hidden = true;
  });
}
window.addEventListener("drop", (e) => {
  if (!isExternalFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropBanner.hidden = true;
  if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
    void ingestFiles(e.dataTransfer.files);
  }
});

// ── Boot Editor ──────────────────────────────────────────────────────────────

const editorReady: Promise<Editor> = import("./editor.ts").then(async ({ createEditor }) => {
  createEditorFactory = createEditor;
  const fallbackText = editorHost.textContent ?? "";
  set = loadStoredSet(fallbackText);
  setLoaded = true;
  if (location.hash.length > 1) {
    const hashScore = await import("./studio-tools.ts")
      .then((m) => m.decodeScoreHash(location.hash))
      .catch(() => null);
    if (hashScore !== null) {
      const existing = set.scenes.find((s) => s.text === hashScore);
      const cur = activeScene();
      if (existing !== undefined) {
        set.activeId = existing.id;
      } else if (set.scenes.length === 1 && cur.text === fallbackText) {
        cur.text = hashScore;
        cur.savedText = hashScore;
        syncSceneNameFromTitle(cur);
      } else {
        const id = set.nextId++;
        const raw = extractScoreTitle(hashScore);
        const name = (raw !== null ? sanitizeSceneName(raw) : null) ?? "shared";
        set.scenes.push({ id, name, text: hashScore, savedText: hashScore });
        set.activeId = id;
      }
      saveStoredSet(set);
    } else if (/^#[rz]=/.test(location.hash)) {
      showToast("Invalid or corrupt share link");
      clearStaleHash();
    }
  }
  primarySceneId = set.activeId;
  const initialText = activeScene().text;
  const created = createEditor({
    parent: editorHost,
    text: initialText,
    label: el("score-label").textContent ?? "Score",
    onPlay: sendScore,
    onStop: () => show(stop()),
    onChange(text) {
      clearStaleHash();
      const owner = set.scenes.find((s) => s.id === primarySceneId) ?? activeScene();
      const wasDirty = owner.text !== owner.savedText;
      owner.text = text;
      setDirty = true;
      const isDirty = owner.text !== owner.savedText;
      if (wasDirty !== isDirty) renderSceneTabs();
      toolsInstance?.onEditorChanged();
      scheduleLint();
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
      vimToggleBtn.hidden = !st.enabled;
      vimToggleBtn.setAttribute("aria-pressed", String(st.enabled));
      vimBadge.hidden = !st.enabled;
      vimBadge.textContent = `VIM ${st.mode.toUpperCase()}`;
      if (prefs.vim !== st.enabled) {
        prefs.vim = st.enabled;
        savePrefs(prefs);
      }
    },
    onCommand(cmd) {
      const [verb, arg] = cmd.split(/\s+/);
      if ((verb === "bpm" || verb === "cps") && arg && Number(arg) > 0) {
        const cps = verb === "bpm" ? Number(arg) / 240 : Number(arg);
        const lit = verb === "bpm" ? cps.toFixed(4) : String(cps);
        currentCps.set(cps);
        clearStaleHash();
        const cur = created.text();
        const m = /setcp[sm]\([^)]*\)/.exec(cur);
        if (m) created.replaceSlice(m.index, m.index + m[0].length, `setcps(${lit})`);
        else created.replaceSlice(0, 0, `setcps(${lit})\n`);
        sendScore();
        return `${verb} ${arg}`;
      }
      if (verb === "theme" && arg && toolsInstance?.resolveCommandArg("theme", arg)) {
        commitTheme(arg as ThemeId);
        return `theme ${arg}`;
      }
      if (verb === "viz" && arg && toolsInstance?.resolveCommandArg("viz", arg)) {
        setVizMode(arg as VisualMode);
        return `viz ${arg}`;
      }
      if (verb === "zen") {
        handleAction("view:zen");
        return "zen";
      }
      if (verb === "w" || verb === "write") {
        const cur = activeScene();
        cur.text = created.text();
        cur.savedText = cur.text;
        syncSceneNameFromTitle(cur);
        saveStoredSet(set);
        renderSceneTabs();
        return `saved "${cur.name}"`;
      }
      if (verb === "share") {
        void copyShareLink(arg === "md" || arg === "discord");
        return "sharing...";
      }
      if (verb === "export" || verb === "wav") {
        void exportWav(arg ? Math.max(1, Math.min(120, Number(arg) || 8)) : 8);
        return "exporting wav...";
      }
      return null;
    },
  });
  editorHost.replaceChildren();
  editor = created;
  applyEditorPrefs(created);
  if (prefs.masterMuted && !masterDock.isMuted()) masterDock.toggleMute();
  vimToggleBtn.hidden = !prefs.vim;
  if (prefs.vim) {
    created.setVimEnabled(true);
    vimToggleBtn.setAttribute("aria-pressed", "true");
  }
  await initWorkstation().catch(() => {
    sceneRow.hidden = false;
  });
  if (toolsCssPromise !== undefined) {
    await Promise.race([toolsCssPromise, new Promise((r) => setTimeout(r, 400))]);
  }
  if (toolsPromise !== null) {
    await toolsPromise.catch(() => {});
    await Promise.resolve();
  }
  renderSceneTabs();
  refreshAllThemeConsumers();
  phase.set("ready");
  await Promise.race([
    new Promise((r) => requestAnimationFrame(r)),
    new Promise((r) => setTimeout(r, 50)),
  ]);
  clearTimeout(bootFallback);
  appRoot.classList.remove("is-booting");
  appRoot.classList.add("is-revealed");
  setTimeout(() => appRoot.classList.remove("is-revealed"), 260);
  return created;
});
editorHost.addEventListener("focusin", () => void ensureTools(), { once: true });
const flushSet = (refreshUi = false): void => {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  saveDirtyAt = 0;
  if (!setLoaded || !setDirty) return;
  if (editor !== undefined) {
    const pScene = set.scenes.find((s) => s.id === primarySceneId);
    if (pScene) pScene.text = editor.text();
  }
  for (const [sid, sec] of secondaryEditors) {
    const sScene = set.scenes.find((s) => s.id === sid);
    if (sScene) sScene.text = sec.text();
  }
  if (prefs.autoSave) {
    for (const s of set.scenes) {
      s.savedText = s.text;
      syncSceneNameFromTitle(s);
    }
  }
  if (saveStoredSet(set)) setDirty = false;
  if (refreshUi) {
    renderSceneTabs();
    syncShareHash(activeEditor()?.text() ?? activeScene().text);
  }
};
const scheduleAutoSave = (): void => {
  const now = performance.now();
  if (saveDirtyAt === 0) saveDirtyAt = now;
  clearTimeout(saveTimer);
  const wait = now - saveDirtyAt >= 600 ? 0 : 150;
  saveTimer = setTimeout(() => flushSet(true), wait);
};
window.addEventListener("beforeunload", () => flushSet());
window.addEventListener("blur", () => flushSet(true));
window.addEventListener("pagehide", () => {
  flushSet();
  midiInstance?.panic();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushSet();
});
const bootFallback = setTimeout(() => appRoot.classList.remove("is-booting"), 1500);
editorReady.catch((error: Error) => {
  errorText.set(`The editor does not load. ${error.message}`);
  appRoot.classList.remove("is-booting");
});

// Keep the code editor visible above mobile virtual keyboards (iOS Safari visualViewport + Android).
if (window.visualViewport) {
  const vv = window.visualViewport;
  const vpSheet = new CSSStyleSheet();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, vpSheet];
  let baseW = window.innerWidth;
  let baseH = Math.max(window.innerHeight, vv.height);
  let lastRule = "";
  const syncVp = () => {
    if (Math.abs(window.innerWidth - baseW) > 40) {
      baseW = window.innerWidth;
      baseH = Math.max(window.innerHeight, vv.height);
    } else if (vv.height > baseH) {
      baseH = vv.height;
    }
    const zoomed = vv.scale > 1.05;
    const kbd = !zoomed && baseH - vv.height > 120;
    document.documentElement.classList.toggle("is-kbd", kbd);
    const pin = !zoomed && (window.innerHeight - vv.height > 40 || vv.offsetTop > 1);
    const rule = pin
      ? `.app{position:fixed;left:0;right:0;top:${Math.round(vv.offsetTop)}px;height:${Math.round(vv.height)}px}`
      : "";
    if (rule !== lastRule) {
      lastRule = rule;
      vpSheet.replaceSync(rule);
    }
    if (pin && window.scrollY !== 0) window.scrollTo(0, 0);
  };
  vv.addEventListener("resize", syncVp);
  vv.addEventListener("scroll", syncVp);
  window.addEventListener("resize", syncVp);
}

// ── Reactive Chrome Effects ──────────────────────────────────────────────────

effect(() => {
  const err = errorText.get();
  errorBtn.hidden = err === "";
  errorBtn.textContent = err ? `✗ ${err}` : "";
  if (lintScoreFn !== null) scheduleLint(0);
  if (err === "") {
    problemBadge.className = "go-chip is-ok";
    problemBadge.textContent = isNarrow ? "✓" : "✓ ready";
  } else {
    problemBadge.className = "go-chip is-err";
    problemBadge.textContent = isNarrow ? "✗" : "✗ 1 problem";
  }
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
    setStatusText(isNarrow ? "tap ▶ play" : "Alt+Enter play · Alt+. stop · F1 help");
  } else if (a !== "running") {
    setStatusText(`audio ${a}`);
  } else if (p !== "playing") {
    setStatusText("ready");
  }
});

effect(() => {
  tempoEl.textContent = formatTempoText(currentCps.get(), 0);
});

effect(() => {
  const p = phase.get();
  const unavailable = p === "booting" || p === "broken";
  playBtn.disabled = unavailable;
  stopBtn.disabled = unavailable || p !== "playing";
  playTag.textContent = p === "playing" ? "▶ eval" : "▶ play";
  stateWord.className = p === "playing" ? "state-word playing" : "state-word";
  stateWord.textContent =
    p === "playing" ? "PLAYING" : p === "broken" ? "ERROR" : p === "booting" ? "BOOT" : "STOPPED";
  if (p !== "playing") {
    stateDot.className = p === "broken" ? "pulse-dot is-broken" : "pulse-dot";
  }
  syncVizVisibility();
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
  stop: () => show(stop()),
  telemetry: () => latest.get(),
  recovery: () => recovered.get(),
  allocations,
};
window.__rustelBench = bench;
