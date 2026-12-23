import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { hasPairAt } from "../../src/app/vim.ts";
import { parseVimrc } from "../../src/app/vim-maps.ts";
import { rustRegex } from "../../src/app/vim-regex.ts";
import { keyEvent, lineIndent, Score } from "./vim-fixture.ts";

type Recorded = [
  doc: number,
  caret: number,
  rows: number,
  keys: string,
  /** Null when the keys leave the text as it is. */
  text: string | null,
  anchor: number,
  head: number,
  label: string,
  register: string | null,
  linewise: boolean,
];

describe("Vim keys", () => {
  // The cases hold what the engine of the terminal Studio gave, at commit 90e3213a of rustel:
  // random keys, picked so that they cover the most pairs of a state and a key.
  test("end where the keys of the terminal Studio end", () => {
    const file = readFileSync(new URL("./vim-terminal.jsonl", import.meta.url), "utf8");
    const [docs, ...cases] = file
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)) as [string[], ...Recorded[]];
    assert.ok(cases.length >= 500);
    for (const [doc, caret, rows, keys, text, ...end] of cases) {
      const score = new Score(docs[doc], caret, { rows, indent: lineIndent }).keys(keys);
      score.vim.flush();
      const { register, selection } = score;
      assert.deepEqual(
        [score.text, ...selection, score.label, register.text || null, register.linewise],
        [text ?? docs[doc], ...end],
        `${keys} at ${caret} of ${JSON.stringify(docs[doc])}`,
      );
    }
  });

  test("o before a chained method uses its indentation", () => {
    const lane = 'S$: s("supersaw")';
    const score = new Score(`${lane}\n  .seg(16)`).keys("o");
    assert.equal(score.text, `${lane}\n  \n  .seg(16)`);
    assert.equal(score.caret, lane.length + 3);
  });

  test("gc comments the lines of a motion and leaves no key pending", () => {
    const text = '$: s("bd")\n$: s("hh")\n$: s("sd")';
    const score = new Score(text, 2).keys("gcc");
    assert.equal(score.text, `// ${text}`);
    assert.equal(score.vim.status().pending, "");
    assert.equal(score.keys("gcc").text, text);
    assert.equal(score.keys("gcj").text, '// $: s("bd")\n// $: s("hh")\n$: s("sd")');
    assert.equal(score.keys("u").text, text);
  });

  test("i starts insert mode in an empty score", () => {
    assert.equal(new Score("").keys("i").vim.mode(), "insert");
  });

  test("Find searches from every mode, and n walks the matches", () => {
    const text = "one two one three one";
    for (const before of ["", "i", "vl", "2d", ":w", "?two"]) {
      const score = new Score(text).keys(before);
      score.vim.openSearch();
      assert.equal(score.label, "/", before);
      assert.equal(score.keys("one<CR>").caret, 8, before);
      assert.equal(score.keys("n").caret, 18, before);
      assert.equal(score.text, text, before);
    }
    const indented = new Score("  foo\n").keys("o");
    indented.vim.openSearch();
    assert.equal(indented.text, "  foo\n\n");
    assert.equal(indented.keys("<Esc>u").text, "  foo\n");
  });

  test("one Insert is one undo step, and . types it again", () => {
    const score = new Score("bd").keys("ihh <BS><BS>~<Esc>");
    assert.equal(score.text, "h~bd");
    assert.equal(score.keys("$.").text, "h~bh~d");
    assert.equal(score.keys("uu").text, "bd");
    assert.equal(score.keys("<C-r><C-r>").text, "h~bh~d");
  });

  test("a visual delete takes the selection only, also backward and by lines", () => {
    const score = new Score("abcd", 2).keys("vh");
    assert.deepEqual([...score.selection].sort(), [1, 3]);
    assert.equal(score.keys("d").text, "ad");
    assert.equal(new Score("one\ntwo\nthree").keys("Vd").text, "two\nthree");
  });

  test("a caret never stops inside a character of two units", () => {
    const emoji = "🥁🎸";
    assert.equal(hasPairAt(emoji, 0), true);
    const score = new Score(`a${emoji}b`, 1).keys("l");
    assert.equal(score.caret, 3);
    assert.equal(score.keys("h").caret, 1);
    assert.equal(score.keys("x").text, "a🎸b");
    assert.equal(score.keys("a").caret, 3);
    assert.equal(score.keys("<Esc>").caret, 1);
  });

  test("leaves the input method, Cmd, Alt and unknown chords to the browser", () => {
    const { vim } = new Score("note('c3')");
    for (const event of [
      keyEvent("a", { isComposing: true }),
      keyEvent("<C-f>"),
      keyEvent("p", { metaKey: true }),
      keyEvent("<A-k>"),
      keyEvent("a", { key: "Dead", keyCode: 229 }),
    ]) {
      assert.equal(vim.handleKeyDown(event), false);
      assert.equal(event.defaultPrevented, false);
    }
  });

  test("Ctrl+[ leaves Visual with the caret on the last character", () => {
    const score = new Score("note('c3')").keys("vl<C-[>");
    assert.equal(score.vim.mode(), "normal");
    assert.deepEqual(score.selection, [1, 1]);
  });

  test("the command line saves, goes to a line and undoes", () => {
    const score = new Score("a\nb\nc").keys(":3<CR>");
    assert.equal(score.caret, 4);
    score.keys("x:undo<CR>:w<CR>:wq<CR>:nope<CR>");
    assert.equal(score.text, "a\nb\nc");
    assert.deepEqual(score.actions, [":w", ":wq", ":nope"]);
    assert.match(score.label, /Use :<line>, :w, :wq/);
  });

  test("a slider is one character to the caret, x and s", () => {
    const call = "slider(400, 100, 800)";
    const text = `lpf(${call}).gain(1)`;
    const slider = (at: number) =>
      at >= 4 && at < 14 ? { start: 4, end: 14, callEnd: 4 + call.length } : null;
    const score = new Score(text, 4, { buffer: { slider } });
    assert.equal(score.keys("l").caret, 14);
    assert.equal(score.keys("h").caret, 4);
    assert.equal(score.keys("x").text, "lpf().gain(1)");
  });

  test("a put waits for the system clipboard, and the keys after it wait too", async () => {
    const read = Promise.resolve("X");
    const score = new Score("ab", 0, { buffer: { readClipboard: () => read } }).keys("px");
    assert.equal(score.text, "ab");
    await read;
    await new Promise(setImmediate);
    assert.equal(score.text, "ab");
    assert.equal(score.register.text, "X");
  });
});

describe("Vim mappings", () => {
  test("run keys and Studio actions, each in its own mode", () => {
    const vimrc = [
      '" a comment',
      "inoremap jk <Esc>",
      "nnoremap <silent> Q dd",
      "nnoremap <Space>p <Action:update>",
      "vnoremap q <Esc>",
    ].join("\n");
    const score = new Score("one\ntwo", 0, { vimrc }).keys("iajk");
    assert.equal(score.text, "aone\ntwo");
    assert.equal(score.vim.mode(), "normal");
    assert.equal(score.keys("Q").text, "two");
    assert.deepEqual(score.keys(" p").actions, ["transport:play"]);
    assert.equal(score.keys("vlq").vim.mode(), "normal");
  });

  test("the first key of a longer map waits, and types when another key follows", () => {
    const score = new Score("", 0, { vimrc: "inoremap jk <Esc>" }).keys("ija");
    assert.equal(score.text, "ja");
    assert.equal(score.vim.mode(), "insert");
  });

  test("Ctrl+W and Space w reach the panes", () => {
    const score = new Score("a").keys("<C-w>h<Space>wl<Space>wv");
    assert.deepEqual(score.actions.slice(0, 2), ["pane:left", "pane:right"]);
    assert.match(score.actions[2], /^pane:/);
  });

  test("a line that is no mapping changes nothing, and a text of 64 KiB is refused", () => {
    const shipped = parseVimrc("");
    const odd = [
      "set number",
      "nnoremap",
      "nnoremap x <Action:no-such-action>",
      "nnoremap y :w<CR>",
      "constructor x y",
      "toString x y",
      "nnoremap <constructor> y",
      "nnoremap x <Action:constructor>",
    ].join("\n");
    assert.deepEqual(parseVimrc(odd), shipped);
    const long = parseVimrc(`nnoremap x y\n${'"'.repeat(65_536)}`);
    assert.deepEqual(long.maps, shipped.maps);
    assert.match(long.error, /64 KiB/);
  });

  test("rejects stacked quantifiers, exponential ~~ sets, and prototype POSIX names", () => {
    assert.equal(rustRegex("a++"), null);
    assert.equal(rustRegex("a{1,2}{1,2}"), null);
    assert.equal(rustRegex(`[${"a~~".repeat(26)}a]`), null);
    assert.equal(rustRegex("[[:constructor:]]"), null);
  });

  test("find/till on surrogate pairs, ~ on non-letters, and :w fallback work cleanly", () => {
    const emoji = new Score("🥁a🥁b", 5);
    emoji.keys("T🥁");
    assert.equal(emoji.caret, 5);
    emoji.keys(";");
    assert.equal(emoji.caret, 2);

    const sym = new Score("x12a", 0);
    sym.keys("x~");
    assert.equal(sym.text, "12a");
    assert.equal(sym.caret, 1);
    sym.keys("u");
    assert.equal(sym.text, "x12a");

    const cmd = new Score("a", 0, { buffer: { onCommand: () => null } });
    cmd.keys(":w<CR>");
    assert.deepEqual(cmd.actions, ["scene:save"]);
  });
});
