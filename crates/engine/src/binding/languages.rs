//! What the host needs for the languages inside a score: what a pattern holds, the marks it
//! carries, and the operators of Mondo and Tidal between two patterns. The host holds the
//! evaluators: `web/src/engine/score/languages/`.
//!
//! These names have a space in them, so no score can call one by accident.
//!
//! Source: `install/notation.rs`, `install/mondo.rs` and `install/tidal.rs`.

use crate::binding::install::GLOBAL;
use crate::binding::natives::{Call, Native, Phase, ValueNative, js_number};
use crate::binding::reify::reify_direct;
use crate::binding::rules::composer;
use crate::binding::tape::Arg;
use crate::binding::values::first_value;
use rustel_core::compose::{Alignment, ComposeOp};
use rustel_core::purity::SpanRead;
use rustel_core::value::PatternValue;
use rustel_core::{Pattern, Value, fastcat, pure};
use rustel_fraction::Fraction;

/// The most numbers one `..` gives.
const MAX_RANGE: f64 = 1024.0;

/// How many cycles of a pattern to search for its first event.
const FIRST_CYCLES: i128 = 16;

/// An argument as a whole number from 0.
fn index(arg: &Arg) -> usize {
    js_number(arg) as usize
}

/// The numbers from `start` to `stop`, one after the other.
fn range(start: f64, stop: f64) -> Option<Vec<Pattern>> {
    let steps = (stop - start).abs();
    let step = if start <= stop { 1.0 } else { -1.0 };
    // Also false for an end that is no number.
    (steps < MAX_RANGE).then(|| {
        (0..=steps as usize)
            .map(|at| pure(Value::F64(start + at as f64 * step)))
            .collect()
    })
}

/// `0 .. 7`: the host passes the end first. The ends of the first cycle must
/// be numbers. A later end which is none plays nothing.
fn mondo_range(call: &Call) -> Result<Pattern, String> {
    let (stop, start) = (reify_direct(call.arg(0))?, reify_direct(call.arg(1))?);
    let first = |pattern: &Pattern, label: &str| {
        let ends = pattern.query_arc(Fraction::ZERO, Fraction::ONE);
        let numbers = ends.iter().map(|hap| hap.value.as_f64());
        let numbers = numbers.map(|end| {
            end.filter(|end| end.is_finite())
                .ok_or_else(|| format!("mondo: range {label} must be a finite number"))
        });
        numbers.collect::<Result<Vec<_>, _>>()
    };
    let (starts, stops) = (first(&start, "start")?, first(&stop, "stop")?);
    if let (Some(&from), Some(&to)) = (starts.first(), stops.first())
        && range(from, to).is_none()
    {
        return Err("mondo: range exceeds 1024 items".into());
    }
    let nested = |pattern| Value::Pattern(Box::new(PatternValue::new(0, pattern)));
    Ok(start
        .fmap(move |start| {
            let start = start.as_f64();
            let numbers = move |stop: &Value| {
                let ends = start.zip(stop.as_f64());
                let numbers = ends.and_then(|(start, stop)| range(start, stop));
                nested(fastcat(numbers.unwrap_or_default()))
            };
            nested(stop.fmap(numbers).mix_join())
        })
        .squeeze_join())
}

/// What a call gives in Mondo, with the place of its callee on each event: two
/// numbers, or the pattern that holds the function.
///
/// A signal answers for the span that asks, and so does a random choice, as
/// `(chooseIn bd sd)`. A call is asked cycle by cycle, so the choice holds for
/// a cycle. Source: `result_of`.
fn mondo_result(call: &Call) -> Result<Pattern, String> {
    let mut pattern = reify_direct(call.arg(0))?;
    if pattern.purity().span_read == SpanRead::Yes {
        pattern = pattern.split_queries().with_steps_of(&pattern);
    }
    let places = match call.arg(1) {
        Arg::Num(_) => vec![(index(call.arg(1)), index(call.arg(2)))],
        Arg::Pattern(callee) => callee
            .query_arc(Fraction::ZERO, Fraction::ONE)
            .first()
            .map_or_else(Vec::new, |hap| hap.context.to_vec()),
        _ => return Ok(pattern),
    };
    Ok(pattern.with_added_context(places))
}

/// A string of Tidal as one text, marked at its place in the score. The text
/// starts after the opening quote. Source: `text_at`.
fn tidal_text(call: &Call) -> Result<Pattern, String> {
    let pattern = reify_direct(call.arg(0))?;
    Ok(match (call.arg(0), call.arg(1)) {
        (Arg::Str(text), at @ Arg::Num(_)) => {
            let start = index(at) + 1;
            pattern.with_added_context(vec![(start, start + text.len())])
        }
        _ => pattern,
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
    native!("mondo :", 2, |call| Ok(
        reify_direct(call.arg(1))?.app_left_collect(reify_direct(call.arg(0))?)
    )),
    native!("mondo ..", 2, mondo_range),
    native!("mondo result", 3, mondo_result),
    native!("tidal op", 3, tidal_op),
    native!("tidal text", 2, tidal_text),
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

/// `left <op> right` in a Tidal score, for the operators that compose two
/// patterns. The host has the other ones. Source: `eval_op`.
fn tidal_op(call: &Call) -> Result<Pattern, String> {
    let Arg::Str(symbol) = call.arg(0) else {
        return Err("an operator is a text".into());
    };
    let (core, alignment) = bars(symbol);
    let op = match core {
        ">" | "#" => ComposeOp::Set,
        "<" => ComposeOp::Keep,
        "+" => ComposeOp::Add,
        "-" => ComposeOp::Sub,
        "*" => ComposeOp::Mul,
        // `%` makes a ratio, so `1%8` is an eighth. With a bar it is the modulo.
        "%" if alignment.is_some() => ComposeOp::Mod,
        "/" | "%" => ComposeOp::Div,
        "**" => ComposeOp::Pow,
        _ => return Err(format!("tidal: unsupported operator {symbol}")),
    };
    let right = Arg::Pattern(reify_direct(call.arg(2))?);
    composer(
        op.name(),
        op,
        alignment,
        &reify_direct(call.arg(1))?,
        &[right],
    )
}

/// The value of the first event of a pattern, or `None` when the first cycles
/// are empty. Source: `first_value`.
pub(super) fn first_note(pattern: &Pattern) -> Option<Value> {
    let mut cycles = (0..FIRST_CYCLES).map(Fraction::int);
    cycles.find_map(|at| {
        let events = pattern.query_arc(at, at + Fraction::ONE);
        let event = events.into_iter().next()?;
        Some(rustel_core::materialize_js_value(&event.value))
    })
}

/// The first value of a pattern in a list, which is empty for no note.
fn first(args: &[Arg]) -> Result<Value, String> {
    let found = match args.first() {
        Some(Arg::Pattern(pattern)) => first_note(pattern),
        _ => None,
    };
    Ok(Value::list(found.into_iter().collect()))
}

/// The value of a pattern that never changes, in a list, which is empty for
/// any other pattern. Source: `constant`.
fn held(args: &[Arg]) -> Result<Value, String> {
    match args.first() {
        Some(Arg::Pattern(pattern)) if pattern.as_pure().is_some() => first(args),
        _ => Ok(Value::list(Vec::new())),
    }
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
    value!("host first", 1, first),
    value!("host held", 1, held),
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
