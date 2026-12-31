// Authentic rustel studio 7-menu bar: File, Edit, Scene, Transport, View, Options, Help.
// Zero inline styles; supports click, hover-switch while open, every key of the terminal Studio's
// menus, checkmarks, right-aligned shortcuts, and live theme preview on hover and focus.

import { focusBack, listKey } from "./panel-keys.ts";
import type { ScoreLanguage, ThemeId } from "./share.ts";
import type { StopAction } from "./stop.ts";

export interface MenuState {
  stopAction: StopAction;
  vim: boolean;
  vizMode: string;
  vizBackdrop: boolean;
  theme: ThemeId;
  sidePanel: string;
  bottomPanel: string;
  visualsOpen: boolean;
  pianoMode: boolean;
  lineNumbers: boolean;
  minimap: boolean;
  wordWrap: boolean;
  laneControls: boolean;
  inlineViz: boolean;
  recMode: "idle" | "perf" | "take" | "sample";
  zen: boolean;
  isMobile?: boolean;
  showMenu: boolean;
  showHeader: boolean;
  showFooter: boolean;
  showScope: boolean;
  showMetrics: boolean;
  masterMuted: boolean;
  autoEvaluate: boolean;
  intellisense: boolean;
  limiterOn: boolean;
  sceneRewinds: boolean;
  sceneLang?: ScoreLanguage;
  hasError: boolean;
}

type MenuEntry =
  | { sep: true }
  | { group: string }
  | {
      id: string;
      label: string;
      key?: string;
      checked?: (s: MenuState) => boolean;
      disabled?: (s: MenuState) => boolean;
      hidden?: (s: MenuState) => boolean;
      previewTheme?: ThemeId;
    };

interface MenuGroup {
  id: string;
  mnemonic: string;
  rest: string;
  items: MenuEntry[];
}

const MENUS: MenuGroup[] = [
  {
    id: "file",
    mnemonic: "F",
    rest: "ile",
    items: [
      { id: "scene:new", label: "New Scene", key: "Alt+N" },
      {
        id: "file:import-score",
        label: "Import Score (.strudel/.mondo/.tidal/.scd)...",
        key: "Ctrl+O",
      },
      { id: "file:import-midi", label: "Import MIDI (.mid)..." },
      { id: "file:import-samples", label: "Import Audio Samples..." },
      { sep: true },
      { id: "file:export-scene", label: "Export Scene" },
      { id: "file:export-set", label: "Export Set (.json)" },
      { id: "file:import-set", label: "Import Set (.json)...", key: "Ctrl+Shift+O" },
      { sep: true },
      { id: "file:share", label: "Copy Share Link", key: "Alt+S" },
      { id: "file:share-md", label: "Copy Markdown Link", key: "Alt+Shift+S" },
      { id: "file:clear-samples", label: "Clear Sample Cache" },
    ],
  },
  {
    id: "edit",
    mnemonic: "E",
    rest: "dit",
    items: [
      { id: "edit:undo", label: "Undo", key: "Ctrl+Z" },
      { id: "edit:redo", label: "Redo", key: "Ctrl+Y" },
      { sep: true },
      { id: "edit:copy-prebakes", label: "Copy with Prebakes" },
      { id: "edit:comment", label: "Toggle Comment", key: "Ctrl+/" },
      { id: "edit:format", label: "Format Score", key: "Shift+Alt+F" },
      { id: "edit:find", label: "Find...", key: "Ctrl+F" },
      { id: "edit:autocomplete", label: "Autocomplete", key: "Alt+Space / Ctrl+I" },
      { id: "edit:clear", label: "Clear All..." },
      { sep: true },
      {
        id: "edit:jump-error",
        label: "Jump to First Error",
        key: "Shift+F3",
        disabled: (s) => !s.hasError,
      },
      { id: "transport:play", label: "Evaluate Score", key: "Ctrl+Enter" },
    ],
  },
  {
    id: "scene",
    mnemonic: "S",
    rest: "cene",
    items: [
      { id: "scene:new", label: "New Scene", key: "Alt+N" },
      { id: "scene:duplicate", label: "Duplicate Scene", key: "F3" },
      { id: "scene:rename", label: "Rename Scene...", key: "F2" },
      { id: "scene:close", label: "Close Scene", key: "Alt+W" },
      { id: "scene:delete", label: "Delete Scene..." },
      { sep: true },
      { id: "scene:prev", label: "Previous Scene", key: "Ctrl+[" },
      { id: "scene:next", label: "Next Scene", key: "Ctrl+]" },
      { sep: true },
      {
        id: "scene:rewind",
        label: "Rewind on Play",
        key: "Ctrl+Shift+U",
        checked: (s) => s.sceneRewinds,
      },
      { sep: true },
      { group: "Language" },
      {
        id: "lang:strudel",
        label: "Strudel",
        key: ".strudel",
        checked: (s) => (s.sceneLang ?? "strudel") === "strudel",
      },
      {
        id: "lang:mondo",
        label: "Mondo",
        key: ".mondo",
        checked: (s) => s.sceneLang === "mondo",
      },
      {
        id: "lang:tidal",
        label: "Tidal",
        key: ".tidal",
        checked: (s) => s.sceneLang === "tidal",
      },
      {
        id: "lang:scd",
        label: "SuperCollider",
        key: ".scd",
        checked: (s) => s.sceneLang === "scd",
      },
      { sep: true },
      {
        id: "panel:examples",
        label: "Examples Library...",
        checked: (s) => s.bottomPanel === "examples",
      },
    ],
  },
  {
    id: "transport",
    mnemonic: "T",
    rest: "ransport",
    items: [
      { id: "transport:play", label: "Play / Update", key: "Ctrl+Enter" },
      { id: "transport:rewind", label: "Rewind Update (Cycle 0)", key: "Ctrl+Shift+S" },
      { id: "transport:stop", label: "Stop", key: "Ctrl+." },
      { sep: true },
      {
        id: "transport:rec-perf",
        label: "Record Live Performance",
        key: "Ctrl+Shift+P",
        checked: (s) => s.recMode === "perf",
      },
      {
        id: "transport:rec-take",
        label: "Record Mix Take",
        key: "Ctrl+Shift+R",
        checked: (s) => s.recMode === "take",
      },
      {
        id: "transport:rec-sample",
        label: "Record a Sample (Mic)",
        key: "Ctrl+H",
        checked: (s) => s.recMode === "sample",
      },
      { id: "transport:export-wav", label: "Export WAV...", key: "Ctrl+Shift+X" },
      { sep: true },
      { id: "master:up", label: "Master Volume +1 dB", key: "Ctrl+Shift+Up" },
      { id: "master:down", label: "Master Volume -1 dB", key: "Ctrl+Shift+Down" },
      { id: "master:reset", label: "Reset Master to 0 dB" },
      {
        id: "master:mute",
        label: "Mute Master",
        checked: (s) => s.masterMuted,
      },
    ],
  },
  {
    id: "view",
    mnemonic: "V",
    rest: "iew",
    items: [
      {
        id: "side:set",
        label: "Set Panel",
        key: "Ctrl+B",
        checked: (s) => s.sidePanel === "set",
      },
      {
        id: "side:knobs",
        label: "Knobs",
        key: "Alt+K",
        checked: (s) => s.sidePanel === "knobs",
      },
      {
        id: "side:outline",
        label: "Score Outline",
        key: "Alt+O",
        checked: (s) => s.sidePanel === "outline",
      },
      {
        id: "side:reference",
        label: "Reference & Sounds",
        key: "Ctrl+D / Alt+R",
        checked: (s) => s.sidePanel === "reference",
      },
      {
        id: "viz:tab",
        label: "Visuals",
        key: "Shift+F2",
        checked: (s) => s.visualsOpen,
      },
      { sep: true },
      {
        id: "panel:mixer",
        label: "Mixer Desk",
        key: "F4",
        checked: (s) => s.bottomPanel === "mixer",
      },
      {
        id: "panel:memory",
        label: "Memory Breakdown",
        checked: (s) => s.bottomPanel === "memory",
      },
      {
        id: "panel:midi",
        label: "Web MIDI",
        checked: (s) => s.bottomPanel === "midi",
      },
      {
        id: "panel:problems",
        label: "Problems",
        key: "Alt+E",
        checked: (s) => s.bottomPanel === "problems",
      },
      {
        id: "panel:log",
        label: "Log",
        key: "F9",
        checked: (s) => s.bottomPanel === "log",
      },
      { sep: true },
      { id: "view:piano", label: "Piano Mode", key: "Alt+P", checked: (s) => s.pianoMode },
      { id: "view:linenumbers", label: "Line Numbers", checked: (s) => s.lineNumbers },
      { id: "view:minimap", label: "Minimap", checked: (s) => s.minimap },
      { id: "view:wordwrap", label: "Word Wrap", checked: (s) => s.wordWrap },
      { id: "view:lanes", label: "Lane Solo / Mute", checked: (s) => s.laneControls },
      { id: "view:visualizers", label: "Visuals in the Score", checked: (s) => s.inlineViz },
      {
        id: "view:zen",
        label: "Zen Mode",
        key: "Ctrl+K / F11",
        checked: (s) => s.zen,
        hidden: (s) => Boolean(s.isMobile),
      },
      { sep: true },
      {
        id: "pane:split",
        label: "Split Pane Right",
        key: "Ctrl+\\",
        hidden: (s) => Boolean(s.isMobile),
      },
      { id: "pane:open-down", label: "Split Pane Down", hidden: (s) => Boolean(s.isMobile) },
      { id: "pane:hop", label: "Next Pane", key: "F10", hidden: (s) => Boolean(s.isMobile) },
      {
        id: "focus:panel",
        label: "Next Panel",
        key: "Shift+F10",
        hidden: (s) => Boolean(s.isMobile),
      },
      { id: "view:reset-layout", label: "Reset Layout" },
    ],
  },
  {
    id: "options",
    mnemonic: "O",
    rest: "ptions",
    items: [
      { id: "opt:settings", label: "Settings...", key: "Ctrl+," },
      { id: "opt:global-prebake", label: "Global Prebake" },
      { id: "opt:local-prebake", label: "Local Prebake" },
      { id: "opt:devices", label: "Audio, MIDI & Camera Devices...", key: "Ctrl+P" },
      { sep: true },
      {
        id: "opt:autoeval",
        label: "Auto-evaluate while typing",
        checked: (s) => s.autoEvaluate,
      },
      {
        id: "opt:intellisense",
        label: "Auto-suggest (Autocomplete)",
        checked: (s) => s.intellisense,
      },
      {
        id: "opt:vim",
        label: "Vim Mode",
        checked: (s) => s.vim,
        hidden: (s) => Boolean(s.isMobile),
      },
      { id: "opt:limiter", label: "Master Limiter", checked: (s) => s.limiterOn },
      { sep: true },
      { group: "Theme" },
      {
        id: "theme:dark",
        label: "Rustel Dark",
        checked: (s) => s.theme === "dark" || s.theme === "system",
        previewTheme: "dark",
      },
      {
        id: "theme:catppuccin-mocha",
        label: "Catppuccin Mocha",
        checked: (s) => s.theme === "catppuccin-mocha",
        previewTheme: "catppuccin-mocha",
      },
      {
        id: "theme:tokyo",
        label: "Tokyo Night",
        checked: (s) => s.theme === "tokyo",
        previewTheme: "tokyo",
      },
      {
        id: "theme:dracula",
        label: "Dracula",
        checked: (s) => s.theme === "dracula",
        previewTheme: "dracula",
      },
      {
        id: "theme:light",
        label: "Light",
        checked: (s) => s.theme === "light",
        previewTheme: "light",
      },
      {
        id: "opt:themes",
        label: "More themes...",
        checked: (s) =>
          !["dark", "system", "catppuccin-mocha", "tokyo", "dracula", "light"].includes(s.theme),
      },
      { sep: true },
      { id: "chrome:header", label: "Show Header", checked: (s) => s.showHeader },
      { id: "chrome:footer", label: "Show Footer", checked: (s) => s.showFooter },
      { id: "chrome:scope", label: "Show Master Scope", checked: (s) => s.showScope },
      { id: "chrome:metrics", label: "Show Metrics", checked: (s) => s.showMetrics },
    ],
  },
  {
    id: "help",
    mnemonic: "H",
    rest: "elp",
    items: [
      { id: "help:keys", label: "Keyboard Reference", key: "F1" },
      { id: "help:about", label: "About rustel studio" },
    ],
  },
];

/** Rows that PageUp and PageDown skip. */
const PAGE = 8;

export class StudioMenuBar {
  private readonly nav: HTMLElement;
  private readonly getState: () => MenuState;
  private readonly onAction: (actionId: string, menu: boolean) => void;
  private readonly onPreviewTheme: (theme: ThemeId | null) => void;

  private openIndex = -1;
  /** What had the keyboard before the menu. */
  private from: Element | null = null;
  private pressOpenedAt = 0;
  private suppressClickIdx = -1;
  private openedScrollLeft = 0;
  private readonly triggers: HTMLButtonElement[] = [];
  private popup: HTMLDivElement | null = null;
  private stopItem?: { item: HTMLButtonElement; label: HTMLSpanElement };
  private readonly popupSheet: CSSStyleSheet | null = null;

  constructor(
    nav: HTMLElement,
    getState: () => MenuState,
    onAction: (actionId: string, menu: boolean) => void,
    onPreviewTheme: (theme: ThemeId | null) => void,
  ) {
    this.nav = nav;
    this.getState = getState;
    this.onAction = onAction;
    this.onPreviewTheme = onPreviewTheme;
    if (typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in document) {
      this.popupSheet = new CSSStyleSheet();
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, this.popupSheet];
    }

    const existing = [...nav.querySelectorAll<HTMLButtonElement>(".menu-trigger")];
    for (let i = 0; i < MENUS.length; i += 1) {
      const group = MENUS[i];
      let btn = existing[i];
      if (!btn) {
        const slot = document.createElement("div");
        slot.className = "menu-slot";
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = "menu-trigger";
        btn.setAttribute("aria-haspopup", "menu");
        btn.setAttribute("aria-expanded", "false");
        const u = document.createElement("span");
        u.className = "menu-mnemonic";
        u.textContent = group.mnemonic;
        btn.append(u, group.rest);
        slot.append(btn);
        this.nav.append(slot);
      }

      btn.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "touch") {
          this.suppressClickIdx = -1;
          return;
        }
        e.preventDefault();
        this.suppressClickIdx = i;
        if (this.openIndex === i) this.close();
        else {
          this.pressOpenedAt = performance.now();
          this.open(i);
        }
      });
      btn.addEventListener("click", (e) => {
        if (this.suppressClickIdx === i) {
          this.suppressClickIdx = -1;
          return;
        }
        e.preventDefault();
        if (this.openIndex === i) this.close();
        else this.open(i);
        // A key made this click.
        if (e.detail === 0) this.items()[0]?.focus();
      });
      btn.tabIndex = i === 0 ? 0 : -1;
      btn.addEventListener("focus", () => {
        for (const trigger of this.triggers) trigger.tabIndex = trigger === btn ? 0 : -1;
      });
      btn.addEventListener("keydown", (e) => {
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        const { key } = e;
        const named = MENUS.findIndex((menu) => menu.mnemonic === key.toUpperCase());
        if (named >= 0 || key === "ArrowDown" || key === "ArrowUp") {
          this.triggers[named < 0 ? i : named]?.focus();
          this.open(named < 0 ? i : named);
          this.items()
            .at(key === "ArrowUp" ? -1 : 0)
            ?.focus();
        } else if (key === "ArrowRight" || key === "ArrowLeft") {
          const by = key === "ArrowRight" ? 1 : MENUS.length - 1;
          this.triggers[(i + by) % MENUS.length]?.focus();
        } else return;
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("mouseenter", () => {
        if (this.openIndex >= 0 && this.openIndex !== i) this.open(i);
      });

      this.triggers.push(btn);
    }

    document.addEventListener("pointerdown", (e) => {
      if (this.openIndex < 0) return;
      const t = e.target as Node;
      if (!this.nav.contains(t) && !this.popup?.contains(t)) this.close();
    });
    window.addEventListener("resize", () => this.close());
    this.nav.parentElement?.addEventListener(
      "scroll",
      () => {
        if (this.openIndex < 0) return;
        const sl = this.nav.parentElement?.scrollLeft ?? 0;
        if (Math.abs(sl - this.openedScrollLeft) > 6) this.close();
      },
      { passive: true },
    );
    // The open menu reads a key before the part that has the focus below it.
    window.addEventListener("keydown", (e) => this.onKey(e), true);
  }

  private onKey(e: KeyboardEvent): void {
    if (this.openIndex < 0 || e.isComposing) return;
    const key = listKey(e);
    if (/^(?:Shift|Control|Alt|Meta|AltGraph|CapsLock)$/.test(key)) return;
    const chord = key === e.key && (e.ctrlKey || e.altKey || e.metaKey);
    if (chord || key === "Tab" || /^F\d+$/.test(key)) {
      // On a Mac, this key types another character.
      const slash = e.key === "/" || e.code === "Slash";
      const toggle = slash && e.altKey && !e.ctrlKey && !e.metaKey;
      this.close(toggle);
      if (toggle) e.preventDefault();
      return;
    }
    const items = this.items();
    const last = items.length - 1;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const go = (to: number) => items[to]?.focus();
    if (key === "Escape") this.close(true);
    else if (key === "ArrowDown") go(at === last ? 0 : at + 1);
    else if (key === "ArrowUp") go(at <= 0 ? last : at - 1);
    else if (key === "ArrowRight") this.openNext(1);
    else if (key === "ArrowLeft") this.openNext(MENUS.length - 1);
    else if (key === "Home") go(0);
    else if (key === "End") go(last);
    else if (key === "PageDown") go(Math.min(last, at + PAGE));
    else if (key === "PageUp") go(Math.max(0, at - PAGE));
    else if (key === "Enter" || key === " ") items[at]?.click();
    else if (key.length === 1) {
      // A letter goes to the next entry that starts with it.
      const from = at + 1;
      const starts = (item: Element) =>
        item.querySelector(".menu-label")?.textContent?.toLowerCase().startsWith(key.toLowerCase());
      [...items.slice(from), ...items.slice(0, from)].find(starts)?.focus();
    }
    e.preventDefault();
    e.stopPropagation();
  }

  private openNext(by: number): void {
    this.open((this.openIndex + by) % MENUS.length);
    this.items()[0]?.focus();
  }

  isOpen(): boolean {
    return this.openIndex >= 0;
  }

  syncStop(action: StopAction): void {
    if (!this.stopItem) return;
    const { item, label } = this.stopItem;
    if (action === "idle" && document.activeElement === item) this.items()[0]?.focus();
    item.disabled = action === "idle";
    label.textContent = action === "cut" ? "Cut tail" : "Stop";
  }

  /** Closes the menu. The keyboard goes back to what had it, if the menu had it. */
  close(back = this.popup?.contains(document.activeElement) ?? false): void {
    if (this.openIndex < 0) return;
    this.triggers[this.openIndex]?.setAttribute("aria-expanded", "false");
    this.triggers[this.openIndex]?.classList.remove("is-open");
    this.popup?.remove();
    this.popup = null;
    this.stopItem = undefined;
    this.openIndex = -1;
    this.onPreviewTheme(null);
    const from = this.from;
    this.from = null;
    if (back) focusBack(from);
  }

  open(index: number, focusFirst = false): void {
    const from = this.openIndex < 0 ? document.activeElement : this.from;
    this.close(false);
    this.from = from;
    this.openIndex = index;
    this.openedScrollLeft = this.nav.parentElement?.scrollLeft ?? 0;
    const trigger = this.triggers[index];
    const group = MENUS[index];
    if (!trigger || !group) return;
    trigger.setAttribute("aria-expanded", "true");
    trigger.classList.add("is-open");

    const state = this.getState();
    const menu = document.createElement("div");
    menu.className = "menu-popup";
    menu.setAttribute("role", "menu");

    for (const entry of group.items) {
      if ("sep" in entry) {
        const hr = document.createElement("div");
        hr.className = "menu-sep";
        menu.append(hr);
        continue;
      }
      if ("group" in entry) {
        const hdr = document.createElement("div");
        hdr.className = "menu-group";
        hdr.setAttribute("role", "presentation");
        hdr.textContent = entry.group;
        menu.append(hdr);
        continue;
      }
      if (entry.hidden?.(state)) continue;
      const item = document.createElement("button");
      item.type = "button";
      item.className = "menu-item";
      item.setAttribute("role", entry.checked ? "menuitemcheckbox" : "menuitem");
      if (entry.checked) item.setAttribute("aria-checked", String(entry.checked(state)));
      item.tabIndex = -1;
      item.dataset.action = entry.id;
      item.disabled = entry.disabled?.(state) ?? false;

      const check = document.createElement("span");
      check.className = "menu-check";
      check.textContent = entry.checked?.(state) ? "✓" : "";

      const label = document.createElement("span");
      label.className = "menu-label";
      label.textContent = entry.label;
      if (entry.id === "transport:stop") {
        this.stopItem = { item, label };
        this.syncStop(state.stopAction);
      }

      const key = document.createElement("span");
      key.className = "menu-key";
      key.textContent = entry.key ?? "";

      item.append(check, label, key);
      for (const on of ["mouseenter", "focus"])
        item.addEventListener(on, () => this.onPreviewTheme(entry.previewTheme ?? null));
      let fired = false;
      const runItem = () => {
        if (item.disabled || fired) return;
        fired = true;
        this.close();
        this.onAction(entry.id, true);
      };
      item.addEventListener("pointerup", (e) => {
        if (e.pointerType !== "touch" && performance.now() - this.pressOpenedAt > 120) {
          e.preventDefault();
          runItem();
        }
      });
      item.addEventListener("click", (e) => {
        e.preventDefault();
        runItem();
      });
      menu.append(item);
    }

    menu.addEventListener("mouseleave", () => this.onPreviewTheme(null));
    // Mount on document.body as a fixed popup so horizontally-scrollable mobile `.menu-row` never clips it.
    document.body.append(menu);
    const vv = window.visualViewport;
    const vvLeft = vv ? vv.offsetLeft : 0;
    const vvTop = vv ? vv.offsetTop : 0;
    const vvW = vv ? vv.width : window.innerWidth;
    const vvH = vv ? vv.height : window.innerHeight;
    const trigRect = trigger.getBoundingClientRect();
    const top = Math.max(Math.round(vvTop), Math.round(trigRect.bottom));
    const maxH = Math.max(80, Math.floor(vvTop + vvH - top - 8));
    const rect = menu.getBoundingClientRect();
    const minLeft = Math.round(vvLeft) + 4;
    const maxLeft = Math.max(minLeft, Math.floor(vvLeft + vvW - rect.width - 4));
    const left = Math.max(minLeft, Math.min(Math.round(trigRect.left), maxLeft));
    this.popupSheet?.replaceSync(`.menu-popup{left:${left}px;top:${top}px;max-height:${maxH}px}`);
    this.popup = menu;
    if (focusFirst) this.items()[0]?.focus();
  }

  /** The entries of the open menu that can run. */
  private items(): HTMLButtonElement[] {
    if (!this.popup) return [];
    return [...this.popup.querySelectorAll<HTMLButtonElement>(".menu-item:not(:disabled)")];
  }
}
