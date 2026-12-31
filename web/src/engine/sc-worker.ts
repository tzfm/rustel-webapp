// Compile and render off the audio thread. This worker takes no URLs or JavaScript.
interface ScModule extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  sc_text(): number;
  sc_compile(len: number, rate: number): number;
  sc_result(): number;
  sc_render(index: number, midi: number, frames: number, gate: number): number;
}

export interface ScRequest {
  module: WebAssembly.Module;
  source: string;
}
interface Program {
  name: string;
  play: boolean;
}
export type ScOutput = Program & { pcm: Float32Array<ArrayBuffer>; sr: number };
export type ScReply = { error: string } | { sounds: ScOutput[] };
const RATE = 48000;

function render({ module, source }: ScRequest): ScReply {
  const wasm = new WebAssembly.Instance(module).exports as ScModule;
  const bytes = new TextEncoder().encode(source);
  if (bytes.length > 65536) return { error: "SuperCollider source exceeds 64 KiB." };
  new Uint8Array(wasm.memory.buffer, wasm.sc_text(), bytes.length).set(bytes);
  const size = wasm.sc_compile(bytes.length, RATE);
  const text = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, wasm.sc_result(), size));
  const info = JSON.parse(text) as { error: string } | { programs: Program[] };
  if ("error" in info) return info;
  const sounds: ScOutput[] = [];
  for (const [index, program] of info.programs.entries()) {
    // One C4 sample per instrument. A playing function gets four cycles at the default tempo.
    const frames = (program.play ? 8 : 3) * RATE;
    const address = wasm.sc_render(index, 60, frames, program.play ? frames : 2 * RATE);
    if (!address) return { error: "SuperCollider could not render this synth." };
    // The next call reuses the output buffer.
    const pcm = new Float32Array(wasm.memory.buffer, address, frames * 2).slice();
    if (!pcm.every(Number.isFinite))
      return { error: "SuperCollider produced a non-finite sample." };
    sounds.push({ ...program, pcm, sr: RATE });
  }
  return { sounds };
}
const post = globalThis.postMessage.bind(globalThis) as (
  reply: ScReply,
  buffers: Transferable[],
) => void;
globalThis.onmessage = ({ data }: MessageEvent<ScRequest>) => {
  try {
    const result = render(data);
    post(result, "sounds" in result ? result.sounds.map((s) => s.pcm.buffer) : []);
  } catch {
    post({ error: "SuperCollider stopped while rendering. Try a smaller synth." }, []);
  }
};
