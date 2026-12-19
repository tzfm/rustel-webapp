import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { indentAfter } from "../../src/app/indent.ts";
import { hasPairAt, type VimBuffer, VimController } from "../../src/app/vim.ts";

function makeBuf(initial: string, pos = 0) {
  let doc = initial;
  let selA = pos;
  let selB = pos;
  const comments: [number, number][] = [];
  const buf: VimBuffer = {
    text: () => doc,
    indentAfter,
    caret: () => selB,
    selection: () => [Math.min(selA, selB), Math.max(selA, selB)],
    setSelection(start: number, end: number) {
      selA = start;
      selB = end;
    },
    replace(from: number, to: number, insert: string, nextCaret: number) {
      doc = doc.slice(0, from) + insert + doc.slice(to);
      selA = nextCaret;
      selB = nextCaret;
    },
    matchBracket: () => null,
    toggleComment(from: number, to: number) {
      comments.push([from, to]);
    },
    undo() {},
    redo() {},
    onPlay() {},
    onStop() {},
    onCommand: () => null,
  };
  return { buf, comments, getDoc: () => doc, getSel: () => [selA, selB] as [number, number] };
}

function key(k: string, opts: Partial<KeyboardEvent> = {}) {
  let prevented = false;
  const ev = {
    key: k,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    preventDefault() {
      prevented = true;
    },
    ...opts,
  } as KeyboardEvent;
  return { ev, wasPrevented: () => prevented };
}

describe("VimController audit invariants", () => {
  test("o before a chained method uses its indentation", () => {
    const lane = 'S$: s("supersaw")';
    const { buf, getDoc } = makeBuf(`${lane}\n  .seg(16)`);
    const vim = new VimController(() => {});
    vim.setEnabled(true, buf);
    vim.handleKeyDown(key("o").ev, buf);
    assert.equal(getDoc(), `${lane}\n  \n  .seg(16)`);
    assert.equal(buf.caret(), lane.length + 3);
  });

  test("gcc comments the line and leaves no c pending", () => {
    const { buf, comments, getDoc } = makeBuf('$: s("bd")\n$: s("hh")\n$: s("sd")', 2);
    const vim = new VimController(() => {});
    vim.setEnabled(true, buf);
    for (const k of "gcc") vim.handleKeyDown(key(k).ev, buf);
    assert.deepEqual(comments, [[0, 11]]);
    assert.equal(vim.status().pending, "");
    for (const k of "2gcc") vim.handleKeyDown(key(k).ev, buf);
    assert.deepEqual(comments[1], [0, 22]);
    for (const k of "gcj") vim.handleKeyDown(key(k).ev, buf);
    assert.deepEqual(comments[2], [0, 22]);
    assert.equal(getDoc(), '$: s("bd")\n$: s("hh")\n$: s("sd")');
  });

  test("i starts insert mode in an empty score", () => {
    const { buf } = makeBuf("");
    const vim = new VimController(() => {});
    vim.setEnabled(true, buf);
    vim.handleKeyDown(key("i").ev, buf);
    assert.equal(vim.mode(), "insert");
  });

  test("backward characterwise visual delete and linewise Vd cut only the intended range", () => {
    const h = makeBuf("abcd", 2); // caret on 'c'
    const vim = new VimController(() => {});
    vim.setEnabled(true, h.buf);

    vim.handleKeyDown(key("v").ev, h.buf);
    vim.handleKeyDown(key("h").ev, h.buf);
    assert.deepEqual(h.getSel(), [1, 3]);
    vim.handleKeyDown(key("d").ev, h.buf);
    assert.equal(h.getDoc(), "ad");

    const h2 = makeBuf("one\ntwo\nthree", 0);
    vim.setEnabled(true, h2.buf);
    vim.handleKeyDown(key("V").ev, h2.buf);
    vim.handleKeyDown(key("d").ev, h2.buf);
    assert.equal(h2.getDoc(), "two\nthree");
  });

  test("preserves UTF-16 surrogate pairs across navigation, deletion, and insert Esc", () => {
    const emoji = "🥁🎸";
    assert.equal(hasPairAt(emoji, 0), true);
    const h = makeBuf(`a${emoji}b`, 1);
    const vim = new VimController(() => {});
    vim.setEnabled(true, h.buf);

    vim.handleKeyDown(key("l").ev, h.buf);
    assert.deepEqual(h.getSel(), [3, 3]);
    vim.handleKeyDown(key("h").ev, h.buf);
    assert.deepEqual(h.getSel(), [1, 1]);
    vim.handleKeyDown(key("x").ev, h.buf);
    assert.equal(h.getDoc(), "a🎸b");

    // Step past remaining emoji in insert mode, then Esc backs up cleanly to its lead surrogate.
    vim.handleKeyDown(key("a").ev, h.buf);
    assert.deepEqual(h.getSel(), [3, 3]);
    vim.handleKeyDown(key("Escape").ev, h.buf);
    assert.deepEqual(h.getSel(), [1, 1]);
  });

  test("passes through IME, Meta/Alt, and unhandled Ctrl shortcuts without preventDefault", () => {
    const h = makeBuf("note('c3')", 0);
    const vim = new VimController(() => {});
    vim.setEnabled(true, h.buf);

    for (const k of [
      key("a", { isComposing: true }),
      key("f", { ctrlKey: true }),
      key("p", { metaKey: true }),
      key("k", { altKey: true }),
      key("Dead", { keyCode: 229 }),
    ]) {
      assert.equal(vim.handleKeyDown(k.ev, h.buf), false);
      assert.equal(k.wasPrevented(), false);
    }

    // Visual exit with Ctrl+[ collapses cursor to normal mode.
    vim.handleKeyDown(key("v").ev, h.buf);
    vim.handleKeyDown(key("l").ev, h.buf);
    vim.handleKeyDown(key("[", { ctrlKey: true }).ev, h.buf);
    assert.equal(vim.mode(), "normal");
    assert.deepEqual(h.getSel(), [1, 1]);
  });
});
