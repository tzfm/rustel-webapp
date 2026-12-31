# Design

How the page is built, for a reader who wants to change the code. The
[README](../README.md) has the short version.

## Parts

```text
app page (site A, 127.0.0.1)      engine frame (site B, localhost)
+-----------------------+         +-----------------------------------------+
| zero-dep editor + Vim | message | frame page: AudioContext, SampleManager,|
| visuals, sliders,     | ------> | lazy scales, relays messages            |
| mixer, MIDI, panels   | <------ |      |                                  |
+-----------------------+telemetry|      | start, stop word, live controls  |
                         & traces |      v                                  |
                                  | Worker (own policy, lockdown):          |
                                  |   transpiler.wasm: score text -> body   |
                                  |   score host: evaluates the body        |
                                  |   engine.wasm: a turn every 10 ms       |
                                  | standby Worker: pre-transpiled last good|
                                  |      |  WireEvent records, control,     |
                                  |      |  position, turn count            |
                                  |      v                                  |
                                  | SharedArrayBuffer: event ring, control  |
                                  | block, position, stop word, telemetry,  |
                                  | mixer gains, orbit peaks, live control  |
                                  | ring, stereo audio visual tap           |
                                  |      |  one quantum of 128 frames       |
                                  |      v                                  |
                                  | AudioWorklet: dsp.wasm                  |
                                  +-----------------------------------------+
```

The app page and the frame share messages only. The SharedArrayBuffer stays
inside the frame. The frame compiles the three modules while the page loads and
hands `engine.wasm` and `transpiler.wasm` to the Workers. The engine module also
holds the score binding behind one import, `host_call`. The frame loads a
fourth module, `stretch.wasm`, on the first sample stretch. Live playback
runs it in a separate Worker. WAV export runs it in the export Worker.
Two more modules hold tools of native rustel: `midi.wasm` the MIDI file importer,
and `format.wasm` the score formatter and the copy of a score with its prebakes.
The frame loads each on its first use. Both read their input with `input`, `run`
and `reply`. The copy has `copy` in place of `run`.

The frame loads `sc.wasm` and `sc-worker.js` on the first SuperCollider
render. The service worker caches them on use. A separate worker compiles
the source and renders interleaved stereo at 48 kHz. It has a 64 MiB
WebAssembly memory limit and a ten second timeout. The score worker receives
names and IDs. The frame keeps up to two banks of eight sounds. Playback and
export read the same sounds through the sample manager. No compiler runs in
the audio worklet.

The wire contract in `crates/wire` defines `WireEvent`: an `AudioEvent<()>` and
up to 128 partials of its wave. It is strictly `Copy` and verified at compile time
to carry no owned heap pointers across separate wasm memories. A longer list of
partials takes more records, and the last one starts the voice.

The scheduler gives an event up to two seconds before its sound. The functions
a score puts on its events (`onSchedule`, `onTrigger`, `onTriggerTime`) wait in
`crates/engine/src/binding/hooks.rs` and run in the Worker close to the sound.
What they print goes to the log of the page.

The Worker runs startup in this order:

1. Module imports capture every global the glue uses later before lockdown:
   `postMessage`, `setInterval`, `clearInterval`, `Atomics`, `WebAssembly`,
   `TextEncoder`, `TextDecoder`, and `FinalizationRegistry`.
2. Policy proof: one dynamic `import()` of a `data:` module must fail.
3. Lockdown: delete every global name outside the allowlist and freeze what
   stays. Any proof or lockdown failure makes the Worker refuse every score.
4. Module instantiation: the active Worker instantiates both modules. The
   standby Worker evaluates pre-transpiled score bodies and instantiates
   `transpiler.wasm` lazily on promotion to save memory and CPU.

For each score text the Worker transpiles the text, evaluates the body inside
the lockdown, applies tempo, sends widgets and slider bindings back to the
frame, and installs the pattern with the current audio frame. Both Firefox
error properties and Chrome V8 stack frames map runtime exceptions back to
exact score line and column positions.

Before the tempo and the sound change, the engine checks the first cycle of the
new score. A throw, or a control which no voice takes, refuses the score, and
the last good score keeps playing.

A score can wait before it plays. A start waits for the sounds of its first two
cycles, and an update waits for its sounds and for its launch line
(`web/src/app/launch.ts`). The Worker then evaluates the text two times. The
first run checks the score and lists its sounds. After it, the settings and the
sliders of the score that plays come back. The second run, 0.3 s before the
line, installs the score. The functions and the sample packs of the old score
stay until the new one takes over.

In play, an event for an output which the browser does not reach makes no
sound (`crates/engine/src/outlet.rs`). The log gives each reason one time:
`[voice refused]` for an event with no voice, and `[voice notice]` for a voice
which plays with a part missing.

A `stop` message cuts the sound. With `tail` it sets the stop word to 2. The
renderer then starts no more notes, and the voices and the effects ring out.
The renderer sets the word to 1, which is the stop, when nothing has sounded
for 0.25 s, or for 1.25 s when the score has echoes. The telemetry has
`stopping` until then. A second `stop` without `tail` cuts what still sounds.

## Recovery

The frame starts two Workers with the same policy proof, lockdown, and modules.
The active Worker plays and counts its turns in the bridge. After each turn it
publishes position metadata: generation, covered frame, second-to-cycle anchor,
tempo, and playing state. The frame inspects the turn count every 20 ms. No new
turn for 1 s while playing or evaluating triggers promotion. A `fatal` trap or
Worker `error` triggers promotion at once.

The frame terminates the dead Worker, hands over the producer lock word in the
bridge, and promotes the standby. If a candidate score was evaluating, the
standby continues the last good score from the first uncovered frame. If no
score was evaluating, the playing score failed during a turn and the standby
promotes to silence. The stop word overrides everything immediately.

## Samples, reverb, and lazy scales

Sample fetching never runs inside the locked-down score Worker. The frame owns
`SampleManager` (`web/src/engine/samples.ts`), which validates HTTPS URLs
(rejecting HTTP, localhost, IP literals, and credentials), fetches sample packs
on demand, decodes via `AudioContext.decodeAudioData`, extracts interleaved
PCM, releases the `AudioBuffer` immediately, streams PCM to the AudioWorklet in
64 KiB chunks, and enforces a 512 MiB resident memory ceiling with a 64 MiB
limit for each sound. Drag-and-drop local audio files install through the same
path. The log names a sound which no source holds, and a source of the score
which brings no sounds, with the reason. A sound or a list that did not load
gets another try after 5 s, and then after a longer rest, up to 1 min. When an
update of the score gives a sound another file, the old file plays until the
new one has come.

Convolution reverb (`room`) uses `rustfft::algorithm::Radix4` directly on wasm
to avoid bundling unused mixed-radix planners. When `dsp_render` sees an orbit
with a new reverb configuration it records the parameters of that orbit and
stays strictly allocation-free inside `audio_scope`. The worklet invokes
`dsp_service_reverb` outside `audio_scope` immediately after rendering. Each
call builds one partitioned impulse response, so the rooms of several orbits
are ready before the first notes. A cache holds up to 4 responses and 8 MiB.
The reverb of an orbit which the current score does not use goes when its tail
has ended, or at once when a new response needs its place in the budget. A stop
frees the reverbs of all orbits.

The 3,304 Tune.js microtonal scales live in `dist/engine/scales.json.gz`
rather than inside `engine.wasm`. When a score calls `tune` or `xen`, the frame
fetches and decompresses `scales.json.gz` via `DecompressionStream("gzip")` and
installs the table into both Workers.

## Offline files and updates

The app page and the engine frame are two origins, so each has a service worker.
The build writes both from `web/sw.js`. A service worker stores each file of
its origin when it installs, so the app opens, plays and exports with no
network. An embedded player stores no files.

The build adds its id to each file URL (`?v=`), and each build has its own
cache. An open page thus gets the files of its own build after a deploy. The
page looks for a new build when it loads, when it becomes visible and when the
network returns. The new build downloads in the background, and a reload applies
it. The page shows no prompt and never reloads by itself.

The frame stores each remote audio file which a score loads, up to the limit in
Settings > Samples (`web/src/engine/audio-cache.ts`). The limit is 1 GiB by
default, and the oldest files make room for new ones. In Vim, `:offline off`,
`:offline 256m`, `:offline 1g` and `:offline max` set the limit. `:offline reset`
deletes the offline files of both origins and reloads. Scores, settings and
local audio banks stay. A reset stops with a message when there is no network.

## Editor and Vim mode

The editor (`web/src/app/editor.ts`) is built from scratch with zero runtime
npm dependencies. It mounts inside an open shadow root with one constructed
`CSSStyleSheet` (`adoptedStyleSheets`) so `style-src 'self'` sees zero
violations and zero `<style>` elements exist in the document or shadow DOM.

An incremental tokenizer (`web/src/app/tokens.ts`) highlights JavaScript and
mini-notation strings with the terminal Studio token classes and keeps code
brackets separate from mini-notation brackets during matching. Active
mini-notation event highlights and the Vim block cursor render on a HiDPI
Canvas 2D overlay with zero DOM mutations per animation frame.

Vim loads on demand. `web/src/app/vim.ts` is the modal state machine, and it
follows the engine of the terminal Studio key by key. `vim-text.ts` holds the
rules for words, lines and text objects, `vim-regex.ts` turns a search pattern of
the terminal into one of the browser, and `vim-maps.ts` reads the mappings of a
vimrc. These files know no DOM. `vim-host.ts` joins them to the editor, its
pointer and the clipboard. The web keeps a few keys that the terminal has not:
`W`, `B`, `E`, `f`, `F`, `t`, `T`, `;`, `,`, `{`, `}`, `%`, `~`, `*`, `s`, `S`, `>`, `<`, `iw` and `aw`.

`web/tests/unit/vim-terminal.jsonl` holds what the terminal engine gave for 500
random key sequences. The unit tests run the same keys through the web engine and
compare the text, the caret, the message and the register.

## Keys outside the editor

No part of the app needs a pointer. `web/src/app/panel-keys.ts` gives the arrows,
the page keys and Escape to each panel, menu and dialog that has no key of its own
for them. An arrow goes to the next control in the row, or to the nearest one in
the next row. With Vim on, `j k h l` go out again as arrows, so a part reads arrows
only. A list, a fader or a canvas is one stop for Tab and moves inside with the
arrows. When a panel draws again, the focus goes to the control that took the
place of the focused one.

What a drag does has a key too: Alt+arrow on a pane tab moves it to the pane on
that side, Shift+arrow reorders it, and a button in the head of a dock opens the
panel as a pane. A browser keeps some chords for itself, such as Ctrl+W, so the
app asks before the tab closes on Ctrl+W while Vim is on.

## Font sizes

Each area uses one scale, in whole pixels. The root size is 13 px, so a `rem`
size is not the browser default.

| Size | Use |
| --- | --- |
| 10 px | Marks: tags, group titles, mixer levels |
| 11 px | Second text: hints, keys, details, small buttons, code in cards |
| 12 px | Main text: rows, labels, controls, inputs, autocomplete |
| 13 px | Score editor and sheet titles |
| 14 px | Labels and title of the settings sheet on a desktop |
| 16 px | Score editor, text inputs, and hidden native pickers on a touch screen, so iOS does not zoom |

## Headers

Both sites send the headers in `headers.json`. `/worker.js` and
`/export-worker.js` on the engine site send the `engineWorker` headers, where
`default-src 'none'` blocks all network access and `'unsafe-eval'` exists for
score evaluation only. The `engine` frame allows `connect-src 'self' https:` for
validated sample fetches. The `app` page allows `connect-src 'self'` for lazy
`examples.json` and `reference.json` fetches and keeps `style-src 'self'` strict.

## Gate

```sh
scripts/gate
```

The gate runs `rustfmt`, host and wasm32 `clippy`, workspace tests, all six
wasm builds, wasm import and local path checks, wasm
smoke, transpiler equivalence over 1,500 scores, `npm ci`, Biome, TypeScript,
unit tests, score conformance, production build, brotli-11 size budget,
dist path leak checks, and headless Firefox browser tests (scores, editor, Vim,
sliders, reverb, hostile probe, closed Worker policy, and standby recovery).
Pass `--browser chrome` to `scripts/browser-test.ts` to run the same browser
suite in headless Chrome.

## Limits

- The score Worker never frees individual JS callback entries mid-session.
  A promoted standby starts with empty callback tables.
- A promoted standby holds the last good score only. Names registered by an
  earlier score that are not in the current score are not preserved.
- The renderer plays 128 voices at once, or the number that a score gives to
  `setMaxPolyphony`, up to 256. It has 512 slots for them, for the voices that
  fade out and for the notes to come.
- Sample memory in the renderer is capped at 512 MiB via LRU eviction, with a
  64 MiB limit for each sound. A device with less than 8 GiB of memory gets
  64 MiB for each GiB.
- The reverbs in the renderer take at most 128 MiB. A room that does not fit
  stays dry. A room gives its memory back when the score leaves it and its tail
  is over.
- Offline WAV export runs in a short-lived sandboxed Worker. It asks the score in
  the time steps of the terminal, and `dsp_render_file` is the terminal's renderer
  of a file. So both write the same file. The file starts at the first cycle and
  holds up to 120 s. A longer one is refused. The log names each sound and note
  which the file does not hold.
- The tokenizer treats `${...}` inside backtick strings as mini-notation and
  regular expression literals as division.
