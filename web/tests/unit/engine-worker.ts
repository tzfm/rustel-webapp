// A Worker of the engine in a Node thread: `workerData` names its file. It runs
// no score unless its policy refuses an import, so the thread refuses the import
// which it tries.

import { registerHooks } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("data:")) throw new Error("the policy refuses this import");
    return next(specifier, context);
  },
});
const port = parentPort;
Object.assign(globalThis, {
  addEventListener: (_type: string, listener: (event: { data: unknown }) => void) =>
    port?.on("message", (data) => listener({ data })),
  postMessage: (message: unknown, transfer?: ArrayBuffer[]) => port?.postMessage(message, transfer),
});
await import(`../../src/engine/${workerData}`);
