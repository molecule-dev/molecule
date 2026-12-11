//! Defensive output and source redaction helpers for model-facing tools.

use std::{borrow::Cow, sync::LazyLock};

use regex_lite::Regex;

use crate::agent_run::Credentials;

pub const REDACTION_MASK: &str = "[REDACTED]";

static QUOTED_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?P<key>[A-Za-z0-9_]+)(?P<keyquote>['"]?)[ \t]*[:=][ \t]*(?P<quote>['"])"#)
        .expect("valid quoted secret pattern")
});
static VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[\^~]?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$").expect("valid semver pattern")
});
static MASK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"'\[REDACTED\]'|"\[REDACTED\]"|=[ \t]*\[REDACTED\]"#).expect("valid mask pattern")
});
static TERMINAL_SEQUENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").expect("valid terminal escape pattern")
});
static HTTP_URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)https?://[^\s"'<>)]+"#).expect("valid URL pattern"));

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn strip_control_chars(value: &str) -> Cow<'_, str> {
    let unsafe_control =
        |character: char| matches!(character,'\0'..='\x08'|'\x0b'|'\x0c'|'\x0e'..='\x1f');
    if value.chars().any(unsafe_control) {
        Cow::Owned(
            value
                .chars()
                .filter(|character| !unsafe_control(*character))
                .collect(),
        )
    } else {
        Cow::Borrowed(value)
    }
}

pub fn redact_secrets(value: &str) -> String {
    redact_lines(value, |line| {
        let signed_urls = HTTP_URL.replace_all(line, |capture: &regex_lite::Captures<'_>| {
            redact_signed_url(&capture[0])
        });
        let assignments = redact_assignment(&signed_urls, false);
        redact_quoted(&assignments)
    })
}

pub fn redact_secrets_in_code(value: &str) -> String {
    redact_lines(value, |line| redact_assignment(line, true).into_owned())
}

/// Mask exact configured values before applying the usual output rules.
pub fn redact_run_output(value: &str, credentials: &Credentials) -> String {
    let mut secrets = credentials
        .values()
        .map(|secret| normalize_terminal_output(secret.expose()))
        .filter(|secret| !secret.is_empty())
        .collect::<Vec<_>>();
    secrets.sort_unstable_by_key(|secret| std::cmp::Reverse(secret.len()));
    let mut output = normalize_terminal_output(value).into_owned();
    for secret in secrets {
        output = output.replace(secret.as_ref(), REDACTION_MASK);
    }
    redact_secrets(&output)
}

fn normalize_terminal_output(value: &str) -> Cow<'_, str> {
    match TERMINAL_SEQUENCE.replace_all(value, "") {
        Cow::Borrowed(value) => strip_control_chars(value),
        Cow::Owned(value) => match strip_control_chars(&value) {
            Cow::Borrowed(_) => Cow::Owned(value),
            Cow::Owned(clean) => Cow::Owned(clean),
        },
    }
}

pub fn added_redaction_mask<'a>(next: &'a str, previous: &str) -> Option<&'a str> {
    MASK.find_iter(next)
        .nth(MASK.find_iter(previous).count())
        .map(|mask| mask.as_str())
}

fn redact_lines(value: &str, redact: impl Fn(&str) -> String) -> String {
    let mut output = String::with_capacity(value.len());
    for line in value.split_inclusive('\n') {
        let (body, end) = line
            .strip_suffix("\r\n")
            .map(|body| (body, "\r\n"))
            .or_else(|| line.strip_suffix('\n').map(|body| (body, "\n")))
            .unwrap_or((line, ""));
        output.push_str(&redact(body));
        output.push_str(end);
    }
    output
}

fn redact_signed_url(url: &str) -> String {
    let Some((address, tail)) = url.split_once('?') else {
        return url.to_owned();
    };
    let (query, fragment) = tail
        .split_once('#')
        .map_or((tail, None), |(query, fragment)| (query, Some(fragment)));
    let mut redacted = String::with_capacity(url.len());
    redacted.push_str(address);
    redacted.push('?');
    for (index, pair) in query.split('&').enumerate() {
        if index > 0 {
            redacted.push('&');
        }
        let Some((key, value)) = pair.split_once('=') else {
            redacted.push_str(pair);
            continue;
        };
        let name = url::form_urlencoded::parse(key.as_bytes())
            .next()
            .map(|(name, _)| name);
        let signing_parameter = name.is_some_and(|name| {
            [
                "sig",
                "signature",
                "x-amz-signature",
                "x-amz-security-token",
                "x-goog-signature",
            ]
            .iter()
            .any(|key| name.eq_ignore_ascii_case(key))
        });
        redacted.push_str(key);
        redacted.push('=');
        redacted.push_str(if signing_parameter && !value.is_empty() {
            REDACTION_MASK
        } else {
            value
        });
    }
    if let Some(fragment) = fragment {
        redacted.push('#');
        redacted.push_str(fragment);
    }
    redacted
}

fn redact_assignment(line: &str, source: bool) -> Cow<'_, str> {
    for (index, _) in line.match_indices('=').rev() {
        let prefix = &line[..index];
        let value = &line[index + 1..];
        if value.is_empty() || value.starts_with(['{', '<']) {
            continue;
        }
        let key = if source {
            prefix
                .strip_prefix("export")
                .filter(|suffix| suffix.starts_with([' ', '\t']))
                .map_or(prefix, |suffix| suffix.trim_start_matches([' ', '\t']))
        } else {
            prefix
                .rsplit(|character: char| !word(character))
                .next()
                .unwrap_or_default()
        };
        if key.is_empty() || !key.chars().all(word) || !secret_name(key) {
            continue;
        }
        return Cow::Owned(format!("{prefix}={REDACTION_MASK}"));
    }
    Cow::Borrowed(line)
}

fn redact_quoted(line: &str) -> String {
    let mut output = String::with_capacity(line.len());
    let mut scanned = 0;
    for candidate in QUOTED_KEY.captures_iter(line) {
        let Some(key) = candidate.name("key") else {
            continue;
        };
        let start = key.start();
        if start < scanned || !secret_name(key.as_str()) {
            continue;
        }
        let key_quote = candidate["keyquote"].as_bytes().first().copied();
        let boundary = key_quote.map_or(Some(start), |_| start.checked_sub(1));
        let Some(boundary) = boundary else {
            continue;
        };
        if let Some(key_quote) = key_quote {
            if line.as_bytes()[boundary] != key_quote {
                continue;
            }
        }
        if boundary
            .checked_sub(1)
            .and_then(|index| line.as_bytes().get(index))
            .is_some_and(|byte| {
                word(char::from(*byte)) || matches!(*byte, b'@' | b'/' | b'.' | b'-')
            })
        {
            continue;
        }
        let Some(quote) = candidate.name("quote") else {
            continue;
        };
        let offset = quote.end();
        let mark = quote.as_str().as_bytes()[0];
        let end = quoted_end(line.as_bytes(), offset, mark);
        let inner = &line[offset..end];
        let skip = inner.is_empty()
            || ui_value(inner)
            || VERSION.is_match(inner)
            || line[boundary..].starts_with("type ")
            || line
                .get(end + 1..)
                .is_some_and(|tail| tail.trim_start().starts_with('|'))
            || line[..boundary].trim_end().ends_with("type");
        if skip {
            continue;
        }
        output.push_str(&line[scanned..offset]);
        output.push_str(REDACTION_MASK);
        output.push(char::from(mark));
        scanned = if end == line.len() { end } else { end + 1 };
    }
    output.push_str(&line[scanned..]);
    output
}

fn quoted_end(bytes: &[u8], start: usize, quote: u8) -> usize {
    let mut escaped = false;
    for (offset, byte) in bytes.iter().copied().enumerate().skip(start) {
        if !escaped && byte == quote {
            return offset;
        }
        escaped = !escaped && byte == b'\\';
    }
    bytes.len()
}

fn word(character: char) -> bool {
    character.is_ascii_alphanumeric() || character == '_'
}

fn secret_name(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    let names = [
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "PWD",
        "TOKEN",
        "API_KEY",
        "APIKEY",
        "PRIVATE_KEY",
        "DATABASE_URL",
        "REDIS_URL",
        "CREDENTIAL",
        "ACCESS_KEY",
        "SIGNING_KEY",
        "ENCRYPTION_KEY",
        "CONNECTION_STRING",
        "SERVICE_ACCOUNT",
        "DSN",
        "SMTP_PASS",
        "_KEY",
    ];
    names.iter().any(|name| upper.contains(name))
        || upper.match_indices("AUTH").any(|(index, _)| {
            let suffix = &upper[index + 4..];
            !suffix.starts_with("OR") || suffix.starts_with("ORIZ")
        })
}

fn ui_value(value: &str) -> bool {
    [
        "current-password",
        "new-password",
        "one-time-code",
        "webauthn",
        "password",
        "username",
    ]
    .iter()
    .any(|candidate| value.eq_ignore_ascii_case(candidate))
}
