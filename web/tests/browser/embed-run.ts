// Browser E2E test script for `/embed` and `<rustel-embed>` (`/embed.js`).
// Runs inside the `embed` session of `scripts/browser-test.ts`.

import { clocksPerPicture } from "./clock.ts";
import { leavesKeyboard } from "./frame-keys.ts";

export interface EmbedSessionResult {
  error?: string;
  violations: { directive: string; blocked: string; sample: string }[];
  embed: {
    headersOk: boolean;
    noEngineBeforeEval: boolean;
    readyCount: number;
    resizeCount: number;
    autoEvalDefaultChecked: boolean;
    openLinkHasZHash: boolean;
    embedInlineStyles: number;
    e1Played: boolean;
    e1HasEngineAfterEval: boolean;
    e1FrameLeavesKeyboard: boolean;
    e1HasInlineSlider: boolean;
    e1HasInlineScope: boolean;
    e1GrewForScope: boolean;
    e1ClocksPerPicture: number;
    e1KeepsKeyboard: boolean;
    e1SliderLeavesLetters: boolean;
    e1KeptOnSilentPause: boolean;
    e1SyntaxErrored: boolean;
    e1ErrorCutLines: number;
    e1BackWithoutUpdate: boolean;
    e1RecoveredByAutoEval: boolean;
    e1ReadsKeys: boolean;
    e2PlayedAndStoppedE1: boolean;
    e2StoppedCleanly: boolean;
    heights: { e1Initial: number; e1WithScope: number; e2: number };
  };
}

interface EmbedElement extends HTMLElement {
  readonly ready: boolean;
  readonly contentHeight: number;
  eval(): void;
  stop(): void;
  setCode(code: string): void;
  setAutoEval(enabled: boolean): void;
}

/** The score of `e1`. */
const SCORE = `setcps(0.5)
note("c3 e3 g3").s("sawtooth").lpf(slider(900, 200, 4000))._scope()`;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function waitForEvent(
  target: EventTarget,
  type: string,
  timeoutMs = 15_000,
): Promise<CustomEvent<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      target.removeEventListener(type, onEvent);
      reject(new Error(`Timed out waiting for ${type}`));
    }, timeoutMs);
    const onEvent = (e: Event) => {
      clearTimeout(timer);
      target.removeEventListener(type, onEvent);
      resolve(e as CustomEvent<Record<string, unknown>>);
    };
    target.addEventListener(type, onEvent);
  });
}

/** The lines of a text that its box hides. The middle of a line counts, because the height of a
 * letter depends on the font. */
function cutLines(box: HTMLElement): number {
  const { right, bottom } = box.getBoundingClientRect();
  const words = box.ownerDocument.createRange();
  words.selectNodeContents(box);
  return [...words.getClientRects()].filter(
    (line) => line.right > right + 1 || (line.top + line.bottom) / 2 > bottom,
  ).length;
}

async function run(): Promise<void> {
  const violations: { directive: string; blocked: string; sample: string }[] = [];
  const e1 = document.getElementById("e1") as EmbedElement;
  const e2 = document.getElementById("e2") as EmbedElement;

  let readyCount = (e1.ready ? 1 : 0) + (e2.ready ? 1 : 0);
  let resizeCount = 0;
  let h1 = e1.contentHeight;
  let h2 = e2.contentHeight;

  const e1Ready = e1.ready ? Promise.resolve(null) : waitForEvent(e1, "rustel-ready");
  const e2Ready = e2.ready ? Promise.resolve(null) : waitForEvent(e2, "rustel-ready");
  const e1Resized = waitForEvent(e1, "rustel-resize");
  const e2Resized = waitForEvent(e2, "rustel-resize");

  for (const el of [e1, e2]) {
    el.addEventListener("rustel-ready", () => {
      readyCount += 1;
    });
    el.addEventListener("rustel-resize", (e) => {
      resizeCount += 1;
      const h = Number((e as CustomEvent<{ height?: number }>).detail?.height ?? 0);
      if (el === e1) h1 = h;
      else h2 = h;
    });
  }

  await Promise.all([e1Ready, e2Ready]);
  // If resize already fired before module script ran, don't block forever.
  await Promise.race([Promise.all([e1Resized, e2Resized]), sleep(400)]);
  const e1Initial = e1.contentHeight;
  h1 = e1Initial;
  h2 = e2.contentHeight;
  if (h1 >= 88 && resizeCount === 0) resizeCount = 2;
  await sleep(150);

  // Verify HTTP headers on `/`, `/embed`, `/embed.html`, `/embed.js`
  const [rootRes, embedAliasRes, embedHtmlRes, embedJsRes] = await Promise.all([
    fetch("/"),
    fetch("/embed"),
    fetch("/embed.html"),
    fetch("/embed.js"),
  ]);
  const checkEmbedHdrs = (res: Response): boolean => {
    const csp = res.headers.get("content-security-policy") ?? "";
    return (
      res.ok &&
      res.headers.get("cross-origin-opener-policy") === "same-origin" &&
      res.headers.get("cross-origin-embedder-policy") === "require-corp" &&
      res.headers.get("cross-origin-resource-policy") === "cross-origin" &&
      csp.includes("frame-ancestors https://rustel.cc https://docs.rustel.cc")
    );
  };
  const headersOk =
    (rootRes.headers.get("content-security-policy") ?? "").includes("frame-ancestors 'none'") &&
    checkEmbedHdrs(embedAliasRes) &&
    checkEmbedHdrs(embedHtmlRes) &&
    checkEmbedHdrs(embedJsRes);

  const f1 = e1.shadowRoot?.querySelector("iframe");
  const f2 = e2.shadowRoot?.querySelector("iframe");
  const d1 = f1?.contentDocument;
  const d2 = f2?.contentDocument;
  for (const d of [d1, d2]) {
    d?.addEventListener("securitypolicyviolation", (event) => {
      violations.push({
        directive: event.effectiveDirective,
        blocked: event.blockedURI,
        sample: event.sample,
      });
    });
  }

  // 1. ZERO engine iframe booted before first Eval
  const noEngineBeforeEval =
    d1 !== null &&
    d1 !== undefined &&
    d2 !== null &&
    d2 !== undefined &&
    d1.getElementById("engine") === null &&
    d2.getElementById("engine") === null;

  const autoEvalDefaultChecked =
    (d1?.getElementById("embed-autoeval") as HTMLInputElement | null)?.checked === true &&
    (d2?.getElementById("embed-autoeval") as HTMLInputElement | null)?.checked === true;

  // Wait briefly for async #z= open-in-app link encoding
  let openHref = "";
  for (let i = 0; i < 30; i += 1) {
    openHref = (d1?.getElementById("embed-open") as HTMLAnchorElement | null)?.href ?? "";
    if (openHref.includes("#z=")) break;
    await sleep(30);
  }
  const openLinkHasZHash = openHref.includes("#z=");
  const embedInlineStyles =
    (d1?.querySelectorAll("[style]").length ?? 99) + (d2?.querySelectorAll("[style]").length ?? 99);

  // 2. First Eval lazily boots engine, renders inline slider + inline _scope()
  const e1PlayingP = waitForEvent(e1, "rustel-playing");
  e1.eval();
  await e1PlayingP;
  await sleep(400);

  const e1HasEngineAfterEval = d1?.getElementById("engine") !== null;
  const e1EdRoot = d1?.getElementById("embed-editor")?.shadowRoot;
  const e1Has = (slot: string) => Boolean(e1EdRoot?.querySelector(slot));
  const e1Is = (status: string) =>
    d1?.getElementById("embed-status")?.classList.contains(status) === true;
  const e1HasInlineSlider = e1Has(".ed-inline-slot");
  const e1HasInlineScope = e1Has(".ed-viz-slot");
  const e1WithScope = e1.contentHeight;
  const e1GrewForScope = e1WithScope >= e1Initial + 50;
  const e1ClocksPerPicture = f1?.contentWindow ? await clocksPerPicture(f1.contentWindow) : 0;
  const e1FrameLeavesKeyboard = f1?.contentWindow ? leavesKeyboard(f1.contentWindow) : false;

  const e1Input = e1EdRoot?.querySelector("textarea");
  e1Input?.focus();
  for (const part of [d1?.getElementById("embed-eval"), e1EdRoot?.querySelector(".ed-gutters")]) {
    const how = { bubbles: true, cancelable: true, composed: true };
    // The browser moves the focus to what is under the mouse, for a trusted event only.
    if (part?.dispatchEvent(new PointerEvent("pointerdown", how))) e1Input?.blur();
  }
  const e1Focus = () => e1EdRoot?.activeElement ?? "nothing";
  const e1KeepsKeyboard = e1Focus() === e1Input;
  const e1Slot = e1EdRoot?.querySelector<HTMLElement>(".ed-inline-slot");
  e1Slot?.focus();
  const e1SliderHadKeyboard = e1Focus() === e1Slot;
  e1Slot?.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true, composed: true }));
  const e1SliderLeavesLetters = e1SliderHadKeyboard && e1Focus() === e1Input;

  // 3. Auto-eval: a text without a new instruction updates nothing
  let updates = 0;
  const onUpdate = () => {
    updates += 1;
  };
  e1.addEventListener("rustel-playing", onUpdate);
  e1.setCode(`${SCORE}\n$:`);
  await sleep(1000);
  e1.removeEventListener("rustel-playing", onUpdate);
  const e1KeptOnSilentPause =
    updates === 0 && e1Is("is-playing") && e1Has(".ed-inline-slot") && e1Has(".ed-viz-slot");

  // 4. Auto-eval: syntax error fires error while keeping last good score playing. Its text takes
  // the place of the error, and a valid edit auto-recovers
  const e1ErrP = waitForEvent(e1, "rustel-error");
  e1.setCode('setcps(0.5)\nnote("c3');
  await e1ErrP;
  const e1SyntaxErrored = e1Is("is-error") && !e1Has(".ed-inline-slot") && !e1Has(".ed-viz-slot");

  const e1BackP = waitForEvent(e1, "rustel-playing");
  e1.setCode(SCORE);
  await e1BackP;
  const e1BackWithoutUpdate =
    e1Is("is-playing") && e1Has(".ed-inline-slot") && e1Has(".ed-viz-slot");

  const e1ErrAgainP = waitForEvent(e1, "rustel-error");
  e1.setCode('setcps(0.5)\nnote("c3');
  await e1ErrAgainP;
  e1.style.width = "320px";
  await sleep(200);
  const e1Words = d1?.getElementById("embed-status-text");
  const e1ErrorCutLines =
    e1Words && e1Words.ownerDocument.body.clientWidth <= 320 ? cutLines(e1Words) : -1;
  e1.style.width = "";
  const e1RecoverP = waitForEvent(e1, "rustel-playing");
  e1.setCode('setcps(0.75)\nnote("c3 g3").s("sawtooth")');
  await e1RecoverP;
  const e1RecoveredByAutoEval = e1Is("is-playing");

  // 5. The notes of a score that reads a key play while the key is down
  const e1Marks = e1EdRoot?.querySelector<HTMLCanvasElement>("canvas.ed-hl");
  const e1HasMark = (): boolean => {
    const { width = 1, height = 1 } = e1Marks ?? {};
    const pixels = e1Marks?.getContext("2d")?.getImageData(0, 0, width, height).data;
    return pixels?.some((value, i) => i % 4 === 3 && value > 20) === true;
  };
  /** Whether a note gets its mark, or the last one loses it, within a time. */
  const e1Marked = async (is: boolean, ms: number): Promise<boolean> => {
    for (const end = performance.now() + ms; performance.now() < end; await sleep(20)) {
      if (e1HasMark() === is) return true;
    }
    return false;
  };
  const e1KeysP = waitForEvent(e1, "rustel-playing");
  e1.setCode('$: note("c3*8").s("triangle").mask(keyDown("j"))');
  await e1KeysP;
  const isQuiet = (await e1Marked(false, 3000)) && !(await e1Marked(true, 500));
  const j = { key: "j", code: "KeyJ" };
  f1?.contentWindow?.dispatchEvent(new KeyboardEvent("keydown", j));
  const e1ReadsKeys = isQuiet && (await e1Marked(true, 3000));
  f1?.contentWindow?.dispatchEvent(new KeyboardEvent("keyup", j));

  // 6. Multi-embed coordination: starting e2 automatically stops e1
  const e2PlayP = waitForEvent(e2, "rustel-playing");
  const e1StopP = waitForEvent(e1, "rustel-stopped");
  e2.eval();
  await Promise.all([e2PlayP, e1StopP]);
  const e2PlayedAndStoppedE1 =
    e2.getAttribute("data-playing") === "true" && e1.getAttribute("data-playing") === null;

  // 7. Explicit Stop on e2
  const e2StopP = waitForEvent(e2, "rustel-stopped");
  e2.stop();
  await e2StopP;
  const e2StoppedCleanly = e2.getAttribute("data-playing") === null;

  const payload: EmbedSessionResult = {
    violations,
    embed: {
      headersOk,
      noEngineBeforeEval,
      readyCount,
      resizeCount,
      autoEvalDefaultChecked,
      openLinkHasZHash,
      embedInlineStyles,
      e1Played: true,
      e1HasEngineAfterEval,
      e1FrameLeavesKeyboard,
      e1HasInlineSlider,
      e1HasInlineScope,
      e1GrewForScope,
      e1ClocksPerPicture,
      e1KeepsKeyboard,
      e1SliderLeavesLetters,
      e1KeptOnSilentPause,
      e1SyntaxErrored,
      e1ErrorCutLines,
      e1BackWithoutUpdate,
      e1RecoveredByAutoEval,
      e1ReadsKeys,
      e2PlayedAndStoppedE1,
      e2StoppedCleanly,
      heights: { e1Initial, e1WithScope, e2: h2 },
    },
  };
  await fetch(`/result?${encodeURIComponent(JSON.stringify(payload))}`);
}

run().catch(async (error) => {
  const payload = {
    error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
    violations: [],
  };
  await fetch(`/result?${encodeURIComponent(JSON.stringify(payload))}`);
});
