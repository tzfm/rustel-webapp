// Persisted workstation layout preferences + 1-click Layout Presets (Code / Studio / Visual / Live).

import { createInitialTree, type LayoutNode, validateTree } from "./tree.ts";

export type LayoutPresetId = "code" | "studio" | "visual" | "live";
export type PersistedSidePanel = "closed" | "knobs" | "outline" | "reference";
export type PersistedBottomPanel =
  | "closed"
  | "mixer"
  | "memory"
  | "examples"
  | "midi"
  | "problems"
  | "log";

export interface PersistedLayout {
  version: 1;
  preset: LayoutPresetId;
  sidePanel: PersistedSidePanel;
  bottomPanel: PersistedBottomPanel;
  sideWidth: number;
  bottomHeight: number;
  vizHeight: number;
  tree: LayoutNode;
}

const STORAGE_KEY = "rustel.layout.v1";

export const DEFAULT_SIDE_WIDTH = 300;
export const DEFAULT_BOTTOM_HEIGHT = 204;
export const DEFAULT_VIZ_HEIGHT = 96;

const VALID_SIDE = new Set<string>(["closed", "knobs", "outline", "reference"]);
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

function clamp(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

export function loadLayout(
  validSceneIds: readonly number[],
  activeSceneId: number,
): PersistedLayout {
  const fallback: PersistedLayout = {
    version: 1,
    preset: "code",
    sidePanel: "closed",
    bottomPanel: "closed",
    sideWidth: DEFAULT_SIDE_WIDTH,
    bottomHeight: DEFAULT_BOTTOM_HEIGHT,
    vizHeight: DEFAULT_VIZ_HEIGHT,
    tree: createInitialTree(validSceneIds, activeSceneId),
  };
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
    const vpW = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1400;
    const vpH = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 1100;
    return {
      version: 1,
      preset,
      sidePanel,
      bottomPanel,
      sideWidth: clamp(
        parsed.sideWidth,
        180,
        Math.max(180, Math.round(vpW * 0.65)),
        DEFAULT_SIDE_WIDTH,
      ),
      bottomHeight: clamp(
        parsed.bottomHeight,
        100,
        Math.max(100, Math.round(vpH * 0.65)),
        DEFAULT_BOTTOM_HEIGHT,
      ),
      vizHeight: clamp(
        parsed.vizHeight,
        48,
        Math.max(48, Math.round(vpH * 0.6)),
        DEFAULT_VIZ_HEIGHT,
      ),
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
