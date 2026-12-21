import type { SampleStatusEvent } from "../protocol.ts";
import type { StudioBrowser } from "./browser.ts";
import type { CompletionItem } from "./complete.ts";

let sheet: CSSStyleSheet | undefined;

function styleMenu(menu: HTMLElement): void {
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      .ed-ac-open {
        display:block; position:absolute; z-index:10; box-sizing:border-box;
        max-height:min(208px,100% - 12px); min-width:min(16rem,100% - 12px);
        max-width:min(24rem,100% - 12px); overflow:auto; overscroll-behavior:contain;
        background:var(--surface); border:1px solid var(--border); border-radius:4px;
        box-shadow:0 6px 18px rgba(0,0,0,.34); font-size:.8125rem;
      }
      .ed-ac-item {
        display:flex; align-items:center; gap:8px; padding:0 8px; min-height:26px;
        cursor:pointer; color:var(--editor-fg);
      }
      .ed-ac-item span {white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
      .ed-ac-item span:first-child {flex:1 0 auto; max-width:68%}
      .ed-ac-detail {font-size:.72rem; opacity:.72; max-width:13rem}
      .ed-ac-sel {background:var(--focus); color:var(--accent-fg)}
      .ed-ac-sel .ed-ac-detail {opacity:.92}
      .ed-ac-item button {
        display:grid; place-items:center; color:inherit; background:none; font:inherit;
        border:0; border-left:1px solid color-mix(in srgb,currentColor 22%,transparent);
        flex:none; width:34px; height:30px; margin:0 -8px 0 auto; cursor:pointer;
        touch-action:manipulation;
      }
      .ed-ac-item button:active {background:color-mix(in srgb,currentColor 18%,transparent)}
      .ed-ac-item button:not([aria-busy=true])::before {content:"▶"}
      .ed-ac-item button[data-playing]::before {content:"♫"}
      .ed-ac-item button[data-failed]::before {content:"↻"}
      .ed-touch .ed-ac-item {min-height:44px}
      .ed-touch .ed-ac-item button {width:48px; height:44px}
      .ed-touch .ed-ac-open {width:min(21rem,100% - 12px)}
      .ed-ac-item button[data-muted] {width:58px; font-size:.75rem}
      .ed-ac-item button[data-muted]::before {content:"unmute"}
      .ed-ac-item button[aria-busy=true]::after {
        content:""; width:12px; height:12px; border:2px solid;
        border-right-color:transparent; border-radius:50%; animation:ac-spin .75s linear infinite;
      }
      @keyframes ac-spin {to {transform:rotate(1turn)}}
      @media (prefers-reduced-motion:reduce) {
        .ed-ac-item button[aria-busy=true]::after {animation:none}
      }
    `);
  }
  const root = menu.getRootNode() as ShadowRoot;
  if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets.push(sheet);
}

function rootMidi(root: string): number {
  const match = /^([a-g])([#b]?)(-?\d+)?$/i.exec(root);
  if (!match) return 60;
  const pitch = "C D EF G A B".indexOf(match[1].toUpperCase());
  const accidental = match[2] === "#" ? 1 : match[2] === "b" ? -1 : 0;
  const note = 12 * (Number(match[3] ?? 4) + 1) + pitch + accidental;
  return note >= 0 && note <= 115 ? note : 60;
}

function setAction(button: HTMLButtonElement, label: string, muted: boolean): void {
  const action = muted ? `Unmute and preview ${label}` : `Preview ${label}`;
  button.toggleAttribute("data-muted", muted);
  button.setAttribute("aria-label", action);
  button.title = `${action} (Ctrl+Shift+Space)`;
}

export class CompletionMenu {
  // A cached sound may send no load events. Never retain a dismissed menu.
  private active?: { sound: string; button: WeakRef<HTMLButtonElement> };
  private previewing = false;
  private readonly stopAudition?: () => void;

  constructor(stopAudition?: () => void) {
    this.stopAudition = stopAudition;
  }

  onClose(stopAudition?: () => void): void {
    const active = this.active;
    const shouldStop = this.previewing || active !== undefined;
    this.active = undefined;
    this.previewing = false;
    active?.button.deref()?.removeAttribute("aria-busy");
    if (shouldStop) (stopAudition ?? this.stopAudition)?.();
  }

  onSampleStatus(sound: string, _variant: number, state: SampleStatusEvent["state"]): void {
    if (!this.active || this.active.sound !== sound) return;
    const button = this.active.button.deref();
    button?.setAttribute("aria-busy", String(state === "loading"));
    button?.removeAttribute("data-playing");
    button?.toggleAttribute("data-failed", state === "failed");
    if (state === "failed" || state === "evicted") {
      this.active = undefined;
      if (state === "failed") this.previewing = false;
    }
  }

  onPeak(peak: number): void {
    if (!this.active) return;
    const button = this.active.button.deref();
    if (!button?.isConnected) {
      this.active = undefined;
    } else if (button.getAttribute("aria-busy") !== "true") {
      // Silence between notes or before a sample loads does not end the request.
      button.toggleAttribute("data-playing", peak > 0);
    }
  }

  render(menu: HTMLElement, items: readonly CompletionItem[], browser: StudioBrowser): void {
    styleMenu(menu);
    const list = document.createDocumentFragment();
    for (const [index, entry] of items.entries()) {
      const row = document.createElement("div");
      row.className = index === 0 ? "ed-ac-item ed-ac-sel" : "ed-ac-item";
      row.dataset.i = String(index);
      const label = document.createElement("span");
      label.textContent = entry.label;
      row.append(label);
      if (entry.detail) {
        const detail = document.createElement("span");
        detail.className = "ed-ac-detail";
        detail.textContent = entry.detail;
        row.append(detail);
      }
      const preview = entry.preview;
      if (preview) {
        const button = document.createElement("button");
        button.type = "button";
        setAction(button, entry.label, browser.previewMuted);
        button.setAttribute("aria-keyshortcuts", "Control+Shift+Space");
        // A touch can end without a click while the keyboard is open.
        // Keep focus in the score and let pointerdown reach the menu blur guard.
        let tapped = false;
        button.onpointerdown = (event) => {
          tapped = false;
          event.preventDefault();
        };
        // Do not let a follow-up click hit the row or editor when the keyboard moves.
        button.ontouchend = (event) => event.preventDefault();
        button.onpointerup = (event) => {
          if (event.pointerType !== "touch" || !event.isPrimary) return;
          const { left, right, top, bottom } = button.getBoundingClientRect();
          if (
            event.clientX < left ||
            event.clientX > right ||
            event.clientY < top ||
            event.clientY > bottom
          )
            return;
          tapped = true;
          button.click();
        };
        button.onclick = (event) => {
          if (tapped && event.detail !== 0) return;
          if (button.getAttribute("aria-busy") === "true") return;
          if (button.hasAttribute("data-muted")) {
            browser.unmutePreview();
            for (const [i, item] of items.entries()) {
              const control = menu.children[i]?.querySelector("button");
              if (control) setAction(control, item.label, false);
            }
          }
          const previous = this.active?.button.deref();
          previous?.removeAttribute("aria-busy");
          previous?.removeAttribute("data-playing");
          button.removeAttribute("data-failed");
          const sound =
            preview.kind === "sound"
              ? browser.auditionSound(preview.sound)
              : browser.auditionTheory(preview.kind, preview.semis, rootMidi(preview.root));
          this.active = { sound, button: new WeakRef(button) };
          this.previewing = true;
        };
        row.append(button);
      }
      list.append(row);
    }
    menu.replaceChildren(list);
  }
}
