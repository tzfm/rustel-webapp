import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  buildEmbedUrl,
  dedentEmbedCode,
  normalizeHeightAttr,
  parseAutoEvalAttr,
} from "../../src/app/embed-loader.ts";
import { decodeScoreHash, encodeScoreZHash } from "../../src/app/share-codec.ts";

describe("embed loader helpers and share #z= codec", () => {
  test("dedentEmbedCode strips outer blank lines and shared indentation cleanly", () => {
    const raw = `\n    setcps(0.5)\n    note("c3 e3 g3")\n      .s("sawtooth")\n  \n`;
    assert.equal(dedentEmbedCode(raw), 'setcps(0.5)\nnote("c3 e3 g3")\n  .s("sawtooth")');
    assert.equal(dedentEmbedCode("   \n\t\n "), "");
  });

  test("parseAutoEvalAttr defaults to true and respects explicit falsey values", () => {
    assert.equal(parseAutoEvalAttr(null), true);
    assert.equal(parseAutoEvalAttr(""), true);
    assert.equal(parseAutoEvalAttr("1"), true);
    assert.equal(parseAutoEvalAttr("true"), true);
    assert.equal(parseAutoEvalAttr("0"), false);
    assert.equal(parseAutoEvalAttr("false"), false);
    assert.equal(parseAutoEvalAttr("OFF"), false);
  });

  test("normalizeHeightAttr clamps numeric and px heights and rejects invalid strings", () => {
    assert.equal(normalizeHeightAttr(null), null);
    assert.equal(normalizeHeightAttr(""), null);
    assert.equal(normalizeHeightAttr("auto"), null);
    assert.equal(normalizeHeightAttr("40"), "88px");
    assert.equal(normalizeHeightAttr("240"), "240px");
    assert.equal(normalizeHeightAttr("320px"), "320px");
    assert.equal(normalizeHeightAttr("9999px"), "2400px");
  });

  test("buildEmbedUrl encodes short scores in #code= and defers oversized scores", () => {
    const short = buildEmbedUrl({
      origin: "https://app.rustel.cc/",
      id: "ex1",
      autoeval: true,
      theme: "dark",
      code: 'note("c3").s("piano")',
    });
    assert.equal(short.inlineInHash, true);
    assert.equal(
      short.url,
      "https://app.rustel.cc/embed?autoeval=1&id=ex1#code=note(%22c3%22).s(%22piano%22)",
    );

    const huge = buildEmbedUrl({
      origin: "https://app.rustel.cc",
      id: "ex2",
      autoeval: false,
      theme: "light",
      code: "x".repeat(5000),
    });
    assert.equal(huge.inlineInHash, false);
    assert.equal(huge.url, "https://app.rustel.cc/embed?autoeval=0&theme=light&id=ex2");

    const tidal = buildEmbedUrl({
      origin: "https://app.rustel.cc",
      id: "ex3",
      autoeval: true,
      theme: "dark",
      lang: "tidal",
      code: 'd1 $ s "bd*2 ~ bd ~"',
    });
    assert.equal(
      tidal.url,
      "https://app.rustel.cc/embed?autoeval=1&lang=tidal&id=ex3#code=d1%20%24%20s%20%22bd*2%20~%20bd%20~%22",
    );
  });

  test("encodeScoreZHash produces #z= hashes that decodeScoreHash round-trips, alongside #code=", async () => {
    const score = 'setcps(0.6)\nnote("c3 e3 g3 b3").s("sawtooth").lpf(slider(900, 200, 4000))';
    const zHash = await encodeScoreZHash(score);
    assert.ok(zHash.startsWith("#z="), `expected #z= prefix, got ${zHash.slice(0, 8)}`);
    assert.equal(await decodeScoreHash(zHash), score);
    assert.equal(await decodeScoreHash(`#code=${encodeURIComponent(score)}`), score);
  });

  test("headers.json keeps `/` frame-ancestors none while granting embed routes cross-origin headers", () => {
    const root = join(import.meta.dirname, "../../..");
    const headers = JSON.parse(readFileSync(join(root, "headers.json"), "utf8")) as {
      app: Record<string, string>;
      embed: Record<string, string>;
      engine: Record<string, string>;
    };
    assert.ok(headers.app["Content-Security-Policy"].includes("frame-ancestors 'none'"));
    assert.equal(headers.embed["Cross-Origin-Opener-Policy"], "same-origin");
    assert.equal(headers.embed["Cross-Origin-Embedder-Policy"], "require-corp");
    assert.equal(headers.embed["Cross-Origin-Resource-Policy"], "cross-origin");
    const embedCsp = headers.embed["Content-Security-Policy"];
    assert.ok(embedCsp.includes("default-src 'none'"));
    assert.ok(embedCsp.includes("frame-src {engineOrigin}"));
    assert.ok(
      embedCsp.includes(
        "frame-ancestors https://rustel.cc https://docs.rustel.cc http://127.0.0.1:* http://localhost:*",
      ),
    );
    assert.ok(
      headers.engine["Content-Security-Policy"].includes(
        "frame-ancestors {appOrigin} https://rustel.cc https://docs.rustel.cc http://127.0.0.1:* http://localhost:*",
      ),
    );
  });

  test("vercel-output embed route regex matches embed assets and preserves / strict headers", () => {
    const root = join(import.meta.dirname, "../../..");
    const src = readFileSync(join(root, "scripts/vercel-output.ts"), "utf8");
    const m = /const EMBED_ASSET_PATTERN =\s*\n?\s*"([^"]+)";/.exec(src);
    assert.ok(m, "EMBED_ASSET_PATTERN constant must exist in scripts/vercel-output.ts");
    const pat = m[1].replaceAll("\\\\", "\\");
    const embedRe = new RegExp(`^/${pat}$`);
    const appRe = new RegExp(`^/(?!(?:sw\\.js|manifest\\.webmanifest|${pat})$).*$`);
    for (const p of [
      "/embed",
      "/embed/",
      "/embed.html",
      "/embed.js",
      "/embed.css",
      "/embed-app.js",
      "/embed-widgets.js",
      "/editor.js",
      "/chunk-ABCD1234.js",
      "/style.css",
      "/icon.svg",
    ]) {
      assert.ok(embedRe.test(p), `embed route must match ${p}`);
      assert.ok(!appRe.test(p), `app catch-all must NOT overwrite embed headers on ${p}`);
    }
    for (const p of ["/", "/index.html", "/main.js", "/studio-tools.js"]) {
      assert.ok(!embedRe.test(p), `embed route must NOT match ${p}`);
      assert.ok(appRe.test(p), `app catch-all must keep strict frame-ancestors none on ${p}`);
    }
  });
});
