// Stages Vercel Build Output API v3 directories (`dist/vercel/app` and
// `dist/vercel/engine`) from `dist/app`, `dist/engine`, and `headers.json`.
// The app also gets the short link Edge function at `/s`.
//
//     APP_ORIGIN=https://app.rustel.cc ENGINE_ORIGIN=https://engine.rustel.cc node scripts/vercel-output.ts

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { ID_PATTERN } from "../web/src/server/short-link.ts";
import { origins, root } from "./build.ts";

type HeaderMap = Record<string, string>;

interface HeaderSpec {
  app: HeaderMap;
  embed: HeaderMap;
  engine: HeaderMap;
  engineWorker: HeaderMap;
}

interface Route {
  src?: string;
  dest?: string;
  headers?: HeaderMap;
  continue?: boolean;
  handle?: "filesystem";
}

function fillHeaders(map: HeaderMap, appOrigin: string, engineOrigin: string): HeaderMap {
  return Object.fromEntries(
    Object.entries(map).map(([key, value]) => [
      key,
      value.replaceAll("{appOrigin}", appOrigin).replaceAll("{engineOrigin}", engineOrigin),
    ]),
  );
}

function stage(srcDir: string, targetDir: string, routes: Route[]): void {
  if (!existsSync(srcDir)) {
    throw new Error(`missing build output: ${srcDir}`);
  }
  const outputDir = join(targetDir, ".vercel/output");
  const staticDir = join(outputDir, "static");
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(staticDir, { recursive: true });
  cpSync(srcDir, staticDir, { recursive: true });
  writeFileSync(
    join(outputDir, "config.json"),
    `${JSON.stringify({ version: 3, routes: [...routes, { handle: "filesystem" }] }, null, 2)}\n`,
  );
}

/** Bundles an Edge function into the staged output. Its path on the site is its name. */
async function stageEdgeFunction(targetDir: string, name: string, entry: string): Promise<void> {
  const dir = join(targetDir, ".vercel/output/functions", `${name}.func`);
  mkdirSync(dir, { recursive: true });
  await build({
    entryPoints: [entry],
    outfile: join(dir, "index.js"),
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    legalComments: "none",
    logLevel: "warning",
  });
  writeFileSync(
    join(dir, ".vc-config.json"),
    `${JSON.stringify({ runtime: "edge", entrypoint: "index.js" }, null, 2)}\n`,
  );
}

const { appOrigin, engineOrigin } = origins();
const spec: HeaderSpec = JSON.parse(readFileSync(join(root, "headers.json"), "utf8"));

const appHeaders = fillHeaders(spec.app, appOrigin, engineOrigin);
const embedHeaders = fillHeaders(spec.embed, appOrigin, engineOrigin);
const engineHeaders = fillHeaders(spec.engine, appOrigin, engineOrigin);
const workerHeaders = fillHeaders(spec.engineWorker, appOrigin, engineOrigin);

const EMBED_ASSET_PATTERN =
  "(?:embed(?:/|\\.html|\\.js|\\.css|-app\\.js|-widgets\\.js)?|editor\\.js|chunk-[^/]+\\.js|style\\.css|icon\\.svg)";
/** The short link function and its ids. The function sets its own headers. */
const SHORT_LINK_PATTERN = `(?:s|${ID_PATTERN})`;

stage(join(root, "dist/app"), join(root, "dist/vercel/app"), [
  {
    src: "^/(?:sw\\.js|index\\.html)?$",
    headers: { ...appHeaders, "Cache-Control": "no-store" },
    continue: true,
  },
  {
    src: "^/manifest\\.webmanifest$",
    headers: { ...appHeaders, "Content-Type": "application/manifest+json; charset=utf-8" },
    continue: true,
  },
  {
    src: `^/${EMBED_ASSET_PATTERN}$`,
    headers: { ...embedHeaders, "Cache-Control": "no-store" },
    continue: true,
  },
  {
    src: `^/(?!(?:sw\\.js|index\\.html|manifest\\.webmanifest|${EMBED_ASSET_PATTERN}|${SHORT_LINK_PATTERN})$).+$`,
    headers: { ...appHeaders, "Cache-Control": "no-store" },
    continue: true,
  },
  { src: "^/embed/?$", dest: "/embed.html" },
  { src: `^/(${ID_PATTERN})$`, dest: "/s?id=$1" },
]);
await stageEdgeFunction(
  join(root, "dist/vercel/app"),
  "s",
  join(root, "web/src/server/short-link.ts"),
);

stage(join(root, "dist/engine"), join(root, "dist/vercel/engine"), [
  {
    src: "^/worker\\.js$",
    headers: { ...workerHeaders, "Cache-Control": "no-store" },
    continue: true,
  },
  { src: "^/(?!worker\\.js$).*$", headers: engineHeaders, continue: true },
  {
    src: "^/(?:worklet\\.js|frame\\.html|frame\\.js|frame\\.css)$",
    headers: { "Cache-Control": "no-store" },
    continue: true,
  },
]);

console.log(`staged dist/vercel/app (${appOrigin}) and dist/vercel/engine (${engineOrigin})`);
