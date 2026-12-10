// Lean embeddable Rustel player entry point (`/embed.html`, aliased at `/embed`).
// Renders the highlighted editor immediately and boots the cross-origin engine
// iframe, Worker, and AudioContext lazily on first Eval.

import type { FromFrame, Refusal, ToFrame, WidgetInfo } from "../protocol.ts";
import { createEditor, type Editor } from "./editor.ts";
import type { InlineSliderManager, InlineVizManager } from "./embed-widgets.ts";
import { findPlainStringsFromBytes, HighlightTracker } from "./highlights.ts";
import { type LintCatalog, lintCatalogOf, refusalOf, refusedUpdate } from "./lint.ts";
import { playerFacingError } from "./share.ts";
import { decodeScoreHash, encodeScoreZHash } from "./share-codec.ts";

const APP_ORIGIN = __APP_ORIGIN__;
const ENGINE_ORIGIN = __ENGINE_ORIGIN__;
const ANSWER_MS = 20_000;
const AUTO_EVAL_MS = 350;
const DEFAULT_CODE = 'setcps(0.5)\nnote("c3 e3 g3 c4").s("sawtooth")';
const HAS_WIDGET_RE =
  /\b(?:slider|_(?:scope|tscope|fscope|spectrum|pianoroll|punchcard|spiral|pitchwheel|wordfall)|scope|tscope|fscope|spectrum|pianoroll|punchcard|spiral|pitchwheel|wordfall)\s*\(/;

function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`Missing #${id}`);
  return found as T;
}

const evalWrap = el("embed-eval-wrap");
const evalBtn = el<HTMLButtonElement>("embed-eval");
const stopBtn = el<HTMLButtonElement>("embed-stop");
const autoEvalBox = el<HTMLInputElement>("embed-autoeval");
const statusEl = el("embed-status");
const statusTextEl = el("embed-status-text");
const openLink = el<HTMLAnchorElement>("embed-open");
const slidersBarEl = el("embed-sliders");
const bodyEl = el("embed-body");
const vizCanvas = el<HTMLCanvasElement>("embed-viz");
const editorHost = el("embed-editor");
const touchVizEl = el("embed-touch-viz");

function primeAudioSession(): void {
  try {
    const s = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
    if (s) s.type = "playback";
  } catch {}
}
window.addEventListener("pointerdown", primeAudioSession, { passive: true });

// ── Init params (query + hash) ───────────────────────────────────────────────

type EmbedLang = "strudel" | "tidal" | "mondo" | "mini";
function parseLang(raw: string | null): EmbedLang {
  const low = raw?.trim().toLowerCase();
  return low === "tidal" || low === "mondo" || low === "mini" ? low : "strudel";
}
function wrapForEngine(code: string, lang: EmbedLang): string {
  if (lang === "strudel") return code;
  const esc = code.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
  if (lang === "tidal") return `tidal\`\n${esc}\n\``;
  if (lang === "mondo") return `mondo\`\n${esc}\n\``;
  return `s(${JSON.stringify(code.trim())})`;
}

const params = new URLSearchParams(location.search);
const embedId = params.get("id") ?? "";
let currentLang: EmbedLang = parseLang(params.get("lang"));
const themeParam = params.get("theme");
if (themeParam === "light") {
  document.documentElement.dataset.theme = "light";
}
const autoEvalParam = params.get("autoeval");
let autoEvalEnabled = autoEvalParam !== "0" && autoEvalParam !== "false";
autoEvalBox.checked = autoEvalEnabled;

// Determine safe parent origin from referrer when embedded; fall back to "*" for non-sensitive UI events.
const parentTargetOrigin = (() => {
  try {
    if (document.referrer) {
      const u = new URL(document.referrer);
      if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
    }
  } catch {}
  return "*";
})();

function postToParent(msg: Record<string, unknown>): void {
  if (window.parent === window) return;
  try {
    window.parent.postMessage({ ...msg, id: embedId }, parentTargetOrigin);
  } catch {
    try {
      window.parent.postMessage({ ...msg, id: embedId }, "*");
    } catch {}
  }
}

// ── Status UI ────────────────────────────────────────────────────────────────

type EmbedPhase = "ready" | "loading" | "playing" | "error";
let playing = false;
let audioState = "suspended";
let engineBroken: string | null = null;

function setStatus(kind: EmbedPhase, text: string, fullTitle?: string): void {
  statusEl.className = kind === "ready" ? "embed-status" : `embed-status is-${kind}`;
  statusTextEl.textContent = text;
  if (fullTitle) statusEl.title = fullTitle;
  else statusEl.removeAttribute("title");
  evalBtn.classList.toggle("is-playing", playing);
  evalBtn.textContent = playing ? "▶ Eval" : "▶ Play";
  stopBtn.disabled = !playing && kind !== "loading";
}

// ── Lazy Cross-Origin Engine Frame (0 RAM / 0 Workers until first Eval) ─────

let engineFrame: HTMLIFrameElement | null = null;
let engineLoaded: Promise<void> | null = null;
let engineFrameReady = false;
let markEngineReady: (() => void) | null = null;
let unlockBannerTimer: ReturnType<typeof setTimeout> | undefined;
let showUnlockBanner = false;
let nextReqId = 1;
const waiting = new Map<number, (reply: FromFrame) => void>();

function syncEngineFramePlacement(): void {
  if (engineFrame === null) return;
  if (!engineFrameReady || audioState === "running") {
    showUnlockBanner = false;
    clearTimeout(unlockBannerTimer);
    engineFrame.className = "engine-parked";
    return;
  }
  if (playing && (showUnlockBanner || audioState === "interrupted")) {
    engineFrame.className = "engine-banner";
    return;
  }
  engineFrame.className = "engine-parked";
}

function ensureEngineFrame(): Promise<void> {
  if (engineLoaded !== null) return engineLoaded;
  const frame = document.createElement("iframe");
  frame.id = "engine";
  frame.title = "audio engine";
  frame.allow = "cross-origin-isolated; autoplay";
  frame.src = `${ENGINE_ORIGIN}/frame.html`;
  frame.className = "engine-parked";
  engineFrame = frame;
  engineLoaded = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Engine frame timed out.")), ANSWER_MS);
    const done = () => {
      if (engineFrameReady) return;
      clearTimeout(timer);
      engineFrameReady = true;
      syncEngineFramePlacement();
      resolve();
    };
    markEngineReady = done;
    frame.addEventListener("load", done, { once: true });
  });
  evalWrap.append(frame);
  return engineLoaded;
}

function askEngine(build: (id: number) => ToFrame): Promise<FromFrame> {
  if (engineBroken !== null) return Promise.reject(new Error(engineBroken));
  const id = nextReqId++;
  const readyP = ensureEngineFrame();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error("Engine did not answer."));
    }, ANSWER_MS);
    waiting.set(id, (reply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    readyP.then(
      () => {
        engineFrame?.contentWindow?.postMessage(build(id), ENGINE_ORIGIN);
      },
      (err) => {
        clearTimeout(timer);
        waiting.delete(id);
        reject(err);
      },
    );
  });
}

function sendEngine(build: (id: number) => ToFrame): void {
  if (engineBroken !== null || engineLoaded === null) return;
  const id = nextReqId++;
  void engineLoaded.then(() => {
    engineFrame?.contentWindow?.postMessage(build(id), ENGINE_ORIGIN);
  });
}

// ── Highlights & Lazy Inline Sliders / Visualizers ───────────────────────────

const highlights = new HighlightTracker();
let sliders: InlineSliderManager | null = null;
let inlineViz: InlineVizManager | null = null;
let widgetsLoading: Promise<void> | null = null;
let pendingWidgets: { widgets: WidgetInfo[]; text: string } | null = null;
let currentCps = 0.5;
let editor: Editor | null = null;
const touchVizCanvases = new Map<string, HTMLCanvasElement>();
let lastTouchVizSig = "";

function isTouchEditor(): boolean {
  return editorHost.shadowRoot?.querySelector(".ed-root")?.classList.contains("ed-touch") ?? false;
}

function getBlockCanvas(id: string): HTMLCanvasElement | null {
  return editor?.blockCanvas(id) ?? touchVizCanvases.get(id) ?? null;
}

function syncTouchVizSlots(blocks: readonly { id: string; kind: string }[]): void {
  if (!isTouchEditor() || blocks.length === 0) {
    if (lastTouchVizSig !== "") {
      lastTouchVizSig = "";
      touchVizCanvases.clear();
      touchVizEl.replaceChildren();
    }
    touchVizEl.hidden = true;
    return;
  }
  let sig = "";
  for (let i = 0; i < blocks.length; i += 1) {
    sig += `${blocks[i].id}:${blocks[i].kind},`;
  }
  if (sig !== lastTouchVizSig) {
    lastTouchVizSig = sig;
    const prev = new Map(touchVizCanvases);
    touchVizCanvases.clear();
    const nodes: HTMLCanvasElement[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i];
      let cv = prev.get(b.id);
      if (cv === undefined) {
        cv = document.createElement("canvas");
        cv.className = "embed-touch-cv";
        cv.dataset.vizId = b.id;
      }
      touchVizCanvases.set(b.id, cv);
      nodes.push(cv);
    }
    touchVizEl.replaceChildren(...nodes);
  }
  touchVizEl.hidden = false;
}

function renderTouchSliders(_widgets: readonly WidgetInfo[]): void {
  // Inline code sliders render directly inside the editor on all desktop & touch devices.
  if (slidersBarEl.childElementCount > 0) slidersBarEl.replaceChildren();
  slidersBarEl.hidden = true;
}

function syncVisualSubscriptions(): void {
  if (engineLoaded === null) return;
  const mask = inlineViz?.audioMask() ?? { maskLo: 0, maskHi: 0, needsTap: false };
  sendEngine((id) => ({
    type: "visuals",
    id,
    maskLo: playing ? mask.maskLo : 0,
    maskHi: playing ? mask.maskHi : 0,
    tap: playing && mask.needsTap,
    stereo: false,
  }));
}

function syncEditorWidgets(): void {
  if (editor === null) return;
  if (sliders !== null) {
    editor.setInlineWidgets(sliders.getEditorWidgets());
    if (sliders.getEntries().length === 0 && !slidersBarEl.hidden) {
      slidersBarEl.replaceChildren();
      slidersBarEl.hidden = true;
    }
  }
  if (inlineViz !== null) {
    const blocks = inlineViz.getBlockWidgets();
    editor.setBlockWidgets(blocks);
    syncTouchVizSlots(blocks);
    const hasStage = inlineViz.hasStageWidgets();
    vizCanvas.classList.toggle("viz-hidden", !hasStage);
    bodyEl.classList.toggle("has-stage", hasStage);
    if (blocks.length > 0) inlineViz.paintBlockWidgets(getBlockCanvas);
  }
  scheduleResize();
}

function ensureWidgetsLoaded(): Promise<void> {
  if (sliders !== null && inlineViz !== null) return Promise.resolve();
  if (widgetsLoading !== null) return widgetsLoading;
  widgetsLoading = import("./embed-widgets.ts")
    .then(({ InlineSliderManager: SCls, InlineVizManager: VCls }) => {
      sliders = new SCls({
        onLiveValue(sliderId, value) {
          sendEngine((id) => ({ type: "slider", id, sliderId, value }));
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
      inlineViz = new VCls();
      inlineViz.setCps(currentCps);
      if (pendingWidgets !== null) {
        sliders.setWidgets(pendingWidgets.widgets, pendingWidgets.text);
        inlineViz.setWidgets(pendingWidgets.widgets, pendingWidgets.text);
        renderTouchSliders(pendingWidgets.widgets);
        pendingWidgets = null;
      }
      syncEditorWidgets();
      syncVisualSubscriptions();
    })
    .catch(() => {
      widgetsLoading = null;
    });
  return widgetsLoading;
}

// ── Open-in-App Link Sync (`https://app.rustel.cc/#z=<encoded>`) ─────────────

let openSyncSeq = 0;
let openSyncTimer: ReturnType<typeof setTimeout> | undefined;

function updateOpenLink(code: string, immediate = false): void {
  clearTimeout(openSyncTimer);
  const seq = ++openSyncSeq;
  const target = wrapForEngine(code, currentLang);
  const run = () => {
    void encodeScoreZHash(target)
      .then((hash) => {
        if (seq !== openSyncSeq) return;
        openLink.href = `${APP_ORIGIN}/${hash}`;
      })
      .catch(() => {
        if (seq !== openSyncSeq) return;
        openLink.href = `${APP_ORIGIN}/#code=${encodeURIComponent(target)}`;
      });
  };
  if (immediate) {
    openLink.href = `${APP_ORIGIN}/#code=${encodeURIComponent(target)}`;
    run();
  } else {
    openSyncTimer = setTimeout(run, 250);
  }
}

// ── Auto-Resize Reporting to Parent ──────────────────────────────────────────

let lastReportedHeight = 0;
let resizeRaf = 0;
let cachedStagePadY: number | null = null;

function measureDesiredHeight(): number {
  const barH = document.querySelector<HTMLElement>(".embed-bar")?.offsetHeight || 42;
  const slidersH = slidersBarEl.hidden ? 0 : slidersBarEl.offsetHeight;
  const touchVizH = touchVizEl.hidden ? 0 : touchVizEl.offsetHeight;
  const root = editorHost.shadowRoot;
  if (root === null) return 152;
  const stage = root.querySelector<HTMLElement>(".ed-stage");
  const codeEl = root.querySelector<HTMLElement>(".ed-code");
  if (stage === null || codeEl === null) return 152;
  const contentH = Math.max(codeEl.scrollHeight, codeEl.offsetHeight);
  if (contentH <= 0) return 152;
  // Measure actual code + block widget slots cleanly without nested scrollbars.
  if (cachedStagePadY === null) {
    const cs = getComputedStyle(stage);
    const bcs = getComputedStyle(bodyEl);
    cachedStagePadY =
      (Number.parseFloat(cs.paddingTop) || 6) +
      (Number.parseFloat(cs.paddingBottom) || 24) +
      (Number.parseFloat(bcs.paddingTop) || 10) +
      (Number.parseFloat(bcs.paddingBottom) || 12);
  }
  return Math.max(88, Math.ceil(barH + slidersH + touchVizH + cachedStagePadY + contentH + 2));
}

function scheduleResize(): void {
  if (resizeRaf !== 0) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    const h = measureDesiredHeight();
    if (h !== lastReportedHeight) {
      lastReportedHeight = h;
      postToParent({ type: "rustel-embed:resize", height: h });
    }
  });
}

// ── Evaluation & Debounced Auto-Eval ─────────────────────────────────────────

let evalSeq = 0;
let autoEvalTimer: ReturnType<typeof setTimeout> | undefined;
let lastGoodCode = "";
let installCatalog: LintCatalog | null = null;
let soundsStarted = false;
let theoryTask: Promise<{
  scales?: { name: string; aliases?: string[] }[];
  chords?: { symbol: string }[];
}> | null = null;

function theoryTables() {
  theoryTask ??= fetch("theory.json")
    .then((response) =>
      response.ok
        ? (response.json() as Promise<{
            scales?: { name: string; aliases?: string[] }[];
            chords?: { symbol: string }[];
          }>)
        : {},
    )
    .catch(() => ({}));
  return theoryTask;
}

async function catalogForInstall(): Promise<LintCatalog | null> {
  if (currentLang !== "strudel") return null;
  if (installCatalog?.soundsSettled === true) return installCatalog;
  const theory = await theoryTables();
  const scales = theory.scales ?? [];
  const chords = theory.chords ?? [];
  installCatalog ??= lintCatalogOf(scales, chords, [], false);
  if (installCatalog.soundsSettled === true) return installCatalog;
  if (!soundsStarted) {
    soundsStarted = true;
    void askEngine((id) => ({ type: "getSampleCatalog", id }))
      .then((reply) => {
        const names = reply.type === "sampleCatalog" ? reply.items.map((item) => item.name) : [];
        installCatalog = lintCatalogOf(scales, chords, names, true);
      })
      .catch(() => {
        installCatalog = lintCatalogOf(scales, chords, [], true);
      });
  }
  return installCatalog;
}

function clearAutoEval(): void {
  clearTimeout(autoEvalTimer);
  autoEvalTimer = undefined;
}

function failureOf(reply: FromFrame): Refusal {
  if (reply.type === "failed") {
    return Object.assign(new Error(reply.error), { position: reply.position });
  }
  return new Error(reply.type === "fatal" ? reply.error : "Unexpected engine reply.");
}

function formatError(err: Refusal): string {
  const msg = playerFacingError(err.message);
  return err.position !== undefined ? `${err.position.line}:${err.position.column} ${msg}` : msg;
}

async function runEval(isAuto = false): Promise<void> {
  if (editor === null) return;
  if (!isAuto) primeAudioSession();
  clearAutoEval();
  const code = editor.text();
  const evalText = wrapForEngine(code, currentLang);
  if (isAuto && evalText === lastGoodCode) return;
  const seq = ++evalSeq;
  const mode: "play" | "set" = playing ? "set" : "play";
  if (!playing) {
    setStatus("loading", engineLoaded === null ? "loading engine…" : "evaluating…");
  }
  try {
    if (currentLang === "strudel") {
      const found = refusalOf(code, await catalogForInstall());
      if (seq !== evalSeq) return;
      if (found !== null) {
        const refused = refusedUpdate(found);
        throw Object.assign(new Error(refused.message), { position: refused.position });
      }
    }
    const reply = await askEngine((id) => ({ type: mode, id, text: evalText }));
    if (seq !== evalSeq) return;
    if (reply.type !== "done") throw failureOf(reply);
    playing = true;
    lastGoodCode = evalText;
    editor.clearMark();
    if (reply.cps !== undefined) {
      currentCps = reply.cps;
      inlineViz?.setCps(reply.cps);
    }
    if (currentLang === "strudel") {
      highlights.setGeneration(reply.generation, code);
      editor.setMiniLocations(
        reply.miniLocations !== undefined
          ? findPlainStringsFromBytes(code, reply.miniLocations)
          : null,
      );
    } else {
      highlights.clear();
      editor.setHighlights([]);
      editor.setMiniLocations(null);
    }
    if (reply.widgets !== undefined) {
      if (sliders !== null && inlineViz !== null) {
        sliders.setWidgets(reply.widgets, code);
        inlineViz.setWidgets(reply.widgets, code);
        renderTouchSliders(reply.widgets);
        syncEditorWidgets();
      } else if (reply.widgets.length > 0) {
        pendingWidgets = { widgets: reply.widgets, text: code };
        void ensureWidgetsLoaded();
      } else {
        renderTouchSliders([]);
      }
    }
    syncVisualSubscriptions();
    if (!isAuto) editor.flashEval("flash");
    setStatus("playing", "playing");
    postToParent({ type: "rustel-embed:playing" });
    if (mode === "play") {
      clearTimeout(unlockBannerTimer);
      unlockBannerTimer = setTimeout(() => {
        if (playing && audioState !== "running") {
          showUnlockBanner = true;
          syncEngineFramePlacement();
        }
      }, 400);
    }
  } catch (err) {
    if (seq !== evalSeq) return;
    const ref = err as Refusal;
    const msg = formatError(ref);
    if (ref.position !== undefined) {
      const line =
        currentLang === "tidal" || currentLang === "mondo"
          ? Math.max(1, ref.position.line - 1)
          : ref.position.line;
      editor.mark(line, ref.position.column);
    }
    // Keep last good score playing on syntax/eval error when already playing.
    setStatus("error", msg, ref.message);
    postToParent({ type: "rustel-embed:error", message: msg });
  }
}

async function stopPlayback(): Promise<void> {
  clearAutoEval();
  evalSeq += 1;
  clearTimeout(unlockBannerTimer);
  showUnlockBanner = false;
  syncEngineFramePlacement();
  const wasPlaying = playing;
  playing = false;
  lastGoodCode = "";
  highlights.clear();
  inlineViz?.clear();
  editor?.setHighlights([]);
  editor?.clearMark();
  setStatus("ready", "ready");
  if (engineLoaded !== null) {
    try {
      await askEngine((id) => ({ type: "stop", id }));
    } catch {}
    syncVisualSubscriptions();
  }
  if (wasPlaying) postToParent({ type: "rustel-embed:stopped" });
}

// ── Message Listeners (Engine Frame + Parent Host) ───────────────────────────

addEventListener("message", (event: MessageEvent) => {
  // 1. Messages from the cross-origin audio engine iframe
  if (
    engineFrame !== null &&
    event.origin === ENGINE_ORIGIN &&
    event.source === engineFrame.contentWindow
  ) {
    const data = event.data as FromFrame;
    switch (data.type) {
      case "frameReady":
        markEngineReady?.();
        break;
      case "audioGesture":
        audioState = data.state;
        syncEngineFramePlacement();
        if (data.tapped === true && !playing) void runEval(false);
        break;
      case "generation":
        highlights.adoptGeneration(data.generation, data.frame);
        inlineViz?.pruneFuture(data.generation, data.frame);
        break;
      case "telemetry":
        if (data.audio !== audioState) {
          audioState = data.audio;
          syncEngineFramePlacement();
        }
        if (playing && !document.hidden) {
          const { frame: f, sampleRate: sr, audioTap, slotTaps } = data;
          inlineViz?.updateFrame(f, sr, audioTap, slotTaps);
          if (inlineViz?.hasStageWidgets()) inlineViz.paintStage(vizCanvas);
          if (editor !== null) {
            editor.setHighlights(highlights.active(f, sr));
            inlineViz?.paintBlockWidgets(getBlockCanvas);
          }
        }
        break;
      case "traces":
        highlights.push(data.events);
        inlineViz?.pushTraces(data.events);
        break;
      case "fatal":
        engineBroken = data.error;
        playing = false;
        setStatus("error", playerFacingError(data.error), data.error);
        postToParent({ type: "rustel-embed:error", message: playerFacingError(data.error) });
        for (const fn of waiting.values()) fn(data);
        waiting.clear();
        break;
      case "sampleStatus":
      case "sampleWaveform":
      case "scalesStatus":
      case "recovered":
      case "recChunk":
        break;
      default:
        waiting.get(data.id)?.(data);
        waiting.delete(data.id);
        break;
    }
    return;
  }

  // 2. Host -> Embed control contract
  if (window.parent === window || event.source !== window.parent) return;
  const msg = event.data as Record<string, unknown> | null;
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
  switch (msg.type) {
    case "rustel-embed:set-code":
      if (typeof msg.code === "string" && editor !== null) {
        editor.setText(msg.code);
        editor.clearMark();
        updateOpenLink(msg.code, true);
        if (HAS_WIDGET_RE.test(msg.code) && sliders === null) {
          void ensureWidgetsLoaded();
        }
        scheduleResize();
        if (playing && autoEvalEnabled) {
          clearAutoEval();
          autoEvalTimer = setTimeout(() => void runEval(true), AUTO_EVAL_MS);
        }
      }
      break;
    case "rustel-embed:eval":
      void runEval(false);
      break;
    case "rustel-embed:stop":
      void stopPlayback();
      break;
    case "rustel-embed:set-lang":
      if (typeof msg.lang === "string") {
        currentLang = parseLang(msg.lang);
        lastGoodCode = "";
        if (editor !== null) updateOpenLink(editor.text(), true);
      }
      break;
    case "rustel-embed:set-autoeval":
      if (typeof msg.enabled === "boolean") {
        autoEvalEnabled = msg.enabled;
        autoEvalBox.checked = autoEvalEnabled;
        if (!autoEvalEnabled) clearAutoEval();
      }
      break;
  }
});

// ── UI Wiring & Boot ─────────────────────────────────────────────────────────

evalBtn.addEventListener("click", () => void runEval(false));
stopBtn.addEventListener("click", () => void stopPlayback());
autoEvalBox.addEventListener("change", () => {
  autoEvalEnabled = autoEvalBox.checked;
  if (!autoEvalEnabled) clearAutoEval();
});

window.addEventListener("keydown", (event) => {
  if (event.defaultPrevented) return;
  const mod = event.ctrlKey || event.metaKey || event.altKey;
  if (!mod) return;
  if (event.key === "Enter") {
    event.preventDefault();
    void runEval(false);
  } else if (event.key === "." || event.code === "Period") {
    event.preventDefault();
    void stopPlayback();
  }
});

async function resolveInitialCode(): Promise<string> {
  if (location.hash.length > 1) {
    const decoded = await decodeScoreHash(location.hash);
    if (decoded !== null) return decoded;
  }
  return DEFAULT_CODE;
}

async function boot(): Promise<void> {
  const initialCode = await resolveInitialCode();
  const ed = createEditor({
    parent: editorHost,
    text: initialCode,
    label: "Rustel score",
    onPlay: () => void runEval(false),
    onStop: () => void stopPlayback(),
    onStepSlider: (dir, fine) => {
      if (sliders === null || editor === null) return false;
      return sliders.stepAtCaret(editor.caret(), dir, fine);
    },
    onChange: (nextText) => {
      updateOpenLink(nextText);
      scheduleResize();
      if (playing && autoEvalEnabled && !sliders?.isRewriting()) {
        clearAutoEval();
        autoEvalTimer = setTimeout(() => void runEval(true), AUTO_EVAL_MS);
      }
    },
    onEdit: (from, to, insertLen) => {
      const nextText = ed.text();
      highlights.onEdit(from, to, insertLen);
      let widgetsChanged = false;
      if (sliders?.onEdit(from, to, insertLen, nextText)) {
        widgetsChanged = true;
      } else if (sliders === null && HAS_WIDGET_RE.test(nextText)) {
        void ensureWidgetsLoaded();
      }
      if (inlineViz?.onEdit(from, to, insertLen, nextText)) {
        widgetsChanged = true;
      }
      if (widgetsChanged) syncEditorWidgets();
    },
  });
  editor = ed;
  ed.setLineNumbers(true);
  ed.setWordWrap(true);
  ed.setAutoSuggest(false);

  // Comfortable embed editor sizing matching rustel.cc (zero inline styles, 0 bytes in editor.js).
  const shadow = editorHost.shadowRoot;
  if (shadow !== null && typeof CSSStyleSheet === "function") {
    const compact = new CSSStyleSheet();
    compact.replaceSync(".ed-code{min-height:calc(2.8 * 1.45em)}.ed-stage{padding:6px 10px 24px}");
    shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, compact];
    const stageEl = shadow.querySelector<HTMLElement>(".ed-stage");
    if (stageEl !== null && typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => scheduleResize()).observe(stageEl);
    }
  }

  updateOpenLink(initialCode, true);
  if (HAS_WIDGET_RE.test(initialCode)) {
    void ensureWidgetsLoaded();
  }
  setStatus("ready", "ready");
  scheduleResize();
  window.addEventListener("resize", scheduleResize);
  postToParent({ type: "rustel-embed:ready" });
}

void boot();
