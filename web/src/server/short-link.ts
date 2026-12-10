// Short links on the app site. The app sends its `#r=` share hash, and the
// site keeps the hash under a short id. Opening the id redirects to the hash.
//
//     POST /s          body r=<base64url>    201  aZ3kQ9p
//     GET  /aZ3kQ9p                          302  Location: /#r=<base64url>
//
// The id is the shortest free prefix of the base62 SHA-256 of the score text,
// from 7 to 12 digits. One score always gets the same id, also when two
// browsers compress the text to different bytes, and a second share costs no
// storage. 7 digits give 62^7 (3.5e12) ids, so a random guess almost never hits.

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
/** New links per client per hour. */
const HOURLY_LIMIT = 30;
const HOUR_S = 3600;

export interface Store {
  /** Counts one more link from `client` in the current hour and returns the count. */
  hit(client: string): Promise<number>;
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
  const hash = await request.text();
  if (hash.length > MAX_HASH) return reply(413, "score too long");
  const text = HASH_RE.test(hash) ? await decodeScoreHash(`#${hash}`) : null;
  if (text === null) return reply(400, "not a share hash");
  if ((await store.hit(request.headers.get("x-real-ip") ?? "local")) > HOURLY_LIMIT) {
    return reply(429, "too many links, try again in an hour");
  }
  const digits = await idDigits(text);
  for (let len = ID_MIN; len <= ID_MAX; len += 1) {
    const id = digits.slice(0, len);
    const held = await store.claim(id, hash);
    if (held === hash || (await decodeScoreHash(`#${held}`)) === text) return reply(201, id);
  }
  return reply(409, "no free id");
}

async function open(id: string, store: Store): Promise<Response> {
  const hash = await store.get(id);
  if (hash === null) return reply(404, "unknown link");
  // An id never changes its hash, so the CDN keeps the redirect for a year.
  const res = reply(302, "", "public, max-age=86400, s-maxage=31536000, immutable");
  res.headers.set("Location", `/#${hash}`);
  return res;
}

export async function handleShortLink(request: Request, store: Store): Promise<Response> {
  const url = new URL(request.url);
  try {
    if (request.method === "POST" && url.pathname === "/s") return await create(request, store);
    // The Vercel route rewrites `/<id>` to `/s?id=<id>`. The local server keeps the path.
    const id = url.searchParams.get("id") ?? url.pathname.slice(1);
    if (request.method === "GET" && ID_RE.test(id)) return await open(id, store);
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
    hit: async (client) => {
      const key = `rl:${client}`;
      const [, count] = await run([
        ["SET", key, "0", "EX", String(HOUR_S), "NX"],
        ["INCR", key],
      ]);
      return Number(count);
    },
    claim: async (id, hash) => {
      const [, held] = await run([
        ["SET", `s:${id}`, hash, "NX"],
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
  const links = new Map<string, string>();
  const hits = new Map<string, { count: number; end: number }>();
  return {
    hit: async (client) => {
      const cur = hits.get(client);
      const now = Date.now();
      const next =
        cur === undefined || cur.end <= now
          ? { count: 1, end: now + HOUR_S * 1000 }
          : { count: cur.count + 1, end: cur.end };
      hits.set(client, next);
      return next.count;
    },
    claim: async (id, hash) => {
      const held = links.get(id);
      if (held !== undefined) return held;
      links.set(id, hash);
      return hash;
    },
    get: async (id) => links.get(id) ?? null,
  };
}

/** The Vercel Edge entry. The Upstash integration sets both variables. */
export default function (request: Request): Promise<Response> {
  const { KV_REST_API_URL: url, KV_REST_API_TOKEN: token } = process.env;
  if (!url || !token) return Promise.resolve(reply(503, "short links are off"));
  return handleShortLink(request, upstashStore(url, token));
}
