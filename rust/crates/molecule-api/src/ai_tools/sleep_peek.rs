//! Detection of commands opening with a leading `sleep >= MIN_PEEK_SLEEP_SECONDS`.

use serde::{Deserialize, Serialize};

use super::command_position::{duration_seconds, is_ascii_whitespace, located_command_segments};

/// Shortest leading sleep dropped by `exec_command` (in seconds).
pub const MIN_PEEK_SLEEP_SECONDS: f64 = 5.0;

/// Leading `sleep` statement a command opens with, and the command that follows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeadingSleep {
    /// Total duration the statement would have slept (GNU sleep sums its operands).
    pub seconds: f64,
    /// Remaining command after the leading sleep, trimmed (`""` if sleep was the whole command).
    pub rest: String,
}

/// Returns the leading `sleep` of `command` when its first statement is `sleep` asking for
/// at least [`MIN_PEEK_SLEEP_SECONDS`], and it is not feeding a pipeline (`|`).
pub fn leading_sleep_peek(command: &str) -> Option<LeadingSleep> {
    let first = located_command_segments(command).into_iter().next()?;
    let start = first.start?;
    let segment = first.segment?;
    if segment.program != "sleep" {
        return None;
    }
    let mut seconds = 0.0;
    for arg in &segment.args {
        let part = duration_seconds(arg)?;
        seconds += part;
    }
    if seconds < MIN_PEEK_SLEEP_SECONDS {
        return None;
    }
    let bytes = command.as_bytes();
    let mut end = bytes.len();
    for (i, &b) in bytes.iter().enumerate().skip(start) {
        if b == b'|' {
            return None;
        }
        if b == b';' || b == b'\n' || b == b'&' {
            end = i;
            break;
        }
    }
    let mut at = end;
    while at < bytes.len()
        && (bytes[at] == b';' || bytes[at] == b'&' || is_ascii_whitespace(bytes[at]))
    {
        at += 1;
    }
    Some(LeadingSleep {
        seconds,
        rest: command[at..].trim().to_string(),
    })
}
