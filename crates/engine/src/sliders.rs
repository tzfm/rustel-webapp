use std::cell::RefCell;
use std::fmt::Write as _;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};

use rustel_core::host_value::{HeldKeys, Pointer};
use rustel_core::settings::set_held_keys;
use rustel_core::{OrderedMap, Pattern, Value, pure};

use crate::binding::inputs;
use crate::trace::push_json_str;

const SLIDER_REF_BASE: usize = 1 << 29;
const MAX_SLIDERS: usize = 256;
static NEXT_BINDING: AtomicU64 = AtomicU64::new(1);

/// Where the pointer is on the page, for `mousex` and `mousey`.
pub static POINTER: LazyLock<Pointer> = LazyLock::new(Pointer::default);
/// The keys that the player holds, for `whenKey` and `keyDown`.
static KEYS: LazyLock<HeldKeys> = LazyLock::new(|| {
    let keys = HeldKeys::default();
    set_held_keys(Some(keys.clone()));
    keys
});

#[derive(Clone)]
struct Entry {
    id: String,
    binding: u64,
    value: f64,
    active: bool,
    last_score: u64,
}

#[derive(Default)]
struct SliderStore {
    entries: Vec<Entry>,
    /// The entries of the score that plays, while a new score runs.
    last_good: Option<Vec<Entry>>,
    score_seq: u64,
}

impl SliderStore {
    fn index_of(&self, id: &str) -> Option<usize> {
        self.entries.iter().position(|entry| entry.id == id)
    }
}

thread_local! {
    static SLIDERS: RefCell<SliderStore> = RefCell::new(SliderStore::default());
}

pub fn begin_score() {
    SLIDERS.with_borrow_mut(|store| {
        store.score_seq = store.score_seq.wrapping_add(1);
        if store.last_good.is_none() {
            store.last_good = Some(store.entries.clone());
        }
        for entry in &mut store.entries {
            entry.active = false;
        }
    });
}

/// Changes between the sliders of a new score that runs and the ones of the score
/// that plays.
pub fn swap() {
    SLIDERS.with_borrow_mut(|store| {
        if let Some(entries) = &mut store.last_good {
            std::mem::swap(entries, &mut store.entries);
        }
    });
}

/// End a score. When it does not play, the sliders of the score that plays come back.
pub fn end_score(plays: bool) {
    SLIDERS.with_borrow_mut(|store| {
        if let Some(entries) = store.last_good.take()
            && !plays
        {
            store.entries = entries;
        }
    });
}

pub fn register(id: &str, value: f64) -> Pattern {
    let slot = SLIDERS.with_borrow_mut(|store| {
        let seq = store.score_seq;
        if let Some(index) = store.index_of(id) {
            let entry = &mut store.entries[index];
            // The voices keep the last move of a binding, over what a score says. A new binding
            // for each score lets the number in the text play again.
            if entry.last_score != seq {
                entry.binding = NEXT_BINDING.fetch_add(1, Ordering::Relaxed);
            }
            entry.value = value;
            entry.active = true;
            entry.last_score = seq;
            return Some((SLIDER_REF_BASE + index, entry.binding));
        }
        if store.entries.len() >= MAX_SLIDERS {
            // Recycle the stalest inactive slider slot when normal edits shift byte-offset IDs.
            let recycle = store
                .entries
                .iter()
                .enumerate()
                .filter(|(_, e)| !e.active)
                .min_by_key(|(_, e)| e.last_score)
                .map(|(idx, _)| idx);
            if let Some(index) = recycle {
                let binding = NEXT_BINDING.fetch_add(1, Ordering::Relaxed);
                store.entries[index] = Entry {
                    id: id.to_owned(),
                    binding,
                    value,
                    active: true,
                    last_score: seq,
                };
                return Some((SLIDER_REF_BASE + index, binding));
            }
            return None;
        }
        let index = store.entries.len();
        let binding = NEXT_BINDING.fetch_add(1, Ordering::Relaxed);
        store.entries.push(Entry {
            id: id.to_owned(),
            binding,
            value,
            active: true,
            last_score: seq,
        });
        Some((SLIDER_REF_BASE + index, binding))
    });
    match slot {
        Some((ref_id, binding)) => rustel_core::ref_pattern(ref_id).with_slider_binding(binding),
        None => pure(Value::F64(value)),
    }
}

pub fn read_pattern(callback_id: usize) -> Option<Pattern> {
    let index = callback_id.checked_sub(SLIDER_REF_BASE)?;
    SLIDERS.with_borrow(|store| {
        store
            .entries
            .get(index)
            .map(|entry| pure(Value::F64(entry.value)))
    })
}

/// The value of each slider of this score by its id, in the order of the score.
pub fn values() -> OrderedMap {
    SLIDERS.with_borrow(|store| {
        // A slot outlives its score, but each score gives new bindings.
        let mut active: Vec<&Entry> = Vec::new();
        for entry in store.entries.iter().filter(|entry| entry.active) {
            let at = active.partition_point(|other| other.binding < entry.binding);
            active.insert(at, entry);
        }
        let mut values = OrderedMap::new();
        for entry in active {
            values.insert(entry.id.clone(), Value::F64(entry.value));
        }
        values
    })
}

/// Updates the value of a slider, of an axis of the pointer, of a key or of a
/// part of a gamepad. Returns `(live DSP binding token, value changed)`.
pub fn set_value(id: &str, value: f64) -> (u64, bool) {
    if let Some(axis) = id.strip_prefix("pointer ") {
        let axis = if axis == "x" { &POINTER.x } else { &POINTER.y };
        let changes = axis.changes();
        axis.set(value);
        return (0, axis.changes() != changes);
    }
    if let Some(key) = id.strip_prefix("key ") {
        let changes = KEYS.changes();
        if value > 0.0 {
            KEYS.press(key);
        } else {
            KEYS.release(key);
        }
        return (0, KEYS.changes() != changes);
    }
    if let Some(part) = id.strip_prefix("pad ") {
        return (0, inputs::move_pad(part, value));
    }
    SLIDERS.with_borrow_mut(|store| {
        let Some(index) = store.index_of(id) else {
            return (0, false);
        };
        let changed = store.entries[index].value.to_bits() != value.to_bits();
        store.entries[index].value = value;
        (store.entries[index].binding, changed)
    })
}

pub fn bindings_json() -> String {
    SLIDERS.with_borrow(|store| {
        let mut out = String::from("{");
        let mut first = true;
        for entry in store.entries.iter().filter(|e| e.active) {
            if !first {
                out.push(',');
            }
            first = false;
            push_json_str(&mut out, &entry.id);
            let lo = entry.binding as u32;
            let hi = (entry.binding >> 32) as u32;
            let _ = write!(out, ":[{lo},{hi}]");
        }
        out.push('}');
        out
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_control_chars_and_recycles_inactive_slots() {
        begin_score();
        for i in 0..300 {
            begin_score();
            let id = format!("s\n\t{i}");
            let _ = register(&id, f64::from(i));
            let json = bindings_json();
            assert!(json.contains(&format!("\"s\\n\\t{i}\"")));
        }
        // Must still register new IDs and allow live updates beyond MAX_SLIDERS edits.
        let (binding, changed) = set_value("s\n\t299", 0.75);
        assert_ne!(binding, 0);
        assert!(changed);
        assert!(!set_value("s\n\t299", 0.75).1);
    }

    #[test]
    fn a_new_score_leaves_the_moves_of_the_last_one_behind() {
        begin_score();
        let _ = register("gain", 0.45);
        let (moved, _) = set_value("gain", 0.0);
        begin_score();
        let _ = register("gain", 0.45);
        let (next, changed) = set_value("gain", 0.45);
        assert_ne!(next, moved, "the last score's moves would hold the voices");
        assert!(!changed);
        // The same slider twice in one score is one control.
        let _ = register("gain", 0.45);
        assert_eq!(set_value("gain", 0.45).0, next);
    }
}
