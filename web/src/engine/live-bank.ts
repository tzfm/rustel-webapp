// Where a sample bank puts its sounds: the renderer, the score Workers and the page. The stretch
// Worker starts with the first stretch.

import type { FromFrame } from "../protocol.ts";
import type { SampleManagerCallbacks, StretchPcm } from "./samples.ts";
import type { StretchReply, ToStretch } from "./stretch-worker.ts";
import type { ToWorker } from "./worker.ts";
import type { FromWorklet, ToWorklet } from "./worklet.ts";

const COMMIT_MS = 15_000;
const STRETCH_MS = 60_000;

const noop = (): void => undefined;

/** The audio graph of a bank, as the frame gives it. */
export interface BankGraph {
  context: AudioContext;
  /** Whether the frame still plays through this graph. */
  live: () => boolean;
  /** The port of the renderer, once it runs. */
  port: () => MessagePort | undefined;
  /** Sends to each score Worker. */
  bc: (message: ToWorker) => void;
  send: (message: FromFrame) => void;
  stretchModule: () => Promise<WebAssembly.Module>;
  spawnStretcher: () => Worker;
}

/** The bank of a running audio graph. */
export function liveBank(graph: BankGraph): SampleManagerCallbacks {
  const { context, live, port, bc, send } = graph;
  // A job that started before the last clear ends without a sound.
  let clears = 0;
  let installs: Promise<unknown> = Promise.resolve();
  let commits = 0;
  let endCommit: ((ok: boolean) => void) | undefined;
  let stretcher: Worker | undefined;
  let stretches = 0;
  let endStretch: ((pcm: StretchPcm | null) => void) | undefined;

  const post = (message: ToWorklet) => port()?.postMessage(message);

  /** Resolves when the renderer holds the whole sample. */
  const commit = (to: MessagePort, id: number): Promise<boolean> =>
    new Promise((resolve) => {
      const sequence = ++commits;
      const heard = ({ data }: MessageEvent<FromWorklet>) => {
        if (data?.type === "sm" && data.sequence === sequence) end(data.ok);
      };
      const end = (ok: boolean) => {
        clearTimeout(timer);
        to.removeEventListener("message", heard);
        endCommit = undefined;
        resolve(ok);
      };
      const timer = setTimeout(() => end(false), COMMIT_MS);
      endCommit = end;
      to.addEventListener("message", heard);
      to.postMessage({ type: "sk", id, sequence } satisfies ToWorklet);
    });

  const closeStretcher = (): void => {
    stretcher?.terminate();
    stretcher = undefined;
    endStretch?.(null);
  };

  const openStretcher = (module: WebAssembly.Module): Worker => {
    const worker = graph.spawnStretcher();
    worker.onmessage = ({ data }: MessageEvent<StretchReply>) => {
      if (data.id === stretches) endStretch?.(data.body);
    };
    worker.onerror = () => {
      if (worker === stretcher) closeStretcher();
    };
    worker.postMessage({ type: "init", module } satisfies ToStretch);
    return worker;
  };

  return {
    decode: (bytes, rate) =>
      (rate ? new OfflineAudioContext(1, 1, rate) : context).decodeAudioData(bytes),
    targetSampleRate: context.sampleRate,
    installToWorklet(id, sr, ch, pcm, chunkSize) {
      const from = clears;
      const job = async (): Promise<boolean> => {
        const to = port();
        if (!to || !live() || from !== clears) return false;
        to.postMessage({ type: "sb", id, sr, ch, n: pcm.length } satisfies ToWorklet);
        const direct =
          pcm.length <= chunkSize && !pcm.byteOffset && pcm.byteLength === pcm.buffer.byteLength;
        for (let o = 0, step = 0; o < pcm.length; o += chunkSize, step += 1) {
          if (step > 0 && (step & 15) === 0) await new Promise((r) => setTimeout(r, 0));
          if (!live() || from !== clears) return false;
          const d = direct ? pcm : pcm.slice(o, o + chunkSize);
          to.postMessage({ type: "sc", id, o, d } satisfies ToWorklet, [d.buffer]);
        }
        return commit(to, id);
      };
      const install = installs.then(job, job);
      installs = install;
      return install;
    },
    evictFromWorklet: (id) => post({ type: "sx", id }),
    async stretchInWorker(job) {
      const from = clears;
      if (!live()) return null;
      const module = await graph.stretchModule();
      if (!live() || from !== clears) return null;
      stretcher ??= openStretcher(module);
      const worker = stretcher;
      return new Promise((resolve) => {
        const end = (pcm: StretchPcm | null): void => {
          clearTimeout(timer);
          endStretch = undefined;
          resolve(pcm);
        };
        const timer = setTimeout(closeStretcher, STRETCH_MS);
        endStretch = end;
        const id = ++stretches;
        try {
          worker.postMessage(
            { ...job, type: "stretch", id } satisfies ToStretch,
            job.pcm ? [job.pcm.buffer] : [],
          );
        } catch {
          end(null);
        }
      });
    },
    clearWorkletSamples() {
      clears += 1;
      endCommit?.(false);
      closeStretcher();
      post({ type: "sa" });
      bc({ type: "cs" });
    },
    close: closeStretcher,
    notifyWorkersVariantsBatch: (e) => bc({ type: "vb", e }),
    notifyWorkersReady: (m) => bc({ type: "sr", m }),
    notifyWorkersFontReady: (m) => bc({ type: "fr", m }),
    notifyWorkersStretchReady: (m) => bc({ type: "xs", m }),
    notifyWorkersStretchState: (sound, variant, ratio, begin, end, state) =>
      bc({ type: "xs2", sound, variant, ratio, begin, end, state }),
    notifyWorkersState: (sound, variant, state) => bc({ type: "ss", sound, variant, state }),
    onStatus: (sound, variant, state, detail, stretch) =>
      send({ type: "sampleStatus", sound, variant, state, detail, stretch }),
    onWaveform: (sound, variant, peaks, durationSecs) =>
      send({ type: "sampleWaveform", sound, variant, peaks, durationSecs }),
  };
}

/** The bank while no audio graph runs. It decodes, and it tells only the names of its sounds. */
export const quietBank = (
  decode: SampleManagerCallbacks["decode"],
  notifyWorkersVariantsBatch: SampleManagerCallbacks["notifyWorkersVariantsBatch"],
): SampleManagerCallbacks => ({
  decode,
  notifyWorkersVariantsBatch,
  installToWorklet: () => true,
  evictFromWorklet: noop,
  clearWorkletSamples: noop,
  notifyWorkersReady: noop,
  notifyWorkersFontReady: noop,
  notifyWorkersState: noop,
  onStatus: noop,
});
