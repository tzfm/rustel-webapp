# Changelog

## Unreleased

- Write setup code that runs before your scores, as in the terminal Studio: Options > Global Prebake is for every set, and Options > Local Prebake is for one set. A score can use its helpers, methods, samples and banks. WAV exports run it too, and the file of a set holds the local one. Edit > Copy with Prebakes copies a score together with the helpers that it uses.
- An update can wait for the next beat, the next cycle, or a line of two, four or eight cycles: Settings > Editor > Launch. The header counts the cycles to it. Before, each update played at once.
- A score starts once the sounds of its first two cycles are here, and an update waits for its new sounds while the last score plays on. Settings > Editor > Load mode turns this off. The header tells which sounds load or fail, and a click on it opens the log. Before, a sound that came late was silent.
- MIDI output has an offset from -500 to 500 ms, one for all ports and one for each port, in the Devices panel, which Ctrl+P now opens. An outside MIDI clock now sets only the tempo. Before, its Start and Stop also started and stopped the score.
- `.midi()` now sends all that native rustel sends: also program changes, pitch bend, aftertouch, NRPN, clock messages and the controllers of `midimaps()`. It also reads its options, as `midichannel`. Before, only notes and `ccn` with `ccv` went out.
- In Knobs, `a` or the + button lists every option of a call, as `sync` of `lfo()`, and adds one to the score. With auto-evaluate off, a number that plays only after an update now shows "not live", as in native rustel. Before, a move of it updated the whole score.
- Format Score now lays out a score as native rustel does. Settings > Editor sets the indent, the line width, the method chains and the lane spacing, and can format the score at each update. Before, each call went on a line of its own.
- `whenKey()` and `keyDown()` follow the keys that you hold, and the browser leaves a chord of the score to it. Before, they never saw a key.
- Docs lists the entries of a tag, as `tag:vis`. Settings > Reference hides kinds of entries from Docs and the suggestions, such as the FM routing matrix.
- Ctrl+B opens the Set panel, as in the terminal Studio. It lists every score and recorded session, with a filter for names and `@` fields. A closed tab now keeps its score in the set, and only Delete removes it, after a question. Before, closing a tab deleted the score.
- Play a score with the keys of a MIDI device through `midikeys()`, and read the buttons and sticks of a gamepad with `gamepad()`. The Devices panel lists the gamepads. Before, both calls stopped the score.
- Use the whole app without a mouse: arrows and Escape navigate every panel, menu, tab bar and dialog, Alt+/ opens menus, Shift+F10 cycles panels, and F1 lists all keys. Space previews and Enter inserts in Browser and Examples (double-click no longer inserts), Docs now lists every function, and the score focuses on open.
- Vim mode now matches the terminal Studio engine (text objects, counts, Rust-style regex search, visual selections, pane keys under Ctrl+W and Space w, grouped insert undo, `:w` save / `:wq` save and close, and custom vimrc mappings in Settings > Editor), with `j k h l` navigation in panels and menus.
- The web app now plays with no network. The engine and each played sample stay in the browser, up to a limit in Settings > Samples or `:offline`. An update downloads in the background and a reload applies it, so the page no longer reloads during a set. `:offline reset` clears the offline data.
- Text sizes are now the same for the same kind of text in every panel. Autocomplete is larger, and the score editor uses 13 px instead of 12.2 px.
- `.superdirt()` with no ports now uses the default ports, as the docs show. Before, it stopped the score.
- `H()` with a JavaScript callback now stops with a message, as in native rustel. Before, the web app took it with no warning.
- `getCps()`, `clearHydra()`, `preload()` and a standalone `theme()` now run. Before, the score stopped with `is not defined`.
- Add `base(n, b, d)`, the digits of a number in any base. Before, the score stopped with `base is not defined`.
- A voice with a bad control, as `fmwave4("bogus")`, now logs why it plays no sound and counts as a warning. Before, the lane went silent with no message.
- The editor checks chords with a dash or a caret, as `C-add9` and `C^7`, against every voicing dictionary. Before, it flagged `C-add9` and missed the unknown `F-mM7`.
- `samples()` with a folder path, as `./drums`, now stops with a message. Before, the web app ignored it with no warning.
- Vim `gcc` comments or uncomments the line, and `gc` with a motion does the same for the lines it covers. Before, `gcc` left a `c` pending, so the next `c` cleared the line.
- With Vim keys, one Escape closes the completion list and returns to Normal. Before, it took two.
- Csound, VST, KabelSalat, talkit and `websocket()` calls now stop with a message that says they run only in native rustel. Before, the message was `is not defined`.
- A replay keeps its last state playing at its end, until you stop or close it. Before, the sound stopped at the end.
- Browse the same sounds and banks as Studio. The editor suggests compatible banks and flags missing samples.
- Autocomplete suggests spelling corrections. Tap play or press Ctrl+Shift+Space to preview a sound, chord or scale before you insert it.
- Keep panel sizes after a reload. Use View > Reset Layout to return to one editor without closing scores.
- Raise the local-sample PCM limit to 64 MiB, keeping downloads at 16 MiB: an 87 s stereo 44.1 kHz local take is 29.2 MiB (30.6 MB) decoded and now loads and plays. The resident cap stays 64 MiB, and an oversize file reports its decoded size.
- Add `timeStretch` to play samples longer or shorter at the same pitch in live scores and WAV exports. Use `begin` and `end` to stretch a region.
- Upgrade the engine crates to rustel v0.1.10 with heap-free POD `WireEvent` transfer and 2 MiB Worker stack.
- Replace CodeMirror 6 with a zero-dependency shadow-DOM code editor with full Vim mode, active mini-notation highlights, bracket matching, and autocomplete (87% smaller editor bundle, zero runtime npm packages).
- Add on-demand HTTPS and drag-and-drop local audio samples with a 16 MiB LRU memory cap, partitioned FFT convolution reverb, and lazy-loaded Tune.js microtonal scales.
- Add live sliders over a lock-free SharedArrayBuffer ring, seven Canvas 2D visualizers, 16-orbit mixer with VU meters, Web MIDI I/O, six themes, URL hash sharing, curated examples, lazy reference index, and sandboxed offline WAV export.
- Add Chrome V8 stack-trace error mapping and headless Chrome support to the browser test harness alongside Firefox.
