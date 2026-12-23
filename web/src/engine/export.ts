// The frame's side of a WAV export. The frame loads this file on the first export.

import type { ExportJob, FromExport, ToExport } from "./export-worker.ts";
import type { SampleManager } from "./samples.ts";
import type { LengthOf } from "./score/names.ts";

const RENDER_MS = 45_000;

/**
 * Renders a score in a Worker of its own, which first asks for the sounds of the score. `bank` and
 * `stretcher` load what the frame has not loaded yet.
 */
export async function renderWav(
  job: ExportJob,
  bank: () => Promise<SampleManager>,
  stretcher: () => Promise<WebAssembly.Module>,
  lengthOf: LengthOf,
): Promise<FromExport> {
  // Each Worker needs an address of its own: WebKit blocks a second one with the same.
  const url = new URL(`export-worker.js?${crypto.randomUUID()}`, import.meta.url);
  const worker = new Worker(url, { type: "module" });
  const answer = async ({ items, ss, ba }: Extract<FromExport, { type: "on" }>): Promise<void> => {
    const sounds = await bank()
      .then((samples) => samples.offline(items, ss, ba))
      // The export names each sound that it does not hold.
      .catch(() => ({ samples: [], fonts: [], stretches: [], variants: [] }));
    const stretchModule = sounds.stretches.length > 0 ? await stretcher() : undefined;
    worker.postMessage({ type: "or", ...sounds, stretchModule } satisfies ToExport, [
      ...sounds.samples.map((sample) => sample.pcm.buffer),
      ...sounds.fonts.flatMap((font) => font.zones.map((zone) => zone.pcm.buffer)),
    ]);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Offline timeout.")), RENDER_MS);
      worker.onerror = ({ message }) => reject(new Error(message || "Offline worker failed."));
      worker.onmessage = ({ data }: MessageEvent<FromExport>) => {
        if (data.type === "on") answer(data).catch(reject);
        else if (data.type === "len") {
          lengthOf(data.sound, data.n, data.ss, data.ba).then(
            (length) => worker.postMessage({ type: "len", length } satisfies ToExport),
            reject,
          );
        } else resolve(data);
      };
      worker.postMessage(job);
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}
