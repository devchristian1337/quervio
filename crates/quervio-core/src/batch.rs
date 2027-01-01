//! Splitting a script into Batches on `GO`, the way SSMS and sqlcmd do it.
//!
//! `GO` separates Batches only when it stands alone on a line, optionally
//! followed by a repeat count and a `--` comment. A `GO` inside a string,
//! a quoted identifier or a block comment is just text.

/// One Batch of a script, sent to the Server as a unit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Batch {
    pub text: String,
    /// Zero-based line of the script where this Batch starts, so a Server
    /// error line inside the Batch maps back to the editor.
    pub first_line: u32,
    /// How many times to run it (`GO 5`).
    pub repeat: u32,
}

/// Where the scanner is at the end of a line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Code,
    /// Inside `/* ... */`; T-SQL block comments nest.
    BlockComment(u32),
    /// Inside a literal or identifier closed by this character.
    Quoted(char),
}

/// Splits `script` into Batches, dropping Batches that are only whitespace.
pub fn split(script: &str) -> Vec<Batch> {
    let mut batches = Vec::new();
    let mut current = String::new();
    let mut first_line = 0u32;
    let mut state = State::Code;

    for (index, line) in script.split_inclusive('\n').enumerate() {
        let index = index as u32;
        if state == State::Code
            && let Some(repeat) = separator(line)
        {
            push(&mut batches, &mut current, first_line, repeat);
            first_line = index + 1;
            continue;
        }
        if current.is_empty() {
            first_line = index;
        }
        current.push_str(line);
        state = scan(line, state);
    }
    push(&mut batches, &mut current, first_line, 1);
    batches
}

fn push(batches: &mut Vec<Batch>, text: &mut String, first_line: u32, repeat: u32) {
    let taken = std::mem::take(text);
    if taken.trim().is_empty() || repeat == 0 {
        return;
    }
    batches.push(Batch {
        text: taken,
        first_line,
        repeat,
    });
}

/// The repeat count when `line` is a `GO` separator.
fn separator(line: &str) -> Option<u32> {
    let line = match line.find("--") {
        Some(comment) => &line[..comment],
        None => line,
    };
    let mut words = line.split_whitespace();
    if !words.next()?.eq_ignore_ascii_case("go") {
        return None;
    }
    match (words.next(), words.next()) {
        (None, _) => Some(1),
        (Some(count), None) if count.bytes().all(|b| b.is_ascii_digit()) => count.parse().ok(),
        _ => None,
    }
}

/// Advances the scanner over one line.
fn scan(line: &str, mut state: State) -> State {
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        state = match state {
            State::Code => match c {
                '-' if chars.peek() == Some(&'-') => return State::Code,
                '/' if chars.peek() == Some(&'*') => {
                    chars.next();
                    State::BlockComment(1)
                }
                '\'' => State::Quoted('\''),
                '"' => State::Quoted('"'),
                '[' => State::Quoted(']'),
                _ => State::Code,
            },
            State::BlockComment(depth) => match c {
                '/' if chars.peek() == Some(&'*') => {
                    chars.next();
                    State::BlockComment(depth + 1)
                }
                '*' if chars.peek() == Some(&'/') => {
                    chars.next();
                    if depth == 1 {
                        State::Code
                    } else {
                        State::BlockComment(depth - 1)
                    }
                }
                _ => state,
            },
            State::Quoted(close) if c == close => {
                // A doubled closing character is an escaped one.
                if chars.peek() == Some(&close) {
                    chars.next();
                    state
                } else {
                    State::Code
                }
            }
            State::Quoted(_) => state,
        };
    }
    state
}

/// Random scripts for the property tests of everything that reads `GO`.
#[cfg(test)]
pub(crate) mod generated {
    use proptest::collection::vec;
    use proptest::prelude::*;
    use proptest::sample::select;

    use super::Batch;

    /// A script put together from Batches and separators, so that its Batches
    /// are known without splitting it.
    #[derive(Debug, Clone)]
    pub struct Script {
        pub text: String,
        pub batches: Vec<Batch>,
    }

    /// Lines that look like a separator to a careless reader.
    const NOT_SEPARATORS: [&str; 10] = [
        "GO +2",
        "go -1",
        "GO TO x",
        "GO 1 2",
        "GO 2x",
        "GO 1.5",
        "GO;",
        "GOTO done",
        "GO \u{663}",
        "\u{feff}GO",
    ];

    /// A quoted literal or identifier, closed, with separators and the marks
    /// of every other state inside.
    fn quoted() -> impl Strategy<Value = String> {
        select(vec![("'", "'"), ("N'", "'"), ("\"", "\""), ("[", "]")]).prop_flat_map(
            |(open, close)| {
                let inside = [
                    "a", " ", "\nGO\n", "\ngo 5\n", "--", "/*", "*/", "'", "\"", "[", "]", "è",
                ]
                .map(|part| {
                    if part == close {
                        part.repeat(2)
                    } else {
                        part.to_string()
                    }
                });
                vec(select(inside.to_vec()), 0..6)
                    .prop_map(move |parts| format!("{open}{}{close}", parts.concat()))
            },
        )
    }

    /// A block comment, closed, with others nested in it.
    fn comment() -> impl Strategy<Value = String> {
        let inside = select(vec![
            "a", " ", "\nGO\n", "\ngo 5\n", "--", "'", "\"", "[", "]",
        ])
        .prop_map(String::from);
        inside
            .prop_recursive(3, 12, 4, |inner| {
                vec(inner, 0..4).prop_map(|parts| format!("/*{}*/", parts.concat()))
            })
            .prop_map(|text| format!("/*{text}*/"))
    }

    /// Code that ends outside quotes and comments and separates nothing.
    fn code() -> impl Strategy<Value = String> {
        let piece = prop_oneof![
            select(vec![
                "SELECT 1",
                "x",
                ";",
                "a - b",
                "2 / 3 * 4",
                "go.x",
                "è😀"
            ])
            .prop_map(String::from),
            quoted(),
            comment(),
            select(vec!["-- it's\n", "-- /* [\n", "--\n"]).prop_map(String::from),
            select(NOT_SEPARATORS.to_vec()).prop_map(|line| format!("\n{line}\n")),
        ];
        vec((piece, select(vec![" ", "\n"])), 1..6)
            .prop_map(|pieces| pieces.into_iter().map(|(piece, gap)| piece + gap).collect())
    }

    fn batch() -> impl Strategy<Value = String> {
        prop_oneof![
            5 => code(),
            1 => select(vec!["", "\n", " \n\t\n"]).prop_map(String::from),
        ]
    }

    /// A `GO` line and how many times it runs the Batch before it.
    fn separator() -> impl Strategy<Value = (String, u32)> {
        let space = || select(vec!["", " ", "\t", " \u{a0}", "\u{2003}"]);
        let count = prop_oneof![
            Just(String::new()),
            (0..=1000u32).prop_map(|n| format!(" {n}")),
            Just("\t005".into())
        ];
        let comment = select(vec!["", " -- it's 5", "\t--/*", " --", "--it's 5"]);
        (
            space(),
            select(vec!["GO", "go", "Go", "gO"]),
            count,
            space(),
            comment,
        )
            .prop_map(|(before, go, count, after, comment)| {
                let repeat = count.trim().parse().unwrap_or(1);
                (format!("{before}{go}{count}{after}{comment}"), repeat)
            })
    }

    pub fn script() -> impl Strategy<Value = Script> {
        (
            vec((batch(), separator()), 0..5),
            batch(),
            select(vec!["\n", "\r\n"]),
        )
            .prop_map(|(pieces, last, eol)| {
                let mut script = Script {
                    text: String::new(),
                    batches: Vec::new(),
                };
                let mut add = |mut code: String, separator: Option<(String, u32)>| {
                    if separator.is_some() && !code.is_empty() && !code.ends_with('\n') {
                        code.push('\n');
                    }
                    let code = code.replace('\n', eol);
                    let first_line = script.text.matches('\n').count() as u32;
                    script.text += &code;
                    let mut repeat = 1;
                    if let Some((line, count)) = separator {
                        repeat = count;
                        script.text += &(line + eol);
                    }
                    if repeat > 0 && !code.trim().is_empty() {
                        script.batches.push(Batch {
                            text: code,
                            first_line,
                            repeat,
                        });
                    }
                };
                for (code, separator) in pieces {
                    add(code, Some(separator));
                }
                add(last, None);
                script
            })
    }

    /// Pieces of syntax in any order: quotes and comments may never close.
    pub fn soup() -> impl Strategy<Value = String> {
        let piece = prop_oneof![
            4 => select(vec!["\nGO\n", "\r\ngo\r\n", "GO", "\n"]),
            6 => select(vec![
                " ", "\r\n", "'", "''", "N'", "\"", "[", "]", "]]", "/*", "*/", "/", "*", "-", "--", ";", "5", "0", " 2",
                "+2", "99999999999", "4294967295", "4294967296", "x", "è😀", "\u{feff}", "\u{a0}", "\u{85}", "\u{663}",
            ]),
        ];
        vec(piece, 0..24).prop_map(|pieces| pieces.concat())
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;
    use proptest::strategy::ValueTree;
    use proptest::test_runner::TestRunner;
    use serde_json::{Value, json};

    use super::*;

    fn texts(script: &str) -> Vec<(String, u32, u32)> {
        split(script)
            .into_iter()
            .map(|b| (b.text.trim_end().to_string(), b.first_line, b.repeat))
            .collect()
    }

    #[test]
    fn a_script_without_go_is_one_batch() {
        assert_eq!(
            texts("SELECT 1;\nSELECT 2;"),
            [("SELECT 1;\nSELECT 2;".into(), 0, 1)]
        );
    }

    #[test]
    fn go_on_its_own_line_separates_batches_and_keeps_line_numbers() {
        let script =
            "CREATE TABLE t (x int)\nGO\n\nCREATE VIEW v AS SELECT x FROM t\ngo\r\nSELECT * FROM v";
        assert_eq!(
            texts(script),
            [
                ("CREATE TABLE t (x int)".into(), 0, 1),
                ("\nCREATE VIEW v AS SELECT x FROM t".into(), 2, 1),
                ("SELECT * FROM v".into(), 5, 1),
            ]
        );
    }

    #[test]
    fn go_accepts_a_count_a_comment_and_surrounding_spaces() {
        assert_eq!(
            texts("INSERT t DEFAULT VALUES\n   GO 3   -- three rows\nSELECT 1"),
            [
                ("INSERT t DEFAULT VALUES".into(), 0, 3),
                ("SELECT 1".into(), 2, 1)
            ]
        );
    }

    #[test]
    fn go_with_other_words_is_not_a_separator() {
        assert_eq!(texts("SELECT 1 AS go\nGO TO x\nGOTO done").len(), 1);
    }

    #[test]
    fn go_rejects_signed_counts() {
        assert_eq!(texts("SELECT 1\nGO +2\nSELECT 2").len(), 1);
        assert_eq!(texts("SELECT 1\nGO -1\nSELECT 2").len(), 1);
    }

    #[test]
    fn go_zero_runs_nothing() {
        assert_eq!(
            texts("SELECT 1\nGO 0\nSELECT 2"),
            [("SELECT 2".into(), 2, 1)]
        );
    }

    #[test]
    fn go_inside_strings_identifiers_and_comments_is_text() {
        let script =
            "SELECT 'a\nGO\nb', [x\nGO\ny] /* c\nGO\n/* nested\nGO\n*/\nGO\n*/\nGO\nSELECT 2";
        let batches = split(script);
        assert_eq!(batches.len(), 2, "{batches:#?}");
        assert_eq!(batches[1].text, "SELECT 2");
        assert_eq!(batches[1].first_line, 12);
    }

    #[test]
    fn escaped_quotes_do_not_end_a_string() {
        let batches = split("SELECT 'it''s\nGO\nstill'\nGO\nSELECT 2");
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[1].text, "SELECT 2");
    }

    #[test]
    fn a_line_comment_hides_quotes_until_the_end_of_line() {
        let batches = split("SELECT 1 -- don't\nGO\nSELECT 2");
        assert_eq!(batches.len(), 2);
    }

    #[test]
    fn empty_batches_are_dropped() {
        // Leading blank lines stay in the Batch so its line numbers match the editor.
        assert_eq!(
            texts("GO\n\nGO\n  \nSELECT 1\nGO\n"),
            [("  \nSELECT 1".into(), 3, 1)]
        );
        assert!(split("").is_empty());
    }

    proptest! {
        #[test]
        fn splits_only_on_separators(script in generated::script()) {
            prop_assert_eq!(split(&script.text), script.batches);
        }

        #[test]
        fn batches_are_whole_lines_of_the_script_without_a_separator(script in generated::soup()) {
            let mut end = 0;
            for batch in split(&script) {
                let start: usize = script.split_inclusive('\n').take(batch.first_line as usize).map(str::len).sum();
                prop_assert!(start >= end);
                prop_assert!(script[start..].starts_with(&batch.text));
                end = start + batch.text.len();
                prop_assert!(batch.repeat > 0);
                let alone = Batch { first_line: 0, repeat: 1, ..batch };
                prop_assert_eq!(split(&alone.text), [alone]);
            }
        }
    }

    /// Random scripts and the Batches `split` finds in them. The editor's own
    /// reader of GO (src/lib/format-sql.ts) is tested on the same file, so
    /// neither can change without the other.
    const CASES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/batch/cases.json");

    fn case(script: &str) -> Value {
        let batches: Vec<Value> = split(script)
            .iter()
            .map(|batch| json!({ "text": batch.text, "firstLine": batch.first_line, "repeat": batch.repeat }))
            .collect();
        json!({ "script": script, "batches": batches })
    }

    #[test]
    fn splits_as_in_the_cases_shared_with_the_editor() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("batch/cases.json")).unwrap();
        assert!(!cases.is_empty());
        for entry in cases {
            assert_eq!(case(entry["script"].as_str().unwrap()), entry);
        }
    }

    /// After a deliberate change to what separates Batches:
    /// `cargo test -p quervio-core --lib write_the_cases -- --ignored`.
    #[test]
    #[ignore = "writes the cases instead of testing them"]
    fn write_the_cases() {
        let mut runner = TestRunner::deterministic();
        let scripts = prop_oneof![
            generated::script().prop_map(|script| script.text),
            generated::soup()
        ];
        let entries: Vec<String> = (0..400)
            .map(|_| case(&scripts.new_tree(&mut runner).unwrap().current()).to_string())
            .collect();
        std::fs::write(CASES, format!("[\n{}\n]\n", entries.join(",\n"))).unwrap();
    }
}
