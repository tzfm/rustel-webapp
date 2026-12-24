//! POD contract shared by the engine and renderer wasm modules.

use std::ops::{Deref, DerefMut};

use rustel_audio::{
    AudioEvent, DelayControls, FilterStages, FxStage, OscillatorControls, ReverbControls,
    SampleControls, SampleHold, SampleId, StaticBiquad, SynthSource, Waveform, partials_list,
    played_partials, register_partials,
};

/// Largest interleaved PCM body the web sample bank accepts: 16 million
/// floats, 64 MiB. A long take, such as an 87 s stereo 44.1 kHz file, is
/// 29.2 MiB (30.6 MB) decoded and must fit.
pub const MAX_SAMPLE_FLOATS: usize = 16 * 1024 * 1024;

pub const CONTROL_WORDS: usize = 9;
pub const MAX_ORBITS: usize = 16;

/// Four voices with 4095 partials each fit in one turn of 128 records.
const RECORD_PARTIALS: usize = 128;
/// The lists that can wait for their other records. A change of the score can
/// leave one incomplete.
const MAX_OPEN_LISTS: usize = 64;

/// Heap-free record sent across the SharedArrayBuffer ring.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WireEvent {
    pub voice: AudioEvent<()>,
    pub partials: WirePartials,
}

/// Partials of the wave of a voice. The registry of the engine module does not
/// reach the renderer, so the renderer registers the list again.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WirePartials {
    /// The partials that the list asks for. A voice with no list has 0.
    requested: u32,
    /// Their cosine and sine terms.
    real: [f32; RECORD_PARTIALS],
    imag: [f32; RECORD_PARTIALS],
}

impl Default for WirePartials {
    fn default() -> Self {
        Self {
            requested: 0,
            real: [0.0; RECORD_PARTIALS],
            imag: [0.0; RECORD_PARTIALS],
        }
    }
}

const _: () = assert!(!std::mem::needs_drop::<WireEvent>());

impl Deref for WireEvent {
    type Target = AudioEvent<()>;

    fn deref(&self) -> &Self::Target {
        &self.voice
    }
}

impl DerefMut for WireEvent {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.voice
    }
}

fn strip_fx<K, L>(fx: FxStage<K>) -> FxStage<L> {
    FxStage {
        kabel: None,
        stretch: fx.stretch,
        transient: fx.transient,
        gain: fx.gain,
        filters: fx.filters,
        vowel: fx.vowel,
        coarse: fx.coarse,
        crush: fx.crush,
        shape: fx.shape,
        distort: fx.distort,
        tremolo: fx.tremolo,
        compressor: fx.compressor,
        pan_x: fx.pan_x,
        phaser: fx.phaser,
        delay: fx.delay,
        dry: fx.dry,
        room: fx.room,
    }
}

fn remap_controls<K, L>(c: OscillatorControls<K>) -> OscillatorControls<L> {
    OscillatorControls {
        kabel: None,
        live_controls: c.live_controls,
        group: c.group,
        group_update: c.group_update,
        preview_epoch: c.preview_epoch,
        choke_only: c.choke_only,
        piano: c.piano,
        noise: c.noise,
        waveform: c.waveform,
        envelope: c.envelope,
        worklet_begin_secs: c.worklet_begin_secs,
        lfo_end_secs: c.lfo_end_secs,
        filter_lfo_end_secs: c.filter_lfo_end_secs,
        modulator_release_secs: c.modulator_release_secs,
        velocity: c.velocity,
        postgain: c.postgain,
        pan: c.pan,
        filters: c.filters,
        distort: c.distort,
        delay: c.delay,
        duck: c.duck,
        reverb: c.reverb,
        dry: c.dry,
        stretch: c.stretch,
        fm: c.fm,
        orbit: c.orbit,
        insert_chain: c.insert_chain,
        effects: c.effects,
        instrument: c.instrument,
        lead: c.lead,
        lfos: c.lfos,
        bus_mods: c.bus_mods,
        bus: c.bus,
        busgain: c.busgain,
        channels: c.channels,
        envs: c.envs,
        phaser: c.phaser,
        tremolo: c.tremolo,
        vowel: c.vowel,
        coarse: c.coarse,
        crush: c.crush,
        shape: c.shape,
        vibrato: c.vibrato,
        pitch_env: c.pitch_env,
        djf: c.djf,
        compressor: c.compressor,
        limit: c.limit,
        transient: c.transient,
        fx_stages: c.fx_stages.map(|stage| stage.map(strip_fx)),
        // The number of a wave counts only in its module. `WirePartials` has the list.
        partials: None,
    }
}

fn remap_event<K, L>(e: AudioEvent<K>) -> AudioEvent<L> {
    AudioEvent {
        onset_id: e.onset_id,
        generation: e.generation,
        ui_visuals: e.ui_visuals,
        target_frame: e.target_frame,
        onset_lead: e.onset_lead,
        freq_hz: e.freq_hz,
        gain: e.gain,
        duration_secs: e.duration_secs,
        controls: remap_controls(e.controls),
        sample: e.sample,
        wavetable: e.wavetable,
        synth: e.synth,
        cut: e.cut,
    }
}

/// One waiting voice owns its list until the ring takes the last record.
pub struct PackedVoice {
    voice: AudioEvent<()>,
    requested: u32,
    real: Vec<f32>,
    imag: Vec<f32>,
    records: std::ops::Range<usize>,
}

pub fn pack(event: AudioEvent) -> PackedVoice {
    let (requested, real, imag) = event
        .controls
        .partials
        .as_ref()
        .and_then(partials_list)
        .unwrap_or_default();
    PackedVoice {
        voice: remap_event(event),
        requested: requested as u32,
        records: 0..real.len().div_ceil(RECORD_PARTIALS).max(1),
        real,
        imag,
    }
}

impl PackedVoice {
    pub fn voice(&self) -> &AudioEvent<()> {
        &self.voice
    }

    pub fn complete(&self) -> bool {
        self.records.is_empty()
    }
}

impl Iterator for PackedVoice {
    type Item = WireEvent;

    fn next(&mut self) -> Option<WireEvent> {
        let from = self.records.next()? * RECORD_PARTIALS;
        let mut partials = WirePartials {
            requested: self.requested,
            ..WirePartials::default()
        };
        let count = RECORD_PARTIALS.min(self.real.len() - from);
        partials.real[..count].copy_from_slice(&self.real[from..from + count]);
        partials.imag[..count].copy_from_slice(&self.imag[from..from + count]);
        Some(WireEvent {
            voice: self.voice,
            partials,
        })
    }
}

/// Makes voices of the records again.
#[derive(Default)]
pub struct Unpacker {
    /// A replacement worker can reuse onset numbers in a new generation.
    open: Vec<OpenList>,
}

struct OpenList {
    generation: u64,
    onset_id: u64,
    real: Vec<f32>,
    imag: Vec<f32>,
}

impl Unpacker {
    /// The voice of a record. `None` while more partials of its list come.
    pub fn unpack(&mut self, record: WireEvent) -> Option<AudioEvent> {
        let WireEvent { voice, partials } = record;
        let requested = partials.requested as usize;
        let played = played_partials(requested);
        if played <= RECORD_PARTIALS {
            let mut event = remap_event(voice);
            if played != 0 {
                event.controls.partials =
                    Some(register_partials(requested, &partials.real, &partials.imag));
            }
            return Some(event);
        }
        let open = self.open.iter().position(|list| {
            list.generation == voice.generation && list.onset_id == voice.onset_id
        });
        let mut list = open.map_or_else(
            || OpenList {
                generation: voice.generation,
                onset_id: voice.onset_id,
                real: Vec::with_capacity(played),
                imag: Vec::with_capacity(played),
            },
            |at| self.open.remove(at),
        );
        let count = RECORD_PARTIALS.min(played - list.real.len());
        list.real.extend_from_slice(&partials.real[..count]);
        list.imag.extend_from_slice(&partials.imag[..count]);
        if list.real.len() < played {
            if self.open.len() == MAX_OPEN_LISTS {
                self.open.remove(0);
            }
            self.open.push(list);
            return None;
        }
        let mut event = remap_event(voice);
        event.controls.partials = Some(register_partials(requested, &list.real, &list.imag));
        Some(event)
    }
}

pub fn canonical_event() -> WireEvent {
    let mut voice = AudioEvent {
        onset_id: 0x0102_0304_0506_0708,
        generation: 9,
        ui_visuals: 0x8000_0000_0000_0001,
        target_frame: 123_456_789_012,
        onset_lead: 0.25,
        freq_hz: 261.625_55,
        gain: 0.125,
        duration_secs: 1.5,
        controls: OscillatorControls::default(),
        sample: None,
        wavetable: None,
        synth: None,
        cut: Some(2.0),
    };
    let controls = &mut voice.controls;
    controls.orbit = 3;
    controls.pan = Some(0.25);
    controls.waveform = Waveform::Square;
    controls.filters.stages = FilterStages::Two;
    controls.filters.lowpass = Some(StaticBiquad {
        frequency_hz: 900.0,
        q: 1.0,
    });
    controls.delay = Some(DelayControls {
        wet: 0.5,
        time_secs: 0.05,
        feedback: 0.75,
    });
    controls.reverb = Some(ReverbControls {
        wet: 0.5,
        size_secs: 2.0,
        fade_secs: 0.1,
        lp_start_hz: 15_000.0,
        lp_end_hz: 1_000.0,
        ir: None,
    });
    voice.synth = Some(SynthSource::Supersaw {
        voices: 7.0,
        freqspread: 0.3,
        panspread: 0.4,
    });
    voice.sample = Some(SampleControls {
        sample: SampleId(42),
        playback_rate: 0.5,
        begin: 0.125,
        end: 0.875,
        hold: SampleHold::Hap,
        muted: false,
        loop_secs: Some((0.1, 0.2)),
        envelope_peak: 0.3,
        reversed: true,
        nudge_secs: 0.01,
        cut: Some(4.0),
    });
    let mut partials = WirePartials {
        requested: 2,
        ..WirePartials::default()
    };
    partials.real[..2].copy_from_slice(&[0.5, 0.125]);
    partials.imag[..2].copy_from_slice(&[-0.25, 1.0]);
    WireEvent { voice, partials }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn voice(onset_id: u64, requested: usize) -> AudioEvent {
        let terms: Vec<f32> = (1..=played_partials(requested))
            .map(|n| 1.0 / n as f32)
            .collect();
        let mut voice = remap_event(canonical_event().voice);
        voice.onset_id = onset_id;
        voice.controls.partials = Some(register_partials(requested, &terms, &terms));
        voice
    }

    #[test]
    fn a_new_generation_can_reuse_an_unfinished_onset() {
        let mut unpacker = Unpacker::default();
        let first = pack(voice(1, 256)).next().unwrap();
        assert!(unpacker.unpack(first).is_none());
        let mut next = voice(1, 160);
        next.generation += 1;
        let expected = next.controls.partials;
        let mut records = pack(next);
        assert!(unpacker.unpack(records.next().unwrap()).is_none());
        let event = unpacker.unpack(records.next().unwrap()).unwrap();
        assert_eq!(event.controls.partials, expected);
    }

    #[test]
    fn a_voice_keeps_its_wave_through_the_records() {
        let mut unpacker = Unpacker::default();
        for requested in [1, 128, 129, 200, 2047, 3000, 4096, 5000] {
            // The records of two voices can mix.
            let one: Vec<_> = pack(voice(1, requested)).collect();
            let two: Vec<_> = pack(voice(2, requested + 1)).collect();
            let mixed = (0..two.len()).flat_map(|at| [one.get(at), two.get(at)]);
            let voices: Vec<_> = mixed
                .flatten()
                .filter_map(|record| unpacker.unpack(*record))
                .collect();
            let sent = [voice(1, requested), voice(2, requested + 1)];
            assert!(voices == sent, "{requested} partials");
        }
    }
}
