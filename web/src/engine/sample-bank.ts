export interface Bank {
  files: string[];
  keys?: string[];
  category: string;
  count: number;
}

/** Rejects non-HTTPS, credentials, localhost, and raw IP literals. */
export function isAllowedSampleUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  return host.includes(".") && !/^(localhost|\d+(\.\d+){3})$|^\[|\.local(host)?$/.test(host);
}

function joinUrl(base: string, rel: string): string {
  if (rel.startsWith("https://") || !base) return rel;
  try {
    return new URL(rel, base.endsWith("/") ? base : `${base}/`).toString();
  } catch {
    return "";
  }
}

// Keep takes of the same note together. The player wraps n within each group.
export function parseBank(value: unknown, base: string, category: string): Bank | null {
  const files: string[] = [];
  const keys: string[] = [];
  let count = 0;
  function add(key: string, group: unknown) {
    const start = files.length;
    for (const item of Array.isArray(group) ? group : [group]) {
      if (typeof item !== "string") continue;
      const url = joinUrl(base, item);
      if (!url || !isAllowedSampleUrl(url)) continue;
      files.push(url);
      if (key) keys.push(key);
    }
    count = Math.max(count, files.length - start);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, group] of Object.entries(value).sort(([a], [b]) => (a < b ? -1 : +(a > b))))
      if (!key.startsWith("_")) add(key, group);
  } else add("", value);
  return count ? { files, keys: keys.length ? keys : undefined, count, category } : null;
}
