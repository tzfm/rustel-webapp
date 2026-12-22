import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  arrowNames,
  controlToward,
  listKey,
  oneLine,
  useVimLists,
} from "../../src/app/panel-keys.ts";
import { keyEvent } from "./vim-fixture.ts";

const pressed = (...keys: string[]) => keys.map((key) => listKey(keyEvent(key)));

describe("keys of the panels", () => {
  afterEach(() => useVimLists(() => false));

  test("the Vim keys are arrows only while Vim is on", () => {
    assert.deepEqual(pressed("j", "k", "<C-d>"), ["j", "k", "d"]);
    assert.deepEqual(arrowNames(), ["↑↓", "←", "→"]);
    useVimLists(() => true);
    assert.deepEqual(pressed("j", "k", "h", "l", "J", "K", "H", "L"), [
      "ArrowDown",
      "ArrowUp",
      "ArrowLeft",
      "ArrowRight",
      "ArrowDown",
      "ArrowUp",
      "ArrowLeft",
      "ArrowRight",
    ]);
    assert.deepEqual(pressed("<C-d>", "<C-u>"), ["PageDown", "PageUp"]);
    assert.deepEqual(pressed("x", "<A-j>", "<C-j>", "<Esc>"), ["x", "j", "j", "Escape"]);
    assert.deepEqual(arrowNames(), ["j k", "h", "l"]);
  });

  test("a search box takes a yank of lines as one line", () => {
    assert.equal(oneLine("bd\r\n\thh\u0007 sd\n"), "bd hh sd ");
  });

  test("an arrow goes along the row, and to the nearest control of the next row", () => {
    // Two rows: three narrow buttons, one of them off, over two wide ones.
    const places: Record<string, [left: number, top: number, width: number, disabled?: true]> = {
      a: [0, 0, 20],
      off: [30, 0, 20, true],
      b: [60, 0, 20],
      c: [0, 30, 50],
      d: [50, 30, 50],
    };
    const names = Object.keys(places);
    const controls = names.map((name, index) => {
      const [left, top, width, disabled] = places[name];
      const box = { left, top, width, height: 20, right: left + width, bottom: top + 20 };
      return {
        name,
        index,
        tabIndex: 0,
        dataset: {},
        matches: () => disabled === true,
        getClientRects: () => [box],
        getBoundingClientRect: () => box,
        compareDocumentPosition: (other: { index: number }) => (other.index > index ? 4 : 2),
        closest: () => null,
      };
    });
    const root = { querySelectorAll: () => controls } as unknown as ParentNode;
    const g = globalThis as { Node?: unknown };
    const before = g.Node;
    g.Node = { DOCUMENT_POSITION_FOLLOWING: 4 };
    try {
      const go = (from: string, key: string) => {
        const el = controls[names.indexOf(from)] as unknown as Element;
        return (controlToward(root, el, key) as { name?: string } | undefined)?.name;
      };
      assert.equal(go("a", "ArrowRight"), "b");
      assert.equal(go("b", "ArrowLeft"), "a");
      assert.equal(go("b", "ArrowRight"), "c");
      assert.equal(go("a", "ArrowDown"), "c");
      assert.equal(go("b", "ArrowDown"), "d");
      assert.equal(go("d", "ArrowUp"), "b");
      assert.equal(go("c", "ArrowDown"), undefined);
    } finally {
      g.Node = before;
    }
  });
});
