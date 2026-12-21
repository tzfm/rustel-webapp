// Apart from `offline.ts`, so the scripts of the app share no extra first-load chunk.

/** Deletes the offline files of this origin. The next load gets each file from the network. */
export async function dropOffline(): Promise<void> {
  if (navigator.serviceWorker === undefined) return;
  const registrations = await navigator.serviceWorker.getRegistrations();
  await Promise.all(registrations.map((registration) => registration.unregister()));
  await Promise.all((await caches.keys()).map((name) => caches.delete(name)));
}
