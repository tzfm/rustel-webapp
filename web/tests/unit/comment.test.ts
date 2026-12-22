import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { commentEdit } from "../../src/app/comment.ts";

/** The text after the comment key, and where the ends of the selection go. */
function toggle(text: string, start = 0, end = text.length): [string, number, number] {
  const { from, to, insert, map } = commentEdit(text, start, end);
  return [text.slice(0, from) + insert + text.slice(to), map(start), map(end)];
}

describe("line comments", () => {
  test("go to the shallowest indent and leave blank lines", () => {
    const text = '  s("bd")\n\n    .gain(0.5)';
    const commented = '  // s("bd")\n\n  //   .gain(0.5)';
    assert.equal(toggle(text)[0], commented);
    assert.equal(toggle(commented)[0], text);
  });

  test("go away with or without a space, when each line with text has one", () => {
    assert.equal(toggle("//a\n// b")[0], "a\nb");
    assert.equal(toggle("// a\nb")[0], "// // a\n// b");
  });

  test("keep the selection on the same characters", () => {
    const text = "one\ntwo\nthree";
    assert.deepEqual(toggle(text, 5, 6), ["one\n// two\nthree", 8, 9]);
    assert.deepEqual(toggle("one\n// two\nthree", 8, 9), [text, 5, 6]);
    // A caret in the comment mark goes to the text after it.
    assert.deepEqual(toggle("// two", 1, 1), ["two", 0, 0]);
  });

  test("a selection that ends at the start of a line leaves that line", () => {
    assert.equal(toggle("one\ntwo", 0, 4)[0], "// one\ntwo");
  });
});
