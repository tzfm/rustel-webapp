export interface PanelSizes {
  sideWidth: number;
  bottomHeight: number;
  vizHeight: number;
  stackedSideHeight?: number;
  stackedBottomHeight?: number;
  landscapeBottomHeight?: number;
}

export const DEFAULT_SIZES: PanelSizes = { sideWidth: 300, bottomHeight: 204, vizHeight: 96 };

export function compactLayout(): "stacked" | "landscape" | null {
  if (window.innerWidth <= 640) return "stacked";
  if (window.innerHeight <= 480 && window.matchMedia?.("(pointer: coarse)").matches) {
    return "landscape";
  }
  return null;
}

export interface PanelBounds {
  key: keyof PanelSizes;
  min: number;
  max: number;
  initial: number;
  collapseBelow?: number;
}

// Limit the displayed size without overwriting the preference for a larger window.
export function panelBounds(): Record<"side" | "bottom" | "viz", PanelBounds> {
  const mode = compactLayout();
  const height = window.innerHeight;
  const max = Math.max(160, Math.round(height * 0.65));
  const stacked = Math.min(260, Math.round(height * 0.38));
  return {
    side:
      mode === "stacked"
        ? { key: "stackedSideHeight", min: 110, max, initial: stacked, collapseBelow: 70 }
        : {
            key: "sideWidth",
            min: 180,
            max: Math.round(window.innerWidth * 0.65),
            initial: DEFAULT_SIZES.sideWidth,
            collapseBelow: 110,
          },
    bottom: {
      key:
        mode === "stacked"
          ? "stackedBottomHeight"
          : mode === "landscape"
            ? "landscapeBottomHeight"
            : "bottomHeight",
      min: mode ? 76 : 100,
      max,
      initial:
        mode === "stacked" ? stacked : mode === "landscape" ? 118 : DEFAULT_SIZES.bottomHeight,
      collapseBelow: 54,
    },
    viz: {
      key: "vizHeight",
      min: 48,
      max: Math.max(120, Math.round(height * 0.6)),
      initial: DEFAULT_SIZES.vizHeight,
    },
  };
}
