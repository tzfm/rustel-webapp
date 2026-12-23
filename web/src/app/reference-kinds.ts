// The kinds of reference entries that the settings can hide, and the `tag:` words of a search, which
// list a hidden kind anyway. Native rustel has the same rules.

import type { RefItem } from "./browser.ts";

/** An entry belongs to a kind through its tag. Native rustel has one more kind, for KabelSalat, which
 * only plays there. */
export const KINDS: readonly { tag: string; label: string; hint: string }[] = [
  {
    tag: "osc",
    label: "OSC / SuperDirt",
    hint: "osc() and controls that only SuperDirt reads. tag:osc lists them anyway",
  },
  {
    tag: "serial",
    label: "Serial",
    hint: "serial() output. tag:serial lists it anyway",
  },
  {
    tag: "fm_matrix",
    label: "FM routing matrix",
    hint: "fmi12 to fmi88 route one operator into another. tag:fm_matrix lists them anyway",
  },
  {
    tag: "bind",
    label: "Bind & join",
    hint: "bind, join and appLeft, for writing pattern functions. tag:bind lists them anyway",
  },
  {
    tag: "internals",
    label: "Pattern internals",
    hint: "withHap, splitQueries and other plumbing. tag:internals lists them anyway",
  },
  {
    tag: "hydra",
    label: "Hydra",
    hint: "initHydra() and the names of Hydra code. tag:hydra lists them anyway",
  },
];

export const hasKind = ({ tags }: RefItem): boolean =>
  KINDS.some(({ tag }) => tags?.includes(tag) ?? false);

/** Whether the settings hide an entry. A search for the tag of its kind lists it. */
export const isHidden = ({ tags }: RefItem, hidden: readonly string[], tag?: string): boolean =>
  hidden.some((kind) => tags?.includes(kind) && (tag === undefined || !kind.startsWith(tag)));

/** The first `tag:` word of a search in lower case, and the text to look for with it: what follows
 * a tag in front, or what stands before a later one. */
export function readSearch(search: string): { tag?: string; text: string } {
  const at = search.search(/(?<!\S)tag:/);
  if (at < 0) return { text: search };
  const [word] = search.slice(at).split(/\s/, 1);
  const text = at > 0 ? search.slice(0, at) : search.slice(word.length);
  return { tag: word.slice("tag:".length), text: text.trim() };
}

/** Whether an entry has a tag that starts like the one of a search. */
export const matchesTag = ({ tags }: RefItem, tag: string | undefined): boolean =>
  tag === undefined || (tags?.some((own) => own.toLowerCase().startsWith(tag)) ?? false);
