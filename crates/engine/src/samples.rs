use std::cell::RefCell;
use std::collections::HashMap;
use std::fmt::Write as _;
use std::hash::BuildHasherDefault;

use rustel_audio::{BUNDLED_BD_SAMPLE_ID, SampleId};
use rustel_voice::{SampleLookup, SampleResolution};

use crate::binding::tape::Fnv;

type FnvMap<K, V> = HashMap<K, V, BuildHasherDefault<Fnv>>;

const MAX_PENDING_REQUESTS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SampleMeta {
    pub id: SampleId,
    pub duration_secs: f64,
    pub transpose: f64,
    pub loop_secs: Option<(f64, f64)>,
    pub envelope_peak: f64,
    pub soundfont: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FontZone {
    pub id: SampleId,
    pub key_lo: f64,
    pub key_hi: f64,
    pub base_detune: f64,
    pub duration_secs: f64,
    pub loop_secs: Option<(f64, f64)>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum SlotState {
    Loading,
    Ready(SampleMeta),
    ReadyFont(Vec<FontZone>),
    Failed,
}

#[derive(Default)]
struct SoundEntry {
    variants: FnvMap<u32, SlotState>,
    variant_count: u32,
    /// Non-empty for note-keyed banks (`piano`, VCSL, wavetables).
    /// `note_keys[i]` is the root MIDI note of file `i`. One note with
    /// several files repeats that note, in order. `n` picks inside the run.
    note_keys: Vec<f64>,
}

/// Rounds half-up (`Math.round`) and Euclidean-wraps into `0..len` (matches Rustel Studio).
fn sound_index(n: f64, len: usize) -> u32 {
    if len == 0 || !n.is_finite() {
        return 0;
    }
    let rounded = (n + 0.5).floor() as i64;
    rounded.rem_euclid(len as i64) as u32
}

/// Parses a Strudel/VCSL note key (`A0`, `Ds1`, `F#3`, `Bb4`, `C8`) into its MIDI number.
pub fn parse_note_key(key: &str) -> Option<f64> {
    let b = key.as_bytes();
    if b.len() < 2 {
        return None;
    }
    let semi: i32 = match b[0].to_ascii_uppercase() {
        b'C' => 0,
        b'D' => 2,
        b'E' => 4,
        b'F' => 5,
        b'G' => 7,
        b'A' => 9,
        b'B' => 11,
        _ => return None,
    };
    let (acc, rest) = match b[1] {
        b'#' | b's' => (1, &key[2..]),
        b'b' => (-1, &key[2..]),
        _ => (0, &key[1..]),
    };
    let oct: i32 = rest.parse().ok()?;
    Some(f64::from((oct + 1) * 12 + semi + acc))
}

/// The catalog spelling of `sound`. Exact wins. Any other ASCII case uses the
/// lowercase key the loader registered, the same way Studio folds a miss.
fn stored_name<'a>(
    sounds: &FnvMap<String, SoundEntry>,
    sound: &'a str,
    lower: &'a mut String,
) -> Option<&'a str> {
    if sounds.contains_key(sound) {
        return Some(sound);
    }
    if !sound.bytes().any(|byte| byte.is_ascii_uppercase()) {
        return None;
    }
    lower.clear();
    lower.push_str(sound);
    lower.make_ascii_lowercase();
    sounds
        .contains_key(lower.as_str())
        .then_some(lower.as_str())
}

/// Closest note key index to `midi` (strict `<` keeps first of ties, matching Rustel Studio).
fn closest_note_key(keys: &[f64], midi: f64) -> Option<usize> {
    let mut closest: Option<(usize, f64)> = None;
    for (index, &key) in keys.iter().enumerate() {
        let dist = (key - midi).abs();
        if closest.is_none_or(|(_, held)| dist < held) {
            closest = Some((index, dist));
        }
    }
    closest.map(|(index, _)| index)
}

#[derive(Default)]
pub struct SampleCatalog {
    sounds: FnvMap<String, SoundEntry>,
    font_staging: Vec<FontZone>,
    requests: RefCell<Vec<(String, u32)>>,
    seen_requests: RefCell<Vec<(String, u32)>>,
}

impl SampleCatalog {
    fn entry_mut(&mut self, sound: &str) -> &mut SoundEntry {
        if !self.sounds.contains_key(sound) {
            self.sounds.insert(sound.to_owned(), SoundEntry::default());
        }
        self.sounds.get_mut(sound).expect("entry inserted above")
    }

    fn clear_seen(&self, sound: &str, variant: u32) {
        let mut seen = self.seen_requests.borrow_mut();
        if let Some(pos) = seen
            .iter()
            .position(|(name, v)| *v == variant && name == sound)
        {
            seen.swap_remove(pos);
        }
    }

    pub fn clear(&mut self) {
        for entry in self.sounds.values_mut() {
            entry.variants.clear();
        }
        self.font_staging.clear();
        self.requests.borrow_mut().clear();
        self.seen_requests.borrow_mut().clear();
    }

    pub fn set_variant_count(&mut self, sound: &str, count: u32) {
        let entry = self.entry_mut(sound);
        entry.variant_count = count;
        entry.note_keys.clear();
    }

    pub fn set_note_keys(&mut self, sound: &str, keys: Vec<f64>) {
        let entry = self.entry_mut(sound);
        entry.variant_count = keys.len() as u32;
        entry.note_keys = keys;
    }

    pub fn register_ready(&mut self, sound: &str, variant: u32, meta: SampleMeta) {
        let entry = self.entry_mut(sound);
        entry.variants.insert(variant, SlotState::Ready(meta));
        if variant + 1 > entry.variant_count {
            entry.variant_count = variant + 1;
        }
        self.clear_seen(sound, variant);
    }

    pub fn begin_font(&mut self) {
        self.font_staging.clear();
    }

    pub fn push_font_zone(&mut self, zone: FontZone) {
        self.font_staging.push(zone);
    }

    pub fn commit_font(&mut self, sound: &str, variant: u32) {
        let zones = std::mem::take(&mut self.font_staging);
        if zones.is_empty() {
            return;
        }
        let entry = self.entry_mut(sound);
        entry.variants.insert(variant, SlotState::ReadyFont(zones));
        if variant + 1 > entry.variant_count {
            entry.variant_count = variant + 1;
        }
        self.clear_seen(sound, variant);
    }

    pub fn set_state(&mut self, sound: &str, variant: u32, state: Option<SlotState>) {
        let entry = self.entry_mut(sound);
        match state {
            Some(state) => {
                entry.variants.insert(variant, state);
            }
            None => {
                entry.variants.remove(&variant);
                self.clear_seen(sound, variant);
            }
        }
    }

    pub fn has_pending_requests(&self) -> bool {
        !self.requests.borrow().is_empty()
    }

    pub fn take_requests_json(&self) -> String {
        let mut reqs = self.requests.borrow_mut();
        if reqs.is_empty() {
            return String::new();
        }
        let mut out = String::with_capacity(reqs.len() * 16 + 2);
        out.push('[');
        for (i, (name, variant)) in reqs.drain(..).enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push('[');
            crate::trace::push_json_str(&mut out, &name);
            let _ = write!(out, ",{variant}]");
        }
        out.push(']');
        out
    }

    fn note_missing(&self, sound: &str, variant: u32) {
        let mut seen = self.seen_requests.borrow_mut();
        if seen.len() >= MAX_PENDING_REQUESTS
            || seen.iter().any(|(name, v)| *v == variant && name == sound)
        {
            return;
        }
        let key = (sound.to_owned(), variant);
        seen.push(key.clone());
        self.requests.borrow_mut().push(key);
    }
}

impl SampleLookup for SampleCatalog {
    fn resolve(&self, sound: &str, index: f64, midi: f64) -> SampleResolution {
        let raw_index = if index.is_finite() && index >= 0.0 {
            (index + 0.5).floor() as u32
        } else {
            0
        };
        let mut lower = String::new();
        if let Some(name) = stored_name(&self.sounds, sound, &mut lower)
            && let Some(entry) = self.sounds.get(name)
        {
            let (variant, base_transpose) = if !entry.note_keys.is_empty() {
                let Some(idx) = closest_note_key(&entry.note_keys, midi) else {
                    return SampleResolution::Failed;
                };
                let key = entry.note_keys[idx];
                let mut run = 1usize;
                while idx + run < entry.note_keys.len() && entry.note_keys[idx + run] == key {
                    run += 1;
                }
                // `n` selects a file of this note. A one-file note ignores `n`.
                let variant = idx + sound_index(index, run) as usize;
                (variant as u32, midi - key)
            } else {
                let v = if entry.variant_count > 0 {
                    sound_index(index, entry.variant_count as usize)
                } else {
                    raw_index
                };
                // Array banks anchor at C3 = MIDI 36, matching Rustel Studio `pick_from_bank`.
                (v, midi - 36.0)
            };
            if let Some(state) = entry.variants.get(&variant) {
                return match state {
                    SlotState::Ready(meta) => SampleResolution::Found {
                        id: meta.id,
                        transpose: base_transpose + meta.transpose,
                        duration_secs: meta.duration_secs,
                        loop_secs: meta.loop_secs,
                        envelope_peak: meta.envelope_peak,
                        soundfont: meta.soundfont,
                    },
                    SlotState::ReadyFont(zones) => {
                        let Some(zone) = zones
                            .iter()
                            .find(|zone| zone.key_lo <= midi && zone.key_hi + 1.0 >= midi)
                        else {
                            return SampleResolution::Failed;
                        };
                        SampleResolution::Found {
                            id: zone.id,
                            transpose: (100.0 * midi - zone.base_detune) / 100.0,
                            duration_secs: zone.duration_secs,
                            loop_secs: zone.loop_secs,
                            envelope_peak: 0.3,
                            soundfont: true,
                        }
                    }
                    SlotState::Loading => SampleResolution::Loading,
                    SlotState::Failed => SampleResolution::Failed,
                };
            }
            if entry.variant_count > 0 {
                self.note_missing(name, variant);
                return SampleResolution::Loading;
            }
        }
        if sound == "bd" && raw_index == 0 {
            return SampleResolution::Found {
                id: BUNDLED_BD_SAMPLE_ID,
                transpose: midi - 36.0,
                duration_secs: 0.3,
                loop_secs: None,
                envelope_peak: 1.0,
                soundfont: false,
            };
        }
        self.note_missing(sound, raw_index);
        SampleResolution::Unknown
    }

    fn note_range(&self, sound: &str, index: f64) -> Option<(f64, f64)> {
        let raw_index = if index.is_finite() && index >= 0.0 {
            index.floor() as u32
        } else {
            0
        };
        let entry = self.sounds.get(sound)?;
        let variant = if entry.variant_count > 0 {
            raw_index % entry.variant_count
        } else {
            raw_index
        };
        let SlotState::ReadyFont(zones) = entry.variants.get(&variant)? else {
            return None;
        };
        let lo = zones.iter().map(|z| z.key_lo).reduce(f64::min)?;
        let hi = zones.iter().map(|z| z.key_hi).reduce(f64::max)?;
        Some((lo, hi))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_requests_dedupe_and_clear_on_ready_or_evict() {
        let mut cat = SampleCatalog::default();
        assert!(matches!(
            cat.resolve("sd", 0.0, 60.0),
            SampleResolution::Unknown
        ));
        assert!(matches!(
            cat.resolve("sd", 0.0, 60.0),
            SampleResolution::Unknown
        ));
        assert_eq!(cat.take_requests_json(), "[[\"sd\",0]]");
        // Duplicate while still seen does not re-queue.
        assert!(matches!(
            cat.resolve("sd", 0.0, 60.0),
            SampleResolution::Unknown
        ));
        assert_eq!(cat.take_requests_json(), "");
        // Evicting clears seen_requests so a later resolve requests it again.
        cat.set_state("sd", 0, None);
        assert!(matches!(
            cat.resolve("sd", 0.0, 60.0),
            SampleResolution::Unknown
        ));
        assert_eq!(cat.take_requests_json(), "[[\"sd\",0]]");
        // Registering ready satisfies future lookups and updates existing sound without extra allocs.
        cat.register_ready(
            "sd",
            0,
            SampleMeta {
                id: SampleId(7),
                duration_secs: 0.4,
                transpose: 0.0,
                loop_secs: None,
                envelope_peak: 1.0,
                soundfont: false,
            },
        );
        assert!(matches!(
            cat.resolve("sd", 0.0, 60.0),
            SampleResolution::Found { id, .. } if id == SampleId(7)
        ));
        // Control characters in missing sound names are JSON-escaped.
        assert!(matches!(
            cat.resolve("bad\n\t\"name", 0.0, 60.0),
            SampleResolution::Unknown
        ));
        assert_eq!(cat.take_requests_json(), "[[\"bad\\n\\t\\\"name\",0]]");
    }

    #[test]
    fn note_keyed_banks_pick_closest_key_and_array_banks_transpose_from_c3() {
        assert_eq!(parse_note_key("A0"), Some(21.0));
        assert_eq!(parse_note_key("Ds1"), Some(27.0));
        assert_eq!(parse_note_key("F#3"), Some(54.0));
        assert_eq!(parse_note_key("Bb3"), Some(58.0));
        assert_eq!(parse_note_key("C4"), Some(60.0));
        assert_eq!(parse_note_key("not_a_note"), None);

        let mut cat = SampleCatalog::default();
        cat.set_note_keys("piano", vec![21.0, 48.0, 57.0, 60.0]);
        // Requesting A3 (57) selects key index 2 (not 0 = A0)
        assert!(matches!(
            cat.resolve("piano", 0.0, 57.0),
            SampleResolution::Loading
        ));
        assert_eq!(cat.take_requests_json(), "[[\"piano\",2]]");
        cat.register_ready(
            "piano",
            2,
            SampleMeta {
                id: SampleId(20),
                duration_secs: 2.0,
                transpose: 0.0,
                loop_secs: None,
                envelope_peak: 1.0,
                soundfont: false,
            },
        );
        // MIDI 58 (A#3) is closer to A3 (57) than C4 (60), transposes by +1.0 semitone
        assert!(matches!(
            cat.resolve("piano", 0.0, 58.0),
            SampleResolution::Found { id, transpose, .. }
                if id == SampleId(20) && (transpose - 1.0).abs() < 1e-6
        ));

        // Several files of one note: `n` stays inside that note and wraps there.
        cat.set_note_keys("wt", vec![38.0, 38.0, 38.0, 50.0]);
        cat.register_ready(
            "wt",
            2,
            SampleMeta {
                id: SampleId(8),
                duration_secs: 1.0,
                transpose: 0.0,
                loop_secs: None,
                envelope_peak: 1.0,
                soundfont: false,
            },
        );
        assert!(matches!(
            cat.resolve("wt", 2.0, 40.0),
            SampleResolution::Found { id, .. } if id == SampleId(8)
        ));
        assert!(matches!(
            cat.resolve("wt", 3.0, 40.0),
            SampleResolution::Loading
        ));
        assert_eq!(cat.take_requests_json(), "[[\"wt\",0]]");

        // Any case of a registered name uses the lowercase spelling.
        cat.set_variant_count("tr909_bd", 4);
        assert!(matches!(
            cat.resolve("TR909_bd", 1.0, 36.0),
            SampleResolution::Loading
        ));
        assert_eq!(cat.take_requests_json(), "[[\"tr909_bd\",1]]");

        // Array bank transposes relative to C3 = 36 and rounds/wraps index like Rustel Studio
        cat.set_variant_count("bd", 4);
        cat.register_ready(
            "bd",
            3,
            SampleMeta {
                id: SampleId(33),
                duration_secs: 0.4,
                transpose: 0.0,
                loop_secs: None,
                envelope_peak: 1.0,
                soundfont: false,
            },
        );
        // n = -1 wraps Euclidean-mod 4 -> 3; midi = 48 -> transpose = +12.0
        assert!(matches!(
            cat.resolve("bd", -1.0, 48.0),
            SampleResolution::Found { id, transpose, .. }
                if id == SampleId(33) && (transpose - 12.0).abs() < 1e-6
        ));
    }

    #[test]
    fn clear_preserves_catalog_metadata_and_refetches_all_slots() {
        let mut cat = SampleCatalog::default();
        cat.set_note_keys("piano", vec![21.0, 48.0, 57.0, 60.0]);
        cat.set_variant_count("bd", 4);
        let ready_meta = |id| SampleMeta {
            id: SampleId(id),
            duration_secs: 1.0,
            transpose: 0.0,
            loop_secs: None,
            envelope_peak: 1.0,
            soundfont: false,
        };
        cat.register_ready("piano", 2, ready_meta(20));
        cat.register_ready("bd", 0, ready_meta(21));

        cat.clear();

        // Note-keyed piano still requests A3 (index 2), never falling back to index 0 (A0).
        assert!(matches!(
            cat.resolve("piano", 0.0, 57.0),
            SampleResolution::Loading
        ));
        // Array bank bd still requests Dirt-Samples slot 0 instead of falling back to bundled bd,
        // and still wraps negative variant indices using its preserved variant_count.
        assert!(matches!(
            cat.resolve("bd", 0.0, 36.0),
            SampleResolution::Loading
        ));
        assert!(matches!(
            cat.resolve("bd", -1.0, 36.0),
            SampleResolution::Loading
        ));
        assert_eq!(
            cat.take_requests_json(),
            "[[\"piano\",2],[\"bd\",0],[\"bd\",3]]"
        );
    }
}
