// Compact self-contained URL hash codec (`#r=` Strudel pre-dictionary + deflate-raw,
// backwards-compatible with `#z=` deflate-raw and legacy Strudel `#base64`).
// Loaded lazily via studio-tools.ts (0 first-load bytes on visits without a share hash).

const SHARE_DICT = [
  ".superimpose(",
  "._pianoroll()",
  "._punchcard()",
  "._spectrum()",
  ".degradeBy(",
  ".roomsize(",
  ".voicing()",
  "._scope()",
  "register(",
  "supersaw",
  "sawtooth",
  "triangle",
  ".release(",
  ".attack(",
  ".detune(",
  ".spread(",
  ".unison(",
  ".struct(",
  ".delay(",
  ".range(",
  ".scale(",
  ".bjork(",
  ".every(",
  ".orbit(",
  ".color(",
  ".speed(",
  ".crush(",
  ".shape(",
  ".vowel(",
  "setcps(",
  "setcpm(",
  'chord("',
  ".mask(",
  ".gain(",
  ".clip(",
  ".room(",
  ".slow(",
  ".fast(",
  ".bank(",
  ".lpf(",
  ".hpf(",
  ".lpq(",
  ".lpe(",
  ".dec(",
  ".pan(",
  ".jux(",
  ".fmi(",
  ".fmh(",
  'note("',
  "stack(",
  "rand.",
  "sine.",
  "x => ",
  '.s("',
  's("',
  "$: ",
  "cat(",
  ".fm(",
];

function preCompressBytes(raw: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < raw.length) {
    const b = raw[i];
    if (b >= 0x80) {
      out.push(0xff, b);
      i += 1;
      continue;
    }
    let matched = -1;
    for (let d = 0; d < SHARE_DICT.length; d += 1) {
      const tok = SHARE_DICT[d];
      if (tok.charCodeAt(0) !== b || i + tok.length > raw.length) continue;
      let ok = true;
      for (let k = 1; k < tok.length; k += 1) {
        if (raw[i + k] !== tok.charCodeAt(k)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matched = d;
        break;
      }
    }
    if (matched >= 0) {
      out.push(0x80 + matched);
      i += SHARE_DICT[matched].length;
    } else {
      out.push(b);
      i += 1;
    }
  }
  return new Uint8Array(out);
}

const MAX_SHARE_DECODE_BYTES = 512 * 1024;

function expandCompressedBytes(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === 0xff) {
      if (i + 1 >= bytes.length) throw new Error("truncated escape");
      out.push(bytes[++i]);
    } else if (b >= 0x80) {
      const idx = b - 0x80;
      if (idx >= SHARE_DICT.length) throw new Error("invalid share opcode");
      const tok = SHARE_DICT[idx];
      for (let k = 0; k < tok.length; k += 1) out.push(tok.charCodeAt(k));
    } else {
      out.push(b);
    }
    if (out.length > MAX_SHARE_DECODE_BYTES) throw new Error("share score too large");
  }
  return new Uint8Array(out);
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

const toBase64Url = (bytes: Uint8Array): string =>
  toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

/** Reads base64, also in the alphabet of a URL. */
export function fromBase64(str: string): Uint8Array {
  const unpadded = str.replace(/=+$/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (unpadded.length % 4 === 1) throw new Error("invalid base64 length");
  const pad = unpadded.length % 4 === 0 ? "" : "====".slice(unpadded.length % 4);
  const bin = atob(unpadded + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function readStreamBounded(
  readable: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("share payload exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return out;
}

async function runTransform(
  transform: CompressionStream | DecompressionStream,
  input: Uint8Array,
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  const [out] = await Promise.all([
    readStreamBounded(transform.readable, MAX_SHARE_DECODE_BYTES),
    (async () => {
      await writer.write(input as BufferSource);
      await writer.close();
    })(),
  ]);
  return out;
}

export async function encodeScoreHash(text: string): Promise<string> {
  const raw = new TextEncoder().encode(text);
  if (typeof CompressionStream !== "undefined") {
    const pre = preCompressBytes(raw);
    const compressed = await runTransform(new CompressionStream("deflate-raw"), pre);
    return `#r=${toBase64Url(compressed)}`;
  }
  return `#${toBase64Url(raw)}`;
}

/** Encodes a score into the standard `#z=<deflate-raw-base64url>` share hash accepted by app.rustel.cc. */
export async function encodeScoreZHash(text: string): Promise<string> {
  const raw = new TextEncoder().encode(text);
  if (typeof CompressionStream !== "undefined") {
    const compressed = await runTransform(new CompressionStream("deflate-raw"), raw);
    return `#z=${toBase64Url(compressed)}`;
  }
  return `#${toBase64Url(raw)}`;
}

export async function decodeScoreHash(hash: string): Promise<string | null> {
  if (!hash || hash.length < 2) return null;
  const body = hash.slice(1);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    if (body.startsWith("code=")) {
      return decodeURIComponent(body.slice(5));
    }
    if (
      (body.startsWith("r=") || body.startsWith("z=")) &&
      typeof DecompressionStream !== "undefined"
    ) {
      const bytes = fromBase64(body.slice(2));
      const inflated = await runTransform(new DecompressionStream("deflate-raw"), bytes);
      const finalBytes = body.startsWith("r=") ? expandCompressedBytes(inflated) : inflated;
      return decoder.decode(finalBytes);
    }
    const bytes = fromBase64(decodeURIComponent(body));
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}
