//! The names which join patterns through a function of the score, or pick from
//! the haps of a pattern: the bind family, `appLeft` and its siblings,
//! `onsetsOnly`. The names which call a function on a hap or a span are in the
//! host, which holds those objects: `web/src/engine/score/query.ts`.
//!
//! Source: `install/native_surface/patterns.rs`, `install/pattern_bindings.rs`
//! and the pattern helpers of `install/compat/patterns.rs`.

use crate::binding::install::METHOD;
use crate::binding::natives::{Call, Native, Phase};
use crate::binding::reify::reify_bridged;
use crate::binding::tape::Arg;
use rustel_core::{CallbackId, Pattern, Value, query_error_pattern};

/// A name whose argument is a function. Any other value builds, and fails
/// when queried.
fn bound(call: &Call, join: fn(&Pattern, CallbackId) -> Pattern) -> Result<Pattern, String> {
    let receiver = call.receiver()?;
    Ok(match call.arg(0) {
        Arg::Func(function) => join(receiver, function.id as usize),
        _ => query_error_pattern("func is not a function"),
    })
}

/// `appLeft`, `appRight` and `appBoth`: the receiver is a pattern of
/// functions, the argument a pattern of values.
fn apply(
    call: &Call,
    name: &str,
    run: fn(&Pattern, &Pattern) -> Pattern,
) -> Result<Pattern, String> {
    if call.args.is_empty() {
        return Err(format!(".{name}() expects 1 inputs but got 0."));
    }
    Ok(run(call.receiver()?, &reify_bridged(call.arg(0))?))
}

/// `removeUndefineds()`: the haps with a value.
fn remove_undefineds(call: &Call) -> Result<Pattern, String> {
    Ok(call.receiver()?.map_haps_native(|hap| {
        (!matches!(
            rustel_core::materialize_js_value(&hap.value),
            Value::Undefined
        ))
        .then(|| hap.clone())
    }))
}

fn as_number(call: &Call) -> Result<Pattern, String> {
    Ok(call.receiver()?.fmap(|value| {
        let value = rustel_core::materialize_js_value(value);
        Value::F64(rustel_core::util::parse_numeral(&value).unwrap_or(f64::NAN))
    }))
}

macro_rules! native {
    ($name:literal, $length:literal, $run:expr) => {
        Native {
            name: $name,
            surface: METHOD,
            length: $length,
            phase: Phase::Late,
            run: $run,
        }
    };
}

pub const TABLE: &[Native] = &[
    native!("bind", 1, |call| bound(call, |pattern, id| pattern
        .fmap_js(id)
        .mix_join())),
    native!("innerBind", 1, |call| bound(call, |pattern, id| pattern
        .fmap_js(id)
        .inner_join())),
    native!("outerBind", 1, |call| bound(call, |pattern, id| pattern
        .fmap_js(id)
        .outer_join())),
    native!("squeezeBind", 1, |call| bound(call, |pattern, id| pattern
        .fmap_js(id)
        .squeeze_join())),
    native!("polyBind", 1, |call| bound(call, Pattern::poly_bind_js)),
    native!("stepBind", 1, |call| match call.arg(0) {
        Arg::Func(function) => call.receiver()?.try_step_bind_js(function.id as usize),
        _ => bound(call, |pattern, _| pattern.clone()),
    }),
    native!("polyJoin", 0, |call| Ok(call.receiver()?.poly_join())),
    native!("stepJoin", 0, |call| call.receiver()?.try_step_join()),
    native!("appLeft", 1, |call| apply(
        call,
        "appLeft",
        rustel_core::app_left_call
    )),
    native!("appRight", 1, |call| apply(
        call,
        "appRight",
        rustel_core::app_right_call
    )),
    native!("appBoth", 1, |call| apply(
        call,
        "appBoth",
        rustel_core::app_both_call
    )),
    native!("discreteOnly", 0, |call| Ok(call
        .receiver()?
        .discrete_only())),
    native!("onsetsOnly", 0, |call| Ok(call.receiver()?.onsets_only())),
    native!("stripContext", 0, |call| Ok(call
        .receiver()?
        .strip_context())),
    native!("removeUndefineds", 0, remove_undefineds),
    native!("asNumber", 0, as_number),
];
