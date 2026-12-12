//! Foreground server-launch and standalone browser-probe detection and refusals.

use std::future::Future;
use std::sync::LazyLock;

use fancy_regex::Regex as FancyRegex;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};

use super::browser_probe::{ForegroundBrowserProbe, standalone_browser_leak};
use super::command_position::{CommandSegment, command_segments};
use super::suite_overlap::without_heredocs;

/// A background launch: a single `&` (not `&&`, not `2>&1`) or `nohup`/`setsid`.
pub static BACKGROUNDED: LazyLock<FancyRegex> = LazyLock::new(|| {
    FancyRegex::new(r"(?:^|[^&>])&(?!&|>)|\b(?:nohup|setsid)\b").expect("valid regex")
});

/// A program/script pattern that starts a long-running server.
pub static SERVER_PROGRAM: LazyLock<FancyRegex> = LazyLock::new(|| {
    FancyRegex::new(
        r"\bserver\.[cm]?[jt]s\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|dev|serve|preview)\b|\bvite\s+(?:preview|dev|serve)\b|\bvite(?![.\w-])(?!\s+(?:build|optimize)\b)|\bnext\s+(?:start|dev)\b|\b(?:uvicorn|gunicorn)\b|\bflask\s+run\b|\bpython\d?\s+-m\s+http\.server\b",
    )
    .expect("valid regex")
});

/// Over-budget advice when a foreground command was recognised as a server start.
pub const SERVER_OVER_BUDGET_ADVICE: &str = "A server is not a bigger unit to split: it never exits, so stopped here it reports nothing. \
Start it with `run_in_background: true` (it keeps serving and hands back a task id to \
`wait_for_task`), or probe the API already running on :4000.";

const SCRIPT_RUNNERS: &[&str] = &["bun", "deno", "node", "nodejs", "tsx", "ts-node"];

const SERVER_PROGRAMS: &[&str] = &[
    "bun", "deno", "flask", "gunicorn", "next", "node", "nodejs", "python", "python3", "tsx",
    "ts-node", "uvicorn", "vite",
];

static SCRIPT_FILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(?:[cm]?[jt]s|tsx)$").expect("valid regex"));
static TEST_FILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|/)__tests__/|\.(?:test|spec)\.[cm]?[jt]sx?$").expect("valid regex")
});
static SERVE_SCRIPTS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:start|dev|serve|preview)$").expect("valid regex"));
static TEST_RUNNERS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:hurl|jest|mocha|playwright|vitest)$").expect("valid regex"));
static STARTS_LISTENING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(?:server|app)\.listen\s*\(").expect("valid regex"));
static NODE_INLINE_FLAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:-[A-Za-z]*[ep]|--(?:eval|print)(?:=|$))").expect("valid regex")
});
static PYTHON_INLINE_FLAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^-[A-Za-z]*c$").expect("valid regex"));
static PYTHON_PROG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^python(?:3(?:\.\d+)?)?$").expect("valid regex"));
static NODE_PROG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^node(?:js)?$").expect("valid regex"));
static PKG_MANAGER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:npm|pnpm|yarn|bun)$").expect("valid regex"));
static NODE_CHECK_FLAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:-c|--check)$").expect("valid regex"));
static NODE_EXECUTION_FLAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?:-r(?:.|$)|--require(?:=|$)|--import(?:=|$)|--experimental-loader(?:=|$)|--loader(?:=|$))",
    )
    .expect("valid regex")
});

/// A foreground command that starts a server, as the refusal names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundServer {
    pub program: String,
}

fn bare(word: &str) -> &str {
    let b = word.as_bytes();
    if b.len() >= 2
        && ((b[0] == b'\'' && b[b.len() - 1] == b'\'') || (b[0] == b'"' && b[b.len() - 1] == b'"'))
    {
        &word[1..word.len() - 1]
    } else {
        word
    }
}

fn is_inline_program(segment: &CommandSegment) -> bool {
    let flag = if PYTHON_PROG_RE.is_match(&segment.program) {
        &*PYTHON_INLINE_FLAG_RE
    } else {
        &*NODE_INLINE_FLAG_RE
    };
    segment.args.iter().any(|word| {
        let arg = bare(word);
        arg == "-" || flag.is_match(arg)
    })
}

fn is_node_syntax_check(segment: &CommandSegment) -> bool {
    if !NODE_PROG_RE.is_match(&segment.program) {
        return false;
    }
    let mut check = false;
    for arg in &segment.args {
        let word = bare(arg);
        if word == "--" || !word.starts_with('-') {
            return check;
        }
        if NODE_EXECUTION_FLAG_RE.is_match(word) {
            return false;
        }
        if NODE_CHECK_FLAG_RE.is_match(word) {
            check = true;
        }
    }
    false
}

fn runs_server_program(segment: &CommandSegment) -> bool {
    if TEST_RUNNERS_RE.is_match(&segment.program) {
        return false;
    }
    if PKG_MANAGER_RE.is_match(&segment.program) {
        let words: Vec<&str> = segment.args.iter().map(|w| bare(w)).collect();
        let script = if words.first().copied() == Some("run") {
            words.get(1).copied()
        } else {
            words.first().copied()
        };
        if script.is_some_and(|s| SERVE_SCRIPTS_RE.is_match(s)) {
            return true;
        }
    }
    if !SERVER_PROGRAMS.contains(&segment.program.as_str()) {
        return false;
    }
    if is_inline_program(segment) || is_node_syntax_check(segment) {
        return false;
    }
    SERVER_PROGRAM.is_match(&segment.text).unwrap_or(false)
}

fn script_path(segment: &CommandSegment) -> Option<&str> {
    if !SCRIPT_RUNNERS.contains(&segment.program.as_str()) {
        return None;
    }
    if is_inline_program(segment) || is_node_syntax_check(segment) {
        return None;
    }
    for arg in &segment.args {
        let word = bare(arg);
        if word.starts_with('-') {
            continue;
        }
        if SCRIPT_FILE_RE.is_match(word) && !TEST_FILE_RE.is_match(word) {
            return Some(word);
        }
    }
    None
}

/// Whether a command, read from its text alone, starts a foreground server.
pub fn starts_server_program(command: &str) -> bool {
    let text = without_heredocs(command);
    if BACKGROUNDED.is_match(&text).unwrap_or(false) {
        return false;
    }
    command_segments(&text).iter().any(runs_server_program)
}

/// Detects a foreground server command, reading referenced script files best-effort.
pub async fn foreground_server_command<F, Fut, E>(
    command: &str,
    mut read_script: F,
) -> Option<ForegroundServer>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<String, E>>,
{
    let text = without_heredocs(command);
    if BACKGROUNDED.is_match(&text).unwrap_or(false) {
        return None;
    }
    for segment in command_segments(&text) {
        if runs_server_program(&segment) {
            return Some(ForegroundServer {
                program: segment.program,
            });
        }
        let Some(script) = script_path(&segment) else {
            continue;
        };
        let Ok(source) = read_script(script.to_string()).await else {
            continue;
        };
        if SERVER_PROGRAM.is_match(&source).unwrap_or(false)
            || STARTS_LISTENING_RE.is_match(&source)
        {
            return Some(ForegroundServer {
                program: format!("{} {script}", segment.program),
            });
        }
    }
    None
}

/// Detects a foreground command directly running a standalone script that launches a browser
/// without closing it.
pub async fn foreground_browser_probe<F, Fut, E>(
    command: &str,
    mut read_script: F,
) -> Option<ForegroundBrowserProbe>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<String, E>>,
{
    let text = without_heredocs(command);
    if BACKGROUNDED.is_match(&text).unwrap_or(false) {
        return None;
    }
    for segment in command_segments(&text) {
        let Some(script) = script_path(&segment) else {
            continue;
        };
        let Ok(source) = read_script(script.to_string()).await else {
            continue;
        };
        if let Some(leak) = standalone_browser_leak(&source) {
            return Some(ForegroundBrowserProbe {
                variable: leak.variable,
                script: script.to_string(),
            });
        }
    }
    None
}

/// Formats the refusal sentence for a foreground command that starts a server.
pub fn server_command_refusal(server: &ForegroundServer, budget_seconds: u64) -> String {
    format!(
        "`{}` starts a server, and a server never exits: run in the foreground it \
would hold this tool for its whole {budget_seconds} s budget and return nothing. Start it \
with `run_in_background: true` and collect it with `wait_for_task`, or probe the API already \
running on :4000 with a command that finishes.",
        server.program
    )
}
