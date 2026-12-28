// Stages Vercel Build Output API v3 directories (`dist/vercel/app` and
// `dist/vercel/engine`) from `dist/app`, `dist/engine`, and `headers.json`.
//
//     APP_ORIGIN=https://app.rustel.cc ENGINE_ORIGIN=https://engine.rustel.cc node scripts/vercel-output.ts

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { origins, root } from "./build.ts";

type HeaderMap = Record<string, string>;

interface HeaderSpec {
  app: HeaderMap;
  embed: HeaderMap;
  engine: HeaderMap;
  engineWorker: HeaderMap;
  stretchWorker: HeaderMap;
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

const { appOrigin, engineOrigin } = origins();
const spec: HeaderSpec = JSON.parse(readFileSync(join(root, "headers.json"), "utf8"));

const appHeaders = fillHeaders(spec.app, appOrigin, engineOrigin);
const embedHeaders = fillHeaders(spec.embed, appOrigin, engineOrigin);
const engineHeaders = fillHeaders(spec.engine, appOrigin, engineOrigin);
const workerHeaders = fillHeaders(spec.engineWorker, appOrigin, engineOrigin);
const stretchWorkerHeaders = fillHeaders(spec.stretchWorker, appOrigin, engineOrigin);

const EMBED_ASSET_PATTERN =
  "(?:embed(?:/|\\.html|\\.js|\\.css|-app\\.js|-widgets\\.js)?|editor\\.js|chunk-[^/]+\\.js|style\\.css|icon\\.svg)";

stage(join(root, "dist/app"), join(root, "dist/vercel/app"), [
  {
    src: "^/(?:sw\\.js|index\\.html)?$",
    headers: { ...appHeaders, "Cache-Control": "no-store" },
    continue: true,
  },
  {
    src: "^/manifest\\.webmanifest$",
    headers: {
      ...appHeaders,
      "Content-Type": "application/manifest+json; charset=utf-8",
      "Cache-Control": "no-store",
    },
    continue: true,
  },
  {
    src: `^/${EMBED_ASSET_PATTERN}$`,
    headers: { ...embedHeaders, "Cache-Control": "no-store" },
    continue: true,
  },
  {
    src: `^/(?!(?:sw\\.js|index\\.html|manifest\\.webmanifest|${EMBED_ASSET_PATTERN})$).+$`,
    headers: { ...appHeaders, "Cache-Control": "no-store" },
    continue: true,
  },
  { src: "^/embed/?$", dest: "/embed.html" },
]);

stage(join(root, "dist/engine"), join(root, "dist/vercel/engine"), [
  {
    src: "^/(?:export-)?worker\\.js$",
    headers: { ...workerHeaders, "Cache-Control": "no-store" },
    continue: true,
  },
  {
    src: "^/(?:stretch|sc)-worker\\.js$",
    headers: { ...stretchWorkerHeaders, "Cache-Control": "no-store" },
    continue: true,
  },
  { src: "^/(?!(?:export-|stretch-|sc-)?worker\\.js$).*$", headers: engineHeaders, continue: true },
  {
    src: "^/(?:sw\\.js|worklet\\.js|samples\\.js|frame\\.html|frame\\.js|frame\\.css|sample-banks\\.json|gm-fonts\\.json|scales\\.json\\.gz|[^/]+\\.wasm)$",
    headers: { "Cache-Control": "no-store" },
    continue: true,
  },
]);

console.log(`staged dist/vercel/app (${appOrigin}) and dist/vercel/engine (${engineOrigin})`);
