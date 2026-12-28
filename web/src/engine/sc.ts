// Frame-local sounds. A score worker receives names and numeric IDs only.
// Keep the current render and the previous one while an edit takes over.
import type { ScOutput, ScReply, ScRequest } from "./sc-worker.ts";

let nextId = 0;
interface Bank {
  reply: string;
  sounds: Map<string, ScOutput>;
}
const banks = new Map<string, Bank>();
const pending = new Map<string, Promise<string>>();

function run(worker: Worker, request: ScRequest): Promise<ScReply> {
  return new Promise<ScReply>((resolve) => {
    const timer = setTimeout(() => resolve({ error: "SuperCollider render timed out." }), 10000);
    worker.onmessage = ({ data }: MessageEvent<ScReply>) => {
      clearTimeout(timer);
      resolve(data);
    };
    worker.onerror = () => {
      clearTimeout(timer);
      resolve({ error: "SuperCollider worker could not start." });
    };
    worker.postMessage(request);
  }).finally(() => worker.terminate());
}

async function prepare(
  source: string,
  load: () => Promise<WebAssembly.Module>,
  url: URL,
): Promise<string> {
  const module = await load();
  const result = await run(new Worker(url, { type: "module" }), { module, source });
  if ("error" in result) return JSON.stringify(result);
  const sounds = new Map<string, ScOutput>();
  const synths = result.sounds.map((sound) => {
    const id = ++nextId;
    const name = sound.play ? `scplay${id}` : sound.name;
    sounds.set(`sc:${id}`, sound);
    return { name, play: sound.play, id };
  });
  const reply = JSON.stringify({ synths });
  if (banks.size >= 2) banks.delete(banks.keys().next().value as string);
  banks.set(source, { reply, sounds });
  return reply;
}

export async function renderSc(source: string, load: () => Promise<WebAssembly.Module>, url: URL) {
  const bank = banks.get(source);
  if (bank) {
    banks.delete(source);
    banks.set(source, bank);
    return bank.reply;
  }
  let job = pending.get(source);
  if (!job) {
    if (pending.size >= 2) return JSON.stringify({ error: "SuperCollider is busy. Try again." });
    job = prepare(source, load, url).finally(() => pending.delete(source));
    pending.set(source, job);
  }
  return job;
}

export function synthSound(url: string) {
  for (const bank of banks.values()) {
    const sound = bank.sounds.get(url);
    if (sound) {
      const { pcm, sr } = sound;
      // The worklet and offline renderer take ownership of their buffers.
      return { pcm: pcm.slice(), ch: 2, sr, ds: pcm.length / (sr * 2) };
    }
  }
  throw new Error("Replay the score to render this synth again.");
}
