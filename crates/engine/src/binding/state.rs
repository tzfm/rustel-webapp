//! The state of the module: one tape, one atom table, one pattern table.
//!
//! Each piece sits in its own cell so a borrow never spans a call to the
//! host. A callback re-enters the exports, and a borrow held across the
//! import would panic there.

use crate::binding::table::Table;
use crate::binding::tape::{Atoms, Cell};
use rustel_core::Pattern;
use rustel_core::voicings::{chord_lookup, take_unknown_chords};
use std::cell::{Cell as Slot, RefCell};
use std::collections::HashSet;

/// Tape size in cells: 256 KiB. A larger value fails its call.
pub const TAPE_CELLS: usize = 16_384;

/// The most lines which wait for the log, and the most that one score logs
/// one time.
const MAX_LINES: usize = 64;

thread_local! {
    pub static TAPE: RefCell<Vec<Cell>> = RefCell::new(vec![Cell::default(); TAPE_CELLS]);
    pub static ATOMS: RefCell<Atoms> = RefCell::new(Atoms::default());
    pub static TABLE: RefCell<Table> = RefCell::new(Table::default());
    /// Text in transit: a new atom in either direction, an error, hap lines.
    pub static SCRATCH: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    /// Why the last failed call failed.
    pub static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
    /// How many callbacks are live on the stack of the host.
    pub static DEPTH: Slot<u32> = const { Slot::new(0) };
    /// The cycle that plays, for `getTime()`. 0 while nothing plays.
    pub static CYCLE: Slot<f64> = const { Slot::new(0.0) };
    /// How many `print` calls the score has made.
    pub static PRINTS: Slot<u32> = const { Slot::new(0) };
    static LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    static LOGGED: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
    /// How many lines were in the log as the score began.
    static BEFORE: Slot<usize> = const { Slot::new(0) };
}

/// A line for the log of the page. The next turn which plays takes the line.
pub fn log(line: String) {
    LOG.with_borrow_mut(|lines| {
        if lines.len() < MAX_LINES {
            lines.push(line);
        }
    });
}

/// A line which every event would repeat. A score logs such a line one time.
pub fn log_once(line: String) {
    let is_new = LOGGED.with_borrow_mut(|said| said.len() < MAX_LINES && said.insert(line.clone()));
    if is_new {
        log(line);
    }
}

/// The lines since the last call. A chord which the engine could not voice
/// plays nothing, so it gets a line too.
pub fn take_log() -> Vec<String> {
    for chord in take_unknown_chords() {
        let reason = chord_lookup(&chord, None)
            .err()
            .unwrap_or_else(|| format!("cannot voice chord \"{chord}\""));
        log_once(format!("[query error] {reason}"));
    }
    LOG.take()
}

/// Start a score: its lines count anew.
pub fn begin_score() {
    LOGGED.with_borrow_mut(HashSet::clear);
    BEFORE.set(LOG.with_borrow(Vec::len));
    PRINTS.set(0);
}

/// Drop the lines of the score so far: it ran before, and logged them then.
pub fn forget_log() {
    LOG.with_borrow_mut(|lines| lines.truncate(BEFORE.get()));
}

/// A clone of a pattern of the table.
pub fn pattern(handle: u32) -> Option<Pattern> {
    TABLE.with_borrow(|table| table.get(handle))
}

/// Keep a pattern and return its handle.
pub fn keep(pattern: Pattern) -> u32 {
    TABLE.with_borrow_mut(|table| table.insert(pattern))
}

/// Copy text into the scratch buffer. Returns its byte length.
pub fn fill_scratch(text: &[u8]) -> u32 {
    SCRATCH.with_borrow_mut(|scratch| {
        scratch.clear();
        scratch.extend_from_slice(text);
        text.len() as u32
    })
}

/// Keep the message of a failed call for `bind_last_error`.
pub fn fail(message: String) -> u32 {
    LAST_ERROR.with_borrow_mut(|last| *last = message);
    u32::MAX
}
