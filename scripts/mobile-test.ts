// Real mobile + tablet + touch browser test suite using Playwright (WebKit iOS/iPadOS + Chromium Android).
// Tests iPhone 15, iPhone SE, iPhone 15 Landscape, iPad Pro 11 (portrait & landscape), Pixel 7,
// Galaxy Tab S9, and Desktop parity checks.
//
// Usage:
//   node scripts/mobile-test.ts
//   node scripts/mobile-test.ts --screenshots /tmp/mobile-shots
//   node scripts/mobile-test.ts --device iphone15

import { execSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { bundle } from "./build.ts";
import { serve } from "./serve.ts";

interface PwModule {
  webkit: { launch(opts?: Record<string, unknown>): Promise<PwBrowser> };
  chromium: { launch(opts?: Record<string, unknown>): Promise<PwBrowser> };
  devices: Record<string, Record<string, unknown>>;
}

interface PwBrowser {
  newContext(opts?: Record<string, unknown>): Promise<PwContext>;
  close(): Promise<void>;
}

interface PwContext {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}

interface PwLocator {
  first(): PwLocator;
  nth(i: number): PwLocator;
  count(): Promise<number>;
  isEnabled(): Promise<boolean>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  tap(opts?: Record<string, unknown>): Promise<void>;
  click(opts?: Record<string, unknown>): Promise<void>;
  fill(value: string): Promise<void>;
}

interface PwPage {
  on(event: string, fn: (...args: unknown[]) => void): void;
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  reload(opts?: Record<string, unknown>): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  waitForFunction<A>(fn: (arg: A) => boolean, arg: A, opts: { timeout: number }): Promise<unknown>;
  screenshot(opts: { path: string }): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  locator(sel: string, opts?: Record<string, unknown>): PwLocator;
  touchscreen: { tap(x: number, y: number): Promise<void> };
  mouse: {
    click(x: number, y: number): Promise<void>;
    dblclick(x: number, y: number): Promise<void>;
  };
  keyboard: { press(key: string): Promise<void>; type(text: string): Promise<void> };
  evaluate<T, A = undefined>(fn: (arg: A) => T | Promise<T>, arg?: A): Promise<T>;
}

async function loadPlaywright(): Promise<PwModule> {
  const candidates: string[] = [];
  const req = createRequire(import.meta.url);
  for (const name of ["playwright", "playwright-core"]) {
    try {
      candidates.push(req.resolve(name));
    } catch {}
  }
  try {
    const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
    for (const rel of ["playwright/index.mjs", "playwright-core/index.mjs"]) {
      const p = join(globalRoot, rel);
      if (existsSync(p)) candidates.push(p);
    }
  } catch {}
  for (const c of candidates) {
    try {
      return (await import(pathToFileURL(c).href)) as PwModule;
    } catch {}
  }
  throw new Error(
    "Playwright not found. Install it once with:\n  npm install -g playwright && playwright install webkit chromium",
  );
}

interface CheckResult {
  name: string;
  ok: boolean;
  detail?: string;
}

// A built-in synth with reverb keeps this test independent of sample downloads.
const EXAMPLE = '[data-ex-preview="music-parts-basslines-detuned"]';

const { values } = parseArgs({
  options: {
    screenshots: { type: "string" },
    device: { type: "string" },
  },
});

const shotDir = values.screenshots ? resolve(values.screenshots) : null;
if (shotDir) mkdirSync(shotDir, { recursive: true });
const filter = values.device?.toLowerCase() ?? "";

async function maybeShot(page: PwPage, name: string): Promise<void> {
  if (shotDir) await page.screenshot({ path: join(shotDir, `${name}.png`) });
}

async function tapCenter(page: PwPage, locator: PwLocator): Promise<void> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Element has no bounding box");
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

async function clickCenter(page: PwPage, locator: PwLocator): Promise<void> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Element has no bounding box");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function setEditorText(page: PwPage, text: string, selEnd?: number): Promise<void> {
  await page.evaluate(
    ({ t, s }) => {
      const root = document.getElementById("editor")?.shadowRoot;
      const ta = root?.querySelector<HTMLTextAreaElement>(".ed-input");
      if (!ta) throw new Error("Editor textarea not found");
      ta.focus();
      ta.value = t;
      const pos = s ?? t.length;
      ta.selectionStart = pos;
      ta.selectionEnd = pos;
      ta.dispatchEvent(new InputEvent("input", { bubbles: true }));
    },
    { t: text, s: selEnd },
  );
}

async function runMobileProfile(
  pw: PwModule,
  appOrigin: string,
  profile: { id: string; engine: "webkit" | "chromium"; device: string },
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const check = (name: string, ok: boolean, detail?: string) => {
    checks.push({ name, ok, detail });
  };

  const launchOpts =
    profile.engine === "chromium"
      ? { args: ["--mute-audio", "--autoplay-policy=no-user-gesture-required"] }
      : {};
  const browser = await pw[profile.engine].launch(launchOpts);
  try {
    const ctx = await browser.newContext({
      ...pw.devices[profile.device],
      // At another scale, Chromium sends a tap on the engine frame to the wrong place.
      ...(profile.engine === "chromium" ? { deviceScaleFactor: 1 } : {}),
    });
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await page.goto(appOrigin, { waitUntil: "networkidle" });
    await page.waitForTimeout(700);

    // 1. Initial layout, zero horizontal overflow, zero inline styles, touch mode, rail containment
    // Check inline styles BEFORE page.screenshot() (Playwright screenshot stabilization adds style="" on file inputs).
    const boot = await page.evaluate(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const doc = document.documentElement;
      const rail = document.getElementById("activity-rail")?.getBoundingClientRect();
      const mobBar = document.getElementById("mobile-bar")?.getBoundingClientRect();
      const footer = document.getElementById("studio-footer")?.getBoundingClientRect();
      const root = document.getElementById("editor")?.shadowRoot;
      const edRoot = root?.querySelector(".ed-root");
      const ta = root?.querySelector(".ed-input");
      const fontSize = ta ? Number.parseFloat(getComputedStyle(ta).fontSize) : 0;
      const railOverlapMob =
        rail && mobBar ? rail.bottom > mobBar.top + 1 && rail.left < mobBar.right : false;
      const railOverlapFooter = rail && footer ? rail.bottom > footer.top + 1 : false;
      const paneActs = [...document.querySelectorAll<HTMLElement>(".pane-act")]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0);
      const paneActMin =
        paneActs.length > 0
          ? Math.min(...paneActs.map((r) => Math.min(Math.round(r.width), Math.round(r.height))))
          : 0;
      const splitBtnsVisible = [
        ...document.querySelectorAll<HTMLElement>('.pane-act-split, [data-rail="split"]'),
      ].filter((el) => el.getBoundingClientRect().width > 0).length;
      const playMobBtn = document.querySelector<HTMLButtonElement>('#mobile-bar [data-mb="play"]');
      const stopMobBtn = document.querySelector<HTMLButtonElement>('#mobile-bar [data-mb="stop"]');
      const autoBtn = document.querySelector<HTMLButtonElement>('[data-mb="auto"]');
      const wrapBtn = document.querySelector<HTMLButtonElement>('[data-mb="wrap"]');
      const fmtBtn = document.querySelector<HTMLButtonElement>('[data-mb="fmt"]');
      const playMobRect = playMobBtn?.getBoundingClientRect();
      const stopMobRect = stopMobBtn?.getBoundingClientRect();
      const autoRect = autoBtn?.getBoundingClientRect();
      const fmtRect = fmtBtn?.getBoundingClientRect();
      const audioChipEl = document.getElementById("audio-chip");
      const htmlCs = getComputedStyle(document.documentElement);
      const bodyCs = getComputedStyle(document.body);
      const masterH = Math.round(
        document.getElementById("master-canvas")?.getBoundingClientRect().height ?? 0,
      );
      const chipLinks = [...document.querySelectorAll<HTMLElement>(".chip-link")]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0);
      const chipMinH =
        chipLinks.length > 0 ? Math.min(...chipLinks.map((r) => Math.round(r.height))) : 24;
      return {
        vw,
        vh,
        overflowX: doc.scrollWidth > doc.clientWidth + 1,
        scrollW: doc.scrollWidth,
        clientW: doc.clientWidth,
        inlineStyles: document.querySelectorAll('[style]:not(input[type="file"])').length,
        touchMode: edRoot?.classList.contains("ed-touch") ?? false,
        fontSize,
        mobBarVisible: Boolean(mobBar && mobBar.height >= 36),
        railOverlapMob,
        railOverlapFooter,
        paneActMin,
        splitBtnsVisible,
        minimapOn: edRoot?.classList.contains("ed-has-minimap") ?? false,
        wordWrapOn: edRoot?.classList.contains("ed-wrap") ?? false,
        playMobVis: Boolean(
          playMobRect &&
            playMobRect.width >= 48 &&
            playMobRect.height >= 28 &&
            playMobRect.right <= vw + 1 &&
            playMobBtn?.textContent?.trim() === "▶ play",
        ),
        stopMobVis: Boolean(
          stopMobRect &&
            stopMobRect.width >= 28 &&
            stopMobRect.height >= 28 &&
            stopMobRect.right <= vw + 1 &&
            stopMobBtn?.disabled === true,
        ),
        autoBtnVis: Boolean(
          autoRect &&
            autoRect.width >= 30 &&
            autoRect.right <= vw + 1 &&
            autoBtn?.getAttribute("aria-pressed") === "true",
        ),
        wrapBtnAbsent: wrapBtn === null,
        fmtBtnVis: Boolean(
          fmtRect &&
            fmtRect.width >= 30 &&
            // The smallest phone scrolls to it.
            fmtRect.right <= Math.max(vw, 345) + 1 &&
            fmtBtn?.getAttribute("aria-label") === "Format score",
        ),
        audioChipVis: Boolean(audioChipEl && !audioChipEl.hidden),
        badgeRight: document.getElementById("problem-badge")?.getBoundingClientRect().right ?? 999,
        noPullRefresh:
          htmlCs.overscrollBehaviorY === "none" &&
          bodyCs.overscrollBehaviorY === "none" &&
          htmlCs.overflowY === "hidden",
        masterH,
        chipMinH,
      };
    });
    await maybeShot(page, `${profile.id}-01-initial`);
    check("no horizontal overflow", !boot.overflowX, `${boot.scrollW}/${boot.clientW}`);
    check("zero inline [style] attributes", boot.inlineStyles === 0, `count=${boot.inlineStyles}`);
    check("touch editor mode active (>=16px font)", boot.touchMode && boot.fontSize >= 16);
    check(
      "mobile defaults enable wrap, hide minimap & wrap btn, show audio chip, lock pull-to-refresh, and expose pinned play/stop + auto and fmt",
      !boot.minimapOn &&
        boot.wordWrapOn &&
        boot.playMobVis &&
        boot.stopMobVis &&
        boot.autoBtnVis &&
        boot.wrapBtnAbsent &&
        boot.fmtBtnVis &&
        boot.audioChipVis &&
        boot.noPullRefresh,
      JSON.stringify({
        minimapOn: boot.minimapOn,
        wordWrapOn: boot.wordWrapOn,
        playMobVis: boot.playMobVis,
        stopMobVis: boot.stopMobVis,
        autoBtnVis: boot.autoBtnVis,
        wrapBtnAbsent: boot.wrapBtnAbsent,
        fmtBtnVis: boot.fmtBtnVis,
        audioChipVis: boot.audioChipVis,
        noPullRefresh: boot.noPullRefresh,
      }),
    );
    check("the header shows the whole badge", boot.badgeRight <= boot.vw, `${boot.badgeRight}`);
    // A letter of an iPhone is 0.618 em wide. The test computer can have a narrower font.
    const tempo = await page.evaluate(() => {
      const pen = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
      pen.font = `100px ${getComputedStyle(document.body).fontFamily}`;
      const more = 0.618 - pen.measureText("m").width / 100;
      const wide = new CSSStyleSheet();
      wide.replaceSync(`* { letter-spacing: ${more}em !important; }`);
      const sheets = [...document.adoptedStyleSheets];
      document.adoptedStyleSheets = [...sheets, wide];
      const { clientWidth, scrollWidth } = document.getElementById("tempo") as HTMLElement;
      document.adoptedStyleSheets = sheets;
      return { has: clientWidth, needs: scrollWidth };
    });
    if (boot.vw < 520) {
      check(
        "the header shows the whole tempo, also with the letters of an iPhone",
        tempo.needs <= tempo.has,
        JSON.stringify(tempo),
      );
    }
    if (boot.vw <= 640 || boot.vh <= 480) {
      check(
        "small phones hide desktop split-pane buttons in tabbar and rail",
        boot.splitBtnsVisible === 0,
        `visible=${boot.splitBtnsVisible}`,
      );
    }
    check("mobile bar visible", boot.mobBarVisible);
    check(
      "activity rail does not overlap mobile bar or footer",
      !boot.railOverlapMob && !boot.railOverlapFooter,
    );
    check(
      "pane actions (>=28px), master fader (>=20px), and footer chips (>=24px) are touch-sized",
      boot.paneActMin >= 28 && boot.masterH >= 20 && boot.chipMinH >= 24,
      `paneAct=${boot.paneActMin} masterH=${boot.masterH} chipH=${boot.chipMinH}`,
    );

    // 2. Top menu bar opens visible, unclipped dropdowns (previously broken by overflow-x:auto!)
    await tapCenter(page, page.locator(".menu-trigger").first());
    await page.waitForTimeout(250);
    await maybeShot(page, `${profile.id}-02-menu-open`);
    const menuCheck = await page.evaluate(() => {
      const p = document.querySelector(".menu-popup");
      if (!p) return null;
      const r = p.getBoundingClientRect();
      return {
        left: Math.round(r.left),
        right: Math.round(r.right),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        w: Math.round(r.width),
        h: Math.round(r.height),
        vw: window.innerWidth,
        vh: window.innerHeight,
        items: p.querySelectorAll(".menu-item").length,
      };
    });
    check(
      "top menu popup visible and inside viewport",
      Boolean(
        menuCheck &&
          menuCheck.h >= 80 &&
          menuCheck.left >= 0 &&
          menuCheck.right <= menuCheck.vw + 1 &&
          menuCheck.bottom <= menuCheck.vh + 1 &&
          menuCheck.items >= 5,
      ),
      JSON.stringify(menuCheck),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);

    // 3. Single-drawer discipline on portrait phones: side + bottom never crush/cover editor
    if (boot.vw <= 760) {
      await tapCenter(page, page.locator('[data-rail="reference"]'));
      await page.waitForTimeout(350);
      await tapCenter(page, page.locator('[data-rail="mixer"]'));
      await page.waitForTimeout(350);
      await maybeShot(page, `${profile.id}-03-mixer-drawer`);
      const drawerState = await page.evaluate(() => {
        const side = document.getElementById("side-dock");
        const bot = document.getElementById("bottom-dock");
        const ed = document.getElementById("editor")?.getBoundingClientRect();
        const sideOpen = Boolean(side && !side.hidden && side.getBoundingClientRect().height > 10);
        const botOpen = Boolean(bot && !bot.hidden && bot.getBoundingClientRect().height > 10);
        return {
          sideOpen,
          botOpen,
          edH: Math.round(ed?.height ?? 0),
        };
      });
      check(
        "single drawer open at a time on phone & editor visible",
        !(drawerState.sideOpen && drawerState.botOpen) &&
          drawerState.edH >= (boot.vh < 400 ? 60 : 80),
        JSON.stringify(drawerState),
      );
      // Close mixer drawer
      await tapCenter(page, page.locator('[data-rail="mixer"]'));
      await page.waitForTimeout(200);
    }

    // 4. Settings dialog opens via rail gear and fits inside viewport
    await tapCenter(page, page.locator('[data-rail="settings"]'));
    await page.waitForTimeout(300);
    await maybeShot(page, `${profile.id}-04-settings`);
    const settingsBox = await page.evaluate(() => {
      const b = document.querySelector(".sheet-box");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const tabs = [...b.querySelectorAll<HTMLElement>(".settings-tab")];
      // Switch briefly to Editor tab (index 1) to verify both toggles and segmented controls
      tabs[1]?.click();
      const ctrlHeights = [...b.querySelectorAll<HTMLElement>(".settings-toggle, .knob-seg-btn")]
        .map((el) => Math.round(el.getBoundingClientRect().height))
        .filter((h) => h > 0);
      const hasVimRow = (b.textContent ?? "").includes("Vim mode");
      tabs[0]?.click();
      return {
        w: Math.round(r.width),
        h: Math.round(r.height),
        vw: window.innerWidth,
        vh: window.innerHeight,
        tabCount: tabs.length,
        hasVimRow,
        tabMinH:
          tabs.length > 0
            ? Math.min(...tabs.map((t) => Math.round(t.getBoundingClientRect().height)))
            : 0,
        ctrlMinH: ctrlHeights.length > 0 ? Math.min(...ctrlHeights) : 0,
        fits:
          r.left >= 0 &&
          r.right <= window.innerWidth + 1 &&
          r.top >= 0 &&
          r.bottom <= window.innerHeight + 1,
      };
    });
    check(
      "settings sheet, tabs (>=34px), and controls (>=28px) fit cleanly inside viewport (no Vim mode on mobile)",
      Boolean(
        settingsBox?.fits &&
          !settingsBox.hasVimRow &&
          settingsBox.tabCount > 1 &&
          settingsBox.tabMinH >= 34 &&
          settingsBox.ctrlMinH >= 28 &&
          (settingsBox.vh <= 480
            ? settingsBox.h <= settingsBox.vh - 12
            : settingsBox.h <= Math.round(settingsBox.vh * 0.8) + 4),
      ),
      JSON.stringify(settingsBox),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);

    // 4z. Zen Mode and Vim Mode are omitted from mobile View / Options menus
    await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>('.menu-trigger[data-m="4"]')?.click();
    });
    await page.waitForTimeout(120);
    const viewHasZen = await page.evaluate(() =>
      (document.querySelector(".menu-popup")?.textContent ?? "").includes("Zen Mode"),
    );
    await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>('.menu-trigger[data-m="5"]')?.click();
    });
    await page.waitForTimeout(120);
    const optHasVim = await page.evaluate(() =>
      (document.querySelector(".menu-popup")?.textContent ?? "").includes("Vim Mode"),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    check(
      "mobile menus omit Zen Mode and Vim Mode",
      !viewHasZen && !optHasVim,
      JSON.stringify({ viewHasZen, optHasVim }),
    );

    // 4a. Export WAV modal fits cleanly inside viewport and duration .chip buttons are >=28x28
    await tapCenter(page, page.locator('.menu-trigger:has-text("Transport")'));
    await page.waitForTimeout(150);
    await tapCenter(page, page.locator('.menu-item:has-text("Export WAV")'));
    await page.waitForTimeout(250);
    const exportBox = await page.evaluate(() => {
      const b = document.querySelector(".sheet-box");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const chips = [...b.querySelectorAll<HTMLElement>(".chip")];
      const minW =
        chips.length > 0
          ? Math.min(...chips.map((c) => Math.round(c.getBoundingClientRect().width)))
          : 0;
      const minH =
        chips.length > 0
          ? Math.min(...chips.map((c) => Math.round(c.getBoundingClientRect().height)))
          : 0;
      return {
        fits:
          r.left >= 0 &&
          r.right <= window.innerWidth + 1 &&
          r.top >= 0 &&
          r.bottom <= window.innerHeight + 1,
        chipCount: chips.length,
        minW,
        minH,
      };
    });
    check(
      "export WAV modal fits viewport and duration chips are >=28x28",
      Boolean(
        exportBox?.fits && exportBox.chipCount >= 4 && exportBox.minW >= 28 && exportBox.minH >= 28,
      ),
      JSON.stringify(exportBox),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);

    // 4b. Browser & Mixer drawers have usable height (even on landscape phones), >=16px anti-zoom inputs, and >=28px touch targets
    await tapCenter(page, page.locator('[data-rail="reference"]'));
    await page.waitForTimeout(300);
    const browserCheck = await page.evaluate(() => {
      const dock = document.getElementById("side-dock");
      const r = dock?.getBoundingClientRect();
      const search = dock?.querySelector<HTMLInputElement>(".panel-search");
      const inpFontPx = search ? Number.parseFloat(getComputedStyle(search).fontSize) : 0;
      const btns = dock
        ? [...dock.querySelectorAll<HTMLElement>(".sub-tab, .b-ins, .tui-act, .tui-x")].filter(
            (b) => b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height > 0,
          )
        : [];
      const minBtnW =
        btns.length > 0
          ? Math.min(...btns.map((b) => Math.round(b.getBoundingClientRect().width)))
          : 0;
      const minBtnH =
        btns.length > 0
          ? Math.min(...btns.map((b) => Math.round(b.getBoundingClientRect().height)))
          : 0;
      const doc = document.documentElement;
      return {
        dockH: Math.round(r?.height ?? 0),
        inpFontPx,
        minBtnW,
        minBtnH,
        overflowX: doc.scrollWidth > doc.clientWidth + 1,
      };
    });
    check(
      "browser drawer usable height, >=16px anti-zoom search input, >=28x28 touch targets",
      browserCheck.dockH >= 140 &&
        browserCheck.inpFontPx >= 16 &&
        browserCheck.minBtnW >= 28 &&
        browserCheck.minBtnH >= 28 &&
        !browserCheck.overflowX,
      JSON.stringify(browserCheck),
    );
    await tapCenter(page, page.locator('[data-rail="reference"]'));
    await page.waitForTimeout(150);

    await tapCenter(page, page.locator('[data-rail="mixer"]'));
    await page.waitForTimeout(300);
    const mixerCheck = await page.evaluate(() => {
      const dock = document.getElementById("bottom-dock");
      const r = dock?.getBoundingClientRect();
      const btns = dock
        ? [...dock.querySelectorAll<HTMLElement>(".ms-btn")].filter(
            (b) => b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height > 0,
          )
        : [];
      const minBtnH =
        btns.length > 0
          ? Math.min(...btns.map((b) => Math.round(b.getBoundingClientRect().height)))
          : 0;
      const sel = dock?.querySelector<HTMLSelectElement>(".mixer-sel");
      const selH = sel ? Math.round(sel.getBoundingClientRect().height) : 0;
      const selFontPx = sel ? Number.parseFloat(getComputedStyle(sel).fontSize) : 0;
      const doc = document.documentElement;
      return {
        dockH: Math.round(r?.height ?? 0),
        minBtnH,
        selH,
        selFontPx,
        overflowX: doc.scrollWidth > doc.clientWidth + 1,
      };
    });
    check(
      "mixer drawer usable height, >=28px M/S buttons, and >=16px anti-zoom limiter select",
      mixerCheck.dockH >= 115 &&
        mixerCheck.minBtnH >= 28 &&
        mixerCheck.selH >= 28 &&
        mixerCheck.selFontPx >= 16 &&
        !mixerCheck.overflowX,
      JSON.stringify(mixerCheck),
    );
    await tapCenter(page, page.locator('[data-rail="mixer"]'));
    await page.waitForTimeout(150);

    // 5. Auto-eval toggle + mobile Return auto-indent + manual format + undo + unwrapped/wrapped alignment
    await tapCenter(page, page.locator('[data-mb="auto"]'));
    await page.waitForTimeout(100);
    const autoOff = await page.evaluate(() =>
      document.querySelector('[data-mb="auto"]')?.getAttribute("aria-pressed"),
    );
    await tapCenter(page, page.locator('[data-mb="auto"]'));
    await page.waitForTimeout(100);
    const autoOn = await page.evaluate(() =>
      document.querySelector('[data-mb="auto"]')?.getAttribute("aria-pressed"),
    );
    check(
      "mobile auto-eval button toggles cleanly and stays ON by default",
      autoOff === "false" && autoOn === "true",
      JSON.stringify({ autoOff, autoOn }),
    );

    await setEditorText(page, 'note("c3")\n  .lpf(800)');
    await page.waitForTimeout(100);
    const autoIndentVal = await page.evaluate(() => {
      const ta = document
        .getElementById("editor")
        ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input");
      if (!ta) return "";
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: "insertLineBreak",
          bubbles: true,
          cancelable: true,
        }),
      );
      return ta.value;
    });
    check(
      "mobile Return preserves previous line indentation via beforeinput",
      autoIndentVal === 'note("c3")\n  .lpf(800)\n  ',
      JSON.stringify(autoIndentVal),
    );

    // A line that is longer than the formatter allows
    const chain = '.s("sawtooth").lpf(800).lpq(4).room(0.2).delay(0.25).pan(0.4).gain(0.0001)';
    const chainLines = chain.replaceAll(").", ")\n  .").replace(".s", "\n  .s");
    const chainScore = `setcps(0.5)\nnote("c3 e3 g3 c4")${chain}`;
    await setEditorText(page, chainScore);
    await page.waitForTimeout(150);
    await tapCenter(page, page.locator('[data-mb="fmt"]'));
    await page.waitForTimeout(180);
    const fmtAfter = await page.evaluate(
      () =>
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
    );
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-mb="undo"]')?.scrollIntoView({ inline: "center" });
    });
    await page.waitForTimeout(80);
    await tapCenter(page, page.locator('[data-mb="undo"]'));
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      const s = document.querySelector<HTMLElement>("#mobile-bar .mb-strip");
      if (s) s.scrollLeft = 0;
    });
    const fmtUndone = await page.evaluate(
      () =>
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
    );
    check(
      "mobile fmt button formats chained score onto indented lines and Undo restores it",
      fmtAfter === `setcps(0.5)\nnote("c3 e3 g3 c4")${chainLines}\n` && fmtUndone === chainScore,
      JSON.stringify({ fmtAfter, fmtUndone }),
    );

    // Verify per-lane solo/mute bar appears automatically on mobile for multi-lane scores
    await setEditorText(
      page,
      'setcps(0.5)\n$drums: s("bd sd").gain(0.0001)\n$bass: note("c2 g2").s("sawtooth").gain(0.0001)',
    );
    await page.waitForTimeout(200);
    await tapCenter(
      page,
      page.locator('#lane-bar .lane-pill[data-lane="0"] [data-lane-act="mute"]'),
    );
    await page.waitForTimeout(120);
    const laneState = await page.evaluate(() => {
      const bar = document.getElementById("lane-bar");
      const pills = [...document.querySelectorAll<HTMLElement>("#lane-bar .lane-pill")];
      const m0 = document.querySelector<HTMLButtonElement>(
        '#lane-bar .lane-pill[data-lane="0"] [data-lane-act="mute"]',
      );
      const clr = document.querySelector<HTMLButtonElement>("#lane-bar .lane-clr");
      return {
        visible: Boolean(bar && !bar.hidden),
        count: pills.length,
        m0Pressed: m0?.getAttribute("aria-pressed"),
        hasClear: Boolean(clr),
      };
    });
    check(
      "mobile lane solo/mute bar renders multi-lane pills and toggles mute + clear",
      laneState.visible &&
        laneState.count === 2 &&
        laneState.m0Pressed === "true" &&
        laneState.hasClear,
      JSON.stringify(laneState),
    );
    await tapCenter(page, page.locator("#lane-bar .lane-clr"));
    await page.waitForTimeout(100);

    // Test long score alignment with default mobile soft wrap ON
    const longScore = Array.from({ length: 36 }, (_, i) =>
      i % 4 === 0
        ? `// line ${i + 1}: long mobile comment checking textarea and syntax highlight vertical alignment`
        : `// line ${i + 1}: note("c3 e3 g3 c4").s("sawtooth").gain(0.0001)`,
    ).join("\n");
    await setEditorText(page, longScore);
    await page.waitForTimeout(250);
    const align = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const ta = root?.querySelector<HTMLTextAreaElement>(".ed-input");
      const code = root?.querySelector<HTMLElement>(".ed-code");
      const lastLine = code?.querySelector<HTMLElement>(".ed-line:last-child");
      const doc = document.documentElement;
      const codeH =
        lastLine && code
          ? Math.round(lastLine.getBoundingClientRect().bottom - code.getBoundingClientRect().top)
          : 0;
      const taContentH = ta ? ta.scrollHeight - 32 : 0;
      const dirtyTabs = document.querySelectorAll(".is-dirty").length;
      return {
        wrapped: root?.querySelector(".ed-root")?.classList.contains("ed-wrap") ?? false,
        pageOverflowX: doc.scrollWidth > doc.clientWidth + 1,
        diff: Math.abs(taContentH - codeH),
        taContentH,
        codeH,
        dirtyTabs,
      };
    });
    check(
      "mobile default soft wrap keeps long score aligned with zero horizontal overflow",
      align.wrapped && !align.pageOverflowX && align.diff <= 8,
      JSON.stringify(align),
    );
    check("auto-save does not highlight dirty tabs while typing", align.dirtyTabs === 0);

    // 6. Autocomplete popup stays inside viewport and tapping inserts completion
    await setEditorText(page, 'note("c3").pia');
    await page.waitForTimeout(100);
    await setEditorText(page, 'note("c3").pian');
    await page.waitForTimeout(350);
    await maybeShot(page, `${profile.id}-05-autocomplete`);
    const ac = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const el = root?.querySelector<HTMLElement>(".ed-ac.ed-ac-open");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const first = el.querySelector<HTMLElement>(".ed-ac-item");
      const fr = first?.getBoundingClientRect();
      return {
        left: Math.round(r.left),
        right: Math.round(r.right),
        vw: window.innerWidth,
        firstX: fr ? fr.x + 20 : 0,
        firstY: fr ? fr.y + fr.height / 2 : 0,
      };
    });
    check(
      "autocomplete popup stays within viewport",
      Boolean(ac && ac.left >= 0 && ac.right <= ac.vw + 1),
      JSON.stringify(ac),
    );
    if (ac && ac.firstX > 0) {
      await page.touchscreen.tap(ac.firstX, ac.firstY);
      await page.waitForTimeout(200);
      const afterAc = await page.evaluate(
        () =>
          document
            .getElementById("editor")
            ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
      );
      check("tapping autocomplete inserts item", afterAc !== 'note("c3").pian', afterAc);
    }

    // 6a2. Tapping autocomplete item over multi-line code never ghost-clicks the underlying textarea line
    const multiAc = [
      "setcps(0.5)",
      '$: note("c3 e3 g3 c4").s("sawtooth")',
      '$: s("bd sd hh sd").gain(0.7)',
      '$: note("c2 g2").s("triangle").lpf(400)',
      '$: note("c4 e4").s("piano").room(0.4)',
      '$: s("hh*8").gain(0.2)',
    ].join("\n");
    await page.evaluate((s) => {
      const ta = document
        .getElementById("editor")
        ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input");
      if (!ta) return;
      ta.focus();
      ta.value = s;
      const line2End = s.indexOf("\n", s.indexOf("\n") + 1);
      ta.setSelectionRange(line2End, line2End);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }, multiAc);
    await page.waitForTimeout(150);
    await page.keyboard.type(".de");
    await page.waitForTimeout(250);
    const delayPick = await page.evaluate(() => {
      const ac = document
        .getElementById("editor")
        ?.shadowRoot?.querySelector<HTMLElement>(".ed-ac.ed-ac-open");
      if (!ac) return null;
      const items = [...ac.querySelectorAll<HTMLElement>(".ed-ac-item")];
      const hit =
        items.find((el) => {
          const t = el.firstElementChild?.textContent?.trim() ?? "";
          return t === "delay";
        }) ?? items[0];
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        label: hit.firstElementChild?.textContent,
      };
    });
    if (delayPick) {
      await page.touchscreen.tap(delayPick.x, delayPick.y);
      await page.waitForTimeout(250);
    }
    const caretAfterAc = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const ta = root?.querySelector<HTMLTextAreaElement>(".ed-input");
      if (!ta) return null;
      const pos = ta.selectionStart;
      const val = ta.value;
      const line = val.slice(0, pos).split("\n").length;
      return {
        line,
        charBefore: val[pos - 1] ?? "",
        charAfter: val[pos] ?? "",
        line2: val.split("\n")[1] ?? "",
        focused: root?.activeElement === ta,
      };
    });
    check(
      "tapping delay in autocomplete on line 2 keeps caret inside delay() on line 2 without jumping lines",
      Boolean(
        delayPick?.label === "delay" &&
          caretAfterAc &&
          caretAfterAc.line === 2 &&
          caretAfterAc.charBefore === "(" &&
          caretAfterAc.charAfter === ")" &&
          caretAfterAc.line2.includes(".delay()") &&
          caretAfterAc.focused,
      ),
      JSON.stringify({ delayPick, caretAfterAc }),
    );

    // 6b. Mobile bar `ac` triggers autocomplete on blank lines and Edit -> Find opens search bar cleanly
    await setEditorText(page, "\n");
    await page.waitForTimeout(100);
    await tapCenter(page, page.locator('[data-mb="ac"]'));
    await page.waitForTimeout(250);
    const mbAc = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const el = root?.querySelector<HTMLElement>(".ed-ac.ed-ac-open");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        items: el.querySelectorAll(".ed-ac-item").length,
        fits: r.left >= 0 && r.right <= window.innerWidth + 1,
      };
    });
    check(
      "mobile bar ac button triggers blank-line autocomplete inside viewport",
      Boolean(mbAc && mbAc.items >= 5 && mbAc.fits),
      JSON.stringify(mbAc),
    );
    await page.keyboard.press("Escape");
    await tapCenter(page, page.locator('.menu-trigger[data-m="1"]'));
    await page.waitForTimeout(180);
    await tapCenter(page, page.locator('.menu-item:has-text("Find")').first());
    await page.waitForTimeout(200);
    const mbFind = await page.evaluate(() => {
      const bar = document.getElementById("find-bar");
      if (!bar || bar.hidden) return null;
      const r = bar.getBoundingClientRect();
      const btns = [...bar.querySelectorAll<HTMLElement>("button")].map((b) =>
        b.getBoundingClientRect(),
      );
      const minBtn =
        btns.length > 0
          ? Math.min(...btns.map((br) => Math.min(Math.round(br.width), Math.round(br.height))))
          : 0;
      return {
        w: Math.round(r.width),
        right: Math.round(r.right),
        vw: window.innerWidth,
        minBtn,
        fits: r.left >= 0 && r.right <= window.innerWidth + 1,
      };
    });
    check(
      "Edit -> Find opens search bar within viewport with >=28px buttons",
      Boolean(mbFind?.fits && mbFind.minBtn >= 28),
      JSON.stringify(mbFind),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);

    // 6c. Landscape phones keep Visuals split side-by-side; portrait phones resize stacked split & docks vertically by touch drag
    if (boot.vw > 640 && boot.vh <= 480) {
      await tapCenter(page, page.locator('[data-rail="visuals"]'));
      await page.waitForTimeout(300);
      const landSplit = await page.evaluate(() => {
        const box = document.querySelector<HTMLElement>(".split-box.is-row");
        const ed = document.getElementById("editor")?.getBoundingClientRect();
        const doc = document.documentElement;
        return {
          dir: box ? getComputedStyle(box).flexDirection : "",
          edH: Math.round(ed?.height ?? 0),
          overflowX: doc.scrollWidth > doc.clientWidth + 1,
        };
      });
      check(
        "landscape phone keeps Visuals split side-by-side with >=120px editor height",
        landSplit.dir === "row" && landSplit.edH >= 120 && !landSplit.overflowX,
        JSON.stringify(landSplit),
      );
      await tapCenter(page, page.locator('[data-rail="visuals"]'));
      await page.waitForTimeout(150);

      // Landscape phones resize side dock horizontally & bottom dock vertically via touch drag
      const dragPtr = async (sel: string, dx: number, dy: number) => {
        await page.evaluate(
          ({ s, deltaX, deltaY }) => {
            const el = document.querySelector<HTMLElement>(s);
            if (!el) return;
            const r = el.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const mkEv = (type: string, cx: number, cy: number) =>
              new PointerEvent(type, {
                bubbles: true,
                cancelable: true,
                pointerId: 12,
                pointerType: "touch",
                clientX: cx,
                clientY: cy,
              });
            el.dispatchEvent(mkEv("pointerdown", x, y));
            el.dispatchEvent(mkEv("pointermove", x + deltaX, y + deltaY));
            el.dispatchEvent(mkEv("pointerup", x + deltaX, y + deltaY));
          },
          { s: sel, deltaX: dx, deltaY: dy },
        );
        await page.waitForTimeout(120);
      };
      await tapCenter(page, page.locator('[data-rail="reference"]'));
      await page.waitForTimeout(250);
      const lSideBefore = await page.evaluate(() =>
        Math.round(document.getElementById("side-dock")?.getBoundingClientRect().width ?? 0),
      );
      await dragPtr("#side-splitter", -50, 0);
      const lSideAfter = await page.evaluate(() =>
        Math.round(document.getElementById("side-dock")?.getBoundingClientRect().width ?? 0),
      );
      await dragPtr("#side-splitter", 50, 0);
      await tapCenter(page, page.locator('[data-rail="reference"]'));
      await page.waitForTimeout(150);

      await tapCenter(page, page.locator('[data-rail="mixer"]'));
      await page.waitForTimeout(250);
      const lBotBefore = await page.evaluate(() =>
        Math.round(document.getElementById("bottom-dock")?.getBoundingClientRect().height ?? 0),
      );
      await dragPtr("#bottom-splitter", 0, -40);
      const lBotAfter = await page.evaluate(() =>
        Math.round(document.getElementById("bottom-dock")?.getBoundingClientRect().height ?? 0),
      );
      await dragPtr("#bottom-splitter", 0, 40);
      await tapCenter(page, page.locator('[data-rail="mixer"]'));
      await page.waitForTimeout(150);
      check(
        "landscape phone splitters resize side dock horizontally and bottom dock vertically",
        lSideAfter - lSideBefore >= 30 && lBotAfter - lBotBefore >= 25,
        JSON.stringify({ lSideBefore, lSideAfter, lBotBefore, lBotAfter }),
      );
    } else if (boot.vw <= 640) {
      const dragVert = async (sel: string, dy: number) => {
        await page.evaluate(
          ({ s, deltaY }) => {
            const el = document.querySelector<HTMLElement>(s);
            if (!el) return;
            const r = el.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            el.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                cancelable: true,
                pointerId: 11,
                pointerType: "touch",
                clientX: x,
                clientY: y,
              }),
            );
            el.dispatchEvent(
              new PointerEvent("pointermove", {
                bubbles: true,
                cancelable: true,
                pointerId: 11,
                pointerType: "touch",
                clientX: x,
                clientY: y + deltaY,
              }),
            );
            el.dispatchEvent(
              new PointerEvent("pointerup", {
                bubbles: true,
                cancelable: true,
                pointerId: 11,
                pointerType: "touch",
                clientX: x,
                clientY: y + deltaY,
              }),
            );
          },
          { s: sel, deltaY: dy },
        );
        await page.waitForTimeout(120);
      };
      // Visuals split pane vertical drag
      await tapCenter(page, page.locator('[data-rail="visuals"]'));
      await page.waitForTimeout(250);
      const edBefore = await page.evaluate(() =>
        Math.round(document.getElementById("editor")?.getBoundingClientRect().height ?? 0),
      );
      await dragVert(".split-box > .splitter", -60);
      const edAfter = await page.evaluate(() =>
        Math.round(document.getElementById("editor")?.getBoundingClientRect().height ?? 0),
      );
      await tapCenter(page, page.locator('[data-rail="visuals"]'));
      await page.waitForTimeout(150);

      // Side dock (Browser) full-width horizontal splitter & vertical drag
      await tapCenter(page, page.locator('[data-rail="reference"]'));
      await page.waitForTimeout(250);
      const sideInfo = await page.evaluate(() => {
        const sp = document.getElementById("side-splitter")?.getBoundingClientRect();
        const dk = document.getElementById("side-dock")?.getBoundingClientRect();
        return {
          spW: Math.round(sp?.width ?? 0),
          spH: Math.round(sp?.height ?? 0),
          beforeH: Math.round(dk?.height ?? 0),
        };
      });
      await dragVert("#side-splitter", -60);
      const sideAfterH = await page.evaluate(() =>
        Math.round(document.getElementById("side-dock")?.getBoundingClientRect().height ?? 0),
      );
      await dragVert("#side-splitter", 60);
      await tapCenter(page, page.locator('[data-rail="reference"]'));
      await page.waitForTimeout(150);

      // Bottom dock (Mixer) vertical drag
      await tapCenter(page, page.locator('[data-rail="mixer"]'));
      await page.waitForTimeout(250);
      const botBeforeH = await page.evaluate(() =>
        Math.round(document.getElementById("bottom-dock")?.getBoundingClientRect().height ?? 0),
      );
      await dragVert("#bottom-splitter", -60);
      const botAfterH = await page.evaluate(() =>
        Math.round(document.getElementById("bottom-dock")?.getBoundingClientRect().height ?? 0),
      );
      await dragVert("#bottom-splitter", 60);
      await tapCenter(page, page.locator('[data-rail="mixer"]'));
      await page.waitForTimeout(150);

      check(
        "portrait phone splitters resize Visuals split, side dock, and bottom dock vertically",
        edAfter <= edBefore - 30 &&
          sideInfo.spW >= boot.vw - 20 &&
          sideInfo.spH >= 8 &&
          sideAfterH >= sideInfo.beforeH + 30 &&
          botAfterH >= botBeforeH + 30,
        JSON.stringify({
          edBefore,
          edAfter,
          sideSp: `${sideInfo.spW}x${sideInfo.spH}`,
          sideBeforeH: sideInfo.beforeH,
          sideAfterH,
          botBeforeH,
          botAfterH,
        }),
      );
    }

    // 7. Footer error text does not overlap cursor readout or master meter
    await setEditorText(page, 's("bd").nonexistent_method_causing_long_error_message()');
    await tapCenter(page, page.locator("#play"));
    await page.waitForTimeout(500);
    const errLayout = await page.evaluate(() => {
      const f1L = document.querySelector(".f1-left")?.getBoundingClientRect();
      const f1R = document.querySelector(".f1-right")?.getBoundingClientRect();
      const err = document.getElementById("error")?.getBoundingClientRect();
      return {
        errVisible: Boolean(err && err.width > 0),
        overlap: Boolean(f1L && f1R && f1L.right > f1R.left + 1),
      };
    });
    check(
      "footer error does not collide with cursor readout",
      !errLayout.overlap,
      JSON.stringify(errLayout),
    );

    // 8. Valid silent score with fscope() + _fscope(), touch play, and Rewind Update (cycle 0)
    await setEditorText(
      page,
      'setcps(1)\nnote("c3 e3 g3 c4").s("sawtooth").gain(0.0001).fscope()._fscope()',
    );
    await page.waitForTimeout(150);
    await tapCenter(page, page.locator("#play"));
    await page.waitForTimeout(900);
    // If cross-origin unlock banner appeared, tap it cleanly
    const engState = await page.evaluate(() => {
      const eng = document.getElementById("engine");
      return {
        cls: eng?.className ?? "",
        rect: eng?.getBoundingClientRect().toJSON() as
          | { x: number; y: number; width: number; height: number }
          | undefined,
      };
    });
    if (engState.cls.includes("engine-wake") && engState.rect) {
      await page.touchscreen.tap(
        engState.rect.x + engState.rect.width / 2,
        engState.rect.y + engState.rect.height / 2,
      );
      await page.waitForTimeout(700);
    }
    await maybeShot(page, `${profile.id}-06-playing-fscope`);
    const playingState = await page.evaluate(() => ({
      playText: document.getElementById("play-tag")?.textContent?.trim(),
      err: document.getElementById("error")?.textContent?.trim() ?? "",
      mobPlay: document.querySelector('#mobile-bar [data-mb="play"]')?.textContent?.trim(),
      mobStopDisabled:
        document.querySelector<HTMLButtonElement>('#mobile-bar [data-mb="stop"]')?.disabled ?? true,
      hudHidden: document.getElementById("hud-stats")?.hidden ?? false,
      audioChipHidden: document.getElementById("audio-chip")?.hidden ?? false,
      metricsStatusHidden: document.getElementById("status-metrics")?.hidden ?? true,
      statusText: document.getElementById("status")?.textContent?.trim() ?? "",
    }));
    check(
      "silent score with fscope()/_fscope() plays with zero error and syncs mobile bar eval/stop",
      playingState.playText === "▶ eval" &&
        playingState.mobPlay === "▶ eval" &&
        !playingState.mobStopDisabled &&
        playingState.err === "",
      JSON.stringify(playingState),
    );
    check(
      "performance metrics are hidden by default while playing (audio chip stays visible)",
      playingState.hudHidden &&
        !playingState.audioChipHidden &&
        playingState.metricsStatusHidden &&
        !playingState.statusText.includes("late"),
      JSON.stringify(playingState),
    );

    // Two taps on a clean score must never enable formatting while playing.
    const fmt = page.locator('[data-mb="fmt"]');
    await tapCenter(page, fmt);
    await tapCenter(page, fmt);
    const liveScore = `await initHydra()\ninitCam()\nsrc(s0).out()\nnote("c3 e3")${chain}`;
    await setEditorText(page, liveScore);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1200);
    const live = await page.evaluate(() => {
      const ta = document
        .getElementById("editor")
        ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input");
      return {
        err: document.getElementById("error")?.textContent?.trim() ?? "",
        text: ta?.value,
        caret: ta?.selectionStart,
      };
    });
    check(
      "live evaluation keeps both blank lines and the caret after the Hydra score",
      live.err === "" && live.text === `${liveScore}\n\n` && live.caret === live.text.length,
      JSON.stringify(live),
    );

    await tapCenter(page, fmt);
    await page.waitForTimeout(400);
    const readScore = () =>
      page.evaluate(
        () =>
          document
            .getElementById("editor")
            ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value,
      );
    const formatted = await readScore();
    await page.evaluate(() =>
      document.querySelector<HTMLButtonElement>('#mobile-bar [data-mb="undo"]')?.click(),
    );
    await page.waitForTimeout(1050);
    const undone = await readScore();
    await page.evaluate(() =>
      document.querySelector<HTMLButtonElement>('#mobile-bar [data-mb="redo"]')?.click(),
    );
    const redone = await readScore();
    check(
      "manual formatting stays undoable across live evaluations",
      formatted?.includes(chainLines) === true && undone === live.text && redone === formatted,
      JSON.stringify({ formatted, undone, redone }),
    );

    // Tap bottom-left audio chip to open Rustel Studio Audio & Devices Dock (Profiles, Recording, MIDI Sync, Camera)
    await tapCenter(page, page.locator("#audio-chip"));
    await page.waitForTimeout(220);
    const dockOut = await page.evaluate(() => {
      const dock = document.getElementById("device-dock");
      const r = dock?.getBoundingClientRect();
      const doc = document.documentElement;
      return {
        open: Boolean(dock && !dock.hidden && r && r.height > 120),
        fitsX: doc.scrollWidth <= doc.clientWidth + 1,
        profCount: document.querySelectorAll(".dd-prof-btn").length,
        outItems: document.querySelectorAll(".dd-item").length,
        inlineStyles: document.querySelectorAll('[style]:not(input[type="file"])').length,
      };
    });
    await tapCenter(page, page.locator('[data-dd-tab="audio-in"]'));
    await page.waitForTimeout(140);
    const dockIn = await page.evaluate(() => ({
      hasPerfRec: Boolean(document.querySelector('[data-rec-action="perf"]')),
      hasSampleRec: Boolean(document.querySelector('[data-rec-action="sample"]')),
      hasTakeRec: Boolean(document.querySelector('[data-rec-action="take"]')),
      hasMeter: Boolean(document.querySelector(".mic-meter-cv")),
    }));
    await tapCenter(page, page.locator('[data-dd-tab="camera"]'));
    await page.waitForTimeout(120);
    const dockCam = await page.evaluate(() => ({
      hasCamToggle: Boolean(document.querySelector("[data-cam-toggle]")),
    }));
    check(
      "bottom-left audio chip opens responsive Audio & Devices Dock (output routing, recording, camera; no audio profiles) with zero inline styles",
      dockOut.open &&
        dockOut.fitsX &&
        dockOut.inlineStyles === 0 &&
        dockOut.profCount === 0 &&
        dockOut.outItems >= 2 &&
        dockIn.hasPerfRec &&
        dockIn.hasSampleRec &&
        dockIn.hasTakeRec &&
        dockIn.hasMeter &&
        dockCam.hasCamToggle,
      JSON.stringify({ dockOut, dockIn, dockCam }),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);

    // Enable Show Metrics via Settings and verify compact `buf` chip + touch tooltip
    await tapCenter(page, page.locator('[data-rail="settings"]'));
    await page.waitForTimeout(250);
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".settings-row")];
      const row = rows.find((r) => r.textContent?.includes("Performance metrics"));
      const btn = row?.querySelector<HTMLButtonElement>("button");
      if (btn && btn.textContent?.trim() === "off") btn.click();
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    const metricsOn = await page.evaluate(() => {
      const wrap = document.getElementById("status-metrics");
      const chips = wrap ? [...wrap.querySelectorAll<HTMLElement>(".metric-chip")] : [];
      const buf = chips[0];
      const r = buf?.getBoundingClientRect();
      return {
        hudHidden: document.getElementById("hud-stats")?.hidden ?? true,
        audioChipHidden: document.getElementById("audio-chip")?.hidden ?? true,
        wrapHidden: wrap?.hidden ?? true,
        bufText: buf?.textContent?.trim() ?? "",
        lateText: chips[1]?.textContent?.trim() ?? "",
        bufX: r ? r.x + r.width / 2 : 0,
        bufY: r ? r.y + r.height / 2 : 0,
      };
    });
    check(
      "enabling metrics shows compact lookahead buffer (buf) and audio chip",
      !metricsOn.hudHidden &&
        !metricsOn.audioChipHidden &&
        !metricsOn.wrapHidden &&
        /^buf \d+ms$/.test(metricsOn.bufText) &&
        /^\d+ late$/.test(metricsOn.lateText),
      JSON.stringify(metricsOn),
    );
    if (metricsOn.bufX > 0 && metricsOn.bufY > 0) {
      await page.touchscreen.tap(metricsOn.bufX, metricsOn.bufY);
      await page.waitForTimeout(150);
      const tipInfo = await page.evaluate(() => {
        const tip = document.getElementById("metric-tip");
        const r = tip?.getBoundingClientRect();
        return {
          visible: Boolean(tip && !tip.hidden && r && r.width > 40),
          text: tip?.textContent ?? "",
          fits: Boolean(
            r &&
              r.left >= 0 &&
              r.right <= window.innerWidth + 1 &&
              r.top >= 0 &&
              r.bottom <= window.innerHeight + 1,
          ),
        };
      });
      check(
        "tapping buf metric opens unclipped Lookahead Buffer tooltip",
        tipInfo.visible && tipInfo.fits && tipInfo.text.includes("Lookahead Buffer"),
        JSON.stringify(tipInfo),
      );
      await page.keyboard.press("Escape");
      await page.waitForTimeout(100);
    }
    // Disable metrics again so subsequent layout checks reflect default clean state
    await tapCenter(page, page.locator('[data-rail="settings"]'));
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".settings-row")];
      const row = rows.find((r) => r.textContent?.includes("Performance metrics"));
      const btn = row?.querySelector<HTMLButtonElement>("button");
      if (btn && btn.textContent?.trim() === "on") btn.click();
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);

    // Test header Rewind Update button (⟲) resets playback cleanly
    await tapCenter(page, page.locator("#rewind"));
    await page.waitForTimeout(350);
    const afterRewind = await page.evaluate(() => ({
      playText: document.getElementById("play-tag")?.textContent?.trim(),
      err: document.getElementById("error")?.textContent?.trim() ?? "",
    }));
    check(
      "header rewind button restarts playback with zero error",
      afterRewind.playText === "▶ eval" && afterRewind.err === "",
      JSON.stringify(afterRewind),
    );

    // 8b. Multi-slider score renders inline sliders IN the code (0px top #sliders row!), draggable with log travel
    await setEditorText(
      page,
      'setcps(0.5)\nnote("c3 eb3 g3 bb3")\n  .s("sawtooth")\n  .lpf(slider(900, 120, 6000, 10))\n  .lpq(slider(4, 0.5, 18, 0.1))\n  .fm(slider(1.5, 0, 10, 0.1))\n  .gain(slider(0.0001, 0, 0.5, 0.01))',
    );
    await page.waitForTimeout(120);
    await tapCenter(page, page.locator('#mobile-bar [data-mb="play"]'));
    await page.waitForTimeout(550);
    const slidersCheck = await page.evaluate(() => {
      const bar = document.getElementById("sliders");
      const br = bar?.getBoundingClientRect();
      const root = document.getElementById("editor")?.shadowRoot;
      const slots = [...(root?.querySelectorAll<HTMLElement>(".ed-inline-slot") ?? [])];
      const lpfSlot = slots[0];
      let afterCode = "";
      let lpfVal = 0;
      if (lpfSlot) {
        const sr = lpfSlot.getBoundingClientRect();
        // Simulate horizontal touch scrub to 50% of the inline log-frequency slider rail
        const midX = sr.left + sr.width * 0.5;
        const midY = sr.top + sr.height * 0.5;
        lpfSlot.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerId: 1,
            pointerType: "touch",
            clientX: midX,
            clientY: midY,
            bubbles: true,
            cancelable: true,
          }),
        );
        lpfSlot.dispatchEvent(
          new PointerEvent("pointerup", {
            pointerId: 1,
            pointerType: "touch",
            clientX: midX,
            clientY: midY,
            bubbles: true,
          }),
        );
        afterCode = root?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "";
        const m = /\.lpf\(slider\(([\d.]+),/.exec(afterCode);
        lpfVal = m ? Number(m[1]) : 0;
      }
      const doc = document.documentElement;
      return {
        barHidden: bar?.hidden ?? true,
        barH: Math.round(br?.height ?? 0),
        inlineCount: slots.length,
        allTouchNone: slots.every((el) => getComputedStyle(el).touchAction === "none"),
        allAboveInput: slots.every((el) => Number(getComputedStyle(el).zIndex) >= 5),
        lpfVal,
        overflowX: doc.scrollWidth > doc.clientWidth + 1,
        err: document.getElementById("error")?.textContent?.trim() ?? "",
      };
    });
    check(
      "4-slider score renders inline sliders inside code (no extra #sliders row) with touch-action:none & log drag",
      slidersCheck.barHidden &&
        slidersCheck.barH === 0 &&
        slidersCheck.inlineCount === 4 &&
        slidersCheck.allTouchNone &&
        slidersCheck.allAboveInput &&
        slidersCheck.lpfVal >= 800 &&
        slidersCheck.lpfVal <= 900 &&
        !slidersCheck.overflowX &&
        slidersCheck.err === "",
      JSON.stringify(slidersCheck),
    );

    // Stop playback via mobile bar stop button and verify transport sync
    const mobStop = page.locator('#mobile-bar [data-mb="stop"]');
    await tapCenter(page, mobStop);
    // The button stays on while the last notes ring out.
    for (let i = 0; i < 50 && (await mobStop.isEnabled()); i += 1) await page.waitForTimeout(100);
    const afterMobStop = await page.evaluate(() => ({
      playText: document.getElementById("play-tag")?.textContent?.trim(),
      mobPlay: document.querySelector('#mobile-bar [data-mb="play"]')?.textContent?.trim(),
      mobStopDisabled:
        document.querySelector<HTMLButtonElement>('#mobile-bar [data-mb="stop"]')?.disabled ??
        false,
    }));
    check(
      "mobile bar stop button halts playback and resets eval/stop state",
      afterMobStop.playText === "▶ play" &&
        afterMobStop.mobPlay === "▶ play" &&
        afterMobStop.mobStopDisabled,
      JSON.stringify(afterMobStop),
    );

    // The preview starts from silence. Mute the test page before tapping a full-level example.
    const toggleMute = async () => {
      await page.locator('.menu-trigger:has-text("Transport")').tap();
      await page.locator('.menu-item:has-text("Mute Master")').tap();
    };
    await toggleMute();
    await page.locator('[data-rail="examples"]').tap();
    // A warm synth can finish loading before the next animation frame.
    const [loading] = await Promise.all([
      page.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), 5000);
            document.addEventListener(
              "click",
              () => {
                clearTimeout(timer);
                resolve(/loading/i.test(document.querySelector(".ex-pv-label")?.textContent ?? ""));
              },
              { once: true },
            );
          }),
      ),
      page.locator(EXAMPLE).tap({ timeout: 5000 }),
    ]);
    await page.waitForFunction(
      () =>
        window.__rustelBench.telemetry()?.playing === true &&
        /playing/i.test(document.querySelector(".ex-pv-label")?.textContent ?? ""),
      undefined,
      { timeout: 5000 },
    );
    check(
      "a tapped example shows loading, plays and enables Stop",
      loading && (await mobStop.isEnabled()),
    );
    await tapCenter(page, mobStop);
    await page
      .locator('#mobile-bar [data-mb="stop"][aria-label*="cut" i]:enabled:has-text("cut")')
      .tap({ timeout: 2000 });
    await page.waitForFunction(
      () => {
        const t = window.__rustelBench.telemetry();
        return !!t && !t.playing && !t.stopping && t.peak === 0;
      },
      undefined,
      { timeout: 2000 },
    );
    check(
      "Cut clears the example and disables Stop",
      !(await mobStop.isEnabled()) && (await page.locator(".ex-card.is-previewing").count()) === 0,
    );
    await page.locator('[data-rail="examples"]').tap();
    await toggleMute();

    // 9. Virtual keyboard open state (caret in the score + reduced height, portrait phones)
    if (boot.vw <= 760 && boot.vh >= 500) {
      await tapCenter(page, page.locator("#editor"));
      await page.setViewportSize({ width: boot.vw, height: 320 });
      await page.waitForTimeout(200);
      await maybeShot(page, `${profile.id}-07-keyboard`);
      const kbd = await page.evaluate(() => {
        const ed = document.getElementById("editor")?.getBoundingClientRect();
        const bar = document.getElementById("mobile-bar")?.getBoundingClientRect();
        const done = document.querySelector("#mobile-bar .mb-kbd")?.getBoundingClientRect();
        return {
          edH: Math.round(ed?.height ?? 0),
          barVisible: Boolean(bar && bar.bottom <= 322 && bar.height >= 36),
          doneVisible: Boolean(done && done.width >= 30),
        };
      });
      check(
        "virtual keyboard mode keeps editor, mobile bar, and done button visible",
        kbd.edH >= 100 && kbd.barVisible && kbd.doneVisible,
        JSON.stringify(kbd),
      );

      // 9b. Virtual keyboard open while searching inside Browser keeps #side-dock open & spacious
      await page.setViewportSize({ width: boot.vw, height: boot.vh });
      await page.waitForTimeout(150);
      await tapCenter(page, page.locator('[data-rail="reference"]'));
      await page.waitForTimeout(250);
      await page.evaluate(() => {
        document.querySelector<HTMLInputElement>("#side-body .panel-search")?.focus();
      });
      await page.setViewportSize({ width: boot.vw, height: 320 });
      await page.waitForTimeout(200);
      const dockKbd = await page.evaluate(() => {
        const dock = document.getElementById("side-dock");
        const dr = dock?.getBoundingClientRect();
        const inp = document.querySelector<HTMLInputElement>("#side-body .panel-search");
        const ir = inp?.getBoundingClientRect();
        return {
          isKbd: document.documentElement.classList.contains("is-kbd"),
          isDockKbd: document.documentElement.classList.contains("is-dock-kbd"),
          dockH: Math.round(dr?.height ?? 0),
          inpVisible: Boolean(ir && ir.height >= 28 && ir.bottom <= 322),
        };
      });
      check(
        "virtual keyboard in browser search keeps side dock open instead of hiding it",
        !dockKbd.isKbd && dockKbd.isDockKbd && dockKbd.dockH >= 140 && dockKbd.inpVisible,
        JSON.stringify(dockKbd),
      );
      await page.setViewportSize({ width: boot.vw, height: boot.vh });
      await page.waitForTimeout(100);

      // 9c. Rotating narrow portrait phone -> landscape immediately updates reactive narrow header readouts
      if (boot.vw < 520) {
        await page.setViewportSize({ width: 734, height: 343 });
        await page.waitForTimeout(120);
        const rotHeader = await page.evaluate(() => ({
          badge: document.getElementById("problem-badge")?.innerText.replace(/\s+/g, " ") ?? "",
          tempo: document.getElementById("tempo")?.textContent?.trim() ?? "",
        }));
        await page.setViewportSize({ width: boot.vw, height: boot.vh });
        await page.waitForTimeout(120);
        const rotBack = await page.evaluate(() => ({
          badge: document.getElementById("problem-badge")?.innerText.replace(/\s+/g, " ") ?? "",
          tempo: document.getElementById("tempo")?.textContent?.trim() ?? "",
        }));
        check(
          "rotating portrait <-> landscape updates header badge and tempo immediately",
          rotHeader.badge === "✓ ready" &&
            rotHeader.tempo.includes("cps") &&
            rotBack.badge === "✓" &&
            rotBack.tempo.endsWith("bpm"),
          JSON.stringify({ rotHeader, rotBack }),
        );
      }
    }

    // 9b. Empty new score, Clear All confirmation + Undo, unblocked downward selection drag, and nag-free mobile docs
    await tapCenter(page, page.locator(".pane-act").first());
    await page.waitForTimeout(200);
    const emptyNewText = await page.evaluate(
      () =>
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "missing",
    );
    check("new scene opens completely empty", emptyNewText === "", JSON.stringify(emptyNewText));

    const clearSample = 'setcps(0.5)\nnote("c3 e3 g3 c4").s("sawtooth")';
    await setEditorText(page, clearSample);
    await page.waitForTimeout(120);
    const tapMb = async (id: string) => {
      await page.evaluate((k) => {
        document
          .querySelector<HTMLElement>(`#mobile-bar [data-mb="${k}"]`)
          ?.scrollIntoView({ inline: "center", block: "nearest" });
      }, id);
      await tapCenter(page, page.locator(`#mobile-bar [data-mb="${id}"]`));
    };
    await tapMb("clear");
    await page.waitForTimeout(180);
    await tapCenter(page, page.locator("[data-cancel-clear]"));
    await page.waitForTimeout(100);
    const afterClearCancel = await page.evaluate(
      () =>
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
    );
    await tapMb("clear");
    await page.waitForTimeout(180);
    await tapCenter(page, page.locator("[data-confirm-clear]"));
    await page.waitForTimeout(140);
    const afterClearConfirm = await page.evaluate(
      () =>
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "missing",
    );
    await tapMb("undo");
    await page.waitForTimeout(140);
    const afterClearUndo = await page.evaluate(
      () =>
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
    );
    check(
      "Clear All requires confirmation, clears editor on confirm, and supports Undo",
      afterClearCancel === clearSample &&
        afterClearConfirm === "" &&
        afterClearUndo === clearSample,
      JSON.stringify({
        cancelOk: afterClearCancel === clearSample,
        confirmEmpty: afterClearConfirm === "",
        undoOk: afterClearUndo === clearSample,
      }),
    );

    const mobileSelAndTip = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const ta = root?.querySelector<HTMLTextAreaElement>(".ed-input");
      const scroller = root?.querySelector<HTMLElement>(".ed-scroller");
      if (!ta || !scroller) return { ok: false };
      scroller.scrollTop = 0;
      ta.focus();
      const at = ta.value.indexOf("note");
      const r = ta.getBoundingClientRect();
      const mkTouch = (type: string, x: number, y: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true, composed: true });
        Object.defineProperty(ev, "touches", { value: [{ clientX: x, clientY: y }] });
        return ev;
      };
      // First verify collapsed caret (press-and-slide selection initiation on iOS Brave/Safari) is NOT blocked
      ta.setSelectionRange(at, at);
      document.dispatchEvent(new Event("selectionchange"));
      ta.dispatchEvent(mkTouch("touchstart", r.left + 30, r.top + 10));
      const mvCollapsed = mkTouch("touchmove", r.left + 30, r.top + 90);
      ta.dispatchEvent(mvCollapsed);
      // Then verify active selection handle drag is also NOT blocked
      ta.setSelectionRange(at, at + 4);
      document.dispatchEvent(new Event("selectionchange"));
      ta.dispatchEvent(mkTouch("touchstart", r.left + 30, r.top + 10));
      const mv = mkTouch("touchmove", r.left + 30, r.top + 90);
      ta.dispatchEvent(mv);
      return {
        ok: true,
        collapsedDragPrevented: mvCollapsed.defaultPrevented,
        dragPrevented: mv.defaultPrevented,
        tipOpen: Boolean(root?.querySelector(".ed-tip.ed-tip-open")),
        barOpen: Boolean(root?.querySelector(".ed-bar.ed-bar-open")),
      };
    });
    await page.waitForTimeout(250);
    const tipAfterDelay = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      return {
        tipOpen: Boolean(root?.querySelector(".ed-tip.ed-tip-open")),
        barOpen: Boolean(root?.querySelector(".ed-bar.ed-bar-open")),
      };
    });
    await tapMb("doc");
    await page.waitForTimeout(250);
    const docPanelOpen = await page.evaluate(
      () =>
        !document.getElementById("side-dock")?.hidden &&
        (document.getElementById("side-body")?.textContent?.includes("note") ?? false),
    );
    await tapMb("doc");
    await page.waitForTimeout(160);
    const docPanelClosed = await page.evaluate(
      () => document.getElementById("side-dock")?.hidden === true,
    );
    check(
      "mobile press-and-slide & selection drag are unblocked, floating tooltips stay hidden, and mobile doc opens Docs panel",
      mobileSelAndTip.ok &&
        !mobileSelAndTip.collapsedDragPrevented &&
        !mobileSelAndTip.dragPrevented &&
        !mobileSelAndTip.tipOpen &&
        !mobileSelAndTip.barOpen &&
        !tipAfterDelay.tipOpen &&
        !tipAfterDelay.barOpen &&
        docPanelOpen &&
        docPanelClosed,
      JSON.stringify({ mobileSelAndTip, tipAfterDelay, docPanelOpen, docPanelClosed }),
    );

    // 9c. Hidden header (Show Header = off) keeps #engine on document.body, overlays mobile play in 1 tap, and keeps engine-wake full-width visible
    await page.evaluate(() => {
      const raw = localStorage.getItem("rustel.prefs.v2");
      const p = raw ? JSON.parse(raw) : {};
      p.showHeader = false;
      localStorage.setItem("rustel.prefs.v2", JSON.stringify(p));
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(700);
    await setEditorText(page, 'setcps(0.5)\nnote("c3 e3 g3").s("sine").gain(0.0001)');
    await page.waitForTimeout(150);
    const hiddenHdrBefore = await page.evaluate(() => {
      const eng = document.getElementById("engine");
      const er = eng?.getBoundingClientRect();
      const pb = document.querySelector<HTMLElement>('#mobile-bar [data-mb="play"]');
      const pr = pb?.getBoundingClientRect();
      return {
        headerHidden: document.getElementById("header-row")?.hidden ?? false,
        onBody: eng?.parentElement === document.body,
        cls: eng?.className ?? "",
        engW: Math.round(er?.width ?? 0),
        engH: Math.round(er?.height ?? 0),
        dx: er && pr ? Math.abs(Math.round(er.left - pr.left)) : 999,
        dy: er && pr ? Math.abs(Math.round(er.top - pr.top)) : 999,
      };
    });
    await tapCenter(page, page.locator('#mobile-bar [data-mb="play"]'));
    await page.waitForTimeout(900);
    const hiddenHdrPlaying = await page.evaluate(() => ({
      cls: document.getElementById("engine")?.className ?? "",
      audio: window.__rustelBench.telemetry()?.audio ?? "",
      playing: window.__rustelBench.telemetry()?.playing ?? false,
      mobPlay: document.querySelector('#mobile-bar [data-mb="play"]')?.textContent?.trim() ?? "",
    }));
    await tapCenter(page, page.locator("#audio-chip"));
    await page.waitForTimeout(200);
    await tapCenter(page, page.locator('[data-audio-reset="1"]'));
    await page.waitForTimeout(260);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
    const hiddenHdrWake = await page.evaluate(() => {
      const eng = document.getElementById("engine");
      const er = eng?.getBoundingClientRect();
      return {
        cls: eng?.className ?? "",
        vw: window.innerWidth,
        w: Math.round(er?.width ?? 0),
        h: Math.round(er?.height ?? 0),
        t: Math.round(er?.top ?? -1),
        cx: er ? er.left + er.width / 2 : 0,
        cy: er ? er.top + er.height / 2 : 0,
      };
    });
    if (hiddenHdrWake.cx > 0 && hiddenHdrWake.cy > 0) {
      await page.touchscreen.tap(hiddenHdrWake.cx, hiddenHdrWake.cy);
      await page.waitForTimeout(750);
    }
    const hiddenHdrResumed = await page.evaluate(() => ({
      cls: document.getElementById("engine")?.className ?? "",
      audio: window.__rustelBench.telemetry()?.audio ?? "",
      playing: window.__rustelBench.telemetry()?.playing ?? false,
    }));
    check(
      "hidden header keeps #engine on body, overlays mobile play for 1-tap unlock, and shows full-width engine-wake on audio reset",
      hiddenHdrBefore.headerHidden &&
        hiddenHdrBefore.onBody &&
        hiddenHdrBefore.cls === "engine-cover" &&
        hiddenHdrBefore.engW >= 48 &&
        hiddenHdrBefore.engH >= 28 &&
        hiddenHdrBefore.dx <= 2 &&
        hiddenHdrBefore.dy <= 2 &&
        hiddenHdrPlaying.cls === "engine-parked" &&
        hiddenHdrPlaying.audio === "running" &&
        hiddenHdrPlaying.playing &&
        hiddenHdrPlaying.mobPlay === "▶ eval" &&
        hiddenHdrWake.cls === "engine-wake" &&
        hiddenHdrWake.w >= hiddenHdrWake.vw - 2 &&
        hiddenHdrWake.h >= 40 &&
        hiddenHdrWake.t >= 0 &&
        hiddenHdrResumed.cls === "engine-parked" &&
        hiddenHdrResumed.audio === "running" &&
        hiddenHdrResumed.playing,
      JSON.stringify({ hiddenHdrBefore, hiddenHdrPlaying, hiddenHdrWake, hiddenHdrResumed }),
    );

    // 10. /embed.html mobile/tablet check: >=16px anti-zoom editor, live touch sliders, and live _scope() strip
    const embedScore =
      'setcps(0.6)\nnote("c3 e3 g3 c4").s("sawtooth").lpf(slider(900, 200, 4000, 10)).gain(0.0001)._scope()';
    await page.goto(`${appOrigin}/embed.html#code=${encodeURIComponent(embedScore)}`, {
      waitUntil: "networkidle",
    });
    await page.waitForTimeout(350);
    await tapCenter(page, page.locator("#embed-eval"));
    await page.waitForTimeout(900);
    const embedRes = await page.evaluate(() => {
      const root = document.getElementById("embed-editor")?.shadowRoot;
      const ta = root?.querySelector<HTMLTextAreaElement>(".ed-input");
      const fontPx = ta ? Number.parseFloat(getComputedStyle(ta).fontSize) : 0;
      const bar = document.getElementById("embed-sliders");
      const slot = root?.querySelector<HTMLElement>(".ed-inline-slot");
      let lpfVal = 0;
      if (slot) {
        const sr = slot.getBoundingClientRect();
        slot.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerId: 1,
            pointerType: "touch",
            clientX: sr.left + sr.width * 0.5,
            clientY: sr.top + sr.height * 0.5,
            bubbles: true,
            cancelable: true,
          }),
        );
        slot.dispatchEvent(
          new PointerEvent("pointerup", {
            pointerId: 1,
            pointerType: "touch",
            clientX: sr.left + sr.width * 0.5,
            clientY: sr.top + sr.height * 0.5,
            bubbles: true,
          }),
        );
        const m = /\.lpf\(slider\(([\d.]+),/.exec(ta?.value ?? "");
        lpfVal = m ? Number(m[1]) : 0;
      }
      const vizWrap = document.getElementById("embed-touch-viz");
      const cv = vizWrap?.querySelector<HTMLCanvasElement>(".embed-touch-cv");
      const cvr = cv?.getBoundingClientRect();
      const doc = document.documentElement;
      return {
        fontPx,
        overflowX: doc.scrollWidth > doc.clientWidth + 1,
        inlineStyles: document.querySelectorAll('[style]:not(input[type="file"])').length,
        status: document.getElementById("embed-status-text")?.textContent?.trim() ?? "",
        barHidden: bar?.hidden ?? true,
        inlineSliderVisible: Boolean(slot && slot.getBoundingClientRect().width > 40),
        slotTouchNone: slot ? getComputedStyle(slot).touchAction === "none" : false,
        lpfVal,
        vizVisible: Boolean(
          vizWrap && !vizWrap.hidden && cv && cvr && cvr.height >= 56 && cv.width > 0,
        ),
      };
    });
    check(
      "/embed.html on touch renders >=16px anti-zoom editor, inline code slider, and _scope() strip",
      embedRes.fontPx >= 16 &&
        !embedRes.overflowX &&
        embedRes.inlineStyles === 0 &&
        embedRes.status === "playing" &&
        embedRes.barHidden &&
        embedRes.inlineSliderVisible &&
        embedRes.slotTouchNone &&
        embedRes.lpfVal >= 850 &&
        embedRes.lpfVal <= 950 &&
        embedRes.vizVisible,
      JSON.stringify(embedRes),
    );
    await tapCenter(page, page.locator("#embed-stop"));
    await page.waitForTimeout(150);

    check("zero uncaught page errors", pageErrors.length === 0, pageErrors.join("; "));
  } finally {
    await browser.close();
  }
  return checks;
}

async function runDesktopParity(pw: PwModule, appOrigin: string): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const check = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  const browser = await pw.chromium.launch({
    args: ["--mute-audio", "--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    const badResponses: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    page.on("console", (m) => {
      const msg = m as { type(): string; text(): string };
      if (msg.type() === "error") pageErrors.push(`console.error: ${msg.text()}`);
    });
    page.on("response", (r) => {
      const res = r as { status(): number; url(): string };
      if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(appOrigin, { waitUntil: "networkidle" });
    await page.waitForTimeout(500);

    // 0. COLD-BOOT checks (BEFORE opening any menu/settings/panel):
    //    - Clean terminal header (no inline logo image inside the webapp UI; favicon stays in <head>)
    //    - Ctrl+Space immediately triggers autocomplete even before tools/catalog were loaded
    const coldCheck = await page.evaluate(() => {
      const logo = document.querySelector<HTMLImageElement>(".brand-logo");
      const iconHref = document
        .querySelector<HTMLLinkElement>('link[rel="icon"]')
        ?.getAttribute("href");
      const root = document.getElementById("editor")?.shadowRoot;
      const ta = root?.querySelector<HTMLTextAreaElement>(".ed-input");
      if (ta) {
        ta.focus();
        ta.value = 'note("c3").';
        ta.setSelectionRange(11, 11);
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return {
        noInlineLogo: logo === null,
        hasFavicon: iconHref === "icon.svg",
        focused: Boolean(root?.querySelector(".ed-root.ed-focused")),
      };
    });
    await page.keyboard.press("Control+Space");
    await page.waitForTimeout(700);
    const coldAc = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const open = Boolean(root?.querySelector(".ed-ac.ed-ac-open"));
      const count = root?.querySelectorAll(".ed-ac-item").length ?? 0;
      return { open, count };
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(80);
    check(
      "cold-boot page has no inline logo image, keeps icon.svg favicon, and opens autocomplete on Ctrl+Space",
      coldCheck.noInlineLogo &&
        coldCheck.hasFavicon &&
        coldCheck.focused &&
        coldAc.open &&
        coldAc.count >= 5,
      JSON.stringify({ coldCheck, coldAc }),
    );

    // 1. Settings window is 30% larger on desktop (~754x572), stacks full-width dropdowns below labels, and omits Audio profiles
    await page.locator('[data-rail="settings"]').click();
    await page.waitForTimeout(250);
    await maybeShot(page, "desktop-01-settings");
    const box = await page.evaluate(() => {
      const el = document.querySelector(".sheet-box");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const tabs = [...document.querySelectorAll<HTMLButtonElement>(".settings-tab")];
      const panels = [...document.querySelectorAll<HTMLElement>(".settings-panel")];
      const initialVis = panels.filter((p) => !p.hidden).length;
      tabs[1]?.click();
      const editorSelected = tabs[1]?.getAttribute("aria-selected") === "true";
      const editorPanelVis = panels[1] ? !panels[1].hidden : false;
      const autoEvalRow = [...document.querySelectorAll(".settings-row")].find((row) =>
        row.textContent?.includes("Auto-evaluate while typing"),
      );
      const autoEvalDefaultOn = autoEvalRow?.querySelector("button")?.textContent?.trim() === "on";
      tabs[3]?.click();
      const audioPanel = panels[3];
      const hasAudioProfile = Boolean(audioPanel?.textContent?.includes("Audio profile"));
      const selectRows = [
        ...(audioPanel?.querySelectorAll<HTMLElement>(".settings-row.is-select-row") ?? []),
      ];
      const allDropdownsBelowFullWidth =
        selectRows.length >= 4 &&
        selectRows.every((row) => {
          const info = row.querySelector<HTMLElement>(".settings-info")?.getBoundingClientRect();
          const sel = row.querySelector<HTMLSelectElement>("select")?.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          if (!info || !sel) return false;
          return (
            sel.top >= info.bottom - 1 &&
            Math.abs(sel.left - info.left) <= 2 &&
            sel.width >= rr.width - 20
          );
        });
      tabs[0]?.click();
      return {
        w: Math.round(r.width),
        h: Math.round(r.height),
        cls: el.className,
        tabLabels: tabs.map((t) => t.textContent?.trim() ?? ""),
        initialVis,
        editorSelected,
        editorPanelVis,
        autoEvalDefaultOn,
        hasAudioProfile,
        selectRowCount: selectRows.length,
        allDropdownsBelowFullWidth,
      };
    });
    check(
      "desktop settings window is 30% larger (~754x572), stacks full-width dropdowns below labels, omits audio profiles, and defaults auto-evaluate ON",
      Boolean(
        box &&
          box.w >= 735 &&
          box.w <= 775 &&
          box.h >= 550 &&
          box.h <= 595 &&
          box.tabLabels.join(",") === "Appearance,Editor,Visuals,Audio,Samples,Reference" &&
          box.initialVis === 1 &&
          box.editorSelected &&
          box.editorPanelVis &&
          box.autoEvalDefaultOn &&
          !box.hasAudioProfile &&
          box.allDropdownsBelowFullWidth,
      ),
      JSON.stringify(box),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);

    // 2. fscope() + _fscope() paints live frequency curve pixels during muted Chromium playback
    await setEditorText(
      page,
      'setcps(1)\nnote("c3 e3 g3 c4").s("sawtooth").gain(0.5).fscope()._fscope()',
    );
    await clickCenter(page, page.locator("#play"));
    await page.waitForTimeout(900);
    await maybeShot(page, "desktop-02-fscope");
    const fscopeCheck = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const inlineCv = root?.querySelector<HTMLCanvasElement>(".ed-viz-canvas");
      const stageCv = document.getElementById("viz-canvas") as HTMLCanvasElement | null;
      const paintedRows = (cv: HTMLCanvasElement | null | undefined) => {
        if (!cv || cv.width === 0 || cv.height === 0) return 0;
        const d = cv.getContext("2d")?.getImageData(0, 0, cv.width, cv.height).data;
        if (!d) return 0;
        let rows = 0;
        for (let y = 0; y < cv.height; y += 2) {
          for (let x = 0; x < cv.width; x += 4) {
            if (d[(y * cv.width + x) * 4 + 3] > 20) {
              rows += 1;
              break;
            }
          }
        }
        return rows;
      };
      return {
        err: document.getElementById("error")?.textContent?.trim() ?? "",
        inlineSlot: Boolean(root?.querySelector(".ed-viz-slot")),
        inlineRows: paintedRows(inlineCv),
        stageRows: paintedRows(stageCv),
      };
    });
    check(
      "fscope() backdrop and _fscope() inline both paint live frequency curve pixels",
      fscopeCheck.err === "" &&
        fscopeCheck.inlineSlot &&
        fscopeCheck.inlineRows >= 6 &&
        fscopeCheck.stageRows >= 12,
      JSON.stringify(fscopeCheck),
    );

    // 3. Rewind Update (Ctrl+Shift+S / #rewind) resets cycle back near 0 while playing
    await page.waitForTimeout(1200);
    const beforeRewindCycle = await page.evaluate(() => {
      const m = /cycle\s+([0-9.]+)/.exec(document.getElementById("tempo")?.textContent ?? "");
      return m ? Number(m[1]) : -1;
    });
    await page.locator("#rewind").click();
    await page.waitForTimeout(260);
    const afterRewindCycle = await page.evaluate(() => {
      const m = /cycle\s+([0-9.]+)/.exec(document.getElementById("tempo")?.textContent ?? "");
      return m ? Number(m[1]) : -1;
    });
    check(
      "Rewind Update resets running playback cycle back to ~0",
      beforeRewindCycle >= 1.2 &&
        afterRewindCycle >= 0 &&
        afterRewindCycle < beforeRewindCycle - 0.5,
      `before=${beforeRewindCycle} after=${afterRewindCycle}`,
    );

    // 4. Default-ON Auto-evaluate updates tempo silently without flashing editor or dirty highlight
    // Wait for #rewind's 360ms manual eval flash to finish before observing auto-eval
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const frame = root?.querySelector(".ed-root");
      (window as unknown as { __flashed: boolean }).__flashed = false;
      if (frame) {
        const obs = new MutationObserver(() => {
          if (/\bef-(flash|sweep|pulse|bar)\b/.test(frame.className)) {
            (window as unknown as { __flashed: boolean }).__flashed = true;
          }
        });
        obs.observe(frame, { attributes: true, attributeFilter: ["class"] });
        (window as unknown as { __obs: MutationObserver }).__obs = obs;
      }
    });
    await setEditorText(page, 'setcps(1.25)\nnote("d3 f3 a3 d4").s("sawtooth").gain(0.0001)');
    await page.waitForTimeout(900);
    const autoEvalCheck = await page.evaluate(() => ({
      flashed: (window as unknown as { __flashed: boolean }).__flashed,
      dirty: document.querySelectorAll(".is-dirty").length,
      tempo: document.getElementById("tempo")?.textContent ?? "",
      err: document.getElementById("error")?.textContent?.trim() ?? "",
    }));
    check(
      "default-ON auto-evaluate applies tempo change silently without flashing editor or dirty highlight",
      !autoEvalCheck.flashed &&
        autoEvalCheck.dirty === 0 &&
        autoEvalCheck.tempo.includes("1.25 cps") &&
        autoEvalCheck.err === "",
      JSON.stringify(autoEvalCheck),
    );

    // Manual eval SHOULD still flash
    await page.locator("#play").click();
    await page.waitForTimeout(150);
    const manualFlashed = await page.evaluate(
      () => (window as unknown as { __flashed: boolean }).__flashed,
    );
    check("manual Play/Eval still triggers eval flash", manualFlashed);

    // 5. Metrics hidden by default, toggleable via Options menu, with instant hover tooltips
    const defaultMetrics = await page.evaluate(() => ({
      hudHidden: document.getElementById("hud-stats")?.hidden ?? false,
      audioHidden: document.getElementById("audio-chip")?.hidden ?? false,
      statusMetricsHidden: document.getElementById("status-metrics")?.hidden ?? true,
      statusText: document.getElementById("status")?.textContent?.trim() ?? "",
    }));
    check(
      "desktop hides metrics by default during playback (audio chip stays visible)",
      defaultMetrics.hudHidden &&
        !defaultMetrics.audioHidden &&
        defaultMetrics.statusMetricsHidden &&
        defaultMetrics.statusText === "playing",
      JSON.stringify(defaultMetrics),
    );
    // Open Options menu (index 5) -> Show Metrics
    await page.locator('.menu-trigger[data-m="5"]').click();
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const items = [...document.querySelectorAll<HTMLButtonElement>(".menu-item")];
      items.find((b) => b.textContent?.includes("Show Metrics"))?.click();
    });
    await page.waitForTimeout(300);
    const deskMetrics = await page.evaluate(() => {
      const hud = document.getElementById("hud-stats");
      const wrap = document.getElementById("status-metrics");
      const hudChips = hud ? [...hud.querySelectorAll<HTMLElement>(".metric-chip")] : [];
      const buf = wrap?.querySelector<HTMLElement>(".metric-chip");
      return {
        hudVisible: Boolean(hud && !hud.hidden && hud.getBoundingClientRect().width > 50),
        hudTexts: hudChips.map((c) => c.textContent?.trim() ?? ""),
        bufText: buf?.textContent?.trim() ?? "",
        audioHidden: document.getElementById("audio-chip")?.hidden ?? true,
      };
    });
    check(
      "Options -> Show Metrics reveals dsp/mem/fps, sample rate, and buf lookahead",
      deskMetrics.hudVisible &&
        !deskMetrics.audioHidden &&
        deskMetrics.hudTexts.length === 3 &&
        /^buf \d+ms$/.test(deskMetrics.bufText),
      JSON.stringify(deskMetrics),
    );
    // Focus dsp chip & buf chip to verify portal tooltips render cleanly without inline styles
    const deskTip = await page.evaluate(() => {
      const dsp = document.querySelector<HTMLElement>("#hud-stats .metric-chip");
      dsp?.focus();
      const dspTipText = document.getElementById("metric-tip")?.textContent ?? "";
      const dspTipBox = document.getElementById("metric-tip")?.getBoundingClientRect();
      const buf = document.querySelector<HTMLElement>("#status-metrics .metric-chip");
      buf?.focus();
      const bufTipText = document.getElementById("metric-tip")?.textContent ?? "";
      const bufTipBox = document.getElementById("metric-tip")?.getBoundingClientRect();
      return {
        dspTipOk:
          dspTipText.includes("DSP Load") &&
          Boolean(dspTipBox && dspTipBox.top >= 0 && dspTipBox.bottom <= window.innerHeight),
        bufTipOk:
          bufTipText.includes("Lookahead Buffer") &&
          Boolean(bufTipBox && bufTipBox.top >= 0 && bufTipBox.bottom <= window.innerHeight),
        inlineStyles: document.querySelectorAll('[style]:not(input[type="file"])').length,
      };
    });
    check(
      "desktop metric tooltips explain DSP Load and Lookahead Buffer with zero inline styles",
      deskTip.dspTipOk && deskTip.bufTipOk && deskTip.inlineStyles === 0,
      JSON.stringify(deskTip),
    );

    // 6. Ctrl+F Find keeps focus in Find input, NEVER edits score text, and suppresses floating tooltips while stepping matches
    const scoreBeforeFind =
      'setcps(1)\nnote("c3 e3 g3 c4").s("sawtooth").gain(0.4).fscope()._fscope()';
    await setEditorText(page, scoreBeforeFind);
    await page.waitForTimeout(120);
    await page.keyboard.press("Control+f");
    await page.waitForTimeout(180);
    await page.keyboard.type("gain");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(160);
    const findState = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const inp = document.querySelector<HTMLInputElement>(".find-input");
      const cnt = document.querySelector(".find-count")?.textContent?.trim() ?? "";
      const edVal = root?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "";
      const tipOpen = Boolean(root?.querySelector(".ed-tip.ed-tip-open"));
      return {
        findFocused: document.activeElement === inp,
        findValue: inp?.value ?? "",
        cnt,
        edVal,
        tipOpen,
      };
    });
    check(
      "Ctrl+F Find keeps focus in search input, preserves editor text, and hides tooltips while stepping matches",
      findState.findFocused &&
        findState.findValue === "gain" &&
        findState.cnt === "1/1" &&
        findState.edVal === scoreBeforeFind &&
        !findState.tipOpen,
      JSON.stringify(findState),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);

    // 6b. Browser Scale Picker has zero row tooltips and inserts valid colon-separated scales (e.g. C:neapolitan:major:pentatonic)
    await setEditorText(page, 'n("0 1 2 3").scale("C:major").s("piano").gain(0.0001)');
    await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const ta = root?.querySelector<HTMLTextAreaElement>(".ed-input");
      if (ta) {
        const at = ta.value.indexOf("C:major") + 2;
        ta.focus();
        ta.setSelectionRange(at, at);
      }
    });
    await page.locator('[data-rail="reference"]').click();
    await page.waitForTimeout(250);
    await page.locator("#side-body .sub-tab", { hasText: "Scales" }).click();
    await page.waitForTimeout(250);
    await page.locator("#side-body .panel-search").fill("neapolitan major pentatonic");
    await page.waitForTimeout(200);
    const scalePickerState = await page.evaluate(() => {
      const row = document.querySelector<HTMLElement>("#side-body .b-row:not([hidden])");
      const name = row?.querySelector(".b-name")?.textContent?.trim() ?? "";
      const rowTitle = row?.getAttribute("title") ?? "";
      const btnTitle = row?.querySelector(".b-ins")?.getAttribute("title") ?? "";
      row?.querySelector<HTMLButtonElement>(".b-ins")?.click();
      return { name, rowTitle, btnTitle };
    });
    await page.waitForTimeout(700);
    const scaleAfterInsert = await page.evaluate(() => ({
      text:
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
      err: document.getElementById("error")?.textContent?.trim() ?? "",
    }));
    check(
      "Scale picker suppresses row tooltips and inserts valid C:neapolitan:major:pentatonic with zero error",
      scalePickerState.name === "C:neapolitan:major:pentatonic" &&
        scalePickerState.rowTitle === "" &&
        scalePickerState.btnTitle === "" &&
        scaleAfterInsert.text.includes('scale("C:neapolitan:major:pentatonic")') &&
        scaleAfterInsert.err === "",
      JSON.stringify({ scalePickerState, scaleAfterInsert }),
    );
    await page.locator('[data-rail="reference"]').click();
    await page.waitForTimeout(150);

    // 7. Autocomplete does NOT nag mid-word (`.|fscope` -> `._|fscope`), while Ctrl+Space still triggers
    const acMid = await page.evaluate(() => {
      const root = document.getElementById("editor")?.shadowRoot;
      const ta = root?.querySelector<HTMLTextAreaElement>(".ed-input");
      if (!ta) return null;
      ta.focus();
      ta.value = 'note("c3").fscope()';
      ta.setSelectionRange(11, 11);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      // Insert `_` right after `.` before `fscope()`
      ta.value = 'note("c3")._fscope()';
      ta.setSelectionRange(12, 12);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      const autoOpenedMidWord = Boolean(root?.querySelector(".ed-ac.ed-ac-open"));
      // Bare `.` should not auto-open either
      ta.value = 'note("c3").';
      ta.setSelectionRange(11, 11);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      const autoOpenedBareDot = Boolean(root?.querySelector(".ed-ac.ed-ac-open"));
      // Explicit Ctrl+Space on bare `.` MUST open
      ta.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", ctrlKey: true, bubbles: true, cancelable: true }),
      );
      const manualOpened = Boolean(root?.querySelector(".ed-ac.ed-ac-open"));
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return { autoOpenedMidWord, autoOpenedBareDot, manualOpened };
    });
    check(
      "autocomplete does not nag mid-word (._fscope) or on bare dot, but opens on Ctrl+Space",
      Boolean(acMid && !acMid.autoOpenedMidWord && !acMid.autoOpenedBareDot && acMid.manualOpened),
      JSON.stringify(acMid),
    );

    // 8. View menu omits 12-item Visuals: list and offers clean Visuals panel toggle
    await page.locator('.menu-trigger[data-m="4"]').click();
    await page.waitForTimeout(150);
    const viewMenuCheck = await page.evaluate(() => {
      const labels = [...document.querySelectorAll<HTMLButtonElement>(".menu-item")].map(
        (b) => b.children[1]?.textContent?.trim() ?? b.textContent?.trim() ?? "",
      );
      return {
        hasLegacyVizList: labels.some((l) => l.startsWith("Visuals:")),
        hasVisualsToggle: labels.some((l) => l === "Visuals"),
      };
    });
    check(
      "View menu replaces Visuals:* list with clean Visuals panel toggle",
      !viewMenuCheck.hasLegacyVizList && viewMenuCheck.hasVisualsToggle,
      JSON.stringify(viewMenuCheck),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);

    // 9. Minimap renders crisp code overview strip cleanly (without busy visualizations)
    await setEditorText(page, scoreBeforeFind);
    await page.locator('.menu-trigger[data-m="4"]').click();
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      const items = [...document.querySelectorAll<HTMLButtonElement>(".menu-item")];
      items.find((b) => b.textContent?.includes("Minimap"))?.click();
    });
    await page.waitForTimeout(350);
    const mmCheck = await page.evaluate(() => {
      const cv = document
        .getElementById("editor")
        ?.shadowRoot?.querySelector<HTMLCanvasElement>(".ed-minimap");
      if (!cv || cv.width === 0 || cv.height === 0) return null;
      const data = cv.getContext("2d")?.getImageData(0, 0, cv.width, cv.height).data;
      if (!data) return null;
      let nonZero = 0;
      for (let i = 0; i < data.length; i += 16) {
        if (data[i + 3] > 20) nonZero += 1;
      }
      return { w: cv.width, h: cv.height, nonZero };
    });
    check(
      "minimap renders clean syntax-colored code overview strip",
      Boolean(mmCheck && mmCheck.nonZero > 20),
      JSON.stringify(mmCheck),
    );
    check(
      "desktop has zero HTTP >=400 responses",
      badResponses.length === 0,
      badResponses.join("; "),
    );

    // 10. Desktop Studio I/O parity: lane controls OFF by default -> enable in Settings, plus Webcam, MIDI Sync, and bottom-left Audio Dock
    await setEditorText(
      page,
      'setcps(0.5)\n$drums: s("bd sd").gain(0.0001)\n$bass: note("c2 g2").s("sawtooth").gain(0.0001)',
    );
    await page.waitForTimeout(150);
    const laneHiddenDesktop = await page.evaluate(
      () => document.getElementById("lane-bar")?.hidden ?? true,
    );
    await page.locator('[data-rail="settings"]').click();
    await page.waitForTimeout(200);
    await page.locator('[data-settings-tab="editor"]').click();
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".settings-row")];
      const row = rows.find((r) => r.textContent?.includes("Lane solo / mute bar"));
      row?.querySelector<HTMLButtonElement>("button")?.click();
    });
    await page.locator('[data-settings-tab="visuals"]').click();
    await page.waitForTimeout(100);
    const hasWebcamSetting = await page.evaluate(
      () => document.body.textContent?.includes("Hydra Webcam (s0.initCam)") ?? false,
    );
    await page.locator('[data-settings-tab="audio"]').click();
    await page.waitForTimeout(100);
    const hasAudioMidiSettings = await page.evaluate(() => {
      const txt = document.body.textContent ?? "";
      return (
        txt.includes("Audio output") &&
        !txt.includes("Audio profile") &&
        txt.includes("MIDI Input & Output") &&
        txt.includes("MIDI Clock Sync In") &&
        txt.includes("MIDI Clock Sync Out")
      );
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    const laneShownAfterSetting = await page.evaluate(() => ({
      visible: !(document.getElementById("lane-bar")?.hidden ?? true),
      pills: document.querySelectorAll("#lane-bar .lane-pill").length,
    }));
    await page.locator("#audio-chip").click();
    await page.waitForTimeout(180);
    const desktopDock = await page.evaluate(() => {
      const dock = document.getElementById("device-dock");
      const r = dock?.getBoundingClientRect();
      return {
        open: Boolean(dock && !dock.hidden),
        w: r ? Math.round(r.width) : 0,
        profCount: document.querySelectorAll(".dd-prof-btn").length,
        outItems: document.querySelectorAll(".dd-item").length,
        inlineStyles: document.querySelectorAll('[style]:not(input[type="file"])').length,
      };
    });
    await page.keyboard.press("Escape");
    check(
      "desktop lane controls are OFF by default and enable via Settings; Settings exposes Webcam/MIDI Sync; bottom-left Audio Dock is wider (>=500px) without audio profiles",
      laneHiddenDesktop &&
        laneShownAfterSetting.visible &&
        laneShownAfterSetting.pills === 2 &&
        hasWebcamSetting &&
        hasAudioMidiSettings &&
        desktopDock.open &&
        desktopDock.w >= 500 &&
        desktopDock.w <= 540 &&
        desktopDock.profCount === 0 &&
        desktopDock.outItems >= 2 &&
        desktopDock.inlineStyles === 0,
      JSON.stringify({
        laneHiddenDesktop,
        laneShownAfterSetting,
        hasWebcamSetting,
        hasAudioMidiSettings,
        desktopDock,
      }),
    );

    // 11. Export WAV dialog starts its Master Limiter toggle with the mixer, which is off, and #rec-btn opens live performance recording
    await page.locator('.menu-trigger[data-m="3"]').click();
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      const items = [...document.querySelectorAll<HTMLButtonElement>(".menu-item")];
      items.find((b) => b.textContent?.includes("Export WAV"))?.click();
    });
    await page.waitForTimeout(150);
    const exportLim = await page.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-export-limiter]");
      const before = btn?.getAttribute("aria-pressed");
      btn?.click();
      const after = btn?.getAttribute("aria-pressed");
      return { present: btn !== null, before, after };
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    await page.locator("#rec-btn").click();
    await page.waitForTimeout(180);
    const recBtnDock = await page.evaluate(() => ({
      open: !(document.getElementById("device-dock")?.hidden ?? true),
      hasPerf: Boolean(document.querySelector('[data-rec-action="perf"]')),
    }));
    await page.keyboard.press("Escape");
    check(
      "Export WAV starts the Master Limiter toggle with the mixer and header rec button opens Live Performance recorder",
      exportLim.present &&
        exportLim.before === "false" &&
        exportLim.after === "true" &&
        recBtnDock.open &&
        recBtnDock.hasPerf,
      JSON.stringify({ exportLim, recBtnDock }),
    );

    // 12. Desktop auto-save + multi-scene persistence across refresh (even with self-synced #r= hash) + live auto-eval
    await page.locator("#stop").click();
    await page.waitForTimeout(150);
    await page.locator('.menu-trigger[data-m="2"]').click();
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      const items = [...document.querySelectorAll<HTMLButtonElement>(".menu-item")];
      items.find((b) => b.textContent?.includes("New Scene"))?.click();
    });
    await page.waitForTimeout(200);
    await setEditorText(page, 'setcps(0.85)\nnote("e3 g3 b3").s("triangle").gain(0.0001)');
    // Wait past the 1500ms URL share-hash sync debounce so location.hash + localStorage.rustel.selfHash are populated
    await page.waitForTimeout(1750);
    // Now edit again right before reload (simulating quick edit + immediate refresh before hash sync)
    await setEditorText(page, 'setcps(0.95)\nnote("a3 c4 e4").s("triangle").gain(0.0001)');
    await page.waitForTimeout(120);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(700);
    const afterReload = await page.evaluate(() => {
      const ta = document
        .getElementById("editor")
        ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input");
      const crumb = document.getElementById("hud-scene")?.textContent ?? "";
      const storedRaw = localStorage.getItem("rustel.scenes.v1") ?? "";
      const stored = storedRaw ? JSON.parse(storedRaw) : null;
      return {
        text: ta?.value ?? "",
        crumb,
        sceneCount: Array.isArray(stored?.scenes) ? stored.scenes.length : 0,
        hasSharedDup: Array.isArray(stored?.scenes)
          ? stored.scenes.some((s: { name?: string }) => s.name === "shared")
          : false,
      };
    });
    // Start playback and test live auto-evaluate WITHOUT pressing Eval
    await clickCenter(page, page.locator("#play"));
    await page.waitForTimeout(900);
    const tempoBefore = await page.evaluate(
      () => document.getElementById("tempo")?.textContent ?? "",
    );
    await setEditorText(page, 'setcps(1.25)\nnote("a3 c4 e4").s("triangle").gain(0.0001)');
    await page.waitForTimeout(1200);
    const tempoAfter = await page.evaluate(
      () => document.getElementById("tempo")?.textContent ?? "",
    );
    check(
      "desktop auto-save preserves active scene & latest edits across reload and auto-evaluates live edits",
      afterReload.text.includes("setcps(0.95)") &&
        afterReload.text.includes('note("a3 c4 e4")') &&
        afterReload.sceneCount === 2 &&
        !afterReload.hasSharedDup &&
        tempoBefore.includes("0.95 cps") &&
        tempoAfter.includes("1.25 cps"),
      JSON.stringify({ afterReload, tempoBefore, tempoAfter }),
    );

    // 13. Live Performance session recording + scrubbable replay timeline above editor
    await page.locator("#rec-btn").click();
    await page.waitForTimeout(180);
    await page.locator('[data-rec-action="perf"]').click();
    await page.waitForTimeout(250);
    const perfActive = await page.evaluate(() => {
      const btn = document.getElementById("rec-btn");
      return {
        recording: btn?.classList.contains("rec-chip") ?? false,
        text: btn?.textContent ?? "",
      };
    });
    // Trigger an eval cue during recording, then stop recording via header #rec-btn
    await page.locator("#play").click();
    await page.waitForTimeout(200);
    await page.locator("#rec-btn").click();
    await page.waitForTimeout(250);
    // Open device dock -> record / in -> click replay on the saved performance tape
    await page.locator("#rec-btn").click();
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>("[data-tape-replay]")?.click();
    });
    await page.waitForTimeout(200);
    const replayCheck = await page.evaluate(() => {
      const bar = document.getElementById("replay-bar");
      const cv = bar?.querySelector("canvas.replay-cv");
      return {
        visible: Boolean(bar && !bar.hidden && bar.getBoundingClientRect().height >= 24),
        hasCanvas: cv !== null,
        inlineStyles: document.querySelectorAll('[style]:not(input[type="file"])').length,
      };
    });
    // Close replay bar
    await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>('#replay-bar [data-replay-act="close"]')?.click();
    });
    check(
      "Live Performance recording captures cues and mounts scrubbable replay timeline with zero inline styles",
      perfActive.recording &&
        perfActive.text.includes("PERF") &&
        replayCheck.visible &&
        replayCheck.hasCanvas &&
        replayCheck.inlineStyles === 0,
      JSON.stringify({ perfActive, replayCheck }),
    );

    await page.locator("#stop").click();
    await page.waitForTimeout(150);

    // 14. Hydra backdrop never persists into prefs.vizMode, stale localStorage heals on reload,
    //     multi-orbit .room() hits pre-warmed reverb with zero memory.grow, and [reset audio] works.
    await page.evaluate(() => {
      const raw = localStorage.getItem("rustel.prefs.v2");
      const p = raw ? JSON.parse(raw) : {};
      p.vizMode = "hydra";
      localStorage.setItem("rustel.prefs.v2", JSON.stringify(p));
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(700);
    const healedPrefs = await page.evaluate(() => {
      const p = JSON.parse(localStorage.getItem("rustel.prefs.v2") ?? "{}");
      return p.vizMode as string;
    });
    // Play a Hydra score -> Hydra canvas visible in stage backdrop, prefs.vizMode STILL not "hydra"
    await setEditorText(
      page,
      'await initHydra()\nosc(20).out()\nnote("c3").s("sine").gain(0.0001)',
    );
    await clickCenter(page, page.locator("#play"));
    await page.waitForTimeout(900);
    const hydraPlaying = await page.evaluate(() => {
      const canvases = [
        ...document.querySelectorAll<HTMLCanvasElement>("#stage-wrap > .viz-canvas"),
      ];
      const hydraCv = canvases.find((c) => c.id !== "viz-canvas");
      const p = JSON.parse(localStorage.getItem("rustel.prefs.v2") ?? "{}");
      return {
        hydraVisible: Boolean(hydraCv && !hydraCv.classList.contains("viz-hidden")),
        backdropOn:
          document.getElementById("stage-wrap")?.classList.contains("viz-backdrop") ?? false,
        persistedVizMode: p.vizMode as string,
      };
    });
    // Switch to a multi-orbit .room() non-Hydra score -> Hydra hides immediately & reverb uses 0 memory.grow
    await setEditorText(
      page,
      'stack(note("c3").s("sine").room(0.5).orbit(0), note("g3").s("sine").room(0.5).orbit(1)).gain(0.0001)',
    );
    await clickCenter(page, page.locator("#play"));
    await page.waitForTimeout(250);
    const memBeforeReverb = await page.evaluate(
      () => window.__rustelBench.telemetry()?.dspMemBytes ?? 0,
    );
    await page.waitForTimeout(1000);
    const afterNonHydra = await page.evaluate(() => {
      const canvases = [
        ...document.querySelectorAll<HTMLCanvasElement>("#stage-wrap > .viz-canvas"),
      ];
      const hydraCv = canvases.find((c) => c.id !== "viz-canvas");
      const t = window.__rustelBench.telemetry();
      return {
        hydraHidden: !hydraCv || hydraCv.classList.contains("viz-hidden"),
        reverbBytes: t?.reverbBytes ?? 0,
        dspMemBytes: t?.dspMemBytes ?? 0,
        late: t?.late ?? -1,
      };
    });
    // Examples panel: preview layers ON TOP of playing music without replacing score, and + insert appends non-destructively (1-step Undoable)
    const scoreBeforeEx = await page.evaluate(
      () =>
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
    );
    await page.locator('[data-rail="examples"]').click();
    await page.waitForTimeout(400);
    const exLoaded = await page.evaluate(() => ({
      cards: document.querySelectorAll(".ex-card").length,
      coloredTokens: document.querySelectorAll('.ex-card .ex-code [class^="tok-"]').length,
      fnTokens: document.querySelectorAll(".ex-card .ex-code .tok-function").length,
      inlineStyles: document.querySelectorAll('[style]:not(input[type="file"])').length,
    }));
    await page.locator(EXAMPLE).click();
    await page.waitForFunction(
      () => /playing over score/.test(document.querySelector(".ex-pv-label")?.textContent ?? ""),
      undefined,
      { timeout: 5000 },
    );
    const exPreviewing = await page.evaluate(() => {
      const barCv = document.querySelector<HTMLCanvasElement>(".ex-preview-bar .ex-prog-cv");
      const cardCv = document.querySelector<HTMLCanvasElement>(
        ".ex-card.is-previewing .ex-prog-cv",
      );
      return {
        barVisible: !(document.querySelector<HTMLElement>(".ex-preview-bar")?.hidden ?? true),
        barText: document.querySelector(".ex-pv-label")?.textContent ?? "",
        barProgW: barCv?.width ?? 0,
        cardProgW: cardCv?.width ?? 0,
        edVal:
          document
            .getElementById("editor")
            ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
        playing: window.__rustelBench.telemetry()?.playing ?? false,
      };
    });
    await page.locator('[data-ex-stop="1"]').click();
    await page.waitForTimeout(250);
    const exStopped = await page.evaluate(() => ({
      barHidden: document.querySelector<HTMLElement>(".ex-preview-bar")?.hidden ?? false,
      edVal:
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
      playing: window.__rustelBench.telemetry()?.playing ?? false,
    }));
    await page.locator("[data-ex-insert]").first().click();
    await page.waitForTimeout(300);
    const exInserted = await page.evaluate(
      () =>
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
    );
    await page.evaluate(() => {
      const ed = document.getElementById("editor");
      const ta = ed?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input");
      ta?.focus();
    });
    await page.keyboard.press("Control+z");
    await page.waitForTimeout(200);
    const exUndone = await page.evaluate(
      () =>
        document
          .getElementById("editor")
          ?.shadowRoot?.querySelector<HTMLTextAreaElement>(".ed-input")?.value ?? "",
    );
    await page.locator('[data-rail="examples"]').click();
    await page.waitForTimeout(150);
    check(
      "Examples show syntax-colored code, live progress bar on layered preview without replacing code, and non-destructive + insert (1-step Undo)",
      exLoaded.cards >= 200 &&
        exLoaded.coloredTokens > 50 &&
        exLoaded.fnTokens > 5 &&
        exLoaded.inlineStyles === 0 &&
        exPreviewing.barVisible &&
        exPreviewing.barText.includes("playing over score") &&
        exPreviewing.barProgW > 0 &&
        exPreviewing.cardProgW > 0 &&
        exPreviewing.edVal === scoreBeforeEx &&
        exPreviewing.playing &&
        exStopped.barHidden &&
        exStopped.edVal === scoreBeforeEx &&
        exStopped.playing &&
        exInserted.includes(scoreBeforeEx) &&
        exInserted.length > scoreBeforeEx.length + 10 &&
        exUndone === scoreBeforeEx,
      JSON.stringify({
        exLoaded,
        exPreviewing: {
          barVisible: exPreviewing.barVisible,
          barText: exPreviewing.barText,
          barProgW: exPreviewing.barProgW,
          cardProgW: exPreviewing.cardProgW,
          unchanged: exPreviewing.edVal === scoreBeforeEx,
          playing: exPreviewing.playing,
        },
        exStopped: {
          barHidden: exStopped.barHidden,
          unchanged: exStopped.edVal === scoreBeforeEx,
          playing: exStopped.playing,
        },
        keptOriginal: exInserted.includes(scoreBeforeEx),
        addedLen: exInserted.length - scoreBeforeEx.length,
        undoRestored: exUndone === scoreBeforeEx,
      }),
    );

    // The arrow function is valid in the editor's default language and invalid in Tidal.
    await clickCenter(page, page.locator("#stop"));
    await page.waitForTimeout(200);
    await setEditorText(page, 's("bd").every(2, x => x.fast(2))');
    await page.locator('#menu-bar .menu-trigger[data-m="2"]').click();
    await page.waitForTimeout(120);
    await page.locator('.menu-item[data-action="lang:tidal"]').click();
    await page.waitForTimeout(300);
    const preEvalTidalLint = await page.evaluate(() => {
      const hl = document
        .getElementById("editor")
        ?.shadowRoot?.querySelector<HTMLCanvasElement>(".ed-hl");
      let nonZero = 0;
      if (hl && hl.width > 0 && hl.height > 0) {
        const d = hl.getContext("2d")?.getImageData(0, 0, hl.width, hl.height).data;
        if (d) for (let i = 3; i < d.length; i += 16) if (d[i] > 0) nonZero += 1;
      }
      return {
        badgeClass: document.getElementById("problem-badge")?.className ?? "",
        badgeText: document.getElementById("problem-badge")?.textContent?.trim() ?? "",
        chipClass: document.getElementById("problems-chip")?.className ?? "",
        chipText: document.getElementById("problems-chip")?.textContent?.trim() ?? "",
        errHidden: document.getElementById("error")?.hidden ?? true,
        errText: document.getElementById("error")?.textContent?.trim() ?? "",
        squigglePx: nonZero,
        playing: window.__rustelBench.telemetry()?.playing ?? false,
      };
    });
    // Typing valid Tidal clears pre-eval lint automatically BEFORE evaluate
    await setEditorText(page, 'd1 $ n "0 2 4 7" # s "sine" # gain "0.0001"');
    await page.waitForTimeout(450);
    const preEvalTidalClean = await page.evaluate(() => ({
      badgeText: document.getElementById("problem-badge")?.textContent?.trim() ?? "",
      chipText: document.getElementById("problems-chip")?.textContent?.trim() ?? "",
      errHidden: document.getElementById("error")?.hidden ?? true,
      playing: window.__rustelBench.telemetry()?.playing ?? false,
    }));
    // Switching valid Tidal code back to Strudel flags pre-eval Strudel syntax error BEFORE evaluate
    await page.locator('#menu-bar .menu-trigger[data-m="2"]').click();
    await page.waitForTimeout(120);
    await page.locator('.menu-item[data-action="lang:strudel"]').click();
    await page.waitForTimeout(300);
    const preEvalStrudelLint = await page.evaluate(() => ({
      badgeClass: document.getElementById("problem-badge")?.className ?? "",
      errHidden: document.getElementById("error")?.hidden ?? true,
      errText: document.getElementById("error")?.textContent?.trim() ?? "",
    }));
    check(
      "Switching between Strudel and Tidal shows live pre-eval lint errors, wavy squiggles, and auto-clears before evaluate",
      preEvalTidalLint.badgeClass.includes("is-err") &&
        preEvalTidalLint.badgeText.includes("problem") &&
        preEvalTidalLint.chipClass.includes("has-err") &&
        !preEvalTidalLint.errHidden &&
        preEvalTidalLint.errText.includes("tidal:") &&
        preEvalTidalLint.squigglePx > 0 &&
        !preEvalTidalLint.playing &&
        preEvalTidalClean.badgeText === "✓ ready" &&
        preEvalTidalClean.chipText === "✓ 0" &&
        preEvalTidalClean.errHidden &&
        !preEvalTidalClean.playing &&
        preEvalStrudelLint.badgeClass.includes("is-err") &&
        !preEvalStrudelLint.errHidden,
      JSON.stringify({ preEvalTidalLint, preEvalTidalClean, preEvalStrudelLint }),
    );

    const langResults: Record<string, { badge: string; err: string; playing: boolean }> = {};
    for (const [lang, sample] of [
      ["tidal", 'd1 $ n "0 2 4 7" # s "sine" # gain "0.0001"'],
      ["mondo", "s sine : note [c3 e3 g3] : gain 0.0001"],
      ["scd", "{ SinOsc.ar(220) * 0.0001 }.play;"],
    ] as const) {
      await page.locator('#menu-bar .menu-trigger[data-m="2"]').click();
      await page.waitForTimeout(120);
      await page.locator(`.menu-item[data-action="lang:${lang}"]`).click();
      await page.waitForTimeout(120);
      await setEditorText(page, sample);
      const before = await page.evaluate(() => window.__rustelBench.telemetry()?.generation);
      await clickCenter(page, page.locator("#play"));
      await page.waitForFunction(
        (previous) => {
          const now = window.__rustelBench.telemetry();
          return now?.playing === true && now.generation !== previous;
        },
        before,
        { timeout: 5000 },
      );
      langResults[lang] = await page.evaluate(() => ({
        badge: document.getElementById("hud-scene")?.textContent ?? "",
        err: document.getElementById("error")?.hidden
          ? ""
          : (document.getElementById("error")?.textContent ?? ""),
        playing: window.__rustelBench.telemetry()?.playing ?? false,
      }));
    }
    await page.locator('#menu-bar .menu-trigger[data-m="2"]').click();
    await page.waitForTimeout(120);
    const langMenuInfo = await page.evaluate(() => ({
      hasMini: document.querySelectorAll('.menu-item[data-action="lang:mini"]').length > 0,
      groupText: document.querySelector(".menu-popup .menu-group")?.textContent?.trim() ?? "",
      labels: [
        ...document.querySelectorAll<HTMLElement>('.menu-item[data-action^="lang:"] .menu-label'),
      ].map((el) => el.textContent ?? ""),
    }));
    await page.locator('.menu-item[data-action="lang:strudel"]').click();
    await page.waitForTimeout(120);
    await setEditorText(page, 'note("c3").s("sine").gain(0.0001)');
    await page.waitForTimeout(350);
    const strudelBadge = await page.evaluate(
      () => document.getElementById("hud-scene")?.textContent ?? "",
    );
    check(
      "Scene Language offers Strudel, Mondo, Tidal and SuperCollider",
      langResults.tidal.badge.includes("[tidal]") &&
        langResults.tidal.err === "" &&
        langResults.tidal.playing &&
        langResults.mondo.badge.includes("[mondo]") &&
        langResults.mondo.err === "" &&
        langResults.mondo.playing &&
        langResults.scd.badge.includes("[scd]") &&
        langResults.scd.err === "" &&
        langResults.scd.playing &&
        !langMenuInfo.hasMini &&
        langMenuInfo.groupText === "Language" &&
        langMenuInfo.labels.join(",") === "Strudel,Mondo,Tidal,SuperCollider" &&
        !strudelBadge.includes("["),
      JSON.stringify({ langResults, langMenuInfo, strudelBadge }),
    );

    // Multi-orbit strip stays rock-steady across rests/staccato gaps (never appearing/disappearing mid-song)
    await setEditorText(
      page,
      [
        "setcps(1)",
        '$: note("c3 - - -").s("sqr").clip(0.3).o(1)',
        '$: note("- e3 - -").s("pulse").clip(0.3).o(2)',
        '$: note("- - g3 -").s("sqr").clip(0.3).o(3)',
        '$: note("- - - c4").s("sawtooth").clip(0.3).o(4)',
      ].join("\n"),
    );
    await clickCenter(page, page.locator("#play"));
    await page.waitForTimeout(1150);
    const orbitSnapshots: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      orbitSnapshots.push(
        await page.evaluate(() =>
          [...document.querySelectorAll("#orbit-strip .orbit-idx")]
            .map((e) => e.textContent ?? "")
            .join(","),
        ),
      );
      await page.waitForTimeout(140);
    }
    await page.locator("#stop").click();
    for (let i = 0; i < 50 && (await page.locator("#stop").isEnabled()); i += 1) {
      await page.waitForTimeout(100);
    }
    const orbitAfterStop = await page.evaluate(
      () => document.querySelectorAll("#orbit-strip .orbit-chip").length,
    );
    check(
      "Footer orbit meter strip stays steady across rests on orbits 1..4 and clears on stop",
      orbitSnapshots.every((s) => s === "1,2,3,4") && orbitAfterStop === 0,
      JSON.stringify({ orbitSnapshots, orbitAfterStop }),
    );

    // VS Code-style double-click in empty tab bar space opens a new tab (not on tabs, and targets the clicked split pane)
    const beforeDbl = await page.evaluate(() => {
      const leaf = document.querySelector<HTMLElement>(".pane-leaf");
      const tabs = [...(leaf?.querySelectorAll<HTMLElement>(".pane-tab") ?? [])];
      const bar = leaf?.querySelector<HTMLElement>(".pane-tabs");
      const last = tabs[tabs.length - 1];
      const br = bar?.getBoundingClientRect();
      const lr = last?.getBoundingClientRect();
      const firstRect = tabs[0]?.getBoundingClientRect();
      return {
        count: tabs.length,
        emptyX: lr && br ? Math.min(br.right - 12, lr.right + 48) : 0,
        emptyY: br ? br.top + br.height / 2 : 0,
        tabX: firstRect ? firstRect.left + firstRect.width / 2 : 0,
        tabY: firstRect ? firstRect.top + firstRect.height / 2 : 0,
      };
    });
    await page.mouse.dblclick(beforeDbl.emptyX, beforeDbl.emptyY);
    await page.waitForTimeout(200);
    const afterEmptyDbl = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll<HTMLElement>(".pane-tab")];
      const root = document.getElementById("editor")?.shadowRoot;
      const ta = root?.querySelector<HTMLTextAreaElement>(".ed-input");
      return { count: tabs.length, text: ta?.value ?? "" };
    });
    // Double-clicking ON a tab opens Rename sheet instead of creating a new tab
    await page.mouse.dblclick(beforeDbl.tabX, beforeDbl.tabY);
    await page.waitForTimeout(200);
    const afterTabDbl = await page.evaluate(() => ({
      count: document.querySelectorAll(".pane-tab").length,
      renameOpen: Boolean(document.querySelector(".sheet-box")),
    }));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
    // Split pane right, then double-click empty tab bar space in the SECOND pane -> opens new tab in pane 2
    await page.locator(".pane-act-split").first().click();
    await page.waitForTimeout(220);
    const splitBefore = await page.evaluate(() => {
      const leaves = [...document.querySelectorAll<HTMLElement>(".pane-leaf")];
      const p2 = leaves[1];
      const p2Tabs = [...(p2?.querySelectorAll<HTMLElement>(".pane-tab") ?? [])];
      const br = p2?.querySelector<HTMLElement>(".pane-tabs")?.getBoundingClientRect();
      const lr = p2Tabs[p2Tabs.length - 1]?.getBoundingClientRect();
      return {
        leafCount: leaves.length,
        p1Count: leaves[0]?.querySelectorAll(".pane-tab").length ?? 0,
        p2Count: p2Tabs.length,
        emptyX: lr && br ? Math.min(br.right - 12, lr.right + 36) : 0,
        emptyY: br ? br.top + br.height / 2 : 0,
      };
    });
    await page.mouse.dblclick(splitBefore.emptyX, splitBefore.emptyY);
    await page.waitForTimeout(220);
    const splitAfter = await page.evaluate(() => {
      const leaves = [...document.querySelectorAll<HTMLElement>(".pane-leaf")];
      return {
        p1Count: leaves[0]?.querySelectorAll(".pane-tab").length ?? 0,
        p2Count: leaves[1]?.querySelectorAll(".pane-tab").length ?? 0,
      };
    });
    // Double-clicking a tab's close button must close it without spawning a phantom tab in the newly empty area
    const closeTarget = await page.evaluate(() => {
      const leaves = [...document.querySelectorAll<HTMLElement>(".pane-leaf")];
      const p2 = leaves[1];
      const closeBtns = [...(p2?.querySelectorAll<HTMLElement>(".pane-tab-close") ?? [])];
      const lastClose = closeBtns[closeBtns.length - 1]?.getBoundingClientRect();
      return {
        totalBefore: document.querySelectorAll(".pane-tab").length,
        x: lastClose ? lastClose.left + lastClose.width / 2 : 0,
        y: lastClose ? lastClose.top + lastClose.height / 2 : 0,
      };
    });
    await page.mouse.dblclick(closeTarget.x, closeTarget.y);
    await page.waitForTimeout(200);
    const totalAfterCloseDbl = await page.evaluate(
      () => document.querySelectorAll(".pane-tab").length,
    );
    check(
      "Double-clicking empty tab bar space opens a new tab in that pane without misfiring on tabs or close buttons",
      afterEmptyDbl.count === beforeDbl.count + 1 &&
        afterEmptyDbl.text === "" &&
        afterTabDbl.count === afterEmptyDbl.count &&
        afterTabDbl.renameOpen &&
        splitBefore.leafCount >= 2 &&
        splitAfter.p1Count === splitBefore.p1Count &&
        splitAfter.p2Count === splitBefore.p2Count + 1 &&
        totalAfterCloseDbl === closeTarget.totalBefore - 1,
      JSON.stringify({
        beforeDbl,
        afterEmptyDbl,
        afterTabDbl,
        splitBefore,
        splitAfter,
        closeTarget,
        totalAfterCloseDbl,
      }),
    );

    // Restart playback, then open Audio Dock and verify 1-tap [reset audio] button resets cleanly while playing
    await setEditorText(page, 'note("c3").s("sine").gain(0.0001)');
    await clickCenter(page, page.locator("#play"));
    await page.waitForTimeout(250);
    await page.locator("#audio-chip").click();
    await page.waitForTimeout(200);
    const hasResetAudio = Boolean(await page.locator('[data-audio-reset="1"]').boundingBox());
    await page.locator('[data-audio-reset="1"]').click();
    await page.waitForTimeout(250);
    const resetState = await page.evaluate(() => ({
      toast: document.getElementById("toast")?.textContent ?? "",
      engineClass: document.getElementById("engine")?.className ?? "",
    }));
    check(
      "Hydra heals stale vizMode, stays score-scoped, multi-orbit .room() avoids memory.grow, and Audio Dock exposes reset audio",
      healedPrefs !== "hydra" &&
        hydraPlaying.hydraVisible &&
        hydraPlaying.backdropOn &&
        hydraPlaying.persistedVizMode !== "hydra" &&
        afterNonHydra.hydraHidden &&
        afterNonHydra.reverbBytes > 0 &&
        afterNonHydra.dspMemBytes === memBeforeReverb &&
        afterNonHydra.late === 0 &&
        hasResetAudio &&
        resetState.toast.includes("Audio reset") &&
        resetState.engineClass === "engine-wake",
      JSON.stringify({
        healedPrefs,
        hydraPlaying,
        memBeforeReverb,
        afterNonHydra,
        hasResetAudio,
        resetState,
      }),
    );

    if (await page.locator("#stop").isEnabled()) {
      await page.locator("#stop").click();
    }
    check("zero uncaught page errors", pageErrors.length === 0, pageErrors.join("; "));
  } finally {
    await browser.close();
  }
  return checks;
}

async function main(): Promise<void> {
  const pw = await loadPlaywright();
  const s = await serve({
    app: { host: "127.0.0.1", port: 0, root: resolve("dist/app") },
    engine: { host: "localhost", port: 0, root: resolve("dist/engine") },
  });
  try {
    await bundle({ outDir: "dist", appOrigin: s.appOrigin, engineOrigin: s.engineOrigin });
    const profiles: { id: string; engine: "webkit" | "chromium"; device: string }[] = [
      { id: "iphone15-webkit", engine: "webkit", device: "iPhone 15" },
      { id: "iphonese-webkit", engine: "webkit", device: "iPhone SE" },
      { id: "iphone15-landscape-webkit", engine: "webkit", device: "iPhone 15 landscape" },
      { id: "ipad-pro11-webkit", engine: "webkit", device: "iPad Pro 11" },
      { id: "ipad-pro11-landscape-webkit", engine: "webkit", device: "iPad Pro 11 landscape" },
      { id: "pixel7-chromium", engine: "chromium", device: "Pixel 7" },
      { id: "galaxy-tab-s9-chromium", engine: "chromium", device: "Galaxy Tab S9" },
    ];

    let failed = 0;
    for (const p of profiles) {
      if (filter && !p.id.toLowerCase().includes(filter)) continue;
      console.log(`\n== ${p.id} (${p.device}) ==`);
      const results = await runMobileProfile(pw, s.appOrigin, p);
      for (const r of results) {
        const mark = r.ok ? "PASS" : "FAIL";
        console.log(`  [${mark}] ${r.name}${r.detail ? ` (${r.detail})` : ""}`);
        if (!r.ok) failed += 1;
      }
    }

    if (!filter || "desktop".includes(filter)) {
      console.log("\n== desktop-chromium (1280x800) ==");
      const results = await runDesktopParity(pw, s.appOrigin);
      for (const r of results) {
        const mark = r.ok ? "PASS" : "FAIL";
        console.log(`  [${mark}] ${r.name}${r.detail ? ` (${r.detail})` : ""}`);
        if (!r.ok) failed += 1;
      }
    }

    if (failed > 0) {
      console.error(`\nmobile-test FAILED: ${failed} check(s) failed`);
      process.exitCode = 1;
    } else {
      console.log("\nmobile-test PASSED");
    }
  } finally {
    await s.close();
  }
}

await main();
