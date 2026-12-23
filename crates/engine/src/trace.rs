use rustel_core::{OrderedMap, Value};
use rustel_midi::{DEFAULT_CHANNEL, DEFAULT_GAIN, DEFAULT_VELOCITY};
use rustel_scheduler::{Event, ScheduleTraceEvent};

use crate::frames::onset_frame_at;

/// Hard per-turn cap so dense scores apply backpressure and never flood UI memory.
pub const MAX_TRACE_PER_TURN: usize = 128;

pub enum MidiPort<'a> {
    Str(&'a str),
    Int(i64),
}

/// The MIDI output of an event. Each number is a MIDI data byte.
pub struct MidiData<'a> {
    pub port: Option<MidiPort<'a>>,
    pub channel: u8,
    /// The note number and its velocity.
    pub note: Option<(u8, u8)>,
    /// The controller number and its value.
    pub control: Option<(u8, u8)>,
}

/// A control as a number. The booleans of `velocity(brand)` are 0 and 1.
fn number(map: &OrderedMap, name: &str) -> Option<f64> {
    match map.get(name)? {
        Value::F64(number) => Some(*number),
        Value::Bool(flag) => Some(f64::from(u8::from(*flag))),
        _ => None,
    }
}

/// Why the controller of an event sends no message.
pub fn refused_controller(value: &Value) -> Option<String> {
    let map = value.as_object()?;
    map.get("midiport").and(map.get("ccv"))?;
    let ccn = number(map, "ccn")?;
    rustel_midi::cc_number(ccn)
        .is_none()
        .then(|| rustel_midi::cc_number_refused(ccn))
}

pub fn extract_midi(value: &Value) -> Option<MidiData<'_>> {
    let Value::Object(map) = value else {
        return None;
    };
    let port_val = map.get("midiport")?;
    let port = match port_val {
        Value::Str(text) if !text.is_empty() => Some(MidiPort::Str(text)),
        Value::F64(n) if n.is_finite() => Some(MidiPort::Int(*n as i64)),
        _ => None,
    };
    let channel = number(map, "midichan")
        .filter(|channel| channel.is_finite())
        .map_or(DEFAULT_CHANNEL, |channel| {
            channel.round().clamp(1.0, 16.0) as u8
        });
    let note = match map.get("note") {
        Some(Value::F64(note)) => Some(*note),
        Some(Value::Str(name)) => rustel_core::util::note_to_midi(name, 3).ok(),
        _ => None,
    };
    let velocity = number(map, "gain").unwrap_or(DEFAULT_GAIN)
        * number(map, "velocity").unwrap_or(DEFAULT_VELOCITY);
    let note = note
        .and_then(rustel_midi::note_byte)
        .map(|note| (note, rustel_midi::velocity_byte(velocity)));
    let control = number(map, "ccn")
        .and_then(rustel_midi::cc_number)
        .zip(number(map, "ccv").map(rustel_midi::unit_byte));
    if note.is_none() && control.is_none() {
        return None;
    }
    Some(MidiData {
        port,
        channel,
        note,
        control,
    })
}

fn push_u64(out: &mut String, mut value: u64) {
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (value % 10) as u8;
        value /= 10;
        if value == 0 {
            break;
        }
    }
    // SAFETY: `buf[i..]` contains ASCII digits only.
    out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..]) });
}

fn push_i64(out: &mut String, value: i64) {
    if value < 0 {
        out.push('-');
    }
    push_u64(out, value.unsigned_abs());
}

/// Writes a frequency as a MIDI note number.
fn push_pitch(out: &mut String, hertz: f32) {
    let midi = 69.0 + 12.0 * (f64::from(hertz) * (1.0 / 440.0)).log2();
    push_fixed(out, midi, 100, 2);
}

fn push_fixed(out: &mut String, value: f64, scale: u64, digits: usize) {
    let digits = digits.min(4);
    let scaled = (value * scale as f64).round() as i64;
    if scaled < 0 {
        out.push('-');
    }
    let abs = scaled.unsigned_abs();
    push_u64(out, abs / scale);
    out.push('.');
    let mut rem = abs % scale;
    let mut buf = [b'0'; 4];
    for i in (0..digits).rev() {
        buf[i] = b'0' + (rem % 10) as u8;
        rem /= 10;
    }
    // SAFETY: `buf[..digits]` contains ASCII digits only.
    out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[..digits]) });
}

pub(crate) fn push_json_str(out: &mut String, text: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push('"');
    let bytes = text.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc = match b {
            b'"' => Some("\\\""),
            b'\\' => Some("\\\\"),
            b'\n' => Some("\\n"),
            b'\r' => Some("\\r"),
            b'\t' => Some("\\t"),
            0..=0x1f => None,
            _ => continue,
        };
        if start < i {
            out.push_str(&text[start..i]);
        }
        if let Some(s) = esc {
            out.push_str(s);
        } else {
            out.push_str("\\u00");
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0xf) as usize] as char);
        }
        start = i + 1;
    }
    if start < text.len() {
        out.push_str(&text[start..]);
    }
    out.push('"');
}

/// Encodes scheduled traces, log lines, and MIDI events into compact JSON,
/// after the traces which `out` holds. `gains` has the gain of the voice of
/// each event, or `None` for an event which plays none.
pub fn encode_turn_traces(
    traces: &[ScheduleTraceEvent],
    events: &[Event],
    gains: &[Option<f32>],
    sample_rate: u32,
    cps: f64,
    generation_base: u64,
    out: &mut String,
) {
    if !cps.is_finite() || cps <= 0.0 || (traces.is_empty() && events.is_empty()) {
        return;
    }
    let total = traces.len();
    let count = total.min(MAX_TRACE_PER_TURN);
    let est = count * 96 + 2;
    out.reserve(est);
    let mut separator = open_array(out);
    let sr = f64::from(sample_rate);
    let inv_cps = 1.0 / cps;
    let sampling = total > MAX_TRACE_PER_TURN;
    let mut ev_cursor = 0usize;
    // Bresenham accumulator emits `MAX_TRACE_PER_TURN` evenly across `[0..total)` when dense
    // so tail lanes/timestamps are never starved, while always preserving MIDI & log traces.
    let mut stride_acc = if sampling { total } else { 0 };
    for trace in traces {
        // The events stand in the order of the traces, so the next one matches.
        let is_match = |e: &Event| e.onset_id == trace.onset_id;
        let at = events[ev_cursor..]
            .iter()
            .position(is_match)
            .map(|rel| ev_cursor + rel)
            .or_else(|| events[..ev_cursor].iter().position(is_match));
        if let Some(at) = at {
            ev_cursor = at + 1;
        }
        let matched = at.map(|at| &events[at]);
        let gain = at.and_then(|at| gains.get(at).copied().flatten());
        let has_log = matched.is_some_and(|ev| ev.log_line.is_some());
        if trace.group_update && !has_log {
            continue;
        }
        let midi = matched.and_then(|ev| extract_midi(&ev.value));
        let must_keep = has_log || midi.is_some();
        if sampling && !must_keep {
            stride_acc += MAX_TRACE_PER_TURN;
            if stride_acc < total {
                continue;
            }
            stride_acc -= total;
        }
        if separator {
            out.push(',');
        }
        separator = true;
        let frame = onset_frame_at(trace.target_time, sample_rate);
        let event_inv_cps = matched
            .and_then(|ev| ev.cps)
            .filter(|c| c.is_finite() && *c > 0.0)
            .map_or(inv_cps, |c| 1.0 / c);
        let dur_secs = (trace.duration.to_f64() * event_inv_cps).max(0.01);
        let dur_frames = (dur_secs * sr).round() as u64;
        let generation = trace.generation.wrapping_add(generation_base);
        out.push_str("{\"f\":");
        push_u64(out, frame);
        out.push_str(",\"d\":");
        push_u64(out, dur_frames);
        out.push_str(",\"g\":");
        push_u64(out, generation);
        if let Some(freq) = trace.frequency_hz
            && freq.is_finite()
            && freq > 0.0
        {
            out.push_str(",\"n\":");
            push_pitch(out, freq);
        }
        if let Some(sound) = &trace.sound {
            out.push_str(",\"s\":");
            push_json_str(out, sound);
        }
        if let Some(color) = &trace.color {
            out.push_str(",\"c\":");
            push_json_str(out, color);
        }
        if let Some(label) = trace.active_label.as_deref().or(trace.label.as_deref()) {
            out.push_str(",\"l\":");
            push_json_str(out, label);
        }
        if let Some(gain) = gain.filter(|gain| gain.is_finite()) {
            out.push_str(",\"a\":");
            push_fixed(out, f64::from(gain), 1000, 3);
        }
        if trace.ui_visuals != 0 {
            let lo = trace.ui_visuals as u32;
            let hi = (trace.ui_visuals >> 32) as u32;
            out.push_str(",\"v\":");
            push_u64(out, u64::from(lo));
            if hi != 0 {
                out.push_str(",\"vh\":");
                push_u64(out, u64::from(hi));
            }
        }
        if !trace.context.is_empty() {
            out.push_str(",\"x\":[");
            for (i, &(from, to)) in trace.context.iter().take(16).enumerate() {
                if i > 0 {
                    out.push(',');
                }
                push_u64(out, from as u64);
                out.push(',');
                push_u64(out, to as u64);
            }
            out.push(']');
        }
        if let Some(lane) = trace.lane {
            out.push_str(",\"ln\":");
            push_u64(out, u64::from(lane));
        }
        if let Some(scale) = &trace.scale {
            out.push_str(",\"t\":[");
            push_u64(out, u64::from(scale.edo));
            out.push(',');
            push_pitch(out, scale.root_hz);
            for step in &scale.degree_indexes {
                out.push(',');
                push_u64(out, u64::from(*step));
            }
            out.push(']');
        }
        if let Some(ev) = matched {
            if let Some(log) = &ev.log_line {
                out.push_str(",\"log\":");
                push_json_str(out, log);
            }
            if let Some(midi) = midi {
                out.push_str(",\"m\":{\"ch\":");
                push_u64(out, u64::from(midi.channel));
                if let Some(port) = midi.port {
                    out.push_str(",\"p\":");
                    match port {
                        MidiPort::Str(text) => push_json_str(out, text),
                        MidiPort::Int(num) => {
                            out.push('"');
                            push_i64(out, num);
                            out.push('"');
                        }
                    }
                }
                for (name, bytes) in [("n", midi.note), ("cc", midi.control)] {
                    if let Some((number, value)) = bytes {
                        out.push_str(",\"");
                        out.push_str(name);
                        out.push_str("\":[");
                        push_u64(out, u64::from(number));
                        out.push(',');
                        push_u64(out, u64::from(value));
                        out.push(']');
                    }
                }
                out.push('}');
            }
        }
        out.push('}');
    }
    out.push(']');
}

/// Opens the JSON array in `out` for more traces, and says whether it holds
/// any, so that the next one needs a comma.
fn open_array(out: &mut String) -> bool {
    match out.pop() {
        Some(_) => out.len() > 1,
        None => {
            out.push('[');
            false
        }
    }
}

/// Appends a single runtime diagnostic log trace onto `out`, preserving valid JSON array framing.
pub(crate) fn append_log_trace(out: &mut String, frame: u64, generation: u64, message: &str) {
    if open_array(out) {
        out.push(',');
    }
    out.push_str("{\"f\":");
    push_u64(out, frame);
    out.push_str(",\"d\":0,\"g\":");
    push_u64(out, generation);
    out.push_str(",\"log\":");
    push_json_str(out, message);
    out.push_str("}]");
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustel_core::OrderedMap;

    #[test]
    fn extract_midi_borrows_string_and_numeric_ports_without_allocation() {
        let mut str_map = OrderedMap::new();
        str_map.insert("midiport".into(), Value::Str("IAC Bus 1".into()));
        str_map.insert("midichan".into(), Value::F64(3.0));
        str_map.insert("note".into(), Value::F64(60.0));
        str_map.insert("velocity".into(), Value::F64(0.75));
        str_map.insert("ccn".into(), Value::F64(200.0));
        str_map.insert("ccv".into(), Value::F64(1.0));
        let str_val = Value::Object(str_map);
        let midi = extract_midi(&str_val).expect("midi data");
        assert!(matches!(midi.port, Some(MidiPort::Str("IAC Bus 1"))));
        assert_eq!(midi.channel, 3);
        assert_eq!(midi.note, Some((60, 95)));
        assert_eq!(midi.control, None, "200 is no controller number");
        assert!(refused_controller(&str_val).is_some());

        let mut int_map = OrderedMap::new();
        int_map.insert("midiport".into(), Value::F64(2.0));
        int_map.insert("ccn".into(), Value::F64(74.0));
        int_map.insert("ccv".into(), Value::F64(1.5));
        let int_val = Value::Object(int_map);
        let midi_int = extract_midi(&int_val).expect("numeric port midi data");
        assert!(matches!(midi_int.port, Some(MidiPort::Int(2))));
        assert_eq!(midi_int.control, Some((74, 127)));
        assert!(refused_controller(&int_val).is_none());

        assert!(extract_midi(&Value::Object(OrderedMap::new())).is_none());
    }

    #[test]
    fn push_fixed_and_i64_format_accurately() {
        let mut out = String::new();
        push_fixed(&mut out, 60.25, 100, 2);
        out.push('|');
        push_fixed(&mut out, -0.125, 1000, 3);
        out.push('|');
        push_fixed(&mut out, 0.0004, 10_000, 4);
        out.push('|');
        push_i64(&mut out, -42);
        out.push('|');
        push_i64(&mut out, 0);
        assert_eq!(out, "60.25|-0.125|0.0004|-42|0");
    }

    #[test]
    fn dense_turns_stride_sample_evenly_and_preserve_midi_and_logs() {
        use rustel_fraction::Fraction;
        use std::sync::Arc;

        let zero = Fraction::new(0, 1);
        let dur = Fraction::new(1, 16);
        let mut traces = Vec::with_capacity(300);
        let mut events = Vec::with_capacity(300);
        for i in 0..300u64 {
            let t = i as f64 * 0.001;
            traces.push(ScheduleTraceEvent {
                onset_id: i + 1,
                generation: 1,
                whole_begin: zero,
                whole_end: dur,
                part_begin: zero,
                part_end: dur,
                duration: dur,
                target_time: t,
                value_show: None,
                color: None,
                label: None,
                active_label: None,
                theme: None,
                group_update: false,
                scale: None,
                frequency_hz: Some(440.0),
                gain: None,
                sample: None,
                lane: Some((i % 6) as u32),
                sound: Some(if i < 200 { "sawtooth" } else { "hh" }.into()),
                ui_visuals: 0,
                score_part: None,
                context: Vec::new(),
            });
            let mut map = OrderedMap::new();
            if i == 240 {
                map.insert("midiport".into(), Value::Str("IAC".into()));
                map.insert("note".into(), Value::F64(64.0));
            }
            events.push(Event {
                onset_id: i + 1,
                generation: 1,
                whole_begin: zero,
                whole_end: dur,
                duration: dur,
                target_time: t,
                cps: None,
                value_show: Arc::<str>::from(""),
                value: Value::Object(map),
                live_controls: [0; 4],
                ui_visuals: 0,
                log_line: (i == 285).then(|| Arc::<str>::from("tail log line")),
                schedule_hooks: None,
                hook_hap: None,
                is_part_update: false,
            });
        }

        let mut json = String::new();
        encode_turn_traces(&traces, &events, &[], 48_000, 0.5, 0, &mut json);
        assert!(json.starts_with('[') && json.ends_with(']'));
        // Tail lane (`hh` at index >= 200) must be represented, not truncated past index 127.
        assert!(json.contains("\"s\":\"hh\""), "tail lane was starved");
        // MIDI at index 240 and log at index 285 must ALWAYS be preserved.
        assert!(
            json.contains("\"p\":\"IAC\""),
            "MIDI trace past cap was dropped"
        );
        assert!(
            json.contains("\"log\":\"tail log line\""),
            "log trace past cap was dropped"
        );
        let obj_count = json.matches("\"f\":").count();
        assert!(
            (MAX_TRACE_PER_TURN..=MAX_TRACE_PER_TURN + 2).contains(&obj_count),
            "expected ~{MAX_TRACE_PER_TURN} sampled traces, got {obj_count}"
        );
    }

    #[test]
    fn append_log_trace_omits_leading_comma_on_empty_array_and_uses_event_cps() {
        use rustel_fraction::Fraction;
        use std::sync::Arc;

        let mut empty = String::from("[]");
        append_log_trace(&mut empty, 12, 3, "boom");
        assert_eq!(empty, "[{\"f\":12,\"d\":0,\"g\":3,\"log\":\"boom\"}]");
        append_log_trace(&mut empty, 24, 3, "next");
        assert_eq!(
            empty,
            "[{\"f\":12,\"d\":0,\"g\":3,\"log\":\"boom\"},{\"f\":24,\"d\":0,\"g\":3,\"log\":\"next\"}]"
        );

        let zero = Fraction::new(0, 1);
        let one = Fraction::new(1, 1);
        let traces = [ScheduleTraceEvent {
            onset_id: 1,
            generation: 1,
            whole_begin: zero,
            whole_end: one,
            part_begin: zero,
            part_end: one,
            duration: one,
            target_time: 0.0,
            value_show: None,
            color: None,
            label: None,
            active_label: None,
            theme: None,
            group_update: false,
            scale: Some(rustel_scheduler::TraceEdoScale {
                edo: 19,
                root_hz: 261.6256,
                degree_indexes: vec![0, 3, 6],
                interval_labels: Vec::new(),
            }),
            frequency_hz: Some(440.0),
            gain: None,
            sample: None,
            lane: None,
            sound: None,
            ui_visuals: 0,
            score_part: None,
            context: Vec::new(),
        }];
        let events = [Event {
            onset_id: 1,
            generation: 1,
            whole_begin: zero,
            whole_end: one,
            duration: one,
            target_time: 0.0,
            cps: Some(2.0),
            value_show: Arc::<str>::from(""),
            value: Value::Object(OrderedMap::new()),
            live_controls: [0; 4],
            ui_visuals: 0,
            log_line: None,
            schedule_hooks: None,
            hook_hap: None,
            is_part_update: false,
        }];
        let mut json = String::new();
        encode_turn_traces(&traces, &events, &[Some(0.4)], 48_000, 0.5, 0, &mut json);
        assert!(json.contains("\"a\":0.400"), "got {json}");
        // One cycle at event cps 2.0 is 0.5 s = 24000 frames, not 96000 at session cps 0.5.
        assert!(json.contains("\"d\":24000"), "got {json}");
        assert!(json.contains("\"t\":[19,60.00,0,3,6]"), "got {json}");
    }
}
