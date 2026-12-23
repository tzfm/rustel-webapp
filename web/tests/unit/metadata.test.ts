import assert from "node:assert/strict";
import test from "node:test";
import {
  declaredLanguage,
  langFieldEdit,
  sanitizeSceneName,
  scoreFields,
  scoreTitle,
} from "../../src/app/metadata.ts";
import type { ScoreLanguage } from "../../src/app/share.ts";

test("a title is read from the leading comments of the score's own language", () => {
  const titles: [string, ScoreLanguage, string | undefined][] = [
    ['// @title night drive\n\n// @by me\n$: s("bd sd")', "strudel", "night drive"],
    [
      "/*\n  @title distortedguitar\n  @by froos\n*/\nsaw(55).out()\n",
      "strudel",
      "distortedguitar",
    ],
    ["/**\n * @title starred\n */\n$: s('bd')", "strudel", "starred"],
    ["/* @title single */\n$: s('bd')", "strudel", "single"],
    ['-- @title night\nd1 $ s "bd"\n', "tidal", "night"],
    ['-- @title night\n$: s("bd")\n', "strudel", undefined],
    ["/* @title night */\ns [bd]\n", "mondo", undefined],
    ['$: s("bd") // @title hidden\n', "strudel", undefined],
    ["//\n// @\n// @  spaced\n$: s('bd')", "strudel", undefined],
  ];
  for (const [text, language, title] of titles) {
    assert.equal(scoreTitle(text, language), title, text);
  }
});

test("every field of the leading comments has its value", () => {
  const fields = (text: string, language?: ScoreLanguage) =>
    Object.fromEntries(scoreFields(text, language));
  const text = "// @title night\n// @\n\n/* @by me, you\n * @draft\n */\n$: s('bd') // @late no";
  assert.deepEqual(fields(text), { title: "night", by: "me, you", draft: "" });
  assert.deepEqual(fields("-- @genre dub\nd1", "tidal"), { genre: "dub" });
});

test("sanitizeSceneName matches rustel-studio scenes.rs rules", () => {
  assert.equal(sanitizeSceneName("  night drive!! "), "night drive");
  assert.equal(sanitizeSceneName("acid / 303: live"), "acid - 303- live");
  assert.equal(sanitizeSceneName("हिंदी: 2"), "हिंदी- 2");
  assert.equal(sanitizeSceneName("---"), null);
  assert.equal(sanitizeSceneName("a".repeat(60))?.length, 40);
  // 45 two-UTF-16-unit astral letters (\p{L}) must truncate cleanly without splitting surrogates.
  const longAstral = sanitizeSceneName("𐐷".repeat(45));
  assert.ok(longAstral !== null);
  assert.equal([...longAstral].length, 40);
  assert.equal(longAstral, "𐐷".repeat(40));
  const boundary = sanitizeSceneName(`${"a".repeat(39)}𐐷b`);
  assert.equal(boundary, `${"a".repeat(39)}𐐷`);
});

test("@lang is read in any comment and rewritten in a comment of the new language", () => {
  assert.equal(declaredLanguage('-- @lang tidal\n$: s("bd")\n'), "tidal");
  assert.equal(declaredLanguage('$: s("bd") // @lang mondo'), undefined);
  assert.equal(declaredLanguage("// @lang mini\nbd sd"), undefined);
  const moved = (text: string, language: ScoreLanguage): string | null => {
    const edit = langFieldEdit(text, language);
    return edit && text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
  };
  const mondo = "// @language x\n  // @lang mondo\ns [bd]\n";
  assert.equal(moved(mondo, "tidal"), "// @language x\n  -- @lang tidal\ns [bd]\n");
  assert.equal(moved(mondo, "mondo"), null);
  assert.equal(moved("// @lang\ns [bd]\n", "mondo"), "// @lang mondo\ns [bd]\n");
  const block = "/*\n  @lang mondo\n  @by me\n*/\n";
  assert.equal(moved(block, "strudel"), "/*\n  @lang strudel\n  @by me\n*/\n");
  assert.equal(moved(block, "tidal"), "/*\n  @by me\n*/\n");
});
