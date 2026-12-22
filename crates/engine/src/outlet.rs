//! Where an event plays, and why an event has no voice.
//!
//! The rules come from the engine repository: `plays_locally`
//! (`crates/runtime/src/render.rs`) and `non_finite_control`
//! (`crates/runtime/src/hap_json.rs`).

use rustel_audio::OnsetEvent;
use rustel_core::Value;
use rustel_voice::{SampleLookup, VoiceError, resolve_hap_value};

use crate::trace::extract_midi;

/// The output an event plays on.
pub enum Outlet {
    /// A voice of the app.
    Voice,
    /// A MIDI port, in place of a voice.
    Midi,
    /// No output, with the reason: the browser does not reach the output which
    /// the event asks for in place of a voice.
    Closed(&'static str),
}

pub fn of(value: &Value) -> Outlet {
    if value.get("superdirt") == Some(&Value::Bool(true)) {
        return Outlet::Closed(
            "superdirt() runs only in native rustel: the web app opens no socket.",
        );
    }
    let updates_group = value.get("dough").and_then(Value::as_str) == Some("update_group");
    let to_midi = match value.get("midiport") {
        Some(Value::Str(_)) => !updates_group,
        Some(Value::F64(port)) => !updates_group && port.is_finite(),
        _ => false,
    };
    if !to_midi {
        Outlet::Voice
    } else if extract_midi(value).is_some() {
        Outlet::Midi
    } else {
        Outlet::Closed("midi() has no message to send: the web app sends a note, or ccn with ccv.")
    }
}

/// Why the output an event asks for beside its voice gets no message.
pub fn unsent(value: &Value) -> Option<&'static str> {
    let asks = |name| value.get(name).is_some();
    if asks("oscport") {
        Some("osc() sends only in native rustel: the web app opens no socket.")
    } else if asks("serialport") {
        Some("serial() sends only in native rustel: the web app opens no serial port.")
    } else {
        None
    }
}

/// A control which stops its voice because it is no finite number.
struct NonFinite<'a> {
    name: &'a str,
    /// NaN in `note` or `freq`: a synth takes its default pitch, and only a
    /// sample cannot play it.
    sample_only: bool,
}

impl NonFinite<'_> {
    fn refusal(&self) -> VoiceError {
        VoiceError::InvalidControl(format!("{} must be a finite number", self.name))
    }
}

/// The voices read a value as JSON, where NaN and the infinities are null and
/// null is an absent control. So this check reads the value itself.
fn non_finite(value: &Value) -> Option<NonFinite<'_>> {
    let object = value.as_object()?;
    let number = |name| object.get(name).and_then(Value::as_f64);
    // A rest of mini-notation carries `n: NaN`.
    if number("n").is_some_and(|n| !n.is_finite()) {
        return None;
    }
    let stops = |name, sample_only| Some(NonFinite { name, sample_only });
    let other = object.iter().find(|(name, value)| {
        !matches!(*name, "note" | "freq") && value.as_f64().is_some_and(|n| !n.is_finite())
    });
    if let Some((name, _)) = other {
        return stops(name, false);
    }
    let (freq, note) = (number("freq"), number("note"));
    match freq {
        Some(freq) if freq.is_infinite() => stops("freq", false),
        // A pitch in `freq` leaves `note` unread.
        Some(freq) if freq != 0.0 && !freq.is_nan() => None,
        _ if note.is_some_and(f64::is_infinite) => stops("note", false),
        Some(freq) if freq.is_nan() => stops("freq", true),
        _ if note.is_some_and(f64::is_nan) => stops("note", true),
        _ => None,
    }
}

/// The voice of an event, or why the event has none.
pub fn voice(
    value: &Value,
    duration_secs: f64,
    target_time: f64,
    sample_rate: u32,
    cps: f64,
    samples: &dyn SampleLookup,
) -> Result<OnsetEvent, VoiceError> {
    let stopped = non_finite(value);
    if let Some(control) = stopped.as_ref().filter(|control| !control.sample_only) {
        return Err(control.refusal());
    }
    // The number of the event only labels a refusal. One number for all events
    // makes one cause one message.
    let onset = resolve_hap_value(
        value,
        0,
        duration_secs,
        target_time,
        sample_rate,
        cps,
        samples,
    )?;
    match stopped {
        Some(control) if onset.sample.is_some() => Err(control.refusal()),
        _ => Ok(onset),
    }
}
