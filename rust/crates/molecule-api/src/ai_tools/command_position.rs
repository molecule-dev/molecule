//! Shell command parser that locates statements, pipeline stages, wrapper prefixes,
//! timeouts, env assignments, redirections, and command substitutions in command position.

use std::sync::LazyLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};

/// One statement or pipeline stage of a shell command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandSegment {
    pub program: String,
    pub args: Vec<String>,
    pub text: String,
    pub timeout_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub repeated: bool,
}

/// One command a shell command executes at any depth (including inside `$()` / backticks).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutedCommand {
    pub program: String,
    pub args: Vec<String>,
    pub text: String,
}

/// One statement (including assignment-only statements) with source offsets and bindings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocatedCommandSegment {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shell_scope: Vec<String>,
    pub segment: Option<CommandSegment>,
    pub assignments: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_assignments: Option<Vec<String>>,
    pub start: Option<usize>,
    pub assignment_offset: Option<usize>,
    pub end: Option<usize>,
    pub program_offset: Option<usize>,
    pub separator: String,
    pub terminator: String,
    pub redirect_target: Option<String>,
}

/// Where a statement's own text ends and whether it leaves an enclosing group open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatementBoundaryResult {
    pub text_end: usize,
    pub leaves_group_open: bool,
}

#[derive(Debug, Clone)]
struct ShellWordSpan {
    text: String,
    start: usize,
}

pub(crate) fn is_ascii_whitespace(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
}

fn is_shell_grouping_byte(b: u8) -> bool {
    matches!(b, b'(' | b')' | b'{' | b'}')
}

fn is_shell_grouping_word(s: &str) -> bool {
    s.len() == 1 && is_shell_grouping_byte(s.as_bytes()[0])
}

/// Returns the byte offset just past the single UTF-8 character starting at `at`.
fn next_char_end(bytes: &[u8], at: usize) -> usize {
    if at >= bytes.len() {
        return bytes.len();
    }
    let mut i = at + 1;
    while i < bytes.len() && (bytes[i] & 0xC0) == 0x80 {
        i += 1;
    }
    i
}

/// Advance past a backslash and the single character it escapes (UTF-8 safe).
fn skip_escaped(bytes: &[u8], at: usize) -> usize {
    if at + 1 >= bytes.len() {
        return bytes.len();
    }
    next_char_end(bytes, at + 1)
}

fn find_byte(bytes: &[u8], from: usize, needle: u8) -> Option<usize> {
    bytes[from..]
        .iter()
        .position(|&b| b == needle)
        .map(|rel| from + rel)
}

fn cp_single_quoted_end(bytes: &[u8], at: usize) -> usize {
    match find_byte(bytes, at + 1, b'\'') {
        Some(pos) => pos + 1,
        None => bytes.len(),
    }
}

fn cp_backtick_end(bytes: &[u8], at: usize) -> usize {
    let mut i = at + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i = skip_escaped(bytes, i);
            continue;
        }
        if bytes[i] == b'`' {
            return i + 1;
        }
        i += 1;
    }
    bytes.len()
}

fn cp_double_quoted_end(bytes: &[u8], at: usize) -> usize {
    let mut i = at + 1;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'\\' {
            i = skip_escaped(bytes, i);
            continue;
        }
        if ch == b'"' {
            return i + 1;
        }
        if ch == b'`' {
            i = cp_backtick_end(bytes, i);
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            i = cp_substitution_end(bytes, i + 2);
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            i = cp_parameter_end(bytes, i + 2);
            continue;
        }
        i += 1;
    }
    bytes.len()
}

fn cp_substitution_end(bytes: &[u8], at: usize) -> usize {
    let mut depth = 1usize;
    let mut i = at;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'#' && cp_comment_starts_at(bytes, i) {
            match find_byte(bytes, i, b'\n') {
                Some(nl) => {
                    i = nl;
                    continue;
                }
                None => return bytes.len(),
            }
        }
        if ch == b'\\' {
            i = skip_escaped(bytes, i);
            continue;
        }
        if ch == b'\'' {
            i = cp_single_quoted_end(bytes, i);
            continue;
        }
        if ch == b'"' {
            i = cp_double_quoted_end(bytes, i);
            continue;
        }
        if ch == b'`' {
            i = cp_backtick_end(bytes, i);
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            i = cp_substitution_end(bytes, i + 2);
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            i = cp_parameter_end(bytes, i + 2);
            continue;
        }
        if ch == b'(' {
            depth += 1;
        } else if ch == b')' {
            depth -= 1;
            if depth == 0 {
                return i + 1;
            }
        }
        i += 1;
    }
    bytes.len()
}

fn cp_parameter_end(bytes: &[u8], at: usize) -> usize {
    let mut depth = 1usize;
    let mut i = at;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'\\' {
            i = skip_escaped(bytes, i);
            continue;
        }
        if ch == b'\'' {
            i = cp_single_quoted_end(bytes, i);
            continue;
        }
        if ch == b'"' {
            i = cp_double_quoted_end(bytes, i);
            continue;
        }
        if ch == b'`' {
            i = cp_backtick_end(bytes, i);
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            i = cp_substitution_end(bytes, i + 2);
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            depth += 1;
            i += 2;
            continue;
        }
        if ch == b'}' {
            depth -= 1;
            if depth == 0 {
                return i + 1;
            }
        }
        i += 1;
    }
    bytes.len()
}

fn cp_shell_word_end(bytes: &[u8], at: usize) -> usize {
    let mut i = at;
    while i < bytes.len() {
        let ch = bytes[i];
        if is_ascii_whitespace(ch) || is_shell_grouping_byte(ch) {
            break;
        }
        if ch == b'\\' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                break;
            }
            i = skip_escaped(bytes, i);
            continue;
        }
        if ch == b'\'' {
            i = cp_single_quoted_end(bytes, i);
            continue;
        }
        if ch == b'"' {
            i = cp_double_quoted_end(bytes, i);
            continue;
        }
        if ch == b'`' {
            i = cp_backtick_end(bytes, i);
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            i = cp_substitution_end(bytes, i + 2);
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            i = cp_parameter_end(bytes, i + 2);
            continue;
        }
        if (ch == b'<' || ch == b'>') && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            i = cp_substitution_end(bytes, i + 2);
            continue;
        }
        i += 1;
    }
    i
}

fn cp_shell_word_spans(text: &str) -> Vec<ShellWordSpan> {
    let bytes = text.as_bytes();
    let mut words = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'\\' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            i += 2;
            continue;
        }
        if is_ascii_whitespace(ch) {
            i += 1;
            continue;
        }
        if is_shell_grouping_byte(ch) {
            words.push(ShellWordSpan {
                text: text[i..i + 1].to_string(),
                start: i,
            });
            i += 1;
            continue;
        }
        let end = cp_shell_word_end(bytes, i);
        words.push(ShellWordSpan {
            text: text[i..end].to_string(),
            start: i,
        });
        i = end;
    }
    words
}

fn cp_segment_word_spans(text: &str) -> Vec<ShellWordSpan> {
    let mut words: Vec<ShellWordSpan> = cp_shell_word_spans(text)
        .into_iter()
        .filter(|w| !is_shell_grouping_word(&w.text))
        .collect();
    if let Some(first) = words.first().cloned() {
        let bare = first.text.trim_start_matches(['(', '{']);
        if bare.is_empty() {
            words.remove(0);
        } else if bare.len() != first.text.len() {
            let delta = first.text.len() - bare.len();
            words[0] = ShellWordSpan {
                text: bare.to_string(),
                start: first.start + delta,
            };
        }
    }
    words
}

fn cp_segment_words(text: &str) -> Vec<String> {
    cp_segment_word_spans(text)
        .into_iter()
        .map(|s| s.text)
        .collect()
}

static CP_REDIRECT_WORD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)(?:&?\d+|-|[^\s;&|()<>]*)?$")
        .expect("valid regex")
});
static CP_REDIRECT_OPERATOR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)$").expect("valid regex"));
static CP_PLAYWRIGHT_CLI_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|/)node_modules/(?:\.bin/playwright|(?:playwright|@playwright/test)/cli\.(?:js|mjs|cjs))$")
        .expect("valid regex")
});
static CP_ENV_ASSIGNMENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*=").expect("valid regex"));
static CP_DURATION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d+(?:\.\d+)?)([smhd]?)$").expect("valid regex"));
static CP_SHELL_C_FLAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^-[A-Za-z]*c[A-Za-z]*$").expect("valid regex"));
static CP_DIGITS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d+$").expect("valid regex"));
static CP_CASE_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|\s)case\s").expect("valid regex"));
static CP_REDIRECT_TARGET_CORE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:&>|1?>>?)\s*('[^']*'|"[^"]*"|[^\s;&|]+)"#).expect("valid regex")
});

const CP_MAX_NESTING: usize = 3;
const CP_MAX_WRAPPERS: usize = 32;

fn is_compound_opener(s: &str) -> bool {
    matches!(
        s,
        "if" | "then" | "else" | "elif" | "while" | "until" | "do"
    )
}

fn is_loop_opener(s: &str) -> bool {
    matches!(s, "for" | "select" | "while" | "until")
}

fn cp_loops_opened(words: &[String]) -> usize {
    let mut opened = 0usize;
    for word in words {
        if is_loop_opener(word) {
            opened += 1;
            if word == "for" || word == "select" {
                break;
            }
            continue;
        }
        if word != "!" && !is_compound_opener(word) {
            break;
        }
    }
    opened
}

fn is_launcher(s: &str) -> bool {
    matches!(
        s,
        "command"
            | "doas"
            | "env"
            | "exec"
            | "ionice"
            | "nice"
            | "nohup"
            | "setsid"
            | "stdbuf"
            | "sudo"
            | "time"
            | "timeout"
    )
}

fn is_shell(s: &str) -> bool {
    matches!(s, "ash" | "bash" | "dash" | "ksh" | "sh" | "zsh")
}

fn is_node_value_flag(s: &str) -> bool {
    matches!(
        s,
        "-e" | "--eval"
            | "-p"
            | "--print"
            | "-r"
            | "--require"
            | "--import"
            | "--loader"
            | "--experimental-loader"
            | "--input-type"
            | "--conditions"
            | "--title"
    )
}

fn is_package_runner(s: &str) -> bool {
    matches!(s, "bunx" | "npx" | "pnpx")
}

fn is_package_runner_head(s: &str) -> bool {
    matches!(s, "bun" | "npm" | "pnpm" | "yarn")
}

fn is_package_runner_subcommand(s: &str) -> bool {
    matches!(s, "dlx" | "exec" | "x")
}

const CP_NPM_VALUE_FLAGS: &[&str] = &[
    "-c",
    "--call",
    "-p",
    "--package",
    "-w",
    "--workspace",
    "--prefix",
    "--registry",
    "--cache",
    "--userconfig",
    "--globalconfig",
    "--loglevel",
    "--logs-dir",
    "--script-shell",
    "--shell",
    "--tag",
    "--otp",
    "--scope",
    "--location",
    "--user-agent",
    "--which",
    "--viewer",
    "--proxy",
    "--https-proxy",
    "--cert",
    "--key",
    "--ca",
    "--cafile",
    "--editor",
    "--message",
    "--node-options",
    "--save-prefix",
    "--preid",
    "--access",
    "--also",
    "--audit-level",
    "--auth-type",
    "--before",
    "--browser",
    "--cidr",
    "--cpu",
    "--depth",
    "--expect-result-count",
    "--expect-results",
    "--install-strategy",
    "--libc",
    "--local-address",
    "--lockfile-version",
    "--only",
    "--os",
    "--pack-destination",
    "--provenance-file",
    "--replace-registry-host",
    "--sbom-format",
    "--sbom-type",
    "--searchexclude",
    "--searchopts",
    "--tag-version-prefix",
];

const CP_PNPM_DLX_VALUE_FLAGS: &[&str] = &["--allow-build", "--package", "--reporter"];
const CP_PNPM_EXEC_VALUE_FLAGS: &[&str] = &[
    "-C",
    "--dir",
    "--loglevel",
    "--resume-from",
    "--reporter",
    "--filter",
    "--filter-prod",
    "--changed-files-ignore-pattern",
    "--workspace-concurrency",
    "--prefix",
];
const CP_PKG_VALUE_FLAGS: &[&str] = &["-p", "--package"];

fn package_runner_value_flags(key: &str) -> &'static [&'static str] {
    match key {
        "npx" | "npm exec" | "npm x" => CP_NPM_VALUE_FLAGS,
        "bunx" | "bun x" | "yarn dlx" => CP_PKG_VALUE_FLAGS,
        "pnpx" | "pnpm dlx" | "pnpm x" => CP_PNPM_DLX_VALUE_FLAGS,
        "pnpm exec" => CP_PNPM_EXEC_VALUE_FLAGS,
        _ => &[],
    }
}

fn package_runner_call_flags(key: &str) -> &'static [&'static str] {
    match key {
        "npx" | "npm exec" | "npm x" => &["-c", "--call"],
        _ => &[],
    }
}

fn wrapper_value_flags(wrapper: &str) -> &'static [&'static str] {
    match wrapper {
        "env" => &["-S", "--split-string", "-u", "--unset", "-C", "--chdir"],
        "ionice" => &[
            "-c",
            "--class",
            "-n",
            "--classdata",
            "-p",
            "--pid",
            "-P",
            "--pgid",
            "-u",
            "--uid",
        ],
        "nice" => &["-n", "--adjustment"],
        "stdbuf" => &["-e", "-i", "-o"],
        "sudo" => &[
            "-C",
            "--chdir",
            "-g",
            "--group",
            "-p",
            "--prompt",
            "-r",
            "--role",
            "-t",
            "--type",
            "-u",
            "--user",
            "-U",
            "--other-user",
        ],
        "time" => &["-f", "--format", "-o", "--output"],
        "timeout" => &["-k", "--kill-after", "-s", "--signal"],
        _ => &[],
    }
}

/// Parses a `timeout` duration word (`280`, `20s`, `1m`, `1.5h`) to seconds.
pub fn duration_seconds(word: &str) -> Option<f64> {
    let caps = CP_DURATION_RE.captures(word)?;
    let num: f64 = caps.get(1)?.as_str().parse().ok()?;
    let scale = match caps.get(2).map(|m| m.as_str()).unwrap_or("") {
        "" | "s" => 1.0,
        "m" => 60.0,
        "h" => 3600.0,
        "d" => 86400.0,
        _ => return None,
    };
    let secs = num * scale;
    if secs.is_finite() { Some(secs) } else { None }
}

fn cp_unquoted(word: &str) -> &str {
    let s = word.strip_prefix(['\'', '"']).unwrap_or(word);
    s.strip_suffix(['\'', '"']).unwrap_or(s)
}

pub(crate) fn cp_unquoted_word(word: &str) -> &str {
    let b = word.as_bytes();
    if b.len() >= 2
        && ((b[0] == b'\'' && b[b.len() - 1] == b'\'') || (b[0] == b'"' && b[b.len() - 1] == b'"'))
    {
        &word[1..word.len() - 1]
    } else {
        word
    }
}

fn cp_program_name(word: &str) -> &str {
    let bare = cp_unquoted(word);
    if bare.starts_with('@') {
        return bare;
    }
    match bare.rfind('/') {
        Some(idx) => &bare[idx + 1..],
        None => bare,
    }
}

fn cp_node_script_runner(word: &str) -> Option<&'static str> {
    if CP_PLAYWRIGHT_CLI_RE.is_match(cp_unquoted(word)) {
        Some("playwright")
    } else {
        None
    }
}

fn cp_node_script_index(words: &[String], from: usize) -> Option<usize> {
    let mut at = from;
    for _ in 0..CP_MAX_WRAPPERS {
        if at >= words.len() {
            break;
        }
        let word = &words[at];
        if !word.starts_with('-') {
            return Some(at);
        }
        let flag = cp_unquoted(word);
        if flag == "--" {
            return (at + 1 < words.len()).then_some(at + 1);
        }
        if flag.contains('=') || !is_node_value_flag(flag) {
            at += 1;
        } else {
            at += 2;
        }
    }
    None
}

fn cp_flag_words(words: &[String], from: usize, wrapper: &str) -> usize {
    let with_value = wrapper_value_flags(wrapper);
    let mut count = 0usize;
    while from + count < words.len() && words[from + count].starts_with('-') {
        let flag = words[from + count].as_str();
        if !flag.contains('=') && with_value.contains(&flag) {
            count += 2;
        } else {
            count += 1;
        }
    }
    count
}

fn cp_package_runner_options(words: &[String], from: usize, key: &str) -> (usize, Option<String>) {
    let with_value = package_runner_value_flags(key);
    let call_flags = package_runner_call_flags(key);
    let mut count = 0usize;
    while from + count < words.len() {
        let word = words[from + count].as_str();
        if !word.starts_with('-') {
            break;
        }
        if word == "--" {
            return (count + 1, None);
        }
        let flag = cp_unquoted(word);
        if word.contains('=') {
            count += 1;
            continue;
        }
        if call_flags.contains(&flag) {
            let nested = words
                .get(from + count + 1)
                .map(|w| cp_unquoted(w).to_string());
            return (count + 2, nested);
        }
        if with_value.contains(&flag) {
            count += 2;
        } else {
            count += 1;
        }
    }
    (count, None)
}

fn cp_nested_command(words: &[String], from: usize) -> Option<String> {
    for i in from..words.len() {
        let word = words[i].as_str();
        if !word.starts_with('-') {
            return None;
        }
        if CP_SHELL_C_FLAG_RE.is_match(word) || word == "--command" {
            return words.get(i + 1).map(|w| cp_unquoted(w).to_string());
        }
    }
    None
}

struct CpCommandStartResult {
    at: usize,
    nested: Option<String>,
    timeout_seconds: Option<f64>,
    program: Option<String>,
    bound: Vec<String>,
    env_insert: Option<usize>,
    env_reset: bool,
}

fn cp_command_start(words: &[String]) -> CpCommandStartResult {
    let mut at = 0usize;
    let mut timeout_seconds: Option<f64> = None;
    let mut bound: Vec<String> = Vec::new();
    let mut env_insert: Option<usize> = None;
    let mut env_reset = false;
    for _ in 0..CP_MAX_WRAPPERS {
        if at >= words.len() {
            break;
        }
        let word = &words[at];
        if CP_ENV_ASSIGNMENT_RE.is_match(word) {
            bound.push(word.clone());
            at += 1;
            if env_insert.is_some() {
                env_insert = Some(at);
            }
            continue;
        }
        let name = cp_program_name(word);
        if name == "!" || (word == name && is_compound_opener(name) && bound.is_empty()) {
            at += 1;
            env_insert = Some(at);
            continue;
        }
        if is_shell(name) {
            if let Some(nested) = cp_nested_command(words, at + 1) {
                return CpCommandStartResult {
                    at,
                    nested: Some(nested),
                    timeout_seconds,
                    program: None,
                    bound,
                    env_insert,
                    env_reset,
                };
            }
            at += 1 + cp_flag_words(words, at + 1, name);
            continue;
        }
        if is_package_runner(name) {
            let (cnt, nested) = cp_package_runner_options(words, at + 1, name);
            if nested.is_some() {
                return CpCommandStartResult {
                    at,
                    nested,
                    timeout_seconds,
                    program: None,
                    bound,
                    env_insert,
                    env_reset,
                };
            }
            at += 1 + cnt;
            continue;
        }
        if is_package_runner_head(name)
            && at + 1 < words.len()
            && is_package_runner_subcommand(cp_unquoted(&words[at + 1]))
        {
            let sub = cp_unquoted(&words[at + 1]);
            let key = format!("{name} {sub}");
            let (cnt, nested) = cp_package_runner_options(words, at + 2, &key);
            if nested.is_some() {
                return CpCommandStartResult {
                    at,
                    nested,
                    timeout_seconds,
                    program: None,
                    bound,
                    env_insert,
                    env_reset,
                };
            }
            at += 2 + cnt;
            continue;
        }
        if name == "yarn" && at + 1 < words.len() && cp_unquoted(&words[at + 1]) == "playwright" {
            at += 1;
            continue;
        }
        if name == "node" {
            let script_idx = cp_node_script_index(words, at + 1);
            let runner = script_idx
                .and_then(|idx| words.get(idx))
                .and_then(|w| cp_node_script_runner(w));
            return match (script_idx, runner) {
                (Some(idx), Some(r)) => CpCommandStartResult {
                    at: idx,
                    nested: None,
                    timeout_seconds,
                    program: Some(r.to_string()),
                    bound,
                    env_insert,
                    env_reset,
                },
                _ => CpCommandStartResult {
                    at,
                    nested: None,
                    timeout_seconds,
                    program: None,
                    bound,
                    env_insert,
                    env_reset,
                },
            };
        }
        if !is_launcher(name) {
            return CpCommandStartResult {
                at,
                nested: None,
                timeout_seconds,
                program: None,
                bound,
                env_insert,
                env_reset,
            };
        }
        let from = at;
        at += 1 + cp_flag_words(words, at + 1, name);
        if name == "env" {
            env_insert = Some(at);
            let end_slice = at.min(words.len());
            if words[from + 1..end_slice]
                .iter()
                .any(|flag| flag == "-i" || flag == "--ignore-environment")
            {
                env_reset = true;
            }
        }
        if env_reset {
            bound.clear();
        }
        if name == "timeout" && at < words.len() {
            if let Some(secs) = duration_seconds(&words[at]) {
                timeout_seconds = Some(secs);
                at += 1;
            }
        }
    }
    CpCommandStartResult {
        at,
        nested: None,
        timeout_seconds,
        program: None,
        bound,
        env_insert,
        env_reset,
    }
}

fn cp_escaped_at(bytes: &[u8], mut at: usize) -> bool {
    let mut slashes = 0usize;
    while at > 0 && bytes[at - 1] == b'\\' {
        at -= 1;
        slashes += 1;
    }
    slashes % 2 == 1
}

fn cp_comment_starts_at(bytes: &[u8], at: usize) -> bool {
    if at >= bytes.len() || bytes[at] != b'#' {
        return false;
    }
    let mut before: isize = at as isize - 1;
    while before >= 0 && bytes[before as usize] == b'\n' && cp_escaped_at(bytes, before as usize) {
        before -= 2;
    }
    if before < 0 {
        return true;
    }
    let idx = before as usize;
    match bytes[idx] {
        b' ' | b'\t' | b'\n' | b';' | b'&' | b'|' | b'(' | b')' | b'<' | b'>' => {
            !cp_escaped_at(bytes, idx)
        }
        _ => false,
    }
}

fn cp_blank_heredoc_bodies(command: &str) -> String {
    if !command.contains("<<") {
        return command.to_string();
    }
    let src = command.as_bytes();
    let mut buf = src.to_vec();
    let blank = |buf: &mut Vec<u8>, from: usize, to: usize| {
        let to = to.min(buf.len());
        for byte in &mut buf[from..to] {
            if *byte != b'\n' {
                *byte = b' ';
            }
        }
    };

    struct Opener {
        delimiter: String,
        strip_tabs: bool,
    }

    let mut line_start = 0usize;
    while line_start < src.len() {
        let nl_abs = find_byte(src, line_start, b'\n');
        let line_end = nl_abs.unwrap_or(src.len());
        let mut openers: Vec<Opener> = Vec::new();
        let mut quote: u8 = 0;
        let mut i = line_start;
        while i < line_end {
            let ch = src[i];
            if ch == b'\\' && quote != b'\'' {
                i = skip_escaped(src, i).min(line_end);
                continue;
            }
            if quote != 0 {
                if ch == quote {
                    quote = 0;
                }
                i += 1;
                continue;
            }
            if ch == b'"' || ch == b'\'' {
                quote = ch;
                i += 1;
                continue;
            }
            if cp_comment_starts_at(src, i) {
                break;
            }
            if ch != b'<' || i + 1 >= line_end || src[i + 1] != b'<' {
                i += 1;
                continue;
            }
            if i + 2 < line_end && src[i + 2] == b'<' {
                i += 3;
                continue;
            }
            let mut at = i + 2;
            let strip_tabs = at < line_end && src[at] == b'-';
            if strip_tabs {
                at += 1;
            }
            while at < line_end && (src[at] == b' ' || src[at] == b'\t') {
                at += 1;
            }
            let delim: String;
            if at < line_end && (src[at] == b'"' || src[at] == b'\'') {
                let q = src[at];
                let word_end = src[at + 1..line_end]
                    .iter()
                    .position(|&b| b == q)
                    .map(|rel| at + 1 + rel)
                    .unwrap_or(line_end);
                delim = command[at + 1..word_end].to_string();
                at = (word_end + 1).min(line_end);
            } else {
                let mut word_end = at;
                while word_end < line_end && !is_ascii_whitespace(src[word_end]) {
                    word_end += 1;
                }
                delim = command[at..word_end].to_string();
                at = word_end;
            }
            if !delim.is_empty() {
                openers.push(Opener {
                    delimiter: delim,
                    strip_tabs,
                });
            }
            i = at;
        }
        if openers.is_empty() {
            match nl_abs {
                None => break,
                Some(nl) => {
                    line_start = nl + 1;
                    continue;
                }
            }
        }
        let mut cursor = match nl_abs {
            Some(nl) => nl + 1,
            None => src.len(),
        };
        for hd in openers {
            let mut body_end = src.len();
            let mut after = src.len();
            let mut from = cursor;
            while from < src.len() {
                let nl = find_byte(src, from, b'\n');
                let end_line = nl.unwrap_or(src.len());
                let line = &command[from..end_line];
                let compared = if hd.strip_tabs {
                    line.trim_start_matches('\t')
                } else {
                    line
                };
                if compared == hd.delimiter {
                    body_end = from;
                    after = match nl {
                        Some(pos) => pos + 1,
                        None => src.len(),
                    };
                    break;
                }
                match nl {
                    Some(pos) => from = pos + 1,
                    None => break,
                }
            }
            blank(&mut buf, cursor, body_end);
            blank(&mut buf, body_end, after);
            cursor = after;
        }
        line_start = cursor;
    }
    String::from_utf8(buf).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn cp_double_quote_end_raw(bytes: &[u8], at: usize) -> Option<usize> {
    let mut j = at + 1;
    while j < bytes.len() {
        if bytes[j] == b'\\' {
            j = skip_escaped(bytes, j);
            continue;
        }
        if bytes[j] == b'"' {
            return Some(j);
        }
        j += 1;
    }
    None
}

fn cp_arithmetic_command_end(bytes: &[u8], at: usize) -> Option<usize> {
    let mut depth = 2usize;
    let mut nested = 0usize;
    let mut j = at + 2;
    while j < bytes.len() {
        let ch = bytes[j];
        if ch == b'\\' {
            j = skip_escaped(bytes, j);
            continue;
        }
        if ch == b'\'' || ch == b'"' {
            let close_idx = if ch == b'\'' {
                find_byte(bytes, j + 1, b'\'')?
            } else {
                cp_double_quote_end_raw(bytes, j)?
            };
            j = close_idx + 1;
            continue;
        }
        if ch == b'$' && j + 1 < bytes.len() && (bytes[j + 1] == b'(' || bytes[j + 1] == b'{') {
            nested += 1;
            j += 2;
            continue;
        }
        if nested > 0 {
            if ch == b'(' || ch == b'{' {
                nested += 1;
            } else if ch == b')' || ch == b'}' {
                nested -= 1;
            }
            j += 1;
            continue;
        }
        if ch == b'\n' {
            return None;
        }
        if ch == b'(' {
            depth += 1;
        } else if ch == b')' {
            depth -= 1;
            if depth == 1 {
                if j + 1 < bytes.len() && bytes[j + 1] == b')' {
                    return Some(j + 1);
                }
                return None;
            }
        }
        j += 1;
    }
    None
}

struct CpSplitPart {
    text: String,
    start: usize,
    after: String,
    before: String,
    depths: Vec<i32>,
    arithmetic: bool,
}

#[derive(Clone, Copy)]
struct CpSpan {
    start: usize,
    end: usize,
}

struct CpSplitResult {
    parts: Vec<CpSplitPart>,
    substitutions: Vec<CpSpan>,
    subshells: Vec<CpSpan>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CpNesting {
    Single,
    Double,
    Sub,
    Param,
    Tick,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CaseMode {
    Pattern,
    Body,
}

struct CaseState {
    mode: CaseMode,
    depth: i32,
}

fn cp_split_command(command: &str) -> CpSplitResult {
    let source = cp_blank_heredoc_bodies(command);
    let bytes = source.as_bytes();

    struct RawPart {
        text: String,
        start: usize,
        after: String,
        depths: Vec<i32>,
        arithmetic: bool,
    }

    let mut parts: Vec<RawPart> = Vec::new();
    let mut arithmetic_end: Option<usize> = None;
    let mut arithmetic = false;
    let mut substitutions: Vec<CpSpan> = Vec::new();
    let mut subshells: Vec<CpSpan> = Vec::new();
    let mut subshell_opens: Vec<usize> = Vec::new();
    let mut sub_opens: Vec<Option<usize>> = Vec::new();
    let mut tick_opens: Vec<usize> = Vec::new();
    let mut buffer: Vec<u8> = Vec::new();
    let mut buffer_start = 0usize;
    let mut group_depth: i32 = 0;
    let mut depths: Vec<i32> = Vec::new();

    let put_bytes = |buf: &mut Vec<u8>, ds: &mut Vec<i32>, slice: &[u8], depth: i32| {
        buf.extend_from_slice(slice);
        ds.extend(std::iter::repeat_n(depth, slice.len()));
    };
    let end_part = |parts: &mut Vec<RawPart>,
                    buf: &mut Vec<u8>,
                    ds: &mut Vec<i32>,
                    buf_start: usize,
                    arith: &mut bool,
                    after: &str| {
        let text = String::from_utf8(std::mem::take(buf))
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
        parts.push(RawPart {
            text,
            start: buf_start,
            after: after.to_string(),
            depths: std::mem::take(ds),
            arithmetic: *arith,
        });
        *arith = false;
    };

    let mut stack: Vec<CpNesting> = Vec::new();
    let mut cases: Vec<CaseState> = Vec::new();

    let statement_words = |buf: &[u8]| -> Vec<String> {
        let s = String::from_utf8_lossy(buf);
        let mut words = cp_segment_words(s.trim());
        while let Some(first) = words.first() {
            if first == "!" || is_compound_opener(first) {
                words.remove(0);
            } else {
                break;
            }
        }
        words
    };

    let mut i = 0usize;
    while i < bytes.len() {
        let ch = bytes[i];
        let has_next = i + 1 < bytes.len();
        let next = if has_next { bytes[i + 1] } else { 0 };
        let top = stack.last().copied();

        if top == Some(CpNesting::Single) {
            put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], -1);
            if ch == b'\'' {
                stack.pop();
            }
            i += 1;
            continue;
        }
        if top != Some(CpNesting::Tick) && ch == b'`' {
            stack.push(CpNesting::Tick);
            tick_opens.push(i + 1);
            put_bytes(&mut buffer, &mut depths, b"`", -1);
            i += 1;
            continue;
        }
        if top == Some(CpNesting::Tick) {
            if ch == b'\\' && has_next {
                let end = skip_escaped(bytes, i);
                put_bytes(&mut buffer, &mut depths, &bytes[i..end], -1);
                i = end;
                continue;
            }
            if ch == b'`' {
                stack.pop();
                if let Some(opened) = tick_opens.pop() {
                    substitutions.push(CpSpan {
                        start: opened,
                        end: i,
                    });
                }
            }
            put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], -1);
            i += 1;
            continue;
        }
        if (top.is_none() || top == Some(CpNesting::Sub)) && cp_comment_starts_at(bytes, i) {
            let end_idx = find_byte(bytes, i, b'\n').unwrap_or(bytes.len());
            let spaces = vec![b' '; end_idx - i];
            put_bytes(&mut buffer, &mut depths, &spaces, -1);
            i = end_idx;
            continue;
        }
        if ch == b'$' && has_next && next == b'(' {
            stack.push(CpNesting::Sub);
            sub_opens.push(Some(i + 2));
            put_bytes(&mut buffer, &mut depths, b"$(", -1);
            i += 2;
            continue;
        }
        if ch == b'$' && has_next && next == b'{' {
            stack.push(CpNesting::Param);
            put_bytes(&mut buffer, &mut depths, b"${", -1);
            i += 2;
            continue;
        }
        if top == Some(CpNesting::Double) {
            if ch == b'"' {
                stack.pop();
                put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], -1);
                i += 1;
                continue;
            } else if ch == b'\\' && has_next {
                let end = skip_escaped(bytes, i);
                put_bytes(&mut buffer, &mut depths, &bytes[i..end], -1);
                i = end;
                continue;
            }
            put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], -1);
            i += 1;
            continue;
        }
        if ch == b'"' {
            stack.push(CpNesting::Double);
            put_bytes(&mut buffer, &mut depths, b"\"", -1);
            i += 1;
            continue;
        }
        if ch == b'\'' {
            stack.push(CpNesting::Single);
            put_bytes(&mut buffer, &mut depths, b"'", -1);
            i += 1;
            continue;
        }
        if ch == b'\\' && has_next {
            let end = skip_escaped(bytes, i);
            put_bytes(&mut buffer, &mut depths, &bytes[i..end], -1);
            i = end;
            continue;
        }
        if top == Some(CpNesting::Param) {
            if ch == b'}' {
                stack.pop();
            }
            put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], -1);
            i += 1;
            continue;
        }
        if top == Some(CpNesting::Sub) {
            if ch == b'(' {
                stack.push(CpNesting::Sub);
                sub_opens.push(None);
            } else if ch == b')' {
                stack.pop();
                if let Some(Some(opened)) = sub_opens.pop() {
                    substitutions.push(CpSpan {
                        start: opened,
                        end: i,
                    });
                }
            }
            put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], -1);
            i += 1;
            continue;
        }
        if let Some(a_end) = arithmetic_end {
            if i <= a_end {
                put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], -1);
                i += 1;
                continue;
            }
        }
        if ch == b'(' && has_next && next == b'(' && statement_words(&buffer).is_empty() {
            if let Some(close_idx) = cp_arithmetic_command_end(bytes, i) {
                arithmetic_end = Some(close_idx);
                arithmetic = true;
                put_bytes(&mut buffer, &mut depths, b"(", -1);
                i += 1;
                continue;
            }
        }

        let at_case = cases.last().is_some_and(|c| c.depth == group_depth);
        let boundary =
            is_ascii_whitespace(ch) || ch == b';' || ch == b'&' || ch == b'|' || ch == b')';
        if at_case && boundary && String::from_utf8_lossy(&buffer).trim() == "esac" {
            cases.pop();
        } else if at_case && cases.last().is_some_and(|c| c.mode == CaseMode::Pattern) {
            if ch == b')' {
                buffer.clear();
                depths.clear();
                buffer_start = i + 1;
                if let Some(c) = cases.last_mut() {
                    c.mode = CaseMode::Body;
                }
                i += 1;
                continue;
            }
            if ch == b'(' || ch == b'|' {
                put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], -1);
                i += 1;
                continue;
            }
        } else if at_case && ch == b';' && has_next && (next == b';' || next == b'&') {
            let mut op = source[i..i + 2].to_string();
            i += 1;
            if op == ";;" && i + 1 < bytes.len() && bytes[i + 1] == b'&' {
                op.push('&');
                i += 1;
            }
            end_part(
                &mut parts,
                &mut buffer,
                &mut depths,
                buffer_start,
                &mut arithmetic,
                &op,
            );
            buffer_start = i + 1;
            if let Some(c) = cases.last_mut() {
                c.mode = CaseMode::Pattern;
            }
            i += 1;
            continue;
        }
        if is_ascii_whitespace(ch) {
            let probe = format!("{} ", String::from_utf8_lossy(&buffer));
            if CP_CASE_WORD_RE.is_match(&probe) {
                let words = statement_words(&buffer);
                if words.len() == 3 && words[0] == "case" && words[2] == "in" {
                    end_part(
                        &mut parts,
                        &mut buffer,
                        &mut depths,
                        buffer_start,
                        &mut arithmetic,
                        ";",
                    );
                    buffer_start = i + 1;
                    cases.push(CaseState {
                        mode: CaseMode::Pattern,
                        depth: group_depth,
                    });
                    i += 1;
                    continue;
                }
                if ch == b'\n' && words.len() == 2 && words[0] == "case" {
                    put_bytes(&mut buffer, &mut depths, b" ", group_depth);
                    i += 1;
                    continue;
                }
            }
        }
        if ch == b'(' || ch == b'{' {
            if ch == b'(' {
                subshell_opens.push(i + 1);
            }
            put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], group_depth);
            group_depth += 1;
            i += 1;
            continue;
        }
        if ch == b')' || ch == b'}' {
            if ch == b')' {
                if let Some(s) = subshell_opens.pop() {
                    subshells.push(CpSpan { start: s, end: i });
                }
            }
            if group_depth > 0 {
                group_depth -= 1;
            }
            put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], group_depth);
            i += 1;
            continue;
        }
        if (ch == b'&' && has_next && next == b'&') || (ch == b'|' && has_next && next == b'|') {
            end_part(
                &mut parts,
                &mut buffer,
                &mut depths,
                buffer_start,
                &mut arithmetic,
                &source[i..i + 2],
            );
            i += 2;
            buffer_start = i;
            continue;
        }
        if ch == b';' || ch == b'|' || ch == b'\n' {
            end_part(
                &mut parts,
                &mut buffer,
                &mut depths,
                buffer_start,
                &mut arithmetic,
                &source[i..i + 1],
            );
            i += 1;
            buffer_start = i;
            continue;
        }
        if ch == b'&' && (i == 0 || bytes[i - 1] != b'>') && (!has_next || next != b'>') {
            end_part(
                &mut parts,
                &mut buffer,
                &mut depths,
                buffer_start,
                &mut arithmetic,
                "&",
            );
            i += 1;
            buffer_start = i;
            continue;
        }
        put_bytes(&mut buffer, &mut depths, &bytes[i..i + 1], group_depth);
        i += 1;
    }
    end_part(
        &mut parts,
        &mut buffer,
        &mut depths,
        buffer_start,
        &mut arithmetic,
        "",
    );

    let mut out = Vec::new();
    let mut last_after: Option<String> = None;
    for p in parts {
        let trimmed_left = p
            .text
            .trim_start_matches(|c: char| c.is_ascii() && is_ascii_whitespace(c as u8));
        let trim_start = p.text.len() - trimmed_left.len();
        let text =
            trimmed_left.trim_end_matches(|c: char| c.is_ascii() && is_ascii_whitespace(c as u8));
        if text.is_empty() {
            last_after = Some(p.after);
            continue;
        }
        let before = last_after.unwrap_or_default();
        out.push(CpSplitPart {
            text: text.to_string(),
            start: p.start + trim_start,
            after: p.after.clone(),
            before,
            depths: p.depths[trim_start..].to_vec(),
            arithmetic: p.arithmetic,
        });
        last_after = Some(p.after);
    }
    for s in subshell_opens {
        subshells.push(CpSpan {
            start: s,
            end: bytes.len(),
        });
    }
    CpSplitResult {
        parts: out,
        substitutions,
        subshells,
    }
}

/// Reports whether the outer shell's final statement ends with `&`.
pub fn ends_in_background(command: &str) -> bool {
    cp_split_command(command)
        .parts
        .last()
        .is_some_and(|p| p.after == "&")
}

fn cp_has_heredoc_operator(text: &str) -> bool {
    let b = text.as_bytes();
    for i in 0..b.len().saturating_sub(1) {
        if b[i] != b'<' || b[i + 1] != b'<' {
            continue;
        }
        if i > 0 && !is_ascii_whitespace(b[i - 1]) {
            continue;
        }
        if i + 2 < b.len() && b[i + 2] == b'<' {
            continue;
        }
        return true;
    }
    false
}

fn cp_redirect_target_of(
    text: &str,
    depths: &[i32],
    program: &str,
    args: &[String],
) -> Option<String> {
    if cp_has_heredoc_operator(text) {
        return None;
    }
    if program == "tee" {
        for arg in args {
            if !arg.starts_with('-') {
                return Some(cp_unquoted_word(arg).to_string());
            }
        }
        return None;
    }
    let bytes = text.as_bytes();
    let mut last: Option<String> = None;
    for caps in CP_REDIRECT_TARGET_CORE.captures_iter(text) {
        let Some(full) = caps.get(0) else {
            continue;
        };
        let Some(target) = caps.get(1) else {
            continue;
        };
        let start = full.start();
        if start > 0 {
            let prev = bytes[start - 1];
            if prev.is_ascii_digit() || prev == b'&' || prev == b'>' {
                continue;
            }
        }
        let depth = depths.get(start).copied().unwrap_or(0);
        if depth != 0 {
            continue;
        }
        let word = cp_unquoted_word(target.as_str());
        if word == "/dev/null" || word.starts_with('&') {
            continue;
        }
        last = Some(word.to_string());
    }
    last
}

fn cp_leading_assignments(text: &str) -> (Vec<String>, usize) {
    let bytes = text.as_bytes();
    let mut words = Vec::new();
    let mut at = 0usize;
    for _ in 0..CP_MAX_WRAPPERS {
        while at < bytes.len() {
            if bytes[at] == b'\\' && at + 1 < bytes.len() && bytes[at + 1] == b'\n' {
                at += 2;
                continue;
            }
            if !is_ascii_whitespace(bytes[at]) {
                break;
            }
            at += 1;
        }
        if at < bytes.len() && (bytes[at] == b'(' || bytes[at] == b'{') {
            at += 1;
            continue;
        }
        let word_end = cp_shell_word_end(bytes, at);
        let word = &text[at..word_end];
        if !CP_ENV_ASSIGNMENT_RE.is_match(word) {
            return (words, at);
        }
        words.push(word.to_string());
        at += word.len();
    }
    (words, at)
}

fn cp_without_redirects(words: &[String]) -> (Vec<String>, Vec<usize>) {
    let mut kept = Vec::new();
    let mut index = Vec::new();
    let mut i = 0usize;
    while i < words.len() {
        let word = &words[i];
        if CP_REDIRECT_OPERATOR_RE.is_match(word) {
            i += 2;
            continue;
        }
        if CP_REDIRECT_WORD_RE.is_match(word) {
            i += 1;
            continue;
        }
        kept.push(word.clone());
        index.push(i);
        i += 1;
    }
    (kept, index)
}

fn cp_last_launcher_index(words: &[String]) -> Option<usize> {
    (0..words.len())
        .rev()
        .find(|&i| is_launcher(cp_program_name(&words[i])))
}

fn cp_word_offset(text: &str, index: usize) -> Option<usize> {
    cp_segment_word_spans(text).get(index).map(|s| s.start)
}

fn cp_dedupe_strings(lists: &[&[String]]) -> Vec<String> {
    let mut out = Vec::new();
    for list in lists {
        for item in *list {
            if !out.contains(item) {
                out.push(item.clone());
            }
        }
    }
    out
}

fn cp_located_segments_of(command: &str, depth: usize) -> Vec<LocatedCommandSegment> {
    if depth > CP_MAX_NESTING {
        return Vec::new();
    }
    let mut out = Vec::new();
    let split = cp_split_command(command);
    let mut loops = 0usize;
    for part in split.parts {
        let words = cp_segment_words(&part.text);
        let start = cp_command_start(&words);
        loops += cp_loops_opened(&words);
        let repeated = loops > 0;
        if start.at < words.len() && words[start.at] == "done" && start.nested.is_none() {
            loops = loops.saturating_sub(1);
        }
        if part.arithmetic {
            continue;
        }
        let (leading_words, leading_end) = cp_leading_assignments(&part.text);
        let assignments = if start.env_reset {
            cp_dedupe_strings(&[&start.bound])
        } else {
            cp_dedupe_strings(&[&leading_words, &start.bound])
        };

        let p_start = part.start;
        let p_end = part.start + part.text.len();
        let mut assign_off = part.start + leading_end;
        if let Some(ins) = start.env_insert {
            if let Some(off) = cp_word_offset(&part.text, ins) {
                assign_off = part.start + off;
            }
        }
        let prog_off = if start.at < words.len() {
            Some(part.start + cp_word_offset(&part.text, start.at).unwrap_or(0))
        } else {
            None
        };
        let scope_at = if let Some(po) = prog_off {
            po
        } else if let Some(off) = cp_word_offset(&part.text, 0) {
            part.start + off
        } else {
            part.start
        };
        let mut matching_subshells: Vec<CpSpan> = split
            .subshells
            .iter()
            .copied()
            .filter(|s| s.start <= scope_at && scope_at < s.end)
            .collect();
        matching_subshells.sort_by_key(|s| s.start);
        let shell_scope: Vec<String> = matching_subshells
            .into_iter()
            .map(|s| format!("group:{}", s.start))
            .collect();

        let program = if start.at < words.len() {
            start
                .program
                .clone()
                .unwrap_or_else(|| cp_program_name(&words[start.at]).to_string())
        } else {
            String::new()
        };
        let args: Vec<String> = if start.at + 1 < words.len() {
            words[start.at + 1..].to_vec()
        } else {
            Vec::new()
        };
        let redirect_target = cp_redirect_target_of(&part.text, &part.depths, &program, &args);

        if let Some(nested) = start.nested {
            let inner = cp_located_segments_of(&nested, depth + 1);
            for (i, entry) in inner.into_iter().enumerate() {
                let seg = entry.segment.map(|mut s| {
                    if repeated {
                        s.repeated = true;
                    }
                    s
                });
                let mut nested_scope =
                    Vec::with_capacity(shell_scope.len() + 1 + entry.shell_scope.len());
                nested_scope.extend(shell_scope.iter().cloned());
                nested_scope.push(format!("shell:{}", part.start));
                nested_scope.extend(entry.shell_scope);

                let merged_assign = cp_dedupe_strings(&[&assignments, &entry.assignments]);
                let entry_source = entry.source_assignments.unwrap_or(entry.assignments);
                let mut src_assign = Vec::new();
                if i == 0 {
                    src_assign.extend(assignments.iter().cloned());
                }
                src_assign.extend(entry_source);

                let term = if part.after == "&" {
                    "&".to_string()
                } else {
                    entry.terminator
                };
                let redir = if i == 0 && entry.redirect_target.is_none() {
                    redirect_target.clone()
                } else {
                    entry.redirect_target
                };
                let sep = if i == 0 {
                    part.before.clone()
                } else {
                    entry.separator
                };
                out.push(LocatedCommandSegment {
                    shell_scope: nested_scope,
                    segment: seg,
                    assignments: merged_assign,
                    source_assignments: Some(src_assign),
                    start: None,
                    assignment_offset: None,
                    end: None,
                    program_offset: None,
                    separator: sep,
                    terminator: term,
                    redirect_target: redir,
                });
            }
            continue;
        }

        if start.at >= words.len() {
            if !assignments.is_empty() {
                out.push(LocatedCommandSegment {
                    shell_scope,
                    segment: None,
                    assignments,
                    source_assignments: None,
                    start: Some(p_start),
                    assignment_offset: Some(assign_off),
                    end: Some(p_end),
                    program_offset: None,
                    separator: part.before,
                    terminator: part.after,
                    redirect_target,
                });
            }
            continue;
        }

        let mut text_parts = Vec::with_capacity(1 + args.len());
        text_parts.push(program.clone());
        text_parts.extend(args.iter().cloned());
        out.push(LocatedCommandSegment {
            shell_scope,
            segment: Some(CommandSegment {
                program,
                args,
                text: text_parts.join(" "),
                timeout_seconds: start.timeout_seconds,
                repeated,
            }),
            assignments,
            source_assignments: None,
            start: Some(p_start),
            assignment_offset: Some(assign_off),
            end: Some(p_end),
            program_offset: prog_off,
            separator: part.before,
            terminator: part.after,
            redirect_target,
        });
    }
    out
}

/// Returns each statement or pipeline stage that runs a program, in source order.
pub fn command_segments(command: &str) -> Vec<CommandSegment> {
    cp_located_segments_of(command, 0)
        .into_iter()
        .filter_map(|e| e.segment)
        .collect()
}

/// Returns every statement (including assignment-only ones) with source offsets and bindings.
pub fn located_command_segments(command: &str) -> Vec<LocatedCommandSegment> {
    cp_located_segments_of(command, 0)
}

fn cp_executed_commands_of(command: &str, depth: usize) -> Vec<ExecutedCommand> {
    if depth > CP_MAX_NESTING {
        return Vec::new();
    }
    let mut out = Vec::new();
    let split = cp_split_command(command);
    for part in split.parts {
        if part.arithmetic {
            continue;
        }
        let words = cp_segment_words(&part.text);
        let (placed_words, placed_index) = cp_without_redirects(&words);
        let start = cp_command_start(&placed_words);
        if let Some(nested) = start.nested {
            out.extend(cp_executed_commands_of(&nested, depth + 1));
            continue;
        }
        let at = if start.at < placed_words.len() {
            start.at
        } else {
            match cp_last_launcher_index(&placed_words) {
                Some(idx) => idx,
                None => continue,
            }
        };
        if at >= placed_words.len() {
            continue;
        }
        let program = start
            .program
            .unwrap_or_else(|| cp_program_name(&placed_words[at]).to_string());
        if program.is_empty() {
            continue;
        }
        let orig_idx = placed_index.get(at).copied().unwrap_or(0);
        let args: Vec<String> = if orig_idx + 1 < words.len() {
            words[orig_idx + 1..].to_vec()
        } else {
            Vec::new()
        };
        let mut parts = Vec::with_capacity(1 + args.len());
        parts.push(program.clone());
        parts.extend(args.iter().cloned());
        out.push(ExecutedCommand {
            program,
            args,
            text: parts.join(" "),
        });
    }
    for sub in split.substitutions {
        if let Some(body) = command.get(sub.start..sub.end) {
            out.extend(cp_executed_commands_of(body, depth + 1));
        }
    }
    out
}

/// Returns direct executable `$(…)` or backtick bodies in source order.
pub fn command_substitutions(command: &str) -> Vec<String> {
    if command.trim().is_empty() {
        return Vec::new();
    }
    let mut subs = cp_split_command(command).substitutions;
    subs.sort_by(|a, b| a.start.cmp(&b.start).then_with(|| b.end.cmp(&a.end)));
    let mut bodies = Vec::new();
    let mut parent_end: Option<usize> = None;
    for s in subs {
        if parent_end.is_some_and(|pe| s.start < pe) {
            continue;
        }
        if let Some(body) = command.get(s.start..s.end) {
            bodies.push(body.to_string());
        }
        parent_end = Some(s.end);
    }
    bodies
}

/// Returns every command a shell command executes at any depth.
pub fn executed_commands(command: &str) -> Vec<ExecutedCommand> {
    if command.trim().is_empty() {
        return Vec::new();
    }
    cp_executed_commands_of(command, 0)
}

fn cp_substitution_depth(text: &str) -> (usize, usize) {
    let bytes = text.as_bytes();
    let mut parens = 0usize;
    let mut braces = 0usize;
    let mut quote: u8 = 0;
    let mut i = 0usize;
    while i < bytes.len() {
        let ch = bytes[i];
        if quote == b'\'' {
            if ch == b'\'' {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if ch == b'\\' {
            i = skip_escaped(bytes, i);
            continue;
        }
        if ch == b'\'' && quote == 0 {
            quote = b'\'';
            i += 1;
            continue;
        }
        if ch == b'"' {
            quote = if quote == b'"' { 0 } else { b'"' };
            i += 1;
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            parens += 1;
            i += 2;
            continue;
        }
        if ch == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            braces += 1;
            i += 2;
            continue;
        }
        if ch == b')' && parens > 0 {
            parens -= 1;
        } else if ch == b'}' && braces > 0 {
            braces -= 1;
        }
        i += 1;
    }
    (parens, braces)
}

/// Returns the byte offset just past a statement's last argument, stepping back over
/// trailing group closers and redirections.
pub fn statement_argument_end(command: &str, start: usize, end: usize) -> Option<usize> {
    if end > command.len()
        || end < start
        || !command.is_char_boundary(start)
        || !command.is_char_boundary(end)
    {
        return None;
    }
    let bytes = command.as_bytes();
    let mut at = end;
    loop {
        let mut cursor = at;
        while cursor > start && is_ascii_whitespace(bytes[cursor - 1]) {
            cursor -= 1;
        }
        if cursor <= start {
            at = cursor;
            break;
        }
        let closer = bytes[cursor - 1];
        if closer != b')' && closer != b'}' {
            at = cursor;
            break;
        }
        let (parens, braces) = cp_substitution_depth(&command[start..cursor - 1]);
        if (closer == b')' && parens > 0) || (closer == b'}' && braces > 0) {
            at = cursor;
            break;
        }
        at = cursor - 1;
    }

    struct IndexedWord {
        text: String,
        index: usize,
    }
    let mut words: Vec<IndexedWord> = cp_shell_word_spans(&command[start..at])
        .into_iter()
        .map(|w| IndexedWord {
            text: w.text,
            index: start + w.start,
        })
        .collect();

    while let Some(last) = words.last() {
        if is_shell_grouping_word(&last.text) || CP_REDIRECT_WORD_RE.is_match(&last.text) {
            at = last.index;
            words.pop();
            continue;
        }
        if words.len() >= 2 && CP_REDIRECT_OPERATOR_RE.is_match(&words[words.len() - 2].text) {
            at = words[words.len() - 2].index;
            words.truncate(words.len() - 2);
            if let Some(fd) = words.last() {
                if CP_DIGITS_RE.is_match(&fd.text) {
                    at = fd.index;
                    words.pop();
                }
            }
            continue;
        }
        break;
    }
    while at > start && is_ascii_whitespace(bytes[at - 1]) {
        at -= 1;
    }
    Some(at)
}

/// Returns where a statement's own text ends and whether it leaves an enclosing group open.
pub fn statement_boundary(
    command: &str,
    start: usize,
    end: usize,
) -> Option<StatementBoundaryResult> {
    if end > command.len() || end < start {
        return None;
    }
    let parts = cp_split_command(command).parts;
    let part = parts
        .iter()
        .find(|p| p.start == start && p.start + p.text.len() == end)?;
    if part.depths.is_empty() {
        return None;
    }
    let enclosing = part.depths[0];
    let mut at = part.text.len();
    while at > 0 {
        let d = part.depths[at - 1];
        if d < 0 || d >= enclosing {
            break;
        }
        at -= 1;
    }
    let text_bytes = part.text.as_bytes();
    while at > 0 && is_ascii_whitespace(text_bytes[at - 1]) {
        at -= 1;
    }
    let mut trailing = enclosing;
    let mut deepest = enclosing;
    for &d in &part.depths[..at] {
        if d < 0 {
            continue;
        }
        trailing = d;
        if d > deepest {
            deepest = d;
        }
    }
    Some(StatementBoundaryResult {
        text_end: start + at,
        leaves_group_open: deepest > enclosing && trailing > enclosing,
    })
}

/// Returns the largest non-repeated `timeout <N>` bound in `command`, or `None`.
pub fn command_timeout_seconds(command: &str) -> Option<f64> {
    let mut bound: Option<f64> = None;
    for seg in command_segments(command) {
        if seg.repeated {
            continue;
        }
        if let Some(secs) = seg.timeout_seconds {
            if bound.is_none_or(|b| secs > b) {
                bound = Some(secs);
            }
        }
    }
    bound
}

/// Removes `timeout <N>` wrappers from segments matching `which`, returning the rewritten
/// command and the largest lifted bound (or `None` if nothing changed).
pub fn without_timeout_wrapper<F>(command: &str, which: F) -> (String, Option<f64>)
where
    F: Fn(&CommandSegment) -> bool,
{
    if command.trim().is_empty() {
        return (command.to_string(), None);
    }
    struct Removal {
        start: usize,
        end: usize,
    }
    let mut removals: Vec<Removal> = Vec::new();
    let mut seconds: Option<f64> = None;
    let bytes = command.as_bytes();
    for located in cp_located_segments_of(command, 0) {
        let Some(seg) = located.segment else {
            continue;
        };
        if seg.timeout_seconds.is_none() {
            continue;
        }
        let (Some(start), Some(prog_off)) = (located.start, located.program_offset) else {
            continue;
        };
        if !which(&seg) {
            continue;
        }
        let Some(prefix) = command.get(start..prog_off) else {
            continue;
        };
        struct WordPos {
            text: String,
            start: usize,
            end: usize,
        }
        let words: Vec<WordPos> = cp_shell_word_spans(prefix)
            .into_iter()
            .map(|w| WordPos {
                start: start + w.start,
                end: start + w.start + w.text.len(),
                text: w.text,
            })
            .collect();
        let with_value = wrapper_value_flags("timeout");
        let mut i = 0usize;
        while i < words.len() {
            if cp_program_name(&words[i].text) != "timeout" {
                i += 1;
                continue;
            }
            let mut next = i + 1;
            while next < words.len() && words[next].text.starts_with('-') {
                let flag = cp_unquoted(&words[next].text);
                if !flag.contains('=') && with_value.contains(&flag) {
                    next += 2;
                } else {
                    next += 1;
                }
            }
            if next >= words.len() {
                i += 1;
                continue;
            }
            let dur_word = &words[next];
            let Some(bound) = duration_seconds(cp_unquoted(&dur_word.text)) else {
                i += 1;
                continue;
            };
            if seconds.is_none_or(|s| bound > s) {
                seconds = Some(bound);
            }
            let mut end = dur_word.end;
            while end < bytes.len() && is_ascii_whitespace(bytes[end]) {
                end += 1;
            }
            removals.push(Removal {
                start: words[i].start,
                end,
            });
            i = next + 1;
        }
    }
    if removals.is_empty() {
        return (command.to_string(), None);
    }
    removals.sort_by_key(|a| std::cmp::Reverse(a.start));
    let mut out = command.to_string();
    for r in removals {
        out.replace_range(r.start..r.end, "");
    }
    (out, seconds)
}

/// Reports whether any command segment's text matches `pattern`.
pub fn runs_in_command_position(command: &str, pattern: &Regex) -> bool {
    command_segments(command)
        .iter()
        .any(|seg| pattern.is_match(&seg.text))
}
