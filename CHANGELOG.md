# Changelog

## Unreleased

- Add samples from files or a folder, keep them in the Sounds list, and show a share link you can copy.
- Allow rustel.cc and docs.rustel.cc to embed the player.
- Copy a short link from the share control.
- Upgrade the engine crates to rustel v0.1.10 with heap-free POD `WireEvent` transfer and 2 MiB Worker stack.
- Replace CodeMirror 6 with a zero-dependency shadow-DOM code editor with full Vim mode, active mini-notation highlights, bracket matching, and autocomplete (87% smaller editor bundle, zero runtime npm packages).
- Add on-demand HTTPS and drag-and-drop local audio samples with a 16 MiB LRU memory cap, partitioned FFT convolution reverb, and lazy-loaded Tune.js microtonal scales.
- Add live sliders over a lock-free SharedArrayBuffer ring, seven Canvas 2D visualizers, 16-orbit mixer with VU meters, Web MIDI I/O, six themes, URL hash sharing with short `app.rustel.cc/<id>` links, curated examples, lazy reference index, and sandboxed offline WAV export.
- Add Chrome V8 stack-trace error mapping and headless Chrome support to the browser test harness alongside Firefox.
