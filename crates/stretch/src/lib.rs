//! Each worker owns a module instance and renders one sample at a time.

use std::cell::{Cell, RefCell};
use std::ptr;

use rustel_audio::resample::converted_frames;
use rustel_audio::time_stretch::{settled_ratio, stretched_region, stretched_region_frames};
use rustel_audio::{BUNDLED_BD_SAMPLE_ID, DecodedSample, SampleBank, set_sample_pcm_ceiling};
use rustel_web_wire::MAX_SAMPLE_FLOATS;

thread_local! {
    static INPUT: Cell<Vec<f32>> = const { Cell::new(Vec::new()) };
    static OUTPUT: RefCell<Option<DecodedSample>> = const { RefCell::new(None) };
}

/// The host fills this interleaved buffer before calling `stretch_sample`.
#[unsafe(no_mangle)]
extern "C" fn stretch_input(count: usize) -> *mut f32 {
    if !(1..=MAX_SAMPLE_FLOATS).contains(&count) {
        return ptr::null_mut();
    }
    let mut pcm = vec![0.0; count];
    let ptr = pcm.as_mut_ptr();
    INPUT.set(pcm);
    ptr
}

fn render(source: &DecodedSample, begin: f64, end: f64, ratio: f64, rate: u32) -> usize {
    OUTPUT.take();
    if !(8_000..=384_000).contains(&rate) {
        return 0;
    }
    let region = (begin, end);
    let Ok(ratio) = settled_ratio(ratio) else {
        return 0;
    };
    let Ok(frames) = stretched_region_frames(source, region, ratio) else {
        return 0;
    };
    let max_frames = MAX_SAMPLE_FLOATS / usize::from(source.channels());
    if frames > max_frames || converted_frames(frames, source.sample_rate(), rate) > max_frames {
        return 0;
    }
    set_sample_pcm_ceiling(MAX_SAMPLE_FLOATS * size_of::<f32>());
    let Ok(mut output) = stretched_region(source, region, ratio) else {
        return 0;
    };
    if output.sample_rate() != rate {
        let Ok(resampled) = output.resampled_to(rate) else {
            return 0;
        };
        output = resampled;
    }
    let count = output.pcm().len();
    OUTPUT.set(Some(output));
    count
}

/// Returns the number of interleaved output samples. Zero indicates failure.
#[unsafe(no_mangle)]
extern "C" fn stretch_sample(
    sr: u32,
    channels: u32,
    begin: f64,
    end: f64,
    ratio: f64,
    rate: u32,
) -> usize {
    let Ok(channels) = u16::try_from(channels) else {
        return 0;
    };
    let Ok(source) = DecodedSample::from_parts(sr, channels, INPUT.take()) else {
        return 0;
    };
    render(&source, begin, end, ratio, rate)
}

/// The bundled kick stretches from the same original recording at any mix rate.
#[unsafe(no_mangle)]
extern "C" fn stretch_bundled(begin: f64, end: f64, ratio: f64, rate: u32) -> usize {
    let Ok(bank) = SampleBank::with_bundled_bd() else {
        return 0;
    };
    bank.get(BUNDLED_BD_SAMPLE_ID)
        .map_or(0, |sample| render(sample, begin, end, ratio, rate))
}

/// The output buffer stays valid until the next render.
#[unsafe(no_mangle)]
extern "C" fn stretch_output() -> *const f32 {
    OUTPUT.with_borrow(|sample| sample.as_ref().map_or(ptr::null(), |s| s.pcm().as_ptr()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stretched_stereo_region_keeps_its_channels_and_uses_the_mix_rate() {
        let source = DecodedSample::from_parts(48_000, 2, vec![0.1; 96_000]).unwrap();
        let frames = converted_frames(48_000, 48_000, 44_100);
        assert_eq!(render(&source, 0.25, 0.75, 2.0, 44_100), frames * 2);
        assert!(!stretch_output().is_null());
    }

    #[test]
    fn bundled_kick_keeps_its_duration_at_two_mix_rates() {
        assert_eq!(stretch_bundled(0.0, 1.0, 2.0, 48_000), 24_000);
        assert_eq!(
            stretch_bundled(0.0, 1.0, 2.0, 44_100),
            converted_frames(24_000, 48_000, 44_100)
        );
    }

    #[test]
    fn a_long_source_stretches_its_region() {
        let count = 5 * 1024 * 1024; // 20 MiB mono, over the old 4 M-float cap.
        assert!(!stretch_input(count).is_null());
        let output = stretch_sample(44_100, 1, 0.9, 1.0, 2.0, 44_100);
        assert!(output > 0);
    }

    #[test]
    fn oversized_body_is_refused() {
        let source =
            DecodedSample::from_parts(48_000, 1, vec![0.0; MAX_SAMPLE_FLOATS / 8]).unwrap();
        assert_eq!(render(&source, 0.0, 1.0, 16.0, 48_000), 0);
        assert_eq!(render(&source, 0.0, 1.0, 2.0, 384_000), 0);
    }
}
