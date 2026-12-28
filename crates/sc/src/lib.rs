//! One worker compiles a score, then renders one stereo sound at a time.

use std::cell::RefCell;
use std::ptr;

use rustel_supercollider::ast::{ExprKind, Stmt};
use rustel_supercollider::{self as sc, CONTROL_BLOCK_SIZE, ScProgramSpec, ScVoiceEngine, UgenOp};
use serde_json::{Value, json};

const MAX_PROGRAMS: usize = 8;
const MAX_SECONDS: usize = 8;
const NO_BUFFERS: &str = "supercollider: buffers are unavailable in the web player";

struct Bank {
    rate: u32,
    programs: Vec<ScProgramSpec>,
    pcm: Vec<f32>,
}

thread_local! {
    static TEXT: RefCell<[u8; sc::MAX_SOURCE_BYTES]> = const { RefCell::new([0; sc::MAX_SOURCE_BYTES]) };
    static RESULT: RefCell<String> = const { RefCell::new(String::new()) };
    static BANK: RefCell<Option<Bank>> = const { RefCell::new(None) };
}

/// The worker writes at most 64 KiB of UTF-8 here before each compile.
#[unsafe(no_mangle)]
extern "C" fn sc_text() -> *mut u8 {
    TEXT.with_borrow_mut(|text| text.as_mut_ptr())
}

// A sample can hold a synth or a playing function. Reject other statements
// before the compiler turns them into events that the worker cannot schedule.
fn supported(statement: &Stmt) -> bool {
    let Stmt::Expr(expr) = statement else {
        return false;
    };
    match &expr.kind {
        ExprKind::Group(statements) => statements.iter().all(supported),
        ExprKind::MethodCall {
            receiver,
            method,
            args,
        } if args.is_empty() => match &receiver.kind {
            ExprKind::Block { .. } => method == "play",
            ExprKind::Call { callee, .. } => {
                matches!(&callee.kind, ExprKind::Ident(name) if name == "SynthDef")
                    && matches!(method.as_str(), "add" | "play")
            }
            _ => false,
        },
        _ => false,
    }
}

// Reading a proxy or buffer by number can compile without a source and play silence.
fn check_sources(spec: &ScProgramSpec) -> Result<(), &'static str> {
    let synth = spec.synth_def.iter().map(|def| &def.graph);
    let functions = spec.persistent_nodes.iter().map(|node| &node.graph);
    for node in synth.chain(functions).flat_map(|graph| &graph.nodes) {
        match node.op {
            UgenOp::InBus { .. } => {
                return Err("supercollider: proxies are unavailable in the web player");
            }
            UgenOp::PlayBuf { .. }
            | UgenOp::BufRd { .. }
            | UgenOp::RecordBuf { .. }
            | UgenOp::BufWr { .. }
            | UgenOp::Osc { .. }
            | UgenOp::VOsc { .. }
            | UgenOp::Shaper { .. }
            | UgenOp::GrainBuf { .. }
            | UgenOp::DegreeToKey { .. }
            | UgenOp::BufFrames { .. }
            | UgenOp::BufRateScale { .. }
            | UgenOp::BufDur { .. }
            | UgenOp::BufSampleRate { .. } => return Err(NO_BUFFERS),
            _ => {}
        }
    }
    Ok(())
}

fn compile(text: &[u8], rate: u32) -> Result<(Bank, Value), String> {
    if !(8_000..=192_000).contains(&rate) {
        return Err("supercollider: invalid sample rate".into());
    }
    let source = str::from_utf8(text).map_err(|_| "supercollider: invalid UTF-8")?;
    if !sc::parse(source)
        .map_err(|error| error.to_string())?
        .statements
        .iter()
        .all(supported)
    {
        return Err(
            "supercollider: use { ... }.play, SynthDef(...).add or SynthDef(...).play on the web"
                .into(),
        );
    }
    // The inline compiler also registers definitions that the score does not play.
    let mut compiled = sc::compile_inline_synthdefs(source).map_err(|error| error.to_string())?;
    if !compiled.buffer_requests.is_empty() {
        return Err(NO_BUFFERS.into());
    }
    compiled.programs.iter().try_for_each(check_sources)?;
    if compiled.programs.is_empty() {
        return Err("supercollider: no synth to render".into());
    }
    if compiled.programs.len() > MAX_PROGRAMS {
        return Err(format!(
            "supercollider: the web player accepts up to {MAX_PROGRAMS} sounds"
        ));
    }
    let programs: Vec<_> = compiled
        .programs
        .iter_mut()
        .zip(compiled.program_names)
        .map(|(spec, name)| {
            // The player mixes overlapping notes. Allocate one voice per render.
            spec.mono = true;
            json!({ "name": name, "play": spec.synth_def.is_none() })
        })
        .collect();
    let bank = Bank {
        rate,
        programs: compiled.programs,
        pcm: Vec::new(),
    };
    Ok((bank, json!({ "programs": programs })))
}

/// Returns the byte length of the program list or diagnostic at `sc_result`.
#[unsafe(no_mangle)]
extern "C" fn sc_compile(len: usize, rate: u32) -> usize {
    BANK.take();
    let result = TEXT.with_borrow(|text| match text.get(..len) {
        Some(bytes) => compile(bytes, rate),
        None => Err("supercollider: source exceeds 64 KiB".into()),
    });
    let reply = match result {
        Ok((bank, info)) => {
            BANK.set(Some(bank));
            info
        }
        Err(error) => json!({ "error": error }),
    }
    .to_string();
    let len = reply.len();
    RESULT.set(reply);
    len
}

/// The JSON bytes stay valid until the next compile.
#[unsafe(no_mangle)]
extern "C" fn sc_result() -> *const u8 {
    RESULT.with_borrow(|result| result.as_ptr())
}

impl Bank {
    fn render(&mut self, index: usize, midi: f64, frames: usize, gate: u32) -> Option<&[f32]> {
        let spec = self.programs.get(index)?;
        if !(1..=MAX_SECONDS * self.rate as usize).contains(&frames)
            || !(-24.0..=140.0).contains(&midi)
            || gate as usize > frames
        {
            return None;
        }
        let mut engine = ScVoiceEngine::new(spec, f64::from(self.rate));
        if spec.synth_def.is_some() {
            engine.trigger_note(midi, 1.0, gate, true);
        }
        self.pcm.resize(frames * 2, 0.0);
        for block in self.pcm.chunks_mut(2 * CONTROL_BLOCK_SIZE) {
            let mut left = [0.0; CONTROL_BLOCK_SIZE];
            let mut right = [0.0; CONTROL_BLOCK_SIZE];
            let count = block.len() / 2;
            engine.process_block(&mut left[..count], &mut right[..count]);
            for (i, frame) in block.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                *frame = [left[i], right[i]];
            }
        }
        Some(&self.pcm)
    }
}

/// The worker copies the interleaved samples before the next render or compile.
/// The gate and length use frames. A null pointer means the request is invalid.
#[unsafe(no_mangle)]
extern "C" fn sc_render(index: usize, midi: f64, frames: usize, gate: u32) -> *const f32 {
    BANK.with_borrow_mut(|bank| {
        bank.as_mut()
            .and_then(|bank| bank.render(index, midi, frames, gate))
            .map_or(ptr::null(), <[f32]>::as_ptr)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn function_and_named_synth_play_independently() {
        let source = br"(
            SynthDef(\tone, { |freq=220| Out.ar(0, SinOsc.ar(freq) * 0.1) }).add;
            { SinOsc.ar(330) * 0.1 }.play;
        )";
        let (mut bank, info) = compile(source, 48_000).unwrap();
        assert_eq!(
            info["programs"][0],
            json!({ "name": "tone", "play": false })
        );
        assert_eq!(info["programs"][1]["play"], true);
        for (index, expected_hz) in [(0, 440), (1, 330)] {
            let pcm = bank.render(index, 69.0, 48_001, 48_001).unwrap();
            assert_eq!(pcm.len(), 96_002);
            assert!(pcm.iter().all(|sample| sample.is_finite()));
            let crossings = pcm
                .windows(3)
                .step_by(2)
                .filter(|pair| pair[0] <= 0.0 && pair[2] > 0.0)
                .count();
            assert!(crossings.abs_diff(expected_hz) <= 1, "{index}: {crossings}");
        }
    }

    #[test]
    fn gate_releases_a_named_note_before_the_end_of_the_sample() {
        let source = br"SynthDef(\tone, { |freq=220| Out.ar(0, SinOsc.ar(freq) * 0.1) }).add;";
        let (mut bank, _) = compile(source, 48_000).unwrap();
        let pcm = bank.render(0, 69.0, 4096, 1024).unwrap();
        assert!(pcm[..2048].iter().any(|sample| sample.abs() > 0.01));
        assert!(pcm[4096..].iter().all(|sample| *sample == 0.0));
    }

    #[test]
    fn unsupported_lanes_do_not_disappear_from_mixed_scores() {
        for extra in [
            r"Pbind(\dur, 1).play",
            r"Ndef(\a, { 0 }).play",
            "Buffer.alloc(s, 128)",
            "{ PlayBuf.ar(1, LocalBuf(256)) }.play",
            "{ PlayBuf.ar(1, 0) }.play",
            r"{ Ndef(\a).ar }.play",
        ] {
            let text = format!("{{ SinOsc.ar(220) }}.play; {extra};");
            assert!(compile(text.as_bytes(), 48_000).is_err(), "{extra}");
        }
    }

    #[test]
    fn invalid_requests_cannot_replay_the_previous_sound() {
        let text = b"{ SinOsc.ar(220) }.play;";
        TEXT.with_borrow_mut(|input| input[..text.len()].copy_from_slice(text));
        sc_compile(text.len(), 48_000);
        assert!(!sc_render(0, 69.0, 128, 128).is_null());
        assert!(sc_render(0, 69.0, usize::MAX, 128).is_null());
        assert!(sc_render(1, 69.0, 128, 128).is_null());
        sc_compile(sc::MAX_SOURCE_BYTES + 1, 48_000);
        assert!(sc_render(0, 69.0, 128, 128).is_null());
    }
}
