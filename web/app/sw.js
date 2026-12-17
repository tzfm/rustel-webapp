// Rustel Studio PWA Service Worker (same-origin app shell only; never touches engine frame or external samples).
const BUILD = "__BUILD_ID__";
const CACHE = `rustel-app-${BUILD}`;
const VER_Q = `?v=${BUILD}`;
const SHELL = [
  "./",
  "./index.html",
  `./style.css${VER_Q}`,
  "./tools.css",
  `./main.js${VER_Q}`,
  /* __APP_CHUNKS__ */
  "./editor.js",
  "./workstation.js",
  "./studio-tools.js",
  "./vim.js",
  "./manifest.webmanifest",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
  "./reference.json",
  "./theory.json",
  "./examples.json",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        Promise.allSettled(
          SHELL.map(async (url) => {
            const res = await fetch(new Request(url, { cache: "reload" }));
            if (res.ok) await cache.put(url, res);
          }),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("rustel-app-") && k !== CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim())
      .then(() =>
        self.clients.matchAll({ type: "window" }).then((clients) => {
          for (const c of clients) c.postMessage({ type: "sw-updated", build: BUILD });
        }),
      ),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (
    url.origin !== self.location.origin ||
    (url.search !== "" && url.search !== VER_Q) ||
    url.pathname === "/sw.js" ||
    url.pathname === "/embed" ||
    url.pathname === "/embed/" ||
    url.pathname.startsWith("/embed.") ||
    url.pathname.startsWith("/embed-")
  ) {
    return;
  }

  // Always bypass browser HTTP disk cache when online so deploys invalidate immediately on iOS Safari & PWAs.
  event.respondWith(
    fetch(req, { cache: "reload" })
      .then((res) => {
        if (res.ok && res.type === "basic") {
          const copy = res.clone();
          void caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(req);
        if (hit) return hit;
        if (req.mode === "navigate") {
          const shell = (await caches.match("./index.html")) || (await caches.match("./"));
          if (shell) return shell;
        }
        return new Response("Offline", { status: 503, statusText: "Offline" });
      }),
  );
});
