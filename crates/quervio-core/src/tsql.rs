//! The parts of T-SQL text that are not code: comments, strings and quoted
//! names. Everything that reads a script before the Server does (splitting on
//! `GO`, SQLCMD commands, the Production guard, formatting, scripting) skips
//! them here, so that no two readers disagree on where one ends.
//!
//! Every mark is ASCII, so scanning bytes never stops inside a character.

/// Where a reader is between two lines of a script.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum State {
    #[default]
    Code,
    /// Inside `/* ... */`; T-SQL block comments nest.
    Comment(u32),
    /// Inside a literal or a name closed by this byte.
    Quoted(u8),
}

impl State {
    /// The state after `line`, which starts in this one.
    pub(crate) fn after(mut self, line: &str) -> Self {
        let bytes = line.as_bytes();
        let mut at = 0;
        while at < bytes.len() {
            if self != Self::Code {
                (self, at) = self.close(bytes, at);
            } else if bytes[at..].starts_with(b"--") {
                at = line_end(bytes, at);
            } else if let Some((opened, inside)) = Self::open(bytes, at) {
                (self, at) = (opened, inside);
            } else {
                at += 1;
            }
        }
        self
    }

    /// The comment, literal or name that starts at byte `at`, and where its
    /// inside starts.
    fn open(bytes: &[u8], at: usize) -> Option<(Self, usize)> {
        match bytes[at] {
            b'/' if bytes.get(at + 1) == Some(&b'*') => Some((Self::Comment(1), at + 2)),
            quote @ (b'\'' | b'"') => Some((Self::Quoted(quote), at + 1)),
            b'[' => Some((Self::Quoted(b']'), at + 1)),
            _ => None,
        }
    }

    /// Reads from `at` to where this state ends, or to the end of `bytes` with
    /// the state still open.
    fn close(self, bytes: &[u8], mut at: usize) -> (Self, usize) {
        match self {
            Self::Code => (self, at),
            Self::Comment(mut depth) => {
                while at < bytes.len() {
                    if bytes[at..].starts_with(b"/*") {
                        depth += 1;
                        at += 2;
                    } else if bytes[at..].starts_with(b"*/") {
                        depth -= 1;
                        at += 2;
                        if depth == 0 {
                            return (Self::Code, at);
                        }
                    } else {
                        at += 1;
                    }
                }
                (Self::Comment(depth), at)
            }
            Self::Quoted(close) => {
                while let Some(found) = memchr::memchr(close, &bytes[at..]) {
                    at += found + 1;
                    // A doubled closing character is an escaped one.
                    if bytes.get(at) != Some(&close) {
                        return (Self::Code, at);
                    }
                    at += 1;
                }
                (self, bytes.len())
            }
        }
    }
}

/// A comment, literal or quoted name found by [`skip`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Skipped {
    /// The byte just past it. A `--` comment ends before its line break.
    pub(crate) end: usize,
    /// False when the text ends first.
    pub(crate) closed: bool,
}

/// The comment, literal or quoted name that starts at byte `at` of `sql`.
pub(crate) fn skip(sql: &str, at: usize) -> Option<Skipped> {
    let bytes = sql.as_bytes();
    if bytes[at..].starts_with(b"--") {
        return Some(Skipped {
            end: line_end(bytes, at),
            closed: true,
        });
    }
    let (opened, inside) = State::open(bytes, at)?;
    let (state, end) = opened.close(bytes, inside);
    Some(Skipped {
        end,
        closed: state == State::Code,
    })
}

/// Where the line that byte `at` is on ends, before its `\n`.
fn line_end(bytes: &[u8], at: usize) -> usize {
    memchr::memchr(b'\n', &bytes[at..]).map_or(bytes.len(), |found| at + found)
}

/// Whether `c` can be part of a name written without brackets.
pub(crate) fn is_name_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '@' | '#' | '$')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skipped(sql: &str) -> Option<(&str, bool)> {
        skip(sql, 0).map(|found| (&sql[..found.end], found.closed))
    }

    #[test]
    fn skips_what_is_not_code() {
        for (sql, expected) in [
            ("-- it's\nSELECT", Some(("-- it's", true))),
            ("-- last line", Some(("-- last line", true))),
            ("/* a /* b */ ' */ x", Some(("/* a /* b */ ' */", true))),
            ("/* a /* b */", Some(("/* a /* b */", false))),
            ("'it''s' x", Some(("'it''s'", true))),
            ("'it''", Some(("'it''", false))),
            ("[a]]b] x", Some(("[a]]b]", true))),
            ("\"è\"\"[\" x", Some(("\"è\"\"[\"", true))),
            ("- 1", None),
            ("/ 2", None),
            ("SELECT", None),
        ] {
            assert_eq!(skipped(sql), expected, "{sql}");
        }
    }

    proptest::proptest! {
        /// Line by line or all at once, the text is read the same way.
        #[test]
        fn lines_end_in_the_state_of_the_whole_text(sql in crate::batch::generated::soup()) {
            let by_line = sql.split_inclusive('\n').fold(State::Code, |state, line| state.after(line));
            proptest::prop_assert_eq!(by_line, State::Code.after(&sql));

            let mut at = 0;
            let mut closed = true;
            while at < sql.len() {
                match skip(&sql, at) {
                    Some(found) => (at, closed) = (found.end, found.closed),
                    None => at += 1,
                }
            }
            proptest::prop_assert_eq!(closed, by_line == State::Code);
        }
    }
}
