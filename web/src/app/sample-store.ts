// Persistent sample source list (localStorage) and local audio bank storage (IndexedDB).
// Imported lazily by `studio-tools.ts` so the first-load app bundle stays within budget.

import type { SampleSourceConfig } from "../protocol.ts";

const SOURCES_KEY = "rustel.sampleSources.v1";
const IDB_NAME = "rustel-local-samples-v1";
const IDB_STORE = "samples";
const IDB_VERSION = 1;

export interface StoredLocalSample {
  key: string;
  sound: string;
  variant: number;
  name: string;
  bytes: ArrayBuffer;
}

export interface PlannedLocalUpload {
  sound: string;
  variant: number;
  file: File;
}

export function cleanBankName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "local";
}

export function loadSampleSources(): SampleSourceConfig[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(SOURCES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: SampleSourceConfig[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.spec !== "string") continue;
      const spec = rec.spec.trim();
      if (!spec) continue;
      out.push({ spec, enabled: rec.enabled !== false });
    }
    return out;
  } catch {
    return [];
  }
}

export function saveSampleSources(sources: readonly SampleSourceConfig[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    const clean = sources
      .map((s) => ({ spec: s.spec.trim(), enabled: s.enabled !== false }))
      .filter((s) => s.spec.length > 0);
    if (clean.length === 0) localStorage.removeItem(SOURCES_KEY);
    else localStorage.setItem(SOURCES_KEY, JSON.stringify(clean));
  } catch {}
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveLocalSample(
  sound: string,
  variant: number,
  name: string,
  bytes: ArrayBuffer,
): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const clean = cleanBankName(sound);
  const record: StoredLocalSample = {
    key: `${clean}:${variant}`,
    sound: clean,
    variant,
    name,
    bytes,
  };
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

export async function loadAllLocalSamples(): Promise<StoredLocalSample[]> {
  const db = await openDb();
  if (!db) return [];
  const rows = await new Promise<StoredLocalSample[]>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : [];
        resolve(
          list.filter(
            (r): r is StoredLocalSample =>
              r &&
              typeof r === "object" &&
              typeof r.sound === "string" &&
              typeof r.variant === "number" &&
              r.bytes instanceof ArrayBuffer,
          ),
        );
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
  db.close();
  return rows;
}

export async function deleteLocalSampleBank(sound: string, variant?: number): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const clean = cleanBankName(sound);
  const prefix = `${clean}:`;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      // Read in numeric order. IndexedDB sorts "10" before "2".
      const keys = store.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
      keys.onsuccess = () => {
        if (variant === undefined) {
          for (const key of keys.result) store.delete(key);
          return;
        }
        const later = keys.result
          .map((key) => Number(String(key).slice(prefix.length)))
          .filter((i) => i > variant)
          .sort((a, b) => a - b);
        store.delete(prefix + variant);
        for (const i of later) {
          const read = store.get(prefix + i);
          store.delete(prefix + i);
          read.onsuccess = () => {
            if (read.result) store.put({ ...read.result, key: prefix + (i - 1), variant: i - 1 });
          };
        }
      };
      tx.oncomplete = () => {
        const count = db.transaction(IDB_STORE).objectStore(IDB_STORE).count();
        count.onsuccess = () => {
          if (!count.result) {
            try {
              localStorage.removeItem("rustel.hasLocalSamples");
            } catch {}
          }
          resolve();
        };
        count.onerror = () => resolve();
      };
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

export async function clearAllLocalSamples(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

/** A MIDI file and a playlist have an `audio/` type and hold no sound. */
function isAudioFile(file: File): boolean {
  return (
    /\.(wav|mp3|og[ga]|flac|m4a|aiff?|opus|webm)$/i.test(file.name) ||
    (file.type.startsWith("audio/") && !/(midi?|mpegurl|scpls)$/.test(file.type))
  );
}

/**
 * Groups picked or dropped audio files using Studio's folder rules.
 * Files inside a chosen folder join a bank named for that folder; files in
 * child folders join one bank per child folder. Hidden entries are skipped.
 * `other` holds each visible file that is not audio.
 */
export function planLocalAudioUploads(files: Iterable<File>): {
  plan: PlannedLocalUpload[];
  other: File[];
} {
  const grouped = new Map<string, File[]>();
  const other: File[] = [];
  for (const file of files) {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? "";
    const parts = rel ? rel.split("/").filter((p) => p.length > 0) : [file.name];
    if (parts.some((p) => p.startsWith("."))) continue;
    if (!isAudioFile(file)) {
      other.push(file);
      continue;
    }
    let bankRaw: string;
    if (parts.length >= 2) {
      bankRaw = parts[parts.length - 2];
    } else {
      bankRaw = file.name.replace(/\.[^.]+$/, "");
    }
    const bank = cleanBankName(bankRaw);
    const list = grouped.get(bank) ?? [];
    list.push(file);
    grouped.set(bank, list);
  }
  const plan: PlannedLocalUpload[] = [];
  const bankNames = [...grouped.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const sound of bankNames) {
    const list = grouped.get(sound) ?? [];
    list.sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
    );
    for (let variant = 0; variant < list.length; variant += 1) {
      plan.push({ sound, variant, file: list[variant] });
    }
  }
  return { plan, other };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
