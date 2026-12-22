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
  onLog(line: string, warn?: boolean): void;
  onToast(text: string): void;
}

/** The language of a score by the extension of its file. */
const SCORE_LANGS = new Map<string, ScoreLanguage>([
  ["strudel", "strudel"],
  ["js", "strudel"],
  ["txt", "strudel"],
  ["mondo", "mondo"],
  ["tidal", "tidal"],
]);

/** The reason in an answer which is not the one asked for. */
function replyError(reply: FromFrame): Error {
  return new Error(
    reply.type === "failed" || reply.type === "fatal"
      ? reply.error
      : "The engine frame sent an unexpected answer.",
  );
}

type Reporter = Pick<FileIngestHost, "onLog" | "onToast">;

function report(host: Reporter, line: string, warn = false): void {
  host.onLog(line, warn);
  host.onToast(line);
}

/** Says what did not work, and why. The open score has no part in it, so it gets no error mark. */
function reportFailure(host: Reporter, what: string, error: unknown): void {
  report(host, `${what}: ${error instanceof Error ? error.message : String(error)}`, true);
}

/** Imports scores and MIDI files as scenes, a set as the set, and audio as samples. */
export async function ingestFilesIntoStudio(
  files: Iterable<File>,
  host: FileIngestHost,
): Promise<void> {
  const audioFiles: File[] = [];
  for (const file of files) {
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    const name = file.name.replace(/\.[^.]+$/, "") || "imported";
    const lang = SCORE_LANGS.get(ext);
    try {
      if (lang !== undefined) {
        const text = (await file.text()).replace(/\r\n?/g, "\n");
        host.onCreateScene(name, text, lang);
        host.onToast(`Imported ${file.name}`);
      } else if (ext === "mid" || ext === "midi") {
        host.onCreateScene(name, importMidiBytes(await file.arrayBuffer(), file.name));
        report(host, `Imported ${file.name}`);
      } else if (ext === "json") {
        const set = host.sanitizeSet(JSON.parse(await file.text()));
        if (!set) throw new Error("the file is not a set with scenes");
        for (const scene of set.scenes) {
          scene.text = scene.text.replace(/\r\n?/g, "\n");
          scene.savedText = scene.savedText.replace(/\r\n?/g, "\n");
        }
        host.onLoadSet(set);
      } else {
        audioFiles.push(file);
      }
    } catch (error) {
      reportFailure(host, `Could not import ${file.name}`, error);
    }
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
      reportFailure(host, `Could not import ${item.file.name}`, error);
    }
  }
  if (loadedBanks.size === 1 && planned.length === 1) {
    const only = [...loadedBanks][0];
    host.onToast(`Sample loaded: s("${only}")`);
  } else if (loadedBanks.size > 0) {
    const banks = `${loadedBanks.size} ${loadedBanks.size === 1 ? "bank" : "banks"}`;
    report(host, `Loaded ${planned.length} audio files into ${banks}`);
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
  if (reply.type !== "done") throw replyError(reply);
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
