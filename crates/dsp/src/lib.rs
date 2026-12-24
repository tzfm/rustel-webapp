//! Zero-import audio renderer wasm module.
//!
//! Single-threaded render exports. Wave tables are prepared before the audio scope.

use std::cell::UnsafeCell;
use std::mem::{MaybeUninit, size_of};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use rustel_audio::limiter::{Character as LimiterCharacter, InlineLimiter};
use rustel_audio::live_control::LiveControlUpdate;
use rustel_audio::reverb::{
    IrParams, MAX_REVERB_SECONDS, OrbitReverb, ReverbParams, ReverbResponse,
};
use rustel_audio::tripwire::{self, TripwireAlloc, Violations};
use rustel_audio::{
    AudioBackend, DecodedSample, FxStage, LiveFlipAtomics, LiveScalarBackend, OnsetEvent, Ring,
    SAMPLE_BANK_CAPACITY, SampleId, ScalarBackend,
};
use rustel_web_wire::{
    CONTROL_WORDS, MAX_ORBITS, MAX_SAMPLE_FLOATS, Unpacker, WireEvent, canonical_event,
};

#[global_allocator]
static ALLOCATOR: TripwireAlloc = TripwireAlloc;

pub const QUANTUM: usize = 128;
pub const INBOX_RECORDS: usize = 64;
pub const TELEMETRY_WORDS: usize = 8;

pub const ACCEPTED: usize = 0;
pub const STALE: usize = 1;
pub const REFUSED: usize = 2;
pub const LATE: usize = 3;
pub const RING_REFUSED: usize = 4;
pub const ROLE_CONFLICTS: usize = 5;
pub const FLUSHED: usize = 6;
pub const GENERATION: usize = 7;

const RING_RECORDS: usize = 64;
const DEFAULT_WEB_POLYPHONY: usize = 128;
/// The host keeps its sounds under 512 MiB. One more can arrive before another leaves.
const MAX_TOTAL_SAMPLE_BYTES: usize = 576 * 1024 * 1024;
/// The budget of the reverbs that sound. One which does not fit stays dry.
const MAX_REVERB_BYTES: usize = 128 * 1024 * 1024;
const MAX_REVERB_UNUSED_BYTES: usize = 5 * 1024 * 1024;
/// What a reverb takes besides the spectra of its response and an input
/// history of the same size.
const REVERB_BUFFER_BYTES: usize = 1024 * 1024;
const MAX_FX_REVERB_RESPONSES: usize = 16;
const MAX_FX_REVERB_DECLINED: usize = 64;
const PREWARM_VOICE_THRESHOLD: u32 = 64;
const PREWARM_HEAP_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_REVERB_PARAMS: ReverbParams = ReverbParams {
    size_secs: 2.0,
    fade_secs: 0.1,
    lp_start_hz: 15_000.0,
    lp_end_hz: 1_000.0,
    ir: None,
};
/// A peak which nobody hears.
const SILENCE: f32 = 0.000_001;
const MIN_SAMPLE_RATE: u32 = 8_000;
const MAX_SAMPLE_RATE: u32 = 384_000;
const AUDITION_VISUAL_SLOT: usize = 63;
const AUDITION_VISUAL_BIT: u64 = 1u64 << AUDITION_VISUAL_SLOT;
const AUDITION_GAIN_BINDING: u64 = 0xA0D1_710A_0000_0001;

#[repr(C)]
pub struct DspLayout {
    pub record_bytes: usize,
    pub inbox: *mut u8,
    pub control: *mut u32,
    pub output: *const f32,
    pub telemetry: *const u32,
    pub orbit_peaks: *const f32,
    pub orbit_gains: *mut f32,
    pub master_gain: *mut f32,
    pub visual_mask: *mut u32,
    pub reverb_need: *const u32,
    pub out_l: *const f32,
    pub out_r: *const f32,
    pub meters: *const f32,
    pub slot_mono: *const f32,
    pub generation_offset: usize,
    pub target_frame_offset: usize,
    pub ui_visuals_offset: usize,
}

struct KWeightState {
    k1b0: f32,
    k1b1: f32,
    k1b2: f32,
    k1a1: f32,
    k1a2: f32,
    k2b0: f32,
    k2b1: f32,
    k2b2: f32,
    k2a1: f32,
    k2a2: f32,
    k1_l1: f32,
    k1_l2: f32,
    k1_r1: f32,
    k1_r2: f32,
    k2_l1: f32,
    k2_l2: f32,
    k2_r1: f32,
    k2_r2: f32,
    ring: Box<[f32]>,
    inv_ring_len: f32,
    pos: usize,
    sum: f32,
    silent: bool,
}

#[inline]
fn flush_denormal(x: f32) -> f32 {
    if x.is_finite() && x.abs() >= f32::MIN_POSITIVE {
        x
    } else {
        0.0
    }
}

impl KWeightState {
    fn new(sample_rate: u32) -> Self {
        let sr = f64::from(sample_rate.clamp(MIN_SAMPLE_RATE, MAX_SAMPLE_RATE));
        let k1 = (std::f64::consts::PI * 1_681.974_450_955_533 / sr).tan();
        let q1 = 0.707_175_236_955_419_6;
        let vh = 10.0_f64.powf(3.999_843_853_973_347 / 20.0);
        let vb = vh.powf(0.499_666_774_154_541_6);
        let a0 = 1.0 + k1 / q1 + k1 * k1;

        let k2 = (std::f64::consts::PI * 38.135_470_876_024_44 / sr).tan();
        let q2 = 0.500_327_037_323_877_3;
        let b0d = 1.0 + k2 / q2 + k2 * k2;

        let ring_len = ((0.4 * sr / QUANTUM as f64).round() as usize).max(1);
        Self {
            k1b0: ((vh + (vb * k1) / q1 + k1 * k1) / a0) as f32,
            k1b1: ((2.0 * (k1 * k1 - vh)) / a0) as f32,
            k1b2: ((vh - (vb * k1) / q1 + k1 * k1) / a0) as f32,
            k1a1: ((2.0 * (k1 * k1 - 1.0)) / a0) as f32,
            k1a2: ((1.0 - k1 / q1 + k1 * k1) / a0) as f32,
            k2b0: (1.0 / b0d) as f32,
            k2b1: (-2.0 / b0d) as f32,
            k2b2: (1.0 / b0d) as f32,
            k2a1: ((2.0 * (k2 * k2 - 1.0)) / b0d) as f32,
            k2a2: ((1.0 - k2 / q2 + k2 * k2) / b0d) as f32,
            k1_l1: 0.0,
            k1_l2: 0.0,
            k1_r1: 0.0,
            k1_r2: 0.0,
            k2_l1: 0.0,
            k2_l2: 0.0,
            k2_r1: 0.0,
            k2_r2: 0.0,
            ring: vec![0.0; ring_len].into_boxed_slice(),
            inv_ring_len: 1.0 / ring_len as f32,
            pos: 0,
            sum: 0.0,
            silent: true,
        }
    }

    fn reset(&mut self) {
        if !self.silent {
            self.k1_l1 = 0.0;
            self.k1_l2 = 0.0;
            self.k1_r1 = 0.0;
            self.k1_r2 = 0.0;
            self.k2_l1 = 0.0;
            self.k2_l2 = 0.0;
            self.k2_r1 = 0.0;
            self.k2_r2 = 0.0;
            self.ring.fill(0.0);
            self.pos = 0;
            self.sum = 0.0;
            self.silent = true;
        }
    }

    #[inline]
    fn process_block(&mut self, out: &[f32; QUANTUM * 2], peak: f32) -> f32 {
        let q_mean_sq = if peak == 0.0 && self.silent {
            0.0_f32
        } else {
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            let (energy, k1_l1, k1_l2, k1_r1, k1_r2, k2_l1, k2_l2, k2_r1, k2_r2) = {
                use std::arch::wasm32::*;
                let k1b0 = f32x4_splat(self.k1b0);
                let k1b1 = f32x4_splat(self.k1b1);
                let k1b2 = f32x4_splat(self.k1b2);
                let k1a1 = f32x4_splat(self.k1a1);
                let k1a2 = f32x4_splat(self.k1a2);
                let k2b0 = f32x4_splat(self.k2b0);
                let k2b1 = f32x4_splat(self.k2b1);
                let k2b2 = f32x4_splat(self.k2b2);
                let k2a1 = f32x4_splat(self.k2a1);
                let k2a2 = f32x4_splat(self.k2a2);
                let mut k1_1 = f32x4(self.k1_l1, self.k1_r1, 0.0, 0.0);
                let mut k1_2 = f32x4(self.k1_l2, self.k1_r2, 0.0, 0.0);
                let mut k2_1 = f32x4(self.k2_l1, self.k2_r1, 0.0, 0.0);
                let mut k2_2 = f32x4(self.k2_l2, self.k2_r2, 0.0, 0.0);
                let mut v_energy = f32x4_splat(0.0);
                let out_ptr = out.as_ptr();
                for i in 0..QUANTUM {
                    // SAFETY: `i * 2 + 1 < QUANTUM * 2`, loading 64 bits `[L, R]` directly.
                    let x = unsafe { v128_load64_zero(out_ptr.add(i * 2).cast()) };
                    let y1 = f32x4_add(f32x4_mul(k1b0, x), k1_1);
                    k1_1 = f32x4_add(f32x4_sub(f32x4_mul(k1b1, x), f32x4_mul(k1a1, y1)), k1_2);
                    k1_2 = f32x4_sub(f32x4_mul(k1b2, x), f32x4_mul(k1a2, y1));
                    let y2 = f32x4_add(f32x4_mul(k2b0, y1), k2_1);
                    k2_1 = f32x4_add(f32x4_sub(f32x4_mul(k2b1, y1), f32x4_mul(k2a1, y2)), k2_2);
                    k2_2 = f32x4_sub(f32x4_mul(k2b2, y1), f32x4_mul(k2a2, y2));
                    v_energy = f32x4_add(v_energy, f32x4_mul(y2, y2));
                }
                (
                    f32x4_extract_lane::<0>(v_energy) + f32x4_extract_lane::<1>(v_energy),
                    f32x4_extract_lane::<0>(k1_1),
                    f32x4_extract_lane::<0>(k1_2),
                    f32x4_extract_lane::<1>(k1_1),
                    f32x4_extract_lane::<1>(k1_2),
                    f32x4_extract_lane::<0>(k2_1),
                    f32x4_extract_lane::<0>(k2_2),
                    f32x4_extract_lane::<1>(k2_1),
                    f32x4_extract_lane::<1>(k2_2),
                )
            };
            #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
            let (energy, k1_l1, k1_l2, k1_r1, k1_r2, k2_l1, k2_l2, k2_r1, k2_r2) = {
                let mut k1_l1 = self.k1_l1;
                let mut k1_l2 = self.k1_l2;
                let mut k1_r1 = self.k1_r1;
                let mut k1_r2 = self.k1_r2;
                let mut k2_l1 = self.k2_l1;
                let mut k2_l2 = self.k2_l2;
                let mut k2_r1 = self.k2_r1;
                let mut k2_r2 = self.k2_r2;
                let (k1b0, k1b1, k1b2, k1a1, k1a2) =
                    (self.k1b0, self.k1b1, self.k1b2, self.k1a1, self.k1a2);
                let (k2b0, k2b1, k2b2, k2a1, k2a2) =
                    (self.k2b0, self.k2b1, self.k2b2, self.k2a1, self.k2a2);
                let mut energy = 0.0_f32;
                for i in 0..QUANTUM {
                    let l = out[i * 2];
                    let r = out[i * 2 + 1];
                    let y1_l = k1b0 * l + k1_l1;
                    k1_l1 = k1b1 * l - k1a1 * y1_l + k1_l2;
                    k1_l2 = k1b2 * l - k1a2 * y1_l;
                    let y2_l = k2b0 * y1_l + k2_l1;
                    k2_l1 = k2b1 * y1_l - k2a1 * y2_l + k2_l2;
                    k2_l2 = k2b2 * y1_l - k2a2 * y2_l;

                    let y1_r = k1b0 * r + k1_r1;
                    k1_r1 = k1b1 * r - k1a1 * y1_r + k1_r2;
                    k1_r2 = k1b2 * r - k1a2 * y1_r;
                    let y2_r = k2b0 * y1_r + k2_r1;
                    k2_r1 = k2b1 * y1_r - k2a1 * y2_r + k2_r2;
                    k2_r2 = k2b2 * y1_r - k2a2 * y2_r;

                    energy += y2_l * y2_l + y2_r * y2_r;
                }
                (
                    energy, k1_l1, k1_l2, k1_r1, k1_r2, k2_l1, k2_l2, k2_r1, k2_r2,
                )
            };
            if peak == 0.0 && energy < 1e-14 {
                self.k1_l1 = 0.0;
                self.k1_l2 = 0.0;
                self.k1_r1 = 0.0;
                self.k1_r2 = 0.0;
                self.k2_l1 = 0.0;
                self.k2_l2 = 0.0;
                self.k2_r1 = 0.0;
                self.k2_r2 = 0.0;
                self.silent = true;
                0.0_f32
            } else {
                self.k1_l1 = flush_denormal(k1_l1);
                self.k1_l2 = flush_denormal(k1_l2);
                self.k1_r1 = flush_denormal(k1_r1);
                self.k1_r2 = flush_denormal(k1_r2);
                self.k2_l1 = flush_denormal(k2_l1);
                self.k2_l2 = flush_denormal(k2_l2);
                self.k2_r1 = flush_denormal(k2_r1);
                self.k2_r2 = flush_denormal(k2_r2);
                self.silent = false;
                if energy.is_finite() {
                    energy * (1.0 / QUANTUM as f32)
                } else {
                    0.0
                }
            }
        };

        let len = self.ring.len();
        self.sum += q_mean_sq - self.ring[self.pos];
        if !self.sum.is_finite() || self.sum < 0.0 {
            self.sum = 0.0;
        }
        self.ring[self.pos] = q_mean_sq;
        self.pos += 1;
        if self.pos >= len {
            self.pos = 0;
            let mut exact = 0.0_f32;
            for &v in &self.ring {
                exact += v;
            }
            self.sum = exact;
        }
        let mean_power = self.sum * self.inv_ring_len;
        if mean_power > 1e-10 {
            -0.691 + 10.0 * mean_power.log10()
        } else {
            -120.0
        }
    }
}

struct StagingSample {
    id: u32,
    sample_rate: u32,
    channels: u16,
    pcm: Vec<f32>,
}

struct CachedReverb {
    response: ReverbResponse,
    last_gen: u64,
}

/// The last events which fed a reverb.
#[derive(Clone, Copy, Default)]
struct ReverbUse {
    generation: u64,
    /// The frame at which their voices and the tail have ended.
    rung_out: u64,
}

impl ReverbUse {
    fn note(&mut self, generation: u64, rung_out: u64) {
        self.generation = generation;
        self.rung_out = self.rung_out.max(rung_out);
    }
}

/// A reverb of the `.FX()` stages. Each voice takes it from the backend and
/// gives it back.
struct FxReverb {
    params: ReverbParams,
    bytes: usize,
    last: ReverbUse,
}

struct Dsp {
    live: LiveScalarBackend,
    /// The renderer of a file.
    file: Option<ScalarBackend>,
    ring: Ring,
    generation: AtomicU64,
    takeover_frame: AtomicU64,
    takeover_cut: AtomicU64,
    line_arm: AtomicU64,
    line_fired: AtomicU64,
    stopped: AtomicBool,
    always_stopped: AtomicBool,
    audition_not_stopped: AtomicBool,
    was_stopped: bool,
    /// Frames of silence in a row, while a stop lets the sound ring out.
    quiet_frames: u32,
    /// Whether an event since the last stop has an echo.
    echoes: bool,
    audition_active: bool,
    audition_until_frame: u64,
    audition_gain: Option<f32>,
    last_live_end_frame: u64,
    silent_stopped: bool,
    out: [f32; QUANTUM * 2],
    out_l: [f32; QUANTUM],
    out_r: [f32; QUANTUM],
    slot_mono: [f32; QUANTUM],
    meters: [f32; 5],
    limiter: InlineLimiter,
    limiter_active: bool,
    limiter_character: LimiterCharacter,
    limiter_makeup_gain: f32,
    smooth_limiter_makeup: f32,
    limiter_xfade: bool,
    kweight: KWeightState,
    inbox: Box<[MaybeUninit<WireEvent>]>,
    unpacker: Unpacker,
    control: [u32; CONTROL_WORDS],
    last_control: [u32; CONTROL_WORDS],
    telemetry: [u32; TELEMETRY_WORDS],
    orbit_peaks: [f32; MAX_ORBITS],
    orbit_gains: [f32; MAX_ORBITS],
    last_orbit_gains: [f32; MAX_ORBITS],
    master_gain: f32,
    smooth_master_gain: f32,
    visual_mask: [u32; 2],
    last_visual_mask: u64,
    /// Not zero when `dsp_service_reverb` has work. The worklet reads it after each render.
    reverb_need: u32,
    reverb_wanted: [Option<ReverbParams>; MAX_ORBITS],
    fx_reverb_wanted: Option<(ReverbParams, ReverbUse)>,
    reverb_use: [ReverbUse; MAX_ORBITS],
    staging: Option<StagingSample>,
    sample_bytes: usize,
    default_reverb: Option<ReverbResponse>,
    reverb_cache: Vec<CachedReverb>,
    orbit_reverb_state_bytes: [usize; MAX_ORBITS],
    fx_reverbs: Vec<FxReverb>,
    fx_reverb_declined: Vec<ReverbParams>,
    layout: DspLayout,
    baseline: Violations,
}

struct Slot(UnsafeCell<Option<Box<Dsp>>>);

// SAFETY: wasm module runs on a single audio render thread.
unsafe impl Sync for Slot {}

static DSP: Slot = Slot(UnsafeCell::new(None));

fn dsp() -> Option<&'static mut Dsp> {
    // SAFETY: single thread, non-reentrant export calls.
    unsafe { (*DSP.0.get()).as_deref_mut() }
}

#[inline]
fn finite_or(val: f32, fallback: f32) -> f32 {
    if val.is_finite() { val } else { fallback }
}

fn sanitize_reverb_params(
    size_secs: f32,
    fade_secs: f32,
    lp_start_hz: f32,
    lp_end_hz: f32,
    ir: Option<IrParams>,
) -> ReverbParams {
    ReverbParams {
        size_secs: finite_or(size_secs, 1.5).clamp(0.05, MAX_REVERB_SECONDS),
        fade_secs: finite_or(fade_secs, 0.1).clamp(0.0, 5.0),
        lp_start_hz: finite_or(lp_start_hz, 15_000.0).clamp(20.0, 22_000.0),
        lp_end_hz: finite_or(lp_end_hz, 1_000.0).clamp(20.0, 22_000.0),
        ir: ir.map(|ir| IrParams {
            sample: ir.sample,
            speed: finite_or(ir.speed, 1.0).clamp(0.05, 16.0),
            begin: finite_or(ir.begin, 0.0).clamp(0.0, 0.999),
        }),
    }
}

fn reverb_params_of(event: &WireEvent) -> Option<(usize, ReverbParams)> {
    let rc = event.controls.reverb?;
    if !rc.wet.is_finite() || rc.wet <= 0.0 {
        return None;
    }
    let orbit = usize::from(event.controls.orbit).min(MAX_ORBITS - 1);
    let ir = rc.ir.map(|ir| IrParams {
        sample: ir.sample,
        speed: ir.speed,
        begin: ir.begin,
    });
    Some((
        orbit,
        sanitize_reverb_params(rc.size_secs, rc.fade_secs, rc.lp_start_hz, rc.lp_end_hz, ir),
    ))
}

fn fx_reverb_params_of(stage: &FxStage<()>) -> Option<ReverbParams> {
    let rc = stage.room?;
    (rc.wet.is_finite() && rc.wet > 0.0).then(|| {
        sanitize_reverb_params(
            rc.size_secs,
            rc.fade_secs,
            rc.lp_start_hz,
            rc.lp_end_hz,
            None,
        )
    })
}

fn estimate_reverb_response_bytes(sample_rate: u32, size_secs: f32) -> usize {
    // Partitioned stereo FFT spectra scale linearly at ~25.5 bytes per sample-frame of size_secs.
    ((f64::from(sample_rate) * f64::from(size_secs) * 26.0) as usize).max(65_536)
}

impl Dsp {
    fn control_value(&self, index: usize) -> u64 {
        u64::from(self.control[index]) | (u64::from(self.control[index + 1]) << 32)
    }

    fn adopt_control(&mut self) {
        self.takeover_frame
            .store(self.control_value(2), Ordering::Release);
        self.generation
            .store(self.control_value(0), Ordering::Release);
        // The limit holds until a score sets another one.
        if self.control[4] > 0 {
            self.live.set_max_polyphony(self.control[4] as usize);
        }
    }

    /// Puts the master gain and the limiter on the block in `out`. Gives the peaks
    /// and how much the limiter takes away.
    fn master(&mut self) -> (f32, f32, f32) {
        let target_gain = if self.master_gain.is_finite() {
            self.master_gain.clamp(0.0, 2.0)
        } else {
            1.0
        };
        if self.limiter_active {
            let g0 = self.smooth_master_gain;
            let step = (target_gain - g0) / QUANTUM as f32;
            self.smooth_master_gain = target_gain;
            if (g0 - 1.0).abs() > 1e-6 || (target_gain - 1.0).abs() > 1e-6 {
                let mut g = g0;
                for i in 0..QUANTUM {
                    g += step;
                    self.out[i * 2] *= g;
                    self.out[i * 2 + 1] *= g;
                }
            }
            let dry = if self.limiter_xfade {
                self.limiter_xfade = false;
                Some(self.out)
            } else {
                None
            };
            self.limiter.process_stereo(&mut self.out);
            if let Some(pre) = dry {
                let inv_q = 1.0 / QUANTUM as f32;
                for i in 0..QUANTUM {
                    let t = (i + 1) as f32 * inv_q;
                    let u = 1.0 - t;
                    let dl = if pre[i * 2].is_finite() {
                        pre[i * 2]
                    } else {
                        0.0
                    };
                    let dr = if pre[i * 2 + 1].is_finite() {
                        pre[i * 2 + 1]
                    } else {
                        0.0
                    };
                    self.out[i * 2] = dl * u + self.out[i * 2] * t;
                    self.out[i * 2 + 1] = dr * u + self.out[i * 2 + 1] * t;
                }
            }
            let r = self.limiter.take_reduction();
            let gr_db = if r < 0.9999 {
                -20.0 * r.max(1e-6).log10()
            } else {
                0.0
            };
            let mg = self.limiter_makeup_gain;
            let (pl, pr) = post_process_stereo(
                &mut self.out,
                &mut self.out_l,
                &mut self.out_r,
                mg,
                &mut self.smooth_limiter_makeup,
            );
            (pl, pr, gr_db)
        } else {
            let (pl, pr) = post_process_stereo(
                &mut self.out,
                &mut self.out_l,
                &mut self.out_r,
                target_gain,
                &mut self.smooth_master_gain,
            );
            (pl, pr, 0.0)
        }
    }

    /// Whether the transport is at a stop. The stop word is 0 in play and 1 at
    /// a stop. At 2 the voices and the effects ring out, and the stop comes
    /// when nothing has sounded for longer than an echo can take.
    fn is_stopped(&self) -> bool {
        let rate = self.live.sample_rate();
        let wait = rate / 4 + if self.echoes { rate } else { 0 };
        self.control[8] == 1 || (self.control[8] == 2 && self.quiet_frames > wait)
    }

    /// Gives the voice of a record to the renderer, once all of its records are here.
    fn push(&mut self, record: WireEvent) {
        let Some(mut event) = self.unpacker.unpack(record) else {
            return;
        };
        if event.controls.piano {
            event.generation = self.live.generation();
        }
        if !self.ring.push(event) {
            count(&mut self.telemetry[RING_REFUSED], 1);
        }
    }

    fn note_reverb_need(&mut self, event: &WireEvent) {
        let rung_out = self.rung_out(event);
        if let Some((orbit, params)) = reverb_params_of(event) {
            self.reverb_use[orbit].note(event.generation, rung_out);
            let installed = self.live.orbit_reverb_params(orbit) == Some(params);
            self.reverb_wanted[orbit] = (!installed).then_some(params);
            self.reverb_need |= u32::from(!installed);
        }
        let stages = event.controls.fx_stages.iter().flatten();
        for params in stages.filter_map(fx_reverb_params_of) {
            if let Some(reverb) = self.fx_reverbs.iter_mut().find(|r| r.params == params) {
                reverb.last.note(event.generation, rung_out);
            } else if self.fx_reverb_wanted.is_none() && !self.fx_reverb_declined.contains(&params)
            {
                let mut first = ReverbUse::default();
                first.note(event.generation, rung_out);
                self.fx_reverb_wanted = Some((params, first));
                self.reverb_need = 1;
            }
        }
    }

    /// The frame at which the voice of an event and the tail behind it have ended.
    fn rung_out(&self, event: &WireEvent) -> u64 {
        let rate = self.live.sample_rate();
        let after = |frame: u64, secs: f32| frame.saturating_add((secs * rate as f32) as u64);
        let body = event.wavetable.map(|wavetable| wavetable.table);
        let voice_end = body
            .or(event.sample.map(|sample| sample.sample))
            .and_then(|id| event.sample_end_frame(self.live.sample(id)?, rate))
            .map_or_else(
                || {
                    let secs = event.duration_secs + event.controls.envelope.release_secs;
                    after(event.target_frame, secs)
                },
                |(_, end)| end,
            );
        after(voice_end, MAX_REVERB_SECONDS)
    }

    /// Whether nobody feeds or hears a reverb any more: the current score has
    /// not used it, and its tail has ended.
    fn is_over(&self, last: ReverbUse) -> bool {
        last.generation < self.generation.load(Ordering::Relaxed)
            && last.rung_out < self.last_live_end_frame
    }

    fn reverb_is_over(&self, orbit: usize) -> bool {
        self.orbit_reverb_state_bytes[orbit] != 0 && self.is_over(self.reverb_use[orbit])
    }

    fn fx_reverb_is_over(&self) -> bool {
        self.fx_reverbs
            .iter()
            .any(|reverb| self.is_over(reverb.last))
    }

    /// The response with `params`, when one is ready.
    fn response_of(&self, params: ReverbParams) -> Option<&ReverbResponse> {
        self.default_reverb
            .iter()
            .chain(self.reverb_cache.iter().map(|entry| &entry.response))
            .find(|response| response.params() == params)
    }

    /// Whether the budget has place for one more reverb with `params`.
    fn has_place_for_reverb(&self, params: ReverbParams) -> bool {
        let rate = self.live.sample_rate();
        let ready = self.response_of(params);
        let spectra = ready.map_or_else(
            || {
                let sample = params.ir.and_then(|ir| self.live.sample(ir.sample));
                let secs = sample.map_or(params.size_secs, |sample| {
                    let secs = sample.frames() as f32 / sample.sample_rate() as f32;
                    secs.min(MAX_REVERB_SECONDS)
                });
                estimate_reverb_response_bytes(rate, secs)
            },
            ReverbResponse::approx_bytes,
        );
        let shared = ready.is_some_and(ReverbResponse::in_use);
        let new_spectra = if shared { 0 } else { spectra };
        let bytes = new_spectra + spectra + REVERB_BUFFER_BYTES;
        self.active_reverb_bytes() + bytes <= MAX_REVERB_BYTES
    }

    /// Whether `orbit` gets a reverb with `params`. The reverbs which the
    /// score of this orbit has replaced or left give way to it, so an edit
    /// sounds the same as a new start of the score.
    fn make_place_for_reverb(&mut self, orbit: usize, params: ReverbParams) -> bool {
        if !self.has_place_for_reverb(params) {
            let generation = self.reverb_use[orbit].generation;
            for other in 0..MAX_ORBITS {
                if self.reverb_use[other].generation < generation
                    || self.reverb_wanted[other].is_some()
                {
                    self.clear_orbit_reverb(other);
                }
            }
            self.free_fx_reverbs_before(generation);
        }
        self.has_place_for_reverb(params)
    }

    fn clear_orbit_reverb(&mut self, orbit: usize) {
        drop(self.live.clear_reverb(orbit));
        self.orbit_reverb_state_bytes[orbit] = 0;
    }

    fn clear_reverbs(&mut self) {
        for orbit in 0..MAX_ORBITS {
            self.clear_orbit_reverb(orbit);
        }
        self.reverb_cache.clear();
        self.reverb_wanted = [None; MAX_ORBITS];
        self.reverb_use = [ReverbUse::default(); MAX_ORBITS];
        self.fx_reverb_wanted = None;
        self.free_fx_reverbs_before(u64::MAX);
        self.fx_reverb_declined.clear();
    }

    /// Frees the reverbs of the stages which no event of `generation` or later
    /// has used. A voice that sounds keeps its reverb.
    fn free_fx_reverbs_before(&mut self, generation: u64) {
        for idle in self.live.take_idle_fx_reverbs() {
            let params = idle.params();
            let at = self.fx_reverbs.iter().position(|r| r.params == params);
            match at {
                Some(at) if self.fx_reverbs[at].last.generation < generation => {
                    self.fx_reverbs.swap_remove(at);
                }
                _ => drop(self.live.install_fx_reverb(idle)),
            }
        }
    }

    fn fx_reverb_bytes(&self) -> usize {
        self.fx_reverbs.iter().map(|reverb| reverb.bytes).sum()
    }

    fn evict_unused_reverbs(&mut self, current_gen: u64) {
        let before = self.reverb_cache.len();
        // Evict unused spectra from older score generations immediately so live edits
        // reuse freed wasm pages in place instead of growing linear memory.
        self.reverb_cache
            .retain(|entry| entry.response.in_use() || entry.last_gen == current_gen);
        // Bound unused spectra within the active generation in LRU order (oldest first).
        let mut unused_bytes: usize = self
            .reverb_cache
            .iter()
            .filter(|e| !e.response.in_use())
            .map(|e| e.response.approx_bytes())
            .sum();
        self.reverb_cache.retain(|entry| {
            let keep = entry.response.in_use() || unused_bytes <= MAX_REVERB_UNUSED_BYTES;
            if !keep {
                unused_bytes -= entry.response.approx_bytes();
            }
            keep
        });
        if self.reverb_cache.len() < before {
            self.fx_reverb_declined.clear();
        }
    }

    /// The bytes of the reverbs that sound.
    fn active_reverb_bytes(&self) -> usize {
        let responses = self
            .default_reverb
            .iter()
            .chain(self.reverb_cache.iter().map(|entry| &entry.response));
        let spectra: usize = responses
            .filter(|response| response.in_use())
            .map(ReverbResponse::approx_bytes)
            .sum();
        spectra + self.orbit_reverb_state_bytes.iter().sum::<usize>() + self.fx_reverb_bytes()
    }

    fn prepare_and_install_reverb(&mut self, orbit: usize, params: ReverbParams) -> bool {
        let cur_gen = self.generation.load(Ordering::Relaxed);
        let cached = |entry: &CachedReverb| entry.response.params() == params;
        if let Some(at) = self.reverb_cache.iter().position(cached) {
            let mut entry = self.reverb_cache.remove(at);
            entry.last_gen = cur_gen;
            self.reverb_cache.push(entry);
        }
        if self.live.orbit_reverb_params(orbit) == Some(params) {
            return true;
        }
        let loaded = |ir: IrParams| self.live.sample(ir.sample).is_some();
        if !params.ir.is_none_or(loaded) && self.response_of(params).is_none() {
            return false;
        }
        // Release the displaced orbit reverb FIRST so dlmalloc reuses its freed
        // history buffers in place for the next one.
        self.clear_orbit_reverb(orbit);
        let has_place = self.make_place_for_reverb(orbit, params);
        if has_place {
            let reverb = if let Some(response) = self.response_of(params) {
                response.reverb()
            } else {
                self.evict_unused_reverbs(cur_gen);
                self.generate_reverb(params)
            };
            self.orbit_reverb_state_bytes[orbit] = reverb.state_bytes();
            drop(self.live.install_reverb(orbit, Box::new(reverb)));
        }
        self.evict_unused_reverbs(cur_gen);
        has_place
    }

    /// Makes a response, and the first reverb with it.
    fn generate_reverb(&mut self, params: ReverbParams) -> OrbitReverb {
        let rate = self.live.sample_rate();
        let dispatch = self.live.dispatch();
        let ir = params.ir.and_then(|ir| self.live.sample(ir.sample));
        let reverb = match ir {
            Some(sample) => {
                OrbitReverb::generate_custom_with_dispatch(rate, params, sample, dispatch)
            }
            None => OrbitReverb::generate_with_dispatch(rate, params, dispatch),
        };
        self.reverb_cache.push(CachedReverb {
            response: reverb.response(),
            last_gen: self.generation.load(Ordering::Relaxed),
        });
        reverb
    }

    fn record_declined_fx_reverb(&mut self, params: ReverbParams) {
        if self.fx_reverb_declined.contains(&params) {
            return;
        }
        if self.fx_reverb_declined.len() >= MAX_FX_REVERB_DECLINED {
            self.fx_reverb_declined.remove(0);
        }
        self.fx_reverb_declined.push(params);
    }

    fn fx_reverbs_are_full(&self, more_bytes: usize) -> bool {
        self.fx_reverbs.len() >= MAX_FX_REVERB_RESPONSES
            || self.active_reverb_bytes() + more_bytes > MAX_REVERB_BYTES
    }

    /// Builds the reverb which a stage asks for. When there is no place, the
    /// ones which the score has replaced or left give way to it.
    fn prepare_and_install_fx_reverb(&mut self, params: ReverbParams, last: ReverbUse) -> bool {
        let cur_gen = self.generation.load(Ordering::Relaxed);
        let rate = self.live.sample_rate();
        let est_bytes = estimate_reverb_response_bytes(rate, params.size_secs);
        self.evict_unused_reverbs(cur_gen);
        if self.fx_reverbs_are_full(est_bytes) {
            self.free_fx_reverbs_before(last.generation);
        }
        if !self.fx_reverbs_are_full(est_bytes) {
            let dispatch = self.live.dispatch();
            let reverb = OrbitReverb::generate_streaming_with_dispatch(rate, params, dispatch);
            let bytes = reverb.approx_bytes();
            if !self.fx_reverbs_are_full(bytes)
                && self.live.install_fx_reverb(Box::new(reverb)).is_none()
            {
                self.fx_reverbs.push(FxReverb {
                    params,
                    bytes,
                    last,
                });
                return true;
            }
        }
        self.record_declined_fx_reverb(params);
        false
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline]
fn clean_sample(s: f32) -> f32 {
    // Branchless NaN-to-zero + [-1, 1] clamp.
    if s.is_nan() { 0.0 } else { s.clamp(-1.0, 1.0) }
}

/// Fused master-gain ramp + NaN-safe clamp + deinterleave + stereo peak.
#[inline]
fn post_process_stereo(
    out: &mut [f32; QUANTUM * 2],
    out_l: &mut [f32; QUANTUM],
    out_r: &mut [f32; QUANTUM],
    target_gain: f32,
    smooth_gain: &mut f32,
) -> (f32, f32) {
    let apply_gain =
        (target_gain - 1.0).abs() > f32::EPSILON || (*smooth_gain - 1.0).abs() > f32::EPSILON;
    if apply_gain {
        let step = (target_gain - *smooth_gain) * (1.0 / QUANTUM as f32);
        let g0 = *smooth_gain;
        *smooth_gain = target_gain;
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        unsafe {
            use std::arch::wasm32::*;
            let v_min = f32x4_splat(-1.0);
            let v_max = f32x4_splat(1.0);
            let mut v_peak_lr = f32x4_splat(0.0);
            let v_step4 = f32x4_splat(step * 4.0);
            let mut vg_a = f32x4(g0 + step, g0 + step, g0 + step * 2.0, g0 + step * 2.0);
            let mut vg_b = f32x4(
                g0 + step * 3.0,
                g0 + step * 3.0,
                g0 + step * 4.0,
                g0 + step * 4.0,
            );
            let out_ptr = out.as_mut_ptr();
            let l_ptr = out_l.as_mut_ptr();
            let r_ptr = out_r.as_mut_ptr();
            let mut i = 0usize;
            while i < QUANTUM {
                let a = f32x4_mul(v128_load(out_ptr.add(i * 2).cast()), vg_a);
                let b = f32x4_mul(v128_load(out_ptr.add(i * 2 + 4).cast()), vg_b);
                vg_a = f32x4_add(vg_a, v_step4);
                vg_b = f32x4_add(vg_b, v_step4);
                let a_clean = f32x4_pmin(f32x4_pmax(v128_and(a, f32x4_eq(a, a)), v_min), v_max);
                let b_clean = f32x4_pmin(f32x4_pmax(v128_and(b, f32x4_eq(b, b)), v_min), v_max);
                v128_store(out_ptr.add(i * 2).cast(), a_clean);
                v128_store(out_ptr.add(i * 2 + 4).cast(), b_clean);
                v128_store(
                    l_ptr.add(i).cast(),
                    i32x4_shuffle::<0, 2, 4, 6>(a_clean, b_clean),
                );
                v128_store(
                    r_ptr.add(i).cast(),
                    i32x4_shuffle::<1, 3, 5, 7>(a_clean, b_clean),
                );
                v_peak_lr = f32x4_pmax(v_peak_lr, f32x4_abs(a_clean));
                v_peak_lr = f32x4_pmax(v_peak_lr, f32x4_abs(b_clean));
                i += 4;
            }
            (
                f32x4_extract_lane::<0>(v_peak_lr).max(f32x4_extract_lane::<2>(v_peak_lr)),
                f32x4_extract_lane::<1>(v_peak_lr).max(f32x4_extract_lane::<3>(v_peak_lr)),
            )
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            let mut peak_l = 0.0_f32;
            let mut peak_r = 0.0_f32;
            let mut g = g0;
            for i in 0..QUANTUM {
                g += step;
                let l = clean_sample(out[i * 2] * g);
                let r = clean_sample(out[i * 2 + 1] * g);
                out[i * 2] = l;
                out[i * 2 + 1] = r;
                out_l[i] = l;
                out_r[i] = r;
                let al = l.abs();
                let ar = r.abs();
                if al > peak_l {
                    peak_l = al;
                }
                if ar > peak_r {
                    peak_r = ar;
                }
            }
            (peak_l, peak_r)
        }
    } else {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        unsafe {
            use std::arch::wasm32::*;
            let v_min = f32x4_splat(-1.0);
            let v_max = f32x4_splat(1.0);
            let v_zero = f32x4_splat(0.0);
            let mut v_peak_lr = v_zero;
            let out_ptr = out.as_mut_ptr();
            let l_ptr = out_l.as_mut_ptr();
            let r_ptr = out_r.as_mut_ptr();
            let mut i = 0usize;
            while i < QUANTUM {
                // Load 4 interleaved stereo frames = 8 f32s = 2x v128: [L0,R0,L1,R1], [L2,R2,L3,R3]
                let a = v128_load(out_ptr.add(i * 2).cast());
                let b = v128_load(out_ptr.add(i * 2 + 4).cast());
                // NaN -> 0 via equality self-mask, then clamp [-1, 1]
                let a_clean = f32x4_pmin(f32x4_pmax(v128_and(a, f32x4_eq(a, a)), v_min), v_max);
                let b_clean = f32x4_pmin(f32x4_pmax(v128_and(b, f32x4_eq(b, b)), v_min), v_max);
                v128_store(out_ptr.add(i * 2).cast(), a_clean);
                v128_store(out_ptr.add(i * 2 + 4).cast(), b_clean);
                let vl = i32x4_shuffle::<0, 2, 4, 6>(a_clean, b_clean);
                let vr = i32x4_shuffle::<1, 3, 5, 7>(a_clean, b_clean);
                v128_store(l_ptr.add(i).cast(), vl);
                v128_store(r_ptr.add(i).cast(), vr);
                v_peak_lr = f32x4_pmax(v_peak_lr, f32x4_abs(a_clean));
                v_peak_lr = f32x4_pmax(v_peak_lr, f32x4_abs(b_clean));
                i += 4;
            }
            (
                f32x4_extract_lane::<0>(v_peak_lr).max(f32x4_extract_lane::<2>(v_peak_lr)),
                f32x4_extract_lane::<1>(v_peak_lr).max(f32x4_extract_lane::<3>(v_peak_lr)),
            )
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            let mut peak_l = 0.0_f32;
            let mut peak_r = 0.0_f32;
            for i in 0..QUANTUM {
                let l = clean_sample(out[i * 2]);
                let r = clean_sample(out[i * 2 + 1]);
                out[i * 2] = l;
                out[i * 2 + 1] = r;
                out_l[i] = l;
                out_r[i] = r;
                let al = l.abs();
                let ar = r.abs();
                if al > peak_l {
                    peak_l = al;
                }
                if ar > peak_r {
                    peak_r = ar;
                }
            }
            (peak_l, peak_r)
        }
    }
}

#[inline]
fn peak_abs_slice(samples: &[f32]) -> f32 {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use std::arch::wasm32::*;
        let mut v_pk = f32x4_splat(0.0);
        let ptr = samples.as_ptr();
        let len = samples.len();
        let mut i = 0usize;
        while i + 4 <= len {
            let v = f32x4_abs(v128_load(ptr.add(i).cast()));
            v_pk = f32x4_pmax(v_pk, v);
            i += 4;
        }
        let mut pk = f32x4_extract_lane::<0>(v_pk)
            .max(f32x4_extract_lane::<1>(v_pk))
            .max(f32x4_extract_lane::<2>(v_pk))
            .max(f32x4_extract_lane::<3>(v_pk));
        while i < len {
            let a = samples[i].abs();
            if a > pk {
                pk = a;
            }
            i += 1;
        }
        pk
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        let mut pk = 0.0_f32;
        for &s in samples {
            let a = s.abs();
            if a > pk {
                pk = a;
            }
        }
        pk
    }
}

fn count(word: &mut u32, by: usize) {
    *word = word.wrapping_add(by as u32);
}

#[unsafe(no_mangle)]
pub extern "C" fn dsp_init(sample_rate: u32, voice_capacity: u32) -> *const DspLayout {
    if !(MIN_SAMPLE_RATE..=MAX_SAMPLE_RATE).contains(&sample_rate)
        || voice_capacity == 0
        || voice_capacity > 4096
    {
        return ptr::null();
    }
    let _ = rustel_audio::set_sample_pcm_ceiling(MAX_SAMPLE_FLOATS * size_of::<f32>());
    // The notes to come and the voices that fade out take slots too, and a score
    // can ask for twice the voices.
    let voices = voice_capacity as usize;
    let slots = voices.max(4 * voices.min(DEFAULT_WEB_POLYPHONY));
    let Ok(mut live) = LiveScalarBackend::new(sample_rate, slots) else {
        return ptr::null();
    };
    live.set_max_polyphony((voice_capacity as usize).min(DEFAULT_WEB_POLYPHONY));
    let canonical = canonical_event();
    let ring = Ring::new(RING_RECORDS);
    if let Some(event) = Unpacker::default().unpack(canonical) {
        ring.push(event);
        ring.pop();
    }
    let kweight = KWeightState::new(sample_rate);
    // Pre-warm the default `.room()` reverb spectra and fault linear-memory headroom
    // before quantum 0 so live sample loads and orbit reverbs never stall the audio
    // thread with FFT synthesis or `memory.grow` page-fault storms on mobile WebKit.
    let default_reverb = if voice_capacity >= PREWARM_VOICE_THRESHOLD && sample_rate <= 96_000 {
        let dispatch = live.dispatch();
        Some(
            OrbitReverb::generate_with_dispatch(sample_rate, DEFAULT_REVERB_PARAMS, dispatch)
                .response(),
        )
    } else {
        None
    };
    if voice_capacity >= PREWARM_VOICE_THRESHOLD {
        let mut headroom = vec![0u8; PREWARM_HEAP_BYTES];
        let _ = std::hint::black_box(headroom.as_mut_ptr());
        drop(headroom);
    }
    if !tripwire::allocator_is_armed() {
        return ptr::null();
    }
    let mut state = Box::new(Dsp {
        live,
        file: None,
        ring,
        generation: AtomicU64::new(0),
        takeover_frame: AtomicU64::new(0),
        takeover_cut: AtomicU64::new(0),
        line_arm: AtomicU64::new(0),
        line_fired: AtomicU64::new(0),
        stopped: AtomicBool::new(false),
        always_stopped: AtomicBool::new(true),
        audition_not_stopped: AtomicBool::new(false),
        was_stopped: false,
        quiet_frames: 0,
        echoes: false,
        audition_active: false,
        audition_until_frame: 0,
        audition_gain: None,
        last_live_end_frame: 0,
        silent_stopped: false,
        out: [0.0; QUANTUM * 2],
        out_l: [0.0; QUANTUM],
        out_r: [0.0; QUANTUM],
        slot_mono: [0.0; QUANTUM],
        meters: [0.0, 0.0, -120.0, 0.0, 0.0],
        limiter: InlineLimiter::in_line(sample_rate, -1.0, LimiterCharacter::Transparent),
        limiter_active: false,
        limiter_character: LimiterCharacter::Transparent,
        limiter_makeup_gain: 1.0,
        smooth_limiter_makeup: 1.0,
        limiter_xfade: false,
        kweight,
        inbox: Box::new_uninit_slice(INBOX_RECORDS),
        unpacker: Unpacker::default(),
        control: [0; CONTROL_WORDS],
        last_control: [0; CONTROL_WORDS],
        telemetry: [0; TELEMETRY_WORDS],
        orbit_peaks: [0.0; MAX_ORBITS],
        orbit_gains: [1.0; MAX_ORBITS],
        last_orbit_gains: [1.0; MAX_ORBITS],
        master_gain: 1.0,
        smooth_master_gain: 1.0,
        visual_mask: [0; 2],
        last_visual_mask: 0,
        reverb_need: 0,
        reverb_wanted: [None; MAX_ORBITS],
        fx_reverb_wanted: None,
        reverb_use: [ReverbUse::default(); MAX_ORBITS],
        staging: None,
        sample_bytes: 0,
        default_reverb,
        reverb_cache: Vec::new(),
        orbit_reverb_state_bytes: [0; MAX_ORBITS],
        fx_reverbs: Vec::new(),
        fx_reverb_declined: Vec::new(),
        layout: DspLayout {
            record_bytes: size_of::<WireEvent>(),
            inbox: ptr::null_mut(),
            control: ptr::null_mut(),
            output: ptr::null(),
            telemetry: ptr::null(),
            orbit_peaks: ptr::null(),
            orbit_gains: ptr::null_mut(),
            master_gain: ptr::null_mut(),
            visual_mask: ptr::null_mut(),
            reverb_need: ptr::null(),
            out_l: ptr::null(),
            out_r: ptr::null(),
            meters: ptr::null(),
            slot_mono: ptr::null(),
            generation_offset: std::mem::offset_of!(WireEvent, voice.generation),
            target_frame_offset: std::mem::offset_of!(WireEvent, voice.target_frame),
            ui_visuals_offset: std::mem::offset_of!(WireEvent, voice.ui_visuals),
        },
        baseline: Violations::capture(),
    });
    state.layout.inbox = state.inbox.as_mut_ptr().cast();
    state.layout.control = state.control.as_mut_ptr();
    state.layout.output = state.out.as_ptr();
    state.layout.telemetry = state.telemetry.as_ptr();
    state.layout.orbit_peaks = state.orbit_peaks.as_ptr();
    state.layout.orbit_gains = state.orbit_gains.as_mut_ptr();
    state.layout.master_gain = &raw mut state.master_gain;
    state.layout.visual_mask = state.visual_mask.as_mut_ptr();
    state.layout.reverb_need = &raw const state.reverb_need;
    state.layout.out_l = state.out_l.as_ptr();
    state.layout.out_r = state.out_r.as_ptr();
    state.layout.meters = state.meters.as_ptr();
    state.layout.slot_mono = state.slot_mono.as_ptr();
    let layout = &raw const state.layout;
    // SAFETY: single thread, no active references into slot.
    unsafe { *DSP.0.get() = Some(state) };
    layout
}

#[unsafe(no_mangle)]
pub extern "C" fn dsp_render(frame: f64, records: u32) -> u32 {
    let Some(dsp) = dsp() else { return 0 };
    if !frame.is_finite() || frame < 0.0 {
        return 0;
    }
    let is_stopped = dsp.is_stopped();
    let stop_edge = is_stopped && !dsp.was_stopped;
    // Transport Stop rising edge silences both score and any active browser audition.
    if stop_edge {
        dsp.audition_active = false;
        dsp.audition_until_frame = 0;
    }
    dsp.was_stopped = is_stopped;
    dsp.stopped.store(is_stopped, Ordering::Release);
    // Ultra-fast idle path once stopped ramp has drained and no new records or audition voices are active.
    if dsp.silent_stopped && is_stopped && records == 0 && !dsp.audition_active {
        return 0;
    }
    if dsp.control != dsp.last_control {
        dsp.adopt_control();
        dsp.last_control = dsp.control;
    }
    if dsp.orbit_gains != dsp.last_orbit_gains {
        dsp.live.set_orbit_gains(&dsp.orbit_gains);
        dsp.last_orbit_gains = dsp.orbit_gains;
    }
    let sr = f64::from(dsp.live.sample_rate().max(1));
    let frame_u64 = frame as u64;
    // After skipped idle-stopped quanta, re-align scalar's internal frame clock to `frame_u64`
    // BEFORE pushing new inbox records into `dsp.ring` so fresh audition or score events are
    // never drained/discarded while `always_stopped` is active.
    if dsp.live.stop_ramp_complete()
        && frame_u64 > dsp.last_live_end_frame
        && frame_u64 >= QUANTUM as u64
    {
        tripwire::audio_scope(|| {
            let _ = dsp.live.process_block_with(
                &mut dsp.out,
                QUANTUM,
                frame_u64 - QUANTUM as u64,
                &dsp.ring,
                LiveFlipAtomics {
                    generation: &dsp.generation,
                    takeover_frame: &dsp.takeover_frame,
                    takeover_cut: &dsp.takeover_cut,
                    line_arm: &dsp.line_arm,
                    line_fired: &dsp.line_fired,
                },
                &dsp.always_stopped,
            );
        });
        if let Some(gain) = dsp.audition_gain {
            dsp.live.set_live_control(LiveControlUpdate {
                binding: AUDITION_GAIN_BINDING,
                value: gain,
                smooth: false,
            });
        }
    }
    // Drain inbox and push to producer ring outside `audio_scope` (Ring::push_queued
    // performs producer-side wave lease bookkeeping / mutex locking).
    let count_in = (records as usize).min(INBOX_RECORDS);
    let stopped_quiet =
        !is_stopped || (!stop_edge && (dsp.audition_active || dsp.live.stop_ramp_complete()));
    for index in 0..count_in {
        // SAFETY: glue copied `WireEvent` bytes verified via canonical match.
        let mut event = unsafe { dsp.inbox[index].assume_init_read() };
        if event.controls.piano {
            if !stopped_quiet {
                continue;
            }
            event.ui_visuals |= AUDITION_VISUAL_BIT;
            if event.controls.choke_only || event.gain <= 0.0 {
                dsp.audition_until_frame = dsp
                    .audition_until_frame
                    .min(frame_u64.saturating_add((0.05 * sr) as u64));
            } else {
                dsp.audition_active = true;
                let hold = (f64::from(event.duration_secs.max(0.15)) + 0.35) * sr;
                let end = event.target_frame.saturating_add(hold as u64);
                dsp.audition_until_frame = dsp.audition_until_frame.max(end);
                dsp.silent_stopped = false;
            }
            dsp.push(event);
            continue;
        }
        if dsp.control[8] != 0 {
            continue;
        }
        dsp.note_reverb_need(&event);
        let mut stages = event.controls.fx_stages.iter().flatten();
        dsp.echoes |= event.controls.delay.is_some() || stages.any(|stage| stage.delay.is_some());
        dsp.push(event);
    }
    let accepted = tripwire::audio_scope(|| {
        let base_mask = u64::from(dsp.visual_mask[0]) | (u64::from(dsp.visual_mask[1]) << 32);
        let mask = if dsp.audition_active {
            base_mask | AUDITION_VISUAL_BIT
        } else {
            base_mask
        };
        if mask != dsp.last_visual_mask {
            dsp.live.set_ui_visual_capture_mask(mask);
            dsp.last_visual_mask = mask;
        }
        let audition_override = is_stopped && dsp.audition_active;
        let stop_flag = if audition_override {
            &dsp.audition_not_stopped
        } else {
            &dsp.stopped
        };
        let report = dsp.live.process_block_with(
            &mut dsp.out,
            QUANTUM,
            frame_u64,
            &dsp.ring,
            LiveFlipAtomics {
                generation: &dsp.generation,
                takeover_frame: &dsp.takeover_frame,
                takeover_cut: &dsp.takeover_cut,
                line_arm: &dsp.line_arm,
                line_fired: &dsp.line_fired,
            },
            stop_flag,
        );
        dsp.last_live_end_frame = frame_u64.saturating_add(QUANTUM as u64);
        if is_stopped && !audition_override {
            while dsp.ring.pop().is_some() {
                count(&mut dsp.telemetry[FLUSHED], 1);
            }
        }
        if is_stopped && !audition_override && dsp.live.stop_ramp_complete() && dsp.ring.is_empty()
        {
            dsp.out.fill(0.0);
            dsp.out_l.fill(0.0);
            dsp.out_r.fill(0.0);
            dsp.orbit_peaks.fill(0.0);
            dsp.kweight.reset();
            if dsp.limiter_active {
                dsp.limiter.reset();
                dsp.limiter_xfade = true;
            }
            dsp.smooth_limiter_makeup = 1.0;
            dsp.meters = [0.0, 0.0, -120.0, 0.0, 0.0];
            dsp.silent_stopped = true;
            dsp.echoes = false;
            let telemetry = &mut dsp.telemetry;
            count(&mut telemetry[ACCEPTED], report.accepted);
            count(&mut telemetry[STALE], report.stale);
            count(&mut telemetry[REFUSED], report.refused);
            count(&mut telemetry[LATE], report.late);
            telemetry[ROLE_CONFLICTS] = dsp.ring.role_conflicts.load(Ordering::Relaxed) as u32;
            telemetry[GENERATION] = dsp.live.generation() as u32;
            return report.accepted as u32;
        }
        dsp.silent_stopped = false;
        let (peak_l, peak_r, limit_gr) = dsp.master();
        let audition_peak = if dsp.audition_active {
            let mix = dsp.live.ui_visual_mix(AUDITION_VISUAL_SLOT, QUANTUM);
            let pk = peak_abs_slice(mix);
            if frame_u64 > dsp.audition_until_frame && pk < 1e-5 {
                dsp.audition_active = false;
            }
            pk
        } else {
            0.0
        };
        let peak = peak_l.max(peak_r);
        let quiet = dsp.control[8] == 2 && peak <= SILENCE;
        dsp.quiet_frames = if quiet {
            dsp.quiet_frames.saturating_add(QUANTUM as u32)
        } else {
            0
        };
        let lufs = dsp.kweight.process_block(&dsp.out, peak);
        dsp.meters = [peak_l, peak_r, lufs, audition_peak, limit_gr];
        let raw_orbits = dsp.live.take_orbit_peaks();
        for (held, raw) in dsp.orbit_peaks.iter_mut().zip(raw_orbits) {
            let next = raw.max(*held * 0.97);
            *held = if next < 1e-6 { 0.0 } else { next };
        }
        let telemetry = &mut dsp.telemetry;
        count(&mut telemetry[ACCEPTED], report.accepted);
        count(&mut telemetry[STALE], report.stale);
        count(&mut telemetry[REFUSED], report.refused);
        count(&mut telemetry[LATE], report.late);
        telemetry[ROLE_CONFLICTS] = dsp.ring.role_conflicts.load(Ordering::Relaxed) as u32;
        telemetry[GENERATION] = dsp.live.generation() as u32;
        report.accepted as u32
    });
    if dsp.silent_stopped
        || dsp.fx_reverb_is_over()
        || (0..MAX_ORBITS).any(|orbit| dsp.reverb_is_over(orbit))
    {
        dsp.reverb_need = 1;
    }
    accepted
}

/// Starts a file with the samples of the bank. It has the renderer of a file from
/// the terminal, which makes each reverb where its note starts. `voices` is the
/// limit of `setMaxPolyphony`, or 0.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_start_file(voices: u32) {
    let Some(dsp) = dsp() else { return };
    let mut file = ScalarBackend::with_dispatch(dsp.live.dispatch());
    file.render_offline();
    file.set_max_polyphony(match voices {
        0 => DEFAULT_WEB_POLYPHONY,
        limit => limit as usize,
    });
    for id in (0..SAMPLE_BANK_CAPACITY as u32).map(SampleId) {
        if let Some(sample) = dsp.live.clear_sample(id) {
            let _ = file.install_sample(id, sample);
        }
    }
    // The mixer is as it is from the first frame on.
    file.set_orbit_gains(&dsp.orbit_gains);
    dsp.smooth_master_gain = dsp.master_gain;
    dsp.smooth_limiter_makeup = dsp.limiter_makeup_gain;
    dsp.limiter_xfade = false;
    if file.init(dsp.live.sample_rate()).is_ok() {
        dsp.file = Some(file);
    }
}

/// Takes the notes in the inbox into the file.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_file_notes(records: u32) {
    let Some(dsp) = dsp() else { return };
    let Some(file) = &mut dsp.file else { return };
    for index in 0..(records as usize).min(INBOX_RECORDS) {
        // SAFETY: glue copied `WireEvent` bytes verified via canonical match.
        let record = unsafe { dsp.inbox[index].assume_init_read() };
        let Some(event) = dsp.unpacker.unpack(record) else {
            continue;
        };
        let note = OnsetEvent {
            onset_frame: event.target_frame,
            generation: event.generation,
            ui_visuals: 0,
            onset_lead: event.onset_lead,
            freq_hz: event.freq_hz,
            gain: event.gain,
            duration_secs: event.duration_secs,
            controls: event.controls,
            sample: event.sample,
            wavetable: event.wavetable,
            synth: event.synth,
            cut: event.cut,
        };
        if file.prepare_note(&note).is_ok() {
            file.note(note);
        }
    }
}

/// Renders the next quantum of the file.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_render_file() {
    let Some(dsp) = dsp() else { return };
    let Some(file) = &mut dsp.file else { return };
    file.process_block(&mut dsp.out, QUANTUM);
    dsp.master();
}

/// Configures the master safety limiter in-place with zero allocations.
/// `flags`: bit 0 = active (enabled and not bypassed), bits 1..2 = character (0=clean, 1=punch, 2=warm, 3=hard),
/// bit 3 = auto makeup gain (`1 / ceiling`).
#[unsafe(no_mangle)]
pub extern "C" fn dsp_set_limiter(flags: u32, ceiling_db: f32) {
    let Some(dsp) = dsp() else { return };
    let active = (flags & 1) != 0;
    let ch = match (flags >> 1) & 3 {
        1 => LimiterCharacter::Punchy,
        2 => LimiterCharacter::Warm,
        3 => LimiterCharacter::Hard,
        _ => LimiterCharacter::Transparent,
    };
    let clamped_db = if ceiling_db.is_finite() {
        ceiling_db.clamp(-24.0, 0.0)
    } else {
        -1.0
    };
    let was_active = dsp.limiter_active;
    let prev_ch = dsp.limiter_character;
    if !active && was_active {
        dsp.smooth_master_gain =
            (dsp.smooth_master_gain * dsp.smooth_limiter_makeup).clamp(0.0, 16.0);
        dsp.smooth_limiter_makeup = 1.0;
        dsp.limiter.reset();
        dsp.limiter_xfade = false;
    } else if (!was_active && active) || (active && ch != prev_ch) {
        if !was_active {
            dsp.smooth_limiter_makeup = 1.0;
        }
        dsp.limiter_xfade = true;
    }
    dsp.limiter_active = active;
    dsp.limiter_character = ch;
    dsp.limiter_makeup_gain = if (flags & 8) != 0 {
        10.0_f32.powf(-clamped_db / 20.0)
    } else {
        1.0
    };
    if ch != prev_ch {
        dsp.limiter
            .reconfigure(dsp.live.sample_rate(), clamped_db, ch);
    } else {
        dsp.limiter.set_threshold_db(clamped_db);
    }
}

/// Gives back the memory of the reverbs which are over, and builds one which an
/// event needs, outside `audio_scope`. One build for each call keeps a quantum
/// short: the events come some quanta before their onset. Returns 1 if installed.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_service_reverb() -> u32 {
    let Some(dsp) = dsp() else { return 0 };
    dsp.reverb_need = 0;
    if dsp.silent_stopped {
        dsp.clear_reverbs();
        return 0;
    }
    for orbit in 0..MAX_ORBITS {
        if dsp.reverb_is_over(orbit) {
            dsp.clear_orbit_reverb(orbit);
            dsp.evict_unused_reverbs(dsp.generation.load(Ordering::Relaxed));
            dsp.fx_reverb_declined.clear();
        }
    }
    if dsp.fx_reverb_is_over() {
        dsp.free_fx_reverbs_before(dsp.generation.load(Ordering::Relaxed));
        dsp.fx_reverb_declined.clear();
    }
    let wanted = dsp
        .reverb_wanted
        .iter_mut()
        .enumerate()
        .find_map(|(orbit, wanted)| Some((orbit, wanted.take()?)));
    let installed = if let Some((orbit, params)) = wanted {
        dsp.reverb_need = 1;
        dsp.prepare_and_install_reverb(orbit, params)
    } else if let Some((params, last)) = dsp.fx_reverb_wanted.take() {
        dsp.prepare_and_install_fx_reverb(params, last)
    } else {
        false
    };
    u32::from(installed)
}

#[unsafe(no_mangle)]
pub extern "C" fn dsp_reverb_bytes() -> u32 {
    dsp().map_or(0, |dsp| dsp.active_reverb_bytes() as u32)
}

/// Allocates a staging buffer for sample `id` outside `audio_scope`. The commit
/// converts the samples to the rate of the renderer. With a rate of 0 it keeps
/// them, for a wavetable: its frames have 2048 samples at any rate.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_sample_begin(
    id: u32,
    sample_rate: u32,
    channels: u32,
    total_samples: u32,
) -> *mut f32 {
    let Some(dsp) = dsp() else {
        return ptr::null_mut();
    };
    if id == 0
        || id as usize >= SAMPLE_BANK_CAPACITY
        || sample_rate > MAX_SAMPLE_RATE
        || !matches!(channels, 1 | 2)
        || total_samples == 0
        || total_samples as usize > MAX_SAMPLE_FLOATS
        || !(total_samples as usize).is_multiple_of(channels as usize)
    {
        return ptr::null_mut();
    }
    let Some(pcm_bytes) = (total_samples as usize).checked_mul(size_of::<f32>()) else {
        return ptr::null_mut();
    };
    let target_rate = dsp.live.sample_rate();
    let sample_rate = if sample_rate == 0 {
        target_rate
    } else {
        sample_rate
    };
    let committed_bytes = if sample_rate != target_rate {
        let frames = u128::from(total_samples / channels);
        let predicted = frames
            .saturating_mul(u128::from(target_rate))
            .div_ceil(u128::from(sample_rate))
            .saturating_mul(u128::from(channels));
        if predicted <= MAX_SAMPLE_FLOATS as u128 {
            (predicted as usize).saturating_mul(size_of::<f32>())
        } else {
            pcm_bytes
        }
    } else {
        pcm_bytes
    };
    let displaced_bytes = dsp
        .live
        .sample(SampleId(id))
        .map_or(0, |old| old.pcm_bytes());
    let Some(next_bytes) = dsp
        .sample_bytes
        .saturating_sub(displaced_bytes)
        .checked_add(committed_bytes)
    else {
        return ptr::null_mut();
    };
    if next_bytes > MAX_TOTAL_SAMPLE_BYTES {
        return ptr::null_mut();
    }
    // Reclaim any prior unfinished staging buffer or displaced sample in slot `id`
    // before allocating the new staging PCM so wasm's allocator reuses freed pages in place.
    dsp.staging = None;
    if let Some(old) = dsp.live.clear_sample(SampleId(id)) {
        dsp.sample_bytes = dsp.sample_bytes.saturating_sub(old.pcm_bytes());
    }
    // Reserve an Arc<[f32]>-sized slot below `pcm` before allocating `pcm`, then drop it.
    // On `dsp_sample_commit`, `DecodedSample::from_parts` converts `Vec<f32>` -> `Arc<[f32]>`:
    // placing `Arc` into the lower hole and freeing `pcm` at the heap top prevents dlmalloc
    // from trapping uncoalescable staging holes between consecutively loaded samples.
    let guard_bytes = pcm_bytes.saturating_add(size_of::<usize>() * 2 + 256);
    // A device with no memory left refuses the sound, and the renderer goes on.
    let mut guard = Vec::<u8>::new();
    let mut pcm = Vec::<f32>::new();
    if guard.try_reserve_exact(guard_bytes).is_err()
        || pcm.try_reserve_exact(total_samples as usize).is_err()
    {
        return ptr::null_mut();
    }
    let _ = std::hint::black_box(guard.as_mut_ptr());
    pcm.resize(total_samples as usize, 0.0);
    drop(guard);
    let ptr = pcm.as_mut_ptr();
    dsp.staging = Some(StagingSample {
        id,
        sample_rate,
        channels: channels as u16,
        pcm,
    });
    ptr
}

/// Finalizes staged PCM and installs into slot `id`. Returns resident bytes, or -1 on error.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_sample_commit(id: u32) -> i32 {
    let Some(dsp) = dsp() else { return -1 };
    let Some(staged) = dsp.staging.take() else {
        return -1;
    };
    if staged.id != id {
        return -1;
    }
    let Ok(decoded) = DecodedSample::from_parts(staged.sample_rate, staged.channels, staged.pcm)
    else {
        return -1;
    };
    let target_rate = dsp.live.sample_rate();
    let sample = if decoded.sample_rate() != target_rate {
        let frames = decoded.frames() as u128;
        let predicted_floats = frames
            .saturating_mul(u128::from(target_rate))
            .div_ceil(u128::from(decoded.sample_rate()))
            .saturating_mul(u128::from(decoded.channels()));
        if predicted_floats <= MAX_SAMPLE_FLOATS as u128 {
            match decoded.resampled_to(target_rate) {
                Ok(resampled) => resampled,
                Err(_) => decoded,
            }
        } else {
            decoded
        }
    } else {
        decoded
    };
    let added = sample.pcm_bytes();
    let displaced_bytes = dsp
        .live
        .sample(SampleId(id))
        .map_or(0, |old| old.pcm_bytes());
    if dsp
        .sample_bytes
        .saturating_sub(displaced_bytes)
        .saturating_add(added)
        > MAX_TOTAL_SAMPLE_BYTES
    {
        return -1;
    }
    match dsp.live.install_sample(SampleId(id), Box::new(sample)) {
        Ok(displaced) => {
            if let Some(old) = displaced {
                dsp.sample_bytes = dsp.sample_bytes.saturating_sub(old.pcm_bytes());
            }
            dsp.sample_bytes = dsp.sample_bytes.saturating_add(added);
            i32::try_from(dsp.sample_bytes).unwrap_or(i32::MAX)
        }
        Err(_) => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn dsp_sample_clear(id: u32) -> u32 {
    let Some(dsp) = dsp() else { return 0 };
    if dsp.staging.as_ref().is_some_and(|staged| staged.id == id) {
        dsp.staging = None;
    }
    if let Some(old) = dsp.live.clear_sample(SampleId(id)) {
        dsp.sample_bytes = dsp.sample_bytes.saturating_sub(old.pcm_bytes());
    }
    dsp.sample_bytes as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn dsp_sample_bytes() -> u32 {
    dsp().map_or(0, |dsp| dsp.sample_bytes as u32)
}

/// Frames of sample `id`, or 0 when the slot is empty.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_sample_frames(id: u32) -> u32 {
    dsp().map_or(0, |dsp| {
        dsp.live
            .sample(SampleId(id))
            .map_or(0, |sample| sample.frames() as u32)
    })
}

/// Channels of sample `id`, or 0 when the slot is empty.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_sample_channels(id: u32) -> u32 {
    dsp().map_or(0, |dsp| {
        dsp.live
            .sample(SampleId(id))
            .map_or(0, |sample| u32::from(sample.channels()))
    })
}

/// Sample rate of sample `id`, or 0 when the slot is empty.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_sample_rate(id: u32) -> u32 {
    dsp().map_or(0, |dsp| {
        dsp.live
            .sample(SampleId(id))
            .map_or(0, |sample| sample.sample_rate())
    })
}

/// The interleaved PCM of sample `id`, or null when the slot is empty. The
/// pointer stays valid until the slot is replaced or cleared.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_sample_pcm(id: u32) -> *const f32 {
    dsp().map_or(ptr::null(), |dsp| {
        dsp.live
            .sample(SampleId(id))
            .map_or(ptr::null(), |sample| sample.pcm().as_ptr())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn dsp_set_live_control(binding_lo: u32, binding_hi: u32, value: f32, smooth: u32) {
    let Some(dsp) = dsp() else { return };
    if !value.is_finite() {
        return;
    }
    let binding = u64::from(binding_lo) | (u64::from(binding_hi) << 32);
    if binding == 0 {
        return;
    }
    if binding == AUDITION_GAIN_BINDING {
        dsp.audition_gain = Some(value);
    }
    dsp.live.set_live_control(LiveControlUpdate {
        binding,
        value,
        smooth: smooth != 0,
    });
}

#[inline]
fn downmix_stereo_to_mono(src: &[f32], dst: &mut [f32; QUANTUM]) {
    let frames = (src.len() / 2).min(QUANTUM);
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use std::arch::wasm32::*;
        let v_half = f32x4_splat(0.5);
        let src_ptr = src.as_ptr();
        let dst_ptr = dst.as_mut_ptr();
        let mut i = 0usize;
        while i + 4 <= frames {
            let a = v128_load(src_ptr.add(i * 2).cast());
            let b = v128_load(src_ptr.add(i * 2 + 4).cast());
            let vl = i32x4_shuffle::<0, 2, 4, 6>(a, b);
            let vr = i32x4_shuffle::<1, 3, 5, 7>(a, b);
            v128_store(dst_ptr.add(i).cast(), f32x4_mul(f32x4_add(vl, vr), v_half));
            i += 4;
        }
        while i < frames {
            dst[i] = 0.5 * (src[i * 2] + src[i * 2 + 1]);
            i += 1;
        }
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        for i in 0..frames {
            dst[i] = 0.5 * (src[i * 2] + src[i * 2 + 1]);
        }
    }
    if frames < QUANTUM {
        dst[frames..].fill(0.0);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn dsp_visual_mix(slot: u32) -> *const f32 {
    let Some(dsp) = dsp() else {
        return ptr::null();
    };
    let slice = dsp.live.ui_visual_mix(slot as usize, QUANTUM);
    if slice.is_empty() {
        ptr::null()
    } else {
        downmix_stereo_to_mono(slice, &mut dsp.slot_mono);
        dsp.slot_mono.as_ptr()
    }
}

/// Returns 1 once the stopped ramp and any audition voices have fully drained to silence.
/// The Worklet uses this to enter its zero-CPU `idleStopped` skip path without ever freezing
/// the DSP clock while `StopRamp::Running` is still active.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_is_idle_stopped() -> u32 {
    dsp().map_or(0, |d| u32::from(d.silent_stopped))
}

#[unsafe(no_mangle)]
pub extern "C" fn dsp_allocations() -> u32 {
    dsp().map_or(u32::MAX, |dsp| {
        Violations::capture().since(dsp.baseline).allocs as u32
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn dsp_canonical_matches() -> u32 {
    let Some(dsp) = dsp() else { return 0 };
    // SAFETY: record 0 holds canonical event bytes from engine module.
    let event = unsafe { dsp.inbox[0].assume_init_read() };
    u32::from(event == canonical_event())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static DSP_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn post_process_stereo_ramps_and_clears_nan() {
        let mut out = [0.0_f32; QUANTUM * 2];
        out[0] = 0.5;
        out[1] = 3.0;
        out[2] = -3.0;
        out[3] = f32::NAN;
        out[4] = f32::INFINITY;
        out[5] = f32::NEG_INFINITY;
        let mut out_l = [0.0_f32; QUANTUM];
        let mut out_r = [0.0_f32; QUANTUM];
        let mut smooth = 1.0_f32;
        let (pl, pr) = post_process_stereo(&mut out, &mut out_l, &mut out_r, 1.0, &mut smooth);
        assert_eq!(
            &out[..6],
            &[0.5, 1.0, -1.0, 0.0, 1.0, -1.0],
            "non-finite and out-of-range values sanitized"
        );
        assert_eq!((pl, pr), (1.0, 1.0));
        assert_eq!(&out_l[..3], &[0.5, -1.0, 1.0]);
        assert_eq!(&out_r[..3], &[1.0, 0.0, -1.0]);
    }

    #[test]
    fn init_bounds_and_kweight_stability() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert!(dsp_init(0, 8).is_null());
        assert!(dsp_init(1_000, 8).is_null());
        assert!(dsp_init(1_000_000, 8).is_null());
        assert!(dsp_init(48_000, 0).is_null());
        let mut kw = KWeightState::new(1_000);
        assert!(kw.k1b0.is_finite() && kw.k1a1.is_finite());
        let mut block = [0.0_f32; QUANTUM * 2];
        block[0] = 0.25;
        let lufs = kw.process_block(&block, 0.25);
        assert!(lufs.is_finite());
    }

    #[test]
    fn limiter_makeup_ramps_smoothly_and_invalid_sample_does_not_clobber_slot() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let ptr1 = dsp_sample_begin(1, 48_000, 1, 1024);
        assert!(!ptr1.is_null());
        assert_eq!(dsp_sample_commit(1), 4096);
        // Invalid sample_rate or odd-channel total_samples must not wipe existing slot 1.
        assert!(dsp_sample_begin(1, 500_000, 1, 1024).is_null());
        assert!(dsp_sample_begin(1, 48_000, 2, 1023).is_null());
        assert_eq!(dsp_sample_bytes(), 4096);

        // Enable limiter with -12dB ceiling and auto-makeup (~3.98x): makeup smooths from 1.0.
        dsp_set_limiter(1 | 8, -12.0);
        let d = dsp().expect("dsp live");
        assert!((d.smooth_limiter_makeup - 1.0).abs() < 1e-6);
        dsp_render(0.0, 0);
        assert!((d.smooth_limiter_makeup - d.limiter_makeup_gain).abs() < 1e-5);

        // NaN reverb params are sanitized cleanly without breaking cache comparison.
        let mut ev = canonical_event();
        if let Some(rc) = &mut ev.controls.reverb {
            rc.size_secs = f32::NAN;
            rc.fade_secs = f32::INFINITY;
            rc.lp_start_hz = f32::NAN;
            rc.lp_end_hz = f32::NEG_INFINITY;
        }
        let (_, params) = reverb_params_of(&ev).expect("valid wet keeps reverb");
        assert!(params.size_secs.is_finite() && params.fade_secs.is_finite());
        assert!(params.lp_start_hz.is_finite() && params.lp_end_hz.is_finite());
    }

    #[test]
    fn transport_stop_overrides_concurrent_audition_to_silence_score() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let inbox = ptr::NonNull::new(layout.inbox).expect("inbox allocated");
        let control = ptr::NonNull::new(layout.control).expect("control allocated");
        let output = ptr::NonNull::new(layout.output.cast_mut()).expect("output allocated");
        // Start playing a loud score note at frame 0.
        unsafe {
            *control.as_ptr().add(0) = 1;
            *control.as_ptr().add(8) = 0;
        }
        let mut score_ev = canonical_event();
        score_ev.onset_id = 10;
        score_ev.generation = 1;
        score_ev.sample = None;
        score_ev.synth = None;
        score_ev.controls.reverb = None;
        score_ev.controls.delay = None;
        score_ev.target_frame = 0;
        score_ev.duration_secs = 4.0;
        score_ev.gain = 0.8;
        unsafe {
            ptr::copy_nonoverlapping(
                ptr::from_ref(&score_ev).cast::<u8>(),
                inbox.as_ptr(),
                layout.record_bytes,
            );
        }
        for q in 0..8u64 {
            dsp_render((q * QUANTUM as u64) as f64, u32::from(q == 0));
        }
        // Trigger transport Stop AND queue an audition event on the very same quantum.
        unsafe { *control.as_ptr().add(8) = 1 };
        let mut aud = score_ev;
        aud.onset_id = 11;
        aud.controls.piano = true;
        aud.controls.preview_epoch = 1;
        aud.target_frame = 8 * QUANTUM as u64;
        unsafe {
            ptr::copy_nonoverlapping(
                ptr::from_ref(&aud).cast::<u8>(),
                inbox.as_ptr(),
                layout.record_bytes,
            );
        }
        for q in 8..20u64 {
            dsp_render((q * QUANTUM as u64) as f64, u32::from(q == 8));
        }
        let tail = unsafe { std::slice::from_raw_parts(output.as_ptr(), QUANTUM * 2) };
        assert!(
            tail.iter().all(|&s| s == 0.0),
            "transport stop must silence score even if audition arrived on stop edge"
        );
    }

    #[test]
    fn canonical_bytes_decode_to_the_canonical_event() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // SAFETY: layout stays live until next init.
        let layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let inbox = ptr::NonNull::new(layout.inbox).expect("inbox allocated");
        assert_eq!(layout.record_bytes, size_of::<WireEvent>());
        let copy = |event: &WireEvent| {
            let bytes = ptr::from_ref(event).cast::<u8>();
            // SAFETY: inbox holds record_bytes bytes.
            unsafe { ptr::copy_nonoverlapping(bytes, inbox.as_ptr(), layout.record_bytes) };
        };
        let mut event = canonical_event();
        copy(&event);
        assert_eq!(dsp_canonical_matches(), 1);
        let raw = unsafe { std::slice::from_raw_parts(inbox.as_ptr(), layout.record_bytes) };
        let read_u64 = |off: usize| u64::from_le_bytes(raw[off..off + 8].try_into().unwrap());
        assert_eq!(read_u64(layout.generation_offset), event.generation);
        assert_eq!(read_u64(layout.target_frame_offset), event.target_frame);
        assert_eq!(read_u64(layout.ui_visuals_offset), event.ui_visuals);
        event.cut = None;
        copy(&event);
        assert_eq!(dsp_canonical_matches(), 0);
    }

    #[test]
    fn a_burst_can_have_more_notes_than_the_polyphony() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // SAFETY: layout stays live until next init.
        let layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let inbox = ptr::NonNull::new(layout.inbox).expect("inbox allocated");
        let control = ptr::NonNull::new(layout.control).expect("control allocated");
        // SAFETY: the control block is live until next init. The first word is the generation.
        unsafe { *control.as_ptr() = 1 };
        let mut event = canonical_event();
        event.generation = 1;
        event.sample = None;
        event.synth = None;
        event.controls.reverb = None;
        event.controls.delay = None;
        event.target_frame = QUANTUM as u64;
        for id in 0..32 {
            event.onset_id = id + 1;
            // SAFETY: the inbox holds 64 records.
            unsafe {
                ptr::copy_nonoverlapping(
                    ptr::from_ref(&event).cast::<u8>(),
                    inbox.as_ptr().add(id as usize * layout.record_bytes),
                    layout.record_bytes,
                );
            }
        }
        assert_eq!(dsp_render(0.0, 32), 32, "each note is accepted");
    }

    #[test]
    fn audition_sounds_while_stopped_with_zero_allocs_and_live_peak() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // SAFETY: layout stays live until next init.
        let layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let inbox = ptr::NonNull::new(layout.inbox).expect("inbox allocated");
        let control = ptr::NonNull::new(layout.control).expect("control allocated");
        let meters = ptr::NonNull::new(layout.meters.cast_mut()).expect("meters allocated");
        // Put transport into stopped state first and settle into silent_stopped.
        unsafe { *control.as_ptr().add(8) = 1 };
        for q in 0..8u64 {
            dsp_render((q * QUANTUM as u64) as f64, 0);
        }
        // Test three separate auditions separated by long idle-stopped gaps (simulating worklet skipping dsp_render).
        let mut cur_q = 800u64;
        for epoch in 1u64..=3 {
            let mut ev = canonical_event();
            ev.onset_id = epoch;
            ev.sample = None;
            ev.synth = None;
            ev.controls.piano = true;
            ev.controls.preview_epoch = epoch;
            ev.controls.live_controls[0] = AUDITION_GAIN_BINDING;
            ev.controls.reverb = None;
            ev.controls.delay = None;
            ev.target_frame = cur_q * QUANTUM as u64 + QUANTUM as u64;
            ev.duration_secs = 0.25;
            ev.gain = 0.8;
            unsafe {
                ptr::copy_nonoverlapping(
                    ptr::from_ref(&ev).cast::<u8>(),
                    inbox.as_ptr(),
                    layout.record_bytes,
                );
            }
            let mut max_audition_peak = 0.0_f32;
            for q in cur_q..(cur_q + 20) {
                dsp_render((q * QUANTUM as u64) as f64, u32::from(q == cur_q));
                let m = unsafe { std::slice::from_raw_parts(meters.as_ptr(), 4) };
                max_audition_peak = max_audition_peak.max(m[3]);
            }
            assert!(
                max_audition_peak > 0.01,
                "epoch {epoch}: expected audition peak > 0, got {max_audition_peak}"
            );
            // Drain past audition_until_frame into silent_stopped, then jump forward 2 seconds.
            for q in (cur_q + 20)..(cur_q + 900) {
                dsp_render((q * QUANTUM as u64) as f64, 0);
            }
            cur_q += 1700;
        }
        assert_eq!(dsp_allocations(), 0, "audition render must not allocate");
    }

    #[test]
    fn reverb_cache_keeps_same_gen_alternation_and_evicts_prior_gen_on_edit() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let dsp = dsp().expect("dsp live");
        let p1 = ReverbParams {
            size_secs: 1.5,
            fade_secs: 0.1,
            lp_start_hz: 15_000.0,
            lp_end_hz: 1_000.0,
            ir: None,
        };
        let p2 = ReverbParams {
            size_secs: 2.0,
            ..p1
        };
        let p3 = ReverbParams {
            size_secs: 2.5,
            ..p1
        };
        dsp.generation.store(1, Ordering::Relaxed);
        assert!(dsp.prepare_and_install_reverb(0, p1));
        assert_eq!(dsp.reverb_cache.len(), 1);
        let b1 = dsp_reverb_bytes();
        assert!(b1 > 0);
        // Same generation: switching orbit 0 to p2 keeps p1 warm in LRU so alternating lanes hit cache.
        assert!(dsp.prepare_and_install_reverb(0, p2));
        assert_eq!(dsp.reverb_cache.len(), 2);
        assert_eq!(dsp.reverb_cache[0].response.params(), p1);
        assert_eq!(dsp.reverb_cache[1].response.params(), p2);
        // Switching back to p1 hits cache and promotes p1 to MRU back.
        assert!(dsp.prepare_and_install_reverb(0, p1));
        assert_eq!(dsp.reverb_cache.len(), 2);
        assert_eq!(dsp.reverb_cache[1].response.params(), p1);

        // New score generation (live edit): unused spectra from gen 1 must be evicted immediately.
        dsp.generation.store(2, Ordering::Relaxed);
        assert!(dsp.prepare_and_install_reverb(0, p3));
        assert_eq!(dsp.reverb_cache.len(), 1);
        assert_eq!(dsp.reverb_cache[0].response.params(), p3);
        let b3 = dsp_reverb_bytes();
        assert!(
            b3 > b1 && b3 < b1 * 3,
            "expected single 2.5s reverb after gen-2 edit, got {b3} (1.5s was {b1})"
        );
    }

    /// Renders as the worklet does, from `first`, and gives the last peak.
    fn render_with_rooms(layout: &DspLayout, first: u64, quanta: u64, events: &[WireEvent]) -> f32 {
        let inbox = ptr::NonNull::new(layout.inbox).expect("inbox allocated");
        let need = ptr::NonNull::new(layout.reverb_need.cast_mut()).expect("need allocated");
        let meters = ptr::NonNull::new(layout.meters.cast_mut()).expect("meters allocated");
        for (index, event) in events.iter().enumerate() {
            unsafe { inbox.cast::<WireEvent>().add(index).write(*event) };
        }
        for quantum in first..first + quanta {
            let records = if quantum == first { events.len() } else { 0 };
            dsp_render((quantum * QUANTUM as u64) as f64, records as u32);
            if unsafe { need.read() } != 0 {
                dsp_service_reverb();
            }
        }
        unsafe { meters.read() }
    }

    /// Writes a cell of the control block, as the page does.
    fn set_control(layout: &DspLayout, cell: usize, value: u32) {
        let control = ptr::NonNull::new(layout.control).expect("control allocated");
        unsafe { control.add(cell).write(value) };
    }

    /// The generation, the orbit, the size of the room, and the first quantum.
    type RoomNote = fn(u64, u8, f32, u64) -> WireEvent;

    /// A short note with a room, ten quanta after the quantum `first`.
    fn room_note(generation: u64, orbit: u8, size_secs: f32, first: u64) -> WireEvent {
        let mut event = canonical_event();
        event.generation = generation;
        event.target_frame = (first + 10) * QUANTUM as u64;
        event.duration_secs = 0.05;
        event.sample = None;
        event.controls.orbit = orbit;
        event.controls.delay = None;
        if let Some(room) = &mut event.controls.reverb {
            room.size_secs = size_secs;
        }
        event
    }

    /// A stage of `.FX()` with a room and no other effect.
    fn stage_with(room: rustel_audio::ReverbControls) -> FxStage<()> {
        FxStage {
            kabel: None,
            stretch: None,
            transient: None,
            gain: 1.0,
            filters: rustel_audio::FilterControls::default(),
            vowel: None,
            coarse: None,
            crush: None,
            shape: None,
            distort: None,
            tremolo: None,
            compressor: None,
            pan_x: None,
            phaser: None,
            delay: None,
            dry: 1.0,
            room: Some(room),
        }
    }

    /// The same note with its room in a stage of `.FX()`.
    fn stage_note(generation: u64, orbit: u8, size_secs: f32, first: u64) -> WireEvent {
        let mut event = room_note(generation, orbit, size_secs, first);
        event.controls.fx_stages[0] = event.controls.reverb.take().map(stage_with);
        event
    }

    #[test]
    fn a_room_gives_its_memory_back_after_its_tail_and_at_a_stop() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        for (note, rings) in [(room_note as RoomNote, true), (stage_note, false)] {
            let layout = unsafe { dsp_init(8_000, 8).as_ref() }.expect("the renderer starts");
            set_control(layout, 0, 1);
            render_with_rooms(layout, 0, 20, &[note(1, 3, 1.5, 0)]);
            assert!(dsp_reverb_bytes() > 0, "the note has its room");

            // A score with no room takes over.
            set_control(layout, 0, 2);
            let tail = render_with_rooms(layout, 20, 30, &[]);
            assert_eq!(tail > 0.0, rings, "only an orbit rings out");
            assert!(dsp_reverb_bytes() > 0);
            render_with_rooms(layout, 50, 700, &[]);
            assert_eq!(dsp_reverb_bytes(), 0, "the tail is over");

            render_with_rooms(layout, 750, 20, &[note(2, 3, 1.5, 750)]);
            assert!(dsp_reverb_bytes() > 0);
            set_control(layout, 8, 1);
            render_with_rooms(layout, 770, 5, &[]);
            assert_eq!(dsp_reverb_bytes(), 0, "a stop leaves no room");
        }
    }

    #[test]
    fn a_stop_can_let_the_sound_ring_out() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let layout = unsafe { dsp_init(8_000, 8).as_ref() }.expect("the renderer starts");
        set_control(layout, 0, 1);
        render_with_rooms(layout, 0, 20, &[room_note(1, 3, 1.5, 0)]);
        set_control(layout, 8, 2);
        // A note which arrives now is after the stop.
        let tail = render_with_rooms(layout, 20, 30, &[room_note(1, 3, 1.5, 20)]);
        assert!(
            tail > 0.0 && dsp_is_idle_stopped() == 0,
            "the room rings on"
        );
        assert_eq!(unsafe { *layout.telemetry.add(ACCEPTED) }, 1);
        render_with_rooms(layout, 50, 150, &[]);
        assert_eq!(dsp_is_idle_stopped(), 1, "the room is quiet");
    }

    #[test]
    fn each_orbit_has_the_room_of_the_current_score() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let sizes = || -> Vec<f32> {
            let live = &dsp().expect("dsp live").live;
            let room = |orbit| Some(live.orbit_reverb_params(orbit)?.size_secs);
            (0..MAX_ORBITS).filter_map(room).collect()
        };
        // The rooms are there before the onsets of the notes, which come in one batch.
        let score = |generation, size, first| {
            [1, 2, 3].map(|orbit| room_note(generation, orbit, size, first))
        };
        set_control(layout, 0, 1);
        render_with_rooms(layout, 0, 10, &score(1, 10.0, 0));
        assert_eq!(sizes(), [10.0; 3]);

        // This score fills the budget. The rooms of the first one make place.
        let orbits: Vec<u8> = (0..MAX_ORBITS as u8).collect();
        let full = |generation, size, first| -> Vec<WireEvent> {
            let note = |&orbit| room_note(generation, orbit, size, first);
            orbits.iter().map(note).collect()
        };
        set_control(layout, 0, 2);
        render_with_rooms(layout, 10, 20, &full(2, 9.5, 10));
        let rooms = sizes().len();
        assert!(rooms > 8, "equal rooms share their spectra");
        assert_eq!(sizes(), vec![9.5; rooms]);
        assert!(rooms < MAX_ORBITS && dsp_reverb_bytes() as usize <= MAX_REVERB_BYTES);

        set_control(layout, 0, 3);
        render_with_rooms(layout, 30, 20, &full(3, 9.0, 30));
        assert!(sizes().len() >= rooms);
        assert_eq!(sizes(), vec![9.0; sizes().len()]);
    }

    #[test]
    fn fx_stage_reverb_installs_once_and_renders_tail_with_zero_allocs() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let inbox = ptr::NonNull::new(layout.inbox).expect("inbox allocated");
        let control = ptr::NonNull::new(layout.control).expect("control allocated");
        let output = ptr::NonNull::new(layout.output.cast_mut()).expect("output allocated");
        unsafe {
            *control.as_ptr().add(0) = 1;
            *control.as_ptr().add(8) = 0;
        }
        let mut ev = canonical_event();
        ev.onset_id = 55;
        ev.generation = 1;
        ev.onset_lead = 0.0;
        ev.sample = None;
        ev.synth = None;
        ev.controls.reverb = None;
        ev.controls.delay = None;
        ev.controls.fx_stages[0] = Some(stage_with(rustel_audio::ReverbControls {
            wet: 0.8,
            size_secs: 1.5,
            fade_secs: 0.05,
            lp_start_hz: 15_000.0,
            lp_end_hz: 1_000.0,
            ir: None,
        }));
        ev.controls.envelope.attack_secs = 0.001;
        ev.controls.envelope.decay_secs = 0.03;
        ev.controls.envelope.sustain = 0.0;
        ev.controls.envelope.release_secs = 0.01;
        ev.target_frame = 4 * QUANTUM as u64;
        ev.duration_secs = 0.35;
        ev.gain = 0.7;
        unsafe {
            ptr::copy_nonoverlapping(
                ptr::from_ref(&ev).cast::<u8>(),
                inbox.as_ptr(),
                layout.record_bytes,
            );
        }
        let mut rev_serviced = 0u32;
        let mut tail_peak = 0.0_f32;
        for q in 0..130u64 {
            dsp_render((q * QUANTUM as u64) as f64, u32::from(q == 0));
            rev_serviced += dsp_service_reverb();
            // Dry oscillator decays to 0 after ~0.04s (~q=20), so q=40..120 isolates the .FX() room tail.
            if (40..120).contains(&q) {
                let slice = unsafe { std::slice::from_raw_parts(output.as_ptr(), QUANTUM * 2) };
                for &s in slice {
                    tail_peak = tail_peak.max(s.abs());
                }
            }
        }
        assert_eq!(rev_serviced, 1, "fx stage reverb synthesized once");
        assert!(
            tail_peak > 0.005,
            "expected audible .FX() reverb tail, got {tail_peak}"
        );
        assert!(dsp_reverb_bytes() > 0);
        assert_eq!(
            dsp_allocations(),
            0,
            "fx stage reverb render must not allocate"
        );
    }

    #[test]
    fn reloading_sample_reclaims_displaced_slot_before_staging() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let ptr1 = dsp_sample_begin(1, 48_000, 1, 1024);
        assert!(!ptr1.is_null());
        assert_eq!(dsp_sample_commit(1), 4096);
        assert_eq!(dsp_sample_bytes(), 4096);
        // Staging a replacement into slot 1 must release the prior slot immediately.
        let ptr2 = dsp_sample_begin(1, 48_000, 1, 2048);
        assert!(!ptr2.is_null());
        assert_eq!(dsp_sample_bytes(), 0);
        assert_eq!(dsp_sample_commit(1), 8192);
        assert_eq!(dsp_sample_bytes(), 8192);
    }

    #[test]
    fn a_rate_of_zero_keeps_the_samples() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        for (rate, bytes) in [(0, 8192), (96_000, 4096)] {
            assert!(!dsp_sample_begin(1, rate, 1, 2048).is_null());
            assert_eq!(dsp_sample_commit(1), bytes);
        }
    }

    #[test]
    fn downmix_stereo_to_mono_averages_pairs_and_pads_tail() {
        let mut src = [0.0_f32; QUANTUM * 2];
        for i in 0..QUANTUM {
            src[i * 2] = i as f32;
            src[i * 2 + 1] = (i as f32) + 2.0;
        }
        let mut dst = [9.0_f32; QUANTUM];
        downmix_stereo_to_mono(&src, &mut dst);
        for (i, &val) in dst.iter().enumerate() {
            assert!((val - (i as f32 + 1.0)).abs() < 1e-6);
        }
        // Partial stereo slice zero-pads remaining mono frames.
        let partial = [0.25_f32, 0.75, -0.5, 0.5, 1.0, 0.0];
        let mut padded = [5.0_f32; QUANTUM];
        downmix_stereo_to_mono(&partial, &mut padded);
        assert!((padded[0] - 0.5).abs() < 1e-6);
        assert!(padded[1].abs() < 1e-6);
        assert!((padded[2] - 0.5).abs() < 1e-6);
        assert!(padded[3..].iter().all(|&v| v == 0.0));
    }

    #[test]
    fn a_long_local_take_fits_the_bank() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        // 86.9 s of stereo PCM at 44.1 kHz: 7,660,000 floats, 30.6 MB (29.2 MiB).
        let frames = 3_830_000u32;
        let ptr = dsp_sample_begin(1, 44_100, 2, frames * 2);
        assert!(!ptr.is_null(), "the long take is accepted");
        assert!(dsp_sample_commit(1) >= 0);
        assert_eq!(dsp_sample_channels(1), 2);
        assert!(dsp_sample_frames(1) >= frames, "resampled to 48 kHz");
    }

    #[test]
    fn ascending_samples_commit_cleanly_with_192_voice_pool() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let layout = unsafe { dsp_init(48_000, 192).as_ref() }.expect("the renderer starts");
        assert!(layout.record_bytes > 0);
        let sizes: [(u32, u32); 4] = [(1, 2048), (2, 8192), (3, 32_768), (4, 65_536)];
        let mut expected_bytes = 0u32;
        for (slot, floats) in sizes {
            let ptr = dsp_sample_begin(slot, 48_000, 2, floats);
            assert!(!ptr.is_null(), "slot {slot} begin failed");
            unsafe {
                let buf = std::slice::from_raw_parts_mut(ptr, floats as usize);
                buf[0] = 0.25;
                buf[floats as usize - 1] = -0.25;
            }
            expected_bytes += floats * 4;
            assert_eq!(dsp_sample_commit(slot), expected_bytes as i32);
            assert_eq!(dsp_sample_bytes(), expected_bytes);
        }
        // Evict slot 2 and reload a larger stereo sample into the same slot.
        let after_clear = dsp_sample_clear(2);
        expected_bytes -= 8192 * 4;
        assert_eq!(after_clear, expected_bytes);
        let reload_floats = 98_304u32;
        let ptr = dsp_sample_begin(2, 48_000, 2, reload_floats);
        assert!(!ptr.is_null());
        expected_bytes += reload_floats * 4;
        assert_eq!(dsp_sample_commit(2), expected_bytes as i32);
        assert_eq!(dsp_sample_bytes(), expected_bytes);

        let before_allocs = dsp_allocations();
        dsp_render(0.0, 0);
        assert_eq!(dsp_allocations(), before_allocs);
    }

    #[test]
    fn default_reverb_prewarm_installs_cleanly_and_tracks_live_bytes() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _layout = unsafe { dsp_init(48_000, 128).as_ref() }.expect("the renderer starts");
        assert_eq!(
            dsp_reverb_bytes(),
            0,
            "pre-warmed spectra stay out of active reverb byte count until used"
        );
        let dsp = dsp().expect("dsp live");
        assert!(dsp.default_reverb.is_some());
        assert!(dsp.prepare_and_install_reverb(0, DEFAULT_REVERB_PARAMS));
        assert!(dsp.reverb_cache.is_empty());
        let b1 = dsp_reverb_bytes();
        assert!(b1 > 0);
        assert!(dsp.prepare_and_install_reverb(1, DEFAULT_REVERB_PARAMS));
        let b2 = dsp_reverb_bytes();
        assert!(
            b2 > b1 && b2 < b1 * 2,
            "second orbit shares pre-warmed spectra (b1={b1}, b2={b2})"
        );
        dsp.clear_reverbs();
        assert_eq!(dsp_reverb_bytes(), 0);
        assert!(dsp.default_reverb.is_some());
        assert_eq!(dsp_allocations(), 0);
    }

    #[test]
    fn sample_begin_budget_precheck_preserves_slot_and_clear_drops_staging() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let ptr = dsp_sample_begin(1, 48_000, 1, 1024);
        assert!(!ptr.is_null());
        assert_eq!(dsp_sample_commit(1), 4096);

        // Simulate near-full bank where a 1 MiB upload overflows without evicting slot 1.
        let d = dsp().expect("dsp live");
        d.sample_bytes = MAX_TOTAL_SAMPLE_BYTES - 1024;
        assert!(dsp_sample_begin(1, 48_000, 1, 262_144).is_null());
        assert!(
            d.live.sample(SampleId(1)).is_some(),
            "rejected begin must keep existing slot"
        );
        // Replacing slot 1 with the same 4096 bytes stays within the budget and succeeds.
        assert!(!dsp_sample_begin(1, 48_000, 1, 1024).is_null());
        // Clearing a different slot keeps staging. Clearing the matching slot drops staging.
        dsp_sample_clear(2);
        assert!(d.staging.is_some());
        dsp_sample_clear(1);
        assert!(d.staging.is_none());
    }

    #[test]
    fn stage_rooms_wait_for_place_and_give_way_to_the_next_score() {
        let _guard = DSP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _layout = unsafe { dsp_init(48_000, 8).as_ref() }.expect("the renderer starts");
        let d = dsp().expect("dsp live");
        // Occupy active reverb budget with an orbit so FX reverb declines.
        d.orbit_reverb_state_bytes[0] = MAX_REVERB_BYTES;
        let room = ReverbParams {
            size_secs: 0.4,
            fade_secs: 0.05,
            lp_start_hz: 15_000.0,
            lp_end_hz: 1_000.0,
            ir: None,
        };
        let score = |generation| ReverbUse {
            generation,
            rung_out: 0,
        };
        assert!(!d.prepare_and_install_fx_reverb(room, score(1)));
        assert!(d.fx_reverb_declined.contains(&room));

        d.clear_reverbs();
        assert!(d.fx_reverb_declined.is_empty());
        for i in 0..MAX_FX_REVERB_RESPONSES {
            let size_secs = 0.2 + i as f32 * 0.01;
            let one = ReverbParams { size_secs, ..room };
            assert!(d.prepare_and_install_fx_reverb(one, score(1)), "room {i}");
        }
        assert!(!d.prepare_and_install_fx_reverb(room, score(1)));
        assert!(d.prepare_and_install_fx_reverb(room, score(2)));
        assert_eq!(d.fx_reverbs.len(), 1);
    }
}
