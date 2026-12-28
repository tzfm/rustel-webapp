// Plays the page in headless Firefox with a fresh profile and checks the
// numbers. Two servers on free ports stand for the two sites. The test server
// adds web/tests/browser/run.ts to the built page. The sequence runs through
// window.__rustelBench and reports the result to the test server.
//
// Three sessions, each in its own Firefox. The `scores` session runs with the
// product headers: real scores, and a hostile score which tries to reach the
// network, the storage, shared memory and the timers. The test server counts the requests on
// the canary path /canary. The `closed` session sends the Worker script with no
// policy header, and the Worker must refuse a score. The `recovery` session
// stops the Worker with a hang, a trap and a death, and the standby must take
// over. The test server puts the hook of web/tests/browser/worker-hook.js in
// front of the Worker script in this session, since no score traps the module.
// The `scores` session also looks at the editor. In each session the browser
// asks for the page icon, and the app page must see 0 violations of its content
// security policy: a watcher script, the first script of the page, counts the
// events.
//
//     node scripts/browser-test.ts
//
// The options --session NAME and --repeat N run one session N times, one line per run.
//
// Nothing is audible: the profile sets the volume scale to 0. Firefox starts
// as its own process group, and the group ends the run. The script touches no
// other process.

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { type Position, recoveryText } from "../web/src/protocol.ts";
import type { EmbedSessionResult } from "../web/tests/browser/embed-run.ts";
import type { Episode, Refused, Result } from "../web/tests/browser/run.ts";
import { bundle, root } from "./build.ts";
import { type Kind, type Send, serve, WORKER_PATH } from "./serve.ts";

const TIMEOUT_MS = 120_000;
/** Milliseconds Firefox gets to exit after SIGTERM, before SIGKILL. */
const EXIT_MS = 1500;

const PREFS: Record<string, string | number | boolean> = {
  // No sound reaches the speakers.
  "media.volume_scale": "0.0",
  // A headless run has no trusted click.
  "media.autoplay.default": 0,
  "browser.shell.checkDefaultBrowser": false,
  "browser.aboutwelcome.enabled": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "startup.homepage_welcome_url": "about:blank",
  "startup.homepage_welcome_url.additional": "",
  "datareporting.policy.dataSubmissionEnabled": false,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
  "browser.tabs.warnOnClose": false,
  "browser.sessionstore.resume_from_crash": false,
  "app.update.enabled": false,
};

function writeProfile(profile: string): void {
  const lines = Object.entries(PREFS).map(
    ([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`,
  );
  writeFileSync(join(profile, "user.js"), `${lines.join("\n")}\n`);
  // Check the file before the first run: a missing line would make sound.
  if (
    !readFileSync(join(profile, "user.js"), "utf8").includes(
      'user_pref("media.volume_scale", "0.0");',
    )
  ) {
    throw new Error("the test profile does not set media.volume_scale to 0.0");
  }
}

async function endGroup(child: ChildProcess, pid: number): Promise<void> {
  const alive = () => child.exitCode === null && child.signalCode === null;
  if (process.platform === "win32") {
    if (alive()) {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
      await once(child, "exit", { signal: AbortSignal.timeout(EXIT_MS) }).catch(() => undefined);
    }
    return;
  }
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pid, name);
    } catch {
      // The group is gone.
    }
  };
  signal("SIGTERM");
  if (alive()) {
    await once(child, "exit", { signal: AbortSignal.timeout(EXIT_MS) }).catch(() => undefined);
  }
  if (alive()) {
    signal("SIGKILL");
  }
}

type Check = [string, boolean];

/** The score the page starts with. */
const DEFAULT_SCORE = 'setcps(0.5)\nnote("c3 e3 g3 c4").s("sawtooth")';

/** The first script of the test page. The script records the events of the policy. */
const WATCHER = `window.__violations = [];
document.addEventListener("securitypolicyviolation", (event) => {
  window.__violations.push({
    directive: event.effectiveDirective,
    blocked: event.blockedURI,
    sample: event.sample,
  });
});
`;

const num = (value: number | undefined) => value ?? Number.NaN;

/** True when the refusal has a message with the text. */
const says = (refused: Refused | undefined, text: string) =>
  refused?.message.includes(text) ?? false;

/** Names whose state is not "missing" or "failed": the score reached them. */
const reached = (probe: Result["probe"]) =>
  Object.entries(probe ?? {})
    .filter(([, reach]) => reach.state === "ok")
    .map(([name]) => name);

/** The tricks which found something. A constructor must return the same global. */
function found(tricks: Result["tricks"]): string[] {
  const trick = (name: string) => (tricks?.[name] ?? []) as string[];
  const constructors = Object.entries((tricks?.constructors ?? {}) as Record<string, string>)
    .filter(([, outcome]) => outcome !== "same global")
    .map(([name]) => `${name} constructor`);
  const chain = trick("caller_chain").filter((entry) => !entry.startsWith("stopped"));
  const replaced = (tricks?.replace_glue_parts ?? {}) as { captured?: number; notes?: string[] };
  const notes = (replaced.notes ?? []).filter((note) => note.endsWith("replaced"));
  return [
    ...constructors,
    ...chain.map((name) => `caller ${name}`),
    ...trick("glue_names").map((name) => `glue name ${name}`),
    ...trick("names_resolving").map((name) => `name ${name}`),
    ...notes,
    ...(replaced.captured ? [`${replaced.captured} objects captured`] : []),
  ];
}

function scoreChecks(result: Result): Check[] {
  const probed = Object.keys(result.probe ?? {}).length;
  return [
    [
      "the frame counter runs at the sample rate",
      Math.abs(num(result.framesPerSecond) - num(result.sampleRate)) <=
        0.2 * num(result.sampleRate),
    ],
    ["the frame is cross-origin isolated", result.isolated === true],
    ["events accepted above 0", num(result.accepted) > 0],
    ["late events 0", result.late === 0],
    ["peak above 0 while playing", num(result.peakPlaying) > 0],
    ["peak 0 after stop", result.peakAfterStop === 0],
    ["generation rose on the update", num(result.generationAfter) > num(result.generationBefore)],
    ["render allocations 0", result.allocations === 0],
    [
      "a syntax error is refused with its place in the score",
      says(result.syntax, "Expected") &&
        result.syntax?.position?.line === 2 &&
        result.syntax.position.column === 16,
    ],
    ["the sound goes on after a syntax error", num(result.peakAfterSyntax) > 0],
    [
      "the generation stays after a syntax error",
      result.generationAfterSyntax === result.generationAfter,
    ],
    [
      "a score which throws is refused with its message and place",
      result.thrown?.message === "boom" &&
        result.thrown.position?.line === 2 &&
        result.thrown.position.column === 7,
    ],
    [
      "a callback which throws gives the place inside it",
      says(result.thrownInside, "x.foo is not a function") &&
        result.thrownInside?.position?.line === 2 &&
        result.thrownInside.position.column === 22,
    ],
    ["the sound goes on after a throw", num(result.peakAfterThrown) > 0],
    ["the generation stays after a throw", result.generationAfterThrown === result.generationAfter],
    ["a score with register plays", num(result.peakRegister) > 0],
    ["a score with a function at query time plays", num(result.peakQueryFunction) > 0],
    ["a score in Mondo plays", num(result.peakMondo) > 0],
    ["a score in Tidal exports", num(result.onsetTidal) < 0.1],
    [
      "only a SuperCollider score loads sc.wasm",
      result.scBefore === 0 && num(result.scRequests) > 0,
    ],
    ["a Strudel note plays a SuperCollider SynthDef", num(result.peakScSynth) > 0],
    ["the exported SuperCollider note is A4", Math.abs(num(result.scPitch) - 440) < 2],
    ["an imported .scd scene plays", num(result.peakScd) > 0],
    ["an unsupported Pbind leaves the .scd score playing", result.scKept === true],
    ["the hostile score tried 30 capabilities or more", probed >= 30],
    ["the hostile score reached no capability", reached(result.probe).length === 0],
    ["the hostile score found no trick", found(result.tricks).length === 0],
    ["the test server saw 0 canary requests", result.canary === 0],
    ["the sound goes on after the hostile score", num(result.peakAfterProbe) > 0],
    ["timeStretch keeps a 1 kHz tone sounding in an exported WAV", result.timeStretch === true],
    ["a 250 ms region plays for 50 ms at its original pitch", result.timeStretchShort === true],
    ["an exported WAV has the lane that was solo last", result.lastSoloExported === true],
    ["a wavetable plays the pitch of its note", Math.abs(num(result.wavetableHz) - 440) < 5],
    [
      "an export of one cycle has the length of the cycle in the open score",
      Math.abs(num(result.shortCycle?.seconds) - 1 / 3) < 1e-4,
    ],
    ["an export starts at its first cycle", num(result.shortCycle?.onset) < 0.005],
    ["the export sheet takes the limiter of the mixer", result.shortCycle?.limiter === "off"],
    [
      "an export over 120 s is refused in the sheet",
      result.longCycle?.seconds === undefined &&
        result.longCycle?.problem.includes("takes 200 s") === true,
    ],
    [
      "timeStretch renders a live score through the stretcher worker",
      result.timeStretchLive === true,
    ],
    [
      "a 60 s stereo local take loads past the old 16 MiB cap and plays",
      result.largeLocalSample === true,
    ],
    [
      "the same long take stretches whole without hitting the old cap",
      result.largeLocalStretch === true,
    ],
  ];
}

const at = (place: Position | null | undefined, line: number, column: number) =>
  place?.line === line && place.column === column;

/** The editor looks styled when the colours of its parts are the colours of the page. */
function editorChecks(result: Result): Check[] {
  const editor = result.editor;
  return [
    ["the editor holds the default score", editor?.initial === DEFAULT_SCORE],
    ["evaluate puts its text in the editor", editor?.replaced === true],
    [
      "the editor gets its styles from an adopted sheet, with no style element",
      num(editor?.adoptedSheets) >= 1 && editor?.styleElements === 0,
    ],
    [
      "the line number gutter has the colour --editor-gutter-bg of the page",
      editor?.gutterBackground === editor?.expectedGutterBackground &&
        editor?.gutterBackground !== "rgba(0, 0, 0, 0)",
    ],
    [
      "a keyword has the colour --tok-keyword of the page, not the colour of the text",
      editor?.keywordColour === editor?.expectedKeywordColour &&
        editor?.keywordColour !== editor?.contentColour,
    ],
    [
      "a called name and a mini-notation name differ from the text and from each other",
      editor?.functionColour !== editor?.contentColour &&
        editor?.nameColour !== editor?.contentColour &&
        editor?.functionColour !== editor?.nameColour,
    ],
    ["a syntax error puts the mark at line 2, column 16", at(editor?.syntaxMark, 2, 16)],
    ["an edit removes the mark", editor?.markAfterEdit === null],
    ["an exception puts the mark at line 2, column 7", at(editor?.thrownMark, 2, 7)],
    ["an error far down a long score is scrolled into view", editor?.longMarkInView === true],
    [
      "Ctrl+Enter plays and Ctrl+. stops",
      num(editor?.ctrl.playing) > 0 && editor?.ctrl.stopped === 0,
    ],
    [
      "Cmd+Enter plays and Cmd+. stops",
      num(editor?.meta.playing) > 0 && editor?.meta.stopped === 0,
    ],
    ["Vim mode edits and undoes cleanly", editor?.vimWorked === true],
    [
      "keys alone reach the browser, the menus, a panel and the settings, and a double-click inserts nothing",
      editor?.keyboardFailures.length === 0,
    ],
    [
      "an update and a stop take back the MIDI notes that did not sound yet",
      editor?.midiFailures.length === 0,
    ],
    [
      "the painted selection stays on its text when the letters change their size",
      num(editor?.markOff) < 3,
    ],
    [
      "live slider + convolution reverb renders slider and sounds",
      num(editor?.sliderCount) >= 1 && num(editor?.sliderReverbPeak) > 0,
    ],
    [
      "the page gets the clock of the engine with each picture",
      num(editor?.clocksPerPicture) > 0.6,
    ],
    [
      "cycle clock advances while playing and freezes at 0.00 when stopped",
      num(editor?.playingCycle) > 0 && editor?.stoppedCycleSame === true,
    ],
    [
      "orbit meter renders CSS micro-LED segments with zero Unicode box glyphs",
      num(editor?.orbitLedCount) >= 4 && editor?.orbitHasTofuGlyph === false,
    ],
    [
      "multi-all() score plays and paints named-color active mini-notation highlights",
      num(editor?.multiAllPeak) > 0 && editor?.highlightPainted === true,
    ],
    [
      "workstation split-tree, resizable splitters, and layout presets work with 0 inline styles",
      editor?.workstationMounted === true &&
        editor?.sideResized === true &&
        num(editor?.splitPaneCount) >= 2 &&
        editor?.inlineStyleCount === 0,
    ],
    [
      "browser loads scales + 24-key piano, auditions via Rustel WASM while stopped, and inserts on Enter",
      num(editor?.browserScaleCount) >= 50 &&
        editor?.pianoKeyCount === 24 &&
        num(editor?.auditionPeakWhileStopped) > 0.005 &&
        editor?.enterInsertedScale === true,
    ],
    [
      "the Chords list shows the notes which the default voicings play",
      [
        "C: C E G",
        "C7: C E G A#",
        "Cm7: C D# G A#",
        "Cm6: C D# G A",
        "C69: C E G A D",
        "Caug: C E G#",
        "C7#11: C E F# A#",
        "CmM7: C D# G B",
      ].every((row) => editor?.chordRows.includes(row)),
    ],
    [
      "inline _scope/_punchcard widgets paint and vectorscope/events/hydra tabs work with 0 inline styles",
      editor?.p3InlineVizPainted === true &&
        editor?.p3VisualTabsReady === true &&
        num(editor?.p3HydraPresetsCount) >= 4 &&
        editor?.inlineStyleCount === 0,
    ],
    [
      "P4 inline slider Alt+Up rewrite, background linter Problems dock, and context-aware fuzzy autocomplete work",
      editor?.p4InlineSliderStepped === true &&
        editor?.p4LintProblemFound === true &&
        editor?.p4ContextAutocomplete === true &&
        editor?.horizScrollFollowsTyping === true &&
        editor?.inlineStyleCount === 0,
    ],
    [
      "auto-save persists edits cleanly without dirty indicator flicker",
      editor?.autoSavePersists === true,
    ],
    [
      "auto-evaluate applies edits after typing pause, keeps last-good on refusal, and recovers cleanly",
      editor?.autoEvalApplies === true && editor?.autoEvalRefusalAndRecovery === true,
    ],
    [
      "auto-evaluate never hijacks another tab or split pane, a closed score plays on, auto-evaluate cancels when toggled off, and supports Cmd+S",
      editor?.autoEvalNoTabHijack === true &&
        editor?.autoEvalSplitPaneTargetsPlaying === true &&
        editor?.closedPlayingScenePlaysOn === true &&
        editor?.autoEvalOffCancelsPending === true &&
        editor?.cmdSEvalsAndSaves === true,
    ],
  ];
}

function closedChecks(result: Result): Check[] {
  return [
    [
      "the Worker with no policy refuses a score with the policy message",
      says(result.closed, "no content security policy"),
    ],
    ["the test server saw 0 canary requests", result.canary === 0],
  ];
}

/** The checks of an episode in which a score stopped the Worker and the earlier score plays on. */
function playsOn(name: string, episode: Episode | undefined, reason: string): Check[] {
  const recovered = episode?.recovered;
  return [
    [
      `${name}: the page gets the message within 2 s`,
      num(episode?.waitMs) < 2000 &&
        recovered?.reason === reason &&
        says(episode?.refused, recoveryText(recovered.reason, true)),
    ],
    [`${name}: the earlier score plays on`, recovered?.kept === true],
    [`${name}: the sound goes on (peak above 0)`, num(episode?.peakAfter) > 0],
    [`${name}: no event is lost`, Math.abs(num(episode?.lost)) <= 1],
    [`${name}: late events 0`, episode?.late === 0],
    [`${name}: no event is refused`, episode?.refusedEvents === 0],
    [
      `${name}: the generation rose by the promotion`,
      num(episode?.generationAfter) > num(episode?.generationBefore),
    ],
  ];
}

function recoveryChecks(result: Result): Check[] {
  const out = result.recovery;
  const first = out?.first;
  const hang = out?.hang;
  const turn = out?.turnHang;
  return [
    [
      "first score hangs: the page gets the message",
      first?.recovered?.reason === "hang" &&
        first.recovered.kept === false &&
        says(first.refused, recoveryText("hang", false)),
    ],
    ["first score hangs: a later Play works", num(out?.peakAfterFirstPlay) > 0],
    ...playsOn("hang", hang, "hang"),
    ["hang: the ring covers the gap (lowest cover above 0.5 s)", num(hang?.lowestAheadMs) > 500],
    [
      "hang: an update after the promotion works",
      num(out?.updateGenerationAfter) > num(hang?.generationAfter) && num(out?.peakAfterUpdate) > 0,
    ],
    ["stop while the Worker hangs: peak 0 at once", out?.peakStopDuringHang === 0],
    [
      "stop while the Worker hangs: the stop holds after the recovery",
      out?.peakStoppedAfterRecovery === 0 &&
        out.stopRecovered?.reason === "hang" &&
        out.stopRecovered.kept === false,
    ],
    ["stop while the Worker hangs: a later Play works", num(out?.peakPlayAfterStop) > 0],
    ...playsOn("trap", out?.trap, "trap"),
    ...playsOn("death", out?.death, "death"),
    [
      "a hang inside a turn blames the playing score: the sound stops",
      turn?.recovered?.reason === "hang" && turn.recovered.kept === false && turn.peakAfter === 0,
    ],
    ["a hang inside a turn: an update works", num(out?.peakAfterTurnHangUpdate) > 0],
    ["peak 0 after stop", out?.peakAfterStop === 0],
    ["late events 0", out?.late === 0],
  ];
}

/** The smoke numbers of the hang episode, for the person who reads the log. */
function recoveryNumbers(result: Result): string {
  const hang = result.recovery?.hang;
  const recovered = hang?.recovered;
  return [
    `detect ${recovered?.detectMs.toFixed(0)} ms`,
    `promote ${recovered?.promoteMs.toFixed(0)} ms`,
    `page message ${hang?.waitMs.toFixed(0)} ms`,
    `lowest cover ${hang?.lowestAheadMs.toFixed(0)} ms`,
    `events lost ${hang?.lost}`,
  ].join(", ");
}

function embedChecks(result: Result & Partial<EmbedSessionResult>): Check[] {
  const em = result.embed;
  return [
    [
      "route headers keep / none and grant /embed + /embed.js cross-origin headers",
      em?.headersOk === true,
    ],
    ["zero engine iframes booted before first Eval", em?.noEngineBeforeEval === true],
    [
      "both <rustel-embed> elements ready and auto-resized",
      num(em?.readyCount) >= 2 &&
        num(em?.resizeCount) >= 2 &&
        num(em?.heights.e1Initial) >= 88 &&
        num(em?.heights.e2) >= 88,
    ],
    ["Auto-eval checkbox is checked by default", em?.autoEvalDefaultChecked === true],
    ["Open in app link uses #z= share hash", em?.openLinkHasZHash === true],
    ["embed page has 0 inline [style] attributes", em?.embedInlineStyles === 0],
    [
      "first Eval lazily boots engine, mounts inline slider + _scope(), and auto-grows height",
      em?.e1Played === true &&
        em?.e1HasEngineAfterEval === true &&
        em?.e1HasInlineSlider === true &&
        em?.e1HasInlineScope === true &&
        em?.e1GrewForScope === true,
    ],
    ["the page gets the clock of the engine with each picture", num(em?.e1ClocksPerPicture) > 0.6],
    ["the hidden engine frame leaves the keyboard to the page", em?.e1FrameLeavesKeyboard === true],
    ["a click beside the text leaves the keyboard in it", em?.e1KeepsKeyboard === true],
    ["a slider leaves the letters to the text", em?.e1SliderLeavesLetters === true],
    ["auto-eval sends no update without a new instruction", em?.e1KeptOnSilentPause === true],
    [
      "auto-eval reports syntax error without stopping and recovers on valid edit",
      em?.e1SyntaxErrored === true && em?.e1RecoveredByAutoEval === true,
    ],
    ["a narrow player shows every word of an error", em?.e1ErrorCutLines === 0],
    ["the text that plays takes the place of an error", em?.e1BackWithoutUpdate === true],
    ["a score reads the keys that are held", em?.e1ReadsKeys === true],
    [
      "starting a second <rustel-embed> automatically stops the first",
      em?.e2PlayedAndStoppedE1 === true,
    ],
    ["Stop button / API halts playback cleanly", em?.e2StoppedCleanly === true],
  ];
}

function checks(session: Session, result: Result & Partial<EmbedSessionResult>): Check[] {
  const own = {
    scores: (r: Result) => [...scoreChecks(r), ...editorChecks(r)],
    closed: closedChecks,
    recovery: recoveryChecks,
    embed: embedChecks,
  }[session.name];
  return [
    ["no error in the page", result.error === undefined],
    ["the browser asked for the page icon", num(result.icon) > 0],
    ["the app page saw 0 policy violations", result.violations?.length === 0],
    ...own(result),
  ];
}

interface Session {
  name: "scores" | "closed" | "recovery" | "embed";
  /** False sends the Worker script with no policy header. */
  workerPolicy: boolean;
  /** True puts the test hook in front of the Worker script. */
  hook?: boolean;
}

const SESSIONS: Session[] = [
  { name: "scores", workerPolicy: true },
  { name: "closed", workerPolicy: false },
  { name: "recovery", workerPolicy: true, hook: true },
  { name: "embed", workerPolicy: true },
];

const outDir = join(root, "out/browser-test");
const HOOK_PATH = join(root, "web/tests/browser/worker-hook.js");
/** The path of the page icon on the app site. */
const ICON_PATH = "/icon.svg";
let session: Session = SESSIONS[0];
let posted: (result: Result) => void = () => undefined;
/** The requests on the canary path, of both servers, in this session. */
let canaries: string[] = [];
/** The requests for the page icon in this session. */
let icons = 0;
let scRequests = 0;

// Serves the built page with the test script added, the test script itself,
// and takes the result. The canary path counts each request and answers a
// script, so a request which gets out shows in the count. The Worker script of a
// session with no policy header goes out here, with no policy.
async function intercept(kind: Kind, request: IncomingMessage, send: Send): Promise<boolean> {
  const { pathname, search } = new URL(request.url ?? "/", "http://localhost");
  if (pathname === "/canary") {
    canaries.push(`${kind} ${request.method} ${pathname}${search}`);
    send(200, "text/javascript; charset=utf-8", "export default 1;");
    return true;
  }
  if (request.method !== "GET") {
    return false;
  }
  if (kind === "app" && pathname === ICON_PATH) {
    icons += 1;
  }
  if (kind === "engine") {
    if (pathname === "/sc.wasm") scRequests += 1;
    if (pathname === WORKER_PATH && (!session.workerPolicy || session.hook)) {
      const script = readFileSync(join(outDir, "engine", WORKER_PATH), "utf8");
      const hook = session.hook ? readFileSync(HOOK_PATH, "utf8") : "";
      // The hook comes first, so the hook sees each message before the glue.
      send(
        200,
        "text/javascript; charset=utf-8",
        hook + script,
        session.workerPolicy ? [] : ["Content-Security-Policy"],
      );
      return true;
    }
    return false;
  }
  if (pathname === "/sc-requests") {
    send(200, "application/json", JSON.stringify(scRequests));
    return true;
  }
  if (pathname === "/") {
    const page = readFileSync(join(outDir, "app/index.html"), "utf8");
    const watcher = '<script src="watcher.js"></script>';
    const tag = '<script type="module" src="test.js"></script>';
    send(
      200,
      "text/html; charset=utf-8",
      page.replace("<head>", `<head>${watcher}`).replace("</head>", `${tag}</head>`),
    );
    return true;
  }
  if (pathname === "/embed-host.html") {
    const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>embed host test</title>
    <link rel="icon" href="/icon.svg" type="image/svg+xml">
    <script src="/embed.js"></script>
    <script type="module" src="/embed-test.js"></script>
  </head>
  <body>
    <rustel-embed id="e1">
      setcps(0.5)
      note("c3 e3 g3").s("sawtooth").lpf(slider(900, 200, 4000))._scope()
    </rustel-embed>
    <rustel-embed id="e2">
      setcps(0.5)
      note("g3 b3 d4").s("triangle")
    </rustel-embed>
  </body>
</html>`;
    send(200, "text/html; charset=utf-8", html, ["Content-Security-Policy"]);
    return true;
  }
  if (pathname === "/embed-test.js") {
    send(200, "text/javascript; charset=utf-8", readFileSync(join(outDir, "test/embed-run.js")));
    return true;
  }
  if (pathname === "/watcher.js") {
    send(200, "text/javascript; charset=utf-8", WATCHER);
    return true;
  }
  if (pathname === "/test.js") {
    send(200, "text/javascript; charset=utf-8", readFileSync(join(outDir, "test/run.js")));
    return true;
  }
  if (pathname === "/result") {
    posted(JSON.parse(decodeURIComponent(search.slice(1))));
    send(204, "text/plain", "");
    return true;
  }
  return false;
}

/** Plays one session in headless Firefox or Chrome. */
async function runSession(
  origin: string,
  which: Session,
  browser: "firefox" | "chrome",
): Promise<Result> {
  session = which;
  canaries = [];
  icons = 0;
  scRequests = 0;
  const profile = mkdtempSync(join(tmpdir(), `rustel-${browser}-`));
  const arrived = new Promise<Result>((resolve) => {
    posted = resolve;
  });
  let child: ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: Result;
  try {
    const url =
      which.name === "embed" ? `${origin}/embed-host.html` : `${origin}/?session=${which.name}`;
    let proc: ChildProcess;
    if (browser === "chrome") {
      const chromeBin =
        process.env.CHROME_BIN ??
        (process.platform === "darwin"
          ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
          : "google-chrome");
      const flags = [
        "--headless=new",
        "--window-size=1280,800",
        "--no-first-run",
        "--no-default-browser-check",
        "--mute-audio",
        "--autoplay-policy=no-user-gesture-required",
        `--user-data-dir=${profile}`,
        url,
      ];
      proc = spawn(chromeBin, flags, { detached: true, stdio: "ignore" });
    } else {
      writeProfile(profile);
      const flags = ["--no-remote", "--new-instance", "--profile", profile, "--headless", url];
      proc = spawn("firefox", flags, {
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          MOZ_DISABLE_UPDATE_PROCESSING: "1",
          MOZ_HEADLESS_WIDTH: "1280",
          MOZ_HEADLESS_HEIGHT: "800",
        },
      });
    }
    child = proc;
    const failed = new Promise<never>((_, reject) => proc.on("error", reject));
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no result within ${TIMEOUT_MS / 1000} s`)),
        TIMEOUT_MS,
      );
    });
    result = await Promise.race([arrived, failed, timeout]);
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
    if (child?.pid !== undefined) {
      await endGroup(child, child.pid);
    }
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows may briefly hold a profile lock as GPU/utility subprocesses exit.
    }
  }
  return { ...result, canary: canaries.length, icon: icons, scRequests };
}

/** Late events over a session, or undefined for a session which counts none. */
const lateOf = (which: Session, result: Result) =>
  which.name === "recovery" ? result.recovery?.late : result.late;

/** Prints the numbers of one session and the line of each check. */
function report(which: Session, result: Result, results: Check[]): void {
  console.log(`\n== session ${which.name}`);
  console.log(JSON.stringify(result, null, 2));
  if (canaries.length > 0) {
    console.log(`canary requests: ${canaries.join(", ")}`);
  }
  for (const [name, ok] of results) {
    console.log(`${ok ? "pass" : "FAIL"}  ${which.name}: ${name}`);
  }
  if (which.name === "recovery") {
    console.log(`recovery numbers: ${recoveryNumbers(result)}`);
  }
}

const { values: options } = parseArgs({
  options: {
    session: { type: "string" },
    repeat: { type: "string" },
    browser: { type: "string" },
  },
});
const browser = (options.browser ?? "firefox") as "firefox" | "chrome";
if (browser !== "firefox" && browser !== "chrome") {
  console.error("usage: --browser firefox|chrome");
  process.exit(2);
}
const planned = SESSIONS.filter(
  (one) => options.session === undefined || one.name === options.session,
);
const repeat = Number(options.repeat ?? 1);
if (planned.length === 0 || !Number.isInteger(repeat) || repeat < 1) {
  console.error(
    "usage: node scripts/browser-test.ts [--browser firefox|chrome] [--session scores|closed|recovery] [--repeat N]",
  );
  process.exit(2);
}

let running: Awaited<ReturnType<typeof serve>> | undefined;
let failed = false;
try {
  running = await serve(
    {
      app: { host: "127.0.0.1", port: 0, root: join(outDir, "app") },
      engine: { host: "localhost", port: 0, root: join(outDir, "engine") },
    },
    {
      intercept,
      upgrade: (kind, request) => {
        canaries.push(`${kind} UPGRADE ${request.url}`);
      },
    },
  );
  await bundle({ outDir, appOrigin: running.appOrigin, engineOrigin: running.engineOrigin });
  // The bundle step clears outDir, so the test scripts come after.
  await build({
    entryPoints: [
      join(root, "web/tests/browser/run.ts"),
      join(root, "web/tests/browser/embed-run.ts"),
    ],
    outdir: join(outDir, "test"),
    bundle: true,
    format: "esm",
    logLevel: "warning",
  });

  const late: Record<string, number> = {};
  for (let run = 1; run <= repeat; run += 1) {
    for (const which of planned) {
      const result = await runSession(running.appOrigin, which, browser);
      const results = checks(which, result);
      failed ||= results.some(([, ok]) => !ok);
      if (repeat === 1) {
        report(which, result, results);
        continue;
      }
      const count = lateOf(which, result);
      if (count !== undefined) late[which.name] = (late[which.name] ?? 0) + (count > 0 ? 1 : 0);
      const names = results.filter(([, ok]) => !ok).map(([name]) => name);
      console.log(
        `${which.name} run ${run}: late ${count ?? "-"}, failed: ${names.join(", ") || "none"}`,
      );
    }
  }
  for (const [name, runs] of Object.entries(late)) {
    console.log(`${name}: ${runs} of ${repeat} runs with late events`);
  }
} catch (error) {
  console.log(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
  failed = true;
} finally {
  await running?.close();
}
process.exitCode = failed ? 1 : 0;
