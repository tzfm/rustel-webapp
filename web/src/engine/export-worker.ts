// The Worker that writes a score to a WAV file: a sandbox with an engine and a
// renderer of its own, faster than real time. It ends with the export.

import { BUNDLED_STRETCH_VARIANT, type ExportLength, type FromFrame } from "../protocol.ts";
import {
  bitsFloat,
  CONTROL_WORDS,
  errText,
  MAX_ORBITS,
  MX_LIMIT_CEILING,
  MX_LIMIT_FLAGS,
  MX_MASTER,
  MX_ORBITS,
  wordsValue,
} from "./bridge.ts";
import {
  type EngineNews,
  engCtrlView,
  engine,
  ensureEngineViews,
  ensureTranspiler,
  fail,
  type LengthAnswer,
  type LengthQuestion,
  makePlayer,
  openEngine,
  post,
  recBytes,
  recPtr,
  refusal,
  scoreHost,
  secured,
  takeSampleReqs,
  tell,
  tellLength,
  turnTraces,
  writeScratchStr,
} from "./engine-host.ts";
import { createEvaluator } from "./evaluate.ts";
import type { OfflineFontPcm, OfflineSamplePcm, OfflineStretch, SampleRequest } from "./samples.ts";
import type { SampleSpec } from "./score/names.ts";
import { createStage, INBOX_RECORDS } from "./stage.ts";
import { createStretchRenderer } from "./stretch.ts";

const MAX_EXPORT_SECS = 120;

export interface ExportJob {
  type: "ow";
  id: number;
  e: WebAssembly.Module;
  d: WebAssembly.Module;
  t: WebAssembly.Module;
  text: string;
  prebakes: string[];
  length: ExportLength;
  sr: number;
  sj?: string | null;
  mx?: Int32Array;
  rp?: EngineNews[];
}

/** The sounds that the renderer asked for. */
export interface ExportSounds {
  type: "or";
  samples: OfflineSamplePcm[];
  fonts: OfflineFontPcm[];
  stretches: OfflineStretch[];
  stretchModule?: WebAssembly.Module;
  variants: [string, number][];
}

export type ToExport = ExportJob | ExportSounds | LengthAnswer;

export type FromExport =
  | { type: "on"; ss: SampleSpec[]; ba?: unknown[]; items: SampleRequest[] }
  | LengthQuestion
  | { type: "wavReady"; id: number; bytes: ArrayBuffer; refused: string[] }
  | Extract<FromFrame, { type: "failed" | "fatal" }>;

interface OfflineDspExports {
  memory: WebAssembly.Memory;
  dsp_init(sampleRate: number, voiceCapacity: number): number;
  dsp_render(frame: number, records: number): number;
  dsp_service_reverb(): number;
  dsp_set_limiter(flags: number, ceilingDb: number): void;
  dsp_sample_begin(id: number, sampleRate: number, channels: number, totalSamples: number): number;
  dsp_sample_commit(id: number): number;
  dsp_sample_pcm(id: number): number;
  dsp_sample_frames(id: number): number;
  dsp_sample_channels(id: number): number;
  dsp_sample_rate(id: number): number;
}

const send = post as (message: FromExport, transfer?: Transferable[]) => void;
const Wasm = WebAssembly;

let waiter: ((reply: ExportSounds) => void) | undefined;

async function render(message: ExportJob): Promise<void> {
  await secured;
  const reason = refusal();
  if (reason !== null) {
    fail(message.id, reason);
    return;
  }
  const sr = Math.min(96000, Math.max(8000, message.sr | 0 || 48000));
  const { length } = message;
  await openEngine(message, sr);
  // No page follows the notes of a file.
  engine.engine_set_traces(0);
  if (message.sj) engine.engine_install_scales(writeScratchStr(message.sj));
  const evalFn = createEvaluator({
    transpiler: ensureTranspiler,
    host: scoreHost,
    player: makePlayer(engine),
    frame: () => 0,
  });
  const outcome = await evalFn(message.text, message.prebakes);
  if (!outcome.ok) {
    fail(message.id, outcome.error, outcome.position, outcome.prebake);
    return;
  }
  message.rp?.forEach(tell);

  const dsp = new Wasm.Instance(message.d, {}).exports as unknown as OfflineDspExports;
  const dspAddr = dsp.dsp_init(sr, 128);
  if (dspAddr === 0) throw new Error("dsp init failed");
  const df = new Uint32Array(dsp.memory.buffer, dspAddr, 16);
  const [, dspInbox, dspControl, dspOutput, , , dspOrbitGains, dspMasterGain, , dspReverbNeed] = df;
  const recordFrame = df[15] >>> 2;

  let nextSlot = 1;
  const installPcm = (sampleRate: number, channels: number, pcm: Float32Array): number => {
    const id = nextSlot++;
    if (id > 2047) return 0;
    const ptr = dsp.dsp_sample_begin(id, sampleRate, channels, pcm.length);
    if (ptr === 0) return 0;
    new Float32Array(dsp.memory.buffer, ptr, pcm.length).set(pcm);
    return dsp.dsp_sample_commit(id) >= 0 ? id : 0;
  };
  const installed = new Map<string, number>();
  const stretchedBodies = new Set<string>();
  const fontsDone = new Set<string>();
  let renderStretch: ReturnType<typeof createStretchRenderer> | undefined;
  const fetchAndApply = async (ss: SampleSpec[], items: SampleRequest[], ba?: unknown[]) => {
    const reply = await new Promise<ExportSounds>((resolve) => {
      waiter = resolve;
      send({ type: "on", ss, ba, items });
    });
    if (reply.variants.length > 0) {
      tell({ type: "vb", e: reply.variants });
    }
    let installedNow = 0;
    for (const s of reply.samples) {
      const key = `${s.sound}:${s.variant}`;
      if (installed.has(key)) continue;
      const id = installPcm(s.sr, s.ch, s.pcm);
      if (id > 0) {
        installed.set(key, id);
        installedNow += 1;
        tell({ type: "sr", m: { ...s, id, bytes: 0, previewBegin: 0 } });
      }
    }
    for (const f of reply.fonts) {
      const key = `${f.sound}:${f.variant}`;
      if (fontsDone.has(key)) continue;
      const zones = f.zones
        .map((z) => ({ ...z, id: installPcm(z.sr, z.ch, z.pcm) }))
        .filter((z) => z.id > 0);
      if (zones.length > 0) {
        fontsDone.add(key);
        installedNow += 1;
        tell({ type: "fr", m: { ...f, zones } });
      }
    }
    if (reply.stretchModule) renderStretch ??= createStretchRenderer(reply.stretchModule);
    for (const st of reply.stretches) {
      const key = `${st.sound}:${st.variant}#${st.ratio}:${st.begin}:${st.end}`;
      if (stretchedBodies.has(key)) continue;
      // The bundled `bd` lives in slot 0 of every renderer.
      const sourceId =
        st.variant === BUNDLED_STRETCH_VARIANT ? 0 : installed.get(`${st.sound}:${st.variant}`);
      if (sourceId === undefined || !renderStretch) continue;
      const ch = dsp.dsp_sample_channels(sourceId);
      const frames = dsp.dsp_sample_frames(sourceId);
      const ptr = dsp.dsp_sample_pcm(sourceId);
      if (!ptr || !frames || !ch) continue;
      const pcm = new Float32Array(dsp.memory.buffer, ptr, frames * ch);
      const body = renderStretch({ ...st, pcm, ch, sr: dsp.dsp_sample_rate(sourceId) }, sr);
      if (!body) continue;
      const id = installPcm(body.sr, body.ch, body.pcm);
      if (!id) continue;
      const ds = body.pcm.length / body.ch / body.sr;
      stretchedBodies.add(key);
      installedNow += 1;
      tell({
        type: "xs",
        m: { ...st, id, ds, sr: body.sr, ch: body.ch, bytes: body.pcm.byteLength },
      });
    }
    return installedNow;
  };

  if (outcome.sampleSpecs.length > 0 || outcome.bankAliases?.length) {
    await fetchAndApply(outcome.sampleSpecs, [], outcome.bankAliases);
  }
  // Cycle 0 comes after a lead, in which the reverb gets ready. The file starts at cycle 0.
  let first = 0;
  let frames = 0;
  const maxFrames = MAX_EXPORT_SECS * sr;
  const measure = () => {
    frames =
      "cycles" in length
        ? engine.engine_cycle_frame(length.cycles) - first
        : Math.round(length.seconds * sr);
  };
  for (let pass = 0; pass < 8; pass += 1) {
    const needed: SampleRequest[] = [];
    first = engine.engine_play(0);
    measure();
    for (let f = 0; f < first + Math.min(frames, maxFrames); f += 512) {
      for (let g = 0; engine.engine_turn(f, 64) === 64 && g < 7; g += 1) {}
      const reqs = takeSampleReqs();
      if (reqs) needed.push(...reqs);
      // A score can set its tempo as it plays, which moves the end.
      measure();
    }
    engine.engine_stop();
    if (frames > maxFrames) {
      const secs = Math.ceil(frames / sr);
      fail(message.id, `An export holds up to ${MAX_EXPORT_SECS} s, and this one takes ${secs} s.`);
      return;
    }
    if (!needed.length) break;
    // A source arrives in one pass and its stretch is asked for in the next,
    // so keep turning while a pass installs anything new.
    if ((await fetchAndApply([], needed)) === 0) break;
  }

  if (message.mx !== undefined) {
    const mx = message.mx;
    new Int32Array(dsp.memory.buffer, dspMasterGain, 1)[0] = mx[MX_MASTER];
    new Int32Array(dsp.memory.buffer, dspOrbitGains, MAX_ORBITS).set(
      mx.subarray(MX_ORBITS, MX_ORBITS + MAX_ORBITS),
    );
    dsp.dsp_set_limiter(mx[MX_LIMIT_FLAGS] >>> 0, bitsFloat(mx[MX_LIMIT_CEILING]));
  }
  engine.engine_play(0);
  const lead = first * 2;
  const totalSamples = frames * 2;
  const refused: string[] = [];
  const dataBytes = totalSamples * 2;
  const wav = new ArrayBuffer(44 + dataBytes);
  new Uint32Array(wav, 0, 11).set([
    0x46464952,
    36 + dataBytes,
    0x45564157,
    0x20746d66,
    16,
    0x20001,
    sr,
    sr * 4,
    0x100004,
    0x61746164,
    dataBytes,
  ]);
  const pcm16 = new Int16Array(wav, 44, totalSamples);

  // Hoist TypedArray views out of the inner quantum loop (rebuild only if wasm grows).
  let dspBuf: ArrayBuffer | null = null;
  let ctrlDst!: Uint32Array;
  let dspU32!: Uint32Array;
  let revNeed!: Uint32Array;
  let mixView!: Float32Array;

  const syncDsp = () => {
    if (dsp.memory.buffer !== dspBuf) {
      dspBuf = dsp.memory.buffer;
      ctrlDst = new Uint32Array(dspBuf, dspControl, CONTROL_WORDS + 1);
      dspU32 = new Uint32Array(dspBuf);
      revNeed = new Uint32Array(dspBuf, dspReverbNeed, 1);
      mixView = new Float32Array(dspBuf, dspOutput, 256);
    }
  };
  ensureEngineViews();
  syncDsp();

  engine.engine_set_end(first + frames);
  const recordWords = recBytes >>> 2;
  const stage = createStage(recordWords, sr);
  let more = false;
  for (let q = 0; q * 256 < lead + totalSamples; q += 1) {
    const frame = q * 128;
    if (((q & 3) === 0 || more) && stage.room() >= INBOX_RECORDS) {
      const count = engine.engine_turn(frame, INBOX_RECORDS);
      more = count === INBOX_RECORDS;
      for (const { log } of turnTraces() ?? []) refused.push(log as string);
      ensureEngineViews();
      ctrlDst.set(engCtrlView, 0);
      ctrlDst[CONTROL_WORDS] = 0;
      const sent = new Uint32Array(engine.memory.buffer, recPtr, count * recordWords);
      for (let at = 0; at < sent.length; at += recordWords) {
        stage.add(sent, at, 0, wordsValue(sent, at + recordFrame));
      }
    }
    dsp.dsp_render(frame, stage.take(frame, dspU32, dspInbox >>> 2, 0));
    while (revNeed[0] !== 0) {
      dsp.dsp_service_reverb();
      syncDsp();
    }
    const base = q * 256 - lead;
    const end = Math.min(256, totalSamples - base);
    for (let i = Math.max(0, -base); i < end; i += 1) {
      const s = mixView[i];
      pcm16[base + i] = (s < -1 ? -1 : s > 1 ? 1 : s) * 32767;
    }
  }

  send({ type: "wavReady", id: message.id, bytes: wav, refused }, [wav]);
}

addEventListener("message", ({ data }: MessageEvent<ToExport>) => {
  if (data.type === "or") waiter?.(data);
  else if (data.type === "len") tellLength(data);
  else render(data).catch((error) => send({ type: "fatal", error: errText(error) }));
});
