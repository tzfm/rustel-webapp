// Lazy-loaded studio tools bundle (0 first-load bytes):
// - Docked right columns: Knobs (caret param rails), Score Outline, Reference & Sounds (incl. 128 GM)
// - Docked bottom bands: 16-orbit Mixer Desk, Memory Breakdown, Examples, Web MIDI, Log
// - Inline Find bar (text + regex), Piano Mode (playable keyboard synth)
// - Centered TUI modal sheets: Keyboard Reference, Export WAV, Rename Scene, About
//
// Zero inline styles: strict `style-src 'self'` CSP compliant.

import { dropOffline } from "../offline-reset.ts";
import type {
  FormatOptions,
  FromFrame,
  RawLintDiag,
  SampleCacheStats,
  SampleSourceConfig,
  SampleSourceReport,
  SampleStatusEvent,
  Telemetry,
  ToFrame,
  TraceEvent,
} from "../protocol.ts";
import {
  type AuditionReq,
  type BrowserTab,
  type RefItem,
  StudioBrowser,
  type TheoryChord,
  type TheoryScale,
} from "./browser.ts";
import {
  type CompletionCatalog,
  computeCompletions,
  lookupSignatureDoc,
  resolveDocTarget,
  resolveHoverTarget,
} from "./complete.ts";
import { CompletionMenu } from "./completion-menu.ts";
import {
  clockField,
  DeviceDockPopover,
  type DeviceDockTab,
  enumerateStudioDevices,
  type IoPrefs,
  loadIoPrefs,
  offsetField,
  releaseClocks,
  saveIoPrefs,
  WebcamManager,
} from "./device-dock.ts";
import { DueEvents } from "./due-events.ts";
import type { EditorHoverTip, OverlayMetrics } from "./editor.ts";
import {
  composeExamplePreview,
  computePreviewProgress,
  type ExampleEntry,
  insertExampleIntoScore,
  lanedExample,
  type PreviewProgressState,
  stackedExample,
  tokenizeExampleCode,
} from "./example-helpers.ts";
import { downloadBlob, type ExportHost, exportCommand, exportForm } from "./export-wav.ts";
import { FindBar, type FindHost } from "./find-bar.ts";
import { GamepadFeed } from "./gamepad.ts";
import {
  findPlainStringsFromBytes,
  HighlightTracker,
  refreshHighlightTheme,
} from "./highlights.ts";
import type { HydraEngine, HydraPresetId } from "./hydra.ts";
import { type AskFrameFn, uploadAndPersistSample } from "./ingest.ts";
import { InlineSliderManager } from "./inline-sliders.ts";
import { InlineVizManager } from "./inline-viz.ts";
import { computeSmartInsertion, type InsertPayload } from "./insert.ts";
import { KeyFeed } from "./key-feed.ts";
import { isTravel, type Travel } from "./knob-ranges.ts";
import { KnobsPanel, type KnobsScope } from "./knobs.ts";
import { LAUNCH_UNITS, Launch } from "./launch.ts";
import {
  convertRawLintDiags,
  type LintCatalog,
  type LintDiagnostic,
  lintScore,
  paintDiagnosticSquiggles,
} from "./lint.ts";
import { type MenuState, StudioMenuBar } from "./menus.ts";
import { MidiBridge, type MidiDeviceInfo, type MidiState } from "./midi.ts";
import { createEditorMinimap } from "./minimap.ts";
import { focusBack, keepFocus, listKey, useVimLists, wirePanelKeys } from "./panel-keys.ts";
import { PointerFeed } from "./pointer.ts";
import { Readiness } from "./readiness.ts";
import { formatRecDuration, type RecordedTake, StudioRecorder } from "./recorder.ts";
import { KINDS } from "./reference-kinds.ts";
import {
  deleteLocalSampleBank,
  formatBytes,
  loadSampleSources,
  saveSampleSources,
} from "./sample-store.ts";
import { type ScoreNames, scoreNames } from "./score-names.ts";
import { maskCommentsAndStrings, skipQuotedEnd, textEdits } from "./score-text.ts";
import { selectField } from "./select-field.ts";
import { writeSession } from "./session-file.ts";
import {
  PerformanceRecorder,
  PerformanceReplayer,
  type PerformanceTape,
  type PlayedScore,
  parseImportedTape,
} from "./session-tape.ts";
import { SetPanel } from "./set-panel.ts";
import type {
  EvalAnim,
  LimiterCharacter,
  SceneItem,
  ScoreLanguage,
  SpectrumStyle,
  ThemeId,
  UserPrefs,
} from "./share.ts";
import { copyLater, shareScore } from "./share-link.ts";
import { SoundLibrary } from "./sound-library.ts";
import { VisualEngine, type VisualMode } from "./visuals.ts";
import type { Workstation } from "./workstation.ts";

export { hydrateSamples, ingestFilesIntoStudio, ingestSamples } from "./ingest.ts";
export { applyScoreHash, cancelScoreUrlSync, syncScoreUrl } from "./share-link.ts";
export type {
  AuditionReq,
  BrowserTab,
  CompletionCatalog,
  DeviceDockTab,
  HydraEngine,
  HydraPresetId,
  InsertPayload,
  LintCatalog,
  LintDiagnostic,
  MenuState,
  MidiDeviceInfo,
  MidiState,
  VisualMode,
};
export {
  computeCompletions,
  computeSmartInsertion,
  createEditorMinimap,
  downloadBlob,
  findPlainStringsFromBytes,
  HighlightTracker,
  InlineSliderManager,
  InlineVizManager,
  lintScore,
  lookupSignatureDoc,
  MidiBridge,
  paintDiagnosticSquiggles,
  refreshHighlightTheme,
  resolveDocTarget,
  resolveHoverTarget,
  StudioMenuBar,
  textEdits,
  VisualEngine,
};

/** The actions of the command line that a replay or a prebake can refuse. */
const COMMAND_ACTIONS: Record<string, string> = {
  w: "scene:save",
  write: "scene:save",
  wq: "scene:save",
  x: "scene:save",
  xit: "scene:save",
  export: "transport:export-wav",
  wav: "transport:export-wav",
  share: "file:share",
  bpm: "tempo",
  cps: "tempo",
};

/** Limits for the offline samples, by their name in `:offline`. */
const AUDIO_CACHE_LIMITS: Record<string, number> = {
  off: 0,
  "256m": 256 * 1024 ** 2,
  "1g": 1024 ** 3,
  max: Infinity,
};

/** `theory.json`: the scales and chords to list, and every other chord spelling. */
interface Theory {
  scales?: TheoryScale[];
  chords?: TheoryChord[];
  spellings?: string[];
}

/** What the formatter of native rustel does without a setting. */
export const FORMAT_DEFAULTS: Required<UserPrefs["format"]> = {
  indent: 2,
  width: 80,
  chains: "auto",
  lanes: "one",
  onSave: false,
};

const isMobileTools = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(max-width:760px),(pointer:coarse)").matches;

export function syncEditorHover(
  ed: {
    text(): string;
    caret(): number;
    setHoverTip(tip: ReturnType<typeof resolveHoverTarget>["tip"]): void;
    setDocHint(hint: string | null): void;
  },
  hoverOffset: number | null,
  selStart: number,
  selEnd: number,
  diags: readonly LintDiagnostic[],
  names: ScoreNames | null,
): void {
  if (isMobileTools()) {
    ed.setHoverTip(null);
    ed.setDocHint(null);
    return;
  }
  const findOpen = !document.getElementById("find-bar")?.hidden;
  const { tip, docHint } = resolveHoverTarget(
    ed.text(),
    hoverOffset,
    ed.caret(),
    selStart,
    hoverOffset === null && findOpen ? selStart : selEnd,
    diags,
    names,
  );
  ed.setHoverTip(tip);
  ed.setDocHint(docHint);
}

export function applySmartInsert(
  target: {
    text(): string;
    replaceSlice(from: number, to: number, insert: string): void;
    selectRange(from: number, to: number): void;
    focus(): void;
  },
  offset: number,
  itemOrRaw: InsertPayload | string,
  keepFocus = false,
): void {
  try {
    const item =
      typeof itemOrRaw === "string" ? (JSON.parse(itemOrRaw) as InsertPayload) : itemOrRaw;
    const res = computeSmartInsertion(target.text(), offset, item);
    target.replaceSlice(res.from, res.to, res.text);
    const caret = res.from + res.text.length;
    target.selectRange(caret, caret);
    if (!keepFocus) target.focus();
  } catch {
    // Ignore malformed drag payload.
  }
}

const LANG_IDS: Record<Exclude<ScoreLanguage, "scd">, number> = { strudel: 0, mondo: 1, tidal: 2 };

let activeLintSeq = 0;

export function runLintForEditor(
  getText: () => string | undefined,
  getLang: () => ScoreLanguage,
  catalog: LintCatalog | null,
  err: string,
  pos: { line: number; column: number } | null,
  chip: HTMLElement,
  askFrame: AskFrameFn,
  onResult: (
    diags: LintDiagnostic[],
    painter: ((m: OverlayMetrics) => void) | null,
    summary: { count: number; msg: string; pos: { line: number; column: number } } | null,
  ) => void,
): void {
  const text = getText();
  if (text === undefined) return;
  const lang = getLang();
  const seq = ++activeLintSeq;
  const apply = (wasm?: readonly RawLintDiag[]) => {
    if (getText() === undefined) return;
    const res = lintAndSyncChip(text, catalog, err, pos, chip, lang, wasm);
    onResult(
      res.diags,
      res.diags.length > 0 ? (m) => paintDiagnosticSquiggles(m, res.diags) : null,
      res.summary,
    );
  };
  apply();
  // The SuperCollider compiler reports errors at evaluation. The linter has no SC parser.
  if (lang === "scd") return;
  void askFrame((id) => ({ type: "lint", id, text, lang: LANG_IDS[lang] }))
    .then((r) => {
      if (seq !== activeLintSeq || getText() !== text || getLang() !== lang) return;
      if (r.type === "linted") apply(r.diags);
      else if (lang !== "strudel") apply([]);
    })
    .catch(() => {
      if (seq === activeLintSeq && lang !== "strudel") apply([]);
    });
}

export function lintAndSyncChip(
  text: string,
  catalog: LintCatalog | null,
  err: string,
  pos: { line: number; column: number } | null,
  chip: HTMLElement,
  lang: ScoreLanguage = "strudel",
  wasmDiags?: readonly RawLintDiag[],
): {
  diags: LintDiagnostic[];
  summary: { count: number; msg: string; pos: { line: number; column: number } } | null;
} {
  const fromWasm = wasmDiags?.length ? convertRawLintDiags(text, wasmDiags) : [];
  let diags: LintDiagnostic[];
  if (lang !== "strudel") {
    diags = fromWasm;
  } else {
    diags = lintScore(text, catalog);
    if (fromWasm.length > 0) {
      const seen = new Set(diags.map((d) => `${d.from}:${d.message}`));
      for (const d of fromWasm) {
        const key = `${d.from}:${d.message}`;
        if (!seen.has(key)) {
          seen.add(key);
          diags.push(d);
        }
      }
      diags.sort((a, b) => a.from - b.from || (a.severity === "error" ? -1 : 1));
    }
  }
  // The engine refuses a score for a reason that the linter can have found too.
  const isListed = diags.some(
    (d) => err === d.message || err === `${d.line}:${d.column} · ${d.message}`,
  );
  if (err !== "" && !isListed) {
    const { line, column } = pos ?? { line: 0, column: 0 };
    let at = 0;
    let curLine = 1;
    while (curLine < line && at < text.length) {
      if (text.charCodeAt(at) === 10) curLine += 1;
      at += 1;
    }
    const from = Math.min(text.length, at + Math.max(0, column - 1));
    diags.unshift({
      severity: "error",
      message: err,
      line,
      column,
      from,
      to: Math.min(text.length, from + 1),
      source: "engine",
    });
  }
  let errs = 0;
  let warns = 0;
  let lintCount = 0;
  let firstLint: LintDiagnostic | null = null;
  for (let i = 0; i < diags.length; i += 1) {
    const d = diags[i];
    if (d.severity === "error") {
      errs += 1;
      if (d.source === "lint") {
        lintCount += 1;
        if (firstLint === null) firstLint = d;
      }
    } else warns += 1;
  }
  chip.textContent =
    errs > 0
      ? warns > 0
        ? `✕ ${errs} · ⚠ ${warns}`
        : `✕ ${errs}`
      : warns > 0
        ? `⚠ ${warns}`
        : "✓ 0";
  chip.className = errs > 0 ? "chip-link has-err" : warns > 0 ? "chip-link has-warn" : "chip-link";
  const summary =
    firstLint === null
      ? null
      : {
          count: lintCount,
          msg: `${firstLint.line}:${firstLint.column} · ${firstLint.message}`,
          pos: { line: firstLint.line, column: firstLint.column },
        };
  return { diags, summary };
}

function formatGainDb(gain: number): string {
  if (gain <= 1e-4) return "-inf";
  const db = 20 * Math.log10(gain);
  const clamped = Math.abs(db) < 0.05 ? 0 : db;
  return `${clamped >= 0 ? "+" : ""}${clamped.toFixed(1)}dB`.replace(/^\+0\.0dB$/, "0.0dB");
}

function dbTravel(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  if (db >= 6) return 1;
  if (db <= -20) return ((db + 60) / 40) * 0.4;
  return 0.4 + ((db + 20) / 26) * 0.6;
}

function travelDb(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c <= 0.4 ? -60 + (c / 0.4) * 40 : -20 + ((c - 0.4) / 0.6) * 26;
}

function asciiGauge(value: number, max: number, width = 16): { text: string; cls: string } {
  const ratio = Math.max(0, Math.min(1, value / Math.max(1e-6, max)));
  const filled = Math.round(ratio * width);
  const text = `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
  const cls =
    ratio >= 0.85 ? "mem-gauge is-peak" : ratio >= 0.6 ? "mem-gauge is-warn" : "mem-gauge";
  return { text, cls };
}

export type SidePanelId = "closed" | "set" | "knobs" | "outline" | "reference";
export type BottomPanelId =
  | "closed"
  | "mixer"
  | "memory"
  | "examples"
  | "midi"
  | "problems"
  | "log";
export type SheetId = "help" | "export" | "rename" | "clear" | "settings" | "about";

/** The log lines of the engine that raise the warning badge. */
const WARNING = /^\[(query error|voice (refused|notice)|samples|midi|warn)\]/;

export interface ToolsHost extends ExportHost, FindHost {
  /** The panes, the lanes and the tabs. Null until they are there. */
  workstation(): Workstation | null;
  getText(): string;
  /** The score of the last update, with the code that plays it in any language. */
  getPlaying(): (PlayedScore & { code: string }) | null;
  getCaret(): number;
  getCps(): number;
  getSceneCount(): number;
  getSceneBytes(): number;
  getTelemetry(): Telemetry | null;
  getLogs(): readonly string[];
  getMixerState(): {
    master: number;
    savedMaster?: number;
    orbits: number[];
    muted: boolean[];
    solo: number;
  };
  getPrefs(): UserPrefs;
  /** Counts the evaluations and the stops. */
  evaluations(): number;
  /** The scene in the editor. */
  activeScene(): SceneItem;
  hasScene(scene: Pick<SceneItem, "id">): boolean;
  /** The errors of the score. */
  getProblems(): number;
  onUpdatePrefs(patch: Partial<UserPrefs>): void;
  onReplaceSlice(from: number, to: number, insert: string, coalesceKey?: string): void;
  /** Evaluates the focused score when it is the one that plays. `read` can give another text of
   * it, once no other evaluation is on its way. */
  onEvaluate(read?: () => string | undefined): Promise<void>;
  /** Shows how an evaluation of a scene ends. */
  show(task: Promise<void>, sent: string, sceneId: number): unknown;
  /** Puts what the last evaluation gave where `text` has it. */
  rebind(text: string): void;
  /** The text of the last evaluation, with the numbers that its sliders play now. */
  playingScore(): string | undefined;
  /** The sliders that play, when their score is the focused one. */
  liveSliders(): InlineSliderManager | null;
  onJumpOffset(offset: number, selectEnd?: number, focus?: boolean): void;
  onInsertSnippet(snippet: string): void;
  onInsertItem(item: InsertPayload, keepFocus: boolean): void;
  isLoading(): boolean;
  onPreview(state: "loading" | "playing" | null): void;
  onHydraPreview(code: string | null): void;
  onMixerChange(master: number, orbits: number[], muted: boolean[], solo: number): void;
  onUploadFiles(files: FileList): void;
  onClearSamples(): void;
  onClearLogs(): void;
  onMidiClockCps(cps: number): void;
  isPlaying(): boolean;
  isPlayingActiveScene?(): boolean;
  sendFrame(build: (id: number) => ToFrame): void;
  setRecChunkSink(fn: ((pcm: Float32Array, sr: number) => void) | null): void;
  onSetWebcamVideo(video: HTMLVideoElement | null): void;
  /** Plays the scene of a replay. */
  onReplayPlay(rewind: boolean, sceneId: number): Promise<unknown> | undefined;
  onReplayStop(): void;
  onReplaySlider(sliderId: string, value: number): void;
  onRenameScene(name: string): void;
  onPianoStatus(text: string | null, chordSnippet: string | null): void;
  /** Runs an action. A save with a format gives the promise of its end. */
  onAction(action: string): unknown;
  onCloseSide(): void;
  onCloseBottom(): void;
}

/** What the engine frame tells of the sounds and the scales. */
type SoundNews = Extract<
  FromFrame,
  {
    type: "catalogChanged" | "sampleStatus" | "sampleWaveform" | "scalesStatus" | "soundsReady";
  }
>;

const ORBIT_SCAN_RE = /\/\/|\/\*|["'`]|\.(?:orbit|o)\s*\(\s*(\d{1,2})\s*\)/g;

/** Scans `.orbit(n)` / `.o(n)` literals (0..15) outside comments and strings into a 16-bit mask with zero allocations. */
export function scanTextOrbitMask(src: string): number {
  if (!src.includes(".o")) return 0;
  let mask = 0;
  ORBIT_SCAN_RE.lastIndex = 0;
  let m = ORBIT_SCAN_RE.exec(src);
  while (m !== null) {
    if (m[1] !== undefined) {
      const val = Number(m[1]);
      if (val >= 0 && val < 16) mask |= 1 << val;
    } else {
      const at = m.index;
      const tok = m[0];
      let end: number;
      if (tok === "//") {
        const nl = src.indexOf("\n", at + 2);
        if (nl < 0) break;
        end = nl + 1;
      } else if (tok === "/*") {
        const close = src.indexOf("*/", at + 2);
        if (close < 0) break;
        end = close + 2;
      } else {
        end = skipQuotedEnd(src, at, tok);
      }
      ORBIT_SCAN_RE.lastIndex = end;
    }
    m = ORBIT_SCAN_RE.exec(src);
  }
  return mask;
}

const OUTLINE_CHAIN_RE =
  /\.(s|sound|bank|lpf|hpf|room|delay|orbit|gain|fast|slow|scale|voicing)\s*\(/g;

// ── Outline Parser ───────────────────────────────────────────────────────────

export interface OutlineRow {
  label: string;
  detail: string;
  depth: number;
  line: number;
  offset: number;
  endOffset: number;
}

const OUTLINE_LABEL_RE = /^([_$][\w$]*|\w+)\s*:(?!:)/;
const OUTLINE_DECL_RE = /^(?:const|let|var|function)\s+([a-zA-Z_$][\w$]*)/;
const OUTLINE_CALL_RE = /^(setcps|setcpm|samples|register|all|stack|note|s|sound|chord)\s*\(/;

export function extractOutline(text: string): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const len = text.length;
  const maskedAll = maskCommentsAndStrings(text);
  let offset = 0;
  let lineNum = 1;
  let currentTop: OutlineRow | null = null;
  while (offset <= len) {
    const nl = text.indexOf("\n", offset);
    const lineStart = offset;
    const lineEnd = nl < 0 ? len : nl;
    offset = lineEnd + 1;
    const curLine = lineNum++;

    let rawLead = lineStart;
    while (rawLead < lineEnd) {
      const c = text.charCodeAt(rawLead);
      if (c === 32 || c === 9 || c === 13) rawLead += 1;
      else break;
    }
    if (rawLead >= lineEnd) {
      if (currentTop !== null) {
        currentTop.endOffset = lineStart;
        currentTop = null;
      }
      continue;
    }
    let maskLead = lineStart;
    while (maskLead < lineEnd) {
      const c = maskedAll.charCodeAt(maskLead);
      if (c === 32 || c === 9 || c === 13) maskLead += 1;
      else break;
    }
    if (maskLead >= lineEnd) continue;

    let rawTrail = lineEnd;
    while (rawTrail > rawLead) {
      const c = text.charCodeAt(rawTrail - 1);
      if (c === 32 || c === 9 || c === 13) rawTrail -= 1;
      else break;
    }
    let maskTrail = lineEnd;
    while (maskTrail > maskLead) {
      const c = maskedAll.charCodeAt(maskTrail - 1);
      if (c === 32 || c === 9 || c === 13) maskTrail -= 1;
      else break;
    }
    const trimmed = text.slice(rawLead, rawTrail);
    const maskedTrim = maskedAll.slice(maskLead, maskTrail);
    const firstCh = text.charCodeAt(lineStart);

    const labelMatch = OUTLINE_LABEL_RE.exec(maskedTrim);
    const declMatch = labelMatch === null ? OUTLINE_DECL_RE.exec(maskedTrim) : null;
    const topCallMatch =
      labelMatch === null && declMatch === null && firstCh !== 32 && firstCh !== 46 && firstCh !== 9
        ? OUTLINE_CALL_RE.exec(maskedTrim)
        : null;

    if (labelMatch !== null) {
      const colonAt = trimmed.indexOf(":");
      const detail = colonAt >= 0 ? trimmed.slice(colonAt + 1).trimStart() : "";
      const top: OutlineRow = {
        label: `${labelMatch[1]}:`,
        detail: detail.slice(0, 34),
        depth: 0,
        line: curLine,
        offset: lineStart,
        endOffset: lineEnd,
      };
      rows.push(top);
      currentTop = top;
    } else if (declMatch !== null) {
      const top: OutlineRow = {
        label: declMatch[1],
        detail: trimmed.slice(0, 34),
        depth: 0,
        line: curLine,
        offset: lineStart,
        endOffset: lineEnd,
      };
      rows.push(top);
      currentTop = top;
    } else if (topCallMatch !== null) {
      const openIdx = trimmed.indexOf("(");
      const closeIdx = openIdx >= 0 ? trimmed.indexOf(")", openIdx + 1) : -1;
      const detail =
        openIdx >= 0
          ? trimmed.slice(openIdx + 1, closeIdx > openIdx ? closeIdx : openIdx + 31)
          : "";
      const top: OutlineRow = {
        label: topCallMatch[1],
        detail: detail.slice(0, 30),
        depth: 0,
        line: curLine,
        offset: lineStart,
        endOffset: lineEnd,
      };
      rows.push(top);
      currentTop = top;
    } else if (currentTop !== null) {
      currentTop.endOffset = lineEnd;
    }

    // Extract key chained methods on this line using masked code (ignoring comments & strings)
    const dotAt = maskedAll.indexOf(".", maskLead);
    if (dotAt >= 0 && dotAt < maskTrail) {
      const masked = maskedAll.slice(lineStart, lineEnd);
      OUTLINE_CHAIN_RE.lastIndex = dotAt - lineStart;
      for (
        let cm = OUTLINE_CHAIN_RE.exec(masked);
        cm !== null;
        cm = OUTLINE_CHAIN_RE.exec(masked)
      ) {
        const matchAt = cm.index;
        const openAt = matchAt + cm[0].length - 1;
        const closeAt = masked.indexOf(")", openAt + 1);
        if (closeAt < 0 || closeAt - openAt - 1 > 28) continue;
        rows.push({
          label: `.${cm[1]}`,
          detail: text
            .slice(lineStart + openAt + 1, lineStart + closeAt)
            .trim()
            .slice(0, 20),
          depth: 1,
          line: curLine,
          offset: lineStart + matchAt,
          endOffset: lineEnd,
        });
      }
    }
    if (nl < 0) break;
  }
  if (currentTop !== null) currentTop.endOffset = len;
  return rows;
}

// ── Ableton Live / Rustel Studio Computer-Keyboard Piano Mode ────────────────
// Matches crates/studio/src/piano.rs & app/piano_mode.rs:
// - 15-semitone Ableton layout: A W S E D F T G Y H U J K O L (C..D+1)
// - Z / X shift octave (-1..8, base MIDI 0..108, default 60 = C4) for future notes only
// - C cycles oscillator tone (triangle -> square -> sine)
// - True polyphonic Web Audio sustain while held + smooth release on exact keyup
// - Never edits the score while open; retains last chord in footer for 60s on exit

const NOTE_NAMES = ["c", "c#", "d", "d#", "e", "f", "f#", "g", "g#", "a", "a#", "b"];

function midiNoteName(n: number): string {
  const oct = Math.floor(n / 12) - 1;
  return `${NOTE_NAMES[((n % 12) + 12) % 12]}${oct}`;
}

const PIANO_SLOTS: readonly string[] = [
  "a",
  "w",
  "s",
  "e",
  "d",
  "f",
  "t",
  "g",
  "y",
  "h",
  "u",
  "j",
  "k",
  "o",
  "l",
];

const PIANO_CODE_MAP: Record<string, number> = {
  KeyA: 0,
  KeyW: 1,
  KeyS: 2,
  KeyE: 3,
  KeyD: 4,
  KeyF: 5,
  KeyT: 6,
  KeyG: 7,
  KeyY: 8,
  KeyH: 9,
  KeyU: 10,
  KeyJ: 11,
  KeyK: 12,
  KeyO: 13,
  KeyL: 14,
};

const PIANO_FLATS = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"] as const;
const PIANO_SOUNDS: readonly OscillatorType[] = ["triangle", "square", "sine"];
const PIANO_NOTES_RETENTION_MS = 60_000;

function pianoNoteLabel(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  const sharp = `${NOTE_NAMES[pc].toUpperCase()}${oct}`;
  return NOTE_NAMES[pc].includes("#") ? `${sharp} / ${PIANO_FLATS[pc]}${oct}` : sharp;
}

function pianoSlotOf(e: KeyboardEvent): number {
  const byCode = PIANO_CODE_MAP[e.code];
  if (byCode !== undefined) return byCode;
  return PIANO_SLOTS.indexOf(e.key.toLowerCase());
}

interface PianoVoice {
  midi: number;
  release(): void;
}

class PianoSynth {
  private baseMidi = 60; // MIDI 60 = C4
  private soundIdx = 0; // triangle
  private enabled = false;
  private showOctave = false;
  private held = new Map<number, PianoVoice>();
  private lastNotes: number[] = [];
  private retainTimer: ReturnType<typeof setTimeout> | undefined;
  private audioCtx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private readonly onStatus: (text: string | null, chordSnippet: string | null) => void;
  private readonly onAuditionStop: () => void;
  private readonly onBlur = (): void => {
    if (this.enabled) this.releaseAll(false);
  };
  private isFormControl(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
  }

  private readonly onPaste = (e: ClipboardEvent): void => {
    if (!this.enabled || this.isFormControl(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
  };

  constructor(
    onStatus: (text: string | null, chordSnippet: string | null) => void,
    _onAudition: (req: AuditionReq) => void,
    onAuditionStop: () => void,
  ) {
    this.onStatus = onStatus;
    this.onAuditionStop = onAuditionStop;
    window.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("keyup", this.onKeyUp, true);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("paste", this.onPaste, true);
  }

  destroy(): void {
    clearTimeout(this.retainTimer);
    this.releaseAll(false);
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
      this.masterGain = null;
    }
    window.removeEventListener("keydown", this.onKeyDown, true);
    window.removeEventListener("keyup", this.onKeyUp, true);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("paste", this.onPaste, true);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    if (this.enabled === on) return;
    clearTimeout(this.retainTimer);
    this.enabled = on;
    if (!on) {
      this.releaseAll(false);
      this.showOctave = false;
      if (this.lastNotes.length > 0) {
        const sorted = [...this.lastNotes].sort((a, b) => a - b);
        const names = sorted.map(pianoNoteLabel).join(" + ");
        const lower = sorted.map(midiNoteName);
        const snippet = lower.length === 1 ? lower[0] : `[${lower.join(",")}]`;
        this.onStatus(`Notes  ${names} · [${sorted.join(",")}]`, snippet);
        this.retainTimer = setTimeout(() => {
          this.lastNotes = [];
          if (!this.enabled) this.onStatus(null, null);
        }, PIANO_NOTES_RETENTION_MS);
      } else {
        this.onStatus(null, null);
      }
    } else {
      this.showOctave = false;
      this.lastNotes = [];
      this.ensureAudio();
      this.publishStatus();
    }
  }

  private ensureAudio(): AudioContext | null {
    if (typeof AudioContext === "undefined") return null;
    if (this.audioCtx === null) {
      try {
        const ctx = new AudioContext();
        const master = ctx.createGain();
        master.gain.value = 0.28;
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -10;
        comp.ratio.value = 4;
        master.connect(comp);
        comp.connect(ctx.destination);
        this.audioCtx = ctx;
        this.masterGain = master;
      } catch {
        return null;
      }
    }
    if (this.audioCtx.state === "suspended") {
      void this.audioCtx.resume().catch(() => undefined);
    }
    return this.audioCtx;
  }

  private startVoice(midi: number): PianoVoice {
    const ctx = this.ensureAudio();
    const dest = this.masterGain;
    if (!ctx || !dest) return { midi, release: () => undefined };
    const now = ctx.currentTime;
    const freq = 440 * 2 ** ((midi - 69) / 12);
    const wave = PIANO_SOUNDS[this.soundIdx] ?? "triangle";

    const osc = ctx.createOscillator();
    osc.type = wave;
    osc.frequency.setValueAtTime(freq, now);

    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(wave === "square" ? Math.min(3200, freq * 5) : 7200, now);
    filter.Q.value = 0.7;

    const env = ctx.createGain();
    const peak = wave === "square" ? 0.55 : 0.85;
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(peak, now + 0.006);
    env.gain.exponentialRampToValueAtTime(peak * 0.68, now + 0.14);

    osc.connect(filter);
    filter.connect(env);
    env.connect(dest);
    osc.start(now);

    let released = false;
    return {
      midi,
      release() {
        if (released) return;
        released = true;
        const t = ctx.currentTime;
        try {
          env.gain.cancelScheduledValues(t);
          env.gain.setValueAtTime(Math.max(0.0001, env.gain.value), t);
          env.gain.exponentialRampToValueAtTime(0.0001, t + 0.085);
          osc.stop(t + 0.095);
          osc.onended = () => {
            osc.disconnect();
            filter.disconnect();
            env.disconnect();
          };
        } catch {
          // Ignore closed AudioContext errors.
        }
      },
    };
  }

  private pressSlot(slot: number): void {
    if (this.held.has(slot)) return;
    const midi = Math.max(0, Math.min(127, this.baseMidi + slot));
    this.held.set(slot, this.startVoice(midi));
    this.showOctave = false;
    this.lastNotes = [...this.held.values()].map((v) => v.midi).sort((a, b) => a - b);
    this.publishStatus();
  }

  private releaseSlot(slot: number): void {
    const voice = this.held.get(slot);
    if (!voice) return;
    this.held.delete(slot);
    voice.release();
    this.publishStatus();
  }

  private releaseAll(keepStatus = true): void {
    if (this.held.size > 0) {
      for (const voice of this.held.values()) voice.release();
      this.held.clear();
      this.onAuditionStop();
    }
    if (keepStatus) this.publishStatus();
  }

  private publishStatus(): void {
    if (!this.enabled) return;
    const oct = Math.floor(this.baseMidi / 12) - 1;
    const tone = PIANO_SOUNDS[this.soundIdx] ?? "triangle";
    if (this.showOctave) {
      this.onStatus(`PIANO (${tone})  Octave ${oct} · A..L notes · Z/X oct · C tone`, null);
      return;
    }
    const notes = this.lastNotes;
    if (notes.length === 0) {
      this.onStatus(
        `PIANO (${tone})  A S D F G H J K L notes · Z/X oct ${oct} · C tone · Esc exit`,
        null,
      );
      return;
    }
    const names = notes.map(pianoNoteLabel).join(" + ");
    const lower = notes.map(midiNoteName);
    const snippet = lower.length === 1 ? lower[0] : `[${lower.join(",")}]`;
    this.onStatus(`PIANO  ${names}`, snippet);
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.enabled || this.isFormControl(e.target)) return;
    // Let modifier chords (Ctrl+Enter, Ctrl+., Alt+P, etc.) work normally
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.setEnabled(false);
      return;
    }
    const low = e.code ? "" : e.key.toLowerCase();
    if (e.code === "KeyZ" || low === "z") {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) {
        this.baseMidi = Math.max(0, this.baseMidi - 12);
        this.showOctave = true;
        this.publishStatus();
      }
      return;
    }
    if (e.code === "KeyX" || low === "x") {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) {
        this.baseMidi = Math.min(108, this.baseMidi + 12);
        this.showOctave = true;
        this.publishStatus();
      }
      return;
    }
    if (e.code === "KeyC" || low === "c") {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) {
        this.soundIdx = (this.soundIdx + 1) % PIANO_SOUNDS.length;
        this.publishStatus();
      }
      return;
    }
    const slot = pianoSlotOf(e);
    if (slot >= 0) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) this.pressSlot(slot);
      return;
    }
    // Never leak printable keys or Backspace/Enter into the code editor while Piano Mode is open
    if (e.key.length === 1 || e.key === "Backspace" || e.key === "Delete" || e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    if (!this.enabled || this.isFormControl(e.target)) return;
    const slot = pianoSlotOf(e);
    if (slot < 0) return;
    e.preventDefault();
    e.stopPropagation();
    this.releaseSlot(slot);
  };
}

// ── Performance Metrics HUD & Portal Tooltips (lazy-loaded, zero inline styles) ──

const METRIC_TIPS = {
  dsp: "DSP Load: % of each 128-sample audio block (~2.67 ms at 48 kHz) spent rendering Wasm audio. Click for Memory & DSP breakdown.",
  mem: "DSP Wasm RAM: linear memory used by synth voices, resident samples, and reverb buffers. Click for breakdown.",
  fps: "Telemetry Rate: live audio-to-UI animation frames per second while playing.",
  buf: "Lookahead Buffer (buf): milliseconds of audio events pre-scheduled ahead of the AudioWorklet playback head, counted in exact audio sample frames (not wall-clock time).",
  late: "Late Events: scheduled events that reached the AudioWorklet past their target audio frame (0 means glitch-free timing).",
  audio: "Audio & Devices: click for Output/Input routing, Live Recording, MIDI Sync & Camera.",
  pk: "Master Peak (dBFS): instantaneous stereo peak level before clipping at 0.0 dB.",
  lufs: "Loudness (LUFS): momentary integrated loudness (ITU-R BS.1770).",
} as const;

/** The keys inside the panels, for the keyboard reference. */
const KEY_HELP: [string, string][] = [
  ["Escape", "In a panel: back to the score. In the score, then Tab: out of it"],
  ["Up / Down / Left / Right", "In a panel, a menu or a dialog: move, and change a value"],
  ["Browser: Right / Left", "Open a category or a doc, or play / fold"],
  ["Browser: Space / Enter / Shift+Enter", "Play or stop / insert / insert and stay"],
  ["Browser: Tab / Shift+Tab", "Next / previous tab"],
  ["Browser: Alt+A / Alt+Up / Alt+Down", "Auto-play on or off / preview level"],
  ["Knobs: Enter / r / f / Home / End", "Value and range / put it back / fine steps / the ends"],
  ["Knobs: Delete, or Left at the low end", "Take an option out of the score. Right puts it back"],
  ["Knobs: a", "Search the options of the call, such as sync of lfo(), and add one"],
  ["Mixer: 0 / m / c / b", "Unity / mute / limiter character / limiter on or off"],
  ["Outline: Enter / m / s", "Go to the code / mute / solo"],
  ["Pane tab: Shift+Left / Alt+arrow", "Reorder / move to the pane on that side"],
  ["Vim: j k h l, Ctrl+D / U", "The arrows and the page keys in every panel and menu"],
  ["Vim: i, a or / · p", "Type in a search box / put the last yank there"],
  ["Vim: Space w", "The Ctrl+W pane keys, which most browsers keep for closing the tab"],
];

export class MetricsHud {
  private readonly hudStats: HTMLElement | null;
  private readonly statusEl: HTMLElement | null;
  private readonly audioChip: HTMLElement | null;
  private metricsStatus: HTMLSpanElement | null = null;
  private readonly dspChip: HTMLButtonElement | null = null;
  private readonly memChip: HTMLButtonElement | null = null;
  private readonly fpsChip: HTMLButtonElement | null = null;
  private readonly bufChip: HTMLSpanElement | null = null;
  private readonly lateChip: HTMLSpanElement | null = null;

  private readonly tipSheet: CSSStyleSheet | null = null;
  private readonly tipStyle: CSSStyleDeclaration | null = null;
  private tipEl: HTMLDivElement | null = null;
  private tipTarget: HTMLElement | null = null;
  private tipPinned = false;

  private enabled = false;
  private fpsFrames = 0;
  private fpsStartMs = performance.now();
  private shownFps = 0;
  private lastStatMs = 0;
  private lastPlaying = false;
  private lastDspText = "";
  private lastMemText = "";
  private lastFpsText = "";
  private lastBufText = "";
  private lastLateText = "";
  private lastLateWarn = false;

  constructor() {
    if (typeof document === "undefined") {
      this.hudStats = null;
      this.statusEl = null;
      this.audioChip = null;
      return;
    }
    this.hudStats = document.getElementById("hud-stats");
    this.statusEl = document.getElementById("status");
    this.audioChip = document.getElementById("audio-chip");

    if (typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in document) {
      this.tipSheet = new CSSStyleSheet();
      this.tipSheet.replaceSync(".metric-tip{}");
      this.tipStyle = (this.tipSheet.cssRules[0] as CSSStyleRule | undefined)?.style ?? null;
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, this.tipSheet];
    }

    if (this.hudStats !== null) {
      this.dspChip = this.makeBtn("dsp 0.0%", METRIC_TIPS.dsp);
      this.memChip = this.makeBtn("mem 0.0MB", METRIC_TIPS.mem);
      this.fpsChip = this.makeBtn("0fps", METRIC_TIPS.fps);
      this.hudStats.replaceChildren(
        this.dspChip,
        this.makeSep(),
        this.memChip,
        this.makeSep(),
        this.fpsChip,
      );
    }

    if (this.statusEl !== null) {
      const wrap = document.createElement("span");
      wrap.id = "status-metrics";
      wrap.className = "status-metrics";
      wrap.hidden = true;
      this.bufChip = this.makeInfo("buf 0ms", METRIC_TIPS.buf);
      this.lateChip = this.makeInfo("0 late", METRIC_TIPS.late);
      wrap.append(this.bufChip, this.makeSep(), this.lateChip);
      this.statusEl.after(wrap);
      this.metricsStatus = wrap;
    }

    if (this.audioChip !== null) {
      this.audioChip.removeAttribute("title");
      this.audioChip.dataset.tip = METRIC_TIPS.audio;
    }

    const bindMaster = (id: string, tip: string): void => {
      const node = document.getElementById(id);
      if (node === null) return;
      node.removeAttribute("title");
      node.classList.add("metric-chip");
      node.tabIndex = 0;
      node.dataset.tip = tip;
    };
    bindMaster("master-pk", METRIC_TIPS.pk);
    bindMaster("master-lufs", METRIC_TIPS.lufs);

    document.addEventListener("pointerover", this.onPointerOver, true);
    document.addEventListener("pointerout", this.onPointerOut, true);
    document.addEventListener("focusin", this.onFocusIn, true);
    document.addEventListener("focusout", this.onFocusOut, true);
    document.addEventListener("click", this.onClick, true);
    document.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("scroll", this.hideTip, true);
    window.addEventListener("resize", this.hideTip);
  }

  private makeBtn(text: string, tip: string): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "metric-chip";
    b.textContent = text;
    b.dataset.tip = tip;
    return b;
  }

  private makeInfo(text: string, tip: string): HTMLSpanElement {
    const s = document.createElement("span");
    s.className = "metric-chip";
    s.tabIndex = 0;
    s.textContent = text;
    s.dataset.tip = tip;
    return s;
  }

  private makeSep(): HTMLSpanElement {
    const s = document.createElement("span");
    s.className = "metric-sep";
    s.setAttribute("aria-hidden", "true");
    s.textContent = "·";
    return s;
  }

  setEnabled(enabled: boolean, telemetry?: Telemetry | null, isPlaying = false): void {
    this.enabled = enabled;
    if (this.hudStats !== null) this.hudStats.hidden = !enabled;
    if (!enabled) {
      this.hideTip();
      this.setFooterMetricsVisible(false);
      this.fpsFrames = 0;
      this.shownFps = 0;
      return;
    }
    this.lastStatMs = 0;
    if (telemetry != null) {
      this.update(telemetry, isPlaying, true);
    } else {
      this.setFooterMetricsVisible(false);
    }
  }

  syncPlaying(isPlaying: boolean, audioState: string): void {
    if (!this.enabled) return;
    if (!isPlaying || audioState !== "running") {
      this.setFooterMetricsVisible(false);
    }
  }

  private setFooterMetricsVisible(visible: boolean): void {
    if (this.metricsStatus !== null && this.metricsStatus.hidden !== !visible) {
      this.metricsStatus.hidden = !visible;
    }
    if (this.statusEl !== null && this.statusEl.hidden !== visible) {
      this.statusEl.hidden = visible;
    }
    if (!visible && this.tipTarget !== null && this.metricsStatus?.contains(this.tipTarget)) {
      this.hideTip();
    }
  }

  update(t: Telemetry, isPlaying: boolean, force = false): void {
    if (!this.enabled) return;
    const now = performance.now();
    if (isPlaying) {
      this.fpsFrames += 1;
      const elapsed = now - this.fpsStartMs;
      if (elapsed >= 500) {
        this.shownFps = Math.round((this.fpsFrames * 1000) / elapsed);
        this.fpsFrames = 0;
        this.fpsStartMs = now;
      }
    } else {
      this.shownFps = 0;
      this.fpsFrames = 0;
      this.fpsStartMs = now;
    }

    if (!force && now - this.lastStatMs < 160 && isPlaying === this.lastPlaying) return;
    this.lastStatMs = now;
    this.lastPlaying = isPlaying;

    const dspStr = t.dspLoad !== undefined && t.dspLoad >= 0 ? `${t.dspLoad.toFixed(1)}%` : t.audio;
    const dspText = `dsp ${dspStr}`;
    if (this.dspChip !== null && dspText !== this.lastDspText) {
      this.lastDspText = dspText;
      this.dspChip.textContent = dspText;
    }
    const memText = `mem ${((t.dspMemBytes ?? 0) / 1_048_576).toFixed(1)}MB`;
    if (this.memChip !== null && memText !== this.lastMemText) {
      this.lastMemText = memText;
      this.memChip.textContent = memText;
    }
    const fpsText = `${this.shownFps}fps`;
    if (this.fpsChip !== null && fpsText !== this.lastFpsText) {
      this.lastFpsText = fpsText;
      this.fpsChip.textContent = fpsText;
    }

    const showBuf = isPlaying && t.audio === "running";
    this.setFooterMetricsVisible(showBuf);
    if (showBuf) {
      const aheadMs = Math.round((t.ahead / Math.max(1, t.sampleRate)) * 1000);
      const bufText = `buf ${aheadMs}ms`;
      if (this.bufChip !== null && bufText !== this.lastBufText) {
        this.lastBufText = bufText;
        this.bufChip.textContent = bufText;
      }
      const lateText = `${t.late} late`;
      if (this.lateChip !== null && lateText !== this.lastLateText) {
        this.lastLateText = lateText;
        this.lateChip.textContent = lateText;
      }
      const lateWarn = t.late > 0;
      if (this.lateChip !== null && lateWarn !== this.lastLateWarn) {
        this.lastLateWarn = lateWarn;
        this.lateChip.classList.toggle("is-warn", lateWarn);
      }
    }
  }

  private tipOwner(node: EventTarget | null): HTMLElement | null {
    return node instanceof Element ? node.closest<HTMLElement>("[data-tip]") : null;
  }

  private showTip(target: HTMLElement, pinned: boolean): void {
    const text = target.dataset.tip;
    if (!text) return;
    if (this.tipEl === null) {
      const el = document.createElement("div");
      el.id = "metric-tip";
      el.className = "metric-tip";
      el.setAttribute("role", "tooltip");
      el.hidden = true;
      document.body.append(el);
      this.tipEl = el;
    }
    if (this.tipTarget !== null && this.tipTarget !== target) {
      this.tipTarget.removeAttribute("aria-describedby");
    }
    this.tipTarget = target;
    this.tipPinned = pinned;
    this.tipEl.textContent = text;
    this.tipEl.hidden = false;
    target.setAttribute("aria-describedby", "metric-tip");

    const rect = target.getBoundingClientRect();
    const vv = window.visualViewport;
    const vvLeft = vv ? vv.offsetLeft : 0;
    const vvTop = vv ? vv.offsetTop : 0;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const tw = this.tipEl.offsetWidth;
    const th = this.tipEl.offsetHeight;
    const pad = 8;
    const minLeft = vvLeft + pad;
    const maxLeft = Math.max(minLeft, vvLeft + vw - tw - pad);
    const left = Math.round(
      Math.max(minLeft, Math.min(rect.left + rect.width / 2 - tw / 2, maxLeft)),
    );
    const preferAbove = rect.top - vvTop > vh * 0.5;
    const minTop = vvTop + pad;
    const maxTop = Math.max(minTop, vvTop + vh - th - pad);
    let top = preferAbove ? rect.top - th - 6 : rect.bottom + 6;
    if (preferAbove && top < minTop) top = rect.bottom + 6;
    if (!preferAbove && top + th > vvTop + vh - pad) top = rect.top - th - 6;
    top = Math.round(Math.max(minTop, Math.min(top, maxTop)));
    if (this.tipStyle !== null) {
      this.tipStyle.cssText = `left:${left}px;top:${top}px`;
    } else {
      this.tipSheet?.replaceSync(`.metric-tip{left:${left}px;top:${top}px}`);
    }
  }

  destroy(): void {
    this.hideTip();
    if (typeof document !== "undefined") {
      document.removeEventListener("pointerover", this.onPointerOver, true);
      document.removeEventListener("pointerout", this.onPointerOut, true);
      document.removeEventListener("focusin", this.onFocusIn, true);
      document.removeEventListener("focusout", this.onFocusOut, true);
      document.removeEventListener("click", this.onClick, true);
      document.removeEventListener("keydown", this.onKeyDown, true);
      if (this.tipSheet !== null && "adoptedStyleSheets" in document) {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
          (s) => s !== this.tipSheet,
        );
      }
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("scroll", this.hideTip, true);
      window.removeEventListener("resize", this.hideTip);
    }
    this.tipEl?.remove();
    this.tipEl = null;
    this.metricsStatus?.remove();
    this.metricsStatus = null;
  }

  private readonly hideTip = (): void => {
    if (this.tipTarget !== null) {
      this.tipTarget.removeAttribute("aria-describedby");
      this.tipTarget = null;
    }
    this.tipPinned = false;
    if (this.tipEl !== null) this.tipEl.hidden = true;
  };

  private readonly onPointerOver = (e: PointerEvent): void => {
    if (e.pointerType === "touch") return;
    const owner = this.tipOwner(e.target);
    if (owner !== null && owner !== this.tipTarget) this.showTip(owner, false);
  };

  private readonly onPointerOut = (e: PointerEvent): void => {
    if (e.pointerType === "touch" || this.tipPinned) return;
    const owner = this.tipOwner(e.target);
    if (owner === null || owner !== this.tipTarget) return;
    if (e.relatedTarget instanceof Node && owner.contains(e.relatedTarget)) return;
    this.hideTip();
  };

  private readonly onFocusIn = (e: FocusEvent): void => {
    const owner = this.tipOwner(e.target);
    if (owner !== null) this.showTip(owner, false);
  };

  private readonly onFocusOut = (e: FocusEvent): void => {
    const owner = this.tipOwner(e.target);
    if (owner !== null && owner === this.tipTarget && !this.tipPinned) this.hideTip();
  };

  private readonly onClick = (e: MouseEvent): void => {
    const owner = this.tipOwner(e.target);
    if (owner === null) {
      if (this.tipTarget !== null) this.hideTip();
      return;
    }
    if (owner.tagName === "BUTTON") {
      this.hideTip();
      return;
    }
    if (this.tipPinned && this.tipTarget === owner) {
      this.hideTip();
    } else {
      this.showTip(owner, true);
    }
  };

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && this.tipTarget !== null) this.hideTip();
  };
}

// ── StudioTools Controller ───────────────────────────────────────────────────

export class StudioTools {
  private readonly host: ToolsHost;
  readonly due: DueEvents;
  private lastPanic: ReturnType<typeof setTimeout> | undefined;
  private readonly sideEl: HTMLElement;
  private readonly sideBody: HTMLElement;
  private readonly sideTitle: HTMLElement;
  private readonly bottomEl: HTMLElement;
  private readonly bottomBody: HTMLElement;
  private readonly bottomTitle: HTMLElement;
  readonly find: FindBar;
  private readonly modalHost: HTMLElement;

  private sidePanel: SidePanelId = "closed";
  private bottomPanel: BottomPanelId = "closed";
  private zenSavedSide: SidePanelId = "closed";
  private zenSavedBottom: BottomPanelId = "closed";
  private readonly detachedHosts = new Map<string, HTMLElement>();
  private readonly detachedVisuals: {
    engine: VisualEngine;
    mode: VisualMode | "slots";
    canvas2d: HTMLCanvasElement;
    ctx2d: CanvasRenderingContext2D | null;
    cachedW: number;
    cachedH: number;
    ro: ResizeObserver | null;
    hydraCanvas: HTMLCanvasElement | null;
    hydra: HydraEngine | null;
    hydraBar: HTMLElement | null;
    disposed: boolean;
  }[] = [];
  private inlineVizRef: InlineVizManager | null = null;
  private logQuery = "";
  private logQueryLower = "";
  private examples: ExampleEntry[] | null = null;
  private exQuery = "";
  private exSection = "all";
  private exAsStack = false;
  private exPreviewId: string | null = null;
  private exPreviewTitle = "";
  private exMusic: {
    code: string;
    base: string | null;
    ready: boolean;
    sent: boolean;
    generation?: number;
    takeoverFrame?: number;
    cps?: number;
  } | null = null;
  private readonly exLoadingSamples = new Set<string>();
  private readonly exLoadedSamples = new Set<string>();
  private readonly exFailedSamples = new Set<string>();
  private exProgRaf = 0;
  private exProgBarLabelEl: HTMLElement | null = null;
  private exProgBarCanvas: HTMLCanvasElement | null = null;
  private exLastProg: PreviewProgressState | null = null;
  private exExpandedId: string | null = null;
  private exPreviewBarEl: HTMLElement | null = null;
  private exListEl: HTMLElement | null = null;

  private mixerStrips: {
    el: HTMLElement;
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D | null;
    w: number;
    h: number;
    lastLit: number;
    lastFy: number;
    lastMuted: boolean;
    lastDbText: string;
    lastDbMs: number;
    dbEl: HTMLElement;
    kind: "master" | "limiter" | "orbit";
    index: number;
  }[] = [];
  private mixerDeskEl: HTMLElement | null = null;
  private mixerRo: ResizeObserver | null = null;
  private mixerPalette: {
    low: string;
    mid: string;
    high: string;
    pkCol: string;
    track: string;
    faderCol: string;
    muted: string;
  } | null = null;
  private mixerGains = new Array<number>(17).fill(1.0); // [0]=master, [1..16]=orbits 0..15
  private mixerPeaks = new Array<number>(17).fill(0);
  private orbitSeenAt = new Float64Array(16);
  private cachedOrbitText: string | null = null;
  private cachedTextOrbitMask = 0;
  private cachedTextNonEmpty = false;
  private activeOrbitMask = 0;
  private mixerDragging = false;
  private limitGrDb = 0;
  private visualsTab: VisualMode | "slots" = "pianoroll";
  private visualModes: Record<string, VisualMode | "slots"> = {};
  private lastMemoryMs = 0;
  private readonly diagTrace: string[] = [];
  private diagPrev = {
    audio: "",
    playing: false,
    frame: 0,
    frameAt: 0,
    dspPeakAt: 0,
    late: 0,
    smp: 0,
    rev: 0,
    mem: 0,
  };
  private outlineItems: {
    el: HTMLDivElement;
    jumpBtn: HTMLButtonElement;
    lnEl: HTMLSpanElement;
    lblEl: HTMLSpanElement;
    detEl: HTMLSpanElement;
    msWrap: HTMLSpanElement;
    mBtn: HTMLButtonElement;
    sBtn: HTMLButtonElement;
    laneIdx: number;
    depth: number;
    line: number;
    label: string;
    detail: string;
    offset: number;
    endOffset: number;
    lit: boolean;
  }[] = [];
  private outlineHostEl: HTMLElement | null = null;
  private outlineListEl: HTMLDivElement | null = null;
  private memoryEls: {
    total: HTMLElement;
    wasmGauge: HTMLElement;
    wasmVal: HTMLElement;
    sampleGauge: HTMLElement;
    sampleVal: HTMLElement;
    reverbGauge: HTMLElement;
    reverbVal: HTMLElement;
    jsVal: HTMLElement;
    sceneVal: HTMLElement;
    dspVal: HTMLElement;
  } | null = null;
  private logListEl: HTMLElement | null = null;
  private diagnostics: readonly LintDiagnostic[] = [];
  private finishingPerf = false;
  private examplesPromise: Promise<ExampleEntry[]> | null = null;
  private samplesTabRefresh: (() => void) | null = null;
  private editorChangeTimer: ReturnType<typeof setTimeout> | undefined;
  private lastEditorChangeMs = 0;
  private lastProblemsSig = "";
  private lastOutlineText = "";
  private intelCatalog: { lint: LintCatalog; complete: CompletionCatalog } | null = null;
  private onCatalogReady?: (cat: { lint: LintCatalog; complete: CompletionCatalog }) => void;
  private intelPromise: Promise<{ lint: LintCatalog; complete: CompletionCatalog }> | null = null;
  private sinkSeq = 0;
  private previousSheetFocus: HTMLElement | null = null;
  private sheetKeyHandler: ((e: KeyboardEvent) => void) | null = null;

  private settingsTab = "appearance";

  private readonly knobs: KnobsPanel;
  private readonly piano: PianoSynth;
  private readonly browser: StudioBrowser;
  private readonly setPanel: SetPanel;
  private readonly completionMenu = new CompletionMenu();
  private readonly metrics: MetricsHud;
  private readonly pointer = new PointerFeed();
  private readonly gamepad = new GamepadFeed();
  private readonly keys: KeyFeed;
  private ioPrefs: IoPrefs;
  private readonly midi: MidiBridge;
  private midiState: MidiState = "idle";
  private midiOutputs: MidiDeviceInfo[] = [];
  private midiInputs: MidiDeviceInfo[] = [];
  private readonly recorder: StudioRecorder;
  private readonly perfRecorder: PerformanceRecorder;
  readonly replayer: PerformanceReplayer;
  readonly launch: Launch;
  readonly readiness: Readiness;
  private readonly webcam: WebcamManager;
  private readonly deviceDock: DeviceDockPopover;
  private recBtnEl: HTMLButtonElement | null = null;
  private camChipEl: HTMLButtonElement | null = null;
  private tapePickerEl: HTMLInputElement | null = null;
  private recTickTimer: ReturnType<typeof setInterval> | undefined;
  private lastAudioChipText = "";
  private settingsCamStatusEl: HTMLElement | null = null;

  constructor(
    sideEl: HTMLElement,
    sideTitle: HTMLElement,
    sideBody: HTMLElement,
    bottomEl: HTMLElement,
    bottomTitle: HTMLElement,
    bottomBody: HTMLElement,
    findBar: HTMLElement,
    modalHost: HTMLElement,
    host: ToolsHost,
  ) {
    this.sideEl = sideEl;
    this.sideTitle = sideTitle;
    this.sideBody = sideBody;
    this.bottomEl = bottomEl;
    this.bottomTitle = bottomTitle;
    this.bottomBody = bottomBody;
    this.find = new FindBar(findBar, host);
    this.modalHost = modalHost;
    this.host = host;
    this.keys = new KeyFeed(host.sendFrame);
    this.metrics = new MetricsHud();
    this.knobs = new KnobsPanel(host, {
      body: () => this.hostForSide("knobs"),
      names: () => this.intelCatalog?.complete,
      savePrefs: () => this.saveToolPrefs(),
      isMobile: isMobileTools,
      onMove: (move, evaluates) => this.launch.onMove(move, evaluates),
    });
    const sendAud = (req: AuditionReq) =>
      host.sendFrame((id) => ({ type: "audition", id, ...req }));
    const stopAud = () => host.sendFrame((id) => ({ type: "auditionStop", id }));
    this.piano = new PianoSynth((text, chord) => host.onPianoStatus(text, chord), sendAud, stopAud);
    this.browser = new StudioBrowser({
      onAudition: sendAud,
      onAuditionStop: stopAud,
      onAuditionGain: (gain) => host.sendFrame((id) => ({ type: "auditionGain", id, gain })),
      hiddenKinds: () => host.getPrefs().hiddenKinds,
      onRemoveSample: (sound, variant) => void this.removeLocalSample(sound, variant),
      onLoadCatalog: () =>
        this.ensureIntelligenceCatalogAsync().then((cat) => ({
          refs: cat.complete.refs,
          scales: cat.complete.scales,
          chords: cat.complete.chords,
        })),
      onInsertItem: (item, keep) => host.onInsertItem(item, keep),
      onUploadFiles: (files) => host.onUploadFiles(files),
      onOpenSampleSources: () => {
        this.settingsTab = "samples";
        this.openSheet("settings");
      },
      onClose: () => {
        if (!this.detachedHosts.has("reference")) host.onCloseSide();
        host.onFocusEditor();
      },
      onToast: (text) => host.onToast(text),
    });
    this.setPanel = new SetPanel({
      workstation: () => host.workstation(),
      getTapes: () => this.perfRecorder.getTapes(),
      onOpenTape: (tape) => {
        if (!this.openReplay(tape, false)) return;
        // Its first score shows in a tab.
        this.replayer.seek(0);
        host.onFocusEditor();
      },
      onDeleteTape: (tape) => this.deleteTape(tape.id),
      onLeave: () => {
        // Without the other panels this one covers the score.
        if (document.querySelector(".is-zen")) host.onCloseSide();
        host.onFocusEditor();
      },
      onToast: (text) => host.onToast(text),
    });
    useVimLists(() => {
      const { vim, vimLists } = host.getPrefs();
      return vim && vimLists && !isMobileTools();
    });
    wirePanelKeys({
      toScore: () => host.onFocusEditor(),
      say: (text) => host.onToast(text),
      register: () => this.vimPut(),
    });
    this.loadToolPrefs();
    this.ioPrefs = loadIoPrefs();
    // Never auto-open camera on cold page boot without explicit toggle in this session.
    this.ioPrefs.hydraWebcam = false;

    this.due = new DueEvents({
      hidden: () => document.hidden,
      offset: (port) => this.midi.offsetSecs(port),
      onMidi: (events, frame, sampleRate) => {
        clearTimeout(this.lastPanic);
        this.midi.scheduleTraces(events, frame, sampleRate);
      },
      onStart: ({ log, ln }) => {
        if (log !== undefined) host.onLog(log, WARNING.test(log));
        if (ln !== undefined && host.getPrefs().laneControls && !document.hidden) {
          host.workstation()?.pulseLane(ln);
        }
      },
    });
    document.addEventListener("visibilitychange", () => this.due.flush());
    this.midi = new MidiBridge({
      onStateChange: (state, outputs, inputs) => {
        this.midiState = state;
        this.midiOutputs = outputs;
        this.midiInputs = inputs;
        const chip = document.getElementById("midi-chip");
        if (chip) {
          if (state === "ready") {
            chip.textContent = `⌁ ${outputs.length} out · ${inputs.length} in`;
            chip.className =
              outputs.length > 0 || inputs.length > 0 ? "chip-link is-accent" : "chip-link";
            host.onLog(`Web MIDI ready (${outputs.length} out, ${inputs.length} in)`);
          } else {
            chip.textContent = "⌁ no midi";
            chip.className = "chip-link";
          }
        }
        this.onMidiUpdated();
      },
      onInput: (names, move) => host.sendFrame((id) => ({ type: "midi", id, names, move })),
      onSilent: (reason) => host.onLog(reason, true),
      onClockCps: (cps) => {
        host.onMidiClockCps(cps);
        this.setDetachedCps(cps);
        host.sendFrame((id) => ({ type: "cps", id, cps }));
      },
    });
    this.midi.setDisabledPorts(this.ioPrefs.midiInDisabled, this.ioPrefs.midiOutDisabled);
    this.midi.setOffsets(this.ioPrefs.midiOffsetMs, this.ioPrefs.midiPortOffsets);
    this.midi.setClockIn(this.ioPrefs.midiClockIn);
    this.midi.setClockOut(this.ioPrefs.midiClockOut);
    this.midi.setScoreTempo(host.getCps());
    this.onTransportChange(host.isPlaying(), host.getCps());
    if (this.ioPrefs.audioOutputId !== "") {
      host.sendFrame((id) => ({ type: "sink", id, sinkId: this.ioPrefs.audioOutputId }));
    }

    this.recorder = new StudioRecorder({
      setEngineRec: async (on) => {
        if (on) host.setRecChunkSink((pcm, sr) => this.recorder.pushMixChunk(pcm, sr));
        host.sendFrame((id) => ({ type: "rec", id, on }));
      },
      uploadTake: (sound, variant, name, wav) => this.uploadSample(sound, variant, name, wav),
      onStateChange: () => {
        if (this.recorder.getState().mode !== "take") host.setRecChunkSink(null);
        this.syncHeaderIndicators();
        this.deviceDock.refresh();
      },
      onTakeSaved: (take) => {
        const msg = `Recorded ${take.sound}:${take.variant} (${take.durationSecs.toFixed(1)}s)`;
        host.onLog(`${msg}. Play with s("${take.sound}:${take.variant}").`);
        host.onToast(`${msg} · s("${take.sound}:${take.variant}")`);
        this.deviceDock.refresh();
      },
      onInputLevel: (pk) => this.deviceDock.setInputLevel(pk),
      onError: (msg) => {
        host.onLog(msg, true);
        host.onToast(msg);
      },
    });

    this.perfRecorder = new PerformanceRecorder();
    this.launch = new Launch(host, () => this.readiness.refresh());
    this.readiness = new Readiness({
      getProblems: () => host.getProblems(),
      getText: () => host.getText(),
      evaluations: () => host.evaluations(),
      waits: () => this.launch.loads,
      onOpen: () => {
        host.onAction("edit:jump-error");
        if (!this.isPanelActive("log")) host.onAction("panel:log");
      },
    });
    this.replayer = new PerformanceReplayer({
      onShow: ({ name }, { text, lang }, front) =>
        host.workstation()?.showTape(name, text, lang, front),
      getText: () => host.workstation()?.getTape()?.text ?? null,
      onPlay: async (rewind) => {
        const scene = host.workstation()?.getTape();
        if (scene) await host.onReplayPlay(rewind, scene.id);
      },
      onStop: () => host.onReplayStop(),
      onSlider: (sliderId, value) => host.onReplaySlider(sliderId, value),
      getDesk: () => {
        const { orbits, muted, solo } = host.getMixerState();
        const lanes = host.workstation()?.getLaneState();
        return {
          mixer: { orbits: [...orbits], muted: [...muted], solo },
          lanes: { muted: new Set(lanes?.muted), solo: lanes?.solo ?? -1 },
        };
      },
      onMixer: ({ master, orbits, muted, solo }) => {
        // The settings keep the level and the mute of the player.
        const { masterGain, masterMuted } = host.getPrefs();
        host.onMixerChange(master ?? masterGain, orbits, muted, solo);
        host.onUpdatePrefs({ masterGain, masterMuted });
      },
      onLanes: ({ muted, solo }) => host.workstation()?.setLanes(muted, solo),
      onClose: () => host.workstation()?.closeTape(),
      onDownloadTape: (tape) => this.downloadTape(tape),
      onToast: (msg) => host.onToast(msg),
    });

    this.webcam = new WebcamManager((info, video) => {
      host.onSetWebcamVideo(video);
      for (const v of this.detachedVisuals) v.hydra?.setWebcamVideo(video);
      if (info.status === "off" || info.status === "error") {
        this.ioPrefs.hydraWebcam = false;
      }
      this.syncHeaderIndicators();
      this.deviceDock.refresh();
      if (this.settingsCamStatusEl !== null) {
        this.settingsCamStatusEl.textContent =
          info.status === "ready"
            ? `● live · ${info.deviceLabel}`
            : info.status === "opening"
              ? "opening camera..."
              : info.status === "error"
                ? `error · ${info.error}`
                : "off";
        this.settingsCamStatusEl.className = `dd-cam-status is-${info.status}`;
      }
    });

    this.deviceDock = new DeviceDockPopover({
      getIoPrefs: () => this.ioPrefs,
      onUpdateIoPrefs: (patch) => this.updateIoPrefs(patch),
      getUserPrefs: () => host.getPrefs(),
      onUpdateUserPrefs: (patch) => host.onUpdatePrefs(patch),
      getTelemetry: () => host.getTelemetry(),
      getMidiBridge: () => this.midi,
      getMidiInfo: () => this.getMidiInfo(),
      onEnableMidi: () => void this.midi.enable(),
      onMidiPanic: () => this.midiPanic(true),
      onRefreshMidiUi: () => this.onMidiUpdated(),
      getRecorder: () => this.recorder,
      getPerfRecorder: () => this.perfRecorder,
      onToggleRecPerf: () => this.toggleRecPerf(),
      onToggleRecTake: () => this.toggleRecTake(),
      onToggleRecSample: () => this.toggleRecSample(),
      onReplayTape: (tape) => this.openReplay(tape, true),
      onDownloadTape: (tape) => this.downloadTape(tape),
      onDeleteTape: (id) => this.deleteTape(id),
      onImportTape: () => this.pickImportTape(),
      onInsertTake: (take: RecordedTake) => {
        host.onInsertSnippet(`s("${take.sound}:${take.variant}")`);
        host.onToast(`Inserted s("${take.sound}:${take.variant}")`);
      },
      onAuditionTake: (take: RecordedTake) => {
        sendAud({ sound: take.sound, variant: take.variant });
      },
      onDownloadTake: (take: RecordedTake) => {
        downloadBlob(take.name, take.wav, "audio/wav");
        host.onToast(`Downloaded ${take.name}`);
      },
      getWebcam: () => this.webcam,
      onInsertCamSnippet: () => {
        if (!this.ioPrefs.hydraWebcam) this.updateIoPrefs({ hydraWebcam: true });
        const cur = host.getText();
        if (/\binitCam\s*\(/.test(cur)) {
          host.onToast("Hydra initCam() is already in this score");
          return;
        }
        host.onReplaceSlice(0, 0, "await initHydra()\ns0.initCam()\nsrc(s0).out()\n");
        if (host.isPlaying()) host.onEvaluate();
        host.onToast("Inserted Hydra webcam snippet at top of score");
      },
      onInsertGamepad: (at) => {
        host.onInsertSnippet(`gamepad(${at})`);
        host.onToast(`Inserted gamepad(${at})`);
      },
      onOpenMemory: () => this.setBottomPanel("memory"),
      onResetAudio: () => {
        host.sendFrame((id) => ({ type: "resetAudio", id }));
        host.onToast(
          host.isPlaying()
            ? "Audio reset · tap banner to enable sound"
            : "Audio reset · tap ▶ play to start",
        );
      },
      onOpenMidiPanel: () => this.setBottomPanel("midi"),
      onOpenSettings: (tab) => {
        if (tab) this.settingsTab = tab;
        this.openSheet("settings");
      },
    });

    this.mountHeaderIndicators();
    this.syncAudioChip(host.getTelemetry());
    this.greetMidi();
  }

  /** Tells the engine of the MIDI inputs: these tools, the score or the engine are new. */
  greetMidi(): void {
    void this.midi.greet(this.playingText());
  }

  /** The score that plays, after the setup that ran before it. */
  private playingText(): string {
    const setup = this.host.workstation()?.prebakes.source() ?? "";
    return `${setup}\n${this.host.getPlaying()?.text ?? ""}`;
  }

  destroy(): void {
    this.knobs.destroy();
    clearTimeout(this.editorChangeTimer);
    clearInterval(this.recTickTimer);
    cancelAnimationFrame(this.exProgRaf);
    this.exProgRaf = 0;
    this.host.setRecChunkSink(null);
    this.recorder.dispose();
    this.midi.dispose();
    this.replayer.close();
    this.webcam.stop();
    this.deviceDock.close();
    this.camChipEl?.remove();
    this.tapePickerEl?.remove();
    if (!this.modalHost.hidden) this.closeSheet();
    this.clearMixerRefs();
    this.metrics.destroy();
    this.piano.destroy();
    for (const v of this.detachedVisuals) {
      v.disposed = true;
      v.ro?.disconnect();
      v.engine.destroy();
      v.hydra?.destroy();
    }
    this.detachedVisuals.length = 0;
  }

  private mountHeaderIndicators(): void {
    if (typeof document === "undefined") return;
    this.recBtnEl = document.getElementById("rec-btn") as HTMLButtonElement | null;
    const anchor = document.getElementById("warn-badge");
    if (anchor !== null && document.getElementById("cam-chip") === null) {
      const cam = document.createElement("button");
      cam.id = "cam-chip";
      cam.type = "button";
      cam.className = "cam-chip";
      cam.hidden = true;
      cam.textContent = "● CAM";
      cam.title = "Hydra webcam is live — click for camera controls";
      cam.addEventListener("click", () => this.deviceDock.toggle("camera"));
      anchor.after(cam);
      this.camChipEl = cam;
    }
    this.syncHeaderIndicators();
  }

  private syncHeaderIndicators(): void {
    const mode = this.getRecMode();
    if (this.recBtnEl !== null) {
      if (mode === "idle") {
        this.recBtnEl.textContent = "● rec";
        this.recBtnEl.className = "tui-tag";
        this.recBtnEl.title = "Record live performance, mix take, or sample (Ctrl+Shift+P)";
        clearInterval(this.recTickTimer);
        this.recTickTimer = undefined;
      } else {
        const startedAt =
          mode === "perf"
            ? this.perfRecorder.getStartedAt()
            : this.recorder.getState().mode !== "idle"
              ? (this.recorder.getState() as { startedAt: number }).startedAt
              : Date.now();
        const label =
          mode === "perf"
            ? `■ PERF ${formatRecDuration(Date.now() - startedAt)}`
            : mode === "take"
              ? `■ REC ${formatRecDuration(Date.now() - startedAt)}`
              : `■ SMP ${formatRecDuration(Date.now() - startedAt)}`;
        this.recBtnEl.textContent = label;
        this.recBtnEl.className =
          mode === "sample" ? "tui-tag rec-chip is-sample" : "tui-tag rec-chip";
        this.recBtnEl.title = "Recording active — click to stop and save";
        if (this.recTickTimer === undefined) {
          this.recTickTimer = setInterval(() => {
            if (this.getRecMode() === "idle") {
              clearInterval(this.recTickTimer);
              this.recTickTimer = undefined;
              return;
            }
            this.syncHeaderIndicators();
            this.deviceDock.tickLive();
          }, 500);
        }
      }
    }
    const cam = this.webcam.getInfo();
    if (this.camChipEl !== null) {
      const active = cam.status === "ready" || cam.status === "opening";
      this.camChipEl.hidden = !active;
      this.camChipEl.textContent = cam.status === "opening" ? "◌ CAM" : "● CAM";
    }
  }

  syncAudioChip(t?: Telemetry | null): void {
    if (typeof document === "undefined") return;
    const chip = document.getElementById("audio-chip");
    if (chip === null) return;
    const sr = t?.sampleRate ?? 48_000;
    const text =
      this.ioPrefs.audioOutputId === "__silent__" ? "♪ Silent" : `♪ ${(sr / 1000).toFixed(1)}kHz`;
    if (text !== this.lastAudioChipText) {
      this.lastAudioChipText = text;
      chip.textContent = text;
    }
  }

  private updateIoPrefs(patch: Partial<IoPrefs>): void {
    const prevSink = this.ioPrefs.audioOutputId;
    const prevCam = this.ioPrefs.hydraWebcam;
    const prevCamDev = this.ioPrefs.webcamDeviceId;
    const { ioPrefs: io, midi } = this;
    Object.assign(io, patch);
    releaseClocks(io);
    saveIoPrefs(io);
    midi.setOffsets(io.midiOffsetMs, io.midiPortOffsets);
    if (io.midiClockIn !== midi.getClockIn()) midi.setClockIn(io.midiClockIn);
    if (io.midiClockOut !== midi.getClockOut()) {
      midi.setClockOut(io.midiClockOut);
      midi.setTransportClock(this.host.isPlaying(), this.host.getCps());
    }
    if (patch.midiInDisabled !== undefined || patch.midiOutDisabled !== undefined) {
      midi.setDisabledPorts(io.midiInDisabled, io.midiOutDisabled);
    }
    if (patch.audioOutputId !== undefined && patch.audioOutputId !== prevSink) {
      const targetSink = this.ioPrefs.audioOutputId;
      const my = ++this.sinkSeq;
      this.deviceDock.setSinkError(null);
      this.syncAudioChip(this.host.getTelemetry());
      void this.host
        .askFrame((id) => ({ type: "sink", id, sinkId: targetSink }))
        .then((reply) => {
          if (my !== this.sinkSeq) return;
          if (reply.type === "failed") throw new Error(reply.error);
          this.host.onToast(
            targetSink === "__silent__"
              ? "Audio output muted (Silent)"
              : "Audio output device updated",
          );
        })
        .catch((err) => {
          if (my !== this.sinkSeq) return;
          this.ioPrefs.audioOutputId = prevSink;
          saveIoPrefs(this.ioPrefs);
          this.syncAudioChip(this.host.getTelemetry());
          const msg = err instanceof Error ? err.message : String(err);
          this.deviceDock.setSinkError(msg);
          this.deviceDock.refresh();
          this.host.onToast(`Audio output failed: ${msg}`);
        });
    }
    if (patch.hydraWebcam !== undefined && patch.hydraWebcam !== prevCam) {
      void this.webcam.setEnabled(this.ioPrefs.hydraWebcam, this.ioPrefs.webcamDeviceId);
    } else if (
      patch.webcamDeviceId !== undefined &&
      patch.webcamDeviceId !== prevCamDev &&
      this.ioPrefs.hydraWebcam
    ) {
      void this.webcam.setEnabled(true, this.ioPrefs.webcamDeviceId);
    }
  }

  toggleDeviceDock(tab?: DeviceDockTab): void {
    this.deviceDock.toggle(tab);
  }

  getRecMode(): "idle" | "perf" | "take" | "sample" {
    if (this.perfRecorder.isRecording()) return "perf";
    return this.recorder.getState().mode;
  }

  onRecBtnClick(): void {
    const mode = this.getRecMode();
    if (mode === "perf") this.toggleRecPerf();
    else if (mode === "take") this.toggleRecTake();
    else if (mode === "sample") this.toggleRecSample();
    else this.deviceDock.toggle("audio-in");
  }

  toggleRecPerf(): void {
    if (this.perfRecorder.isRecording()) {
      void this.finishPerfRecording();
      return;
    }
    const mode = this.recorder.getState().mode;
    if (mode !== "idle") {
      this.host.onToast("Finish the active recording first.");
      return;
    }
    this.replayer.close();
    this.perfRecorder.start(this.host.isPlaying() ? this.host.getPlaying() : null);
    // A replay starts with every lane on.
    const { muted, solo } = this.host.workstation()?.getLaneState() ?? { muted: [], solo: -1 };
    for (const lane of muted) this.perfRecorder.recordLane("mute", lane, 1);
    if (solo >= 0) this.perfRecorder.recordLane("solo", solo);
    void this.recorder.startTake().catch(() => {});
    this.syncHeaderIndicators();
    this.deviceDock.refresh();
    this.host.onToast("Recording live performance (tape + stereo audio · Ctrl+Shift+P to stop)");
  }

  private async finishPerfRecording(): Promise<void> {
    if (this.finishingPerf) return;
    this.finishingPerf = true;
    try {
      let audioTake: { sound: string; variant: number } | null = null;
      if (this.recorder.getState().mode === "take") {
        const saved = await this.recorder.stopTake(this.ioPrefs.trimRecordings);
        if (saved) audioTake = { sound: saved.sound, variant: saved.variant };
      }
      const tape = this.perfRecorder.stop(this.host.activeScene().name, audioTake);
      this.syncHeaderIndicators();
      this.showTapes();
      if (tape !== null) {
        this.host.onLog(
          `Saved live performance "${tape.name}" (${tape.cues.length} cues, ${formatRecDuration(tape.durationMs)}).`,
        );
        this.host.onToast(`Saved performance "${tape.name}" (${tape.cues.length} cues)`);
        this.replayer.open(tape, false);
      } else {
        this.host.onToast("Performance recording ended with no cues.");
      }
    } finally {
      this.finishingPerf = false;
    }
  }

  /** A tape records what the player does, so none replays while another one is recorded. */
  private openReplay(tape: PerformanceTape, autoStart: boolean): boolean {
    const free = !this.perfRecorder.isRecording();
    if (free) this.replayer.open(tape, autoStart);
    else this.host.onToast("Stop live performance recording first (Ctrl+Shift+P)");
    return free;
  }

  /** Shows the recorded sessions as they are now. */
  private showTapes(): void {
    this.deviceDock.refresh();
    this.setPanel.refresh();
  }

  private deleteTape(id: number): void {
    this.perfRecorder.deleteTape(id);
    this.showTapes();
  }

  private downloadTape(tape: PerformanceTape): void {
    const file = `${tape.name}.rustel-session`;
    downloadBlob(file, writeSession(tape), "application/octet-stream");
    this.host.onToast(`Exported ${file}`);
  }

  private pickImportTape(): void {
    if (typeof document === "undefined") return;
    if (this.tapePickerEl === null) {
      const inp = document.createElement("input");
      inp.type = "file";
      inp.accept = ".rustel-session,.json";
      inp.hidden = true;
      inp.addEventListener("change", () => {
        const f = inp.files?.[0];
        inp.value = "";
        if (!f) return;
        void f
          .text()
          .then((raw) => {
            const tape = this.perfRecorder.addImported(
              parseImportedTape(raw, f.name.replace(/(\.rustel-session)?(\.json)?$/i, "")),
            );
            this.showTapes();
            this.openReplay(tape, false);
            this.host.onToast(`Imported performance "${tape.name}" (${tape.cues.length} cues)`);
          })
          .catch((e) =>
            this.host.onToast(`Import failed: ${e instanceof Error ? e.message : String(e)}`),
          );
      });
      document.body.append(inp);
      this.tapePickerEl = inp;
    }
    this.tapePickerEl.click();
  }

  onPerfEval(score: PlayedScore, rewind: boolean): void {
    this.greetMidi();
    this.clearExamplePreview();
    this.perfRecorder.recordEval(score, rewind);
    this.syncKnobs();
  }

  onPerfSlider(sliderId: string, value: number): void {
    this.perfRecorder.recordSlider(sliderId, value);
  }

  onPerfMixer(
    master: number,
    orbits: readonly number[],
    muted: readonly boolean[],
    solo: number,
  ): void {
    this.perfRecorder.recordMixer(master, orbits, muted, solo);
  }

  onPerfLane(action: "mute" | "solo" | "clear", lane?: number, value?: number): void {
    this.perfRecorder.recordLane(action, lane, value);
  }

  /** Clears what the tools show and send of a score that stops. */
  onPerfStop(): void {
    for (const { engine } of this.detachedVisuals) engine.clear();
    this.midiPanic();
    this.clearExamplePreview();
    this.perfRecorder.recordStop();
    this.syncKnobs();
  }

  toggleRecTake(): void {
    if (this.perfRecorder.isRecording()) {
      this.host.onToast("Stop live performance recording first (Ctrl+Shift+P)");
      return;
    }
    const mode = this.recorder.getState().mode;
    if (mode === "take") {
      void this.recorder.stopTake(this.ioPrefs.trimRecordings);
      return;
    }
    if (mode === "sample") {
      this.host.onToast("Stop sample recording first (Ctrl+H)");
      return;
    }
    void this.recorder.startTake().then((ok) => {
      if (ok) this.host.onToast("Recording live mix take (Ctrl+Shift+R to stop)");
    });
  }

  toggleRecSample(): void {
    const mode = this.recorder.getState().mode;
    if (mode === "sample") {
      void this.recorder.stopSample(this.ioPrefs.trimRecordings);
      return;
    }
    if (mode === "take") {
      this.host.onToast("Stop live mix take first (Ctrl+Shift+R)");
      return;
    }
    if (this.ioPrefs.audioInputId === "__none__") {
      this.host.onToast("Audio input is set to None — choose a microphone in Audio In");
      this.deviceDock.open("audio-in");
      return;
    }
    void this.recorder
      .startSample(this.ioPrefs.audioInputId, this.ioPrefs.audioInputRaw)
      .then((ok) => {
        if (ok) this.host.onToast("Recording microphone sample (Ctrl+H to stop)");
      });
  }

  onTransportChange(playing: boolean, cps: number): void {
    this.midi.setTransportClock(playing, cps);
  }

  onLanesUpdated(): void {
    if (this.isPanelActive("outline")) {
      this.lastOutlineText = "";
      this.renderOutline();
    }
  }

  private loadToolPrefs(): void {
    try {
      const raw = localStorage.getItem("rustel.tools.v1");
      if (!raw) return;
      const p = JSON.parse(raw) as Partial<{
        knobsScope: KnobsScope;
        knobsFineLock: boolean;
        knobsRanges: [string, Travel][];
        visualsTab: VisualMode | "slots";
        visualModes: Record<string, VisualMode | "slots">;
      }>;
      if (p.knobsScope === "cursor" || p.knobsScope === "all") this.knobs.scope = p.knobsScope;
      if (typeof p.knobsFineLock === "boolean") this.knobs.fineLock = p.knobsFineLock;
      for (const [name, range] of p.knobsRanges ?? []) {
        if (isTravel(range)) this.knobs.ranges.set(name, range);
      }
      if (typeof p.visualsTab === "string") this.visualsTab = p.visualsTab;
      if (p.visualModes && typeof p.visualModes === "object") {
        this.visualModes = { ...p.visualModes };
      }
    } catch {
      // Ignore storage errors.
    }
  }

  private saveToolPrefs(): void {
    try {
      localStorage.setItem(
        "rustel.tools.v1",
        JSON.stringify({
          knobsScope: this.knobs.scope,
          knobsFineLock: this.knobs.fineLock,
          knobsRanges: [...this.knobs.ranges],
          visualsTab: this.visualsTab,
          visualModes: this.visualModes,
        }),
      );
    } catch {
      // Ignore storage errors.
    }
  }

  getVisualsTabLabel(tabId: string): string {
    const m = this.visualModes[tabId] ?? (tabId === "panel:visuals" ? this.visualsTab : undefined);
    if (!m) return "visuals";
    const short: Record<string, string> = {
      pianoroll: "roll",
      punchcard: "punch",
      scope: "scope",
      spectrum: "spec",
      vectorscope: "xy",
      spiral: "spiral",
      pitchwheel: "pitch",
      wordfall: "words",
      events: "events",
      slots: "slots",
      hydra: "hydra",
    };
    return `viz · ${short[m] ?? m}`;
  }

  /** Copies the score with the focus and the definitions that it uses from its prebakes. */
  private async copyWithPrebakes(): Promise<void> {
    const copy = this.host.workstation()?.prebakes.copyOf(this.host.getScore());
    if (!copy) return;
    try {
      const copied = await copyLater(copy.then(({ source }) => source));
      if (!copied) throw new Error("the browser refuses");
      this.host.onToast((await copy).note);
    } catch (error) {
      this.host.onToast(`could not copy score: ${(error as Error).message}`);
    }
  }

  /** Copies the score with the focus or a link to it, or saves it or the whole set to a file. */
  run(action: string): void {
    const { host } = this;
    if (action === "edit:copy-prebakes") {
      void this.copyWithPrebakes();
      return;
    }
    if (action === "file:share" || action === "file:share-md") {
      const title = host.workstation()?.titleOf(host.activeScene()) ?? "";
      void shareScore(host.getScore(), title, action === "file:share-md").then((note) =>
        host.onToast(note),
      );
      return;
    }
    const file = host.workstation()?.fileOf(action);
    if (!file) return;
    downloadBlob(file.name, file.text, file.mime);
    host.onToast(file.note);
  }

  getSidePanel(): SidePanelId {
    return this.sidePanel;
  }

  setZenHidden(on: boolean): void {
    if (on) {
      this.zenSavedSide = this.sidePanel;
      this.zenSavedBottom = this.bottomPanel;
      if (this.sidePanel !== "closed") this.setSidePanel("closed");
      if (this.bottomPanel !== "closed") this.setBottomPanel("closed");
    } else {
      if (this.zenSavedSide !== "closed") this.setSidePanel(this.zenSavedSide);
      if (this.zenSavedBottom !== "closed") this.setBottomPanel(this.zenSavedBottom);
      this.zenSavedSide = "closed";
      this.zenSavedBottom = "closed";
    }
  }

  closeZenOverlay(): boolean {
    if (this.sidePanel !== "closed") {
      this.setSidePanel("closed");
      return true;
    }
    if (this.bottomPanel !== "closed") {
      this.setBottomPanel("closed");
      return true;
    }
    return false;
  }

  resolveCommandArg(verb: "theme" | "viz", arg: string): boolean {
    const list =
      verb === "theme"
        ? "dark light nord tokyo gruvbox catppuccin-mocha dracula ayu-mirage one-dark synthwave strudel ember lavender solarized matrix catppuccin-latte solarized-light"
        : "pianoroll punchcard scope spectrum vectorscope spiral pitchwheel wordfall events hydra off";
    return list.split(" ").includes(arg);
  }

  /** The field with the Vim mappings of the player, and the names a mapping can use. */
  private vimrcRow(): HTMLElement {
    const row = document.createElement("div");
    row.className = "settings-row is-select-row";
    const label = document.createElement("label");
    label.className = "settings-lbl";
    label.htmlFor = "vimrc";
    label.textContent = "Vim mappings";
    const hint = document.createElement("div");
    hint.className = "settings-hint";
    const help = "Lines of a vimrc, such as nnoremap <Space>m <Action:mixer>";
    hint.textContent = help;
    const area = document.createElement("textarea");
    area.id = "vimrc";
    area.className = "sheet-input vimrc";
    area.rows = 4;
    area.spellcheck = false;
    area.value = this.host.getPrefs().vimrc;
    const names = document.createElement("details");
    names.className = "settings-hint";
    const summary = document.createElement("summary");
    summary.textContent = "Action names";
    names.append(summary);
    void import("./vim-host.ts").then(({ parseVimrc, VIM_ACTIONS }) => {
      const check = (save: boolean) => {
        const { error } = parseVimrc(area.value);
        hint.textContent = error ? `Not used - ${error}` : help;
        area.setAttribute("aria-invalid", String(error !== ""));
        if (save && error === "" && area.value !== this.host.getPrefs().vimrc) {
          this.host.onUpdatePrefs({ vimrc: area.value });
        }
      };
      area.addEventListener("input", () => check(true));
      area.addEventListener("change", () => check(true));
      check(area.value !== this.host.getPrefs().vimrc);
      const list = document.createElement("dl");
      list.className = "vim-actions";
      for (const [name, [text, action]] of Object.entries(VIM_ACTIONS)) {
        if (action === "") continue;
        const term = document.createElement("dt");
        term.textContent = name;
        const what = document.createElement("dd");
        what.textContent = text;
        list.append(term, what);
      }
      names.append(list);
    });
    row.append(label, hint, area, names);
    return row;
  }

  /** What Vim's `p` puts: the clipboard when yanks go there, or else the register. */
  private async vimPut(): Promise<{ text: string; clipboard: boolean }> {
    const { sharedRegister } = await import("./vim-host.ts");
    const clipboard = this.host.getPrefs().vimClipboard;
    const copied = clipboard ? await navigator.clipboard?.readText?.().catch(() => "") : "";
    return { text: copied || sharedRegister.text, clipboard };
  }

  /** Runs a command line the editor does not know itself, and gives what to say. */
  runExCommand(cmd: string): string | null {
    const { host } = this;
    const [verb, arg] = cmd.split(/\s+/);
    const act = Object.hasOwn(COMMAND_ACTIONS, verb) ? COMMAND_ACTIONS[verb] : "";
    const refusal = host.workstation()?.refusalOf(act);
    if (refusal) return refusal;
    if ((verb === "bpm" || verb === "cps") && arg && Number(arg) > 0) {
      const cps = verb === "bpm" ? Number(arg) / 240 : Number(arg);
      const lit = verb === "bpm" ? cps.toFixed(4) : String(cps);
      host.onMidiClockCps(cps);
      const masked = maskCommentsAndStrings(host.getText());
      const m = /\bsetcp[sm]\s*\(/.exec(masked);
      if (m) {
        let depth = 1;
        let end = m.index + m[0].length;
        while (end < masked.length && depth > 0) {
          if (masked[end] === "(") depth += 1;
          else if (masked[end] === ")") depth -= 1;
          end += 1;
        }
        host.onReplaceSlice(m.index, end, `setcps(${lit})`);
      } else {
        host.onReplaceSlice(0, 0, `setcps(${lit})\n`);
      }
      host.onAction("transport:play");
      return `${verb} ${arg}`;
    }
    if ((verb === "theme" || verb === "viz") && arg && this.resolveCommandArg(verb, arg)) {
      host.onAction(`${verb}:${arg}`);
      return `${verb} ${arg}`;
    }
    if (verb === "zen") {
      if (isMobileTools()) return null;
      host.onAction("view:zen");
      return "zen";
    }
    if (verb === "offline" && arg === "reset") {
      void this.resetOffline();
      return "resetting offline data...";
    }
    if (verb === "offline" && arg !== undefined && Object.hasOwn(AUDIO_CACHE_LIMITS, arg)) {
      void this.setAudioCacheLimit(AUDIO_CACHE_LIMITS[arg]);
      return `offline samples ${arg}`;
    }
    if (/^(?:w|write|wq|x|xit)$/.test(cmd)) {
      const scene = host.activeScene();
      const closes = verb !== "w" && verb !== "write";
      const close = () => {
        if (closes && host.activeScene() === scene) host.onAction("scene:close");
      };
      // The tab closes after the save, which can wait for a format.
      const saving = host.onAction("scene:save");
      if (saving instanceof Promise) void saving.then(close);
      else close();
      return `saved "${scene.name}"`;
    }
    if (verb === "share") {
      host.onAction(arg === "md" || arg === "discord" ? "file:share-md" : "file:share");
      return "sharing...";
    }
    if (verb === "export" || verb === "wav") return exportCommand(host, cmd.slice(verb.length));
    return null;
  }

  getBottomPanel(): BottomPanelId {
    return this.bottomPanel;
  }

  isPianoMode(): boolean {
    return this.piano.isEnabled();
  }

  togglePianoMode(): void {
    this.piano.setEnabled(!this.piano.isEnabled());
  }

  private hostForSide(id: "set" | "knobs" | "outline" | "reference"): HTMLElement {
    return this.detachedHosts.get(id) ?? this.sideBody;
  }

  private hostForBottom(
    id: "mixer" | "memory" | "examples" | "midi" | "problems" | "log",
  ): HTMLElement {
    return this.detachedHosts.get(id) ?? this.bottomBody;
  }

  completions(text: string, caret: number, auto = false) {
    if (!this.intelCatalog) return;
    const result = computeCompletions(text, caret, this.intelCatalog.complete, 14, auto);
    if (!result) return this.library.entries.length ? null : undefined;
    return {
      ...result,
      render: (menu: HTMLElement) => this.completionMenu.render(menu, result.items, this.browser),
      onClose: () =>
        this.completionMenu.onClose(() =>
          this.host.sendFrame((id) => ({ type: "auditionStop", id })),
        ),
    };
  }

  /** Load the reference and theory without waiting for sample discovery. */
  ensureIntelligenceCatalog(
    onReady?: (cat: { lint: LintCatalog; complete: CompletionCatalog }) => void,
  ): { lint: LintCatalog; complete: CompletionCatalog } | null {
    this.onCatalogReady = onReady;
    if (this.intelCatalog !== null) return this.intelCatalog;
    void this.ensureIntelligenceCatalogAsync(onReady);
    return null;
  }

  ensureIntelligenceCatalogAsync(
    onReady?: (cat: { lint: LintCatalog; complete: CompletionCatalog }) => void,
  ): Promise<{ lint: LintCatalog; complete: CompletionCatalog }> {
    if (this.intelCatalog !== null) {
      onReady?.(this.intelCatalog);
      return Promise.resolve(this.intelCatalog);
    }
    if (this.intelPromise !== null) {
      if (onReady) void this.intelPromise.then(onReady);
      return this.intelPromise;
    }
    this.onSoundsUpdated();
    this.intelPromise = Promise.all([
      fetch("reference.json")
        .then((r) => (r.ok ? (r.json() as Promise<RefItem[]>) : []))
        .catch(() => [] as RefItem[]),
      fetch("theory.json")
        .then((r) => (r.ok ? (r.json() as Promise<Theory>) : ({} as Theory)))
        .catch(() => ({}) as Theory),
    ]).then(([refs, theory]) => {
      for (const r of refs) {
        if (!r.params && r.paramDocs && r.paramDocs.length > 0) {
          r.params = r.paramDocs.map((p) => p.name);
        }
      }
      const scales = theory.scales ?? [];
      const chords = theory.chords ?? [];
      const scaleSet = new Set<string>();
      const scaleList: string[] = [];
      for (const sc of scales) {
        scaleSet.add(sc.name.toLowerCase());
        scaleList.push(sc.name);
        if (sc.aliases) {
          for (const a of sc.aliases) {
            scaleSet.add(a.toLowerCase());
            scaleList.push(a);
          }
        }
      }
      const chordSet = new Set<string>();
      const chordList: string[] = [];
      for (const ch of chords) {
        chordSet.add(ch.symbol);
        chordList.push(ch.symbol);
      }
      for (const symbol of theory.spellings ?? []) chordSet.add(symbol);

      const catalog = {
        lint: {
          ...this.soundLint(),
          scales: scaleSet,
          scaleList,
          chords: chordSet,
          chordList,
        },
        complete: {
          refs,
          ...scoreNames(refs),
          hiddenKinds: () => this.host.getPrefs().hiddenKinds,
          library: this.library,
          sounds: this.library.entries,
          banks: [...this.library.banks.values()],
          scales,
          chords,
        },
      };
      this.intelCatalog = catalog;
      this.browser.setCatalogData(refs, scales, chords);
      this.syncKnobs();
      onReady?.(catalog);

      return catalog;
    });
    return this.intelPromise;
  }

  private async uploadSample(
    sound: string,
    variant: number,
    name: string,
    bytes: ArrayBuffer,
  ): Promise<void> {
    await uploadAndPersistSample(this.host.askFrame, sound, variant, name, bytes);
    this.onSoundsUpdated();
  }

  private async removeLocalSample(sound: string, variant?: number): Promise<void> {
    const reply = await this.host.askFrame((id) => ({
      type: "removeLocalSample",
      id,
      sound,
      variant,
    }));
    if (reply.type !== "done") {
      this.host.onToast("Could not remove the sample");
      return;
    }
    await deleteLocalSampleBank(sound, variant);
    this.onSoundsUpdated();
  }

  /** Rustel Studio `Ctrl+D` behavior: looks up the function under or enclosing the caret,
   * opens or re-targets the Docs detail view, and toggles closed when pressed again on the same doc. */
  async toggleDocsAt(text: string, caret: number): Promise<boolean> {
    const cat = await this.ensureIntelligenceCatalogAsync();
    const target = resolveDocTarget(text, caret, cat.complete);
    const detached = this.detachedHosts.has("reference");
    const isDocsOpen =
      (this.sidePanel === "reference" || detached) && this.browser.getTab() === "docs";
    // A finger taps the same button to close them. A key closes them from the inside,
    // and from the score it looks the next word up.
    const again = isMobileTools()
      ? this.browser.getFocusedDocName() === (target?.name ?? null)
      : this.browser.hasKeyboard();
    if (isDocsOpen && again) {
      if (!detached) this.setSidePanel("closed");
      if (!isMobileTools()) this.host.onFocusEditor();
      return false;
    }

    this.browser.openDoc(target);
    if (detached) {
      this.browser.mount(this.hostForSide("reference"));
    } else if (this.sidePanel !== "reference") {
      if (this.host.workstation()?.singleDock()) this.setBottomPanel("closed");
      this.sidePanel = "reference";
      this.sideEl.hidden = false;
      if (!this.detachedHosts.has("knobs")) this.knobs.release();
      if (!this.detachedHosts.has("outline")) this.outlineItems = [];
      this.renderSide();
    }
    if (!isMobileTools()) this.browser.takeKeyboard();
    return true;
  }

  /** Opens the full text of an entry in Docs (never toggles closed if already open). */
  openDoc(doc: RefItem): void {
    this.browser.openDoc(doc);
    if (this.detachedHosts.has("reference")) {
      this.browser.mount(this.hostForSide("reference"));
    } else if (this.sidePanel !== "reference") {
      if (this.host.workstation()?.singleDock()) this.setBottomPanel("closed");
      this.sidePanel = "reference";
      this.sideEl.hidden = false;
      if (!this.detachedHosts.has("knobs")) this.knobs.release();
      if (!this.detachedHosts.has("outline")) this.outlineItems = [];
      this.renderSide();
    }
  }

  /** Updates the diagnostics list shown in the Problems panel. */
  setDiagnostics(diags: readonly LintDiagnostic[]): void {
    this.diagnostics = diags;
    this.readiness.refresh();
    if (this.isPanelActive("problems")) {
      this.renderProblems();
    }
    if (this.bottomPanel === "problems") {
      this.bottomTitle.textContent = `problems (${diags.length})`;
    }
  }

  private isPanelActive(id: string): boolean {
    return this.sidePanel === id || this.bottomPanel === id || this.detachedHosts.has(id);
  }

  /** Connects the active InlineVizManager so detached Visuals panes can render per-slot decks. */
  setInlineViz(mgr: InlineVizManager): void {
    this.inlineVizRef = mgr;
  }

  /** Syncs score-parsed Hydra shaders across any open detached Hydra visual panes. */
  syncDetachedHydraScore(source: string): void {
    for (let i = 0; i < this.detachedVisuals.length; i += 1) {
      this.detachedVisuals[i].hydra?.syncScore(source);
    }
  }

  /** Mounts any Studio panel (or a live Visuals pane) inside a split-tree tab leaf. */
  mountPanelTab(
    panelId: string,
    container: HTMLElement,
    onVisualModeChanged?: () => void,
    tabId = `panel:${panelId}`,
  ): () => void {
    let unmount = (): void => {};
    keepFocus(container, () => {
      unmount = this.fillPane(panelId, container, tabId, onVisualModeChanged);
    });
    return unmount;
  }

  private fillPane(
    panelId: string,
    container: HTMLElement,
    tabId: string,
    onVisualModeChanged?: () => void,
  ): () => void {
    if (panelId === "visuals") {
      const wrap = document.createElement("div");
      wrap.className = "pane-viz-wrap";
      const bar = document.createElement("div");
      bar.className = "pane-viz-bar";
      const canvas = document.createElement("canvas");
      canvas.className = "pane-viz-cv";
      const engine = new VisualEngine(canvas);
      const prefs = this.host.getPrefs();
      engine.setCps(this.host.getCps());
      engine.setSpectrumStyle(prefs.spectrumStyle);
      engine.setScopeSamples(prefs.scopeSamples);
      const usedModes = new Set(this.detachedVisuals.map((v) => v.mode));
      const order: (VisualMode | "slots")[] = [
        "pianoroll",
        "scope",
        "spectrum",
        "vectorscope",
        "punchcard",
        "spiral",
        "slots",
        "pitchwheel",
        "wordfall",
        "events",
        "hydra",
      ];
      const initMode: VisualMode | "slots" =
        this.visualModes[tabId] ??
        (tabId === "panel:visuals" && !usedModes.has(this.visualsTab)
          ? this.visualsTab
          : (order.find((m) => !usedModes.has(m)) ?? "scope"));
      this.visualModes[tabId] = initMode;
      this.saveToolPrefs();
      const entry: (typeof this.detachedVisuals)[number] = {
        engine,
        mode: initMode,
        canvas2d: canvas,
        ctx2d: canvas.getContext("2d"),
        cachedW: 0,
        cachedH: 0,
        ro: null,
        hydraCanvas: null,
        hydra: null,
        hydraBar: null,
        disposed: false,
      };
      if (typeof ResizeObserver !== "undefined") {
        const ro = new ResizeObserver((entries) => {
          const cr = entries[0]?.contentRect;
          if (cr) {
            entry.cachedW = Math.round(cr.width);
            entry.cachedH = Math.round(cr.height);
          }
        });
        ro.observe(canvas);
        entry.ro = ro;
      }
      if (initMode !== "slots" && initMode !== "hydra") engine.setMode(initMode);
      const modes: readonly [VisualMode | "slots", string][] = [
        ["pianoroll", "roll"],
        ["punchcard", "punch"],
        ["scope", "scope"],
        ["spectrum", "spec"],
        ["vectorscope", "xy"],
        ["spiral", "spiral"],
        ["pitchwheel", "pitch"],
        ["wordfall", "words"],
        ["events", "events"],
        ["slots", "slots"],
        ["hydra", "hydra"],
      ];
      const ensureHydra = () => {
        if (entry.hydra !== null || entry.hydraCanvas !== null) return;
        const hCv = document.createElement("canvas");
        hCv.className = "pane-viz-cv";
        entry.hydraCanvas = hCv;
        const hBar = document.createElement("div");
        hBar.className = "pane-viz-bar hydra-bar";
        entry.hydraBar = hBar;
        wrap.insertBefore(hBar, canvas);
        wrap.append(hCv);
        void import("./hydra.ts").then(({ HydraEngine: Cls, HYDRA_PRESETS }) => {
          if (entry.disposed) return;
          const eng = new Cls(hCv);
          eng.syncScore(this.host.getText());
          eng.setWebcamVideo(this.webcam.getVideo());
          entry.hydra = eng;
          const pBtns: HTMLButtonElement[] = [];
          for (const [pid, lbl] of HYDRA_PRESETS) {
            const pb = document.createElement("button");
            pb.type = "button";
            pb.className = "chip";
            pb.textContent = lbl;
            pb.setAttribute("aria-pressed", String(eng.getPreset() === pid));
            pb.addEventListener("click", () => {
              eng.setPreset(pid);
              for (let j = 0; j < pBtns.length; j += 1) {
                pBtns[j].setAttribute("aria-pressed", String(HYDRA_PRESETS[j][0] === pid));
              }
            });
            pBtns.push(pb);
            hBar.append(pb);
          }
        });
      };
      const buttons: HTMLButtonElement[] = [];
      for (const [m, label] of modes) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "sub-tab";
        b.textContent = label;
        b.setAttribute("aria-pressed", String(entry.mode === m));
        b.addEventListener("click", () => {
          entry.mode = m;
          this.visualModes[tabId] = m;
          if (tabId === "panel:visuals") this.visualsTab = m;
          this.saveToolPrefs();
          const isHydra = m === "hydra";
          if (isHydra) ensureHydra();
          canvas.hidden = isHydra;
          if (entry.hydraCanvas) entry.hydraCanvas.hidden = !isHydra;
          if (entry.hydraBar) entry.hydraBar.hidden = !isHydra;
          if (m !== "slots") engine.setMode(m);
          for (let i = 0; i < buttons.length; i += 1) {
            buttons[i].setAttribute("aria-pressed", String(modes[i][0] === m));
          }
          onVisualModeChanged?.();
        });
        buttons.push(b);
        bar.append(b);
      }
      wrap.append(bar, canvas);
      if (initMode === "hydra") {
        canvas.hidden = true;
        ensureHydra();
      }
      container.replaceChildren(wrap);
      this.detachedVisuals.push(entry);
      onVisualModeChanged?.();
      return () => {
        entry.disposed = true;
        entry.ro?.disconnect();
        entry.engine.destroy();
        entry.hydra?.destroy();
        const idx = this.detachedVisuals.indexOf(entry);
        if (idx >= 0) this.detachedVisuals.splice(idx, 1);
        wrap.remove();
        onVisualModeChanged?.();
      };
    }

    if (this.sidePanel === panelId) this.setSidePanel("closed");
    if (this.bottomPanel === panelId) this.setBottomPanel("closed");
    const scroll = document.createElement("div");
    scroll.className = "pane-panel-scroll";
    container.replaceChildren(scroll);
    this.detachedHosts.set(panelId, scroll);
    this.knobs.reset();
    this.lastOutlineText = "";
    this.lastProblemsSig = "";

    switch (panelId) {
      case "set":
        this.setPanel.mount(scroll);
        break;
      case "knobs":
        this.knobs.render(true);
        break;
      case "outline":
        this.renderOutline();
        break;
      case "reference":
        void this.renderReferenceOrSounds();
        break;
      case "mixer":
        this.renderMixer();
        break;
      case "memory":
        this.renderMemory();
        break;
      case "examples":
        void this.renderExamples();
        break;
      case "midi":
        this.renderMidi();
        break;
      case "problems":
        this.renderProblems();
        break;
      case "log":
        this.renderLog();
        break;
    }

    return () => {
      if (this.detachedHosts.get(panelId) === scroll) {
        this.detachedHosts.delete(panelId);
      }
      if (panelId === "mixer" && this.bottomPanel !== "mixer") this.clearMixerRefs();
      if (panelId === "memory" && this.bottomPanel !== "memory") this.memoryEls = null;
      if (panelId === "log" && this.bottomPanel !== "log") this.logListEl = null;
      if (panelId === "outline" && this.sidePanel !== "outline") this.outlineItems = [];
      if (panelId === "knobs" && this.sidePanel !== "knobs") this.knobs.release();
      if (panelId === "set") this.setPanel.unmount(scroll);
      if (panelId === "problems" && this.bottomPanel !== "problems") this.lastProblemsSig = "";
      if (panelId === "examples" && this.bottomPanel !== "examples") {
        this.stopExamplePreview();
        this.exPreviewBarEl = this.exListEl = null;
      }
      scroll.remove();
    };
  }

  needsDetachedAudioTap(): boolean {
    return this.detachedVisuals.some(
      (v) =>
        v.mode === "scope" ||
        v.mode === "spectrum" ||
        v.mode === "vectorscope" ||
        v.mode === "hydra" ||
        v.mode === "slots",
    );
  }

  needsDetachedStereoTap(): boolean {
    return this.detachedVisuals.some((v) => v.mode === "vectorscope");
  }

  onTraces(events: readonly TraceEvent[]): void {
    this.due.push(events);
    for (let i = 0; i < this.detachedVisuals.length; i += 1) {
      this.detachedVisuals[i].engine.pushTraces(events);
    }
  }

  /** Takes the tempo that a new score sets. */
  onScoreTempo(cps: number): void {
    this.setDetachedCps(cps);
    this.midi.setScoreTempo(cps);
  }

  private setDetachedCps(cps: number): void {
    for (let i = 0; i < this.detachedVisuals.length; i += 1) {
      this.detachedVisuals[i].engine.setCps(cps);
    }
  }

  renderDetachedVisuals(
    frame: number,
    sampleRate: number,
    audioTap?: Float32Array,
    audioTapL?: Float32Array,
    audioTapR?: Float32Array,
  ): void {
    for (let i = 0; i < this.detachedVisuals.length; i += 1) {
      const v = this.detachedVisuals[i];
      if (v.mode === "hydra") {
        v.hydra?.render(audioTap);
      } else if (v.mode === "slots") {
        this.renderSlotsDeck(v);
      } else {
        v.engine.render(frame, sampleRate, audioTap, audioTapL, audioTapR);
      }
    }
  }

  private renderSlotsDeck(entry: (typeof this.detachedVisuals)[number]): void {
    const canvas = entry.canvas2d;
    const ctx = entry.ctx2d;
    if (entry.ro === null && (entry.cachedW <= 0 || entry.cachedH <= 0)) {
      entry.cachedW = canvas.clientWidth;
      entry.cachedH = canvas.clientHeight;
    }
    const w = entry.cachedW;
    const h = entry.cachedH;
    if (w <= 0 || h <= 0 || ctx === null) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const mgr = this.inlineVizRef;
    const widgets = mgr?.getWidgets() ?? [];
    if (!mgr || widgets.length === 0) {
      ctx.fillStyle = "rgba(160, 175, 195, 0.55)";
      ctx.font = "11px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Add ._scope() / ._punchcard() / ._pianoroll() to your score", w * 0.5, h * 0.5);
      return;
    }
    const cols = widgets.length > 4 && w > 420 ? 2 : 1;
    const rows = Math.ceil(widgets.length / cols);
    const gap = 6;
    const cw = (w - gap * (cols + 1)) / cols;
    const ch = Math.max(36, (h - gap * (rows + 1)) / rows);
    for (let i = 0; i < widgets.length; i += 1) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      mgr.drawWidgetCard(
        ctx,
        widgets[i],
        gap + col * (cw + gap),
        gap + row * (ch + gap),
        cw,
        ch,
        true,
      );
    }
  }

  /** Follows the clock of the sound. */
  onClock(clock: Telemetry): void {
    this.due.sync(clock);
    this.launch.tick();
  }

  onGeneration(generation: number, takeoverFrame: number): void {
    if (this.exMusic?.generation === generation) this.exMusic.takeoverFrame = takeoverFrame;
    this.due.replace(generation, takeoverFrame);
    for (let i = 0; i < this.detachedVisuals.length; i += 1) {
      this.detachedVisuals[i].engine.pruneFuture(generation, takeoverFrame);
    }
  }

  getBrowserTab(): BrowserTab {
    return this.browser.getTab();
  }

  setSidePanel(id: SidePanelId, subTab?: "ref" | "sounds"): void {
    if (subTab === "sounds") this.browser.setTab("sounds");
    else if (subTab === "ref") this.browser.setTab("docs");
    if (id !== "closed" && this.host.workstation()?.singleDock()) {
      this.setBottomPanel("closed");
    }
    this.sidePanel = id;
    this.sideEl.hidden = id === "closed";
    if (!this.detachedHosts.has("outline")) this.outlineItems = [];
    if (!this.detachedHosts.has("knobs")) this.knobs.release();
    if (id !== "set") this.setPanel.unmount(this.sideBody);
    if (id === "closed") return;
    this.renderSide();
  }

  refreshTheme(): void {
    this.mixerPalette = null;
    this.browser.refreshTheme();
    this.inlineVizRef?.refreshTheme();
    for (let i = 0; i < this.detachedVisuals.length; i += 1) {
      this.detachedVisuals[i].engine.refreshTheme();
    }
    if (this.isPanelActive("mixer") && this.mixerStrips.length > 0) {
      for (const s of this.mixerStrips) {
        s.lastLit = -1;
        s.lastFy = -1;
      }
      this.drawAllMixerStrips();
    }
  }

  syncVisualPrefs(spectrumStyle: SpectrumStyle, scopeSamples: 512 | 1024 | 2048): void {
    this.inlineVizRef?.setSpectrumStyle(spectrumStyle);
    this.inlineVizRef?.setScopeSamples(scopeSamples);
    for (let i = 0; i < this.detachedVisuals.length; i += 1) {
      this.detachedVisuals[i].engine.setSpectrumStyle(spectrumStyle);
      this.detachedVisuals[i].engine.setScopeSamples(scopeSamples);
    }
  }

  refreshMixer(): void {
    if (this.isPanelActive("mixer")) this.renderMixer();
  }

  setBottomPanel(id: BottomPanelId): void {
    if (id !== "closed" && this.host.workstation()?.singleDock()) {
      this.setSidePanel("closed");
    }
    this.bottomPanel = id;
    this.bottomEl.hidden = id === "closed";
    if (!this.detachedHosts.has("mixer")) this.clearMixerRefs();
    if (!this.detachedHosts.has("memory")) {
      this.memoryEls = null;
      this.lastMemoryMs = 0;
    }
    if (!this.detachedHosts.has("log")) this.logListEl = null;
    if (!this.detachedHosts.has("problems")) this.lastProblemsSig = "";
    if (id !== "examples" && !this.detachedHosts.has("examples")) {
      this.stopExamplePreview();
      this.exPreviewBarEl = this.exListEl = null;
    }
    if (id === "closed") return;
    this.renderBottom();
  }

  /** Brings the open Knobs panel to the score and to what plays. */
  private syncKnobs(): void {
    if (this.isPanelActive("knobs")) this.knobs.render(false);
  }

  private syncEditorPanels(): void {
    this.lastEditorChangeMs = performance.now();
    this.syncKnobs();
    if (this.isPanelActive("outline")) this.renderOutline();
    if (this.isPanelActive("mixer") && !this.mixerDragging) {
      const nextMask = this.computeActiveOrbitMask();
      if (nextMask !== this.activeOrbitMask) this.syncMixerOrbits(nextMask);
    }
    this.find.refresh();
  }

  onEditorChanged(): void {
    if (
      !this.isPanelActive("knobs") &&
      !this.isPanelActive("outline") &&
      !this.isPanelActive("mixer") &&
      !this.find.isOpen()
    ) {
      return;
    }
    const now = performance.now();
    if (now - this.lastEditorChangeMs >= 64) {
      clearTimeout(this.editorChangeTimer);
      this.editorChangeTimer = undefined;
      this.syncEditorPanels();
      return;
    }
    if (this.editorChangeTimer === undefined) {
      this.editorChangeTimer = setTimeout(() => {
        this.editorChangeTimer = undefined;
        this.syncEditorPanels();
      }, 64);
    }
  }

  onCursorChanged(): void {
    if (this.isPanelActive("knobs")) this.knobs.onCaret(() => this.isPanelActive("knobs"));
    if (this.isPanelActive("outline")) {
      const caret = this.host.getCaret();
      for (let i = 0; i < this.outlineItems.length; i += 1) {
        const item = this.outlineItems[i];
        const nextLit = caret >= item.offset && caret <= item.endOffset;
        if (nextLit !== item.lit) {
          item.lit = nextLit;
          item.el.classList.toggle("is-lit", nextLit);
        }
      }
    }
  }

  setMetricsEnabled(enabled: boolean, telemetry?: Telemetry | null, isPlaying = false): void {
    this.metrics.setEnabled(enabled, telemetry, isPlaying);
  }

  syncMetricsPlaying(isPlaying: boolean, audioState: string): void {
    this.metrics.syncPlaying(isPlaying, audioState);
  }

  onTelemetry(t: Telemetry, isPlaying = false): void {
    const score = () => this.playingText();
    this.keys.sync(t.generation, isPlaying ? score() : "");
    if (isPlaying) {
      this.pointer.sync(t.generation, score, this.host.sendFrame);
      this.gamepad.sync(t.generation, score, this.host.sendFrame);
    }
    this.completionMenu.onPeak(t.auditionPeak ?? 0);
    this.metrics.update(t, isPlaying);
    this.syncAudioChip(t);
    this.deviceDock.tickLive();
    {
      const now = Math.round(performance.now());
      const dp = this.diagPrev;
      const pushDiag = (ev: string) => {
        this.diagTrace.push(`+${now}ms ${ev}`);
        if (this.diagTrace.length > 60) this.diagTrace.shift();
      };
      const smp = t.sampleBytes ?? 0;
      const rev = t.reverbBytes ?? 0;
      const mem = t.dspMemBytes ?? 0;
      if (t.audio !== dp.audio || Boolean(t.playing) !== dp.playing) {
        pushDiag(
          `state audio=${t.audio} playing=${Boolean(t.playing)} uiPlay=${isPlaying} f=${t.frame} pk=${t.peak.toFixed(3)}`,
        );
        dp.frameAt = now;
      } else if (t.frame !== dp.frame) {
        dp.frameAt = now;
      } else if (isPlaying && dp.frameAt > 0 && now - dp.frameAt >= 180) {
        pushDiag(
          `STALL dt=${now - dp.frameAt}ms audio=${t.audio} f=${t.frame} dsp=${(t.dspPeakLoad ?? 0).toFixed(1)}%`,
        );
        dp.frameAt = now;
      }
      if (t.late > dp.late) pushDiag(`late=${t.late} ahead=${t.ahead}`);
      if (smp !== dp.smp) pushDiag(`sampleBytes=${smp} mem=${mem}`);
      if (rev !== dp.rev) pushDiag(`reverbBytes=${rev} mem=${mem}`);
      if ((t.dspPeakLoad ?? 0) >= 60 && now - dp.dspPeakAt >= 200) {
        pushDiag(`dspPeak=${(t.dspPeakLoad ?? 0).toFixed(1)}%`);
        dp.dspPeakAt = now;
      }
      dp.audio = t.audio;
      dp.playing = Boolean(t.playing);
      dp.frame = t.frame;
      dp.late = t.late;
      dp.smp = smp;
      dp.rev = rev;
      dp.mem = mem;
    }
    if (this.isPanelActive("reference")) {
      this.browser.onTelemetry(t.auditionPeak ?? 0);
    }
    this.scheduleExampleProgress();
    if (this.isPanelActive("mixer")) {
      const now = performance.now();
      this.mixerPeaks[0] = Math.min(2, Math.max(0, t.peak));
      this.limitGrDb = Math.max(0, t.limitGr ?? 0);
      if (t.orbitPeaks !== undefined) {
        for (let i = 0; i < 16 && i < t.orbitPeaks.length; i += 1) {
          const pk = Math.min(2, Math.max(0, t.orbitPeaks[i]));
          this.mixerPeaks[i + 1] = pk;
          if (pk > 1e-4) this.orbitSeenAt[i] = now;
        }
      }
      if (!this.mixerDragging) {
        const nextMask = this.computeActiveOrbitMask(now);
        if (nextMask !== this.activeOrbitMask) {
          this.syncMixerOrbits(nextMask, now);
        }
      }
      if (this.mixerStrips.length > 0) this.drawAllMixerStrips(now);
    }
    if (this.isPanelActive("memory") && this.memoryEls !== null) {
      const now = performance.now();
      if (now - this.lastMemoryMs < 200) return;
      this.lastMemoryMs = now;
      const m = this.memoryEls;
      const setText = (el: HTMLElement, text: string) => {
        if (el.textContent !== text) el.textContent = text;
      };
      const wasmMb = (t.dspMemBytes ?? 0) / 1_048_576;
      const smpMb = (t.sampleBytes ?? 0) / 1_048_576;
      const revMb = (t.reverbBytes ?? 0) / 1_048_576;
      // dspMemBytes (wasm linear memory) already includes resident samples and reverb spectra.
      setText(m.total, `${wasmMb.toFixed(1)} MiB`);

      const wg = asciiGauge(wasmMb, 640);
      setText(m.wasmGauge, wg.text);
      if (m.wasmGauge.className !== wg.cls) m.wasmGauge.className = wg.cls;
      setText(m.wasmVal, `${wasmMb.toFixed(1)} MiB`);

      const sg = asciiGauge(smpMb, 512);
      setText(m.sampleGauge, sg.text);
      if (m.sampleGauge.className !== sg.cls) m.sampleGauge.className = sg.cls;
      setText(m.sampleVal, `${smpMb.toFixed(2)} MiB`);

      const rg = asciiGauge(revMb, 128);
      setText(m.reverbGauge, rg.text);
      if (m.reverbGauge.className !== rg.cls) m.reverbGauge.className = rg.cls;
      setText(m.reverbVal, `${revMb.toFixed(2)} / 128 MiB`);

      const heap = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory
        ?.usedJSHeapSize;
      setText(m.jsVal, heap ? `${(heap / 1_048_576).toFixed(1)} MiB` : "n/a");
      const bytes = this.host.getSceneBytes();
      const sizeStr = bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
      setText(m.sceneVal, `${this.host.getSceneCount()} open (${sizeStr})`);
      const loadStr =
        t.dspLoad !== undefined && t.dspLoad >= 0
          ? `${t.dspLoad.toFixed(1)}% (pk ${(t.dspPeakLoad ?? t.dspLoad).toFixed(1)}%)`
          : t.audio;
      const aheadMs = Math.round((t.ahead / Math.max(1, t.sampleRate)) * 1000);
      setText(m.dspVal, `${loadStr} · ${t.sampleRate} Hz · buf ${aheadMs}ms · ${t.late} late`);
    }
  }

  onLogAppended(line: string): void {
    if (!this.isPanelActive("log") || this.logListEl === null) return;
    if (this.logQueryLower !== "" && !line.toLowerCase().includes(this.logQueryLower)) return;
    const row = document.createElement("div");
    row.className = "log-entry";
    row.textContent = line;
    this.logListEl.append(row);
    while (this.logListEl.children.length > 200) {
      this.logListEl.firstElementChild?.remove();
    }
    this.logListEl.scrollTop = this.logListEl.scrollHeight;
  }

  private getMidiInfo() {
    return {
      state: this.midiState,
      outputs: this.midiOutputs,
      inputs: this.midiInputs,
      selectedOut: this.midi.getSelectedOutputId(),
    };
  }

  midiPanic(log = false): void {
    // A note that went to the port early starts after this.
    clearTimeout(this.lastPanic);
    this.lastPanic = setTimeout(() => this.midi.panic(), this.due.inPort() * 1000);
    this.due.clear();
    this.midi.panic();
    if (log) this.host.onLog("Sent MIDI All Notes Off.");
  }

  onMidiUpdated(): void {
    if (this.isPanelActive("midi")) this.renderMidi();
    this.deviceDock.refresh();
  }

  private library = new SoundLibrary([]);
  private catalogRequest = 0;

  private soundLint() {
    const library = this.library;
    return {
      library,
      sounds: library.names,
      soundList: [...library.names],
      banks: new Set(library.banks.keys()),
      bankList: [...library.banks.values()],
    };
  }

  clearSamples(): void {
    this.host.onClearSamples();
    void this.onSoundsUpdated();
    this.host.onLog("Sample cache cleared");
    this.host.onToast("Sample cache cleared");
  }

  async onSoundsUpdated(): Promise<void> {
    this.samplesTabRefresh?.();
    const request = ++this.catalogRequest;
    const reply = await this.host
      .askFrame((id) => ({ type: "getSampleCatalog", id }))
      .catch(() => null);
    if (reply?.type !== "sampleCatalog" || !reply.items.length) return;
    if (request !== this.catalogRequest) return;
    this.library = new SoundLibrary(reply.items);
    this.browser.setSounds(this.library.entries);
    if (!this.intelCatalog) return;
    const lint = this.soundLint();
    Object.assign(this.intelCatalog.lint, lint);
    Object.assign(this.intelCatalog.complete, {
      library: this.library,
      sounds: this.library.entries,
      banks: lint.bankList,
    });
    this.onCatalogReady?.(this.intelCatalog);
  }

  onSoundNews(news: SoundNews): void {
    const { host } = this;
    switch (news.type) {
      case "catalogChanged":
        this.onSoundsUpdated();
        break;
      case "sampleStatus": {
        if (news.stretch) break;
        const { sound, variant, state, detail } = news;
        this.onSampleStatus(news);
        if (state === "loading") break;
        const isFailed = state === "failed";
        const why = isFailed ? ` (${detail ?? "error"})` : "";
        host.onLog(`Sample ${state}: ${sound}:${variant}${why}`, isFailed);
        break;
      }
      case "sampleWaveform":
        this.browser.onSampleWaveform(news.sound, news.variant, news.peaks, news.durationSecs);
        break;
      case "scalesStatus":
        if (news.loaded) host.onLog(`Loaded ${news.count ?? 0} Tune.js microtonal scales.`);
        else if (news.error) host.onLog(`Scale table error: ${news.error}`, true);
        break;
      case "soundsReady":
        this.launch.arrived();
        break;
    }
  }

  // ── Side Columns ───────────────────────────────────────────────────────────

  private renderSide(): void {
    this.lastOutlineText = "";
    switch (this.sidePanel) {
      case "set":
        this.sideTitle.textContent = `set · ${this.host.workstation()?.setName() ?? ""}`;
        this.setPanel.mount(this.hostForSide("set"));
        break;
      case "knobs":
        this.sideTitle.textContent = "knobs";
        this.knobs.render(true);
        break;
      case "outline":
        this.sideTitle.textContent = "outline";
        this.renderOutline();
        break;
      case "reference":
        this.sideTitle.textContent = "browser";
        this.renderReferenceOrSounds();
        break;
    }
  }

  private renderOutline(): void {
    const body = this.hostForSide("outline");
    const text = this.host.getText();
    if (
      text === this.lastOutlineText &&
      this.outlineHostEl === body &&
      this.outlineItems.length > 0 &&
      this.outlineListEl?.parentNode === body
    ) {
      return;
    }
    this.lastOutlineText = text;
    const caret = this.host.getCaret();
    const rows = extractOutline(text);
    const laneState = this.host.workstation()?.getLaneState();
    const laneByLine = new Map<number, number>();
    for (const lane of laneState?.lanes ?? []) {
      if (!lane.codeMuted) laneByLine.set(lane.line, lane.index);
    }

    if (rows.length === 0) {
      body.replaceChildren();
      this.outlineItems = [];
      this.outlineListEl = null;
      this.outlineHostEl = body;
      const p = document.createElement("p");
      p.className = "panel-muted";
      p.textContent = "No statements in this score yet.";
      body.append(p);
      return;
    }

    const canReuse =
      this.outlineHostEl === body &&
      this.outlineListEl !== null &&
      this.outlineListEl.parentNode === body;

    let list: HTMLDivElement;
    if (canReuse && this.outlineListEl !== null) {
      list = this.outlineListEl;
    } else {
      body.replaceChildren();
      this.outlineItems = [];
      list = document.createElement("div");
      list.className = "outline-list";
      list.addEventListener("keydown", (e) => {
        const item = this.outlineItems.find(({ el }) => el.contains(e.target as Node));
        const lane = e.key === "m" ? item?.mBtn : e.key === "s" ? item?.sBtn : undefined;
        if (!lane || lane.closest("[hidden]") || e.ctrlKey || e.altKey || e.metaKey) return;
        e.preventDefault();
        lane.click();
      });
      this.outlineListEl = list;
      this.outlineHostEl = body;
      body.append(list);
    }

    const syncMs = (
      msWrap: HTMLSpanElement,
      mBtn: HTMLButtonElement,
      sBtn: HTMLButtonElement,
      laneIdx: number,
    ) => {
      msWrap.hidden = laneIdx < 0;
      if (laneIdx < 0) return;
      const muted = laneState?.muted.has(laneIdx) ?? false;
      const solo = laneState?.solo === laneIdx;
      mBtn.className = `lane-btn lane-m${muted ? " is-on" : ""}`;
      mBtn.setAttribute("aria-pressed", String(muted));
      sBtn.className = `lane-btn lane-s${solo ? " is-on" : ""}`;
      sBtn.setAttribute("aria-pressed", String(solo));
    };

    const existingLen = this.outlineItems.length;
    const common = Math.min(existingLen, rows.length);
    for (let i = 0; i < common; i += 1) {
      const item = this.outlineItems[i];
      const row = rows[i];
      const lit = caret >= row.offset && caret <= row.endOffset;
      const laneIdx = row.depth === 0 ? (laneByLine.get(row.line) ?? -1) : -1;
      item.offset = row.offset;
      item.endOffset = row.endOffset;
      item.laneIdx = laneIdx;
      item.jumpBtn.toggleAttribute("data-keys", lit);
      if (item.depth !== row.depth || item.lit !== lit) {
        item.depth = row.depth;
        item.lit = lit;
        item.el.className =
          (row.depth > 0 ? "outline-row is-child" : "outline-row") + (lit ? " is-lit" : "");
        item.lblEl.className = row.depth > 0 ? "outline-fn" : "outline-head";
      }
      if (item.line !== row.line) {
        item.line = row.line;
        item.lnEl.textContent = String(row.line);
      }
      if (item.label !== row.label) {
        item.label = row.label;
        item.lblEl.textContent = row.label;
      }
      if (item.detail !== row.detail) {
        item.detail = row.detail;
        item.detEl.textContent = row.detail;
      }
      syncMs(item.msWrap, item.mBtn, item.sBtn, laneIdx);
    }

    while (this.outlineItems.length > rows.length) {
      this.outlineItems.pop()?.el.remove();
    }

    if (rows.length > common) {
      const frag = document.createDocumentFragment();
      for (let i = common; i < rows.length; i += 1) {
        const row = rows[i];
        const laneIdx = row.depth === 0 ? (laneByLine.get(row.line) ?? -1) : -1;
        const wrap = document.createElement("div");
        const lit = caret >= row.offset && caret <= row.endOffset;
        wrap.className =
          (row.depth > 0 ? "outline-row is-child" : "outline-row") + (lit ? " is-lit" : "");

        const jumpBtn = document.createElement("button");
        jumpBtn.type = "button";
        jumpBtn.className = "outline-jump";
        jumpBtn.toggleAttribute("data-keys", lit);

        const ln = document.createElement("span");
        ln.className = "outline-ln";
        ln.textContent = String(row.line);

        const lbl = document.createElement("span");
        lbl.className = row.depth > 0 ? "outline-fn" : "outline-head";
        lbl.textContent = row.label;

        const det = document.createElement("span");
        det.className = "outline-det";
        det.textContent = row.detail;

        jumpBtn.append(ln, lbl, det);

        const msWrap = document.createElement("span");
        msWrap.className = "outline-ms";
        const mBtn = document.createElement("button");
        mBtn.type = "button";
        mBtn.textContent = "M";
        mBtn.title = "Mute lane (m)";
        const sBtn = document.createElement("button");
        sBtn.type = "button";
        sBtn.textContent = "S";
        sBtn.title = "Solo lane (s)";
        msWrap.append(mBtn, sBtn);
        syncMs(msWrap, mBtn, sBtn, laneIdx);

        wrap.append(jumpBtn, msWrap);
        const item = {
          el: wrap,
          jumpBtn,
          lnEl: ln,
          lblEl: lbl,
          detEl: det,
          msWrap,
          mBtn,
          sBtn,
          laneIdx,
          depth: row.depth,
          line: row.line,
          label: row.label,
          detail: row.detail,
          offset: row.offset,
          endOffset: row.endOffset,
          lit,
        };
        jumpBtn.addEventListener("click", () => {
          this.host.onJumpOffset(item.offset);
        });
        mBtn.addEventListener("click", () => {
          if (item.laneIdx >= 0) this.host.workstation()?.toggleLaneMute(item.laneIdx);
        });
        sBtn.addEventListener("click", () => {
          if (item.laneIdx >= 0) this.host.workstation()?.toggleLaneSolo(item.laneIdx);
        });
        this.outlineItems.push(item);
        frag.append(wrap);
      }
      list.append(frag);
    }
  }

  private renderReferenceOrSounds(): void {
    const body = this.hostForSide("reference");
    this.browser.mount(body);
  }

  // ── Bottom Bands ───────────────────────────────────────────────────────────

  private renderBottom(): void {
    switch (this.bottomPanel) {
      case "mixer":
        this.bottomTitle.textContent = "mixer";
        this.renderMixer();
        break;
      case "memory":
        this.bottomTitle.textContent = "memory & dsp breakdown";
        this.renderMemory();
        break;
      case "examples":
        this.bottomTitle.textContent = "examples library";
        void this.renderExamples();
        break;
      case "midi":
        this.bottomTitle.textContent = "web midi";
        this.renderMidi();
        break;
      case "problems":
        this.bottomTitle.textContent = `problems (${this.diagnostics.length})`;
        this.renderProblems();
        break;
      case "log":
        this.bottomTitle.textContent = "log";
        this.renderLog();
        break;
    }
  }

  private computeActiveOrbitMask(now = performance.now()): number {
    const rawText = this.host.getText();
    if (rawText !== this.cachedOrbitText) {
      this.cachedOrbitText = rawText;
      this.cachedTextOrbitMask = scanTextOrbitMask(rawText);
      this.cachedTextNonEmpty = rawText.trim().length > 0;
    }
    let mask = this.cachedTextOrbitMask;
    for (let i = 0; i < 16; i += 1) {
      if (
        this.mixerPeaks[i + 1] > 1e-4 ||
        (this.orbitSeenAt[i] > 0 && now - this.orbitSeenAt[i] < 4000)
      ) {
        mask |= 1 << i;
      }
    }
    if (mask === 0 && (this.mixerPeaks[0] > 1e-4 || this.cachedTextNonEmpty)) {
      mask = 1;
    }
    return mask;
  }

  private readMixerPalette() {
    if (this.mixerPalette !== null) return this.mixerPalette;
    const cs = getComputedStyle(document.documentElement);
    const c = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;
    this.mixerPalette = {
      low: c("--meter-low", "#70d98b"),
      mid: c("--meter-mid", "#c8e06a"),
      high: c("--meter-high", "#ffca28"),
      pkCol: c("--meter-peak", "#ff6b6b"),
      track: c("--meter-track", "#242833"),
      faderCol: c("--meter-fader", "#e2e7ef"),
      muted: c("--muted", "#5b6371"),
    };
    return this.mixerPalette;
  }

  private drawMixerStrip(
    strip: (typeof this.mixerStrips)[number],
    peak: number,
    gain: number,
    prefs: UserPrefs,
    dpr: number,
    now: number,
  ): void {
    const ctx = strip.ctx;
    if (ctx === null) return;
    const w = strip.w;
    const h = strip.h;
    const cells = 12;
    let litCells = 0;
    let fy = -1;
    let isMuted = false;
    let dbText = strip.lastDbText;

    if (strip.kind === "limiter") {
      // Gain reduction fills TOP-DOWN (0..12 dB GR, matching rustel-studio's REDUCTION_FULL_DB)
      isMuted = !(prefs.limiterOn && !prefs.limiterBypass);
      const gr = isMuted ? 0 : this.limitGrDb;
      litCells = Math.min(cells, Math.round((gr / 12) * cells));
      const ceilFrac = Math.max(0, Math.min(1, (prefs.limiterCeilingDb + 24) / 24));
      fy = Math.max(1, Math.min(h - 4, Math.round((1 - ceilFrac) * (h - 3))));
      dbText = isMuted ? "off" : gr > 0.1 ? `-${gr.toFixed(1)}` : prefs.limiterCeilingDb.toFixed(1);
    } else if (strip.kind === "master") {
      isMuted = prefs.masterMuted;
      const db = peak > 1e-6 ? 20 * Math.log10(peak) : -120;
      litCells = Math.round(dbTravel(db) * cells);
      const gDb = gain > 1e-4 ? 20 * Math.log10(gain) : -60;
      fy = Math.max(1, Math.min(h - 4, Math.round((1 - dbTravel(gDb)) * (h - 3))));
      dbText = isMuted ? "MUTE" : formatGainDb(gain).replace("dB", "");
    } else {
      // Active orbit: pure peak meter only (no fader handle)
      const db = peak > 1e-6 ? 20 * Math.log10(peak) : -120;
      litCells = Math.round(dbTravel(db) * cells);
      const silent = db <= -59.5;
      if (
        silent !== (strip.lastDbText === "-inf") ||
        strip.lastDbMs === 0 ||
        now - strip.lastDbMs >= 80
      ) {
        dbText = silent ? "-inf" : db.toFixed(1);
        strip.lastDbMs = now;
      }
    }

    if (dbText !== strip.lastDbText) {
      strip.lastDbText = dbText;
      strip.dbEl.textContent = dbText;
      if (strip.kind !== "orbit") strip.canvas.setAttribute("aria-valuenow", dbText);
    }
    if (litCells === strip.lastLit && fy === strip.lastFy && isMuted === strip.lastMuted) return;
    strip.lastLit = litCells;
    strip.lastFy = fy;
    strip.lastMuted = isMuted;

    const canvas = strip.canvas;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const { low, mid, high, pkCol, track, faderCol, muted } = this.readMixerPalette();
    ctx.clearRect(0, 0, w, h);
    const barX = strip.kind === "limiter" ? 10 : 7;
    const barW = Math.max(6, w - barX * 2);
    const cellGap = h < 46 ? 1 : 2;
    const cellH = Math.max(1, (h - cellGap * (cells - 1)) / cells);
    const step = cellH + cellGap;

    if (strip.kind === "limiter") {
      // Draw unlit track cells, then lit high & peak bands in <= 3 batched fills.
      const fillBand = (from: number, to: number, col: string) => {
        if (to <= from) return;
        ctx.fillStyle = col;
        ctx.beginPath();
        for (let row = from; row < to; row += 1) ctx.rect(barX, row * step, barW, cellH);
        ctx.fill();
      };
      const pkRow = 8; // (7 + 0.5)/12 = 0.625 <= 0.65, (8 + 0.5)/12 = 0.708 > 0.65
      fillBand(litCells, cells, track);
      fillBand(0, Math.min(litCells, pkRow), high);
      fillBand(pkRow, litCells, pkCol);
      ctx.fillStyle = isMuted ? muted : faderCol;
      ctx.fillRect(1, fy, w - 2, 3);
      return;
    }

    const fillBottomBand = (from: number, to: number, col: string) => {
      if (to <= from) return;
      ctx.fillStyle = col;
      ctx.beginPath();
      for (let row = from; row < to; row += 1) {
        ctx.rect(barX, h - (row + 1) * cellH - row * cellGap, barW, cellH);
      }
      ctx.fill();
    };
    // Thresholds matching (row + 0.5)/12 against 0.52 / 0.70 / 0.86 -> rows 6, 8, 10
    fillBottomBand(litCells, cells, track);
    fillBottomBand(0, Math.min(litCells, 6), low);
    fillBottomBand(6, Math.min(litCells, 8), mid);
    fillBottomBand(8, Math.min(litCells, 10), high);
    fillBottomBand(10, litCells, pkCol);

    // Only MASTER has a volume fader cap (orbit levels live in code via .gain())
    if (strip.kind === "master") {
      ctx.fillStyle = prefs.masterMuted ? muted : faderCol;
      ctx.fillRect(1, fy, w - 2, 3);
    }
  }

  private drawAllMixerStrips(now = performance.now()): void {
    const prefs = this.host.getPrefs();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (let i = 0; i < this.mixerStrips.length; i += 1) {
      const s = this.mixerStrips[i];
      if (s.kind === "master") {
        this.drawMixerStrip(s, this.mixerPeaks[0], this.mixerGains[0], prefs, dpr, now);
      } else if (s.kind === "limiter") {
        this.drawMixerStrip(s, this.limitGrDb, 0, prefs, dpr, now);
      } else {
        this.drawMixerStrip(s, this.mixerPeaks[s.index + 1], 1.0, prefs, dpr, now);
      }
    }
  }

  private clearMixerRefs(): void {
    this.mixerRo?.disconnect();
    this.mixerRo = null;
    this.mixerDeskEl = null;
    this.mixerStrips = [];
    this.mixerDragging = false;
  }

  private renderMixer(): void {
    keepFocus(this.hostForBottom("mixer"), () => this.drawMixer());
  }

  private drawMixer(): void {
    const body = this.hostForBottom("mixer");
    body.replaceChildren();
    this.clearMixerRefs();
    const st = this.host.getMixerState();
    const prefs = this.host.getPrefs();
    let master = prefs.masterMuted ? (st.savedMaster ?? prefs.masterGain) : st.master;
    this.mixerGains[0] = master;

    const emitMaster = () => {
      const latest = this.host.getMixerState();
      this.mixerGains[0] = master;
      this.host.onMixerChange(master, latest.orbits, latest.muted, latest.solo);
      this.drawAllMixerStrips();
    };

    const desk = document.createElement("div");
    desk.className = "mixer-desk";
    this.mixerDeskEl = desk;
    if (typeof ResizeObserver !== "undefined") {
      this.mixerRo = new ResizeObserver((entries) => {
        let resized = false;
        for (let i = 0; i < entries.length; i += 1) {
          const cr = entries[i].contentRect;
          const w = Math.round(cr.width);
          const h = Math.round(cr.height);
          if (w <= 0 || h <= 0) continue;
          const s = this.mixerStrips.find((item) => item.canvas === entries[i].target);
          if (s !== undefined && (s.w !== w || s.h !== h)) {
            s.w = w;
            s.h = h;
            s.lastLit = -1;
            s.lastFy = -1;
            resized = true;
          }
        }
        if (resized) this.drawAllMixerStrips();
      });
    }

    // 1. MASTER strip (level meter + draggable fader + mute)
    {
      const col = document.createElement("div");
      col.className = "mixer-col is-master";
      const lbl = document.createElement("span");
      lbl.className = "mixer-lbl";
      lbl.textContent = "MASTER";
      const cv = document.createElement("canvas");
      cv.className = "mixer-strip-cv";
      cv.width = 36;
      cv.height = 82;
      cv.tabIndex = 0;
      cv.setAttribute("role", "slider");
      cv.setAttribute("aria-label", "Master volume fader");
      cv.setAttribute("aria-valuemin", "-60");
      cv.setAttribute("aria-valuemax", "6");
      cv.setAttribute(
        "aria-valuenow",
        prefs.masterMuted ? "MUTE" : formatGainDb(master).replace("dB", ""),
      );
      cv.title = "Drag or Up/Down for master volume · double-click or 0 for 0.0 dB · m mutes";
      cv.dataset.keys = "";
      const dbEl = document.createElement("span");
      dbEl.className = "mixer-db";
      dbEl.textContent = prefs.masterMuted ? "MUTE" : formatGainDb(master).replace("dB", "");

      let dragging = false;
      let dragTop = 0;
      let dragH = 82;
      let downY = 0;
      let touchMoved = false;
      let lastTapMs = 0;
      let lastTapY = 0;
      const syncMuteBtn = (muted: boolean) => {
        mBtn.className = muted ? "ms-btn is-mute" : "ms-btn";
        mBtn.setAttribute("aria-pressed", String(muted));
      };
      const resetMaster = () => {
        master = 1.0;
        if (this.host.getPrefs().masterMuted) {
          this.host.onUpdatePrefs({ masterMuted: false });
          syncMuteBtn(false);
        }
        emitMaster();
      };
      const setDb = (db: number) => {
        master = db <= -59.95 ? 0 : 10 ** (Math.min(6, db) / 20);
        if (master > 0 && this.host.getPrefs().masterMuted) {
          this.host.onUpdatePrefs({ masterMuted: false });
          syncMuteBtn(false);
        }
        emitMaster();
      };
      const setFromY = (clientY: number) => {
        if (dragH > 0) setDb(travelDb(1 - (clientY - dragTop) / dragH));
      };
      const endDrag = (e: PointerEvent) => {
        if (!dragging) return;
        dragging = false;
        this.mixerDragging = false;
        if (e.pointerType === "touch" && !touchMoved) {
          lastTapMs = performance.now();
          lastTapY = downY;
        }
        try {
          if (cv.hasPointerCapture?.(e.pointerId)) cv.releasePointerCapture(e.pointerId);
        } catch {}
      };
      cv.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        e.preventDefault();
        const rect = cv.getBoundingClientRect();
        if (rect.height <= 0) return;
        dragTop = rect.top;
        dragH = rect.height;
        if (
          e.pointerType === "touch" &&
          performance.now() - lastTapMs <= 320 &&
          Math.abs(e.clientY - lastTapY) <= 18
        ) {
          lastTapMs = 0;
          resetMaster();
          return;
        }
        downY = e.clientY;
        touchMoved = false;
        dragging = true;
        this.mixerDragging = true;
        try {
          cv.setPointerCapture(e.pointerId);
        } catch {}
        setFromY(e.clientY);
      });
      cv.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        e.preventDefault();
        if (Math.abs(e.clientY - downY) > 6) touchMoved = true;
        setFromY(e.clientY);
      });
      cv.addEventListener("pointerup", endDrag);
      cv.addEventListener("pointercancel", endDrag);
      cv.addEventListener("lostpointercapture", endDrag);
      cv.addEventListener("dblclick", resetMaster);
      // Left and Right go to the next strip, as in the terminal Studio.
      cv.addEventListener("keydown", (e) => {
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        const key = listKey(e);
        const step = e.shiftKey ? 0.1 : 1;
        const db = master > 1e-3 ? 20 * Math.log10(master) : -60;
        if (key === "ArrowUp") setDb(db + step);
        else if (key === "ArrowDown") setDb(db - step);
        else if (/^(?:0|Home|Backspace|Delete)$/.test(key)) resetMaster();
        else if (key === "m") mBtn.click();
        else return;
        e.preventDefault();
      });

      const ms = document.createElement("div");
      ms.className = "mixer-ms";
      const mBtn = document.createElement("button");
      mBtn.type = "button";
      mBtn.className = prefs.masterMuted ? "ms-btn is-mute" : "ms-btn";
      mBtn.textContent = "M";
      mBtn.title = "Mute master output";
      mBtn.setAttribute("aria-label", "Mute master output");
      mBtn.setAttribute("aria-pressed", String(prefs.masterMuted));
      mBtn.addEventListener("click", () => {
        const next = !this.host.getPrefs().masterMuted;
        this.host.onUpdatePrefs({ masterMuted: next });
        if (!next) {
          const curSt = this.host.getMixerState();
          master = curSt.savedMaster ?? this.host.getPrefs().masterGain;
          this.mixerGains[0] = master;
        }
        syncMuteBtn(next);
        this.drawAllMixerStrips();
      });
      ms.append(mBtn);
      col.append(lbl, cv, dbEl, ms);
      this.mixerStrips.push({
        el: col,
        canvas: cv,
        ctx: cv.getContext("2d"),
        w: 36,
        h: 82,
        lastLit: -1,
        lastFy: -1,
        lastMuted: prefs.masterMuted,
        lastDbText: dbEl.textContent,
        lastDbMs: 0,
        dbEl,
        kind: "master",
        index: -1,
      });
      this.mixerRo?.observe(cv);
      desk.append(col);
    }

    // 2. LIMIT strip (always visible master brickwall limiter with top-down GR meter)
    {
      const limActive = prefs.limiterOn && !prefs.limiterBypass;
      const col = document.createElement("div");
      col.className = "mixer-col is-limiter";
      const lbl = document.createElement("span");
      lbl.className = "mixer-lbl";
      lbl.textContent = "LIMIT";
      const cv = document.createElement("canvas");
      cv.className = "mixer-strip-cv";
      cv.width = 36;
      cv.height = 82;
      cv.tabIndex = 0;
      cv.setAttribute("role", "slider");
      cv.setAttribute("aria-label", "Limiter ceiling dB");
      cv.setAttribute("aria-valuemin", "-24");
      cv.setAttribute("aria-valuemax", "0");
      cv.setAttribute("aria-valuenow", limActive ? prefs.limiterCeilingDb.toFixed(1) : "off");
      cv.title =
        "Drag or Up/Down for limiter ceiling (-24..0 dB) · double-click or 0 for -1.0 dB · c character · b on or off";
      const dbEl = document.createElement("span");
      dbEl.className = "mixer-db";
      dbEl.textContent = limActive ? prefs.limiterCeilingDb.toFixed(1) : "off";

      let dragging = false;
      let dragTop = 0;
      let dragH = 82;
      let downY = 0;
      let touchMoved = false;
      let lastTapMs = 0;
      let lastTapY = 0;
      const resetLim = () => {
        this.host.onUpdatePrefs({ limiterCeilingDb: -1.0 });
        this.drawAllMixerStrips();
      };
      const setCeilingFromY = (clientY: number) => {
        if (dragH <= 0) return;
        const frac = Math.max(0, Math.min(1, 1 - (clientY - dragTop) / dragH));
        const db = Math.round((-24 + frac * 24) * 2) / 2;
        if (db === this.host.getPrefs().limiterCeilingDb) return;
        this.host.onUpdatePrefs({ limiterCeilingDb: db });
        this.drawAllMixerStrips();
      };
      const endLimDrag = (e: PointerEvent) => {
        if (!dragging) return;
        dragging = false;
        this.mixerDragging = false;
        if (e.pointerType === "touch" && !touchMoved) {
          lastTapMs = performance.now();
          lastTapY = downY;
        }
        try {
          if (cv.hasPointerCapture?.(e.pointerId)) cv.releasePointerCapture(e.pointerId);
        } catch {}
      };
      cv.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        e.preventDefault();
        const rect = cv.getBoundingClientRect();
        if (rect.height <= 0) return;
        dragTop = rect.top;
        dragH = rect.height;
        if (
          e.pointerType === "touch" &&
          performance.now() - lastTapMs <= 320 &&
          Math.abs(e.clientY - lastTapY) <= 18
        ) {
          lastTapMs = 0;
          resetLim();
          return;
        }
        downY = e.clientY;
        touchMoved = false;
        dragging = true;
        this.mixerDragging = true;
        try {
          cv.setPointerCapture(e.pointerId);
        } catch {}
        setCeilingFromY(e.clientY);
      });
      cv.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        e.preventDefault();
        if (Math.abs(e.clientY - downY) > 6) touchMoved = true;
        setCeilingFromY(e.clientY);
      });
      cv.addEventListener("pointerup", endLimDrag);
      cv.addEventListener("pointercancel", endLimDrag);
      cv.addEventListener("lostpointercapture", endLimDrag);
      cv.addEventListener("dblclick", resetLim);
      cv.addEventListener("keydown", (e) => {
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        const key = listKey(e);
        if (key === "ArrowUp" || key === "ArrowDown") {
          const step = (e.shiftKey ? 0.1 : 0.5) * (key === "ArrowUp" ? 1 : -1);
          const next = Math.round((this.host.getPrefs().limiterCeilingDb + step) * 10) / 10;
          this.host.onUpdatePrefs({ limiterCeilingDb: Math.max(-24, Math.min(0, next)) });
          this.drawAllMixerStrips();
        } else if (/^(?:0|Home|Backspace|Delete)$/.test(key)) resetLim();
        else if (key === "c") {
          cSel.selectedIndex = (cSel.selectedIndex + 1) % chars.length;
          cSel.dispatchEvent(new Event("change"));
        } else if (key === "b" || key === "Enter") bBtn.click();
        else return;
        e.preventDefault();
      });

      const chars: readonly LimiterCharacter[] = ["clean", "punch", "warm", "hard"];
      const ms = document.createElement("div");
      ms.className = "mixer-ms";
      const character = document.createElement("label");
      character.className = "ms-btn mixer-character";
      const cSel = document.createElement("select");
      cSel.className = "mixer-sel";
      cSel.title = "Limiter character";
      cSel.setAttribute("aria-label", "Limiter character");
      for (const ch of chars) {
        const opt = document.createElement("option");
        opt.value = ch;
        opt.textContent = ch;
        cSel.append(opt);
      }
      cSel.value = prefs.limiterChar;
      character.dataset.value = cSel.value;
      cSel.addEventListener("change", () => {
        character.dataset.value = cSel.value;
        this.host.onUpdatePrefs({ limiterChar: cSel.value as LimiterCharacter });
      });
      character.append(cSel);
      const bBtn = document.createElement("button");
      bBtn.type = "button";
      bBtn.className = limActive ? "ms-btn is-on" : "ms-btn";
      bBtn.textContent = limActive ? "ON" : "OFF";
      bBtn.title = "Toggle master limiter on / off";
      bBtn.setAttribute("aria-label", "Toggle master limiter");
      bBtn.setAttribute("aria-pressed", String(limActive));
      bBtn.addEventListener("click", () => {
        const cur = this.host.getPrefs();
        const nextOn = !(cur.limiterOn && !cur.limiterBypass);
        this.host.onUpdatePrefs({ limiterOn: nextOn, limiterBypass: false });
        bBtn.className = nextOn ? "ms-btn is-on" : "ms-btn";
        bBtn.textContent = nextOn ? "ON" : "OFF";
        bBtn.setAttribute("aria-pressed", String(nextOn));
        this.drawAllMixerStrips();
      });
      ms.append(character, bBtn);
      col.append(lbl, cv, dbEl, ms);
      this.mixerStrips.push({
        el: col,
        canvas: cv,
        ctx: cv.getContext("2d"),
        w: 36,
        h: 82,
        lastLit: -1,
        lastFy: -1,
        lastMuted: !limActive,
        lastDbText: dbEl.textContent,
        lastDbMs: 0,
        dbEl,
        kind: "limiter",
        index: -2,
      });
      this.mixerRo?.observe(cv);
      desk.append(col);
    }

    body.append(desk);
    this.mixerPalette = null;
    for (const s of this.mixerStrips) {
      s.w = s.canvas.clientWidth || 36;
      s.h = s.canvas.clientHeight || 82;
    }
    this.activeOrbitMask = 0;
    this.syncMixerOrbits(this.computeActiveOrbitMask());
    this.drawAllMixerStrips();
  }

  /** Incrementally adds/removes only `.mixer-col.is-orbit` strips so MASTER/LIMIT canvases and focus persist. */
  private syncMixerOrbits(nextMask: number, now = performance.now()): void {
    const desk = this.mixerDeskEl;
    if (desk === null || !desk.isConnected) {
      this.renderMixer();
      return;
    }
    if (nextMask === this.activeOrbitMask) return;
    this.activeOrbitMask = nextMask;

    let write = 0;
    for (let i = 0; i < this.mixerStrips.length; i += 1) {
      const s = this.mixerStrips[i];
      if (s.kind === "orbit" && (nextMask & (1 << s.index)) === 0) {
        this.mixerRo?.unobserve(s.canvas);
        s.el.remove();
        continue;
      }
      this.mixerStrips[write] = s;
      write += 1;
    }
    this.mixerStrips.length = write;

    const existing = new Map<number, (typeof this.mixerStrips)[number]>();
    for (let i = 0; i < this.mixerStrips.length; i += 1) {
      const s = this.mixerStrips[i];
      if (s.kind === "orbit") existing.set(s.index, s);
    }

    let added = false;
    for (let orbitIdx = 0; orbitIdx < 16; orbitIdx += 1) {
      if ((nextMask & (1 << orbitIdx)) === 0 || existing.has(orbitIdx)) continue;
      const col = document.createElement("div");
      col.className = "mixer-col is-orbit";
      col.title = `orbit ${orbitIdx} peak meter · adjust orbit volume in code with .gain()`;

      const lbl = document.createElement("span");
      lbl.className = "mixer-lbl";
      lbl.textContent = `orbit ${orbitIdx}`;

      const cv = document.createElement("canvas");
      cv.className = "mixer-strip-cv is-meter-only";
      cv.width = 34;
      cv.height = 82;

      const dbEl = document.createElement("span");
      dbEl.className = "mixer-db";
      dbEl.textContent = "-inf";

      col.append(lbl, cv, dbEl);

      let beforeNode: Element | null = null;
      for (let k = orbitIdx + 1; k < 16; k += 1) {
        const nextStrip = existing.get(k);
        if (nextStrip !== undefined) {
          beforeNode = nextStrip.el;
          break;
        }
      }
      desk.insertBefore(col, beforeNode);
      const strip: (typeof this.mixerStrips)[number] = {
        el: col,
        canvas: cv,
        ctx: cv.getContext("2d"),
        w: cv.clientWidth || 34,
        h: cv.clientHeight || 82,
        lastLit: -1,
        lastFy: -1,
        lastMuted: false,
        lastDbText: "-inf",
        lastDbMs: 0,
        dbEl,
        kind: "orbit",
        index: orbitIdx,
      };
      this.mixerStrips.push(strip);
      existing.set(orbitIdx, strip);
      this.mixerRo?.observe(cv);
      added = true;
    }
    if (added) this.drawAllMixerStrips(now);
  }

  private renderMemory(): void {
    const body = this.hostForBottom("memory");
    body.replaceChildren();
    const grid = document.createElement("div");
    grid.className = "mem-grid";

    const makeRow = (label: string, withGauge: boolean, tip?: string) => {
      const row = document.createElement("div");
      row.className = "mem-row";
      const lbl = document.createElement("span");
      lbl.className = tip ? "mem-lbl metric-chip" : "mem-lbl";
      lbl.textContent = label;
      if (tip) {
        lbl.tabIndex = 0;
        lbl.dataset.tip = tip;
      }
      const val = document.createElement("span");
      val.className = withGauge ? "mem-val" : "mem-val mem-span";
      val.textContent = "--";
      let gauge: HTMLElement | null = null;
      if (withGauge) {
        gauge = document.createElement("span");
        gauge.className = "mem-gauge";
        gauge.textContent = "░".repeat(16);
        row.append(lbl, gauge, val);
      } else {
        row.append(lbl, val);
      }
      grid.append(row);
      return { val, gauge };
    };

    const total = makeRow(
      "Engine Footprint",
      false,
      "Total WebAssembly linear memory currently allocated by dsp.wasm.",
    );
    const wasm = makeRow(
      "Wasm DSP Heap",
      true,
      "Linear RAM owned by the Wasm audio synthesizer (includes synth state, samples, and reverbs).",
    );
    const samples = makeRow(
      "Samples & GM Fonts",
      true,
      "Decoded PCM audio currently resident inside dsp.wasm memory (512 MiB cap, less on a small device).",
    );
    const reverb = makeRow(
      "Convolution Reverbs",
      true,
      "Memory of the reverbs that sound now (128 MiB cap). A room that does not fit stays dry.",
    );
    const js = makeRow("JS Heap", false, "Main-thread JavaScript heap (Chromium memory API).");
    const scenes = makeRow("Scenes in Memory", false, "Open scenes and total score text size.");
    const dsp = makeRow(
      "Real-time Audio",
      false,
      "DSP CPU load (average and peak per 128-sample block), hardware sample rate, Lookahead Buffer (buf), and late event count.",
    );

    this.memoryEls = {
      total: total.val,
      wasmGauge: wasm.gauge as HTMLElement,
      wasmVal: wasm.val,
      sampleGauge: samples.gauge as HTMLElement,
      sampleVal: samples.val,
      reverbGauge: reverb.gauge as HTMLElement,
      reverbVal: reverb.val,
      jsVal: js.val,
      sceneVal: scenes.val,
      dspVal: dsp.val,
    };

    const actions = document.createElement("div");
    actions.className = "panel-row";
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "tui-act";
    clearBtn.textContent = "[clear sample cache]";
    clearBtn.addEventListener("click", () => this.clearSamples());
    actions.append(clearBtn);

    body.append(grid, actions);
    this.lastMemoryMs = 0;
    const t = this.host.getTelemetry();
    if (t !== null) this.onTelemetry(t, this.host.isPlaying());
  }

  private onSampleStatus(status: SampleStatusEvent): void {
    const { sound, variant, state } = status;
    this.readiness.onSampleStatus(status);
    this.completionMenu.onSampleStatus(sound, variant, state);
    if (!this.exMusic) return;
    const key = `${sound}:${variant}`;
    if (state === "loading") {
      this.exLoadingSamples.add(key);
      this.exFailedSamples.delete(key);
    } else if (state === "ready") {
      this.exLoadingSamples.delete(key);
      this.exLoadedSamples.add(key);
    } else if (state === "failed") {
      this.exLoadingSamples.delete(key);
      this.exFailedSamples.add(key);
    }
    this.scheduleExampleProgress();
  }

  private resetExampleProgressTracking(): void {
    cancelAnimationFrame(this.exProgRaf);
    this.exProgRaf = 0;
    this.exLoadingSamples.clear();
    this.exLoadedSamples.clear();
    this.exFailedSamples.clear();
    this.exLastProg = null;
  }

  private paintProgressCanvas(
    cv: HTMLCanvasElement | null,
    prog: PreviewProgressState,
    nowMs: number,
  ): void {
    if (cv === null || cv.offsetWidth <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(cv.offsetWidth * dpr));
    const h = Math.max(1, Math.round(cv.offsetHeight * dpr));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    const cs = getComputedStyle(document.documentElement);
    const track = cs.getPropertyValue("--rule").trim() || "#2b303b";
    const accent = cs.getPropertyValue("--accent").trim() || "#58a6ff";
    const warn = cs.getPropertyValue("--warn").trim() || "#d29922";
    const ok = cs.getPropertyValue("--ok").trim() || "#3fb950";

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = track;
    ctx.fillRect(0, 0, w, h);

    if (prog.fraction < 0) {
      const segW = Math.max(24 * dpr, w * 0.34);
      const t = (nowMs % 950) / 950;
      const x = -segW + (w + segW) * t;
      ctx.fillStyle = prog.phase === "audio-locked" ? warn : accent;
      ctx.fillRect(x, 0, segW, h);
      return;
    }

    if (prog.phase === "samples") {
      ctx.fillStyle = warn;
      ctx.fillRect(0, 0, Math.round(w * prog.fraction), h);
    } else if (prog.phase === "playing" && prog.beatPos >= 0) {
      const px = Math.round(w * prog.beatPos);
      ctx.fillStyle = ok;
      ctx.globalAlpha = 0.35;
      ctx.fillRect(0, 0, px, h);
      ctx.globalAlpha = 1;
      ctx.fillRect(Math.max(0, px - Math.round(2 * dpr)), 0, Math.round(4 * dpr), h);
    } else {
      ctx.fillStyle = ok;
      ctx.fillRect(0, 0, w, h);
    }

    if (prog.phase === "playing") {
      ctx.fillStyle = cs.getPropertyValue("--bg").trim() || "#0d1117";
      for (let b = 1; b < 4; b += 1) {
        ctx.fillRect(Math.round((w * b) / 4), 0, Math.max(1, Math.round(dpr)), h);
      }
    }
  }

  private scheduleExampleProgress(): void {
    if (this.exProgRaf !== 0 || this.exPreviewId === null) return;
    this.exProgRaf = requestAnimationFrame((now) => {
      this.exProgRaf = 0;
      this.syncExampleProgress(this.host.getTelemetry(), now);
    });
  }

  private syncExampleProgress(t: Telemetry | null, nowMs = performance.now()): void {
    if (this.exPreviewId === null) return;
    const prog = computePreviewProgress({
      kind: this.exMusic ? "music" : "hydra",
      layered: Boolean(this.exMusic?.base),
      audio: t?.audio ?? null,
      playing: t?.playing === true,
      generation: t?.generation ?? 0,
      previewGeneration: this.exMusic?.generation,
      frame: t?.frame ?? 0,
      takeoverFrame: this.exMusic?.takeoverFrame,
      ready: this.exMusic?.ready ?? false,
      cycle: t?.cycle ?? null,
      loadingSamples: [...this.exLoadingSamples],
      loadedCount: this.exLoadedSamples.size,
      failedCount: this.exFailedSamples.size,
    });
    if (prog.phase === "playing" && this.exLastProg?.phase !== "playing") {
      this.host.onPreview("playing");
    }
    this.exLastProg = prog;

    if (this.exProgBarLabelEl !== null) {
      const icon = prog.phase === "playing" || prog.phase === "hydra" ? "▶" : "◌";
      const text = `${icon} ${prog.label} · ${this.exPreviewTitle}`;
      if (this.exProgBarLabelEl.textContent !== text) this.exProgBarLabelEl.textContent = text;
    }
    this.paintProgressCanvas(this.exProgBarCanvas, prog, nowMs);

    const list = this.exListEl;
    if (list !== null) {
      const activeCard = list.querySelector<HTMLElement>(".ex-card.is-previewing");
      if (activeCard !== null) {
        const btn = activeCard.querySelector<HTMLButtonElement>("[data-ex-preview]");
        if (btn && btn.textContent !== prog.btnText) btn.textContent = prog.btnText;
        const cardCv = activeCard.querySelector<HTMLCanvasElement>(".ex-prog-cv");
        this.paintProgressCanvas(cardCv, prog, nowMs);
      }
    }
    if (prog.fraction < 0) this.scheduleExampleProgress();
  }

  private renderColoredExampleCode(pre: HTMLElement, code: string): void {
    pre.replaceChildren();
    const frag = document.createDocumentFragment();
    for (const span of tokenizeExampleCode(code)) {
      if (span.kind === null) {
        frag.append(document.createTextNode(span.text));
      } else {
        const el = document.createElement("span");
        el.className = `tok-${span.kind}`;
        el.textContent = span.text;
        frag.append(el);
      }
    }
    pre.append(frag);
  }

  get previewCps(): number | undefined {
    return this.exMusic?.base === null ? this.exMusic.cps : undefined;
  }

  /** Keep the current sound under Stop until the editor successfully replaces it. */
  cancelPendingPreview(): void {
    if (this.exMusic && this.exMusic.generation === undefined) this.stopExamplePreview();
  }

  clearExamplePreview(): void {
    if (this.exPreviewId === null) return;
    if (this.exMusic) {
      this.launch.cancelPreview();
      this.exMusic = null;
      this.host.onPreview(null);
    } else {
      this.host.onHydraPreview(null);
    }
    this.exPreviewId = null;
    this.exPreviewTitle = "";
    this.resetExampleProgressTracking();
    this.syncExamplePreviewUi();
  }

  private stopExamplePreview(restoreHost = true): void {
    const music = this.exMusic;
    this.clearExamplePreview();
    if (!restoreHost || !music?.sent) return;
    const { base } = music;
    if (this.host.isPlaying() && base) {
      this.host.sendFrame((id) => ({ type: "set", id, text: base }));
    } else if (!this.host.isPlaying()) {
      this.host.sendFrame((id) => ({ type: "stop", id }));
    }
  }

  /** A reset of the audio device loses both its clock and the loaded samples. */
  resumeExamplePreview(): void {
    if (this.exMusic) this.startExamplePreview(this.exMusic.code, this.exMusic.base);
  }

  private startExamplePreview(code: string, base: string | null): void {
    const previous = this.exMusic;
    const music: NonNullable<typeof this.exMusic> = {
      code,
      base,
      ready: false,
      sent: previous?.sent ?? false,
      cps: previous?.cps,
    };
    this.resetExampleProgressTracking();
    this.exMusic = music;
    this.host.onPreview("loading");
    this.launch.preview(
      code,
      async (text, { sounds, line, unit } = {}) => {
        const type = line === undefined ? "play" : "set";
        if (sounds === "came") music.sent = true;
        try {
          const reply = await this.host.askFrame((id) => ({ type, id, text, sounds, line, unit }));
          if (this.exMusic !== music) return;
          if (reply.type === "waits") return;
          if (reply.type !== "done") throw new Error(this.host.describeFailure(reply));
          music.generation = reply.generation;
          music.cps = reply.cps;
          this.scheduleExampleProgress();
        } catch (error) {
          if (this.exMusic !== music) return;
          this.stopExamplePreview();
          this.host.onToast(error instanceof Error ? error.message : String(error));
        }
      },
      () => {
        music.ready = true;
        this.scheduleExampleProgress();
      },
      base ? undefined : music.cps,
    );
  }

  private toggleExamplePreview(ex: ExampleEntry): void {
    if (this.exPreviewId === ex.id) {
      this.stopExamplePreview(true);
      return;
    }
    if (ex.kind === "hydra") {
      if (this.exMusic) this.stopExamplePreview();
      this.resetExampleProgressTracking();
      this.exPreviewId = ex.id;
      this.exPreviewTitle = ex.title;
      this.host.onHydraPreview(ex.code);
    } else {
      if (this.host.isLoading()) {
        this.host.onToast("Wait for the score to start or press Stop");
        return;
      }
      const base = this.host.isPlaying() ? (this.host.getPlaying()?.code ?? null) : null;
      const composite = composeExamplePreview(base, ex.code, ex.bpm);
      if (!composite) {
        this.host.onToast("Nothing to preview");
        return;
      }
      if (!this.exMusic && this.exPreviewId !== null) this.clearExamplePreview();
      this.exPreviewId = ex.id;
      this.exPreviewTitle = ex.title;
      this.startExamplePreview(composite, base);
    }
    this.syncExamplePreviewUi();
  }

  private insertExample(ex: ExampleEntry): void {
    const wasPlaying = this.host.isPlaying();
    const playingActive = this.host.isPlayingActiveScene?.() ?? wasPlaying;
    const restoreOld = !playingActive || ex.kind === "hydra" || !this.exMusic;
    this.stopExamplePreview(restoreOld);
    const cur = this.host.getText();
    const res = insertExampleIntoScore(cur, this.host.getCaret(), ex.code, {
      asStack: this.exAsStack,
      kind: ex.kind,
      bpm: ex.bpm,
    });
    this.host.onReplaceSlice(res.from, res.to, res.insert);
    if (wasPlaying) this.host.onEvaluate();
    this.host.onToast(
      `Inserted "${ex.title}" (${ex.kind === "hydra" ? "hydra" : this.exAsStack ? "$: stack" : "$: lanes"})`,
    );
  }

  private syncExamplePreviewUi(): void {
    const bar = this.exPreviewBarEl;
    this.exProgBarLabelEl = null;
    this.exProgBarCanvas = null;
    if (bar !== null) {
      const active =
        this.exPreviewId !== null && this.examples !== null
          ? (this.examples.find((e) => e.id === this.exPreviewId) ?? null)
          : null;
      bar.hidden = active === null;
      bar.replaceChildren();
      if (active !== null) {
        const row = document.createElement("div");
        row.className = "ex-pv-row";
        const label = document.createElement("span");
        label.className = "ex-pv-label";
        label.setAttribute("role", "status");
        this.exProgBarLabelEl = label;
        const stopBtn = document.createElement("button");
        stopBtn.type = "button";
        stopBtn.className = "ex-act is-stop";
        stopBtn.dataset.exStop = "1";
        stopBtn.textContent = "■ stop";
        stopBtn.addEventListener("click", () => this.stopExamplePreview(true));
        const insBtn = document.createElement("button");
        insBtn.type = "button";
        insBtn.className = "ex-act is-insert";
        insBtn.dataset.exBarInsert = "1";
        insBtn.textContent = "+ insert";
        insBtn.addEventListener("click", () => this.insertExample(active));
        row.append(label, stopBtn, insBtn);
        const cv = document.createElement("canvas");
        cv.className = "ex-prog-cv";
        cv.setAttribute("aria-hidden", "true");
        this.exProgBarCanvas = cv;
        bar.append(row, cv);
      }
    }
    const list = this.exListEl;
    if (list !== null) {
      for (const card of list.querySelectorAll<HTMLElement>(".ex-card")) {
        const isActive = card.dataset.exId === this.exPreviewId;
        card.classList.toggle("is-previewing", isActive);
        const btn = card.querySelector<HTMLButtonElement>("[data-ex-preview]");
        if (btn) {
          btn.textContent = isActive ? (this.exLastProg?.btnText ?? "◌ loading…") : "▶ preview";
          btn.setAttribute("aria-pressed", String(isActive));
        }
        const existingCv = card.querySelector<HTMLCanvasElement>(".ex-prog-cv");
        if (isActive && existingCv === null) {
          const cv = document.createElement("canvas");
          cv.className = "ex-prog-cv is-card-prog";
          cv.setAttribute("aria-hidden", "true");
          card.append(cv);
        } else if (!isActive && existingCv !== null) {
          existingCv.remove();
        }
      }
    }
    if (this.exPreviewId !== null) {
      this.syncExampleProgress(this.host.getTelemetry());
    }
  }

  private renderExamplesList(): void {
    if (this.exListEl !== null) keepFocus(this.exListEl, () => this.drawExamplesList());
  }

  private drawExamplesList(): void {
    const list = this.exListEl;
    if (list === null || this.examples === null) return;
    list.replaceChildren();
    const q = this.exQuery.trim().toLowerCase();
    const terms = q.length > 0 ? q.split(/\s+/) : [];
    const matched = this.examples.filter((ex) => {
      if (this.exSection !== "all" && ex.section !== this.exSection) return false;
      if (terms.length === 0) return true;
      const hay =
        `${ex.title} ${ex.category} ${ex.section} ${ex.description} ${(ex.tags ?? []).join(" ")}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    if (matched.length === 0) {
      const empty = document.createElement("p");
      empty.className = "panel-muted";
      empty.textContent = "No examples match this filter.";
      list.append(empty);
      return;
    }
    const grid = document.createElement("div");
    grid.className = "card-grid";
    const frag = document.createDocumentFragment();
    for (const ex of matched) {
      const card = document.createElement("div");
      const isActive = this.exPreviewId === ex.id;
      card.className = isActive ? "card-btn ex-card is-previewing" : "card-btn ex-card";
      card.dataset.exId = ex.id;

      const head = document.createElement("div");
      head.className = "card-head";
      const title = document.createElement("strong");
      title.textContent = ex.title;
      const cat = document.createElement("span");
      cat.className = "tag";
      cat.textContent = ex.bpm ? `${ex.category} · ${ex.bpm}bpm` : ex.category;
      head.append(title, cat);

      const desc = document.createElement("div");
      desc.className = "card-desc";
      desc.textContent = ex.description;

      const bodyHit = document.createElement("button");
      bodyHit.type = "button";
      bodyHit.className = "ex-hit";
      bodyHit.title =
        "Preview over playing score (does not replace your code) · Space previews, Enter inserts";
      bodyHit.dataset.focus = ex.id;
      if (ex === matched[0]) bodyHit.dataset.keys = "";
      bodyHit.append(head, desc);
      bodyHit.addEventListener("click", () => this.toggleExamplePreview(ex));
      bodyHit.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.ctrlKey || e.altKey || e.metaKey) return;
        e.preventDefault();
        this.insertExample(ex);
        if (!e.shiftKey) this.host.onFocusEditor();
      });

      const shaped =
        ex.kind === "music"
          ? this.exAsStack
            ? stackedExample(ex.code)
            : lanedExample(ex.code)
          : ex.code;
      const lineCount = shaped.split("\n").length;
      const expanded = this.exExpandedId === ex.id;

      const pre = document.createElement("pre");
      pre.className = expanded || lineCount <= 3 ? "ex-code" : "ex-code is-compact";
      this.renderColoredExampleCode(pre, shaped);

      const acts = document.createElement("div");
      acts.className = "ex-acts";

      const pvBtn = document.createElement("button");
      pvBtn.type = "button";
      pvBtn.className = "ex-act is-play";
      pvBtn.dataset.exPreview = ex.id;
      pvBtn.setAttribute("aria-pressed", String(isActive));
      pvBtn.textContent = isActive ? (this.exLastProg?.btnText ?? "◌ loading…") : "▶ preview";
      pvBtn.title = "Layer example on top of playing music (toggle)";
      pvBtn.addEventListener("click", () => this.toggleExamplePreview(ex));

      const insBtn = document.createElement("button");
      insBtn.type = "button";
      insBtn.className = "ex-act is-insert";
      insBtn.dataset.exInsert = ex.id;
      insBtn.textContent = "+ insert";
      insBtn.title = "Insert into current score without replacing your code";
      insBtn.addEventListener("click", () => this.insertExample(ex));

      acts.append(pvBtn, insBtn);

      if (lineCount > 3) {
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "ex-act";
        moreBtn.textContent = expanded ? "less" : "more";
        moreBtn.addEventListener("click", () => {
          this.exExpandedId = expanded ? null : ex.id;
          this.renderExamplesList();
        });
        acts.append(moreBtn);
      }

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "ex-act";
      copyBtn.textContent = "copy";
      copyBtn.addEventListener("click", () => {
        void navigator.clipboard?.writeText(shaped).then(
          () => this.host.onToast(`Copied "${ex.title}"`),
          () => this.host.onToast("Copy failed"),
        );
      });
      acts.append(copyBtn);
      // The arrows go from card to card, and Tab goes through the buttons of one.
      for (const btn of acts.querySelectorAll("button")) btn.dataset.tabOnly = "";

      card.append(bodyHit, pre, acts);
      if (isActive) {
        const cv = document.createElement("canvas");
        cv.className = "ex-prog-cv is-card-prog";
        cv.setAttribute("aria-hidden", "true");
        card.append(cv);
      }

      frag.append(card);
    }
    grid.append(frag);
    list.append(grid);
    if (this.exPreviewId !== null) {
      this.syncExampleProgress(this.host.getTelemetry());
    }
  }

  private async renderExamples(): Promise<void> {
    const body = this.hostForBottom("examples");
    if (this.examples === null) {
      const loading = document.createElement("p");
      loading.className = "panel-muted";
      loading.textContent = "Loading examples...";
      body.replaceChildren(loading);
      try {
        this.examplesPromise ??= fetch("examples.json")
          .then(async (res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const raw = (await res.json()) as unknown;
            if (!Array.isArray(raw)) throw new Error("invalid examples");
            return (raw as Partial<ExampleEntry>[]).map((e, idx) => ({
              id: e.id ?? `ex-${idx}`,
              title: e.title ?? "Example",
              kind: e.kind === "hydra" ? ("hydra" as const) : ("music" as const),
              section: e.section ?? "featured",
              category: e.category ?? "General",
              description: e.description ?? "",
              change: e.change,
              bpm: e.bpm,
              tags: e.tags,
              code: e.code ?? "",
            }));
          })
          .catch((err) => {
            this.examplesPromise = null;
            throw err;
          });
        this.examples = await this.examplesPromise;
      } catch {
        loading.textContent = "Failed to load examples.";
        return;
      }
      if (!this.isPanelActive("examples") || this.hostForBottom("examples") !== body) return;
    }
    keepFocus(body, () => this.drawExamples(body, this.examples ?? []));
  }

  private drawExamples(body: HTMLElement, examples: readonly ExampleEntry[]): void {
    body.replaceChildren();
    const wrap = document.createElement("div");
    wrap.className = "ex-panel";

    const bar = document.createElement("div");
    bar.className = "ex-toolbar";

    const search = document.createElement("input");
    search.type = "search";
    search.className = "panel-search ex-search";
    search.placeholder = `Search ${examples.length} examples (house, bass, chords, hydra)...`;
    search.value = this.exQuery;
    search.addEventListener("input", () => {
      this.exQuery = search.value;
      this.renderExamplesList();
    });

    const stackBtn = document.createElement("button");
    stackBtn.type = "button";
    stackBtn.className = "ex-mode-btn";
    stackBtn.dataset.exStackToggle = "1";
    const syncStackBtn = () => {
      stackBtn.textContent = this.exAsStack ? "$: stack" : "$: lanes";
      stackBtn.setAttribute("aria-pressed", String(this.exAsStack));
      stackBtn.title = this.exAsStack
        ? "Insert as one $: stack(...) block (click to switch to $: lanes)"
        : "Insert as separate $: voice lanes (click to switch to $: stack)";
    };
    syncStackBtn();
    stackBtn.addEventListener("click", () => {
      this.exAsStack = !this.exAsStack;
      syncStackBtn();
      this.host.onToast(
        this.exAsStack ? "Examples insert as $: stack(...)" : "Examples insert as $: lanes",
      );
      this.renderExamplesList();
    });

    bar.append(search, stackBtn);

    const sections = ["all", ...new Set(examples.map((e) => e.section))];
    const secRow = document.createElement("div");
    secRow.className = "ex-sections";
    for (const sec of sections) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = sec === this.exSection ? "chip is-active" : "chip";
      chip.dataset.exSection = sec;
      chip.textContent = sec;
      chip.addEventListener("click", () => {
        this.exSection = sec;
        for (const c of secRow.querySelectorAll<HTMLButtonElement>(".chip")) {
          c.classList.toggle("is-active", c.dataset.exSection === sec);
        }
        this.renderExamplesList();
      });
      secRow.append(chip);
    }

    const pvBar = document.createElement("div");
    pvBar.className = "ex-preview-bar";
    pvBar.hidden = true;
    this.exPreviewBarEl = pvBar;

    const list = document.createElement("div");
    list.className = "ex-list";
    this.exListEl = list;

    wrap.append(bar, secRow, pvBar, list);
    body.append(wrap);
    this.renderExamplesList();
    this.syncExamplePreviewUi();
  }

  private renderMidi(): void {
    keepFocus(this.hostForBottom("midi"), () => this.drawMidi());
  }

  private drawMidi(): void {
    const body = this.hostForBottom("midi");
    body.replaceChildren();
    const info = this.getMidiInfo();
    const bridge = this.midi;
    const row = document.createElement("div");
    row.className = "panel-row";

    if (info.state !== "ready") {
      if (info.state !== "unsupported") {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tui-act is-accent";
        btn.textContent = info.state === "denied" ? "[retry web midi]" : "[enable web midi]";
        btn.addEventListener("click", () => void this.midi.enable());
        row.append(btn);
        body.append(row);
      }
      const why = document.createElement("p");
      why.className = "panel-muted";
      why.textContent = bridge.blocked();
      body.append(why);
      return;
    }

    const sel = document.createElement("select");
    sel.title = "Where .midi() plays: its port 0";
    const { outputs } = info;
    if (outputs.length === 0) {
      const opt = document.createElement("option");
      opt.textContent = "no midi outputs";
      sel.append(opt);
    } else {
      for (const out of outputs) {
        const opt = document.createElement("option");
        opt.value = out.id;
        opt.textContent = bridge.isOutputEnabled(out.name) ? out.name : `${out.name} (off)`;
        if (out.id === info.selectedOut) opt.selected = true;
        sel.append(opt);
      }
      sel.addEventListener("change", () => this.midi.setSelectedOutput(sel.value));
    }

    const chipOf = (label: string, field: HTMLElement) => {
      const chip = document.createElement("label");
      chip.className = "slider-chip";
      const name = document.createElement("span");
      name.textContent = label;
      chip.append(name, field);
      return chip;
    };

    const panicBtn = document.createElement("button");
    panicBtn.type = "button";
    panicBtn.className = "tui-act";
    panicBtn.textContent = "[all notes off]";
    panicBtn.addEventListener("click", () => this.midiPanic(true));

    const dockBtn = document.createElement("button");
    dockBtn.type = "button";
    dockBtn.className = "tui-act";
    dockBtn.textContent = "[devices dock]";
    dockBtn.addEventListener("click", () => this.deviceDock.open("midi"));

    row.append(
      chipOf("default out", selectField(sel)),
      chipOf(
        "clock in",
        clockField(bridge, "in", "MIDI clock in", (v) => this.updateIoPrefs({ midiClockIn: v })),
      ),
      chipOf(
        "clock out",
        clockField(bridge, "out", "MIDI clock out", (v) => this.updateIoPrefs({ midiClockOut: v })),
      ),
      panicBtn,
      dockBtn,
    );
    body.append(row);

    const inSet = new Set(info.inputs.map((i) => i.name));
    const outSet = new Set(info.outputs.map((o) => o.name));
    const names = [...new Set([...inSet, ...outSet])].sort((a, b) => a.localeCompare(b));
    if (names.length === 0) {
      const p = document.createElement("p");
      p.className = "panel-muted";
      p.textContent =
        "No MIDI controllers or ports detected. Connect one to use midin(), midikeys() or .midi().";
      body.append(p);
      return;
    }
    const tbl = document.createElement("div");
    tbl.className = "dd-midi-tbl";
    for (const name of names) {
      const r = document.createElement("div");
      r.className = "dd-midi-row";
      const nm = document.createElement("span");
      nm.className = "dd-item-name";
      nm.textContent = name;
      const mkBtn = (dir: "in" | "out", has: boolean) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "dd-port-chk";
        if (!has) {
          b.disabled = true;
          b.textContent = `${dir} -`;
          return b;
        }
        const on =
          dir === "in"
            ? (bridge?.isInputEnabled(name) ?? true)
            : (bridge?.isOutputEnabled(name) ?? true);
        b.setAttribute("aria-pressed", String(on));
        b.textContent = `${dir} ${on ? "✓" : "○"}`;
        b.addEventListener("click", () => {
          if (bridge === null) return;
          if (dir === "in") bridge.toggleInput(name);
          else bridge.toggleOutput(name);
          const dis = bridge.getDisabledPorts();
          this.updateIoPrefs({ midiInDisabled: dis.inDisabled, midiOutDisabled: dis.outDisabled });
          this.onMidiUpdated();
        });
        return b;
      };
      r.append(nm, mkBtn("in", inSet.has(name)), mkBtn("out", outSet.has(name)));
      tbl.append(r);
    }
    body.append(tbl);
  }

  private renderProblems(): void {
    keepFocus(this.hostForBottom("problems"), () => this.drawProblems());
  }

  private drawProblems(): void {
    const body = this.hostForBottom("problems");
    let sig = String(this.diagnostics.length);
    for (let i = 0; i < this.diagnostics.length; i += 1) {
      const d = this.diagnostics[i];
      sig += `|${d.severity}:${d.line}:${d.column}:${d.from}:${d.to}:${d.source}:${d.message}`;
    }
    if (sig === this.lastProblemsSig && body.childElementCount > 0) return;
    this.lastProblemsSig = sig;
    body.replaceChildren();
    if (this.diagnostics.length === 0) {
      const ok = document.createElement("p");
      ok.className = "panel-muted";
      ok.textContent = "no problems found in the active score";
      body.append(ok);
      return;
    }
    const list = document.createElement("div");
    list.className = "prob-list";
    const frag = document.createDocumentFragment();
    for (const d of this.diagnostics) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = d.severity === "error" ? "prob-row is-err" : "prob-row is-warn";
      const icon = document.createElement("span");
      icon.className = "prob-icon";
      icon.textContent = d.severity === "error" ? "✕" : "⚠";
      const loc = document.createElement("span");
      loc.className = "prob-loc";
      const placed = d.line > 0;
      if (placed) loc.textContent = `${d.line}:${d.column}`;
      const msg = document.createElement("span");
      msg.className = "prob-msg";
      msg.textContent = d.message;
      const src = document.createElement("span");
      src.className = "prob-src";
      src.textContent = d.source;
      row.append(icon, loc, msg, src);
      row.addEventListener("click", () => {
        if (placed) this.host.onJumpOffset(d.from, d.to > d.from ? d.to : undefined);
        this.host.onFocusEditor();
      });
      frag.append(row);
    }
    list.append(frag);
    body.append(list);
  }

  private renderLog(): void {
    keepFocus(this.hostForBottom("log"), () => this.drawLog());
  }

  private drawLog(): void {
    const body = this.hostForBottom("log");
    body.replaceChildren();
    const row = document.createElement("div");
    row.className = "panel-row";
    const search = document.createElement("input");
    search.type = "search";
    search.className = "log-search";
    search.placeholder = "Filter log entries...";
    search.value = this.logQuery;

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "tui-act";
    clearBtn.textContent = "[clear]";
    clearBtn.addEventListener("click", () => {
      this.host.onClearLogs();
      this.renderLog();
    });
    row.append(search, clearBtn);

    const list = document.createElement("div");
    list.className = "console-logs";
    list.tabIndex = 0;
    list.dataset.keys = "";
    list.setAttribute("role", "log");
    list.setAttribute("aria-label", "Log");
    this.logListEl = list;

    const draw = () => {
      const q = this.logQueryLower;
      const frag = document.createDocumentFragment();
      for (const line of this.host.getLogs()) {
        if (q !== "" && !line.toLowerCase().includes(q)) continue;
        const div = document.createElement("div");
        div.className = "log-entry";
        div.textContent = line;
        frag.append(div);
      }
      list.replaceChildren(frag);
      list.scrollTop = list.scrollHeight;
    };

    search.addEventListener("input", () => {
      this.logQuery = search.value;
      this.logQueryLower = search.value.trim().toLowerCase();
      draw();
    });
    body.append(row, list);
    draw();
  }

  // ── Modal Sheets ───────────────────────────────────────────────────────────

  closeSheet(): void {
    this.webcam.attachPreview(null);
    this.settingsCamStatusEl = null;
    this.samplesTabRefresh = null;
    if (this.sheetKeyHandler !== null) {
      window.removeEventListener("keydown", this.sheetKeyHandler, true);
      this.sheetKeyHandler = null;
    }
    const prev = this.previousSheetFocus;
    this.previousSheetFocus = null;
    this.modalHost.hidden = true;
    this.modalHost.replaceChildren();
    focusBack(prev);
  }

  openSheet(sheet: SheetId, focusField?: "theme" | "samples"): void {
    if (this.modalHost.hidden) {
      this.previousSheetFocus = document.activeElement as HTMLElement | null;
    }
    this.webcam.attachPreview(null);
    this.settingsCamStatusEl = null;
    this.samplesTabRefresh = null;
    if (this.sheetKeyHandler !== null) {
      window.removeEventListener("keydown", this.sheetKeyHandler, true);
      this.sheetKeyHandler = null;
    }
    this.modalHost.replaceChildren();
    this.modalHost.hidden = false;

    const backdrop = document.createElement("div");
    backdrop.className = "sheet-backdrop";
    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) this.closeSheet();
    });

    const box = document.createElement("div");
    box.className =
      sheet === "settings"
        ? "sheet-box is-settings"
        : sheet === "help"
          ? "sheet-box is-wide"
          : "sheet-box";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-labelledby", "sheet-title");
    box.tabIndex = -1;

    const head = document.createElement("div");
    head.className = "sheet-head";
    const title = document.createElement("span");
    title.id = "sheet-title";
    title.className = "sheet-title";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tui-x";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Close dialog");
    closeBtn.addEventListener("click", () => this.closeSheet());
    head.append(title, closeBtn);

    this.sheetKeyHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.closeSheet();
        return;
      }
      if (e.key === "Tab") {
        const focusables = [
          ...box.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ].filter((el) => el.closest("[hidden]") === null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        } else if (!box.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", this.sheetKeyHandler, true);

    const body = document.createElement("div");
    body.className = "sheet-body";
    let tabsBar: HTMLElement | null = null;

    if (sheet === "help") {
      title.textContent = "keyboard reference";
      const bindings: [string, string][] = [
        ["Ctrl+Enter / Alt+Enter / Ctrl+S", "Play / evaluate active score"],
        ["Ctrl+Shift+Enter / Ctrl+Shift+S / Shift+F5", "Rewind Update (restart from cycle 0)"],
        ["Ctrl+Shift+U / Shift+F7", "Toggle Rewind on Play (⟲) for current scene"],
        ["Ctrl+. / Alt+. / Ctrl+G", "Stop playback immediately"],
        ["Ctrl+F / Ctrl+Shift+Y", "Find in score (with Vim keys, the same as /)"],
        ["Ctrl+/ / Ctrl+7", "Toggle line comment"],
        ["Alt+Space / Ctrl+I / Cmd+I", "Trigger autocomplete"],
        ["Alt+S / Alt+Shift+S", "Copy Share URL / Markdown link"],
        ["Ctrl+,", "Open Settings"],
        ["Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y", "Undo / Redo"],
        ["Alt+Up / Alt+Down (Shift: copy)", "Move / duplicate line or step slider"],
        ["Double / Triple click", "Select word / line (drag extends)"],
        ["Ctrl+D / Alt+D", "Look up function documentation under caret"],
        ["Alt+R", "Browser: open it, go to it, or close it"],
        ["Ctrl+Shift+K / Alt+K", "Knobs panel, the same way"],
        ["Alt+O", "Score Outline, the same way"],
        ["F4 / Alt+M", "Mixer Desk, the same way"],
        ["F9 / Alt+L", "Log, the same way"],
        ["Alt+E", "Problems, the same way"],
        ["Ctrl+P", "Audio, MIDI and camera devices, the same way"],
        ["Ctrl+B", "Set panel: the scores and the recorded sessions"],
        ["Ctrl+E / Ctrl+\\", "Split pane right"],
        ["F10", "Go to the next pane"],
        ["Shift+F10 / Shift+F4", "Go to the next panel, the rail, then the score"],
        ...(isMobileTools() ? [] : KEY_HELP),
        ["Shift+F1 / Shift+F2", "Toggle top visuals / Visuals tab"],
        ["Ctrl+J", "Toggle bottom dock"],
        ...(isMobileTools()
          ? []
          : ([["Ctrl+K / F11", "Toggle Zen Mode (Esc to exit)"]] as [string, string][])),
        ["Ctrl+Shift+Up / Down (Ctrl+F12/F11)", "Master volume +1 dB / -1 dB"],
        ["Alt+N / Alt+W / F3 / F2", "New / Close / Duplicate / Rename scene"],
        ["Ctrl+[ / Ctrl+] / F6 / F7 / Alt+1-9", "Previous / Next / Jump to scene"],
        ["Ctrl+O / Ctrl+Shift+O", "Import score / Import set"],
        ["Ctrl+Shift+P", "Record / stop live performance (session tape + stereo audio)"],
        ["Ctrl+Shift+R", "Record / stop live mix take (into recordings bank)"],
        ["Ctrl+H", "Record / stop mic sample (into recordings bank)"],
        ["Ctrl+Shift+X / Shift+F12", "Export WAV"],
        ["Alt+P", "Toggle Piano Mode (A..L notes · Z/X octave · C tone)"],
        ["Shift+F3 / F8", "Jump to first error"],
        ["Alt+/", "Open the menus. A letter goes to an entry"],
        ["F1", "Open this keyboard reference"],
      ];
      const tbl = document.createElement("div");
      tbl.className = "help-grid";
      body.tabIndex = 0;
      body.dataset.keys = "";
      for (const [k, desc] of bindings) {
        const kEl = document.createElement("code");
        kEl.className = "help-key";
        kEl.textContent = k;
        const dEl = document.createElement("span");
        dEl.className = "help-desc";
        dEl.textContent = desc;
        tbl.append(kEl, dEl);
      }
      body.append(tbl);
    } else if (sheet === "export") {
      title.textContent = "export wav (offline render)";
      body.append(exportForm(this.host, () => this.closeSheet()));
    } else if (sheet === "rename") {
      title.textContent = "rename scene";
      const form = document.createElement("div");
      form.className = "sheet-form";
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "sheet-input";
      inp.value = this.host.activeScene().name;
      const problem = document.createElement("p");
      problem.className = "sheet-msg";
      problem.setAttribute("role", "alert");
      problem.hidden = true;
      const save = () => {
        const next = inp.value.trim();
        const workstation = this.host.workstation();
        problem.textContent = workstation?.renameRefusal(next) ?? "";
        problem.hidden = problem.textContent === "";
        if (!problem.hidden) {
          inp.select();
          return;
        }
        if (workstation?.onTape()) {
          this.replayer.rename(next);
          this.perfRecorder.store();
        }
        this.host.onRenameScene(next);
        this.closeSheet();
      };
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          save();
        } else if (e.key === "Escape") {
          e.preventDefault();
          this.closeSheet();
        }
      });
      const okBtn = document.createElement("button");
      okBtn.type = "button";
      okBtn.className = "tui-act is-accent";
      okBtn.textContent = "[save name]";
      okBtn.addEventListener("click", save);
      form.append(inp, problem, okBtn);
      body.append(form);
      setTimeout(() => {
        inp.focus();
        inp.select();
      }, 0);
    } else if (sheet === "clear") {
      const curText = this.host.getText();
      if (curText.length === 0) {
        this.closeSheet();
        this.host.onToast("Score is already empty");
        return;
      }
      const sceneName = this.host.activeScene().name;
      title.textContent = "clear score";
      const form = document.createElement("div");
      form.className = "sheet-form";
      const msg = document.createElement("p");
      msg.className = "sheet-msg";
      msg.textContent = `Clear all code in "${sceneName}"? You can still undo after clearing.`;
      const actions = document.createElement("div");
      actions.className = "sheet-actions";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "tui-act";
      cancelBtn.dataset.cancelClear = "1";
      cancelBtn.textContent = "[cancel]";
      cancelBtn.addEventListener("click", () => this.closeSheet());
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "tui-act is-danger";
      clearBtn.dataset.confirmClear = "1";
      clearBtn.textContent = "[clear all]";
      clearBtn.addEventListener("click", () => {
        const textNow = this.host.getText();
        if (textNow.length > 0) this.host.onReplaceSlice(0, textNow.length, "");
        this.closeSheet();
        this.host.onToast(`Cleared "${sceneName}"`);
      });
      actions.append(cancelBtn, clearBtn);
      form.append(msg, actions);
      body.append(form);
      setTimeout(() => cancelBtn.focus(), 0);
    } else if (sheet === "settings") {
      title.textContent = "settings";
      if (focusField === "theme") this.settingsTab = "appearance";
      else if (focusField === "samples") this.settingsTab = "samples";
      const grid = document.createElement("div");
      grid.className = "settings-grid";

      const tabList = document.createElement("div");
      tabList.className = "settings-tabs";
      tabList.setAttribute("role", "tablist");
      tabList.setAttribute("aria-label", "Settings categories");
      tabsBar = tabList;

      const tabDefs: { id: string; label: string; btn: HTMLButtonElement; panel: HTMLElement }[] =
        [];
      let curPanel: HTMLElement = grid;

      const selectTab = (id: string, focusBtn = false): void => {
        this.settingsTab = id;
        for (let i = 0; i < tabDefs.length; i += 1) {
          const td = tabDefs[i];
          const active = td.id === id;
          td.btn.setAttribute("aria-selected", String(active));
          td.btn.tabIndex = active ? 0 : -1;
          td.panel.hidden = !active;
          if (active && focusBtn) td.btn.focus();
        }
        body.scrollTop = 0;
      };

      const startTab = (id: string, label: string): void => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.id = `settings-tab-${id}`;
        btn.className = "settings-tab";
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-controls", `settings-panel-${id}`);
        btn.dataset.settingsTab = id;
        btn.textContent = label;
        const panel = document.createElement("div");
        panel.id = `settings-panel-${id}`;
        panel.className = "settings-panel";
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", btn.id);
        btn.addEventListener("click", () => selectTab(id));
        btn.addEventListener("keydown", (e) => {
          const idx = tabDefs.findIndex((t) => t.id === id);
          if (idx < 0) return;
          if (e.key === "ArrowRight") {
            e.preventDefault();
            selectTab(tabDefs[(idx + 1) % tabDefs.length].id, true);
          } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            selectTab(tabDefs[(idx - 1 + tabDefs.length) % tabDefs.length].id, true);
          } else if (e.key === "Home") {
            e.preventDefault();
            selectTab(tabDefs[0].id, true);
          } else if (e.key === "End") {
            e.preventDefault();
            selectTab(tabDefs[tabDefs.length - 1].id, true);
          }
        });
        tabDefs.push({ id, label, btn, panel });
        tabList.append(btn);
        grid.append(panel);
        curPanel = panel;
      };

      const addRow = (label: string, hint: string, control: HTMLElement): HTMLElement => {
        const row = document.createElement("div");
        row.className =
          control.tagName === "SELECT" || control.classList.contains("tui-select")
            ? "settings-row is-select-row"
            : "settings-row";
        const info = document.createElement("div");
        info.className = "settings-info";
        const lbl = document.createElement("div");
        lbl.className = "settings-lbl";
        lbl.textContent = label;
        info.append(lbl);
        if (hint) {
          const h = document.createElement("div");
          h.className = "settings-hint";
          h.textContent = hint;
          info.append(h);
        }
        row.append(info, control);
        curPanel.append(row);
        return row;
      };

      const addTitle = (text: string): void => {
        const title = document.createElement("div");
        title.className = "settings-sec";
        title.textContent = text;
        curPanel.append(title);
      };

      const makeToggle = (
        getVal: () => boolean,
        onSet: (v: boolean) => void,
      ): HTMLButtonElement => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "settings-toggle";
        const sync = () => {
          const v = getVal();
          b.setAttribute("aria-pressed", String(v));
          b.textContent = v ? "on" : "off";
        };
        sync();
        b.addEventListener("click", () => {
          onSet(!getVal());
          sync();
        });
        return b;
      };

      const makeSeg = <T extends string | number>(
        options: readonly [T, string][],
        getVal: () => T,
        onSet: (v: T) => void,
      ): HTMLDivElement => {
        const grp = document.createElement("div");
        grp.className = "knob-seg";
        const btns: HTMLButtonElement[] = [];
        for (const [val, lbl] of options) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "knob-seg-btn";
          b.textContent = lbl;
          b.setAttribute("aria-pressed", String(getVal() === val));
          b.addEventListener("click", () => {
            onSet(val);
            for (let i = 0; i < btns.length; i += 1) {
              btns[i].setAttribute("aria-pressed", String(options[i][0] === val));
            }
          });
          btns.push(b);
          grp.append(b);
        }
        return grp;
      };

      const makePercent = (key: "vizOpacity" | "editorOpacity", label: string): HTMLElement => {
        const wrap = document.createElement("div");
        wrap.className = "settings-range";
        const range = document.createElement("input");
        range.type = "range";
        range.className = "knob-range";
        range.max = "100";
        range.step = "5";
        range.value = String(this.host.getPrefs()[key]);
        range.setAttribute("aria-label", label);
        const shown = document.createElement("output");
        const sync = () => {
          shown.value = `${range.value}%`;
          range.setAttribute("aria-valuetext", shown.value);
        };
        sync();
        range.addEventListener("input", () => {
          this.host.onUpdatePrefs({ [key]: Number(range.value) });
          sync();
        });
        wrap.append(range, shown);
        return wrap;
      };

      startTab("appearance", "Appearance");
      const themeSel = document.createElement("select");
      for (const [id, lbl] of [
        ["dark", "Rustel Dark"],
        ["catppuccin-mocha", "Catppuccin Mocha"],
        ["dracula", "Dracula"],
        ["tokyo", "Tokyo Night"],
        ["nord", "Nord"],
        ["gruvbox", "Gruvbox"],
        ["ayu-mirage", "Ayu Mirage"],
        ["one-dark", "One Dark"],
        ["synthwave", "Synthwave"],
        ["strudel", "Strudel"],
        ["ember", "Ember"],
        ["lavender", "Lavender"],
        ["solarized", "Solarized Dark"],
        ["matrix", "Matrix"],
        ["light", "Light"],
        ["catppuccin-latte", "Catppuccin Latte"],
        ["solarized-light", "Solarized Light"],
      ] as const) {
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = lbl;
        themeSel.append(opt);
      }
      const curTheme = this.host.getPrefs().theme;
      themeSel.value = curTheme === "system" ? "dark" : curTheme;
      themeSel.addEventListener("change", () => {
        this.host.onUpdatePrefs({ theme: themeSel.value as ThemeId });
      });
      const themeRow = addRow(
        "Theme",
        "Applied to editor, panels, mixer, and visualizers",
        selectField(themeSel),
      );
      if (focusField === "theme") {
        themeRow.classList.add("is-highlight");
        setTimeout(() => {
          themeRow.scrollIntoView({ block: "nearest" });
          themeSel.focus();
        }, 0);
      }
      addRow(
        "Line numbers",
        "Show gutter line numbers",
        makeToggle(
          () => this.host.getPrefs().lineNumbers,
          (v) => this.host.onUpdatePrefs({ lineNumbers: v }),
        ),
      );
      addRow(
        "Minimap",
        "Code overview strip on right edge of editor",
        makeToggle(
          () => this.host.getPrefs().minimap,
          (v) => this.host.onUpdatePrefs({ minimap: v }),
        ),
      );
      addRow(
        "Master scope in footer",
        "Live mini oscilloscope next to master meter",
        makeToggle(
          () => this.host.getPrefs().showScope,
          (v) => this.host.onUpdatePrefs({ showScope: v }),
        ),
      );
      addRow(
        "Performance metrics",
        "Show DSP load, Wasm RAM, FPS, sample rate, and lookahead buffer (buf) with tooltips",
        makeToggle(
          () => this.host.getPrefs().showMetrics,
          (v) => this.host.onUpdatePrefs({ showMetrics: v }),
        ),
      );

      startTab("editor", "Editor");
      addRow(
        "Word wrap",
        "Wrap long score lines to fit the editor width",
        makeToggle(
          () => this.host.getPrefs().wordWrap,
          (v) => this.host.onUpdatePrefs({ wordWrap: v }),
        ),
      );
      addRow(
        "Lane solo / mute bar",
        "Show 1-tap [M] / [S] buttons above editor for each score lane (on by default on mobile)",
        makeToggle(
          () => this.host.getPrefs().laneControls,
          (v) => this.host.onUpdatePrefs({ laneControls: v }),
        ),
      );
      addRow(
        "Trim silence on recordings",
        "Automatically trim leading and trailing silence from recorded takes and samples",
        makeToggle(
          () => this.ioPrefs.trimRecordings,
          (v) => this.updateIoPrefs({ trimRecordings: v }),
        ),
      );
      addRow(
        "Auto-suggest (Autocomplete)",
        "Only suggests at end of tokens (Tab accepts) · Manual trigger: Ctrl+Space, Alt+Space, or Ctrl+I",
        makeToggle(
          () => this.host.getPrefs().intellisense,
          (v) => this.host.onUpdatePrefs({ intellisense: v }),
        ),
      );
      if (!isMobileTools()) {
        addRow(
          "Vim mode",
          "Modal normal/insert/visual keybindings",
          makeToggle(
            () => this.host.getPrefs().vim,
            (v) => this.host.onUpdatePrefs({ vim: v }),
          ),
        );
        addRow(
          "Vim list keys",
          "With Vim mode on, j k h l and Ctrl+D/U move through lists and panels",
          makeToggle(
            () => this.host.getPrefs().vimLists,
            (v) => this.host.onUpdatePrefs({ vimLists: v }),
          ),
        );
        addRow(
          "Vim system clipboard",
          "Yanks go to the system clipboard, and p puts what is on it",
          makeToggle(
            () => this.host.getPrefs().vimClipboard,
            (v) => this.host.onUpdatePrefs({ vimClipboard: v }),
          ),
        );
        curPanel.append(this.vimrcRow());
      }
      addRow(
        "Auto-save scenes",
        "Automatically save edits to browser storage after a short pause",
        makeToggle(
          () => this.host.getPrefs().autoSave,
          (v) => this.host.onUpdatePrefs({ autoSave: v }),
        ),
      );
      addRow(
        "Sync with score metadata",
        "An update names the scene after its @title and reads the score in its @lang",
        makeToggle(
          () => this.host.getPrefs().syncNameFromTitle,
          (v) => this.host.onUpdatePrefs({ syncNameFromTitle: v }),
        ),
      );
      addRow(
        "Auto-evaluate while typing",
        "Re-evaluate live score once typing pauses (like Rustel Studio)",
        makeToggle(
          () => this.host.getPrefs().autoEvaluate,
          (v) => this.host.onUpdatePrefs({ autoEvaluate: v }),
        ),
      );
      addRow(
        "Typing pause",
        "Delay before auto-evaluate runs after you stop typing",
        makeSeg<250 | 500 | 1000 | 2000>(
          [
            [250, "250ms"],
            [500, "500ms"],
            [1000, "1s"],
            [2000, "2s"],
          ],
          () => this.host.getPrefs().typingPauseMs,
          (v) => this.host.onUpdatePrefs({ typingPauseMs: v }),
        ),
      );
      addRow(
        "Launch",
        "An update waits for the next beat or cycle",
        makeSeg(
          LAUNCH_UNITS,
          () => this.host.getPrefs().launch,
          (v) => this.host.onUpdatePrefs({ launch: v }),
        ),
      );
      addRow(
        "Load mode",
        "wait plays a score once the sounds of its first two cycles are here, async leaves out late notes",
        makeSeg<UserPrefs["loadMode"]>(
          [
            ["wait", "wait"],
            ["async", "async"],
          ],
          () => this.host.getPrefs().loadMode,
          (v) => this.host.onUpdatePrefs({ loadMode: v }),
        ),
      );
      for (const [scope, label, hint] of [
        [0, "Global prebake", "Setup that runs before the scores of every set"],
        [1, "Local prebake", "Setup that runs before the scores of this set"],
      ] as const) {
        const open = document.createElement("button");
        open.type = "button";
        open.className = "tui-act";
        open.textContent = this.host.workstation()?.prebakes.stateOf(scope) ?? "";
        open.addEventListener("click", () => {
          this.closeSheet();
          this.host.workstation()?.openPrebake(scope);
        });
        addRow(label, hint, open);
      }
      const format = () => ({ ...FORMAT_DEFAULTS, ...this.host.getPrefs().format });
      const setFormat = (patch: UserPrefs["format"]) =>
        this.host.onUpdatePrefs({ format: { ...this.host.getPrefs().format, ...patch } });
      addTitle("Score formatting");
      addRow(
        "Indent",
        "What Edit > Format puts in front of a line for each level",
        makeSeg<FormatOptions["indent"]>(
          [
            [2, "2 spaces"],
            [4, "4 spaces"],
            ["tabs", "tabs"],
          ],
          () => format().indent,
          (indent) => setFormat({ indent }),
        ),
      );
      addRow(
        "Line width",
        "The columns that fit on a line before chains and calls wrap",
        makeSeg<FormatOptions["width"]>(
          [
            [60, "60"],
            [80, "80"],
            [100, "100"],
            [120, "120"],
          ],
          () => format().width,
          (width) => setFormat({ width }),
        ),
      );
      addRow(
        "Method chains",
        "auto wraps long chains, multiline puts each call on a line, compact fills the lines",
        makeSeg<FormatOptions["chains"]>(
          [
            ["auto", "auto"],
            ["multiline", "multiline"],
            ["compact", "compact"],
          ],
          () => format().chains,
          (chains) => setFormat({ chains }),
        ),
      );
      addRow(
        "Lane spacing",
        "The blank lines that a format leaves between lanes",
        makeSeg<FormatOptions["lanes"]>(
          [
            ["one", "one"],
            ["none", "none"],
            ["keep", "keep"],
          ],
          () => format().lanes,
          (lanes) => setFormat({ lanes }),
        ),
      );
      addRow(
        "Format on save",
        "Play, an update, Ctrl+S and :w format the score first. A score with an error stays as it is",
        makeToggle(
          () => format().onSave,
          (onSave) => setFormat({ onSave }),
        ),
      );

      startTab("visuals", "Visuals");
      addRow(
        "Sounding highlights",
        "Highlight active mini-notation tokens in the editor while playing",
        makeToggle(
          () => this.host.getPrefs().highlights,
          (v) => this.host.onUpdatePrefs({ highlights: v }),
        ),
      );
      addRow(
        "Highlight fade",
        "How long sounding marks linger after each event",
        makeSeg<90 | 300 | 700 | 1500>(
          [
            [90, "crisp"],
            [300, "300ms"],
            [700, "700ms"],
            [1500, "1.5s"],
          ],
          () => this.host.getPrefs().highlightFadeMs,
          (v) => this.host.onUpdatePrefs({ highlightFadeMs: v }),
        ),
      );
      addRow(
        "Eval animation",
        "Visual feedback when a score evaluates (Flash matches Strudel)",
        makeSeg<EvalAnim>(
          [
            ["flash", "flash"],
            ["sweep", "sweep"],
            ["pulse", "pulse"],
            ["bar", "bar"],
            ["off", "off"],
          ],
          () => this.host.getPrefs().evalAnim,
          (v) => this.host.onUpdatePrefs({ evalAnim: v }),
        ),
      );
      addRow(
        "Spectrum look",
        "Spectrogram scrolls time-frequency waterfall; Bars shows live FFT",
        makeSeg<SpectrumStyle>(
          [
            ["spectrogram", "spectrogram"],
            ["bars", "bars"],
          ],
          () => this.host.getPrefs().spectrumStyle,
          (v) => this.host.onUpdatePrefs({ spectrumStyle: v }),
        ),
      );
      addRow(
        "Scope window",
        "1024 (~21ms) matches Strudel; 512 zooms closer, 2048 shows more cycles",
        makeSeg<512 | 1024 | 2048>(
          [
            [512, "512"],
            [1024, "1024"],
            [2048, "2048"],
          ],
          () => this.host.getPrefs().scopeSamples,
          (v) => this.host.onUpdatePrefs({ scopeSamples: v }),
        ),
      );
      addRow(
        "Backdrop visuals",
        "Render stage visualizer behind the code editor",
        makeToggle(
          () => this.host.getPrefs().vizBackdrop,
          (v) => this.host.onUpdatePrefs({ vizBackdrop: v }),
        ),
      );
      addRow(
        "Visuals opacity",
        "How strongly Hydra and other pictures behind the code appear. 0% hides them",
        makePercent("vizOpacity", "Visuals opacity"),
      );
      addRow(
        "Editor opacity",
        "How solid the code area is over them. 100% hides them. Panels are always solid here",
        makePercent("editorOpacity", "Editor opacity"),
      );
      addRow(
        "Visuals in the score",
        "Show _pianoroll(), _scope() and the like below their code",
        makeToggle(
          () => this.host.getPrefs().inlineViz,
          (v) => this.host.onUpdatePrefs({ inlineViz: v }),
        ),
      );

      const camDeviceSel = document.createElement("select");
      camDeviceSel.setAttribute("aria-label", "Hydra webcam device");
      const defCamOpt = document.createElement("option");
      defCamOpt.value = "";
      defCamOpt.textContent = "Default Camera";
      camDeviceSel.append(defCamOpt);
      camDeviceSel.value = this.ioPrefs.webcamDeviceId;
      camDeviceSel.addEventListener("change", () => {
        this.updateIoPrefs({ webcamDeviceId: camDeviceSel.value });
      });

      const camPreviewHost = document.createElement("div");
      camPreviewHost.className = "webcam-preview-wrap";
      let camPreviewOn = false;
      const camPreviewBtn = document.createElement("button");
      camPreviewBtn.type = "button";
      camPreviewBtn.className = "settings-toggle";
      camPreviewBtn.textContent = "preview";
      camPreviewBtn.setAttribute("aria-pressed", "false");
      camPreviewBtn.addEventListener("click", () => {
        camPreviewOn = !camPreviewOn;
        camPreviewBtn.setAttribute("aria-pressed", String(camPreviewOn));
        camPreviewBtn.textContent = camPreviewOn ? "hide" : "preview";
        if (camPreviewOn && !this.ioPrefs.hydraWebcam) {
          this.updateIoPrefs({ hydraWebcam: true });
        }
        this.webcam.attachPreview(camPreviewOn ? camPreviewHost : null);
      });

      const camStatusRow = document.createElement("div");
      camStatusRow.className = "dd-inline-row";
      const camInfo = this.webcam.getInfo();
      const camStatusBadge = document.createElement("span");
      camStatusBadge.className = `dd-cam-status is-${camInfo.status}`;
      camStatusBadge.textContent =
        camInfo.status === "ready"
          ? `● live · ${camInfo.deviceLabel}`
          : camInfo.status === "opening"
            ? "opening camera..."
            : camInfo.status === "error"
              ? `error · ${camInfo.error}`
              : "off";
      this.settingsCamStatusEl = camStatusBadge;
      camStatusRow.append(camStatusBadge, camPreviewBtn);

      addRow(
        "Hydra Webcam (s0.initCam)",
        "Enable live camera feed for Hydra visuals; red CAM indicator stays visible while live",
        makeToggle(
          () => this.ioPrefs.hydraWebcam,
          (v) => this.updateIoPrefs({ hydraWebcam: v }),
        ),
      );
      addRow("Camera device", "Select camera for Hydra s0.initCam()", selectField(camDeviceSel));
      addRow("Camera status", "Check live camera state or preview feed locally", camStatusRow);
      curPanel.append(camPreviewHost);

      startTab("audio", "Audio");

      const audioOutSel = document.createElement("select");
      audioOutSel.setAttribute("aria-label", "Audio output device");
      const outDefOpt = document.createElement("option");
      outDefOpt.value = "";
      outDefOpt.textContent = "Default Output";
      const outSilOpt = document.createElement("option");
      outSilOpt.value = "__silent__";
      outSilOpt.textContent = "Silent (Muted)";
      audioOutSel.append(outDefOpt, outSilOpt);
      audioOutSel.value = this.ioPrefs.audioOutputId;
      audioOutSel.addEventListener("change", () => {
        this.updateIoPrefs({ audioOutputId: audioOutSel.value });
      });
      addRow(
        "Audio output",
        "Route engine audio to a specific output device or Silent",
        selectField(audioOutSel),
      );

      const audioInSel = document.createElement("select");
      audioInSel.setAttribute("aria-label", "Audio input device");
      const inDefOpt = document.createElement("option");
      inDefOpt.value = "";
      inDefOpt.textContent = "Default Microphone";
      const inNoneOpt = document.createElement("option");
      inNoneOpt.value = "__none__";
      inNoneOpt.textContent = "None (Disabled)";
      audioInSel.append(inDefOpt, inNoneOpt);
      audioInSel.value = this.ioPrefs.audioInputId;
      audioInSel.addEventListener("change", () => {
        this.updateIoPrefs({ audioInputId: audioInSel.value });
      });
      addRow(
        "Audio input (Mic / Sample)",
        "Microphone or line-in used by Record a Sample (Ctrl+H)",
        selectField(audioInSel),
      );
      addRow(
        "Raw audio input",
        "Disable browser echo cancellation, noise suppression, and auto gain when recording samples",
        makeToggle(
          () => this.ioPrefs.audioInputRaw,
          (v) => this.updateIoPrefs({ audioInputRaw: v }),
        ),
      );

      const midiInfo = this.getMidiInfo();
      const midiCtrl = document.createElement("div");
      midiCtrl.className = "dd-inline-row";
      if (midiInfo.state === "unsupported") {
        const unsup = document.createElement("span");
        unsup.className = "settings-hint";
        unsup.textContent = "unsupported";
        midiCtrl.append(unsup);
      } else if (midiInfo.state !== "ready") {
        const enBtn = document.createElement("button");
        enBtn.type = "button";
        enBtn.className = "settings-toggle";
        enBtn.textContent = midiInfo.state === "denied" ? "retry midi" : "enable midi";
        enBtn.addEventListener("click", () => void this.midi.enable());
        midiCtrl.append(enBtn);
      } else {
        const summary = document.createElement("span");
        summary.className = "settings-hint";
        summary.textContent = `${midiInfo.inputs.length} in · ${midiInfo.outputs.length} out`;
        const openDockBtn = document.createElement("button");
        openDockBtn.type = "button";
        openDockBtn.className = "settings-toggle";
        openDockBtn.textContent = "configure";
        openDockBtn.addEventListener("click", () => {
          this.closeSheet();
          this.deviceDock.open("midi");
        });
        midiCtrl.append(summary, openDockBtn);
      }
      addRow(
        "MIDI Input & Output",
        "Enable Web MIDI controllers, per-device In/Out routing, midin() and midikeys()",
        midiCtrl,
      );

      addRow(
        "MIDI Clock Sync In",
        "The tempo of an external MIDI clock leads the score",
        clockField(this.midi, "in", "MIDI clock in", (v) => this.updateIoPrefs({ midiClockIn: v })),
      );
      addRow(
        "MIDI Clock Sync Out",
        "Send 24 pulses per beat, Start and Stop to external hardware or a DAW",
        clockField(this.midi, "out", "MIDI clock out", (v) =>
          this.updateIoPrefs({ midiClockOut: v }),
        ),
      );
      addRow(
        "MIDI Output Offset",
        "Milliseconds for .midi() and the clock out. A negative number sends earlier",
        offsetField("MIDI output offset", this.ioPrefs.midiOffsetMs, 0, (ms = 0) =>
          this.updateIoPrefs({ midiOffsetMs: ms }),
        ),
      );

      void enumerateStudioDevices().then((devs) => {
        if (this.modalHost.hidden) return;
        for (let i = 0; i < devs.cameras.length; i += 1) {
          const d = devs.cameras[i];
          const opt = document.createElement("option");
          opt.value = d.deviceId;
          opt.textContent = d.label || `Camera ${i + 1}`;
          camDeviceSel.append(opt);
        }
        camDeviceSel.value = this.ioPrefs.webcamDeviceId;

        for (let i = 0; i < devs.outputs.length; i += 1) {
          const d = devs.outputs[i];
          if (d.deviceId === "default") continue;
          const opt = document.createElement("option");
          opt.value = d.deviceId;
          opt.textContent = d.label || `Audio Output ${i + 1}`;
          audioOutSel.insertBefore(opt, outSilOpt);
        }
        audioOutSel.value = this.ioPrefs.audioOutputId;

        for (let i = 0; i < devs.inputs.length; i += 1) {
          const d = devs.inputs[i];
          if (d.deviceId === "default") continue;
          const opt = document.createElement("option");
          opt.value = d.deviceId;
          opt.textContent = d.label || `Audio Input ${i + 1}`;
          audioInSel.insertBefore(opt, inNoneOpt);
        }
        audioInSel.value = this.ioPrefs.audioInputId;
      });

      addRow(
        "Master limiter",
        "Brickwall lookahead safety limiter on master output",
        makeToggle(
          () => this.host.getPrefs().limiterOn,
          (v) => this.host.onUpdatePrefs({ limiterOn: v }),
        ),
      );
      addRow(
        "Limiter auto makeup",
        "Bring ceiling back up to 0 dBFS after limiting (like Rustel Studio)",
        makeToggle(
          () => this.host.getPrefs().limiterMakeup,
          (v) => this.host.onUpdatePrefs({ limiterMakeup: v }),
        ),
      );
      addRow(
        "Limiter character",
        "Lookahead and release profile",
        makeSeg<LimiterCharacter>(
          [
            ["clean", "clean"],
            ["punch", "punch"],
            ["warm", "warm"],
            ["hard", "hard"],
          ],
          () => this.host.getPrefs().limiterChar,
          (v) => this.host.onUpdatePrefs({ limiterChar: v }),
        ),
      );

      startTab("samples", "Samples");
      this.buildSamplesSettingsTab(curPanel);

      startTab("reference", "Reference");
      addTitle("Listed in Docs and the suggestions");
      const hiddenKinds = () => this.host.getPrefs().hiddenKinds;
      for (const { tag, label, hint } of KINDS) {
        addRow(
          label,
          hint,
          makeToggle(
            () => !hiddenKinds().includes(tag),
            (on) => {
              const others = hiddenKinds().filter((kind) => kind !== tag);
              this.host.onUpdatePrefs({ hiddenKinds: on ? others : [...others, tag] });
              this.browser.refreshDocs();
            },
          ),
        );
      }

      const initialTab = tabDefs.some((t) => t.id === this.settingsTab)
        ? this.settingsTab
        : tabDefs[0].id;
      selectTab(initialTab);
      body.append(grid);
    } else if (sheet === "about") {
      title.textContent = "about rustel";
      const p1 = document.createElement("p");
      p1.className = "panel-muted";
      p1.textContent = "Live-coding pattern studio powered by rustel (Rust + WebAssembly).";
      const p2 = document.createElement("p");
      p2.className = "panel-muted";
      const build = document.documentElement.dataset.v || "dev";
      p2.textContent = `Build: ${build} · Press F1 for keyboard shortcuts.`;
      const acts = document.createElement("div");
      acts.className = "sheet-actions";
      const copyDiagBtn = document.createElement("button");
      copyDiagBtn.type = "button";
      copyDiagBtn.className = "tui-act";
      copyDiagBtn.textContent = "[copy diagnostics]";
      copyDiagBtn.addEventListener("click", () => {
        const t = this.host.getTelemetry();
        const eng = document.getElementById("engine") as HTMLIFrameElement | null;
        const dump = JSON.stringify(
          {
            build,
            ua: navigator.userAgent,
            coi: self.crossOriginIsolated,
            sw: navigator.serviceWorker?.controller?.scriptURL ?? null,
            engineClass: eng?.className ?? null,
            engineSrc: eng?.src ?? null,
            engineBox: eng
              ? (() => {
                  const r = eng.getBoundingClientRect();
                  const cs = getComputedStyle(eng);
                  return {
                    t: Math.round(r.top),
                    l: Math.round(r.left),
                    w: Math.round(r.width),
                    h: Math.round(r.height),
                    disp: cs.display,
                    op: cs.opacity,
                  };
                })()
              : null,
            showHeader: this.host.getPrefs().showHeader,
            vizMode: this.host.getPrefs().vizMode,
            telemetry: t
              ? {
                  audio: t.audio,
                  playing: t.playing,
                  sr: t.sampleRate,
                  frame: t.frame,
                  peak: Number(t.peak.toFixed(4)),
                  ahead: t.ahead,
                  late: t.late,
                  dspLoad: t.dspLoad,
                  dspPeakLoad: t.dspPeakLoad,
                  sampleBytes: t.sampleBytes,
                  reverbBytes: t.reverbBytes,
                  dspMemBytes: t.dspMemBytes,
                }
              : null,
            trace: this.diagTrace,
            logs: this.host.getLogs().slice(-25),
          },
          null,
          2,
        );
        void navigator.clipboard
          ?.writeText(dump)
          .then(() => this.host.onToast("Copied audio diagnostics"))
          .catch(() => this.host.onToast("Could not copy diagnostics"));
      });
      const refreshBtn = document.createElement("button");
      refreshBtn.type = "button";
      refreshBtn.className = "tui-act";
      refreshBtn.textContent = "[reset offline data & reload]";
      refreshBtn.addEventListener("click", () => void this.resetOffline());
      acts.append(copyDiagBtn, refreshBtn);
      copyDiagBtn.dataset.keys = "";
      body.append(p1, p2, acts);
    }

    if (tabsBar !== null) box.append(head, tabsBar, body);
    else box.append(head, body);
    backdrop.append(box);
    this.modalHost.append(backdrop);
    if (sheet !== "rename" && !(sheet === "settings" && focusField === "theme"))
      (
        box.querySelector<HTMLElement>('[role="tab"][aria-selected="true"],[data-keys]') ?? closeBtn
      ).focus();
  }

  /** Sets the most audio to keep, and asks the browser not to evict the offline files. */
  private async setAudioCacheLimit(bytes: number): Promise<void> {
    void navigator.storage?.persist().catch(() => {});
    await this.host.askFrame((id) => ({ type: "setAudioCacheLimit", id, bytes })).catch(() => {});
    this.samplesTabRefresh?.();
  }

  /** Deletes the offline files of the app and the engine, then loads each from the network. Scores and settings stay. */
  private async resetOffline(): Promise<void> {
    try {
      const probe = await fetch("sw.js", { cache: "no-store" });
      if (!probe.ok) throw new Error(String(probe.status));
    } catch {
      this.host.onToast("You are offline. A reset needs the network.");
      return;
    }
    await this.host.askFrame((id) => ({ type: "dropOffline", id })).catch(() => {});
    await dropOffline().catch(() => {});
    location.reload();
  }

  private buildSamplesSettingsTab(panel: HTMLElement): void {
    const bar = document.createElement("div");
    bar.className = "samples-bar";
    const statsEl = document.createElement("span");
    statsEl.className = "samples-stats";
    statsEl.textContent = "Loading sample sources...";

    const refreshAllBtn = document.createElement("button");
    refreshAllBtn.type = "button";
    refreshAllBtn.className = "tui-act";
    refreshAllBtn.textContent = "refresh all";

    let clearArmed = false;
    let clearTimer: ReturnType<typeof setTimeout> | undefined;
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "tui-act";
    clearBtn.textContent = "clear cache";
    const resetClear = () => {
      clearArmed = false;
      clearTimeout(clearTimer);
      clearBtn.textContent = "clear cache";
    };
    clearBtn.addEventListener("click", () => {
      if (!clearArmed) {
        clearArmed = true;
        clearBtn.textContent = "confirm clear";
        clearTimer = setTimeout(resetClear, 3000);
        return;
      }
      resetClear();
      this.clearSamples();
      void loadReport();
    });

    bar.append(statsEl, refreshAllBtn, clearBtn);

    const form = document.createElement("form");
    form.className = "samples-add-form";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "samples-add-input";
    input.placeholder = "github:user/repo, bubo:..., shabda:..., or https://.../strudel.json";
    input.setAttribute("aria-label", "Sample list URL or shorthand");
    const addBtn = document.createElement("button");
    addBtn.type = "submit";
    addBtn.className = "tui-act";
    addBtn.textContent = "+ add source";
    form.append(input, addBtn);

    const offline = document.createElement("div");
    offline.className = "settings-row";
    const offlineInfo = document.createElement("div");
    offlineInfo.className = "settings-info";
    const offlineLbl = document.createElement("label");
    offlineLbl.className = "settings-lbl";
    offlineLbl.htmlFor = "audio-cache-limit";
    offlineLbl.textContent = "Offline samples";
    const offlineHint = document.createElement("div");
    offlineHint.className = "settings-hint";
    offlineHint.textContent = "Space for played samples. The app itself always works offline";
    offlineInfo.append(offlineLbl, offlineHint);
    const limitSel = document.createElement("select");
    limitSel.id = "audio-cache-limit";
    for (const [name, bytes] of Object.entries(AUDIO_CACHE_LIMITS)) {
      limitSel.append(new Option(name, String(bytes)));
    }
    limitSel.addEventListener("change", () => void this.setAudioCacheLimit(Number(limitSel.value)));
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "tui-act";
    resetBtn.textContent = "reset offline data";
    resetBtn.title =
      "Deletes the offline app, engine and samples, then reloads. Scores and settings stay";
    resetBtn.addEventListener("click", () => void this.resetOffline());
    const offlineActs = document.createElement("div");
    offlineActs.className = "samples-actions";
    offlineActs.append(selectField(limitSel), resetBtn);
    offline.append(offlineInfo, offlineActs);

    const userSec = document.createElement("div");
    const localSec = document.createElement("div");
    const shippedSec = document.createElement("div");
    panel.append(bar, offline, form, userSec, localSec, shippedSec);

    const makeSecTitle = (text: string) => {
      const h = document.createElement("div");
      h.className = "settings-sec";
      h.textContent = text;
      return h;
    };

    const statusLine = (r: SampleSourceReport): string => {
      if (r.status === "off") return "off";
      if (r.status === "loading") return "loading...";
      if (r.status === "duplicate") return r.detail ?? "duplicate";
      if (r.status === "failed") return `failed: ${r.detail ?? "error"}`;
      const tag = r.status === "cached" ? "cached" : "ready";
      const suffix = r.detail ? ` · ${r.detail}` : "";
      return `${tag} · ${r.count} ${r.count === 1 ? "sound" : "sounds"}${suffix}`;
    };

    const commitSources = async (next: SampleSourceConfig[]) => {
      saveSampleSources(next);
      try {
        await this.host.askFrame((id) => ({ type: "setSampleSources", id, sources: next }));
      } catch {}
      await loadReport();
    };

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const spec = input.value.trim();
      if (!spec) return;
      const list = loadSampleSources();
      if (list.some((s) => s.spec === spec)) {
        this.host.onToast("Source is already in the list");
        return;
      }
      input.value = "";
      void commitSources([...list, { spec, enabled: true }]);
    });

    refreshAllBtn.addEventListener("click", () => {
      refreshAllBtn.disabled = true;
      refreshAllBtn.textContent = "refreshing...";
      void this.host
        .askFrame((id) => ({ type: "refreshSampleSources", id }), undefined, 45_000)
        .catch(() => {})
        .finally(() => {
          refreshAllBtn.disabled = false;
          refreshAllBtn.textContent = "refresh all";
          void loadReport();
        });
    });

    const fileButton = (label: string, folder: boolean): HTMLElement[] => {
      const input = document.createElement("input");
      input.type = "file";
      if (folder) input.setAttribute("webkitdirectory", "");
      else input.accept = "audio/*";
      input.multiple = true;
      input.hidden = true;
      input.addEventListener("change", () => {
        if (!input.files?.length) return;
        this.host.onUploadFiles(input.files);
        input.value = "";
      });
      const button = document.createElement("button");
      button.type = "button";
      button.className = "file-btn";
      button.textContent = label;
      button.addEventListener("click", () => input.click());
      return [button, input];
    };

    let seq = 0;
    const renderData = (sources: readonly SampleSourceReport[], stats: SampleCacheStats) => {
      limitSel.value = String(stats.audioLimit);
      statsEl.textContent = `cache: ${stats.manifests} lists (${formatBytes(stats.manifestBytes)}) · ${stats.audioFiles} audio (${formatBytes(stats.audioBytes)}) · ${formatBytes(stats.residentBytes)} ram`;

      const userRows = sources.filter((s) => !s.shipped);
      const shippedRows = sources.filter((s) => s.shipped);
      const saved = loadSampleSources();

      userSec.replaceChildren(makeSecTitle("imported sample lists"));
      if (userRows.length === 0) {
        const empty = document.createElement("p");
        empty.className = "panel-muted";
        empty.textContent = "No custom sample lists yet.";
        userSec.append(empty);
      } else {
        for (const r of userRows) {
          const row = document.createElement("div");
          row.className = "settings-row";
          const info = document.createElement("div");
          info.className = "settings-info";
          const lbl = document.createElement("div");
          lbl.className = "settings-lbl";
          lbl.textContent = r.label;
          lbl.title = r.url ?? r.spec;
          const hint = document.createElement("div");
          hint.className =
            r.status === "failed" ? "settings-hint samples-status-failed" : "settings-hint";
          hint.textContent = statusLine(r);
          info.append(lbl, hint);

          const acts = document.createElement("div");
          acts.className = "samples-actions";
          const toggle = document.createElement("button");
          toggle.type = "button";
          toggle.className = "settings-toggle";
          toggle.textContent = r.enabled ? "on" : "off";
          toggle.setAttribute("aria-pressed", String(r.enabled));
          toggle.addEventListener("click", () => {
            const next = saved.map((s) => (s.spec === r.spec ? { ...s, enabled: !r.enabled } : s));
            void commitSources(next);
          });
          const ref = document.createElement("button");
          ref.type = "button";
          ref.className = "tui-act";
          ref.textContent = "refresh";
          ref.disabled = !r.enabled || r.status === "duplicate";
          ref.addEventListener("click", () => {
            ref.disabled = true;
            void this.host
              .askFrame((id) => ({ type: "refreshSampleSources", id, spec: r.spec }))
              .catch(() => {})
              .finally(() => void loadReport());
          });
          const rem = document.createElement("button");
          rem.type = "button";
          rem.className = "tui-act";
          rem.textContent = "remove";
          rem.addEventListener("click", () => {
            const next = saved.filter((s) => s.spec !== r.spec);
            void commitSources(next);
          });
          acts.append(toggle, ref, rem);
          row.append(info, acts);
          userSec.append(row);
        }
      }

      localSec.replaceChildren(makeSecTitle("local audio banks"));
      const localBar = document.createElement("div");
      localBar.className = "samples-bar";
      localBar.append(...fileButton("+ audio", false), ...fileButton("+ folder", true));
      localSec.append(localBar);

      if (stats.localBanks.length === 0) {
        const empty = document.createElement("p");
        empty.className = "panel-muted";
        empty.textContent = "No local audio imported. Stored locally in your browser.";
        localSec.append(empty);
      } else {
        for (const bank of stats.localBanks) {
          const row = document.createElement("div");
          row.className = "settings-row";
          const info = document.createElement("div");
          info.className = "settings-info";
          const lbl = document.createElement("div");
          lbl.className = "settings-lbl";
          lbl.textContent = bank.name;
          const hint = document.createElement("div");
          hint.className = "settings-hint";
          hint.textContent = `${bank.count} ${bank.count === 1 ? "variant" : "variants"}`;
          info.append(lbl, hint);
          const rem = document.createElement("button");
          rem.type = "button";
          rem.className = "tui-act";
          rem.textContent = "remove";
          rem.addEventListener("click", () => {
            void this.removeLocalSample(bank.name).then(() => loadReport());
          });
          row.append(info, rem);
          localSec.append(row);
        }
      }

      shippedSec.replaceChildren(makeSecTitle("shipped default packs"));
      for (const r of shippedRows) {
        const row = document.createElement("div");
        row.className = "settings-row";
        const info = document.createElement("div");
        info.className = "settings-info";
        const lbl = document.createElement("div");
        lbl.className = "settings-lbl";
        const mark = document.createElement("span");
        mark.className = "samples-shipped-mark";
        mark.textContent = "◇";
        lbl.append(mark, document.createTextNode(r.label));
        const hint = document.createElement("div");
        hint.className =
          r.status === "failed" ? "settings-hint samples-status-failed" : "settings-hint";
        hint.textContent = statusLine(r);
        info.append(lbl, hint);
        const cat = document.createElement("span");
        cat.className = "settings-hint";
        cat.textContent = r.category ?? "";
        row.append(info, cat);
        shippedSec.append(row);
      }
    };

    const loadReport = async () => {
      const my = ++seq;
      try {
        const reply = await this.host.askFrame((id) => ({ type: "getSampleSources", id }));
        if (my !== seq || !panel.isConnected) return;
        if (reply.type === "sampleSources")
          keepFocus(panel, () => renderData(reply.sources, reply.stats));
      } catch {}
    };

    this.samplesTabRefresh = () => void loadReport();
    void loadReport();
  }
}

export function hasHydraCalls(text: string): boolean {
  const masked = maskCommentsAndStrings(text);
  return /\binit(?:Hydra|Cam)\s*\(|\.out\s*\(/.test(masked);
}

const TIP_CSS =
  ".ed-tip{display:none;position:absolute;left:10px;top:24px;z-index:12;max-width:min(28rem,calc(100% - 20px));padding:4px 8px;background:var(--surface);color:var(--editor-fg);border:1px solid var(--editor-error);font-size:12px;line-height:1.35;white-space:pre-wrap;word-break:break-word;cursor:pointer}" +
  ".ed-tip-open{display:block}" +
  ".ed-tip:hover{border-color:var(--editor-fg)}" +
  ".ed-tip-warn{border-color:var(--warn)}" +
  ".ed-tip-info{border-color:var(--accent)}" +
  ".ed-tip-badge{font-weight:700;margin-right:6px;color:var(--editor-error)}" +
  ".ed-tip-warn .ed-tip-badge{color:var(--warn)}" +
  ".ed-tip-info .ed-tip-badge{color:var(--accent)}";

let tipBaseSheet: CSSStyleSheet | undefined;

export function createEditorTip(host: {
  root: ShadowRoot;
  frame: HTMLElement;
  stage: HTMLElement;
  placeFloat(offset: number, w: number, h: number, preferAbove: boolean): [number, number];
  clearHover(): void;
  clearHoverTimer(): void;
  isCollapsed(): boolean;
  onTipClick?(tip: EditorHoverTip): void;
}): { set(tip: EditorHoverTip | null): void; contains(node: Node): boolean } {
  if (tipBaseSheet === undefined) {
    tipBaseSheet = new CSSStyleSheet();
    tipBaseSheet.replaceSync(TIP_CSS);
  }
  const posSheet = new CSSStyleSheet();
  posSheet.replaceSync(".ed-tip{}");
  host.root.adoptedStyleSheets = [...host.root.adoptedStyleSheets, tipBaseSheet, posSheet];
  const tipStyle = (posSheet.cssRules[0] as CSSStyleRule).style;
  const tipEl = document.createElement("div");
  tipEl.className = "ed-tip";
  tipEl.setAttribute("role", "tooltip");
  const tipBadge = document.createElement("span");
  tipBadge.className = "ed-tip-badge";
  const tipMsg = document.createElement("span");
  tipEl.append(tipBadge, tipMsg);
  host.frame.append(tipEl);

  let activeTip: EditorHoverTip | null = null;
  let lastTipKey = "";
  const set = (tip: EditorHoverTip | null): void => {
    activeTip = tip;
    if (tip === null) {
      if (lastTipKey === "") return;
      lastTipKey = "";
      tipEl.classList.remove("ed-tip-open");
      return;
    }
    const badge =
      tip.badge ??
      (tip.severity === "error" ? "✕ error " : tip.severity === "warning" ? "⚠ warning " : "");
    const key = `${tip.severity}|${tip.offset}|${badge}|${tip.message}`;
    if (key === lastTipKey) return;
    lastTipKey = key;
    const estW = Math.max(180, Math.min(440, (badge.length + tip.message.length) * 7.5 + 36));
    const [x, y] = host.placeFloat(tip.offset, estW, 36, true);
    tipBadge.textContent = badge;
    tipMsg.textContent = tip.message;
    tipEl.title = tip.doc ? "Click to open docs" : "Click to view problems";
    tipEl.classList.toggle("ed-tip-warn", tip.severity === "warning");
    tipEl.classList.toggle("ed-tip-info", tip.severity === "info");
    tipStyle.cssText = `left:${x}px;top:${y}px`;
    tipEl.classList.add("ed-tip-open");
  };
  tipEl.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  tipEl.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const cur = activeTip;
    host.clearHover();
    if (cur !== null) host.onTipClick?.(cur);
  });
  tipEl.addEventListener("pointerleave", (e) => {
    if (e.relatedTarget instanceof Node && host.stage.contains(e.relatedTarget)) return;
    host.clearHoverTimer();
    if (host.isCollapsed()) set(null);
  });
  return { set, contains: (node) => tipEl.contains(node) };
}
