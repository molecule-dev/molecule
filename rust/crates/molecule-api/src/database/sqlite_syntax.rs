//! SQLite parameter tokenization shared by native and bound connections.

use std::ops::Range;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Placeholder {
    Anonymous(Range<usize>),
    Numbered {
        range: Range<usize>,
        index: Option<usize>,
    },
}

/// Locate anonymous and numbered positional parameters outside literals,
/// quoted identifiers, and comments. A number outside `usize` has no index.
pub fn placeholders(sql: &str) -> impl Iterator<Item = Placeholder> + '_ {
    let bytes = sql.as_bytes();
    let mut position = 0;
    std::iter::from_fn(move || {
        while let Some(&byte) = bytes.get(position) {
            let start = position;
            match (byte, bytes.get(position + 1)) {
                (b'\'' | b'"' | b'\x60', _) => position = skip_quoted(bytes, position + 1, byte),
                (b'[', _) => position = skip_quoted(bytes, position + 1, b']'),
                (b'-', Some(b'-')) => {
                    position += bytes[position..]
                        .iter()
                        .position(|&value| value == b'\n')
                        .unwrap_or(bytes.len() - position);
                }
                (b'/', Some(b'*')) => {
                    position += bytes[position + 2..]
                        .windows(2)
                        .position(|pair| pair == b"*/")
                        .map_or(bytes.len() - position, |offset| offset + 4);
                }
                (b'$' | b'?', next)
                    if next.is_some_and(u8::is_ascii_digit) && parameter_start(bytes, position) =>
                {
                    let digits = bytes[position + 1..]
                        .iter()
                        .take_while(|byte| byte.is_ascii_digit())
                        .count();
                    position += digits + 1;
                    return Some(Placeholder::Numbered {
                        range: start..position,
                        index: sql[start + 1..position].parse().ok(),
                    });
                }
                (b'?', _) => {
                    position += 1;
                    return Some(Placeholder::Anonymous(start..position));
                }
                _ => position += 1,
            }
        }
        None
    })
}

fn parameter_start(bytes: &[u8], position: usize) -> bool {
    position == 0
        || !matches!(bytes[position - 1], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'$' | 0x80..=0xff)
}

fn skip_quoted(bytes: &[u8], mut position: usize, quote: u8) -> usize {
    while let Some(&byte) = bytes.get(position) {
        position += 1;
        if byte == quote {
            if quote != b']' && bytes.get(position) == Some(&quote) {
                position += 1;
            } else {
                break;
            }
        }
    }
    position
}
