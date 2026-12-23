//! The compatibility registrations of the engine runtime: `loopAt`, `fit`,
//! `slice`, `splice`, `scrub`, `plyWith`, `plyForEach`, `chunkInto`, `hsl`,
//! `zoomArc`. They follow the calling rules of the registry names and join the
//! same list. Source: `install/compat/patterns.rs`.

use crate::binding::reify::value_of;
use crate::binding::tape::Arg;
use rustel_core::compose::{Alignment, ComposeOp, compose};
use rustel_core::ops::PatOps;
use rustel_core::reference::ReferenceEntry;
use rustel_core::register::{
    CombinatorFn, DeclaredIn, FunctionArgument, JoinKind, Registration, time, timed,
};
use rustel_core::value::FunctionRef;
use rustel_core::{Pattern, TimeSpan, Value, native_combinator, pure, query_error_pattern};
use std::sync::Arc;

/// A body which takes every argument as a pattern, the receiver last.
/// Source: `install_pattern_arguments` (`install/compat/bindings.rs`).
pub type Body = Arc<dyn Fn(&[Pattern]) -> Pattern + Send + Sync>;

/// What a name of the combinator rows calls.
#[derive(Clone)]
pub enum Callable {
    Registered(Box<Registration>),
    Body { arity: usize, body: Body },
}

impl Callable {
    pub fn arity(&self) -> usize {
        match self {
            Callable::Registered(registration) => registration.arity,
            Callable::Body { arity, .. } => *arity,
        }
    }

    pub fn takes_function(&self) -> bool {
        matches!(self, Callable::Registered(registration) if registration.takes_function())
    }

    /// Apply to the leading arguments as patterns and the receiver.
    pub fn call(&self, args: &[Pattern], receiver: Pattern) -> Pattern {
        match self {
            Callable::Registered(registration) => registration.call(args, receiver),
            Callable::Body { arity, body } => {
                let mut all = args.to_vec();
                all.push(receiver);
                if all.len() < *arity {
                    return rustel_core::silence();
                }
                body(&all)
            }
        }
    }
}

/// A name which is a method and a free function.
pub struct Extra {
    pub names: Vec<String>,
    pub callable: Callable,
}

const BLANK: ReferenceEntry = ReferenceEntry {
    name: "",
    synonyms: &[],
    summary: "",
    description: "",
    params: &[],
    examples: &[],
    tags: &[],
    no_autocomplete: true,
    deprecated: false,
    origin: "rustel",
};

fn number(args: &[Value], index: usize) -> f64 {
    args.get(index)
        .and_then(|value| rustel_core::util::parse_numeral(value).ok())
        .unwrap_or(f64::NAN)
}

fn function(args: &[Value], index: usize) -> Option<&FunctionRef> {
    args.get(index).and_then(Value::as_function)
}

/// The first argument as a span of time.
fn span(args: &[Value]) -> Option<TimeSpan> {
    let members = args.first()?.as_object()?;
    let time = |name: &str| rustel_core::register::value_to_fraction(members.get(name)?);
    Some(TimeSpan::new(time("begin")?, time("end")?))
}

/// The place of a pattern on a page: numbers composed with its controls.
fn place(pat: &Pattern, op: ComposeOp, controls: &[(&str, f64)]) -> Pattern {
    let controls = controls
        .iter()
        .map(|(name, number)| ((*name).to_owned(), Arg::Num(*number)))
        .collect();
    compose(
        pat,
        &pure(value_of(&Arg::Object(controls))),
        op,
        Alignment::In,
    )
}

fn scale(pat: &Pattern, factor: f64) -> Pattern {
    let controls = ["x", "y", "w", "h"].map(|name| (name, factor));
    place(pat, ComposeOp::Mul, &controls)
}

fn shift(pat: &Pattern, x: f64, y: f64) -> Pattern {
    place(pat, ComposeOp::Add, &[("x", x), ("y", y)])
}

fn registration(
    names: &[&str],
    arity: usize,
    takes_function: bool,
    func: CombinatorFn,
) -> Registration {
    Registration {
        names: names.iter().map(|name| Arc::from(*name)).collect(),
        reference: BLANK,
        declared_in: DeclaredIn::PatternModule,
        function_argument: if takes_function {
            FunctionArgument::Transformer
        } else {
            FunctionArgument::None
        },
        arity,
        patternify: true,
        preserve_steps: false,
        join: JoinKind::Inner,
        func,
    }
}

pub fn registrations() -> Vec<Extra> {
    let registered = |names: &[&str], arity, takes_function, func| Extra {
        names: names.iter().map(|name| (*name).to_owned()).collect(),
        callable: Callable::Registered(Box::new(registration(names, arity, takes_function, func))),
    };
    let body = |name: &str, arity, body: Body| Extra {
        names: vec![name.to_owned()],
        callable: Callable::Body { arity, body },
    };
    // A name with a span of time, and its spelling in lower case.
    let spanned = |name: &'static str, run: fn(&Pattern, TimeSpan) -> Pattern| {
        registered(
            &[name, &name.to_lowercase()],
            2,
            false,
            CombinatorFn::Dynamic(Arc::new(move |args, pat| match span(args) {
                Some(span) => run(&pat, span),
                None => query_error_pattern(format!("{name} expects a TimeSpan")),
            })),
        )
    };
    // `hsl(h, s, l)` and `hsla(h, s, l, a)`: the color of a pattern, each part
    // from 0 to 1.
    let color = |name: &'static str, arity: usize| {
        registered(
            &[name],
            arity,
            false,
            CombinatorFn::Dynamic(Arc::new(move |args, pat| {
                let part = |index, scale| number(args, index) * scale + 0.0;
                let mut css = format!(
                    "{name}({}turn,{}%,{}%",
                    part(0, 1.0),
                    part(1, 100.0),
                    part(2, 100.0)
                );
                if arity == 5 {
                    css.push_str(&format!(",{}", part(3, 1.0)));
                }
                css.push(')');
                rustel_core::controls::default_control_registry()
                    .get("color")
                    .expect("the color control")
                    .apply(&pat, Some(pure(Value::Str(css.into()))))
            })),
        )
    };
    vec![
        registered(
            &["plyWith", "plywith"],
            3,
            true,
            native_combinator!(|args, pat| timed("plyWith", || Ok(
                rustel_core::combinators::ply_with(&pat, time(args.first())?, function(args, 1))
            ))),
        ),
        registered(
            &["plyForEach", "plyforeach"],
            3,
            true,
            native_combinator!(|args, pat| timed("plyForEach", || Ok(
                rustel_core::combinators::ply_for_each(
                    &pat,
                    time(args.first())?,
                    function(args, 1)
                )
            ))),
        ),
        body(
            "slice",
            3,
            Arc::new(|p| rustel_core::combinators::slice(&p[2], &p[0], &p[1])),
        ),
        body(
            "splice",
            3,
            Arc::new(|p| rustel_core::combinators::slice(&p[2], &p[0], &p[1]).splice()),
        ),
        registered(
            &["loopAt", "loopat"],
            2,
            false,
            native_combinator!(|args, pat| timed(
                "loopAt",
                || Ok(pat.loop_at(time(args.first())?))
            )),
        ),
        registered(
            &["fit"],
            1,
            false,
            native_combinator!(|_args, pat| pat.fit()),
        ),
        body(
            "scrub",
            2,
            Arc::new(|p| rustel_core::combinators::scrub(&p[1], &p[0])),
        ),
        body(
            "groupmod",
            2,
            Arc::new(|p| rustel_core::combinators::group_mod(&p[1], &p[0])),
        ),
        body(
            "gmod",
            2,
            Arc::new(|p| rustel_core::combinators::group_mod(&p[1], &p[0])),
        ),
        body(
            "isobite",
            2,
            Arc::new(|p| rustel_core::combinators::isobite(&p[1], &p[0])),
        ),
        body(
            "cyclestruct",
            2,
            Arc::new(|p| rustel_core::combinators::isobite(&p[1], &p[0])),
        ),
        body(
            "cycleStruct",
            2,
            Arc::new(|p| rustel_core::combinators::isobite(&p[1], &p[0])),
        ),
        registered(
            &["chunkInto", "chunkinto"],
            3,
            true,
            CombinatorFn::Dynamic(Arc::new(|args, pat| {
                rustel_core::chunk_into(pat, number(args, 0), function(args, 1))
            })),
        ),
        registered(
            &["chunkBackInto", "chunkbackinto"],
            3,
            true,
            CombinatorFn::Dynamic(Arc::new(|args, pat| {
                rustel_core::chunk_back_into(pat, number(args, 0), function(args, 1))
            })),
        ),
        color("hsl", 4),
        color("hsla", 5),
        spanned("compressSpan", Pattern::compress_span),
        spanned("focusSpan", Pattern::focus_span),
        spanned("zoomArc", Pattern::zoom_arc),
        registered(
            &["rescale"],
            2,
            false,
            CombinatorFn::Dynamic(Arc::new(|args, pat| scale(&pat, number(args, 0)))),
        ),
        registered(
            &["moveXY"],
            3,
            false,
            CombinatorFn::Dynamic(Arc::new(|args, pat| {
                shift(&pat, number(args, 0), number(args, 1))
            })),
        ),
        registered(
            &["zoomIn"],
            2,
            false,
            CombinatorFn::Dynamic(Arc::new(|args, pat| {
                let factor = number(args, 0);
                let offset = (1.0 - factor) / 2.0;
                shift(&scale(&pat, factor), offset, offset)
            })),
        ),
    ]
}
