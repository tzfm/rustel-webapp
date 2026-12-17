use std::cell::RefCell;
use std::collections::HashMap;
use std::fmt::Write as _;
use std::hash::BuildHasherDefault;

use rustel_audio::time_stretch::{Region, settled_ratio, settled_region};
use rustel_audio::{BUNDLED_BD_SAMPLE_ID, SampleId};
use rustel_voice::{SampleLookup, SampleResolution};

use crate::binding::tape::Fnv;

type FnvMap<K, V> = HashMap<K, V, BuildHasherDefault<Fnv>>;

/// Stretch-only wire value. Catalog indices are below the u32 variant count.
const BUNDLED_STRETCH_VARIANT: u32 = u32::MAX;

const MAX_PENDING_REQUESTS: usize = 64;
/// How many derived bodies one catalog holds. Each costs a bank slot and a
/// whole render, so a ratio computed from a pattern cannot fill the bank with
/// variants nothing asks for twice.
const MAX_TIME_STRETCH_VARIANTS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SampleMeta {
    pub id: SampleId,
    pub preview_begin: f32,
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
    /// Non-empty for note-keyed multi-sample banks (`piano`, VCSL orchestra, etc.):
    /// `note_keys[i]` is the root MIDI note of variant `i`.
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

/// The variant and transpose a `resolve` picks for a hap.
fn select_variant(entry: &SoundEntry, index: f64, midi: f64) -> Option<(u32, f64)> {
    if !entry.note_keys.is_empty() {
        let idx = closest_note_key(&entry.note_keys, midi)?;
        let root = entry.note_keys[idx];
        // Each note owns a contiguous group of takes. Wrap n within that note.
        let count = entry.note_keys[idx..]
            .iter()
            .take_while(|&&key| key == root)
            .count();
        Some((idx as u32 + sound_index(index, count), midi - root))
    } else {
        let raw_index = if index.is_finite() && index >= 0.0 {
            (index + 0.5).floor() as u32
        } else {
            0
        };
        let variant = if entry.variant_count > 0 {
            sound_index(index, entry.variant_count as usize)
        } else {
            raw_index
        };
        // Array banks anchor at C3 = MIDI 36, matching Rustel Studio `pick_from_bank`.
        Some((variant, midi - 36.0))
    }
}

/// One stretched body: the part of a sample, and how long it lasts.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct StretchKey {
    sound: String,
    variant: u32,
    ratio_bits: u32,
    begin_bits: u64,
    end_bits: u64,
}

impl StretchKey {
    fn new(sound: &str, variant: u32, ratio: f32, region: Region) -> Self {
        Self {
            sound: sound.to_owned(),
            variant,
            ratio_bits: ratio.to_bits(),
            begin_bits: region.0.to_bits(),
            end_bits: region.1.to_bits(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum StretchState {
    Loading,
    Ready(SampleMeta),
    Failed,
}

struct CachedStretch {
    state: StretchState,
    used_by_score: bool,
}

#[derive(Default)]
pub struct SampleCatalog {
    sounds: FnvMap<String, SoundEntry>,
    font_staging: Vec<FontZone>,
    requests: RefCell<Vec<(String, u32)>>,
    seen_requests: RefCell<Vec<(String, u32)>>,
    stretched: RefCell<FnvMap<StretchKey, CachedStretch>>,
    stretch_requests: RefCell<Vec<StretchKey>>,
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
        self.stretched.borrow_mut().clear();
        self.stretch_requests.borrow_mut().clear();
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

    // A note-keyed bank can resolve to a different variant than the requested index.
    pub(crate) fn preview_begin(&self, sound: &str, id: SampleId) -> f32 {
        self.sounds
            .get(sound)
            .and_then(|entry| {
                entry.variants.values().find_map(|slot| match slot {
                    SlotState::Ready(meta) if meta.id == id => Some(meta.preview_begin),
                    _ => None,
                })
            })
            .unwrap_or_default()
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
        !self.requests.borrow().is_empty() || !self.stretch_requests.borrow().is_empty()
    }

    pub fn take_requests_json(&self) -> String {
        let mut reqs = self.requests.borrow_mut();
        let mut stretches = self.stretch_requests.borrow_mut();
        if reqs.is_empty() && stretches.is_empty() {
            return String::new();
        }
        let mut out = String::with_capacity((reqs.len() + stretches.len()) * 16 + 2);
        out.push('[');
        let mut first = true;
        for (name, variant) in reqs.drain(..) {
            if !first {
                out.push(',');
            }
            first = false;
            out.push('[');
            crate::trace::push_json_str(&mut out, &name);
            let _ = write!(out, ",{variant}]");
        }
        for key in stretches.drain(..) {
            if !first {
                out.push(',');
            }
            first = false;
            let ratio = f32::from_bits(key.ratio_bits);
            let begin = f64::from_bits(key.begin_bits);
            let end = f64::from_bits(key.end_bits);
            out.push('[');
            crate::trace::push_json_str(&mut out, &key.sound);
            let _ = write!(out, ",{},{ratio},{begin},{end}", key.variant);
            out.push(']');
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

    fn sync_stretch(&mut self, key: StretchKey, state: StretchState) {
        let stretched = self.stretched.get_mut();
        if let Some(body) = stretched.get_mut(&key) {
            body.state = state;
        } else if stretched.len() < MAX_TIME_STRETCH_VARIANTS {
            stretched.insert(
                key,
                CachedStretch {
                    state,
                    used_by_score: false,
                },
            );
        }
    }

    /// Registers a rendered body: `sound` at `variant`, the region stretched
    /// by `ratio`, now seated in `id`.
    pub fn register_stretched_ready(
        &mut self,
        sound: &str,
        variant: u32,
        ratio: f32,
        region: Region,
        id: SampleId,
        duration_secs: f64,
    ) {
        let key = StretchKey::new(sound, variant, ratio, region);
        self.sync_stretch(
            key,
            StretchState::Ready(SampleMeta {
                id,
                preview_begin: 0.0,
                duration_secs: duration_secs.max(0.01),
                transpose: 0.0,
                loop_secs: None,
                envelope_peak: 1.0,
                soundfont: false,
            }),
        );
    }

    /// Sets the state of a derived body: 0 absent, 1 loading, 3 failed.
    pub fn set_stretched_state(
        &mut self,
        sound: &str,
        variant: u32,
        ratio: f32,
        region: Region,
        state: u32,
    ) {
        let key = StretchKey::new(sound, variant, ratio, region);
        match state {
            1 => self.sync_stretch(key, StretchState::Loading),
            3 => {
                if let Some(body) = self.stretched.get_mut().get_mut(&key) {
                    body.state = StretchState::Failed;
                }
            }
            _ => {
                self.stretched.get_mut().remove(&key);
            }
        }
    }
}

impl SampleCatalog {
    /// The resolution of an already known derived body, if there is one.
    fn stretched_resolution(&self, key: &StretchKey, transpose: f64) -> Option<SampleResolution> {
        let mut stretched = self.stretched.borrow_mut();
        let body = stretched.get_mut(key)?;
        body.used_by_score = true;
        Some(match body.state {
            StretchState::Ready(meta) => SampleResolution::Found {
                id: meta.id,
                transpose: transpose + meta.transpose,
                duration_secs: meta.duration_secs,
                loop_secs: None,
                envelope_peak: 1.0,
                soundfont: false,
            },
            StretchState::Loading => SampleResolution::Loading,
            StretchState::Failed => SampleResolution::Failed,
        })
    }

    /// Queues a derived body for the host and keeps this onset waiting.
    fn ask_stretch(&self, key: StretchKey) -> SampleResolution {
        let mut stretched = self.stretched.borrow_mut();
        if stretched.len() >= MAX_TIME_STRETCH_VARIANTS
            && stretched
                .extract_if(|_, body| !body.used_by_score || body.state == StretchState::Failed)
                .next()
                .is_none()
        {
            return SampleResolution::Failed;
        }
        // The catalog keeps the key after the host drains the request queue.
        stretched.insert(
            key.clone(),
            CachedStretch {
                state: StretchState::Loading,
                used_by_score: true,
            },
        );
        self.stretch_requests.borrow_mut().push(key);
        SampleResolution::Loading
    }
}

impl SampleLookup for SampleCatalog {
    fn resolve(&self, sound: &str, index: f64, midi: f64) -> SampleResolution {
        let raw_index = if index.is_finite() && index >= 0.0 {
            (index + 0.5).floor() as u32
        } else {
            0
        };
        if let Some(entry) = self.sounds.get(sound) {
            let Some((variant, base_transpose)) = select_variant(entry, index, midi) else {
                return SampleResolution::Failed;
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
                self.note_missing(sound, variant);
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
        if !rustel_voice::native_synth_yields_to_sample(sound) {
            self.note_missing(sound, raw_index);
        }
        SampleResolution::Unknown
    }

    fn time_stretch(
        &self,
        sound: &str,
        index: f64,
        midi: f64,
        region: Region,
        ratio: f64,
    ) -> SampleResolution {
        let Ok(ratio) = settled_ratio(ratio) else {
            return SampleResolution::Failed;
        };
        let Ok(region) = settled_region(region) else {
            return SampleResolution::Failed;
        };
        let Some(entry) = self.sounds.get(sound) else {
            // The bundled `bd` plays from slot 0 before a sample pack loads,
            // so a stretch of it uses that same source.
            let raw_index = if index.is_finite() && index >= 0.0 {
                (index + 0.5).floor() as u32
            } else {
                0
            };
            if sound == "bd" && raw_index == 0 {
                let key = StretchKey::new(sound, BUNDLED_STRETCH_VARIANT, ratio, region);
                if let Some(resolution) = self.stretched_resolution(&key, midi - 36.0) {
                    return resolution;
                }
                return self.ask_stretch(key);
            }
            return SampleResolution::Unknown;
        };
        let Some((variant, transpose)) = select_variant(entry, index, midi) else {
            return SampleResolution::Failed;
        };
        let key = StretchKey::new(sound, variant, ratio, region);
        if let Some(resolution) = self.stretched_resolution(&key, transpose) {
            return resolution;
        }
        // The source body must be in a slot before the host can render the
        // region of it. A font zone is one recorded note per key: the voice
        // refuses `timeStretch` on it before asking here.
        match entry.variants.get(&variant) {
            Some(SlotState::Ready(_)) => {}
            Some(SlotState::Loading) => return SampleResolution::Loading,
            Some(SlotState::ReadyFont(_)) => return SampleResolution::Unknown,
            Some(SlotState::Failed) => return SampleResolution::Failed,
            None => {
                if entry.variant_count > 0 {
                    self.note_missing(sound, variant);
                    return SampleResolution::Loading;
                }
                return SampleResolution::Unknown;
            }
        }
        self.ask_stretch(key)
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
                preview_begin: 0.0,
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
                preview_begin: 0.0,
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

        // The third take wraps to the first take of the nearest note.
        cat.set_note_keys("piano", vec![21.0, 48.0, 57.0, 57.0, 60.0]);
        assert!(matches!(
            cat.resolve("piano", 2.0, 58.0),
            SampleResolution::Found {
                id: SampleId(20),
                ..
            }
        ));
        assert!(matches!(
            cat.resolve("piano", 1.0, 58.0),
            SampleResolution::Loading
        ));

        // Array bank transposes relative to C3 = 36 and rounds/wraps index like Rustel Studio
        cat.set_variant_count("bd", 4);
        cat.register_ready(
            "bd",
            3,
            SampleMeta {
                id: SampleId(33),
                preview_begin: 0.0,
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

    fn ready_meta(id: u32) -> SampleMeta {
        SampleMeta {
            id: SampleId(id),
            preview_begin: 0.0,
            duration_secs: 1.0,
            transpose: 0.0,
            loop_secs: None,
            envelope_peak: 1.0,
            soundfont: false,
        }
    }

    fn catalog_with_source() -> SampleCatalog {
        let mut cat = SampleCatalog::default();
        cat.set_variant_count("pad", 1);
        cat.register_ready(
            "pad",
            0,
            SampleMeta {
                id: SampleId(5),
                preview_begin: 0.0,
                duration_secs: 2.0,
                transpose: 0.0,
                loop_secs: None,
                envelope_peak: 1.0,
                soundfont: false,
            },
        );
        cat
    }

    #[test]
    fn time_stretch_asks_once_and_plays_the_body_the_host_registers() {
        let mut cat = catalog_with_source();
        // The other worker has already filled this catalog with its own sounds.
        for variant in 0..MAX_TIME_STRETCH_VARIANTS as u32 {
            cat.register_stretched_ready("kit", variant, 2.0, (0.0, 1.0), SampleId(8), 1.0);
        }
        cat.register_stretched_ready("pad", 0, 2.0, (0.0, 1.0), SampleId(9), 4.0);
        let asked = cat.time_stretch("pad", 0.0, 36.0, (0.0, 1.0), 2.0);
        assert!(matches!(asked, SampleResolution::Loading));
        assert_eq!(cat.take_requests_json(), "[[\"pad\",0,2,0,1]]");
        // The ask is on its way, so it is not queued again.
        assert!(matches!(
            cat.time_stretch("pad", 0.0, 36.0, (0.0, 1.0), 2.0),
            SampleResolution::Loading
        ));
        assert_eq!(cat.take_requests_json(), "");

        cat.register_stretched_ready("pad", 0, 2.0, (0.0, 1.0), SampleId(9), 4.0);
        let found = cat.time_stretch("pad", 0.0, 36.0, (0.0, 1.0), 2.0);
        assert!(matches!(
            found,
            SampleResolution::Found { id, duration_secs, .. }
                if id == SampleId(9) && (duration_secs - 4.0).abs() < 1e-9
        ));
    }

    #[test]
    fn a_region_and_a_ratio_are_part_of_the_stretched_body() {
        let mut cat = catalog_with_source();
        assert!(matches!(
            cat.time_stretch("pad", 0.0, 36.0, (0.25, 0.75), 0.5),
            SampleResolution::Loading
        ));
        assert_eq!(cat.take_requests_json(), "[[\"pad\",0,0.5,0.25,0.75]]");
        cat.register_stretched_ready("pad", 0, 0.5, (0.25, 0.75), SampleId(3), 1.0);
        // Another region of the same file at the same ratio is another body.
        assert!(matches!(
            cat.time_stretch("pad", 0.0, 36.0, (0.5, 0.75), 0.5),
            SampleResolution::Loading
        ));
        assert_eq!(cat.take_requests_json(), "[[\"pad\",0,0.5,0.5,0.75]]");
    }

    #[test]
    fn a_failed_or_forgotten_body_is_asked_for_again() {
        let mut cat = catalog_with_source();
        let _ = cat.time_stretch("pad", 0.0, 36.0, (0.0, 1.0), 2.0);
        let _ = cat.take_requests_json();
        cat.set_stretched_state("pad", 0, 2.0, (0.0, 1.0), 3);
        assert!(matches!(
            cat.time_stretch("pad", 0.0, 36.0, (0.0, 1.0), 2.0),
            SampleResolution::Failed
        ));

        cat.set_stretched_state("pad", 0, 2.0, (0.0, 1.0), 0);
        assert!(matches!(
            cat.time_stretch("pad", 0.0, 36.0, (0.0, 1.0), 2.0),
            SampleResolution::Loading
        ));
        assert_eq!(cat.take_requests_json(), "[[\"pad\",0,2,0,1]]");
    }

    #[test]
    fn the_bundled_bd_stretches_before_a_pack_loads() {
        let mut cat = SampleCatalog::default();
        assert!(matches!(
            cat.time_stretch("bd", 0.0, 36.0, (0.0, 1.0), 2.0),
            SampleResolution::Loading
        ));
        assert_eq!(cat.take_requests_json(), "[[\"bd\",4294967295,2,0,1]]");
        cat.register_stretched_ready(
            "bd",
            BUNDLED_STRETCH_VARIANT,
            2.0,
            (0.0, 1.0),
            SampleId(9),
            0.6,
        );
        assert!(matches!(
            cat.time_stretch("bd", 0.0, 36.0, (0.0, 1.0), 2.0),
            SampleResolution::Found { id, .. } if id == SampleId(9)
        ));
        cat.register_ready("bd", 0, ready_meta(10));
        assert!(matches!(
            cat.time_stretch("bd", 0.0, 36.0, (0.0, 1.0), 2.0),
            SampleResolution::Loading
        ));
        assert_eq!(cat.take_requests_json(), r#"[["bd",0,2,0,1]]"#);
    }

    #[test]
    fn a_font_zone_cannot_be_stretched() {
        let mut cat = SampleCatalog::default();
        cat.set_variant_count("gm_piano", 1);
        cat.begin_font();
        cat.push_font_zone(FontZone {
            id: SampleId(4),
            key_lo: 0.0,
            key_hi: 127.0,
            base_detune: 60.0,
            duration_secs: 1.0,
            loop_secs: None,
        });
        cat.commit_font("gm_piano", 0);
        assert!(matches!(
            cat.time_stretch("gm_piano", 0.0, 60.0, (0.0, 1.0), 2.0),
            SampleResolution::Unknown
        ));
        assert_eq!(cat.take_requests_json(), "");
    }
}
