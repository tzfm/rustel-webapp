//! Names of other hosts which native rustel accepts, so that a shared score
//! still plays. A method gives its pattern back, a function plays nothing and a
//! motion sensor is silent. The log says so one time.
//!
//! Source: `install_standins` (`install/compat/strudel_surface.rs`). A unit test
//! of the surface compares the names with the lists of the engine.

use crate::binding::install::{GLOBAL, METHOD, STAND_IN};
use crate::binding::natives::{Call, Native, Phase};
use crate::binding::state::log_once;
use rustel_core::{Pattern, silence};
use rustel_fraction::Fraction;
use std::sync::LazyLock;

/// The methods.
const METHODS: &str = "\
    angle animate bypass draw func getPainters h onPaint r ratchet rawdsp supradough w x y";

/// The functions.
const FUNCTIONS: &str = "\
    BlockWidget ClockBridge ClockCollator Cyclist DEFAULT_MAX_POLYPHONY Drawer Framer \
    SliderWidget StartRules StrudelMirror Vim Warpmode WebMidi __chooseWith __pianoroll \
    _brandBy _fitslice _irand _match _morph _polymeterListSteps _retime _slices \
    activateTheme analysers analysersData angle applyFM applyGainCurve \
    applyParameterModulators backgroundImage base64ToUnicode basicSetup buttonMap bypass \
    calculateSteps cleanupDraw cleanupDrawContext cleanupOnEnd cleanupUi clearGamepadStates \
    code2hash codemirrorSettings colorMap compartments complex connectBusModulator \
    connectEnvelope connectLFO connectToDestination controls convertColorToNumber \
    convertHexToNumber createClock createFilter defaultSettings displayMiniLocations \
    distortionAlgorithms doughTrigger drawFrequencyScope drawPianoroll drawTimeScope drywet \
    dspWorklet effectSend enableMotion enableWebMidi ensureMinimalOutput errorLogger \
    evalScope evaluate expDecay extensions flash flashField func gainNode getADSRValues \
    getActiveMiniLocations getActiveWidgets getAllWidgetIds getAnalyserById getAnalyzerData \
    getAudioContext getAudioContextCurrentTime getAudioDevices getCachedBuffer \
    getClockBridge getCompressor getComputedPropertyValue getCurrentKeyboardState \
    getDistortion getDistortionAlgorithm getDrawContext getDrawOptions getEnvelope \
    getFontBufferSource getGamepadStates getIsStarted getLeafLocation getLeafLocations \
    getLeaves getLfo getLoadedBuffer getLocations getMiniLocations getOscillator \
    getParamADSR getParamLfo getPattern getPerformanceTimeSeconds getPitchEnvelope \
    getPunchcardPainter getSampleBuffer getSampleBufferSource getSampleInfo getSliderWidgets \
    getSound getSuperdoughAudioController getTheme getTrigger getTriggerFunc \
    getVibratoOscillator getWorklet getWriter getZZFX h hash2code highlightExtension \
    highlightMiniLocations initAudio initAudioOnFirstClick initDough initEditor initTheme \
    injectStyle isControlName isFlashEnabled isPatternHighlightingEnabled loadBuffer \
    loadWorklets logKey maxPolyphony midicontrolMap midisoundMap mini2ast miniAllStrings \
    minify minimalSetup multiChannelOrbits noises onTriggerSample onTriggerSynth onceEnded \
    oscTrigger parse parseBooleans parseControlsFromHap patternifyAST processSampleMap r \
    ratchet rawdsp rawdspTrigger registerControl registerMultiControl registerSampleSource \
    registerSamplesPrefix registerSound registerSoundfonts registerWaveTable registerWidget \
    registerWorklet registerZZFXSounds releaseAudioNode renderPatternAudio repl \
    resetGlobalEffects resetLoadedSounds resetSeenKeys reset_state reset_timelines \
    reverseBuffer scheduleAtTime sequenceP setAudioContext setCpsFunc setDefaultAudioContext \
    setFlash setIsStarted setLogger setMiniLocations setMultiChannelOrbits setPattern \
    setSliderWidgets setSliderWidgetsInRange setSoundfontUrl setSuperdoughAudioController \
    setTheme setTime setTriggerFunc setWidget setWidgets setWidgetsInRange settings \
    showMiniLocations simple sliderPlugin soundAlias soundMap soundfontList stackBy \
    startPresetNote steady superdough superdoughTrigger supradoughsamples tables themeColors \
    themes toggleBlockComment toggleBlockCommentByLine toggleComment toggleLineComment \
    unicodeToBase64 updateMiniLocations updateSliderWidgets updateWidgets w waveformN \
    webAudioTimeout webaudioOutput webaudioRepl widgetPlugin withSeed x y";

/// The motion sensors of a phone. A score reads each as a signal.
const SENSORS: &str = "\
    absOriA absOriB absOriG absOriX absOriY absOriZ absoluteOrientationAlpha \
    absoluteOrientationBeta absoluteOrientationGamma absoluteOrientationX \
    absoluteOrientationY absoluteOrientationZ accX accY accZ accelerationX accelerationY \
    accelerationZ gravX gravY gravZ gravityX gravityY gravityZ oriA oriB oriG oriX oriY oriZ \
    orientationA orientationAlpha orientationB orientationBeta orientationG orientationGamma \
    orientationX orientationY orientationZ rotA rotB rotG rotX rotY rotZ rotationAlpha \
    rotationBeta rotationGamma rotationX rotationY rotationZ";

fn warn(name: &str) {
    log_once(format!("[warn] {name} is not supported in rustel"));
}

fn stand_in(call: &Call) -> Result<Pattern, String> {
    warn(call.name);
    Ok(call.this.cloned().unwrap_or_else(silence))
}

/// The rows of the methods and the functions.
pub static TABLE: LazyLock<Vec<Native>> = LazyLock::new(|| {
    [(METHODS, METHOD), (FUNCTIONS, GLOBAL)]
        .into_iter()
        .flat_map(|(names, surface)| {
            names.split_whitespace().map(move |name| Native {
                name,
                surface: surface | STAND_IN,
                length: 0,
                phase: Phase::Late,
                run: stand_in,
            })
        })
        .collect()
});

/// The motion sensors. The log names a sensor when a score plays it.
pub fn sensors() -> impl Iterator<Item = (&'static str, Pattern)> {
    SENSORS.split_whitespace().map(|name| {
        let silent = silence().with_query_span(move |span| {
            warn(name);
            *span
        });
        (name, silent.with_steps(Some(Fraction::ONE)))
    })
}
