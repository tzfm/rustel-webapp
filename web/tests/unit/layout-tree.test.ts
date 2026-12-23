import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { computeDropZone } from "../../src/app/layout/dock.ts";
import { attachSplitter } from "../../src/app/layout/resize.ts";
import {
  activateTab,
  addTabToLeaf,
  allTabs,
  closeLeaf,
  createInitialTree,
  evenSplits,
  findTab,
  growLeaf,
  type LayoutNode,
  leafToward,
  listLeaves,
  moveTab,
  paneForScenes,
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

    // Reconcile with targetLeafId inserts newly added scenes into the focused split pane.
    const split2 = moveTab(createInitialTree([1, 2], 1), sceneTab(2), "g1", "right");
    const splitLeaves = listLeaves(split2);
    assert.equal(splitLeaves.length, 2);
    const targeted = reconcileScenes(split2, [1, 2, 3], 3, splitLeaves[1].id);
    const targetedLeaves = listLeaves(targeted);
    assert.deepEqual(
      targetedLeaves[0].tabs.map((x) => x.id),
      ["scene:1"],
    );
    assert.deepEqual(
      targetedLeaves[1].tabs.map((x) => x.id),
      ["scene:2", "scene:3"],
    );
    assert.equal(targetedLeaves[1].activeTabId, "scene:3");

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

  test("a new scene opens in the pane with the score, not over a panel", () => {
    // The visuals come first in the tree, and had the last click.
    const tree = moveTab(createInitialTree([1, 2], 1), panelTab("visuals"), "g1", "left");
    const visuals = findTab(tree, "panel:visuals")?.leaf.id ?? "";
    const home = (next: LayoutNode, scene: number) => findTab(next, `scene:${scene}`)?.leaf.id;
    const pane = paneForScenes(tree, [1, 2, 3], [visuals]).id;
    assert.equal(home(reconcileScenes(tree, [1, 2, 3], 3, pane), 3), home(tree, 1));
    // The scenes of another set, and the score of a link, go there too.
    const other = reconcileScenes(tree, [7, 8], 7);
    assert.equal(home(other, 7), home(tree, 1));
    assert.equal(findTab(other, "panel:visuals")?.leaf.activeTabId, "panel:visuals");
  });

  test("a new scene stays in front of the tabs that come after it", () => {
    const tree = reconcileScenes(createInitialTree([1, 2], 1), [1, 2, -9], -9);
    const next = reconcileScenes(tree, [1, 2, 3, -9, -8], 3);
    assert.deepEqual(
      allTabs(next).map((tab) => tab.id),
      ["scene:1", "scene:2", "scene:3", "scene:-9", "scene:-8"],
    );
  });

  // Pane 1 on the left, and 2 over 3 on the right.
  const threePanes = (): { tree: LayoutNode; at: (scene: number) => string } => {
    let tree: LayoutNode = createInitialTree([1, 2, 3], 1);
    const at = (scene: number) => findTab(tree, `scene:${scene}`)?.leaf.id ?? "";
    tree = moveTab(tree, sceneTab(2), at(1), "right");
    tree = moveTab(tree, sceneTab(3), at(2), "bottom");
    return { tree, at };
  };

  test("the pane keys go to the nearest pane on a side", () => {
    const { tree, at } = threePanes();
    assert.equal(leafToward(tree, at(3), "up"), at(2));
    assert.equal(leafToward(tree, at(2), "down"), at(3));
    assert.equal(leafToward(tree, at(3), "left"), at(1));
    assert.equal(leafToward(tree, at(1), "left"), null);
    assert.equal(leafToward(tree, at(1), "up"), null);
    assert.ok([at(2), at(3)].includes(leafToward(tree, at(1), "right") ?? ""));
  });

  test("the pane keys widen a pane and make all panes even", () => {
    const { tree, at } = threePanes();
    const wider = growLeaf(tree, at(1), "row", 0.1);
    assert.ok(wider?.type === "split");
    assert.ok(Math.abs(wider.ratio - 0.6) < 1e-9);
    // The last pane has its border on the left.
    const last = growLeaf(tree, at(3), "row", 0.1);
    assert.ok(last?.type === "split" && Math.abs(last.ratio - 0.4) < 1e-9);
    assert.equal(growLeaf(tree, at(1), "col", 0.1), null);
    assert.deepEqual(evenSplits(wider), tree);
  });

  test("a closed pane gives its scenes to a neighbor and closes its panels", () => {
    const { tree, at } = threePanes();
    const withPanel = addTabToLeaf(tree, at(2), panelTab("mixer"));
    const closed = closeLeaf(withPanel, at(2));
    assert.equal(closed?.focus, at(3));
    assert.equal(findTab(closed.tree, "scene:2")?.leaf.id, at(3));
    assert.equal(findTab(closed.tree, "panel:mixer"), null);
    assert.equal(closeLeaf(createInitialTree([1], 1), "g1"), null);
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

  test("attachSplitter follows dynamic portrait/landscape axis and resets on touch double-tap", () => {
    const docClasses = new Set<string>();
    const handleClasses = new Set<string>();
    const handleListeners = new Map<string, ((e: unknown) => void)[]>();
    const winListeners = new Map<string, ((e: unknown) => void)[]>();
    const handle = {
      classList: {
        add: (...c: string[]) => {
          for (const x of c) handleClasses.add(x);
        },
        remove: (...c: string[]) => {
          for (const x of c) handleClasses.delete(x);
        },
      },
      addEventListener(ev: string, fn: (e: unknown) => void) {
        const list = handleListeners.get(ev) ?? [];
        list.push(fn);
        handleListeners.set(ev, list);
      },
      removeEventListener(ev: string, fn: (e: unknown) => void) {
        handleListeners.set(
          ev,
          (handleListeners.get(ev) ?? []).filter((f) => f !== fn),
        );
      },
      dispatch(ev: string, payload: Record<string, unknown>) {
        for (const fn of handleListeners.get(ev) ?? []) fn(payload);
      },
    };
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevWin = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).document = {
      documentElement: {
        classList: {
          add: (...c: string[]) => {
            for (const x of c) docClasses.add(x);
          },
          remove: (...c: string[]) => {
            for (const x of c) docClasses.delete(x);
          },
        },
      },
    };
    (globalThis as Record<string, unknown>).window = {
      addEventListener(ev: string, fn: (e: unknown) => void) {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
      removeEventListener(ev: string, fn: (e: unknown) => void) {
        winListeners.set(
          ev,
          (winListeners.get(ev) ?? []).filter((f) => f !== fn),
        );
      },
    };
    try {
      let axis: "col" | "row" = "col";
      let size = 240;
      let collapsed = false;
      const detach = attachSplitter(handle as unknown as HTMLElement, {
        axis: () => axis,
        sign: -1,
        getSize: () => size,
        setSize: (px) => {
          size = px;
        },
        min: 100,
        max: () => 500,
        defaultSize: 240,
        snapCollapsePx: 70,
        onCollapse: () => {
          collapsed = true;
        },
      });
      // Landscape/desktop col axis drags horizontally (sign -1: moving left grows size)
      handle.dispatch("pointerdown", {
        button: 0,
        pointerType: "touch",
        pointerId: 1,
        clientX: 300,
        clientY: 200,
        preventDefault() {},
      });
      assert.equal(docClasses.has("is-resizing-col"), true);
      handle.dispatch("pointermove", { pointerId: 1, clientX: 250, clientY: 100 });
      handle.dispatch("pointerup", {
        type: "pointerup",
        pointerType: "touch",
        pointerId: 1,
        timeStamp: 100,
      });
      assert.equal(size, 290);
      assert.equal(docClasses.has("is-resizing-col"), false);

      // Switch dynamically to portrait row axis: moving UP grows drawer height
      axis = "row";
      handle.dispatch("pointerdown", {
        button: 0,
        pointerType: "touch",
        pointerId: 2,
        clientX: 150,
        clientY: 400,
        preventDefault() {},
      });
      assert.equal(docClasses.has("is-resizing-row"), true);
      handle.dispatch("pointermove", { pointerId: 2, clientX: 150, clientY: 330 });
      handle.dispatch("pointerup", {
        type: "pointerup",
        pointerType: "touch",
        pointerId: 2,
        timeStamp: 300,
      });
      assert.equal(size, 360);

      // Quick touch double-tap resets back to defaultSize (240)
      handle.dispatch("pointerdown", {
        button: 0,
        pointerType: "touch",
        pointerId: 3,
        clientX: 150,
        clientY: 330,
        preventDefault() {},
      });
      handle.dispatch("pointerup", {
        type: "pointerup",
        pointerType: "touch",
        pointerId: 3,
        timeStamp: 500,
      });
      handle.dispatch("pointerdown", {
        button: 0,
        pointerType: "touch",
        pointerId: 4,
        clientX: 150,
        clientY: 330,
        preventDefault() {},
      });
      handle.dispatch("pointerup", {
        type: "pointerup",
        pointerType: "touch",
        pointerId: 4,
        timeStamp: 650,
      });
      assert.equal(size, 240);
      assert.equal(collapsed, false);
      detach();
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
    }
  });
});
