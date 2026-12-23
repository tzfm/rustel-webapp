//! The binding: the Rust pattern engine behind one import, for a JavaScript
//! host.
//!
//! The host evaluates a score. The score builds patterns through names the
//! host defines from the install list. Each name encodes its arguments on a
//! tape and calls one export. The pattern graph lives here, behind u32
//! handles. A score function (a callback) runs in the host, behind the one
//! import `host_call`.
//!
//! | File | What |
//! |---|---|
//! | `tape.rs` | The value tape and the atom table. |
//! | `table.rs` | The pattern table and its handles. |
//! | `state.rs` | The state cells of the module. |
//! | `registered.rs` | The names a score registers. |
//! | `reify.rs` | Arguments into patterns, by the rules of the engine runtime. |
//! | `rules.rs` | The calling rules of combinators, controls and composers. |
//! | `install.rs` | The install list built from the engine registries. |
//! | `natives.rs` | The hand-written names. |
//! | `values.rs` | The names which answer a value: notes, frequencies, the time. |
//! | `haps.rs` | The bind family, `appLeft` and its siblings, `onsetsOnly`. |
//! | `generators.rs`, `json.rs` | The binary patterns, `morph`, `into`, `timeline`, dictionaries. |
//! | `pick.rs` | The pick family and the choose family. |
//! | `stepwise.rs` | `stepcat`, `tour`, `zip`, `polymeter`, `stepalt`. |
//! | `extras.rs` | The compatibility registrations. |
//! | `extensions.rs` | The names the extension crate declares. |
//! | `languages.rs` | The words of Mondo, the operators and lanes of Tidal. |
//! | `inputs.rs` | What a player does by hand: `midin`, `midikeys`, `gamepad`. |
//! | `modulators.rs` | `lfo`, `env`, `bmod`, `modulate`. |
//! | `native_only.rs` | The names which refuse: they run only in native rustel. |
//! | `standins.rs` | The names of other hosts, which do nothing. |
//! | `host.rs` | The callback host and the import. |
//! | `hooks.rs` | The functions a score puts on its events. |
//! | `exports.rs` | The `extern "C"` exports. |

pub mod exports;
pub mod extensions;
pub mod extras;
pub mod generators;
pub mod haps;
pub mod hooks;
pub mod host;
pub mod inputs;
pub mod install;
pub mod json;
pub mod languages;
pub mod modulators;
pub mod native_only;
pub mod natives;
pub mod pick;
pub mod registered;
pub mod reify;
pub mod rules;
pub mod standins;
pub mod state;
pub mod stepwise;
pub mod table;
pub mod tape;
pub mod values;
