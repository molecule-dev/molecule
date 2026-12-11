//! Detection and runaway messaging for inline local-file interpreter scripts.

use std::sync::LazyLock;

use regex_lite::Regex;

use super::command_position::{CommandSegment, command_segments};
use super::server_command::starts_server_program;
use super::utilities::is_suite_run_command;

/// Short foreground budget for inline interpreter programs that only read/write local files.
pub const INLINE_SCRIPT_BUDGET_MS: u64 = 20_000;

const INLINE_INTERPRETERS: &[&str] = &["python", "node", "nodejs", "perl", "ruby", "php"];

const LOCAL_UTILITIES: &[&str] = &[
    "cat", "cd", "cp", "echo", "grep", "head", "ls", "mkdir", "mv", "rm", "sort", "tail", "test",
    "wc",
];

static PYTHON_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^python(?:3(?:\.\d+)?)?$").expect("valid regex"));
static INLINE_FLAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:-[A-Za-z]*[ce]|--(?:eval|print)(?:=|$))").expect("valid regex")
});
static HEREDOC_ARG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^<<-?\s*['"]?[A-Za-z_]"#).expect("valid regex"));
static EXTERNAL_EFFECT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(?:curl|wget|aria2c|rsync|scp|sftp|ftp|ssh|urllib3?|httpx|aiohttp|axios|requests|fetch|XMLHttpRequest|socket|net\.connect|https?://|npm|npx|pnpm|yarn|bun|pip3?|conda|cargo|gem|composer|playwright|vitest|jest|hurl|vite|tsc|webpack|esbuild|rollup|docker|cmake|gradle|mvn|make|subprocess|Popen|child_process|execSync|spawnSync|git|psql|mysql|mongosh?|redis-cli|sqlite3)\b|\bos\.system\b|\b(?:http\.server|flask|fastapi|uvicorn|gunicorn)\b|/dev/(?:tcp|udp)",
    )
    .expect("valid regex")
});

fn inline_program(segment: &CommandSegment) -> Option<String> {
    let name = segment
        .program
        .rsplit('/')
        .next()
        .unwrap_or(&segment.program);
    if !PYTHON_RE.is_match(name) && !INLINE_INTERPRETERS.contains(&name) {
        return None;
    }
    let is_inline = segment.args.iter().any(|arg| {
        let b = arg.as_bytes();
        let unq = if b.len() >= 2
            && ((b[0] == b'"' && b[b.len() - 1] == b'"')
                || (b[0] == b'\'' && b[b.len() - 1] == b'\''))
        {
            &arg[1..arg.len() - 1]
        } else {
            arg.as_str()
        };
        unq == "-" || HEREDOC_ARG_RE.is_match(unq) || INLINE_FLAG_RE.is_match(unq)
    });
    is_inline.then(|| name.to_string())
}

/// Returns the interpreter name (`"python3"`, `"node"`, ...) when `command` is proven to consist
/// exclusively of local-file inline interpreter scripts and plain local utilities, otherwise `None`.
pub fn inline_local_script_command(command: &str) -> Option<String> {
    if command.trim().is_empty() {
        return None;
    }
    if EXTERNAL_EFFECT_RE.is_match(command) {
        return None;
    }
    if is_suite_run_command(command) || starts_server_program(command) {
        return None;
    }
    let mut interpreter: Option<String> = None;
    for segment in command_segments(command) {
        if let Some(inline) = inline_program(&segment) {
            if interpreter.is_none() {
                interpreter = Some(inline);
            }
            continue;
        }
        if !LOCAL_UTILITIES.contains(&segment.program.as_str()) {
            return None;
        }
    }
    interpreter
}

/// Formats the runaway sentence for a local inline interpreter script cut at its short budget.
pub fn inline_script_runaway_sentence(interpreter: &str, seconds: u64) -> String {
    format!(
        "{interpreter} ran {seconds} s without finishing on a local text transform — that is a \
runaway (e.g. regex backtracking on a large file), not slow work; do not move it to the \
background. Rewrite the transform (a non-backtracking pattern, or a plain string split), \
or check whether the step is needed at all."
    )
}
