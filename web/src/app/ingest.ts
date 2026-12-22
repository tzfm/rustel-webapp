// Files that come into the Studio: scores, sets, MIDI files and audio. The audio stays in the
// browser, so the next visit has the same local banks.

import type { FromFrame, ToFrame } from "../protocol.ts";
import {
  cleanBankName,
  loadAllLocalSamples,
  loadSampleSources,
  planLocalAudioUploads,
  saveLocalSample,
} from "./sample-store.ts";
import type { ScoreLanguage, StoredSet } from "./share.ts";
import { importMidiBytes } from "./studio-tools.ts";

export type AskFrameFn = (
  build: (id: number) => ToFrame,
  transfer?: Transferable[],
  timeoutMs?: number,
) => Promise<FromFrame>;

export interface FileIngestHost {
  askFrame: AskFrameFn;
  sanitizeSet(raw: unknown): StoredSet | null;
  onCreateScene(name: string, text: string, lang?: ScoreLanguage): void;
  onLoadSet(set: StoredSet): void;
  onSoundsUpdated(): void;
  onLog(line: string): void;
  onToast(text: string): void;
  onError(text: string): void;
}

export async function ingestFilesIntoStudio(
  files: Iterable<File>,
  host: FileIngestHost,
): Promise<void> {
  const audioFiles: File[] = [];
  for (const file of files) {
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (ext === "strudel" || ext === "mondo" || ext === "tidal" || ext === "js" || ext === "txt") {
      try {
        const text = (await file.text()).replace(/\r\n?/g, "\n");
        const baseName = file.name.replace(/\.[^.]+$/, "") || "imported";
        const lang: ScoreLanguage = ext === "mondo" || ext === "tidal" ? ext : "strudel";
        host.onCreateScene(baseName, text, lang);
        host.onToast(`Imported ${file.name}`);
      } catch (err) {
        host.onError(err instanceof Error ? err.message : String(err));
      }
      continue;
    }
    if (ext === "mid" || ext === "midi") {
      try {
        const bytes = await file.arrayBuffer();
        const score = importMidiBytes(bytes, file.name);
        const baseName = file.name.replace(/\.[^.]+$/, "") || "midi";
        host.onCreateScene(baseName, score);
        host.onLog(`Imported MIDI file "${file.name}" into scene "${baseName}".`);
        host.onToast(`Imported MIDI: ${file.name}`);
      } catch (err) {
        host.onError(err instanceof Error ? err.message : String(err));
      }
      continue;
    }
    if (ext === "json") {
      try {
        const raw = JSON.parse(await file.text()) as unknown;
        const clean = host.sanitizeSet(raw);
        if (clean) {
          for (const s of clean.scenes) {
            s.text = s.text.replace(/\r\n?/g, "\n");
            s.savedText = s.savedText.replace(/\r\n?/g, "\n");
          }
          host.onLoadSet(clean);
        } else {
          host.onError(`Set file "${file.name}" has no valid scenes.`);
        }
      } catch (err) {
        host.onError(err instanceof Error ? err.message : `Invalid JSON in "${file.name}".`);
      }
      continue;
    }
    audioFiles.push(file);
  }

  const planned = planLocalAudioUploads(audioFiles);
  const loadedBanks = new Set<string>();
  for (const item of planned) {
    try {
      const bytes = await item.file.arrayBuffer();
      await uploadAndPersistSample(host.askFrame, item.sound, item.variant, item.file.name, bytes);
      host.onSoundsUpdated();
      loadedBanks.add(item.sound);
      if (planned.length <= 4) {
        host.onLog(
          `Loaded local sample "${item.sound}" from ${item.file.name}. Use s("${item.sound}").`,
        );
      }
    } catch (error) {
      host.onError(error instanceof Error ? error.message : String(error));
    }
  }
  if (loadedBanks.size === 1 && planned.length === 1) {
    const only = [...loadedBanks][0];
    host.onToast(`Sample loaded: s("${only}")`);
  } else if (loadedBanks.size > 0) {
    const msg = `Loaded ${planned.length} audio files into ${loadedBanks.size} ${loadedBanks.size === 1 ? "bank" : "banks"}`;
    host.onLog(msg);
    host.onToast(msg);
  }
}

export async function uploadAndPersistSample(
  askFrame: AskFrameFn,
  sound: string,
  variant: number,
  name: string,
  bytes: ArrayBuffer,
): Promise<string> {
  const copy = bytes.slice(0);
  const timeoutMs = Math.max(20_000, 20_000 + Math.ceil(bytes.byteLength / 1_048_576) * 2_000);
  const reply = await askFrame(
    (id) => ({ type: "uploadSample", id, sound, variant, name, bytes }),
    [bytes],
    timeoutMs,
  );
  if (reply.type !== "done") {
    const detail =
      reply.type === "failed" || reply.type === "fatal"
        ? reply.error
        : "The engine frame sent an unexpected answer.";
    throw new Error(`Sample upload failed: ${detail}`);
  }
  const clean = cleanBankName(sound);
  await persistLocalSample(clean, variant, name, copy);
  return clean;
}

export async function hydrateSamples(
  askFrame: AskFrameFn,
  sendFrame: (build: (id: number) => ToFrame) => void,
  onUpdated: () => void,
): Promise<void> {
  const sources = loadSampleSources();
  if (sources.length > 0) {
    sendFrame((id) => ({ type: "setSampleSources", id, sources }));
  }
  if (localStorage.getItem("rustel.hasLocalSamples") === "1") {
    await restorePersistedSamples(askFrame, onUpdated);
  }
}

export async function persistLocalSample(
  sound: string,
  variant: number,
  name: string,
  bytes: ArrayBuffer,
): Promise<void> {
  await saveLocalSample(sound, variant, name, bytes);
  try {
    localStorage.setItem("rustel.hasLocalSamples", "1");
  } catch {}
}

export async function restorePersistedSamples(
  askFrame: (build: (id: number) => ToFrame, transfer?: Transferable[]) => Promise<FromFrame>,
  onRestored: (names: string[]) => void,
): Promise<void> {
  const rows = await loadAllLocalSamples();
  if (rows.length === 0) return;
  const items = rows.map((r) => ({ sound: r.sound, variant: r.variant, bytes: r.bytes.slice(0) }));
  const transfer = items.map((i) => i.bytes);
  await askFrame((id) => ({ type: "restoreLocalSamples", id, items }), transfer);
  onRestored([...new Set(rows.map((r) => r.sound))]);
}
