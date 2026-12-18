// VS Code-style binary split-tree DOM renderer with 5-zone drag-to-split ghost overlays,
// horizontal tab reordering, pointer-capture splitters, and dock drag-in/drag-out.

import { attachSplitter } from "./resize.ts";
import type { LayoutStyleSheet } from "./sheets.ts";
import {
  activateTab,
  clampRatio,
  type DropZone,
  findLeaf,
  findTab,
  type LayoutNode,
  type LayoutTab,
  type LeafNode,
  listLeaves,
  moveTab,
  nextVisualsTab,
  type PanelTabId,
  panelTab,
  removeTab,
  sceneTab,
  setSplitRatio,
  splitLeafWithTab,
  VALID_PANELS,
} from "./tree.ts";

export const TAB_MIME = "application/x-rustel-tab";

export interface TabMeta {
  label: string;
  playing?: boolean;
  dirty?: boolean;
  closable: boolean;
  title?: string;
}

export interface DockHost {
  stageWrap: HTMLElement;
  getTabMeta(tab: LayoutTab): TabMeta;
  getPlayingSceneId(): number | null;
  onPrimarySceneChanged?(sceneId: number | null): void;
  onActivateScene(sceneId: number): void;
  onCloseScene(sceneId: number): void;
  onNewScene(): void;
  onClearScore?(): void;
  onRenameScene(sceneId: number): void;
  onClosePanelTab(panelId: PanelTabId): void;
  mountSecondaryScene(sceneId: number, host: HTMLElement): () => void;
  mountPanelTab(panelId: PanelTabId, host: HTMLElement, tabId: string): () => void;
  onTreeChanged(tree: LayoutNode, focusedLeafId: string): void;
}

let activeDrag: LayoutTab | null = null;

export function startExternalPanelDrag(e: DragEvent, panelId: PanelTabId, tabId?: string): void {
  const tab = panelTab(panelId, tabId);
  activeDrag = tab;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(TAB_MIME, JSON.stringify(tab));
    e.dataTransfer.setData("text/plain", tab.id);
  }
}

export function endExternalDrag(): void {
  activeDrag = null;
}

export function isTabDragEvent(e: DragEvent): boolean {
  if (activeDrag !== null) return true;
  const types = e.dataTransfer?.types;
  return types ? types.includes(TAB_MIME) : false;
}

export function readDraggedTab(e: DragEvent): LayoutTab | null {
  if (activeDrag !== null) return activeDrag;
  const raw = e.dataTransfer?.getData(TAB_MIME);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object") return null;
    const obj = parsed as Partial<LayoutTab>;
    if (
      obj.kind === "scene" &&
      typeof obj.sceneId === "number" &&
      Number.isSafeInteger(obj.sceneId) &&
      obj.sceneId >= 0
    ) {
      if (obj.id !== undefined && obj.id !== `scene:${obj.sceneId}`) return null;
      return sceneTab(obj.sceneId);
    }
    if (
      obj.kind === "panel" &&
      typeof obj.panelId === "string" &&
      VALID_PANELS.has(obj.panelId as PanelTabId)
    ) {
      const pid = obj.panelId as PanelTabId;
      if (pid === "visuals") {
        if (
          obj.id !== undefined &&
          (typeof obj.id !== "string" || !/^panel:visuals(?::\d+)?$/.test(obj.id))
        ) {
          return null;
        }
        return panelTab(pid, obj.id);
      }
      const expectedId = `panel:${pid}`;
      if (obj.id !== undefined && obj.id !== expectedId) return null;
      return panelTab(pid, expectedId);
    }
  } catch {
    // Ignore invalid drag payload.
  }
  return null;
}

/** Pure 5-zone VS Code drop zone detection picking the closest edge inside a 26% border band. */
export function computeDropZone(
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  clientX: number,
  clientY: number,
): DropZone {
  if (rect.width <= 0 || rect.height <= 0) return "center";
  const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  const edge = 0.26;
  const dLeft = nx;
  const dRight = 1 - nx;
  const dTop = ny;
  const dBottom = 1 - ny;
  const minEdge = Math.min(dLeft, dRight, dTop, dBottom);
  if (minEdge >= edge) return "center";
  if (minEdge === dLeft) return "left";
  if (minEdge === dRight) return "right";
  if (minEdge === dTop) return "top";
  return "bottom";
}

function zoneClass(zone: DropZone | null): string {
  return zone === null ? "pane-drop-ghost" : `pane-drop-ghost is-visible is-zone-${zone}`;
}

export class SplitDock {
  private tree: LayoutNode;
  private focusedLeafId: string;
  private lastPrimaryLeafId: string | null = null;
  private suppressBarDblclickUntil = 0;
  private cleanups: (() => void)[] = [];
  private readonly rootEl: HTMLElement;
  private readonly sheet: LayoutStyleSheet;
  private readonly host: DockHost;

  constructor(
    rootEl: HTMLElement,
    sheet: LayoutStyleSheet,
    initialTree: LayoutNode,
    host: DockHost,
  ) {
    this.rootEl = rootEl;
    this.sheet = sheet;
    this.tree = initialTree;
    this.focusedLeafId = listLeaves(initialTree)[0]?.id ?? "g1";
    this.host = host;
    this.render();
  }

  getTree(): LayoutNode {
    return this.tree;
  }

  getFocusedLeafId(): string {
    return this.focusedLeafId;
  }

  setTree(next: LayoutNode, focusedLeafId?: string): void {
    this.tree = next;
    if (focusedLeafId !== undefined && findLeaf(next, focusedLeafId) !== null) {
      this.focusedLeafId = focusedLeafId;
    } else if (findLeaf(next, this.focusedLeafId) === null) {
      this.focusedLeafId = listLeaves(next)[0]?.id ?? "g1";
    }
    this.render();
    this.host.onTreeChanged(this.tree, this.focusedLeafId);
  }

  /** Activates a scene tab wherever it lives in the tree, focusing that leaf. */
  focusScene(sceneId: number): void {
    const found = findTab(this.tree, `scene:${sceneId}`);
    if (found === null) return;
    const prevActive = found.leaf.tabs.find((t) => t.id === found.leaf.activeTabId);
    this.focusedLeafId = found.leaf.id;
    const next = activateTab(this.tree, found.leaf.id, found.tab.id);
    if (next !== this.tree) this.tree = next;
    const nextPrimary = this.primarySceneLeafId();
    const sameNoSwitch = this.lastPrimaryLeafId === nextPrimary && found.tab.id === prevActive?.id;
    const primaryInPlace =
      this.lastPrimaryLeafId === nextPrimary &&
      found.leaf.id === nextPrimary &&
      prevActive?.kind === "scene";
    if (sameNoSwitch || primaryInPlace) {
      for (const el of this.rootEl.querySelectorAll<HTMLElement>(".pane-leaf")) {
        el.classList.toggle("is-focused", el.dataset.leaf === this.focusedLeafId);
      }
      const leafEl = this.rootEl.querySelector<HTMLElement>(
        `.pane-leaf[data-leaf="${CSS.escape(found.leaf.id)}"]`,
      );
      if (leafEl) {
        for (const tabEl of leafEl.querySelectorAll<HTMLElement>(".pane-tab")) {
          const active = tabEl.dataset.tabId === found.tab.id;
          tabEl.classList.toggle("is-active", active);
          tabEl.setAttribute("aria-selected", String(active));
          tabEl.tabIndex = active ? 0 : -1;
          if (active) tabEl.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        }
      }
      if (primaryInPlace) this.host.onPrimarySceneChanged?.(sceneId);
      this.host.onTreeChanged(this.tree, this.focusedLeafId);
      return;
    }
    this.render();
    this.host.onTreeChanged(this.tree, this.focusedLeafId);
  }

  /** Opens or focuses a panel tab inside the split-tree (optionally splitting right/down). */
  openPanelTab(panelId: PanelTabId, splitDir?: "row" | "col"): void {
    const tab = panelTab(panelId);
    const existing = findTab(this.tree, tab.id);
    if (existing !== null) {
      this.focusedLeafId = existing.leaf.id;
      this.setTree(activateTab(this.tree, existing.leaf.id, tab.id), existing.leaf.id);
      return;
    }
    const targetLeaf = findLeaf(this.tree, this.focusedLeafId) ?? listLeaves(this.tree)[0];
    if (!targetLeaf) return;
    const next = splitDir
      ? splitLeafWithTab(this.tree, targetLeaf.id, splitDir, tab)
      : moveTab(this.tree, tab, targetLeaf.id, "center");
    const placed = findTab(next, tab.id);
    this.setTree(next, placed?.leaf.id ?? targetLeaf.id);
  }

  /** Splits the focused leaf with its active tab (or opens a companion tab if only 1 tab exists). */
  splitFocused(dir: "row" | "col", fallbackTab?: LayoutTab): void {
    const leaf = findLeaf(this.tree, this.focusedLeafId) ?? listLeaves(this.tree)[0];
    if (!leaf) return;
    const active = leaf.tabs.find((t) => t.id === leaf.activeTabId) ?? leaf.tabs[0];
    if (leaf.tabs.length > 1 && active) {
      const next = splitLeafWithTab(this.tree, leaf.id, dir, active);
      const placed = findTab(next, active.id);
      this.setTree(next, placed?.leaf.id);
    } else if (fallbackTab !== undefined) {
      const next = splitLeafWithTab(this.tree, leaf.id, dir, fallbackTab);
      const placed = findTab(next, fallbackTab.id);
      this.setTree(next, placed?.leaf.id);
    }
  }

  /** Opens a new independent visuals pane (stacking or splitting beside the focused pane). */
  openNewVisualsTab(splitDir: "row" | "col" | "center" = "col", targetLeafId?: string): void {
    const tab = nextVisualsTab(this.tree);
    const targetLeaf =
      findLeaf(this.tree, targetLeafId ?? this.focusedLeafId) ?? listLeaves(this.tree)[0];
    if (!targetLeaf) return;
    const next =
      splitDir === "center"
        ? moveTab(this.tree, tab, targetLeaf.id, "center")
        : splitLeafWithTab(this.tree, targetLeaf.id, splitDir, tab);
    const placed = findTab(next, tab.id);
    this.setTree(next, placed?.leaf.id ?? targetLeaf.id);
  }

  /** Removes a panel tab if present in the split-tree (e.g. when moved back to side/bottom dock). */
  removePanelTab(panelId: PanelTabId, tabId?: string): boolean {
    const id = tabId ?? `panel:${panelId}`;
    if (findTab(this.tree, id) === null) return false;
    this.setTree(removeTab(this.tree, id));
    return true;
  }

  /** Cycles keyboard focus to the next leaf pane in the split-tree (Studio F10). */
  hopPane(): void {
    const leaves = listLeaves(this.tree);
    if (leaves.length <= 1) return;
    const idx = leaves.findIndex((l) => l.id === this.focusedLeafId);
    const next = leaves[(idx + 1 + leaves.length) % leaves.length];
    this.focusedLeafId = next.id;
    for (const el of this.rootEl.querySelectorAll<HTMLElement>(".pane-leaf")) {
      el.classList.toggle("is-focused", el.dataset.leaf === next.id);
    }
    const active = next.tabs.find((t) => t.id === next.activeTabId);
    if (active?.kind === "scene" && active.sceneId !== undefined) {
      this.host.onActivateScene(active.sceneId);
    }
  }

  /** Refreshes tab labels (dirty dots, playing glyphs, titles) without tearing down mounted panes. */
  refreshTabLabels(): void {
    const leaves = listLeaves(this.tree);
    for (const leaf of leaves) {
      for (const tab of leaf.tabs) {
        const el = this.rootEl.querySelector<HTMLElement>(
          `.pane-tab[data-tab-id="${CSS.escape(tab.id)}"]`,
        );
        if (!el) continue;
        const meta = this.host.getTabMeta(tab);
        const lbl = el.querySelector(".pane-tab-label");
        if (lbl) {
          const play = meta.playing ? "▶ " : "";
          const dirty = meta.dirty ? " ●" : "";
          lbl.textContent = `${play}${meta.label}${dirty}`;
        }
        el.classList.toggle("is-playing", Boolean(meta.playing));
        el.classList.toggle("is-dirty", Boolean(meta.dirty));
      }
    }
  }

  /** Re-evaluates which pane owns `#stage-wrap` (e.g. when playback switches to another split pane). */
  syncPrimary(): void {
    const nextPrimary = this.primarySceneLeafId();
    if (nextPrimary !== this.lastPrimaryLeafId) {
      this.render();
    } else {
      const leaf = listLeaves(this.tree).find((l) => l.id === nextPrimary);
      const active = leaf?.tabs.find((t) => t.id === leaf.activeTabId);
      if (active?.kind === "scene" && active.sceneId !== undefined) {
        this.host.onPrimarySceneChanged?.(active.sceneId);
      }
    }
  }

  /** Picks which leaf currently hosts the primary `#stage-wrap` / `#editor` / `#viz-canvas`. */
  private primarySceneLeafId(): string | null {
    const leaves = listLeaves(this.tree);
    // Keep visualizations & live highlights pinned strictly to the playing scene's pane!
    const playingId = this.host.getPlayingSceneId();
    if (playingId !== null) {
      const playingLeaf = leaves.find((l) => {
        const active = l.tabs.find((t) => t.id === l.activeTabId);
        return active?.kind === "scene" && active.sceneId === playingId;
      });
      if (playingLeaf) return playingLeaf.id;
    }
    const focused = leaves.find((l) => l.id === this.focusedLeafId);
    if (focused) {
      const active = focused.tabs.find((t) => t.id === focused.activeTabId);
      if (active?.kind === "scene") return focused.id;
    }
    const anyActiveScene = leaves.find((l) => {
      const active = l.tabs.find((t) => t.id === l.activeTabId);
      return active?.kind === "scene";
    });
    if (anyActiveScene) return anyActiveScene.id;
    return null;
  }

  render(): void {
    // Snapshot primary editor scroll position before moving #stage-wrap in the DOM.
    const stageWrap = this.host.stageWrap;
    const primaryScroller = stageWrap
      .querySelector("#editor")
      ?.shadowRoot?.querySelector<HTMLElement>(".ed-scroller");
    const savedTop = primaryScroller?.scrollTop ?? 0;
    const savedLeft = primaryScroller?.scrollLeft ?? 0;

    // Tear down prior splitters and secondary pane mounts (never destroys primary #stage-wrap).
    for (const fn of this.cleanups) fn();
    this.cleanups = [];

    const primaryLeafId = this.primarySceneLeafId();
    this.lastPrimaryLeafId = primaryLeafId;
    const primaryLeaf = listLeaves(this.tree).find((l) => l.id === primaryLeafId);
    const primaryTab = primaryLeaf?.tabs.find((t) => t.id === primaryLeaf.activeTabId);
    this.host.onPrimarySceneChanged?.(
      primaryTab?.kind === "scene" ? (primaryTab.sceneId ?? null) : null,
    );

    this.sheet.deleteRulesByPrefix("[data-split=");
    const frag = document.createDocumentFragment();
    frag.append(this.buildNode(this.tree, primaryLeafId));
    this.sheet.flush();

    this.rootEl.replaceChildren(frag);
    this.rootEl
      .querySelector<HTMLElement>(".pane-leaf.is-focused .pane-tab.is-active")
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (primaryLeafId === null && stageWrap.parentElement !== null) {
      stageWrap.hidden = true;
    } else {
      stageWrap.hidden = false;
      if (primaryScroller && (savedTop !== 0 || savedLeft !== 0)) {
        primaryScroller.scrollTop = savedTop;
        primaryScroller.scrollLeft = savedLeft;
      }
    }
  }

  private buildNode(node: LayoutNode, primaryLeafId: string | null): HTMLElement {
    if (node.type === "leaf") {
      return this.buildLeaf(node, primaryLeafId);
    }

    const box = document.createElement("div");
    box.className = node.dir === "row" ? "split-box is-row" : "split-box is-col";
    box.dataset.split = node.id;

    const childA = document.createElement("div");
    childA.className = "split-child split-a";
    childA.append(this.buildNode(node.a, primaryLeafId));

    const handle = document.createElement("div");
    handle.className = node.dir === "row" ? "splitter is-col" : "splitter is-row";
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", node.dir === "row" ? "vertical" : "horizontal");
    handle.setAttribute("aria-valuemin", "15");
    handle.setAttribute("aria-valuemax", "85");
    handle.setAttribute("aria-valuenow", String(Math.round(clampRatio(node.ratio) * 100)));
    handle.tabIndex = 0;
    handle.title = "Drag to resize · Double-click to reset 50/50";

    const childB = document.createElement("div");
    childB.className = "split-child split-b";
    childB.append(this.buildNode(node.b, primaryLeafId));

    box.append(childA, handle, childB);

    const applyRatio = (r: number) => {
      const clamped = clampRatio(r);
      const pct = (clamped * 100).toFixed(3);
      handle.setAttribute("aria-valuenow", String(Math.round(clamped * 100)));
      this.sheet.setRule(
        `[data-split="${CSS.escape(node.id)}"] > .split-a`,
        `flex:0 0 calc(${pct}% - 2.5px);`,
      );
      this.sheet.flush();
    };
    applyRatio(node.ratio);

    const isStacked = (): boolean => getComputedStyle(box).flexDirection === "column";
    let dragStacked: boolean | null = null;
    let dragSpan: number | null = null;
    const curStacked = (): boolean => dragStacked ?? isStacked();
    const boxSpan = (): number => dragSpan ?? (curStacked() ? box.clientHeight : box.clientWidth);

    const cleanup = attachSplitter(handle, {
      axis: () => (curStacked() ? "row" : "col"),
      sign: 1,
      onDragStart: () => {
        dragStacked = isStacked();
        dragSpan = dragStacked ? box.clientHeight : box.clientWidth;
      },
      getSize: () => boxSpan() * node.ratio,
      setSize: (px) => {
        const total = boxSpan();
        if (total <= 20) return;
        const nextRatio = clampRatio(px / total);
        node.ratio = nextRatio;
        applyRatio(nextRatio);
      },
      min: 90,
      max: () => Math.max(90, boxSpan() - 90),
      defaultSize: () => Math.round(boxSpan() * 0.5),
      onDragEnd: () => {
        dragStacked = null;
        dragSpan = null;
        this.tree = setSplitRatio(this.tree, node.id, node.ratio);
        this.host.onTreeChanged(this.tree, this.focusedLeafId);
      },
    });
    this.cleanups.push(cleanup);

    return box;
  }

  private buildLeaf(leaf: LeafNode, primaryLeafId: string | null): HTMLElement {
    const pane = document.createElement("div");
    pane.className = leaf.id === this.focusedLeafId ? "pane-leaf is-focused" : "pane-leaf";
    pane.dataset.leaf = leaf.id;

    pane.addEventListener("pointerdown", () => {
      if (this.focusedLeafId !== leaf.id) {
        this.focusedLeafId = leaf.id;
        for (const el of this.rootEl.querySelectorAll(".pane-leaf")) {
          el.classList.toggle("is-focused", el === pane);
        }
        const active = leaf.tabs.find((t) => t.id === leaf.activeTabId);
        if (active?.kind === "scene" && active.sceneId !== undefined) {
          this.host.onActivateScene(active.sceneId);
        }
      }
    });

    // ── Tab Bar ──────────────────────────────────────────────────────────────
    const bar = document.createElement("div");
    bar.className = "pane-bar";

    const tabList = document.createElement("div");
    tabList.className = "pane-tabs";
    tabList.setAttribute("role", "tablist");

    const dropLine = document.createElement("div");
    dropLine.className = "tab-drop-line";
    dropLine.hidden = true;

    let tabInsertIndex = leaf.tabs.length;

    leaf.tabs.forEach((tab, idx) => {
      const meta = this.host.getTabMeta(tab);
      const isActive = tab.id === leaf.activeTabId;
      const tabEl = document.createElement("div");
      tabEl.className = isActive ? "pane-tab is-active" : "pane-tab";
      if (tab.kind === "panel") tabEl.classList.add("is-panel-tab");
      if (meta.playing) tabEl.classList.add("is-playing");
      if (meta.dirty) tabEl.classList.add("is-dirty");
      tabEl.dataset.tabId = tab.id;
      tabEl.dataset.idx = String(idx);
      tabEl.setAttribute("role", "tab");
      tabEl.setAttribute("aria-selected", String(isActive));
      tabEl.tabIndex = isActive ? 0 : -1;
      tabEl.draggable = true;
      tabEl.title = meta.title ?? "Drag tab onto any pane edge to split";

      tabEl.addEventListener("keydown", (e) => {
        const tabs = [...tabList.querySelectorAll<HTMLElement>(".pane-tab")];
        const cur = tabs.indexOf(tabEl);
        let nextIdx = -1;
        if (e.key === "ArrowRight") nextIdx = (cur + 1) % tabs.length;
        else if (e.key === "ArrowLeft") nextIdx = (cur - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = tabs.length - 1;
        if (nextIdx >= 0 && tabs[nextIdx]) {
          e.preventDefault();
          const targetId = tabs[nextIdx].dataset.tabId;
          if (targetId) {
            const targetTab = leaf.tabs.find((t) => t.id === targetId);
            if (targetTab?.kind === "scene" && targetTab.sceneId !== undefined) {
              this.host.onActivateScene(targetTab.sceneId);
            }
            this.setTree(activateTab(this.tree, leaf.id, targetId), leaf.id);
            this.rootEl
              .querySelector<HTMLElement>(`.pane-tab[data-tab-id="${CSS.escape(targetId)}"]`)
              ?.focus();
          } else {
            tabs[nextIdx].focus();
          }
          return;
        }
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          tabEl.click();
        } else if (e.key === "Delete" && meta.closable) {
          e.preventDefault();
          this.closeTab(tab);
        }
      });

      const label = document.createElement("span");
      label.className = "pane-tab-label";
      const play = meta.playing ? "▶ " : "";
      const dirty = meta.dirty ? " ●" : "";
      label.textContent = `${play}${meta.label}${dirty}`;
      tabEl.append(label);

      tabEl.addEventListener("click", () => {
        this.focusedLeafId = leaf.id;
        if (tab.kind === "scene" && tab.sceneId !== undefined) {
          this.host.onActivateScene(tab.sceneId);
        }
        if (leaf.activeTabId !== tab.id) {
          this.setTree(activateTab(this.tree, leaf.id, tab.id), leaf.id);
        }
      });

      tabEl.addEventListener("auxclick", (e) => {
        if (e.button === 1 && meta.closable) {
          e.preventDefault();
          this.closeTab(tab);
        }
      });

      if (tab.kind === "scene" && tab.sceneId !== undefined) {
        const sid = tab.sceneId;
        tabEl.addEventListener("dblclick", () => {
          this.host.onActivateScene(sid);
          this.host.onRenameScene(sid);
        });
      }

      if (meta.closable) {
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "pane-tab-close";
        closeBtn.textContent = "×";
        closeBtn.title = "Close tab";
        closeBtn.setAttribute("aria-label", `Close ${meta.label}`);
        closeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.closeTab(tab);
        });
        tabEl.append(closeBtn);
      }

      tabEl.addEventListener("dragstart", (e) => {
        activeDrag = tab;
        tabEl.classList.add("is-dragging-tab");
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData(TAB_MIME, JSON.stringify(tab));
          e.dataTransfer.setData("text/plain", tab.id);
        }
      });

      tabEl.addEventListener("dragend", () => {
        activeDrag = null;
        tabEl.classList.remove("is-dragging-tab");
        for (const g of this.rootEl.querySelectorAll(".pane-drop-ghost")) {
          g.className = "pane-drop-ghost";
        }
        for (const l of this.rootEl.querySelectorAll<HTMLElement>(".tab-drop-line")) {
          l.hidden = true;
        }
      });

      tabList.append(tabEl);
    });

    // Tab bar reorder / center-dock drop target
    tabList.addEventListener("dragover", (e) => {
      if (!isTabDragEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      const tabs = [...tabList.querySelectorAll<HTMLElement>(".pane-tab")];
      tabInsertIndex = tabs.length;
      for (let i = 0; i < tabs.length; i += 1) {
        const r = tabs[i].getBoundingClientRect();
        if (e.clientX < r.left + r.width / 2) {
          tabInsertIndex = i;
          break;
        }
      }
      // Show insertion marker between tabs via flex order/DOM insertion (zero inline style!).
      dropLine.hidden = false;
      const before = tabs[tabInsertIndex] ?? null;
      if (dropLine.nextSibling !== before) {
        tabList.insertBefore(dropLine, before);
      }
    });

    tabList.addEventListener("dragleave", (e) => {
      if (!tabList.contains(e.relatedTarget as Node | null)) {
        dropLine.hidden = true;
      }
    });

    tabList.addEventListener("drop", (e) => {
      if (!isTabDragEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dropLine.hidden = true;
      const dragged = readDraggedTab(e);
      activeDrag = null;
      if (!dragged) return;
      if (dragged.kind === "scene" && findTab(this.tree, dragged.id) === null) return;
      const next = moveTab(this.tree, dragged, leaf.id, "center", tabInsertIndex);
      if (dragged.kind === "scene" && dragged.sceneId !== undefined) {
        this.host.onActivateScene(dragged.sceneId);
      }
      this.setTree(next, leaf.id);
    });

    // Tab bar actions: + (New Scene or New Visuals tab), Split Right, Split Down
    const activeTab = leaf.tabs.find((t) => t.id === leaf.activeTabId) ?? leaf.tabs[0];
    const isVisualsLeaf = activeTab?.kind === "panel" && activeTab.panelId === "visuals";
    const actions = document.createElement("div");
    actions.className = "pane-actions";

    const addTabHere = (): void => {
      this.focusedLeafId = leaf.id;
      if (isVisualsLeaf) {
        this.openNewVisualsTab("center", leaf.id);
      } else {
        this.host.onNewScene();
      }
    };

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "pane-act";
    addBtn.textContent = "+";
    addBtn.title = isVisualsLeaf ? "Add visuals tab to this pane" : "New scene (Alt+N)";
    addBtn.setAttribute("aria-label", addBtn.title);
    addBtn.addEventListener("click", addTabHere);

    // VS Code-style double-click in empty tab bar space opens a new tab in this pane.
    bar.addEventListener("dblclick", (e) => {
      if (e.button !== 0 || Date.now() < this.suppressBarDblclickUntil) return;
      if (e.target !== bar && e.target !== tabList) return;
      if (e.clientX > 0) {
        const tabs = tabList.querySelectorAll<HTMLElement>(".pane-tab");
        const lastRect = tabs[tabs.length - 1]?.getBoundingClientRect();
        if (lastRect && lastRect.width > 0 && e.clientX < lastRect.right) return;
        const actionsRect = actions.getBoundingClientRect();
        if (actionsRect.width > 0 && e.clientX >= actionsRect.left) return;
      }
      e.preventDefault();
      addTabHere();
    });

    const splitPane = (dir: "row" | "col"): void => {
      this.focusedLeafId = leaf.id;
      if (isVisualsLeaf) {
        this.openNewVisualsTab(dir, leaf.id);
      } else if (leaf.tabs.length > 1) {
        this.splitFocused(dir);
      } else {
        const beforeIds = new Set(listLeaves(this.tree).flatMap((l) => l.tabs.map((t) => t.id)));
        this.host.onNewScene();
        const created = listLeaves(this.tree)
          .flatMap((l) => l.tabs)
          .find((t) => !beforeIds.has(t.id));
        if (created !== undefined) {
          const next = moveTab(this.tree, created, leaf.id, dir === "row" ? "right" : "bottom");
          const placed = findTab(next, created.id);
          this.setTree(next, placed?.leaf.id ?? leaf.id);
        }
      }
    };

    const splitR = document.createElement("button");
    splitR.type = "button";
    splitR.className = "pane-act pane-act-split";
    splitR.textContent = "◫";
    splitR.title = isVisualsLeaf
      ? "Split right with another visuals pane"
      : "Split right (Ctrl+\\)";
    splitR.setAttribute("aria-label", splitR.title);
    splitR.addEventListener("click", () => splitPane("row"));

    const splitD = document.createElement("button");
    splitD.type = "button";
    splitD.className = "pane-act pane-act-split";
    splitD.textContent = "⬓";
    splitD.title = isVisualsLeaf ? "Stack another visuals pane below" : "Split down";
    splitD.setAttribute("aria-label", splitD.title);
    splitD.addEventListener("click", () => splitPane("col"));

    actions.append(addBtn, splitR, splitD);
    if (!isVisualsLeaf && this.host.onClearScore) {
      const clrBtn = document.createElement("button");
      clrBtn.type = "button";
      clrBtn.className = "pane-act pane-act-clr";
      clrBtn.textContent = "clr";
      clrBtn.title = "Clear all code in active score";
      clrBtn.setAttribute("aria-label", "Clear all code");
      clrBtn.addEventListener("click", () => {
        this.focusedLeafId = leaf.id;
        this.host.onClearScore?.();
      });
      actions.append(clrBtn);
    }
    bar.append(tabList, actions);

    // ── Pane Body + Dedicated Content Mount + Permanent 5-Zone VS Code Drop Ghost ──
    const body = document.createElement("div");
    body.className = "pane-body";

    const content = document.createElement("div");
    content.className = "pane-content";

    const ghost = document.createElement("div");
    ghost.className = "pane-drop-ghost";

    let currentZone: DropZone | null = null;
    body.addEventListener("dragover", (e) => {
      if (!isTabDragEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      const zone = computeDropZone(body.getBoundingClientRect(), e.clientX, e.clientY);
      if (zone !== currentZone) {
        currentZone = zone;
        ghost.className = zoneClass(zone);
      }
    });

    body.addEventListener("dragleave", (e) => {
      if (!body.contains(e.relatedTarget as Node | null)) {
        currentZone = null;
        ghost.className = "pane-drop-ghost";
      }
    });

    body.addEventListener("drop", (e) => {
      if (!isTabDragEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const zone =
        currentZone ?? computeDropZone(body.getBoundingClientRect(), e.clientX, e.clientY);
      currentZone = null;
      ghost.className = "pane-drop-ghost";
      const dragged = readDraggedTab(e);
      activeDrag = null;
      if (!dragged) return;
      if (dragged.kind === "scene" && findTab(this.tree, dragged.id) === null) return;
      const next = moveTab(this.tree, dragged, leaf.id, zone);
      const placed = findTab(next, dragged.id);
      if (dragged.kind === "scene" && dragged.sceneId !== undefined) {
        this.host.onActivateScene(dragged.sceneId);
      }
      this.setTree(next, placed?.leaf.id ?? leaf.id);
    });

    // Mount active tab content into `.pane-content` so async `replaceChildren()` NEVER wipes `.pane-drop-ghost`!
    if (activeTab?.kind === "scene" && activeTab.sceneId !== undefined) {
      if (leaf.id === primaryLeafId) {
        content.append(this.host.stageWrap);
      } else {
        const unmount = this.host.mountSecondaryScene(activeTab.sceneId, content);
        this.cleanups.push(unmount);
      }
    } else if (activeTab?.kind === "panel" && activeTab.panelId !== undefined) {
      const unmount = this.host.mountPanelTab(activeTab.panelId, content, activeTab.id);
      this.cleanups.push(unmount);
    }

    body.append(content, ghost);
    pane.append(bar, body);
    return pane;
  }

  private closeTab(tab: LayoutTab): void {
    // Prevent an accidental double-click on a tab's close button from firing
    // dblclick on the newly exposed empty tab bar area immediately underneath.
    this.suppressBarDblclickUntil = Date.now() + 500;
    if (tab.kind === "scene" && tab.sceneId !== undefined) {
      this.host.onCloseScene(tab.sceneId);
    } else if (tab.kind === "panel" && tab.panelId !== undefined) {
      this.setTree(removeTab(this.tree, tab.id));
      this.host.onClosePanelTab(tab.panelId);
    }
  }
}
