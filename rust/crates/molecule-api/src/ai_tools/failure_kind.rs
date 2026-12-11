//! Failure layer classification (`connection` vs `status` vs `assertion`) and bounded failure text.

use std::{collections::BTreeSet, sync::LazyLock};

use regex_lite::Regex;
use serde::{Deserialize, Serialize};

/// The layer a test failure came from.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RunFailureKind {
    Connection,
    Status,
    Assertion,
}

/// What the transport did when a request never received an answer.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionFailureKind {
    Timeout,
    Refused,
    Reset,
    Dns,
    Tls,
    Empty,
}

/// One failure classified by the layer that failed.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunFailureClass {
    pub kind: RunFailureKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection: Option<ConnectionFailureKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
}

static CONNECTION_PATTERNS: LazyLock<Vec<(ConnectionFailureKind, Regex)>> = LazyLock::new(|| {
    vec![
        (
            ConnectionFailureKind::Empty,
            Regex::new(r"\(\s*52\)\s*Empty reply from server").unwrap(),
        ),
        (
            ConnectionFailureKind::Timeout,
            Regex::new(r"\(\s*28\)\s*Operation timed out|Operation timed out after \d+").unwrap(),
        ),
        (
            ConnectionFailureKind::Dns,
            Regex::new(r"\(\s*6\)\s*Could not resolve host|Could not resolve host").unwrap(),
        ),
        (
            ConnectionFailureKind::Tls,
            Regex::new(r"(?i)\(\s*(?:35|51|58|59|60|77|83|90|91)\)\s|SSL connect error|SSL certificate problem|self[- ]signed certificate|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED").unwrap(),
        ),
        (
            ConnectionFailureKind::Refused,
            Regex::new(r"\(\s*7\)\s*(?:Failed to connect|Couldn't connect)|Failed to connect to\s|Couldn't connect to server").unwrap(),
        ),
        (
            ConnectionFailureKind::Reset,
            Regex::new(r"\(\s*5[56]\)\s*(?:Recv|Send) failure|Connection reset by peer|socket hang up").unwrap(),
        ),
        (
            ConnectionFailureKind::Timeout,
            Regex::new(r"net::ERR_(?:CONNECTION_)?TIMED_OUT|\bETIMEDOUT\b").unwrap(),
        ),
        (
            ConnectionFailureKind::Dns,
            Regex::new(r"net::ERR_NAME_(?:NOT_RESOLVED|RESOLUTION_FAILED)|\bENOTFOUND\b|\bEAI_AGAIN\b").unwrap(),
        ),
        (
            ConnectionFailureKind::Refused,
            Regex::new(r"net::ERR_CONNECTION_REFUSED|\bECONNREFUSED\b").unwrap(),
        ),
        (
            ConnectionFailureKind::Empty,
            Regex::new(r"net::ERR_EMPTY_RESPONSE").unwrap(),
        ),
        (
            ConnectionFailureKind::Reset,
            Regex::new(r"net::ERR_CONNECTION_(?:RESET|CLOSED|ABORTED)|\bECONNRESET\b").unwrap(),
        ),
        (
            ConnectionFailureKind::Tls,
            Regex::new(r"(?i)net::ERR_(?:CERT|SSL|BAD_SSL)\w*").unwrap(),
        ),
    ]
});

static STATUS_FAILURE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*error:\s*Assert status code\b|actual value is <\d{3}>|\bHTTP(?:/[\d.]+)?\s+[1-5]\d{2}\b|Expected[: ]+[1-5]\d{2}\b|\.status\(\)").unwrap()
});

static ASSERTION_FAILURE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*error:\s*Assert\b|\bAssertionError\b|\bexpect\(|\bExpected[: ]|\bReceived[: ]|\bjsonpath\b|^\s*Error:").unwrap()
});

static HURL_AT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)-->\s+(\S+?):(\d+)(?::\d+)?\s*$").unwrap());

static SPEC_AT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"([\w./~-]+\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)(?::\d+)?").unwrap()
});

static WAITED_MS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"Operation timed out after (\d+) milliseconds").unwrap());

static WAITED_PW_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bTimeout (\d+)ms exceeded").unwrap());

static ANSI_TERM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").unwrap());

static BOUNDED_GROUPS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        Regex::new(r"\b(?:\w*Error|AssertionError):").unwrap(),
        Regex::new(r"^\s*Locator:").unwrap(),
        Regex::new(r"^\s*[-+]?\s*Expected\b").unwrap(),
        Regex::new(r"^\s*[-+]?\s*Received\b").unwrap(),
        Regex::new(r"^\s*(?:- )?waiting for\b").unwrap(),
    ]
});

fn failure_location(text: &str) -> Option<String> {
    if let Some(caps) = HURL_AT_RE.captures(text) {
        return Some(format!("{}:{}", &caps[1], &caps[2]));
    }
    SPEC_AT_RE
        .captures(text)
        .map(|caps| format!("{}:{}", &caps[1], &caps[2]))
}

fn waited_seconds(text: &str) -> Option<u64> {
    if let Some(caps) = WAITED_MS_RE.captures(text)
        && let Ok(ms) = caps[1].parse::<f64>()
    {
        return Some((ms / 1000.0).round() as u64);
    }
    for caps in WAITED_PW_RE.captures_iter(text) {
        let Some(m) = caps.get(0) else { continue };
        let before = &text[..m.start()];
        if before.ends_with("Test ") {
            continue;
        }
        if let Ok(ms) = caps[1].parse::<f64>() {
            return Some((ms / 1000.0).round() as u64);
        }
    }
    None
}

/// Classify one runner failure block by layer (`connection`, `status`, or `assertion`).
pub fn classify_run_failure(text: &str) -> Option<RunFailureClass> {
    if text.trim().is_empty() {
        return None;
    }
    for (connection, pattern) in CONNECTION_PATTERNS.iter() {
        if pattern.is_match(text) {
            return Some(RunFailureClass {
                kind: RunFailureKind::Connection,
                connection: Some(*connection),
                seconds: waited_seconds(text),
                at: failure_location(text),
            });
        }
    }
    let kind = if STATUS_FAILURE_RE.is_match(text) {
        RunFailureKind::Status
    } else if ASSERTION_FAILURE_RE.is_match(text) {
        RunFailureKind::Assertion
    } else {
        return None;
    };
    Some(RunFailureClass {
        kind,
        connection: None,
        seconds: None,
        at: failure_location(text),
    })
}

/// Return true when there is at least one failure and every failure is a `connection` error.
pub fn all_connection_failures(failures: &[Option<RunFailureClass>]) -> bool {
    !failures.is_empty()
        && failures.iter().all(|entry| {
            entry
                .as_ref()
                .is_some_and(|f| f.kind == RunFailureKind::Connection)
        })
}

/// Compact one failure's diagnostic text while preserving error, locator, expected/received lines.
pub fn bounded_failure_text(text: &str, limit: usize) -> String {
    let plain = ANSI_TERM_RE.replace_all(text, "");
    if plain.chars().count() <= limit {
        return plain.into_owned();
    }
    const NOTICE: &str = "\n… [failure details truncated]";
    let notice_chars = NOTICE.chars().count();
    let lines: Vec<&str> = plain.split('\n').collect();
    let mut selected = BTreeSet::new();
    for pattern in BOUNDED_GROUPS.iter() {
        if let Some((idx, _)) = lines.iter().enumerate().find(|(_, l)| pattern.is_match(l)) {
            selected.insert(idx);
        }
    }
    let count = selected.len().max(1);
    let line_limit = limit
        .saturating_sub(notice_chars)
        .checked_div(count)
        .unwrap_or(1)
        .saturating_sub(1)
        .max(1);

    let critical_lines: Vec<String> = selected
        .iter()
        .map(|&idx| {
            let line = lines[idx];
            if line.chars().count() <= line_limit {
                line.to_owned()
            } else {
                let prefix: String = line.chars().take(line_limit.saturating_sub(1)).collect();
                format!("{prefix}…")
            }
        })
        .collect();
    let critical = critical_lines.join("\n");
    let critical_chars = critical.chars().count();
    let room = limit.saturating_sub(critical_chars + notice_chars + 1);
    let context_all: String = lines
        .iter()
        .enumerate()
        .filter(|(idx, _)| !selected.contains(idx))
        .map(|(_, l)| *l)
        .collect::<Vec<_>>()
        .join("\n");
    let context: String = context_all.trim().chars().take(room).collect();
    if context.is_empty() {
        format!("{critical}{NOTICE}")
    } else {
        format!("{critical}\n{context}{NOTICE}")
    }
}
