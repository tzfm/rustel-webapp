//! The MIDI file import of native rustel. The host makes an instance for each file.

use std::cell::{Cell, RefCell};

use rustel_smf::{ImportOptions, SmfError, import_smf};

thread_local! {
    static FILE: Cell<Vec<u8>> = const { Cell::new(Vec::new()) };
    static REPLY: RefCell<String> = const { RefCell::new(String::new()) };
}

/// The host fills these bytes with the file before it calls `midi_import`.
#[unsafe(no_mangle)]
extern "C" fn midi_file(len: usize) -> *mut u8 {
    let mut file = vec![0; len];
    let ptr = file.as_mut_ptr();
    FILE.set(file);
    ptr
}

/// A line with the bars and the notes of the score, a line for each thing the
/// score leaves out, an empty line, and the score.
fn import(file: &[u8]) -> Result<String, SmfError> {
    let imported = import_smf(file, &ImportOptions::default())?;
    let report = &imported.report;
    let notes: usize = report.lanes.iter().map(|lane| lane.notes).sum();
    let mut reply = format!("{} {notes}\n", report.bars);
    for warning in &report.warnings {
        reply.push_str(warning);
        reply.push('\n');
    }
    reply.push('\n');
    reply.push_str(&imported.source);
    Ok(reply)
}

/// Reads the file. Returns the byte length of the reply. A negative length says
/// that the reply is the reason why the file gives no score.
#[unsafe(no_mangle)]
extern "C" fn midi_import() -> i32 {
    let (reply, sign) = match import(&FILE.take()) {
        Ok(reply) => (reply, 1),
        Err(error) => (error.to_string(), -1),
    };
    let len = reply.len() as i32 * sign;
    REPLY.set(reply);
    len
}

/// Remains valid until the next call to `midi_import`.
#[unsafe(no_mangle)]
extern "C" fn midi_reply() -> *const u8 {
    REPLY.with_borrow(|reply| reply.as_ptr())
}
