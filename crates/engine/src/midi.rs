//! The MIDI file import of native rustel, as JSON for the page.

use std::fmt::Write as _;

use rustel_smf::{ImportOptions, SmfError, import_smf};

use crate::trace::push_json_str;

/// The score of a MIDI file, its length, and a warning for each thing the score leaves out.
pub fn import_json(bytes: &[u8]) -> Result<String, SmfError> {
    let imported = import_smf(bytes, &ImportOptions::default())?;
    let report = &imported.report;
    let notes: usize = report.lanes.iter().map(|lane| lane.notes).sum();
    let mut out = String::from("{\"source\":");
    push_json_str(&mut out, &imported.source);
    let _ = write!(
        out,
        ",\"bars\":{},\"notes\":{notes},\"warnings\":[",
        report.bars
    );
    for (at, warning) in report.warnings.iter().enumerate() {
        if at > 0 {
            out.push(',');
        }
        push_json_str(&mut out, warning);
    }
    out.push_str("]}");
    Ok(out)
}
