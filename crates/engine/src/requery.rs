//! When the score is asked again for what moves by hand.
//!
//! The notes of a score go to the renderer up to two seconds ahead. So a
//! slider, a pad or a key is heard at once only when the score is asked again
//! from now on. One such query covers each move since the query before it.

/// The least time between two queries while a slider, a control or a pad
/// moves.
pub const CONTROL_SECS: f64 = 0.1;
/// The same while keys are played. The notes of a chord share one query.
pub const KEY_SECS: f64 = 0.01;

#[derive(Default)]
pub struct Requery {
    /// The frame of the last query.
    last: Option<u64>,
    /// How old the last query must be for the moves that wait, in seconds.
    waits: Option<f64>,
}

impl Requery {
    /// Notes a move. It waits until the last query is `gap_secs` old.
    pub fn moved(&mut self, gap_secs: f64) {
        self.waits = Some(self.waits.map_or(gap_secs, |waits| waits.min(gap_secs)));
    }

    /// Whether to ask the score now. The query covers each move that waits.
    pub fn take_due(&mut self, frame: u64, sample_rate: u32) -> bool {
        let Some(waits) = self.waits else {
            return false;
        };
        let gap = (waits * f64::from(sample_rate)).round() as u64;
        let due = self
            .last
            .is_none_or(|last| frame < last || frame - last >= gap);
        if due {
            self.last = Some(frame);
            self.waits = None;
        }
        due
    }

    /// The score was asked again for another reason: no move waits.
    pub fn covered(&mut self) {
        self.waits = None;
    }
}
