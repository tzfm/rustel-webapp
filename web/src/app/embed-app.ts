// Lean embeddable Rustel player entry point (`/embed.html`, aliased at `/embed`).
// Renders the highlighted editor immediately and boots the cross-origin engine
// iframe, Worker, and AudioContext lazily on first Eval.

import {
  type FromFrame,
  type Refusal,
  recoveryText,
  type SoundWait,
  type ToFrame,
  type WidgetInfo,
} from "../protocol.ts";
import { createEditor, type Editor } from "./editor.ts";
import type { InlineSliderManager, InlineVizManager } from "./embed-widgets.ts";
import { GamepadFeed } from "./gamepad.ts";
import { findPlainStringsFromBytes, HighlightTracker } from "./highlights.ts";
import { KeyFeed } from "./key-feed.ts";
import { PointerFeed } from "./pointer.ts";
import { playerFacingError } from "./share.ts";
import { decodeScoreHash, encodeScoreZHash } from "./share-codec.ts";

const APP_ORIGIN = __APP_ORIGIN__;
const ENGINE_ORIGIN = __ENGINE_ORIGIN__;
const ANSWER_MS = 20_000;
const AUTO_EVAL_MS = 350;
/** The number of `tp_lint` that compares two scores. */
const COMPARE = 4;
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

const params = new URLSearchParams(location.search);
const embedId = params.get("id") ?? "";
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
  const canStop = playing || kind === "loading";
  // A button that turns off loses the keyboard.
  if (!canStop && document.hasFocus() && document.activeElement === stopBtn) evalBtn.focus();
  stopBtn.disabled = !canStop;
}

function showPlaying(): void {
  setStatus("playing", "playing");
  postToParent({ type: "rustel-embed:playing" });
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
  // Tab skips the frame, unless the frame shows its button. A parked frame lets go of the
  // keyboard, which a click on its button gave it.
  engineFrame.tabIndex = -1;
  if (!engineFrameReady || audioState === "running") {
    showUnlockBanner = false;
    clearTimeout(unlockBannerTimer);
    engineFrame.className = "engine-parked";
    engineFrame.blur();
    return;
  }
  if (playing && (showUnlockBanner || audioState === "interrupted")) {
    engineFrame.className = "engine-banner";
    engineFrame.tabIndex = 0;
    return;
  }
  engineFrame.className = "engine-parked";
}

function resetEngineFrame(): void {
  if (engineFrame !== null) {
    engineFrame.remove();
    engineFrame = null;
  }
  engineLoaded = null;
  engineFrameReady = false;
  markEngineReady = null;
}

function ensureEngineFrame(): Promise<void> {
  if (engineLoaded !== null) return engineLoaded;
  const frame = document.createElement("iframe");
  frame.id = "engine";
  frame.title = "audio engine";
  frame.allow = "cross-origin-isolated; autoplay";
  frame.src = `${ENGINE_ORIGIN}/frame.html`;
  frame.className = "engine-parked";
  frame.tabIndex = -1;
  engineFrame = frame;
  engineLoaded = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (engineFrame === frame) resetEngineFrame();
      reject(new Error("Engine frame timed out."));
    }, ANSWER_MS);
    const done = () => {
      if (engineFrameReady || engineFrame !== frame) return;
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
  void engineLoaded
    .then(() => {
      engineFrame?.contentWindow?.postMessage(build(id), ENGINE_ORIGIN);
    })
    .catch(() => {});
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

/** Takes the widgets of a score, now or when their code is here. */
function placeWidgets(widgets: WidgetInfo[], score: string): void {
  if (sliders !== null && inlineViz !== null) {
    sliders.setWidgets(widgets, score);
    inlineViz.setWidgets(widgets, score);
  } else {
    pendingWidgets = { widgets, text: score };
    if (widgets.length > 0) void ensureWidgetsLoaded();
  }
  rebind(editor?.text() ?? score);
  renderTouchSliders(widgets);
}

/** Puts what the last evaluation gave where `text` has it. */
function rebind(text: string): void {
  for (const it of [highlights, sliders, inlineViz]) it?.rebind(text);
  editor?.setMiniLocations(findPlainStringsFromBytes(lastGoodCode, miniLocations, text));
  syncEditorWidgets();
  syncVisualSubscriptions();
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
        placeWidgets(pendingWidgets.widgets, pendingWidgets.text);
        pendingWidgets = null;
      }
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
  if (code.trim() === "") {
    openLink.href = `${APP_ORIGIN}/`;
    return;
  }
  const run = () => {
    void encodeScoreZHash(code)
      .then((hash) => {
        if (seq !== openSyncSeq) return;
        openLink.href = `${APP_ORIGIN}/${hash}`;
      })
      .catch(() => {
        if (seq !== openSyncSeq) return;
        openLink.href = `${APP_ORIGIN}/#code=${encodeURIComponent(code)}`;
      });
  };
  if (immediate) {
    openLink.href = `${APP_ORIGIN}/#code=${encodeURIComponent(code)}`;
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
  const barH = document.querySelector<HTMLElement>(".embed-bar")?.offsetHeight || 34;
  const slidersH = slidersBarEl.hidden ? 0 : slidersBarEl.offsetHeight;
  const touchVizH = touchVizEl.hidden ? 0 : touchVizEl.offsetHeight;
  const root = editorHost.shadowRoot;
  if (root === null) return 120;
  const stage = root.querySelector<HTMLElement>(".ed-stage");
  const codeEl = root.querySelector<HTMLElement>(".ed-code");
  if (stage === null || codeEl === null) return 120;
  // Measure actual code + block widget slots cleanly without nested scrollbars.
  if (cachedStagePadY === null) {
    const cs = getComputedStyle(stage);
    cachedStagePadY =
      (Number.parseFloat(cs.paddingTop) || 6) + (Number.parseFloat(cs.paddingBottom) || 10);
  }
  const contentH = Math.max(codeEl.scrollHeight, codeEl.offsetHeight);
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
/** The last evaluation, when it is not on its way any more. */
let endedSeq = 0;
let autoEvalTimer: ReturnType<typeof setTimeout> | undefined;
let lastGoodCode = "";
/** The byte ranges of the mini-notation in `lastGoodCode`. */
let miniLocations: [number, number][] | undefined;
let onSoundsReady: (() => void) | undefined;
const pointer = new PointerFeed();
const gamepad = new GamepadFeed();
const keys = new KeyFeed(sendEngine);

function clearAutoEval(): void {
  clearTimeout(autoEvalTimer);
  autoEvalTimer = undefined;
}

function scheduleAutoEval(): void {
  clearAutoEval();
  autoEvalTimer = setTimeout(() => void runAutoEval(), AUTO_EVAL_MS);
}

/** Whether a text holds the instructions of the score that plays, and no other one. */
async function playsAlready(code: string): Promise<boolean> {
  const last = sliders?.playingText() || lastGoodCode;
  if (code === last) return true;
  const text = `${last}\0${code}`;
  const reply = await askEngine((id) => ({ type: "lint", id, text, lang: COMPARE })).catch(
    () => null,
  );
  return reply?.type === "linted" && reply.diags.length > 0;
}

/** Evaluates the score after a pause in the typing. One without a new instruction, as a new line
 * or half a label, changes nothing: a `oneshot` lane does not play once more. */
async function runAutoEval(): Promise<void> {
  if (editor === null) return;
  const code = editor.text();
  const seq = evalSeq;
  const isSilent = seq === endedSeq && (await playsAlready(code));
  if (seq !== evalSeq || !playing || !autoEvalEnabled) return;
  if (editor.text() !== code) {
    scheduleAutoEval();
    return;
  }
  if (!isSilent) {
    await runEval(true);
    return;
  }
  // An edit can have broken a call or a note, and the next one mended it.
  rebind(code);
  editor.clearMark();
  if (statusEl.classList.contains("is-error")) showPlaying();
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

/** Evaluates the score. One that waited for its sounds comes back with its `code`. */
async function runEval(
  isAuto = false,
  sounds: SoundWait = "wait",
  code = editor?.text(),
): Promise<void> {
  if (editor === null || code === undefined) return;
  if (!isAuto) {
    primeAudioSession();
    if (engineBroken !== null) {
      engineBroken = null;
      lastGoodCode = "";
      resetEngineFrame();
    }
  }
  clearAutoEval();
  const seq = ++evalSeq;
  const mode: "play" | "set" = playing ? "set" : "play";
  if (!playing) {
    setStatus("loading", engineLoaded === null ? "loading engine…" : "evaluating…");
  }
  try {
    const reply = await askEngine((id) => ({ type: mode, id, text: code, sounds }));
    if (seq !== evalSeq) return;
    if (reply.type === "waits") {
      const ready = new Promise<void>((done) => {
        onSoundsReady = done;
      });
      if (!playing) setStatus("loading", "loading sounds…");
      await ready;
      if (seq === evalSeq) await runEval(isAuto, "came", code);
      return;
    }
    if (reply.type !== "done") throw failureOf(reply);
    playing = true;
    lastGoodCode = code;
    editor.clearMark();
    if (reply.cps !== undefined) {
      currentCps = reply.cps;
      inlineViz?.setCps(reply.cps);
    }
    highlights.setGeneration(reply.generation, code);
    miniLocations = reply.miniLocations;
    placeWidgets(reply.widgets ?? [], code);
    if (!isAuto) editor.flashEval("flash");
    // The sliders that moved play already.
    if (autoEvalEnabled && editor.text() !== (sliders?.playingText() ?? code)) scheduleAutoEval();
    showPlaying();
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
      editor.mark(ref.position.line, ref.position.column);
    }
    // Keep last good score playing on syntax/eval error when already playing.
    setStatus("error", msg, ref.message);
    postToParent({ type: "rustel-embed:error", message: msg });
  } finally {
    if (seq === evalSeq) endedSeq = seq;
  }
}

async function stopPlayback(): Promise<void> {
  clearAutoEval();
  evalSeq += 1;
  clearTimeout(unlockBannerTimer);
  showUnlockBanner = false;
  const wasPlaying = playing;
  playing = false;
  syncEngineFramePlacement();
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
        if (playing && data.state !== "running" && data.tapped !== true) {
          showUnlockBanner = true;
        }
        syncEngineFramePlacement();
        if (data.tapped === true) {
          if (!playing || engineBroken !== null || data.reset === true) {
            if (data.reset === true) {
              playing = false;
              lastGoodCode = "";
            }
            void runEval(false);
          }
        } else if (data.reset === true && playing) {
          playing = false;
          lastGoodCode = "";
          if (data.state === "running") void runEval(false);
          else {
            syncEngineFramePlacement();
            setStatus("ready", "ready");
          }
        }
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
        keys.sync(data.generation, playing ? lastGoodCode : "");
        if (playing && !document.hidden) {
          const { frame: f, sampleRate: sr, audioTap, slotTaps } = data;
          pointer.sync(data.generation, () => lastGoodCode, sendEngine);
          gamepad.sync(data.generation, () => lastGoodCode, sendEngine);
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
        lastGoodCode = "";
        clearAutoEval();
        clearTimeout(unlockBannerTimer);
        showUnlockBanner = false;
        syncEngineFramePlacement();
        highlights.clear();
        inlineViz?.clear();
        editor?.setHighlights([]);
        setStatus("error", playerFacingError(data.error), data.error);
        postToParent({ type: "rustel-embed:error", message: playerFacingError(data.error) });
        for (const fn of waiting.values()) fn(data);
        waiting.clear();
        break;
      case "recovered": {
        if (!data.kept) {
          playing = false;
          lastGoodCode = "";
          clearAutoEval();
          clearTimeout(unlockBannerTimer);
          showUnlockBanner = false;
          syncEngineFramePlacement();
          highlights.clear();
          inlineViz?.clear();
          editor?.setHighlights([]);
          syncVisualSubscriptions();
          postToParent({ type: "rustel-embed:stopped" });
        }
        const msg = recoveryText(data.reason, data.kept);
        setStatus("error", msg, msg);
        postToParent({ type: "rustel-embed:error", message: msg });
        break;
      }
      case "soundsReady":
        onSoundsReady?.();
        break;
      case "catalogChanged":
      case "sampleStatus":
      case "sampleWaveform":
      case "scalesStatus":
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
        rebind(editor.text());
        updateOpenLink(msg.code, true);
        if (HAS_WIDGET_RE.test(msg.code) && sliders === null) {
          void ensureWidgetsLoaded();
        }
        scheduleResize();
        if (playing && autoEvalEnabled) scheduleAutoEval();
      }
      break;
    case "rustel-embed:eval":
      void runEval(false);
      break;
    case "rustel-embed:stop":
      void stopPlayback();
      break;
    case "rustel-embed:set-autoeval":
      if (typeof msg.enabled === "boolean") {
        autoEvalEnabled = msg.enabled;
        autoEvalBox.checked = autoEvalEnabled;
        if (!autoEvalEnabled) clearAutoEval();
      }
      break;
    case "rustel-embed:set-theme":
      if (msg.theme === "light") document.documentElement.dataset.theme = "light";
      else delete document.documentElement.dataset.theme;
      editor?.refreshTheme();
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

// A click beside the text does not take the keyboard from it. A finger closes the on-screen one.
window.addEventListener("pointerdown", (event) => {
  const [at] = event.composedPath();
  if (event.pointerType === "touch" || document.activeElement !== editorHost) return;
  if (at instanceof Element && at.closest(".embed-bar,.ed-gutters")) event.preventDefault();
});

// A label gives the keyboard to its box.
autoEvalBox.parentElement?.addEventListener("click", (event) => {
  if (event.target === autoEvalBox) return;
  event.preventDefault();
  autoEvalBox.click();
});

// A slider of the score keeps its own keys. What else types goes to the text.
window.addEventListener(
  "keydown",
  (event) => {
    const [at] = event.composedPath();
    const chord = event.ctrlKey || event.metaKey || event.altKey;
    if (event.key.length !== 1 || /[-.\d]/.test(event.key)) return;
    if (chord && !event.getModifierState("AltGraph")) return;
    if (at instanceof Element && at.matches(".ed-inline-slot")) editor?.focus();
  },
  true,
);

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
    onStepSlider: (dir) => {
      if (sliders === null || editor === null) return false;
      return sliders.stepAtCaret(editor.caret(), dir);
    },
    onChange: (nextText) => {
      updateOpenLink(nextText);
      scheduleResize();
      if (playing && autoEvalEnabled && !sliders?.isRewriting()) scheduleAutoEval();
    },
    onEdit: (from, to, insertLen, history) => {
      const nextText = ed.text();
      highlights.onEdit(from, to, insertLen);
      let widgetsChanged = false;
      if (sliders?.onEdit(from, to, insertLen, nextText, history)) {
        widgetsChanged = true;
      } else if (sliders === null && HAS_WIDGET_RE.test(nextText)) {
        void ensureWidgetsLoaded();
      }
      if (inlineViz?.onEdit(from, to, insertLen, nextText)) {
        widgetsChanged = true;
        syncVisualSubscriptions();
      }
      if (widgetsChanged) syncEditorWidgets();
    },
  });
  editor = ed;
  ed.setLineNumbers(true);
  ed.setWordWrap(true);
  ed.setAutoSuggest(false);

  // Tighten embed editor min-height via adoptedStyleSheets (zero inline styles, 0 bytes in editor.js).
  const shadow = editorHost.shadowRoot;
  if (shadow !== null && typeof CSSStyleSheet === "function") {
    const compact = new CSSStyleSheet();
    compact.replaceSync(".ed-code{min-height:2.9em}.ed-stage{padding:6px 10px 10px}");
    const input = shadow.querySelector("textarea");
    input?.setAttribute("aria-description", "Escape, then Tab leaves the editor.");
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
