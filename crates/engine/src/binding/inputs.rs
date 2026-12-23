//! What a player does by hand. `midin()` and `midikeys()` read the controls
//! and the keys of a MIDI device, and `gamepad()` reads a pad. The page tells
//! the engine of each move.
//!
//! Source: `install/compat/midi.rs`, `install/compat/gamepad.rs`.

use std::cell::RefCell;
use std::sync::Arc;

use rustel_core::gamepad::{BUTTON_NAMES, BUTTONS, MAX_PADS, Pad, button_index, pad};
use rustel_core::midi_in::{InputPort, MAX_INPUT_PORTS, MAX_INPUT_SELECTOR_BYTES, now_nanos};
use rustel_core::value::PatternValue;
use rustel_core::{OrderedMap, Pattern, Value, pure};
use rustel_midi::port_for_selector;

use crate::binding::install::GLOBAL;
use crate::binding::natives::{Call, Native, Phase, ValueNative, js_number};
use crate::binding::reify::reify_bridged;
use crate::binding::state::log_once;
use crate::binding::tape::Arg;
use crate::requery::{CONTROL_SECS, KEY_SECS};

/// The inputs of the score that plays, and of the score that takes its place.
const MAX_PORTS: usize = 2 * MAX_INPUT_PORTS;

thread_local! {
    /// The MIDI inputs that the scores name. A score which runs again finds
    /// its input with the last value of each control.
    static PORTS: RefCell<Vec<Arc<InputPort>>> = const { RefCell::new(Vec::new()) };
}

/// The input that a selector names, a new one for a new selector.
fn port(selector: &Arg) -> Result<Arc<InputPort>, String> {
    let selector = selector.as_str().unwrap_or_default();
    PORTS.with_borrow_mut(|ports| {
        if let Some(port) = ports.iter().find(|port| port.selector == selector) {
            return Ok(Arc::clone(port));
        }
        if ports.len() == MAX_PORTS {
            let idle = ports.iter().position(|port| !is_read(port));
            ports.remove(idle.ok_or("at most 8 MIDI inputs may be named by one score")?);
        }
        let port = Arc::new(InputPort::new(selector.to_owned()));
        ports.push(Arc::clone(&port));
        Ok(port)
    })
}

/// Whether a pattern reads the input.
fn is_read(port: &Arc<InputPort>) -> bool {
    Arc::strong_count(port) > 1
}

/// Sets the clock that stamps a key or a button and that tells its age. It
/// counts the frames of the renderer.
pub fn set_clock(frame: u64, sample_rate: u32) {
    let nanos = (frame as f64 / f64::from(sample_rate) * 1e9) as u64;
    #[cfg(target_arch = "wasm32")]
    rustel_core::input_clock::set_now_nanos(nanos);
    // A test on the host runs on the clock of its process.
    #[cfg(not(target_arch = "wasm32"))]
    let _ = nanos;
}

/// The names of the inputs, one on each line, without their marks.
pub fn names(lines: &str) -> Vec<String> {
    let plain = |line: &str| line.trim_start_matches('\t').to_owned();
    lines.lines().map(plain).collect()
}

/// Takes a message of the MIDI input at `device` in `names`. When that moves
/// something in the score, the answer is how long the move waits for the next.
pub fn hear(names: &[String], device: usize, message: [u8; 3]) -> Option<f64> {
    let [status, first, second] = message;
    let channel = (status & 0x0f) + 1;
    PORTS.with_borrow(|ports| {
        let mut waits = None;
        for port in ports {
            if port_for_selector(&port.selector, names) != Some(device) {
                continue;
            }
            match status >> 4 {
                0x9 if second > 0 => {
                    port.observe_note_on(now_nanos(), channel, first, second);
                    if is_read(port) {
                        waits = Some(KEY_SECS);
                    }
                }
                0xb => {
                    let value = || port.read_cc(i32::from(first), i32::from(channel));
                    let was = value();
                    port.observe_control_change(channel, first, second);
                    if is_read(port) && value() != was {
                        waits = Some(CONTROL_SECS);
                    }
                }
                _ => {}
            }
        }
        waits
    })
}

/// Logs each input that the score reads and that gives it nothing. A tab in
/// front of a name in `lines` marks an input that is off.
pub fn check(lines: &str) {
    let names = names(lines);
    PORTS.with_borrow(|ports| {
        for port in ports.iter().filter(|port| is_read(port)) {
            let found = port_for_selector(&port.selector, &names)
                .and_then(|index| Some((names.get(index)?, lines.lines().nth(index)?)));
            if let Some((name, line)) = found {
                if name != line {
                    log_once(format!(
                        "[midi] {name} is not enabled for MIDI in. Switch it on in the devices panel."
                    ));
                }
            } else {
                let available = if names.is_empty() {
                    "none".to_owned()
                } else {
                    names.join(", ")
                };
                log_once(format!(
                    "[midi] MIDI input \"{}\" not found; available: {available}",
                    port.selector
                ));
            }
        }
    });
}

fn each_port(run: impl Fn(&InputPort)) {
    PORTS.with_borrow(|ports| ports.iter().for_each(|port| run(port)));
}

/// Forgets each key: a score which starts plays only the keys to come.
pub fn clear_keys() {
    each_port(InputPort::clear_keys);
}

/// Leaves the keys that sound before `cycle` to the score that goes there.
pub fn retire_keys(cycle: f64) {
    each_port(|port| port.retire_key_backlog(cycle));
}

/// Lets the next query place again each key that sounds from `cycle` on: the
/// renderer drops what it holds from there.
pub fn replay_keys_from(cycle: f64) {
    each_port(|port| port.keys.forget_placements_from(cycle));
}

/// Moves a part of a pad: `0 3` is button 3 of the first pad, and the axes of
/// the sticks come after the buttons. Returns whether the value is a new one.
pub fn move_pad(part: &str, value: f64) -> bool {
    let mut numbers = part.split(' ').map(|number| number.parse().ok());
    let (Some(Some(index)), Some(Some(part))) = (numbers.next(), numbers.next()) else {
        return false;
    };
    let Some(pad) = pad(index) else { return false };
    let axis = usize::checked_sub(part, BUTTONS);
    let read = || axis.map_or_else(|| pad.button(part), |axis| pad.axis(axis));
    let was = read();
    match axis {
        Some(axis) => pad.set_axis(axis, value as f32),
        None => pad.set_button(part, value as f32),
    }
    read() != was
}

/// A pattern of what `read` gives at each query. No cache keeps its value.
fn reading(read: impl Fn() -> f64 + Send + Sync + 'static) -> Pattern {
    pure(Value::F64(1.0))
        .fmap(move |_| Value::F64(read()))
        .mark_volatile()
}

/// The device that `midin(input)` or `midikeys(input)` names, as a text. The
/// first argument is the name of the function.
fn selector(args: &[Arg]) -> Result<Value, String> {
    let function = args.first().and_then(Arg::as_str).unwrap_or_default();
    let selector = match args.get(1) {
        None | Some(Arg::Undefined) => "0".to_owned(),
        Some(Arg::Num(index)) => index.to_string(),
        Some(Arg::Str(name)) => name.clone(),
        Some(_) => {
            return Err(format!(
                "{function}() needs a device name in SINGLE quotes - {function}('Bass Station') - or an index, {function}(0). Double quotes are parsed as mini-notation before {function}() sees them, so the name never arrives. The MIDI panel lists what is plugged in."
            ));
        }
    };
    if selector.len() > MAX_INPUT_SELECTOR_BYTES {
        return Err(format!(
            "a MIDI input selector may contain at most {MAX_INPUT_SELECTOR_BYTES} UTF-8 bytes"
        ));
    }
    Ok(Value::Str(selector.into()))
}

/// `cc(number, channel)` of an input. Without a channel it reads any channel,
/// which is channel 0 here. A number which no control has reads 0.
fn control(call: &Call) -> Result<Pattern, String> {
    let channel = match call.arg(2) {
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
    let number = match call.arg(1) {
        Arg::Undefined => 0.0,
        number => js_number(number),
    };
    let number = if number.is_finite() {
        number as i32
    } else {
        -1
    };
    let port = port(call.arg(0))?;
    Ok(reading(move || port.read_cc(number, channel as i32)))
}

/// `keys(length)` of an input: a note for each key, half a cycle long when the
/// call has no length.
fn keys(call: &Call) -> Result<Pattern, String> {
    let lengths = match call.arg(1) {
        Arg::Undefined => pure(Value::F64(0.5)),
        lengths => reify_bridged(lengths)?,
    };
    Ok(rustel_core::midi_keys(lengths, port(call.arg(0))?))
}

/// The pad that `gamepad(index)` names: the first one without a number.
fn pad_of(index: &Arg) -> Result<&'static Pad, String> {
    let index = js_number(index);
    let index = if index.is_finite() {
        index.max(0.0) as usize
    } else {
        0
    };
    pad(index).ok_or_else(|| {
        format!(
            "gamepad({index}): at most {MAX_PADS} pads, gamepad(0) to gamepad({})",
            MAX_PADS - 1
        )
    })
}

/// `Up` from `up`, for `tglUp`.
fn capitalised(name: &str) -> String {
    let mut name = name.to_owned();
    if let Some(first) = name.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    name
}

/// `gamepad(index)`: a pattern for each name of a button, of its toggle after
/// `tgl`, and of a stick. A stick goes from 0 to 1, and from -1 to 1 before
/// `_2`.
fn readings(args: &[Arg]) -> Result<Value, String> {
    let pad = pad_of(args.first().unwrap_or(&Arg::Undefined))?;
    let mut all = OrderedMap::new();
    let mut add = |name: String, pattern: &Pattern| {
        let value = Value::Pattern(Box::new(PatternValue::new(0, pattern.clone())));
        all.insert(name, value);
    };
    for (names, button) in BUTTON_NAMES {
        let button = usize::from(*button);
        let held = reading(move || pad.button(button));
        let toggle = reading(move || pad.toggle(button));
        for name in *names {
            let upper = name.to_ascii_uppercase();
            add((*name).to_owned(), &held);
            add(format!("tgl{}", capitalised(name)), &toggle);
            add(format!("tgl{upper}"), &toggle);
            add(upper, &held);
        }
    }
    for (axis, name) in ["x1", "y1", "x2", "y2"].into_iter().enumerate() {
        add(
            name.to_owned(),
            &reading(move || (pad.axis(axis) + 1.0) / 2.0),
        );
        add(format!("{name}_2"), &reading(move || pad.axis(axis)));
    }
    Ok(Value::Object(all))
}

/// `btnSequence(buttons)` of a pad: 1 when the last presses were these.
fn sequence(call: &Call) -> Result<Pattern, String> {
    let pad = pad_of(call.arg(0))?;
    let names: Vec<String> = match call.arg(1) {
        Arg::Str(letters) => letters.chars().map(String::from).collect(),
        Arg::List(names) => names
            .iter()
            .map(|name| name.as_str().unwrap_or_default().to_owned())
            .collect(),
        _ => return Err(
            "btnSequence() takes the buttons as letters, 'dra', or names, ['down', 'right', 'a']"
                .into(),
        ),
    };
    if names.is_empty() {
        return Err("btnSequence() needs at least one button".into());
    }
    let buttons = names.iter().map(|name| {
        button_index(name).ok_or_else(|| {
            format!("btnSequence(): no button is called '{name}' - a b x y lb rb lt rt back start l3 r3 up down left right, or u d l r")
        })
    });
    let buttons = buttons.collect::<Result<Vec<u8>, String>>()?;
    Ok(reading(move || pad.sequence(&buttons)))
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

/// The host hands the device or the pad first.
pub const TABLE: &[Native] = &[
    native!("host cc", 3, control),
    native!("host keys", 2, keys),
    native!("host sequence", 2, sequence),
];

pub const VALUES: &[ValueNative] = &[
    ValueNative {
        name: "host input",
        surface: GLOBAL,
        length: 2,
        run: selector,
    },
    ValueNative {
        name: "host pad",
        surface: GLOBAL,
        length: 1,
        run: readings,
    },
];
