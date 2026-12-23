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

/// The partials in one record. A longer list takes more records.
const RECORD_PARTIALS: usize = 32;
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
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct WirePartials {
    /// The partials that the list asks for. A voice with no list has 0.
    requested: u32,
    /// Their cosine and sine terms.
    terms: [[f32; 2]; RECORD_PARTIALS],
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

/// The records of a voice, one after the other. The last one starts it.
pub fn pack(event: AudioEvent) -> impl Iterator<Item = WireEvent> {
    let list = event.controls.partials.as_ref().and_then(partials_list);
    let (requested, real, imag) = list.unwrap_or_default();
    let voice = remap_event(event);
    let records = real.len().div_ceil(RECORD_PARTIALS).max(1);
    (0..records).map(move |record| {
        let mut partials = WirePartials {
            requested: requested as u32,
            ..WirePartials::default()
        };
        let from = record * RECORD_PARTIALS;
        let list = real.iter().zip(&imag).skip(from);
        for (term, (cos, sin)) in partials.terms.iter_mut().zip(list) {
            *term = [*cos, *sin];
        }
        WireEvent { voice, partials }
    })
}

/// Makes voices of the records again.
#[derive(Default)]
pub struct Unpacker {
    /// The lists that need more records, by the number of their voice.
    open: Vec<(u64, Vec<[f32; 2]>)>,
}

impl Unpacker {
    /// The voice of a record. `None` while more partials of its list come.
    pub fn unpack(&mut self, record: WireEvent) -> Option<AudioEvent> {
        let mut event = remap_event(record.voice);
        let requested = record.partials.requested as usize;
        let played = played_partials(requested);
        if played == 0 {
            return Some(event);
        }
        let open = self.open.iter().position(|(id, _)| *id == event.onset_id);
        let mut list = open.map_or_else(Vec::new, |at| self.open.remove(at).1);
        list.extend(record.partials.terms.iter().take(played - list.len()));
        if list.len() < played {
            if self.open.len() == MAX_OPEN_LISTS {
                self.open.remove(0);
            }
            self.open.push((event.onset_id, list));
            return None;
        }
        let (real, imag): (Vec<_>, Vec<_>) = list.iter().map(|[cos, sin]| (*cos, *sin)).unzip();
        event.controls.partials = Some(register_partials(requested, &real, &imag));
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
    partials.terms[..2].copy_from_slice(&[[0.5, -0.25], [0.125, 1.0]]);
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
    fn a_voice_keeps_its_wave_through_the_records() {
        let mut unpacker = Unpacker::default();
        for requested in [1, 32, 33, 200, 2047, 3000, 4096, 5000] {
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
