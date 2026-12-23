//! The functions a score puts on its events: `onSchedule`, `onTrigger` and
//! `onTriggerTime`.
//!
//! The scheduler gives an event up to two seconds before its sound. A function
//! belongs close to the sound, so each waits here until its time comes.
//!
//! Source: `dispatch_live_schedule_hooks` (`runtime/src/session.rs`) and
//! `invoke_schedule_hooks` (`jsruntime/src/runtime/api.rs`).

use crate::binding::host::{HOST, Item, call_body};
use crate::binding::state::log_once;
use rustel_core::{ScheduleHook, ScheduleHookKind, Value, with_callback_host};
use rustel_scheduler::{Event, HookHap};
use std::collections::VecDeque;

/// How long before the sound `onSchedule` and `onTrigger` run.
/// `onTriggerTime` runs with the sound.
const LEAD_SECS: f64 = 0.1;
/// The most functions which wait. A denser score loses the oldest.
const MAX_WAITING: usize = 1024;
/// The most functions of one turn. The others wait for the next.
const MAX_PER_TURN: usize = 64;

#[derive(Clone)]
struct Waiting {
    hook: ScheduleHook,
    hap: HookHap,
    generation: u64,
    target_time: f64,
    cps: f64,
}

impl Waiting {
    fn due(&self) -> f64 {
        match self.hook.kind {
            ScheduleHookKind::TriggerTime => self.target_time,
            _ => self.target_time - LEAD_SECS,
        }
    }

    fn call(&self, now: f64) -> Result<(), String> {
        let hap = Item::Hap(&self.hap);
        let [now, target, cps] = [now, self.target_time, self.cps].map(Value::F64);
        let args = match self.hook.kind {
            ScheduleHookKind::Schedule => vec![hap, Item::Value(&target), Item::Value(&cps)],
            ScheduleHookKind::Trigger => vec![
                hap,
                Item::Value(&now),
                Item::Value(&cps),
                Item::Value(&target),
            ],
            ScheduleHookKind::TriggerTime => vec![hap],
        };
        call_body(self.hook.callback as u32, &args).map(|_| ())
    }
}

#[derive(Default)]
pub struct Hooks {
    waiting: VecDeque<Waiting>,
}

impl Hooks {
    /// Keep the functions of an event until they are due. Answers whether one
    /// takes the place of the sound.
    pub fn add(&mut self, event: &Event, cps: f64) -> bool {
        let (Some(hooks), Some(hap)) = (&event.schedule_hooks, &event.hook_hap) else {
            return false;
        };
        for hook in hooks.iter() {
            if self.waiting.len() == MAX_WAITING {
                self.waiting.pop_front();
            }
            self.waiting.push_back(Waiting {
                hook: *hook,
                hap: hap.clone(),
                generation: event.generation,
                target_time: event.target_time,
                cps: event.cps.unwrap_or(cps),
            });
        }
        hooks.iter().any(|hook| hook.dominant)
    }

    /// Run what is due. A newer pattern takes over at `edge`, so from there on
    /// the events of an older one do not sound and run nothing.
    pub fn run(&mut self, now: f64, generation: u64, edge: f64) {
        if self.waiting.is_empty() {
            return;
        }
        let mut due = Vec::new();
        self.waiting.retain(|waiting| {
            if waiting.generation != generation && waiting.target_time >= edge {
                return false;
            }
            let runs = waiting.due() <= now && due.len() < MAX_PER_TURN;
            if runs {
                due.push(waiting.clone());
            }
            !runs
        });
        with_callback_host(&HOST, || {
            for waiting in due {
                if let Err(message) = waiting.call(now) {
                    log_once(format!("[query error] {message}"));
                }
            }
        });
    }

    /// Forget the functions of the generations before one.
    pub fn keep_from(&mut self, generation: u64) {
        self.waiting
            .retain(|waiting| waiting.generation >= generation);
    }

    /// Forget all functions of a score which stops.
    pub fn clear(&mut self) {
        self.waiting.clear();
    }
}
