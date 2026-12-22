//! What the host needs for the languages inside a score: the words of Mondo,
//! the operators and the lanes of Tidal, and the marks a pattern carries. The
//! host holds the evaluators.
//!
//! These names have a space in them, so no score can call one by accident.
//!
//! Source: `install/mondo.rs` and `install/tidal.rs`.

use crate::binding::install::GLOBAL;
use crate::binding::natives::{Call, Native, Phase, ValueNative, js_number, stepcat};
use crate::binding::pick::choose_in;
use crate::binding::reify::{registry, reify_bridged, reify_direct, value_of};
use crate::binding::rules::composer;
use crate::binding::tape::Arg;
use crate::binding::values::first_value;
use rustel_core::compose::{Alignment, ComposeOp};
use rustel_core::value::PatternValue;
use rustel_core::{Pattern, Value, fastcat, pure, query_error_pattern, silence};
use rustel_fraction::Fraction;

/// The most numbers one `..` gives.
const MAX_RANGE: f64 = 1024.0;

/// A registered name as a method of `receiver`, with one argument.
fn apply(name: &str, receiver: &Arg, value: &Arg) -> Result<Pattern, String> {
    let registration = registry()
        .get(name)
        .ok_or_else(|| format!("{name} is not registered"))?;
    Ok(registration.call(&[reify_bridged(value)?], reify_direct(receiver)?))
}

/// An argument as a whole number from 0.
fn index(arg: &Arg) -> usize {
    js_number(arg) as usize
}

/// The numbers from `start` to `stop`, one after the other.
fn range(start: &Value, stop: &Value) -> Result<Vec<Value>, &'static str> {
    let (Some(start), Some(stop)) = (start.as_f64(), stop.as_f64()) else {
        return Err("range ends must be finite numbers");
    };
    let steps = (stop - start).abs();
    if !steps.is_finite() {
        return Err("range ends must be finite numbers");
    }
    if steps >= MAX_RANGE {
        return Err("range exceeds 1024 items");
    }
    let step = if start <= stop { 1.0 } else { -1.0 };
    Ok((0..=steps as usize)
        .map(|at| Value::F64(start + at as f64 * step))
        .collect())
}

/// `0 .. 7`: the host passes the end first. The ends of the first cycle must
/// be numbers. A later end which is none plays nothing.
fn mondo_range(call: &Call) -> Result<Pattern, String> {
    let (stop, start) = (reify_direct(call.arg(0))?, reify_direct(call.arg(1))?);
    let first = |pattern: &Pattern| pattern.query_arc(Fraction::ZERO, Fraction::ONE);
    let (starts, stops) = (first(&start), first(&stop));
    let ends = starts.iter().chain(&stops).map(|hap| (hap, hap));
    for (from, to) in ends.chain(starts.first().zip(stops.first())) {
        range(&from.value, &to.value).map_err(|reason| format!("mondo: {reason}"))?;
    }
    let nested = |pattern| Value::Pattern(Box::new(PatternValue::new(0, pattern)));
    Ok(start
        .fmap(move |start| {
            let start = start.clone();
            let numbers = move |stop: &Value| {
                let numbers = range(&start, stop).unwrap_or_default();
                nested(fastcat(numbers.into_iter().map(pure).collect()))
            };
            nested(stop.fmap(numbers).mix_join())
        })
        .squeeze_join())
}

/// `cc(number, channel)` of `midin` (`install/compat/midi.rs`): a live MIDI
/// control. Without a channel it reads any channel, which is channel 0 here.
/// A number which no control has reads 0.
fn midi_control(call: &Call) -> Result<Pattern, String> {
    let channel = match call.arg(1) {
        Arg::Undefined | Arg::Null => 0.0,
        Arg::Num(channel) if channel.fract() == 0.0 && (1.0..=16.0).contains(channel) => *channel,
        other => {
            let shown = match other {
                Arg::Num(number) => number.to_string(),
                Arg::Str(text) => text.clone(),
                Arg::Bool(flag) => flag.to_string(),
                _ => "that value".to_owned(),
            };
            return Err(format!(
                "cc() reads MIDI channels 1 to 16, got {shown}; leave the channel out to read any channel"
            ));
        }
    };
    let number = match call.arg(0) {
        Arg::Undefined => 0.0,
        number => js_number(number).trunc(),
    };
    Ok(if (0.0..128.0).contains(&number) {
        crate::sliders::midi_cc_pattern(number as i32, channel as i32)
    } else {
        pure(Value::F64(0.0))
    })
}

macro_rules! native {
    ($name:literal, $length:literal, $run:expr) => {
        Native {
            name: $name,
            surface: GLOBAL,
            length: $length,
            phase: Phase::Late,
            run: $run,
        }
    };
}

pub const TABLE: &[Native] = &[
    // The score lane of a pattern, from 0, for mute, solo and transpose.
    native!("host lane", 2, |call| Ok(
        reify_direct(call.arg(0))?.with_lane(index(call.arg(1)) as u32)
    )),
    // The place of a pattern in the score text, for the highlight.
    native!("host span", 3, |call| Ok(reify_direct(call.arg(0))?
        .with_added_context(vec![(
            index(call.arg(1)),
            index(call.arg(2))
        )]))),
    native!("host cc", 2, midi_control),
    native!("mondo nope", 0, |call| call
        .args
        .last()
        .map_or_else(|| Ok(silence()), reify_direct)),
    native!("mondo def", 0, |_| Ok(silence())),
    native!("mondo -", 2, |call| apply(
        "early",
        call.arg(1),
        call.arg(0)
    )),
    native!("mondo +", 2, |call| apply("late", call.arg(1), call.arg(0))),
    native!("mondo curly", 0, stepcat),
    native!("mondo square", 0, |call| Ok(
        stepcat(call)?.with_steps(Some(Fraction::ONE))
    )),
    native!("mondo angle", 0, |call| Ok(rustel_core::combinators::pace(
        &stepcat(call)?,
        Fraction::ONE
    ))),
    native!("mondo or", 0, choose_in),
    native!("mondo :", 2, |call| Ok(
        reify_direct(call.arg(1))?.app_left_collect(reify_direct(call.arg(0))?)
    )),
    native!("mondo ..", 2, mondo_range),
];

/// The place of a bar in an operator: `|+` takes the structure from the left,
/// `+|` from the right, `|+|` from both, and `||+` from the left with the
/// right squeezed in.
fn bars(symbol: &str) -> (&str, Option<Alignment>) {
    if let Some(core) = symbol.strip_prefix("||") {
        (core, Some(Alignment::Squeeze))
    } else if let Some(core) = symbol.strip_prefix('|') {
        core.strip_suffix('|')
            .map_or((core, Some(Alignment::In)), |core| {
                (core, Some(Alignment::Mix))
            })
    } else {
        symbol
            .strip_suffix('|')
            .map_or((symbol, None), |core| (core, Some(Alignment::Out)))
    }
}

/// `left <op> right` in a Tidal score, for every operator except those which
/// call a function. Source: `eval_op`.
fn tidal_op(args: &[Arg]) -> Result<Value, String> {
    let [Arg::Str(symbol), left, right] = args else {
        return Err("an operator has two sides".into());
    };
    let pattern =
        |result: Result<Pattern, String>| result.map(|made| value_of(&Arg::Pattern(made)));
    let truth = |answer: bool| Ok(Value::Bool(answer));
    match symbol.as_str() {
        // The time is on the left, as in TidalCycles.
        "~>" => return pattern(apply("late", right, left)),
        "<~" => return pattern(apply("early", right, left)),
        "<$>" => {
            return pattern(match left {
                Arg::Func(function) => reify_direct(right)
                    .map(|values| values.fmap_js(function.id as usize).outer_join()),
                _ => Ok(query_error_pattern("func is not a function")),
            });
        }
        "<" => return truth(js_number(left) < js_number(right)),
        "<=" => return truth(js_number(left) <= js_number(right)),
        ">=" => return truth(js_number(left) >= js_number(right)),
        "&&" => return Ok(value_of(if left.truthy() { right } else { left })),
        "||" => return Ok(value_of(if left.truthy() { left } else { right })),
        ".." => {
            return range(&value_of(left), &value_of(right))
                .map(Value::list)
                .map_err(|reason| format!("tidal: {reason}"));
        }
        ":" => {
            let rest = match right {
                Arg::List(items) => items.as_slice(),
                other => std::slice::from_ref(other),
            };
            return Ok(Value::list(
                std::iter::once(left).chain(rest).map(value_of).collect(),
            ));
        }
        "++" => {
            return match (left, right) {
                (Arg::List(left), Arg::List(right)) => Ok(Value::list(
                    left.iter().chain(right).map(value_of).collect(),
                )),
                (Arg::List(_), _) | (_, Arg::List(_)) => {
                    Err("tidal: ++ cannot combine a list with a non-list".into())
                }
                _ => pattern(Ok(fastcat(vec![
                    reify_bridged(left)?,
                    reify_bridged(right)?,
                ]))),
            };
        }
        _ => {}
    }
    let (core, alignment) = bars(symbol);
    // `%` makes a ratio, so `1%8` is an eighth. With a bar it is the modulo.
    let core = match core {
        "%" if alignment.is_none() => "/",
        core => core,
    };
    if let (None, Arg::Num(left), Arg::Num(right)) = (alignment, left, right) {
        match core {
            ">" => return truth(left > right),
            "+" => return Ok(Value::F64(left + right)),
            "-" => return Ok(Value::F64(left - right)),
            "*" => return Ok(Value::F64(left * right)),
            "/" => return Ok(Value::F64(left / right)),
            "**" => return Ok(Value::F64(left.powf(*right))),
            _ => {}
        }
    }
    let op = match core {
        ">" | "#" => ComposeOp::Set,
        "<" => ComposeOp::Keep,
        "+" => ComposeOp::Add,
        "-" => ComposeOp::Sub,
        "*" => ComposeOp::Mul,
        "/" => ComposeOp::Div,
        "%" => ComposeOp::Mod,
        "**" => ComposeOp::Pow,
        _ => return Err(format!("tidal: unsupported operator {symbol}")),
    };
    let right = Arg::Pattern(reify_direct(right)?);
    pattern(composer(
        op.name(),
        op,
        alignment,
        &reify_direct(left)?,
        &[right],
    ))
}

/// The name of a lane: `p 2`, `p "2"` and `d2` are the same lane. Source:
/// `canonical_lane_id`.
fn tidal_lane(args: &[Arg]) -> Result<Value, String> {
    let lane = match args.first().and_then(first_value) {
        Some(Value::Str(text)) => {
            let text = text.trim();
            text.parse::<i64>()
                .map_or_else(|_| text.to_owned(), |number| format!("d{number}"))
        }
        Some(Value::F64(number)) if number.fract() == 0.0 => format!("d{number}"),
        Some(Value::F64(_)) => return Err("tidal: numeric lane id must be an integer".into()),
        Some(other) => other.show(),
        None => return Err("tidal: p needs the name of a lane".into()),
    };
    Ok(Value::Str(lane.into()))
}

macro_rules! value {
    ($name:literal, $length:literal, $run:expr) => {
        ValueNative {
            name: $name,
            surface: GLOBAL,
            length: $length,
            run: $run,
        }
    };
}

pub const VALUES: &[ValueNative] = &[
    value!("tidal op", 3, tidal_op),
    value!("tidal lane", 1, tidal_lane),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bar_picks_the_side_of_the_structure() {
        assert_eq!(bars("+"), ("+", None));
        assert_eq!(bars("|+"), ("+", Some(Alignment::In)));
        assert_eq!(bars("**|"), ("**", Some(Alignment::Out)));
        assert_eq!(bars("|<|"), ("<", Some(Alignment::Mix)));
        assert_eq!(bars("||%"), ("%", Some(Alignment::Squeeze)));
    }
}
