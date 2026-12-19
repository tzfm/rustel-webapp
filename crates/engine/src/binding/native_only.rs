//! Names which run only in native rustel. The browser build has no Csound,
//! no VST3 host, no KabelSalat graph engine and no talkit voice, and the score
//! Worker opens no socket. Each name refuses with the reason, so a score
//! written for native rustel stops with a clear message, and not with
//! "is not defined".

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

pub const TABLE: &[Native] = &[
    refuse!("loadCSound", GLOBAL, "the web app has no Csound."),
    refuse!("loadCsound", GLOBAL, "the web app has no Csound."),
    refuse!("loadcsound", GLOBAL, "the web app has no Csound."),
    refuse!("loadOrc", GLOBAL, "the web app has no Csound."),
    refuse!("vst", METHOD, "the web app hosts no VST3 plugin."),
    refuse!("vsti", METHOD, "the web app hosts no VST3 plugin."),
    refuse!(
        "worklet",
        GLOBAL | METHOD,
        "the web app has no KabelSalat graph engine for K()."
    ),
    refuse!(
        "talkit",
        GLOBAL | METHOD,
        "the web app has no talkit voice."
    ),
    refuse!("websocket", GLOBAL, "the score Worker opens no socket."),
];
