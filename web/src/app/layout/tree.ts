// Pure, DOM-free binary split-tree data model for VS Code-style tab docking & pane splitting.

export type TabKind = "scene" | "panel";

export type PanelTabId =
  | "reference"
  | "knobs"
  | "outline"
  | "examples"
  | "mixer"
  | "problems"
  | "log"
  | "memory"
  | "midi"
  | "visuals";

export interface LayoutTab {
  id: string;
  kind: TabKind;
  sceneId?: number;
  panelId?: PanelTabId;
}

export interface LeafNode {
  type: "leaf";
  id: string;
  tabs: LayoutTab[];
  activeTabId: string;
}

export interface SplitNode {
  type: "split";
  id: string;
  dir: "row" | "col";
  ratio: number;
  a: LayoutNode;
  b: LayoutNode;
}

export type LayoutNode = LeafNode | SplitNode;
export type DropZone = "center" | "left" | "right" | "top" | "bottom";

export const MIN_RATIO = 0.15;
export const MAX_RATIO = 0.85;

export function sceneTab(sceneId: number): LayoutTab {
  return { id: `scene:${sceneId}`, kind: "scene", sceneId };
}

export function panelTab(panelId: PanelTabId, id?: string): LayoutTab {
  return { id: id ?? `panel:${panelId}`, kind: "panel", panelId };
}

/** Allocates a unique tab for stacking multiple independent visuals panes (`panel:visuals`, `panel:visuals:2`, ...). */
export function nextVisualsTab(root: LayoutNode): LayoutTab {
  const existing = allTabs(root).filter((t) => t.kind === "panel" && t.panelId === "visuals");
  if (existing.length === 0) return panelTab("visuals");
  let max = 1;
  for (const t of existing) {
    const m = /^panel:visuals:(\d+)$/.exec(t.id);
    if (m) max = Math.max(max, Number.parseInt(m[1], 10));
  }
  return panelTab("visuals", `panel:visuals:${max + 1}`);
}

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.max(MIN_RATIO, Math.min(MAX_RATIO, ratio));
}

export function createInitialTree(sceneIds: readonly number[], activeSceneId: number): LeafNode {
  const tabs = sceneIds.map(sceneTab);
  const activeId = tabs.some((t) => t.sceneId === activeSceneId)
    ? `scene:${activeSceneId}`
    : (tabs[0]?.id ?? `scene:${activeSceneId}`);
  return {
    type: "leaf",
    id: "g1",
    tabs: tabs.length > 0 ? tabs : [sceneTab(activeSceneId)],
    activeTabId: activeId,
  };
}

export function nextNodeId(root: LayoutNode, prefix: "g" | "s"): string {
  let max = 0;
  const walk = (node: LayoutNode): void => {
    if (node.id.startsWith(prefix)) {
      const n = Number.parseInt(node.id.slice(1), 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    if (node.type === "split") {
      walk(node.a);
      walk(node.b);
    }
  };
  walk(root);
  return `${prefix}${max + 1}`;
}

export function listLeaves(root: LayoutNode, out: LeafNode[] = []): LeafNode[] {
  if (root.type === "leaf") {
    out.push(root);
  } else {
    listLeaves(root.a, out);
    listLeaves(root.b, out);
  }
  return out;
}

export function findLeaf(root: LayoutNode, leafId: string): LeafNode | null {
  if (root.type === "leaf") return root.id === leafId ? root : null;
  return findLeaf(root.a, leafId) ?? findLeaf(root.b, leafId);
}

export function findTab(
  root: LayoutNode,
  tabId: string,
): { leaf: LeafNode; tab: LayoutTab } | null {
  if (root.type === "leaf") {
    const tab = root.tabs.find((t) => t.id === tabId);
    return tab ? { leaf: root, tab } : null;
  }
  return findTab(root.a, tabId) ?? findTab(root.b, tabId);
}

export function allTabs(root: LayoutNode): LayoutTab[] {
  return listLeaves(root).flatMap((l) => l.tabs);
}

function mapTree(root: LayoutNode, fn: (node: LayoutNode) => LayoutNode | null): LayoutNode | null {
  if (root.type === "leaf") return fn(root);
  const a = mapTree(root.a, fn);
  const b = mapTree(root.b, fn);
  if (a === null && b === null) return null;
  if (a === null) return b;
  if (b === null) return a;
  if (a === root.a && b === root.b) return fn(root);
  return fn({ ...root, a, b });
}

export function activateTab(root: LayoutNode, leafId: string, tabId: string): LayoutNode {
  return (
    mapTree(root, (node) => {
      if (node.type !== "leaf" || node.id !== leafId) return node;
      if (!node.tabs.some((t) => t.id === tabId) || node.activeTabId === tabId) return node;
      return { ...node, activeTabId: tabId };
    }) ?? root
  );
}

export function setSplitRatio(root: LayoutNode, splitId: string, ratio: number): LayoutNode {
  const clamped = clampRatio(ratio);
  return (
    mapTree(root, (node) => {
      if (node.type !== "split" || node.id !== splitId) return node;
      if (Math.abs(node.ratio - clamped) < 1e-4) return node;
      return { ...node, ratio: clamped };
    }) ?? root
  );
}

export function addTabToLeaf(
  root: LayoutNode,
  leafId: string,
  tab: LayoutTab,
  insertIndex?: number,
): LayoutNode {
  return (
    mapTree(root, (node) => {
      if (node.type !== "leaf" || node.id !== leafId) return node;
      const existingIdx = node.tabs.findIndex((t) => t.id === tab.id);
      if (existingIdx >= 0) {
        if (insertIndex === undefined) {
          return { ...node, activeTabId: tab.id };
        }
        const next = node.tabs.slice();
        const [item] = next.splice(existingIdx, 1);
        const target = Math.max(0, Math.min(next.length, insertIndex));
        next.splice(target, 0, item);
        return { ...node, tabs: next, activeTabId: tab.id };
      }
      const next = node.tabs.slice();
      const idx =
        insertIndex === undefined ? next.length : Math.max(0, Math.min(next.length, insertIndex));
      next.splice(idx, 0, tab);
      return { ...node, tabs: next, activeTabId: tab.id };
    }) ?? root
  );
}

export function reorderTab(
  root: LayoutNode,
  leafId: string,
  fromIndex: number,
  toIndex: number,
): LayoutNode {
  return (
    mapTree(root, (node) => {
      if (node.type !== "leaf" || node.id !== leafId) return node;
      if (
        fromIndex < 0 ||
        fromIndex >= node.tabs.length ||
        toIndex < 0 ||
        toIndex > node.tabs.length ||
        fromIndex === toIndex
      ) {
        return node;
      }
      const next = node.tabs.slice();
      const [moved] = next.splice(fromIndex, 1);
      const adjusted = toIndex > fromIndex ? toIndex - 1 : toIndex;
      next.splice(Math.max(0, Math.min(next.length, adjusted)), 0, moved);
      return { ...node, tabs: next };
    }) ?? root
  );
}

/** Removes a tab from the tree and auto-collapses any empty leaf (keeps sole root leaf intact). */
export function removeTab(root: LayoutNode, tabId: string): LayoutNode {
  const totalLeaves = listLeaves(root).length;
  const pruned = mapTree(root, (node) => {
    if (node.type !== "leaf") return node;
    const idx = node.tabs.findIndex((t) => t.id === tabId);
    if (idx < 0) return node;
    const remaining = node.tabs.filter((t) => t.id !== tabId);
    if (remaining.length === 0) {
      return totalLeaves > 1 ? null : node;
    }
    const nextActive =
      node.activeTabId === tabId
        ? remaining[Math.min(idx, remaining.length - 1)].id
        : node.activeTabId;
    return { ...node, tabs: remaining, activeTabId: nextActive };
  });
  return pruned ?? root;
}

/**
 * Moves or docks `tab` into `targetLeafId` at `zone`.
 * If `tab` already exists in the tree, removes it from its previous leaf first (auto-pruning empty leaves).
 * Splitting a single-tab leaf onto itself is safely ignored as a no-op.
 */
export function moveTab(
  root: LayoutNode,
  tab: LayoutTab,
  targetLeafId: string,
  zone: DropZone,
  insertIndex?: number,
): LayoutNode {
  const existing = findTab(root, tab.id);
  const target = findLeaf(root, targetLeafId);
  if (target === null) return root;

  if (existing !== null && existing.leaf.id === targetLeafId) {
    if (zone === "center") {
      if (insertIndex === undefined) return activateTab(root, targetLeafId, tab.id);
      const fromIdx = existing.leaf.tabs.findIndex((t) => t.id === tab.id);
      return reorderTab(root, targetLeafId, fromIdx, insertIndex);
    }
    // Cannot split a leaf into itself if it holds only this single tab.
    if (existing.leaf.tabs.length <= 1) return root;
  }

  let base = root;
  if (existing !== null) {
    // Only remove from source when it's not a sole-tab leaf being replaced in-place.
    if (existing.leaf.id === targetLeafId) {
      base =
        mapTree(base, (node) => {
          if (node.type !== "leaf" || node.id !== targetLeafId) return node;
          const remaining = node.tabs.filter((t) => t.id !== tab.id);
          const nextActive =
            node.activeTabId === tab.id ? (remaining[0]?.id ?? tab.id) : node.activeTabId;
          return { ...node, tabs: remaining, activeTabId: nextActive };
        }) ?? base;
    } else {
      base = removeTab(base, tab.id);
    }
  }

  // Re-verify targetLeafId still exists after possible prune.
  const liveTarget = findLeaf(base, targetLeafId) ?? listLeaves(base)[0];
  if (zone === "center") {
    return addTabToLeaf(base, liveTarget.id, tab, insertIndex);
  }

  const newLeaf: LeafNode = {
    type: "leaf",
    id: nextNodeId(base, "g"),
    tabs: [tab],
    activeTabId: tab.id,
  };
  const splitId = nextNodeId(base, "s");
  const dir: "row" | "col" = zone === "left" || zone === "right" ? "row" : "col";
  const first = zone === "left" || zone === "top";

  return (
    mapTree(base, (node) => {
      if (node.type !== "leaf" || node.id !== liveTarget.id) return node;
      return {
        type: "split",
        id: splitId,
        dir,
        ratio: 0.5,
        a: first ? newLeaf : node,
        b: first ? node : newLeaf,
      };
    }) ?? base
  );
}

/** Splits `targetLeafId` with `tab` placed in a newly created sibling leaf (e.g. Ctrl+\). */
export function splitLeafWithTab(
  root: LayoutNode,
  targetLeafId: string,
  dir: "row" | "col",
  tab: LayoutTab,
): LayoutNode {
  return moveTab(root, tab, targetLeafId, dir === "row" ? "right" : "bottom");
}

/** Ensures every scene ID appears in at least one leaf and removes deleted scene IDs. */
export function reconcileScenes(
  root: LayoutNode,
  validSceneIds: readonly number[],
  fallbackActiveSceneId: number,
  targetLeafId?: string,
): LayoutNode {
  if (validSceneIds.length === 0) {
    return createInitialTree(validSceneIds, fallbackActiveSceneId);
  }
  const valid = new Set(validSceneIds);
  let next = root;
  const presentScenes = new Set(
    allTabs(next)
      .filter((t) => t.kind === "scene" && t.sceneId !== undefined)
      .map((t) => t.sceneId as number),
  );
  const leavesBefore = listLeaves(next);
  const survives = (leaf: LeafNode): boolean =>
    leaf.tabs.some((t) => t.kind !== "scene" || (t.sceneId !== undefined && valid.has(t.sceneId)));
  const requested = targetLeafId !== undefined ? findLeaf(next, targetLeafId) : null;
  const targetLeaf =
    (requested !== null && survives(requested) ? requested : null) ??
    leavesBefore.find(survives) ??
    requested ??
    leavesBefore[0];
  if (targetLeaf === undefined) {
    return createInitialTree(validSceneIds, fallbackActiveSceneId);
  }
  // Insert missing valid scenes before pruning invalid ones so a sole-tab leaf stays replaceable.
  for (const sid of validSceneIds) {
    if (!presentScenes.has(sid)) {
      presentScenes.add(sid);
      next = addTabToLeaf(next, targetLeaf.id, sceneTab(sid));
    }
  }
  for (const tab of allTabs(next)) {
    if (tab.kind === "scene" && (tab.sceneId === undefined || !valid.has(tab.sceneId))) {
      next = removeTab(next, tab.id);
    }
  }
  const leaves = listLeaves(next);
  if (leaves.every((l) => l.tabs.length === 0)) {
    return createInitialTree(validSceneIds, fallbackActiveSceneId);
  }
  return next;
}

export const VALID_PANELS = new Set<PanelTabId>([
  "reference",
  "knobs",
  "outline",
  "examples",
  "mixer",
  "problems",
  "log",
  "memory",
  "midi",
  "visuals",
]);

function validateNode(
  raw: unknown,
  seenIds: Set<string>,
  seenTabIds: Set<string>,
): LayoutNode | null {
  if (raw === null || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !/^[gs]\d+$/.test(obj.id) || seenIds.has(obj.id)) return null;
  seenIds.add(obj.id);

  if (obj.type === "leaf") {
    if (!Array.isArray(obj.tabs)) return null;
    const tabs: LayoutTab[] = [];
    const leafTabIds = new Set<string>();
    for (const item of obj.tabs) {
      if (item === null || typeof item !== "object") continue;
      const t = item as Record<string, unknown>;
      if (t.kind === "scene" && typeof t.sceneId === "number" && Number.isInteger(t.sceneId)) {
        const id = `scene:${t.sceneId}`;
        if (!seenTabIds.has(id)) {
          seenTabIds.add(id);
          leafTabIds.add(id);
          tabs.push(sceneTab(t.sceneId));
        }
      } else if (
        t.kind === "panel" &&
        typeof t.panelId === "string" &&
        VALID_PANELS.has(t.panelId as PanelTabId)
      ) {
        const pid = t.panelId as PanelTabId;
        const id =
          pid === "visuals" && typeof t.id === "string" && /^panel:visuals(?::\d+)?$/.test(t.id)
            ? t.id
            : `panel:${pid}`;
        if (!seenTabIds.has(id)) {
          seenTabIds.add(id);
          leafTabIds.add(id);
          tabs.push(panelTab(pid, id));
        }
      }
    }
    if (tabs.length === 0) return null;
    const activeTabId =
      typeof obj.activeTabId === "string" && leafTabIds.has(obj.activeTabId)
        ? obj.activeTabId
        : tabs[0].id;
    return { type: "leaf", id: obj.id, tabs, activeTabId };
  }

  if (obj.type === "split" && (obj.dir === "row" || obj.dir === "col")) {
    const a = validateNode(obj.a, seenIds, seenTabIds);
    const b = validateNode(obj.b, seenIds, seenTabIds);
    if (a === null && b === null) return null;
    if (a === null) return b;
    if (b === null) return a;
    return {
      type: "split",
      id: obj.id,
      dir: obj.dir,
      ratio: clampRatio(typeof obj.ratio === "number" ? obj.ratio : 0.5),
      a,
      b,
    };
  }
  return null;
}

export function validateTree(
  raw: unknown,
  validSceneIds: readonly number[],
  fallbackActiveSceneId: number,
): LayoutNode {
  const parsed = validateNode(raw, new Set(), new Set());
  if (parsed === null) return createInitialTree(validSceneIds, fallbackActiveSceneId);
  return reconcileScenes(parsed, validSceneIds, fallbackActiveSceneId);
}
