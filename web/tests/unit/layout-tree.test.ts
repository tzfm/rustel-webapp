import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { computeDropZone } from "../../src/app/layout/dock.ts";
import {
  activateTab,
  addTabToLeaf,
  createInitialTree,
  findTab,
  listLeaves,
  moveTab,
  panelTab,
  reconcileScenes,
  removeTab,
  reorderTab,
  sceneTab,
  setSplitRatio,
  validateTree,
} from "../../src/app/layout/tree.ts";

describe("binary split-tree layout model", () => {
  test("splits a multi-tab leaf right/bottom and auto-prunes when the tab moves back", () => {
    const t0 = createInitialTree([1, 2], 1);
    assert.equal(listLeaves(t0).length, 1);

    // Drag scene:2 onto the right edge of g1 -> splits into row [g1(scene:1) | g2(scene:2)]
    const t1 = moveTab(t0, sceneTab(2), "g1", "right");
    assert.equal(t1.type, "split");
    assert.equal(t1.dir, "row");
    assert.equal(t1.ratio, 0.5);
    const leaves1 = listLeaves(t1);
    assert.equal(leaves1.length, 2);
    assert.deepEqual(
      leaves1[0].tabs.map((t) => t.id),
      ["scene:1"],
    );
    assert.deepEqual(
      leaves1[1].tabs.map((t) => t.id),
      ["scene:2"],
    );

    // Drag panel:mixer onto bottom edge of g2 -> nested col split
    const t2 = moveTab(t1, panelTab("mixer"), leaves1[1].id, "bottom");
    assert.equal(listLeaves(t2).length, 3);
    assert.equal(findTab(t2, "panel:mixer")?.leaf.tabs.length, 1);

    // Close panel:mixer -> collapses col split back to 2 leaves
    const t3 = removeTab(t2, "panel:mixer");
    assert.equal(listLeaves(t3).length, 2);

    // Move scene:2 back into g1 center -> collapses row split back to 1 leaf
    const t4 = moveTab(t3, sceneTab(2), "g1", "center");
    assert.equal(t4.type, "leaf");
    assert.deepEqual(
      t4.tabs.map((t) => t.id),
      ["scene:1", "scene:2"],
    );
  });

  test("ignores splitting a sole single-tab leaf onto itself", () => {
    const t0 = createInitialTree([1], 1);
    const t1 = moveTab(t0, sceneTab(1), "g1", "left");
    assert.equal(t1.type, "leaf");
    assert.equal(t1.tabs.length, 1);
  });

  test("reorders tabs horizontally inside a leaf", () => {
    const t0 = createInitialTree([1, 2, 3], 1);
    const t1 = reorderTab(t0, "g1", 0, 3);
    assert.equal(t1.type, "leaf");
    assert.deepEqual(
      t1.tabs.map((t) => t.id),
      ["scene:2", "scene:3", "scene:1"],
    );
    const t2 = moveTab(t1, sceneTab(1), "g1", "center", 0);
    assert.equal(t2.type, "leaf");
    assert.deepEqual(
      t2.tabs.map((t) => t.id),
      ["scene:1", "scene:2", "scene:3"],
    );
  });

  test("clamps split ratios and validates persisted trees with scene reconciliation", () => {
    let t = moveTab(createInitialTree([1, 2], 1), sceneTab(2), "g1", "left");
    t = setSplitRatio(t, t.id, 0.01);
    assert.equal(t.type, "split");
    assert.equal(t.ratio, 0.15);
    t = setSplitRatio(t, t.id, 0.99);
    assert.equal(t.type, "split");
    assert.equal(t.ratio, 0.85);

    // Reconcile drops removed scene 2 (collapsing split) and adds new scene 3.
    const reconciled = reconcileScenes(t, [1, 3], 1);
    assert.equal(reconciled.type, "leaf");
    assert.deepEqual(
      reconciled.tabs.map((x) => x.id),
      ["scene:1", "scene:3"],
    );

    // Corrupt persisted JSON falls back gracefully.
    const fallback = validateTree({ broken: true }, [1], 1);
    assert.equal(fallback.type, "leaf");
    assert.equal(fallback.tabs[0].id, "scene:1");

    // Activate tab and add deduplicated panel tab.
    const withPanel = addTabToLeaf(fallback, "g1", panelTab("knobs"));
    const activated = activateTab(withPanel, "g1", "scene:1");
    assert.equal(activated.type, "leaf");
    assert.equal(activated.activeTabId, "scene:1");
  });

  test("computeDropZone classifies left, right, top, bottom, and center accurately", () => {
    const rect = { left: 100, top: 200, width: 400, height: 200 };
    assert.equal(computeDropZone(rect, 110, 300), "left");
    assert.equal(computeDropZone(rect, 490, 300), "right");
    assert.equal(computeDropZone(rect, 300, 210), "top");
    assert.equal(computeDropZone(rect, 300, 390), "bottom");
    assert.equal(computeDropZone(rect, 300, 300), "center");
  });

  test("validateTree rejects non-conforming node IDs and deduplicates identical tabs across leaves", () => {
    const badId = validateTree(
      {
        type: "leaf",
        id: 'evil"quote',
        tabs: [{ kind: "scene", sceneId: 1 }],
        activeTabId: "scene:1",
      },
      [1],
      1,
    );
    assert.equal(badId.type, "leaf");
    assert.equal(badId.id, "g1");

    const dupTabs = validateTree(
      {
        type: "split",
        id: "s1",
        dir: "row",
        ratio: 0.5,
        a: {
          type: "leaf",
          id: "g1",
          tabs: [{ kind: "scene", sceneId: 1 }],
          activeTabId: "scene:1",
        },
        b: {
          type: "leaf",
          id: "g2",
          tabs: [
            { kind: "scene", sceneId: 1 },
            { kind: "panel", panelId: "mixer", id: "panel:mixer" },
          ],
          activeTabId: "scene:1",
        },
      },
      [1],
      1,
    );
    const leaves = listLeaves(dupTabs);
    assert.equal(leaves.length, 2);
    assert.deepEqual(
      leaves[0].tabs.map((t) => t.id),
      ["scene:1"],
    );
    assert.deepEqual(
      leaves[1].tabs.map((t) => t.id),
      ["panel:mixer"],
    );
    assert.equal(leaves[1].activeTabId, "panel:mixer");
  });
});
