// The keys of lists, panels, menus and dialogs. The arrows move, and with Vim on
// `j k h l` move too, as in the terminal Studio. A part with keys of its own
// takes them first, and what it leaves comes here.

let vimLists = (): boolean => false;

/** Sets when the Vim keys act as arrows. */
export function useVimLists(on: () => boolean): void {
  vimLists = on;
}

/** Whether `j k h l` act as arrows, and a search box rests in Command mode. */
export const vimListsOn = (): boolean => vimLists();

const VIM_KEYS: Record<string, string> = {
  j: "ArrowDown",
  k: "ArrowUp",
  h: "ArrowLeft",
  l: "ArrowRight",
  J: "ArrowDown",
  K: "ArrowUp",
  H: "ArrowLeft",
  L: "ArrowRight",
};
const VIM_PAGES: Record<string, string> = { d: "PageDown", u: "PageUp" };

/** The key a list reads: an arrow for a Vim key. */
export function listKey(event: KeyboardEvent): string {
  const { key, ctrlKey, altKey, metaKey } = event;
  if (altKey || metaKey || !vimLists()) return key;
  const keys = ctrlKey ? VIM_PAGES : VIM_KEYS;
  return Object.hasOwn(keys, key) ? keys[key] : key;
}

/** The names of the arrows in a hint: up and down, left, right. */
export const arrowNames = (): [string, string, string] =>
  vimLists() ? ["j k", "h", "l"] : ["↑↓", "←", "→"];

/** Text put in a one-line field: line breaks and tabs become one space. */
export const oneLine = (text: string): string =>
  text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: a field shows no control characters.
    .replace(/[\0-\x1f\x7f]/g, "");

/** Messages of the terminal Studio for a search box with Vim on. */
export const INSERT_NOTE = "insert mode - Esc returns to command";
export const COMMAND_NOTE = "command mode - i or a types";

// ── Where the focus can go ───────────────────────────────────────────────────

const CONTROLS = "button,input,select,textarea,a[href],summary,[tabindex]";
/** Tabs that open as the arrows go over them. */
const STRIPS = ".sub-tabs,.dd-tabs,.knob-seg";
const OPEN_TAB = '[aria-pressed="true"],[aria-selected="true"]';

/** The controls of a part that the arrows reach, in reading order. A control
 * with `data-tab-only` is left to Tab. */
export function controlsIn(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(CONTROLS)].filter(
    (el) =>
      el.tabIndex >= 0 &&
      el.dataset.tabOnly === undefined &&
      !el.matches(":disabled") &&
      el.getClientRects().length > 0 &&
      (typeof getComputedStyle !== "function" || getComputedStyle(el).visibility !== "hidden"),
  );
}

const sameRow = (a: DOMRect, b: DOMRect): boolean =>
  Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > Math.min(a.height, b.height) / 2;

const isAfter = (from: Element, el: Element): boolean =>
  (from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

/** The control an arrow goes to: the next one in the row, or the nearest one in
 * the next row. */
export function controlToward(
  root: ParentNode,
  from: Element,
  key: string,
): HTMLElement | undefined {
  const box = from.getBoundingClientRect();
  const all = controlsIn(root)
    .filter((el) => el !== from)
    .map((el) => ({ el, at: el.getBoundingClientRect(), after: isAfter(from, el) }));
  const forward = key === "ArrowDown" || key === "ArrowRight";
  const rest = all.filter(({ after }) => after === forward);
  if (!forward) rest.reverse();
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const gap = (at: DOMRect) => (forward ? at.left - box.right : box.left - at.right);
    const row = all.filter(({ at }) => sameRow(at, box) && gap(at) > -3);
    row.sort((a, b) => gap(a.at) - gap(b.at));
    return (row[0] ?? rest[0])?.el;
  }
  const past = rest.filter(({ at }) =>
    forward ? at.top > box.bottom - 3 : at.bottom < box.top + 3,
  );
  const middle = (at: DOMRect) => Math.abs(at.left + at.width / 2 - box.left - box.width / 2);
  const row = past.filter(({ at }) => sameRow(at, past[0].at));
  row.sort((a, b) => middle(a.at) - middle(b.at));
  const to = row[0]?.el;
  return to?.closest(STRIPS)?.querySelector<HTMLElement>(OPEN_TAB) ?? to;
}

const canScroll = (el: Element): boolean =>
  el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY);

const hasRoom = (el: Element, down: boolean): boolean =>
  down ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0;

/** The part that scrolls around an element, or the first one of the panel. */
function scrollArea(root: HTMLElement, from: Element): Element | undefined {
  for (let el: Element | null = from; el && root.contains(el); el = el.parentElement)
    if (canScroll(el)) return el;
  return [root, ...root.querySelectorAll("*")].find(canScroll);
}

const SCROLL_STEP = 48;

/** Up or Down: text scrolls until the next control is in reach. */
function moveVertical(root: HTMLElement, from: HTMLElement, key: string): boolean {
  const down = key === "ArrowDown";
  const by = down ? SCROLL_STEP : -SCROLL_STEP;
  if (canScroll(from) && hasRoom(from, down)) {
    from.scrollBy(0, by);
    return true;
  }
  const to = controlToward(root, from, key);
  const area = scrollArea(root, to ?? from);
  if (area && hasRoom(area, down)) {
    const view = area.getBoundingClientRect();
    const at = to?.getBoundingClientRect();
    const reach = view.height / 2;
    if (!at || (down ? at.top > view.bottom + reach : at.bottom < view.top - reach)) {
      area.scrollBy(0, by);
      return true;
    }
  }
  to?.focus();
  return to !== undefined;
}

/** Replaces the controls of a panel, and gives the focus back to the control
 * that took the place of the focused one. A panel that has the focus itself, or
 * whose pane has it, was empty before, and gives it to its first control. */
export function keepFocus(root: HTMLElement, render: () => void): void {
  const before = document.activeElement;
  const waits = before !== document.body && before?.contains(root);
  if (!(before instanceof HTMLElement) || !(waits || root.contains(before))) {
    render();
    return;
  }
  if (waits) {
    render();
    const controls = controlsIn(root);
    (controls.find((el) => el.dataset.keys !== undefined) ?? controls[0])?.focus();
    return;
  }
  const nameOf = (el: HTMLElement) =>
    el.dataset.focus ?? el.getAttribute("aria-label") ?? (el.title || el.textContent);
  const at = controlsIn(root).indexOf(before);
  const name = nameOf(before);
  const { scrollTop } = scrollArea(root, before) ?? root;
  render();
  if (before.isConnected) {
    if (document.activeElement !== before) before.focus({ preventScroll: true });
    return;
  }
  const next = controlsIn(root);
  const twins = next.filter((el) => el.tagName === before.tagName && nameOf(el) === name);
  const near = (list: HTMLElement[]) =>
    list.sort((a, b) => Math.abs(next.indexOf(a) - at) - Math.abs(next.indexOf(b) - at))[0];
  const to = near(twins) ?? next[Math.min(Math.max(at, 0), next.length - 1)];
  to?.focus({ preventScroll: true });
  const area = scrollArea(root, to ?? root);
  if (area) area.scrollTop = scrollTop;
}

// ── Keys of the parts of the page ────────────────────────────────────────────

/** The parts in which the arrows stay. */
const PARTS =
  ".sheet-box,.device-dock,.replay-bar,.side-dock,.bottom-dock,.pane-leaf,.activity-rail," +
  ".studio-top,.studio-footer,.find-bar,.sliders-bar,.lane-bar";
/** The parts that close on Escape by themselves. */
const CLOSES = ".sheet-box,.device-dock,.find-bar";
/** The parts that say who has the keyboard when a letter does nothing. */
const PANELS = ".device-dock,.side-dock,.bottom-dock,.pane-leaf";
/** What scrolls and holds the controls of a part, below its head. */
const BODY = ".sheet-body,.dock-body,.pane-body,.dd-body";

export interface PanelKeyHost {
  /** Gives the keyboard to the score. */
  toScore(): void;
  say(text: string): void;
  /** What Vim's `p` puts in a search box. */
  register(): Promise<{ text: string; clipboard: boolean }>;
}

let keyHost: PanelKeyHost | null = null;

/** Gives the keyboard back to what had it before a menu or a dialog, or to the score. */
export function focusBack(from: Element | null): void {
  const back = from instanceof HTMLElement && from !== document.body && !from.matches(".editor");
  if (back && from.getClientRects().length > 0) from.focus();
  // A finger would open the keyboard of the screen.
  else if (!matchMedia("(pointer:coarse)").matches) keyHost?.toScore();
}

const TEXT_TYPES = /^(?:text|search|number|email|url|password|tel)$/;
const isText = (el: Element): el is HTMLInputElement | HTMLTextAreaElement =>
  el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && TEXT_TYPES.test(el.type));

const tell = (el: HTMLElement): void => {
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
};

function stepSelect(select: HTMLSelectElement, by: number): void {
  let at = select.selectedIndex + by;
  while (select.options[at]?.disabled) at += by;
  if (!select.options[at]) return;
  select.selectedIndex = at;
  tell(select);
}

function isOpen(select: HTMLSelectElement): boolean {
  try {
    return select.matches(":open");
  } catch {
    return false;
  }
}

/** Goes to a search box with the caret at the end. */
export function typeIn(box: HTMLInputElement): void {
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
}

async function pasteInto(box: HTMLInputElement, host: PanelKeyHost): Promise<void> {
  const { text, clipboard } = await host.register();
  const put = oneLine(text);
  if (put === "") {
    host.say(clipboard ? "the clipboard has no text" : "nothing yanked yet");
    return;
  }
  box.value += put;
  box.dispatchEvent(new Event("input", { bubbles: true }));
  typeIn(box);
}

/** A key that types: with Vim on it moves the panel between Command and Insert. */
function letterKey(event: KeyboardEvent, root: HTMLElement, host: PanelKeyHost): boolean {
  const { key } = event;
  const box = [...root.querySelectorAll<HTMLInputElement>('input[type="search"]')].find(
    (el) => el.getClientRects().length > 0,
  );
  if (box && key === "/") {
    typeIn(box);
    if (vimLists()) host.say(INSERT_NOTE);
    return true;
  }
  if (box && !vimLists()) {
    // The browser types the letter in the field that has the focus by then.
    typeIn(box);
    return false;
  }
  if (box && (key === "i" || key === "a")) {
    typeIn(box);
    host.say(INSERT_NOTE);
  } else if (box && key === "p") void pasteInto(box, host);
  else if (box) host.say("press i or a to type");
  else if (root.matches(PANELS)) {
    const title = root.querySelector(
      ".dock-title,.pane-tab.is-active .pane-tab-label,.dd-title",
    )?.textContent;
    host.say(`the ${title || "panel"} has the keyboard - Esc gives it back to the score`);
  } else return false;
  return true;
}

/** Opens the tab next to the focused one, and stays on the tabs. */
function stepTab(root: HTMLElement, strip: Element, from: HTMLElement, by: number): void {
  const tabs = controlsIn(strip);
  const to = tabs[(tabs.indexOf(from) + by + tabs.length) % tabs.length];
  const name = to.textContent;
  to.click();
  if (to.isConnected) {
    to.focus();
    return;
  }
  for (const el of root.querySelectorAll<HTMLElement>(STRIPS))
    controlsIn(el)
      .find((tab) => tab.textContent === name)
      ?.focus();
}

function partKey(
  event: KeyboardEvent,
  from: HTMLElement,
  root: HTMLElement,
  host: PanelKeyHost,
): boolean {
  const { key } = event;
  const text = isText(from);
  if (key === "Escape") {
    if (text && from.matches('[type="search"]') && vimLists() && !root.matches(CLOSES)) {
      const list = controlToward(root, from, "ArrowDown");
      if (list) {
        list.focus();
        host.say(COMMAND_NOTE);
        return true;
      }
    }
    if (root.matches(CLOSES)) return false;
    host.toScore();
    return true;
  }
  if (from instanceof HTMLTextAreaElement) return false;
  const input = from instanceof HTMLInputElement ? from : null;
  const select = from instanceof HTMLSelectElement ? from : null;
  if (select && isOpen(select)) return false;
  switch (key) {
    case "ArrowUp":
    case "ArrowDown":
      if (input?.type === "number") return false;
      if (
        key === "ArrowDown" &&
        from.closest(".pane-bar") &&
        !root.querySelector(".pane-tab.is-active.is-panel-tab")
      ) {
        const scoreInput = root
          .querySelector(".editor")
          ?.shadowRoot?.querySelector<HTMLElement>(".ed-input");
        if (scoreInput) scoreInput.focus();
        else host.toScore();
        return true;
      }
      // A slider keeps its value: only Left and Right change it.
      return moveVertical(root, from, key) || input?.type === "range";
    case "ArrowLeft":
    case "ArrowRight": {
      const by = key === "ArrowRight" ? 1 : -1;
      if (text) return false;
      if (select) stepSelect(select, by);
      else if (input?.type === "range") {
        if (event.isTrusted) return false;
        if (by > 0) input.stepUp();
        else input.stepDown();
        tell(input);
      } else {
        const strip = from.closest(STRIPS);
        if (strip) stepTab(root, strip, from, by);
        else if (from.matches(".settings-toggle[aria-pressed]")) {
          // Right turns a switch on, and Left turns it off.
          if ((from.getAttribute("aria-pressed") === "true") !== by > 0) from.click();
        } else controlToward(root, from, key)?.focus();
      }
      return true;
    }
    case "PageUp":
    case "PageDown": {
      const area = scrollArea(root, from);
      area?.scrollBy(0, area.clientHeight * (key === "PageDown" ? 0.9 : -0.9));
      return area !== undefined;
    }
    case "Home":
    case "End": {
      if (text || select || input?.type === "range") return false;
      if (canScroll(from)) from.scrollTop = key === "Home" ? 0 : from.scrollHeight;
      else
        controlsIn(root.querySelector(BODY) ?? root)
          .at(key === "Home" ? 0 : -1)
          ?.focus();
      return true;
    }
    case "Enter":
      if (input?.type === "checkbox") input.click();
      else if (select) select.showPicker?.();
      else return false;
      return true;
    default:
      return key.length === 1 && key !== " " && !text && !select && letterKey(event, root, host);
  }
}

/** Gives the arrows, the page keys and Escape to each part of the page that has
 * no key of its own for them. A Vim key goes out again as the arrow it stands
 * for, so a part reads arrows only. */
export function wirePanelKeys(host: PanelKeyHost): void {
  keyHost = host;
  document.addEventListener("keydown", (event) => {
    const from = event.target;
    if (event.defaultPrevented || event.isComposing || !(from instanceof HTMLElement)) return;
    if (from === document.body || from.closest(".editor")) return;
    if (from instanceof HTMLSelectElement && isOpen(from)) return;
    const key = isText(from) && !event.ctrlKey ? event.key : listKey(event);
    if (key !== event.key) {
      if (event.ctrlKey && from instanceof HTMLTextAreaElement) return;
      const { shiftKey, repeat } = event;
      const handled = !from.dispatchEvent(
        new KeyboardEvent("keydown", { key, shiftKey, repeat, bubbles: true, cancelable: true }),
      );
      if (handled || !event.ctrlKey) event.preventDefault();
      return;
    }
    // A chord goes on to the app.
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const root = from.closest<HTMLElement>(PARTS);
    if (root && partKey(event, from, root, host)) event.preventDefault();
  });
}
