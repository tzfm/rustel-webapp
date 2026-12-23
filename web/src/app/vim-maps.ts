// The Vim keys a player can map, and the maps the Studio ships. The file syntax
// is that of a vimrc. Lines the Studio cannot use are skipped, so a real vimrc
// works as it is.

export type MapMode = "normal" | "insert" | "visual" | "operator";

/** One step of a replacement: a key, or an action of the Studio. */
export type MapStep = { key: string } | { action: string };

export interface VimMap {
  keys: string[];
  steps: MapStep[];
}

export type VimMaps = Record<MapMode, VimMap[]>;

const MAX_MAPS = 256;
const MAX_KEYS = 64;
const MAX_FILE = 64 * 1024;

/** The maps the terminal Studio ships. A line of the player replaces a map with
 * the same keys. */
const DEFAULTS = `nnoremap gd <Action:docs>
nnoremap <Space>V <Action:visualizers>
nnoremap <Space>O <Action:set-panel>
nnoremap U <Action:update>
vnoremap U <Action:update>
nnoremap Q <Action:stop>
vnoremap Q <Action:stop>
nnoremap ]$ /\\$<CR>
nnoremap [$ ?\\$<CR>
nnoremap M i_<C-c>l
nnoremap X hx
inoremap jk <Esc>
nnoremap gcl gcc
vnoremap gc <Action:comment>
nnoremap gf <Action:reference>
nnoremap <Space>H <Action:previous-scene>
nnoremap <Space>L <Action:next-scene>
nnoremap <Space>P <Action:local-prebake>
nnoremap <Space>I <Action:focus-panels>
nnoremap <Space>1 <Action:visuals-one>
nnoremap <Space>2 <Action:visuals-two>`;

const PANE_KEYS: [string, string][] = [
  ["h", "pane-left"],
  ["j", "pane-down"],
  ["k", "pane-up"],
  ["l", "pane-right"],
  ["w", "hop-pane"],
  ["s", "open-pane-below"],
  ["v", "open-pane"],
  ["q", "close-pane"],
  ["c", "close-pane"],
  ["=", "equal-panes"],
  ["z", "zoom-pane"],
  ["+", "pane-taller"],
  ["-", "pane-shorter"],
  ["<lt>", "pane-narrower"],
  [">", "pane-wider"],
];

/** Each action of the terminal Studio with its label, and the action of this
 * app that does the same. An empty one has no use in a browser. */
export const VIM_ACTIONS: Record<string, [label: string, action: string]> = {
  update: ["update / play", "transport:play"],
  stop: ["stop all sound", "transport:stop"],
  "rewind-update": ["rewind update", "transport:rewind"],
  "menu-bar": ["open the menu bar", "menu:open"],
  help: ["keyboard reference", "help:keys"],
  settings: ["settings", "opt:settings"],
  "global-prebake": ["open global prebake", "opt:global-prebake"],
  "local-prebake": ["open local prebake", "opt:local-prebake"],
  devices: ["devices", "opt:devices"],
  theme: ["theme picker", "opt:themes"],
  reference: ["argument values, reference", "side:reference"],
  docs: ["docs for the function", "side:docs"],
  "piano-mode": ["piano mode", "view:piano"],
  "set-panel": ["set panel", "side:set"],
  mixer: ["mixer desk", "panel:mixer"],
  "visuals-one": ["toggle visuals 1", "viz:toggle"],
  "visuals-two": ["toggle visuals 2", "viz:tab"],
  visualizers: ["toggle inline visualizers", "view:visualizers"],
  log: ["log panel", "panel:log"],
  "log-sticky": ["keep the log on screen", "panel:log"],
  "focus-panels": ["next panel", "focus:panel"],
  jobs: ["background jobs", ""],
  memory: ["memory breakdown", "panel:memory"],
  export: ["export scene", "transport:export-wav"],
  knobs: ["knobs column", "side:knobs"],
  "smart-action": ["quick action", ""],
  split: ["split the editor", "pane:split"],
  "hop-pane": ["hop between panes", "pane:hop"],
  "open-pane": ["open another pane", "pane:open"],
  "open-pane-below": ["open another pane below", "pane:open-down"],
  "close-pane": ["close the focused pane", "pane:close"],
  "pane-left": ["caret to the pane on the left", "pane:left"],
  "pane-down": ["caret to the pane below", "pane:down"],
  "pane-up": ["caret to the pane above", "pane:up"],
  "pane-right": ["caret to the pane on the right", "pane:right"],
  "pane-wider": ["widen the pane", "pane:wider"],
  "pane-narrower": ["narrow the pane", "pane:narrower"],
  "pane-taller": ["make the pane taller", "pane:taller"],
  "pane-shorter": ["make the pane shorter", "pane:shorter"],
  "equal-panes": ["give the panes equal room", "pane:equal"],
  "zoom-pane": ["zoom the focused pane", "pane:zoom"],
  undo: ["undo", "edit:undo"],
  redo: ["redo", "edit:redo"],
  copy: ["copy", "edit:copy"],
  "copy-with-prebakes": ["copy with prebakes", "edit:copy-prebakes"],
  cut: ["cut", "edit:cut"],
  paste: ["paste", "edit:paste"],
  "select-all": ["select all", "edit:select-all"],
  comment: ["comment or uncomment", "edit:comment"],
  format: ["format", "edit:format"],
  find: ["find text", "edit:find"],
  "first-error": ["first error / locate cursor", "edit:jump-error"],
  "arm-slider": ["arm slider at caret", "edit:slider"],
  "new-scene": ["new scene", "scene:new"],
  "duplicate-scene": ["duplicate scene", "scene:duplicate"],
  "save-scene": ["save", "scene:save"],
  "record-take": ["record take", "transport:rec-take"],
  "record-sample": ["record a sample", "transport:rec-sample"],
  "rename-scene": ["rename scene", "scene:rename"],
  "close-scene": ["close scene", "scene:close"],
  "learn-pad": ["learn MIDI pad", ""],
  "forget-pad": ["forget pad", ""],
  "scene-rewind": ["rewind on play", "scene:rewind"],
  "previous-scene": ["previous scene", "scene:prev"],
  "next-scene": ["next scene", "scene:next"],
  "word-wrap": ["word wrap", "view:wordwrap"],
  "zen-mode": ["zen mode", "view:zen"],
  "master-up": ["master volume up", "master:up"],
  "master-down": ["master volume down", "master:down"],
  "open-set": ["open another set", "file:import-set"],
  quit: ["quit", ""],
  "show-file": ["show selected file", ""],
  "rename-file": ["rename sample / bank / session", ""],
  "delete-sample": ["delete local sample", ""],
  "trim-sample": ["trim sample silence", ""],
  "focus-timeline": ["focus tape timeline", ""],
};

const NAMED: Record<string, string> = {
  esc: "Esc",
  cr: "CR",
  enter: "CR",
  return: "CR",
  tab: "Tab",
  bs: "BS",
  backspace: "BS",
  del: "Del",
  delete: "Del",
  space: " ",
  lt: "<",
  left: "Left",
  right: "Right",
  up: "Up",
  down: "Down",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
};

const EVENT_KEYS: Record<string, string> = {
  Escape: "Esc",
  Enter: "CR",
  Backspace: "BS",
  Delete: "Del",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Tab: "Tab",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
};

/** The name the browser gives a key. */
export const domKey = (base: string): string =>
  Object.keys(EVENT_KEYS).find((key) => EVENT_KEYS[key] === base) ?? base;

export interface KeyParts {
  /** A character, or a name such as `Esc`. */
  base: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export const isChar = (base: string): boolean =>
  base.length === 1 || (base.codePointAt(0) ?? 0) > 0xffff;

/** One spelling for each key: `a`, `A`, `<C-w>`, `<S-Left>`. */
function spell({ base, ctrl, alt, shift }: KeyParts): string {
  let name = base;
  let shifted = shift;
  if (isChar(base)) {
    if (shift && /[a-z]/.test(base)) name = base.toUpperCase();
    if (name !== base || name !== name.toLowerCase() || /[~!@#$%^&*()_+{}|:"<>?]/.test(name)) {
      shifted = false;
    }
    if (!ctrl && !alt && !shifted) return name;
  }
  return `<${ctrl ? "C-" : ""}${alt ? "A-" : ""}${shifted ? "S-" : ""}${name}>`;
}

export function keyParts(key: string): KeyParts {
  const chord = /^<((?:[CAS]-)*)(.+)>$/su.exec(key);
  if (chord === null) return { base: key, ctrl: false, alt: false, shift: false };
  const has = (letter: string) => chord[1].includes(letter);
  return { base: chord[2], ctrl: has("C"), alt: has("A"), shift: has("S") };
}

const onMac = (): boolean =>
  typeof navigator === "object" && /Mac|iP(?:hone|ad|od)/.test(navigator.platform ?? "");

/** The key of a browser event, or null for a modifier, a dead key or a media
 * key. */
export function eventKey(event: KeyboardEvent): string | null {
  const { key, code } = event;
  let { ctrlKey: ctrl, altKey: alt, shiftKey: shift } = event;
  const named = EVENT_KEYS[key] ?? (/^F\d+$/.test(key) ? key : undefined);
  if (named !== undefined) return spell({ base: named, ctrl, alt, shift });
  if (!isChar(key)) return null;
  // AltGr types a character, and so does Option on a Mac: `[` on many layouts.
  if (event.getModifierState?.("AltGraph")) ctrl = alt = false;
  if (alt && !ctrl && /[!-/:-@[-`{-~]/.test(key) && /^Digit|^Key/.test(code) && onMac())
    alt = false;
  let base = key;
  if (ctrl || alt) {
    // A chord keeps its key on a layout with other letters.
    if (!/[ -~]/.test(base)) base = /^(?:Key|Digit)(.)$/.exec(code ?? "")?.[1] ?? base;
    base = shift ? base.toUpperCase() : base.toLowerCase();
  } else if (base !== " ") {
    shift = false;
  }
  return spell({ base, ctrl, alt, shift });
}

/** The keys of a vimrc text, or null when it names an unknown key. */
export function parseKeys(text: string): string[] | null {
  if (/^<nop>$/i.test(text)) return [];
  const keys: string[] = [];
  let at = 0;
  while (at < text.length) {
    let key: string | null;
    if (text[at] === "<") {
      const end = text.indexOf(">", at);
      if (end < 0) return null;
      key = namedKey(text.slice(at + 1, end));
      at = end + 1;
    } else {
      const char = String.fromCodePoint(text.codePointAt(at) ?? 0);
      key = /\p{Cc}/u.test(char) ? null : char;
      at += char.length;
    }
    if (key === null || keys.length >= MAX_KEYS) return null;
    keys.push(key);
  }
  return keys;
}

function namedKey(name: string): string | null {
  const parts: KeyParts = { base: "", ctrl: false, alt: false, shift: false };
  let rest = name;
  for (;;) {
    const prefix = /^(c|ctrl|s|shift|a|m|alt)-/i.exec(rest);
    if (prefix === null) break;
    const letter = prefix[1][0].toLowerCase();
    if (letter === "c") parts.ctrl = true;
    else if (letter === "s") parts.shift = true;
    else parts.alt = true;
    rest = rest.slice(prefix[0].length);
  }
  const low = rest.toLowerCase();
  const number = /^f(\d+)$/.exec(low);
  if (Object.hasOwn(NAMED, low)) parts.base = NAMED[low];
  else if (number !== null) {
    if (Number(number[1]) < 1 || Number(number[1]) > 24) return null;
    parts.base = `F${Number(number[1])}`;
  } else if (rest !== "" && isChar(rest) && [...rest].length === 1) {
    parts.base = parts.ctrl && !parts.shift ? low : rest;
  } else return null;
  return spell(parts);
}

function parseSteps(text: string): MapStep[] | null {
  const steps: MapStep[] = [];
  let rest = text;
  while (rest !== "") {
    const start = rest.toLowerCase().indexOf("<action:");
    const keys = parseKeys(start < 0 ? rest : rest.slice(0, start));
    if (keys === null) return null;
    steps.push(...keys.map((key) => ({ key })));
    if (start < 0) break;
    const end = rest.indexOf(">", start);
    const name = rest
      .slice(start + 8, end)
      .trim()
      .toLowerCase();
    const action = Object.hasOwn(VIM_ACTIONS, name)
      ? name
      : Object.keys(VIM_ACTIONS).find((id) => VIM_ACTIONS[id][0].toLowerCase() === name);
    if (end < 0 || action === undefined) return null;
    steps.push({ action });
    rest = rest.slice(end + 1);
  }
  return steps.length > MAX_KEYS ? null : steps;
}

/** Whether a replacement opens the command line, or enters a register with
 * Ctrl+R. Vim here runs neither from a map. */
function reachesCommandLine(insert: boolean, steps: MapStep[]): boolean {
  let typing: "command" | "character" | "insert" | "search" = insert ? "insert" : "command";
  for (const step of steps) {
    if (!("key" in step)) continue;
    const { key } = step;
    if (/^<(?:[CAS]-)*Esc>$/.test(key) || /^<C-[[co]>$/.test(key)) typing = "command";
    else if (key === "<C-r>") {
      if (typing === "insert" || typing === "search") return true;
    } else if (typing === "character" || (typing === "search" && /CR>$/.test(key))) {
      typing = "command";
    } else if (typing === "command") {
      if (key === ":") return true;
      if (key === "/" || key === "?") typing = "search";
      else if (/^[iaIAoOsScCR]$/.test(key)) typing = "insert";
      else if (/^[rftFT]$/.test(key)) typing = "character";
    }
  }
  return false;
}

const MODES: Record<string, MapMode[]> = {
  noremap: ["normal", "visual", "operator"],
  map: ["normal", "visual", "operator"],
  nnoremap: ["normal"],
  nmap: ["normal"],
  inoremap: ["insert"],
  imap: ["insert"],
  vnoremap: ["visual"],
  vmap: ["visual"],
  xnoremap: ["visual"],
  xmap: ["visual"],
  onoremap: ["operator"],
  omap: ["operator"],
};

/** Reads one map line. False when a mode has no room for another map. */
function readLine(line: string, maps: VimMaps): boolean {
  const text = line.trim().replace(/^:/, "");
  const command = /^\s*(\S+)/.exec(text);
  const modes =
    command !== null && Object.hasOwn(MODES, command[1]) ? MODES[command[1]] : undefined;
  if (command === null || modes === undefined) return true;
  // Vim reads the flags with or without spaces between them.
  const after = text
    .slice(command[0].length)
    .replace(/^(?:\s*<(?:silent|nowait|buffer|unique|special|script)>)*\s*/i, "");
  const parts = /^(\S+)\s+(.+)$/su.exec(after);
  if (parts === null || /<(?:cmd|plug|sid)>/i.test(parts[2])) return true;
  const keys = parseKeys(parts[1]);
  const steps = parseSteps(/^<nop>$/i.test(parts[2]) ? "" : parts[2]);
  if (keys === null || keys.length === 0 || steps === null) return true;
  if (reachesCommandLine(modes[0] === "insert", steps)) return true;
  for (const mode of modes) {
    const same = maps[mode].find((map) => map.keys.join("\0") === keys.join("\0"));
    if (same !== undefined) same.steps = steps;
    else if (maps[mode].length < MAX_MAPS) maps[mode].push({ keys, steps });
    else return false;
  }
  return true;
}

/** The maps of the Studio with those of `text` over them, and what is wrong
 * with `text`. */
export function parseVimrc(text: string): { maps: VimMaps; error: string } {
  const maps: VimMaps = { normal: [], insert: [], visual: [], operator: [] };
  for (const line of DEFAULTS.split("\n")) readLine(line, maps);
  // A browser keeps Ctrl+W for itself on Windows and Linux.
  for (const prefix of ["<C-w>", "<Space>w"]) {
    for (const [key, action] of PANE_KEYS) {
      readLine(`nnoremap ${prefix}${key} <Action:${action}>`, maps);
    }
  }
  if (new TextEncoder().encode(text).length > MAX_FILE) {
    return { maps, error: "the mappings are larger than 64 KiB" };
  }
  const shipped = structuredClone(maps);
  const lines = text.replace(/^\ufeff/, "").split(/\r?\n/);
  for (const [at, line] of lines.entries()) {
    if (!readLine(line, maps)) {
      return { maps: shipped, error: `line ${at + 1}: a mode has more than ${MAX_MAPS} mappings` };
    }
  }
  return { maps, error: "" };
}
