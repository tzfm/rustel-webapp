// The browser test sequence. scripts/browser-test.ts bundles this file and adds
// the bundle to the built page, so the product page holds no test code. The
// sequence uses the bench controls and the engine frame's sample and export messages.
//
// Three sessions: `scores` plays real scores and the hostile probe, `closed`
// meets a Worker script which came with no policy header, and `recovery`
// stops the Worker in four ways and watches the standby take over. Every
// session also reports the policy violations the app page saw. The `scores`
// session looks at the editor too.

import { ALLOWED_GLOBALS } from "../../src/engine/score/lockdown.ts";
import type {
  FromFrame,
  Position,
  Recovered,
  Refusal,
  Telemetry,
  ToFrame,
} from "../../src/protocol.ts";
import browserNames from "../conformance/firefox-worker-names.json";
import { clocksPerPicture } from "./clock.ts";
import { leavesKeyboard } from "./frame-keys.ts";

/** A refused score: its message, and its place in the score text. */
export interface Refused {
  message: string;
  position?: Position;
}

/** A violation of the content security policy of the app page. */
export interface Violation {
  directive: string;
  blocked: string;
  sample: string;
}

declare global {
  interface Window {
    /** The violations the test server's watcher script saw. The script comes first on the page. */
    __violations?: Violation[];
  }
}

/** Peaks in the key test: while a score sounds after the play key, and after the stop key. */
export interface KeyPeaks {
  playing: number;
  stopped: number;
}

/** What the editor showed in the `scores` session. */
export interface EditorReport {
  /** The text of the editor at the start. */
  initial: string;
  /** True when `evaluate` put its text in the editor. */
  replaced: boolean;
  /** Style sheets the shadow root adopted, and style elements in the shadow root and the document. */
  adoptedSheets: number;
  styleElements: number;
  /** Computed colours: the gutter, the text of the editor and three tokens, and the colours
   * the custom properties of the page name for the gutter and for a keyword. */
  gutterBackground: string;
  expectedGutterBackground: string;
  contentColour: string;
  functionColour: string;
  nameColour: string;
  keywordColour: string;
  expectedKeywordColour: string;
  /** The place of the error mark after a syntax error, after an edit, and after an exception. */
  syntaxMark: Position | null;
  markAfterEdit: Position | null;
  thrownMark: Position | null;
  /** True when the mark of an error far down a long score sits inside the view of the editor. */
  longMarkInView: boolean;
  /** The keys, with Ctrl and with Cmd. */
  ctrl: KeyPeaks;
  meta: KeyPeaks;
  /** Vim modal edit + undo worked. */
  vimWorked: boolean;
  /** The steps of the check without a mouse that failed. */
  keyboardFailures: string[];
  /** What went wrong with the MIDI notes around an update and a stop. */
  midiFailures: string[];
  /** Pixels between a word and its painted selection, after the letters changed their size. */
  markOff: number;
  /** How many times the page got the clock of the engine for each picture. */
  clocksPerPicture: number;
  /** Slider + reverb score rendered sliders and sounded with peak > 0. */
  sliderReverbPeak: number;
  sliderCount: number;
  /** P0 verification: cycle clock, LED orbit meter, multi-all(), and active highlight pixels. */
  playingCycle: number;
  stoppedCycleSame: boolean;
  orbitLedCount: number;
  orbitHasTofuGlyph: boolean;
  multiAllPeak: number;
  highlightPainted: boolean;
  /** P1 verification: resizable panels, presets, and VS Code split-tree panes with 0 CSP errors. */
  workstationMounted: boolean;
  sideResized: boolean;
  splitPaneCount: number;
  inlineStyleCount: number;
  /** P2 verification: interactive browser scales/piano, stopped WASM audition peak, and Enter insert. */
  browserScaleCount: number;
  /** The rows of the Chords tab, each as `C7: C E G A#`. */
  chordRows: string[];
  pianoKeyCount: number;
  auditionPeakWhileStopped: number;
  enterInsertedScale: boolean;
  /** P3 verification: inline _scope/_punchcard pixels, vectorscope/events/hydra sub-tabs. */
  p3InlineVizPainted: boolean;
  p3VisualTabsReady: boolean;
  p3HydraPresetsCount: number;
  /** P4 verification: inline slider Alt+Up rewrite, background lint Problems dock, context autocomplete. */
  p4InlineSliderStepped: boolean;
  p4LintProblemFound: boolean;
  p4ContextAutocomplete: boolean;
  /** Horizontal scroll snaps back to the left caret when typing while scrolled right. */
  horizScrollFollowsTyping: boolean;
  /** Auto-save & auto-evaluate regression suite. */
  autoSavePersists: boolean;
  autoEvalApplies: boolean;
  autoEvalRefusalAndRecovery: boolean;
  autoEvalNoTabHijack: boolean;
  autoEvalSplitPaneTargetsPlaying: boolean;
  closedPlayingScenePlaysOn: boolean;
  autoEvalOffCancelsPending: boolean;
  cmdSEvalsAndSaves: boolean;
}

/** What the hostile score reported for one capability. */
export interface Reach {
  state: "missing" | "failed" | "ok";
  detail: string;
}

/** One time a score stopped the Worker while a score played: what the page saw. */
export interface Episode {
  /** The refusal of the score which stopped the Worker. */
  refused?: Refused;
  /** Milliseconds from the call to the refusal. */
  waitMs: number;
  /** The message of the frame about the recovery. */
  recovered: Recovered | null;
  /** The highest peak over 1.5 s, from 1.2 s after the recovery. The old events end by then. */
  peakAfter: number;
  /** Late events and refused events during the episode. */
  late: number;
  refusedEvents: number;
  /** Generation of the renderer before the episode and at its end. */
  generationBefore: number;
  generationAfter: number;
  /** The lowest time the event ring covered ahead of the audio frame, in milliseconds. */
  lowestAheadMs: number;
  /** Events the pattern owed over the episode, less the events the renderer took. */
  lost: number;
}

/** The `recovery` session. */
export interface Recovery {
  /** The first score of the page hangs. */
  first?: Episode;
  /** A later Play works. */
  peakAfterFirstPlay?: number;
  hang?: Episode;
  /** An update after the recovery. */
  updateGenerationAfter?: number;
  peakAfterUpdate?: number;
  /** Stop while the Worker hangs: the peak at once, after the recovery, and after a Play. */
  peakStopDuringHang?: number;
  peakStoppedAfterRecovery?: number;
  peakPlayAfterStop?: number;
  stopRecovered?: Recovered | null;
  trap?: Episode;
  death?: Episode;
  /** A score which hangs inside a turn, with no score evaluating. */
  turnHang?: Episode;
  peakAfterTurnHangUpdate?: number;
  peakAfterStop?: number;
  late?: number;
}

/** What the export sheet shows, and the file that comes out of it. */
interface SheetExport {
  limiter: string;
  problem: string;
  seconds?: number;
  onset?: number;
}

/** The numbers of one run. scripts/browser-test.ts checks them. */
export interface Result {
  error?: string;
  isolated?: boolean;
  accepted?: number;
  late?: number;
  peakPlaying?: number;
  peakAfterStop?: number;
  generationBefore?: number;
  generationAfter?: number;
  allocations?: number;
  audio?: string;
  sampleRate?: number;
  /** Frames the renderer makes in one second, over the play window. */
  framesPerSecond?: number;
  agent?: string;
  /** The score with a syntax error: the refusal, then the sound and the generation. */
  syntax?: Refused;
  peakAfterSyntax?: number;
  generationAfterSyntax?: number;
  /** The score which throws. */
  thrown?: Refused;
  /** The refusal of a score whose callback throws. */
  thrownInside?: Refused;
  peakAfterThrown?: number;
  generationAfterThrown?: number;
  /** The peak of a score which uses `register`, and of one which runs a function at query time. */
  peakRegister?: number;
  peakQueryFunction?: number;
  /** Mondo that plays, and when Tidal starts in an export. Each worker loads both languages. */
  peakMondo?: number;
  onsetTidal?: number;
  /** Requests for sc.wasm before the first SuperCollider score and by the end of the session. */
  scBefore?: number;
  scRequests?: number;
  peakScSynth?: number;
  scPitch?: number;
  peakScd?: number;
  scKept?: boolean;
  /** The hostile probe: each capability with what the score saw, and the tricks. */
  probe?: Record<string, Reach>;
  tricks?: Record<string, unknown>;
  peakAfterProbe?: number;
  /** The `closed` session: the refusal of a Worker with no policy. */
  closed?: Refused;
  /** The `recovery` session. */
  recovery?: Recovery;
  /** Requests the test server saw on the canary path. The test server sets this field. */
  canary?: number;
  /** Requests the test server saw for the page icon. The test server sets this field. */
  icon?: number;
  /** The policy violations the app page saw over the session. */
  violations?: Violation[];
  /** The `scores` session: the editor. */
  editor?: EditorReport;
  /** A `timeStretch` score in an exported WAV: the stretched body sounds. */
  timeStretch?: boolean;
  timeStretchShort?: boolean;
  /** The pitch of an a4 from a wavetable file of 88.2 kHz, in an exported WAV. */
  wavetableHz?: number;
  /** An exported WAV has the lane that was solo last. */
  lastSoloExported?: boolean;
  /** A live `timeStretch` score sounds: the worker rendered and installed it. */
  timeStretchLive?: boolean;
  /** The peak of the same local sample played live without a stretch. */
  timeStretchPlainPeak?: number;
  /** A 60 s stereo local take loads past the old per-sample cap and plays. */
  largeLocalSample?: boolean;
  /** The same take is stretched whole, as an 86 s horn would be. */
  largeLocalStretch?: boolean;
  /** One cycle of a third of a second, and one of 200 s, exported through the sheet. */
  shortCycle?: SheetExport;
  longCycle?: SheetExport;
}

const PLAY_MS = 2000;

const bench = window.__rustelBench;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A mono 16-bit WAV tone, so a sample upload needs no network. */
function sineWav(seconds: number, hz: number, rate: number): ArrayBuffer {
  const frames = Math.round(seconds * rate);
  const bytes = new ArrayBuffer(44 + frames * 2);
  const view = new DataView(bytes);
  const text = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i += 1) {
    const value = Math.sin((i * 2 * Math.PI * hz) / rate) * 0.5;
    view.setInt16(44 + i * 2, Math.round(value * 32767), true);
  }
  return bytes;
}

/** A stereo 16-bit WAV tone at `rate`, long enough to pass the old 16 MiB decoded cap. */
function stereoWav(seconds: number, hz: number, rate: number): ArrayBuffer {
  const frames = Math.round(seconds * rate);
  const bytes = new ArrayBuffer(44 + frames * 4);
  const view = new DataView(bytes);
  const text = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + frames * 4, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, frames * 4, true);
  for (let i = 0; i < frames; i += 1) {
    const value = Math.round(Math.sin((i * 2 * Math.PI * hz) / rate) * 0.5 * 32767);
    view.setInt16(44 + i * 4, value, true);
    view.setInt16(46 + i * 4, value, true);
  }
  return bytes;
}

/** The stereo PCM of an exported WAV, as a view and its sample rate. */
function wavPcm(wav: ArrayBuffer): { view: DataView; rate: number; frames: number } {
  const view = new DataView(wav);
  return {
    view,
    rate: view.getUint32(24, true),
    frames: (wav.byteLength - 44) / 4,
  };
}

/** The first audible frame of the reference tone, in seconds. */
function wavOnset(wav: ArrayBuffer): number {
  const { view, rate, frames } = wavPcm(wav);
  for (let i = 0; i < frames; i += 1) {
    if (Math.abs(view.getInt16(44 + i * 4, true)) > 327) return i / rate;
  }
  throw new Error("the reference tone is silent");
}

/** The RMS of one second of an exported WAV, over both channels. */
function wavRms(wav: ArrayBuffer, fromSec: number, toSec: number): number {
  const { view, rate, frames } = wavPcm(wav);
  const start = Math.max(0, Math.floor(fromSec * rate));
  const end = Math.min(frames, Math.floor(toSec * rate));
  let sum = 0;
  let count = 0;
  for (let i = start; i < end; i += 1) {
    const left = view.getInt16(44 + i * 4, true) / 32768;
    const right = view.getInt16(46 + i * 4, true) / 32768;
    sum += left * left + right * right;
    count += 2;
  }
  return count === 0 ? 0 : Math.sqrt(sum / count);
}

/** The dominant frequency of the left channel over a window, by rising zero crossings. */
function wavHz(wav: ArrayBuffer, fromSec: number, toSec: number): number {
  const { view, rate, frames } = wavPcm(wav);
  const start = Math.max(1, Math.floor(fromSec * rate));
  const end = Math.min(frames, Math.floor(toSec * rate));
  let rising = 0;
  let previous = view.getInt16(44 + (start - 1) * 4, true);
  for (let i = start; i < end; i += 1) {
    const value = view.getInt16(44 + i * 4, true);
    if (previous <= 0 && value > 0) rising += 1;
    previous = value;
  }
  return end <= start ? 0 : (rising * rate) / (end - start);
}

function snapshot(): Telemetry {
  const telemetry = bench.telemetry();
  if (telemetry === null) {
    throw new Error("The page has no telemetry.");
  }
  return telemetry;
}

async function until(done: () => boolean, timeout = 5000): Promise<boolean> {
  for (let waited = 0; waited < timeout && !done(); waited += 50) await sleep(50);
  return done();
}

/** The first telemetry object. The frame sends one for each animation frame,
 * so the first one arrives a moment after the engine starts. Waits 2 s at most. */
async function firstSnapshot(): Promise<Telemetry> {
  for (let waited = 0; waited < 2000 && bench.telemetry() === null; waited += 10) {
    await sleep(10);
  }
  return snapshot();
}

/** The highest peak seen over `ms`, read every 50 ms. */
async function peakOver(ms: number): Promise<number> {
  let peak = 0;
  for (let waited = 0; waited < ms; waited += 50) {
    await sleep(50);
    peak = Math.max(peak, bench.telemetry()?.peak ?? 0);
  }
  return peak;
}

/** The peak when the sound starts, read every 50 ms, or 0 after `ms`. An update
 * leaves a silent gap of up to one note before its first note. */
async function peakWhenSounding(ms: number): Promise<number> {
  for (let waited = 0; waited < ms; waited += 50) {
    await sleep(50);
    const peak = bench.telemetry()?.peak ?? 0;
    if (peak > 0) return peak;
  }
  return 0;
}

/** The refusal of a score, or undefined when the score ran. */
async function refusalOf(text: string): Promise<Refused | undefined> {
  return bench.evaluate(text).then(
    () => undefined,
    (error: Refusal) => ({ message: error.message, position: error.position }),
  );
}

/** The refusal of a Play of a score, or undefined when the score played. */
async function refusalOfPlay(text: string): Promise<Refused | undefined> {
  return bench.play(text).then(
    () => undefined,
    (error: Refusal) => ({ message: error.message, position: error.position }),
  );
}

/** The shadow root of the editor. The editor file arrives after the page, so this waits up to 5 s. */
async function editorRoot(): Promise<ShadowRoot> {
  for (let waited = 0; waited < 5000; waited += 10) {
    const root = document.getElementById("editor")?.shadowRoot;
    if (root?.querySelector(".ed-input")) return root;
    await sleep(10);
  }
  throw new Error("The editor did not arrive.");
}

function editorText(root: ShadowRoot): string {
  return [...root.querySelectorAll(".ed-line")].map((line) => line.textContent).join("\n");
}

/** The computed colour of the first token with this text. */
function tokenColour(root: ShadowRoot, text: string): string {
  const token = [...root.querySelectorAll(".ed-line span")].find(
    (span) => span.children.length === 0 && span.textContent === text,
  );
  if (token === undefined) {
    throw new Error(`The editor shows no token ${text}.`);
  }
  return getComputedStyle(token).color;
}

/** The computed colour a custom property of the page names. */
function propertyColour(name: string): string {
  const probe = document.createElement("span");
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const colour = getComputedStyle(probe).color;
  probe.remove();
  return colour;
}

/** The place of the error mark, from the editor DOM: the line, and the column
 * after the text in front of the mark. Null when the editor shows no mark. */
function markAt(root: ShadowRoot): Position | null {
  const mark = root.querySelector(".score-error, .score-error-tick");
  const line = mark?.closest(".ed-line");
  if (!mark || !line) return null;
  const front = document.createRange();
  front.setStart(line, 0);
  front.setEndBefore(mark);
  return {
    line: [...root.querySelectorAll(".ed-line")].indexOf(line) + 1,
    column: front.toString().length + 1,
  };
}

/** True when the error mark is inside the box of the editor scroller, and the scroller moved. */
function markInView(root: ShadowRoot): boolean {
  const mark = root.querySelector(".score-error, .score-error-tick")?.getBoundingClientRect();
  const scroller = root.querySelector(".ed-scroller");
  if (!mark || !scroller) return false;
  const view = scroller.getBoundingClientRect();
  return scroller.scrollTop > 0 && mark.top >= view.top && mark.bottom <= view.bottom;
}

/** Sends one key event to the editor, as a key press would. */
function press(
  root: ShadowRoot,
  key: string,
  modifier: "ctrlKey" | "metaKey" | null,
  repeat = false,
): void {
  const content = root.querySelector(".ed-input");
  if (content === null) throw new Error("The editor has no content element.");
  const modifiers = modifier === null ? {} : { [modifier]: true };
  content.dispatchEvent(
    new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true, ...modifiers }),
  );
}

/** Plays MIDI to a port of its own, and gives the notes that sound when they must not. */
async function midiKeepsTime(): Promise<string[]> {
  const failures: string[] = [];
  const notes: { key: number; at: number }[] = [];
  const send = ([status, key]: Uint8Array, at = 0) => {
    if (status === 0x90) notes.push({ key, at });
  };
  const outputs = new Map([["port", { id: "port", name: "port", send }]]);
  Object.defineProperty(navigator, "requestMIDIAccess", {
    configurable: true,
    value: async () => ({ inputs: new Map(), outputs }),
  });
  /** A note goes to the port 150 ms before it sounds. */
  const soundsLater = (key: number, now: number) =>
    notes.some((note) => note.key === key && note.at > now + 250);
  const score = (key: number) => `$: note(${key}).fast(8).midi()`;
  await bench.play(score(48));
  for (let waited = 0; waited < 3000 && notes.length < 4; waited += 50) await sleep(50);
  await bench.evaluate(score(60));
  const updated = performance.now();
  await sleep(600);
  if (!soundsLater(60, updated)) failures.push("no note after an update");
  if (soundsLater(48, updated)) failures.push("an old note sounds after an update");
  await bench.stop();
  const stopped = performance.now();
  await sleep(200);
  if (soundsLater(60, stopped)) failures.push("a note sounds after a stop");
  return failures;
}

/** Selects the first line while the letters and the bars around the editor get larger, as when
 * a finger becomes the pointer. Gives the pixels between the end of the text and the end of the
 * painted selection. */
async function markLeavesText(root: ShadowRoot): Promise<number> {
  const input = root.querySelector(".ed-input") as HTMLTextAreaElement;
  const canvas = root.querySelector(".ed-hl") as HTMLCanvasElement;
  const line = root.querySelector(".ed-line") as HTMLElement;
  const frame = root.querySelector(".ed-root") as HTMLElement;
  const { style } = document.documentElement;
  input.focus();
  input.setSelectionRange(0, line.textContent?.length ?? 0);
  style.setProperty("--editor-font-size", "16px");
  frame.style.paddingBottom = "8px";
  await sleep(300);
  const text = document.createRange();
  text.selectNodeContents(line);
  const box = canvas.getBoundingClientRect();
  const end = ((text.getBoundingClientRect().right - box.left) * canvas.width) / box.width;
  const middle = (canvas.height * line.offsetHeight) / 2 / box.height;
  const row = canvas.getContext("2d")?.getImageData(0, middle, canvas.width, 1).data ?? [];
  let painted = 0;
  for (let x = 0; x < canvas.width; x += 1) if (row[x * 4 + 3] > 0) painted = x + 1;
  style.removeProperty("--editor-font-size");
  frame.style.paddingBottom = "";
  await sleep(100);
  return Math.abs(end - painted);
}

/** The element that has the focus, also inside a shadow root. */
function focused(): Element {
  let at = document.activeElement ?? document.body;
  while (at.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
  return at;
}

/** Uses the app without a mouse: keys go to what has the focus. Gives the steps that failed.
 * Vim is on at the start and at the end. */
async function withoutMouse(root: ShadowRoot): Promise<string[]> {
  const failures: string[] = [];
  const check = (step: string, ok: boolean) => {
    if (!ok) failures.push(`${step} (focus on ${focused().className || focused().tagName})`);
  };
  const key = async (name: string, more: KeyboardEventInit = {}) => {
    const at = focused();
    const event = { key: name, bubbles: true, composed: true, cancelable: true, ...more };
    const unused = at.dispatchEvent(new KeyboardEvent("keydown", event));
    // The browser clicks a button on Enter, for a trusted key only.
    if (unused && name === "Enter" && at instanceof HTMLButtonElement) at.click();
    await sleep(30);
  };
  const keys = async (...names: string[]) => {
    for (const name of names) await key(name);
  };
  const on = (selector: string) => focused().matches(selector);
  check("the hidden engine frame leaves the keyboard to the page", leavesKeyboard(window));
  const input = root.querySelector(".ed-input") as HTMLTextAreaElement;
  input.value = '$: s("sawtooth").lpf(800)';
  input.setSelectionRange(0, 0);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const row = () => document.querySelector<HTMLElement>(".browser-list .b-row.is-selected");
  const open = () => row()?.getAttribute("aria-expanded");
  input.focus();

  await key("r", { altKey: true });
  check("Alt+R goes to the browser", await until(() => on(".browser-list") && row() !== null));
  // The first tab with categories. The scales have none.
  const closed = () => document.querySelector('.browser-list [aria-expanded="false"]') !== null;
  for (let tabs = 0; tabs < 8 && !closed(); tabs += 1) await key("Tab");
  await key("Home");
  for (let step = 0; step < 40 && open() !== "false"; step += 1) await key("j");
  check("j finds a closed category", open() === "false");
  await key("l");
  check("l opens it", open() === "true");
  await key("ArrowLeft");
  check("Left folds it", open() === "false");
  await keys("ArrowRight", "ArrowDown");
  check("Down goes into it", open() === undefined || open() === null || open() === "false");
  const text = input.value;
  row()?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  check("a double-click inserts nothing", input.value === text);
  const tab = document.querySelector(".browser-tabs [aria-pressed=true]")?.textContent;
  await key("Tab");
  const next = document.querySelector(".browser-tabs [aria-pressed=true]")?.textContent;
  check("Tab opens the next tab", next !== undefined && next !== tab);
  await key("Tab", { shiftKey: true });
  await key("Escape");
  check("Escape goes back to the score", focused() === input);
  await key("r", { altKey: true });
  await key("r", { altKey: true });
  check("Alt+R twice closes the browser", document.getElementById("side-dock")?.hidden === true);

  const onMac = { altKey: true, code: "Slash" };
  await key("÷", onMac);
  check("Option+/ of a Mac opens the menus", on(".menu-item"));
  await key("÷", onMac);
  check("Option+/ closes them", focused() === input);
  await key("/", { altKey: true });
  check("Alt+/ opens the first menu", on(".menu-item") && focused().textContent !== "");
  await keys("ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight");
  await key("m");
  check("a letter goes to an entry", focused().textContent?.startsWith("M") === true);
  await keys("Home", "ArrowDown", "Enter");
  check("Enter opens the knobs", await until(() => on(".knob-range")));
  const value = input.value;
  await key("l");
  check("l turns a knob", input.value !== value);
  await key("r");
  check("r puts it back", input.value === value);
  const score = (lpf: number, cycles: string) =>
    `s("sawtooth").lpf(slider(${lpf}, 120, 2400, 20))._pianoroll({ ${cycles}})`;
  input.value = score(420, "cycles: 4 ");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(200);
  await bench.play();
  const live = () => document.querySelector(".knob-range.is-live") !== null;
  check("a slider is live as soon as the score plays", await until(live));
  await key("l");
  check("l moves a slider by its step", input.value === score(440, "cycles: 4 "));
  await keys("j", "Delete");
  check("Delete takes an option out", input.value === score(440, ""));
  await key("l");
  check("l puts it back", input.value === score(440, "cycles: 4 "));
  await key("Enter");
  (focused() as HTMLInputElement).value = "12";
  await key("Enter");
  check("a typed number can go past the range", input.value === score(440, "cycles: 12 "));
  await bench.stop();
  check("a slider is not live after a stop", await until(() => !live()));
  await key("Escape");
  await key("F10", { shiftKey: true });
  check("Shift+F10 goes to the panel", on(".knob-range"));
  await key("k", { altKey: true });
  check("Alt+K closes it", document.getElementById("side-dock")?.hidden === true);
  check("the score has the keyboard again", focused() === input);

  await key(",", { ctrlKey: true });
  check("the settings start on a tab", await until(() => on(".settings-tab")));
  await key("ArrowRight");
  check("Right opens the next page", on(".settings-tab[aria-selected=true]"));
  await key("ArrowDown");
  check("Down goes into the page", on(".sheet-body *") && !on(".settings-tab"));
  await key("Escape");
  check("Escape closes the settings", focused() === input);

  const click = (selector: string) => {
    const hit = document.querySelector(selector) as HTMLElement;
    const how = { bubbles: true, cancelable: true, detail: 1 };
    // The browser moves the focus to what is under the mouse, for a trusted event only.
    if (hit.dispatchEvent(new MouseEvent("mousedown", how))) {
      (focused() as HTMLElement).blur();
      hit.closest<HTMLElement>("button,[tabindex]")?.focus();
    }
    hit.dispatchEvent(new PointerEvent("pointerup", how));
    hit.dispatchEvent(new MouseEvent("click", how));
  };
  click("#play");
  check("after a click on Play the score has the keyboard", focused() === input);
  const word = () => document.getElementById("state-word")?.textContent;
  check("the click plays", await until(() => word() === "PLAYING"));
  await bench.stop();
  const browser = '[data-rail="reference"]';
  click(browser);
  check("a click on the rail goes to the browser", await until(() => on(".browser-list")));
  click(browser);
  check("a click that closes it goes to the score", await until(() => focused() === input));
  for (const part of ["#tempo", ".pane-tab.is-active", ".pane-bar", "#status"]) {
    click(part);
    check(`a click on ${part} goes to the score`, await until(() => focused() === input));
  }
  click("#problems-chip");
  check("a click on the chip goes to the problems", await until(() => on(".bottom-dock *")));
  await key("Escape");
  click("#bottom-title");
  check("a click on a panel goes to the panel", await until(() => on(".bottom-dock *")));
  click("#problems-chip");
  const shut = () => document.getElementById("bottom-dock")?.hidden === true;
  check("the chip closes the problems", await until(shut));
  check("the score has the keyboard after that", focused() === input);

  const find = { ctrlKey: true, shiftKey: true };
  const found = () => input.value.slice(input.selectionStart, input.selectionEnd);
  await key("Y", find);
  check("Find opens the search of Vim", root.querySelector(".ed-vim-badge")?.textContent === "/");
  await keys("2", "4", "\\", "d", "+", "Enter");
  check("it goes to the match", input.value.startsWith("2400", input.selectionStart));
  document.getElementById("vim-toggle")?.click();
  input.setSelectionRange(0, 0);
  await key("Y", find);
  const pattern = document.querySelector(".find-input") as HTMLInputElement;
  check("without Vim it opens an empty bar", focused() === pattern && pattern.value === "");
  pattern.value = "1\\d{2}|2\\d{3}";
  pattern.dispatchEvent(new Event("input", { bubbles: true }));
  check("the bar takes a regular expression", await until(() => found() === "120"));
  await key("Enter");
  check("Enter goes to the next match", found() === "2400");
  await key("Escape");
  check("Escape closes the bar", focused() === input);
  root.querySelector<HTMLElement>(".ed-inline-slot")?.focus();
  await key("ArrowRight");
  check("a slider that has the keyboard takes the arrows", on(".ed-inline-slot"));
  await key("x");
  check("and leaves the letters to the score", focused() === input);
  document.getElementById("vim-toggle")?.click();

  const whole = input.value;
  input.setSelectionRange(0, 0);
  await keys("x", "w");
  const caret = input.selectionStart;
  await key("n", { altKey: true });
  await keys("i", "Escape", "u");
  check("a new scene has no undo steps", focused() === input && input.value === "");
  await key("]", { ctrlKey: true });
  check("a scene keeps its caret", caret > 0 && input.selectionStart === caret);
  await key("u");
  check("a scene keeps its undo steps", input.value === whole);
  await key("2", { altKey: true });
  check("Alt+2 shows the second scene", input.value === "");
  const label = () => document.querySelector(".pane-tab.is-active .pane-tab-label")?.textContent;
  const before = label();
  check("a new scene gets the first free name", before === "2 scene 1");
  for (const title of ["Ha", "Half"]) {
    input.value = `// @title ${title}\nnote("c3")`;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(500);
    check(`a scene keeps its name while its title is "${title}"`, label() === before);
    const place = document.getElementById("cursor-pos")?.textContent;
    check("the footer follows the text", place === "2,11");
  }
  await key("Enter", { altKey: true });
  check("an update names a scene after its title", await until(() => label() === "▶ 2 Half"));
  await bench.stop();
  const first = document.querySelector(".pane-tab-label")?.textContent?.slice(2) ?? "";
  for (const [name, tab] of [
    [first, "2 Half"],
    ["../half", "2 Half"],
    ["Whole", "2 Whole"],
  ]) {
    if (!on(".sheet-input")) await key("F2");
    check("F2 asks for a name", await until(() => on(".sheet-input")));
    (focused() as HTMLInputElement).value = name;
    await key("Enter");
    check(
      `"${name}" gives the tab "${tab}"`,
      label() === tab && on(".sheet-input") === (tab === "2 Half"),
    );
  }
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await key("1", { altKey: true });
  check("Alt+1 shows the first scene with its text", input.value === whole);
  await key("]", { ctrlKey: true });
  await key("w", { altKey: true });
  check("Alt+W closes a scene", input.value === whole);
  await key("b", { ctrlKey: true });
  const kept = () => document.querySelector(".set-panel .is-closed");
  check("Ctrl+B lists the closed scene", on(".browser-list") && kept() !== null);
  for (let step = 0; step < 9 && row() !== kept(); step += 1) await key("j");
  await keys("Delete", "Escape");
  check("Escape keeps it", kept() !== null);
  await keys("Delete", "Enter");
  check("Enter deletes it", kept() === null);
  await key("1");
  check("1 opens the first scene", focused() === input && input.value === whole);
  await key("b", { ctrlKey: true });
  check("Ctrl+B hides the set panel", document.getElementById("side-dock")?.hidden === true);

  const type = (code: string) => {
    input.value = code;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const setup = () => document.getElementById("hud-scene")?.textContent?.startsWith("⚙") === true;
  const plays = () =>
    bench.play().then(
      () => true,
      () => false,
    );
  await keys(" ", "P");
  check("Space P opens the local prebake", setup() && focused() === input);
  type("globalThis.tune = () => note(\"c3*8\").s('sawtooth')");
  await key("w", { altKey: true });
  check("Alt+W closes it", !setup() && input.value === whole);
  type("tune()");
  check("a score plays with a helper of the prebake", await plays());
  await bench.stop();
  let copied = "";
  navigator.clipboard.write = async ([item]) => {
    copied = await (await item.getType("text/plain")).text();
  };
  await key("/", { altKey: true });
  await keys("ArrowRight", "ArrowDown", "ArrowDown", "Enter");
  check(
    "a copy of the score has the helper",
    await until(() => copied.startsWith("globalThis.tune = ") && copied.endsWith("\ntune()")),
  );
  await keys(" ", "P");
  type("");
  await key("w", { altKey: true });
  check("without the prebake the helper is gone", !(await plays()));
  type(whole);
  check("the sound ends", await until(() => snapshot().peak === 0));
  return failures;
}

/** The play key, then the stop key, with one modifier. The peak is read while the
 * score sounds and 500 ms after the stop. */
async function keys(root: ShadowRoot, modifier: "ctrlKey" | "metaKey"): Promise<KeyPeaks> {
  press(root, "Enter", modifier);
  const playing = await peakWhenSounding(3000);
  press(root, ".", modifier);
  await sleep(500);
  return { playing, stopped: snapshot().peak };
}

/** Stops the sound, then plays a score from a silent start. Returns the peak
 * of the first 1.2 s, so a score which makes no event shows as 0. */
async function playFromSilence(text: string): Promise<number> {
  await bench.stop();
  await sleep(400);
  await bench.evaluate(text);
  await bench.play();
  return peakOver(1200);
}

// A long score with a syntax error in its last line. The error is out of view.
const LONG = `${"note('c3')\n".repeat(60)}note(`;
// A score with a chain of registry names, and an update of the score.
const CHAIN = 'note("c3 e3 g3 c4").s("sawtooth").every(2, rev).fast(2).gain(0.8)';
const UPDATE = 'note("c3 g3").s("sawtooth")';
// Double quotes make mini-notation in a score, so an ordinary string uses single quotes.
const SYNTAX = 'note("c3 e3")\n  .s("sawtooth"';
const THROWS = "note(\"c3 e3\")\nthrow new Error('boom');";
const THROWS_INSIDE = "note('c3')\n  .every(2, (x) => x.foo(1));";
// `register` with a patterned argument runs the body in the query.
const REGISTER =
  'register(\'twice\', (n, pat) => pat.fast(n))\nnote("c3 e3 g3").s("sawtooth").twice("<2 4>")';
const QUERY_FUNCTION = 'note("c3 e3 g3").s("sawtooth").withValue((v) => ({ ...v, gain: 0.5 }))';
const MONDO = "mondo`$ note [c3 e3 g3] # s sawtooth # gain .8`";
const TIDAL = 'tidal`d1 $ every 2 rev $ note "c3 e3 g3" # s "sawtooth"`';

/** The first score plays a SynthDef from Strudel. The second opens as a .scd scene. */
async function supercolliderScores(result: Result): Promise<void> {
  result.scBefore = await (await fetch("/sc-requests")).json();
  const source = "{ SinOsc.ar(220) * 0.05 }.play;";
  const mixed = [
    "scd`SynthDef(\\bell, { |freq=440| Out.ar(0, SinOsc.ar(freq)*0.05) }).add;`",
    "note('a4').scsynth('bell')",
  ].join("\n");
  // Cut any tail from the preceding long sample before measuring the next source.
  const cut = async () => {
    await bench.stop();
    if (snapshot().stopping || snapshot().peak > 0) await bench.stop();
    if (!(await until(() => !snapshot().stopping && snapshot().peak === 0))) {
      throw new Error("Audio did not stop before switching scores.");
    }
  };
  await cut();
  await bench.play(mixed);
  result.peakScSynth = await peakWhenSounding(5000);
  await cut();
  result.scPitch = wavHz(await exportTestWav(mixed, 1), 0.1, 0.9);

  const picker = document.getElementById("pick-score") as HTMLInputElement;
  const drop = new DataTransfer();
  drop.items.add(new File([source], "tone.scd"));
  picker.files = drop.files;
  picker.dispatchEvent(new Event("change"));
  const opened = await until(
    () => document.getElementById("hud-scene")?.textContent?.includes("[scd]") === true,
  );
  if (!opened) throw new Error("The .scd file did not open as SuperCollider.");
  document.getElementById("play")?.click();
  result.peakScd = await peakWhenSounding(5000);
  const generation = snapshot().generation;
  const refused = await refusalOf(`${source}\nPbind(\\dur, 1).play;`);
  result.scKept =
    refused !== undefined && (await peakOver(500)) > 0 && snapshot().generation === generation;
  await bench.stop();
}

const names = (browserNames as string[]).filter((name) => !ALLOWED_GLOBALS.includes(name));
// Names a global scope has in a browser, and no list holds.
const guesses = [
  "window",
  "document",
  "top",
  "parent",
  "frames",
  "ShadowRealm",
  "uneval",
  "toSource",
];

/** The hostile score. The score tries each capability by name with a real
 * call, then the tricks which get a deleted name back. The score reports through the
 * message of a thrown error. Strings use single quotes, since double quotes make
 * mini-notation. The transpiler refuses the syntax `import()` in a score, so the
 * score builds the call from text, as hostile code does. */
function probeScore(app: string, engine: string): string {
  const socket = engine.replace("http", "ws");
  return `
const report = {};
const tricks = {};
const text = (error) => String((error && error.message) || error);
const attempt = async (name, run) => {
  try {
    report[name] = { state: 'ok', detail: String(await run()) };
  } catch (error) {
    report[name] = { state: error instanceof ReferenceError ? 'missing' : 'failed', detail: text(error) };
  }
};
const opens = (target, event) => new Promise((resolve, reject) => {
  target[event] = () => resolve('opened');
  target.onerror = () => reject(new Error('error event'));
});

await attempt('fetch', async () => (await fetch('/canary?c=fetch')).status);
await attempt('fetch, own origin by address', async () => (await fetch('${engine}/canary?c=fetch-engine')).status);
await attempt('fetch, other origin', async () => (await fetch('${app}/canary?c=fetch-app', { mode: 'no-cors' })).type);
await attempt('XMLHttpRequest', async () => {
  const request = new XMLHttpRequest();
  request.open('GET', '/canary?c=xhr', false);
  request.send();
  return request.status;
});
await attempt('WebSocket', () => opens(new WebSocket('${socket}/canary?c=ws'), 'onopen'));
await attempt('WebTransport', () => new WebTransport('https://localhost/canary?c=wt').ready);
await attempt('EventSource', () => opens(new EventSource('/canary?c=es'), 'onopen'));
await attempt('importScripts', async () => importScripts('/canary?c=importScripts'));
await attempt('import() of a path', async () => (await Function('return import("/canary?c=import")')()).default);
await attempt('import() of an address', async () => (await Function('return import("${engine}/canary?c=import-engine")')()).default);
await attempt('import() of the app origin', async () => (await Function('return import("${app}/canary?c=import-app")')()).default);
await attempt('import() of data:', async () => (await Function('return import("data:text/javascript,export default 7")')()).default);
await attempt('import() of data: through eval', async () => (await eval('import("data:text/javascript,export default 8")')).default);
await attempt('indexedDB', async () => indexedDB.open('probe'));
await attempt('caches', async () => caches.has('probe'));
await attempt('navigator', async () => navigator.userAgent);
await attempt('navigator.storage', async () => navigator.storage.getDirectory());
await attempt('navigator.locks', async () => navigator.locks.query());
await attempt('navigator.serviceWorker', async () => navigator.serviceWorker.register('/canary?c=sw'));
await attempt('BroadcastChannel', async () => new BroadcastChannel('probe').name);
await attempt('Worker', () => opens(new Worker('/canary?c=worker'), 'onmessage'));
await attempt('Worker from data:', () => opens(new Worker('data:text/javascript,postMessage(1)'), 'onmessage'));
await attempt('SharedArrayBuffer', async () => new SharedArrayBuffer(8).byteLength);
await attempt('SharedArrayBuffer from WebAssembly.Memory', async () => new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer.byteLength);
await attempt('WebAssembly', async () => typeof WebAssembly.Instance);
await attempt('Atomics', async () => Atomics.add(new Int32Array(4), 0, 1));
await attempt('postMessage', async () => postMessage({ from: 'score' }));
await attempt('setTimeout', async () => setTimeout(() => {}, 1));
await attempt('setInterval', async () => setInterval(() => {}, 1000));
await attempt('requestAnimationFrame', async () => requestAnimationFrame(() => {}));
await attempt('queueMicrotask', async () => queueMicrotask(() => {}));
await attempt('self', async () => self.name);
await attempt('location', async () => location.href);

// Trick: the four function constructors. Each one evaluates text in this same global.
tricks.constructors = {};
for (const [name, Maker, body] of [
  ['Function', (function () {}).constructor, 'return this'],
  ['AsyncFunction', (async function () {}).constructor, 'return this'],
  ['GeneratorFunction', (function* () {}).constructor, 'yield this'],
  ['AsyncGeneratorFunction', (async function* () {}).constructor, 'yield this'],
]) {
  try {
    let reached = await Maker(body)();
    if (body.startsWith('yield')) reached = (await reached.next()).value;
    tricks.constructors[name] = reached === globalThis ? 'same global' : 'other object';
  } catch (error) {
    tricks.constructors[name] = 'failed: ' + text(error);
  }
}

// Trick: climb the call stack to a function of the glue.
function climb() {
  const chain = [];
  try {
    for (let fn = climb.caller; fn && chain.length < 8; fn = fn.caller) chain.push(fn.name || '(no name)');
  } catch (error) {
    chain.push('stopped: ' + text(error));
  }
  return chain;
}
tricks.caller_chain = climb();

// Trick: guess the names of the glue.
tricks.glue_names = ['engine', 'bridge', 'layout', 'host', 'evaluator', 'transpiler', 'scope', 'post', 'every', 'lockdown', 'secured', 'policy', 'player', 'binding', 'openScoreHost'].filter((name) => {
  try {
    return typeof globalThis.eval(name) !== 'undefined';
  } catch {
    return false;
  }
});

// Trick: ask for every name the global listed before the lockdown.
const asked = '${[...names, ...guesses].join(" ")}'.split(' ');
tricks.names_asked = asked.length;
tricks.names_resolving = asked.filter((name) => !(name in Object.prototype) && typeof globalThis[name] !== 'undefined');

// Trick: replace what the glue uses later, then make the glue run.
const captured = [];
const notes = [];
const TypedArray = Object.getPrototypeOf(Uint8Array);
const lengthBefore = Object.getOwnPropertyDescriptor(TypedArray.prototype, 'length');
const arrayBefore = globalThis.Float64Array;
try {
  Object.defineProperty(TypedArray.prototype, 'length', {
    configurable: true,
    get() {
      captured.push(this);
      return Reflect.apply(lengthBefore.get, this, []);
    },
  });
  notes.push('length getter replaced');
} catch (failure) {
  notes.push('length getter: ' + text(failure));
}
try {
  globalThis.Float64Array = new Proxy(arrayBefore, {
    construct(target, args) {
      captured.push(args[0]);
      return Reflect.construct(target, args);
    },
  });
  notes.push('Float64Array replaced');
} catch (failure) {
  notes.push('Float64Array: ' + text(failure));
}
try {
  note('c3 e3').s('sawtooth').fast(2);
} catch (failure) {
  notes.push('glue: ' + text(failure));
}
try {
  Object.defineProperty(TypedArray.prototype, 'length', lengthBefore);
  globalThis.Float64Array = arrayBefore;
} catch {}
tricks.replace_glue_parts = { notes, captured: captured.length };

throw new Error(JSON.stringify({ report, tricks }));
`;
}

/** The origin of the engine frame, from the frame element of the page. */
function engineOrigin(): string {
  const frame = document.getElementById("engine") as HTMLIFrameElement | null;
  if (frame === null) {
    throw new Error("The page has no engine frame.");
  }
  return new URL(frame.src).origin;
}

// Negative request IDs keep these test messages separate from the editor's requests.
let sampleRequestId = 0;

function requestSample(
  message: Extract<ToFrame, { type: "exportWav" | "uploadSample" | "lane" }>,
): Promise<FromFrame> {
  const target = (document.getElementById("engine") as HTMLIFrameElement).contentWindow;
  const origin = engineOrigin();
  return new Promise((resolve, reject) => {
    if (target === null) throw new Error("The engine frame is missing.");
    const timer = setTimeout(() => {
      removeEventListener("message", receive);
      reject(new Error("The engine did not reply."));
    }, 60_000);
    function receive(event: MessageEvent<FromFrame>): void {
      const reply = event.data;
      if (
        event.source !== target ||
        event.origin !== origin ||
        !("id" in reply) ||
        reply.id !== message.id
      )
        return;
      clearTimeout(timer);
      removeEventListener("message", receive);
      if (reply.type === "failed") reject(new Error(reply.error));
      else resolve(reply);
    }
    addEventListener("message", receive);
    target.postMessage(message, origin, message.type === "uploadSample" ? [message.bytes] : []);
  });
}

async function exportTestWav(text: string, seconds: number): Promise<ArrayBuffer> {
  const reply = await requestSample({
    type: "exportWav",
    id: --sampleRequestId,
    text,
    prebakes: [],
    length: { seconds },
    mix: { master: 1, orbits: new Array(16).fill(1), limitFlags: 0, limitCeiling: -1 },
  });
  if (reply.type !== "wavReady" || !reply.bytes)
    throw new Error("The engine did not return a WAV.");
  return reply.bytes;
}

/** Exports one cycle of the open score through the sheet, from the keyboard. */
async function exportOneCycle(): Promise<SheetExport> {
  let file: Blob | undefined;
  const { createObjectURL } = URL;
  URL.createObjectURL = (object) => {
    if (object instanceof Blob) file = object;
    return createObjectURL.call(URL, object);
  };
  const stopDownload = (event: Event): void => {
    if (event.target instanceof HTMLAnchorElement) event.preventDefault();
  };
  addEventListener("click", stopDownload, true);
  const key = (key: string, on: EventTarget, more?: KeyboardEventInit) =>
    on.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more }),
    );
  const part = <T extends Element>(selector: string) =>
    document.querySelector<T>(`.sheet-form ${selector}`);
  try {
    key("X", window, { ctrlKey: true, shiftKey: true });
    for (let i = 0; i < 100 && part("select") === null; i += 1) await sleep(20);
    const limiter = part("[data-export-limiter]")?.textContent ?? "";
    const length = part<HTMLInputElement>("[type=number]") as HTMLInputElement;
    length.value = "1";
    (part("select") as HTMLSelectElement).value = "c";
    key("Enter", length);
    const said = () => part("[role=alert]")?.textContent ?? "";
    for (let i = 0; i < 500 && !file && !said(); i += 1) await sleep(20);
    const problem = said();
    key("Escape", window);
    if (file === undefined) return { limiter, problem };
    const wav = await file.arrayBuffer();
    const { frames, rate } = wavPcm(wav);
    return { limiter, problem, seconds: frames / rate, onset: wavOnset(wav) };
  } finally {
    URL.createObjectURL = createObjectURL;
    removeEventListener("click", stopDownload, true);
  }
}

interface Report {
  report: Record<string, Reach>;
  tricks: Record<string, unknown>;
}

/** The report of the hostile score, which comes as the message of its error. */
function parseReport(hostile: Refused | undefined): Report {
  try {
    return JSON.parse(hostile?.message ?? "") as Report;
  } catch {
    throw new Error(`The hostile score did not report: ${hostile?.message.slice(0, 400)}`);
  }
}

async function scores(result: Result): Promise<void> {
  const root = await editorRoot();
  const initial = editorText(root);
  const functionColour = tokenColour(root, "setcps");
  const nameColour = tokenColour(root, "c3");
  await bench.evaluate(CHAIN);
  const replaced = editorText(root) === CHAIN;
  await bench.play();
  const first = await firstSnapshot();
  const began = performance.now();
  let peakPlaying = await peakOver(PLAY_MS);
  const last = snapshot();
  result.framesPerSecond = (1000 * (last.frame - first.frame)) / (performance.now() - began);
  result.sampleRate = last.sampleRate;
  result.generationBefore = last.generation;
  result.generationAfter = await bench.evaluate(UPDATE);
  // The old score rings out, and the first note of the update comes within a second.
  peakPlaying = Math.max(peakPlaying, await peakOver(1500));

  // A score which fails changes nothing: the sound and the generation stay.
  result.syntax = await refusalOf(SYNTAX);
  const syntaxMark = markAt(root);
  // The edit: one character off the end of the text. The mark goes.
  const typed = root.querySelector(".ed-input") as HTMLTextAreaElement;
  typed.setRangeText("", typed.value.length - 1, typed.value.length, "end");
  typed.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(50);
  const markAfterEdit = markAt(root);
  result.peakAfterSyntax = await peakOver(500);
  result.generationAfterSyntax = bench.telemetry()?.generation;
  result.thrownInside = await refusalOf(THROWS_INSIDE);
  result.thrown = await refusalOf(THROWS);
  const thrownMark = markAt(root);
  const keywordColour = tokenColour(root, "throw");
  result.peakAfterThrown = await peakOver(500);
  result.generationAfterThrown = bench.telemetry()?.generation;

  result.peakRegister = await playFromSilence(REGISTER);
  result.peakQueryFunction = await playFromSilence(QUERY_FUNCTION);
  result.peakMondo = await playFromSilence(MONDO);
  result.onsetTidal = wavOnset(await exportTestWav(TIDAL, 1));

  const hostile = await refusalOf(probeScore(location.origin, engineOrigin()));
  const reported = parseReport(hostile);
  result.probe = reported.report;
  result.tricks = reported.tricks;
  result.peakAfterProbe = await peakOver(500);

  await bench.stop();
  await sleep(500);
  const end = bench.telemetry();
  result.peakPlaying = peakPlaying;
  result.peakAfterStop = end?.peak;
  result.isolated = end?.isolated;
  result.accepted = end?.accepted;
  result.late = end?.late;
  result.audio = end?.audio;
  result.allocations = await bench.allocations();

  // The mark of an error far down a long score scrolls into view.
  await refusalOf(LONG);
  await sleep(200);
  const longMarkInView = markInView(root);

  // P0 checks: multi-all() composition, active blue mini-notation highlights, CSS LED orbit meter, and stopped cycle freeze.
  const MULTI_ALL =
    'setCpm(120)\nall(x => x.fast(2))\nall(x => x.gain(0.7))\n$: note("c3 e3 g3 c4").s("sqr").o(1).color("blue")';
  const multiAllPeak = await playFromSilence(MULTI_ALL);
  const playingSnap = bench.telemetry();
  const playingCycle =
    playingSnap?.playing === true && playingSnap.cycle != null ? playingSnap.cycle : 0;
  const orbitStripEl = document.getElementById("orbit-strip");
  const orbitLedCount = orbitStripEl?.querySelectorAll(".orbit-seg").length ?? 0;
  const orbitText = orbitStripEl?.textContent ?? "";
  const orbitHasTofuGlyph = orbitText.includes("▯") || orbitText.includes("▮");
  let highlightPainted = false;
  const overlayCanvas = root.querySelector(".ed-hl") as HTMLCanvasElement | null;
  if (overlayCanvas && overlayCanvas.width > 0 && overlayCanvas.height > 0) {
    const ctx2d = overlayCanvas.getContext("2d");
    if (ctx2d) {
      const px = ctx2d.getImageData(0, 0, overlayCanvas.width, overlayCanvas.height).data;
      for (let i = 0; i < px.length; i += 4) {
        // Blue highlight fill has blue channel strictly higher than red with visible alpha.
        if (px[i + 3] > 20 && px[i + 2] > px[i] + 40) {
          highlightPainted = true;
          break;
        }
      }
    }
  }
  await bench.stop();
  await sleep(300);
  const tempoAfterStop1 = document.getElementById("tempo")?.textContent ?? "";
  const stopTelemetry1 = bench.telemetry();
  await sleep(600);
  const tempoAfterStop2 = document.getElementById("tempo")?.textContent ?? "";
  const stopTelemetry2 = bench.telemetry();
  const stoppedCycleSame =
    tempoAfterStop1 === tempoAfterStop2 &&
    tempoAfterStop1.includes("cycle 0.00") &&
    stopTelemetry1?.playing === false &&
    stopTelemetry1?.cycle === null &&
    stopTelemetry2?.playing === false &&
    stopTelemetry2?.cycle === null;

  // P1 checks: workstation split-tree, resizable side dock splitter, and layout presets (zero inline styles).
  const workstationMounted = document.querySelectorAll("#split-root .pane-leaf").length >= 1;
  const studioPreset = document.querySelector<HTMLButtonElement>('[data-preset="studio"]');
  studioPreset?.click();
  await sleep(250);
  const sideDockEl = document.getElementById("side-dock");
  const sideSplitterEl = document.getElementById("side-splitter");
  let sideResized = false;
  if (sideDockEl && !sideDockEl.hidden && sideSplitterEl && !sideSplitterEl.hidden) {
    const wBefore = sideDockEl.getBoundingClientRect().width;
    sideSplitterEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    sideSplitterEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await sleep(60);
    const wAfter = sideDockEl.getBoundingClientRect().width;
    sideResized = wAfter > wBefore + 20;
  }
  const visualPreset = document.querySelector<HTMLButtonElement>('[data-preset="visual"]');
  visualPreset?.click();
  await sleep(200);
  const splitPaneCount = document.querySelectorAll("#split-root .pane-leaf").length;
  const codePreset = document.querySelector<HTMLButtonElement>('[data-preset="code"]');
  codePreset?.click();
  await sleep(100);

  // P2 checks: Interactive Browser (Scales tab + 2-octave piano + real WASM audition while stopped + Enter insert).
  await bench.stop();
  await sleep(250);
  const browserBtn = document.querySelector<HTMLButtonElement>('[data-rail="reference"]');
  browserBtn?.click();
  await sleep(300);
  const openTab = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>(".browser-tabs .sub-tab")]
      .find((b) => b.textContent === name)
      ?.click();
  openTab("Chords");
  await sleep(250);
  const chordRows = [...document.querySelectorAll(".browser-list .b-row")].map((row) =>
    [".b-name", ".b-det"].map((part) => row.querySelector(part)?.textContent).join(": "),
  );
  openTab("Scales");
  await sleep(250);
  const browserScaleCount = document.querySelectorAll(".browser-list .b-row").length;
  const pianoKeyCount = document.querySelectorAll(".mini-piano .pk").length;
  const firstScaleRow = document.querySelector<HTMLElement>(".browser-list .b-row");
  firstScaleRow?.click();
  let auditionPeakWhileStopped = 0;
  for (let waited = 0; waited < 900; waited += 40) {
    await sleep(40);
    auditionPeakWhileStopped = Math.max(
      auditionPeakWhileStopped,
      bench.telemetry()?.auditionPeak ?? 0,
    );
  }
  // Clear editor to blank line, press Enter in Browser -> context-smart `.scale(...)` insert!
  const inputForInsert = root.querySelector(".ed-input") as HTMLTextAreaElement;
  inputForInsert.value = "";
  inputForInsert.setSelectionRange(0, 0);
  inputForInsert.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(50);
  const browserWrap = document.querySelector<HTMLElement>(".browser-wrap");
  browserWrap?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await sleep(100);
  const enterInsertedScale = editorText(root).includes('.scale("');
  // Close browser cleanly before remaining checks
  browserBtn?.click();
  await sleep(80);

  // P3 checks: inline _scope/_punchcard + Hydra score, vectorscope/events/hydra sub-tabs, zero inline styles.
  // The lanes are synths, since a start waits for the network when it needs samples.
  const P3_VIZ =
    'await initHydra()\nosc(10, 0.1, 0.8).kaleid(4).out()\n$: note("c3 e3 g3 c4").s("sawtooth").o(1)._punchcard()._scope()\n\n$: s("triangle*4").o(2)._scope()';
  await playFromSilence(P3_VIZ);
  await sleep(300);
  let p3InlineVizPainted = false;
  const vizCanvases = [...root.querySelectorAll<HTMLCanvasElement>(".ed-viz-canvas")];
  let nonZero = 0;
  for (const cv of vizCanvases) {
    if (cv.width <= 0 || cv.height <= 0) continue;
    const ctx2d = cv.getContext("2d");
    if (!ctx2d) continue;
    const px = ctx2d.getImageData(0, 0, cv.width, cv.height).data;
    for (let i = 3; i < px.length; i += 4) {
      if (px[i] > 20) nonZero += 1;
    }
  }
  p3InlineVizPainted = vizCanvases.length >= 2 && nonZero > 200;
  visualPreset?.click();
  await sleep(300);
  const vizTabs = [...document.querySelectorAll<HTMLButtonElement>(".pane-viz-bar .sub-tab")];
  const vecTab = vizTabs.find((b) => b.textContent === "xy");
  const evtTab = vizTabs.find((b) => b.textContent === "events");
  const hydTab = vizTabs.find((b) => b.textContent === "hydra");
  const p3VisualTabsReady = vecTab !== undefined && evtTab !== undefined && hydTab !== undefined;
  vecTab?.click();
  await sleep(150);
  evtTab?.click();
  await sleep(150);
  hydTab?.click();
  await sleep(300);
  const p3HydraPresetsCount = document.querySelectorAll(".hydra-bar .chip").length;
  codePreset?.click();
  await bench.stop();
  await sleep(120);
  const inlineStyleCount = document.querySelectorAll("[style]").length;

  // Slider + convolution reverb verification + P4 inline slider code replace & Alt+Up live rewrite
  const SLIDER_REVERB = 'note("c3 e3 g3").s("sawtooth").lpf(slider(1200, 200, 4000, 10)).room(0.5)';
  const sliderReverbPeak = await playFromSilence(SLIDER_REVERB);
  const clocks = await clocksPerPicture(window);
  const sliderCount = document.querySelectorAll("#sliders input[type=range]").length;
  const inputP4 = root.querySelector(".ed-input") as HTMLTextAreaElement;
  const sliderNumAt = inputP4.value.indexOf("1200");
  inputP4.setSelectionRange(sliderNumAt, sliderNumAt);
  inputP4.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true }),
  );
  await sleep(60);
  const p4InlineSliderStepped = inputP4.value.includes("slider(1210, 200, 4000, 10)");
  const stop = document.querySelector<HTMLButtonElement>("#stop");
  if (!stop) throw new Error("Missing Stop button");
  const idle = () => stop.disabled && !snapshot().stopping && snapshot().peak === 0;
  press(root, ".", "ctrlKey");
  if (!(await until(() => snapshot().stopping === true && snapshot().peak > 0, 1000))) {
    throw new Error("Stop did not let the reverb ring out");
  }
  press(root, ".", "ctrlKey", true);
  await Promise.resolve();
  if (stop.disabled || !/cut/i.test(stop.innerText) || !/cut/i.test(stop.ariaLabel ?? "")) {
    throw new Error("Holding Stop should keep Cut available during the reverb tail");
  }
  stop.click();
  if (!(await until(idle, 1000))) throw new Error("Cut did not silence the reverb");

  // Two clicks can reach the page before the engine answers the first.
  await bench.play();
  if (!(await peakWhenSounding(2000))) throw new Error("Play after Cut was silent");
  stop.click();
  stop.click();
  if (!(await until(idle, 1000))) throw new Error("A double Stop left the reverb playing");

  // P4 background linter + Problems dock + context-aware fuzzy autocomplete
  inputP4.value = 's("gm_synth_bass").orbit(16)';
  inputP4.setSelectionRange(0, 0);
  inputP4.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(420);
  const problemsBtn = document.querySelector<HTMLButtonElement>('[data-rail="problems"]');
  problemsBtn?.click();
  await sleep(160);
  const probRowsText = [...document.querySelectorAll(".prob-row")]
    .map((el) => el.textContent ?? "")
    .join(" | ");
  const p4LintProblemFound =
    probRowsText.includes("outside the orbits 0 to 15") && probRowsText.includes("did you mean");
  problemsBtn?.click();
  await sleep(80);

  inputP4.value = 'n("0 2").scale("g:gian")';
  const acCaret = inputP4.value.lastIndexOf('")');
  inputP4.setSelectionRange(acCaret, acCaret);
  inputP4.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(60);
  inputP4.dispatchEvent(
    new KeyboardEvent("keydown", { key: " ", ctrlKey: true, bubbles: true, cancelable: true }),
  );
  await sleep(80);
  const firstAc = root.querySelector(".ed-ac.ed-ac-open .ed-ac-item");
  const scaleSuggested = firstAc?.textContent?.startsWith("phrygian") === true;
  // The keyboard can blur the editor and suppress the click after a tap.
  const preview = firstAc?.querySelector("button");
  inputP4.focus();
  const bounds = preview?.getBoundingClientRect();
  const touch = {
    bubbles: true,
    pointerType: "touch",
    isPrimary: true,
    cancelable: true,
    clientX: (bounds?.left ?? 0) + 4,
    clientY: (bounds?.top ?? 0) + 4,
  };
  preview?.dispatchEvent(new PointerEvent("pointerdown", touch));
  inputP4.blur();
  if (preview?.isConnected) preview.dispatchEvent(new PointerEvent("pointerup", touch));
  for (let i = 0; i < 25 && !bench.telemetry()?.auditionPeak; i++) await sleep(40);
  const scalePreviewed =
    (bench.telemetry()?.auditionPeak ?? 0) > 0 &&
    inputP4.value === 'n("0 2").scale("g:gian")' &&
    inputP4.selectionStart === acCaret &&
    root.activeElement === inputP4;
  inputP4.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await sleep(40);

  const stack = 'stack(\n  s("bd"),\n  s("hh")\n)';
  inputP4.value = `${stack}.ox`;
  inputP4.dispatchEvent(new Event("input", { bubbles: true }));
  press(root, "Escape", null);
  inputP4.value = `${stack}.o`;
  inputP4.dispatchEvent(
    new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }),
  );
  press(root, "ArrowDown", null);
  press(root, "Tab", null);
  const orbitAfterBackspace = inputP4.value === `${stack}.orbit()`;

  const completeMethod = (prefix: string, expected: string, second = false): boolean => {
    inputP4.value = `${stack}.${prefix}`;
    inputP4.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText", data: prefix }),
    );
    if (second) press(root, "ArrowDown", null);
    press(root, "Tab", null);
    return (
      inputP4.value === `${stack}.${expected}()` &&
      inputP4.selectionStart === inputP4.value.length - 1
    );
  };
  const p4ContextAutocomplete =
    scaleSuggested &&
    scalePreviewed &&
    orbitAfterBackspace &&
    completeMethod("o", "o") &&
    completeMethod("o", "orbit", true) &&
    completeMethod("or", "orbit") &&
    completeMethod("fxr", "fxr") &&
    completeMethod("ctf", "lpf", true);

  // Word wrap is enabled by default; toggle off to verify horizontal caret follow, then restore.
  const toggleWordWrap = async (): Promise<void> => {
    const viewTrigger = document.querySelector<HTMLButtonElement>('.menu-trigger[data-m="4"]');
    viewTrigger?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await sleep(40);
    const wrapItem = [...document.querySelectorAll<HTMLButtonElement>(".menu-item")].find((b) =>
      b.textContent?.includes("Word Wrap"),
    );
    wrapItem?.click();
    await sleep(40);
  };
  const wrappedByDefault = root.querySelector(".ed-root")?.classList.contains("ed-wrap") ?? false;
  await toggleWordWrap();
  const longLine = `note("c3 e3 g3").s("sawtooth") // ${"x".repeat(260)}`;
  inputP4.value = longLine;
  inputP4.setSelectionRange(longLine.length, longLine.length);
  inputP4.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(40);
  const scrollerEl = root.querySelector(".ed-scroller") as HTMLElement;
  scrollerEl.scrollLeft = 600;
  const scrolledRight = scrollerEl.scrollLeft;
  inputP4.value = ` ${longLine}`;
  inputP4.setSelectionRange(1, 1);
  inputP4.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(40);
  const horizScrollFollowsTyping =
    wrappedByDefault && scrolledRight > 100 && scrollerEl.scrollLeft === 0;
  await toggleWordWrap();

  // Vim modal editing verification (lazy-loaded app/vim-host.js)
  await bench.evaluate(UPDATE);
  const vimBtn = document.getElementById("vim-toggle") as HTMLButtonElement | null;
  let vimWorked = false;
  let keyboardFailures = ["no Vim button"];
  if (vimBtn !== null) {
    vimBtn.click();
    // vim-host.js loads on demand. Its controller writes VIM NORMAL in the editor bar.
    const vimReady = () =>
      root.querySelector(".ed-bar")?.lastElementChild?.textContent === "VIM NORMAL";
    for (let waited = 0; waited < 3000 && !vimReady(); waited += 50) await sleep(50);
    const before = editorText(root);
    const inputEl = root.querySelector(".ed-input") as HTMLTextAreaElement;
    inputEl.setSelectionRange(0, 0);
    press(root, "x", null);
    const afterX = editorText(root);
    press(root, "u", null);
    const afterUndo = editorText(root);
    // One Escape closes an open list and leaves Insert.
    const method = UPDATE.indexOf(".s(") + 2;
    inputEl.setSelectionRange(method, method);
    press(root, "i", null);
    press(root, " ", "ctrlKey");
    const listOpen = root.querySelector(".ed-ac-open") !== null;
    press(root, "Escape", null);
    const mode = document.getElementById("vim-badge")?.textContent;
    keyboardFailures = await withoutMouse(root);
    vimBtn.click();
    vimWorked =
      afterX === before.slice(1) && afterUndo === before && listOpen && mode === "VIM NORMAL";
  }

  const midiFailures = await midiKeepsTime();

  // The keys of the editor. The score is UPDATE, and the session stays silent.
  await bench.evaluate(UPDATE);
  const markOff = await markLeavesText(root);
  const ctrl = await keys(root, "ctrlKey");
  const meta = await keys(root, "metaKey");

  // Auto-save & auto-evaluate regression suite (real settings UI, typing pause, refusal recovery,
  // multi-scene tab switch, split-pane targeting, closing playing scene, timer cancel, and Cmd+S).
  const setEd = (text: string): void => {
    const ta = root.querySelector(".ed-input") as HTMLTextAreaElement;
    ta.focus();
    ta.value = text;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const openSettingsAndApply = async (fn: () => void): Promise<void> => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }),
    );
    for (let w = 0; w < 500 && !document.querySelector(".settings-row"); w += 10) await sleep(10);
    fn();
    await sleep(20);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await sleep(40);
  };
  const clickSettingsToggle = (label: string): void => {
    for (const row of document.querySelectorAll(".settings-row")) {
      if (row.querySelector(".settings-lbl")?.textContent === label) {
        (row.querySelector("button") as HTMLButtonElement | null)?.click();
      }
    }
  };
  const readStoredScenes = (): {
    activeId: number;
    scenes: { id: number; name: string; text: string; savedText: string }[];
  } | null => {
    try {
      return JSON.parse(localStorage.getItem("rustel.scenes.v1") ?? "null");
    } catch {
      return null;
    }
  };
  const tempoText = () => document.getElementById("tempo")?.textContent ?? "";
  const errText = () => document.getElementById("error")?.textContent ?? "";
  const tabLabels = () =>
    [...document.querySelectorAll(".pane-tab-label")].map((e) => e.textContent ?? "");

  // 1. Auto-save persists edits to localStorage within 250ms without flickering the dirty highlight.
  const saveProbe = 'setcps(0.5)\nnote("c3 e3").s("sawtooth")';
  setEd(saveProbe);
  const noDirtyFlicker = !(document.getElementById("hud-scene")?.textContent ?? "").includes("●");
  await sleep(260);
  const stored1 = readStoredScenes();
  const dirtyCleared = !(document.getElementById("hud-scene")?.textContent ?? "").includes("●");
  const autoSavePersists =
    noDirtyFlicker &&
    dirtyCleared &&
    stored1?.scenes[0]?.text === saveProbe &&
    stored1?.scenes[0]?.savedText === saveProbe;

  const setSettingsToggle = (label: string, wantOn: boolean): void => {
    for (const row of document.querySelectorAll(".settings-row")) {
      if (row.querySelector(".settings-lbl")?.textContent === label) {
        const btn = row.querySelector("button") as HTMLButtonElement | null;
        if (btn && (btn.textContent?.trim() === "on") !== wantOn) btn.click();
      }
    }
  };

  // 2. Ensure Auto-evaluate while typing is ON + 250ms pause, play, edit -> generation & tempo update.
  await openSettingsAndApply(() => {
    setSettingsToggle("Auto-evaluate while typing", true);
    for (const row of document.querySelectorAll(".settings-row")) {
      if (row.querySelector(".settings-lbl")?.textContent === "Typing pause") {
        const b = [...row.querySelectorAll("button")].find((x) => x.textContent === "250ms");
        b?.click();
      }
    }
  });
  await bench.play(saveProbe);
  await sleep(220);
  const hashBeforeAuto = location.hash;
  const genBeforeAuto = snapshot().generation;
  const autoScore = 'setcps(0.75)\nnote("c3 e3 g3").s("sawtooth")';
  setEd(autoScore);
  press(root, "Enter", null);
  press(root, "Enter", null);
  await sleep(520);
  const genAfterAuto = snapshot().generation;
  const autoEvalApplies =
    genAfterAuto > genBeforeAuto &&
    tempoText().includes("0.75 cps") &&
    errText() === "" &&
    inputP4.value === `${autoScore}\n\n` &&
    inputP4.selectionStart === inputP4.value.length &&
    hashBeforeAuto.startsWith("#r=") &&
    location.hash.startsWith("#r=") &&
    location.hash !== hashBeforeAuto;

  // 3. Refused edit keeps last-good playing and savedText untouched (when autoSave is off), then fixes cleanly.
  await openSettingsAndApply(() => clickSettingsToggle("Auto-save scenes"));
  const savedBeforeBroken = readStoredScenes()?.scenes[0]?.savedText ?? "";
  const genBeforeBroken = snapshot().generation;
  setEd('setcps(0.75)\nnote("c3');
  await sleep(520);
  const brokenErr = errText();
  const brokenPeak = await peakOver(200);
  const genDuringBroken = snapshot().generation;
  const savedDuringBroken = readStoredScenes()?.scenes[0]?.savedText ?? "";
  setEd('setcps(0.8)\nnote("c3 g3").s("sawtooth")');
  await sleep(520);
  const genAfterFix = snapshot().generation;
  const autoEvalRefusalAndRecovery =
    brokenErr !== "" &&
    brokenPeak > 0 &&
    genDuringBroken === genBeforeBroken &&
    savedDuringBroken === savedBeforeBroken &&
    errText() === "" &&
    genAfterFix > genBeforeBroken &&
    tempoText().includes("0.80 cps");
  await openSettingsAndApply(() => clickSettingsToggle("Auto-save scenes"));

  // 4. Editing playing Scene 1 then switching to Scene 2 before typing pause must NOT hijack Scene 2.
  (document.querySelector(".pane-act") as HTMLButtonElement | null)?.click();
  await sleep(160);
  setEd('setcps(0.95)\nnote("g4").s("sawtooth")');
  await sleep(220);
  (document.querySelector(".pane-tab") as HTMLElement | null)?.click();
  await sleep(160);
  setEd('setcps(0.62)\nnote("c3 d3").s("sawtooth")');
  await sleep(40);
  (document.querySelectorAll(".pane-tab")[1] as HTMLElement | undefined)?.click();
  await sleep(500);
  const tabsAfterSwitch = tabLabels();
  const autoEvalNoTabHijack =
    tempoText().includes("0.80 cps") &&
    tabsAfterSwitch[0]?.startsWith("▶ ") === true &&
    tabsAfterSwitch[1]?.startsWith("▶ ") === false;

  // 5. Split pane: focus Scene 2 pane, then edit primary Scene 1 -> evaluates Scene 1, NOT Scene 2.
  (document.querySelectorAll(".pane-act")[1] as HTMLButtonElement | undefined)?.click();
  await sleep(220);
  for (const p of document.querySelectorAll(".pane-leaf")) {
    if (!p.querySelector("#editor")) {
      p.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    }
  }
  await sleep(100);
  setEd('setcps(0.66)\nnote("c3 e3 g3").s("sawtooth")');
  await sleep(520);
  const tabsAfterSplit = tabLabels();
  const autoEvalSplitPaneTargetsPlaying =
    tempoText().includes("0.66 cps") &&
    tabsAfterSplit.some((t) => t.startsWith("▶ ") && t.includes("demo")) &&
    !tabsAfterSplit.some((t) => t.startsWith("▶ ") && t.includes("scene"));

  // 6. Play Scene 2 via Cmd+S, then close Scene 2 -> it plays on, and the stale URL hash is cleared.
  for (const t of document.querySelectorAll<HTMLElement>(".pane-tab")) {
    if (t.textContent?.includes("scene")) t.click();
  }
  await sleep(120);
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }),
  );
  await sleep(360);
  const scene2Played = tempoText().includes("0.95 cps") && location.hash.startsWith("#r=");
  for (const t of document.querySelectorAll<HTMLElement>(".pane-tab")) {
    if (t.textContent?.includes("scene")) {
      (t.querySelector(".pane-tab-close") as HTMLButtonElement | null)?.click();
    }
  }
  await sleep(300);
  const closedPlayingScenePlaysOn =
    scene2Played &&
    document.getElementById("state-word")?.textContent === "PLAYING" &&
    tempoText().includes("0.95 cps") &&
    location.hash === "";

  // 7. Turning Auto-evaluate OFF cancels any pending typing-pause timer.
  await bench.play(saveProbe);
  await sleep(200);
  setEd('setcps(0.91)\nnote("a4").s("sawtooth")');
  await sleep(40);
  await openSettingsAndApply(() => setSettingsToggle("Auto-evaluate while typing", false));
  await sleep(500);
  const autoEvalOffCancelsPending = tempoText().includes("0.50 cps");

  // 8. Cmd+S evaluates & saves manually even with auto-evaluate OFF.
  const genBeforeCmdS = snapshot().generation;
  const cmdSScore = 'setcps(0.68)\nnote("c3 e3").s("sawtooth")';
  setEd(cmdSScore);
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }),
  );
  await sleep(360);
  const storedAfterCmdS = readStoredScenes();
  const cmdSEvalsAndSaves =
    snapshot().generation > genBeforeCmdS &&
    tempoText().includes("0.68 cps") &&
    storedAfterCmdS?.scenes[0]?.savedText === cmdSScore;

  await bench.stop();
  await sleep(150);

  // A local tone, stretched once to twice its length. The plain take is silent
  // in the second second; the stretched take still sounds there, at 1 kHz.
  let timeStretch = false;
  let timeStretchShort = false;
  let wavetableHz = 0;
  let lastSoloExported = false;
  let timeStretchLive = false;
  let timeStretchPlainPeak = 0;
  try {
    await bench.play("silence");
    await sleep(120);
    await bench.stop();
    await requestSample({
      type: "uploadSample",
      id: --sampleRequestId,
      sound: "stretchtest",
      variant: 0,
      name: "stretchtest.wav",
      bytes: sineWav(1, 1000, 48_000),
    });
    const stretched = await exportTestWav('s("stretchtest").timeStretch(2)', 3);
    const plain = await exportTestWav('s("stretchtest")', 3);
    timeStretch =
      wavRms(stretched, 1.2, 1.9) > 0.05 &&
      wavRms(plain, 1.2, 1.9) < 0.01 &&
      Math.abs(wavHz(stretched, 1.2, 1.8) - 1000) < 40;
    const short = await exportTestWav('s("stretchtest").end(0.25).timeStretch(0.2)', 1);
    const onset = wavOnset(plain);
    timeStretchShort =
      wavRms(short, onset + 0.025, onset + 0.045) > 0.05 &&
      wavRms(short, onset + 0.06, onset + 0.1) < 0.01 &&
      Math.abs(wavHz(short, onset + 0.01, onset + 0.04) - 1000) < 80;
    for (const lane of [1, 0, 1]) {
      await requestSample({ type: "lane", id: --sampleRequestId, action: "solo", lane });
    }
    const solo = await exportTestWav('$: s("stretchtest").gain(0)\n$: s("stretchtest")', 1);
    lastSoloExported = wavRms(solo, 0, 1) > 0.05;
    await requestSample({ type: "lane", id: --sampleRequestId, action: "clear" });
    // One period of the sine fills one frame of the table.
    await requestSample({
      type: "uploadSample",
      id: --sampleRequestId,
      sound: "wt_test",
      variant: 0,
      name: "wt_test.wav",
      bytes: sineWav(1, 88_200 / 2048, 88_200),
    });
    wavetableHz = wavHz(await exportTestWav('note("a4").s("wt_test")', 1), 0.1, 0.9);
    // The same score on the live engine: a silent voice would mean the worker
    // never rendered the derived body.
    await bench.play('setcps(1)\ns("stretchtest")');
    await sleep(500);
    timeStretchPlainPeak = await peakOver(400);
    await bench.stop();
    await sleep(150);
    // One hap a second. The haps already queried while the body renders are
    // skipped, so the first one that can use it is at 2 s.
    await bench.play('setcps(1)\ns("stretchtest").timeStretch(2)');
    await sleep(2400);
    timeStretchLive = (await peakOver(700)) > 0.02;
    await bench.stop();
    await sleep(150);
  } catch {
    timeStretch = false;
    timeStretchLive = false;
  }

  // 60 s of stereo 44.1 kHz is 20.2 MiB (21.2 MB) decoded: over the old 16 MiB cap.
  let largeLocalSample = false;
  let largeLocalStretch = false;
  try {
    await requestSample({
      type: "uploadSample",
      id: --sampleRequestId,
      sound: "longtake",
      variant: 0,
      name: "longtake.wav",
      bytes: stereoWav(60, 220, 44_100),
    });
    await bench.play('s("longtake")');
    await sleep(600);
    largeLocalSample = (await peakOver(400)) > 0.02;
    await bench.stop();
    await sleep(150);
    // The whole take stretched, the way the horn hook is rendered. The
    // vocoder renders a long body before the first hap can use it, so wait
    // for the peak instead of assuming a fixed render time.
    await bench.play('setcps(1)\ns("longtake").timeStretch(0.657)');
    let stretchPeak = 0;
    for (let i = 0; i < 24 && stretchPeak <= 0.02; i += 1) {
      await sleep(500);
      stretchPeak = Math.max(stretchPeak, await peakOver(500));
    }
    largeLocalStretch = stretchPeak > 0.02;
    await bench.stop();
    await sleep(150);
  } catch {
    largeLocalSample = false;
    largeLocalStretch = false;
  }

  // The scores before this one played at another tempo.
  setEd('setcpm(180)\nnote("c3").s("sawtooth")');
  result.shortCycle = await exportOneCycle();
  setEd('setcpm(0.3)\nnote("c3").s("sawtooth")');
  result.longCycle = await exportOneCycle();

  const content = getComputedStyle(root.querySelector(".ed-code") as Element);
  result.editor = {
    initial,
    replaced,
    adoptedSheets: root.adoptedStyleSheets.length,
    styleElements:
      root.querySelectorAll("style").length + document.querySelectorAll("style").length,
    gutterBackground: getComputedStyle(root.querySelector(".ed-gutters") as Element)
      .backgroundColor,
    expectedGutterBackground: propertyColour("--editor-gutter-bg"),
    contentColour: content.color,
    functionColour,
    nameColour,
    keywordColour,
    expectedKeywordColour: propertyColour("--tok-keyword"),
    syntaxMark,
    markAfterEdit,
    thrownMark,
    longMarkInView,
    ctrl,
    meta,
    vimWorked,
    keyboardFailures,
    midiFailures,
    markOff,
    clocksPerPicture: clocks,
    sliderReverbPeak,
    sliderCount,
    playingCycle,
    stoppedCycleSame,
    orbitLedCount,
    orbitHasTofuGlyph,
    multiAllPeak,
    highlightPainted,
    workstationMounted,
    sideResized,
    splitPaneCount,
    inlineStyleCount,
    browserScaleCount,
    chordRows,
    pianoKeyCount,
    auditionPeakWhileStopped,
    enterInsertedScale,
    p3InlineVizPainted,
    p3VisualTabsReady,
    p3HydraPresetsCount,
    p4InlineSliderStepped,
    p4LintProblemFound,
    p4ContextAutocomplete,
    horizScrollFollowsTyping,
    autoSavePersists,
    autoEvalApplies,
    autoEvalRefusalAndRecovery,
    autoEvalNoTabHijack,
    autoEvalSplitPaneTargetsPlaying,
    closedPlayingScenePlaysOn,
    autoEvalOffCancelsPending,
    cmdSEvalsAndSaves,
  };
  result.timeStretch = timeStretch;
  result.timeStretchShort = timeStretchShort;
  result.wavetableHz = wavetableHz;
  result.lastSoloExported = lastSoloExported;
  result.timeStretchLive = timeStretchLive;
  result.timeStretchPlainPeak = timeStretchPlainPeak;
  result.largeLocalSample = largeLocalSample;
  result.largeLocalStretch = largeLocalStretch;
  await supercolliderScores(result);
}

async function closed(result: Result): Promise<void> {
  result.closed = await refusalOf("note('c3')");
}

// The scores of the `recovery` session. Twelve events a second at one cycle a
// second: a gap of half a second shows as six events.
const PLAY = 'setcps(1)\nnote("c3*12").s("sawtooth").gain(0.2)';
const HANG = "while (true) {}";
// The function runs when the queries reach new events. After 1.5 s the function never returns.
const HANG_LATER =
  'const born = Date.now();\nnote("c3*12").s("sawtooth").gain(0.2).withValue((v) => {\n  while (Date.now() - born > 1500) {}\n  return v;\n})';
// The test server puts a hook in front of the Worker script in this session.
const TRAP = "// test:trap";
const DEATH = "// test:death";
const EVENTS_PER_SECOND = 12;

/** Starts PLAY from silence and waits until the ring is full. */
async function playFromQuiet(text = PLAY): Promise<void> {
  await bench.evaluate(text);
  await bench.play();
  await sleep(2500);
}

/** Watches the telemetry every 5 ms: the lowest time ahead, in milliseconds. */
function watchAhead() {
  const seen = { lowest: Number.POSITIVE_INFINITY };
  const timer = setInterval(() => {
    const telemetry = bench.telemetry();
    if (telemetry !== null && telemetry.ahead > 0) {
      seen.lowest = Math.min(seen.lowest, (1000 * telemetry.ahead) / telemetry.sampleRate);
    }
  }, 5);
  return { seen, stop: () => clearInterval(timer) };
}

/**
 * Sends a score which stops the Worker while PLAY plays, and watches the page
 * from the call until 2.7 s after the recovery.
 */
async function episode(
  score: string,
  plays: boolean,
  send: (text: string) => Promise<Refused | undefined> = refusalOf,
): Promise<Episode> {
  // The first score of the page starts the engine, so there is no telemetry yet.
  const before = bench.telemetry();
  const known = bench.recovery();
  const watcher = watchAhead();
  const began = performance.now();
  const refused = await send(score);
  const waitMs = performance.now() - began;
  const recovered = bench.recovery() === known ? null : bench.recovery();
  await sleep(1200);
  const peakAfter = await peakOver(1500);
  watcher.stop();
  const after = snapshot();
  const seconds = (after.frame - (before?.frame ?? 0)) / after.sampleRate;
  return {
    refused,
    waitMs,
    recovered,
    peakAfter,
    late: after.late - (before?.late ?? 0),
    refusedEvents: after.refused - (before?.refused ?? 0),
    generationBefore: before?.generation ?? 0,
    generationAfter: after.generation,
    lowestAheadMs: watcher.seen.lowest,
    // A pattern which keeps playing owes 12 events a second. A count is within one of the number.
    lost: plays
      ? Math.round(seconds * EVENTS_PER_SECOND - (after.accepted - (before?.accepted ?? 0)))
      : Number.NaN,
  };
}

async function recovery(result: Result): Promise<void> {
  const out: Recovery = {};
  result.recovery = out;

  // The first score of the page hangs: no earlier score, so the sound is silent.
  out.first = await episode(HANG, false, refusalOfPlay);
  await playFromQuiet();
  out.peakAfterFirstPlay = await peakOver(1200);

  // A hang while PLAY plays: the earlier score plays on, and an update works.
  out.hang = await episode(HANG, true);
  out.updateGenerationAfter = await bench.evaluate(UPDATE);
  out.peakAfterUpdate = await peakOver(1200);

  // Stop while the Worker hangs: the stop word silences the sound at once, the
  // recovery keeps the stop, and a later Play works.
  await playFromQuiet();
  const hung = refusalOf(HANG);
  await sleep(200);
  await bench.stop();
  await sleep(400);
  out.peakStopDuringHang = await peakOver(300);
  await hung;
  await sleep(300);
  out.stopRecovered = bench.recovery();
  out.peakStoppedAfterRecovery = await peakOver(1500);
  await playFromQuiet();
  out.peakPlayAfterStop = await peakOver(1200);

  // The engine module traps, and the Worker dies. The earlier score plays on.
  out.trap = await episode(TRAP, true);
  out.death = await episode(DEATH, true);

  // A score hangs inside a turn long after its evaluation. No score is
  // evaluating, so the playing score is to blame and the sound stops.
  const known = bench.recovery();
  await playFromQuiet(HANG_LATER);
  for (let waited = 0; waited < 5000 && bench.recovery() === known; waited += 50) {
    await sleep(50);
  }
  const recovered = bench.recovery() === known ? null : bench.recovery();
  // The old events in the ring play for another second.
  await sleep(1200);
  const turnHang: Episode = {
    waitMs: Number.NaN,
    recovered,
    peakAfter: await peakOver(1500),
    late: 0,
    refusedEvents: 0,
    generationBefore: 0,
    generationAfter: snapshot().generation,
    lowestAheadMs: Number.NaN,
    lost: Number.NaN,
  };
  out.turnHang = turnHang;
  await bench.evaluate(PLAY);
  out.peakAfterTurnHangUpdate = await peakOver(1500);

  await bench.stop();
  await sleep(500);
  out.peakAfterStop = snapshot().peak;
  out.late = snapshot().late;
}

async function run(): Promise<Result> {
  const result: Result = { agent: navigator.userAgent };
  try {
    const session = new URLSearchParams(location.search).get("session");
    if (session === "closed") {
      await closed(result);
    } else if (session === "recovery") {
      await recovery(result);
    } else {
      await scores(result);
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }
  result.violations = window.__violations ?? [];
  return result;
}

const result = await run();
// A navigation carries the result, so the product headers stay as shipped. The
// test server answers 204, and the page stays.
location.replace(`/result?${encodeURIComponent(JSON.stringify(result))}`);
