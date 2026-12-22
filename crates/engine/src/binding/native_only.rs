//! Names which run only in native rustel. The browser build has no Csound,
//! no SuperCollider, no VST3 host, no KabelSalat graph engine and no talkit
//! voice. It reads no SoundFont 2 file, no key of a MIDI device and no
//! gamepad, and the score Worker opens no socket. Each name refuses with the
//! reason, so a score written for native rustel stops with a clear message,
//! and not with "is not defined".

use crate::binding::install::{GLOBAL, METHOD};
use crate::binding::natives::{Call, Native, Phase};
use rustel_core::Pattern;

macro_rules! refuse {
    ($name:literal, $surface:expr, $reason:literal) => {
        Native {
            name: $name,
            surface: $surface,
            length: 1,
            phase: Phase::Late,
            run: |_: &Call| -> Result<Pattern, String> {
                Err(concat!($name, "() runs only in native rustel: ", $reason).into())
            },
        }
    };
}

const BOTH: u32 = GLOBAL | METHOD;

pub const TABLE: &[Native] = &[
    refuse!("csound", BOTH, "the web app has no Csound."),
    refuse!("csoundm", BOTH, "the web app has no Csound."),
    refuse!("loadCSound", GLOBAL, "the web app has no Csound."),
    refuse!("loadCsound", GLOBAL, "the web app has no Csound."),
    refuse!("loadcsound", GLOBAL, "the web app has no Csound."),
    refuse!("loadOrc", GLOBAL, "the web app has no Csound."),
    refuse!("scsynth", BOTH, "the web app has no SuperCollider."),
    refuse!("scd", GLOBAL, "the web app has no SuperCollider."),
    refuse!("supercollider", GLOBAL, "the web app has no SuperCollider."),
    refuse!(
        "loadSuperCollider",
        GLOBAL,
        "the web app has no SuperCollider."
    ),
    refuse!("vst", BOTH, "the web app hosts no VST3 plugin."),
    refuse!("vsti", BOTH, "the web app hosts no VST3 plugin."),
    refuse!(
        "worklet",
        BOTH,
        "the web app has no KabelSalat graph engine for K()."
    ),
    refuse!("talkit", BOTH, "the web app has no talkit voice."),
    refuse!("speak", BOTH, "the web app has no talkit voice."),
    refuse!("loadSoundfont", GLOBAL, "the web app reads no .sf2 file."),
    refuse!(
        "midikeys",
        GLOBAL,
        "the web app reads the controls of a MIDI device, and not its keys."
    ),
    refuse!("gamepad", GLOBAL, "the web app reads no gamepad."),
    refuse!("websocket", GLOBAL, "the score Worker opens no socket."),
    refuse!("mqtt", METHOD, "the score Worker opens no socket."),
    refuse!("robot", METHOD, "the score Worker opens no socket."),
];
