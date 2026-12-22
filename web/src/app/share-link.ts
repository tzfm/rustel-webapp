// Share links: the score in the address bar, the link a player copies, and the
// score of a link that is opened.

import type { SceneItem, StoredSet } from "./share.ts";
import { decodeScoreHash, encodeScoreHash } from "./share-codec.ts";

let shareHashSeq = 0;
let shareHashTimer: ReturnType<typeof setTimeout> | undefined;
let lastHashText = "";
let lastHashVal = "";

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
  if (text === lastHashText && lastHashVal !== "" && location.hash === lastHashVal) return;
  const seq = shareHashSeq;
  const apply = () => {
    if (seq !== shareHashSeq || getCurrentText() !== text) return;
    const encoded =
      text === lastHashText && lastHashVal !== ""
        ? Promise.resolve(lastHashVal)
        : encodeScoreHash(text);
    void encoded
      .then((hash) => {
        if (seq !== shareHashSeq || getCurrentText() !== text) return;
        lastHashText = text;
        lastHashVal = hash;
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
    const hash =
      text === lastHashText && lastHashVal !== "" ? lastHashVal : await encodeScoreHash(text);
    lastHashText = text;
    lastHashVal = hash;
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

export async function applyScoreHash(
  hash: string,
  set: StoredSet,
  fallbackText: string,
  titleName: (text: string) => string | null,
  syncName: (s: SceneItem) => boolean,
  onInvalid: () => void,
): Promise<boolean> {
  const hashScore = await decodeScoreHash(hash).catch(() => null);
  if (hashScore === null) {
    if (/^#[rz]=/.test(hash)) onInvalid();
    return false;
  }
  const cur = set.scenes.find((s) => s.id === set.activeId) ?? set.scenes[0];
  const existing = cur.text === hashScore ? cur : set.scenes.find((s) => s.text === hashScore);
  if (existing !== undefined) {
    set.activeId = existing.id;
  } else if (set.scenes.length === 1 && cur.text === fallbackText) {
    cur.text = cur.savedText = hashScore;
    syncName(cur);
  } else {
    const id = set.nextId++;
    set.scenes.push({
      id,
      name: titleName(hashScore) ?? "shared",
      text: hashScore,
      savedText: hashScore,
    });
    set.activeId = id;
  }
  return true;
}
