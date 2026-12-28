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
import type { SetFile } from "./workstation.ts";

export type AskFrameFn = (
  build: (id: number) => ToFrame,
  transfer?: Transferable[],
  timeoutMs?: number,
) => Promise<FromFrame>;

/** What the import of audio needs from the Studio. */
export interface SampleIngestHost {
  askFrame: AskFrameFn;
  onSoundsUpdated(): void;
  onLog(line: string, warn?: boolean): void;
  onToast(text: string): void;
}

export interface FileIngestHost extends SampleIngestHost {
  sanitizeSet(raw: unknown): StoredSet | null;
  /** With `rewind`, each play of the scene starts at its first cycle. */
  onCreateScene(name: string, text: string, lang?: ScoreLanguage, rewind?: boolean): void;
  /** `file` holds the scores without a tab and the setup too. */
  onLoadSet(set: StoredSet, file: SetFile): void;
}

/** The language of a score by the extension of its file. */
const SCORE_LANGS = new Map<string, ScoreLanguage>([
  ["strudel", "strudel"],
  ["js", "strudel"],
  ["txt", "strudel"],
  ["mondo", "mondo"],
  ["tidal", "tidal"],
  ["scd", "scd"],
]);

/** The most file names in one message. */
const MAX_NAMES = 6;

const count = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The reason in an answer which is not the one asked for. */
function replyError(reply: FromFrame): Error {
  return new Error(
    reply.type === "failed" || reply.type === "fatal"
      ? reply.error
      : "The engine frame sent an unexpected answer.",
  );
}

type Reporter = Pick<SampleIngestHost, "onLog" | "onToast">;

function report(host: Reporter, line: string, warn = false): void {
  host.onLog(line, warn);
  host.onToast(line);
}

/** Says what did not work, and why. The open score has no part in it, so it gets no error mark. */
export function reportFailure(host: Reporter, what: string, error: unknown): string {
  const line = `${what}: ${error instanceof Error ? error.message : String(error)}`;
  report(host, line, true);
  return line;
}

/** Imports scores and MIDI files as scenes, a set as the set, and audio as samples. */
export async function ingestFilesIntoStudio(
  files: Iterable<File>,
  host: FileIngestHost,
): Promise<void> {
  const rest: File[] = [];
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
        await importMidi(file, name, host);
      } else if (ext === "json") {
        const raw = JSON.parse(await file.text());
        const set = host.sanitizeSet(raw);
        if (!set) throw new Error("the file is not a set with scenes");
        for (const scene of set.scenes) {
          scene.text = scene.text.replace(/\r\n?/g, "\n");
          scene.savedText = scene.savedText.replace(/\r\n?/g, "\n");
        }
        host.onLoadSet(set, raw);
      } else {
        rest.push(file);
      }
    } catch (error) {
      reportFailure(host, `Could not import ${file.name}`, error);
    }
  }
  if (rest.length > 0) await ingestSamples(rest, host);
}

async function importMidi(file: File, name: string, host: FileIngestHost): Promise<void> {
  const bytes = await file.arrayBuffer();
  const reply = await host.askFrame((id) => ({ type: "importMidi", id, bytes }), [bytes]);
  if (reply.type !== "midiScore") throw replyError(reply);
  // A song of more than one bar starts at its first bar on each play.
  host.onCreateScene(name, reply.source, "strudel", reply.bars > 1);
  report(host, `Imported ${file.name}: ${count(reply.bars, "bar")}, ${count(reply.notes, "note")}`);
  for (const warning of reply.warnings) host.onLog(`${file.name}: ${warning}`, true);
}

/** Loads the audio in `files` as sample banks. A sample folder also holds texts, images and maps.
 * They open no scene, and the log names them. */
export async function ingestSamples(files: Iterable<File>, host: SampleIngestHost): Promise<void> {
  const { plan, other } = planLocalAudioUploads(files);
  const banks = new Set<string>();
  let loaded = 0;
  for (const { sound, variant, file } of plan) {
    try {
      const bytes = await file.arrayBuffer();
      await uploadAndPersistSample(host.askFrame, sound, variant, file.name, bytes);
      host.onSoundsUpdated();
      banks.add(sound);
      loaded += 1;
      if (plan.length <= 4) {
        host.onLog(`Loaded local sample "${sound}" from ${file.name}. Use s("${sound}").`);
      }
    } catch (error) {
      reportFailure(host, `Could not import ${file.name}`, error);
    }
  }
  if (other.length > 0) {
    const names = other.slice(0, MAX_NAMES).map((file) => file.webkitRelativePath || file.name);
    if (other.length > MAX_NAMES) names.push(`${other.length - MAX_NAMES} more`);
    const line = `Skipped, not audio: ${names.join(", ")}`;
    if (plan.length === 0) report(host, line, true);
    else host.onLog(line);
  }
  if (loaded === 1 && plan.length === 1) {
    host.onToast(`Sample loaded: s("${plan[0].sound}")`);
  } else if (loaded > 0) {
    report(host, `Loaded ${count(loaded, "audio file")} into ${count(banks.size, "bank")}`);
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
