//! Puts the definitions that a score uses from its prebakes in front of it, as native rustel does.

use rustel_transpiler::{PrebakeBundle, bundle_score_with_prebakes};

/// The helpers that rustel itself brings. The prebakes of the user can replace them.
const HELPERS: &str = include_str!(concat!(env!("OUT_DIR"), "/helpers.strudel"));

/// Takes a line with the byte lengths of the score and of the global prebake. The score, the global
/// prebake and the local one follow.
///
/// Returns a line with the number of definitions, and 1 or 0 for each of: the score has a syntax
/// error, a prebake has one, a prebake has definitions that only a run shows. The copy follows.
pub fn copy(input: &str) -> String {
    let (line, texts) = input.split_once('\n').unwrap_or_default();
    let mut lengths = line.split(' ').map(|word| word.parse().unwrap_or_default());
    let mut length = || lengths.next().unwrap_or_default();
    let (score, prebakes) = texts.split_at(length());
    let (global, local) = prebakes.split_at(length());
    let PrebakeBundle {
        source,
        included_statements,
        unparseable_prebake,
        unparseable_score,
        has_dynamic_prebake,
    } = bundle_score_with_prebakes(score, &[HELPERS, global, local]);
    let flags = [unparseable_score, unparseable_prebake, has_dynamic_prebake].map(u8::from);
    let [score, prebake, dynamic] = flags;
    format!("{included_statements} {score} {prebake} {dynamic}\n{source}")
}

#[cfg(test)]
mod tests {
    use super::HELPERS;

    fn copy(score: &str, global: &str, local: &str) -> String {
        let (length, global_length) = (score.len(), global.len());
        super::copy(&format!("{length} {global_length}\n{score}{global}{local}"))
    }

    #[test]
    fn has_every_helper_of_rustel() {
        assert_eq!(HELPERS.trim(), rustel_ext::prebake_js());
    }

    #[test]
    fn takes_only_what_the_score_uses() {
        let copied = copy(
            "$: n('0 1').sw()\n",
            "register('unused', (pat) => pat.gain(0.5))\n\
             register('width', (w, pat) => pat.add(note(w)))\n",
            "register('sw', (pat) => pat.width(0.05))\n",
        );
        assert!(copied.starts_with("2 0 0 0\nregister('width'"), "{copied}");
        assert!(copied.contains("register('sw'"), "{copied}");
        assert!(!copied.contains("unused"), "{copied}");
        assert!(copied.ends_with("$: n('0 1').sw()\n"), "{copied}");
    }

    #[test]
    fn puts_the_prebakes_over_the_helpers() {
        let score = "$: s(\"sawtooth\").trancegate(0.5, 42, 4)";
        assert!(copy(score, "", "").starts_with("2 0 0 0\n"));
        let own = copy(score, "register('fill', (pat) => pat.gain(0.25))", "");
        assert!(own.contains("pat.gain(0.25)"), "{own}");
        assert!(!own.contains("new TimeSpan"), "{own}");
    }

    #[test]
    fn says_what_it_cannot_read() {
        assert!(copy("$: s('bd'", "", "").starts_with("0 1 0 0\n$: s('bd'"));
        assert!(copy("$: s('bd')", "const (", "").starts_with("0 0 1 0\n"));
        assert!(copy("$: s('bd')", "globalThis[k()] = 1", "").starts_with("0 0 0 1\n"));
    }
}
