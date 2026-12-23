// The formatter of native rustel has its own tests. These check what the page adds to it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { followLayout } from "../../src/app/format.ts";
import { FORMAT_DEFAULTS } from "../../src/app/studio-tools.ts";
import { answer } from "../../src/engine/on-demand.ts";
import type { FormatOptions } from "../../src/protocol.ts";

const FORMATTER = new WebAssembly.Module(
  readFileSync(
    new URL(
      "../../../target/wasm32-unknown-unknown/release/rustel_web_format.wasm",
      import.meta.url,
    ),
  ),
);

/** The text after a format of `part`, or of the whole text. */
async function formatted(text: string, options: Partial<FormatOptions> = {}, part = text) {
  const from = text.indexOf(part);
  const reply = await answer(
    {
      type: "format",
      id: 1,
      text,
      from,
      to: from + part.length,
      options,
    },
    async () => FORMATTER,
  );
  assert.ok(reply.type === "formatted");
  const { edit } = reply;
  return edit && text.slice(0, edit.from) + edit.text + text.slice(edit.to);
}

test("a format follows the settings", async () => {
  const score = '$: s( "bd" ).gain(.5)\n$: stack(s("hh").gain(.4), s("cp").room(.5).delay(.25))';
  const hats = 's("hh").gain(.4)';
  const claps = 's("cp").room(.5).delay(.25)';
  const lanes = (gap: string) => `$: s("bd").gain(.5)\n${gap}$: stack(${hats}, ${claps})\n`;
  assert.equal(await formatted(score), lanes("\n"));
  assert.equal(await formatted(score, { lanes: "none" }), lanes(""));
  assert.equal(await formatted(score, { lanes: "keep" }), lanes(""));
  assert.equal(await formatted(score, FORMAT_DEFAULTS), await formatted(score));
  const long = `$: stack(${claps}, ${claps}, ${claps})`;
  const broken = (indent: string) => `$: stack(\n${`${indent}${claps},\n`.repeat(3)})\n`;
  assert.equal(await formatted(long), broken("  "));
  assert.equal(await formatted(long, FORMAT_DEFAULTS), broken("  "));
  assert.equal(await formatted(long, { indent: 4 }), broken("    "));
  assert.equal(await formatted(long, { indent: "tabs" }), broken("\t"));
  assert.equal(await formatted(long, { width: 100 }), `${long}\n`);
  assert.equal(
    await formatted("$: s('bd').gain(.5)", { chains: "multiline" }),
    "$: s('bd')\n  .gain(.5)\n",
  );
});

test("a selection formats the statements that it touches", async () => {
  // A character outside the basic plane takes two units here and four bytes in the module.
  const score = "// 🥁 é\n$: s( 'bd' )\n\n$: s( 'hh' )\n$: s( 'cp' )";
  assert.equal(await formatted(score, {}, "hh"), score.replace("( 'hh' )", "('hh')"));
  assert.equal(await formatted(score, {}, "🥁"), undefined);
  await assert.rejects(formatted("s('bd'"), /Expected `\)`/);
});

test("the caret stays on its code when the layout moves", () => {
  const prev = "all((x) => x.fast( 2 ));\n$: stack(s('bd, hh'),note('c'))";
  const next = "all(x => x.fast(2))\n\n$: stack(\n  s('bd, hh'),\n  note('c'),\n)\n";
  for (const code of ["all", "x.fast", "2 ", "$:", "s('bd", "hh'", "note", "'c'", "))"]) {
    const at = followLayout(prev, next, prev.lastIndexOf(code));
    assert.equal(next[at], code[0], code);
  }
  assert.equal(followLayout(prev, next, prev.indexOf(" hh")), next.indexOf(" hh"));
  assert.equal(followLayout(prev, next, prev.length), next.lastIndexOf(")") + 1);
});
