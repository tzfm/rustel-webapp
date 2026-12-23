//! What an event sends to a MIDI port. Native rustel plans the messages
//! (`rustel_midi::plan`), so an event sends the same ones on both.
//!
//! Source: `crates/runtime/src/midi_onset.rs`.

use rustel_core::controls::default_control_registry;
use rustel_core::midimap::midi_map;
use rustel_core::util::note_to_midi;
use rustel_core::{OrderedMap, Value};
use rustel_midi::{MidiControls, Nrpn, cc_number, cc_number_refused};

/// The port that an event names, as the score gives it.
pub enum Port<'a> {
    Name(&'a str),
    Number(f64),
}

/// The port of an event, and the controls that make its messages.
pub struct Output<'a> {
    pub port: Port<'a>,
    pub controls: MidiControls,
}

/// A control as a number. The booleans of `velocity(brand)` are 0 and 1.
fn numeric(value: &Value) -> Option<f64> {
    match value {
        Value::F64(number) => Some(*number).filter(|number| number.is_finite()),
        Value::Bool(flag) => Some(f64::from(u8::from(*flag))),
        _ => None,
    }
}

fn number(map: &OrderedMap, name: &str) -> Option<f64> {
    numeric(map.get(name)?)
}

fn text<'a>(map: &'a OrderedMap, name: &str) -> Option<&'a str> {
    match map.get(name)? {
        Value::Str(text) => Some(text),
        _ => None,
    }
}

/// The controller number of an event: `ccn`, or the `ctlNum` of SuperDirt.
fn controller(map: &OrderedMap) -> Option<f64> {
    number(map, "ccn").or_else(|| number(map, "ctlNum"))
}

/// The note of an event. A name without an octave is in octave 3.
fn pitch(map: &OrderedMap) -> Option<f64> {
    if let Some(name) = text(map, "note") {
        let name = name.trim();
        return name.parse().ok().or_else(|| note_to_midi(name, 3).ok());
    }
    number(map, "note")
}

/// The items of a list, or a value on its own as the only one.
fn items(value: &Value) -> &[Value] {
    match value {
        Value::List(items) => items,
        single => std::slice::from_ref(single),
    }
}

/// The NRPN of an event with both `nrpnn` and `nrpv`, or what the wrong one of
/// the two needs. A data byte drops its fraction.
fn nrpn(map: &OrderedMap) -> Result<Option<Nrpn>, &'static str> {
    let (Some(number), Some(value)) = (map.get("nrpnn"), map.get("nrpv")) else {
        return Ok(None);
    };
    let in_range = |value| numeric(value).filter(|value| (0.0..=127.0).contains(value));
    let byte = |value| in_range(value).map(|value| value as u8);
    let whole = |value| in_range(value).filter(|value| value.fract() == 0.0);
    let [msb, lsb] = items(number) else {
        return Err("nrpnn needs two whole numbers");
    };
    let (Some(msb), Some(lsb)) = (whole(msb), whole(lsb)) else {
        return Err("nrpnn needs two whole numbers");
    };
    let data = match items(value) {
        [data] => byte(data).map(|data| (data, None)),
        [data, fine] => byte(data).zip(byte(fine).map(Some)),
        _ => None,
    };
    let (data, fine) = data.ok_or("nrpv needs one or two numbers")?;
    Ok(Some(Nrpn {
        number: [msb as u8, lsb as u8],
        data,
        fine,
    }))
}

/// The controller messages that a map of `midimaps()` makes of the controls of
/// an event.
fn mapped(map: &OrderedMap, name: &str) -> Vec<(u8, f64)> {
    let Some(entries) = midi_map(name) else {
        return Vec::new();
    };
    let controls = default_control_registry();
    map.iter()
        .filter_map(|(key, value)| {
            let entry = entries.get(controls.canonical_name(key).unwrap_or(key))?;
            Some((entry.ccn, entry.normalise(numeric(value)?)))
        })
        .collect()
}

/// What an event sends to MIDI, or `None` when it names no port. The options of
/// `.midi()` stand in for the controls that the event does not have.
pub fn output(value: &Value) -> Option<Output<'_>> {
    let map = value.as_object()?;
    let port = match map.get("midiport")? {
        Value::Str(name) => Port::Name(name),
        Value::F64(number) if number.is_finite() => Port::Number(*number),
        _ => return None,
    };
    let options = map.get("midiopts").and_then(Value::as_object);
    let option = |name| number(options?, name);
    let cc_map = map.get("midimap").or_else(|| options?.get("midimap"));
    let mapped_ccs = match cc_map {
        None => mapped(map, "default"),
        Some(Value::Str(name)) => mapped(map, name),
        Some(_) => Vec::new(),
    };
    Some(Output {
        port,
        controls: MidiControls {
            note: pitch(map),
            gain: number(map, "gain").or_else(|| option("gain")),
            velocity: number(map, "velocity").or_else(|| option("velocity")),
            midichan: number(map, "midichan").or_else(|| option("midichannel")),
            ccn: controller(map),
            ccv: number(map, "ccv"),
            prog_num: number(map, "progNum"),
            midibend: number(map, "midibend"),
            miditouch: number(map, "miditouch"),
            midicmd: text(map, "midicmd").map(str::to_owned),
            is_controller: option("isController").is_some_and(|flag| flag != 0.0),
            note_offset_ms: option("noteOffsetMs"),
            mapped_ccs,
            nrpn: nrpn(map).ok().flatten(),
        },
    })
}

/// Why a MIDI control of an event sends no message. The note of it plays.
pub fn refused(value: &Value) -> Option<String> {
    let map = value.as_object()?;
    map.get("midiport")?;
    if let (Some(ccn), Some(_)) = (controller(map), number(map, "ccv"))
        && cc_number(ccn).is_none()
    {
        return Some(cc_number_refused(ccn));
    }
    if let Some(program) = number(map, "progNum")
        && !(0.0..=127.0).contains(&program)
    {
        return Some(format!(
            "progNum {program} is not a program number from 0 to 127, so it selects no program"
        ));
    }
    let needs = nrpn(map).err()?;
    Some(format!("{needs} from 0 to 127, so no NRPN is sent"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn object(entries: &[(&str, Value)]) -> Value {
        Value::object(
            entries
                .iter()
                .map(|(name, value)| ((*name).to_owned(), value.clone()))
                .collect::<Vec<_>>(),
        )
    }

    /// The messages of an event of half a second.
    fn sent(entries: &[(&str, Value)]) -> Vec<Vec<u8>> {
        let mut value = vec![("midiport", Value::F64(0.0))];
        value.extend_from_slice(entries);
        let value = object(&value);
        rustel_midi::plan(&output(&value).expect("a port").controls, 0.5)
            .iter()
            .map(|(_, message)| message.as_slice().to_vec())
            .collect()
    }

    #[test]
    fn an_event_sends_each_midi_control_that_it_has() {
        let pair = |a, b| Value::list(vec![Value::F64(a), Value::F64(b)]);
        let start = Value::Str("start".into());
        for (name, value, message) in [
            ("progNum", Value::F64(5.0), vec![0xc0, 5]),
            ("midibend", Value::F64(1.0), vec![0xe0, 127, 127]),
            ("miditouch", Value::Bool(true), vec![0xd0, 127]),
            ("midicmd", start, vec![0xfa]),
        ] {
            assert_eq!(sent(&[(name, value)]), [message], "{name}");
        }
        let nrpn = sent(&[("nrpnn", pair(1.0, 8.0)), ("nrpv", Value::F64(123.0))]);
        assert_eq!(
            nrpn[..3],
            [vec![0xb0, 99, 1], vec![0xb0, 98, 8], vec![0xb0, 6, 123]]
        );
        let settings = rustel_core::settings::RuntimeSettings::default();
        let _bound = settings.bind();
        let map = r#"{"lpf": {"ccn": 74, "min": 0, "max": 4000}}"#;
        rustel_core::midimap::register_midi_map_json("default", map).expect("a map");
        assert_eq!(sent(&[("cutoff", Value::F64(1000.0))]), [[0xb0, 74, 32]]);
        let note = ("note", Value::Str("c4".into()));
        let options = object(&[
            ("midichannel", Value::F64(3.0)),
            ("velocity", Value::F64(0.5)),
        ]);
        let options = ("midiopts", options);
        let played = [vec![0x92, 60, 64], vec![0x82, 60, 0]];
        assert_eq!(sent(&[note.clone(), options.clone()]), played);
        let own = sent(&[note, options, ("midichan", Value::F64(1.0))]);
        assert_eq!(own[0], [0x90, 60, 64], "a control goes before an option");
    }

    #[test]
    fn a_wrong_midi_number_is_refused_and_its_note_plays() {
        for (name, value, reason) in [
            ("ctlNum", 200.0, "ccn 200 is not a controller number"),
            ("progNum", 128.0, "progNum 128 is not a program number"),
            ("nrpnn", 1.0, "nrpnn needs two whole numbers"),
        ] {
            let event = object(&[
                ("midiport", Value::Str("out".into())),
                ("note", Value::F64(60.0)),
                ("ccv", Value::F64(1.0)),
                ("nrpv", Value::F64(1.0)),
                (name, Value::F64(value)),
            ]);
            let told = refused(&event).unwrap_or_default();
            assert!(told.starts_with(reason), "{name}: {told}");
            let output = output(&event).expect("a port");
            assert_eq!(rustel_midi::plan(&output.controls, 0.5).len(), 2);
        }
    }
}
