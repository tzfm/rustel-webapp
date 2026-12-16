//! POD contract shared by the engine and renderer wasm modules.

use rustel_audio::{
    AudioEvent, DelayControls, FilterStages, FxStage, OscillatorControls, ReverbControls,
    SampleControls, SampleHold, SampleId, StaticBiquad, SynthSource, Waveform,
};

/// Largest interleaved PCM body the web sample bank accepts: 16 million
/// floats, 64 MiB. A long local take, such as an 87 s stereo 44.1 kHz file, is
/// 29.2 MiB (30.6 MB) decoded and must fit; the host caps a downloaded sample
/// at 16 MiB.
pub const MAX_SAMPLE_FLOATS: usize = 16 * 1024 * 1024;

pub const CONTROL_WORDS: usize = 9;
pub const MAX_ORBITS: usize = 16;
pub const REVERB_NEED_WORDS: usize = 10;

/// Heap-free event layout sent across the SharedArrayBuffer ring.
pub type WireEvent = AudioEvent<()>;

const _: () = assert!(!std::mem::needs_drop::<WireEvent>());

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
        // `PartialsControls` holds a process-local `engine.wasm` registry ID whose
        // `CustomWave` table cannot cross the SAB into `dsp.wasm`; drop it here so
        // stock waveforms keep sounding instead of rendering silence.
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

pub fn pack(event: AudioEvent) -> WireEvent {
    remap_event(event)
}

pub fn unpack(event: WireEvent) -> AudioEvent {
    remap_event(event)
}

pub fn canonical_event() -> WireEvent {
    let mut event = WireEvent {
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
    let controls = &mut event.controls;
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
    event.synth = Some(SynthSource::Supersaw {
        voices: 7.0,
        freqspread: 0.3,
        panspread: 0.4,
    });
    event.sample = Some(SampleControls {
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
    event
}
