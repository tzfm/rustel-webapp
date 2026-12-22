//! The names which answer a value and not a pattern: the notes and the
//! frequencies, and the numbers of the engine at a time.
//!
//! Source: `install/native_surface/values.rs`, `install/core_utils.rs`.

use crate::binding::install::GLOBAL;
use crate::binding::natives::{ValueNative, js_number};
use crate::binding::reify::value_of;
use crate::binding::state::CYCLE;
use crate::binding::tape::Arg;
use rustel_core::Value;
use rustel_core::util::{freq_to_midi, is_note, midi_to_freq, note_to_midi, value_to_midi};

/// The most numbers one call answers.
const MAX_ITEMS: f64 = 4096.0;

fn at(args: &[Arg], index: usize) -> &Arg {
    args.get(index).unwrap_or(&Arg::Undefined)
}

/// `Number(x)`, or the default of a missing argument.
fn number_or(args: &[Arg], index: usize, default: f64) -> f64 {
    match at(args, index) {
        Arg::Undefined => default,
        value => js_number(value),
    }
}

fn number(args: &[Arg], index: usize) -> f64 {
    js_number(at(args, index))
}

fn text(value: &Arg) -> &str {
    value.as_str().unwrap_or_default()
}

fn member<'a>(value: &'a Arg, name: &str) -> &'a Arg {
    match value {
        Arg::Object(members) => members
            .iter()
            .find_map(|(key, value)| (key == name).then_some(value))
            .unwrap_or(&Arg::Undefined),
        _ => &Arg::Undefined,
    }
}

fn floats(values: impl IntoIterator<Item = f64>) -> Value {
    Value::list(values.into_iter().map(Value::F64).collect())
}

/// `get_frequency_value`: the frequency of a note, or of the value of a hap.
fn frequency(args: &[Arg]) -> Result<Value, String> {
    let mut value = match at(args, 0) {
        Arg::Hap(hap) => &hap.value,
        value => value,
    };
    if let Arg::Object(_) = value {
        let freq = member(value, "freq");
        if freq.truthy() {
            return Ok(value_of(freq));
        }
        value = ["note", "n", "value"]
            .map(|key| member(value, key))
            .into_iter()
            .find(|note| !matches!(note, Arg::Undefined | Arg::Null))
            .unwrap_or(&Arg::Undefined);
    }
    let midi = match value {
        Arg::Num(number) => *number,
        Arg::Str(note) => note_to_midi(note, 3)?,
        _ => return Err("not a note or frequency".into()),
    };
    Ok(Value::F64(midi_to_freq(midi)))
}

/// `frequency_from_value`: `freq`, or `note` as a frequency, times
/// `2^octave`. A value with neither has the default note.
fn frequency_from_value(args: &[Arg]) -> Result<Value, String> {
    let value = at(args, 0);
    if matches!(value, Arg::Undefined | Arg::Null) {
        return Err("getFrequencyFromValue needs an event value".into());
    }
    let freq = member(value, "freq");
    let freq = match member(value, "note") {
        _ if freq.truthy() => js_number(freq),
        Arg::Str(note) if !note.is_empty() => midi_to_freq(note_to_midi(note, 3)?),
        Arg::Num(note) if *note != 0.0 => midi_to_freq(*note),
        _ => midi_to_freq(number_or(args, 1, 36.0)),
    };
    let octave = match member(value, "octave") {
        Arg::Undefined => 0.0,
        octave => js_number(octave),
    };
    Ok(Value::F64(freq * 2_f64.powf(octave)))
}

fn rands_at_time(args: &[Arg]) -> Result<Value, String> {
    let count = number_or(args, 1, 1.0);
    if !(0.0..=MAX_ITEMS).contains(&count) {
        return Err(format!(
            "getRandsAtTime gives 0 to {MAX_ITEMS} numbers, got {count}"
        ));
    }
    let rands = rustel_core::rng::rands_at_time(
        number_or(args, 0, f64::NAN),
        count as usize,
        number_or(args, 2, 0.0),
    );
    Ok(if count == 1.0 {
        Value::F64(rands[0])
    } else {
        floats(rands)
    })
}

fn midi_to_note(args: &[Arg]) -> Result<Value, String> {
    const NAMES: [&str; 12] = [
        "C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B",
    ];
    let midi = number(args, 0);
    if midi.fract() != 0.0 || midi < 0.0 || !midi.is_finite() {
        return Ok(Value::F64(f64::NAN));
    }
    let octave = (midi / 12.0).floor() - 1.0;
    Ok(Value::Str(
        format!("{}{octave}", NAMES[(midi % 12.0) as usize]).into(),
    ))
}

/// `removeUndefineds([s("bd"), undefined])`: the list without its empty items.
fn remove_undefineds(args: &[Arg]) -> Result<Value, String> {
    let Arg::List(items) = at(args, 0) else {
        return Err("expected an array".into());
    };
    let full = items
        .iter()
        .filter(|item| !matches!(item, Arg::Undefined | Arg::Null));
    Ok(Value::list(full.map(value_of).collect()))
}

fn bjorklund(args: &[Arg]) -> Result<Value, String> {
    let limit = rustel_core::euclid::MAX_EUCLID_STEPS as f64;
    let (pulses, steps) = (number(args, 0), number(args, 1));
    if !(0.0..=limit).contains(&steps) || !(-limit..=limit).contains(&pulses) {
        return Err("bjorklund expects finite pulses and steps within bounds".into());
    }
    rustel_core::euclid::bjorklund(pulses as i32, steps as usize)
        .map(|bits| floats(bits.into_iter().map(|bit| f64::from(u8::from(bit != 0)))))
}

macro_rules! value {
    ($name:literal, $length:literal, $run:expr) => {
        ValueNative {
            name: $name,
            length: $length,
            surface: GLOBAL,
            run: $run,
        }
    };
}

pub const VALUES: &[ValueNative] = &[
    value!("getFreq", 1, frequency),
    value!("getFrequency", 1, frequency),
    value!("getFrequencyFromValue", 2, frequency_from_value),
    value!("getTime", 0, |_| Ok(Value::F64(CYCLE.get()))),
    value!("getRandsAtTime", 3, rands_at_time),
    value!("isPattern", 1, |args| Ok(Value::Bool(matches!(
        at(args, 0),
        Arg::Pattern(_)
    )))),
    value!("noteToMidi", 2, |args| note_to_midi(
        text(at(args, 0)),
        number_or(args, 1, 3.0) as i32
    )
    .map(Value::F64)),
    value!("valueToMidi", 2, |args| value_to_midi(
        &value_of(at(args, 0)),
        Some(number_or(args, 1, 36.0))
    )
    .map(Value::F64)),
    value!("freqToMidi", 1, |args| Ok(Value::F64(freq_to_midi(
        number(args, 0)
    )))),
    value!("midiToFreq", 1, |args| Ok(Value::F64(midi_to_freq(
        number(args, 0)
    )))),
    value!("midi2note", 1, midi_to_note),
    value!("isNote", 1, |args| Ok(Value::Bool(is_note(text(at(
        args, 0
    )))))),
    value!("edo", 1, |args| rustel_core::xen::edo(text(at(args, 0)))
        .map(floats)),
    value!("bjorklund", 2, bjorklund),
    value!("removeUndefineds", 1, remove_undefineds),
    value!("clamp", 3, |args| Ok(Value::F64(
        number(args, 0).max(number(args, 1)).min(number(args, 2))
    ))),
    value!("_mod", 2, |args| Ok(Value::F64(
        number(args, 0).rem_euclid(number(args, 1))
    ))),
    value!("host slider", 1, |args| Ok(crate::sliders::value_of(text(
        at(args, 0)
    ))
    .map_or(Value::Undefined, Value::F64))),
];
