// Reads the scale names in the text of a string, as the engine reads them.

export interface ScaleName {
  /** The note in front of the name, "" without one. */
  root: string;
  /** The name as the scale list writes it: lowercase, with spaces. */
  name: string;
  /** Where the name starts and ends in the text of the string. */
  from: number;
  to: number;
}

const NOTE = "[A-Ga-g](?:#+|b+|x+)?(?:-?\\d+)?";
const ROOT_RE = new RegExp(`^(${NOTE})[ :]`);
// A step is what mini-notation has between spaces, brackets and modifiers.
const STEP_RE = /[^\s<>[\](){},|*/!@?%]+/g;
// `C:<major minor>` and `<C D>:major` make their names from two groups.
const JOINED_RE = /:[<[{]|(?:[>\]})]|[*/!@?%][\d.]*):/;
const LAST_STEP_RE = new RegExp(`^(?:[^]*(?:[<>[\\](){},|]|\\s(?=${NOTE}:)))?\\s*`);

/** Reads one name. The first space or colon divides the note from the scale. */
export function readScaleName(text: string, at = 0): ScaleName {
  const root = ROOT_RE.exec(text)?.[1] ?? "";
  const start = root === "" ? 0 : root.length + 1;
  const name = text.slice(start).replace(/\\(['"`\\])/g, "$1");
  return {
    root,
    name: name.replaceAll(":", " ").toLowerCase(),
    from: at + start,
    to: at + text.length,
  };
}

/** The names in a string. A plain string is one name, mini-notation has one in each step. */
export function readScaleNames(text: string, plain: boolean): ScaleName[] {
  if (plain) return [readScaleName(text)];
  if (JOINED_RE.test(text)) return [];
  return [...text.matchAll(STEP_RE)]
    .filter((step) => /[a-z]/i.test(step[0]))
    .map((step) => readScaleName(step[0], step.index));
}

/** The name at the end of the text. A word without a note goes on with the name before it. */
export function readLastScaleName(text: string, plain: boolean): ScaleName {
  const at = plain ? 0 : (LAST_STEP_RE.exec(text)?.[0].length ?? 0);
  return readScaleName(text.slice(at), at);
}
