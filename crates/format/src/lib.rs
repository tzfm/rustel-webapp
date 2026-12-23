//! The score formatter of native rustel, and its copy of a score with the prebakes. The host makes
//! an instance for each run.
//!
//! The page counts a score in UTF-16 units, so the ranges here do too.

mod prebakes;

use std::cell::{Cell, RefCell};

use rustel_transpiler::{
    ChainStyle, DEFAULT_INDENT_WIDTH, DEFAULT_LINE_WIDTH, FormatOptions, LaneSpacing,
    ParseDiagnostic, format_selection, on_caller_stack,
};

thread_local! {
    static INPUT: Cell<Vec<u8>> = const { Cell::new(Vec::new()) };
    static REPLY: RefCell<String> = const { RefCell::new(String::new()) };
}

/// The host fills these bytes before it calls `run` or `copy`. For `run`, the
/// first line holds the start and the end of the range, the spaces of an indent
/// or `tabs`, the width of a line, and the keys of `ChainStyle` and
/// `LaneSpacing`. The score follows.
#[unsafe(no_mangle)]
extern "C" fn input(len: usize) -> *mut u8 {
    let mut input = vec![0; len];
    let ptr = input.as_mut_ptr();
    INPUT.set(input);
    ptr
}

fn take_input() -> String {
    String::from_utf8(INPUT.take()).unwrap_or_default()
}

fn byte_offset(score: &str, units: usize) -> usize {
    let mut before = 0;
    let after = score.char_indices().find(|(_, ch)| {
        let here = before >= units;
        before += ch.len_utf16();
        here
    });
    after.map_or(score.len(), |(offset, _)| offset)
}

/// A line with the range that changes, and its new text. Empty when the range
/// holds no code.
fn format(input: &str) -> Result<String, ParseDiagnostic> {
    let (line, score) = input.split_once('\n').unwrap_or_default();
    let mut words = line.split(' ');
    let mut word = || words.next().unwrap_or_default();
    let mut offset = || byte_offset(score, word().parse().unwrap_or_default());
    let range = offset()..offset();
    let indent = word();
    let options = FormatOptions {
        use_tabs: indent == "tabs",
        indent_width: indent.parse().unwrap_or(DEFAULT_INDENT_WIDTH),
        line_width: word().parse().unwrap_or(DEFAULT_LINE_WIDTH),
        chain_style: ChainStyle::parse(word()).unwrap_or_default(),
        blank_lines_between_lanes: LaneSpacing::parse(word()).unwrap_or_default(),
        ..FormatOptions::default()
    };
    let Some(edit) = on_caller_stack(|| format_selection(score, range, &options))? else {
        return Ok(String::new());
    };
    let units = |offset: usize| score[..offset].encode_utf16().count();
    let (from, to) = (units(edit.range.start), units(edit.range.end));
    Ok(format!("{from} {to}\n{}", edit.replacement))
}

/// Formats the statements that the range touches, or the whole score for its
/// whole range. Returns the byte length of the reply. A negative length says
/// that the reply is the reason why the score cannot be formatted.
#[unsafe(no_mangle)]
extern "C" fn run() -> i32 {
    let (reply, sign) = match format(&take_input()) {
        Ok(reply) => (reply, 1),
        Err(diagnostic) => (diagnostic.message, -1),
    };
    let len = reply.len() as i32 * sign;
    REPLY.set(reply);
    len
}

/// Puts what a score uses from its prebakes in front of it. Returns the byte
/// length of the reply.
#[unsafe(no_mangle)]
extern "C" fn copy() -> i32 {
    let reply = on_caller_stack(|| prebakes::copy(&take_input()));
    let len = reply.len() as i32;
    REPLY.set(reply);
    len
}

/// Remains valid until the next call to `run` or `copy`.
#[unsafe(no_mangle)]
extern "C" fn reply() -> *const u8 {
    REPLY.with_borrow(|reply| reply.as_ptr())
}
