//! The calling rules of the registry names, once, in Rust. The host encodes
//! the raw arguments and calls one export per kind. An `Err` is a message the
//! host throws as a `TypeError`.

use crate::binding::extras::Callable;
use crate::binding::reify::{reify_bridged, sequence_args, xen_degrees};
use crate::binding::tape::Arg;
use rustel_core::compose::{self, Alignment, ComposeOp};
use rustel_core::controls::ControlSpec;
use rustel_core::{Pattern, pure, silence};

fn expects(name: &str, inputs: usize, got: usize) -> String {
    format!(".{name}() expects {inputs} inputs but got {got}.")
}

/// A registered combinator called as a method of `receiver`.
///
/// Source: the method closure of `install_combinator` (`surface/mod.rs`).
///
/// - A function is refused unless the registration takes one.
/// - A method with one input (arity 2) reads several arguments as a sequence:
///   `.fast(2, 4)` is `.fast("2 4")`. No argument is refused, since a sequence
///   of nothing is silence and silences the chain.
/// - Any other count must match the arity.
/// - A bare `.osc()` stays argument free.
/// - `.superdirt()` takes up to two ports and reads a default for each one left
///   out, as the engine runtime does.
/// - `midi` and `serial` check their arguments first (see [`device_checks`])
///   and then take any count of arguments, as the engine runtime does. No
///   device opens here: the registration gives the pattern its output tag.
pub fn combinator_method(
    registration: &Callable,
    name: &str,
    receiver: Pattern,
    args: &[Arg],
) -> Result<Pattern, String> {
    let expected = registration.arity().saturating_sub(1);
    let device = matches!(name, "midi" | "serial");
    if device {
        device_checks(name, args)?;
    }
    let superdirt = name == "superdirt";
    if superdirt && args.len() > 2 {
        return Err(".superdirt() accepts at most oscPort and busPort".into());
    }
    let route = device || superdirt;
    let bare_osc = name == "osc" && args.is_empty();
    if !registration.takes_function() && args.iter().any(Arg::is_function) {
        return Err(format!(
            "Invalid argument: .{name}() does not accept a function"
        ));
    }
    if !bare_osc && !route && expected == 1 && args.len() == 1 {
        if let Some(degrees) = xen_degrees(name, &args[0]) {
            return Ok(rustel_core::xen::xen_patterns(&receiver, degrees?));
        }
        let one = [reify_bridged(&args[0])?];
        return Ok(registration.call(&one, receiver));
    }
    let patterns = if bare_osc {
        Vec::new()
    } else if route {
        args.iter()
            .map(reify_bridged)
            .collect::<Result<Vec<_>, _>>()?
    } else if expected == 1 && args.len() != 1 {
        if args.is_empty() {
            return Err(expects(name, expected, 0));
        }
        let one = [sequence_args(args)?];
        return Ok(registration.call(&one, receiver));
    } else {
        let patterns = args
            .iter()
            .map(reify_bridged)
            .collect::<Result<Vec<_>, _>>()?;
        if patterns.len() != expected {
            return Err(expects(name, expected, patterns.len()));
        }
        patterns
    };
    Ok(registration.call(&patterns, receiver))
}

/// The argument checks of `.midi()` and `.serial()`. A double-quoted string
/// reaches the method as a pattern, parsed as mini-notation, so a port name
/// must be in single quotes.
///
/// Source: the method closure of `install_combinator` (`surface/mod.rs`).
fn device_checks(name: &str, args: &[Arg]) -> Result<(), String> {
    if name == "midi" {
        if args.len() > 2 {
            return Err(".midi() accepts at most a port and an options object".into());
        }
        if let Some(port) = args.first()
            && !matches!(port, Arg::Str(_) | Arg::Num(_) | Arg::Undefined)
        {
            return Err(".midi() needs a port name in SINGLE quotes - .midi('IAC Bus 1') - or an index, .midi(0). Double quotes are parsed as mini-notation before .midi() sees them, so the name never arrives. `rustel devices` lists what is plugged in.".into());
        }
        if let Some(options) = args.get(1)
            && !matches!(options, Arg::Undefined | Arg::Object(_))
        {
            return Err(".midi() options must be an object".into());
        }
    } else {
        if args.len() > 4 {
            return Err(".serial() accepts at most baud, sendcrc, singlecharids, and port.".into());
        }
        if let Some(port) = args.get(3)
            && !matches!(port, Arg::Str(_) | Arg::Undefined)
        {
            return Err(".serial() needs its port in SINGLE quotes - .serial(38400, 0, 0, '/dev/ttyUSB0'). Double quotes are parsed as mini-notation before .serial() sees them, so the name never arrives.".into());
        }
    }
    Ok(())
}

/// A registered combinator called as a free function. The pattern is the last
/// argument. The host curries the call, so this runs with all arguments. Only
/// an output with defaults can leave out the ones before its pattern.
///
/// Source: the free closure of `install_combinator`.
pub fn combinator_free(
    registration: &Callable,
    name: &str,
    args: &[Arg],
) -> Result<Pattern, String> {
    if args.len() < registration.arity() && !matches!(name, "osc" | "superdirt") {
        return Err(format!(
            "expected at least {} inputs but got {}.",
            registration.arity(),
            args.len()
        ));
    }
    if let [scale, pattern] = args
        && let Some(degrees) = xen_degrees(name, scale)
    {
        let receiver = reify_bridged(pattern)?;
        return Ok(rustel_core::xen::xen_patterns(&receiver, degrees?));
    }
    let mut patterns = args
        .iter()
        .map(reify_bridged)
        .collect::<Result<Vec<_>, _>>()?;
    let receiver = patterns.pop().unwrap_or_else(silence);
    Ok(registration.call(&patterns, receiver))
}

/// The three controls which take a literal string: the string is code, not
/// mini-notation. Source: `LITERAL_STRING_CONTROLS` (`install/pattern_bindings.rs`).
pub fn is_literal_control(name: &str) -> bool {
    matches!(name, "byteBeatExpression" | "bbexpr" | "bb")
}

/// A control called as a method of `receiver`.
///
/// Source: the method closure of the control loop (`install/pattern_bindings.rs`).
///
/// - A leading undefined argument is no argument. Trailing undefined
///   arguments are dropped, and the first undefined ends the list.
/// - A compound control (`limit`, `s`) with several arguments reads them by
///   position: `limit(-6, "hard")`.
/// - A control with no argument names the receiver's own values.
pub fn control_method(
    spec: &ControlSpec,
    literal: bool,
    receiver: Pattern,
    args: &[Arg],
) -> Result<Pattern, String> {
    let first = args.first().filter(|value| !value.is_undefined());
    if args.len() > 1 && spec.names.len() > 1 {
        let rest_len = args[1..].iter().take_while(|v| !v.is_undefined()).count();
        if rest_len > 0 {
            let mut parts = Vec::with_capacity(usize::from(first.is_some()) + rest_len);
            if let Some(value) = first {
                parts.push(reify_bridged(value)?);
            }
            for value in &args[1..1 + rest_len] {
                parts.push(reify_bridged(value)?);
            }
            return Ok(spec.apply_positional(&receiver, &parts));
        }
    }
    let value = match first {
        None => None,
        Some(Arg::Str(text)) if literal => {
            Some(pure(rustel_core::Value::Str(text.as_str().into())))
        }
        Some(value) => Some(reify_bridged(value)?),
    };
    Ok(spec.apply(&receiver, value))
}

fn is_truthy(arg: &Arg) -> bool {
    !matches!(arg, Arg::Undefined | Arg::Null | Arg::Bool(false))
        && !matches!(arg, Arg::Num(n) if *n == 0.0 || n.is_nan())
        && !matches!(arg, Arg::Str(s) if s.is_empty())
}

/// A control called as a free function: `gain(0.5)` or `gain(0.5, pat)`.
///
/// Source: the free closure of the control loop (`install/pattern_bindings.rs`).
pub fn control_free(spec: &ControlSpec, literal: bool, args: &[Arg]) -> Result<Pattern, String> {
    if let Some(pat) = args.get(1)
        && is_truthy(pat)
    {
        return control_method(spec, literal, reify_bridged(pat)?, &args[..1]);
    }
    let value = match args.first() {
        Some(Arg::Str(text)) if literal => pure(rustel_core::Value::Str(text.as_str().into())),
        Some(value) => reify_bridged(value)?,
        None => reify_bridged(&Arg::Undefined)?,
    };
    Ok(spec.standalone(&value))
}

/// A composer operation under an alignment, as a method of `receiver`:
/// `pat.add(x)`, `pat.add.squeeze(x)`. No alignment means the current default.
///
/// Source: `compose_call` (`surface/mod.rs`) and the shortcut loop
/// (`install/pattern_bindings.rs`). The arguments are one sequence. An empty
/// call is refused: composing with nothing silences the chain.
pub fn composer(
    name: &str,
    op: ComposeOp,
    alignment: Option<Alignment>,
    receiver: &Pattern,
    args: &[Arg],
) -> Result<Pattern, String> {
    if args.is_empty() {
        return Err(expects(name, 1, 0));
    }
    let other = sequence_args(args)?;
    Ok(compose::compose(
        receiver,
        &other,
        op,
        alignment.unwrap_or_else(compose::default_alignment),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn combinator_free_and_body_guard_short_argument_lists() {
        let body = Callable::Body {
            arity: 3,
            body: Arc::new(|p| p[2].clone()),
        };
        assert!(combinator_free(&body, "body", &[Arg::Num(1.0)]).is_err());
        // Direct short call returns silence instead of indexing past the slice.
        let out = body.call(&[], silence());
        assert!(
            out.query_arc(
                rustel_fraction::Fraction::ZERO,
                rustel_fraction::Fraction::ONE
            )
            .is_empty()
        );
    }
}
