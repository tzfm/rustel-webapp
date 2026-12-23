//! Pattern engine wasm module with one host import (`binding.host_call`).

pub mod binding;
mod frames;
mod midi;
mod outlet;
mod requery;
pub mod samples;
pub mod sliders;
mod trace;

use std::cell::{Cell, UnsafeCell};
use std::collections::VecDeque;
use std::mem::{MaybeUninit, size_of};
use std::ptr;
use std::sync::Arc;

use rustel_audio::{AudioEvent, ModTarget, OscillatorControls, SampleHold, SampleId};
use rustel_core::controls::{ControlSpec, default_control_registry};
use rustel_core::{OrderedMap, Pattern, Value, pure, settings, silence};
use rustel_fraction::Fraction;
use rustel_scheduler::{
    Clock, Event, ScheduleTraceEvent, Scheduler, TickStatus, Transport, VirtualClock,
};
use rustel_voice::{VoiceError, resolve_hap_value, with_diagnostic_policy};
use rustel_web_wire::{CONTROL_WORDS, WireEvent, canonical_event, pack};

use binding::inputs;
use frames::{before_the_start, onset_frame_at, onset_frame_edge};
use outlet::Outlet;
use requery::{CONTROL_SECS, KEY_SECS, Requery};
use samples::{Expected, FontZone, SampleCatalog, SampleMeta, SlotState};

pub const TEXT_CAPACITY: usize = 64 * 1024;
pub const ERROR_CAPACITY: usize = 512;
pub const RECORD_CAPACITY: usize = 128;
pub const PUBLISHED_WORDS: usize = CONTROL_WORDS - 1;
pub const POSITION_WORDS: usize = 13;
pub const LEAD_FRAMES: u64 = 384;
pub const PLAY_LEAD_FRAMES: u64 = 896;
pub const FAILED: i32 = -1;

const HORIZON_SECS: f64 = 2.0;
const REFILL_BATCH_SECS: f64 = 0.045;
const FILL_SLICE_SECS: f64 = 0.05;
const INITIAL_FILL_EVENT_CAP: usize = 96;
const CATCHUP_FILL_EVENT_CAP: usize = 128;
pub const SEND_BUDGET: usize = 1984;
const PENDING_CAP: usize = 256;
const MAX_HELD_ACTIVE: usize = rustel_audio::MAX_ACTIVE_VOICES;
const SAMPLE_VOICE_SECS: f64 = 0.3;
const FIRST_REACH_SECS: f64 = 0.5;
const REACH_STEP_SECS: f64 = 0.5;
const DEFAULT_CPS: f64 = 0.5;
/// Reasons the log tells for one score. A pattern can make a new one with each event.
const MAX_TOLD: usize = 64;
const AUDITION_VISUAL_BIT: u64 = 1u64 << 63;
const AUDITION_GAIN_BINDING: u64 = 0xA0D1_710A_0000_0001;
const WAVEFORMS: [&str; 4] = ["sine", "sawtooth", "square", "triangle"];

#[repr(C)]
pub struct EngineLayout {
    pub text: *mut u8,
    pub text_capacity: usize,
    pub error: *const u8,
    pub error_len: Cell<u32>,
    pub records: *const u8,
    pub record_bytes: usize,
    pub record_capacity: usize,
    pub control: *const u32,
    pub refused: Cell<u32>,
    pub position: *mut u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum PlaybackState {
    Stopped,
    Playing {
        takeover_frame: u64,
        covered: u64,
        reach: f64,
    },
}

impl PlaybackState {
    fn is_playing(self) -> bool {
        matches!(self, Self::Playing { .. })
    }

    fn takeover_frame(self) -> u64 {
        match self {
            Self::Stopped => 0,
            Self::Playing { takeover_frame, .. } => takeover_frame,
        }
    }
}

struct Engine {
    sample_rate: u32,
    scheduler: Scheduler,
    clock: VirtualClock,
    pattern: Pattern,
    cps: f64,
    anchor: (f64, f64),
    state: PlaybackState,
    generation: u64,
    generation_base: u64,
    pending: VecDeque<WireEvent>,
    pending_dirty: bool,
    hooks: binding::hooks::Hooks,
    /// The generation with which the score took over. Its sliders bring newer ones.
    score_generation: u64,
    audition_pending: VecDeque<WireEvent>,
    audition_epoch: u64,
    audition_onset_id: u64,
    held: Vec<(u64, u64)>,
    turned: u64,
    /// The score that plays goes on until this frame.
    launch_frame: u64,
    requery: Requery,
    catalog: SampleCatalog,
    /// The sounds of the score that waits for them.
    awaited: Vec<samples::Wanted>,
    needs_fill: bool,
    /// Where a file ends, in seconds. Playback has no end.
    end_secs: f64,
    /// Whether the notes go into a file. No page follows them then.
    in_file: bool,
    events_scratch: Vec<Event>,
    /// The gain of the voice of each event in `events_scratch`.
    gains_scratch: Vec<Option<f32>>,
    trace_scratch: Vec<ScheduleTraceEvent>,
    trace_json: String,
    /// The log lines since the score changed, started or stopped.
    told: Vec<String>,
    scratch: Vec<u8>,
    text: Box<[u8]>,
    error: Box<[u8]>,
    records: Box<[MaybeUninit<WireEvent>]>,
    control: [u32; PUBLISHED_WORDS],
    position: [u32; POSITION_WORDS],
    canonical: WireEvent,
    layout: EngineLayout,
}

struct Slot(UnsafeCell<Option<Box<Engine>>>);

// SAFETY: single-threaded Worker module.
unsafe impl Sync for Slot {}

static ENGINE: Slot = Slot(UnsafeCell::new(None));

fn engine() -> Option<&'static mut Engine> {
    // SAFETY: single thread, non-reentrant export calls.
    unsafe { (*ENGINE.0.get()).as_deref_mut() }
}

fn whole_frame(frame: f64) -> u64 {
    frame as u64
}

fn control(name: &str) -> &'static ControlSpec {
    default_control_registry()
        .get(name)
        .expect("pinned control table has built-in controls")
}

fn bind_live_controls(record: &mut AudioEvent, live_controls: [u64; 4]) {
    if live_controls == [0; 4] {
        return;
    }
    record.controls.live_controls = live_controls;
    let has_mod = |target: ModTarget| {
        record
            .controls
            .lfos
            .iter()
            .flatten()
            .any(|c| c.fxi.is_none() && c.target == target)
            || record
                .controls
                .envs
                .iter()
                .flatten()
                .any(|c| c.fxi.is_none() && c.target == target)
            || record
                .controls
                .bus_mods
                .iter()
                .flatten()
                .any(|c| c.fxi.is_none() && c.target == target)
    };
    if has_mod(ModTarget::Gain) {
        record.controls.live_controls[0] = 0;
    }
    if record.controls.filters.lowpass_envelope.is_some() {
        record.controls.live_controls[1] = 0;
    }
    if has_mod(ModTarget::FmIndex(0)) {
        record.controls.live_controls[3] = 0;
    }
}

/// The event for the renderer, and what its voice leaves out.
fn audio_event(
    event: &Event,
    sample_rate: u32,
    cps: f64,
    generation_base: u64,
    catalog: &SampleCatalog,
) -> Result<(AudioEvent, Option<&'static str>), VoiceError> {
    let event_cps = event
        .cps
        .filter(|c| c.is_finite() && *c > 0.0)
        .unwrap_or(cps);
    let onset = outlet::voice(
        &event.value,
        event.duration.to_f64() / event_cps,
        event.target_time,
        event.whole_begin.to_f64(),
        sample_rate,
        event_cps,
        catalog,
    )?;
    let left_out = outlet::left_out(&onset);
    let mut record = AudioEvent {
        onset_id: event.onset_id,
        generation: event.generation.wrapping_add(generation_base),
        ui_visuals: event.ui_visuals,
        target_frame: onset.onset_frame,
        onset_lead: onset.onset_lead,
        freq_hz: onset.freq_hz,
        gain: onset.gain,
        duration_secs: onset.duration_secs,
        controls: onset.controls,
        sample: onset.sample,
        wavetable: onset.wavetable,
        synth: onset.synth,
        cut: onset.cut,
    };
    bind_live_controls(&mut record, event.live_controls);
    Ok((record, left_out))
}

fn voice_end(event: &WireEvent, sample_rate: u32) -> u64 {
    let mut secs = f64::from(event.duration_secs) + f64::from(event.controls.envelope.release_secs);
    if event.sample.is_some() {
        secs = secs.max(SAMPLE_VOICE_SECS);
    }
    let frames = (secs * f64::from(sample_rate)).ceil() as u64;
    event.target_frame.saturating_add(frames)
}

impl Engine {
    fn parse(&self, text_len: usize, control_id: u32, waveform: u32) -> Result<Pattern, String> {
        let bytes = self
            .text
            .get(..text_len)
            .ok_or_else(|| format!("the text is longer than {TEXT_CAPACITY} bytes"))?;
        let text = std::str::from_utf8(bytes).map_err(|_| "the text is not UTF-8".to_owned())?;
        let steps = rustel_mini::mini(text).map_err(|error| error.to_string())?;
        match control_id {
            0 => {
                let sound = WAVEFORMS
                    .get(waveform as usize)
                    .ok_or_else(|| format!("waveform {waveform} is not 0 to 3"))?;
                let notes = control("note").standalone(&steps);
                Ok(control("s").apply(&notes, Some(pure(Value::Str((*sound).into())))))
            }
            1 => Ok(control("s").standalone(&steps)),
            _ => Err(format!("control {control_id} is not 0 or 1")),
        }
    }

    fn adopt(&mut self, pattern: Pattern, frame: f64) -> i32 {
        self.layout.error_len.set(0);
        self.told.clear();
        self.requery = Requery::default();
        // The last score plays on until this one takes over. The host keeps the
        // functions of that one, and of none before it.
        self.hooks.keep_from(self.score_generation);
        self.pattern = pattern;
        self.catalog.reset_stretched_usage();
        if self.state.is_playing() {
            self.take_over(whole_frame(frame));
            inputs::retire_keys(self.takeover_cycle());
        }
        self.score_generation = self.generation;
        i32::try_from(self.engine_generation()).unwrap_or(i32::MAX)
    }

    /// Takes a move by hand, which waits until the last query for a move is
    /// `gap_secs` old.
    fn moved(&mut self, gap_secs: f64, frame: u64) {
        if self.state.is_playing() {
            self.requery.moved(gap_secs);
            self.hear_moves(frame);
            self.publish();
        }
    }

    fn hear_moves(&mut self, frame: u64) {
        if self.state.is_playing() && self.requery.take_due(frame, self.sample_rate) {
            self.take_over(frame);
        }
    }

    fn apply_lane_change(&mut self) {
        if self.state.is_playing() {
            self.requery.covered();
            self.take_over(self.turned);
            self.publish();
        } else {
            self.needs_fill = true;
        }
    }

    fn engine_generation(&self) -> u64 {
        self.generation.wrapping_add(self.generation_base)
    }

    fn fail(&mut self, message: &str) -> i32 {
        let mut len = message.len().min(ERROR_CAPACITY);
        while !message.is_char_boundary(len) {
            len -= 1;
        }
        self.error[..len].copy_from_slice(&message.as_bytes()[..len]);
        self.layout.error_len.set(len as u32);
        FAILED
    }

    /// Plays the score from its first cycle, and returns the frame of that cycle.
    fn start(&mut self, frame: u64) -> u64 {
        let lead = if self.in_file { 0 } else { PLAY_LEAD_FRAMES };
        let first_frame = frame.saturating_add(lead).max(self.launch_frame);
        let first_onset = first_frame as f64 / f64::from(self.sample_rate);
        self.clock.set(first_onset);
        self.generation =
            self.scheduler
                .replace_pattern(self.pattern.clone(), first_onset, Some(self.cps));
        self.scheduler.rebase_start_anchor(first_onset);
        self.anchor = (first_onset, 0.0);
        // What the last score plays before its line stays.
        let takeover = self.launch_frame;
        self.pending_dirty = true;
        self.held.retain(|(onset, _)| *onset < takeover);
        self.told.clear();
        binding::state::begin_score();
        self.requery = Requery::default();
        inputs::clear_keys();
        self.state = PlaybackState::Playing {
            takeover_frame: takeover,
            covered: 0,
            reach: FIRST_REACH_SECS,
        };
        first_frame
    }

    fn tempo_diverged(&self) -> bool {
        self.cps != self.scheduler.cps()
            || (self.scheduler.cycle_at_time(self.anchor.0) - self.anchor.1).abs() > 1e-6
    }

    fn take_over(&mut self, frame: u64) {
        let takeover = frame.saturating_add(LEAD_FRAMES).max(self.launch_frame);
        let edge = onset_frame_edge(takeover, self.sample_rate);
        if self.tempo_diverged() {
            self.anchor = (edge, self.scheduler.cycle_at_time(edge));
        }
        self.cut_over(takeover, edge);
    }

    fn cut_over(&mut self, takeover: u64, edge: f64) {
        self.catalog.reset_stretched_usage();
        self.generation =
            self.scheduler
                .replace_pattern(self.pattern.clone(), edge, Some(self.cps));
        let (second, cycle) = self.anchor;
        self.scheduler.rebase_anchor_from(second, cycle, edge);
        inputs::replay_keys_from(self.scheduler.cycle_at_time(edge));
        self.held.retain(|(onset, _)| *onset < takeover);
        if !self.pending.is_empty() {
            self.pending_dirty = true;
        }
        let prev_covered = match self.state {
            PlaybackState::Playing { covered, .. } => covered,
            PlaybackState::Stopped => 0,
        };
        self.state = PlaybackState::Playing {
            takeover_frame: takeover,
            covered: prev_covered,
            reach: FIRST_REACH_SECS,
        };
    }

    /// The cycle at which the score last took over.
    fn takeover_cycle(&self) -> f64 {
        let edge = onset_frame_edge(self.state.takeover_frame(), self.sample_rate);
        self.scheduler.cycle_at_time(edge)
    }

    fn queried_secs(&self, now: f64) -> f64 {
        now + self.scheduler.horizon_remaining(now)
    }

    fn adopt_position(&mut self, frame: u64) -> i32 {
        let word =
            |at: usize| u64::from(self.position[at]) | (u64::from(self.position[at + 1]) << 32);
        let float = |at: usize| f64::from_bits(word(at));
        let (generation, covered) = (word(0), word(2));
        let (second, cycle, cps) = (float(4), float(6), float(8));
        let (held, turned) = (u64::from(self.position[11]), self.position[12]);
        if !(second.is_finite() && cycle.is_finite() && cps.is_finite() && cps > 0.0) {
            return self.fail("the position holds no anchor or tempo");
        }
        self.layout.error_len.set(0);
        self.cps = cps;
        self.anchor = (second, cycle);
        self.pending.clear();
        self.pending_dirty = false;
        self.requery = Requery::default();
        // The engine that played has sounded the keys of the last seconds.
        inputs::clear_keys();
        if self.position[10] != 0 {
            let takeover = covered.max(frame.saturating_add(LEAD_FRAMES));
            let edge = onset_frame_edge(takeover, self.sample_rate);
            self.scheduler.rebase_start_anchor(edge);
            self.cut_over(takeover, edge);
            if let PlaybackState::Playing { covered: cov, .. } = &mut self.state {
                *cov = takeover;
            }
            self.seed_held(frame, covered, held, turned);
            self.generation_base = generation.wrapping_add(1).wrapping_sub(self.generation);
        } else {
            self.state = PlaybackState::Stopped;
            self.generation_base = generation.wrapping_sub(self.generation);
        }
        i32::try_from(self.engine_generation()).unwrap_or(i32::MAX)
    }

    fn prune_pending(&mut self) {
        if !self.pending_dirty {
            return;
        }
        self.pending_dirty = false;
        if !self.pending.is_empty() {
            let (generation, takeover) = (self.engine_generation(), self.state.takeover_frame());
            self.pending
                .retain(|event| event.generation == generation || event.target_frame < takeover);
        }
    }

    fn prune_held(&mut self, frame: u64) {
        if self.held.is_empty() {
            return;
        }
        let mut active = 0usize;
        self.held.retain(|(onset, end)| {
            if *end <= frame {
                return false;
            }
            if *onset <= frame {
                active += 1;
            }
            true
        });
        if active > MAX_HELD_ACTIVE {
            let mut excess = active - MAX_HELD_ACTIVE;
            self.held.retain(|(onset, _)| {
                if *onset <= frame && excess > 0 {
                    excess -= 1;
                    false
                } else {
                    true
                }
            });
        }
    }

    fn drain_queued(&mut self, max_out: usize) -> usize {
        if max_out == 0 {
            return 0;
        }
        let mut written = 0usize;
        while written < max_out {
            let Some(event) = self.audition_pending.pop_front() else {
                break;
            };
            self.records[written].write(event);
            written += 1;
        }
        if !self.pending.is_empty() && written < max_out {
            let room = SEND_BUDGET.saturating_sub(self.held.len());
            let score_count = (max_out - written).min(room).min(self.pending.len());
            for event in self.pending.drain(..score_count) {
                if event.controls.group_update.is_none() {
                    self.held
                        .push((event.target_frame, voice_end(&event, self.sample_rate)));
                }
                self.records[written].write(event);
                written += 1;
            }
        }
        written
    }

    /// Asks the score for a file up to `now`, in the steps of the terminal. A
    /// function of the score can answer by the time span that it is asked for.
    fn step_file(&mut self, now: f64, reach: f64, events: &mut Vec<Event>) -> TickStatus {
        let mut status = TickStatus::HorizonFull;
        while self.clock.now() <= now && status != TickStatus::Refused {
            let step = self.clock.now();
            binding::state::CYCLE.set(self.scheduler.cycle_at_time(step));
            status = self.scheduler.tick(&self.clock);
            events.append(&mut self.scheduler.drain_through(&self.clock, step + reach));
            self.clock.advance(FILL_SLICE_SECS);
        }
        status
    }

    fn fill_into(&mut self, frame: u64, written: &mut usize, max_out: usize) {
        let PlaybackState::Playing {
            takeover_frame,
            reach,
            ..
        } = self.state
        else {
            return;
        };
        if !self.pending.is_empty() || self.held.len() >= SEND_BUDGET {
            return;
        }
        let now = frame as f64 / f64::from(self.sample_rate);
        let through = now + reach;
        let is_covered = if self.in_file {
            self.clock.now() > now
        } else {
            !self.needs_fill
                && reach >= HORIZON_SECS
                && self.queried_secs(now) >= through - REFILL_BATCH_SECS
        };
        if is_covered {
            return;
        }
        self.needs_fill = false;
        if !self.in_file {
            self.clock.set(now);
        }
        self.scheduler.set_horizon(reach);
        let base_cap = if self.queried_secs(now) < now + 0.15 {
            INITIAL_FILL_EVENT_CAP
        } else {
            CATCHUP_FILL_EVENT_CAP
        };
        let budget_room =
            SEND_BUDGET.saturating_sub(self.held.len().saturating_add(self.pending.len()));
        let pending_room = PENDING_CAP.saturating_sub(self.pending.len());
        let direct_room = if self.pending.is_empty() {
            max_out.saturating_sub(*written)
        } else {
            0
        };
        let event_cap = base_cap
            .min(budget_room)
            .min(pending_room.saturating_add(direct_room))
            .max(1);
        let mut tick_status = TickStatus::HorizonFull;
        let mut events = std::mem::take(&mut self.events_scratch);
        events.clear();
        let mut hit_cap = false;
        rustel_core::with_callback_host(&binding::host::HOST, || {
            if self.in_file {
                tick_status = self.step_file(now, reach, &mut events);
                return;
            }
            loop {
                let remaining = through - self.queried_secs(now);
                tick_status = if remaining > FILL_SLICE_SECS * 2.0 {
                    let max_slice_cycles = (FILL_SLICE_SECS * self.scheduler.cps()).max(0.001);
                    self.scheduler
                        .tick_with_max_span_cycles(&self.clock, max_slice_cycles)
                } else {
                    self.scheduler.tick(&self.clock)
                };
                let mut batch = self.scheduler.drain_through(&self.clock, through);
                if events.is_empty() && batch.capacity() >= events.capacity() {
                    events = batch;
                } else {
                    events.append(&mut batch);
                }
                if tick_status != TickStatus::Filled || self.queried_secs(now) >= through - 1e-6 {
                    break;
                }
                if events.len() >= event_cap {
                    hit_cap = true;
                    break;
                }
            }
        });
        if hit_cap {
            self.needs_fill = true;
        }
        let next_reach = if hit_cap || self.in_file {
            reach
        } else {
            (reach + REACH_STEP_SECS).min(HORIZON_SECS)
        };
        if tick_status == TickStatus::Refused {
            self.count_refused();
        }
        let thrown = self.scheduler.take_thrown();
        let cb_fail = self.scheduler.take_callback_failure();
        let contained = self.scheduler.take_contained_throw();
        let limit_msg = (tick_status == TickStatus::Refused)
            .then(|| self.scheduler.refusal().map(ToString::to_string))
            .flatten();
        let host_refusal = binding::host::refusal();
        let query_error = thrown
            .or(cb_fail)
            .or(contained)
            .or(limit_msg)
            .or(host_refusal);
        if let Some(message) = query_error {
            self.tell(frame, "query error", &message);
        }
        let queried_reach = self.queried_secs(now).min(through);
        let queried = (queried_reach * f64::from(self.sample_rate)).floor() as u64;
        self.state = PlaybackState::Playing {
            takeover_frame,
            covered: queried.max(takeover_frame),
            reach: next_reach,
        };
        let mut reserved_overflow = false;
        let mut gains = std::mem::take(&mut self.gains_scratch);
        gains.clear();
        for (at, event) in events.iter().enumerate() {
            gains.push(None);
            // An event whose function takes the place of its sound has no voice.
            if event.is_part_update
                || self.hooks.add(event, self.cps)
                || before_the_start(event.target_time, self.sample_rate)
                || event.target_time >= self.end_secs
            {
                continue;
            }
            if let Some(reason) = outlet::unsent(&event.value) {
                self.tell(frame, "voice notice", &reason);
            }
            match outlet::of(&event.value) {
                Outlet::Voice => {}
                Outlet::Midi => continue,
                Outlet::Closed(reason) => {
                    self.refuse(frame, reason);
                    continue;
                }
            }
            let (voice, notices) = with_diagnostic_policy(false, || {
                audio_event(
                    event,
                    self.sample_rate,
                    self.cps,
                    self.generation_base,
                    &self.catalog,
                )
            });
            // In play the host tells of a sound which fails to load. An export
            // has loaded all it can, so its log names the sound.
            let host_tells = !self.in_file;
            for notice in notices {
                if !(host_tells && notice.record.get("ir_fallback").is_some()) {
                    self.tell(frame, "voice notice", &notice.message);
                }
            }
            match voice {
                Ok((voice, left_out)) => {
                    gains[at] = Some(voice.gain);
                    if let Some(reason) = left_out {
                        self.tell(frame, "voice notice", reason);
                    }
                    for record in pack(voice) {
                        if self.pending.is_empty()
                            && *written < max_out
                            && (record.controls.group_update.is_some()
                                || self.held.len() < SEND_BUDGET)
                        {
                            if record.controls.group_update.is_none() {
                                self.held.push((
                                    record.target_frame,
                                    voice_end(&record, self.sample_rate),
                                ));
                            }
                            self.records[*written].write(record);
                            *written += 1;
                        } else {
                            if !reserved_overflow {
                                reserved_overflow = true;
                                let needed = events.len() - at;
                                if self.pending.capacity() == 0 {
                                    self.pending.reserve_exact(PENDING_CAP.max(needed));
                                } else if needed > self.pending.capacity() - self.pending.len() {
                                    self.pending.reserve_exact(needed);
                                }
                            }
                            self.pending.push_back(record);
                        }
                    }
                }
                Err(
                    VoiceError::SampleLoading(_)
                    | VoiceError::SampleFailed(_)
                    | VoiceError::UnknownSound(_),
                ) if host_tells => self.count_refused(),
                Err(error) => self.refuse(frame, &error.to_string()),
            }
        }
        if !self.in_file {
            self.trace_scratch.clear();
            self.scheduler
                .drain_trace_events_into(&mut self.trace_scratch);
            trace::encode_turn_traces(
                &self.trace_scratch,
                &events,
                &gains,
                self.sample_rate,
                self.cps,
                self.generation_base,
                &mut self.trace_json,
            );
        }
        events.clear();
        self.events_scratch = events;
        self.gains_scratch = gains;
    }

    fn count_refused(&self) {
        self.layout
            .refused
            .set(self.layout.refused.get().wrapping_add(1));
    }

    /// Counts an event which plays no sound, and logs why.
    fn refuse(&mut self, frame: u64, reason: &str) {
        self.count_refused();
        self.tell(frame, "voice refused", reason);
    }

    /// Logs why the score does not play as written, as `[voice refused]
    /// unsupported fmwave4: bogus`. The same reason logs one time until the
    /// score changes, starts or stops.
    fn tell(&mut self, frame: u64, kind: &str, reason: &str) {
        let line = format!("[{kind}] {reason}");
        if self.told.len() >= MAX_TOLD || self.told.contains(&line) {
            return;
        }
        let generation = self.engine_generation();
        trace::append_log_trace(&mut self.trace_json, frame, generation, &line);
        self.told.push(line);
    }

    fn publish(&mut self) {
        let low = |value: u64| value as u32;
        let high = |value: u64| (value >> 32) as u32;
        let generation = self.engine_generation();
        let takeover = self.state.takeover_frame();
        self.control = [
            low(generation),
            high(generation),
            low(takeover),
            high(takeover),
            // The limit of `setMaxPolyphony`, or 0.
            settings::max_polyphony().unwrap_or(0) as u32,
            0,
            0,
            0,
        ];
    }

    /// What a turn does for the functions of the score: the time `getTime()`
    /// reads, and the functions which are due.
    fn serve_score(&mut self, frame: u64) {
        let now = frame as f64 / f64::from(self.sample_rate);
        binding::state::CYCLE.set(self.scheduler.cycle_at_time(now).max(0.0));
        let edge = onset_frame_edge(self.state.takeover_frame(), self.sample_rate);
        self.hooks.run(now, self.generation, edge);
    }

    /// Hands out the lines for the log. A score which waits to play and one
    /// which the engine refused logged theirs too.
    fn drain_log(&mut self, frame: u64) {
        let generation = self.engine_generation();
        for line in binding::state::take_log() {
            // An export prints nothing. Its log tells what the file lacks.
            if !self.in_file || line.starts_with("[query error]") {
                trace::append_log_trace(&mut self.trace_json, frame, generation, &line);
            }
        }
    }

    fn refresh_position(&mut self) {
        let covered = match self.state {
            PlaybackState::Playing { covered, .. } => self
                .pending
                .front()
                .map_or(covered, |event| event.target_frame.min(covered)),
            PlaybackState::Stopped => 0,
        };
        let low = |value: u64| value as u32;
        let high = |value: u64| (value >> 32) as u32;
        let generation = self.engine_generation();
        let sched_cps = self.scheduler.cps();
        let (anchor_sec, anchor_cyc, anchor_cps) = if self.state.is_playing()
            && sched_cps.is_finite()
            && sched_cps > 0.0
            && self.tempo_diverged()
        {
            let now = self.turned as f64 / f64::from(self.sample_rate);
            let cyc = self.scheduler.cycle_at_time(now);
            if cyc.is_finite() {
                (now, cyc, sched_cps)
            } else {
                (self.anchor.0, self.anchor.1, self.cps)
            }
        } else {
            (self.anchor.0, self.anchor.1, self.cps)
        };
        let (second, cycle, cps) = (
            anchor_sec.to_bits(),
            anchor_cyc.to_bits(),
            anchor_cps.to_bits(),
        );
        self.position = [
            low(generation),
            high(generation),
            low(covered),
            high(covered),
            low(second),
            high(second),
            low(cycle),
            high(cycle),
            low(cps),
            high(cps),
            u32::from(self.state.is_playing()),
            self.held.len() as u32,
            self.turned as u32,
        ];
    }

    fn seed_held(&mut self, frame: u64, covered: u64, held: u64, turned: u32) {
        let last = frame.saturating_sub(u64::from((frame as u32).wrapping_sub(turned)));
        let span = covered.saturating_sub(last).max(1);
        let left = covered.saturating_sub(frame);
        let count = (held * left).div_ceil(span).min(held);
        self.held = (1..=count)
            .map(|index| (0, frame + left * index / count))
            .collect();
    }

    fn read_scratch_str(&self, len: u32) -> Option<&str> {
        std::str::from_utf8(self.scratch.get(..len as usize)?).ok()
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_init(sample_rate: u32) -> *const EngineLayout {
    if !(8_000..=384_000).contains(&sample_rate) {
        return ptr::null();
    }
    let mut scheduler = Scheduler::new(Arc::new(Transport::default()), DEFAULT_CPS, HORIZON_SECS);
    scheduler.set_trace_enabled(true);
    let mut state = Box::new(Engine {
        sample_rate,
        scheduler,
        clock: VirtualClock::new(0.0),
        pattern: silence(),
        cps: DEFAULT_CPS,
        anchor: (0.0, 0.0),
        state: PlaybackState::Stopped,
        generation: 0,
        generation_base: 0,
        pending: VecDeque::new(),
        pending_dirty: false,
        hooks: binding::hooks::Hooks::default(),
        score_generation: 0,
        audition_pending: VecDeque::new(),
        audition_epoch: 1,
        audition_onset_id: 1 << 60,
        held: Vec::new(),
        turned: 0,
        launch_frame: 0,
        requery: Requery::default(),
        catalog: SampleCatalog::default(),
        awaited: Vec::new(),
        needs_fill: true,
        end_secs: f64::INFINITY,
        in_file: false,
        events_scratch: Vec::new(),
        gains_scratch: Vec::new(),
        trace_scratch: Vec::with_capacity(64),
        trace_json: String::new(),
        told: Vec::new(),
        scratch: Vec::new(),
        text: vec![0; TEXT_CAPACITY].into_boxed_slice(),
        error: vec![0; ERROR_CAPACITY].into_boxed_slice(),
        records: Box::new_uninit_slice(RECORD_CAPACITY),
        control: [0; PUBLISHED_WORDS],
        position: [0; POSITION_WORDS],
        canonical: canonical_event(),
        layout: EngineLayout {
            text: ptr::null_mut(),
            text_capacity: TEXT_CAPACITY,
            error: ptr::null(),
            error_len: Cell::new(0),
            records: ptr::null(),
            record_bytes: size_of::<WireEvent>(),
            record_capacity: RECORD_CAPACITY,
            control: ptr::null(),
            refused: Cell::new(0),
            position: ptr::null_mut(),
        },
    });
    state.layout.text = state.text.as_mut_ptr();
    state.layout.error = state.error.as_mut_ptr().cast_const();
    state.layout.records = state.records.as_mut_ptr().cast_const().cast();
    state.layout.control = state.control.as_mut_ptr().cast_const();
    state.layout.position = state.position.as_mut_ptr();
    let layout = &raw const state.layout;
    // SAFETY: single thread, no active references into slot.
    unsafe { *ENGINE.0.get() = Some(state) };
    layout
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_scratch(bytes: u32) -> *mut u8 {
    let Some(engine) = engine() else {
        return ptr::null_mut();
    };
    if engine.scratch.len() < bytes as usize {
        engine.scratch.resize(bytes as usize, 0);
    }
    engine.scratch.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_scratch_ptr() -> *const u8 {
    engine().map_or(ptr::null(), |engine| engine.scratch.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_pattern(
    text_len: u32,
    control: u32,
    waveform: u32,
    frame: f64,
) -> i32 {
    let Some(engine) = engine() else {
        return FAILED;
    };
    match engine.parse(text_len as usize, control, waveform) {
        Ok(pattern) => engine.adopt(pattern, frame),
        Err(message) => engine.fail(&message),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_score(handle: u32, frame: f64) -> i32 {
    let Some(engine) = engine() else {
        return FAILED;
    };
    match binding::state::pattern(handle) {
        Some(pattern) => engine.adopt(pattern, frame),
        None => engine.fail("the handle names no live pattern"),
    }
}

/// Fails with the reason when the score may not replace the one that plays.
/// Ask before the tempo and the score change, so a refused score changes
/// nothing. A `cps` which is no tempo means the tempo that plays.
#[unsafe(no_mangle)]
pub extern "C" fn engine_check_score(handle: u32, cps: f64) -> i32 {
    let Some(engine) = engine() else {
        return FAILED;
    };
    let Some(pattern) = binding::state::pattern(handle) else {
        return engine.fail("the handle names no live pattern");
    };
    let refusal = outlet::first_refusal(
        &pattern,
        engine.state.is_playing(),
        engine.sample_rate,
        if cps > 0.0 { cps } else { engine.cps },
        &Expected(&engine.catalog),
    );
    refusal.map_or(0, |reason| engine.fail(&reason))
}

/// Lists the sounds of the two cycles which a score plays first, from cycle
/// `begin` on. Their wait can cost it that place, so the list has the two cycles
/// from `step` cycles later on too. Tells how many have neither come nor failed.
/// A negative `begin` is the cycle that plays now, and a `step` of 0 no place.
/// A handle which names no pattern goes through the last list again: it asks the
/// host for the sounds which are missing, and drops the others.
#[unsafe(no_mangle)]
pub extern "C" fn engine_await_sounds(handle: u32, cps: f64, begin: f64, step: f64) -> u32 {
    let Some(engine) = engine() else { return 0 };
    let catalog = &engine.catalog;
    if let Some(pattern) = binding::state::pattern(handle) {
        let now = engine.turned as f64 / f64::from(engine.sample_rate);
        let begin = if begin < 0.0 && engine.state.is_playing() {
            engine.scheduler.cycle_at_time(now)
        } else {
            begin.max(0.0)
        };
        let places = [begin, begin + step]
            .map(|cycle| Fraction::from_f64(cycle).unwrap_or_else(|| Fraction::from(0)));
        engine.awaited = outlet::sounds_ahead(
            &pattern,
            if step > 0.0 { &places } else { &places[..1] },
            engine.sample_rate,
            if cps > 0.0 { cps } else { engine.cps },
            catalog,
        );
        let missing = engine.awaited.iter().filter(|wanted| catalog.lacks(wanted));
        return missing.count() as u32;
    }
    engine.awaited.retain(|wanted| catalog.awaits(wanted));
    engine.awaited.len() as u32
}

/// Drops what the last score logged. The host calls it for a score which it
/// evaluated before, and which logged the same lines then.
#[unsafe(no_mangle)]
pub extern "C" fn engine_forget_log() {
    binding::state::forget_log();
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_cps(cps: f64, frame: f64) {
    let Some(engine) = engine() else { return };
    if !cps.is_finite() || cps <= 0.0 {
        return;
    }
    engine.cps = cps;
    if engine.state.is_playing() {
        engine.take_over(whole_frame(frame));
    }
}

/// The tempo that plays, in cycles per second. `getCps()` reads it when the
/// score stages no tempo of its own.
#[unsafe(no_mangle)]
pub extern "C" fn engine_cps() -> f64 {
    engine().map_or(DEFAULT_CPS, |engine| engine.cps)
}

/// The frame of the start of `cycle`. A score which sets its tempo as it plays moves the frames
/// of the cycles ahead.
#[unsafe(no_mangle)]
pub extern "C" fn engine_cycle_frame(cycle: f64) -> f64 {
    let (Some(engine), Some(cycle)) = (engine(), Fraction::from_f64(cycle)) else {
        return f64::INFINITY;
    };
    let time = engine.scheduler.time_at_cycle(cycle);
    if engine.in_file {
        return (time * f64::from(engine.sample_rate)).round();
    }
    onset_frame_at(time, engine.sample_rate) as f64
}

/// The next score plays from the start of `cycle` of the clock that runs now.
/// A cycle in the past holds nothing.
#[unsafe(no_mangle)]
pub extern "C" fn engine_launch_at(cycle: f64) {
    let frame = whole_frame(engine_cycle_frame(cycle));
    if let Some(engine) = engine() {
        engine.launch_frame = frame;
    }
}

/// Starts the score, and returns the frame of its first cycle.
#[unsafe(no_mangle)]
pub extern "C" fn engine_play(frame: f64) -> f64 {
    engine().map_or(frame, |engine| engine.start(whole_frame(frame)) as f64)
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_stop() {
    if let Some(engine) = engine() {
        engine.state = PlaybackState::Stopped;
        engine.launch_frame = 0;
        engine.pending.clear();
        engine.pending_dirty = false;
        engine.audition_pending.clear();
        engine.held.clear();
        engine.trace_json.clear();
        engine.told.clear();
        engine.requery = Requery::default();
        engine.hooks.clear();
        binding::state::CYCLE.set(0.0);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_turn(frame: f64, free_records: u32) -> u32 {
    let Some(engine) = engine() else { return 0 };
    let frame_u64 = whole_frame(frame);
    engine.trace_json.clear();
    inputs::set_clock(frame_u64, engine.sample_rate);
    engine.hear_moves(frame_u64);
    engine.prune_pending();
    engine.prune_held(frame_u64);
    engine.turned = frame_u64;
    let max_out = (free_records as usize).min(RECORD_CAPACITY);
    let mut written = engine.drain_queued(max_out);
    binding::generators::as_it_plays(|| {
        if engine.state.is_playing() {
            engine.fill_into(frame_u64, &mut written, max_out);
            engine.serve_score(frame_u64);
        }
        engine.drain_log(frame_u64);
        engine.publish();
    });
    engine.refresh_position();
    written as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_trace_ptr() -> *const u8 {
    engine().map_or(ptr::null(), |e| e.trace_json.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_trace_len() -> u32 {
    engine().map_or(0, |e| e.trace_json.len() as u32)
}

/// Lets the notes go into a file. The first cycle is at frame 0.
#[unsafe(no_mangle)]
pub extern "C" fn engine_start_file() {
    if let Some(engine) = engine() {
        engine.in_file = true;
        engine.scheduler.set_trace_enabled(false);
    }
}

/// Sets the frame where a file ends. The voices from there on are left out.
#[unsafe(no_mangle)]
pub extern "C" fn engine_set_end(frame: f64) {
    if let Some(engine) = engine() {
        engine.end_secs = frame / f64::from(engine.sample_rate);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_position() {
    if let Some(engine) = engine() {
        engine.refresh_position();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_adopt(frame: f64) -> i32 {
    let Some(engine) = engine() else {
        return FAILED;
    };
    engine.adopt_position(whole_frame(frame))
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_canonical_event() -> *const u8 {
    engine().map_or(ptr::null(), |engine| {
        ptr::from_ref(&engine.canonical).cast()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_install_scales(len: u32) -> i32 {
    let Some(engine) = engine() else {
        return FAILED;
    };
    let Some(json) = engine.read_scratch_str(len) else {
        return engine.fail("scale table is not UTF-8");
    };
    match rustel_core::tune::install_tuning_list(json) {
        Ok(count) => count as i32,
        Err(message) => engine.fail(&message),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_scales_loaded() -> u32 {
    u32::from(rustel_core::tune::Tune::scale_count() > 0)
}

fn scratch_str(scratch: &[u8], len: u32) -> Option<&str> {
    std::str::from_utf8(scratch.get(..len as usize)?).ok()
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_sample_variants(name_len: u32, count: u32) {
    let Some(engine) = engine() else { return };
    let Some(raw) = scratch_str(&engine.scratch, name_len) else {
        return;
    };
    if let Some((name, csv)) = raw.split_once('\0') {
        let mut keys = Vec::new();
        let mut all_valid = true;
        for part in csv.split(',') {
            if let Some(midi) = samples::parse_note_key(part) {
                keys.push(midi);
            } else {
                all_valid = false;
                break;
            }
        }
        if all_valid && !keys.is_empty() {
            engine.catalog.set_note_keys(name, keys);
            return;
        }
        engine.catalog.set_variant_count(name, count);
        return;
    }
    engine.catalog.set_variant_count(raw, count);
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_register_sample(
    name_len: u32,
    variant: u32,
    id: u32,
    duration_secs: f32,
    preview_begin: f32,
) {
    let Some(engine) = engine() else { return };
    let Some(name) = scratch_str(&engine.scratch, name_len) else {
        return;
    };
    let meta = SampleMeta {
        id: SampleId(id),
        preview_begin: if (0.0..1.0).contains(&preview_begin) {
            preview_begin
        } else {
            0.0
        },
        duration_secs: samples::sanitize_duration_secs(f64::from(duration_secs)),
        transpose: 0.0,
        loop_secs: None,
        envelope_peak: 1.0,
        soundfont: false,
    };
    engine.catalog.register_ready(name, variant, meta);
    engine.needs_fill = true;
}

/// Registers a body rendered by `timeStretch`: the region of `sound` at
/// `variant`, stretched by `ratio`, now seated in `id`.
#[unsafe(no_mangle)]
pub extern "C" fn engine_register_stretched_sample(
    name_len: u32,
    variant: u32,
    ratio: f64,
    begin: f64,
    end: f64,
    id: u32,
    duration_secs: f32,
) {
    let Some(engine) = engine() else { return };
    let Some(name) = scratch_str(&engine.scratch, name_len) else {
        return;
    };
    engine.catalog.register_stretched_ready(
        name,
        variant,
        ratio as f32,
        (begin, end),
        SampleId(id),
        f64::from(duration_secs),
    );
    engine.needs_fill = true;
}

/// Forgets or fails a derived body. `state`: 0=absent, 1=loading, 3=failed.
#[unsafe(no_mangle)]
pub extern "C" fn engine_set_stretched_state(
    name_len: u32,
    variant: u32,
    ratio: f64,
    begin: f64,
    end: f64,
    state: u32,
) {
    let Some(engine) = engine() else { return };
    let Some(name) = scratch_str(&engine.scratch, name_len) else {
        return;
    };
    engine
        .catalog
        .set_stretched_state(name, variant, ratio as f32, (begin, end), state);
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_begin_font() {
    if let Some(engine) = engine() {
        engine.catalog.begin_font();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_push_font_zone(
    id: u32,
    key_lo: f32,
    key_hi: f32,
    base_detune: f32,
    duration_secs: f32,
    loop_start: f32,
    loop_end: f32,
    has_loop: u32,
) {
    let Some(engine) = engine() else { return };
    engine.catalog.push_font_zone(FontZone {
        id: SampleId(id),
        key_lo: f64::from(key_lo),
        key_hi: f64::from(key_hi),
        base_detune: f64::from(base_detune),
        duration_secs: samples::sanitize_duration_secs(f64::from(duration_secs)),
        loop_secs: (has_loop != 0).then_some((f64::from(loop_start), f64::from(loop_end))),
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_commit_font(name_len: u32, variant: u32) {
    let Some(engine) = engine() else { return };
    let Some(name) = scratch_str(&engine.scratch, name_len) else {
        return;
    };
    engine.catalog.commit_font(name, variant);
    engine.needs_fill = true;
}

/// state: 0=unknown/evicted, 1=loading, 3=failed.
#[unsafe(no_mangle)]
pub extern "C" fn engine_set_sample_state(name_len: u32, variant: u32, state: u32) {
    let Some(engine) = engine() else { return };
    let Some(name) = scratch_str(&engine.scratch, name_len) else {
        return;
    };
    let slot = match state {
        1 => Some(SlotState::Loading),
        3 => Some(SlotState::Failed),
        _ => None,
    };
    engine.catalog.set_state(name, variant, slot);
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_clear_samples() {
    if let Some(engine) = engine() {
        engine.catalog.clear();
        engine.needs_fill = true;
        if engine.state.is_playing() {
            engine.take_over(engine.turned);
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_take_sample_requests() -> u32 {
    let Some(engine) = engine() else { return 0 };
    let json = engine.catalog.take_requests_json();
    if json.is_empty() {
        return 0;
    }
    engine.scratch.clear();
    engine.scratch.extend_from_slice(json.as_bytes());
    json.len() as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_slider(name_len: u32, value: f64, frame: f64) -> u64 {
    let Some(engine) = engine() else { return 0 };
    if !value.is_finite() {
        return 0;
    }
    let Some(id) = scratch_str(&engine.scratch, name_len) else {
        return 0;
    };
    let frame = whole_frame(frame);
    inputs::set_clock(frame, engine.sample_rate);
    let (binding, changed) = sliders::set_value(id, value);
    let is_key = id.starts_with("key ");
    if changed {
        engine.moved(if is_key { KEY_SECS } else { CONTROL_SECS }, frame);
    }
    binding
}

/// Takes a message of a MIDI input: the place of the input in the list, the
/// status and its two values, one byte each. The scratch holds the names of
/// the inputs, one on each line, with a tab before one that is off. With no
/// message, the log tells which input of the score is off or not in the list.
#[unsafe(no_mangle)]
pub extern "C" fn engine_midi(names_len: u32, message: u32, frame: f64) {
    let Some(engine) = engine() else { return };
    let Some(names) = scratch_str(&engine.scratch, names_len) else {
        return;
    };
    if message == 0 {
        return inputs::check(names);
    }
    let names = inputs::names(names);
    let [device, message @ ..] = message.to_be_bytes();
    let frame = whole_frame(frame);
    inputs::set_clock(frame, engine.sample_rate);
    if let Some(gap_secs) = inputs::hear(&names, usize::from(device), message) {
        engine.moved(gap_secs, frame);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_slider_bindings() -> u32 {
    let Some(engine) = engine() else { return 0 };
    let json = sliders::bindings_json();
    engine.scratch.clear();
    engine.scratch.extend_from_slice(json.as_bytes());
    json.len() as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_lane_mute(lane: u32, muted: u32) {
    if let Some(engine) = engine() {
        engine
            .scheduler
            .lane_controls_mut()
            .set_mute(lane, muted != 0);
        engine.apply_lane_change();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_lane_solo(lane: i32) {
    if let Some(engine) = engine() {
        let solo = u32::try_from(lane).ok();
        engine.scheduler.lane_controls_mut().set_solo(solo);
        engine.apply_lane_change();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_lane_transpose(lane: u32, semitones: i32) {
    if let Some(engine) = engine() {
        let clamped = semitones.clamp(-48, 48) as i16;
        engine
            .scheduler
            .lane_controls_mut()
            .set_transpose(lane, clamped);
        engine.apply_lane_change();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_clear_lane_controls() {
    if let Some(engine) = engine() {
        engine.scheduler.lane_controls_mut().clear();
        engine.apply_lane_change();
    }
}

/// Queues real Rustel-DSP audition voices (synths, default/local samples, GM soundfonts,
/// chords, or ascending scale runs) into `audition_pending` with `piano = true` and `preview_epoch`.
///
/// Scratch layout: bytes `0..sound_len` hold UTF-8 sound name; bytes `sound_len..sound_len+notes_len`
/// hold optional comma-separated MIDI note numbers (empty for sample/drum hits).
/// Returns: `1` queued, `2` missing sample requested (auto-replay once ready), `0` nothing queued, `-1` error.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_audition(
    sound_len: u32,
    notes_len: u32,
    variant: u32,
    step_ms: f32,
    duration_ms: f32,
    gain: f32,
    choke: u32,
    frame: f64,
) -> i32 {
    let Some(engine) = engine() else {
        return FAILED;
    };
    let s_end = sound_len as usize;
    let n_end = s_end.saturating_add(notes_len as usize);
    let Some(raw) = engine.scratch.get(..n_end) else {
        return FAILED;
    };
    let Ok(sound) = std::str::from_utf8(&raw[..s_end]) else {
        return FAILED;
    };
    let Ok(notes_str) = std::str::from_utf8(&raw[s_end..n_end]) else {
        return FAILED;
    };
    let sound = sound.trim();
    if sound.is_empty() {
        return 0;
    }
    let mut midi_notes: Vec<f64> = Vec::new();
    for part in notes_str.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(midi) = trimmed.parse::<f64>()
            && midi.is_finite()
        {
            midi_notes.push(midi.clamp(0.0, 127.0));
        }
    }

    if choke != 0 {
        engine.audition_epoch = engine.audition_epoch.wrapping_add(1).max(1);
        engine.audition_pending.clear();
    }
    let epoch = engine.audition_epoch;
    let sr = engine.sample_rate.max(1);
    const AUDITION_LEAD_FRAMES: u64 = 128;
    let base_secs =
        (whole_frame(frame).saturating_add(AUDITION_LEAD_FRAMES)) as f64 / f64::from(sr);
    // Fit the full run, including the final release, in the preview window.
    const PREVIEW_MS: f32 = 1500.0;
    const RELEASE_MS: f32 = 20.0;
    let count = midi_notes.len().max(1);
    let gate_ms = if duration_ms.is_finite() {
        duration_ms.clamp(40.0, PREVIEW_MS - RELEASE_MS)
    } else {
        500.0
    };
    let dur_secs = f64::from(gate_ms) / 1000.0;
    let step_secs = f64::from(if count > 1 && step_ms.is_finite() {
        step_ms.clamp(
            0.0,
            (PREVIEW_MS - RELEASE_MS - gate_ms) / (count - 1) as f32,
        )
    } else {
        0.0
    }) / 1000.0;
    let g = f64::from(if gain.is_finite() {
        gain.clamp(0.0, 2.0)
    } else {
        0.85
    });

    engine.catalog.clear_failed(sound);
    let requests_before = engine.catalog.pending_request_count();
    let mut queued = 0i32;
    let mut any_muted_sample = false;

    for idx in 0..count {
        let mut map = OrderedMap::new();
        map.insert("s".to_owned(), Value::Str(sound.into()));
        if variant != u32::MAX {
            map.insert("n".to_owned(), Value::F64(f64::from(variant)));
        }
        if let Some(&midi) = midi_notes.get(idx) {
            map.insert("note".to_owned(), Value::F64(midi));
        }
        map.insert("gain".to_owned(), Value::F64(g));

        let onset_id = engine.audition_onset_id;
        engine.audition_onset_id = engine.audition_onset_id.wrapping_add(1);
        let target_time = base_secs + (idx as f64) * step_secs;

        let Ok(onset) = resolve_hap_value(
            &Value::Object(map),
            onset_id,
            dur_secs,
            target_time,
            sr,
            engine.cps,
            &engine.catalog,
        ) else {
            continue;
        };
        if onset.sample.is_some_and(|s| s.muted) {
            any_muted_sample = true;
            continue;
        }
        let mut record = AudioEvent {
            onset_id,
            generation: engine.engine_generation(),
            ui_visuals: AUDITION_VISUAL_BIT,
            target_frame: onset.onset_frame,
            onset_lead: onset.onset_lead,
            freq_hz: onset.freq_hz,
            gain: onset.gain,
            duration_secs: gate_ms / 1000.0,
            controls: onset.controls,
            sample: onset.sample,
            wavetable: onset.wavetable,
            synth: onset.synth,
            cut: onset.cut,
        };
        if let Some(sample) = &mut record.sample {
            sample.begin = engine.catalog.preview_begin(sound, sample.sample);
            // Slice gates follow the entire file. Only the preview uses the note gate.
            sample.hold = SampleHold::Hap;
        }
        record.controls.envelope.release_secs = RELEASE_MS / 1000.0;
        record.controls.piano = true;
        record.controls.preview_epoch = epoch;
        record.controls.live_controls[0] = AUDITION_GAIN_BINDING;
        engine.audition_pending.extend(pack(record));
        queued += 1;
    }

    if queued == 0 && (any_muted_sample || engine.catalog.pending_request_count() > requests_before)
    {
        return 2;
    }
    i32::from(queued > 0)
}

/// Immediately chokes active audition voices without affecting any playing score.
#[unsafe(no_mangle)]
pub extern "C" fn engine_audition_stop(frame: f64) -> i32 {
    let Some(engine) = engine() else {
        return FAILED;
    };
    engine.audition_epoch = engine.audition_epoch.wrapping_add(1).max(1);
    engine.audition_pending.clear();
    let onset_id = engine.audition_onset_id;
    engine.audition_onset_id = engine.audition_onset_id.wrapping_add(1);
    let controls = OscillatorControls {
        piano: true,
        preview_epoch: engine.audition_epoch,
        ..OscillatorControls::default()
    };
    let record = AudioEvent {
        onset_id,
        generation: engine.engine_generation(),
        ui_visuals: AUDITION_VISUAL_BIT,
        target_frame: whole_frame(frame),
        onset_lead: 0.0,
        freq_hz: 440.0,
        gain: 0.0,
        duration_secs: 0.001,
        controls,
        sample: None,
        wavetable: None,
        synth: None,
        cut: None,
    };
    engine.audition_pending.extend(pack(record));
    1
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENGINE_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn a_voice_with_a_bad_control_logs_why_one_time() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert!(!engine_init(48_000).is_null());
        let voice = OrderedMap::from_entries([
            ("s".to_string(), Value::Str("sine".into())),
            ("fmi".to_string(), Value::F64(2.0)),
            ("fmwave".to_string(), Value::Str("bogus".into())),
        ]);
        let score = rustel_core::fastcat(vec![pure(Value::Object(voice)); 4]);
        assert_eq!(engine().unwrap().adopt(score, 0.0), 0);
        engine_play(0.0);
        let mut logs = String::new();
        for turn in 0..20u64 {
            assert_eq!(engine_turn((turn * 4800) as f64, RECORD_CAPACITY as u32), 0);
            logs.push_str(&engine().unwrap().trace_json);
        }
        assert_eq!(
            logs.matches("[voice refused] unsupported fmwave: bogus")
                .count(),
            1
        );
    }

    /// An event for another output makes no sound here, and neither does one
    /// with a control which is no number. A note for a MIDI port is no
    /// refusal, as the page sends it. A voice which lacks a part says so.
    #[test]
    fn an_event_which_the_app_cannot_play_has_no_voice_and_a_reason() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert!(!engine_init(48_000).is_null());
        let event = |controls: &[(&str, Value)]| {
            pure(Value::Object(OrderedMap::from_entries(
                controls
                    .iter()
                    .map(|(name, value)| ((*name).to_string(), value.clone())),
            )))
        };
        let text = |text: &str| Value::Str(text.into());
        let speech = Value::Object(OrderedMap::from_entries([("text".into(), text("hi"))]));
        let score = rustel_core::fastcat(vec![
            event(&[("note", Value::F64(60.0)), ("midiport", text("out"))]),
            event(&[("s", text("bd")), ("midiport", text("out"))]),
            event(&[("s", text("bd")), ("superdirt", Value::Bool(true))]),
            event(&[("s", text("sine")), ("gain", Value::F64(f64::NAN))]),
            event(&[("s", text("sawtooth")), ("n", Value::F64(4.0))]),
            event(&[("s", text("in"))]),
            event(&[
                ("note", Value::F64(60.0)),
                ("midiport", text("out")),
                ("ccn", Value::F64(200.0)),
                ("ccv", Value::F64(1.0)),
            ]),
            event(&[("note", Value::F64(60.0)), ("talkit", speech)]),
        ]);
        assert_eq!(engine().unwrap().adopt(score, 0.0), 0);
        engine_play(0.0);
        let mut voices = 0;
        let mut logs = String::new();
        for turn in 0..20u64 {
            voices += engine_turn((turn * 4800) as f64, RECORD_CAPACITY as u32);
            logs.push_str(&engine().unwrap().trace_json);
        }
        assert_eq!(voices, 4, "the synth and the input of two cycles");
        assert_eq!(logs.matches("[voice refused]").count(), 4, "{logs}");
        for reason in [
            "talkit() runs only in native rustel",
            "midi() has no message to send",
            "superdirt() runs only in native rustel",
            "gain must be a finite number",
            "plays only in native rustel: the web app gives a score no audio input",
            "ccn 200 is not a controller number from 0 to 127",
        ] {
            assert_eq!(logs.matches(reason).count(), 1, "{reason}: {logs}");
        }
    }

    #[test]
    fn a_long_message_is_cut_on_a_character_boundary() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // SAFETY: layout stays live until next init.
        let layout = unsafe { engine_init(48_000).as_ref() }.expect("the engine starts");
        let message = format!("{}é", "a".repeat(ERROR_CAPACITY - 1));
        assert_eq!(engine().unwrap().fail(&message), FAILED);
        assert_eq!(layout.error_len.get() as usize, ERROR_CAPACITY - 1);
    }

    #[test]
    fn audition_queues_scale_notes_while_stopped() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert!(!engine_init(48_000).is_null());
        let sound = b"triangle";
        let notes = b"60,64,67";
        let ptr = engine_scratch((sound.len() + notes.len()) as u32);
        unsafe {
            ptr::copy_nonoverlapping(sound.as_ptr(), ptr, sound.len());
            ptr::copy_nonoverlapping(notes.as_ptr(), ptr.add(sound.len()), notes.len());
        }
        let rc = engine_audition(
            sound.len() as u32,
            notes.len() as u32,
            u32::MAX,
            100.0,
            240.0,
            0.85,
            1,
            96_000.0,
        );
        assert_eq!(rc, 1, "expected audition to queue triangle notes");
        let written = engine_turn(96_000.0, 64);
        assert_eq!(written, 3, "expected 3 records drained while stopped");
        {
            let eng = engine().expect("engine is live");
            // SAFETY: engine_turn initialized the first `written` slots in `records`.
            let recs: Vec<&WireEvent> = eng.records[..written as usize]
                .iter()
                .map(|slot| unsafe { slot.assume_init_ref() })
                .collect();
            assert!(
                recs.iter()
                    .all(|r| r.controls.piano && r.ui_visuals == AUDITION_VISUAL_BIT)
            );
            assert!(recs[0].freq_hz > 250.0 && recs[2].freq_hz > recs[0].freq_hz);
        }
        assert_eq!(engine_audition_stop(96_500.0), 1);
        let stop_n = engine_turn(96_500.0, 64);
        assert_eq!(stop_n, 1);
        let eng = engine().expect("engine is live");
        // SAFETY: engine_turn initialized slot 0 in `records`.
        let stop_rec = unsafe { eng.records[0].assume_init_ref() };
        assert!(stop_rec.controls.piano);
        assert!(!stop_rec.controls.choke_only);
        assert_eq!(stop_rec.cut, None);
        assert_eq!(stop_rec.gain, 0.0);
    }

    #[test]
    fn engine_init_validates_sample_rate_and_tape_rollback_avoids_leaks() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert!(engine_init(0).is_null());
        assert!(engine_init(1_000).is_null());
        assert!(engine_init(1_000_000).is_null());
        assert!(!engine_init(48_000).is_null());

        use crate::binding::state::{ATOMS, TABLE, TAPE};
        use crate::binding::tape::Writer;
        use rustel_core::value::PatternValue;
        let before = TABLE.with_borrow(|t| t.live());
        // Build a nested Value::Object chain exceeding MAX_DEPTH so Writer::put errors after inserting a Pattern.
        let mut inner = Value::Pattern(Box::new(PatternValue::new(1, silence())));
        for _ in 0..70 {
            let mut m = OrderedMap::new();
            m.insert("x".into(), inner);
            inner = Value::Object(m);
        }
        let mut root_map = OrderedMap::new();
        root_map.insert(
            "pat".into(),
            Value::Pattern(Box::new(PatternValue::new(2, silence()))),
        );
        root_map.insert("deep".into(), inner);
        let root_val = Value::Object(root_map);
        TAPE.with_borrow_mut(|tape| {
            ATOMS.with_borrow_mut(|atoms| {
                TABLE.with_borrow_mut(|table| {
                    let mut writer = Writer::new(tape, atoms);
                    assert!(writer.value(&root_val, table).is_err());
                    writer.rollback(table);
                });
            });
        });
        assert_eq!(TABLE.with_borrow(|t| t.live()), before);
    }

    #[test]
    fn direct_emit_skips_pending_on_normal_scores_and_bounds_pending_under_dense_load() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let layout = unsafe { engine_init(48_000).as_ref() }.expect("engine init");
        engine_set_cps(1.0, 0.0);
        let normal = b"c3 e3 g3 c4";
        unsafe { ptr::copy_nonoverlapping(normal.as_ptr(), layout.text, normal.len()) };
        assert_eq!(engine_set_pattern(normal.len() as u32, 0, 0, 0.0), 0);
        engine_play(0.0);
        let mut total_normal = 0u32;
        for turn in 0..100u64 {
            total_normal += engine_turn((turn * 480) as f64, RECORD_CAPACITY as u32);
        }
        assert!(total_normal >= 8);
        assert_eq!(
            engine().unwrap().pending.capacity(),
            0,
            "normal scores should write directly into records without allocating pending"
        );

        // Ultra-dense score (~2,048 events/sec) saturates SEND_BUDGET; pending must stay bounded.
        let layout = unsafe { engine_init(48_000).as_ref() }.expect("engine re-init");
        engine_set_cps(16.0, 0.0);
        let dense = b"c3*128";
        unsafe { ptr::copy_nonoverlapping(dense.as_ptr(), layout.text, dense.len()) };
        assert_eq!(engine_set_pattern(dense.len() as u32, 0, 0, 0.0), 0);
        engine_play(0.0);
        let mut max_pending_len = 0usize;
        let mut max_pending_cap = 0usize;
        let mut total_dense = 0u32;
        for turn in 0..200u64 {
            total_dense += engine_turn((turn * 480) as f64, RECORD_CAPACITY as u32);
            let eng = engine().unwrap();
            max_pending_len = max_pending_len.max(eng.pending.len());
            max_pending_cap = max_pending_cap.max(eng.pending.capacity());
        }
        assert!(
            total_dense > 3500,
            "expected >3500 dense events, got {total_dense}"
        );
        assert!(
            max_pending_len <= PENDING_CAP,
            "pending len grew unbounded: {max_pending_len} > {PENDING_CAP}"
        );
        assert!(
            max_pending_cap <= PENDING_CAP,
            "pending capacity exceeded PENDING_CAP: {max_pending_cap} > {PENDING_CAP}"
        );
        assert_eq!(layout.refused.get(), 0);
    }

    #[test]
    fn slider_update_immediately_requeries_prefetched_horizon() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let layout = unsafe { engine_init(48_000).as_ref() }.expect("engine init");
        engine_set_cps(2.0, 0.0);
        sliders::begin_score();
        let slider_pat = sliders::register("room0", 0.1);
        let steps = rustel_mini::mini("c3 e3 g3 c4").unwrap();
        let notes = control("note").standalone(&steps);
        let note_pat = control("room").apply(&notes, Some(slider_pat));
        let handle = binding::state::keep(note_pat);
        assert!(engine_set_score(handle, 0.0) >= 0);
        engine_play(0.0);

        // Prefill the 2-second lookahead buffer with room = 0.1.
        let mut initial = 0u32;
        for t in 0..8u64 {
            initial += engine_turn((t * 480) as f64, RECORD_CAPACITY as u32);
        }
        assert!(initial >= 8);
        let gen_before = engine().unwrap().engine_generation();

        // Update slider at frame 4800 (0.1s) to room = 0.85 -> must requery immediately at ~0.108s!
        let id = b"room0";
        let ptr = engine_scratch(id.len() as u32);
        unsafe { ptr::copy_nonoverlapping(id.as_ptr(), ptr, id.len()) };
        let b = engine_set_slider(id.len() as u32, 0.85, 4800.0);
        assert_ne!(b, 0);
        let gen_after = engine().unwrap().engine_generation();
        assert!(
            gen_after > gen_before,
            "slider change must advance generation for requery"
        );

        let count = engine_turn(4800.0, RECORD_CAPACITY as u32) as usize;
        assert!(
            count > 0,
            "requery turn must immediately emit updated upcoming events"
        );
        let records =
            unsafe { std::slice::from_raw_parts(layout.records.cast::<WireEvent>(), count) };
        assert!(
            records.iter().any(|r| r.target_frame < 48_000
                && r.controls
                    .reverb
                    .as_ref()
                    .is_some_and(|rv| (rv.wet - 0.85).abs() < 0.01)),
            "expected immediate room=0.85 event within <1s instead of waiting 2s horizon"
        );
    }

    #[test]
    fn slider_drag_coalesces_intermediate_takeovers_and_flushes_final_value() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let layout = unsafe { engine_init(48_000).as_ref() }.expect("engine init");
        engine_set_cps(2.0, 0.0);
        sliders::begin_score();
        let slider_pat = sliders::register("drag0", 0.1);
        let steps = rustel_mini::mini("c3 e3 g3 c4").unwrap();
        let notes = control("note").standalone(&steps);
        let note_pat = control("room").apply(&notes, Some(slider_pat));
        let handle = binding::state::keep(note_pat);
        assert!(engine_set_score(handle, 0.0) >= 0);
        engine_play(0.0);
        let _ = engine_turn(0.0, RECORD_CAPACITY as u32);
        let gen0 = engine().unwrap().engine_generation();

        let id = b"drag0";
        let set_at = |val: f64, frame: f64| {
            let ptr = engine_scratch(id.len() as u32);
            unsafe { ptr::copy_nonoverlapping(id.as_ptr(), ptr, id.len()) };
            engine_set_slider(id.len() as u32, val, frame)
        };

        // Leading edge fires immediately at t=0.10s (frame 4800).
        set_at(0.2, 4800.0);
        let gen1 = engine().unwrap().engine_generation();
        assert_eq!(
            gen1,
            gen0 + 1,
            "leading drag move must take over immediately"
        );
        let _ = engine_turn(4800.0, RECORD_CAPACITY as u32);

        // Rapid 60 Hz drag moves inside the 100ms window must coalesce (no extra takeover seams).
        for step in 1..=5u64 {
            let frame = 4800.0 + (step as f64) * 768.0; // +16ms per step (< 100ms total)
            set_at(0.2 + (step as f64) * 0.1, frame);
            let _ = engine_turn(frame, RECORD_CAPACITY as u32);
        }
        assert_eq!(
            engine().unwrap().engine_generation(),
            gen1,
            "moves inside CONTROL_SECS must coalesce instead of flipping every 16ms"
        );

        // Once 100ms elapses (4800 + 4800 = 9600), engine_turn flushes the final value (0.7).
        let count = engine_turn(9600.0, RECORD_CAPACITY as u32) as usize;
        assert_eq!(
            engine().unwrap().engine_generation(),
            gen1 + 1,
            "trailing edge must flush pending slider value after interval"
        );
        let records =
            unsafe { std::slice::from_raw_parts(layout.records.cast::<WireEvent>(), count) };
        assert!(
            records.iter().any(|r| r.target_frame < 57_600
                && r.controls
                    .reverb
                    .as_ref()
                    .is_some_and(|rv| (rv.wet - 0.7).abs() < 0.01)),
            "trailing flush must emit events with final slider value 0.7"
        );
    }

    #[test]
    fn a_score_with_a_line_plays_from_it_and_the_last_one_up_to_it() {
        const LAUNCH: u64 = 4_800;
        const HERTZ: [f32; 8] = [165., 165., 196., 196., 220., 220., 247., 247.];
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        for (restarts, first_step) in [(false, 2), (true, 0)] {
            // SAFETY: layout stays live until next init.
            let layout = unsafe { engine_init(48_000).as_ref() }.expect("the engine starts");
            let keep = |notes: &str| {
                let notes = rustel_mini::mini(notes).unwrap();
                binding::state::keep(control("note").standalone(&notes))
            };
            engine_set_cps(0.7, 0.0);
            assert!(engine_set_score(keep("c3*64"), 0.0) >= 0);
            engine_play(0.0);
            let line = engine_cycle_frame(0.25);

            let mut heard = Vec::new();
            for frame in (0..72_000).step_by(480) {
                let now = frame as f64;
                if frame == LAUNCH {
                    engine_launch_at(0.25);
                    engine_set_cps(1.0, now);
                    assert!(engine_set_score(keep("e3*2 g3*2 a3*2 b3*2"), now) >= 0);
                    if restarts {
                        assert_eq!(engine_play(now), line);
                    }
                }
                // The notes of the last score still wait for room in the ring.
                let room = if frame < LAUNCH { 0 } else { RECORD_CAPACITY };
                let count = engine_turn(now, room as u32) as usize;
                // SAFETY: the turn wrote `count` records.
                let records = unsafe {
                    std::slice::from_raw_parts(layout.records.cast::<WireEvent>(), count)
                };
                heard.extend(records.iter().map(|r| (r.target_frame, r.freq_hz.round())));
            }
            let line = line as u64;
            let (last, new) = heard.split_at(16);
            assert!(last.iter().all(|(at, hz)| *at < line && *hz == 131.0));
            let expected = (0..8usize).map(|step| {
                let hertz = HERTZ[(first_step + step) % HERTZ.len()];
                (line + step as u64 * 6_000, hertz)
            });
            assert_eq!(
                new[..8],
                expected.collect::<Vec<_>>(),
                "restarts: {restarts}"
            );
        }
    }

    #[test]
    fn lane_mute_immediately_requeries_prefetched_horizon() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _layout = unsafe { engine_init(48_000).as_ref() }.expect("engine init");
        engine_set_cps(2.0, 0.0);
        let steps = rustel_mini::mini("c3 e3 g3 c4").unwrap();
        let notes = control("note").standalone(&steps).with_lane(0);
        let handle = binding::state::keep(notes);
        assert!(engine_set_score(handle, 0.0) >= 0);
        engine_play(0.0);
        assert!(engine_turn(4800.0, RECORD_CAPACITY as u32) > 0);
        let gen_before = engine().unwrap().engine_generation();

        engine_set_lane_mute(0, 1);
        let gen_after = engine().unwrap().engine_generation();
        assert_eq!(
            gen_after,
            gen_before + 1,
            "muting a lane while playing must immediately advance generation"
        );
        // Requerying after mute emits zero future events for muted lane 0.
        let count = engine_turn(4800.0, RECORD_CAPACITY as u32);
        assert_eq!(count, 0, "muted lane 0 must emit zero upcoming events");
        engine_clear_lane_controls();
    }

    #[test]
    fn pattern_driven_cps_schedules_continuously_and_publishes_diverged_tempo() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let layout = unsafe { engine_init(48_000).as_ref() }.expect("engine init");
        engine_set_cps(0.5, 0.0);
        let note_steps = rustel_mini::mini("c3 e3 g3 c4").unwrap();
        let notes = control("note").standalone(&note_steps);
        let stacked = control("cps").apply(&notes, Some(pure(Value::F64(2.0))));
        let handle = binding::state::keep(stacked);
        assert!(engine_set_score(handle, 0.0) >= 0);
        engine_play(0.0);

        let mut onsets = Vec::new();
        for turn in 0..500u64 {
            let frame = turn * 480;
            let n = engine_turn(frame as f64, RECORD_CAPACITY as u32) as usize;
            let recs = unsafe { std::slice::from_raw_parts(layout.records.cast::<WireEvent>(), n) };
            for r in recs {
                if r.target_frame < 48_000 * 6 {
                    onsets.push((r.target_frame, r.duration_secs));
                }
            }
        }
        // At 2 cps and 4 notes per cycle (8 notes/s), 6 s emits ~48 onsets with ~0.125 s duration.
        assert!(
            onsets.len() >= 40,
            "expected continuous scheduling at 2 cps, got {} onsets",
            onsets.len()
        );
        // Check onsets after the initial transition onset so the tempo change has landed.
        let settled: Vec<_> = onsets
            .iter()
            .copied()
            .filter(|&(f, _)| f > 48_000)
            .collect();
        assert!(
            settled.len() >= 30 && settled.iter().all(|&(_, d)| (d - 0.125).abs() < 0.01),
            "expected duration_secs ~0.125 at 2 cps, got {:?}",
            &onsets[..onsets.len().min(6)]
        );
        engine_position();
        let pos = unsafe { std::slice::from_raw_parts(layout.position, POSITION_WORDS) };
        let pub_cps = f64::from_bits(u64::from(pos[8]) | (u64::from(pos[9]) << 32));
        assert!(
            (pub_cps - 2.0).abs() < 1e-6,
            "expected 2.0 cps, got {pub_cps}"
        );
    }

    /// Each sound of the first two cycles keeps the score waiting until it has
    /// come or failed. A synth and the bundled `bd` do not.
    #[test]
    fn a_score_waits_for_the_sounds_of_its_first_two_cycles() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert!(!engine_init(48_000).is_null());
        let sounds = |names: &[&str]| {
            rustel_core::fastcat(
                names
                    .iter()
                    .map(|name| {
                        let sound = ("s".to_string(), Value::Str((*name).into()));
                        pure(Value::Object(OrderedMap::from_entries([sound])))
                    })
                    .collect(),
            )
        };
        let score = rustel_core::slowcat(vec![
            sounds(&["sine", "bd", "kick", "kick"]),
            sounds(&["snare", "hat"]),
            sounds(&["late"]),
        ]);
        let named = |name: &str| {
            let len = name.len();
            let ptr = engine_scratch(len as u32);
            unsafe { ptr::copy_nonoverlapping(name.as_ptr(), ptr, len) };
            len as u32
        };
        let handle = binding::state::keep(score);
        let again = || engine_await_sounds(u32::MAX, 0.0, 0.0, 0.0);
        let asked = || engine().unwrap().catalog.take_requests_json();
        engine_register_sample(named("hat"), 0, 4, 0.2, 0.0);
        assert_eq!(engine_await_sounds(handle, 0.5, 0.0, 0.0), 2);
        assert_eq!(asked(), "");
        // The packs of the score have another file for a sound that was here.
        engine_set_sample_state(named("hat"), 0, 0);
        assert_eq!(again(), 3);
        assert_eq!(asked(), r#"[["kick",0],["snare",0],["hat",0]]"#);
        engine_set_sample_state(named("kick"), 0, 1);
        assert_eq!(again(), 3);
        engine_register_sample(named("kick"), 0, 5, 0.2, 0.0);
        engine_register_sample(named("hat"), 0, 4, 0.2, 0.0);
        assert_eq!(again(), 1);
        engine_set_sample_state(named("snare"), 0, 3);
        assert_eq!(again(), 0);
        // The host drops a sound for another one. The wait is over.
        engine_set_sample_state(named("kick"), 0, 0);
        assert_eq!(again(), 0);
    }

    #[test]
    fn audition_retries_failed_note_keyed_sample_and_preserves_short_duration() {
        let _guard = ENGINE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert!(!engine_init(48_000).is_null());
        let eng = engine().unwrap();
        eng.catalog.set_note_keys("piano", vec![48.0, 60.0]);
        eng.catalog.set_state("piano", 1, Some(SlotState::Failed));

        let sound = b"piano";
        let notes = b"60";
        let ptr = engine_scratch((sound.len() + notes.len()) as u32);
        unsafe {
            ptr::copy_nonoverlapping(sound.as_ptr(), ptr, sound.len());
            ptr::copy_nonoverlapping(notes.as_ptr(), ptr.add(sound.len()), notes.len());
        }
        let rc = engine_audition(
            sound.len() as u32,
            notes.len() as u32,
            u32::MAX,
            0.0,
            200.0,
            0.8,
            1,
            0.0,
        );
        assert_eq!(rc, 2);
        let req_len = engine_take_sample_requests() as usize;
        assert!(req_len > 0);
        let req = unsafe { std::slice::from_raw_parts(engine_scratch_ptr(), req_len) };
        assert_eq!(req, b"[[\"piano\",1]]");

        // Sub-10ms sample duration stays intact.
        let name = b"click";
        let ptr = engine_scratch(name.len() as u32);
        unsafe { ptr::copy_nonoverlapping(name.as_ptr(), ptr, name.len()) };
        engine_register_sample(name.len() as u32, 0, 5, 0.002, 0.0);
        let eng = engine().unwrap();
        assert!(matches!(
            rustel_voice::SampleLookup::resolve(&eng.catalog, "click", 0.0, 36.0),
            rustel_voice::SampleResolution::Found { duration_secs, .. }
                if (duration_secs - 0.002).abs() < 1e-5
        ));
    }
}
