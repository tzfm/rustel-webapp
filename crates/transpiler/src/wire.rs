//! The result of one transpile as JSON text. The module exports and the native
//! comparison program build the text with this code, so equal text means equal
//! results.
//!
//! The line map keeps its tokens private. The module keeps the map between
//! calls and answers one printed position at a time. The native program lists
//! the answers with `line_map_runs`.

use std::fmt::Write;
use std::sync::OnceLock;

use rustel_transpiler::{
    LineMap, MondoExpr, ParseDiagnostic, RegistrationHints, TidalExpr, TidalProgram, TidalStmt,
    TranspileOptions, TranspileOutput, VISUAL_WIDGET_METHODS, WidgetRecord,
};

/// The options of the engine session for a score. The session sets the visual
/// widget methods, in file `crates/runtime/src/session/evaluation.rs` of the
/// engine repository. The script runtime forces `add_return` and
/// `allow_module_syntax` off, in `transpile_score` of file
/// `crates/jsruntime/src/runtime/evaluation.rs`. Every other option keeps its
/// default.
pub fn score_options() -> TranspileOptions {
    TranspileOptions {
        widget_methods: VISUAL_WIDGET_METHODS
            .iter()
            .map(|method| (*method).to_owned())
            .collect(),
        registered_languages: rustel_transpiler::builtin_languages(),
        add_return: false,
        allow_module_syntax: false,
        ..TranspileOptions::default()
    }
}

fn cached_score_options() -> &'static TranspileOptions {
    static OPTIONS: OnceLock<TranspileOptions> = OnceLock::new();
    OPTIONS.get_or_init(score_options)
}

/// Transpiles one score, or the text of a prebake. A place in a prebake is no
/// place in the score, so its strings carry none. A score can import a script
/// only in native rustel, so the reason of that refusal is the one of the web
/// app.
fn transpile(source: &str, prebake: bool) -> TranspileOutput {
    let score = cached_score_options();
    let mut output = if prebake {
        let options = TranspileOptions {
            emit_mini_locations: false,
            ..score.clone()
        };
        rustel_transpiler::transpile(source, &options)
    } else {
        rustel_transpiler::transpile(source, score)
    };
    for diagnostic in &mut output.diagnostics {
        if diagnostic.message.starts_with("dynamic import") {
            diagnostic.message =
                "import() runs only in native rustel: the web app loads no script.".to_owned();
        }
    }
    output
}

/// One transpile.
pub struct Run {
    /// The engine result. `output.output` is the text every position refers
    /// to: the mini-notation locations, the widget records, the diagnostics
    /// and the line map.
    pub output: TranspileOutput,
    /// True when `output.output` holds an `await`.
    pub awaits: bool,
    /// The text a host evaluates: `output.output` with the final return of the
    /// engine, so the function which wraps the text gives the pattern back.
    /// The return shifts the last expression by 7 characters on its line, and
    /// a last statement which is no expression adds a line. Empty when the
    /// score has diagnostics, since a refused score has nothing to run.
    pub body: String,
    /// Each name the score reads and does not declare, with the byte offset of
    /// its first read. The host refuses the names which it does not define.
    pub reads: Vec<(String, usize)>,
}

/// The reads of a score, without those inside a KabelSalat graph: the graph
/// compiler has names of its own.
fn reads(source: &str, output: &TranspileOutput) -> Vec<(String, usize)> {
    let mut reads: Vec<(String, usize)> = Vec::new();
    for (name, span) in rustel_transpiler::unresolved_reads(source) {
        let in_graph = output
            .kabelsalat_calls
            .iter()
            .any(|call| call.stringified.contains(&span.start));
        if !in_graph && reads.iter().all(|(known, _)| *known != name) {
            reads.push((name, span.start));
        }
    }
    reads
}

/// Transpiles one score as the script runtime does, then asks the question the
/// runtime asks of the output text (does the code hold an `await`) and adds the
/// final return the evaluator of the engine adds. The text of a score which the
/// engine refuses gets no body.
pub fn run(source: &str, prebake: bool) -> Run {
    let output = transpile(source, prebake);
    let awaits = rustel_transpiler::awaits_in_code(&output.output);
    let (body, reads) = if output.diagnostics.is_empty() {
        (
            rustel_transpiler::add_final_return_or_undefined(&output.output),
            reads(source, &output),
        )
    } else {
        (String::new(), Vec::new())
    };
    Run {
        output,
        awaits,
        body,
        reads,
    }
}

/// Every field a host reads, except the line map, as one JSON object.
pub fn encode(run: &Run) -> String {
    let mut out = String::new();
    encode_into(run, &mut out);
    out
}

/// Encodes `run` into a reusable buffer `out`, avoiding per-call allocations.
pub fn encode_into(run: &Run, out: &mut String) {
    let result = &run.output;
    out.clear();
    let needed = result.output.len() * 3 + 256;
    if out.capacity() < needed {
        out.reserve(needed - out.capacity());
    }
    out.push_str("{\"output\":");
    string(out, &result.output);
    out.push_str(",\"body\":");
    string(out, &run.body);
    out.push_str(",\"awaits\":");
    out.push_str(if run.awaits { "true" } else { "false" });
    out.push_str(",\"mini_locations\":[");
    for (index, &(from, to)) in result.mini_locations.iter().enumerate() {
        comma(out, index);
        out.push('[');
        push_u64(out, from as u64);
        out.push(',');
        push_u64(out, to as u64);
        out.push(']');
    }
    out.push_str("],\"diagnostics\":[");
    for (index, diagnostic) in result.diagnostics.iter().enumerate() {
        comma(out, index);
        diagnostic_json(out, diagnostic);
    }
    out.push_str("],\"widgets\":[");
    for (index, widget) in result.widgets.iter().enumerate() {
        comma(out, index);
        widget_json(out, widget);
    }
    out.push_str("],\"reads\":[");
    for (index, (name, from)) in run.reads.iter().enumerate() {
        comma(out, index);
        out.push('[');
        string(out, name);
        out.push(',');
        push_u64(out, *from as u64);
        out.push(']');
    }
    out.push_str("],\"registrations\":");
    registrations_json(out, &result.registrations);
    out.push('}');
}

/// The answers of a line map over every printed position of `output`, as runs.
///
/// Lines split at `\n`. A position is a column from 0 to the UTF-16 length of
/// its line. A run starts where the answer changes. Each run is
/// `[line, column, source_line, source_column]`, with -1 twice for no answer.
pub fn line_map_runs(map: &LineMap, output: &str) -> Vec<[i64; 4]> {
    let mut runs = Vec::new();
    for (line, text) in output.split('\n').enumerate() {
        let mut previous = None;
        for column in 0..=text.encode_utf16().count() {
            let answer = map.original_position(line as u32, column as u32);
            if previous != Some(answer) {
                let (source_line, source_column) = answer.map_or((-1, -1), |(line, column)| {
                    (i64::from(line), i64::from(column))
                });
                runs.push([line as i64, column as i64, source_line, source_column]);
                previous = Some(answer);
            }
        }
    }
    runs
}

fn comma(out: &mut String, index: usize) {
    if index > 0 {
        out.push(',');
    }
}

fn push_bool(out: &mut String, value: bool) {
    out.push_str(if value { "true" } else { "false" });
}

fn diagnostic_json(out: &mut String, diagnostic: &ParseDiagnostic) {
    out.push_str("{\"message\":");
    string(out, &diagnostic.message);
    out.push_str(",\"offset\":");
    opt_u64(out, diagnostic.offset.map(|n| n as u64));
    out.push('}');
}

fn registrations_json(out: &mut String, hints: &RegistrationHints) {
    out.push_str("{\"names\":[");
    for (index, name) in hints.names.iter().enumerate() {
        comma(out, index);
        string(out, name);
    }
    out.push_str("],\"has_dynamic_names\":");
    push_bool(out, hints.has_dynamic_names);
    out.push_str(",\"final_expression_is_registration\":");
    push_bool(out, hints.final_expression_is_registration);
    out.push('}');
}

fn widget_json(out: &mut String, widget: &WidgetRecord) {
    out.push_str("{\"from\":");
    push_u64(out, widget.from as u64);
    out.push_str(",\"to\":");
    push_u64(out, widget.to as u64);
    out.push_str(",\"call_from\":");
    push_u64(out, widget.call_from as u64);
    out.push_str(",\"call_to\":");
    push_u64(out, widget.call_to as u64);
    out.push_str(",\"index\":");
    push_u64(out, widget.index as u64);
    out.push_str(",\"widget_type\":");
    string(out, &widget.widget_type);
    out.push_str(",\"id\":");
    string(out, &widget.id);
    out.push_str(",\"visual_slot\":");
    opt_u64(out, widget.visual_slot.map(u64::from));
    out.push_str(",\"value\":");
    optional_string(out, widget.value.as_deref());
    out.push_str(",\"min\":");
    float(out, widget.min);
    out.push_str(",\"max\":");
    float(out, widget.max);
    out.push_str(",\"step\":");
    float(out, widget.step);
    out.push_str(",\"options\":");
    optional_string(out, widget.options.as_deref());
    out.push_str(",\"label\":");
    optional_string(out, widget.label.as_deref());
    out.push_str(",\"deferred_rendering\":");
    push_bool(out, widget.deferred_rendering);
    out.push_str(",\"frequency\":");
    push_bool(out, widget.frequency);
    out.push('}');
}

fn opt_u64(out: &mut String, value: Option<u64>) {
    match value {
        Some(value) => push_u64(out, value),
        None => out.push_str("null"),
    }
}

/// A number, or `null`. JSON has no spelling for a value which is not finite.
fn float(out: &mut String, value: Option<f64>) {
    match value.filter(|v| v.is_finite()) {
        Some(v) => {
            let _ = write!(out, "{v}");
        }
        None => out.push_str("null"),
    }
}

fn optional_string(out: &mut String, value: Option<&str>) {
    match value {
        Some(value) => string(out, value),
        None => out.push_str("null"),
    }
}

fn push_u64(out: &mut String, mut value: u64) {
    let mut buf = [0_u8; 20];
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (value % 10) as u8;
        value /= 10;
        if value == 0 {
            break;
        }
    }
    // SAFETY: `buf[i..]` contains ASCII digits only.
    out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..]) });
}

/// Appends a JSON string using chunked byte-slice copying. A control character
/// other than `\n`, `\r` and `\t` becomes a `\u` escape.
pub fn string(out: &mut String, text: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push('"');
    let bytes = text.as_bytes();
    let mut start = 0_usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc = match b {
            b'"' => Some("\\\""),
            b'\\' => Some("\\\\"),
            b'\n' => Some("\\n"),
            b'\r' => Some("\\r"),
            b'\t' => Some("\\t"),
            0..=0x1f => None,
            _ => continue,
        };
        if start < i {
            out.push_str(&text[start..i]);
        }
        if let Some(s) = esc {
            out.push_str(s);
        } else {
            out.push_str("\\u00");
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0xf) as usize] as char);
        }
        start = i + 1;
    }
    if start < text.len() {
        out.push_str(&text[start..]);
    }
    out.push('"');
}

fn push_strings(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, item) in items.iter().enumerate() {
        comma(out, i);
        string(out, item);
    }
    out.push(']');
}

fn push_loc(out: &mut String, loc: Option<(usize, usize)>) {
    match loc {
        Some((start, end)) => {
            out.push(',');
            push_u64(out, start as u64);
            out.push(',');
            push_u64(out, end as u64);
        }
        None => out.push_str(",null,null"),
    }
}

fn push_tidal_expr(out: &mut String, expr: &TidalExpr) {
    out.push('[');
    match expr {
        TidalExpr::Number(n) => {
            out.push_str("\"n\",");
            float(out, Some(*n));
        }
        TidalExpr::Neg(inner) => {
            out.push_str("\"-\",");
            push_tidal_expr(out, inner);
        }
        TidalExpr::MiniString { value, byte_start } => {
            out.push_str("\"m\",");
            string(out, value);
            out.push(',');
            push_u64(out, *byte_start as u64);
        }
        TidalExpr::Var(name) => {
            out.push_str("\"v\",");
            string(out, name);
        }
        TidalExpr::Apply(func, arg) => {
            out.push_str("\"a\",");
            push_tidal_expr(out, func);
            out.push(',');
            push_tidal_expr(out, arg);
        }
        TidalExpr::Infix { op, left, right } => {
            out.push_str("\"i\",");
            string(out, op);
            out.push(',');
            push_tidal_expr(out, left);
            out.push(',');
            push_tidal_expr(out, right);
        }
        TidalExpr::OpFn(op) => {
            out.push_str("\"o\",");
            string(out, op);
        }
        TidalExpr::LeftSection { left, op } => {
            out.push_str("\"ls\",");
            push_tidal_expr(out, left);
            out.push(',');
            string(out, op);
        }
        TidalExpr::RightSection { op, right } => {
            out.push_str("\"rs\",");
            string(out, op);
            out.push(',');
            push_tidal_expr(out, right);
        }
        TidalExpr::Lambda { params, body } => {
            out.push_str("\"fn\",");
            push_strings(out, params);
            out.push(',');
            push_tidal_expr(out, body);
        }
        TidalExpr::List(items) | TidalExpr::Tuple(items) => {
            out.push_str(if matches!(expr, TidalExpr::Tuple(_)) {
                "\"t\",["
            } else {
                "\"l\",["
            });
            for (i, item) in items.iter().enumerate() {
                comma(out, i);
                push_tidal_expr(out, item);
            }
            out.push(']');
        }
        TidalExpr::Range(a, b) => {
            out.push_str("\"r\",");
            push_tidal_expr(out, a);
            out.push(',');
            push_tidal_expr(out, b);
        }
        TidalExpr::Let { bindings, body } => {
            out.push_str("\"let\",[");
            for (i, (name, params, rhs)) in bindings.iter().enumerate() {
                comma(out, i);
                out.push('[');
                string(out, name);
                out.push(',');
                push_strings(out, params);
                out.push(',');
                push_tidal_expr(out, rhs);
                out.push(']');
            }
            out.push_str("],");
            push_tidal_expr(out, body);
        }
        TidalExpr::If {
            cond,
            then_branch,
            else_branch,
        } => {
            out.push_str("\"if\",");
            push_tidal_expr(out, cond);
            out.push(',');
            push_tidal_expr(out, then_branch);
            out.push(',');
            push_tidal_expr(out, else_branch);
        }
        TidalExpr::Do(stmts) => {
            out.push_str("\"do\",[");
            for (i, stmt) in stmts.iter().enumerate() {
                comma(out, i);
                out.push('[');
                match stmt {
                    TidalStmt::Bind { name, params, body } => {
                        out.push_str("\"b\",");
                        string(out, name);
                        out.push(',');
                        push_strings(out, params);
                        out.push(',');
                        push_tidal_expr(out, body);
                    }
                    TidalStmt::Expr(expr) => {
                        out.push_str("\"e\",");
                        push_tidal_expr(out, expr);
                    }
                }
                out.push(']');
            }
            out.push(']');
        }
        TidalExpr::Unit => out.push_str("\"u\""),
    }
    out.push(']');
}

/// Encodes a parsed Tidal program or parse error into `out`.
pub fn encode_tidal_into<E: std::fmt::Display>(
    parsed: Result<&TidalProgram, &E>,
    out: &mut String,
) {
    out.clear();
    match parsed {
        Ok(program) => {
            out.push_str("{\"ok\":[");
            for (i, stmt) in program.stmts.iter().enumerate() {
                comma(out, i);
                out.push('[');
                match stmt {
                    TidalStmt::Bind { name, params, body } => {
                        out.push_str("\"b\",");
                        string(out, name);
                        out.push(',');
                        push_strings(out, params);
                        out.push(',');
                        push_tidal_expr(out, body);
                    }
                    TidalStmt::Expr(expr) => {
                        out.push_str("\"e\",");
                        push_tidal_expr(out, expr);
                    }
                }
                out.push(']');
            }
            out.push_str("]}");
        }
        Err(msg) => {
            out.push_str("{\"err\":");
            string(out, &msg.to_string());
            out.push('}');
        }
    }
}

fn push_mondo_expr(out: &mut String, expr: &MondoExpr) {
    out.push('[');
    match expr {
        MondoExpr::Silence => out.push_str("\"z\""),
        MondoExpr::Number { value, loc } => {
            out.push_str("\"n\",");
            float(out, Some(*value));
            push_loc(out, *loc);
        }
        MondoExpr::String { value, loc } => {
            out.push_str("\"s\",");
            string(out, value);
            push_loc(out, *loc);
        }
        MondoExpr::Symbol { name, loc } => {
            out.push_str("\"y\",");
            string(out, name);
            push_loc(out, *loc);
        }
        MondoExpr::Call { callee, args } => {
            out.push_str("\"c\",");
            push_mondo_expr(out, callee);
            out.push_str(",[");
            for (i, arg) in args.iter().enumerate() {
                comma(out, i);
                push_mondo_expr(out, arg);
            }
            out.push(']');
        }
        MondoExpr::Fn { params, body } => {
            out.push_str("\"f\",");
            push_strings(out, params);
            out.push_str(",[");
            for (i, item) in body.iter().enumerate() {
                comma(out, i);
                push_mondo_expr(out, item);
            }
            out.push(']');
        }
        MondoExpr::Let { bindings, body } => {
            out.push_str("\"l\",[");
            for (i, (name, value)) in bindings.iter().enumerate() {
                comma(out, i);
                out.push('[');
                string(out, name);
                out.push(',');
                push_mondo_expr(out, value);
                out.push(']');
            }
            out.push_str("],[");
            for (i, item) in body.iter().enumerate() {
                comma(out, i);
                push_mondo_expr(out, item);
            }
            out.push(']');
        }
        MondoExpr::Def { name, value } => {
            out.push_str("\"d\",");
            string(out, name);
            out.push(',');
            push_mondo_expr(out, value);
        }
        MondoExpr::Match { clauses } => {
            out.push_str("\"m\",[");
            for (i, (pred, branch)) in clauses.iter().enumerate() {
                comma(out, i);
                out.push('[');
                match pred {
                    Some(cond) => push_mondo_expr(out, cond),
                    None => out.push_str("null"),
                }
                out.push(',');
                push_mondo_expr(out, branch);
                out.push(']');
            }
            out.push(']');
        }
        MondoExpr::If {
            cond,
            then_branch,
            else_branch,
        } => {
            out.push_str("\"i\",");
            push_mondo_expr(out, cond);
            out.push(',');
            push_mondo_expr(out, then_branch);
            out.push(',');
            push_mondo_expr(out, else_branch);
        }
    }
    out.push(']');
}

/// Encodes a parsed Mondo expression or parse error into `out`.
pub fn encode_mondo_into<E: std::fmt::Display>(parsed: Result<&MondoExpr, &E>, out: &mut String) {
    out.clear();
    match parsed {
        Ok(expr) => {
            out.push_str("{\"ok\":");
            push_mondo_expr(out, expr);
            out.push('}');
        }
        Err(msg) => {
            out.push_str("{\"err\":");
            string(out, &msg.to_string());
            out.push('}');
        }
    }
}

fn lint_entry_json(out: &mut String, message: &str, from: usize, to: Option<usize>) {
    out.push_str("{\"m\":");
    string(out, message);
    out.push_str(",\"o\":");
    push_u64(out, from as u64);
    if let Some(end) = to {
        out.push_str(",\"e\":");
        push_u64(out, end as u64);
    }
    out.push('}');
}

/// Encodes syntax lint diagnostics for `source` in whole-score `lang`
/// (`0` = Strudel, `1` = Mondo, `2` = Tidal, `3` = Mini) into `out` as a JSON array.
/// With `4`, `source` is two Strudel scores with a NUL between them, and the array
/// has an entry when both hold the same instructions.
pub fn encode_lint_into(source: &str, lang: u32, out: &mut String) {
    out.clear();
    out.push('[');
    match lang {
        1 => {
            if let Err(msg) = rustel_transpiler::parse_mondo(source, None, false) {
                let from = msg.offset.unwrap_or(0).min(source.len());
                lint_entry_json(out, &msg.message, from, Some(source.len()));
            }
        }
        2 => {
            if let Err(msg) = rustel_transpiler::parse_tidal(source) {
                let from = msg.offset.unwrap_or(0).min(source.len());
                lint_entry_json(out, &msg.message, from, Some(source.len()));
            }
        }
        3 => {
            if !source.trim().is_empty()
                && let Err(err) = rustel_mini::leaf_locations(source, 0)
            {
                lint_entry_json(out, &err.message, err.offset.min(source.len()), None);
            }
        }
        4 => {
            if let Some((playing, typed)) = source.split_once('\0')
                && rustel_transpiler::same_instructions(playing, typed)
            {
                lint_entry_json(out, "same instructions", 0, None);
            }
        }
        _ => {
            let output = transpile(source, false);
            for (index, diagnostic) in output.diagnostics.iter().take(8).enumerate() {
                comma(out, index);
                lint_entry_json(
                    out,
                    &diagnostic.message,
                    diagnostic.offset.unwrap_or(0),
                    None,
                );
            }
        }
    }
    out.push(']');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_result_is_one_object_with_null_for_what_is_missing() {
        let result = TranspileOutput {
            output: "s('a\"b');\n\u{1}".to_owned(),
            mini_locations: vec![(3, 4)],
            diagnostics: vec![
                ParseDiagnostic {
                    message: "a \\ b".to_owned(),
                    offset: None,
                },
                ParseDiagnostic {
                    message: "c".to_owned(),
                    offset: Some(7),
                },
            ],
            widgets: vec![WidgetRecord {
                from: 1,
                to: 2,
                call_from: 0,
                call_to: 3,
                index: 0,
                widget_type: "slider".to_owned(),
                id: "w0".to_owned(),
                visual_slot: None,
                value: Some("5".to_owned()),
                min: Some(f64::NAN),
                max: Some(1.5),
                step: None,
                options: None,
                label: Some("lpf".to_owned()),
                deferred_rendering: false,
                frequency: true,
            }],
            registrations: RegistrationHints {
                names: vec!["a".to_owned()],
                has_dynamic_names: false,
                first_dynamic_offset: None,
                final_expression_is_registration: true,
            },
            ..TranspileOutput::default()
        };
        let run = Run {
            output: result,
            awaits: true,
            body: "return s('a');".to_owned(),
            reads: vec![("s".to_owned(), 0)],
        };
        assert_eq!(
            encode(&run),
            concat!(
                r#"{"output":"s('a\"b');\n\u0001","body":"return s('a');","#,
                r#""awaits":true,"mini_locations":[[3,4]],"#,
                r#""diagnostics":[{"message":"a \\ b","offset":null},{"message":"c","offset":7}],"#,
                r#""widgets":[{"from":1,"to":2,"call_from":0,"call_to":3,"index":0,"#,
                r#""widget_type":"slider","id":"w0","visual_slot":null,"value":"5","min":null,"#,
                r#""max":1.5,"step":null,"options":null,"label":"lpf","#,
                r#""deferred_rendering":false,"frequency":true}],"reads":[["s",0]],"#,
                r#""registrations":{"names":["a"],"has_dynamic_names":false,"#,
                r#""final_expression_is_registration":true}}"#
            )
        );
    }

    #[test]
    fn the_body_has_the_final_return_and_a_refused_score_has_none() {
        let body = |source| run(source, false).body;
        assert_eq!(body("s(\"bd\")"), "return s(m('bd', 2));");
        assert_eq!(body("const x = 1;"), "const x = 1;\nreturn silence;");
        // A string of a prebake marks no place in the score.
        assert_eq!(run("s(\"bd\")", true).body, "return s(m('bd', -1));");
        // A score with no statement names no pattern, so the body stays as is.
        let empty = run("// nothing", false);
        assert_eq!(empty.body, empty.output.output);
        let refused = run("s(\"bd\"", false);
        assert!(!refused.output.diagnostics.is_empty());
        assert_eq!(refused.body, "");
        let import = run("await import('https://example.com/a.js')", false);
        assert!(
            import.output.diagnostics[0]
                .message
                .contains("only in native rustel")
        );
    }

    #[test]
    fn lint_checks_strudel_mondo_tidal_and_mini() {
        let mut out = String::new();
        // Valid scores in each language produce empty diagnostics
        for (lang, src) in [
            (0, "setcps(0.5)\n$: note(\"c3 e3\").s(\"sawtooth\")"),
            (1, "s sine : note [c3 e3 g3]"),
            (2, "d1 $ s \"bd*4\""),
            (3, "bd*4, hh*8"),
            (0, ""),
            (1, ""),
            (2, ""),
            (3, ""),
        ] {
            encode_lint_into(src, lang, &mut out);
            assert_eq!(out, "[]", "lang={lang} src={src:?}");
        }
        // Strudel score linted as Tidal produces a tidal syntax diagnostic spanning the score
        let strudel = "setcps(0.5)\n$: note(\"c3 e3 g3\").s(\"sawtooth\")";
        encode_lint_into(strudel, 2, &mut out);
        assert!(out.contains("tidal:"), "got {out}");
        assert!(
            out.contains(&format!("\"e\":{}", strudel.len())),
            "got {out}"
        );
        // Strudel score linted as Mondo produces a mondo diagnostic
        encode_lint_into(strudel, 1, &mut out);
        assert!(out.starts_with("[{\"m\":"), "got {out}");
        // Unclosed mini bracket linted as Mini produces an offset diagnostic
        encode_lint_into("bd [sd hh", 3, &mut out);
        assert!(out.starts_with("[{\"m\":"), "got {out}");
        // Broken Strudel syntax produces a Strudel diagnostic
        encode_lint_into("note(\"c3\").", 0, &mut out);
        assert!(out.starts_with("[{\"m\":"), "got {out}");
        // Two scores with the same instructions give an entry
        for (typed, same) in [
            ("$: s(\"bd\")\nlead:", true),
            ("\n$: s(\"bd\")", true),
            ("$: s(\"bd\").gain(.2)", false),
            ("$: s(\"bd\"", false),
        ] {
            encode_lint_into(&format!("$: s(\"bd\")\0{typed}"), 4, &mut out);
            assert_eq!(out != "[]", same, "{typed:?} got {out}");
        }
    }
}
