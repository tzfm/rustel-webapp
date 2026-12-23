//! Where an event plays, and why an event has no voice.
//!
//! The engine asks this module for each event it plays, and for each event of
//! the first cycle of a new score before that score replaces the one that
//! plays. The rules come from the engine repository: `plays_locally`
//! (`crates/runtime/src/render.rs`), `non_finite_control`
//! (`crates/runtime/src/hap_json.rs`) and the probe of a replacement
//! (`crates/runtime/src/session/evaluation.rs`).

use std::borrow::Cow;

use rustel_audio::{OnsetEvent, SynthSource};
use rustel_core::{
    Hap, Pattern, QueryArcOutcome, QueryLimit, State, TimeSpan, Value, take_query_callback_failure,
    take_query_contained_throw, with_callback_host,
};
use rustel_fraction::Fraction;
use rustel_voice::{
    SampleLookup, VoiceError, resolve_hap_value, resolve_voice_with_samples_detailed,
};

use crate::binding::host::HOST;
use crate::midi;
use crate::samples::{Awaited, SampleCatalog, Wanted};

/// More events than this in one cycle are not checked. The scheduler plays
/// the score in short slices, and reports the slice which is too heavy.
const CHECK_HAP_BUDGET: u64 = 50_000;

/// Characters of mini-notation which no sound name holds. Such a name comes
/// from a string that the score did not expand, and the voice tells of it.
const MINI_CHARS: &str = "~*[]<>{}!?,|@()";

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
    match midi::output(value) {
        Some(output) if !updates_group => {
            if rustel_midi::has_output(&output.controls) {
                Outlet::Midi
            } else {
                Outlet::Closed(
                    "midi() has no message to send: an event needs a note or a MIDI control, such as ccn with ccv.",
                )
            }
        }
        _ => Outlet::Voice,
    }
}

/// Why an output that an event asks for gets no message, or not all of it.
pub fn unsent(value: &Value) -> Option<Cow<'static, str>> {
    let asks = |name| value.get(name).is_some();
    if asks("oscport") {
        Some("osc() sends only in native rustel: the web app opens no socket.".into())
    } else if asks("serialport") {
        Some("serial() sends only in native rustel: the web app opens no serial port.".into())
    } else {
        midi::refused(value).map(Cow::Owned)
    }
}

/// What the voice of an event leaves out. No wave table and no live input
/// reaches the renderer, which is a module of its own.
pub fn left_out(onset: &OnsetEvent) -> Option<&'static str> {
    if matches!(onset.synth, Some(SynthSource::Input { .. })) {
        return Some(
            "s(\"in\") plays only in native rustel: the web app gives a score no audio input.",
        );
    }
    onset.controls.partials.map(|_| {
        "partials() and the n of a synth run only in native rustel: the web app plays the plain wave."
    })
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
///
/// `cycle` is the begin of the event. A tremolo and an LFO take their start
/// phase from it, so they keep their place in the music at whatever time the
/// score starts.
pub fn voice(
    value: &Value,
    duration_secs: f64,
    target_time: f64,
    cycle: f64,
    sample_rate: u32,
    cps: f64,
    samples: &dyn SampleLookup,
) -> Result<OnsetEvent, VoiceError> {
    if value.get("talkit").is_some() {
        return Err(VoiceError::InvalidControl(
            "talkit() runs only in native rustel: the web app has no talkit voice.".into(),
        ));
    }
    let stopped = non_finite(value);
    if let Some(control) = stopped.as_ref().filter(|control| !control.sample_only) {
        return Err(control.refusal());
    }
    // The number of the event only labels a refusal. One number for all events
    // makes one cause one message.
    let Some(json) = value.json_stringify() else {
        // Such a value has no voice, and this call tells what it is.
        return resolve_hap_value(
            value,
            0,
            duration_secs,
            target_time,
            sample_rate,
            cps,
            samples,
        );
    };
    let json = serde_json::from_str(&json).map_err(|error| error.to_string())?;
    let onset = resolve_voice_with_samples_detailed(
        &json,
        0,
        duration_secs,
        target_time,
        cycle,
        sample_rate,
        cps,
        samples,
    )?;
    match stopped {
        Some(control) if onset.sample.is_some() => Err(control.refusal()),
        _ => Ok(onset),
    }
}

/// Whether an event plays a voice whose sound has a name.
fn has_voice(hap: &Hap) -> bool {
    let unexpanded = |name| {
        hap.value
            .get(name)
            .and_then(Value::as_str)
            .is_some_and(|text| {
                text.contains(|c: char| c.is_whitespace() || MINI_CHARS.contains(c))
            })
    };
    // A function of the score can take the place of the sound.
    let replaced = hap
        .schedule_hooks()
        .is_some_and(|hooks| hooks.iter().any(|hook| hook.dominant));
    hap.has_onset()
        && !replaced
        && hap.value.as_object().is_some()
        && matches!(of(&hap.value), Outlet::Voice)
        && !unexpanded("n")
        && !unexpanded("s")
}

/// The voice of an event of a score which does not play yet. The time of the
/// event is no part of the check: a humanized event can start before its cycle.
fn checked_voice(
    hap: &Hap,
    sample_rate: u32,
    cps: f64,
    samples: &dyn SampleLookup,
) -> Result<OnsetEvent, VoiceError> {
    let duration_secs = hap.duration().to_f64() / cps;
    voice(
        &hap.value,
        duration_secs,
        0.0,
        0.0,
        sample_rate,
        cps,
        samples,
    )
}

/// The sounds which a score plays in the two cycles from each of `places` on.
pub fn sounds_ahead(
    pattern: &Pattern,
    places: &[Fraction],
    sample_rate: u32,
    cps: f64,
    catalog: &SampleCatalog,
) -> Vec<Wanted> {
    let samples = Awaited::new(catalog);
    for &begin in places {
        let window = State::new(TimeSpan::new(begin, begin + Fraction::from(2)));
        let queried = with_callback_host(&HOST, || {
            pattern.query_arc_outcome_with_budget(&window, CHECK_HAP_BUDGET)
        });
        // The check of the score and its playback tell of an error.
        let _ = (take_query_contained_throw(), take_query_callback_failure());
        if let Ok(QueryArcOutcome::Haps(haps)) = queried {
            for hap in haps.iter().filter(|hap| has_voice(hap)) {
                let _ = checked_voice(hap, sample_rate, cps, &samples);
            }
        }
    }
    samples.into_list()
}

/// Why a new score does not play: its first cycle throws, asks for more than
/// the engine gives, or holds a control which no voice takes. A sound that the
/// app does not have is no reason, as the rest of the score plays. `playing`
/// tells that another score plays.
pub fn first_refusal(
    pattern: &Pattern,
    playing: bool,
    sample_rate: u32,
    cps: f64,
    samples: &dyn SampleLookup,
) -> Option<String> {
    let (score, kept) = if playing {
        ("replacement", "last-good score kept")
    } else {
        ("score", "score was not installed")
    };
    let threw = |message| Some(format!("{score} query failed; {kept} ({message})"));
    let cycle = State::new(TimeSpan::new(Fraction::from(0), Fraction::from(1)));
    let queried = with_callback_host(&HOST, || {
        pattern.query_arc_outcome_with_budget(&cycle, CHECK_HAP_BUDGET)
    });
    let (contained, failed) = (take_query_contained_throw(), take_query_callback_failure());
    let haps = match queried {
        Ok(QueryArcOutcome::Haps(haps)) => haps,
        Ok(QueryArcOutcome::Thrown(message)) => return threw(message),
        Err(QueryLimit::HapBudget { .. }) => return None,
        Err(limit) => {
            return Some(format!(
                "{score} is too heavy to schedule live; {kept} ({limit})"
            ));
        }
    };
    // A callback which fails and keeps the notes stops nothing.
    if let Some(message) = contained.or(failed.filter(|_| haps.is_empty())) {
        return threw(message);
    }
    let message = haps.iter().filter(|hap| has_voice(hap)).find_map(|hap| {
        match checked_voice(hap, sample_rate, cps, samples) {
            Err(VoiceError::InvalidControl(message)) => Some(message),
            _ => None,
        }
    })?;
    Some(format!(
        "{score} contains an invalid audio control ({message}); {kept}"
    ))
}
