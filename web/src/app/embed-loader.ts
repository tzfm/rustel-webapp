// Zero-dependency `<rustel-embed>` custom element loader (`/embed.js`).
// Mounts `/embed` iframes with `allow="autoplay; cross-origin-isolated"`, auto-resizes
// from `rustel-embed:resize` messages, and ensures only one embed plays at a time.

const DEFAULT_ORIGIN: string =
  typeof __APP_ORIGIN__ === "string" ? __APP_ORIGIN__ : "https://app.rustel.cc";
const MAX_HASH_CHARS = 4096;
const MIN_HEIGHT = 88;
const MAX_HEIGHT = 2400;

/** Trims leading/trailing empty lines and strips common leading indentation from inline HTML blocks. */
export function dedentEmbedCode(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length === 0) return "";
  let minIndent = Number.POSITIVE_INFINITY;
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    if (ln.trim() === "") continue;
    const m = /^[ \t]*/.exec(ln);
    const n = m ? m[0].length : 0;
    if (n < minIndent) minIndent = n;
  }
  if (!Number.isFinite(minIndent) || minIndent === 0) return lines.join("\n");
  return lines.map((ln) => (ln.trim() === "" ? "" : ln.slice(minIndent))).join("\n");
}

/** Parses the `autoeval` attribute (defaults to `true` when omitted or empty). */
export function parseAutoEvalAttr(val: string | null): boolean {
  if (val === null) return true;
  const low = val.trim().toLowerCase();
  return low !== "0" && low !== "false" && low !== "off";
}

/** Normalizes a `height` attribute (`"240"` or `"240px"`) to a clamped CSS px string, or null. */
export function normalizeHeightAttr(val: string | null): string | null {
  if (val === null || val.trim() === "") return null;
  const m = /^\s*(\d+(?:\.\d+)?)(?:px)?\s*$/i.exec(val);
  if (!m) return null;
  const px = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(Number(m[1]))));
  return `${px}px`;
}

/** Builds the `/embed` iframe URL for the given options. */
export function buildEmbedUrl(opts: {
  origin: string;
  id: string;
  autoeval: boolean;
  theme: string;
  lang?: string;
  code: string;
}): { url: string; inlineInHash: boolean } {
  const base = opts.origin.replace(/\/+$/, "");
  const q = new URLSearchParams();
  q.set("autoeval", opts.autoeval ? "1" : "0");
  if (opts.theme === "light") q.set("theme", "light");
  const normLang = opts.lang?.trim().toLowerCase();
  if (normLang === "tidal" || normLang === "mondo" || normLang === "mini") {
    q.set("lang", normLang);
  }
  q.set("id", opts.id);
  const encoded = opts.code ? encodeURIComponent(opts.code) : "";
  const inlineInHash = encoded.length > 0 && encoded.length <= MAX_HASH_CHARS;
  const hash = inlineInHash ? `#code=${encoded}` : "";
  return { url: `${base}/embed?${q.toString()}${hash}`, inlineInHash };
}

function detectScriptOrigin(): string {
  if (typeof document !== "undefined") {
    const cur = document.currentScript as HTMLScriptElement | null;
    if (cur?.src) {
      try {
        return new URL(cur.src).origin;
      } catch {}
    }
  }
  return DEFAULT_ORIGIN;
}

const SCRIPT_ORIGIN = detectScriptOrigin();
const BaseElement: typeof HTMLElement =
  typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as unknown as typeof HTMLElement);

let nextEmbedSeq = 1;
const activeEmbeds = new Set<RustelEmbedElement>();
let windowListenerBound = false;

function onWindowMessage(event: MessageEvent): void {
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data !== "object" || typeof data.type !== "string") return;
  if (!data.type.startsWith("rustel-embed:")) return;
  for (const el of activeEmbeds) {
    if (el._matchesSource(event.origin, event.source)) {
      el._handleFrameMessage(data);
      return;
    }
  }
}

function syncGlobalListener(): void {
  if (typeof window === "undefined") return;
  if (activeEmbeds.size > 0 && !windowListenerBound) {
    window.addEventListener("message", onWindowMessage);
    windowListenerBound = true;
  } else if (activeEmbeds.size === 0 && windowListenerBound) {
    window.removeEventListener("message", onWindowMessage);
    windowListenerBound = false;
  }
}

const SHADOW_CSS = `:host{display:block;width:100%;border:1px solid #3a414d;background:#1a1e26;box-sizing:border-box}
:host([theme="light"]){border-color:#d0d7de;background:#ffffff}
iframe{display:block;width:100%;height:var(--rustel-embed-h,148px);border:0;background:transparent}`;

export class RustelEmbedElement extends BaseElement {
  static observedAttributes = ["code", "autoeval", "height", "theme", "lang"];

  private readonly shadow: ShadowRoot;
  private readonly sizeSheet: CSSStyleSheet | null;
  private iframe: HTMLIFrameElement | null = null;
  private embedId = "";
  private embedOrigin = SCRIPT_ORIGIN;
  private frameReady = false;
  private isPlaying = false;
  private lastHeight = 148;
  private initialCode = "";
  private pendingCode: string | null = null;
  private queue: Record<string, unknown>[] = [];
  private mounted = false;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: "open" });
    if (typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in this.shadow) {
      const base = new CSSStyleSheet();
      base.replaceSync(SHADOW_CSS);
      this.sizeSheet = new CSSStyleSheet();
      this.shadow.adoptedStyleSheets = [base, this.sizeSheet];
    } else {
      this.sizeSheet = null;
      const style = document.createElement("style");
      style.textContent = SHADOW_CSS;
      this.shadow.append(style);
    }
  }

  connectedCallback(): void {
    activeEmbeds.add(this);
    syncGlobalListener();
    if (!this.mounted) {
      this.mounted = true;
      // When `<script src="/embed.js">` loads in `<head>`, connectedCallback fires on the
      // opening `<rustel-embed>` tag before the HTML parser appends child text nodes.
      if (!this.hasAttribute("code") && (this.textContent ?? "").trim() === "") {
        const mountWhenReady = () => {
          if (this.isConnected && this.iframe === null) this.mountIframe();
        };
        if (typeof document !== "undefined" && document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", mountWhenReady, { once: true });
        } else {
          queueMicrotask(mountWhenReady);
        }
      } else {
        this.mountIframe();
      }
    }
  }

  disconnectedCallback(): void {
    activeEmbeds.delete(this);
    syncGlobalListener();
    if (this.isPlaying) this.stop();
  }

  attributeChangedCallback(name: string, _oldVal: string | null, newVal: string | null): void {
    if (this.iframe === null) return;
    if (name === "code" && newVal !== null) {
      this.setCode(newVal);
    } else if (name === "autoeval") {
      this.setAutoEval(parseAutoEvalAttr(newVal));
    } else if (name === "height") {
      const fixed = normalizeHeightAttr(newVal);
      if (fixed !== null) this.applyHeight(fixed);
    } else if (name === "lang" && newVal !== null) {
      this.setLang(newVal);
    }
  }

  /** True once the embed iframe has finished mounting and posted `rustel-embed:ready`. */
  get ready(): boolean {
    return this.frameReady;
  }

  /** Last reported content height in pixels from `rustel-embed:resize`. */
  get contentHeight(): number {
    return this.lastHeight;
  }

  /** Evaluates the current pattern inside the embed (boots engine lazily on first call). */
  eval(): void {
    this.postCommand({ type: "rustel-embed:eval" });
  }

  /** Stops playback inside the embed. */
  stop(): void {
    this.isPlaying = false;
    this.removeAttribute("data-playing");
    this.postCommand({ type: "rustel-embed:stop" });
  }

  /** Replaces the pattern code inside the embed editor. */
  setCode(code: string): void {
    this.initialCode = code;
    this.postCommand({ type: "rustel-embed:set-code", code });
  }

  /** Switches score language mode (`strudel`, `tidal`, `mondo`, or `mini`). */
  setLang(lang: string): void {
    this.postCommand({ type: "rustel-embed:set-lang", lang });
  }

  /** Toggles live debounced auto-evaluation while playing. */
  setAutoEval(enabled: boolean): void {
    this.postCommand({ type: "rustel-embed:set-autoeval", enabled });
  }

  /** @internal */
  _matchesSource(origin: string, source: MessageEventSource | null): boolean {
    return (
      this.iframe !== null && origin === this.embedOrigin && source === this.iframe.contentWindow
    );
  }

  /** @internal */
  _handleFrameMessage(data: Record<string, unknown>): void {
    const type = String(data.type);
    if (type === "rustel-embed:ready") {
      this.frameReady = true;
      if (this.pendingCode !== null) {
        const code = this.pendingCode;
        this.pendingCode = null;
        this.sendNow({ type: "rustel-embed:set-code", code });
      }
      if (this.queue.length > 0) {
        const items = this.queue;
        this.queue = [];
        for (let i = 0; i < items.length; i += 1) this.sendNow(items[i]);
      }
      this.emitEvent("rustel-ready", data);
    } else if (type === "rustel-embed:playing") {
      this.isPlaying = true;
      this.setAttribute("data-playing", "true");
      // Automatically stop every other playing <rustel-embed> on the page.
      for (const other of activeEmbeds) {
        if (other !== this && other.isPlaying) other.stop();
      }
      this.emitEvent("rustel-playing", data);
    } else if (type === "rustel-embed:stopped") {
      this.isPlaying = false;
      this.removeAttribute("data-playing");
      this.emitEvent("rustel-stopped", data);
    } else if (type === "rustel-embed:error") {
      this.emitEvent("rustel-error", data);
    } else if (type === "rustel-embed:resize") {
      const h = Number(data.height);
      if (Number.isFinite(h)) {
        const clamped = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(h)));
        this.lastHeight = clamped;
        if (normalizeHeightAttr(this.getAttribute("height")) === null) {
          this.applyHeight(`${clamped}px`);
        }
      }
      this.emitEvent("rustel-resize", data);
    }
  }

  private mountIframe(): void {
    const originAttr = this.getAttribute("origin");
    if (originAttr) {
      try {
        const u = new URL(originAttr);
        if (u.protocol === "http:" || u.protocol === "https:") this.embedOrigin = u.origin;
      } catch {}
    }
    this.embedId = this.getAttribute("id") || `rustel-embed-${nextEmbedSeq++}`;
    const codeAttr = this.getAttribute("code");
    this.initialCode = codeAttr !== null ? codeAttr : dedentEmbedCode(this.textContent ?? "");
    const autoeval = parseAutoEvalAttr(this.getAttribute("autoeval"));
    const theme = this.getAttribute("theme") === "light" ? "light" : "dark";
    const lang = this.getAttribute("lang") ?? undefined;
    const fixedH = normalizeHeightAttr(this.getAttribute("height"));

    const { url, inlineInHash } = buildEmbedUrl({
      origin: this.embedOrigin,
      id: this.embedId,
      autoeval,
      theme,
      lang,
      code: this.initialCode,
    });
    if (!inlineInHash && this.initialCode !== "") {
      this.pendingCode = this.initialCode;
    }

    const frame = document.createElement("iframe");
    frame.title = this.getAttribute("title") || "Rustel live code example";
    frame.allow = "autoplay; cross-origin-isolated";
    frame.src = url;
    this.iframe = frame;
    this.shadow.append(frame);
    if (fixedH !== null) this.applyHeight(fixedH);
  }

  private applyHeight(px: string): void {
    if (this.sizeSheet !== null) {
      this.sizeSheet.replaceSync(`:host{--rustel-embed-h:${px}}`);
    } else if (this.iframe !== null) {
      this.iframe.height = px.replace("px", "");
    }
  }

  private postCommand(msg: Record<string, unknown>): void {
    if (this.frameReady) this.sendNow(msg);
    else this.queue.push(msg);
  }

  private sendNow(msg: Record<string, unknown>): void {
    this.iframe?.contentWindow?.postMessage(msg, this.embedOrigin);
  }

  private emitEvent(name: string, detail: Record<string, unknown>): void {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }
}

if (typeof customElements !== "undefined" && !customElements.get("rustel-embed")) {
  customElements.define("rustel-embed", RustelEmbedElement);
}
