# rustel-webapp

rustel in your browser. Type a score, press Ctrl+Enter, hear the pattern.

A score is JavaScript of the pattern language. Edit the score while the sound
runs and press Ctrl+Enter again. The new pattern takes over 8 ms later and
keeps the beat.

```js
setcps(0.5)
note("c3 e3 g3 c4").s("sawtooth")
```

The engine is [rustel](https://github.com/tzfm/rustel), compiled to
WebAssembly. No server makes the sound. Your browser runs the pattern engine in
a Worker and the synth in an AudioWorklet. The built page ships zero runtime
npm packages.

## Try the page

You need Node 24, Rust 1.100.0 with the `wasm32-unknown-unknown` target, and
Firefox or Chrome.

```sh
npm ci --ignore-scripts
node scripts/dev.ts
```

Open `http://127.0.0.1:8080/` in Firefox or Chrome.

## Keys

| Key | Action |
| --- | --- |
| Ctrl+Enter, Cmd+Enter, or Alt+Enter | Play the score, or replace the sound while the score plays |
| Ctrl+., Cmd+., or Alt+. | Stop |
| Ctrl+Space | Open autocomplete |
| Ctrl+/ or Cmd+/ | Toggle line comment |
| Tab, Shift+Tab | Indent and dedent by two spaces |
| Escape, then Tab | Leave the editor |
| Alt+/ | Open the menus |
| Alt+R, Alt+K, Alt+O, F4, F9 | Open the browser, the knobs, the outline, the mixer or the log, go to it, or close it |
| Ctrl+B | Show or hide the Set panel, with every score and recorded session |
| Alt+W | Close the tab. Its score stays in the Set panel |
| F10, Shift+F10 | Go to the next pane, the next panel |
| Escape in a panel | Go back to the score |
| F1 | List all keys |

No part of the app needs a mouse. In each panel, menu and dialog the arrows move
and change values. With Vim mode on, `j k h l` do the same.

Toggle Vim mode from the toolbar. Vim has the keys of the terminal Studio, and
Settings > Editor takes the lines of a vimrc. In command mode, type `:w` to save,
`:wq` to save and close the scene, `:stop`, `:bpm 120`, `:cps 0.5`,
`:theme nord`, `:viz spectrum`, `:share`, `:export 8`, or `:offline 256m`. Most
browsers keep Ctrl+W, so the pane keys are under `Space w` too.

Export (Ctrl+Shift+X) renders the open score through the mixer to a WAV file. Its
length is in seconds, or in cycles at the tempo of that score, up to 120 seconds.
The limiter starts with the mixer setting, and a change to it is for that export
only. In Vim, `:export 8` renders 8 seconds and `:export 8b` renders 8 cycles.
MP3, MIDI, stems, and a length that runs until silence are in native rustel only.

## Features

- The pattern engine of rustel with `register`, callbacks, modulators,
  supersaw, 8-operator FM, wavetables, ZzFX, and bytebeat.
- Zero-dependency shadow-DOM code editor with syntax highlighting, active
  mini-notation highlights, bracket matching, autocomplete, undo and redo, and
  Vim modal editing.
- On-demand HTTPS sample packs (`samples(...)`, default drum banks) and local
  drag-and-drop audio files with a 512 MiB resident memory cap and a 64 MiB limit for each sound.
- Partitioned FFT convolution reverb (`room`, `roomsize`, `roomfade`, `roomlp`,
  `roomdim`) generated on demand outside the audio callback hot path.
- Lazy-loaded Tune.js microtonal scale table (3,304 scales in `scales.json.gz`,
  fetched only when a score calls `tune(...)`).
- Interactive live sliders (`slider(...)`) with 5 ms click-free DSP ramping over
  a lock-free SharedArrayBuffer ring.
- Nine Canvas 2D visualizers (`pianoroll`, `punchcard`, `scope`, `spectrum`,
  `vectorscope`, `spiral`, `pitchwheel`, `wordfall`, `events`) in docked or
  translucent backdrop mode.
- Hydra pictures from the score, with the camera as an input (`initCam()`).
- 16-orbit mixer with live VU meters, mute, solo, and master gain.
- Web MIDI output (`.midi()`), and input from the controls (`midin()`) and the
  keys (`midikeys()`) of a MIDI device.
- Buttons and sticks of up to four gamepads (`gamepad()`), and the keys that you
  hold (`whenKey()`, `keyDown()`).
- Compressed URL sharing (`#z=...`), local auto-save, 17 themes, curated
  examples, searchable lazy-loaded reference, and sandboxed offline WAV export.
- Works offline: the app, the engine and each played sample stay in the browser. A
  reload applies an update.
- The conformance suite compares 1,500 test scores with native rustel.
- Cross-origin sandbox with Worker CSP `default-src 'none'`, global lockdown,
  and standby Worker recovery on hang, trap, or death.

## SuperCollider

Open a `.scd` file or choose Scene > Language > SuperCollider. Try this in
an empty scene.

```supercollider
{ SinOsc.ar(220) * 0.05 }.play;
```

In a Strudel scene, use a tagged template to keep the backslashes in a
SuperCollider symbol.

```js
scd`SynthDef(\bell, { |freq=440| Out.ar(0, SinOsc.ar(freq) * 0.05) }).add;`
note('a4').scsynth('bell')
```

The browser downloads the rustel SuperCollider compiler on first use. It
renders eight seconds of a playing function and repeats it. For a named
synth it renders three seconds at C4 and shifts the pitch for each note.
The gate closes after two seconds. Use native rustel for patterns such as
`Pbind`, longer evolving sounds and live changes to synth parameters.

## Native rustel only

These calls stop the score with a message that names the reason. Run the score
with native rustel to use them.

| Call | Reason |
| --- | --- |
| `csound()`, `csoundm()`, `loadCSound()`, `loadOrc()` | The web app has no Csound. |
| `vst()`, `vsti()` | The web app hosts no VST3 plugin. |
| `K()`, `worklet()` | The web app has no KabelSalat graph engine. |
| `talkit()`, `speak()` | The web app has no talkit voice. |
| `loadSoundfont()` | The web app reads no `.sf2` file. |
| `import()` | The web app loads no script. |
| `websocket()`, `.mqtt()`, `.robot()` | The score Worker opens no socket. Its policy is `default-src 'none'`. |

Other calls do not stop the score. An event with `.superdirt()` is silent, and
so is the live input `s("in")`. An event with `.osc()` or `.serial()` plays in
the app and sends nothing. A `video()` clip does not show. The log gives the
reason one time. In Hydra, `initImage()` and `initVideo()` stay empty, and the
editor marks them.

## How the page is built

```text
app page                   engine frame, on a second site
+----------------+         +---------------------------------------+
| zero-dep editor|  score  | Worker: transpile, evaluate, schedule |
| Vim, visuals,  | ------> |      | events, up to 2 s ahead        |
| mixer, MIDI    | <------ |      v                                |
+----------------+ traces  | AudioWorklet: render 128 frames       |
                   & stats | SampleManager + lazy scales.json.gz   |
                           +---------------------------------------+
```

The frame loads the pattern engine, score transpiler and audio renderer at
startup. It loads `stretch.wasm` when a live score or WAV export first uses
`timeStretch`, `midi.wasm` when you first import a MIDI file, and `format.wasm`
when you first format a score, or copy one with its prebakes. Scale data, the
reference and examples also load on demand.
Run `node scripts/size.ts` after a build for the Brotli sizes of each group.

[docs/design.md](docs/design.md) has the details: the parts, the recovery, the
headers a host must send, and the limits.

## Check a change

```sh
scripts/gate
```

The gate runs every check: the Rust tests, the type check, the 1,500 scores,
the size budget, path leak checks, and silent browser tests in headless Firefox.
Run `node scripts/browser-test.ts --browser chrome` to verify headless Chrome.
Read [CONTRIBUTING.md](CONTRIBUTING.md) before you change code.

## Licence

AGPL-3.0-or-later. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
