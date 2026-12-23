// S-Tier Interactive Studio Browser:
// - 4 Tabs: Sounds (:0..N variants + default packs + GM + synths + local), Scales, Chords, Docs
// - Real Rustel WASM Auditioning (works both playing and stopped!)
// - Sticky Live Audition Peak Volume Meter + Draggable Gain Fader + Auto toggle + Replay/Stop
// - Interactive 2-Octave Clickable Piano (Scales/Chords) & 96-Bin Sample Waveform (Sounds)
// - Every part works from the keyboard, with the keys of the terminal Studio and its Vim keys
// - Exact-Caret Drag-and-Drop

import type { SampleCatalogEntry } from "../protocol.ts";
import { INSERT_MIME, type InsertPayload, soundToken } from "./insert.ts";
import {
  arrowNames,
  COMMAND_NOTE,
  controlToward,
  listKey,
  typeIn,
  vimListsOn,
} from "./panel-keys.ts";
import { isHidden, matchesTag, readSearch } from "./reference-kinds.ts";
import { groups } from "./sound-library.ts";

export type BrowserTab = "sounds" | "scales" | "chords" | "docs";

export interface TheoryScale {
  name: string;
  aliases?: string[];
  semis: number[];
}

export interface TheoryChord {
  symbol: string;
  semis: number[];
}

export interface RefParamDoc {
  name: string;
  type?: string;
  desc?: string;
  /** The travel of a slider on the number. */
  range?: [min: number, max: number, step: number];
}

/** A key of an options object that takes a number, such as `cycles` of `_pianoroll`. */
export interface RefOption {
  key: string;
  /** Its short names. */
  aliases?: string[];
  range: [min: number, max: number, step: number];
  /** What the call takes without it. */
  value?: number;
}

export interface RefItem {
  name: string;
  synonyms?: string[];
  summary: string;
  description?: string;
  params?: string[];
  paramDocs?: RefParamDoc[];
  examples?: string[];
  tags?: string[];
  valueOnly?: boolean;
  noAutocomplete?: boolean;
  /** The entry sets a control of the sound, such as `lpf`. */
  control?: boolean;
  /** How many arguments, from the first, take a number that moves while the score plays. */
  live?: number;
  options?: RefOption[];
}

export interface AuditionReq {
  sound: string;
  variant?: number;
  notes?: number[];
  stepMs?: number;
  durationMs?: number;
  gain?: number;
  choke?: boolean;
}

export interface BrowserHost {
  onAudition(req: AuditionReq): void;
  onAuditionStop(): void;
  onAuditionGain(gain: number): void;
  /** The kinds of entries that the settings leave out of the docs. */
  hiddenKinds(): readonly string[];
  onLoadCatalog?: () => Promise<{
    refs: readonly RefItem[];
    scales: readonly TheoryScale[];
    chords: readonly TheoryChord[];
  }>;
  onInsertItem(item: InsertPayload, keepFocus: boolean): void;
  onUploadFiles(files: FileList): void;
  onRemoveSample(sound: string, variant: number): void;
  onOpenSampleSources(): void;
  /** Closes the panel and gives the keyboard to the score. A pane stays open. */
  onClose(): void;
  onToast(text: string): void;
}

const TABS = [
  ["sounds", "Sounds"],
  ["scales", "Scales"],
  ["chords", "Chords"],
  ["docs", "Docs"],
] as const;

const ROOTS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
const ROOT_MIDI_BASE = 60; // C4
const PIANO_START_MIDI = 48; // C3
const PIANO_KEYS = 24; // C3..B4
const DEFAULT_AUDITION_GAIN = 0.85;
/** The span of the preview level, and how far one key moves it. */
const MIN_DB = -36;
const MAX_DB = 6;
const GAIN_STEP_DB = 3;
/** Rows of an opened category that scroll into view with it. */
const OPENED_ROWS = 8;
/** Rows that each step of the docs list draws. */
const DOC_ROWS = 160;
const BLACK_PCS = new Set([1, 3, 6, 8, 10]);

const PREVIEW_SYNTHS: readonly [string, string][] = [
  ["triangle", "tri"],
  ["gm_piano", "piano"],
  ["sawtooth", "saw"],
  ["sine", "sine"],
  ["supersaw", "ssaw"],
  ["gm_epiano1", "epiano"],
];

interface SoundRow extends SampleCatalogEntry {
  pitched: boolean;
}

interface BrowserRow {
  key: string;
  /** How deep the row is in the tree, from 1. */
  level: number;
  payload?: InsertPayload;
  group?: string;
  take?: number;
  sound?: SoundRow;
  variantCount?: number;
  semis?: number[];
  doc?: RefItem;
}

const toDb = (gain: number): number => 20 * Math.log10(gain);

function gainToNorm(gain: number): number {
  if (gain <= 1e-4) return 0;
  const db = Math.max(MIN_DB, Math.min(MAX_DB, toDb(gain)));
  return (db - MIN_DB) / (MAX_DB - MIN_DB);
}

function normToGain(norm: number): number {
  const n = Math.max(0, Math.min(1, norm));
  if (n <= 0.005) return 0;
  const db = MIN_DB + n * (MAX_DB - MIN_DB);
  return 10 ** (db / 20);
}

function fmtDb(gain: number): string {
  if (gain <= 1e-4) return "-inf";
  const db = toDb(gain);
  if (Math.abs(db) < 0.05) return "0.0dB";
  return `${db > 0 ? "+" : ""}${db.toFixed(1)}dB`;
}

export class StudioBrowser {
  private readonly host: BrowserHost;
  private container: HTMLElement | null = null;
  private tab: BrowserTab = "sounds";
  private query = "";
  private autoPreview = true;
  private auditionGain = DEFAULT_AUDITION_GAIN;
  private rootIdx = 0; // C
  private previewSynth = "triangle";

  private soundRows: SoundRow[] = [];
  private readonly openGroups = new Set<string>();
  private expandedSound = "";
  private removeButton?: HTMLButtonElement;
  private scales: readonly TheoryScale[] = [];
  private scaleSearch: string[] = [];
  private scaleNormNames: string[] = [];
  private chords: readonly TheoryChord[] = [];
  private chordSymLower: string[] = [];
  private chordUniquePcs: number[][] = [];
  private theoryLoaded = false;
  private docs: RefItem[] = [];
  private docSearch: string[] = [];
  private docPayloads: InsertPayload[] = [];
  private docsLoaded = false;
  private catalogDataLoading = false;
  private focusedDoc: RefItem | null = null;
  /** Docs that the list draws. It grows as the selection or the scroll nears its end. */
  private docRows = DOC_ROWS;

  private selectedIdx = 0;
  private selectedVariant = 0;
  private currentRows: BrowserRow[] = [];

  // Where the keyboard is, and what the last keys did
  private wrapEl: HTMLElement | null = null;
  private searchEl: HTMLInputElement | null = null;
  private docEl: HTMLElement | null = null;
  private autoBtn: HTMLButtonElement | null = null;
  /** Left and Right in the search box move the list since a list key. */
  private walking = false;
  private lastPlayed = "";
  private audible = false;

  // Live visual refs
  private meterCanvas: HTMLCanvasElement | null = null;
  private gainLabel?: HTMLElement;
  private meterCtx: CanvasRenderingContext2D | null = null;
  private smoothedPeak = 0;
  private heldPeak = 0;
  private heldUntil = 0;
  private meterRested = false;
  private palette: {
    track: string;
    low: string;
    mid: string;
    pk: string;
    fader: string;
    bg: string;
    accent: string;
    muted: string;
    warn: string;
  } | null = null;

  private waveCanvas: HTMLCanvasElement | null = null;
  private waveCtx: CanvasRenderingContext2D | null = null;
  private waveLabelEl: HTMLElement | null = null;
  private wavePeaks: number[] | null = null;
  private waveSoundKey = "";
  private waveDuration = 0;
  private wavePlayStart = 0;
  private waveLoading = false;
  private lastWavePlayPx = -2;

  private docSigEl: HTMLElement | null = null;
  private docBodyEl: HTMLElement | null = null;
  private docSummaryEl: HTMLElement | null = null;
  private docMetaEl: HTMLElement | null = null;

  private pianoKeys: HTMLButtonElement[] = [];
  private rootRowEl: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private selectedRowEl: HTMLElement | null = null;
  private variantEl: HTMLElement | null = null;
  private rowPool: {
    row: HTMLDivElement;
    nameEl: HTMLSpanElement;
    detEl: HTMLSpanElement;
    insBtn: HTMLButtonElement;
    title: string;
    detail: string;
    level: number;
  }[] = [];
  private attachedCount = 0;
  private visibleCount = 0;
  private listScrolled = false;
  private docScrolled = false;
  private lastPreviewDoc: RefItem | null | undefined = undefined;
  private lastWavePreviewKey = "";
  private lastAudMeterKey = "";
  private emptyEl: HTMLParagraphElement | null = null;

  constructor(host: BrowserHost) {
    this.host = host;
    this.loadPrefs();
  }

  private loadPrefs(): void {
    try {
      const raw = localStorage.getItem("rustel.browser.v1");
      if (!raw) return;
      const p = JSON.parse(raw) as Partial<{
        tab: BrowserTab;
        autoPreview: boolean;
        auditionGain: number;
        rootIdx: number;
        previewSynth: string;
      }>;
      if (p.tab === "sounds" || p.tab === "scales" || p.tab === "chords" || p.tab === "docs") {
        this.tab = p.tab;
      }
      if (typeof p.autoPreview === "boolean") this.autoPreview = p.autoPreview;
      if (typeof p.auditionGain === "number" && Number.isFinite(p.auditionGain)) {
        this.auditionGain = Math.max(0, Math.min(2, p.auditionGain));
      }
      if (typeof p.rootIdx === "number" && p.rootIdx >= 0 && p.rootIdx < ROOTS.length) {
        this.rootIdx = Math.floor(p.rootIdx);
      }
      if (
        typeof p.previewSynth === "string" &&
        PREVIEW_SYNTHS.some(([v]) => v === p.previewSynth)
      ) {
        this.previewSynth = p.previewSynth;
      }
    } catch {
      // Ignore private-mode storage errors.
    }
  }

  private savePrefs(): void {
    try {
      localStorage.setItem(
        "rustel.browser.v1",
        JSON.stringify({
          tab: this.tab,
          autoPreview: this.autoPreview,
          auditionGain: this.auditionGain,
          rootIdx: this.rootIdx,
          previewSynth: this.previewSynth,
        }),
      );
    } catch {
      // Ignore storage errors.
    }
  }

  setTab(tab: BrowserTab): void {
    this.tab = tab;
    this.savePrefs();
    this.query = "";
    this.docRows = DOC_ROWS;
    this.focusedDoc = null;
    this.selectedIdx = 0;
    this.selectedVariant = 0;
    this.render();
  }

  getTab(): BrowserTab {
    return this.tab;
  }

  getFocusedDocName(): string | null {
    return this.tab === "docs" ? (this.focusedDoc?.name ?? null) : null;
  }

  /** Whether the keyboard is in the browser. */
  hasKeyboard(): boolean {
    return this.wrapEl?.contains(document.activeElement) ?? false;
  }

  /** Gives the keyboard to the list, or to the open doc. */
  takeKeyboard(): void {
    this.focusPart("list");
  }

  openDoc(item: RefItem | null, fallbackQuery = ""): void {
    this.tab = "docs";
    this.savePrefs();
    this.focusedDoc = item;
    this.query = item ? "" : fallbackQuery;
    this.docRows = DOC_ROWS;
    this.selectedIdx = 0;
    this.selectedVariant = 0;
    if (this.container) this.render();
  }

  /** Opens the full text of a doc of the list. The list and its search wait below it. */
  private openRowDoc(doc: RefItem): void {
    this.focusedDoc = doc;
    this.render();
  }

  get previewMuted(): boolean {
    return this.auditionGain <= 1e-4;
  }

  unmutePreview(): void {
    if (this.previewMuted) this.setAuditionGain(DEFAULT_AUDITION_GAIN);
  }

  private setAuditionGain(gain: number, save = true): void {
    this.auditionGain = gain;
    if (save) this.savePrefs();
    this.showGain();
    this.host.onAuditionGain(gain);
    this.drawAuditionMeter();
  }

  private showGain(): void {
    const text = fmtDb(this.auditionGain);
    if (this.gainLabel) this.gainLabel.textContent = text;
    const db = Math.round(MIN_DB + gainToNorm(this.auditionGain) * (MAX_DB - MIN_DB));
    this.meterCanvas?.setAttribute("aria-valuenow", String(db));
    this.meterCanvas?.setAttribute("aria-valuetext", text);
  }

  /** Moves the preview level by `db`, and stops at 0 dB on the way across it. */
  private nudgeGain(db: number): void {
    const muted = this.auditionGain <= 1e-4;
    const from = muted ? MIN_DB - Math.abs(db) : toDb(this.auditionGain);
    let to = Math.round((from + db) * 10) / 10;
    if (from * to < 0 && Math.abs(from) >= 0.05) to = 0;
    this.setAuditionGain(to < MIN_DB ? 0 : 10 ** (Math.min(MAX_DB, to) / 20));
  }

  private toggleAuto(): void {
    this.autoPreview = !this.autoPreview;
    this.savePrefs();
    this.autoBtn?.setAttribute("aria-pressed", String(this.autoPreview));
  }

  setSounds(entries: SampleCatalogEntry[]): void {
    this.soundRows = entries.map((item) => ({
      ...item,
      pitched:
        item.pitched ||
        item.kind === "gm" ||
        item.name === "piano" ||
        (item.kind === "synth" &&
          !["white", "blue", "pink", "brown", "crackle", "sbd", "in"].includes(item.name)),
    }));
    if (this.container && this.tab === "sounds") {
      const selected = this.currentRows[this.selectedIdx]?.key;
      this.renderList();
      this.selectedIdx = Math.max(
        0,
        this.currentRows.findIndex((row) => row.key === selected),
      );
      this.selectedVariant = this.currentRows[this.selectedIdx]?.take ?? 0;
      this.highlightSelectedRow();
      this.syncPreviewVisual();
    }
  }

  onSampleWaveform(sound: string, variant: number, peaks: number[], durationSecs: number): void {
    const key = `${sound}:${variant}`;
    if (this.waveSoundKey === key || this.waveSoundKey === `${sound}:0`) {
      this.waveLoading = false;
      this.wavePeaks = peaks;
      this.waveDuration = durationSecs;
      this.wavePlayStart = performance.now();
      this.lastWavePlayPx = -2;
      this.drawWaveform();
    }
  }

  refreshTheme(): void {
    this.palette = null;
    this.meterRested = false;
    this.lastAudMeterKey = "";
    this.lastWavePlayPx = -2;
    this.drawAuditionMeter();
    this.drawWaveform();
  }

  onTelemetry(auditionPeak: number): void {
    const now = performance.now();
    const p = Math.max(0, Math.min(2, auditionPeak));
    this.audible = p > 0.001;
    if (p > this.smoothedPeak) {
      this.smoothedPeak = p;
    } else if (this.smoothedPeak > 0) {
      this.smoothedPeak *= 0.84;
      if (this.smoothedPeak < 0.001) this.smoothedPeak = 0;
    }
    if (p >= this.heldPeak || now > this.heldUntil) {
      this.heldPeak = Math.max(p, this.heldPeak * 0.92);
      if (this.heldPeak < 0.001) this.heldPeak = 0;
      if (p > 0.005) this.heldUntil = now + 750;
    }
    const silent = p === 0 && this.smoothedPeak === 0 && this.heldPeak === 0;
    if (!silent || !this.meterRested) {
      this.drawAuditionMeter();
      this.meterRested = silent;
    }
    if (this.tab === "sounds" && this.wavePeaks !== null && this.waveDuration > 0) {
      const elapsed = (now - this.wavePlayStart) / 1000;
      const w = this.waveCanvas?.width ?? 240;
      const px =
        elapsed >= 0 && elapsed <= this.waveDuration
          ? Math.round((elapsed / this.waveDuration) * w)
          : -1;
      if (px !== this.lastWavePlayPx) {
        this.lastWavePlayPx = px;
        this.drawWaveform();
      }
    }
  }

  private indexTheory(scales: readonly TheoryScale[], chords: readonly TheoryChord[]): void {
    this.scales = scales;
    this.scaleNormNames = new Array<string>(scales.length);
    this.scaleSearch = new Array<string>(scales.length);
    for (let i = 0; i < scales.length; i += 1) {
      const s = scales[i];
      const colon = s.name.trim().replace(/\s+/g, ":");
      this.scaleNormNames[i] = colon;
      const base = colon !== s.name ? `${s.name}\0${colon}` : s.name;
      this.scaleSearch[i] = (
        s.aliases && s.aliases.length > 0 ? `${base}\0${s.aliases.join("\0")}` : base
      ).toLowerCase();
    }
    this.chords = chords;
    this.chordSymLower = chords.map((c) => c.symbol.toLowerCase());
    // The root, the third, the fifth, the seventh, and then the ninth.
    const place = (pc: number): number => (pc === 0 ? 0 : 1 + ((pc + 9) % 12));
    this.chordUniquePcs = chords.map((c) =>
      [...new Set(c.semis.map((step) => step % 12))].sort((a, b) => place(a) - place(b)),
    );
    this.theoryLoaded = true;
  }

  private indexDocs(refs: readonly RefItem[]): void {
    this.docs = refs.filter(
      (item) => !item.tags?.includes("chord") && !item.tags?.includes("scale"),
    );
    this.docSearch = this.docs.map((r) =>
      (r.synonyms && r.synonyms.length > 0
        ? `${r.name}\0${r.summary}\0${r.synonyms.join("\0")}`
        : `${r.name}\0${r.summary}`
      ).toLowerCase(),
    );
    this.docPayloads = this.docs.map((doc) => this.docPayload(doc));
    this.docsLoaded = true;
  }

  setCatalogData(
    refs: readonly RefItem[],
    scales: readonly TheoryScale[],
    chords: readonly TheoryChord[],
  ): void {
    this.indexTheory(scales, chords);
    this.indexDocs(refs);
    if (this.container && (this.tab === "scales" || this.tab === "chords" || this.tab === "docs")) {
      this.renderList();
      this.syncPreviewVisual();
    }
  }

  mount(container: HTMLElement): void {
    this.container = container;
    this.render();
    if ((!this.theoryLoaded || !this.docsLoaded) && this.host.onLoadCatalog !== undefined) {
      if (!this.catalogDataLoading) {
        this.catalogDataLoading = true;
        void this.host
          .onLoadCatalog()
          .then((cat) => {
            this.catalogDataLoading = false;
            this.setCatalogData(cat.refs, cat.scales, cat.chords);
          })
          .catch(() => {
            this.catalogDataLoading = false;
          });
      }
      return;
    }
    if (!this.theoryLoaded) {
      void fetch("theory.json")
        .then((r) => r.json())
        .then((data: { scales?: TheoryScale[]; chords?: TheoryChord[] }) => {
          this.indexTheory(data.scales ?? [], data.chords ?? []);
          if (this.container && (this.tab === "scales" || this.tab === "chords")) {
            this.renderList();
            this.syncPreviewVisual();
          }
        })
        .catch(() => undefined);
    }
    if (!this.docsLoaded) {
      void fetch("reference.json")
        .then((r) => r.json())
        .then((items: RefItem[]) => {
          this.indexDocs(items);
          this.refreshDocs();
        })
        .catch(() => undefined);
    }
  }

  /** Lists the docs again, after a change of the entries or of the kinds that the settings hide. */
  refreshDocs(): void {
    if (!this.container || this.tab !== "docs") return;
    this.renderList();
    this.syncPreviewVisual();
  }

  private canOpen(row: BrowserRow | undefined): boolean {
    return row?.group !== undefined || (row?.take === undefined && (row?.sound?.count ?? 0) > 1);
  }

  private isOpen(row: BrowserRow): boolean {
    if (row.group) return this.openGroups.has(row.group);
    return this.canOpen(row) && row.key === this.expandedSound;
  }

  /** Opens or closes the category, the machine or the bank at `idx`, and selects it. */
  private toggleRow(idx: number): void {
    const row = this.currentRows[idx];
    if (!row) return;
    this.selectedVariant = row.take ?? 0;
    if (!row.group) this.expandedSound = this.expandedSound === row.key ? "" : row.key;
    else if (!this.openGroups.delete(row.group)) this.openGroups.add(row.group);
    this.renderList();
    const rows = this.currentRows;
    const at = rows.findIndex(({ key, group }) => key === row.key && group === row.group);
    this.selectedIdx = Math.max(0, at);
    let last = this.selectedIdx;
    while (last < this.selectedIdx + OPENED_ROWS && rows[last + 1]?.level > row.level) last += 1;
    if (last > this.selectedIdx) this.rowPool[last].row.scrollIntoView({ block: "nearest" });
    this.highlightSelectedRow(true);
    this.syncPreviewVisual();
  }

  render(): void {
    const root = this.container;
    if (!root) return;
    const part = this.focusedPart();
    root.replaceChildren();

    const wrap = document.createElement("div");
    wrap.className = "browser-wrap";
    wrap.tabIndex = -1;
    this.wrapEl = wrap;
    this.docEl = null;
    this.walking = false;

    // 1. 4-Tab Bar (Sounds | Scales | Chords | Docs)
    const tabBar = document.createElement("div");
    tabBar.className = "sub-tabs browser-tabs";
    for (const [id, label] of TABS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sub-tab";
      b.textContent = label;
      b.setAttribute("aria-pressed", String(this.tab === id));
      b.addEventListener("click", () => this.setTab(id));
      tabBar.append(b);
    }

    // 2. Sticky Live Audition Meter + Gain Fader + Auto / Play / Stop
    const audBar = document.createElement("div");
    audBar.className = "aud-bar";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "tui-act";
    playBtn.textContent = "▶";
    playBtn.title = "Audition selected (Space)";
    playBtn.setAttribute("aria-label", "Audition selected");
    playBtn.addEventListener("click", () => this.auditionSelected());

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "tui-act";
    stopBtn.textContent = "■";
    stopBtn.title = "Stop audition";
    stopBtn.setAttribute("aria-label", "Stop audition");
    stopBtn.addEventListener("click", () => this.host.onAuditionStop());

    const autoBtn = document.createElement("button");
    this.autoBtn = autoBtn;
    autoBtn.type = "button";
    autoBtn.className = "tui-btn";
    autoBtn.textContent = "auto";
    autoBtn.title = "Auto-preview on select (Alt+A)";
    autoBtn.setAttribute("aria-pressed", String(this.autoPreview));
    autoBtn.addEventListener("click", () => this.toggleAuto());

    const meterCv = document.createElement("canvas");
    meterCv.className = "aud-meter";
    meterCv.width = 110;
    meterCv.height = 14;
    meterCv.title =
      "Preview level and its fader · drag, scroll or Alt+Up/Down · double-click for 0dB";
    meterCv.tabIndex = 0;
    meterCv.setAttribute("role", "slider");
    meterCv.setAttribute("aria-label", "Preview level");
    meterCv.setAttribute("aria-valuemin", String(MIN_DB));
    meterCv.setAttribute("aria-valuemax", String(MAX_DB));
    this.meterCanvas = meterCv;
    this.meterCtx = meterCv.getContext("2d");

    const dbEl = document.createElement("span");
    this.gainLabel = dbEl;
    dbEl.className = "aud-db";
    this.showGain();

    let dragLeft = 0;
    let dragW = 110;
    let dragMoved = false;
    let downX = 0;
    let lastTapMs = 0;
    let lastTapX = 0;
    const resetGain = () => this.setAuditionGain(1);
    const setGainFromX = (clientX: number) => {
      if (dragW <= 0) return;
      this.setAuditionGain(normToGain((clientX - dragLeft) / dragW), false);
    };
    let draggingGain = false;
    meterCv.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      e.preventDefault();
      const r = meterCv.getBoundingClientRect();
      if (r.width <= 0) return;
      dragLeft = r.left;
      dragW = r.width;
      const now = performance.now();
      if (
        e.pointerType === "touch" &&
        now - lastTapMs <= 320 &&
        Math.abs(e.clientX - lastTapX) <= 18
      ) {
        lastTapMs = 0;
        resetGain();
        return;
      }
      downX = e.clientX;
      dragMoved = false;
      draggingGain = true;
      try {
        meterCv.setPointerCapture(e.pointerId);
      } catch {}
      setGainFromX(e.clientX);
    });
    meterCv.addEventListener("pointermove", (e) => {
      if (!draggingGain) return;
      e.preventDefault();
      if (Math.abs(e.clientX - downX) > 6) dragMoved = true;
      setGainFromX(e.clientX);
    });
    const releaseMeterDrag = (e: PointerEvent) => {
      if (!draggingGain) return;
      draggingGain = false;
      if (e.pointerType === "touch" && !dragMoved) {
        lastTapMs = performance.now();
        lastTapX = downX;
      }
      if (meterCv.hasPointerCapture?.(e.pointerId)) meterCv.releasePointerCapture(e.pointerId);
      this.savePrefs();
    };
    meterCv.addEventListener("pointerup", releaseMeterDrag);
    meterCv.addEventListener("pointercancel", releaseMeterDrag);
    meterCv.addEventListener("dblclick", resetGain);
    meterCv.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const step = e.shiftKey ? 0.5 : 1;
      const key = listKey(e);
      if (key === "ArrowRight") this.nudgeGain(step);
      else if (key === "ArrowLeft") this.nudgeGain(-step);
      else if (key === "Home") this.setAuditionGain(0);
      else if (key === "End") this.setAuditionGain(normToGain(1));
      else if (key === "0" || key === "Backspace" || key === "Delete") resetGain();
      else return;
      e.preventDefault();
    });
    meterCv.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const cur = gainToNorm(this.auditionGain);
        this.setAuditionGain(normToGain(cur + (e.deltaY < 0 ? 0.04 : -0.04)));
      },
      { passive: false },
    );

    audBar.append(playBtn, stopBtn, autoBtn, meterCv, dbEl);
    this.meterRested = false;
    this.lastAudMeterKey = "";
    this.drawAuditionMeter();

    // 3. Context Strip: Sounds (Waveform + :variant + Upload) OR Scales/Chords (Root + Synth + 2-Octave Piano)
    const previewBox = document.createElement("div");
    previewBox.className = "browser-preview";
    this.pianoKeys = [];
    this.rootRowEl = null;
    this.waveCanvas = null;
    this.waveCtx = null;
    this.variantEl = null;
    this.docSigEl = null;
    this.docBodyEl = null;
    this.docSummaryEl = null;
    this.docMetaEl = null;
    let docCardEl: HTMLElement | null = null;

    if (this.tab === "sounds") {
      const topRow = document.createElement("div");
      topRow.className = "panel-row browser-tools";

      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.accept = "audio/*";
      fileInput.multiple = true;
      fileInput.hidden = true;
      fileInput.addEventListener("change", () => {
        if (fileInput.files && fileInput.files.length > 0) {
          this.host.onUploadFiles(fileInput.files);
          fileInput.value = "";
        }
      });
      const fileBtn = document.createElement("button");
      fileBtn.type = "button";
      fileBtn.className = "file-btn";
      fileBtn.textContent = "+ Audio";
      fileBtn.addEventListener("click", () => fileInput.click());

      const remove = document.createElement("button");
      this.removeButton = remove;
      remove.type = "button";
      remove.className = "tui-act";
      remove.textContent = "remove";
      remove.title = "Remove this sample from the library (Delete)";
      remove.hidden = true;
      remove.addEventListener("click", () => this.removeSelected());

      const varWrap = document.createElement("div");
      varWrap.className = "var-stepper";
      const prevV = document.createElement("button");
      prevV.type = "button";
      prevV.className = "tui-act";
      prevV.textContent = "◀";
      prevV.title = "Previous variant (Shift+Left)";
      prevV.setAttribute("aria-label", "Previous variant");
      prevV.addEventListener("click", () => this.stepVariant(-1));
      const vLbl = document.createElement("span");
      vLbl.className = "var-lbl";
      this.variantEl = vLbl;
      const nextV = document.createElement("button");
      nextV.type = "button";
      nextV.className = "tui-act";
      nextV.textContent = "▶";
      nextV.title = "Next variant (Shift+Right)";
      nextV.setAttribute("aria-label", "Next variant");
      nextV.addEventListener("click", () => this.stepVariant(1));
      varWrap.append(prevV, vLbl, nextV);

      const sources = document.createElement("button");
      sources.type = "button";
      sources.className = "tui-act";
      sources.textContent = "sources";
      sources.addEventListener("click", () => this.host.onOpenSampleSources());
      topRow.append(fileBtn, fileInput, sources, remove, varWrap);

      const waveCv = document.createElement("canvas");
      waveCv.className = "wave-canvas";
      waveCv.width = 240;
      waveCv.height = 34;
      waveCv.title = "Click to replay sample";
      waveCv.addEventListener("click", () => this.auditionSelected());
      this.waveCanvas = waveCv;
      this.waveCtx = waveCv.getContext("2d");

      const waveLbl = document.createElement("div");
      waveLbl.className = "wave-meta";
      this.waveLabelEl = waveLbl;

      previewBox.append(topRow, waveCv, waveLbl);
    } else if (this.tab === "scales" || this.tab === "chords") {
      const rootRow = document.createElement("div");
      rootRow.className = "root-strip";
      this.rootRowEl = rootRow;
      ROOTS.forEach((r, idx) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "root-btn";
        b.textContent = r;
        b.setAttribute("aria-pressed", String(idx === this.rootIdx));
        b.addEventListener("click", () => {
          this.rootIdx = idx;
          this.savePrefs();
          for (let i = 0; i < rootRow.children.length; i += 1) {
            rootRow.children[i].setAttribute("aria-pressed", String(i === idx));
          }
          this.renderList();
          this.syncPreviewVisual();
          if (this.autoPreview) this.auditionSelected();
        });
        rootRow.append(b);
      });

      const synthRow = document.createElement("div");
      synthRow.className = "synth-strip";
      const sLbl = document.createElement("span");
      sLbl.className = "meta";
      sLbl.textContent = "voice:";
      synthRow.append(sLbl);
      for (const [val, label] of PREVIEW_SYNTHS) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "chip";
        b.textContent = label;
        b.setAttribute("aria-pressed", String(this.previewSynth === val));
        b.addEventListener("click", () => {
          this.previewSynth = val;
          this.savePrefs();
          for (const child of synthRow.querySelectorAll("button")) {
            child.setAttribute("aria-pressed", String(child === b));
          }
          if (this.autoPreview) this.auditionSelected();
        });
        synthRow.append(b);
      }

      const piano = document.createElement("div");
      piano.className = "mini-piano";
      piano.title = "Click, glide or press Left and Right to audition notes";
      piano.tabIndex = 0;
      piano.setAttribute("role", "slider");
      piano.setAttribute("aria-label", "Preview keys");
      piano.setAttribute("aria-valuemin", String(PIANO_START_MIDI));
      piano.setAttribute("aria-valuemax", String(PIANO_START_MIDI + PIANO_KEYS - 1));
      const keys: HTMLButtonElement[] = [];
      for (let i = 0; i < PIANO_KEYS; i += 1) {
        const midi = PIANO_START_MIDI + i;
        const pc = midi % 12;
        const key = document.createElement("button");
        key.type = "button";
        key.className = BLACK_PCS.has(pc) ? "pk is-black" : "pk is-white";
        key.dataset.midi = String(midi);
        key.dataset.pc = String(pc);
        key.title = `${ROOTS[pc]}${Math.floor(midi / 12) - 1}`;
        key.tabIndex = -1;
        piano.append(key);
        keys.push(key);
      }
      // Single delegated touch/mouse slide-glissando controller (1 listener set instead of 24)
      let activePtr = -1;
      let activeKey: HTMLButtonElement | null = null;
      const playKey = (key: HTMLButtonElement | null) => {
        if (key === activeKey) return;
        activeKey?.classList.remove("is-pressed");
        activeKey = key;
        if (key === null) return;
        key.classList.add("is-pressed");
        const midi = Number(key.dataset.midi);
        if (Number.isFinite(midi)) {
          this.host.onAudition({
            sound: this.previewSynth,
            notes: [midi],
            durationMs: 420,
            gain: this.auditionGain,
            choke: false,
          });
        }
      };
      const keyAtPoint = (e: PointerEvent): HTMLButtonElement | null => {
        const hit =
          typeof document.elementFromPoint === "function"
            ? document.elementFromPoint(e.clientX, e.clientY)
            : (e.target as Element | null);
        const btn =
          hit?.closest<HTMLButtonElement>(".pk") ??
          (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".pk") ??
          null;
        return btn !== null && piano.contains(btn) ? btn : null;
      };
      piano.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 && e.pointerType === "mouse") return;
        const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".pk");
        if (!btn) return;
        e.preventDefault();
        activePtr = e.pointerId;
        try {
          piano.setPointerCapture?.(e.pointerId);
        } catch {}
        playKey(btn);
      });
      piano.addEventListener("pointermove", (e) => {
        if (activePtr !== e.pointerId) return;
        playKey(keyAtPoint(e));
      });
      const releasePiano = (e: PointerEvent) => {
        if (activePtr !== e.pointerId) return;
        activePtr = -1;
        playKey(null);
        try {
          if (piano.hasPointerCapture?.(e.pointerId)) piano.releasePointerCapture(e.pointerId);
        } catch {}
      };
      piano.addEventListener("pointerup", releasePiano);
      piano.addEventListener("pointercancel", releasePiano);
      // The arrows walk the keys and play them, from the root on.
      let at = ROOT_MIDI_BASE - PIANO_START_MIDI + this.rootIdx;
      const markKey = () => {
        const marked = piano.querySelector(".is-at");
        if (marked !== keys[at]) marked?.classList.remove("is-at");
        keys[at].classList.add("is-at");
        piano.setAttribute("aria-valuenow", String(PIANO_START_MIDI + at));
        piano.setAttribute("aria-valuetext", keys[at].title);
      };
      markKey();
      piano.addEventListener("keydown", (e) => {
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        const step = e.shiftKey ? 12 : 1;
        const key = listKey(e);
        if (key === "ArrowRight") at = Math.min(PIANO_KEYS - 1, at + step);
        else if (key === "ArrowLeft") at = Math.max(0, at - step);
        else if (key === "Home") at = 0;
        else if (key === "End") at = PIANO_KEYS - 1;
        else if (key !== "Enter" && key !== " ") return;
        e.preventDefault();
        markKey();
        const btn = keys[at];
        playKey(null);
        playKey(btn);
        setTimeout(() => {
          if (activeKey === btn && activePtr < 0) playKey(null);
        }, 160);
      });
      this.pianoKeys = keys;
      previewBox.append(rootRow, synthRow, piano);
    } else if (this.tab === "docs") {
      this.rootRowEl = null;
      this.pianoKeys = [];
      const docCard = document.createElement("div");
      docCard.className = "doc-card";
      const docHead = document.createElement("div");
      docHead.className = "doc-card-head";
      const sigEl = document.createElement("code");
      sigEl.className = "doc-card-sig";
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "tui-act";
      openBtn.textContent = "full";
      openBtn.title = "Open full documentation view (Right Arrow)";
      openBtn.addEventListener("click", () => {
        const doc = this.currentRows[this.selectedIdx]?.doc;
        if (doc) this.openRowDoc(doc);
      });
      const insBtn = document.createElement("button");
      insBtn.type = "button";
      insBtn.className = "tui-act";
      insBtn.textContent = "+ insert";
      insBtn.title = "Insert selected function into editor (Enter)";
      insBtn.addEventListener("click", () => this.insertSelected(false));
      docHead.append(sigEl, openBtn, insBtn);

      const docBody = document.createElement("div");
      docBody.className = "doc-card-body";
      docBody.addEventListener(
        "scroll",
        () => {
          this.docScrolled = docBody.scrollTop > 0;
        },
        { passive: true },
      );
      const summaryEl = document.createElement("p");
      summaryEl.className = "doc-card-summary";

      const metaEl = document.createElement("div");
      metaEl.className = "doc-card-meta";
      docBody.append(summaryEl, metaEl);

      this.docSigEl = sigEl;
      this.docBodyEl = docBody;
      this.docSummaryEl = summaryEl;
      this.docMetaEl = metaEl;
      docCard.append(docHead, docBody);
      docCardEl = docCard;
    } else {
      this.rootRowEl = null;
      this.pianoKeys = [];
    }

    // 4. Filter Search Box
    const search = document.createElement("input");
    search.type = "search";
    search.className = "panel-search browser-search";
    search.placeholder =
      this.tab === "sounds"
        ? "Filter sounds, synths, drums, gm_*..."
        : this.tab === "scales"
          ? "Filter scales (dorian, phrygian, blues...)"
          : this.tab === "chords"
            ? "Filter chords (m7, M7, 9, sus, alt...)"
            : "Filter functions & controls, tag:vis...";
    search.value = this.query;
    search.setAttribute("aria-label", search.placeholder);
    search.setAttribute("aria-controls", "browser-list");
    // The arrows go between the list and the controls above it.
    search.dataset.tabOnly = "";
    this.searchEl = search;
    search.addEventListener("input", () => this.setQuery(search.value));
    search.addEventListener("pointerdown", () => {
      this.walking = false;
    });

    // 5. Scrollable List with event delegation (click and drag)
    const list = document.createElement("div");
    list.className = "browser-list";
    list.id = "browser-list";
    list.tabIndex = 0;
    list.dataset.keys = "";
    list.setAttribute("role", this.tab === "sounds" ? "tree" : "listbox");
    list.setAttribute("aria-label", this.tab);
    let clickedKey: string | undefined;
    list.addEventListener("click", (e) => {
      const target = e.target as HTMLElement | null;
      const rowEl = target?.closest<HTMLElement>(".b-row");
      if (!rowEl) return;
      const idx = Number(rowEl.dataset.idx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= this.currentRows.length) return;
      const entry = this.currentRows[idx];
      // A double-click opens a row once and only plays it: `+` inserts. Touch
      // browsers can count taps on different rows as a double-click.
      const again = e.detail > 1 && clickedKey === entry.key;
      clickedKey = entry.key;
      if (idx !== this.selectedIdx) this.selectedVariant = entry.take ?? 0;
      this.selectedIdx = idx;
      if (target?.closest(".b-ins")) {
        e.stopPropagation();
        this.highlightSelectedRow();
        this.syncPreviewVisual();
        this.insertSelected(e.shiftKey);
        return;
      }
      this.selectedVariant = entry.take ?? 0;
      if (this.canOpen(entry) && !again) this.toggleRow(idx);
      this.highlightSelectedRow();
      this.syncPreviewVisual();
      if (this.autoPreview) this.auditionSelected();
    });
    list.addEventListener("dragstart", (e) => {
      const rowEl = (e.target as HTMLElement | null)?.closest<HTMLElement>(".b-row");
      if (!rowEl) return;
      const idx = Number(rowEl.dataset.idx);
      const entry = this.currentRows[idx];
      if (!entry?.payload) return;
      if (this.selectedIdx !== idx) this.selectedVariant = entry.take ?? 0;
      this.selectedIdx = idx;
      this.highlightSelectedRow();
      const sendPayload = this.selectedPayload();
      if (e.dataTransfer && sendPayload) {
        e.dataTransfer.effectAllowed = "copy";
        e.dataTransfer.setData(INSERT_MIME, JSON.stringify(sendPayload));
        const label =
          sendPayload.kind === "sound"
            ? soundToken(sendPayload.name, sendPayload.variant)
            : entry.key;
        e.dataTransfer.setData("text/plain", label);
        const ghost = document.createElement("div");
        ghost.className = "b-drag-ghost";
        ghost.textContent = label;
        document.body.append(ghost);
        e.dataTransfer.setDragImage(ghost, 12, 10);
        requestAnimationFrame(() => ghost.remove());
      }
    });
    list.addEventListener(
      "scroll",
      () => {
        this.listScrolled = list.scrollTop > 0;
        if (list.scrollTop + 3 * list.clientHeight > list.scrollHeight) this.growDocs(this.docRows);
      },
      { passive: true },
    );
    this.listEl = list;
    if (this.selectedRowEl !== null) {
      this.selectedRowEl.classList.remove("is-selected");
      this.selectedRowEl.setAttribute("aria-selected", "false");
      this.selectedRowEl = null;
    }
    this.attachedCount = 0;
    this.visibleCount = 0;
    this.listScrolled = false;
    this.docScrolled = false;
    this.lastPreviewDoc = undefined;
    this.lastWavePreviewKey = "";
    this.emptyEl = null;

    // 6. Keyboard Navigation Hint Bar
    const hint = document.createElement("div");
    hint.className = "knob-hint";
    hint.textContent = this.hintText();

    wrap.addEventListener("keydown", (e) => {
      if (!e.defaultPrevented && !e.isComposing && this.onKey(e)) e.preventDefault();
    });
    // The keys can change with the settings while the panel is open.
    wrap.addEventListener("focusin", () => {
      hint.textContent = this.hintText();
    });

    wrap.append(tabBar);
    if (this.tab === "docs" && this.focusedDoc !== null) {
      this.searchEl = null;
      wrap.append(this.buildDocDetail(this.focusedDoc), hint);
      root.append(wrap);
      this.focusPart(part);
      return;
    }
    if (this.tab !== "docs") wrap.append(audBar);
    if (previewBox.childElementCount > 0) wrap.append(previewBox);
    wrap.append(search, list);
    if (docCardEl !== null) wrap.append(docCardEl);
    wrap.append(hint);
    root.append(wrap);

    this.renderList();
    this.syncPreviewVisual();
    this.focusPart(part);
  }

  /** The part of the panel that has the keyboard. */
  private focusedPart(): "tabs" | "search" | "list" | null {
    const el = document.activeElement;
    if (!el || !this.wrapEl?.contains(el)) return null;
    if (el.closest(".browser-tabs")) return "tabs";
    return el === this.searchEl ? "search" : "list";
  }

  /** Gives the keyboard back to a part of the panel after a new drawing of it. */
  private focusPart(part: "tabs" | "search" | "list" | null): void {
    if (part === null) return;
    const tab = this.wrapEl?.querySelector<HTMLElement>('.browser-tabs [aria-pressed="true"]');
    const to = part === "tabs" ? tab : (part === "search" && this.searchEl) || this.docEl;
    (to ?? this.listEl)?.focus({ preventScroll: true });
  }

  private hintText(): string {
    const vim = vimListsOn();
    const [move, left, right] = arrowNames();
    if (this.tab === "docs" && this.focusedDoc !== null)
      return `${move} scroll · ${left} or Esc all docs · Enter insert`;
    const row =
      this.tab === "sounds"
        ? `${right} open or play · ${left} fold · Space play or stop`
        : this.tab === "docs"
          ? `${right} open`
          : `${left} ${right} root · Space play or stop`;
    const type = vim ? "i search" : "letters search";
    return `${move} move · ${row} · Enter, + or drag insert · ${type} · Tab next tab · Esc close`;
  }

  // ── Keys ───────────────────────────────────────────────────────────────────

  private onKey(event: KeyboardEvent): boolean {
    const target = event.target as HTMLElement;
    if (this.panelKey(event, target)) return true;
    if (this.tab === "docs" && this.focusedDoc !== null) return this.docKey(event, target);
    if (target === this.searchEl) return this.listKeys(event, true);
    const inList = target === this.wrapEl || this.listEl?.contains(target);
    return inList ? this.listKeys(event, false) : false;
  }

  /** The keys that work anywhere in the panel. */
  private panelKey(event: KeyboardEvent, target: HTMLElement): boolean {
    const { key, code, altKey, ctrlKey, metaKey } = event;
    if (metaKey) return false;
    const inText = target === this.searchEl || target === this.listEl;
    if ((altKey || ctrlKey) && key === "Backspace" && inText && this.searchEl) {
      this.setQuery("");
      return true;
    }
    if (ctrlKey) return false;
    if (altKey) return this.tab !== "docs" && this.altKey(key, code);
    if (key !== "Escape") return false;
    if (this.tab === "docs" && this.focusedDoc !== null) this.closeDoc();
    else if (target === this.searchEl && vimListsOn()) {
      this.listEl?.focus();
      this.host.onToast(COMMAND_NOTE);
    } else {
      if (this.audible) this.host.onAuditionStop();
      this.host.onClose();
    }
    return true;
  }

  private altKey(key: string, code: string): boolean {
    if (code === "KeyA") {
      this.toggleAuto();
      this.host.onToast(this.autoPreview ? "auto-play on: moving previews" : "auto-play off");
    } else if (key === "ArrowUp" || code === "Equal" || code === "NumpadAdd") {
      this.nudgeGain(GAIN_STEP_DB);
      this.host.onToast(`preview level ${fmtDb(this.auditionGain)}`);
    } else if (key === "ArrowDown" || code === "Minus" || code === "NumpadSubtract") {
      this.nudgeGain(-GAIN_STEP_DB);
      this.host.onToast(`preview level ${fmtDb(this.auditionGain)}`);
    } else return code === "KeyD" && this.removeSelected();
    return true;
  }

  private docKey(event: KeyboardEvent, target: HTMLElement): boolean {
    const doc = this.focusedDoc;
    if (!doc || event.ctrlKey || event.altKey) return false;
    const key = listKey(event);
    const inBody = target === this.docEl || target === this.wrapEl;
    if (key === "Backspace" || (key === "ArrowLeft" && inBody)) this.closeDoc();
    else if (key === "Enter" && inBody)
      this.host.onInsertItem(this.docPayload(doc), event.shiftKey);
    else return false;
    return true;
  }

  private closeDoc(): void {
    const doc = this.focusedDoc;
    this.focusedDoc = null;
    this.render();
    if (doc && !this.currentRows.some((row) => row.doc === doc)) this.growDocs(this.docs.length);
    this.selectedIdx = Math.max(
      0,
      this.currentRows.findIndex((row) => row.doc === doc),
    );
    this.highlightSelectedRow(true);
    this.syncPreviewVisual();
  }

  /** Draws the docs up to the row `to` and some more. */
  private growDocs(to: number): void {
    if (this.tab !== "docs" || to < this.docRows || this.currentRows.length < this.docRows) return;
    this.docRows = to + DOC_ROWS;
    this.renderList();
  }

  /** The keys of the list. They work in the search box too, where a letter types
   * and Left and Right act on the list at the ends of the text. */
  private listKeys(event: KeyboardEvent, search: boolean): boolean {
    const { shiftKey, ctrlKey, altKey } = event;
    const key = search && !ctrlKey ? event.key : listKey(event);
    if ((ctrlKey || altKey) && key === event.key) return false;
    const vim = vimListsOn();
    switch (key) {
      case "ArrowDown":
        this.selectRow(this.selectedIdx + 1, true);
        return true;
      case "ArrowUp":
        if (this.selectedIdx > 0) this.selectRow(this.selectedIdx - 1, true);
        else if (!event.repeat) this.focusAbove();
        return true;
      case "PageDown":
      case "PageUp":
        this.selectRow(this.selectedIdx + (key === "PageDown" ? 1 : -1) * this.pageRows(), false);
        return true;
      case "Home":
      case "End":
        if (search) this.walking = false;
        else this.selectRow(key === "Home" ? 0 : Number.MAX_SAFE_INTEGER, false);
        return !search;
      case "ArrowRight":
      case "ArrowLeft": {
        const by = key === "ArrowRight" ? 1 : -1;
        if (search && !this.walking && !this.atEdge(by)) return false;
        this.moveSideways(by, shiftKey);
        return true;
      }
      case "Enter":
        this.insertSelected(shiftKey);
        return true;
      case "Tab": {
        if (search) return false;
        const at = TABS.findIndex(([id]) => id === this.tab);
        this.setTab(TABS[(at + (shiftKey ? TABS.length - 1 : 1)) % TABS.length][0]);
        return true;
      }
      case " ": {
        // A search for a scale or a function can have a space in it.
        const names = this.tab === "scales" || this.tab === "docs";
        if (search && (vim || (names && !this.walking))) return false;
        this.playOrStop();
        return true;
      }
      case "Delete":
        return !search && this.removeSelected();
      case "Backspace":
        if (search || vim) return false;
        if (this.query === "") this.fold();
        else if (this.searchEl) {
          this.setQuery(this.query.slice(0, -1));
          typeIn(this.searchEl);
        }
        return true;
      default:
        if (search && key.length === 1) this.walking = false;
        return false;
    }
  }

  /** Whether the caret of the search box is at the end that `by` points to. */
  private atEdge(by: number): boolean {
    const box = this.searchEl;
    if (!box || box.selectionStart !== box.selectionEnd) return false;
    return box.selectionStart === (by > 0 ? box.value.length : 0);
  }

  /** Goes from the first row to the controls above the search box. */
  private focusAbove(): void {
    const { wrapEl, searchEl } = this;
    if (wrapEl && searchEl) controlToward(wrapEl, searchEl, "ArrowUp")?.focus();
  }

  private pageRows(): number {
    const row = this.selectedRowEl?.getBoundingClientRect().height ?? 0;
    return row > 0 ? Math.max(1, Math.floor((this.listEl?.clientHeight ?? 0) / row) - 1) : 10;
  }

  private setQuery(query: string): void {
    this.query = query;
    this.docRows = DOC_ROWS;
    this.walking = false;
    if (this.searchEl && this.searchEl.value !== query) this.searchEl.value = query;
    this.selectedIdx = 0;
    this.selectedVariant = 0;
    this.renderList();
    this.syncPreviewVisual();
  }

  /** Right opens what the row holds, and plays a row that holds nothing. Left
   * folds. On scales and chords they step the root. */
  private moveSideways(by: number, step: boolean): void {
    const row = this.currentRows[this.selectedIdx];
    this.walking = true;
    if (this.tab === "scales" || this.tab === "chords") this.stepRoot(by);
    else if (this.tab === "docs") {
      if (by > 0 && row?.doc) this.openRowDoc(row.doc);
    } else if (step) this.stepVariant(by);
    else if (by < 0) this.fold();
    else if (!this.canOpen(row)) this.auditionSelected();
    else if (this.isOpen(row)) this.selectRow(this.selectedIdx + 1, true);
    else this.toggleRow(this.selectedIdx);
  }

  /** Closes the innermost row that holds the selected one, and selects it. */
  private fold(): void {
    const rows = this.currentRows;
    let at = this.selectedIdx;
    const row = rows[at];
    if (!row) return;
    if (!this.isOpen(row)) while (at >= 0 && rows[at].level >= row.level) at -= 1;
    if (at >= 0) this.toggleRow(at);
  }

  /** Plays the selected row, or stops it while it sounds. */
  private playOrStop(): void {
    const row = this.currentRows[this.selectedIdx];
    if (row?.group) this.toggleRow(this.selectedIdx);
    else if (row?.doc) this.openRowDoc(row.doc);
    else if (this.audible && this.lastPlayed === this.playedKey()) this.host.onAuditionStop();
    else this.auditionSelected();
  }

  private playedKey(): string {
    return `${this.currentRows[this.selectedIdx]?.key}:${this.selectedVariant}`;
  }

  /** Asks, then removes the selected sample from the library of the player. */
  private removeSelected(): boolean {
    const item = this.currentRows[this.selectedIdx]?.sound;
    if (this.tab !== "sounds" || item?.kind !== "local") return false;
    if (confirm(`Remove ${item.name}:${this.selectedVariant} from this library?`))
      this.host.onRemoveSample(item.name, this.selectedVariant);
    return true;
  }

  private docSignature(doc: RefItem): string {
    if (doc.valueOnly) return doc.name;
    const names = doc.params ?? doc.paramDocs?.map((p) => p.name);
    const params = names?.length ? names.join(", ") : "";
    return `${doc.name}(${params})`;
  }

  private docPayload(doc: RefItem): InsertPayload {
    return doc.tags?.includes("sound")
      ? { kind: "sound", name: doc.name }
      : { kind: "doc", name: doc.name, snippet: this.docSignature(doc) };
  }

  private buildDocDetail(doc: RefItem): HTMLElement {
    const panel = document.createElement("div");
    panel.className = "doc-detail";

    const head = document.createElement("div");
    head.className = "doc-detail-head";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "tui-act";
    backBtn.textContent = "← all";
    backBtn.title = "Back to all docs (Backspace)";
    backBtn.addEventListener("click", () => this.closeDoc());

    const sigEl = document.createElement("code");
    sigEl.className = "doc-card-sig";
    sigEl.textContent = this.docSignature(doc);

    const insBtn = document.createElement("button");
    insBtn.type = "button";
    insBtn.className = "tui-act";
    insBtn.textContent = "+ insert";
    insBtn.title = "Insert into editor (Enter)";
    insBtn.addEventListener("click", () => this.host.onInsertItem(this.docPayload(doc), false));

    head.append(backBtn, sigEl, insBtn);

    const body = document.createElement("div");
    body.className = "doc-detail-body";
    body.tabIndex = 0;
    body.dataset.keys = "";
    body.setAttribute("role", "region");
    body.setAttribute("aria-label", `Documentation of ${doc.name}`);
    this.docEl = body;

    const meta = document.createElement("div");
    meta.className = "doc-card-meta";
    if (doc.synonyms && doc.synonyms.length > 0) {
      const syn = document.createElement("span");
      syn.className = "doc-card-aliases";
      syn.textContent = `aliases: ${doc.synonyms.join(", ")}`;
      meta.append(syn);
    }
    if (doc.tags && doc.tags.length > 0) {
      for (const tag of doc.tags) {
        const badge = document.createElement("span");
        badge.className = "doc-card-tag";
        badge.textContent = tag;
        meta.append(badge);
      }
    }
    if (meta.childElementCount > 0) body.append(meta);

    const fullText = (doc.description?.trim() || doc.summary || "No description available.").split(
      /\n{2,}/,
    );
    for (const para of fullText) {
      const trimmed = para.trim();
      if (!trimmed) continue;
      const p = document.createElement("p");
      p.className = "doc-card-summary";
      p.textContent = trimmed;
      body.append(p);
    }

    if (doc.paramDocs && doc.paramDocs.length > 0) {
      const sec = document.createElement("div");
      sec.className = "doc-sec-title";
      sec.textContent = "parameters";
      body.append(sec);

      const list = document.createElement("div");
      list.className = "doc-params";
      for (const pd of doc.paramDocs) {
        const row = document.createElement("div");
        row.className = "doc-param";
        const top = document.createElement("div");
        top.className = "doc-param-head";
        const nm = document.createElement("code");
        nm.className = "doc-param-name";
        nm.textContent = pd.name;
        top.append(nm);
        if (pd.type) {
          const ty = document.createElement("span");
          ty.className = "doc-param-type";
          ty.textContent = `: ${pd.type}`;
          top.append(ty);
        }
        row.append(top);
        if (pd.desc) {
          const ds = document.createElement("div");
          ds.className = "doc-param-desc";
          ds.textContent = pd.desc;
          row.append(ds);
        }
        list.append(row);
      }
      body.append(list);
    }

    if (doc.examples && doc.examples.length > 0) {
      const sec = document.createElement("div");
      sec.className = "doc-sec-title";
      sec.textContent = doc.examples.length === 1 ? "example" : "examples";
      body.append(sec);

      for (const ex of doc.examples) {
        const exRow = document.createElement("div");
        exRow.className = "doc-ex-row";
        const pre = document.createElement("pre");
        pre.className = "doc-ex-code";
        pre.textContent = ex;
        const exBtn = document.createElement("button");
        exBtn.type = "button";
        exBtn.className = "tui-act doc-ex-ins";
        exBtn.textContent = "+";
        exBtn.title = "Insert example into editor";
        exBtn.addEventListener("click", () => {
          this.host.onInsertItem({ kind: "doc", name: doc.name, snippet: ex }, false);
        });
        exRow.append(pre, exBtn);
        body.append(exRow);
      }
    }

    panel.append(head, body);
    return panel;
  }

  /** Selects a row, or the end of the list past it. */
  private selectRow(idx: number, play: boolean): void {
    this.walking = true;
    this.growDocs(Math.min(this.docs.length, idx + 1));
    const next = Math.max(0, Math.min(this.currentRows.length - 1, idx));
    if (next === this.selectedIdx) return;
    this.selectedIdx = next;
    this.selectedVariant = this.currentRows[next]?.take ?? 0;
    this.highlightSelectedRow(true);
    this.syncPreviewVisual();
    if (play && this.autoPreview) this.auditionSelected();
  }

  private stepVariant(delta: number): void {
    const row = this.currentRows[this.selectedIdx];
    const count = row?.variantCount ?? 1;
    if (count <= 1) return;
    this.selectedVariant = (this.selectedVariant + delta + count) % count;
    if (row.take !== undefined || row.key === this.expandedSound) {
      this.selectedIdx += this.selectedVariant - (row.take ?? -1);
      this.highlightSelectedRow(true);
    }
    this.syncPreviewVisual();
    if (this.autoPreview) this.auditionSelected();
  }

  private stepRoot(delta: number): void {
    this.rootIdx = (this.rootIdx + delta + ROOTS.length) % ROOTS.length;
    const rootRow = this.rootRowEl;
    if (rootRow !== null) {
      for (let i = 0; i < rootRow.children.length; i += 1) {
        rootRow.children[i].setAttribute("aria-pressed", String(i === this.rootIdx));
      }
      this.renderList();
      this.syncPreviewVisual();
    } else {
      this.render();
    }
    if (this.autoPreview) this.auditionSelected();
  }

  private auditionSelected(): void {
    const row = this.currentRows[this.selectedIdx];
    if (!row) return;
    this.lastPlayed = this.playedKey();
    if (row.sound !== undefined) {
      const s = row.sound;
      const v = this.selectedVariant;
      this.waveSoundKey = `${s.name}:${v}`;
      this.wavePeaks = null;
      this.waveLoading = s.kind === "sample" || s.kind === "gm";
      this.wavePlayStart = performance.now();
      this.drawWaveform();
      this.auditionSound(s, v);
    } else if (
      row.semis &&
      row.payload &&
      (row.payload.kind === "scale" || row.payload.kind === "chord")
    ) {
      this.auditionTheory(row.payload.kind, row.semis, ROOT_MIDI_BASE + this.rootIdx);
    }
  }

  auditionSound(sound: { name: string; kind: string; pitched?: boolean }, variant = 0): string {
    const pitched =
      sound.pitched ??
      this.soundRows.find((row) => row.name === sound.name)?.pitched ??
      (sound.kind === "gm" || sound.kind === "synth");
    this.host.onAudition({
      sound: sound.name,
      variant: sound.kind === "synth" ? undefined : variant,
      notes: pitched ? [60] : undefined,
      durationMs: sound.kind === "synth" ? 300 : sound.kind === "gm" ? 420 : 1500,
      gain: this.auditionGain,
      choke: true,
    });
    return sound.name;
  }

  auditionTheory(kind: "scale" | "chord", semis: readonly number[], root: number): string {
    const scale = kind === "scale";
    const base = scale ? root : root - 12;
    const notes = semis.map((step) => base + step);
    if (scale) notes.push(base + 12);
    this.host.onAudition({
      sound: this.previewSynth,
      notes,
      stepMs: scale ? 110 : 22,
      durationMs: scale ? 170 : 500,
      gain: this.auditionGain,
      choke: true,
    });
    return this.previewSynth;
  }

  private selectedPayload(): InsertPayload | undefined {
    const payload = this.currentRows[this.selectedIdx]?.payload;
    // A bank has no explicit index. Its first child names take zero.
    return payload?.kind === "sound" && this.selectedVariant > 0
      ? { ...payload, variant: this.selectedVariant }
      : payload;
  }

  private insertSelected(keepFocus: boolean): void {
    if (this.currentRows[this.selectedIdx]?.group) {
      this.toggleRow(this.selectedIdx);
      return;
    }
    const payload = this.selectedPayload();
    if (payload) this.host.onInsertItem(payload, keepFocus);
  }

  private highlightSelectedRow(scroll = false): void {
    if (!this.listEl) return;
    const prev = this.selectedRowEl;
    const next =
      this.selectedIdx >= 0 && this.selectedIdx < this.visibleCount
        ? (this.rowPool[this.selectedIdx]?.row ?? null)
        : null;
    if (prev !== null && prev !== next) {
      prev.classList.remove("is-selected");
      prev.setAttribute("aria-selected", "false");
    }
    this.selectedRowEl = next;
    for (const el of [this.listEl, this.searchEl]) {
      if (next) el?.setAttribute("aria-activedescendant", next.id);
      else el?.removeAttribute("aria-activedescendant");
    }
    if (next !== null) {
      next.classList.add("is-selected");
      next.setAttribute("aria-selected", "true");
      if (scroll) {
        next.scrollIntoView({ block: "nearest" });
        this.listScrolled = true;
      }
    }
  }

  private syncPreviewVisual(): void {
    const row = this.currentRows[this.selectedIdx];
    if (this.tab === "sounds") {
      const count = row?.variantCount ?? 1;
      if (this.removeButton) this.removeButton.hidden = row?.sound?.kind !== "local";
      if (this.waveCanvas) this.waveCanvas.hidden = !row?.sound || row.sound.kind === "synth";
      if (this.waveLabelEl)
        this.waveLabelEl.hidden = count > 1 || !row?.sound || row.sound.kind === "synth";
      if (this.variantEl?.parentElement) this.variantEl.parentElement.hidden = count < 2;
      const nextKey = row?.payload ? `${row.payload.name}:${this.selectedVariant}:${count}` : "";
      if (nextKey === this.lastWavePreviewKey) return;
      this.lastWavePreviewKey = nextKey;
      if (row?.payload) {
        this.waveSoundKey = soundToken(row.payload.name, this.selectedVariant);
        if (this.variantEl) this.variantEl.textContent = this.waveSoundKey;
        if (this.waveLabelEl) this.waveLabelEl.textContent = row.payload.name;
      }
      if (!row?.payload) {
        this.waveSoundKey = "";
        this.waveLoading = false;
        this.wavePeaks = null;
        if (this.waveLabelEl) this.waveLabelEl.textContent = "";
      }
      this.drawWaveform();
    } else if (this.pianoKeys.length > 0 && (this.tab === "scales" || this.tab === "chords")) {
      const semis = row?.semis ?? [];
      const rootPc = this.rootIdx;
      let litMask = 0;
      for (let i = 0; i < semis.length; i += 1) litMask |= 1 << ((rootPc + semis[i]) % 12);
      for (let i = 0; i < this.pianoKeys.length; i += 1) {
        const key = this.pianoKeys[i];
        const pc = (PIANO_START_MIDI + i) % 12;
        key.classList.toggle("is-root", pc === rootPc);
        key.classList.toggle("is-lit", (litMask & (1 << pc)) !== 0);
      }
    } else if (this.tab === "docs" && this.docSigEl && this.docSummaryEl && this.docMetaEl) {
      const doc = row?.doc ?? null;
      if (doc === this.lastPreviewDoc) return;
      this.lastPreviewDoc = doc;
      if (this.docBodyEl && this.docScrolled) {
        this.docBodyEl.scrollTop = 0;
        this.docScrolled = false;
      }
      if (!doc) {
        this.docSigEl.textContent = "";
        this.docSummaryEl.textContent =
          "Select a function above to inspect its signature and details.";
        this.docMetaEl.replaceChildren();
        return;
      }
      this.docSigEl.textContent = this.docSignature(doc);
      this.docSummaryEl.textContent =
        doc.description?.trim() || doc.summary || "No description available.";
      this.docMetaEl.replaceChildren();
      if (doc.synonyms && doc.synonyms.length > 0) {
        const syn = document.createElement("span");
        syn.className = "doc-card-aliases";
        syn.textContent = `aliases: ${doc.synonyms.join(", ")}`;
        this.docMetaEl.append(syn);
      }
      if (doc.tags && doc.tags.length > 0) {
        for (const tag of doc.tags) {
          const badge = document.createElement("span");
          badge.className = "doc-card-tag";
          badge.textContent = tag;
          this.docMetaEl.append(badge);
        }
      }
    }
  }

  private renderList(): void {
    const list = this.listEl;
    if (!list) return;
    if (this.selectedRowEl !== null) {
      this.selectedRowEl.classList.remove("is-selected");
      this.selectedRowEl.setAttribute("aria-selected", "false");
      this.selectedRowEl = null;
    }
    this.currentRows = [];
    const q = this.query.trim().toLowerCase();
    const rootName = ROOTS[this.rootIdx];
    const tree = this.tab === "sounds";
    let appendFrag: DocumentFragment | null = null;
    const putRow = (idx: number, title: string, detail: string) => {
      let slot = this.rowPool[idx];
      if (slot === undefined) {
        slot = this.createRowSlot(idx, title, detail);
        this.rowPool.push(slot);
      } else {
        if (slot.title !== title) {
          slot.title = title;
          slot.nameEl.textContent = title;
        }
        if (slot.detail !== detail) {
          slot.detail = detail;
          slot.detEl.textContent = detail;
        }
      }
      const entry = this.currentRows[idx];
      const level = tree ? entry.level : 0;
      if (slot.level !== level) {
        slot.level = level;
        slot.row.setAttribute("role", tree ? "treeitem" : "option");
        if (tree) slot.row.setAttribute("aria-level", String(level));
        else slot.row.removeAttribute("aria-level");
      }
      slot.insBtn.hidden = !!entry.group;
      if (!entry.group) slot.insBtn.setAttribute("aria-label", `Insert ${entry.key}`);
      slot.row.draggable = !entry.group;
      slot.row.classList.toggle("b-group", !!entry.group);
      if (this.canOpen(entry)) slot.row.setAttribute("aria-expanded", String(this.isOpen(entry)));
      else slot.row.removeAttribute("aria-expanded");
      if (idx >= this.visibleCount) slot.row.hidden = false;
      if (idx >= this.attachedCount) {
        appendFrag ??= document.createDocumentFragment();
        appendFrag.append(slot.row);
      }
    };

    if (this.tab === "sounds") {
      const heading = (key: string, title: string, count: number, level: number) => {
        const expanded = this.openGroups.has(key);
        this.currentRows.push({ key, level, group: key });
        putRow(this.currentRows.length - 1, (expanded ? "▾ " : "▸ ") + title, String(count));
        return expanded;
      };
      const add = (sound: SoundRow, family?: string, take?: number) => {
        const { name, count, category, pitched } = sound;
        const key = soundToken(name, take);
        const expand = take === undefined && count > 1;
        const opened = expand && name === this.expandedSound;
        this.currentRows.push({
          key,
          level: (q ? 1 : family ? 3 : 2) + (take === undefined ? 0 : 1),
          sound,
          take,
          variantCount: count,
          payload: { kind: "sound", name, variant: take, pitched },
        });
        const indent = family ? " │ " : "";
        const short =
          family && name.startsWith(`${family}_`) ? name.slice(family.length + 1) : name;
        const marker = expand ? (opened ? "▾ " : "▸ ") : "";
        const label = take === undefined ? indent + marker + short : `${indent} ${key}`;
        const detail = take === undefined && sound.kind !== "synth" ? `(${count})` : "";
        putRow(
          this.currentRows.length - 1,
          label,
          take === undefined && q ? `${detail} ${category}`.trim() : detail,
        );
        if (opened) for (let i = 0; i < count; i++) add(sound, family, i);
      };
      if (q) {
        for (const sound of this.soundRows)
          if (sound.name.toLowerCase().includes(q) || sound.category.includes(q)) add(sound);
      } else {
        for (const [category, items] of groups(this.soundRows, (item) => item.category)) {
          if (!heading(`@${category}`, category, items.length, 1)) continue;
          for (const [prefix, group] of groups(items, (item) => item.name.split("_", 1)[0])) {
            const machine = `@${category}/${prefix}`;
            if (group.length > 1 && !heading(machine, ` ${prefix}`, group.length, 2)) continue;
            for (const item of group) add(item, group.length > 1 ? prefix : undefined);
          }
        }
      }
    } else if (this.tab === "scales") {
      const scales = this.scales;
      const search = this.scaleSearch;
      const normNames = this.scaleNormNames;
      const rootIdx = this.rootIdx;
      let idx = 0;
      for (let i = 0; i < scales.length && idx < 140; i += 1) {
        if (q && !search[i].includes(q)) continue;
        const s = scales[i];
        const normName = normNames[i];
        const key = `${rootName}:${normName}`;
        this.currentRows.push({
          key,
          level: 1,
          payload: { kind: "scale", name: normName, root: rootName },
          semis: s.semis,
        });
        let notesPreview = "";
        for (let j = 0; j < s.semis.length; j += 1) {
          notesPreview += (j > 0 ? " " : "") + ROOTS[(rootIdx + s.semis[j]) % 12];
        }
        putRow(idx++, key, notesPreview);
      }
    } else if (this.tab === "chords") {
      const chords = this.chords;
      const symLow = this.chordSymLower;
      const uniqPcs = this.chordUniquePcs;
      const rootIdx = this.rootIdx;
      const rootLow = rootName.toLowerCase();
      let idx = 0;
      for (let i = 0; i < chords.length && idx < 140; i += 1) {
        if (q && !(rootLow + symLow[i]).includes(q)) continue;
        const c = chords[i];
        const display = c.symbol === "M" ? rootName : `${rootName}${c.symbol}`;
        this.currentRows.push({
          key: display,
          level: 1,
          payload: { kind: "chord", name: c.symbol, root: rootName },
          semis: c.semis,
        });
        const pcs = uniqPcs[i];
        let notesPreview = "";
        for (let j = 0; j < pcs.length; j += 1) {
          notesPreview += (j > 0 ? " " : "") + ROOTS[(rootIdx + pcs[j]) % 12];
        }
        putRow(idx++, display, notesPreview);
      }
    } else {
      const docs = this.docs;
      const search = this.docSearch;
      const { tag, text } = readSearch(q);
      const hidden = this.host.hiddenKinds();
      let idx = 0;
      for (let i = 0; i < docs.length && idx < this.docRows; i += 1) {
        const r = docs[i];
        if (!search[i].includes(text) || !matchesTag(r, tag) || isHidden(r, hidden, tag)) continue;
        this.currentRows.push({
          key: r.name,
          level: 1,
          payload: this.docPayloads[i],
          doc: r,
        });
        putRow(idx++, r.name, r.summary);
      }
    }

    const count = this.currentRows.length;
    if (appendFrag !== null) {
      list.append(appendFrag);
      this.attachedCount = Math.max(this.attachedCount, count);
    }
    for (let i = count; i < this.visibleCount; i += 1) {
      this.rowPool[i].row.hidden = true;
    }
    this.visibleCount = count;
    if (count === 0) {
      if (this.emptyEl === null) {
        const empty = document.createElement("p");
        empty.className = "panel-muted";
        empty.textContent = "No matching items.";
        this.emptyEl = empty;
        list.prepend(empty);
      } else {
        this.emptyEl.hidden = false;
      }
      return;
    }
    if (this.emptyEl !== null) this.emptyEl.hidden = true;
    if (this.selectedIdx >= count) this.selectedIdx = 0;
    if (this.selectedIdx === 0 && this.listScrolled) {
      list.scrollTop = 0;
      this.listScrolled = false;
    }
    this.highlightSelectedRow(false);
  }

  private createRowSlot(idx: number, title: string, detail: string) {
    const row = document.createElement("div");
    row.className = "b-row";
    row.id = `browser-row-${idx}`;
    row.dataset.idx = String(idx);
    row.setAttribute("aria-selected", "false");
    row.draggable = true;

    const nameEl = document.createElement("span");
    nameEl.className = "b-name";
    nameEl.textContent = title;

    const detEl = document.createElement("span");
    detEl.className = "b-det";
    detEl.textContent = detail;

    const insBtn = document.createElement("button");
    insBtn.type = "button";
    insBtn.className = "b-ins";
    insBtn.textContent = "+";
    insBtn.tabIndex = -1;

    row.append(nameEl, detEl, insBtn);
    return { row, nameEl, detEl, insBtn, title, detail, level: -1 };
  }

  private readPalette() {
    if (this.palette !== null) return this.palette;
    const cs = getComputedStyle(document.documentElement);
    const v = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;
    this.palette = {
      track: v("--meter-track", "#242833"),
      low: v("--meter-low", "#70d98b"),
      mid: v("--meter-high", "#ffca28"),
      pk: v("--meter-peak", "#ff6b6b"),
      fader: v("--meter-fader", "#e2e7ef"),
      bg: v("--surface", "#181b22"),
      accent: v("--accent", "#55d6e8"),
      muted: v("--muted", "#5b6371"),
      warn: v("--warn", "#ffca28"),
    };
    return this.palette;
  }

  private drawAuditionMeter(): void {
    const cv = this.meterCanvas;
    const ctx = this.meterCtx;
    if (!cv || !ctx) return;
    const w = cv.width;
    const h = cv.height;
    const segs = 22;
    const lit = Math.round(gainToNorm(this.smoothedPeak) * segs);
    const holdX = Math.round(gainToNorm(this.heldPeak) * (w - 2));
    const holdClip = this.heldPeak > 0.98 ? 1 : 0;
    const thumbX = Math.max(
      1,
      Math.min(w - 3, Math.round(gainToNorm(this.auditionGain) * (w - 3))),
    );
    const key = `${w}:${h}:${lit}:${holdX}:${holdClip}:${thumbX}`;
    if (key === this.lastAudMeterKey) return;
    this.lastAudMeterKey = key;

    const { track, low, mid, pk, fader } = this.readPalette();
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = track;
    ctx.fillRect(0, 2, w, h - 4);

    // Segmented live audition level bar batched by color band (<=3 fills, zero allocations)
    if (lit > 0) {
      const segW = (w - 2) / segs;
      const drawW = Math.max(1, segW - 1);
      const segH = h - 6;
      const midStart = Math.floor(0.65 * segs) + 1;
      const pkStart = Math.floor(0.85 * segs) + 1;
      const drawBand = (from: number, to: number, col: string) => {
        if (to <= from) return;
        ctx.fillStyle = col;
        ctx.beginPath();
        for (let i = from; i < to; i += 1) ctx.rect(1 + i * segW, 3, drawW, segH);
        ctx.fill();
      };
      drawBand(0, Math.min(lit, midStart), low);
      drawBand(midStart, Math.min(lit, pkStart), mid);
      drawBand(pkStart, lit, pk);
    }

    // Peak hold tick
    if (holdX > 1) {
      ctx.fillStyle = holdClip !== 0 ? pk : fader;
      ctx.fillRect(holdX, 2, 1.5, h - 4);
    }

    // Audition gain fader thumb
    ctx.fillStyle = fader;
    ctx.fillRect(thumbX, 0, 2.5, h);
  }

  private drawWaveform(): void {
    const cv = this.waveCanvas;
    const ctx = this.waveCtx;
    if (!cv || !ctx) return;
    const w = cv.width;
    const h = cv.height;
    const { bg, accent, muted, warn } = this.readPalette();

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = muted;
    ctx.globalAlpha = 0.35;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const peaks = this.wavePeaks;
    if (!peaks || peaks.length === 0) {
      ctx.fillStyle = muted;
      ctx.font = "10px ui-monospace, monospace";
      const label = this.waveLoading
        ? `loading ${this.waveSoundKey || "sample"}...`
        : "select sample to preview waveform";
      ctx.fillText(label, 8, h / 2 + 3);
      return;
    }

    const barW = w / peaks.length;
    const drawW = Math.max(1, barW - 0.5);
    const halfH = h * 0.5;
    const ampScale = (h * 0.45) / 255;
    ctx.fillStyle = accent;
    ctx.beginPath();
    for (let i = 0; i < peaks.length; i += 1) {
      const amp = peaks[i] * ampScale;
      ctx.rect(i * barW, halfH - amp, drawW, Math.max(1, amp * 2));
    }
    ctx.fill();

    // Playhead sweep
    if (this.waveDuration > 0) {
      const elapsed = (performance.now() - this.wavePlayStart) / 1000;
      if (elapsed >= 0 && elapsed <= this.waveDuration) {
        const px = (elapsed / this.waveDuration) * w;
        ctx.fillStyle = warn;
        ctx.fillRect(px, 0, 1.5, h);
      }
    }
  }
}
