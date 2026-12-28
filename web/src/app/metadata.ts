// Score metadata: the `@key value` fields in the leading comments of a score.
// A field sits in a comment of the score's own language. `@lang` counts in the
// comments of every language, so that a score can name the language it moves to.

import type { ScoreLanguage } from "./share.ts";

/** The comments that can hold a field. */
interface Comments {
  /** What opens a comment that ends with its line. */
  lines: readonly string[];
  /** Whether a block is a comment. */
  blocks: boolean;
}

const COMMENTS: Record<ScoreLanguage, Comments> = {
  strudel: { lines: ["//"], blocks: true },
  mondo: { lines: ["//"], blocks: false },
  tidal: { lines: ["--"], blocks: false },
  scd: { lines: ["//"], blocks: true },
};

const ANY: Comments = { lines: ["//", "--"], blocks: true };

interface Field {
  key: string;
  value: string;
  valueAt: number;
  /** The marker of a line comment. Empty for a field in a block. */
  marker: string;
  markerAt: number;
  /** Its line, with the line break. */
  from: number;
  to: number;
}

export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/** The comments at the top of a text. Blank lines can sit between them. */
function leadingComments(text: string, { lines, blocks }: Comments): string {
  let end = 0;
  for (;;) {
    const start = end + text.slice(end).search(/\S|$/);
    const block = blocks && text.startsWith("/*", start);
    if (!block && !lines.some((marker) => text.startsWith(marker, start))) {
      return text.slice(0, end);
    }
    const close = block ? text.indexOf("*/", start + 2) : text.indexOf("\n", start);
    // A comment without an end holds the rest of the text.
    if (close < 0) return text;
    end = close + (block ? 2 : 1);
  }
}

/** The fields in the comments at the top of a text. */
function* fieldsIn(text: string, comments: Comments): Generator<Field> {
  let from = 0;
  for (const line of leadingComments(text, comments).split("\n")) {
    const to = Math.min(from + line.length + 1, text.length);
    const indent = line.search(/\S|$/);
    const marker = comments.lines.find((m) => line.startsWith(m, indent)) ?? "";
    const opener = marker || (/^(?:\/\*)?\*?/.exec(line.slice(indent))?.[0] ?? "");
    const rest = line.slice(indent + opener.length).trimEnd();
    const body = marker ? rest : rest.replace(/\*\/$/, "").trimEnd();
    const [head, at, key, gap, value] = /^(\s*@)(\S+)(\s*)(.*)$/s.exec(body) ?? [];
    if (head !== undefined) {
      const markerAt = from + indent;
      const valueAt = markerAt + opener.length + at.length + key.length + gap.length;
      yield { key, value, valueAt, marker, markerAt, from, to };
    }
    from = to;
  }
}

/** The first field with this key. */
function findField(text: string, key: string, comments: Comments): Field | undefined {
  for (const field of fieldsIn(text, comments)) if (field.key === key) return field;
}

/** Every field of a score with its value, in the order of the text. */
export const scoreFields = (
  text: string,
  language: ScoreLanguage = "strudel",
): [key: string, value: string][] =>
  Array.from(fieldsIn(text, COMMENTS[language]), ({ key, value }) => [key, value]);

/** The `@title` of a score. */
export function scoreTitle(text: string, language: ScoreLanguage = "strudel"): string | undefined {
  return findField(text, "title", COMMENTS[language])?.value;
}

/** A title as the name of a scene. Characters that a name cannot hold turn into dashes. */
export function sanitizeSceneName(title: string): string | null {
  const out = Array.from(title.trim().replace(/[^\p{Alphabetic}\p{N} _]+/gu, "-"))
    .slice(0, 40)
    .join("")
    .replace(/^[-\s]+|[-\s]+$/g, "");
  return out.length > 0 ? out : null;
}

/** Whether a scene can have a name. The name is also the name of a file. */
export const isSceneName = (name: string): boolean =>
  /^[\p{Alphabetic}\p{N} _-]{1,40}$/u.test(name);

/** The name that the `@title` of a score gives to its scene. */
export function sceneTitle(text: string, language?: ScoreLanguage): string | null {
  return sanitizeSceneName(scoreTitle(text, language) ?? "");
}

/** The language that the `@lang` field of a score names. */
export function declaredLanguage(text: string): ScoreLanguage | undefined {
  const name = findField(text, "lang", ANY)?.value;
  return name !== undefined && Object.hasOwn(COMMENTS, name) ? (name as ScoreLanguage) : undefined;
}

/** The edit that makes the `@lang` field of a score name `language`, in a comment of that
 * language. A field in a block loses its line if the new language has no block comments. */
export function langFieldEdit(text: string, language: ScoreLanguage): TextEdit | null {
  const field = findField(text, "lang", ANY);
  if (field === undefined) return null;
  const { value, valueAt, marker, markerAt, from, to } = field;
  const { lines, blocks } = COMMENTS[language];
  // A field without a value has no space after its name.
  const name = /\s$/.test(text.slice(0, valueAt)) ? language : ` ${language}`;
  const end = valueAt + value.length;
  let edit: TextEdit = { from, to, insert: "" };
  if (marker) {
    const kept = text.slice(markerAt + marker.length, valueAt);
    edit = { from: markerAt, to: end, insert: lines[0] + kept + name };
  } else if (blocks) {
    edit = { from: valueAt, to: end, insert: name };
  }
  return text.slice(edit.from, edit.to) === edit.insert ? null : edit;
}
