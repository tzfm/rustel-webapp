// Lazy-loaded S-Tier Workstation Controller:
// - Strict-CSP adoptedStyleSheets dynamic panel sizing (zero inline style="...")
// - Pointer-capture resizable splitters on EVERY panel (side dock, bottom dock, viz bar, split-tree)
// - VS Code-style binary split-tree with 5-zone drag-to-split & tab reordering
// - Dock drag-out (side/bottom headers -> split-tree) & drag-in
// - Activity rail, 1-click Layout Presets (Code / Studio / Visual / Live), and localStorage persistence

import type { Editor } from "./editor.ts";
import { formatScore } from "./format.ts";
import {
  endExternalDrag,
  isTabDragEvent,
  readDraggedTab,
  SplitDock,
  startExternalPanelDrag,
  type TabMeta,
} from "./layout/dock.ts";
import {
  DEFAULT_BOTTOM_HEIGHT,
  DEFAULT_SIDE_WIDTH,
  DEFAULT_VIZ_HEIGHT,
  type LayoutPresetId,
  loadLayout,
  type PersistedBottomPanel,
  type PersistedLayout,
  type PersistedSidePanel,
  saveLayout,
} from "./layout/presets.ts";
import { attachSplitter } from "./layout/resize.ts";
import { LayoutStyleSheet } from "./layout/sheets.ts";
import {
  allTabs,
  findLeaf,
  findTab,
  type LayoutNode,
  type LayoutTab,
  nextVisualsTab,
  type PanelTabId,
  panelTab,
  reconcileScenes,
  removeTab,
  sceneTab,
} from "./layout/tree.ts";
import type { FormatMode, ScoreLanguage } from "./share.ts";

export type { LayoutPresetId, PanelTabId };

export const PANEL_TITLES: Record<PanelTabId, string> = {
  reference: "browser",
  knobs: "knobs",
  outline: "outline",
  examples: "examples",
  mixer: "mixer",
  problems: "problems",
  log: "log",
  memory: "memory",
  midi: "midi",
  visuals: "visuals",
};

const SIDE_PANELS = new Set<PanelTabId>(["reference", "knobs", "outline"]);
const BOTTOM_PANELS = new Set<PanelTabId>([
  "mixer",
  "memory",
  "examples",
  "midi",
  "problems",
  "log",
]);

export interface WorkstationHost {
  splitRoot: HTMLElement;
  stageWrap: HTMLElement;
  vizCanvas: HTMLCanvasElement;
  vizSplitter: HTMLElement;
  sideDock: HTMLElement;
  sideHead: HTMLElement;
  sideSplitter: HTMLElement;
  bottomDock: HTMLElement;
  bottomHead: HTMLElement;
  bottomSplitter: HTMLElement;
  activityRail: HTMLElement;
  presetBar: HTMLElement;
  getScenes(): readonly {
    id: number;
    name: string;
    text: string;
    savedText: string;
    rewind?: boolean;
    lang?: ScoreLanguage;
  }[];
  getActiveSceneId(): number;
  getPlayingSceneId(): number | null;
  onPrimarySceneChanged?(sceneId: number | null): void;
  isPlaying(): boolean;
  getEditor?(): Editor | undefined;
  onPlay?(rewind?: boolean): void;
  onStop?(): void;
  onToast?(text: string): void;
  getSidePanel(): string;
  getBottomPanel(): string;
  onActivateScene(sceneId: number): void;
  onCloseScene(sceneId: number): void;
  onNewScene(): void;
  onRenameScene(sceneId: number): void;
  onToggleSide(panel: "closed" | "knobs" | "outline" | "reference"): void | Promise<void>;
  onToggleBottom(
    panel: "closed" | "mixer" | "memory" | "examples" | "midi" | "problems" | "log",
  ): void | Promise<void>;
  onOpenVizMode(): void;
  onOpenSettings(): void;
  onAction?(id: string): void;
  getAutoEval?(): boolean;
  getFormatMode?(): FormatMode;
  onSetFormatMode?(mode: FormatMode): void;
  getLaneControls?(): boolean;
  onLaneControl?(action: "mute" | "solo" | "clear", lane?: number, value?: number): void;
  onLaneChanged?(): void;
  modalHost?: HTMLElement;
  dropBanner?: HTMLElement;
  onCloseModal?(): void;
  onCloseMenu?(): void;
  onEscapeZen?(): boolean;
  onDropFiles?(files: FileList): void;
  mountSecondaryScene(sceneId: number, host: HTMLElement): () => void;
  mountPanelTab(panelId: PanelTabId, host: HTMLElement, tabId: string): () => void;
  getVisualsTabLabel?(tabId: string): string;
}

export interface ScoreLaneInfo {
  index: number;
  label: string;
  line: number;
  codeMuted: boolean;
}

const LANE_LABEL_RE = /^[ \t]*([_$][\w$]*|d[1-9])[ \t]*:(?!:)/;

/** Parses top-level labeled score lanes (`$:`, `$name:`, `_$name:`, `d1:`) matching rustel-transpiler numbering. */
export function parseScoreLanes(src: string): ScoreLaneInfo[] {
  const out: ScoreLaneInfo[] = [];
  const lines = src.split("\n");
  let inBlock = false;
  let inTpl = false;
  let depth = 0;
  let idx = 0;
  let anon = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!inBlock && !inTpl && depth === 0) {
      const m = LANE_LABEL_RE.exec(line);
      if (m !== null) {
        const raw = m[1];
        const codeMuted = raw.startsWith("_") || raw.endsWith("_");
        let label = raw;
        if (raw === "$") label = `$${++anon}`;
        else if (raw.startsWith("_$")) label = raw.slice(2) || `$${++anon}`;
        else if (raw.startsWith("$")) label = raw.slice(1) || `$${++anon}`;
        out.push({ index: idx++, label, line: i + 1, codeMuted });
      }
    }
    let inStr = 0;
    for (let j = 0; j < line.length; j += 1) {
      const c = line.charCodeAt(j);
      if (inBlock) {
        if (c === 42 && line.charCodeAt(j + 1) === 47) {
          inBlock = false;
          j += 1;
        }
        continue;
      }
      if (inTpl) {
        if (c === 92) j += 1;
        else if (c === 96) inTpl = false;
        continue;
      }
      if (inStr !== 0) {
        if (c === 92) j += 1;
        else if (c === inStr) inStr = 0;
        continue;
      }
      if (c === 47 && line.charCodeAt(j + 1) === 47) break;
      if (c === 47 && line.charCodeAt(j + 1) === 42) {
        inBlock = true;
        j += 1;
      } else if (c === 34 || c === 39) inStr = c;
      else if (c === 96) inTpl = true;
      else if (c === 123 || c === 40 || c === 91) depth += 1;
      else if ((c === 125 || c === 41 || c === 93) && depth > 0) depth -= 1;
    }
  }
  return out;
}

export class Workstation {
  private readonly host: WorkstationHost;
  private readonly sheet: LayoutStyleSheet;
  private readonly dock: SplitDock;
  private layout: PersistedLayout;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private restoreSeq = 0;
  private restoring = false;
  private mobileDockHeight: number | null = null;
  private lastSideAria = -1;
  private lastBottomAria = -1;
  private lastVizAria = -1;
  private mobilePlayBtn: HTMLButtonElement | null = null;
  private mobileStopBtn: HTMLButtonElement | null = null;
  private mobileAutoBtn: HTMLButtonElement | null = null;
  private mobileFmtBtn: HTMLButtonElement | null = null;
  private formatMode: FormatMode = "manual";
  private laneBarEl: HTMLDivElement | null = null;
  private laneControlsOn = false;
  private laneSig = "";
  private laneList: ScoreLaneInfo[] = [];
  private readonly mutedLanes = new Set<number>();
  private soloLane = -1;
  private readonly laneDots = new Map<number, HTMLSpanElement>();
  private readonly laneTimers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly restored: Promise<void>;

  constructor(host: WorkstationHost) {
    this.host = host;
    this.sheet = new LayoutStyleSheet();
    const sceneIds = host.getScenes().map((s) => s.id);
    this.layout = loadLayout(sceneIds, host.getActiveSceneId());

    this.applyDimensions();

    this.dock = new SplitDock(host.splitRoot, this.sheet, this.layout.tree, {
      stageWrap: host.stageWrap,
      getTabMeta: (tab) => this.describeTab(tab),
      getPlayingSceneId: () => host.getPlayingSceneId(),
      onPrimarySceneChanged: (id) => host.onPrimarySceneChanged?.(id),
      onActivateScene: (sceneId) => host.onActivateScene(sceneId),
      onCloseScene: (sceneId) => host.onCloseScene(sceneId),
      onNewScene: () => host.onNewScene(),
      onClearScore: () => host.onAction?.("edit:clear"),
      onRenameScene: (sceneId) => host.onRenameScene(sceneId),
      onClosePanelTab: () => this.syncRailAndPresets(),
      mountSecondaryScene: (sceneId, el) => host.mountSecondaryScene(sceneId, el),
      mountPanelTab: (panelId, el, tabId) => host.mountPanelTab(panelId, el, tabId),
      onTreeChanged: (tree) => {
        this.layout.tree = tree;
        this.saveNow();
        this.syncRailAndPresets();
      },
    });

    this.wireSplitters();
    this.wireDockDragHandles();
    this.wireActivityRail();
    this.wirePresetBar();
    this.mountMobileBar();
    this.mountLaneBar();
    this.wireGlobalKeys();
    this.wireFileDrop();

    // Restore persisted side & bottom docks on boot (before first paint).
    const tasks: Promise<void>[] = [];
    if (this.layout.sidePanel !== "closed" || this.layout.bottomPanel !== "closed") {
      this.restoring = true;
      if (this.layout.sidePanel !== "closed") {
        const p = host.onToggleSide(this.layout.sidePanel);
        if (p) tasks.push(p);
      }
      if (this.layout.bottomPanel !== "closed") {
        const p = host.onToggleBottom(this.layout.bottomPanel);
        if (p) tasks.push(p);
      }
    }
    const seq = ++this.restoreSeq;
    this.restored = Promise.all(tasks).then(() => {
      if (this.restoreSeq === seq) {
        this.restoring = false;
        this.syncDockSplitters();
      }
    });
    if (tasks.length === 0) this.syncDockSplitters();
  }

  private describeTab(tab: LayoutTab): TabMeta {
    if (tab.kind === "scene" && tab.sceneId !== undefined) {
      const scenes = this.host.getScenes();
      const idx = scenes.findIndex((s) => s.id === tab.sceneId);
      const scene = idx >= 0 ? scenes[idx] : undefined;
      const playing = this.host.isPlaying() && this.host.getPlayingSceneId() === tab.sceneId;
      const dirty = scene !== undefined && scene.text !== scene.savedText;
      const rw = scene?.rewind ? " ⟲" : "";
      const lg = scene?.lang && scene.lang !== "strudel" ? ` [${scene.lang}]` : "";
      return {
        label: scene ? `${idx + 1} ${scene.name}${lg}${rw}` : `scene ${tab.sceneId}`,
        playing,
        dirty,
        closable: scenes.length > 1,
        title: "Drag tab to reorder or drop on any pane edge to split · Double-click to rename",
      };
    }
    const pid = tab.panelId ?? "visuals";
    const label =
      pid === "visuals"
        ? (this.host.getVisualsTabLabel?.(tab.id) ?? "visuals")
        : (PANEL_TITLES[pid] ?? pid);
    return {
      label,
      closable: true,
      title:
        pid === "visuals"
          ? "Drag onto any pane edge to split/stack · Use ◫ or ⬓ to add more visuals panes"
          : "Drag panel tab onto any pane edge to split, or drop onto side/bottom dock",
    };
  }

  private applyDimensions(): void {
    this.sheet.setVar("--side-w", `${this.layout.sideWidth}px`);
    this.sheet.setVar("--bottom-h", `${this.layout.bottomHeight}px`);
    this.sheet.setVar("--viz-h", `${this.layout.vizHeight}px`);
    if (this.mobileDockHeight !== null) {
      this.sheet.setVar("--mobile-dock-h", `${this.mobileDockHeight}px`);
    }
    this.sheet.flush();
    if (this.layout.sideWidth !== this.lastSideAria) {
      this.lastSideAria = this.layout.sideWidth;
      this.host.sideSplitter.setAttribute("aria-valuenow", String(this.lastSideAria));
    }
    if (this.layout.bottomHeight !== this.lastBottomAria) {
      this.lastBottomAria = this.layout.bottomHeight;
      this.host.bottomSplitter.setAttribute("aria-valuenow", String(this.lastBottomAria));
    }
    if (this.layout.vizHeight !== this.lastVizAria) {
      this.lastVizAria = this.layout.vizHeight;
      this.host.vizSplitter.setAttribute("aria-valuenow", String(this.lastVizAria));
    }
  }

  private saveNow(): void {
    clearTimeout(this.saveTimer);
    saveLayout(this.layout);
  }

  private scheduleSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => saveLayout(this.layout), 180);
  }

  private wireSplitters(): void {
    // 1. Visualizer canvas height splitter inside stageWrap
    attachSplitter(this.host.vizSplitter, {
      axis: "row",
      sign: 1,
      getSize: () => this.host.vizCanvas.getBoundingClientRect().height || this.layout.vizHeight,
      setSize: (px) => {
        this.layout.vizHeight = Math.round(px);
        this.applyDimensions();
      },
      min: 48,
      max: () => Math.max(120, Math.round(window.innerHeight * 0.6)),
      defaultSize: DEFAULT_VIZ_HEIGHT,
      onDragEnd: () => this.scheduleSave(),
    });

    // 2. Side dock splitter: horizontal width on desktop/tablet/landscape, vertical height on portrait phones
    const isSideStacked = (): boolean => {
      const parent = this.host.sideDock.parentElement;
      return parent !== null && getComputedStyle(parent).flexDirection === "column";
    };
    let dragSideStacked: boolean | null = null;
    const curSideStacked = (): boolean => dragSideStacked ?? isSideStacked();
    attachSplitter(this.host.sideSplitter, {
      axis: () => (curSideStacked() ? "row" : "col"),
      sign: -1,
      onDragStart: () => {
        dragSideStacked = isSideStacked();
      },
      getSize: () =>
        curSideStacked()
          ? this.host.sideDock.getBoundingClientRect().height ||
            this.mobileDockHeight ||
            Math.min(260, Math.round(window.innerHeight * 0.38))
          : this.host.sideDock.getBoundingClientRect().width || this.layout.sideWidth,
      setSize: (px) => {
        if (curSideStacked()) {
          this.mobileDockHeight = Math.round(px);
        } else {
          this.layout.sideWidth = Math.round(px);
        }
        this.applyDimensions();
      },
      min: () => (curSideStacked() ? 110 : 180),
      max: () =>
        curSideStacked()
          ? Math.max(160, Math.round(window.innerHeight * 0.65))
          : Math.max(240, Math.round(window.innerWidth * 0.65)),
      defaultSize: () =>
        curSideStacked()
          ? Math.min(260, Math.round(window.innerHeight * 0.38))
          : DEFAULT_SIDE_WIDTH,
      snapCollapsePx: () => (curSideStacked() ? 70 : 110),
      onCollapse: () => this.host.onToggleSide("closed"),
      onDragEnd: () => {
        dragSideStacked = null;
        this.scheduleSave();
      },
    });

    // 3. Bottom dock height splitter (dragging up grows bottom dock -> sign = -1)
    const isCompactBottom = (): boolean =>
      window.innerWidth <= 640 ||
      (window.innerHeight <= 480 &&
        typeof matchMedia === "function" &&
        matchMedia("(pointer: coarse)").matches);
    const defaultCompactBottomH = (): number =>
      window.innerWidth <= 640 ? Math.min(260, Math.round(window.innerHeight * 0.38)) : 118;
    let dragCompactBottom: boolean | null = null;
    const curCompactBottom = (): boolean => dragCompactBottom ?? isCompactBottom();
    attachSplitter(this.host.bottomSplitter, {
      axis: "row",
      sign: -1,
      onDragStart: () => {
        dragCompactBottom = isCompactBottom();
      },
      getSize: () =>
        this.host.bottomDock.getBoundingClientRect().height ||
        (curCompactBottom()
          ? (this.mobileDockHeight ?? defaultCompactBottomH())
          : this.layout.bottomHeight),
      setSize: (px) => {
        if (curCompactBottom()) {
          this.mobileDockHeight = Math.round(px);
        } else {
          this.layout.bottomHeight = Math.round(px);
        }
        this.applyDimensions();
      },
      min: () => (curCompactBottom() ? 76 : 100),
      max: () => Math.max(160, Math.round(window.innerHeight * 0.65)),
      defaultSize: () => (curCompactBottom() ? defaultCompactBottomH() : DEFAULT_BOTTOM_HEIGHT),
      snapCollapsePx: 54,
      onCollapse: () => this.host.onToggleBottom("closed"),
      onDragEnd: () => {
        dragCompactBottom = null;
        this.scheduleSave();
      },
    });
  }

  private wireDockDragHandles(): void {
    // Allow dragging the Side Dock header directly into the center split-tree!
    this.host.sideHead.draggable = true;
    this.host.sideHead.title = "Drag into workspace to split as a tab";
    this.host.sideHead.addEventListener("dragstart", (e) => {
      const panel = this.host.getSidePanel();
      if (panel === "closed") {
        e.preventDefault();
        return;
      }
      startExternalPanelDrag(e, panel as PanelTabId);
    });
    this.host.sideHead.addEventListener("dragend", endExternalDrag);

    // Allow dragging the Bottom Dock header directly into the center split-tree!
    this.host.bottomHead.draggable = true;
    this.host.bottomHead.title = "Drag into workspace to split as a tab";
    this.host.bottomHead.addEventListener("dragstart", (e) => {
      const panel = this.host.getBottomPanel();
      if (panel === "closed") {
        e.preventDefault();
        return;
      }
      startExternalPanelDrag(e, panel as PanelTabId);
    });
    this.host.bottomHead.addEventListener("dragend", endExternalDrag);

    // Allow dropping a panel tab from the split-tree back onto Side Dock or Bottom Dock!
    const bindDockDrop = (dockEl: HTMLElement, target: "side" | "bottom"): void => {
      dockEl.addEventListener("dragover", (e) => {
        if (!isTabDragEvent(e)) return;
        const dragged = readDraggedTab(e);
        if (dragged?.kind !== "panel" || !dragged.panelId) return;
        const ok =
          target === "side" ? SIDE_PANELS.has(dragged.panelId) : BOTTOM_PANELS.has(dragged.panelId);
        if (!ok) return;
        e.preventDefault();
        e.stopPropagation();
        dockEl.classList.add("is-dock-drop");
      });
      dockEl.addEventListener("dragleave", (e) => {
        if (!dockEl.contains(e.relatedTarget as Node | null)) {
          dockEl.classList.remove("is-dock-drop");
        }
      });
      dockEl.addEventListener("drop", (e) => {
        dockEl.classList.remove("is-dock-drop");
        if (!isTabDragEvent(e)) return;
        const dragged = readDraggedTab(e);
        endExternalDrag();
        if (dragged?.kind !== "panel" || !dragged.panelId) return;
        e.preventDefault();
        e.stopPropagation();
        this.dock.removePanelTab(dragged.panelId);
        if (target === "side" && SIDE_PANELS.has(dragged.panelId)) {
          this.host.onToggleSide(dragged.panelId as "knobs" | "outline" | "reference");
        } else if (target === "bottom" && BOTTOM_PANELS.has(dragged.panelId)) {
          this.host.onToggleBottom(
            dragged.panelId as "mixer" | "memory" | "examples" | "midi" | "problems" | "log",
          );
        }
      });
    };
    bindDockDrop(this.host.sideDock, "side");
    bindDockDrop(this.host.bottomDock, "bottom");
  }

  private wireActivityRail(): void {
    // Make every panel icon on the Activity Rail directly draggable onto ANY pane's 5 drop zones!
    for (const btn of this.host.activityRail.querySelectorAll<HTMLButtonElement>("[data-rail]")) {
      const target = btn.dataset.rail as PanelTabId | "split" | "settings" | undefined;
      if (!target || target === "split" || target === "settings") continue;
      btn.draggable = true;
      btn.addEventListener("dragstart", (e) => {
        const tabId = target === "visuals" ? nextVisualsTab(this.dock.getTree()).id : undefined;
        startExternalPanelDrag(e, target, tabId);
      });
      btn.addEventListener("dragend", endExternalDrag);
    }

    this.host.activityRail.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-rail]");
      if (!btn) return;
      const target = btn.dataset.rail as PanelTabId | "split" | "settings" | undefined;
      if (!target) return;
      if (target === "split") {
        this.splitRight();
        return;
      }
      if (target === "settings") {
        this.host.onOpenSettings();
        return;
      }
      if (target === "visuals") {
        this.toggleVisualsPane(e.shiftKey);
        return;
      }
      const closeVizOnPhone = () => {
        if (window.innerWidth > 760) return;
        let next = this.dock.getTree();
        const viz = allTabs(next).filter((t) => t.kind === "panel" && t.panelId === "visuals");
        if (viz.length === 0) return;
        for (const vt of viz) next = removeTab(next, vt.id);
        this.dock.setTree(next);
      };
      if (SIDE_PANELS.has(target)) {
        // If panel is already open as a split-tree tab, toggle it closed; else toggle in side dock.
        if (findTab(this.dock.getTree(), `panel:${target}`) !== null) {
          this.dock.removePanelTab(target);
        } else {
          if (this.host.getSidePanel() !== target) closeVizOnPhone();
          this.host.onToggleSide(target as "knobs" | "outline" | "reference");
        }
        return;
      }
      if (BOTTOM_PANELS.has(target)) {
        if (findTab(this.dock.getTree(), `panel:${target}`) !== null) {
          this.dock.removePanelTab(target);
        } else {
          if (this.host.getBottomPanel() !== target) closeVizOnPhone();
          this.host.onToggleBottom(
            target as "mixer" | "memory" | "examples" | "midi" | "problems" | "log",
          );
        }
      }
    });
  }

  private wirePresetBar(): void {
    this.host.presetBar.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-preset]");
      if (!btn) return;
      const preset = btn.dataset.preset as LayoutPresetId | undefined;
      if (preset) this.applyPreset(preset);
    });
  }

  applyPreset(preset: LayoutPresetId): void {
    this.layout.preset = preset;
    const sceneIds = this.host.getScenes().map((s) => s.id);
    const activeId = this.host.getActiveSceneId();
    // Start from clean single scene leaf so presets are predictable and crisp.
    let tree: LayoutNode = {
      type: "leaf",
      id: "g1",
      tabs: sceneIds.map(sceneTab),
      activeTabId: `scene:${activeId}`,
    };
    let wantSide: PersistedSidePanel = "closed";
    let wantBottom: PersistedBottomPanel = "closed";

    if (preset === "studio") {
      wantSide = "reference";
      wantBottom = "mixer";
    } else if (preset === "visual") {
      tree = {
        type: "split",
        id: "s1",
        dir: "row",
        ratio: 0.56,
        a: tree,
        b: {
          type: "leaf",
          id: "g2",
          tabs: [panelTab("visuals")],
          activeTabId: "panel:visuals",
        },
      };
      this.host.onOpenVizMode();
    } else if (preset === "live") {
      wantSide = "knobs";
      wantBottom = "mixer";
      tree = {
        type: "split",
        id: "s1",
        dir: "row",
        ratio: 0.62,
        a: tree,
        b: {
          type: "leaf",
          id: "g2",
          tabs: [panelTab("visuals")],
          activeTabId: "panel:visuals",
        },
      };
    }

    this.layout.sidePanel = wantSide;
    this.layout.bottomPanel = wantBottom;
    this.layout.tree = tree;
    this.dock.setTree(tree, "g1");
    this.saveNow();

    this.restoring = true;
    const seq = ++this.restoreSeq;
    const tasks: Promise<void>[] = [];
    if (this.host.getSidePanel() !== wantSide) {
      const p = this.host.onToggleSide(wantSide);
      if (p) tasks.push(p);
    }
    if (this.host.getBottomPanel() !== wantBottom) {
      const p = this.host.onToggleBottom(wantBottom);
      if (p) tasks.push(p);
    }
    void Promise.all(tasks).then(() => {
      if (this.restoreSeq === seq) {
        this.restoring = false;
        this.syncDockSplitters();
      }
    });
    this.syncRailAndPresets();
  }

  syncScenes(): void {
    const ids = this.host.getScenes().map((s) => s.id);
    const activeId = this.host.getActiveSceneId();
    const reconciled = reconcileScenes(
      this.dock.getTree(),
      ids,
      activeId,
      this.dock.getFocusedLeafId(),
    );
    if (reconciled !== this.dock.getTree()) {
      this.dock.setTree(reconciled);
    }
    this.dock.focusScene(activeId);
    this.dock.refreshTabLabels();
  }

  focusScene(sceneId: number): void {
    this.dock.focusScene(sceneId);
  }

  refreshLabels(): void {
    this.dock.refreshTabLabels();
  }

  syncPrimary(): void {
    this.dock.syncPrimary();
  }

  syncDockSplitters(): void {
    this.host.sideSplitter.hidden = this.host.sideDock.hidden;
    this.host.bottomSplitter.hidden = this.host.bottomDock.hidden;
    const vizInlineVisible =
      !this.host.vizCanvas.classList.contains("viz-hidden") &&
      !this.host.stageWrap.classList.contains("viz-backdrop");
    this.host.vizSplitter.hidden = !vizInlineVisible;
    if (!this.restoring) {
      const side = this.host.getSidePanel() as PersistedSidePanel;
      const bottom = this.host.getBottomPanel() as PersistedBottomPanel;
      if (side !== this.layout.sidePanel || bottom !== this.layout.bottomPanel) {
        this.layout.sidePanel = side;
        this.layout.bottomPanel = bottom;
        this.saveNow();
      }
    }
    this.syncRailAndPresets();
  }

  openPanelAsTab(panelId: PanelTabId, splitDir: "row" | "col" = "row"): void {
    this.dock.openPanelTab(panelId, splitDir);
  }

  closePanelTab(panelId: PanelTabId): void {
    this.dock.removePanelTab(panelId);
  }

  hasVisualsPane(): boolean {
    return allTabs(this.dock.getTree()).some((t) => t.kind === "panel" && t.panelId === "visuals");
  }

  toggleVisualsPane(addSplit = false): void {
    const vizTabs = allTabs(this.dock.getTree()).filter(
      (t) => t.kind === "panel" && t.panelId === "visuals",
    );
    if (vizTabs.length === 0) {
      if (window.innerWidth <= 760) {
        if (this.host.getSidePanel() !== "closed") void this.host.onToggleSide("closed");
        if (this.host.getBottomPanel() !== "closed") void this.host.onToggleBottom("closed");
      }
      this.dock.openNewVisualsTab("row");
    } else if (addSplit) {
      this.dock.openNewVisualsTab("col");
    } else {
      let next = this.dock.getTree();
      for (const vt of vizTabs) next = removeTab(next, vt.id);
      this.dock.setTree(next);
    }
  }

  splitRight(): void {
    const focused = findLeaf(this.dock.getTree(), this.dock.getFocusedLeafId());
    if (focused && focused.tabs.length > 1) {
      this.dock.splitFocused("row");
    } else if (findTab(this.dock.getTree(), "panel:visuals") === null) {
      this.dock.openPanelTab("visuals", "row");
    } else {
      this.dock.openNewVisualsTab("row");
    }
  }

  hopPane(): void {
    this.dock.hopPane();
  }

  private syncRailAndPresets(): void {
    const side = this.host.getSidePanel();
    const bottom = this.host.getBottomPanel();
    const tree = this.dock.getTree();

    const treeTabs = allTabs(tree);
    for (const btn of this.host.activityRail.querySelectorAll<HTMLButtonElement>("[data-rail]")) {
      const id = btn.dataset.rail as PanelTabId | "split" | "settings" | undefined;
      if (!id || id === "split" || id === "settings") continue;
      const inTree =
        id === "visuals"
          ? treeTabs.some((t) => t.kind === "panel" && t.panelId === "visuals")
          : findTab(tree, `panel:${id}`) !== null;
      const active = side === id || bottom === id || inTree;
      btn.setAttribute("aria-pressed", String(active));
    }

    for (const btn of this.host.presetBar.querySelectorAll<HTMLButtonElement>("[data-preset]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.preset === this.layout.preset));
    }
  }

  /** Removes a panel tab from the tree if it gets docked back to side/bottom. */
  ensurePanelNotInTree(panelId: PanelTabId): void {
    const tree = this.dock.getTree();
    if (findTab(tree, `panel:${panelId}`) !== null) {
      this.dock.setTree(removeTab(tree, `panel:${panelId}`));
    }
  }

  syncTransport(playing: boolean, unavailable = false): void {
    if (this.mobilePlayBtn === null || this.mobileStopBtn === null) return;
    this.mobilePlayBtn.textContent = playing ? "▶ eval" : "▶ play";
    this.mobilePlayBtn.classList.toggle("is-live", playing);
    this.mobilePlayBtn.disabled = unavailable;
    this.mobileStopBtn.disabled = unavailable || !playing;
  }

  syncAutoEval(on: boolean): void {
    if (this.mobileAutoBtn === null) return;
    this.mobileAutoBtn.classList.toggle("is-on", on);
    this.mobileAutoBtn.setAttribute("aria-pressed", String(on));
  }

  syncFormatMode(mode: FormatMode): void {
    this.formatMode = mode;
    const btn = this.mobileFmtBtn;
    if (btn === null) return;
    btn.dataset.fmt = mode;
    btn.textContent = mode === "always" ? "fmt*" : "fmt";
    btn.classList.toggle("is-off", mode === "off");
    btn.classList.toggle("is-manual", mode === "manual");
    btn.classList.toggle("is-always", mode === "always");
    btn.setAttribute(
      "aria-pressed",
      mode === "always" ? "true" : mode === "manual" ? "mixed" : "false",
    );
    btn.title =
      mode === "always"
        ? "Auto-format on eval (tap to format or turn off · hold to cycle)"
        : mode === "off"
          ? "Format off (tap to format & enable manual · hold to cycle)"
          : "Manual format (tap to format · tap when clean for auto · hold to cycle)";
  }

  formatActive(silent = false, auto = false): boolean {
    const ed = this.host.getEditor?.();
    if (!ed) return false;
    const prev = ed.text();
    const next = formatScore(prev);
    if (next === prev) {
      if (!silent) this.host.onToast?.("Already formatted");
      return false;
    }
    const caret = ed.caret();
    let nonWs = 0;
    for (let i = 0; i < caret && i < prev.length; i += 1) {
      if (prev.charCodeAt(i) > 32) nonWs += 1;
    }
    let start = 0;
    const minLen = Math.min(prev.length, next.length);
    while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) start += 1;
    let prevEnd = prev.length;
    let nextEnd = next.length;
    while (
      prevEnd > start &&
      nextEnd > start &&
      prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
    ) {
      prevEnd -= 1;
      nextEnd -= 1;
    }
    let pos = 0;
    let seen = 0;
    while (pos < next.length && seen < nonWs) {
      if (next.charCodeAt(pos) > 32) seen += 1;
      pos += 1;
    }
    ed.replaceSlice(start, prevEnd, next.slice(start, nextEnd), auto ? "\0" : "", pos);
    if (ed.text() === prev) return false;
    if (!silent) this.host.onToast?.("Formatted score");
    return true;
  }

  syncLaneControls(on: boolean): void {
    this.laneControlsOn = on;
    this.renderLaneBar(true);
  }

  syncLanes(text: string): void {
    const next = parseScoreLanes(text);
    const sig = next.map((l) => `${l.index}:${l.label}:${l.line}:${l.codeMuted ? 1 : 0}`).join("|");
    if (sig === this.laneSig) return;
    this.laneSig = sig;
    this.laneList = next;
    this.renderLaneBar(true);
  }

  getLaneState(): {
    lanes: readonly ScoreLaneInfo[];
    muted: ReadonlySet<number>;
    solo: number;
  } {
    return { lanes: this.laneList, muted: this.mutedLanes, solo: this.soloLane };
  }

  toggleLaneMute(lane: number): void {
    const muted = !this.mutedLanes.has(lane);
    if (muted) this.mutedLanes.add(lane);
    else this.mutedLanes.delete(lane);
    this.host.onLaneControl?.("mute", lane, muted ? 1 : 0);
    this.renderLaneBar(true);
    this.host.onLaneChanged?.();
  }

  toggleLaneSolo(lane: number): void {
    this.soloLane = this.soloLane === lane ? -1 : lane;
    this.host.onLaneControl?.("solo", this.soloLane);
    this.renderLaneBar(true);
    this.host.onLaneChanged?.();
  }

  clearLaneControls(notify = true): void {
    const had = this.mutedLanes.size > 0 || this.soloLane >= 0;
    this.mutedLanes.clear();
    this.soloLane = -1;
    if (notify && had) this.host.onLaneControl?.("clear");
    if (had) {
      this.renderLaneBar(true);
      this.host.onLaneChanged?.();
    }
  }

  pulseLane(lane: number): void {
    const dot = this.laneDots.get(lane);
    if (!dot) return;
    dot.classList.add("is-hit");
    clearTimeout(this.laneTimers.get(lane));
    this.laneTimers.set(
      lane,
      setTimeout(() => {
        dot.classList.remove("is-hit");
        this.laneTimers.delete(lane);
      }, 110),
    );
  }

  private mountLaneBar(): void {
    if (typeof document === "undefined") return;
    const host = this.host.stageWrap;
    if (document.getElementById("lane-bar") !== null) return;
    const bar = document.createElement("div");
    bar.id = "lane-bar";
    bar.className = "lane-bar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Lane solo and mute controls");
    bar.hidden = true;
    const editorEl = document.getElementById("editor");
    if (editorEl && editorEl.parentNode === host) host.insertBefore(bar, editorEl);
    else host.append(bar);
    this.laneBarEl = bar;
    this.laneControlsOn = this.host.getLaneControls?.() ?? false;
    const ed = this.host.getEditor?.();
    if (ed) this.syncLanes(ed.text());
  }

  private renderLaneBar(force = false): void {
    const bar = this.laneBarEl;
    if (bar === null) return;
    const activeLanes = this.laneList.filter((l) => !l.codeMuted);
    const show = this.laneControlsOn && activeLanes.length > 0;
    bar.hidden = !show;
    if (!show || !force) return;
    for (const t of this.laneTimers.values()) clearTimeout(t);
    this.laneTimers.clear();
    this.laneDots.clear();
    const frag = document.createDocumentFragment();
    for (const lane of activeLanes) {
      const muted = this.mutedLanes.has(lane.index);
      const solo = this.soloLane === lane.index;
      const dimmed = this.soloLane >= 0 && !solo;
      const pill = document.createElement("div");
      pill.className = `lane-pill${muted ? " is-muted" : ""}${solo ? " is-solo" : ""}${dimmed ? " is-dim" : ""}`;
      pill.dataset.lane = String(lane.index);

      const dot = document.createElement("span");
      dot.className = "lane-dot";
      dot.setAttribute("aria-hidden", "true");
      this.laneDots.set(lane.index, dot);

      const nameBtn = document.createElement("button");
      nameBtn.type = "button";
      nameBtn.className = "lane-name";
      nameBtn.textContent = lane.label;
      nameBtn.title = `Jump to line ${lane.line}`;
      nameBtn.addEventListener("click", () => {
        this.host.getEditor?.()?.jumpToLine(lane.line, 1);
      });

      const mBtn = document.createElement("button");
      mBtn.type = "button";
      mBtn.className = `lane-btn lane-m${muted ? " is-on" : ""}`;
      mBtn.textContent = "M";
      mBtn.dataset.laneAct = "mute";
      mBtn.setAttribute("aria-pressed", String(muted));
      mBtn.setAttribute("aria-label", `Mute lane ${lane.label}`);
      mBtn.addEventListener("click", () => this.toggleLaneMute(lane.index));

      const sBtn = document.createElement("button");
      sBtn.type = "button";
      sBtn.className = `lane-btn lane-s${solo ? " is-on" : ""}`;
      sBtn.textContent = "S";
      sBtn.dataset.laneAct = "solo";
      sBtn.setAttribute("aria-pressed", String(solo));
      sBtn.setAttribute("aria-label", `Solo lane ${lane.label}`);
      sBtn.addEventListener("click", () => this.toggleLaneSolo(lane.index));

      pill.append(dot, nameBtn, mBtn, sBtn);
      frag.append(pill);
    }
    if (this.mutedLanes.size > 0 || this.soloLane >= 0) {
      const clr = document.createElement("button");
      clr.type = "button";
      clr.className = "lane-clr";
      clr.textContent = "clear";
      clr.setAttribute("aria-label", "Clear all lane mute and solo");
      clr.addEventListener("click", () => this.clearLaneControls(true));
      frag.append(clr);
    }
    bar.replaceChildren(frag);
  }

  private mountMobileBar(): void {
    if (typeof document === "undefined") return;
    const app = document.getElementById("app");
    if (app === null || document.getElementById("mobile-bar") !== null) return;

    const bar = document.createElement("div");
    bar.id = "mobile-bar";
    bar.className = "mobile-bar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Mobile editor actions");

    const mkBtn = (
      label: string,
      id: string,
      cls: string,
      aria: string,
      onClick: () => void,
    ): HTMLButtonElement => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = cls;
      btn.dataset.mb = id;
      btn.textContent = label;
      btn.setAttribute("aria-label", aria);
      btn.tabIndex = -1;
      // Preserve editor focus & iOS keyboard on tap while leaving touch scrolling unimpeded.
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", onClick);
      return btn;
    };

    const strip = document.createElement("div");
    strip.className = "mb-strip";

    const addSep = () => {
      const sep = document.createElement("span");
      sep.className = "mb-sep";
      sep.setAttribute("aria-hidden", "true");
      strip.append(sep);
    };

    let hadEdFocus = false;
    bar.addEventListener(
      "pointerdown",
      () => {
        const ae = document.activeElement;
        hadEdFocus = ae?.id === "editor" || Boolean(ae?.closest?.("#split-root"));
      },
      { passive: true },
    );

    const keepKbdFocus = () => {
      if (hadEdFocus || document.documentElement.classList.contains("is-kbd")) {
        hadEdFocus = false;
        this.host.getEditor?.()?.focus();
      }
    };

    const transport = document.createElement("div");
    transport.className = "mb-transport";
    const playBtn = mkBtn("▶ play", "play", "mb-btn mb-play", "Play or evaluate score", () => {
      if (this.host.onPlay) this.host.onPlay(false);
      else document.getElementById("play")?.click();
      keepKbdFocus();
    });
    const stopBtn = mkBtn("■", "stop", "mb-btn mb-stop", "Stop playback", () => {
      if (this.host.onStop) this.host.onStop();
      else document.getElementById("stop")?.click();
      keepKbdFocus();
    });
    this.mobilePlayBtn = playBtn;
    this.mobileStopBtn = stopBtn;
    this.syncTransport(
      this.host.isPlaying(),
      document.getElementById("play")?.hasAttribute("disabled") ?? false,
    );
    transport.append(playBtn, stopBtn);

    const autoBtn = mkBtn("auto", "auto", "mb-btn", "Toggle auto-evaluate while typing", () => {
      this.host.onAction?.("opt:autoeval");
      keepKbdFocus();
    });
    this.mobileAutoBtn = autoBtn;
    this.syncAutoEval(this.host.getAutoEval?.() ?? true);

    const cycleFmt = (next: FormatMode, msg: string) => {
      this.syncFormatMode(next);
      this.host.onSetFormatMode?.(next);
      this.host.onToast?.(msg);
    };
    let fmtHoldTimer: ReturnType<typeof setTimeout> | undefined;
    let fmtHeld = false;
    const fmtBtn = mkBtn("fmt", "fmt", "mb-btn mb-fmt", "Format score mode", () => {
      if (fmtHeld) {
        fmtHeld = false;
        return;
      }
      if (this.formatMode === "off") {
        const formatted = this.formatActive(true);
        cycleFmt(
          "manual",
          formatted ? "Formatted score · manual" : "Format: manual (tap to format)",
        );
      } else if (this.formatMode === "manual") {
        if (!this.formatActive(false)) {
          cycleFmt("always", "Format: auto on eval");
        }
      } else {
        if (!this.formatActive(true)) {
          cycleFmt("off", "Format: off");
        } else {
          this.host.onToast?.("Formatted score (auto on eval)");
        }
      }
      keepKbdFocus();
    });
    fmtBtn.addEventListener(
      "pointerdown",
      () => {
        fmtHeld = false;
        clearTimeout(fmtHoldTimer);
        fmtHoldTimer = setTimeout(() => {
          fmtHeld = true;
          const next: FormatMode =
            this.formatMode === "off" ? "manual" : this.formatMode === "manual" ? "always" : "off";
          cycleFmt(
            next,
            next === "always"
              ? "Format: auto on eval"
              : next === "manual"
                ? "Format: manual"
                : "Format: off",
          );
        }, 550);
      },
      { passive: true },
    );
    const cancelFmtHold = () => clearTimeout(fmtHoldTimer);
    fmtBtn.addEventListener("pointerup", cancelFmtHold, { passive: true });
    fmtBtn.addEventListener("pointercancel", cancelFmtHold, { passive: true });
    fmtBtn.addEventListener("pointerleave", cancelFmtHold, { passive: true });
    this.mobileFmtBtn = fmtBtn;
    this.syncFormatMode(this.host.getFormatMode?.() ?? "manual");

    strip.append(
      autoBtn,
      fmtBtn,
      mkBtn("ac", "ac", "mb-btn mb-ac", "Autocomplete", () => {
        const ed = this.host.getEditor?.();
        if (!ed) return;
        ed.focus();
        ed.openAutocomplete();
      }),
      mkBtn("doc", "doc", "mb-btn mb-doc", "Toggle documentation panel", () => {
        this.host.onAction?.("side:docs");
      }),
      mkBtn("↺", "undo", "mb-btn mb-ico", "Undo", () => {
        const ed = this.host.getEditor?.();
        ed?.undo();
        ed?.focus();
      }),
      mkBtn("↻", "redo", "mb-btn mb-ico", "Redo", () => {
        const ed = this.host.getEditor?.();
        ed?.redo();
        ed?.focus();
      }),
      mkBtn("clr", "clear", "mb-btn mb-clr", "Clear all code", () => {
        this.host.onAction?.("edit:clear");
      }),
    );

    addSep();

    const syms: readonly [string, string, string, number, string][] = [
      ["$:", "stack", "$: ", 0, "Insert stack voice"],
      ['""', "quote", '""', 1, "Insert quotes"],
      ["()", "paren", "()", 1, "Insert parentheses"],
      ["[]", "brack", "[]", 1, "Insert brackets"],
      ["<>", "angle", "<>", 1, "Insert angle brackets"],
      ["⇥", "tab", "  ", 0, "Insert indent"],
    ];
    for (const [label, key, snippet, back, aria] of syms) {
      strip.append(
        mkBtn(label, `sym-${key}`, "mb-btn mb-sym", aria, () => {
          this.host.getEditor?.()?.insertSnippet(snippet, back);
        }),
      );
    }

    const doneBtn = mkBtn("done", "done", "mb-kbd", "Hide keyboard", () => {
      this.host.getEditor?.()?.blur?.();
    });

    bar.append(transport, strip, doneBtn);
    const footer = document.getElementById("studio-footer");
    if (footer !== null && footer.parentNode === app) footer.before(bar);
    else app.append(bar);

    // Block iOS Chrome/Brave/Safari pull-to-refresh and viewport rubber-band jiggling while keeping
    // inner vertical & horizontal scrollers silky-smooth.
    if (
      typeof window !== "undefined" &&
      typeof matchMedia === "function" &&
      matchMedia("(pointer: coarse)").matches
    ) {
      let startX = 0;
      let startY = 0;
      let lastY = 0;
      let axis: 0 | 1 | 2 = 0;
      let vScroller: HTMLElement | null = null;
      let vMaxScroll = 0;
      let skipGuard = false;
      document.addEventListener(
        "touchstart",
        (e) => {
          if (e.touches.length !== 1) {
            skipGuard = true;
            return;
          }
          startX = e.touches[0].clientX;
          startY = lastY = e.touches[0].clientY;
          axis = 0;
          vScroller = null;
          vMaxScroll = 0;
          skipGuard = false;
          for (const node of e.composedPath()) {
            if (!(node instanceof HTMLElement)) continue;
            if (
              node instanceof HTMLInputElement ||
              node instanceof HTMLSelectElement ||
              node instanceof HTMLTextAreaElement ||
              node.classList.contains("ed-inline-slot") ||
              node.classList.contains("ed-minimap") ||
              node.classList.contains("splitter") ||
              (node.classList.contains("mixer-strip-cv") &&
                !node.classList.contains("is-meter-only")) ||
              node.classList.contains("master-canvas") ||
              node.classList.contains("aud-meter") ||
              node.classList.contains("mini-piano")
            ) {
              skipGuard = true;
              return;
            }
            if (node === document.body || node === document.documentElement) break;
            const sh = node.scrollHeight;
            const ch = node.clientHeight;
            if (sh > ch + 1) {
              const oy = getComputedStyle(node).overflowY;
              if (oy === "auto" || oy === "scroll") {
                vScroller = node;
                vMaxScroll = Math.max(0, sh - ch - 1);
                return;
              }
            }
          }
        },
        { passive: true },
      );
      document.addEventListener(
        "touchmove",
        (e) => {
          if (skipGuard || e.touches.length !== 1 || !e.cancelable) return;
          const sel = this.host.getEditor?.()?.selection?.();
          if (sel && sel[0] !== sel[1]) return;
          const curX = e.touches[0].clientX;
          const curY = e.touches[0].clientY;
          const stepY = curY - lastY;
          lastY = curY;
          if (axis === 0) {
            const adx = Math.abs(curX - startX);
            const ady = Math.abs(curY - startY);
            if (adx < 4 && ady < 4) return;
            axis = ady >= adx ? 2 : 1;
          }
          if (axis !== 2 || stepY === 0) return;
          if (vScroller === null) {
            e.preventDefault();
            return;
          }
          if (stepY > 0 && vScroller.scrollTop <= 0) {
            e.preventDefault();
          } else if (stepY < 0 && vScroller.scrollTop >= vMaxScroll) {
            e.preventDefault();
          }
        },
        { passive: false },
      );
    }

    // Keep the code editor, mobile bar, and modals pinned above iOS/Android virtual keyboards.
    if (typeof window !== "undefined" && window.visualViewport) {
      const vv = window.visualViewport;
      const vpSheet = new CSSStyleSheet();
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, vpSheet];
      let baseW = window.innerWidth;
      let baseH = Math.max(window.innerHeight, vv.height);
      let lastRule = "";
      const syncVp = () => {
        const curVv = window.visualViewport ?? vv;
        if (Math.abs(window.innerWidth - baseW) > 40) {
          baseW = window.innerWidth;
          baseH = Math.max(window.innerHeight, curVv.height);
        } else if (curVv.height > baseH) {
          baseH = curVv.height;
        }
        const zoomed = curVv.scale > 1.05;
        const kbdOpen = !zoomed && baseH - curVv.height > 120;
        const ae = document.activeElement;
        const kbdInDock = Boolean(ae?.closest?.("#side-dock, #bottom-dock"));
        const kbdInEditor =
          ae === null ||
          ae === document.body ||
          ae.id === "editor" ||
          Boolean(ae.closest?.("#split-root, #find-bar, #mobile-bar"));
        document.documentElement.classList.toggle("is-kbd", kbdOpen && kbdInEditor);
        document.documentElement.classList.toggle("is-dock-kbd", kbdOpen && kbdInDock);
        const pin = !zoomed && (window.innerHeight - curVv.height > 40 || curVv.offsetTop > 1);
        const topPx = Math.round(curVv.offsetTop);
        const hPx = Math.round(curVv.height);
        const rule = pin
          ? `.app,.sheet-backdrop{position:fixed;left:0;right:0;top:${topPx}px;height:${hPx}px;bottom:auto}.sheet-box,.sheet-box.is-settings{max-height:calc(${hPx}px - 16px)}`
          : "";
        if (rule !== lastRule) {
          lastRule = rule;
          vpSheet.replaceSync(rule);
        }
        if (pin && window.scrollY !== 0) window.scrollTo(0, 0);
        this.syncEngineOverlay();
      };
      vv.addEventListener("resize", syncVp);
      vv.addEventListener("scroll", syncVp);
      window.addEventListener("resize", syncVp);
      document.addEventListener("focusin", syncVp);
      document.addEventListener("focusout", () => setTimeout(syncVp, 0));
      syncVp();
    }

    const syncOverlay = () => this.syncEngineOverlay();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(syncOverlay);
      for (const node of [
        bar,
        playBtn,
        document.querySelector(".studio-top"),
        document.querySelector(".workspace"),
        document.getElementById("play"),
      ]) {
        if (node) ro.observe(node);
      }
    }
    window.addEventListener("resize", syncOverlay, { passive: true });
    this.syncEngineOverlay();
    requestAnimationFrame(syncOverlay);
  }

  syncEngineOverlay(): void {
    const pick = (el: Element | null): DOMRect | null => {
      if (el === null) return null;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? r : null;
    };
    const rect = pick(this.mobilePlayBtn) ?? pick(document.getElementById("play"));
    this.sheet.setRule(
      "#engine.engine-cover",
      rect !== null
        ? `left:${Math.round(rect.left)}px;top:${Math.round(rect.top)}px;width:${Math.round(rect.width)}px;height:${Math.round(rect.height)}px`
        : "left:-9999px;top:-9999px;width:0;height:0",
    );
    const topEl = document.querySelector(".studio-top");
    const topRect = topEl?.getBoundingClientRect();
    const topBottom =
      topRect && (topRect.width > 0 || topRect.height > 0)
        ? Math.max(0, Math.round(topRect.bottom))
        : Math.max(0, Math.round(window.visualViewport?.offsetTop ?? 0));
    this.sheet.setRule("#engine.engine-wake", `top:max(env(safe-area-inset-top),${topBottom}px)`);
    this.sheet.flush();
  }

  private wireGlobalKeys(): void {
    const chords = new Map<string, string>();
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
      "scene:rewind": "MS+u S+F7",
      "edit:jump-error": "S+F3 F8",
      "edit:comment": "M+/ M+7",
      "edit:format": "AS+f",
      "edit:find": "M+f MS+f MS+y",
      "transport:play": "M+Enter A+Enter M+s",
      "transport:rewind": "MS+Enter AS+Enter MS+s S+F5",
      "transport:stop": "M+. A+. M+g",
      "transport:rec-perf": "MS+p",
      "transport:rec-take": "MS+r",
      "transport:rec-sample": "M+h",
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
      "opt:settings": "M+,",
    })) {
      for (const ch of keys.split(" ")) chords.set(ch, act);
    }
    const codeKeys: Record<string, string> = {
      BracketLeft: "[",
      BracketRight: "]",
      Period: ".",
      Comma: ",",
      Slash: "/",
      Backslash: "\\",
    };
    const normKey = (e: KeyboardEvent): string => {
      if (e.key.length > 1 && e.key !== "Dead") return e.key;
      const low = e.key.toLowerCase();
      if (/^[a-z0-9[\].,/\\]$/.test(low)) return low;
      const c = e.code;
      if (c.startsWith("Key")) return c[3].toLowerCase();
      if (c.startsWith("Digit")) return c[5];
      return codeKeys[c] ?? low;
    };
    window.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || !this.host.getEditor?.()) return;
      const { key, shiftKey, altKey } = event;
      const mod = event.ctrlKey || event.metaKey;
      if (this.host.modalHost && !this.host.modalHost.hidden) {
        if (key === "Escape") {
          event.preventDefault();
          this.host.onCloseModal?.();
        }
        return;
      }
      if (key === "Escape" && this.host.onEscapeZen?.()) {
        event.preventDefault();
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
          const ed = this.host.getEditor?.();
          if (k === "y" || shiftKey) ed?.redo();
          else ed?.undo();
          return;
        }
      }
      const scenes = this.host.getScenes();
      if (altKey && !mod && !shiftKey && k >= "1" && k <= "9" && scenes[Number(k) - 1]) {
        event.preventDefault();
        this.host.onCloseMenu?.();
        this.host.onActivateScene(scenes[Number(k) - 1].id);
        return;
      }
      const mods = `${mod ? "M" : ""}${altKey ? "A" : ""}${shiftKey ? "S" : ""}`;
      const action = chords.get(mods ? `${mods}+${k}` : k);
      if (action !== undefined) {
        event.preventDefault();
        if (altKey) this.host.onCloseMenu?.();
        this.host.onAction?.(action);
      }
    });
  }

  private wireFileDrop(): void {
    const banner = this.host.dropBanner;
    if (!banner) return;
    const isExt = (e: DragEvent): boolean => {
      const t = e.dataTransfer?.types;
      return Boolean(
        t?.includes("Files") &&
          !t.includes("application/x-rustel-tab") &&
          !t.includes("application/x-rustel-insert"),
      );
    };
    let depth = 0;
    const reset = () => {
      depth = 0;
      banner.hidden = true;
    };
    for (const ev of ["dragenter", "dragover", "dragleave", "drop"] as const) {
      window.addEventListener(ev, (e) => {
        if (!isExt(e)) return;
        if (ev !== "dragleave") e.preventDefault();
        if (ev === "dragenter") {
          depth += 1;
          banner.hidden = false;
        } else if (ev === "dragleave") {
          depth = Math.max(0, depth - 1);
          if (depth === 0) banner.hidden = true;
        } else if (ev === "drop") {
          reset();
          const dt = e.dataTransfer;
          if (!dt) return;
          const snap = snapshotDrop(dt);
          void finishDrop(snap).then((count) => {
            if (count > 0) this.host.onDropFiles?.(dt.files);
          });
        }
      });
    }
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
  }
}

interface DroppedFile {
  file: File;
  relative: string;
}

function stashDrops(items: DroppedFile[]): void {
  (globalThis as { rustelDrops?: DroppedFile[] }).rustelDrops = items;
}

function snapshotDrop(dt: DataTransfer): { entries: FileSystemEntry[]; files: File[] } {
  const entries: FileSystemEntry[] = [];
  const list = dt.items;
  if (list) {
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i].webkitGetAsEntry?.();
      if (entry) entries.push(entry);
    }
  }
  return { entries, files: [...dt.files] };
}

async function finishDrop(snap: { entries: FileSystemEntry[]; files: File[] }): Promise<number> {
  try {
    const items =
      snap.entries.length === 0
        ? snap.files.map((file) => ({ file, relative: file.name }))
        : await walkDroppedEntries(snap.entries);
    stashDrops(items);
    return items.length;
  } catch {
    const items = snap.files.map((file) => ({ file, relative: file.name }));
    stashDrops(items);
    return items.length;
  }
}

async function walkDroppedEntries(entries: readonly FileSystemEntry[]): Promise<DroppedFile[]> {
  const out: DroppedFile[] = [];
  for (const entry of entries) await walkDropped(entry, "", out);
  return out;
}

async function walkDropped(
  entry: FileSystemEntry,
  parent: string,
  out: DroppedFile[],
): Promise<void> {
  if (entry.name.startsWith(".")) return;
  const path = parent ? `${parent}/${entry.name}` : entry.name;
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    );
    out.push({ file, relative: path });
    return;
  }
  if (!entry.isDirectory) return;
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const children: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (batch.length === 0) break;
    for (const child of batch) children.push(child);
  }
  for (const child of children) await walkDropped(child, path, out);
}

export function createWorkstation(host: WorkstationHost): Workstation {
  if (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    (location.protocol === "https:" ||
      location.hostname === "localhost" ||
      location.hostname === "127.0.0.1")
  ) {
    const build = document.documentElement.dataset.v ?? "";
    const reloadForBuild = (nextBuild: string) => {
      if (!nextBuild || !build || nextBuild === build) return;
      const key = `rustel.reloaded.${nextBuild}`;
      try {
        if (sessionStorage.getItem(key)) return;
        sessionStorage.setItem(key, "1");
      } catch {}
      location.reload();
    };
    navigator.serviceWorker.addEventListener(
      "message",
      (e: MessageEvent<{ type?: string; build?: string }>) => {
        if (e.data?.type === "sw-updated" && typeof e.data.build === "string") {
          reloadForBuild(e.data.build);
        }
      },
    );
    // Defer PWA precaching past initial render, Wasm compilation, and first sound.
    const registerSw = () =>
      setTimeout(() => {
        navigator.serviceWorker
          .register(build ? `./sw.js?v=${build}` : "./sw.js", {
            scope: "./",
            updateViaCache: "none",
          })
          .then((reg) => {
            document.addEventListener("visibilitychange", () => {
              if (!document.hidden) void reg.update().catch(() => {});
            });
          })
          .catch(() => {});
      }, 1500);
    if (document.readyState === "complete") registerSw();
    else window.addEventListener("load", registerSw, { once: true });
  }
  return new Workstation(host);
}
