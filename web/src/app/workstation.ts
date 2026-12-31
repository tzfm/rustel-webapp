// Lazy-loaded S-Tier Workstation Controller:
// - Strict-CSP adoptedStyleSheets dynamic panel sizing (zero inline style="...")
// - Pointer-capture resizable splitters on EVERY panel (side dock, bottom dock, viz bar, split-tree)
// - VS Code-style binary split-tree with 5-zone drag-to-split & tab reordering
// - Dock drag-out (side/bottom headers -> split-tree) & drag-in
// - Activity rail, 1-click Layout Presets (Code / Studio / Visual / Live), and localStorage persistence

import { keepOffline } from "../offline.ts";
import type { FromFrame } from "../protocol.ts";
import type {
  CompletionProvider,
  createEditor as CreateEditorFn,
  Editor,
  EditorOptions,
} from "./editor.ts";
import { followLayout } from "./format.ts";
import type { AskFrameFn } from "./ingest.ts";
import { compactLayout, type PanelBounds, panelBounds } from "./layout/dimensions.ts";
import {
  endExternalDrag,
  isTabDragEvent,
  readDraggedTab,
  SplitDock,
  startExternalPanelDrag,
  type TabMeta,
} from "./layout/dock.ts";
import {
  defaultLayout,
  type LayoutPresetId,
  loadLayout,
  type PersistedBottomPanel,
  type PersistedLayout,
  type PersistedSidePanel,
  presetLayout,
  saveLayout,
} from "./layout/presets.ts";
import { attachSplitter } from "./layout/resize.ts";
import { LayoutStyleSheet } from "./layout/sheets.ts";
import {
  activateTab,
  allTabs,
  findLeaf,
  findTab,
  type LayoutTab,
  nextVisualsTab,
  type PanelTabId,
  reconcileScenes,
  removeTab,
} from "./layout/tree.ts";
import { declaredLanguage, langFieldEdit, sceneTitle, scoreTitle } from "./metadata.ts";
import { Prebakes, refusalOf, type Scope } from "./prebakes.ts";
import {
  type ClosedScore,
  closedScores,
  dropClosed,
  freeName,
  keepClosed,
  keepForSet,
  nameRefusal,
  type SetScore,
  setScores,
} from "./set-scores.ts";
import type { SceneItem, ScoreLanguage, StoredSet, UserPrefs } from "./share.ts";
import { type StopAction, syncStop } from "./stop.ts";

export { linkName } from "./set-scores.ts";
export type { LayoutPresetId, PanelTabId };

export const PANEL_TITLES: Record<PanelTabId, string> = {
  set: "set",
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

const SIDE_PANELS = new Set<PanelTabId>(["set", "reference", "knobs", "outline"]);
const BOTTOM_PANELS = new Set<PanelTabId>([
  "mixer",
  "memory",
  "examples",
  "midi",
  "problems",
  "log",
]);

/** What the file of a set holds besides its scenes. */
export interface SetFile {
  /** The scores without a tab. */
  closed?: unknown;
  /** The setup of the set. */
  prebake?: unknown;
}

/** What the workspace asks of the open Set panel. */
export interface SetView {
  /** Shows the set as it is now. */
  refresh(): void;
  /** Asks before the score of an open scene is deleted. */
  askFor(sceneId: number): void;
  /** Closes the tab of the row that has the keyboard. False without the keyboard. */
  closeTab(): boolean;
}

export interface WorkstationHost {
  stopBtn: HTMLButtonElement;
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
  /** The set, with the scenes that have a tab. */
  getSet(): Readonly<StoredSet>;
  getActiveSceneId(): number;
  getPlayingSceneId(): number | null;
  onPrimarySceneChanged?(sceneId: number | null): void;
  isPlaying(): boolean;
  getEditor?(): Editor | undefined;
  /** The editor of a scene that is on screen. */
  editorOf(sceneId: number): Editor | undefined;
  /** The editors of the stage: the one of the set, then the one of the replays. */
  stageEditors: readonly Editor[];
  mountStageEditor(host: HTMLElement): void;
  clearAutoEval(): void;
  onPlay?(rewind?: boolean): void;
  onStop?(): void;
  onToast?(text: string): void;
  onLog(line: string): void;
  /** The reason in an answer, with its place in the text. */
  describeFailure(reply: FromFrame): string;
  /** Plays the score of now again, with the setup of now. */
  playAgain(): Promise<void>;
  getSidePanel(): string;
  getBottomPanel(): string;
  onActivateScene(sceneId: number): void;
  /** Closes a tab. The score stays in the set, except `forGood`. */
  onCloseScene(sceneId: number, forGood?: boolean): void;
  onNewScene(name?: string, text?: string, lang?: ScoreLanguage): void;
  onRenameScene(sceneId: number): void;
  onToggleSide(panel: PersistedSidePanel, subTab?: "sounds"): void | Promise<void>;
  onToggleBottom(
    panel: "closed" | "mixer" | "memory" | "examples" | "midi" | "problems" | "log",
  ): void | Promise<void>;
  onOpenVizMode(): void;
  onOpenSettings(): void;
  onAction?(id: string): void;
  askFrame: AskFrameFn;
  /** The settings of the player, as they are now. */
  prefs: UserPrefs;
  onLaneControl?(action: "mute" | "solo" | "clear", lane?: number, value?: number): void;
  onLaneChanged?(): void;
  modalHost?: HTMLElement;
  onCloseModal?(): void;
  onCloseMenu?(): void;
  onEscapeZen?(): boolean;
  onFiles?(files: FileList, samplesOnly?: boolean): void;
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

/** The strength of a picture behind the code. The code area caps it, and hides it when solid. */
export const pictureStrength = (visuals: number, editor: number): number =>
  Math.min(visuals / 100, (1 - editor / 100) ** 2.2);

/** What differs between two texts: all between the start and the end that they share. */
function changedPart(
  prev: string,
  next: string,
): { start: number; prevEnd: number; nextEnd: number } {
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
  return { start, prevEnd, nextEnd };
}

/** Where the line of an offset stands in the window. */
function lineTop(editor: Editor, offset: number): number {
  const line = editor.text().slice(0, offset).split("\n").length - 1;
  return editor.page.querySelectorAll(".ed-line")[line].getBoundingClientRect().top;
}

/** Changes the text of an editor where it differs, so that the caret and the view stay. */
function putText(editor: Editor, next: string): void {
  const prev = editor.text();
  if (prev === next) return;
  const { start, prevEnd, nextEnd } = changedPart(prev, next);
  editor.replaceSlice(start, prevEnd, next.slice(start, nextEnd));
}

export class Workstation {
  private readonly host: WorkstationHost;
  private readonly sheet: LayoutStyleSheet;
  private readonly dock: SplitDock;
  private layout: PersistedLayout;
  private readonly applyDimensions: () => void;
  private restoreSeq = 0;
  private restoring = false;
  private mobilePlayBtn: HTMLButtonElement | null = null;
  private mobileStopBtn: HTMLButtonElement | null = null;
  private mobileAutoBtn: HTMLButtonElement | null = null;
  private laneBarEl: HTMLDivElement | null = null;
  private laneControlsOn = false;
  private laneSig = "";
  private laneList: ScoreLaneInfo[] = [];
  private mutedLanes: ReadonlySet<number> = new Set();
  private soloLane = -1;
  private readonly laneDots = new Map<number, HTMLSpanElement>();
  private readonly laneTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private refusedName = "";
  /** The name of the closed score that opens now. */
  private opening = "";
  /** The scene of a replay. The set does not know it, and its negative id is never used again. */
  private tape: SceneItem | null = null;
  private tapeId = -1;
  /** The setup that runs before the scores. */
  readonly prebakes: Prebakes;
  /** What the pane of a replay or a prebake showed before, and the scene that had the focus. */
  private readonly before = new Map<number, { tab: string; scene: number }>();
  /** Where the hidden editor of the stage is scrolled to. */
  private hiddenScroll: [number, number] = [0, 0];
  /** The scene in the editor of the set, and in the one of the replays. */
  private readonly staged: (SceneItem | undefined)[];
  /** The Set panel, once it was open. */
  setView: SetView | null = null;
  /** The last saved text of each scene of the set. */
  private readonly savedTexts = new WeakMap<SceneItem, string>();
  readonly restored: Promise<void>;

  constructor(host: WorkstationHost) {
    this.host = host;
    this.prebakes = new Prebakes(host);
    window.addEventListener("pagehide", () => this.prebakes.store());
    const { scenes } = host.getSet();
    for (const scene of scenes) this.savedTexts.set(scene, scene.savedText);
    this.staged = [scenes.find((s) => s.id === host.getActiveSceneId())];
    this.sheet = new LayoutStyleSheet();
    const sceneIds = scenes.map((s) => s.id);
    this.layout = loadLayout(sceneIds, host.getActiveSceneId());

    this.applyDimensions = this.wireSplitters();
    this.applyDimensions();
    this.syncPicture();

    this.dock = new SplitDock(host.splitRoot, this.sheet, this.layout.tree, {
      stageWrap: host.stageWrap,
      getTabMeta: (tab) => this.describeTab(tab),
      getPlayingSceneId: () => host.getPlayingSceneId(),
      onPrimarySceneChanged: (id) => host.onPrimarySceneChanged?.(id),
      onActivateScene: (sceneId) => host.onActivateScene(sceneId),
      onCloseScene: (sceneId) => this.closeScene(sceneId),
      onNewScene: () => host.onNewScene(),
      onClearScore: () => host.onAction?.("edit:clear"),
      onRenameScene: (sceneId) => host.onRenameScene(sceneId),
      onClosePanelTab: () => this.syncRailAndPresets(),
      onDockPanel: (panelId) => {
        this.dock.removePanelTab(panelId);
        void this.togglePanel(SIDE_PANELS.has(panelId), panelId, false);
      },
      mountSecondaryScene: (sceneId, el) => host.mountSecondaryScene(sceneId, el),
      mountPanelTab: (panelId, el, tabId) => host.mountPanelTab(panelId, el, tabId),
      onTreeChanged: (tree) => {
        this.layout.tree = tree;
        saveLayout(this.layout);
        this.syncRailAndPresets();
      },
      onFocusPane: (tab, pane) => {
        if (isTouch()) return;
        if (tab?.kind === "panel") focusPanel(pane);
        else host.getEditor?.()?.focus();
      },
    });

    this.wireDockDragHandles();
    this.wireActivityRail();
    this.wirePresetBar();
    this.followClicks();
    this.wireMasterKeys();
    this.mountMobileBar();
    this.mountLaneBar();
    this.wireGlobalKeys();
    this.wireFiles();

    this.restored = this.restorePanels();
    // As in the terminal Studio, the score has the keyboard from the start.
    if (document.activeElement === document.body && !isTouch()) host.getEditor?.()?.focus();
  }

  private async restorePanels(): Promise<void> {
    this.restoring = true;
    const seq = ++this.restoreSeq;
    const { sidePanel, bottomPanel } = this.layout;
    try {
      await Promise.all([
        this.host.getSidePanel() !== sidePanel && this.host.onToggleSide(sidePanel),
        this.host.getBottomPanel() !== bottomPanel && this.host.onToggleBottom(bottomPanel),
      ]);
    } finally {
      if (seq === this.restoreSeq) {
        this.restoring = false;
        this.syncDockSplitters();
      }
    }
  }

  private describeTab(tab: LayoutTab): TabMeta {
    if (tab.kind === "scene" && tab.sceneId !== undefined) {
      const scenes = this.scenes();
      const idx = scenes.findIndex((s) => s.id === tab.sceneId);
      const scene = idx >= 0 ? scenes[idx] : undefined;
      const replay = scene !== undefined && scene === this.tape;
      const playing = this.host.isPlaying() && this.host.getPlayingSceneId() === tab.sceneId;
      const dirty = scene !== undefined && scene.text !== scene.savedText;
      const rw = scene?.rewind ? " ⟲" : "";
      const setup = scene?.setup;
      const mark = setup ? "⚙" : replay ? "replay:" : idx + 1;
      const moves =
        "Drag tab to reorder or drop on any pane edge to split · Shift+arrow reorders, Alt+arrow moves it to a pane";
      return {
        label: scene ? `${mark} ${scene.name}${languageTag(scene)}${rw}` : `scene ${tab.sceneId}`,
        playing,
        dirty,
        setup,
        closable: true,
        title: setup
          ? `Setup that runs before the scores · ${moves}`
          : `${moves} · Double-click or F2 to rename`,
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
          : "Drag panel tab onto any pane edge to split, or drop onto side/bottom dock · Alt+arrow moves it",
    };
  }

  singleDock(): boolean {
    return compactLayout() !== null;
  }

  private wireSplitters(): () => void {
    const bind = (
      handle: HTMLElement,
      target: HTMLElement,
      variable: string,
      onCollapse?: () => void,
    ) => {
      let bounds: PanelBounds;
      let drag: PanelBounds | null = null;
      const current = () => drag ?? bounds;
      const horizontal = () => current().key === "sideWidth";
      const apply = () => {
        const { key, min, max, initial } = bounds;
        const px = Math.max(min, Math.min(max, this.layout[key] ?? initial));
        this.sheet.setVar(variable, `${px}px`);
        handle.setAttribute("aria-valuenow", String(px));
      };
      attachSplitter(handle, {
        axis: () => (horizontal() ? "col" : "row"),
        sign: handle === this.host.vizSplitter ? 1 : -1,
        onDragStart: () => {
          drag = bounds;
        },
        getSize: () => {
          const rect = target.getBoundingClientRect();
          return horizontal() ? rect.width : rect.height;
        },
        setSize: (px) => {
          this.layout[current().key] = Math.round(px);
          apply();
          this.sheet.flush();
        },
        min: () => current().min,
        max: () => current().max,
        defaultSize: () => current().initial,
        snapCollapsePx: () => current().collapseBelow,
        onCollapse,
        onDragEnd: () => {
          drag = null;
          saveLayout(this.layout);
        },
      });
      return (next: PanelBounds) => {
        bounds = next;
        handle.setAttribute(
          "aria-orientation",
          next.key === "sideWidth" ? "vertical" : "horizontal",
        );
        handle.setAttribute("aria-valuemin", String(next.min));
        handle.setAttribute("aria-valuemax", String(next.max));
        apply();
      };
    };
    const host = this.host;
    const side = bind(host.sideSplitter, host.sideDock, "--side-size", () =>
      host.onToggleSide("closed"),
    );
    const bottom = bind(host.bottomSplitter, host.bottomDock, "--bottom-h", () =>
      host.onToggleBottom("closed"),
    );
    const viz = bind(host.vizSplitter, host.vizCanvas, "--viz-h");
    const refresh = () => {
      const bounds = panelBounds();
      side(bounds.side);
      bottom(bounds.bottom);
      viz(bounds.viz);
      this.sheet.flush();
    };
    window.addEventListener("resize", refresh);
    return refresh;
  }

  private wireDockDragHandles(): void {
    // Allow dragging the Side Dock header directly into the center split-tree!
    this.addPaneButton(this.host.sideHead, () => this.host.getSidePanel());
    this.addPaneButton(this.host.bottomHead, () => this.host.getBottomPanel());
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
        const ok =
          target === "side" ? SIDE_PANELS.has(dragged.panelId) : BOTTOM_PANELS.has(dragged.panelId);
        if (!ok) return;
        e.preventDefault();
        e.stopPropagation();
        this.dock.removePanelTab(dragged.panelId);
        if (target === "side") {
          if (this.host.getSidePanel() !== dragged.panelId) {
            void this.host.onToggleSide(dragged.panelId as PersistedSidePanel);
          }
        } else if (this.host.getBottomPanel() !== dragged.panelId) {
          void this.host.onToggleBottom(
            dragged.panelId as "mixer" | "memory" | "examples" | "midi" | "problems" | "log",
          );
        }
      });
    };
    bindDockDrop(this.host.sideDock, "side");
    bindDockDrop(this.host.bottomDock, "bottom");
  }

  /** Adds the button that does what a drag of the head does. */
  private addPaneButton(head: HTMLElement, panel: () => string): void {
    const close = head.querySelector("button");
    const open = document.createElement("button");
    open.type = "button";
    open.className = "tui-x dock-pane-btn";
    open.textContent = "◫";
    open.title = "Open as a pane";
    open.setAttribute("aria-label", open.title);
    open.addEventListener("click", () => {
      const id = panel();
      if (id !== "closed") this.dock.openPanelPane(id as PanelTabId);
    });
    close?.before(open);
    // The panel that closes had the keyboard. A finger would open the keyboard of the screen.
    close?.addEventListener("click", () => {
      this.focusScore();
    });
  }

  /** Gives the master meter the keys of a slider. */
  private wireMasterKeys(): void {
    const meter = document.getElementById("master-canvas");
    if (!meter) return;
    meter.tabIndex = 0;
    const name = { role: "slider", "aria-label": "Master volume in dB" };
    for (const [key, value] of Object.entries(name)) meter.setAttribute(key, value);
    const sync = (): void => {
      const text = document.getElementById("master-db")?.textContent ?? "";
      meter.setAttribute("aria-valuetext", text);
      meter.setAttribute("aria-valuenow", String(Number.parseFloat(text) || 0));
    };
    meter.addEventListener("focus", sync);
    meter.addEventListener("keydown", (event) => {
      const { key } = event;
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      if (key === "ArrowRight") this.host.onAction?.("master:up");
      else if (key === "ArrowLeft") this.host.onAction?.("master:down");
      else if (/^(?:0|Backspace|Delete)$/.test(key)) this.host.onAction?.("master:reset");
      else if (key === "m") this.host.onAction?.("master:mute");
      else return;
      event.preventDefault();
      sync();
    });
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
      // The panel that opens gets the keyboard.
      const key = e.detail === 0;
      const enter = (): void => {
        const opened = this.panelEl(target);
        if (opened && (key || !isTouch())) focusPanel(opened);
      };
      if (target === "visuals") {
        this.toggleVisualsPane(e.shiftKey);
        if (key) enter();
        else this.focusScore();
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
          void Promise.resolve(this.host.onToggleSide(target as PersistedSidePanel)).then(enter);
        }
        return;
      }
      if (BOTTOM_PANELS.has(target)) {
        if (findTab(this.dock.getTree(), `panel:${target}`) !== null) {
          this.dock.removePanelTab(target);
        } else {
          if (this.host.getBottomPanel() !== target) closeVizOnPhone();
          void Promise.resolve(
            this.host.onToggleBottom(
              target as "mixer" | "memory" | "examples" | "midi" | "problems" | "log",
            ),
          ).then(enter);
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

  /** As in the terminal, the keyboard follows a click: to the panel under it or the one that it
   * opens, else to the score. */
  private followClicks(): void {
    for (const [id, panel] of Object.entries({
      "warn-badge": "log",
      "hud-stats": "memory",
      "problems-chip": "problems",
      "orbit-strip": "mixer",
    })) {
      const chip = document.getElementById(id);
      chip?.addEventListener("click", () => this.run(`panel:${panel}`, true));
    }
    // Nothing in these strips keeps the keyboard. The pane tabs need the press, for a drag.
    const strips =
      ".header-row,.preset-bar,.activity-rail,.studio-footer,.lane-bar,.pane-act,.pane-tab-close";
    document.addEventListener("mousedown", (e) => {
      if (isTouch() || !(e.target instanceof Element && e.target.closest(strips))) return;
      e.preventDefault();
      this.focusScore();
    });
    document.addEventListener("pointerup", (e) => {
      if (isTouch() || e.pointerType === "touch" || !(e.target instanceof Element)) return;
      const part = e.target.closest<HTMLElement>(".side-dock,.bottom-dock,.pane-leaf");
      const spot = e.target.closest(".dock-body,.pane-body") ? e : undefined;
      // The click comes first: it can open or close a part of the page.
      setTimeout(() => {
        const at = document.activeElement;
        // Selected text of the page stays, to copy it.
        const none = at?.matches(spot ? "body,.pane-body,.dock-body" : "body");
        if (!(none && getSelection()?.isCollapsed) && !at?.matches(".pane-tab")) return;
        const score = part?.querySelector(".pane-tab.is-active:not(.is-panel-tab)");
        if (part?.getClientRects().length && !score) focusPanel(part, spot);
        else this.focusScore();
      });
    });
    // A slider of the score keeps its own keys. What else types goes to the text.
    document.addEventListener(
      "keydown",
      (e) => {
        const [from] = e.composedPath();
        const chord = (e.ctrlKey || e.altKey || e.metaKey) && !e.getModifierState("AltGraph");
        if (e.key.length !== 1 || chord || !(from instanceof Element)) return;
        if (!from.matches(".ed-inline-slot")) return;
        const vim = document.getElementById("vim-badge");
        const types = vim?.hidden ? /[^-.\d]/.test(e.key) : vim?.textContent === "VIM INSERT";
        if (!types) return;
        e.stopPropagation();
        this.focusScore();
      },
      true,
    );
  }

  /** Tab skips the engine frame, unless the frame shows its button. A parked frame lets go of the
   * keyboard, which the first click on Play gave it. */
  placeFrame(frame: HTMLIFrameElement, place: string): void {
    frame.tabIndex = place === "wake" ? 0 : -1;
    if (place !== "parked") this.syncEngineOverlay();
    else if (document.activeElement === frame) {
      frame.blur();
      this.focusScore();
    }
  }

  /** A finger would open the keyboard of the screen. */
  private focusScore(): void {
    if (!isTouch()) this.host.getEditor?.()?.focus();
  }

  resetLayout(): void {
    this.layout = defaultLayout(this.sceneIds(), this.host.getActiveSceneId());
    this.applyDimensions();
    this.installLayout();
  }

  applyPreset(preset: LayoutPresetId): void {
    if (preset === "visual") this.host.onOpenVizMode();
    this.layout = {
      ...this.layout,
      ...presetLayout(preset, this.sceneIds(), this.host.getActiveSceneId()),
    };
    this.installLayout();
  }

  private installLayout(): void {
    this.restoring = true;
    this.dock.setTree(this.layout.tree, "g1");
    void this.restorePanels().catch(() => {});
  }

  /** The scenes that have a tab: the ones of the set, then the prebakes and the replay. */
  scenes(): readonly SceneItem[] {
    const scenes = [...this.host.getSet().scenes, ...this.prebakes.scenes()];
    return this.tape === null ? scenes : [...scenes, this.tape];
  }

  private sceneIds(): number[] {
    return this.scenes().map((s) => s.id);
  }

  /** The scene of the replay that is open. */
  getTape(): SceneItem | null {
    return this.tape;
  }

  /** The replay has the focus. */
  onTape(): boolean {
    return this.tape !== null && this.host.getActiveSceneId() === this.tape.id;
  }

  /** The other scores of the set, with a tab or without one. A replay is not in the set. */
  private othersOf(scene: SceneItem | undefined): ClosedScore[] {
    if (scene === this.tape) return [];
    const open = this.host.getSet().scenes.filter((other) => other !== scene);
    return [...open, ...closedScores()];
  }

  /** The name of a new scene. A closed score that opens again keeps its name. */
  newName(name: string): string {
    if (name === this.opening) return name;
    return freeName(name, [...this.scenes(), ...closedScores()]);
  }

  /** Why the scene with the focus cannot have a name, or "". */
  renameRefusal(name: string): string {
    const activeId = this.host.getActiveSceneId();
    return nameRefusal(name, this.othersOf(this.scenes().find(({ id }) => id === activeId)));
  }

  /** Why an action is not for the scene with the focus, or "". */
  refusalOf(action: string): string {
    if (this.onTape()) {
      if (action === "scene:save") {
        return "a replay is not a scene of the set - duplicate it to keep its code";
      }
      return action === "scene:delete" ? "only a score can be deleted" : "";
    }
    const activeId = this.host.getActiveSceneId();
    const setup = this.prebakes.scenes().find(({ id }) => id === activeId);
    return setup ? refusalOf(setup.name, action) : "";
  }

  /** Keeps what the pane shows, for when the tab of a replay or a prebake closes. */
  private rememberPane(sceneId: number): void {
    const { host, dock, before } = this;
    const pane = findLeaf(dock.getTree(), dock.paneForScenes(this.sceneIds()));
    before.set(sceneId, { tab: pane?.activeTabId ?? "", scene: host.getActiveSceneId() });
  }

  /** Takes the tab of a replay or a prebake away. Its pane shows again what it showed before. */
  private dropTab(sceneId: number, forget: () => void): void {
    const { host, dock } = this;
    const id = `scene:${sceneId}`;
    const before = this.before.get(sceneId);
    this.before.delete(sceneId);
    let tree = dock.getTree();
    const pane = findTab(tree, id)?.leaf;
    if (before && pane?.activeTabId === id && pane.tabs.some((t) => t.id === before.tab)) {
      tree = activateTab(tree, pane.id, before.tab);
    }
    tree = removeTab(tree, id);
    if (host.getActiveSceneId() === sceneId) {
      const left = pane && findLeaf(tree, pane.id);
      const shown = left?.tabs.find((t) => t.id === left.activeTabId)?.sceneId;
      const { activeId, scenes } = host.getSet();
      const open = this.sceneIds().filter((other) => other !== sceneId);
      const next = [shown, before?.scene, activeId].find(
        (s) => s !== undefined && open.includes(s),
      );
      host.onActivateScene(next ?? scenes[0].id);
    }
    forget();
    dock.setTree(tree);
  }

  /** Opens the tab of a prebake, or brings it to the front, and gives it the keyboard. */
  openPrebake(scope: Scope): void {
    const { host, prebakes } = this;
    const known = prebakes.scenes();
    const scene = prebakes.open(scope);
    if (!known.includes(scene)) this.rememberPane(scene.id);
    host.onActivateScene(scene.id);
    this.syncScenes();
    if (!isTouch()) host.getEditor?.()?.focus();
    host.onToast?.(`${scene.name} - setup that runs before the scores`);
  }

  /** Runs the prebake of a scene. Undefined for a scene that plays. */
  applySetup(sceneId: number): Promise<void> | undefined {
    const { host, prebakes } = this;
    const scope = prebakes.scopeOf(sceneId);
    if (scope === undefined) return undefined;
    return prebakes
      .update(scope)
      .then(() => {
        const { evalAnim } = host.prefs;
        if (evalAnim !== "off") host.editorOf(sceneId)?.flashEval(evalAnim);
      })
      .finally(() => this.refreshLabels());
  }

  private closeScene(sceneId: number): void {
    const { host, prebakes } = this;
    const scope = prebakes.scopeOf(sceneId);
    if (scope === undefined) {
      host.onCloseScene(sceneId);
      return;
    }
    const { name } = prebakes.open(scope);
    this.dropTab(sceneId, () => prebakes.close(scope));
    this.refreshLabels();
    host.onToast?.(`closed ${name} - the Options menu opens it again`);
  }

  /** Shows a save of a replay in the tab of the replay. With `front`, the tab opens at the end of
   * the strip, or comes to the front. The scenes of the set keep their text and their history. */
  showTape(name: string, text: string, lang: ScoreLanguage | undefined, front: boolean): void {
    const { host } = this;
    const focused = host.getActiveSceneId();
    if (this.tape === null) {
      this.tapeId -= 1;
      this.rememberPane(this.tapeId);
      this.tape = { id: this.tapeId, name, text, savedText: text };
    }
    const { tape } = this;
    const editor = host.editorOf(tape.id);
    if (editor) putText(editor, text);
    tape.text = tape.savedText = text;
    tape.lang = lang;
    // The player did not type this.
    host.clearAutoEval();
    host.onActivateScene(front ? tape.id : focused);
    if (front) this.syncScenes();
    else this.refreshLabels();
  }

  /** Closes the tab of the replay. */
  closeTape(): void {
    const { tape } = this;
    if (tape === null) return;
    this.dropTab(tape.id, () => {
      this.tape = null;
    });
    this.tabClosed(tape);
  }

  private playsOn({ id }: SceneItem): boolean {
    return this.host.isPlaying() && this.host.getPlayingSceneId() === id;
  }

  /** Says where a score is without its tab, and that it plays on. */
  tabClosed(scene: SceneItem): void {
    const { name } = scene;
    const plays = this.playsOn(scene);
    let note = plays ? `"${name}" plays on until you stop it or play another scene` : "";
    if (scene.id > 0) {
      note = `closed "${name}" - it stays in the Set panel (Ctrl+B)`;
      if (plays) note += ", and plays on until you stop it";
    }
    if (note) this.host.onToast?.(note);
  }

  // ── The scores of the set ──────────────────────────────────────────────────

  /** Every score of the set, with a tab or without one. */
  setScores(): SetScore[] {
    const { host } = this;
    return setScores(host.getSet().scenes, host.getActiveSceneId());
  }

  setName(): string {
    return this.host.getSet().setName;
  }

  /** Brings a score to the front and gives it the keyboard. A closed one gets a tab again. */
  openScore(score: SetScore): void {
    const { host } = this;
    const { sceneId, name, text, lang, savedAt } = score;
    if (sceneId === undefined) {
      this.opening = name;
      host.onNewScene(name, text, lang);
      this.opening = "";
      const scene = host.getSet().scenes.at(-1);
      if (scene) scene.savedAt = savedAt;
      // The set is stored by now, so the score is never without a place.
      dropClosed(score);
      this.setView?.refresh();
    } else {
      host.onActivateScene(sceneId);
      this.focusScene(sceneId);
    }
    // A finger would open the keyboard of the screen.
    if (isTouch()) host.getEditor?.()?.blur?.();
    else host.getEditor?.()?.focus();
  }

  closeScore({ sceneId }: SetScore): void {
    if (sceneId !== undefined) this.host.onCloseScene(sceneId);
  }

  /** Takes a score out of the set. The strip never stays without a score. */
  deleteScore(score: SetScore): void {
    const { host } = this;
    const { scenes } = host.getSet();
    const scene = scenes.find(({ id }) => id === score.sceneId);
    let note = `deleted "${score.name}"`;
    if (scene) {
      const last = scenes.length === 1;
      const plays = this.playsOn(scene);
      if (last) {
        const list = this.setScores();
        const at = list.findIndex(({ sceneId }) => sceneId === scene.id);
        const next = list[at + 1] ?? list[at - 1];
        if (next) this.openScore(next);
        note += next ? " · opened " : " · new empty score ";
      }
      host.onCloseScene(scene.id, true);
      if (last) note += `"${host.getSet().scenes[0].name}"`;
      if (plays) note += " · it plays on until you stop it";
    } else dropClosed(score);
    host.onToast?.(note);
  }

  /** Keeps a score before its tab closes. False when the browser has no room for it. */
  keepScene(scene: SceneItem): boolean {
    const unsaved = scene.text !== scene.savedText;
    const kept = keepClosed([{ ...scene, savedAt: unsaved ? Date.now() : scene.savedAt }]);
    if (!kept) {
      this.host.onToast?.(`"${scene.name}" is not closed - the browser has no room for its text`);
    }
    return kept;
  }

  /** Keeps the scores that the set of a file replaces, and its prebake as one more score. False
   * when there is no room for them. */
  keepSet(next: StoredSet, { closed, prebake }: SetFile): boolean {
    const { host, prebakes } = this;
    const { scenes, setName } = host.getSet();
    const text = prebakes.textOf(1);
    const last = text === prebake ? scenes : [...scenes, { name: `${setName} prebake`, text }];
    const kept = keepForSet(last, next.scenes, closed);
    if (kept) prebakes.takeSet(prebake);
    else host.onToast?.("The set is not loaded - the browser has no room for your scores");
    return kept;
  }

  /** The file of the score with the focus, or of the whole set. */
  fileOf(action: string): { name: string; text: string; mime: string; note: string } | undefined {
    const { host } = this;
    const textOf = ({ id, text }: SceneItem): string => host.editorOf(id)?.text() ?? text;
    if (action === "file:export-set") {
      const set = host.getSet();
      const scenes = set.scenes.map((scene) => ({ ...scene, text: textOf(scene) }));
      const closed = closedScores();
      const prebake = this.prebakes.textOf(1);
      const file = {
        ...set,
        scenes,
        ...(prebake ? { prebake } : {}),
        ...(closed.length > 0 ? { closed } : {}),
      };
      return {
        name: `${set.setName}.rustel-set.json`,
        text: JSON.stringify(file, null, 2),
        mime: "application/json",
        note: `Exported set "${set.setName}"`,
      };
    }
    const scene = this.scenes().find(({ id }) => id === host.getActiveSceneId());
    if (action !== "file:export-scene" || !scene) return undefined;
    const name = `${scene.name}.${scene.lang ?? "strudel"}`;
    return { name, text: textOf(scene), mime: "text/plain", note: `Exported ${name}` };
  }

  /** Opens the Set panel on the scene with the focus, with the question of a delete. */
  private async askDelete(): Promise<void> {
    const { host } = this;
    const sceneId = host.getActiveSceneId();
    if (!this.panelEl("set")) await host.onToggleSide("set");
    else if (host.getSidePanel() !== "set") this.dock.openPanelTab("set");
    this.setView?.askFor(sceneId);
  }

  /** Moves the border of a panel of the side dock, or of its pane. */
  widenSide(panel: PanelTabId, by: number): void {
    const say = (note: string) => this.host.onToast?.(note);
    if (findTab(this.dock.getTree(), `panel:${panel}`)) {
      const note = this.dock.paneCommand(by > 0 ? "wider" : "narrower");
      if (note) say(note);
      return;
    }
    const { key, min, max, initial } = panelBounds().side;
    const clamp = (px: number): number => Math.max(min, Math.min(max, px));
    const now = clamp(this.layout[key] ?? initial);
    const next = clamp(now + by);
    if (next === now) say(`the panel is as ${by > 0 ? "large" : "small"} as it goes`);
    this.layout[key] = next;
    this.applyDimensions();
    saveLayout(this.layout);
  }

  /** Shows a scene on the stage: in the editor of the set, or in the one of the replays. The other
   * one waits with its text and its undo history. */
  stageEditor(scene: SceneItem): Editor | undefined {
    const { stageWrap, stageEditors, mountStageEditor } = this.host;
    const replay = scene === this.tape;
    const wraps = [...stageWrap.querySelectorAll<HTMLElement>(".editor")];
    if (replay && wraps.length === 1) {
      const wrap = document.createElement("div");
      wrap.className = "editor";
      wrap.hidden = true;
      wraps[0].after(wrap);
      wraps.push(wrap);
      mountStageEditor(wrap);
    }
    const next = Number(replay);
    if (wraps[next].hidden) {
      const last = wraps[1 - next];
      const held = document.activeElement === last;
      const { scrollLeft, scrollTop } = stageEditors[1 - next].page;
      last.hidden = true;
      wraps[next].hidden = false;
      stageEditors[next].page.scrollTo(...this.hiddenScroll);
      this.hiddenScroll = [scrollLeft, scrollTop];
      if (held) stageEditors[next].focus();
    }
    const editor = stageEditors[next];
    const shown = this.staged[next];
    if (editor && shown !== scene) {
      if (shown) leaveScene(editor, shown);
      openScene(editor, scene);
      this.staged[next] = scene;
    }
    return editor;
  }

  /** Gives each scene a tab, and shows the active one. */
  syncScenes(): void {
    for (const scene of this.host.getSet().scenes) {
      if (this.savedTexts.has(scene)) continue;
      this.savedTexts.set(scene, scene.savedText);
      scene.savedAt ??= Date.now();
    }
    const ids = this.sceneIds();
    const activeId = this.host.getActiveSceneId();
    const tree = this.dock.getTree();
    const next = reconcileScenes(tree, ids, activeId, this.dock.paneForScenes(ids));
    const home = findTab(next, `scene:${activeId}`);
    if (next === tree || home === null) this.dock.focusScene(activeId);
    else this.dock.setTree(activateTab(next, home.leaf.id, home.tab.id), home.leaf.id);
    this.refreshLabels();
  }

  focusScene(sceneId: number): void {
    this.dock.focusScene(sceneId);
  }

  refreshLabels(): void {
    this.prebakes.store();
    this.dock.refreshTabLabels();
    this.setView?.refresh();
    this.syncHeader();
  }

  /** Names the scene with the focus in the header. */
  private syncHeader(): void {
    const el = document.getElementById("hud-scene");
    const activeId = this.host.getActiveSceneId();
    const scene = this.scenes().find(({ id }) => id === activeId);
    if (!el || !scene) return;
    const dirty = scene.text !== scene.savedText;
    const home = scene === this.tape ? "replay" : this.setName();
    const name = `${scene.name}${languageTag(scene)}${dirty ? " ●" : ""}`;
    el.textContent = scene.setup ? `⚙ ${name}` : `${home} ▸ ${name}`;
    el.classList.toggle("is-dirty", dirty);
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
        saveLayout(this.layout);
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

  /** The part of the page that shows a panel, or null while the panel is closed. */
  private panelEl(panel: PanelTabId): HTMLElement | null {
    const { host } = this;
    const pane = findTab(this.dock.getTree(), `panel:${panel}`);
    if (pane)
      return host.splitRoot.querySelector(`.pane-leaf[data-leaf="${CSS.escape(pane.leaf.id)}"]`);
    if (host.getSidePanel() === panel) return host.sideDock;
    return host.getBottomPanel() === panel ? host.bottomDock : null;
  }

  /** Opens a panel and gives it the keyboard. A key gives an open panel the keyboard first, and
   * closes the panel that has it. A menu entry closes an open panel at once, and so does the key
   * of the Set panel. */
  private async togglePanel(side: boolean, name: string, menu: boolean): Promise<void> {
    const { host } = this;
    const shown = host.getBottomPanel();
    const toggle = name === "toggle";
    const panel = (toggle ? (shown === "closed" ? "mixer" : shown) : name) as PanelTabId;
    const pane = !toggle ? findTab(this.dock.getTree(), `panel:${panel}`) : null;
    const inPane = pane !== null;
    const whole = toggle || (panel === "set" && !inPane);
    const el = this.panelEl(panel);
    const shownInPane = !inPane || pane.leaf.activeTabId === pane.tab.id;
    const held = shownInPane && (el?.contains(document.activeElement) ?? false);
    if (el && !held && !menu && !whole) {
      if (inPane) this.dock.openPanelTab(panel);
    } else if (inPane) {
      if (menu) this.dock.removePanelTab(panel);
    } else if (side) {
      await host.onToggleSide(panel as Parameters<WorkstationHost["onToggleSide"]>[0]);
    } else {
      await host.onToggleBottom(panel as Parameters<WorkstationHost["onToggleBottom"]>[0]);
    }
    // A finger would open the keyboard of the screen.
    if (menu && isTouch()) return;
    const open = this.panelEl(panel);
    if (!open || held) host.getEditor?.()?.focus();
    else focusPanel(open);
  }

  /** Runs an action of the workspace. False leaves it to the app. */
  run(action: string, menu = false): boolean {
    const own: Record<string, () => void> = {
      "edit:format": () => void this.formatActive(),
      "view:reset-layout": () => this.resetLayout(),
      "viz:tab": () => this.toggleVisualsPane(),
      "viz:split": () => this.toggleVisualsPane(true),
      "pane:split": () => this.splitRight(),
      "pane:hop": () => this.dock.hopPane(),
      "focus:panel": () => this.nextPanel(),
      "scene:close": () => {
        if (!this.setView?.closeTab()) this.closeScene(this.host.getActiveSceneId());
      },
      "scene:delete": () => void this.askDelete(),
      "menu:open": () => document.querySelector<HTMLElement>(".menu-trigger")?.click(),
      "opt:global-prebake": () => this.openPrebake(0),
      "opt:local-prebake": () => this.openPrebake(1),
    };
    const setup = this.prebakes.scopeOf(this.host.getActiveSceneId());
    if (setup !== undefined) {
      const save = () => {
        this.prebakes.save(setup);
        this.refreshLabels();
      };
      own["scene:save"] = () => void (this.formatOnSave()?.then(save) ?? save());
    }
    const refusal = this.refusalOf(action);
    const [dock, panel] = action.split(":");
    if (refusal) this.host.onToast?.(refusal);
    else if (Object.hasOwn(own, action)) own[action]();
    else if (action.startsWith("file:import-")) {
      document.getElementById(`pick-${action.slice("file:import-".length)}`)?.click();
    } else if ((dock === "side" && panel !== "docs") || dock === "panel")
      void this.togglePanel(dock === "side", panel, menu);
    else if (action.startsWith("layout:")) this.applyPreset(action.slice(7) as LayoutPresetId);
    else if (action.startsWith("pane:")) {
      const note = this.dock.paneCommand(action.slice(5));
      if (note) this.host.onToast?.(note);
    } else return false;
    return true;
  }

  /** Gives the keyboard to the next panel on screen, then to the rail, then to the score. */
  private nextPanel(): void {
    const { splitRoot, sideDock, bottomDock, activityRail } = this.host;
    const more = ".device-dock,.replay-bar,.sliders-bar,.lane-bar";
    const panels = [...splitRoot.querySelectorAll<HTMLElement>(".pane-leaf")]
      .filter((pane) => pane.querySelector(".pane-tab.is-active.is-panel-tab"))
      .concat(sideDock, bottomDock, ...document.querySelectorAll<HTMLElement>(more), activityRail)
      .filter((panel) => panel.getClientRects().length > 0);
    const at = panels.findIndex((panel) => panel.contains(document.activeElement));
    if (panels[at + 1]) focusPanel(panels[at + 1]);
    else this.host.getEditor?.()?.focus();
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

  syncTransport(playing: boolean, unavailable: boolean, action: StopAction, phase: string): void {
    const state = document.getElementById("state-word");
    if (state) {
      state.className = action === "idle" ? "state-word" : `state-word ${phase}`;
      state.textContent =
        action !== "idle"
          ? phase.toUpperCase()
          : phase === "broken"
            ? "ERROR"
            : unavailable
              ? "BOOT"
              : "STOPPED";
    }
    const tag = document.getElementById("play-tag");
    if (tag) tag.textContent = playing ? "▶ eval" : "▶ play";
    syncStop(this.host.stopBtn, action);
    this.syncMobileTransport(playing, unavailable, action);
  }

  private syncMobileTransport(playing: boolean, unavailable: boolean, action: StopAction): void {
    if (this.mobilePlayBtn === null || this.mobileStopBtn === null) return;
    this.mobilePlayBtn.textContent = playing ? "▶ eval" : "▶ play";
    this.mobilePlayBtn.classList.toggle("is-live", playing);
    this.mobilePlayBtn.disabled = unavailable;
    syncStop(this.mobileStopBtn, unavailable ? "idle" : action, true);
  }

  syncAutoEval(on: boolean): void {
    if (this.mobileAutoBtn === null) return;
    this.mobileAutoBtn.classList.toggle("is-on", on);
    this.mobileAutoBtn.setAttribute("aria-pressed", String(on));
  }

  /** Formats the statements that the selection touches, or the whole score without a selection. */
  async formatActive(): Promise<void> {
    const ed = this.host.getEditor?.();
    if (!ed) return;
    const [from, to] = ed.selection?.() ?? [0, 0];
    const said = await this.format(
      this.host.getActiveSceneId(),
      ed,
      from < to ? [from, to] : undefined,
    ).catch((error: Error) => `Cannot format: ${error.message}`);
    if (said) this.host.onToast?.(said);
  }

  /** Formats a score before an update or a save, when the settings ask for it. The score of a tape
   * and one with an error stay as they are, and the update says what is wrong. */
  formatOnSave(sceneId = this.host.getActiveSceneId()): Promise<unknown> | undefined {
    const { host, tape } = this;
    const formats = host.prefs.format.onSave && sceneId !== tape?.id;
    const ed = formats ? host.editorOf(sceneId) : undefined;
    return ed && this.format(sceneId, ed).catch(() => {});
  }

  /** Formats the statements that a range touches. Returns what to say about it, or nothing when the
   * score changed in the meantime. */
  private async format(
    sceneId: number,
    ed: Editor,
    range?: readonly [number, number],
  ): Promise<string | undefined> {
    const { host } = this;
    const prev = ed.text();
    const scene = this.scenes().find((s) => s.id === sceneId);
    if (!scene || this.languageOf(scene, prev) !== "strudel") {
      throw new Error("the score is not Strudel");
    }
    const [from, to] = range ?? [0, prev.length];
    const options = host.prefs.format;
    const reply = await host.askFrame((id) => ({
      type: "format",
      id,
      text: prev,
      from,
      to,
      options,
    }));
    if (reply.type === "failed") throw new Error(reply.error);
    if (reply.type !== "formatted" || ed.text() !== prev) return undefined;
    const { edit } = reply;
    if (!edit) return "Nothing to format";
    const next = prev.slice(0, edit.from) + edit.text + prev.slice(edit.to);
    if (next === prev) return "Already formatted";
    const { start, prevEnd, nextEnd } = changedPart(prev, next);
    const follow = (at: number) => followLayout(prev, next, at);
    // The caret keeps its place on the page, or the first line does when the caret is off the page.
    const caret = ed.caret();
    const { left, top, bottom } = ed.page.getBoundingClientRect();
    const caretTop = lineTop(ed, caret);
    const held = caretTop >= top && caretTop < bottom ? caret : ed.offsetFromPoint(left, top);
    const before = lineTop(ed, held);
    ed.replaceSlice(start, prevEnd, next.slice(start, nextEnd), "", follow(caret));
    ed.page.scrollTop += lineTop(ed, follow(held)) - before;
    return range ? "Formatted selection" : "Formatted score";
  }

  /** The language to read a score in: the one its `@lang` names, else the one of its scene. */
  languageOf(scene: SceneItem, text: string): ScoreLanguage {
    const declared = this.host.prefs.syncNameFromTitle ? declaredLanguage(text) : undefined;
    return declared ?? scene.lang ?? "strudel";
  }

  /** Keeps when the text of a scene was saved. */
  noteSave(scene: SceneItem): void {
    if (this.savedTexts.get(scene) === scene.savedText) return;
    this.savedTexts.set(scene, scene.savedText);
    scene.savedAt = Date.now();
  }

  /** After an update or a save, gives a scene what its score says about itself: the language it
   * was read in, and the name in its `@title`. */
  syncMetadata(scene: SceneItem, language: ScoreLanguage = scene.lang ?? "strudel"): void {
    const { prefs, onToast } = this.host;
    if (scene === this.tape) return;
    this.noteSave(scene);
    if (!prefs.syncNameFromTitle) return;
    if (language !== (scene.lang ?? "strudel")) {
      scene.lang = language;
      onToast?.(`"${scene.name}" is written in ${languageLabel(language)} - its @lang`);
    }
    const name = sceneTitle(scene.text, scene.lang);
    if (name === null || name === scene.name) return;
    if (nameRefusal(name, this.othersOf(scene))) {
      // The score keeps its title, so each update would say it again.
      if (this.refusedName !== name) {
        onToast?.(`"${scene.name}" keeps its name - another scene has its @title "${name}"`);
      }
      this.refusedName = name;
      return;
    }
    this.refusedName = "";
    scene.name = name;
  }

  /** What to call a score: its `@title`, else the name of its scene. */
  titleOf(scene: SceneItem): string {
    return scoreTitle(scene.text, scene.lang) || scene.name;
  }

  /** Reads a scene in another language. Its `@lang` field follows, as one edit of its editor. */
  setLanguage(scene: SceneItem, language: ScoreLanguage): void {
    scene.lang = language;
    const editor = this.host.getEditor?.();
    if (!editor || !this.host.prefs.syncNameFromTitle) return;
    const edit = langFieldEdit(editor.text(), language);
    if (edit) editor.replaceSlice(edit.from, edit.to, edit.insert);
  }

  /** Applies the opacity settings to the pictures behind the code. */
  syncPicture(): void {
    const { vizOpacity, editorOpacity } = this.host.prefs;
    const strength = pictureStrength(vizOpacity, editorOpacity);
    this.sheet.setRule(".stage-wrap.viz-backdrop .viz-canvas", `opacity:${strength}`);
    this.sheet.flush();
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

  /** Mutes these lanes and no other, and lets `solo` play alone, or none with -1. */
  setLanes(muted: ReadonlySet<number>, solo: number): void {
    const { mutedLanes, soloLane, host } = this;
    if (muted.size > 0 || solo >= 0) {
      for (const lane of muted) if (!mutedLanes.has(lane)) host.onLaneControl?.("mute", lane, 1);
      for (const lane of mutedLanes) if (!muted.has(lane)) host.onLaneControl?.("mute", lane, 0);
      if (solo !== soloLane) host.onLaneControl?.("solo", solo);
    } else if (mutedLanes.size > 0 || soloLane >= 0) {
      host.onLaneControl?.("clear");
    } else return;
    this.mutedLanes = new Set(muted);
    this.soloLane = solo;
    this.renderLaneBar(true);
    host.onLaneChanged?.();
  }

  toggleLaneMute(lane: number): void {
    const muted = new Set(this.mutedLanes);
    if (!muted.delete(lane)) muted.add(lane);
    this.setLanes(muted, this.soloLane);
  }

  toggleLaneSolo(lane: number): void {
    this.setLanes(this.mutedLanes, this.soloLane === lane ? -1 : lane);
  }

  clearLaneControls(): void {
    this.setLanes(new Set(), -1);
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
    this.laneControlsOn = this.host.prefs.laneControls;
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
      clr.addEventListener("click", () => this.clearLaneControls());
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
    const action = this.host.stopBtn.dataset.stop;
    this.syncMobileTransport(
      this.host.isPlaying(),
      document.getElementById("play")?.hasAttribute("disabled") ?? false,
      action === "stop" || action === "cut" ? action : "idle",
    );
    transport.append(playBtn, stopBtn);

    const autoBtn = mkBtn("auto", "auto", "mb-btn", "Toggle auto-evaluate while typing", () => {
      this.host.onAction?.("opt:autoeval");
      keepKbdFocus();
    });
    this.mobileAutoBtn = autoBtn;
    this.syncAutoEval(this.host.prefs.autoEvaluate);

    strip.append(
      autoBtn,
      mkBtn("ac", "ac", "mb-btn mb-ac", "Autocomplete", () => {
        const ed = this.host.getEditor?.();
        if (!ed) return;
        ed.focus();
        ed.openAutocomplete();
      }),
      mkBtn("samples", "samples", "mb-btn", "Toggle samples", () => {
        this.host.getEditor?.()?.closeAutocomplete?.();
        void this.host.onToggleSide("reference", "sounds");
      }),
      mkBtn("doc", "doc", "mb-btn mb-doc", "Toggle documentation panel", () => {
        this.host.onAction?.("side:docs");
      }),
      mkBtn("fmt", "fmt", "mb-btn mb-fmt", "Format score", () => {
        void this.formatActive();
        keepKbdFocus();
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
      ["''", "single", "''", 1, "Insert single quotes"],
      ["_", "underscore", "_", 0, "Insert underscore"],
    ];
    for (const [label, key, snippet, back, aria] of syms) {
      strip.append(
        mkBtn(label, `sym-${key}`, "mb-btn mb-sym", aria, () => {
          this.host.getEditor?.()?.insertSnippet(snippet, back);
        }),
      );
    }

    strip.append(
      mkBtn("//", "sym-comment", "mb-btn mb-sym", "Toggle line comment", () => {
        const ed = this.host.getEditor?.();
        ed?.toggleComment();
        ed?.focus();
      }),
    );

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
      "panel:problems": "A+e",
      "panel:toggle": "M+j",
      "side:docs": "M+d A+d",
      "side:knobs": "MS+k A+k",
      "side:outline": "A+o",
      "side:reference": "A+r",
      "side:set": "M+b",
      "pane:split": "M+e M+\\",
      "pane:hop": "F10",
      "focus:panel": "S+F10 S+F4",
      "menu:open": "A+/",
      "view:zen": "F11 M+k",
      "view:piano": "A+p",
      "file:import-score": "M+o",
      "file:import-set": "MS+o",
      "file:share": "A+s",
      "file:share-md": "AS+s",
      "opt:settings": "M+,",
      "opt:devices": "M+p",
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
      if (key === "Escape" && document.activeElement === document.body) {
        this.host.getEditor?.()?.focus();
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
      const field = event.composedPath()[0];
      if (/^Page(?:Up|Down)$/.test(key) && !mod && !altKey && isScoreField(field)) {
        const editor = this.host.getEditor?.();
        if (editor && pageCaret(editor, field, key === "PageDown", shiftKey)) {
          event.preventDefault();
        }
        return;
      }
      const scene = /^[1-9]$/.test(k) ? this.host.getSet().scenes[Number(k) - 1] : undefined;
      if (altKey && !mod && !shiftKey && scene) {
        event.preventDefault();
        this.host.onCloseMenu?.();
        this.host.onActivateScene(scene.id);
        this.focusScene(scene.id);
        this.host.getEditor?.()?.focus();
        return;
      }
      const mods = `${mod ? "M" : ""}${altKey ? "A" : ""}${shiftKey ? "S" : ""}`;
      const action = chords.get(mods ? `${mods}+${k}` : k);
      if (action !== undefined) {
        event.preventDefault();
        if (action === "transport:stop" && event.repeat) return;
        if (altKey) this.host.onCloseMenu?.();
        this.host.onAction?.(action);
      }
    });
  }

  private wireFiles(): void {
    for (const picker of document.querySelectorAll<HTMLInputElement>('input[id^="pick-"]')) {
      picker.addEventListener("change", () => {
        if (!picker.files?.length) return;
        this.host.onFiles?.(picker.files, picker.id === "pick-samples");
        picker.value = "";
      });
    }
    const banner = document.getElementById("drop-banner");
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
          if (e.dataTransfer?.files?.length) this.host.onFiles?.(e.dataTransfer.files);
        }
      });
    }
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
  }
}

const languageLabel = (language: ScoreLanguage): string =>
  language === "scd" ? "SuperCollider" : language[0].toUpperCase() + language.slice(1);

/** What a tab says about a language that is not Strudel. */
const languageTag = ({ lang }: SceneItem): string =>
  lang && lang !== "strudel" ? ` [${lang}]` : "";

const isTouch = (): boolean => matchMedia("(pointer:coarse)").matches;

const isScoreField = (target: EventTarget | undefined): target is HTMLTextAreaElement =>
  target instanceof HTMLTextAreaElement && target.classList.contains("ed-input");

/** Moves the caret of the score by a page. The browser pages by the height of the text field,
 * which is one pixel. */
function pageCaret(
  editor: Editor,
  field: HTMLTextAreaElement,
  down: boolean,
  extend: boolean,
): boolean {
  const root = field.getRootNode() as ShadowRoot;
  const caret = root.querySelector(".ed-caret")?.getBoundingClientRect();
  const view = root.querySelector(".ed-scroller")?.clientHeight;
  if (!caret || !view || caret.height === 0) return false;
  const page = Math.max(caret.height, view - caret.height) * (down ? 1 : -1);
  const to = editor.offsetFromPoint(caret.left, caret.top + caret.height / 2 + page);
  const { selectionStart: start, selectionEnd: end } = field;
  const anchor = field.selectionDirection === "backward" ? end : start;
  const from = extend ? anchor : to;
  const side = to < from ? "backward" : "forward";
  field.setSelectionRange(Math.min(from, to), Math.max(from, to), side);
  return true;
}

/** Gives the keyboard to a panel: to the control next to a click in it, else to its list or to its
 * first control. */
function focusPanel(panel: HTMLElement, click?: MouseEvent): void {
  const body =
    panel.querySelector<HTMLElement>(".pane-panel-scroll") ??
    panel.querySelector<HTMLElement>(".pane-body, .dock-body") ??
    panel;
  const controls = "[data-keys],button,input,select,textarea,a[href],[tabindex='0']";
  const shown = [...body.querySelectorAll<HTMLElement>(controls)].filter(
    (el) => el.getClientRects().length > 0 && !el.hasAttribute("disabled"),
  );
  let near = shown.find((el) => el.dataset.keys !== undefined) ?? shown[0];
  if (click) {
    const { clientX: x, clientY: y } = click;
    // The same row is nearer than the next one.
    const gap = (el: HTMLElement): number => {
      const { left, right, top, bottom } = el.getBoundingClientRect();
      return Math.hypot(Math.max(left - x, x - right, 0) / 4, Math.max(top - y, y - bottom, 0));
    };
    shown.sort((a, b) => gap(a) - gap(b));
    near = shown[0]?.closest<HTMLElement>("[data-keys]") ?? shown[0];
  }
  const tabs = near?.matches(".sub-tab") ? near.parentElement : null;
  const target = tabs?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? near;
  // A panel without a control yet keeps the keyboard for the first one it gets.
  if (!target) body.tabIndex = -1;
  (target ?? body).focus({ preventScroll: click !== undefined });
}

export function createWorkstation(host: WorkstationHost): Workstation {
  keepOffline();
  return new Workstation(host);
}

export function mountLazyPanelTab(
  panelId: PanelTabId,
  container: HTMLElement,
  tabId: string | undefined,
  ensureTools: () => Promise<{
    mountPanelTab(
      panelId: PanelTabId,
      container: HTMLElement,
      onChange: () => void,
      tabId?: string,
    ): () => void;
  }>,
  getWs: () => Workstation | null,
  syncVisualConfig: () => void,
): () => void {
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
        getWs()?.refreshLabels();
      },
      tabId,
    );
    getWs()?.refreshLabels();
    getWs()?.syncDockSplitters();
  });
  return () => {
    disposed = true;
    innerCleanup?.();
  };
}

/** What the app gives to each score editor besides its scene. */
export type EditorHooks = Pick<EditorOptions, "onStop" | "onCommand" | "onAction" | "onVimStatus">;

/** The undo steps, the caret and the scroll of a scene, from the last editor that showed it. */
interface Kept {
  steps: unknown[][];
  caret: [number, number];
  scroll: [number, number];
}

const kept = new WeakMap<SceneItem, Kept>();

function leaveScene(editor: Editor, scene: SceneItem): void {
  const { scrollLeft, scrollTop } = editor.page;
  kept.set(scene, {
    steps: editor.steps.map((list) => [...list]),
    caret: editor.selection?.() ?? [0, 0],
    scroll: [scrollLeft, scrollTop],
  });
}

function openScene(editor: Editor, scene: SceneItem): void {
  const { steps, caret, scroll } = kept.get(scene) ?? { steps: [], caret: [0, 0], scroll: [0, 0] };
  editor.setText(scene.text);
  editor.steps.forEach((list, i) => void list.splice(0, list.length, ...(steps[i] ?? [])));
  editor.selectRange(...caret);
  const place = () => editor.page.scrollTo(...scroll);
  place();
  // A new pane is not in the page yet.
  queueMicrotask(place);
}

/** The editors of panes that the layout took down. It builds each pane again in the same turn, and
 * a pane that still shows its scene takes its editor back, with its undo history. */
const parked = new Map<
  SceneItem,
  { wrap: HTMLElement; editor: Editor; scroll: [number, number] }
>();

export function mountScenePane(
  sceneId: number,
  container: HTMLElement,
  scene: SceneItem | undefined,
  factory: typeof CreateEditorFn | null,
  editors: Map<number, Editor>,
  completions: CompletionProvider,
  hooks: EditorHooks,
  onPlay: (id: number, rewind?: boolean) => void,
  onChange: (scene: SceneItem, text: string) => void,
  onDropInsert: (ed: Editor, offset: number, raw: string) => void,
  applyPrefs: (ed: Editor) => void,
  onFlush: () => void,
): () => void {
  const back = scene && parked.get(scene);
  const wrap = back?.wrap ?? document.createElement("div");
  wrap.className = "editor";
  container.replaceChildren(wrap);
  if (!scene || factory === null) return () => wrap.remove();
  const secondary =
    back?.editor ??
    factory({
      ...hooks,
      parent: wrap,
      text: scene.text,
      label: scene.name,
      onPlay: (rewind) => onPlay(scene.id, rewind),
      onChange: (text) => onChange(scene, text),
      onDropInsert: (offset, raw) => onDropInsert(secondary, offset, raw),
    });
  editors.set(sceneId, secondary);
  if (back) {
    parked.delete(scene);
    secondary.setText(scene.text);
    // The pane is not in the page yet.
    queueMicrotask(() => secondary.page.scrollTo(...back.scroll));
  } else {
    applyPrefs(secondary);
    secondary.setCompletionProvider(completions);
    openScene(secondary, scene);
  }
  return () => {
    if (editors.get(sceneId) === secondary) {
      scene.text = secondary.text();
      onFlush();
      editors.delete(sceneId);
    }
    const { scrollLeft, scrollTop } = secondary.page;
    parked.set(scene, { wrap, editor: secondary, scroll: [scrollLeft, scrollTop] });
    leaveScene(secondary, scene);
    wrap.remove();
    queueMicrotask(() => {
      if (parked.delete(scene)) secondary.destroy?.();
    });
  };
}
