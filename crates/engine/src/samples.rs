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
        self.sounds.clear();
        self.font_staging.clear();
        self.requests.borrow_mut().clear();
        self.seen_requests.borrow_mut().clear();
    }

    pub fn set_variant_count(&mut self, sound: &str, count: u32) {
        self.entry_mut(sound).variant_count = count;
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
            index.floor() as u32
        } else {
            0
        };
        if let Some(entry) = self.sounds.get(sound) {
            let variant = if entry.variant_count > 0 {
                raw_index % entry.variant_count
            } else {
                raw_index
            };
            if let Some(state) = entry.variants.get(&variant) {
                return match state {
                    SlotState::Ready(meta) => SampleResolution::Found {
                        id: meta.id,
                        transpose: meta.transpose,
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
                transpose: 0.0,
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
}
