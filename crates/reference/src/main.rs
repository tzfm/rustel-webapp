//! Prints what rustel documents, as JSON for `scripts/reference.ts`. The tables come from the
//! crates and not from their text, where a macro or a function can write an entry.

use rustel_audio::DISTORTION_ALGORITHMS;
use rustel_core::controls_generated::{CONTROLS, visible_reference_entries};
use rustel_core::reference::{REFERENCE_NUMBERS, ReferenceEntry};
use rustel_core::register::default_registry;
use rustel_voice::SOUND_REFERENCE;
use serde_json::{Map, Value, json};
use studio::painter::{self, PAINTER_TERMINAL};

/// The part of native Studio that `build.rs` finds.
#[allow(dead_code)]
mod studio {
    include!(concat!(env!("OUT_DIR"), "/studio.rs"));
}

fn table<'a>(entries: impl Iterator<Item = &'a ReferenceEntry>) -> Vec<Value> {
    let documented = entries.filter(|entry| !entry.deprecated);
    documented.map(entry).collect()
}

fn entry(entry: &ReferenceEntry) -> Value {
    let params = entry.params.iter().map(
        |param| json!({ "name": param.name, "type": param.r#type, "desc": param.description }),
    );
    json!({
        "name": entry.name,
        "synonyms": entry.synonyms,
        "summary": entry.summary,
        "description": entry.description,
        "paramDocs": params.collect::<Value>(),
        "examples": entry.examples,
        "tags": entry.tags,
        "noAutocomplete": entry.no_autocomplete,
    })
}

/// How many of its first arguments each function reads as patterns. A number there can move while
/// the score plays.
fn patterns() -> Map<String, Value> {
    let registry = rustel_ext::default_registry();
    // The last argument is the pattern itself.
    let functions = registry.names().into_iter().filter_map(|name| {
        let function = registry.get(name).filter(|function| function.patternify)?;
        Some((name.to_owned(), function.arity.saturating_sub(1).into()))
    });
    let waveshapers = DISTORTION_ALGORITHMS.map(|name| (name.to_owned(), 1.into()));
    functions.chain(waveshapers).collect()
}

fn main() {
    // Of two entries with one name, native rustel shows the first in this order.
    let functions = [
        table(rustel_jsruntime::reference_entries()),
        table(rustel_ext::reference_entries()),
        table(visible_reference_entries()),
        table(default_registry().visible_reference_entries()),
    ];
    // The first name sets the control. The names after it are what a compound value fills.
    let controls = CONTROLS
        .iter()
        .flat_map(|row| row.names.iter().take(1).chain(row.aliases));
    let numbers = REFERENCE_NUMBERS
        .iter()
        .chain(rustel_ext::reference_numbers());
    let travels = numbers.map(|number| {
        json!({
            "entry": number.entry,
            "parameter": number.parameter,
            "travel": [number.min, number.max, number.step],
        })
    });
    let options = PAINTER_TERMINAL.iter().flat_map(|terminal| {
        let painter = terminal.painter;
        let notes = terminal.options.iter();
        let ignored = notes.filter(|(_, note)| note.starts_with("ignored"));
        let numbers = terminal.numbers.iter().map(move |number| {
            json!({
                "painter": painter,
                "option": number.option,
                "number": [number.default, number.min, number.max],
            })
        });
        ignored
            .map(move |(option, _)| json!({ "painter": painter, "option": option }))
            .chain(numbers)
    });
    let tables = json!({
        "functions": functions.concat(),
        "painters": table(painter::REFERENCE_ENTRIES.iter()),
        "hydra": table(rustel_jsruntime::hydra_reference_entries()),
        "sounds": table(SOUND_REFERENCE.iter()),
        "controls": controls.copied().collect::<Value>(),
        "patterns": patterns(),
        "travels": travels.collect::<Value>(),
        "painterOptions": options.collect::<Value>(),
    });
    println!("{tables}");
}
