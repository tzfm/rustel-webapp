//! The names which the extension crate declares: `trancearp`, `irando`, `pk`.
//! The crate owns the names and their bodies. This file makes the arguments
//! patterns and keeps the state the names share.
//!
//! Source: `install/extensions.rs`.

use crate::binding::natives::{Call, piped_controls};
use crate::binding::reify::{reify_bridged, value_of};
use crate::binding::state::CYCLE;
use crate::binding::tape::Arg;
use rustel_core::{Pattern, Value, silence};
use rustel_ext::{PatternCallable, PatternCallableBehavior, ValueCallable};
use std::cell::RefCell;
use std::sync::LazyLock;

/// Every name with its declaration, in install order.
pub static CALLABLES: LazyLock<Vec<(&'static str, &'static PatternCallable)>> =
    LazyLock::new(|| {
        rustel_ext::pattern_callables()
            .flat_map(|callable| callable.names.iter().map(move |name| (*name, callable)))
            .collect()
    });

/// The names which answer a value.
pub static VALUES: LazyLock<Vec<(&'static str, &'static ValueCallable)>> = LazyLock::new(|| {
    rustel_ext::value_callables()
        .flat_map(|callable| callable.names.iter().map(move |name| (*name, callable)))
        .collect()
});

thread_local! {
    /// What a name such as `setScale` keeps for the names which read it. The
    /// state outlives a score.
    static STATES: RefCell<Vec<(&'static str, Pattern)>> = RefCell::new(
        rustel_ext::pattern_states()
            .map(|state| (state.key, (state.initial)()))
            .collect(),
    );
}

pub fn call(index: usize, call: &Call) -> Result<Pattern, String> {
    let (_, callable) = CALLABLES.get(index).ok_or("unknown native")?;
    // A free call with a pattern at its end acts as the method.
    let (this, args) = match call.this {
        None if callable.surface.method => piped_controls(call.args),
        this => (this, call.args),
    };
    let args = args
        .iter()
        .map(reify_bridged)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(match callable.behavior {
        PatternCallableBehavior::Stateless(run) => run(&args, this),
        PatternCallableBehavior::Fallible(run) => run(&args, this)?,
        PatternCallableBehavior::ReadState { key, call: run } => {
            let state = STATES.with_borrow(|states| {
                states
                    .iter()
                    .find_map(|(name, state)| (*name == key).then(|| state.clone()))
            });
            run(&state.unwrap_or_else(silence), &args, this)
        }
        PatternCallableBehavior::WriteState { key } => {
            let next = args.into_iter().next().unwrap_or_else(silence);
            STATES.with_borrow_mut(|states| {
                if let Some((_, state)) = states.iter_mut().find(|(name, _)| *name == key) {
                    *state = next;
                }
            });
            silence()
        }
        PatternCallableBehavior::ReadCycle(run) => run(CYCLE.get(), &args, this),
    })
}

pub fn call_value(index: usize, args: &[Arg]) -> Result<Value, String> {
    let (_, callable) = VALUES.get(index).ok_or("unknown value function")?;
    let args: Vec<Value> = args.iter().map(value_of).collect();
    Ok((callable.call)(&args)?)
}
