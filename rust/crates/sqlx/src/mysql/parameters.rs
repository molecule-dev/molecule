use std::borrow::Cow;
use std::ops::Range;

use molecule_api::database::Parameter;

pub(super) struct Syntax {
    pub(super) backslash_escapes: bool,
    pub(super) ansi_quotes: bool,
    pub(super) version: u32,
    pub(super) maria: bool,
}

impl Syntax {
    pub(super) fn from_server(mode: &str, version: &str) -> Self {
        let modes = mode.split(',').collect::<Vec<_>>();
        let version_number = version
            .split(['.', '-'])
            .take(3)
            .try_fold(0_u32, |value, part| {
                Some(value * 100 + part.parse::<u32>().ok()?.min(99))
            })
            .unwrap_or_default();
        Self {
            backslash_escapes: !modes.contains(&"NO_BACKSLASH_ESCAPES"),
            ansi_quotes: modes.contains(&"ANSI_QUOTES"),
            version: version_number,
            maria: version.contains("MariaDB"),
        }
    }
}

#[derive(Debug)]
pub(super) enum Invalid {
    Parameters,
    Transaction,
}

#[derive(Default)]
struct Markers<'a> {
    numbered: Vec<(Range<usize>, usize)>,
    native: usize,
    first_word: Option<&'a str>,
}

type Bound<'a> = (Cow<'a, str>, Vec<Parameter<'a>>);

pub(super) fn bind<'a>(
    text: &'a str,
    parameters: &[Parameter<'a>],
    syntax: &Syntax,
) -> Result<Bound<'a>, Invalid> {
    let mut markers = Markers::default();
    scan(text, 0, syntax, &mut markers)?;
    if markers.first_word.is_some_and(|word| {
        [
            "BEGIN",
            "START",
            "COMMIT",
            "ROLLBACK",
            "SAVEPOINT",
            "RELEASE",
            "XA",
        ]
        .iter()
        .any(|command| word.eq_ignore_ascii_case(command))
    }) {
        return Err(Invalid::Transaction);
    }
    if markers.numbered.is_empty() {
        if markers.native != parameters.len() {
            return Err(Invalid::Parameters);
        }
        return Ok((Cow::Borrowed(text), parameters.to_vec()));
    }
    let maximum = markers.numbered.iter().map(|(_, index)| *index).max();
    if markers.native > 0 || maximum != Some(parameters.len()) {
        return Err(Invalid::Parameters);
    }
    let mut converted = String::with_capacity(text.len());
    let mut bound = Vec::with_capacity(markers.numbered.len());
    let mut offset = 0;
    for (marker, index) in markers.numbered {
        converted.push_str(&text[offset..marker.start]);
        converted.push('?');
        offset = marker.end;
        bound.push(parameters[index - 1]);
    }
    converted.push_str(&text[offset..]);
    Ok((Cow::Owned(converted), bound))
}

fn scan<'a>(
    text: &'a str,
    offset: usize,
    syntax: &Syntax,
    markers: &mut Markers<'a>,
) -> Result<(), Invalid> {
    let bytes = text.as_bytes();
    let mut position = 0;
    while let Some(&byte) = bytes.get(position) {
        let rest = &bytes[position..];
        match byte {
            b'\'' | b'"' | b'`' => {
                let escapes = syntax.backslash_escapes
                    && byte != b'`'
                    && !(byte == b'"' && syntax.ansi_quotes);
                position += quoted(rest, byte, escapes);
            }
            b'#' => position += end_of_line(rest),
            b'-' if rest.starts_with(b"--")
                && rest
                    .get(2)
                    .is_none_or(|value| *value <= b' ' || *value == 0x7f) =>
            {
                position += end_of_line(rest);
            }
            b'/' if rest.starts_with(b"/*") => {
                let Some(end) = rest[2..].windows(2).position(|pair| pair == b"*/") else {
                    break;
                };
                let end = end + 2;
                if let Some(start) = active_comment(&rest[..end], syntax) {
                    scan(
                        &text[position + start..position + end],
                        offset + position + start,
                        syntax,
                        markers,
                    )?;
                }
                position += end + 2;
            }
            b'$' if position == 0 || !identifier(bytes[position - 1]) => {
                let digits = rest[1..]
                    .iter()
                    .take_while(|byte| byte.is_ascii_digit())
                    .count();
                if digits == 0 {
                    position += dollar_string(rest).unwrap_or(1);
                    continue;
                }
                let end = position + 1 + digits;
                let index = text[position + 1..end]
                    .parse::<usize>()
                    .map_err(|_| Invalid::Parameters)?;
                if index == 0 {
                    return Err(Invalid::Parameters);
                }
                markers
                    .numbered
                    .push((offset + position..offset + end, index));
                position = end;
            }
            b'?' => {
                markers.native += 1;
                position += 1;
            }
            _ if identifier(byte) => {
                let length = rest.iter().take_while(|&&value| identifier(value)).count();
                if markers.first_word.is_none() {
                    markers.first_word = Some(&text[position..position + length]);
                }
                position += length;
            }
            _ => position += 1,
        }
    }
    Ok(())
}

fn identifier(value: u8) -> bool {
    value.is_ascii_alphanumeric() || matches!(value, b'_' | b'$' | 0x80..=0xff)
}

fn quoted(rest: &[u8], quote: u8, escapes: bool) -> usize {
    let mut position = 1;
    while let Some(&current) = rest.get(position) {
        position += 1;
        if (current == b'\\' && escapes) || (current == quote && rest.get(position) == Some(&quote))
        {
            position += 1;
        } else if current == quote {
            break;
        }
    }
    position.min(rest.len())
}

fn end_of_line(rest: &[u8]) -> usize {
    rest.iter()
        .position(|byte| matches!(byte, b'\n' | b'\r'))
        .unwrap_or(rest.len())
}

fn dollar_string(rest: &[u8]) -> Option<usize> {
    let name = &rest[1..];
    let tag = if name.first() == Some(&b'$') {
        0
    } else {
        if !name
            .first()
            .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_' || !byte.is_ascii())
        {
            return None;
        }
        name.iter()
            .take_while(|&&byte| byte != b'$' && identifier(byte))
            .count()
    };
    if name.get(tag) != Some(&b'$') {
        return None;
    }
    let delimiter = &rest[..tag + 2];
    Some(
        rest[delimiter.len()..]
            .windows(delimiter.len())
            .position(|window| window == delimiter)
            .map_or(rest.len(), |position| position + delimiter.len() * 2),
    )
}

fn active_comment(rest: &[u8], syntax: &Syntax) -> Option<usize> {
    let header = if rest.starts_with(b"/*!") {
        3
    } else if syntax.maria && rest.starts_with(b"/*M!") {
        4
    } else {
        return None;
    };
    let digits = rest[header..]
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    if digits < 5 {
        return Some(header);
    }
    let end = header + digits.min(6);
    let version = std::str::from_utf8(&rest[header..end]).ok()?.parse().ok()?;
    let skipped_by_maria = header == 3 && syntax.maria && (50700..=99999).contains(&version);
    (syntax.version >= version && !skipped_by_maria).then_some(end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn param_texts<'a>(bound: &[Parameter<'a>]) -> Vec<&'a str> {
        bound
            .iter()
            .map(|p| match p {
                Parameter::Text(s) => *s,
                _ => panic!("expected text parameter"),
            })
            .collect()
    }

    #[test]
    fn mysql_placeholder_binding_reorders_validates_and_respects_session_syntax() {
        let default_syntax = Syntax::from_server("", "8.4.0");
        let params = [Parameter::Text("first"), Parameter::Text("second")];

        // Out-of-order and repeated numbered placeholders alongside literals, identifiers,
        // dollar strings, and comments.
        let sql = "SELECT 'it''s $4', \"quoted $6 ?\", `col$7`, name$9, $body$ $8 ? $body$, /* $7 ? */ $2, $1, $2 -- $6 ?\n# $4 ?";
        let (converted, bound) = bind(sql, &params, &default_syntax).unwrap();
        assert!(converted.contains("/* $7 ? */ ?, ?, ? -- $6 ?"));
        assert!(converted.contains("'it''s $4'"));
        assert!(converted.contains("$body$ $8 ? $body$"));
        assert_eq!(param_texts(&bound), vec!["second", "first", "second"]);

        // Double-digit placeholders ($10, $11).
        let eleven: Vec<Parameter<'_>> = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]
            .into_iter()
            .map(Parameter::Text)
            .collect();
        let (converted, bound) = bind(
            "SELECT * FROM t WHERE a = $10 AND b = $11",
            &eleven,
            &default_syntax,
        )
        .unwrap();
        assert_eq!(converted, "SELECT * FROM t WHERE a = ? AND b = ?");
        assert_eq!(param_texts(&bound), vec!["j", "k"]);

        // Native `?` placeholders pass through 1:1.
        let (converted, bound) = bind(
            "INSERT INTO t (a, b) VALUES (?, ?)",
            &params,
            &default_syntax,
        )
        .unwrap();
        assert_eq!(converted, "INSERT INTO t (a, b) VALUES (?, ?)");
        assert_eq!(param_texts(&bound), vec!["first", "second"]);

        // Validation failures: $0, missing value, unused extra value, mixed $1/?, unused native.
        for (bad_sql, bad_params) in [
            ("SELECT $0", &params[..1]),
            ("SELECT $1, $2", &params[..1]),
            ("SELECT $1", &params[..]),
            ("SELECT $1, ?", &params[..]),
            ("SELECT 1", &params[..1]),
        ] {
            assert!(
                matches!(
                    bind(bad_sql, bad_params, &default_syntax),
                    Err(Invalid::Parameters)
                ),
                "expected Invalid::Parameters for {bad_sql}"
            );
        }

        // Session sql_mode: NO_BACKSLASH_ESCAPES + ANSI_QUOTES.
        let ansi_syntax = Syntax::from_server("NO_BACKSLASH_ESCAPES,ANSI_QUOTES", "8.4.0");
        let (converted, bound) = bind(
            r#"SELECT 'C:\' AS path, $1 AS "$alias""#,
            &params[..1],
            &ansi_syntax,
        )
        .unwrap();
        assert_eq!(converted, r#"SELECT 'C:\' AS path, ? AS "$alias""#);
        assert_eq!(param_texts(&bound), vec!["first"]);

        // Executable version comments on MySQL vs MariaDB.
        let (converted, bound) = bind(
            "SELECT (2 /*!80000 + $1 */ /*!99999 + $9 */) AS n",
            &params[..1],
            &default_syntax,
        )
        .unwrap();
        assert_eq!(
            converted,
            "SELECT (2 /*!80000 + ? */ /*!99999 + $9 */) AS n"
        );
        assert_eq!(param_texts(&bound), vec!["first"]);

        let maria_syntax = Syntax::from_server("", "11.4.2-MariaDB");
        let (converted, bound) = bind(
            "SELECT (2 /*M!100500 + $1 */ /*!80000 + $9 */) AS n",
            &params[..1],
            &maria_syntax,
        )
        .unwrap();
        assert_eq!(
            converted,
            "SELECT (2 /*M!100500 + ? */ /*!80000 + $9 */) AS n"
        );
        assert_eq!(param_texts(&bound), vec!["first"]);

        // Raw transaction control commands are rejected regardless of leading comments.
        for tx_sql in [
            "BEGIN",
            "/* lead */ START TRANSACTION",
            "COMMIT",
            "ROLLBACK",
            "SAVEPOINT sp1",
            "RELEASE SAVEPOINT sp1",
            "XA START 'x1'",
        ] {
            assert!(
                matches!(
                    bind(tx_sql, &[], &default_syntax),
                    Err(Invalid::Transaction)
                ),
                "expected Invalid::Transaction for {tx_sql}"
            );
        }
    }
}
