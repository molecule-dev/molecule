//! Shared AI agent tools, execution backends, shell/runtime analyzers, diagnostics, and redaction helpers.

pub mod backend_local;
pub mod backend_sandbox;
pub mod browser_probe;
pub mod command_plan;
pub mod command_position;
pub mod cut_run;
pub mod edit_excerpt;
pub mod failure_kind;
pub mod inline_script;
pub mod input_normalizer;
pub mod line_diff;
pub mod no_test_run;
pub mod output_filter;
pub mod pipeline_exit_note;
pub mod playwright_feedback;
pub mod playwright_report;
pub mod request_test_exclusions;
pub mod schemas;
pub mod server_command;
pub mod sleep_peek;
pub mod source_code;
pub mod suite_overlap;
pub mod system_prompt;
pub mod tool_catalog;
pub mod tools;
pub mod tools_exec;
pub mod trace_artifacts;
pub mod trace_artifacts_script;
pub mod types;
pub mod utilities;
pub mod utilities_failures;

pub use backend_local::*;
pub use backend_sandbox::*;
pub use browser_probe::*;
pub use command_plan::*;
pub use command_position::*;
pub use cut_run::*;
pub use edit_excerpt::*;
pub use failure_kind::*;
pub use inline_script::*;
pub use input_normalizer::*;
pub use line_diff::*;
pub use no_test_run::*;
pub use output_filter::*;
pub use pipeline_exit_note::*;
pub use playwright_feedback::*;
pub use playwright_report::*;
pub use request_test_exclusions::*;
pub use schemas::*;
pub use server_command::*;
pub use sleep_peek::*;
pub use source_code::*;
pub use suite_overlap::*;
pub use system_prompt::*;
pub use tool_catalog::*;
pub use tools::*;
pub use trace_artifacts::*;
pub use trace_artifacts_script::*;
pub use types::*;
pub use utilities::*;
pub use utilities_failures::*;

use std::{borrow::Cow, sync::LazyLock};

use regex_lite::Regex;

use crate::agent_run::Credentials;

pub const REDACTION_MASK: &str = "[REDACTED]";

static QUOTED_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?P<key>[A-Za-z0-9_]+)(?P<keyquote>['"]?)\s*[:=]\s*(?P<quote>['"])"#)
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
    let lines = redact_lines(value, |line| {
        let signed_urls = HTTP_URL.replace_all(line, |capture: &regex_lite::Captures<'_>| {
            redact_signed_url(&capture[0])
        });
        redact_assignment(&signed_urls, false).into_owned()
    });
    redact_quoted(&lines)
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
            if prefix.len() >= 6
                && prefix.is_char_boundary(6)
                && prefix[..6].eq_ignore_ascii_case("export")
                && prefix[6..].starts_with([' ', '\t'])
            {
                prefix[6..].trim_start_matches([' ', '\t'])
            } else {
                prefix
            }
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

fn redact_quoted(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut output = String::with_capacity(text.len());
    let mut scanned = 0;
    for candidate in QUOTED_KEY.captures_iter(text) {
        let Some(key) = candidate.name("key") else {
            continue;
        };
        let start = key.start();
        if start < scanned || !secret_name(key.as_str()) {
            continue;
        }
        let forbidden = |index: usize| {
            index
                .checked_sub(1)
                .and_then(|prev| bytes.get(prev))
                .is_some_and(|byte| {
                    word(char::from(*byte)) || matches!(*byte, b'@' | b'/' | b'.' | b'-')
                })
        };
        let boundary =
            if start > 0 && matches!(bytes[start - 1], b'\'' | b'"') && !forbidden(start - 1) {
                start - 1
            } else if !forbidden(start) {
                start
            } else {
                continue;
            };
        let Some(quote) = candidate.name("quote") else {
            continue;
        };
        let offset = quote.end();
        let mark = quote.as_str().as_bytes()[0];
        let (end, closed) = quoted_end(bytes, offset, mark);
        let inner = &text[offset..end];
        let after = if closed { end + 1 } else { end };
        let skip = inner.is_empty()
            || ui_value(inner)
            || VERSION.is_match(inner)
            || text[boundary..].starts_with("type ")
            || text
                .get(after..)
                .is_some_and(|tail| tail.trim_start().starts_with('|'))
            || preceded_by_type_keyword(&text[..boundary]);
        if skip {
            continue;
        }
        output.push_str(&text[scanned..offset]);
        output.push_str(REDACTION_MASK);
        output.push(char::from(mark));
        scanned = after;
    }
    output.push_str(&text[scanned..]);
    output
}

fn preceded_by_type_keyword(before: &str) -> bool {
    let window_start = before.len().saturating_sub(16);
    let mut start = window_start;
    while start < before.len() && !before.is_char_boundary(start) {
        start += 1;
    }
    let slice = &before[start..];
    let trimmed = slice.trim_end();
    if trimmed.len() == slice.len() {
        return false;
    }
    let Some(prefix) = trimmed.strip_suffix("type") else {
        return false;
    };
    prefix.chars().next_back().is_none_or(|c| !word(c))
}

fn quoted_end(bytes: &[u8], start: usize, quote: u8) -> (usize, bool) {
    let mut escaped = false;
    for (offset, byte) in bytes.iter().copied().enumerate().skip(start) {
        if !escaped && byte == quote {
            return (offset, true);
        }
        if byte == b'\n' || byte == b'\r' {
            return (offset, false);
        }
        escaped = !escaped && byte == b'\\';
    }
    (bytes.len(), false)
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
