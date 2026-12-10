// Short links. POST /s with r=<base64url> returns an id. GET /id redirects to /#r=.
// One address may create 30 links an hour. The site may create 200 an hour and 2000 a day.
// A link expires after 365 days. RUSTEL_SHORT_LINKS=0 answers 503 and share copies the full URL.

import { decodeScoreHash } from "../app/share-codec.ts";

/** Same cap as the hash in the address bar. */
const MAX_HASH = 16_000;
const ID_MIN = 7;
const ID_MAX = 12;
/** An id as a route pattern, for the Vercel routes. */
export const ID_PATTERN = `[0-9A-Za-z]{${ID_MIN},${ID_MAX}}`;
export const ID_RE = new RegExp(`^${ID_PATTERN}$`);
const HASH_RE = /^r=[\w-]+$/;
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** New links from one address per hour. A repeat of the same score counts. */
export const IP_HOURLY_LIMIT = 30;
/** New links from the whole site per hour. */
export const SITE_HOURLY_LIMIT = 200;
/** New links from the whole site per day. This is the real storage budget. */
export const SITE_DAILY_LIMIT = 2_000;
/** Reads of an id from one address per hour. A scan of random ids is not free. */
export const READ_HOURLY_LIMIT = 300;
const HOUR_S = 3600;
const DAY_S = 86_400;
/** Seconds a stored link lives. The redirect uses the same year. */
const LINK_TTL_S = 365 * DAY_S;

export interface Store {
  /** Counts one more hit in `bucket` and returns the count. The window is `windowSec`. */
  hit(bucket: string, windowSec: number): Promise<number>;
  /** Keeps `hash` under `id` when `id` is free. Returns the hash under `id`. */
  claim(id: string, hash: string): Promise<string>;
  get(id: string): Promise<string | null>;
}

const reply = (status: number, body: string, cache = "no-store"): Response =>
  new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": cache,
      "X-Content-Type-Options": "nosniff",
    },
  });

/** 503 when `RUSTEL_SHORT_LINKS` is `0`. Null when short links stay on. */
export function shortLinksOff(): Response | null {
  if (process.env.RUSTEL_SHORT_LINKS !== "0") return null;
  return reply(503, "short links are off");
}

function isIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) return false;
    if (part.length > 1 && part.startsWith("0")) return false;
    let n = 0;
    for (const ch of part) {
      const digit = ch.charCodeAt(0) - 48;
      if (digit < 0 || digit > 9) return false;
      n = n * 10 + digit;
    }
    if (n > 255) return false;
  }
  return true;
}

/** Counts hex groups. An IPv4 tail counts as two groups. Null when the text is not a group list. */
function ipv6Groups(part: string): number | null {
  if (part === "") return 0;
  const bits = part.split(":");
  let count = 0;
  for (let i = 0; i < bits.length; i += 1) {
    const bit = bits[i] ?? "";
    if (i === bits.length - 1 && bit.includes(".")) {
      if (!isIpv4(bit)) return null;
      count += 2;
      continue;
    }
    if (!/^[0-9A-Fa-f]{1,4}$/.test(bit)) return null;
    count += 1;
  }
  return count;
}

function isIpv6(value: string): boolean {
  if (value.includes("%")) return false;
  const halves = value.split("::");
  if (halves.length > 2) return false;
  const head = ipv6Groups(halves[0] ?? "");
  if (head === null) return false;
  if (halves.length === 1) return head === 8;
  const tail = ipv6Groups(halves[1] ?? "");
  return tail !== null && head + tail < 8;
}

function isIp(value: string): boolean {
  // 45 is the longest textual IPv6 address. A longer hop is never a bucket key.
  if (value.length < 2 || value.length > 45) return false;
  return isIpv4(value) || isIpv6(value);
}

/** One client address, or `anon` when the first hop is missing or not one IP.
 * The host that forwards these headers has to overwrite them. Vercel does.
 * The raw header is never the bucket key.
 */
function clientAddress(request: Request): string {
  const raw =
    request.headers.get("x-vercel-forwarded-for") ??
    request.headers.get("x-real-ip") ??
    request.headers.get("x-forwarded-for");
  const hop = raw?.split(",")[0]?.trim() ?? "";
  return isIp(hop) ? hop : "anon";
}

async function allow(
  store: Store,
  bucket: string,
  windowSec: number,
  limit: number,
): Promise<Response | null> {
  if ((await store.hit(bucket, windowSec)) <= limit) return null;
  const res = reply(429, "too many requests, try again later");
  res.headers.set("Retry-After", String(windowSec));
  return res;
}

async function idDigits(text: string): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  // 9 bytes hold 72 bits, more than the 71.5 bits of 12 base62 digits.
  let n = 0n;
  for (const byte of sum.subarray(0, 9)) n = (n << 8n) | BigInt(byte);
  let out = "";
  for (let i = 0; i < ID_MAX; i += 1) {
    out += DIGITS[Number(n % 62n)];
    n /= 62n;
  }
  return out;
}

async function create(request: Request, store: Store): Promise<Response> {
  // Browsers send Sec-Fetch-Site. A page on another site gets no link. A terminal client sends no such header.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return reply(403, "same-origin only");
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_HASH) return reply(413, "score too long");
  const addr = clientAddress(request);
  // An address that is already over its own cap does not spend the site budget.
  const limited =
    (await allow(store, `ip:${addr}`, HOUR_S, IP_HOURLY_LIMIT)) ??
    (await allow(store, "site:hour", HOUR_S, SITE_HOURLY_LIMIT)) ??
    (await allow(store, "site:day", DAY_S, SITE_DAILY_LIMIT));
  if (limited !== null) return limited;
  const hash = await request.text();
  if (hash.length > MAX_HASH) return reply(413, "score too long");
  const text = HASH_RE.test(hash) ? await decodeScoreHash(`#${hash}`) : null;
  if (text === null) return reply(400, "not a share hash");
  const digits = await idDigits(text);
  for (let len = ID_MIN; len <= ID_MAX; len += 1) {
    const id = digits.slice(0, len);
    const held = await store.claim(id, hash);
    if (held === hash || (await decodeScoreHash(`#${held}`)) === text) return reply(201, id);
  }
  return reply(409, "no free id");
}

async function open(request: Request, id: string, store: Store): Promise<Response> {
  const limited = await allow(store, `read:${clientAddress(request)}`, HOUR_S, READ_HOURLY_LIMIT);
  if (limited !== null) return limited;
  const hash = await store.get(id);
  if (hash === null) return reply(404, "unknown link");
  // An id never changes its hash, so the CDN keeps the redirect for a year.
  const res = reply(302, "", `public, max-age=86400, s-maxage=${LINK_TTL_S}, immutable`);
  res.headers.set("Location", `/#${hash}`);
  return res;
}

export async function handleShortLink(request: Request, store: Store): Promise<Response> {
  const url = new URL(request.url);
  try {
    if (request.method === "POST" && url.pathname === "/s") return await create(request, store);
    // The Vercel route rewrites `/<id>` to `/s?id=<id>`. The local server keeps the path.
    const id = url.searchParams.get("id") ?? url.pathname.slice(1);
    if (request.method === "GET" && ID_RE.test(id)) return await open(request, id, store);
    return reply(404, "not found");
  } catch {
    return reply(503, "link store unavailable");
  }
}

/** Upstash Redis over its REST pipeline. One round trip per call. */
export function upstashStore(url: string, token: string): Store {
  const run = async (commands: string[][]): Promise<unknown[]> => {
    const res = await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(commands),
    });
    if (!res.ok) throw new Error(`store answered ${res.status}`);
    const rows = (await res.json()) as { result?: unknown; error?: string }[];
    return rows.map((row) => {
      if (row.error !== undefined) throw new Error(row.error);
      return row.result;
    });
  };
  return {
    hit: async (bucket, windowSec) => {
      const key = `rl:${bucket}`;
      const [, count] = await run([
        ["SET", key, "0", "EX", String(windowSec), "NX"],
        ["INCR", key],
      ]);
      return Number(count);
    },
    claim: async (id, hash) => {
      const [, held] = await run([
        ["SET", `s:${id}`, hash, "NX", "EX", String(LINK_TTL_S)],
        ["GET", `s:${id}`],
      ]);
      return String(held);
    },
    get: async (id) => {
      const [held] = await run([["GET", `s:${id}`]]);
      return typeof held === "string" ? held : null;
    },
  };
}

/** A store in memory, for the local server and the tests. */
export function memoryStore(): Store {
  const links = new Map<string, { hash: string; until: number }>();
  const hits = new Map<string, { count: number; end: number }>();
  return {
    hit: async (bucket, windowSec) => {
      const cur = hits.get(bucket);
      const now = Date.now();
      const next =
        cur === undefined || cur.end <= now
          ? { count: 1, end: now + windowSec * 1000 }
          : { count: cur.count + 1, end: cur.end };
      hits.set(bucket, next);
      return next.count;
    },
    claim: async (id, hash) => {
      const now = Date.now();
      const held = links.get(id);
      if (held !== undefined && held.until > now) return held.hash;
      links.set(id, { hash, until: now + LINK_TTL_S * 1000 });
      return hash;
    },
    get: async (id) => {
      const held = links.get(id);
      if (held === undefined) return null;
      if (held.until <= Date.now()) {
        links.delete(id);
        return null;
      }
      return held.hash;
    },
  };
}

/** The Vercel Edge entry. The Upstash integration sets both variables. */
export default function (request: Request): Promise<Response> {
  const off = shortLinksOff();
  if (off !== null) return Promise.resolve(off);
  const { KV_REST_API_URL: url, KV_REST_API_TOKEN: token } = process.env;
  if (!url || !token) return Promise.resolve(reply(503, "short links are off"));
  return handleShortLink(request, upstashStore(url, token));
}
