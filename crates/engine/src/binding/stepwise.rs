//! The stepwise names: `stepcat` and its spellings, `tour`, `zip`,
//! `polymeter`, `stepalt`, `shrinklist` and `growlist`. A pattern with a step
//! count joins the others in proportion to its steps.
//!
//! Source: `install/foundation/lists.rs`, `install/foundation/stepwise.rs`,
//! `pattern/stepwise.rs`, `pattern/polymeter.rs` and `pattern/stepalt.rs`. The
//! engine charges the work of a call against a pool and refuses a call past
//! the pool. The binding charges only the names which multiply their input.

use crate::binding::install::{GLOBAL, METHOD, PLAIN_CURRY};
use crate::binding::natives::{Call, Native, Phase, ValueNative, js_number, stepcat, stepcat_args};
use crate::binding::reify::{reify_direct, value_of};
use crate::binding::tape::Arg;
use rustel_core::combinators::{self, nothing};
use rustel_core::ops::PatOps;
use rustel_core::register::{CombinatorFn, time, timed};
use rustel_core::{
    Pattern, QueryLimit, Value, charge_stepwise_entries, fastcat, mark_stepwise_refusal,
    native_combinator, query_limit_pattern, silence, stack,
};
use rustel_fraction::Fraction;

/// `tour(receiver, ...many)`: the receiver walks through the groups. Each
/// group comes once with the receiver before the group, among the members and
/// after the group. A list stays one group in the first part and spreads in
/// the last.
///
/// Source: `native_tour`.
fn tour_of(receiver: &Arg, many: &[Arg]) -> Result<Pattern, String> {
    let limit = u128::from(rustel_core::MAX_STEPWISE_ENTRIES);
    let count = many.len() as u128;
    let Some(mut entries) = count
        .checked_add(1)
        .and_then(|next| count.checked_mul(next))
    else {
        return Ok(refusal("tour"));
    };
    for value in std::iter::once(receiver).chain(many) {
        let width = match value {
            Arg::List(items) => items.len() as u128,
            _ => 1,
        };
        let Some(next) = entries.checked_add(width) else {
            return Ok(refusal("tour"));
        };
        entries = next;
        if entries > limit {
            return Ok(refusal("tour"));
        }
    }
    let mut expanded: Vec<Arg> = Vec::with_capacity(entries as usize);
    for split in (1..=many.len()).rev() {
        expanded.extend(many[..split].iter().cloned());
        expanded.push(receiver.clone());
        expanded.extend(many[split..].iter().cloned());
    }
    for value in std::iter::once(receiver).chain(many) {
        match value {
            Arg::List(items) => expanded.extend(items.iter().cloned()),
            other => expanded.push(other.clone()),
        }
    }
    let pattern = stepcat_args(&expanded)?;
    // A singleton `stepcat` keeps the absence of a step count.
    Ok(match receiver {
        Arg::Pattern(source) if many.is_empty() && source.steps().is_none() => {
            pattern.with_steps(None)
        }
        _ => pattern,
    })
}

fn tour_method(call: &Call) -> Result<Pattern, String> {
    tour_of(&Arg::Pattern(call.receiver()?.clone()), call.args)
}

fn tour_global(call: &Call) -> Result<Pattern, String> {
    match call.args.split_first() {
        Some((receiver @ Arg::Pattern(_), many)) => tour_of(receiver, many),
        _ => Err("pat.tour is not a function".into()),
    }
}

/// The patterns of the arguments which have a step count. A value with no
/// step count is dropped, as the `hasSteps` filter of the engine does.
fn with_steps(args: &[Arg]) -> Vec<Pattern> {
    args.iter()
        .filter_map(|arg| match arg {
            Arg::Pattern(pattern) if pattern.steps().is_some() => Some(pattern.clone()),
            _ => None,
        })
        .collect()
}

/// `zip(a, b, c)`: the nth step of each, one after the other.
///
/// Source: `native_zip`.
fn zip(call: &Call) -> Result<Pattern, String> {
    let patterns = with_steps(call.args);
    if patterns
        .iter()
        .any(|pattern| pattern.steps().is_some_and(|steps| steps.numer() == 0))
    {
        return Err("Division by Zero".into());
    }
    Ok(rustel_core::zip(patterns))
}

/// The step refusal of this file, as a pattern which fails when queried.
fn refusal(operation: &'static str) -> Pattern {
    query_limit_pattern(mark_stepwise_refusal(QueryLimit::NativeFraction {
        operation,
    }))
}

/// A pattern sped up by a factor, with the checks of `polymeter`.
///
/// Source: `checked_polymeter_raw_fast`.
fn paced(pattern: Pattern, factor: Fraction) -> Pattern {
    let steps = pattern.steps();
    let refuse = || {
        mark_stepwise_refusal(QueryLimit::NativeFraction {
            operation: "polymeter",
        });
    };
    pattern
        .with_query_time(move |time| {
            time.checked_mul(factor).unwrap_or_else(|| {
                refuse();
                Fraction::ZERO
            })
        })
        .with_hap_time(move |time| {
            if factor == Fraction::ZERO {
                rustel_core::signal_query_error(|| "Division by Zero".into());
                return Fraction::ZERO;
            }
            time.checked_div(factor).unwrap_or_else(|| {
                refuse();
                Fraction::ZERO
            })
        })
        .with_steps(steps)
}

/// The lcm of step counts, starting with the last, as the engine does. `Err`
/// is a refusal, `None` no count at all.
fn common_steps(steps: &[Fraction]) -> Result<Option<Fraction>, Pattern> {
    let Some((last, rest)) = steps.split_last() else {
        return Ok(None);
    };
    rest.iter()
        .try_fold(*last, |all, steps| all.checked_lcm(*steps))
        .map(Some)
        .ok_or_else(|| refusal("polymeter"))
}

/// One lane of the list form: a list is a sequence of its members, one step
/// for each. The numbers are the steps, and the members of the lists inside.
fn lane(arg: &Arg) -> Result<(Pattern, usize, u64), String> {
    let Arg::List(items) = arg else {
        return Ok((reify_direct(arg)?, 1, 1));
    };
    if let [only] = items.as_slice() {
        return lane(only);
    }
    if items.is_empty() {
        return Ok((silence(), 0, 0));
    }
    let mut members = 0_u64;
    let mut patterns = Vec::with_capacity(items.len());
    for item in items {
        let (pattern, _, inside) = lane(item)?;
        members = members.saturating_add(inside);
        patterns.push(pattern.with_steps(None));
    }
    let count = items.len();
    Ok((
        fastcat(patterns).with_steps(Some(Fraction::int(count as i128))),
        count,
        members.max(count as u64),
    ))
}

/// `polymeter(["a b", "c"], ["d", "e", "f"])`: each list is a lane, and every
/// lane plays at the step rate of the first.
///
/// Source: `native_polymeter_legacy`.
fn polymeter_of_lists(args: &[Arg]) -> Result<Pattern, String> {
    let lanes = args.iter().map(lane).collect::<Result<Vec<_>, _>>()?;
    let target = lanes.first().map_or(0, |(_, count, _)| *count);
    let work = lanes.iter().filter(|(_, count, _)| *count > 0).fold(
        lanes.len() as u64,
        |work, (_, count, members)| {
            work.saturating_add(
                members
                    .saturating_mul(target as u64)
                    .div_ceil(*count as u64),
            )
        },
    );
    if let Err(limit) = charge_stepwise_entries("polymeter", work) {
        return Ok(query_limit_pattern(limit));
    }
    let lanes: Vec<_> = lanes
        .into_iter()
        .filter(|(_, count, _)| *count > 0)
        .collect();
    let known: Vec<Fraction> = lanes
        .iter()
        .filter_map(|(pattern, ..)| pattern.steps())
        .collect();
    let steps = match common_steps(&known) {
        Ok(steps) => steps,
        Err(refusal) => return Ok(refusal),
    };
    let target = Fraction::int(target as i128);
    let lanes = lanes.into_iter().map(|(pattern, count, _)| {
        let count = Fraction::int(count as i128);
        if count == target {
            pattern.with_steps(None)
        } else {
            paced(pattern, target.div(count)).with_steps(None)
        }
    });
    Ok(stack(lanes.collect()).with_steps(steps))
}

/// `polymeter(a, b)`: the patterns play at the same step rate. Their cycles
/// span the lcm of their step counts.
///
/// Source: `native_polymeter_modern`.
fn polymeter(call: &Call) -> Result<Pattern, String> {
    if matches!(call.args.first(), Some(Arg::List(_))) {
        return polymeter_of_lists(call.args);
    }
    let patterns = with_steps(call.args);
    let counts: Vec<Fraction> = patterns.iter().filter_map(Pattern::steps).collect();
    let steps = match common_steps(&counts) {
        Ok(Some(steps)) => steps,
        Ok(None) => return Ok(silence()),
        Err(refusal) => return Ok(refusal),
    };
    if steps == Fraction::ZERO {
        return Ok(rustel_core::combinators::nothing::<Pattern>());
    }
    let mut lanes = Vec::with_capacity(patterns.len());
    for pattern in patterns {
        let source = pattern.steps().expect("a pattern with steps");
        let Some(ratio) = steps.checked_div(source) else {
            return Ok(refusal("polymeter"));
        };
        lanes.push(paced(pattern, ratio).with_steps(None));
    }
    Ok(stack(lanes).with_steps(Some(steps)))
}

/// `stepalt(["a b", "c"], "d")`: each argument is a group. Cycle after cycle
/// takes the next member of each group, and the chosen patterns follow one
/// another in proportion to their steps. A group of nothing, or no pattern
/// with a positive step count, gives `nothing`.
///
/// Source: `native_stepalt`.
fn stepalt(call: &Call) -> Result<Pattern, String> {
    let mut groups: Vec<Vec<Pattern>> = Vec::with_capacity(call.args.len());
    for arg in call.args {
        groups.push(match arg {
            Arg::List(items) => items
                .iter()
                .map(reify_direct)
                .collect::<Result<Vec<_>, _>>()?,
            other => vec![reify_direct(other)?],
        });
    }
    // The lcm of the group lengths starts with the last, as the engine does.
    let mut cycles = groups
        .last()
        .map_or(Fraction::ZERO, |group| Fraction::int(group.len() as i128));
    for group in groups.iter().rev().skip(1) {
        match cycles.checked_lcm(Fraction::int(group.len() as i128)) {
            Some(next) => cycles = next,
            None => return Ok(refusal("stepalt")),
        }
    }
    let cycle_count = cycles.numer().unsigned_abs();
    let Some(entries) = cycle_count.checked_mul(groups.len() as u128) else {
        return Ok(refusal("stepalt"));
    };
    if entries > u128::from(rustel_core::MAX_STEPWISE_ENTRIES) {
        return Ok(refusal("stepalt"));
    }
    let cycles = cycle_count as usize;
    let mut total = Fraction::ZERO;
    let mut items: Vec<Pattern> = Vec::new();
    for cycle in 0..cycles {
        for group in &groups {
            let pattern = &group[cycle % group.len()];
            if let Some(steps) = pattern.steps()
                && steps > Fraction::ZERO
            {
                let Some(next) = total.checked_add(steps) else {
                    return Ok(refusal("stepalt"));
                };
                total = next;
                items.push(pattern.clone());
            }
        }
    }
    if items.is_empty() {
        return Ok(rustel_core::combinators::nothing::<Pattern>());
    }
    if items.len() == 1 {
        return Ok(items.remove(0).with_steps(Some(total)));
    }
    let mut begin = Fraction::ZERO;
    let mut compressed = Vec::with_capacity(items.len());
    for item in items {
        let steps = item.steps().expect("a retained item has steps");
        let planned = (|| {
            let end = begin.checked_add(steps)?;
            let from = begin.checked_div(total)?;
            let width = end.checked_div(total)?.checked_sub(from)?;
            Some((end, from, Fraction::ONE.checked_div(width)?))
        })();
        let Some((end, from, factor)) = planned else {
            return Ok(refusal("stepalt"));
        };
        compressed.push(item.with_steps(None).fast_gap(factor).late(from));
        begin = end;
    }
    Ok(stack(compressed).with_steps(Some(total)))
}

/// `pat.shrinklist(1)`: a list of the pattern with one step less each time.
/// `[amount, times]` stops after `times` entries, and a negative amount takes
/// the steps from the end. `growlist` is the list in reverse. The free form
/// has the pattern last.
///
/// Source: `shrinklist` (`install/foundation/stepwise.rs`).
fn shrinklist(args: &[Arg], reverse: bool) -> Result<Value, String> {
    let (pattern, amount) = match args {
        [amount, Arg::Pattern(pattern)] | [Arg::Pattern(pattern), amount, ..] => (pattern, amount),
        _ => return Err("shrinklist needs an amount and a pattern".into()),
    };
    let list = |patterns: Vec<Pattern>| {
        Value::list(
            patterns
                .into_iter()
                .map(|pattern| value_of(&Arg::Pattern(pattern)))
                .collect(),
        )
    };
    let Some(steps) = pattern.steps() else {
        return Ok(list(vec![pattern.clone()]));
    };
    let (amount, times) = match amount {
        Arg::List(pair) => (
            pair.first().unwrap_or(&Arg::Undefined),
            pair.get(1).map_or(f64::NAN, js_number),
        ),
        amount => (amount, steps.to_f64()),
    };
    let mut parts = shrinking(pattern, steps, amount.fraction()?, times)?;
    if reverse {
        parts.reverse();
    }
    Ok(list(parts))
}

/// The parts of `shrinklist` for an amount and a number of parts.
fn shrinking<P: PatOps>(
    pattern: &P,
    steps: Fraction,
    amount: Fraction,
    times: f64,
) -> Result<Vec<P>, String> {
    let segment = amount.checked_div(steps).ok_or("Division by Zero")?;
    if times == 0.0 {
        return Ok(vec![pattern.clone()]);
    }
    let mut parts = Vec::new();
    while (parts.len() as f64) < times {
        let offset = segment
            .checked_mul(Fraction::int(parts.len() as i128))
            .ok_or("shrinklist exceeds the native fraction range")?;
        let (begin, end) = if segment > Fraction::ZERO {
            (offset, Fraction::ONE)
        } else {
            (Fraction::ZERO, Fraction::ONE.add(offset))
        };
        if begin > Fraction::ONE || end < Fraction::ZERO {
            break;
        }
        if let Err(limit) = charge_stepwise_entries("shrinklist", 1) {
            return Ok(vec![P::pat_query_limit(limit)]);
        }
        // An empty part has no steps.
        parts.push(if begin == end {
            nothing()
        } else {
            pattern.zoom(begin, end)
        });
    }
    Ok(parts)
}

/// `shrink("1:4")` takes one step off each time and stops after four parts.
/// The body in the registry reads the amount only.
///
/// Source: `canonical_body` (`install/foundation/stepwise.rs`).
pub fn shrink() -> CombinatorFn {
    native_combinator!(|args, pat| timed("shrink", || shrunk(&pat, args.first())))
}

fn shrunk<P: PatOps>(pattern: &P, amount: Option<&Value>) -> Result<P, String> {
    let Some(steps) = pattern.pat_steps() else {
        return Ok(nothing());
    };
    let Some(Value::List(pair)) = amount else {
        return Ok(combinators::shrink(pattern, time(amount)?));
    };
    let times = pair
        .get(1)
        .and_then(|times| rustel_core::util::parse_numeral(times).ok())
        .unwrap_or(f64::NAN);
    let parts: Vec<(Option<Fraction>, P)> = shrinking(pattern, steps, time(pair.first())?, times)?
        .into_iter()
        .map(|part| (part.pat_steps(), part))
        .collect();
    let steps = parts
        .iter()
        .filter_map(|(steps, _)| *steps)
        .fold(Fraction::ZERO, Fraction::add);
    Ok(combinators::stepcat(&parts).set_steps(Some(steps)))
}

macro_rules! native {
    ($name:literal, $surface:expr, $length:literal, $phase:ident, $run:expr) => {
        Native {
            name: $name,
            surface: $surface,
            length: $length,
            phase: Phase::$phase,
            run: $run,
        }
    };
}

pub const TABLE: &[Native] = &[
    native!("stepcat", GLOBAL, 0, Early, stepcat),
    native!("timecat", GLOBAL, 0, Early, stepcat),
    native!("tour", GLOBAL, 1, Early, tour_global),
    native!("zip", GLOBAL, 0, Early, zip),
    native!("stepalt", GLOBAL, 0, Early, stepalt),
    native!("polymeter", GLOBAL, 0, Early, polymeter),
    native!("pm", GLOBAL, 0, Early, polymeter),
    native!("tour", METHOD, 0, Early, tour_method),
    native!("timeCat", GLOBAL, 0, Late, stepcat),
    native!("s_cat", GLOBAL, 0, Late, stepcat),
    native!("s_polymeter", GLOBAL, 0, Late, polymeter),
    native!("s_alt", GLOBAL, 0, Late, stepalt),
    native!("s_tour", GLOBAL, 1, Late, tour_global),
    native!("s_tour", METHOD, 0, Late, tour_method),
    native!("s_zip", GLOBAL, 0, Late, zip),
];

macro_rules! lists {
    ($($name:literal $reverse:literal)*) => {
        &[$(ValueNative {
            name: $name,
            surface: GLOBAL | METHOD | PLAIN_CURRY,
            length: 2,
            run: |args| shrinklist(args, $reverse),
        }),*]
    };
}

pub const VALUES: &[ValueNative] = lists!["shrinklist" false "growlist" true "s_taperlist" false];

#[cfg(test)]
mod tests {
    use super::*;
    use rustel_core::{DEFAULT_HAP_BUDGET, State, TimeSpan, Value, pure};

    fn assert_refused(pattern: Pattern) {
        let state = State::new(TimeSpan::new(Fraction::ZERO, Fraction::ONE));
        assert!(
            pattern
                .query_arc_outcome_with_budget(&state, DEFAULT_HAP_BUDGET)
                .is_err()
        );
    }

    #[test]
    fn stepalt_and_tour_refuse_expansions_past_limit() {
        let unit = Arg::Pattern(pure(Value::F64(1.0)).with_steps(Some(Fraction::ONE)));
        let primes = [2, 3, 5, 7, 11, 13, 17, 19];
        let args: Vec<Arg> = primes
            .iter()
            .map(|&len| Arg::List(vec![unit.clone(); len]))
            .collect();
        let pat = stepalt(&Call {
            name: "stepalt",
            this: None,
            args: &args,
        })
        .expect("stepalt returns refusal pattern");
        assert_refused(pat);

        let many = vec![unit.clone(); 150];
        let pat = tour_of(&unit, &many).expect("tour returns refusal pattern");
        assert_refused(pat);
    }
}
