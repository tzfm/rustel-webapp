// The session files of the terminal app: one JSON record on each line, as `docs/sessions.md` of
// the engine describes them. A tape of the page replays there, and a tape from there opens here.
// A reader skips the fields that it does not know: there the orbits, the lanes and `rewind`, here
// the diagnostics.

import { buildByteToUtf16 } from "./highlights.ts";
import { parseSlidersFromText } from "./inline-sliders.ts";
import { isWrappedLanguage, type ScoreLanguage, wrapScoreLanguage } from "./score-language.ts";
import type { PerformanceTape } from "./session-tape.ts";
import { fromBase64, toBase64 } from "./share-codec.ts";

type Item = Record<string, unknown>;

const utf8 = new TextEncoder();

/** What a stop plays. */
const SILENCE = "silence";
/** A closed master fader, in dB. */
const CLOSED_DB = -200;

/** `text` with the numbers of the `moved` sliders. The id of a slider is the place of its number
 * in the evaluated text, `from:to` in bytes. */
function withNumbers(text: string, moved: ReadonlyMap<string, number>): string {
  const places = buildByteToUtf16(text);
  const edits = [...moved].map(([id, value]) => {
    const [from, to] = id.split(":").map((byte) => places?.[Number(byte)] ?? Number(byte));
    return { from, to, value };
  });
  edits.sort((a, b) => b.from - a.from);
  return edits.reduce((t, { from, to, value }) => t.slice(0, from) + value + t.slice(to), text);
}

/** Writes a tape as a session file. A slider move is a save of the score with the new number. */
export function writeSession(tape: PerformanceTape): string {
  const recorded = `${new Date(tape.createdAt).toISOString().slice(0, 19)}Z`;
  const lines: Item[] = [{ version: 2, recorded, keeps: "installed-saves" }];
  /** The first save of each text. A later one refers to it. */
  const saves = new Map<string, number>();
  let count = 0;
  const save = (t: number, text: string, more: Item): void => {
    const ref = saves.get(text);
    if (ref === undefined) saves.set(text, count);
    count += 1;
    const source = ref === undefined ? { source: toBase64(utf8.encode(text)) } : { ref };
    lines.push({ t, kind: "save", status: "installed", ...more, ...source });
  };
  /** The score that plays, when it can have live sliders. */
  let playing: string | null = null;
  const moved = new Map<string, number>();
  for (const cue of tape.cues) {
    const t = cue.tMs / 1000;
    if (cue.kind === "eval") {
      playing = cue.lang === undefined ? cue.text : null;
      moved.clear();
      save(t, cue.text, { language: cue.lang, rewind: cue.rewind });
    } else if (cue.kind === "slider") {
      if (playing === null || !/^\d+:\d+$/.test(cue.sliderId)) continue;
      moved.set(cue.sliderId, cue.value);
      save(t, withNumbers(playing, moved), { via: "slider" });
    } else if (cue.kind === "stop") {
      playing = null;
      save(t, SILENCE, { via: "stop" });
    } else if (cue.kind === "mixer") {
      const { master, orbits, muted, solo } = cue;
      const fader_db = master > 0 ? 20 * Math.log10(master) : CLOSED_DB;
      lines.push({ t, kind: "control", fader_db, orbits, muted, solo });
    } else {
      const { action, lane, value } = cue;
      lines.push({ t, kind: "control", lane: { action, lane, value } });
    }
  }
  lines.push({ t: tape.durationMs / 1000, kind: "control", end: true });
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

function parsed(line: string): Item | null {
  try {
    const item: unknown = JSON.parse(line);
    return typeof item === "object" ? (item as Item | null) : null;
  } catch {
    // An empty line, or the last one of a tape that a crash ended.
    return null;
  }
}

/** A score of a file as the page plays it. */
function score(text: string, language: unknown): { text: string; lang?: ScoreLanguage } {
  if (isWrappedLanguage(language)) return { text, lang: language };
  if (language !== "mini") return { text };
  const quoted = `\`${text.replace(/[`\\$]/g, "\\$&")}\``;
  return { text: `s(${quoted})` };
}

/** `text` after a line that sets the tempo. The score can still set its own. */
function atTempo(cps: number, text: string, lang?: ScoreLanguage): string {
  if (lang === undefined) return `setcps(${cps})\n${text}`;
  if (lang === "tidal") return `setcps ${cps}\n${text}`;
  return `$ setcps ${cps}\n${/^\s*\$/m.test(text) ? "" : "$ "}${text}`;
}

/** The sliders of a Strudel score: their ids, their numbers and the text around the numbers. */
function slidersOf(text: string): { ids: string[]; values: number[]; around: string } {
  const calls = parseSlidersFromText(text);
  const byte = (at: number): number => utf8.encode(text.slice(0, at)).length;
  let end = 0;
  let around = "";
  for (const { from, to } of calls) {
    around += `${text.slice(end, from)}\0`;
    end = to;
  }
  return {
    ids: calls.map(({ from, to }) => `${byte(from)}:${byte(to)}`),
    values: calls.map(({ value }) => value),
    around: around + text.slice(end),
  };
}

/** Reads a session file: the cues, the time of its last record and its start. Null for a file of
 * another kind. */
export function readSession(
  raw: string,
): { cues: Item[]; durationMs: number; createdAt: number } | null {
  const [first, ...lines] = raw.split("\n");
  const header = parsed(first);
  if (header === null || "cues" in header) return null;
  if ((header.version ?? header.strudel_session ?? header.format) === undefined) return null;

  const cues: Item[] = [];
  const texts: string[] = [];
  let durationMs = 0;
  let sounds = false;
  /** The sliders of the score that plays. */
  let sliders: ReturnType<typeof slidersOf> | null = null;
  lines.forEach((line, index) => {
    const item = parsed(line);
    if (item === null) return;
    const tMs = typeof item.t === "number" ? item.t * 1000 : 0;
    durationMs = Math.max(durationMs, tMs);
    if (item.kind === "control") {
      if (typeof item.fader_db === "number") {
        const master = item.fader_db > CLOSED_DB ? 10 ** (item.fader_db / 20) : 0;
        cues.push({ orbits: [], muted: [], solo: -1, ...item, tMs, kind: "mixer", master });
      }
      if (item.lane) cues.push({ ...(item.lane as Item), tMs, kind: "lane" });
      return;
    }
    if (item.kind !== "save") return;
    const earlier = typeof item.ref === "number" ? texts[item.ref] : undefined;
    const source =
      typeof item.source === "string"
        ? new TextDecoder().decode(fromBase64(item.source)).replace(/\r\n?/g, "\n")
        : earlier;
    if (source === undefined) throw new Error(`Line ${index + 2} names a save that is not there.`);
    texts.push(source);
    if (item.status === "rejected") return;
    if (item.via === "stop") {
      sounds = false;
      cues.push({ tMs, kind: "stop" });
      return;
    }
    let { text, lang } = score(source, item.language ?? header.language);
    const now = lang === undefined ? slidersOf(text) : null;
    if (sounds && item.via === "slider" && sliders !== null && sliders.around === now?.around) {
      for (const [i, value] of now.values.entries()) {
        if (value === sliders.values[i]) continue;
        cues.push({ tMs, kind: "slider", sliderId: sliders.ids[i], value });
        sliders.values[i] = value;
      }
      return;
    }
    sliders = now;
    // The tempo that the set began at, when it was not the usual one.
    if (typeof header.baseline_cps === "number" && cues.every(({ kind }) => kind !== "eval")) {
      // A SuperCollider score takes the initial tempo from its Strudel host.
      if (lang === "scd") {
        text = wrapScoreLanguage(text, lang);
        lang = undefined;
      }
      text = atTempo(header.baseline_cps, text, lang);
      sliders = null;
    }
    cues.push({ tMs, kind: "eval", text, lang, rewind: !sounds || item.rewind === true });
    sounds = true;
  });
  return { cues, durationMs, createdAt: Date.parse(String(header.recorded)) };
}
