// Share links: the score in the address bar, the link a player copies, and the
// score of a link that is opened. A link holds the score as a Strudel player reads it.

import { type ScoreLanguage, wrapScoreLanguage } from "./score-language.ts";
import type { SceneItem, StoredSet } from "./share.ts";
import { decodeScoreHash, encodeScoreHash } from "./share-codec.ts";

let shareHashSeq = 0;
let shareHashTimer: ReturnType<typeof setTimeout> | undefined;
let lastHashText = "";
let lastHashVal = "";

/** The part of the address that holds a score. An empty score has none. */
async function hashOf(text: string): Promise<string> {
  if (text === lastHashText) return lastHashVal;
  const blank = unwrapScoreLanguage(text).text.trim() === "";
  const hash = blank ? "" : await encodeScoreHash(text);
  lastHashText = text;
  lastHashVal = hash;
  return hash;
}

function writeScoreHash(hash: string): void {
  try {
    history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
    localStorage.setItem("rustel.selfHash", hash);
  } catch {}
}

export function cancelScoreUrlSync(): void {
  clearTimeout(shareHashTimer);
  shareHashTimer = undefined;
  shareHashSeq += 1;
}

export function syncScoreUrl(text: string, getCurrentText: () => string, delayMs = 1500): void {
  cancelScoreUrlSync();
  if (text.length > 24_000) return;
  if (text === lastHashText && location.hash === lastHashVal) return;
  const seq = shareHashSeq;
  const apply = () => {
    if (seq !== shareHashSeq || getCurrentText() !== text) return;
    void hashOf(text)
      .then((hash) => {
        if (seq !== shareHashSeq || getCurrentText() !== text) return;
        if (hash.length <= 16_000 && location.hash !== hash) writeScoreHash(hash);
      })
      .catch(() => {});
  };
  if (delayMs <= 0) {
    apply();
    return;
  }
  shareHashTimer = setTimeout(() => {
    shareHashTimer = undefined;
    apply();
  }, delayMs);
}

export async function shareScore(text: string, label: string, asMarkdown = false): Promise<string> {
  try {
    cancelScoreUrlSync();
    const hash = await hashOf(text);
    if (hash === "") return "Nothing to share, the scene is empty";
    const url = `${location.origin}${location.pathname}${location.search}${hash}`;
    const payload = asMarkdown
      ? `[▶ Play "${label.replace(/[[\]()]/g, "")}" in Rustel](${url})`
      : url;
    writeScoreHash(hash);
    const copied = await copyTextReliable(payload);
    return copied
      ? asMarkdown
        ? "Markdown link copied"
        : "Share URL copied"
      : "Share URL updated in address bar";
  } catch {
    return "Could not build share URL";
  }
}

/** Copies a text that is not there yet. The browser lets a page copy only soon after a key or a
 * click, and some take a promise only in this way. */
export async function copyLater(text: Promise<string>): Promise<boolean> {
  const plain = "text/plain";
  try {
    const blob = text.then((text) => new Blob([text], { type: plain }));
    await navigator.clipboard.write([new ClipboardItem({ [plain]: blob })]);
    return true;
  } catch {
    return copyTextReliable(await text);
  }
}

export async function copyTextReliable(payload: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(payload);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback when async user-activation expires.
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = payload;
    ta.className = "sr-only";
    ta.setAttribute("readonly", "");
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** The score inside the language call of a link. The call has to be the whole text, written as
 * the app writes it. A score that uses such a call itself stays as it is. */
export function unwrapScoreLanguage(code: string): { text: string; lang?: ScoreLanguage } {
  const quoted = /^supercollider\((".*")\)$/s.exec(code)?.[1];
  if (quoted) {
    try {
      const text = JSON.parse(quoted);
      if (wrapScoreLanguage(text, "scd") === code) return { text, lang: "scd" };
    } catch {
      // A call written by hand can contain any Strudel expression.
    }
  }
  const [, lang, body] = /^(mondo|tidal)`\n(.*)\n`$/s.exec(code) ?? [];
  const escapes = /\\([\\`]|\$(?=\{))/g;
  // What is left without the escapes must not end the call or start an expression.
  if (lang === undefined || /[\\`]|\$\{/.test(body.replace(escapes, "_"))) return { text: code };
  return { text: body.replace(escapes, "$1"), lang: lang as ScoreLanguage };
}

/** Opens the score of a link in the set: in the scene that holds it already, or in a new one. */
export async function applyScoreHash(
  hash: string,
  set: StoredSet,
  fallbackText: string,
  nameOf: (
    text: string,
    lang: ScoreLanguage | undefined,
    name: string,
    open: readonly SceneItem[],
  ) => string,
  onInvalid: () => void,
): Promise<boolean> {
  const code = await decodeScoreHash(hash).catch(() => null);
  if (code === null) {
    if (/^#[rz]=/.test(hash)) onInvalid();
    return false;
  }
  const { text, lang } = unwrapScoreLanguage(code);
  if (text.trim() === "") {
    writeScoreHash("");
    return false;
  }
  const cur = set.scenes.find((s) => s.id === set.activeId) ?? set.scenes[0];
  const existing = [cur, ...set.scenes].find(
    (s) => s.text === text && (s.lang ?? "strudel") === (lang ?? "strudel"),
  );
  if (existing !== undefined) {
    set.activeId = existing.id;
  } else if (set.scenes.length === 1 && cur.text === fallbackText) {
    Object.assign(cur, { text, savedText: text, lang, name: nameOf(text, lang, cur.name, []) });
  } else {
    const id = set.nextId++;
    set.scenes.push({
      id,
      name: nameOf(text, lang, "shared", set.scenes),
      text,
      savedText: text,
      ...(lang ? { lang } : {}),
    });
    set.activeId = id;
  }
  return true;
}
