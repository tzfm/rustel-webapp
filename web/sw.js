// Keeps the files of one site for offline use. The build writes one copy for
// the app and one for the engine frame.
//
// Each build has its own cache, and each file URL names its build in `v`. An
// open page thus gets the files of its own build after a deploy, and a reload
// takes the newest build.
const BUILD = "__BUILD_ID__";
const PREFIX = "__CACHE_PREFIX__";
const PAGE = "__PAGE__";
const FILES = __FILES__;
const optional = (file) => file === "sc.wasm" || file === "sc-worker.js";
/** Builds to keep, for the tabs which stay open over some deploys. */
const KEEP_BUILDS = 4;
/** A dead link can hold a request for minutes. The cached page answers after this time. */
const PAGE_WAIT_MS = 3000;

const cached = (file, build) =>
  caches.match(`./${file}`, { cacheName: PREFIX + build, ignoreVary: true });

/** The builds in the caches, oldest first. */
async function builds() {
  const names = await caches.keys();
  return names.filter((name) => name.startsWith(PREFIX)).map((name) => name.slice(PREFIX.length));
}

async function get(file, url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${file}: ${res.status}`);
  return res;
}

async function install() {
  await caches.delete(PREFIX + BUILD);
  const cache = await caches.open(PREFIX + BUILD);
  await Promise.all(
    FILES.filter((file) => !optional(file)).map(async (file) =>
      cache.put(`./${file}`, await get(file, `./${file}?v=${BUILD}`)),
    ),
  );
  // The page goes in last, so a build with a page is complete. A page of
  // another build shows that a deploy ran during the download.
  const page = await get(PAGE, `./${PAGE}`);
  if (!(await page.clone().text()).includes(`v=${BUILD}`)) throw new Error("another build is live");
  await cache.put(`./${PAGE}`, page);
  await self.skipWaiting();
}

async function activate() {
  const old = (await builds()).slice(0, -KEEP_BUILDS);
  await Promise.all(old.map((build) => caches.delete(PREFIX + build)));
  await self.clients.claim();
}

/** `file` from the newest complete build. */
async function newest(file) {
  for (const build of (await builds()).reverse()) {
    if (await cached(PAGE, build)) return cached(file, build);
  }
}

async function answer(request, file, build) {
  const own = build && (await cached(file, build));
  if (own) return own;
  const live = fetch(request, { cache: "no-store" });
  const late =
    file === PAGE &&
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), PAGE_WAIT_MS));
  try {
    const response = await (late ? Promise.race([live, late]) : live);
    if (optional(file) && build === BUILD && response.ok) {
      const copy = response.clone();
      await caches
        .open(PREFIX + build)
        .then((cache) => cache.put(`./${file}`, copy))
        .catch(() => {});
    }
    return response;
  } catch {
    if (optional(file)) return live;
    return (await newest(file)) ?? live;
  }
}

self.addEventListener("install", (event) => event.waitUntil(install()));
self.addEventListener("activate", (event) => event.waitUntil(activate()));
self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  const file = url.pathname.slice(1) || PAGE;
  if (file !== PAGE && !FILES.includes(file)) return;
  event.respondWith(answer(request, file, url.searchParams.get("v")));
});
