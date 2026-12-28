// The scores of the set. An open score has a tab. A closed one keeps its text here until the
// player deletes it, the way its file stays in the folder of a set in the terminal Studio.

import { isSceneName, sceneTitle, scoreFields } from "./metadata.ts";
import { isWrappedLanguage, type ScoreLanguage } from "./score-language.ts";
import type { SceneItem } from "./share.ts";

const STORAGE_KEY = "rustel.closed.v1";

/** A score without a tab. The name, the language and the text tell it from the others. */
export interface ClosedScore {
  name: string;
  text: string;
  lang?: ScoreLanguage;
  /** When it was last saved, in milliseconds. */
  savedAt?: number;
}

/** A score as the Set panel lists it. */
export interface SetScore extends ClosedScore {
  /** Its scene, while it is open. */
  sceneId?: number;
  /** The number of its tab, from 1, or 0 for a closed score. */
  strip: number;
  /** It has the focus. */
  current: boolean;
  unsaved: boolean;
  /** The `@key value` fields of its text. */
  fields: [key: string, value: string][];
}

export const sameScore = (a: ClosedScore, b: ClosedScore): boolean =>
  a.name === b.name && a.text === b.text && (a.lang ?? "strudel") === (b.lang ?? "strudel");

/** The part of a score that stays after its tab closes. */
const closed = ({ name, text, lang, savedAt }: ClosedScore): ClosedScore => ({
  name,
  text,
  ...(isWrappedLanguage(lang) ? { lang } : {}),
  ...(typeof savedAt === "number" ? { savedAt } : {}),
});

/** The scores in a list from the storage or from a file. */
function readScores(list: unknown): ClosedScore[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => typeof item?.name === "string" && typeof item.text === "string")
    .map((item) => closed({ ...item, text: item.text.replace(/\r\n?/g, "\n") }));
}

let known: { raw: string | null; scores: readonly ClosedScore[] } = { raw: null, scores: [] };

/** What the browser stored, or undefined when it stores nothing at all. */
function stored(): string | null | undefined {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return undefined;
  }
}

/** The scores without a tab. Another window of the app can change them. */
export function closedScores(): readonly ClosedScore[] {
  const raw = stored();
  if (raw === undefined || raw === known.raw) return known.scores;
  let scores: ClosedScore[] = [];
  try {
    scores = readScores(JSON.parse(raw ?? "[]"));
  } catch {
    // The text is not a list.
  }
  known = { raw, scores };
  return scores;
}

/** False when the browser has no room for the list. A browser that stores nothing keeps the list
 * as long as the page, like the open scenes. */
function store(scores: readonly ClosedScore[]): boolean {
  const raw = JSON.stringify(scores);
  try {
    localStorage.setItem(STORAGE_KEY, raw);
  } catch {
    if (stored() !== undefined) return false;
  }
  known = { raw, scores };
  return true;
}

/** Keeps scores without a tab, each one once. False when there is no room for them. */
export function keepClosed(scores: Iterable<ClosedScore>): boolean {
  const list = [...closedScores()];
  for (const score of scores) {
    if (!list.some((other) => sameScore(other, score))) list.push(closed(score));
  }
  return store(list);
}

/** Takes a closed score out of the set. */
export const dropClosed = (score: ClosedScore): boolean =>
  store(closedScores().filter((other) => !sameScore(other, score)));

/** Keeps what a new set replaces: the scores of the last set, and the closed ones of the new one.
 * A score that the new set opens is not kept twice. */
export function keepForSet(
  last: readonly ClosedScore[],
  next: readonly SceneItem[],
  closedInFile: unknown,
): boolean {
  const gone = [...last.filter(({ text }) => text.trim() !== ""), ...readScores(closedInFile)];
  return keepClosed(gone.filter((score) => !next.some((scene) => sameScore(scene, score))));
}

const isTaken = (name: string, others: readonly ClosedScore[]): boolean =>
  others.some((other) => other.name.toLowerCase() === name.toLowerCase());

/** The name, or the next free one of its series: "demo 2" when another score is "demo". */
export function freeName(name: string, others: readonly ClosedScore[]): string {
  const [, base, last] = /^(.+) ([1-9]\d{0,5})$/u.exec(name) ?? ["", name, "1"];
  let free = name;
  for (let number = Number(last) + 1; isTaken(free, others); number += 1) {
    const end = ` ${number}`;
    const start = Array.from(base)
      .slice(0, 40 - end.length)
      .join("");
    free = start.trimEnd() + end;
  }
  return free;
}

/** The name of a scene for the score of a link: its `@title`, else `name`. A closed score with
 * the same text is the score of the link. */
export function linkName(
  text: string,
  lang: ScoreLanguage | undefined,
  name: string,
  open: readonly SceneItem[],
): string {
  const others = closedScores().filter((score) => score.text !== text);
  return freeName(sceneTitle(text, lang) ?? name, [...open, ...others]);
}

/** Why a score cannot have a name next to the others of its set, or "". */
export function nameRefusal(name: string, others: readonly ClosedScore[]): string {
  if (!isSceneName(name)) {
    return `"${name}" is not a scene name - use up to 40 letters, digits, spaces, "-" or "_"`;
  }
  return isTaken(name, others) ? `"${name}" is already in use` : "";
}

/** Every score of the set by name, then by language. */
export function setScores(scenes: readonly SceneItem[], activeId: number): SetScore[] {
  const row = (score: ClosedScore): SetScore => ({
    ...closed(score),
    strip: 0,
    current: false,
    unsaved: false,
    fields: scoreFields(score.text, score.lang),
  });
  const open = scenes.map((scene, at) => ({
    ...row(scene),
    sceneId: scene.id,
    strip: at + 1,
    current: scene.id === activeId,
    unsaved: scene.text !== scene.savedText,
  }));
  const place = ({ name, lang }: SetScore): string => `${name.toLowerCase()}\n${lang ?? "strudel"}`;
  return [...open, ...closedScores().map(row)].sort((a, b) =>
    place(a) < place(b) ? -1 : Number(place(a) > place(b)),
  );
}
