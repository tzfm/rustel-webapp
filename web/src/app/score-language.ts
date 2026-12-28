export type ScoreLanguage = "strudel" | "mondo" | "tidal" | "scd";

/** Scores in these languages need a call around the text to play in Strudel. */
export const isWrappedLanguage = (lang: unknown): lang is Exclude<ScoreLanguage, "strudel"> =>
  lang === "mondo" || lang === "tidal" || lang === "scd";

export function wrapScoreLanguage(text: string, lang?: ScoreLanguage): string {
  if (!isWrappedLanguage(lang)) return text;
  if (lang === "scd") return `supercollider(${JSON.stringify(text)})`;
  const body = text.replace(/[\\`]|\$(?=\{)/g, "\\$&");
  return `${lang}\`\n${body}\n\``;
}
