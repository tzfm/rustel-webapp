// S-Tier Interactive Studio Browser:
// - 4 Tabs: Sounds (:0..N variants + default packs + 128 GM + synths + local), Scales, Chords, Docs
// - Real Rustel WASM Auditioning (works both playing and stopped!)
// - Sticky Live Audition Peak Volume Meter + Draggable Gain Fader + Auto toggle + Replay/Stop
// - Interactive 2-Octave Clickable Piano (Scales/Chords) & 96-Bin Sample Waveform (Sounds)
// - Full keyboard navigation (Up/Down/Left/Right/Space/Enter/Shift+Enter) + Exact-Caret Drag-and-Drop

import type { SampleCatalogEntry, SampleCategory } from "../protocol.ts";
import { INSERT_MIME, type InsertPayload } from "./insert.ts";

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
  getLocalSounds(): readonly string[];
  onAudition(req: AuditionReq): void;
  onAuditionStop(): void;
  onAuditionGain(gain: number): void;
  onFetchSampleCatalog(): Promise<SampleCatalogEntry[]>;
  onLoadCatalog?: () => Promise<{
    refs: readonly RefItem[];
    scales: readonly TheoryScale[];
    chords: readonly TheoryChord[];
  }>;
  onInsertItem(item: InsertPayload, keepFocus: boolean): void;
  onUploadFiles(files: FileList): void;
  onClearSamples(): void;
  onRemoveLocalSample?(sound: string): void;
  onOpenSampleSources?(): void;
}

const ROOTS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
const ROOT_MIDI_BASE = 60; // C4
const PIANO_START_MIDI = 48; // C3
const PIANO_KEYS = 24; // C3..B4
const DEFAULT_AUDITION_GAIN = 0.85;
const BLACK_PCS = new Set([1, 3, 6, 8, 10]);

export const BUILTIN_SYNTHS: readonly string[] = [
  "sine",
  "sawtooth",
  "square",
  "triangle",
  "supersaw",
  "pulse",
  "sbd",
  "white",
  "pink",
  "brown",
  "blue",
  "crackle",
  "z_sine",
  "z_sawtooth",
  "z_square",
  "z_triangle",
  "z_noise",
  "z_tan",
  "zzfx",
  "bytebeat",
];

const FALLBACK_DRUMS: readonly string[] = [
  "bd",
  "sd",
  "hh",
  "cp",
  "oh",
  "cb",
  "cr",
  "lt",
  "mt",
  "ht",
  "rim",
  "perc",
  "808bd",
  "808sd",
  "808hc",
  "808oh",
  "808cy",
  "909",
  "piano",
  "casio",
  "arpy",
  "pluck",
  "bass",
  "gtr",
];

const PREVIEW_SYNTHS: readonly [string, string][] = [
  ["triangle", "tri"],
  ["gm_piano", "piano"],
  ["sawtooth", "saw"],
  ["sine", "sine"],
  ["supersaw", "ssaw"],
  ["gm_epiano1", "epiano"],
];

const UNPITCHED_SYNTHS = new Set(["white", "pink", "brown", "blue", "crackle", "sbd"]);

const CATEGORY_ORDER: readonly SampleCategory[] = [
  "mine",
  "score",
  "synth",
  "drums",
  "percussion",
  "piano",
  "orchestra",
  "wavetable",
  "dirt",
  "gm",
  "other",
];

interface SoundRow {
  name: string;
  low: string;
  search: string;
  detail: string;
  count: number;
  kind: "local" | "synth" | "sample" | "gm";
  category: SampleCategory;
  pitched: boolean;
}

function gainToNorm(gain: number): number {
  if (gain <= 1e-4) return 0;
  const db = Math.max(-36, Math.min(6, 20 * Math.log10(gain)));
  return (db + 36) / 42;
}

function normToGain(norm: number): number {
  const n = Math.max(0, Math.min(1, norm));
  if (n <= 0.005) return 0;
  const db = -36 + n * 42;
  return 10 ** (db / 20);
}

function fmtDb(gain: number): string {
  if (gain <= 1e-4) return "-inf";
  const db = 20 * Math.log10(gain);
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
  private lastCatalog: SampleCatalogEntry[] = [];
  private catalogLoaded = false;
  private catalogLoading = false;
  private collapsedCats = new Set<string>(["orchestra", "wavetable", "gm", "other"]);
  private expandedFamilies = new Set<string>();
  private renderedSoundRows: HTMLDivElement[] = [];
  private groupedSoundDom = false;
  private scales: readonly TheoryScale[] = [];
  private scaleSearch: string[] = [];
  private scaleNormNames: string[] = [];
  private chords: readonly TheoryChord[] = [];
  private chordSymLower: string[] = [];
  private chordUniquePcs: number[][] = [];
  private theoryLoaded = false;
  private docs: RefItem[] = [];
  private docSearch: string[] = [];
  private docSigs: string[] = [];
  private docsLoaded = false;
  private catalogDataLoading = false;
  private focusedDoc: RefItem | null = null;

  private selectedIdx = 0;
  private selectedVariant = 0;
  private currentRows: {
    key: string;
    payload: InsertPayload;
    sound?: SoundRow;
    variantCount?: number;
    semis?: number[];
    doc?: RefItem;
  }[] = [];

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
    isDoc: boolean;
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
    this.rebuildSoundRows(null);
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

  openDoc(item: RefItem | null, fallbackQuery = ""): void {
    this.tab = "docs";
    this.savePrefs();
    this.focusedDoc = item;
    this.query = item ? "" : fallbackQuery;
    this.selectedIdx = 0;
    this.selectedVariant = 0;
    if (this.container) this.render();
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
    if (this.gainLabel) this.gainLabel.textContent = fmtDb(gain);
    this.host.onAuditionGain(gain);
    this.drawAuditionMeter();
  }

  onSoundsUpdated(catalog?: SampleCatalogEntry[]): void {
    if (catalog !== undefined && catalog.length > 0) {
      this.lastCatalog = catalog;
      this.catalogLoaded = true;
    }
    this.rebuildSoundRows(this.lastCatalog);
    if (this.container && this.tab === "sounds") this.renderList();
  }

  refreshCatalog(): void {
    if (this.catalogLoading) return;
    this.catalogLoading = true;
    void this.host
      .onFetchSampleCatalog()
      .then((entries) => {
        this.catalogLoading = false;
        if (entries.length > 0) {
          this.lastCatalog = entries;
          this.catalogLoaded = true;
        }
        this.rebuildSoundRows(this.lastCatalog);
        if (this.container && this.tab === "sounds") this.renderList();
      })
      .catch(() => {
        this.catalogLoading = false;
      });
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
    this.chordUniquePcs = chords.map((c) => {
      const seen = new Uint8Array(12);
      const out: number[] = [];
      for (let i = 0; i < c.semis.length; i += 1) {
        const pc = ((c.semis[i] % 12) + 12) % 12;
        if (seen[pc] === 0) {
          seen[pc] = 1;
          out.push(pc);
        }
      }
      return out;
    });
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
    this.docSigs = this.docs.map((r) => this.docSignature(r));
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
    if (!this.catalogLoaded && !this.catalogLoading) {
      this.refreshCatalog();
    }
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
          if (this.container && this.tab === "docs") {
            this.renderList();
            this.syncPreviewVisual();
          }
        })
        .catch(() => undefined);
    }
  }

  private rebuildSoundRows(catalog: readonly SampleCatalogEntry[] | null): void {
    const rows: SoundRow[] = [];
    const seen = new Set<string>();
    const localCounts = new Map<string, number>();
    if (catalog) {
      for (const item of catalog) {
        if (item.kind === "local" || item.origin === "local") {
          localCounts.set(item.name.toLowerCase(), Math.max(1, item.shownCount ?? item.count));
        }
      }
    }
    for (const local of this.host.getLocalSounds()) {
      const low = local.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      const count = localCounts.get(low) ?? 1;
      rows.push({
        name: local,
        low,
        search: `${low}\0local\0mine`,
        detail: count > 1 ? `×${count}` : "local",
        count,
        kind: "local",
        category: "mine",
        pitched: false,
      });
    }
    if (catalog !== null && catalog.length > 0) {
      for (const item of catalog) {
        const low = item.name.toLowerCase();
        if (seen.has(low)) continue;
        seen.add(low);
        const kind = item.kind === "local" ? "local" : item.kind === "gm" ? "gm" : "sample";
        const count = Math.max(1, item.shownCount ?? item.count);
        const category: SampleCategory =
          item.category ?? (kind === "local" ? "mine" : kind === "gm" ? "gm" : "other");
        rows.push({
          name: item.name,
          low,
          search: `${low}\0${kind}\0${category}${item.import ? `\0${item.import.toLowerCase()}` : ""}`,
          detail: count > 1 ? `×${count}` : kind === "local" ? "local" : category,
          count,
          kind,
          category,
          pitched:
            item.pitched ?? (item.kind === "gm" || item.name === "piano" || item.name === "arpy"),
        });
      }
    }
    for (const synth of BUILTIN_SYNTHS) {
      const low = synth.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      rows.push({
        name: synth,
        low,
        search: `${low}\0synth`,
        detail: "synth",
        count: 1,
        kind: "synth",
        category: "synth",
        pitched: !UNPITCHED_SYNTHS.has(synth),
      });
    }
    if (!catalog || catalog.length === 0) {
      for (const d of FALLBACK_DRUMS) {
        const low = d.toLowerCase();
        if (seen.has(low)) continue;
        seen.add(low);
        rows.push({
          name: d,
          low,
          search: `${low}\0sample`,
          detail: "sample",
          count: 1,
          kind: "sample",
          category: d === "piano" ? "piano" : d === "casio" ? "dirt" : "drums",
          pitched: d === "piano" || d === "arpy" || d === "pluck" || d === "gtr" || d === "bass",
        });
      }
    }
    this.soundRows = rows;
  }

  render(): void {
    const root = this.container;
    if (!root) return;
    root.replaceChildren();

    const wrap = document.createElement("div");
    wrap.className = "browser-wrap";
    wrap.tabIndex = 0;

    // 1. 4-Tab Bar (Sounds | Scales | Chords | Docs)
    const tabBar = document.createElement("div");
    tabBar.className = "sub-tabs browser-tabs";
    for (const [id, label] of [
      ["sounds", "Sounds"],
      ["scales", "Scales"],
      ["chords", "Chords"],
      ["docs", "Docs"],
    ] as const) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sub-tab";
      b.textContent = label;
      b.setAttribute("aria-pressed", String(this.tab === id));
      b.addEventListener("click", () => {
        this.tab = id;
        this.focusedDoc = null;
        this.savePrefs();
        this.query = "";
        this.selectedIdx = 0;
        this.selectedVariant = 0;
        this.render();
      });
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
    autoBtn.type = "button";
    autoBtn.className = "tui-btn";
    autoBtn.textContent = "auto";
    autoBtn.title = "Auto-preview on select";
    autoBtn.setAttribute("aria-pressed", String(this.autoPreview));
    autoBtn.addEventListener("click", () => {
      this.autoPreview = !this.autoPreview;
      this.savePrefs();
      autoBtn.setAttribute("aria-pressed", String(this.autoPreview));
    });

    const meterCv = document.createElement("canvas");
    meterCv.className = "aud-meter";
    meterCv.width = 110;
    meterCv.height = 14;
    meterCv.title = "Audition volume meter & gain fader · drag or scroll · double-click for 0dB";
    this.meterCanvas = meterCv;
    this.meterCtx = meterCv.getContext("2d");

    const dbEl = document.createElement("span");
    this.gainLabel = dbEl;
    dbEl.className = "aud-db";
    dbEl.textContent = fmtDb(this.auditionGain);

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

      const fileLabel = document.createElement("label");
      fileLabel.className = "file-btn";
      fileLabel.textContent = "+ Audio";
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
      fileLabel.append(fileInput);

      const folderLabel = document.createElement("label");
      folderLabel.className = "file-btn";
      folderLabel.textContent = "+ Folder";
      folderLabel.title = "Import a folder of audio samples";
      const folderInput = document.createElement("input");
      folderInput.type = "file";
      folderInput.multiple = true;
      folderInput.hidden = true;
      folderInput.setAttribute("webkitdirectory", "");
      folderInput.addEventListener("change", () => {
        if (folderInput.files && folderInput.files.length > 0) {
          this.host.onUploadFiles(folderInput.files);
          folderInput.value = "";
        }
      });
      folderLabel.append(folderInput);

      const srcBtn = document.createElement("button");
      srcBtn.type = "button";
      srcBtn.className = "tui-act";
      srcBtn.textContent = "sources";
      srcBtn.title = "Manage sample lists and cache";
      srcBtn.addEventListener("click", () => this.host.onOpenSampleSources?.());

      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "tui-act";
      clearBtn.textContent = "clear";
      clearBtn.title = "Clear cached remote samples";
      clearBtn.addEventListener("click", () => this.host.onClearSamples());

      const varWrap = document.createElement("div");
      varWrap.className = "var-stepper";
      const prevV = document.createElement("button");
      prevV.type = "button";
      prevV.className = "tui-act";
      prevV.textContent = "◀";
      prevV.title = "Previous variant (Left Arrow)";
      prevV.setAttribute("aria-label", "Previous variant");
      prevV.addEventListener("click", () => this.stepVariant(-1));
      const vLbl = document.createElement("span");
      vLbl.className = "var-lbl";
      vLbl.textContent = ":0";
      this.variantEl = vLbl;
      const nextV = document.createElement("button");
      nextV.type = "button";
      nextV.className = "tui-act";
      nextV.textContent = "▶";
      nextV.title = "Next variant (Right Arrow)";
      nextV.setAttribute("aria-label", "Next variant");
      nextV.addEventListener("click", () => this.stepVariant(1));
      varWrap.append(prevV, vLbl, nextV);

      topRow.append(fileLabel, folderLabel, srcBtn, clearBtn, varWrap);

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
      piano.title = "Click or glide across keys to audition notes";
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
      piano.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".pk");
        if (!btn) return;
        e.preventDefault();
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
        if (doc) this.openDoc(doc);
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
            : "Filter functions & controls...";
    search.value = this.query;
    search.addEventListener("input", () => {
      this.query = search.value;
      this.selectedIdx = 0;
      this.selectedVariant = 0;
      this.renderList();
      this.syncPreviewVisual();
    });

    // 5. Scrollable List with event delegation (3 listeners instead of 4 per row)
    const list = document.createElement("div");
    list.className = "browser-list";
    list.setAttribute("role", "listbox");
    list.addEventListener("click", (e) => {
      const target = e.target as HTMLElement | null;
      const secBtn = target?.closest<HTMLElement>(".b-sec");
      if (secBtn?.dataset.cat) {
        const cat = secBtn.dataset.cat;
        if (this.collapsedCats.has(cat)) this.collapsedCats.delete(cat);
        else this.collapsedCats.add(cat);
        this.renderList();
        return;
      }
      const famBtn = target?.closest<HTMLElement>(".b-fam");
      if (famBtn?.dataset.fam) {
        const fam = famBtn.dataset.fam;
        if (this.expandedFamilies.has(fam)) this.expandedFamilies.delete(fam);
        else this.expandedFamilies.add(fam);
        this.renderList();
        return;
      }
      const rowEl = target?.closest<HTMLElement>(".b-row");
      if (!rowEl) return;
      const idx = Number(rowEl.dataset.idx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= this.currentRows.length) return;
      if (target?.closest(".b-del")) {
        e.stopPropagation();
        const sound = this.currentRows[idx]?.sound?.name;
        if (sound) this.host.onRemoveLocalSample?.(sound);
        return;
      }
      if (target?.closest(".b-ins")) {
        e.stopPropagation();
        this.selectedIdx = idx;
        this.highlightSelectedRow();
        this.insertSelected(e.shiftKey);
        return;
      }
      this.selectedIdx = idx;
      this.selectedVariant = 0;
      this.highlightSelectedRow();
      this.syncPreviewVisual();
      if (this.autoPreview) this.auditionRow(idx);
    });
    list.addEventListener("dblclick", (e) => {
      const rowEl = (e.target as HTMLElement | null)?.closest<HTMLElement>(".b-row");
      if (!rowEl) return;
      const idx = Number(rowEl.dataset.idx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= this.currentRows.length) return;
      this.selectedIdx = idx;
      this.insertSelected(false);
    });
    list.addEventListener("dragstart", (e) => {
      const rowEl = (e.target as HTMLElement | null)?.closest<HTMLElement>(".b-row");
      if (!rowEl) return;
      const idx = Number(rowEl.dataset.idx);
      const entry = this.currentRows[idx];
      if (!entry) return;
      this.selectedIdx = idx;
      this.highlightSelectedRow();
      const sendPayload: InsertPayload = { ...entry.payload };
      if (sendPayload.kind === "sound") sendPayload.variant = this.selectedVariant;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "copy";
        e.dataTransfer.setData(INSERT_MIME, JSON.stringify(sendPayload));
        e.dataTransfer.setData("text/plain", entry.key);
        const ghost = document.createElement("div");
        ghost.className = "b-drag-ghost";
        const suffix =
          sendPayload.kind === "sound" && (sendPayload.variant ?? 0) > 0
            ? `:${sendPayload.variant}`
            : "";
        ghost.textContent = `${entry.key}${suffix}`;
        document.body.append(ghost);
        e.dataTransfer.setDragImage(ghost, 12, 10);
        requestAnimationFrame(() => ghost.remove());
      }
    });
    list.addEventListener(
      "scroll",
      () => {
        this.listScrolled = list.scrollTop > 0;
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
    this.groupedSoundDom = false;
    this.renderedSoundRows = [];
    this.listScrolled = false;
    this.docScrolled = false;
    this.lastPreviewDoc = undefined;
    this.lastWavePreviewKey = "";
    this.emptyEl = null;

    // 6. Keyboard Navigation Hint Bar
    const hint = document.createElement("div");
    hint.className = "knob-hint";
    hint.textContent =
      this.tab === "docs"
        ? "↑↓ select · Enter insert · Drag onto editor"
        : "↑↓ audition · ←→ var/root · Space replay · Enter insert · Drag to code";

    // Keyboard shortcuts on browser wrap (works even while search input is focused!)
    wrap.addEventListener("keydown", (e) => {
      if (this.tab === "docs" && this.focusedDoc !== null) {
        if (e.key === "Backspace" || e.key === "ArrowLeft") {
          e.preventDefault();
          this.focusedDoc = null;
          this.render();
        } else if (e.key === "Enter") {
          e.preventDefault();
          this.insertDocItem(this.focusedDoc, e.shiftKey);
        }
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.moveSelection(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        this.moveSelection(-1);
      } else if (e.key === "ArrowRight" && document.activeElement !== search) {
        e.preventDefault();
        if (this.tab === "sounds") this.stepVariant(1);
        else if (this.tab === "scales" || this.tab === "chords") this.stepRoot(1);
        else if (this.tab === "docs") {
          const doc = this.currentRows[this.selectedIdx]?.doc;
          if (doc) this.openDoc(doc);
        }
      } else if (e.key === "ArrowLeft" && document.activeElement !== search) {
        e.preventDefault();
        if (this.tab === "sounds") this.stepVariant(-1);
        else if (this.tab === "scales" || this.tab === "chords") this.stepRoot(-1);
      } else if (e.key === " " && document.activeElement !== search) {
        e.preventDefault();
        this.auditionSelected();
      } else if (e.key === "Enter") {
        e.preventDefault();
        this.insertSelected(e.shiftKey);
      }
    });

    wrap.append(tabBar);
    if (this.tab === "docs" && this.focusedDoc !== null) {
      wrap.append(this.buildDocDetail(this.focusedDoc));
      const detailHint = document.createElement("div");
      detailHint.className = "knob-hint";
      detailHint.textContent = "Backspace all docs · Enter insert · Ctrl+D close";
      wrap.append(detailHint);
      root.append(wrap);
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
  }

  private docSignature(doc: RefItem): string {
    if (doc.valueOnly) return doc.name;
    const names = doc.params ?? doc.paramDocs?.map((p) => p.name);
    const params = names?.length ? names.join(", ") : "";
    return `${doc.name}(${params})`;
  }

  private insertDocItem(doc: RefItem, keepFocus: boolean): void {
    const snippet = this.docSignature(doc);
    this.host.onInsertItem({ kind: "doc", name: doc.name, snippet }, keepFocus);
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
    backBtn.addEventListener("click", () => {
      this.focusedDoc = null;
      this.render();
    });

    const sigEl = document.createElement("code");
    sigEl.className = "doc-card-sig";
    sigEl.textContent = this.docSignature(doc);

    const insBtn = document.createElement("button");
    insBtn.type = "button";
    insBtn.className = "tui-act";
    insBtn.textContent = "+ insert";
    insBtn.title = "Insert into editor (Enter)";
    insBtn.addEventListener("click", () => this.insertDocItem(doc, false));

    head.append(backBtn, sigEl, insBtn);

    const body = document.createElement("div");
    body.className = "doc-detail-body";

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

  private moveSelection(delta: number): void {
    const len = this.currentRows.length;
    if (len === 0) return;
    this.selectedIdx = (this.selectedIdx + delta + len) % len;
    this.selectedVariant = 0;
    this.highlightSelectedRow(true);
    this.syncPreviewVisual();
    if (this.autoPreview) this.auditionSelected();
  }

  private stepVariant(delta: number): void {
    const row = this.currentRows[this.selectedIdx];
    const count = row?.variantCount ?? 1;
    if (count <= 1) return;
    this.selectedVariant = (this.selectedVariant + delta + count) % count;
    if (row.payload.kind === "sound") row.payload.variant = this.selectedVariant;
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

  private auditionRow(idx: number): void {
    const row = this.currentRows[idx];
    if (!row) return;
    if (row.sound !== undefined) {
      const s = row.sound;
      const v = idx === this.selectedIdx ? this.selectedVariant : 0;
      this.waveSoundKey = `${s.name}:${v}`;
      this.wavePeaks = null;
      this.waveLoading = s.kind === "sample" || s.kind === "gm";
      this.wavePlayStart = performance.now();
      this.drawWaveform();
      this.auditionSound(s, v);
    } else if (row.semis && (row.payload.kind === "scale" || row.payload.kind === "chord")) {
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

  private auditionSelected(): void {
    this.auditionRow(this.selectedIdx);
  }

  private insertSelected(keepFocus: boolean): void {
    const row = this.currentRows[this.selectedIdx];
    if (!row) return;
    const payload: InsertPayload = { ...row.payload };
    if (payload.kind === "sound") payload.variant = this.selectedVariant;
    this.host.onInsertItem(payload, keepFocus);
  }

  private highlightSelectedRow(scroll = false): void {
    if (!this.listEl) return;
    const prev = this.selectedRowEl;
    const next = this.groupedSoundDom
      ? (this.renderedSoundRows[this.selectedIdx] ?? null)
      : this.selectedIdx >= 0 && this.selectedIdx < this.visibleCount
        ? (this.rowPool[this.selectedIdx]?.row ?? null)
        : null;
    if (prev !== null && prev !== next) {
      prev.classList.remove("is-selected");
      prev.setAttribute("aria-selected", "false");
    }
    this.selectedRowEl = next;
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
      const nextKey = row ? `${row.payload.name}:${this.selectedVariant}:${count}` : "";
      if (nextKey === this.lastWavePreviewKey) return;
      this.lastWavePreviewKey = nextKey;
      if (this.variantEl) {
        this.variantEl.textContent = count > 1 ? `:${this.selectedVariant} / ${count}` : ":0";
      }
      if (row) {
        this.waveSoundKey = `${row.payload.name}:${this.selectedVariant}`;
        if (this.waveLabelEl) {
          const suffix = this.selectedVariant > 0 ? `:${this.selectedVariant}` : "";
          this.waveLabelEl.textContent = `${row.payload.name}${suffix}`;
        }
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
    const isDoc = this.tab === "docs";
    let appendFrag: DocumentFragment | null = null;
    const putRow = (idx: number, title: string, detail: string) => {
      let slot = this.rowPool[idx];
      if (slot === undefined) {
        slot = this.createRowSlot(idx, title, detail, isDoc);
        this.rowPool.push(slot);
      } else {
        if (slot.title !== title) {
          slot.title = title;
          slot.nameEl.textContent = title;
          slot.insBtn.setAttribute("aria-label", `Insert ${title}`);
        }
        if (slot.detail !== detail) {
          slot.detail = detail;
          slot.detEl.textContent = detail;
        }
        if (slot.isDoc !== isDoc) {
          slot.isDoc = isDoc;
        }
      }
      if (idx >= this.visibleCount) slot.row.hidden = false;
      if (idx >= this.attachedCount) {
        appendFrag ??= document.createDocumentFragment();
        appendFrag.append(slot.row);
      }
    };

    if (this.tab === "sounds") {
      this.renderSoundsList(list, q);
      return;
    }
    if (this.groupedSoundDom) {
      list.replaceChildren();
      this.groupedSoundDom = false;
      this.renderedSoundRows = [];
      this.attachedCount = 0;
      this.visibleCount = 0;
      this.emptyEl = null;
    }
    if (this.tab === "scales") {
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
      const sigs = this.docSigs;
      let idx = 0;
      for (let i = 0; i < docs.length && idx < 160; i += 1) {
        if (q && !search[i].includes(q)) continue;
        const r = docs[i];
        this.currentRows.push({
          key: r.name,
          payload: { kind: "doc", name: r.name, snippet: sigs[i] },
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

  private renderSoundsList(list: HTMLElement, q: string): void {
    this.groupedSoundDom = true;
    this.renderedSoundRows = [];
    this.attachedCount = 0;
    this.visibleCount = 0;
    this.emptyEl = null;
    const frag = document.createDocumentFragment();
    const canRemove = this.host.onRemoveLocalSample !== undefined;

    const addSoundRow = (s: SoundRow, indented = false) => {
      const idx = this.currentRows.length;
      this.currentRows.push({
        key: s.name,
        payload: { kind: "sound", name: s.name, variant: 0, pitched: s.pitched },
        sound: s,
        variantCount: s.count,
      });
      const row = document.createElement("div");
      row.className = indented ? "b-row is-child" : "b-row";
      row.dataset.idx = String(idx);
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", "false");
      row.draggable = true;

      const nameEl = document.createElement("span");
      nameEl.className = "b-name";
      nameEl.textContent = s.name;

      const detEl = document.createElement("span");
      detEl.className = "b-det";
      detEl.textContent = s.detail;

      row.append(nameEl, detEl);
      if (s.kind === "local" && canRemove) {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "b-del";
        delBtn.textContent = "×";
        delBtn.title = `Remove local bank ${s.name}`;
        delBtn.setAttribute("aria-label", `Remove ${s.name}`);
        row.append(delBtn);
      }
      const insBtn = document.createElement("button");
      insBtn.type = "button";
      insBtn.className = "b-ins";
      insBtn.textContent = "+";
      insBtn.setAttribute("aria-label", `Insert ${s.name}`);
      row.append(insBtn);
      this.renderedSoundRows.push(row);
      frag.append(row);
    };

    if (q) {
      const matches: { s: SoundRow; rank: number }[] = [];
      for (const s of this.soundRows) {
        if (!s.search.includes(q)) continue;
        const rank = s.low === q ? 0 : s.low.startsWith(q) ? 1 : s.low.includes(q) ? 2 : 3;
        matches.push({ s, rank });
      }
      matches.sort(
        (a, b) => a.rank - b.rank || (a.s.low < b.s.low ? -1 : a.s.low > b.s.low ? 1 : 0),
      );
      for (const { s } of matches) addSoundRow(s);
    } else {
      const byCat = new Map<SampleCategory, SoundRow[]>();
      for (const s of this.soundRows) {
        const arr = byCat.get(s.category) ?? [];
        arr.push(s);
        byCat.set(s.category, arr);
      }
      for (const cat of CATEGORY_ORDER) {
        const items = byCat.get(cat);
        if (!items || items.length === 0) continue;
        const collapsed = this.collapsedCats.has(cat);
        const sec = document.createElement("button");
        sec.type = "button";
        sec.className = "b-sec";
        sec.dataset.cat = cat;
        sec.setAttribute("aria-expanded", String(!collapsed));
        sec.textContent = `${collapsed ? "▸" : "▾"} ${cat} (${items.length})`;
        frag.append(sec);
        if (collapsed) continue;

        if (cat === "gm" || cat === "synth") {
          for (const s of items) addSoundRow(s);
          continue;
        }
        const famCounts = new Map<string, number>();
        for (const s of items) {
          const sep = s.name.indexOf("_");
          if (sep > 0) {
            const p = s.low.slice(0, sep);
            if (p !== "gm") famCounts.set(p, (famCounts.get(p) ?? 0) + 1);
          }
        }
        const famGroups = new Map<string, { label: string; rows: SoundRow[] }>();
        const singles: SoundRow[] = [];
        for (const s of items) {
          const sep = s.name.indexOf("_");
          const p = sep > 0 ? s.low.slice(0, sep) : "";
          if (p && (famCounts.get(p) ?? 0) > 1) {
            let g = famGroups.get(p);
            if (!g) {
              g = { label: s.name.slice(0, sep), rows: [] };
              famGroups.set(p, g);
            }
            g.rows.push(s);
          } else {
            singles.push(s);
          }
        }
        for (const s of singles) addSoundRow(s);
        for (const [p, g] of famGroups) {
          const famKey = `${cat}:${p}`;
          const open = this.expandedFamilies.has(famKey);
          const fam = document.createElement("button");
          fam.type = "button";
          fam.className = "b-fam";
          fam.dataset.fam = famKey;
          fam.setAttribute("aria-expanded", String(open));
          fam.textContent = `${open ? "▾" : "▸"} ${g.label} (${g.rows.length})`;
          frag.append(fam);
          if (open) {
            for (const s of g.rows) addSoundRow(s, true);
          }
        }
      }
    }

    list.replaceChildren(frag);
    const count = this.currentRows.length;
    if (count === 0 && q) {
      const empty = document.createElement("p");
      empty.className = "panel-muted";
      empty.textContent = "No matching sounds.";
      list.append(empty);
      return;
    }
    if (this.selectedIdx >= count) this.selectedIdx = 0;
    if (this.selectedIdx === 0 && this.listScrolled && q) {
      list.scrollTop = 0;
      this.listScrolled = false;
    }
    this.highlightSelectedRow(false);
  }

  private createRowSlot(idx: number, title: string, detail: string, isDoc: boolean) {
    const row = document.createElement("div");
    row.className = "b-row";
    row.dataset.idx = String(idx);
    row.setAttribute("role", "option");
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
    insBtn.setAttribute("aria-label", `Insert ${title}`);

    row.append(nameEl, detEl, insBtn);
    return { row, nameEl, detEl, insBtn, title, detail, isDoc };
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
