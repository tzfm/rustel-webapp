// Imported samples. A folder needs no manifest: audio in the selected folder is one
// bank named after that folder, and audio in a child folder is a bank named after
// its parent. The window drop stashes paths on globalThis so workstation stays out
// of the app-script chunks.

const AUDIO_EXT = new Set(["wav", "mp3", "ogg", "oga", "flac", "aif", "aiff", "m4a"]);
const DB_NAME = "rustel-samples";
const STORE = "files";

export interface StagedFile {
  file: File;
  relative: string;
}

export interface PlannedSample {
  sound: string;
  variant: number;
  file: File;
}

interface SavedSample {
  sound: string;
  variant: number;
  name: string;
  bytes: ArrayBuffer;
}

export function sanitizeBank(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "local";
}

export function isSampleAudio(name: string): boolean {
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  return AUDIO_EXT.has(ext);
}

function hiddenRelative(relative: string): boolean {
  for (const part of relative.split("/")) {
    if (part.startsWith(".")) return true;
  }
  return false;
}

export function filesFromList(files: FileList): StagedFile[] {
  const out: StagedFile[] = [];
  for (const file of files) {
    const relative = file.webkitRelativePath || file.name;
    if (hiddenRelative(relative)) continue;
    out.push({ file, relative });
  }
  return out;
}

/** Paths stashed by the window drop. Null when this ingest came from a file input. */
export function takeStagedDrops(): StagedFile[] | null {
  const g = globalThis as { rustelDrops?: StagedFile[] };
  if (g.rustelDrops === undefined) return null;
  const items = g.rustelDrops;
  g.rustelDrops = undefined;
  return items;
}

export function folderTitle(items: readonly StagedFile[]): string {
  for (const item of items) {
    const slash = item.relative.indexOf("/");
    if (slash > 0) return item.relative.slice(0, slash);
  }
  return "folder";
}

/** Audio inside a folder, as banks. Files with no directory stay out of the plan. */
export function planFolderBanks(items: readonly StagedFile[]): PlannedSample[] {
  const groups = new Map<string, StagedFile[]>();
  const title = folderTitle(items);
  for (const item of items) {
    if (!item.relative.includes("/") || !isSampleAudio(item.file.name)) continue;
    if (hiddenRelative(item.relative)) continue;
    const parts = item.relative.split("/");
    const raw = parts.length <= 2 ? title : parts[parts.length - 2];
    const sound = sanitizeBank(raw);
    const list = groups.get(sound);
    if (list) list.push(item);
    else groups.set(sound, [item]);
  }
  const planned: PlannedSample[] = [];
  for (const [sound, list] of groups) {
    list.sort((a, b) => {
      const an = a.relative.slice(a.relative.lastIndexOf("/") + 1);
      const bn = b.relative.slice(b.relative.lastIndexOf("/") + 1);
      return an.localeCompare(bn) || a.relative.localeCompare(b.relative);
    });
    for (let i = 0; i < list.length; i += 1) {
      planned.push({ sound, variant: i, file: list[i].file });
    }
  }
  return planned;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: ["sound", "variant"] });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("sample store"));
  });
}

export async function rememberSample(
  sound: string,
  variant: number,
  name: string,
  bytes: ArrayBuffer,
): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put({ sound, variant, name, bytes });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return true;
  } catch {
    return false;
  }
}

/** Drop stored variants at and above `keep` so a smaller folder does not grow back on reload. */
export async function forgetBankAbove(sound: string, keep: number): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const req = tx.objectStore(STORE).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const row = cursor.value as SavedSample;
        if (row.sound === sound && row.variant >= keep) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // A failed trim only means an older variant can return on reload.
  }
}

export async function forgetSamples(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // The engine cache still clears.
  }
}

export async function restoreSamples(
  upload: (sound: string, variant: number, name: string, bytes: ArrayBuffer) => Promise<void>,
): Promise<number> {
  let db: IDBDatabase;
  try {
    db = await openDb();
  } catch {
    return 0;
  }
  const rows = await new Promise<SavedSample[]>((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result as SavedSample[]);
    req.onerror = () => reject(req.error);
  });
  db.close();
  rows.sort((a, b) => (a.sound < b.sound ? -1 : a.sound > b.sound ? 1 : a.variant - b.variant));
  for (const row of rows) await upload(row.sound, row.variant, row.name, row.bytes);
  return rows.length;
}
