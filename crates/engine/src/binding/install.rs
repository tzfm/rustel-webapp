//! The install list. The host loops over the list at start and defines one name per
//! row, so the names and their order come from the engine registries and not
//! from a list kept in the host.
//!
//! Order: the early natives, the extension callables, the extension
//! combinators, the pattern-module combinators, the controls, the
//! controls-module combinators, the composer matrix, the late natives, the
//! reads. A later row replaces an earlier row of the same name. This is the
//! order of `install_semantic_bindings` and `pattern_bindings::install`
//! (`install.rs`, `install/pattern_bindings.rs`).
//! A pattern-module combinator comes before the controls, so a control such as
//! `density` shadows the alias of `fast`.

use crate::binding::extensions;
use crate::binding::extras::{self, Callable};
use crate::binding::natives::{self, Phase};
use crate::binding::reify::registry;
use crate::binding::standins;
use crate::binding::stepwise;
use rustel_core::compose::{Alignment, ComposeOp};
use rustel_core::controls::{ControlSpec, default_control_registry};
use rustel_core::register::DeclaredIn;
use rustel_core::{Pattern, silence};
use std::sync::LazyLock;

/// A row kind. The host switches on this number.
pub const COMBINATOR: u32 = 0;
pub const CONTROL: u32 = 1;
/// A composer operation. A getter on the pattern returns a callable with one
/// member for each alignment row.
pub const COMPOSER: u32 = 2;
pub const ALIGNMENT: u32 = 3;
/// A method which composes under a fixed alignment: `struct`, `mask`, `out`.
pub const SHORTCUT: u32 = 4;
/// A name which is a pattern value: a signal, `silence`.
pub const READ: u32 = 5;
pub const NATIVE: u32 = 6;
/// A global which calls the method of the same name on its last argument:
/// `add(1, pattern)`. The arity is the number of arguments.
pub const FALLBACK: u32 = 7;
/// A global which sets a setting and answers nothing.
pub const EFFECT: u32 = 8;
/// A name which answers a value and not a pattern. The method hands its
/// pattern over as the first argument.
pub const VALUE: u32 = 9;

/// Row flags.
pub const TAKES_FUNCTION: u32 = 1;
pub const METHOD: u32 = 2;
pub const GLOBAL: u32 = 4;
/// The free form is a curry with no tag, as the engine runtime installs
/// the compatibility registrations.
pub const PLAIN_CURRY: u32 = 8;
/// The free form waits for its pattern: with no pattern as first argument the
/// call answers the function itself, as in `all(pianoroll({ labels: 1 }))`.
pub const WAITS: u32 = 16;
/// The name does nothing. A score which registers it replaces no built-in.
pub const STAND_IN: u32 = 32;

static REGISTRY_LEN: LazyLock<usize> = LazyLock::new(|| registry().names().len());
static EXTRAS: LazyLock<Vec<extras::Extra>> = LazyLock::new(extras::registrations);

/// Every registered name, aliases included, with its registration. The
/// compatibility registrations of the engine runtime follow the registry.
pub static COMBINATORS: LazyLock<Vec<(String, Callable)>> = LazyLock::new(|| {
    let registry = registry();
    let names = registry.names();
    let mut all = Vec::with_capacity(names.len() + 32);
    for name in names {
        let mut registration = registry
            .get(name)
            .expect("a name from the registry")
            .clone();
        if name == "shrink" {
            registration.func = stepwise::shrink();
        }
        all.push((
            name.to_owned(),
            Callable::Registered(Box::new(registration)),
        ));
    }
    for extra in EXTRAS.iter() {
        all.extend(
            extra
                .names
                .iter()
                .map(|name| (name.clone(), extra.callable.clone())),
        );
    }
    all
});

/// How many entries of `COMBINATORS` come from the registry.
pub fn registry_len() -> usize {
    *REGISTRY_LEN
}

/// Every control name, aliases included, in the order of the registry.
pub static CONTROLS: LazyLock<Vec<(String, ControlSpec)>> = LazyLock::new(|| {
    let controls = default_control_registry();
    controls
        .names()
        .map(|name| {
            (
                name.to_owned(),
                controls
                    .get(name)
                    .expect("a name from the registry")
                    .clone(),
            )
        })
        .collect()
});

/// A method which composes under a fixed alignment.
pub struct Shortcut {
    pub name: &'static str,
    pub op: ComposeOp,
    pub alignment: Alignment,
}

/// The bare alignment names default their operation to `set`. The named
/// shortcuts come after, so `reset` and `restart` are the `keepif` forms.
/// Source: `pattern_bindings::install`.
pub static SHORTCUTS: LazyLock<Vec<Shortcut>> = LazyLock::new(|| {
    let bare = Alignment::ALL.iter().map(|alignment| Shortcut {
        name: alignment.name(),
        op: ComposeOp::Set,
        alignment: *alignment,
    });
    let named = [
        ("struct", ComposeOp::KeepIf, Alignment::Out),
        ("structAll", ComposeOp::Keep, Alignment::Out),
        ("mask", ComposeOp::KeepIf, Alignment::In),
        ("maskAll", ComposeOp::Keep, Alignment::In),
        ("reset", ComposeOp::KeepIf, Alignment::Reset),
        ("resetAll", ComposeOp::Keep, Alignment::Reset),
        ("restart", ComposeOp::KeepIf, Alignment::Restart),
        ("restartAll", ComposeOp::Keep, Alignment::Restart),
    ]
    .into_iter()
    .map(|(name, op, alignment)| Shortcut {
        name,
        op,
        alignment,
    });
    bare.chain(named).collect()
});

/// The pattern values: `nothing`, `silence` and the signals, in install order.
/// Source: `values::install` and `generators::patterns::install`.
pub static READS: LazyLock<Vec<(&'static str, Pattern)>> = LazyLock::new(|| {
    let mut reads = vec![
        ("nothing", rustel_core::combinators::nothing::<Pattern>()),
        ("silence", silence()),
        ("mondo _", silence()),
        ("mondo ~", silence()),
    ];
    reads.extend(rustel_core::signal::signals());
    reads.extend(rustel_core::signal::pointer_signals(Some(
        &crate::sliders::POINTER,
    )));
    // `span_signal` (`install/native_surface/controls.rs`).
    for name in ["cyclesPer", "per", "perCycle", "perx"] {
        reads.push((name, span_signal(name)));
    }
    reads.extend(standins::sensors());
    reads
});

/// The methods which also exist as globals when no global of the name is
/// there, with every composer operation. Source: the `install_method_fallback`
/// calls (`install/compat/patterns.rs`, `install/compat/strudel_surface.rs`).
const FALLBACKS: &[(&str, u32)] = &[
    ("mask", 2),
    ("struct", 2),
    ("superimpose", 2),
    ("bite", 3),
    ("dough", 1),
    ("withValue", 2),
    ("bind", 2),
    ("innerBind", 2),
    ("outerBind", 2),
    ("squeezeBind", 2),
    ("polyBind", 2),
    ("stepBind", 2),
    ("timeline", 2),
];

/// Names which copy a combinator, global and method. The engine runtime
/// copies the final values, so an alias is the same function.
/// Source: the alias loops of `pattern_bindings::install`.
const ALIASES: &[(&str, &str)] = &[
    ("s_taper", "shrink"),
    ("s_add", "take"),
    ("s_sub", "drop"),
    ("s_expand", "expand"),
    ("s_extend", "extend"),
    ("s_contract", "contract"),
    ("steps", "pace"),
    // The operators of Mondo. The space keeps them out of a score.
    ("mondo *", "fast"),
    ("mondo /", "slow"),
    ("mondo !", "replicate"),
    ("mondo @", "expand"),
    ("mondo %", "pace"),
    ("mondo ?", "degradeBy"),
    ("mondo &", "bjork"),
];

/// One row of the list.
pub struct Row {
    pub kind: u32,
    pub name: &'static str,
    pub arity: u32,
    pub flags: u32,
    pub index: u32,
}

fn combinators(rows: &mut Vec<Row>, wanted: impl Fn(DeclaredIn) -> bool) {
    let reg_len = registry_len();
    for (index, (name, callable)) in COMBINATORS[..reg_len].iter().enumerate() {
        // The compatibility registrations come later, from `extras`.
        let Callable::Registered(registration) = callable else {
            continue;
        };
        if !wanted(registration.declared_in) {
            continue;
        }
        // MIDI output is a method only. Source: `install_combinator`.
        let surface = if matches!(name.as_str(), "midi" | "serial") {
            METHOD
        } else {
            METHOD | GLOBAL
        };
        let function = if callable.takes_function() {
            TAKES_FUNCTION
        } else {
            0
        };
        rows.push(Row {
            kind: COMBINATOR,
            name: name.as_str(),
            arity: callable.arity() as u32,
            flags: surface | function,
            index: index as u32,
        });
    }
}

fn natives(rows: &mut Vec<Row>, phase: Phase) {
    for (index, native) in natives::TABLE
        .iter()
        .enumerate()
        .filter(|(_, native)| native.phase == phase)
    {
        rows.push(Row {
            kind: NATIVE,
            name: native.name,
            arity: native.length,
            flags: native.surface,
            index: index as u32,
        });
    }
}

/// The names of the extension callables. Their indexes follow the natives.
fn callables(rows: &mut Vec<Row>) {
    let first = natives::TABLE.len();
    for (index, (name, callable)) in extensions::CALLABLES.iter().enumerate() {
        let method = if callable.surface.method { METHOD } else { 0 };
        let global = if callable.surface.global { GLOBAL } else { 0 };
        rows.push(Row {
            kind: NATIVE,
            name,
            arity: callable.arity as u32,
            flags: method | global,
            index: (first + index) as u32,
        });
    }
    let first = natives::VALUES.len();
    for (index, (name, callable)) in extensions::VALUES.iter().enumerate() {
        rows.push(Row {
            kind: VALUE,
            name,
            arity: callable.arity as u32,
            flags: GLOBAL,
            index: (first + index) as u32,
        });
    }
}

/// The ordered rows.
pub fn rows() -> Vec<Row> {
    let mut rows = Vec::with_capacity(1500);
    natives(&mut rows, Phase::Early);
    callables(&mut rows);
    combinators(&mut rows, DeclaredIn::is_extension);
    combinators(&mut rows, |declared| declared == DeclaredIn::PatternModule);
    for (index, (name, spec)) in CONTROLS.iter().enumerate() {
        // `cps` is a combinator method too. The combinator keeps the method,
        // and the control is the global. Source: the control loop.
        let surface = if name == "cps" {
            GLOBAL
        } else {
            METHOD | GLOBAL
        };
        rows.push(Row {
            kind: CONTROL,
            name: name.as_str(),
            arity: spec.names.len() as u32,
            flags: surface,
            index: index as u32,
        });
    }
    combinators(&mut rows, |declared| declared == DeclaredIn::ControlsModule);
    for (alias, canonical) in ALIASES {
        let Some(index) = COMBINATORS.iter().position(|(name, _)| name == canonical) else {
            continue;
        };
        let callable = &COMBINATORS[index].1;
        rows.push(Row {
            kind: COMBINATOR,
            name: alias,
            arity: callable.arity() as u32,
            flags: METHOD
                | GLOBAL
                | if callable.takes_function() {
                    TAKES_FUNCTION
                } else {
                    0
                },
            index: index as u32,
        });
    }
    for (alignment_index, alignment) in Alignment::ALL.iter().enumerate() {
        rows.push(Row {
            kind: ALIGNMENT,
            name: alignment.name(),
            arity: 0,
            flags: 0,
            index: alignment_index as u32,
        });
    }
    for (index, op) in ComposeOp::ALL.iter().enumerate() {
        rows.push(Row {
            kind: COMPOSER,
            name: op.name(),
            arity: 1,
            flags: METHOD,
            index: index as u32,
        });
    }
    for (index, shortcut) in SHORTCUTS.iter().enumerate() {
        rows.push(Row {
            kind: SHORTCUT,
            name: shortcut.name,
            arity: 1,
            flags: METHOD,
            index: index as u32,
        });
    }
    natives(&mut rows, Phase::Late);
    let mut offset = registry_len();
    for extra in EXTRAS.iter() {
        let function = if extra.callable.takes_function() {
            TAKES_FUNCTION
        } else {
            0
        };
        for name in &extra.names {
            rows.push(Row {
                kind: COMBINATOR,
                name: name.as_str(),
                arity: extra.callable.arity() as u32,
                flags: METHOD | GLOBAL | PLAIN_CURRY | function,
                index: offset as u32,
            });
            offset += 1;
        }
    }
    for (index, effect) in natives::EFFECTS.iter().enumerate() {
        rows.push(Row {
            kind: EFFECT,
            name: effect.name,
            arity: effect.length,
            flags: GLOBAL,
            index: index as u32,
        });
    }
    for (index, value) in natives::VALUES.iter().enumerate() {
        rows.push(Row {
            kind: VALUE,
            name: value.name,
            arity: value.length,
            flags: value.surface,
            index: index as u32,
        });
    }
    let composers = ComposeOp::ALL.iter().map(|op| (op.name(), 2));
    for (name, arity) in FALLBACKS.iter().copied().chain(composers) {
        rows.push(Row {
            kind: FALLBACK,
            name,
            arity,
            flags: 0,
            index: 0,
        });
    }
    for (index, (name, _)) in READS.iter().enumerate() {
        rows.push(Row {
            kind: READ,
            name,
            arity: 0,
            flags: GLOBAL,
            index: index as u32,
        });
    }
    rows
}

fn span_signal(kind: &str) -> Pattern {
    use rustel_core::Value;
    match kind {
        "cyclesPer" => {
            rustel_core::state_signal(|state| Value::F64(state.span.duration().to_f64()))
        }
        "perx" => rustel_core::state_signal(|state| {
            Value::F64((1.0 / state.span.duration().to_f64()).log2() + 1.0)
        }),
        _ => rustel_core::state_signal(|state| Value::F64(1.0 / state.span.duration().to_f64())),
    }
}
