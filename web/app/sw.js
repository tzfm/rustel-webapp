// Rustel Studio PWA Service Worker (same-origin app shell only; never touches engine frame or external samples).
const CACHE = "rustel-app-v1";
const SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./tools.css",
  "./main.js",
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
      .then((cache) => Promise.allSettled(SHELL.map((url) => cache.add(url))))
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
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (
    url.origin !== self.location.origin ||
    url.search !== "" ||
    url.pathname === "/embed" ||
    url.pathname === "/embed/" ||
    url.pathname.startsWith("/embed.") ||
    url.pathname.startsWith("/embed-")
  ) {
    return;
  }

  // Network-first so deploys update immediately while offline launches serve the cached shell.
  event.respondWith(
    fetch(req)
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
