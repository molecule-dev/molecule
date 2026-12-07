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
