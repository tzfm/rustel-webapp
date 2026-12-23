//! Generators and small tools: `signal`, `ref`, the binary patterns, `base`,
//! `morph`, `into`, `timeline`, and the dictionaries handed to the engine.
//!
//! Source: `install/generators/patterns.rs`, `install/native_surface`,
//! `install/compat/patterns.rs`, `install/repl/timeline.rs`.

use crate::binding::install::{GLOBAL, METHOD};
use crate::binding::json::stringify;
use crate::binding::natives::{Call, Effect, Native, Phase, pattern_list, run_pattern};
use crate::binding::reify::{registry, reify_bridged, reify_list_element, sequence_args};
use crate::binding::tape::Arg;
use rustel_core::compose::{ComposeOp, compose, default_alignment};
use rustel_core::ops::PatOps;
use rustel_core::settings::RuntimeSettings;
use rustel_core::value::FunctionRef;
use rustel_core::{Pattern, QueryLimit, Value, pure, query_error_pattern};
use rustel_fraction::Fraction;
use std::cell::RefCell;

thread_local! {
    /// The offsets of `timeline`. A new start of the music drops them.
    static TIMELINE: rustel_core::TimelineState = rustel_core::TimelineState::default();
    /// The settings of the score that plays, while a new score runs.
    static LAST_GOOD: RefCell<Option<RuntimeSettings>> = const { RefCell::new(None) };
}

/// Start a score: the default alignment goes back to its start.
/// Source: `execute_score` (`runtime/evaluation.rs`).
pub fn begin_score() {
    LAST_GOOD.with_borrow_mut(|kept| {
        kept.get_or_insert_with(RuntimeSettings::snapshot_current);
    });
    crate::sliders::begin_score();
    crate::binding::state::begin_score();
    rustel_core::compose::set_default_alignment(rustel_core::compose::Alignment::In);
}

/// End a score. After one that does not play, the settings of the score that
/// plays come back.
pub fn end_score(plays: bool) {
    if let Some(last) = LAST_GOOD.take()
        && !plays
    {
        RuntimeSettings::ambient().replace_with(&last);
    }
}

/// Runs `play` with the settings and the sliders of the score that plays, also
/// while a new score loads something.
pub fn as_it_plays<T>(play: impl FnOnce() -> T) -> T {
    let Some(last) = LAST_GOOD.with_borrow(Option::clone) else {
        return play();
    };
    let settings = RuntimeSettings::ambient();
    let next = RuntimeSettings::snapshot_current();
    settings.replace_with(&last);
    crate::sliders::swap();
    let played = play();
    crate::sliders::swap();
    settings.replace_with(&next);
    played
}

fn combinator(name: &str) -> Result<&'static rustel_core::register::Registration, String> {
    registry()
        .get(name)
        .ok_or_else(|| format!("{name} is not registered"))
}

fn calc(left: &Pattern, op: ComposeOp, right: &Pattern) -> Pattern {
    compose(left, right, op, default_alignment())
}

/// The bits needed to write a number: `floor(log2(n)) + 1`.
fn bit_count(value: Pattern) -> Result<Pattern, String> {
    let logged = combinator("log2")?.call(&[], value);
    let floored = combinator("floor")?.call(&[], logged);
    Ok(calc(&floored, ComposeOp::Add, &pure(Value::F64(1.0))))
}

/// `binaryN(number, bits)`: the bits of a number as a pattern of 1 and 0,
/// most significant first.
///
/// Source: `GeneratorOps::binary_n`.
fn binary_n_pattern(number: Pattern, bits: Pattern) -> Result<Pattern, String> {
    let positions = calc(
        &run_pattern(bits.clone())?,
        ComposeOp::Mul,
        &pure(Value::F64(-1.0)),
    );
    let last = calc(&bits, ComposeOp::Sub, &pure(Value::F64(1.0)));
    let positions = calc(&positions, ComposeOp::Add, &last);
    let number = combinator("segment")?.call(&[bits], number);
    let shifted = calc(&number, ComposeOp::Brshift, &positions);
    Ok(calc(&shifted, ComposeOp::Band, &pure(Value::F64(1.0))))
}

fn js_to_int32(value: f64) -> i32 {
    if !value.is_finite() {
        return 0;
    }
    let value = value.trunc().rem_euclid(4_294_967_296.0);
    if value >= 2_147_483_648.0 {
        (value - 4_294_967_296.0) as i32
    } else {
        value as i32
    }
}

/// `Number(x)` of the host, for a value of a pattern.
pub fn js_to_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(flag) => f64::from(*flag),
        Value::F64(number) => *number,
        Value::Str(text) => {
            let text = text.trim();
            if text.is_empty() {
                0.0
            } else {
                text.parse().unwrap_or(f64::NAN)
            }
        }
        _ => f64::NAN,
    }
}

/// The bits of a number as a list value, for `binaryNL`.
///
/// Source: `binary_list_value`.
fn binary_list_value(number: &Value, bits: &Value) -> Value {
    let number = js_to_number(number);
    let start = js_to_number(bits) - 1.0;
    if start.is_nan() || start < 0.0 {
        return Value::List(Vec::new().into());
    }
    let count = if start >= u64::MAX as f64 {
        rustel_core::MAX_STEPWISE_ENTRIES + 1
    } else {
        start.floor() as u64 + 1
    };
    if rustel_core::charge_stepwise_entries("binaryNL", count).is_err() {
        return Value::Undefined;
    }
    let number = js_to_int32(number);
    Value::List(
        (0..count)
            .map(|index| {
                let shift = js_to_int32(start - index as f64) as u32 & 31;
                Value::F64(f64::from((number >> shift) & 1))
            })
            .collect::<Vec<_>>()
            .into(),
    )
}

fn binary_list(number: Pattern, bits: Pattern) -> Pattern {
    number.app_left_with(bits, binary_list_value)
}

/// A missing argument is the default.
fn argument_or(arg: &Arg, default: f64) -> Arg {
    if arg.is_undefined() {
        Arg::Num(default)
    } else {
        arg.clone()
    }
}

fn binary_n(call: &Call) -> Result<Pattern, String> {
    let bits = reify_bridged(&argument_or(call.arg(1), 16.0))?;
    binary_n_pattern(reify_bridged(call.arg(0))?, bits)
}

fn binary(call: &Call) -> Result<Pattern, String> {
    let bits = bit_count(reify_bridged(call.arg(0))?)?;
    binary_n_pattern(reify_bridged(call.arg(0))?, bits)
}

fn binary_nl(call: &Call) -> Result<Pattern, String> {
    let number = reify_bridged(call.arg(0))?;
    let bits = reify_bridged(&argument_or(call.arg(1), 16.0))?;
    Ok(binary_list(number, bits))
}

fn binary_l(call: &Call) -> Result<Pattern, String> {
    let bits = bit_count(reify_bridged(call.arg(0))?)?;
    Ok(binary_list(reify_bridged(call.arg(0))?, bits))
}

/// The last `places` digits. A falsy `places` keeps all.
fn sliced_digits(mut digits: Vec<Value>, places: &Value) -> Vec<Value> {
    if !places.js_truthy() {
        return digits;
    }
    let places = js_to_number(places);
    if (digits.len() as f64).partial_cmp(&places) != Some(std::cmp::Ordering::Greater) {
        return digits;
    }
    let start = (-places).trunc();
    let index = if start.is_infinite() && start.is_sign_negative() {
        0
    } else if start < 0.0 {
        (digits.len() as f64 + start).max(0.0) as usize
    } else if start.is_nan() {
        0
    } else {
        (start as usize).min(digits.len())
    };
    digits.drain(..index);
    digits
}

/// The digits of one number, most significant first, as one cycle.
///
/// Source: `digit_pattern` (`install/generators/patterns.rs`).
fn digit_pattern<P: PatOps>(number: &Value, radix: &Value, places: &Value) -> P {
    let mut number = js_to_number(number);
    let radix = js_to_number(radix);
    let mut digits = Vec::new();
    while number > 0.0 {
        if digits.len() as u64 == rustel_core::MAX_STEPWISE_ENTRIES {
            return P::pat_query_limit(rustel_core::QueryLimit::StepwiseExpansion {
                operation: "base",
                minimum_entries: rustel_core::MAX_STEPWISE_ENTRIES + 1,
                limit: rustel_core::MAX_STEPWISE_ENTRIES,
            });
        }
        if let Err(limit) = rustel_core::charge_stepwise_entries("base", 1) {
            return P::pat_query_limit(limit);
        }
        if digits.try_reserve(1).is_err() {
            return P::pat_query_limit(rustel_core::QueryLimit::HostMemory);
        }
        digits.push(Value::F64(number % radix));
        number = (number / radix).floor();
    }
    digits.reverse();
    let digits = sliced_digits(digits, places);
    if digits.is_empty() {
        P::pat_silence()
    } else {
        P::pat_fastcat(digits.into_iter().map(P::pat_pure).collect())
    }
}

fn base_inner<P: PatOps>(number: P, radix: P, places: P) -> P {
    places.squeeze_bind(move |places| {
        let places = places.clone();
        let number = number.clone();
        radix.squeeze_bind(move |radix| {
            let radix = radix.clone();
            let places = places.clone();
            number.squeeze_bind(move |number| digit_pattern::<P>(number, &radix, &places))
        })
    })
}

fn base_pattern(number: Pattern, radix: Pattern, places: Pattern) -> Pattern {
    match (
        number.as_pure_pattern(),
        radix.as_pure_pattern(),
        places.as_pure_pattern(),
    ) {
        (Some(number), Some(radix), Some(places)) => {
            base_inner(number, radix, places).pattern().clone()
        }
        _ => base_inner(number, radix, places),
    }
}

/// `base(n, b, d)`: the digits of `n` in base `b`, one cycle for each number.
/// `d` keeps the last `d` digits, and 0 keeps all. A list is a sequence.
///
/// Source: `base_function` (`install/generators/patterns.rs`).
fn base(call: &Call) -> Result<Pattern, String> {
    let number = match call.arg(0) {
        list @ Arg::List(_) => sequence_args(std::slice::from_ref(list))?,
        other => reify_bridged(other)?,
    };
    let radix = reify_bridged(&argument_or(call.arg(1), 10.0))?;
    let places = reify_bridged(&argument_or(call.arg(2), 0.0))?;
    Ok(base_pattern(number, radix, places))
}

fn append(left: &Value, right: &Value) -> Value {
    let mut values = match rustel_core::materialize_js_value(left) {
        Value::List(values) => values.to_vec(),
        value => vec![value],
    };
    values.push(rustel_core::materialize_js_value(right));
    Value::List(values.into())
}

/// The pattern of a `morph` call, for one value `[from, to, by]`: the onsets
/// of the first rhythm move toward the onsets of the second by a fraction.
///
/// Source: `morph_value`.
fn morph_value(value: &Value) -> Pattern {
    let Value::List(parts) = rustel_core::materialize_js_value(value) else {
        return query_error_pattern("morph expects three values");
    };
    let Some(Value::List(from)) = parts.first().map(rustel_core::materialize_js_value) else {
        return query_error_pattern("morph expects an array source");
    };
    let Some(Value::List(to)) = parts.get(1).map(rustel_core::materialize_js_value) else {
        return query_error_pattern("morph expects an array target");
    };
    let Some(by) = parts
        .get(2)
        .and_then(rustel_core::register::value_to_fraction)
    else {
        return query_error_pattern("morph amount is invalid");
    };
    if from.is_empty() {
        return rustel_core::silence();
    }
    let onsets = |list: &[Value]| -> Vec<usize> {
        list.iter()
            .enumerate()
            .filter_map(|(index, value)| value.js_truthy().then_some(index))
            .collect()
    };
    let (from_at, to_at) = (onsets(&from), onsets(&to));
    if to_at.len() < from_at.len() || to.is_empty() {
        return query_error_pattern("morph masks have incompatible onsets");
    }
    let duration = Fraction::ONE.div(Fraction::from(from.len() as i64));
    let (from_len, to_len) = (
        Fraction::from(from.len() as i64),
        Fraction::from(to.len() as i64),
    );
    let patterns: Option<Vec<_>> = from_at
        .into_iter()
        .zip(to_at)
        .map(|(from, to)| {
            let from = Fraction::from(from as i64).div(from_len);
            let to = Fraction::from(to as i64).div(to_len);
            let begin = by.checked_mul(to.checked_sub(from)?)?.checked_add(from)?;
            let end = begin.checked_add(duration)?;
            Some(pure(Value::Bool(true)).compress(begin, end))
        })
        .collect();
    let Some(patterns) = patterns else {
        return rustel_core::query_limit_pattern(rustel_core::mark_stepwise_refusal(
            QueryLimit::NativeFraction { operation: "morph" },
        ));
    };
    rustel_core::stack(patterns).split_queries()
}

fn morph(call: &Call) -> Result<Pattern, String> {
    let from = reify_bridged(call.arg(0))?.fmap_collect();
    let combined = from
        .app_right_with(reify_bridged(call.arg(1))?, append)
        .app_right_with(reify_bridged(call.arg(2))?, append);
    Ok(combined
        .fmap_to_pure_pattern(|value| {
            rustel_core::purity::PurePattern::assert_pure(morph_value(value))
        })
        .inner_join())
}

/// `pat.into(pieces, fn)` and `pat.unjoin(pieces, fn)`: apply the function
/// to the receiver inside each piece. `into` flattens the result. A value
/// which is not a function builds, and fails when queried.
///
/// Source: `unjoin` (`install/compat/patterns.rs`).
fn unjoin(call: &Call, flatten: bool) -> Result<Pattern, String> {
    let receiver = call.receiver()?.clone();
    let pieces = reify_bridged(call.arg(0))?;
    let transform = match call.arg(1) {
        Arg::Undefined => None,
        Arg::Func(func) => Some(FunctionRef::js(func.id as usize)),
        _ => return Ok(query_error_pattern("func is not a function")),
    };
    let pattern = rustel_core::unjoin(receiver, pieces, transform.as_ref());
    Ok(if flatten {
        pattern.inner_join()
    } else {
        pattern
    })
}

/// `pat.timeline(times)`: play the pattern at the offsets of a pattern of
/// times, kept from one cycle to the next.
///
/// Source: `apply` (`install/repl/timeline.rs`).
fn timeline(call: &Call) -> Result<Pattern, String> {
    let pattern = call.receiver()?.clone();
    let times = if call.args.len() == 1 {
        reify_bridged(call.arg(0))?
    } else {
        rustel_core::fastcat(
            call.args
                .iter()
                .map(reify_list_element)
                .collect::<Result<Vec<_>, _>>()?,
        )
    };
    Ok(TIMELINE.with(|state| rustel_core::timeline(times, pattern, state.clone())))
}

macro_rules! native {
    ($name:literal, $surface:expr, $length:literal, $phase:ident, $run:expr) => {
        Native {
            name: $name,
            surface: $surface,
            length: $length,
            phase: Phase::$phase,
            run: $run,
        }
    };
}

/// `signal(f)` samples `f(cycle)`, and `ref(f)` reads `f()` in every query.
fn sampled(call: &Call, refusal: &str, run: fn(usize) -> Pattern) -> Result<Pattern, String> {
    Ok(match call.arg(0) {
        Arg::Func(function) => run(function.id as usize),
        _ => query_error_pattern(refusal),
    })
}

/// `randrun(8)`: the numbers from 0 in a random order, new in each cycle. The
/// count can be a pattern. Source: `randrun` (`install/generators/patterns.rs`).
fn randrun(call: &Call) -> Result<Pattern, String> {
    let shuffled = |count: &Value| {
        // The cast makes an infinite count a refusal, and a negative one empty.
        let count = count.as_f64().unwrap_or(0.0) as u64;
        match rustel_core::charge_stepwise_entries("randrun", count) {
            Ok(()) => rustel_core::signal::randrun(count as usize),
            Err(limit) => rustel_core::query_limit_pattern(limit),
        }
    };
    let count = reify_bridged(call.arg(0))?;
    Ok(match count.as_pure() {
        Some(count) => shuffled(&count),
        None => count.fmap_to_pattern(shuffled).inner_join(),
    })
}

pub const TABLE: &[Native] = &[
    native!("signal", GLOBAL, 1, Early, |call| sampled(
        call,
        "signal expects a function of time",
        |id| rustel_core::signal::time().fmap_js(id)
    )),
    native!("ref", GLOBAL, 1, Early, |call| sampled(
        call,
        "ref accessor is not a function",
        rustel_core::ref_pattern
    )),
    native!("randrun", GLOBAL, 1, Early, randrun),
    native!("parray", GLOBAL, 1, Late, |call| match call.arg(0) {
        list @ Arg::List(_) => pattern_list(list),
        _ => Err("parray expects an array".into()),
    }),
    native!("binaryN", GLOBAL, 1, Early, binary_n),
    native!("binary", GLOBAL, 1, Early, binary),
    native!("binaryNL", GLOBAL, 1, Early, binary_nl),
    native!("binaryL", GLOBAL, 1, Early, binary_l),
    native!("base", GLOBAL, 1, Early, base),
    native!("morph", GLOBAL, 3, Late, morph),
    native!("into", METHOD, 2, Late, |call| unjoin(call, true)),
    native!("unjoin", METHOD, 1, Late, |call| unjoin(call, false)),
    native!("timeline", METHOD, 0, Late, timeline),
];

/// The registered dictionary of a voicing set. A range defaults to F3 to A4.
///
/// Source: `register_native` and `add_voicings`
/// (`runtime/evaluation/voicing_surface.rs`).
fn register_voicings(args: &[Arg], add_signature: bool) -> Result<(), String> {
    let function = if add_signature {
        "addVoicings"
    } else {
        "registerVoicings"
    };
    let Some(Arg::Str(name)) = args.first() else {
        return Err(format!("{function}: the name must be a string"));
    };
    let json = args
        .get(1)
        .and_then(stringify)
        .ok_or("voicing dictionary is not JSON serializable")?;
    let range = if add_signature {
        match args.get(2) {
            Some(range) if !range.is_undefined() => Some(range.clone()),
            _ => Some(Arg::List(vec![
                Arg::Str("F3".into()),
                Arg::Str("A4".into()),
            ])),
        }
    } else {
        match args.get(2) {
            Some(Arg::Object(options)) => options
                .iter()
                .find_map(|(key, value)| (key == "range").then(|| value.clone())),
            _ => None,
        }
    };
    let range_json = match &range {
        None | Some(Arg::Undefined) => None,
        Some(range) => Some(stringify(range).ok_or("voicing range is not JSON serializable")?),
    };
    rustel_core::voicings::register_user_dict_json_with_range(
        name,
        &json,
        range_json.as_deref(),
        add_signature,
    )
}

/// `midimaps({ name: { lpf: 74 } })`: a name which is not a literal map is
/// refused, since a download has no place in an evaluation.
///
/// Source: `NativeMidimaps` (`surface/setup/midimap.rs`).
fn midimaps(args: &[Arg]) -> Result<(), String> {
    let map = match args.first() {
        Some(Arg::Str(_)) => {
            return Err("midimaps('github:...') needs the network, which score evaluation does not have - inline the map object instead".into());
        }
        None | Some(Arg::Null | Arg::Undefined) => Arg::Object(Vec::new()),
        Some(other) => other.clone(),
    };
    let json = stringify(&map).ok_or("MIDI maps must be JSON values")?;
    rustel_core::midimap::register_midi_maps_json(&json)
}

/// `defaultmidimap({ lpf: 74 })`. Source: `NativeDefaultMidimap`.
fn default_midimap(args: &[Arg]) -> Result<(), String> {
    let json = args
        .first()
        .and_then(stringify)
        .ok_or("MIDI map must be a JSON value")?;
    rustel_core::midimap::register_midi_map_json("default", &json)
}

pub const EFFECTS: &[Effect] = &[
    Effect {
        name: "addVoicings",
        length: 2,
        run: |args| register_voicings(args, true),
    },
    Effect {
        name: "registerVoicings",
        length: 2,
        run: |args| register_voicings(args, false),
    },
    Effect {
        name: "midimaps",
        length: 1,
        run: midimaps,
    },
    Effect {
        name: "defaultmidimap",
        length: 1,
        run: default_midimap,
    },
];
