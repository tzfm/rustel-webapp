// Persisted workstation layout preferences + 1-click Layout Presets (Code / Studio / Visual / Live).

import { DEFAULT_SIZES, type PanelSizes } from "./dimensions.ts";
import { createInitialTree, type LayoutNode, panelTab, validateTree } from "./tree.ts";

export type LayoutPresetId = "code" | "studio" | "visual" | "live";
export type PersistedSidePanel = "closed" | "set" | "knobs" | "outline" | "reference";
export type PersistedBottomPanel =
  | "closed"
  | "mixer"
  | "memory"
  | "examples"
  | "midi"
  | "problems"
  | "log";

export interface PersistedLayout extends PanelSizes {
  version: 1;
  preset: LayoutPresetId;
  sidePanel: PersistedSidePanel;
  bottomPanel: PersistedBottomPanel;
  tree: LayoutNode;
}

const STORAGE_KEY = "rustel.layout.v1";

const VALID_SIDE = new Set<string>(["closed", "set", "knobs", "outline", "reference"]);
const VALID_BOTTOM = new Set<string>([
  "closed",
  "mixer",
  "memory",
  "examples",
  "midi",
  "problems",
  "log",
]);

function defaultSideForPreset(preset: LayoutPresetId): PersistedSidePanel {
  if (preset === "studio") return "reference";
  if (preset === "live") return "knobs";
  return "closed";
}

function defaultBottomForPreset(preset: LayoutPresetId): PersistedBottomPanel {
  return preset === "studio" || preset === "live" ? "mixer" : "closed";
}

export function presetLayout(
  preset: LayoutPresetId,
  sceneIds: readonly number[],
  activeId: number,
) {
  let tree: LayoutNode = createInitialTree(sceneIds, activeId);
  if (preset === "visual" || preset === "live") {
    const visuals = panelTab("visuals");
    tree = {
      type: "split",
      id: "s1",
      dir: "row",
      ratio: preset === "visual" ? 0.56 : 0.62,
      a: tree,
      b: { type: "leaf", id: "g2", tabs: [visuals], activeTabId: visuals.id },
    };
  }
  return {
    preset,
    sidePanel: defaultSideForPreset(preset),
    bottomPanel: defaultBottomForPreset(preset),
    tree,
  };
}

function size(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined;
}

export function defaultLayout(
  validSceneIds: readonly number[],
  activeSceneId: number,
): PersistedLayout {
  return {
    version: 1,
    ...DEFAULT_SIZES,
    ...presetLayout("code", validSceneIds, activeSceneId),
  };
}

export function loadLayout(
  validSceneIds: readonly number[],
  activeSceneId: number,
): PersistedLayout {
  const fallback = defaultLayout(validSceneIds, activeSceneId);
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedLayout>;
    if (parsed.version !== 1) return fallback;
    const preset: LayoutPresetId =
      parsed.preset === "code" ||
      parsed.preset === "studio" ||
      parsed.preset === "visual" ||
      parsed.preset === "live"
        ? parsed.preset
        : "code";
    const sidePanel: PersistedSidePanel =
      typeof parsed.sidePanel === "string" && VALID_SIDE.has(parsed.sidePanel)
        ? (parsed.sidePanel as PersistedSidePanel)
        : defaultSideForPreset(preset);
    const bottomPanel: PersistedBottomPanel =
      typeof parsed.bottomPanel === "string" && VALID_BOTTOM.has(parsed.bottomPanel)
        ? (parsed.bottomPanel as PersistedBottomPanel)
        : defaultBottomForPreset(preset);
    return {
      version: 1,
      preset,
      sidePanel,
      bottomPanel,
      sideWidth: size(parsed.sideWidth) ?? fallback.sideWidth,
      bottomHeight: size(parsed.bottomHeight) ?? fallback.bottomHeight,
      vizHeight: size(parsed.vizHeight) ?? fallback.vizHeight,
      stackedSideHeight: size(parsed.stackedSideHeight),
      stackedBottomHeight: size(parsed.stackedBottomHeight),
      landscapeBottomHeight: size(parsed.landscapeBottomHeight),
      tree: validateTree(parsed.tree, validSceneIds, activeSceneId),
    };
  } catch {
    return fallback;
  }
}

export function saveLayout(layout: PersistedLayout): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // Ignore private-mode storage quota errors.
  }
}
