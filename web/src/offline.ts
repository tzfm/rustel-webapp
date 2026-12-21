// The offline files of one origin. The app page and the engine frame each keep their own.

const noop = (): void => undefined;

/** Time for the first render, the wasm compilation and the first sound. */
const SETTLE_MS = 1500;

/**
 * Stores the files of this origin, and stores a new build as soon as the
 * network gives one. The open page stays as it is: a reload applies the build.
 */
export function keepOffline(): void {
  // An insecure origin has no service worker.
  if (navigator.serviceWorker === undefined) return;
  const start = async (): Promise<void> => {
    // A fixed script URL lets a page which starts offline find its registration.
    const registration = await navigator.serviceWorker.register("./sw.js", {
      updateViaCache: "none",
    });
    const update = () => void registration.update().catch(noop);
    addEventListener("online", update);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) update();
    });
    update();
    // Firefox shows a prompt for this request, so ask only where the answer is known.
    const name = "persistent-storage" as PermissionName;
    const permission = await navigator.permissions.query({ name });
    if (permission.state === "granted") await navigator.storage.persist();
  };
  const settle = () => setTimeout(() => void start().catch(noop), SETTLE_MS);
  if (document.readyState === "complete") settle();
  else addEventListener("load", settle, { once: true });
}
