//! Shell utilities, source-printing/inspection classifiers, suite background-streaming
//! rewrites, command blocking, path resolution, glob expansion, line slicing, HTML
//! outlining, truncation, whitespace-tolerant replace, and fast parse checks.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::command_plan::{command_plan, logical_command_text};
use super::command_position::{
    CommandSegment, command_segments, cp_unquoted_word, executed_commands, is_ascii_whitespace,
    located_command_segments, statement_argument_end, statement_boundary, without_timeout_wrapper,
};
use super::failure_kind::bounded_failure_text;
use super::no_test_run::command_runs_no_tests;
use super::output_filter::is_output_only_filter;
use super::request_test_exclusions::{escape_regex_literal, request_scoped_command};
use super::suite_overlap::{DiagnosisRunContext, resolve_playwright_selection_paths};
use super::types::ExecResult;
use super::{shell_quote, strip_control_chars};

/// Playwright JSON reporter output environment variable name.
pub(crate) const PLAYWRIGHT_REPORT_ENV_NAME: &str = "PLAYWRIGHT_JSON_OUTPUT_FILE";

/// Playwright list-reporter env switch that prints failures inline as they fail.
pub const PLAYWRIGHT_FAILURES_INLINE_ENV: &str = "PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE";

/// Default size limits and search caps shared across the tool suite.
pub const MAX_READ_SIZE: usize = 5 * 1024 * 1024;
pub const MAX_WRITE_SIZE: usize = 10 * 1024 * 1024;
pub const MAX_OUTPUT_SIZE: usize = 100 * 1024;
pub const MAX_SEARCH_CONTEXT_LINES: usize = 40;
pub const MAX_BATCH_READ_FILES: usize = 25;
pub const MAX_READ_CALL_CHARS: usize = 60_000;
pub const READ_RESULT_ENVELOPE_CHARS: usize = 1_000;
pub const MAX_READ_RETURN_CHARS: usize = MAX_READ_CALL_CHARS - READ_RESULT_ENVELOPE_CHARS;
pub const SMALL_FILE_WHOLE_CHARS: usize = MAX_READ_RETURN_CHARS;
pub const MAX_HTML_INLINE_CHARS: usize = 16 * 1024;
pub const MAX_HTML_OUTLINE_LINES: usize = 200;
const MAX_HTML_OUTLINE_LINE_CHARS: usize = 200;
pub const MAX_SEARCH_RESULTS: usize = 50;
pub const MAX_FIND_RESULTS: usize = 100;

/// Maximum alternatives allowed in a single brace glob (`*.{ts,tsx}`).
pub const MAX_BRACE_GLOB_ALTERNATIVES: usize = 16;

/// Human-readable hint for invalid brace-glob patterns.
pub const BRACE_GLOB_HINT: &str =
    "or one brace group of up to 16 comma-separated alternatives such as *.{ts,tsx}.";

/// Stdout marker emitted when sibling files in the same folder share a TS/JS module stem.
pub const SAME_MODULE_MARK: &str = "MOL_SAME_MODULE ";

/// Default directories excluded from `search_files` and `find_files`.
pub const DEFAULT_SEARCH_EXCLUDED_DIRS: &[&str] = &[
    "node_modules",
    "bower_components",
    ".git",
    ".svn",
    ".hg",
    "CVS",
    "dist",
    ".next",
    ".vite",
    "molecule",
];

// ── UTF-8 and POSIX path helpers ─────────────────────────────────────────────

pub(crate) fn trim_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

pub(crate) fn suffix_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    &s[start..]
}

pub(crate) fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// POSIX path normalization (collapses `.`, `..`, and duplicate `/`).
pub(crate) fn posix_normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".to_string();
    }
    let is_abs = path.starts_with('/');
    let mut stack: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&top) = stack.last() {
                if top != ".." {
                    stack.pop();
                    continue;
                }
            }
            if !is_abs {
                stack.push("..");
            }
        } else {
            stack.push(seg);
        }
    }
    if is_abs {
        format!("/{}", stack.join("/"))
    } else if stack.is_empty() {
        ".".to_string()
    } else {
        stack.join("/")
    }
}

/// POSIX path resolution of `target` against `base`.
pub(crate) fn posix_resolve(base: &str, target: &str) -> String {
    if target.starts_with('/') {
        posix_normalize(target)
    } else if base.is_empty() || base == "/" {
        posix_normalize(&format!("/{target}"))
    } else {
        posix_normalize(&format!("{base}/{target}"))
    }
}

// ── Source printing & read-only inspection ───────────────────────────────────

static UTIL_SOURCE_FILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\.(?:[cm]?[jt]sx?|css|scss|html|vue|svelte|md|sql|hurl)$").expect("valid regex")
});
static UTIL_FIND_NOT_INSPECTION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)")
        .expect("valid regex")
});
static UTIL_SINGLE_QUOTED_LIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^'[^']*'$").expect("valid regex"));
static UTIL_DOUBLE_QUOTED_LIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^"(?:[^"\\]|\\.)*"$"#).expect("valid regex"));
static UTIL_SAFE_BARE_LIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_./:@%+,=-]+$").expect("valid regex"));
static UTIL_SED_LINE_RANGE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+(?:,\d+)?p$").expect("valid regex"));
static UTIL_ENV_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.env\b").expect("valid regex"));
static UTIL_SEPARATOR_GAP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\s;&|]*$").expect("valid regex"));
static UTIL_TRAILING_GAP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\s;]*$").expect("valid regex"));
static UTIL_FILTER_PROGRAM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:head|tail|sort|uniq|wc|cut|nl|grep)$").expect("valid regex"));
static UTIL_PRINT_PROGRAM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:cat|head|tail|nl|sed|grep|rg)$").expect("valid regex"));
static UTIL_UNESCAPE_DQ_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\\(["\\])"#).expect("valid regex"));

struct SourcePrintOptionSpec {
    flags: Regex,
    values: &'static [&'static str],
}

static SOURCE_PRINT_OPTIONS: LazyLock<HashMap<&'static str, SourcePrintOptionSpec>> =
    LazyLock::new(|| {
        let mut m = HashMap::new();
        m.insert(
            "cat",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^-[AbeEnstTv]+$").expect("valid regex"),
                values: &[],
            },
        );
        m.insert(
            "head",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^(?:-\d+|-[qv]|-[nc]\d+|--(?:lines|bytes)=\d+)$")
                    .expect("valid regex"),
                values: &["-n", "-c"],
            },
        );
        m.insert(
            "tail",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^(?:-\d+|-[qv]|-[nc]\+?\d+|--(?:lines|bytes)=\+?\d+)$")
                    .expect("valid regex"),
                values: &["-n", "-c"],
            },
        );
        m.insert(
            "nl",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^-b[ant]$").expect("valid regex"),
                values: &["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"],
            },
        );
        m.insert(
            "grep",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^(?:-[nEHhivwxFobcsq]+|-[ABC]\d+)$").expect("valid regex"),
                values: &["-A", "-B", "-C"],
            },
        );
        m.insert(
            "rg",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^(?:-[nHhivwxFocqs]+|-[ABC]\d+)$").expect("valid regex"),
                values: &["-A", "-B", "-C"],
            },
        );
        m.insert(
            "sort",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^-[bdfgimnruVz]+$").expect("valid regex"),
                values: &["-k", "-t"],
            },
        );
        m.insert(
            "uniq",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^-[cdui]+$").expect("valid regex"),
                values: &["-f", "-s", "-w"],
            },
        );
        m.insert(
            "wc",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^-[clmwL]+$").expect("valid regex"),
                values: &[],
            },
        );
        m.insert(
            "cut",
            SourcePrintOptionSpec {
                flags: Regex::new(r"^-s$").expect("valid regex"),
                values: &["-b", "-c", "-d", "-f"],
            },
        );
        m
    });

fn source_read_literal(word: &str) -> Option<String> {
    if word.contains(['$', '`']) {
        return None;
    }
    if UTIL_SINGLE_QUOTED_LIT_RE.is_match(word) {
        return Some(word[1..word.len() - 1].to_string());
    }
    if UTIL_DOUBLE_QUOTED_LIT_RE.is_match(word) {
        return Some(
            UTIL_UNESCAPE_DQ_RE
                .replace_all(&word[1..word.len() - 1], "$1")
                .into_owned(),
        );
    }
    if UTIL_SAFE_BARE_LIT_RE.is_match(word) {
        return Some(word.to_string());
    }
    None
}

fn source_print_files(program: &str, args: &[String]) -> Option<Vec<String>> {
    if program == "sed" {
        if args.len() >= 2 && args[0] == "-n" && UTIL_SED_LINE_RANGE_RE.is_match(&args[1]) {
            return Some(args[2..].to_vec());
        }
        return None;
    }
    let opts = SOURCE_PRINT_OPTIONS.get(program)?;
    let search = program == "grep" || program == "rg";
    let mut files = Vec::new();
    let mut pattern = search && args.iter().any(|a| a == "-e");
    let mut options_ended = false;
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if !options_ended && arg == "--" {
            options_ended = true;
        } else if !options_ended && search && arg == "-e" {
            i += 1;
            if i >= args.len() {
                return None;
            }
            pattern = true;
        } else if !options_ended && opts.values.contains(&arg) {
            i += 1;
            if i >= args.len() {
                return None;
            }
        } else if !options_ended && arg.starts_with('-') {
            if !opts.flags.is_match(arg) {
                return None;
            }
        } else if search && !pattern {
            pattern = true;
        } else {
            files.push(arg.to_string());
        }
        i += 1;
    }
    if search && !pattern {
        return None;
    }
    Some(files)
}

fn prints_only_helper(command: &str, inspection: bool) -> bool {
    if UTIL_ENV_WORD_RE.is_match(command) {
        return false;
    }
    let mut prints = false;
    let mut previous_end = 0usize;
    for located in located_command_segments(command) {
        let (Some(seg), Some(start), Some(end), Some(prog_off)) = (
            located.segment,
            located.start,
            located.end,
            located.program_offset,
        ) else {
            return false;
        };
        if !located.assignments.is_empty()
            || !UTIL_SEPARATOR_GAP_RE.is_match(&command[previous_end..start])
            || !command[start..prog_off].trim().is_empty()
            || command.get(prog_off..prog_off + seg.program.len()) != Some(seg.program.as_str())
            || !matches!(located.separator.as_str(), "" | ";" | "&&" | "\n" | "|")
            || located.terminator == "&"
        {
            return false;
        }
        previous_end = end;
        let program = seg.program.as_str();
        let label = program == "echo" || program == "printf";
        let mut args = Vec::new();
        for word in &seg.args {
            if !label && word == "2>/dev/null" {
                continue;
            }
            let Some(lit) = source_read_literal(word) else {
                return false;
            };
            args.push(lit);
        }
        let piped = located.separator == "|" || located.terminator == "|";
        if program == "cd" {
            if piped || args.len() != 1 || args[0].starts_with('-') {
                return false;
            }
        } else if label {
            if piped || args.is_empty() {
                return false;
            }
            if program == "printf" {
                let cleaned = args[0].replace("%%", "").replace("%s", "");
                if args[0].starts_with('-') || cleaned.contains('%') {
                    return false;
                }
            }
        } else if inspection && matches!(program, "find" | "ls" | "wc") && located.separator != "|"
        {
            if program == "find" && args.iter().any(|a| UTIL_FIND_NOT_INSPECTION_RE.is_match(a)) {
                return false;
            }
            prints = true;
        } else {
            let filter = located.separator == "|";
            if filter {
                if !UTIL_FILTER_PROGRAM_RE.is_match(program) {
                    return false;
                }
            } else if !UTIL_PRINT_PROGRAM_RE.is_match(program) {
                return false;
            }
            let Some(files) = source_print_files(program, &args) else {
                return false;
            };
            if filter {
                if !files.is_empty() {
                    return false;
                }
            } else {
                if files.is_empty() {
                    return false;
                }
                if files
                    .iter()
                    .any(|f| f.starts_with('-') || !UTIL_SOURCE_FILE_RE.is_match(f))
                {
                    return false;
                }
                prints = true;
            }
        }
    }
    prints && UTIL_TRAILING_GAP_RE.is_match(&command[previous_end..])
}

/// Reports whether `command` only prints source files (with optional literal headings/filters).
pub fn prints_only_source(command: &str) -> bool {
    prints_only_helper(command, false)
}

/// Reports whether `command` only reads source files or lists file names/counts.
pub fn is_read_only_inspection(command: &str) -> bool {
    prints_only_helper(command, true)
}

/// Reports whether `path` targets `.env`, `.env.*`, or `*.env`.
pub fn is_env_file_path(path: &str) -> bool {
    let base = path.rsplit('/').next().unwrap_or(path);
    base == ".env" || base.starts_with(".env.") || base.ends_with(".env")
}

// ── Budgets, pipes, redirects, and background streaming ──────────────────────

static UTIL_TIMEOUT_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[;&|]\s*|\s)timeout\s+(?:-[a-zA-Z-]+\s+)*(\d+)").expect("valid regex")
});
static UTIL_OUTPUT_WITHHELD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\|\s*(?:tail|head|grep|egrep|fgrep|sort|uniq|wc|jq)\b").expect("valid regex")
});
static UTIL_TRAILING_TAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*\|\s*tail(?:\s+-n)?\s+[-+]?\d+\s*$").expect("valid regex"));
static UTIL_TRAILING_HEAD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*\|\s*head(?:\s+-n)?\s+-?\d+\s*$").expect("valid regex"));
static UTIL_REPORTER_FLAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"--reporter(=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))"#).expect("valid regex")
});
static UTIL_STATUS_CAPTURE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^[A-Za-z_][A-Za-z0-9_]*=(?:\$\?|"\$\?"|\$\{\?\})$"#).expect("valid regex")
});
static UTIL_STATUS_EXIT_ARITH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_|&+\-*/%^<>=!~() \t]*$").expect("valid regex"));
static UTIL_STATUS_ECHO_PRINTF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:echo|printf)\b").expect("valid regex"));
static UTIL_STATUS_EXIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^exit(?:\s+\S+)?$").expect("valid regex"));
static UTIL_STATUS_EXIT_ARITH_FULL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^exit\s+\$\(\((.*)\)\)$").expect("valid regex"));
static UTIL_STEP_SPLIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"&&|\|\||;").expect("valid regex"));
static UTIL_EMPTY_GROUP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\s)}]*$").expect("valid regex"));
static UTIL_TRAILING_CLOSER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\s)}]+$").expect("valid regex"));
static UTIL_FD_JOIN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\d?>&\d").expect("valid regex"));
static UTIL_PW_JSON_ENV_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|[\s;])PLAYWRIGHT_JSON_OUTPUT_FILE=").expect("valid regex"));
pub(crate) static UTIL_PLAYWRIGHT_TEST_SEG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^playwright\s+test\b").expect("valid regex"));
static UTIL_BUDGET_FLAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(--[A-Za-z][\w-]*)=(\S+)$").expect("valid regex"));
static UTIL_CONFIG_ARG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|[\s;&|(])(?:--config|-c)(?:=|\s+)").expect("valid regex"));
static UTIL_BARE_CONFIG_VAL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\s;&|)]*").expect("valid regex"));

const PRINTING_REPORTERS: &[&str] = &["list", "line", "dot", "basic", "spec"];

static SUITE_RUN_COMMANDS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        Regex::new(r"^playwright\s+test\b").expect("valid regex"),
        Regex::new(r"^vitest\b").expect("valid regex"),
        Regex::new(r"^hurl\s+[^|\n]*(?:--test|\.hurl)").expect("valid regex"),
        Regex::new(r"^run-(?:api-)?(?:hurl-)?tests?[\w-]*\.sh\b").expect("valid regex"),
    ]
});

/// Largest timeout declared by `command` (`timeout <N>`) or `timeout_param_ms`, in seconds.
pub fn declared_budget_seconds(command: &str, timeout_param_ms: Option<f64>) -> u64 {
    let mut declared = 0u64;
    let bytes = command.as_bytes();
    for caps in UTIL_TIMEOUT_PREFIX_RE.captures_iter(command) {
        let Some(m) = caps.get(1) else {
            continue;
        };
        if m.end() < bytes.len() && (bytes[m.end()].is_ascii_digit() || bytes[m.end()] == b'.') {
            continue;
        }
        if let Ok(n) = m.as_str().parse::<u64>() {
            declared = declared.max(n);
        }
    }
    if let Some(ms) = timeout_param_ms {
        if ms.is_finite() && ms > 0.0 {
            let secs = (ms / 1000.0).round() as u64;
            declared = declared.max(secs);
        }
    }
    declared
}

/// Reports whether `command` pipes into a block-buffering output filter.
pub fn output_is_withheld_until_exit(command: &str) -> bool {
    UTIL_OUTPUT_WITHHELD_RE.is_match(command)
}

/// Returns the file target a foreground command redirects its stdout to, or `None`.
pub fn output_redirect_target(command: &str) -> Option<String> {
    let mut last = None;
    for st in located_command_segments(command) {
        if st.terminator == "&" {
            continue;
        }
        if let Some(target) = st.redirect_target {
            last = Some(target);
        }
    }
    last
}

struct ReporterFlagMatch {
    start: usize,
    end: usize,
    separator: String,
    values: Vec<String>,
}

fn last_reporter_flag(step: &str) -> Option<ReporterFlagMatch> {
    let last = UTIL_REPORTER_FLAG_RE.captures_iter(step).last()?;
    let full = last.get(0)?;
    let separator = last.get(1)?.as_str().to_string();
    let val = last
        .get(2)
        .or_else(|| last.get(3))
        .or_else(|| last.get(4))
        .map(|m| m.as_str())
        .unwrap_or("");
    let values = val
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    Some(ReporterFlagMatch {
        start: full.start(),
        end: full.end(),
        separator,
        values,
    })
}

fn is_status_only_step(step: &str) -> bool {
    let text = step.trim();
    let without_closer = UTIL_TRAILING_CLOSER_RE.replace(text, "");
    if UTIL_STATUS_ECHO_PRINTF_RE.is_match(&without_closer) || without_closer == "true" {
        return true;
    }
    if UTIL_STATUS_EXIT_RE.is_match(&without_closer) {
        return true;
    }
    if UTIL_STATUS_CAPTURE_RE.is_match(&without_closer) {
        return true;
    }
    if let Some(caps) = UTIL_STATUS_EXIT_ARITH_FULL_RE.captures(text) {
        return caps
            .get(1)
            .is_some_and(|m| UTIL_STATUS_EXIT_ARITH_RE.is_match(m.as_str()));
    }
    false
}

/// Result of [`streaming_background_command`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamingBackgroundResult {
    pub command: String,
    pub changes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Rewrites a command for detached background execution so suite progress streams live
/// into the log, output-only filters after runners are dropped, and optional Playwright JSON
/// reporting + request exclusions are wired cleanly.
pub fn streaming_background_command(
    command: &str,
    ctx: Option<&DiagnosisRunContext>,
    report_path: Option<&str>,
) -> StreamingBackgroundResult {
    if command_plan(command).is_some() || command_runs_no_tests(command) {
        return StreamingBackgroundResult {
            command: command.to_string(),
            changes: Vec::new(),
            report_path: None,
            error: None,
        };
    }
    let mut changes: Vec<String> = Vec::new();
    let mut out = resolve_playwright_selection_paths(command, None);
    if out != command {
        changes.push(
            "Resolved dot-relative Playwright file selections to absolute paths against the runner’s \
working directory: Playwright matches positional selections against absolute test-file paths."
                .to_string(),
        );
    }
    let (filtered_cmd, filtered_drops) = suite_filter_drops(&out);
    if !filtered_drops.is_empty() {
        out = filtered_cmd;
        for dropped in filtered_drops {
            let tail_only = UTIL_TRAILING_TAIL_RE
                .find(&dropped)
                .map(|m| m.as_str().trim() == dropped)
                .unwrap_or(false);
            if tail_only {
                changes.push(format!(
                    "Dropped the trailing `{dropped}`: it holds all output back until the command ends, \
and wait_for_task returns the end of the log anyway."
                ));
            } else {
                changes.push(format!(
                    "Dropped `{dropped}` from after the test runner: a filtered log cannot be \
diagnosed — the failing test’s own error is not in it — and wait_for_task returns the \
end of the full log anyway."
                ));
            }
        }
    }
    if let Some(m) = UTIL_TRAILING_TAIL_RE.find(&out) {
        let dropped = m.as_str().trim().to_string();
        let cut = m.start();
        out.truncate(cut);
        changes.push(format!(
            "Dropped the trailing `{dropped}`: it holds all output back until the command ends, \
and wait_for_task returns the end of the log anyway."
        ));
    }
    if is_playwright_run_command(&out) {
        if let Some(m) = UTIL_TRAILING_HEAD_RE.find(&out) {
            let dropped = m.as_str().trim().to_string();
            let cut = m.start();
            out.truncate(cut);
            changes.push(format!(
                "Dropped the trailing `{dropped}`: Playwright prints its pass/fail count last, and it would be cut."
            ));
        }
    }

    let parts: Vec<&str> = UTIL_STEP_SPLIT_RE.split(&out).collect();
    let mut step_index = parts.len().saturating_sub(1);
    while step_index > 0
        && (UTIL_EMPTY_GROUP_RE.is_match(parts[step_index])
            || is_status_only_step(parts[step_index]))
    {
        step_index -= 1;
    }
    let raw_last_step = parts.get(step_index).copied().unwrap_or("").to_string();
    let last_step = UTIL_TRAILING_CLOSER_RE
        .replace(&raw_last_step, "")
        .into_owned();
    let step_start = if raw_last_step.is_empty() {
        out.len()
    } else {
        out.rfind(&raw_last_step).unwrap_or(0)
    };

    let run_redirect = output_redirect_target(&last_step);
    let final_playwright_run = if is_playwright_run_command(&last_step) {
        match &run_redirect {
            None => !UTIL_FD_JOIN_RE.replace_all(&last_step, "").contains('>'),
            Some(rr) => output_redirect_target(&out).as_deref() == Some(rr.as_str()),
        }
    } else {
        false
    };

    let add_to_run = |out: &mut String, flag: &str| -> bool {
        let Some(run) = last_suite_run(out) else {
            return false;
        };
        let runner = &run.located[run.at];
        let (Some(start), Some(end)) = (runner.start, runner.end) else {
            return false;
        };
        let Some(at) = statement_argument_end(out, start, end) else {
            return false;
        };
        out.insert_str(at, &format!(" {flag}"));
        true
    };

    let reporters = if final_playwright_run {
        last_reporter_flag(&last_step)
    } else {
        None
    };
    let report_path_str = report_path.filter(|s| !s.is_empty());
    let report_wanted = report_path_str.is_some()
        && final_playwright_run
        && !UTIL_PW_JSON_ENV_RE.is_match(&out)
        && reporters
            .as_ref()
            .is_none_or(|r| !r.values.iter().any(|v| v == "json"));

    let mut report: Option<String> = None;
    if let Some(ref rep) = reporters {
        let printing: Vec<&str> = rep
            .values
            .iter()
            .map(String::as_str)
            .filter(|v| PRINTING_REPORTERS.contains(v))
            .collect();
        let printer_rewrite =
            !printing.is_empty() && !(printing.len() == 1 && printing[0] == "list");
        let add_report = report_wanted && !rep.values.iter().any(|v| v == "json");
        if printer_rewrite || add_report {
            let mut placed = false;
            let mut kept: Vec<String> = Vec::new();
            for v in &rep.values {
                if !PRINTING_REPORTERS.contains(&v.as_str()) {
                    kept.push(v.clone());
                    continue;
                }
                if placed {
                    continue;
                }
                placed = true;
                kept.push("list".to_string());
            }
            let printers = kept.join(",");
            if add_report {
                kept.push("json".to_string());
            }
            out = format!(
                "{}{}--reporter{}{}{}{}",
                &out[..step_start],
                &last_step[..rep.start],
                rep.separator,
                kept.join(","),
                &last_step[rep.end..],
                format_args!(
                    "{}{}",
                    &raw_last_step[last_step.len()..],
                    &out[step_start + raw_last_step.len()..]
                )
            );
            if printer_rewrite {
                if printing.contains(&"list") {
                    let dropped_reporters: Vec<&str> =
                        printing.iter().copied().filter(|&v| v != "list").collect();
                    changes.push(format!(
                        "Dropped `{}` from your `--reporter={}`: \
two reporters that both print each failure write every test result into the log \
twice — the whole log doubled for nothing (X1 flash-m83) — so this run keeps \
`list` alone.",
                        dropped_reporters.join(","),
                        rep.values.join(",")
                    ));
                } else {
                    changes.push(format!(
                        "Switched the test reporters to `--reporter{}{}`: \
`list` writes each test result as it finishes and is the shape the platform reads \
back from a background run, and it is the only printing reporter — two of them \
write every result into the log twice (X1 flash-m83).",
                        rep.separator, printers
                    ));
                }
            }
            if add_report {
                report = report_path_str.map(ToString::to_string);
            }
        }
    } else if final_playwright_run {
        let flag = if report_wanted {
            "--reporter=list,json"
        } else {
            "--reporter=list"
        };
        if add_to_run(&mut out, flag) {
            if report_wanted {
                report = report_path_str.map(ToString::to_string);
            }
            changes.push(
                "Added `--reporter=list` so each test result is written to the log as it finishes \
(the config reporter may print nothing until the end)."
                    .to_string(),
            );
        }
    }

    if let Some(ref r) = report {
        out = format!(
            "export {PLAYWRIGHT_REPORT_ENV_NAME}={}; {out}",
            shell_quote(r)
        );
    }
    out = format!("export {PLAYWRIGHT_FAILURES_INLINE_ENV}=1; {out}");

    let has_printing_reporter = reporters.as_ref().is_some_and(|r| {
        r.values
            .iter()
            .any(|v| PRINTING_REPORTERS.contains(&v.as_str()))
    });
    let ends_on_list_reporter =
        final_playwright_run && (reporters.is_none() || has_printing_reporter);
    if ends_on_list_reporter {
        changes.push(
            "Each failure’s own error is now written into the log as that test fails, not only in the \
summary at the end — so a run that is still walking already says what its failures are, \
and you need not wait for it to end to start on them."
                .to_string(),
        );
    }
    if final_playwright_run {
        let approved = ctx.map(|c| c.approved_exclusions.as_slice()).unwrap_or(&[]);
        let scoped = request_scoped_command(&out, approved, shell_quote);
        out = scoped.command;
        if let Some(note) = scoped.note {
            changes.push(note);
        }
    }
    let (earlier_cmd, earlier_changes) = earlier_playwright_reporters(&out);
    if !earlier_changes.is_empty() {
        out = earlier_cmd;
        changes.extend(earlier_changes);
    }
    StreamingBackgroundResult {
        command: out,
        changes,
        report_path: report,
        error: None,
    }
}

fn earlier_playwright_reporters(command: &str) -> (String, Vec<String>) {
    let located = util_located_segments(command);
    let runs: Vec<usize> = located
        .iter()
        .enumerate()
        .filter_map(|(i, e)| matches_any_suite_run(&e.segment.text).then_some(i))
        .collect();
    struct Rewrite {
        kind: &'static str,
        from: String,
    }
    let mut rewrites: Vec<Rewrite> = Vec::new();
    let mut out = command.to_string();
    if runs.len() > 1 {
        for &run_idx in runs[..runs.len() - 1].iter().rev() {
            let site = &located[run_idx];
            let (Some(start), Some(end)) = (site.start, site.end) else {
                continue;
            };
            let raw = out[start..end].to_string();
            if !is_playwright_run_command(&raw) {
                continue;
            }
            let Some(reporters) = last_reporter_flag(&raw) else {
                if let Some(insert_at) = statement_argument_end(&out, start, end) {
                    out.insert_str(insert_at, " --reporter=list");
                    rewrites.push(Rewrite {
                        kind: "added",
                        from: String::new(),
                    });
                }
                continue;
            };
            let printing: Vec<&str> = reporters
                .values
                .iter()
                .map(String::as_str)
                .filter(|v| PRINTING_REPORTERS.contains(v))
                .collect();
            if printing.is_empty() || (printing.len() == 1 && printing[0] == "list") {
                continue;
            }
            let mut placed = false;
            let mut kept: Vec<String> = Vec::new();
            for v in &reporters.values {
                if !PRINTING_REPORTERS.contains(&v.as_str()) {
                    kept.push(v.clone());
                    continue;
                }
                if placed {
                    continue;
                }
                placed = true;
                kept.push("list".to_string());
            }
            let replacement = format!("--reporter{}{}", reporters.separator, kept.join(","));
            out.replace_range(start + reporters.start..start + reporters.end, &replacement);
            let kind = if printing.contains(&"list") {
                "dropped"
            } else {
                "switched"
            };
            rewrites.push(Rewrite {
                kind,
                from: reporters.values.join(","),
            });
        }
    }
    let count_kind = |k: &str| rewrites.iter().filter(|r| r.kind == k).count();
    let mut changes = Vec::new();
    let added = count_kind("added");
    if added > 0 {
        let which = if added == 1 {
            "the earlier test run"
        } else {
            "each earlier test run"
        };
        changes.push(format!(
            "Added `--reporter=list` to {which} so each test result is written to the log as it finishes (a config reporter may print nothing until the end)."
        ));
    }
    let switched = count_kind("switched");
    if switched > 0 {
        let which = if switched == 1 {
            "the earlier test run’s"
        } else {
            "each earlier test run’s"
        };
        changes.push(format!(
            "Switched {which} reporters to `--reporter=list`: `list` writes each test result as it finishes and is the shape the platform reads back, and it is the only printing reporter — two of them write every result into the log twice (X1 flash-m83)."
        ));
    }
    let dropped = count_kind("dropped");
    if dropped > 0 {
        let from = rewrites
            .iter()
            .find(|r| r.kind == "dropped")
            .map(|r| r.from.as_str())
            .unwrap_or("");
        let which = if dropped == 1 {
            "the earlier test run’s"
        } else {
            "each earlier test run’s"
        };
        changes.push(format!(
            "Dropped a second printing reporter from {which} `--reporter={from}`: two reporters that both print each failure write every test result into the log twice, so this run keeps `list` alone."
        ));
    }
    (out, changes)
}

/// Appends Playwright's `json` reporter to a foreground Playwright command that already specifies
/// `--reporter`, exporting `PLAYWRIGHT_JSON_OUTPUT_FILE`.
pub fn with_playwright_run_report(command: &str, report_path: &str) -> (String, Option<String>) {
    if report_path.is_empty()
        || !is_playwright_run_command(command)
        || UTIL_PW_JSON_ENV_RE.is_match(command)
    {
        return (command.to_string(), None);
    }
    let Some(run) = last_suite_run(command) else {
        return (command.to_string(), None);
    };
    let runner = &run.located[run.at];
    let (Some(start), Some(end)) = (runner.start, runner.end) else {
        return (command.to_string(), None);
    };
    let Some(at) = statement_argument_end(command, start, end) else {
        return (command.to_string(), None);
    };
    let Some(flag) = last_reporter_flag(&command[start..at]) else {
        return (command.to_string(), None);
    };
    if flag.values.iter().any(|v| v == "json") {
        return (command.to_string(), None);
    }
    let mut vals = flag.values;
    vals.push("json".to_string());
    let rewritten = format!(
        "{}--reporter{}{}{}",
        &command[..start + flag.start],
        flag.separator,
        vals.join(","),
        &command[start + flag.end..]
    );
    (
        format!(
            "export {PLAYWRIGHT_REPORT_ENV_NAME}={}; {rewritten}",
            shell_quote(report_path)
        ),
        Some(report_path.to_string()),
    )
}

fn matches_any_suite_run(text: &str) -> bool {
    SUITE_RUN_COMMANDS.iter().any(|re| re.is_match(text))
}

/// Returns every command-position suite-running statement in `command`.
pub fn suite_run_statements(command: &str) -> Vec<String> {
    let logical = logical_command_text(command);
    if command_runs_no_tests(&logical) {
        return Vec::new();
    }
    command_segments(&logical)
        .into_iter()
        .filter(|seg| matches_any_suite_run(&seg.text) && !command_runs_no_tests(&seg.text))
        .map(|seg| seg.text)
        .collect()
}

/// Reports whether `command` invokes a whole test suite (Playwright, Vitest, Hurl, or test script).
pub fn is_suite_run_command(command: &str) -> bool {
    !suite_run_statements(command).is_empty()
}

/// Refuses commands consisting exclusively of identical repeated suite runs.
pub fn repeated_suite_run_error(command: &str) -> Option<String> {
    if command_runs_no_tests(command) {
        return None;
    }
    let steps = located_command_segments(command);
    if steps.len() <= 1 {
        return None;
    }
    let first = steps.first()?;
    let first_seg = first.segment.as_ref()?;
    let first_assign = first.assignments.join("\0");
    for step in &steps {
        let seg = step.segment.as_ref()?;
        if step.start.is_none()
            || step.end.is_none()
            || step.redirect_target.is_some()
            || step.separator == "|"
            || step.terminator == "|"
            || !matches_any_suite_run(&seg.text)
            || seg.text != first_seg.text
            || step.assignments.join("\0") != first_assign
        {
            return None;
        }
        if seg.args.iter().any(|a| a.contains(['<', '>'])) {
            return None;
        }
    }
    let last = steps.last()?;
    let single = streaming_background_command(&command[last.start?..last.end?], None, None).command;
    let times = if steps.len() == 2 {
        "twice".to_string()
    } else {
        format!("{} times", steps.len())
    };
    let step_descs: Vec<String> = steps
        .iter()
        .enumerate()
        .map(|(i, st)| format!("step {}: `{}`", i + 1, st.segment.as_ref().unwrap().text))
        .collect();
    Some(format!(
        "This command runs the suite {times} ({}). One walk is the measurement; run exactly one: `{single}`",
        step_descs.join(", ")
    ))
}

struct UtilLocatedSeg {
    segment: CommandSegment,
    start: Option<usize>,
    end: Option<usize>,
    between: String,
}

fn util_located_segments(command: &str) -> Vec<UtilLocatedSeg> {
    located_command_segments(command)
        .into_iter()
        .filter_map(|loc| {
            let segment = loc.segment?;
            Some(UtilLocatedSeg {
                segment,
                start: loc.start,
                end: loc.end,
                between: loc.separator,
            })
        })
        .collect()
}

struct UtilSuiteSite {
    located: Vec<UtilLocatedSeg>,
    at: usize,
}

fn suite_run_sites(command: &str) -> Vec<UtilSuiteSite> {
    if command_runs_no_tests(command) {
        return Vec::new();
    }
    let located = util_located_segments(command);
    let indices: Vec<usize> = located
        .iter()
        .enumerate()
        .filter_map(|(i, item)| matches_any_suite_run(&item.segment.text).then_some(i))
        .collect();
    if indices.is_empty() {
        return Vec::new();
    }
    indices
        .into_iter()
        .map(|at| UtilSuiteSite {
            located: util_located_segments(command),
            at,
        })
        .collect()
}

fn last_suite_run(command: &str) -> Option<UtilSuiteSite> {
    suite_run_sites(command).pop()
}

fn last_suite_pipeline(command: &str) -> Option<UtilSuiteSite> {
    let run = last_suite_run(command)?;
    for item in &run.located[run.at + 1..] {
        if item.between.trim() != "|" {
            return None;
        }
    }
    Some(run)
}

fn suite_runner_arguments(command: &str) -> Option<(usize, usize, usize)> {
    let run = last_suite_run(command)?;
    let runner = &run.located[run.at];
    let (start, end) = (runner.start?, runner.end?);
    let arg_end = statement_argument_end(command, start, end)?;
    Some((start, end, arg_end))
}

/// Writes suite budget flags (`--name=value`) onto the last suite runner's arguments.
pub fn suite_run_budget_command(
    command: &str,
    flags: &[String],
) -> (String, Vec<String>, Vec<String>) {
    let mut placed = Vec::new();
    let mut unplaced = Vec::new();
    let mut out = command.to_string();
    for flag in flags {
        let Some(parts) = UTIL_BUDGET_FLAG_RE.captures(flag) else {
            unplaced.push(flag.clone());
            continue;
        };
        let name = parts.get(1).map(|m| m.as_str()).unwrap_or("");
        let value = parts.get(2).map(|m| m.as_str()).unwrap_or("");
        let Some((start, _, at)) = suite_runner_arguments(&out) else {
            unplaced.push(flag.clone());
            continue;
        };
        let Ok(re) = Regex::new(&format!(
            r#"(?:^|[\s;&|(]){}(?:=|\s+)(['"]?)(\d[\d_]*)"#,
            escape_regex_literal(name)
        )) else {
            unplaced.push(flag.clone());
            continue;
        };
        let text = &out[start..at];
        let text_bytes = text.as_bytes();
        let mut last_digits: Option<(usize, usize)> = None;
        for caps in re.captures_iter(text) {
            let Some(m) = caps.get(2) else {
                continue;
            };
            let end = m.end();
            if end < text_bytes.len()
                && (is_word_byte(text_bytes[end])
                    || text_bytes[end] == b'%'
                    || text_bytes[end] == b'.')
            {
                continue;
            }
            last_digits = Some((m.start(), end));
        }
        if let Some((ds, de)) = last_digits {
            out.replace_range(start + ds..start + de, value);
            placed.push(format!("{name}={value}"));
        } else {
            out.insert_str(at, &format!(" {flag}"));
            placed.push(flag.clone());
        }
    }
    (out, placed, unplaced)
}

/// Replaces or appends `--config=<config>` on the last suite runner.
pub fn suite_run_config_command(command: &str, config: &str) -> (String, bool) {
    let Some((start, _, at)) = suite_runner_arguments(command) else {
        return (command.to_string(), false);
    };
    let text = &command[start..at];
    let bytes = text.as_bytes();
    let mut last: Option<(usize, usize)> = None;
    let mut cursor = 0usize;
    while cursor < text.len() {
        let Some(m) = UTIL_CONFIG_ARG_RE.find(&text[cursor..]) else {
            break;
        };
        let val_start = cursor + m.end();
        if val_start >= bytes.len() {
            break;
        }
        let q = bytes[val_start];
        if q == b'"' || q == b'\'' {
            let Some(close_rel) = bytes[val_start + 1..].iter().position(|&b| b == q) else {
                cursor = val_start + 1;
                continue;
            };
            let close_idx = val_start + 1 + close_rel;
            last = Some((val_start + 1, close_idx));
            cursor = close_idx + 1;
        } else {
            let val = UTIL_BARE_CONFIG_VAL_RE
                .find(&text[val_start..])
                .map(|m| m.as_str())
                .unwrap_or("");
            if val.is_empty() {
                cursor = val_start + 1;
                continue;
            }
            last = Some((val_start, val_start + val.len()));
            cursor = val_start + val.len();
        }
    }
    match last {
        None => (
            format!("{} --config={config}{}", &command[..at], &command[at..]),
            true,
        ),
        Some((from, to)) => (
            format!(
                "{}{config}{}",
                &command[..start + from],
                &command[start + to..]
            ),
            true,
        ),
    }
}

/// Removes `timeout <N>` wrappers from suite-running segments.
pub fn without_suite_timeout(command: &str) -> (String, Option<f64>) {
    without_timeout_wrapper(command, |seg| is_suite_run_command(&seg.text))
}

/// Reports whether `command` executes `playwright test` (excluding informational modes).
pub fn is_playwright_run_command(command: &str) -> bool {
    if command_runs_no_tests(command) {
        return false;
    }
    command_segments(command)
        .iter()
        .any(|seg| UTIL_PLAYWRIGHT_TEST_SEG_RE.is_match(&seg.text))
}

/// Result of [`strip_trailing_suite_filters`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuiteFilterStrip {
    pub command: String,
    pub dropped: String,
}

#[derive(Clone)]
struct SuiteFilterCutItem {
    cut: usize,
    drop_end: usize,
    dropped: String,
}

fn suite_filter_cut(
    command: &str,
    located: &[UtilLocatedSeg],
    at: usize,
) -> Option<SuiteFilterCutItem> {
    let mut end = at;
    for (i, item) in located.iter().enumerate().skip(at + 1) {
        if item.between.trim() != "|" {
            break;
        }
        end = i;
    }
    let mut first = end + 1;
    for i in (at + 1..=end).rev() {
        if !is_output_only_filter(&located[i].segment) {
            break;
        }
        first = i;
    }
    if first == end + 1 {
        return None;
    }
    let prev = &located[first - 1];
    let stage = &located[first];
    let last_dropped = &located[end];
    let prev_end = prev.end?;
    let _stage_start = stage.start?;
    let _last_end = last_dropped.end?;
    let mut boundaries = Vec::new();
    for (i, ds) in located.iter().enumerate().take(end + 1).skip(first) {
        let (ds_start, ds_end) = (ds.start?, ds.end?);
        let b = statement_boundary(command, ds_start, ds_end)?;
        if b.leaves_group_open {
            return None;
        }
        if i < end && b.text_end != ds_end {
            return None;
        }
        boundaries.push(b);
    }
    let drop_end = boundaries.last()?.text_end;
    let pipe = stage.between.find('|')?;
    let cut = prev_end + pipe;
    if drop_end < cut || drop_end > command.len() {
        return None;
    }
    Some(SuiteFilterCutItem {
        cut,
        drop_end,
        dropped: command[cut..drop_end].trim().to_string(),
    })
}

fn suite_filter_drops(command: &str) -> (String, Vec<String>) {
    let mut cuts = Vec::new();
    for site in suite_run_sites(command) {
        if let Some(cut) = suite_filter_cut(command, &site.located, site.at) {
            cuts.push(cut);
        }
    }
    if cuts.is_empty() {
        return (command.to_string(), Vec::new());
    }
    let mut sorted = cuts.clone();
    sorted.sort_by_key(|a| std::cmp::Reverse(a.cut));
    let mut out = command.to_string();
    for c in sorted {
        let prefix = out[..c.cut]
            .trim_end_matches(|ch: char| ch.is_ascii() && is_ascii_whitespace(ch as u8));
        out = format!("{prefix}{}", &out[c.drop_end..]);
    }
    let drops = cuts.into_iter().map(|c| c.dropped).collect();
    (out, drops)
}

/// Removes provably output-only filter stages piped after suite runners.
pub fn strip_trailing_suite_filters(command: &str) -> SuiteFilterStrip {
    let (out, drops) = suite_filter_drops(command);
    SuiteFilterStrip {
        command: out,
        dropped: drops.join(" "),
    }
}

/// Describes whether a suite runner's exit code is shadowed by a pipe stage.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuiteRunPipelinePlacement {
    pub piped: bool,
    pub unplaced: bool,
}

/// Classifies where a suite runner's exit code comes from.
pub fn suite_run_pipeline_placement_of(command: &str) -> SuiteRunPipelinePlacement {
    let located = util_located_segments(command);
    if let Some(pipeline) = last_suite_pipeline(command) {
        let unplaced = pipeline.located[pipeline.at..]
            .iter()
            .any(|stage| stage.start.is_none());
        return SuiteRunPipelinePlacement {
            piped: pipeline.located.len() > pipeline.at + 1,
            unplaced,
        };
    }
    if command_runs_no_tests(command) {
        return SuiteRunPipelinePlacement::default();
    }
    for stage in located {
        if matches_any_suite_run(&stage.segment.text) {
            return SuiteRunPipelinePlacement {
                piped: false,
                unplaced: stage.start.is_none(),
            };
        }
    }
    SuiteRunPipelinePlacement::default()
}

/// Reports whether a non-dropped pipeline stage still follows the last suite runner.
pub fn suite_run_piped_after_runner(command: &str) -> bool {
    suite_run_pipeline_placement_of(command).piped
}

/// Wraps a detached suite command launch in probed `nice`/`ionice` prefixes.
pub fn suite_run_priority_launch(command: &str, launch: &str) -> (String, Option<String>) {
    if !is_suite_run_command(command) {
        return (launch.to_string(), None);
    }
    (
        format!(
            "p=''; nice -n 10 true >/dev/null 2>&1 && p='nice -n 10'; \
ionice -c3 true >/dev/null 2>&1 && p=\"$p ionice -c3\"; \
$p {launch}"
        ),
        Some(
            "Started at lower CPU and IO priority, so commands you run while it works stay \
responsive (the suite itself may take a little longer)."
                .to_string(),
        ),
    )
}

// ── Command blocking ──────────────────────────────────────────────────────────

static BLOCK_PROC_ENVIRON_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/proc/(?:\d+|self)/environ(?:/|$)").expect("valid regex"));
static BLOCK_PROC_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/proc(?:/|$)").expect("valid regex"));
static BLOCK_ANY_PROC_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/proc(?:/|$)").expect("valid regex"));
static BLOCK_MOL_SECRETS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/etc/mol(?:/|$)").expect("valid regex"));
static BLOCK_ETC_ENV_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/etc/environment(?:/|\.|$)").expect("valid regex"));
static BLOCK_DECLARE_PRINT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^-[A-Za-z]*[px]").expect("valid regex"));
static BLOCK_INTERP_ENV_DUMP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|\s)(?:-e|-c)\s[^\n]*(?:os\.environ|process\.env|ENV\[|%ENV|ENVIRON)")
        .expect("valid regex")
});
static BLOCK_PROC_REDIRECT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<\s*/proc/(?:\d+|self)/environ").expect("valid regex"));
static BLOCK_MOL_REDIRECT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<\s*/etc/mol").expect("valid regex"));

const BLOCK_INTERPRETERS: &[&str] = &["node", "perl", "python", "python2", "python3", "ruby"];

fn reads_secret_file(program: &str, args: &[String]) -> bool {
    let words: Vec<&str> = args.iter().map(|a| cp_unquoted_word(a)).collect();
    let first = words.first().copied().unwrap_or("");
    match program {
        "cat" => words.iter().any(|w| {
            BLOCK_ETC_ENV_RE.is_match(w)
                || w.starts_with("/root/.bashrc")
                || BLOCK_PROC_ENVIRON_RE.is_match(w)
                || BLOCK_MOL_SECRETS_RE.is_match(w)
        }),
        "sed" | "awk" | "cp" => words
            .iter()
            .any(|w| BLOCK_PROC_ENVIRON_RE.is_match(w) || BLOCK_MOL_SECRETS_RE.is_match(w)),
        "xargs" => words.iter().any(|w| BLOCK_PROC_ENVIRON_RE.is_match(w)),
        "dd" => words
            .iter()
            .any(|w| BLOCK_ANY_PROC_PATH_RE.is_match(w) || BLOCK_MOL_SECRETS_RE.is_match(w)),
        "base64" | "head" | "less" | "od" | "strings" | "tail" | "xxd" => {
            BLOCK_PROC_PATH_RE.is_match(first)
                || words.iter().any(|w| BLOCK_MOL_SECRETS_RE.is_match(w))
        }
        _ => false,
    }
}

fn dumps_environment(program: &str, args: &[String]) -> bool {
    let words: Vec<&str> = args.iter().map(|a| cp_unquoted_word(a)).collect();
    match program {
        "env" | "printenv" => true,
        "export" => words.iter().all(|w| *w == "-p" || *w == "--print"),
        "set" => words.is_empty(),
        "declare" => {
            if words.is_empty() {
                return true;
            }
            words.iter().all(|w| w.starts_with('-'))
                && words.iter().any(|w| BLOCK_DECLARE_PRINT_RE.is_match(w))
        }
        _ => false,
    }
}

fn dumps_environment_from_interpreter(program: &str, text: &str) -> bool {
    BLOCK_INTERPRETERS.contains(&program) && BLOCK_INTERP_ENV_DUMP_RE.is_match(text)
}

/// Checks whether `command` attempts to dump environment variables or read platform secrets,
/// returning an actionable block reason or `None` if allowed.
pub fn check_blocked_command(command: &str) -> Option<String> {
    const ENV_DUMP_STEER: &str = " Nothing in this command ran — none of its other parts either, so run those again \
without the dump. \
You do NOT need to dump it: the managed service values (DATABASE_URL, etc.) are already \
in the process environment — read them IN CODE via process.env / your config loader, or \
check the project's provisioned env file to see WHICH services exist. Printing them only \
leaks secrets into the transcript. To check whether ONE variable is set without printing \
it: `test -n \"$NAME\" && echo set || echo missing`.";
    let statements = executed_commands(command);
    for s in &statements {
        if dumps_environment(&s.program, &s.args) || reads_secret_file(&s.program, &s.args) {
            return Some(format!(
                "Command blocked: dumping environment variables is not allowed.{ENV_DUMP_STEER}"
            ));
        }
    }
    if BLOCK_PROC_REDIRECT_RE.is_match(command) {
        return Some(format!(
            "Command blocked: /proc/environ access is not allowed.{ENV_DUMP_STEER}"
        ));
    }
    if BLOCK_MOL_REDIRECT_RE.is_match(command) {
        return Some(format!(
            "Command blocked: /etc/mol (platform secrets) access is not allowed.{ENV_DUMP_STEER}"
        ));
    }
    for s in &statements {
        if dumps_environment_from_interpreter(&s.program, &s.text) {
            return Some(format!(
                "Command blocked: dumping the environment from an interpreter is not allowed.{ENV_DUMP_STEER}"
            ));
        }
    }
    None
}

// ── Path resolution & glob helpers ────────────────────────────────────────────

fn rooted_path(p: &str, project_root: &str) -> String {
    let clean = p.replace('\0', "");
    if clean.starts_with('/') {
        posix_normalize(&clean)
    } else {
        posix_normalize(&format!("{project_root}/{clean}"))
    }
}

/// Resolves `path` within `project_root`, clamping escapes back to `project_root`.
pub fn resolve_path(path: &str, project_root: &str) -> String {
    let root = posix_normalize(if project_root.starts_with('/') {
        project_root
    } else {
        "/"
    });
    if path.is_empty() || path == "/" {
        return root;
    }
    let resolved = rooted_path(path, &root);
    let prefix = if root == "/" {
        "/".to_string()
    } else {
        format!("{root}/")
    };
    if resolved != root && !resolved.starts_with(&prefix) {
        return root;
    }
    resolved
}

/// Reports whether `path` escapes `project_root`.
pub fn is_outside_root(path: &str, project_root: &str) -> bool {
    if path.is_empty() || path == "/" {
        return false;
    }
    let root = posix_normalize(if project_root.starts_with('/') {
        project_root
    } else {
        "/"
    });
    let resolved = rooted_path(path, &root);
    let prefix = if root == "/" {
        "/".to_string()
    } else {
        format!("{root}/")
    };
    resolved != root && !resolved.starts_with(&prefix)
}

/// Reports whether `command`'s first top-level statement `cd`s into `directory`.
pub fn command_starts_with_cd_into(command: &str, directory: &str, project_root: &str) -> bool {
    let located = located_command_segments(command);
    let Some(first) = located.first() else {
        return false;
    };
    let Some(seg) = first.segment.as_ref() else {
        return false;
    };
    if seg.program != "cd" || !first.shell_scope.is_empty() {
        return false;
    }
    if !matches!(first.terminator.as_str(), "&&" | ";" | "\n" | "") {
        return false;
    }
    if seg.args.len() != 1 {
        return false;
    }
    let target = cp_unquoted_word(&seg.args[0]);
    rooted_path(target, project_root) == rooted_path(directory, project_root)
}

static UTIL_VALID_GLOB_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9@*?._/()\[\]-]+$").expect("valid regex"));
static UTIL_LEADING_DOT_SLASH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\.?/)+").expect("valid regex"));
static UTIL_SCOPE_SEGMENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^@[^/*?\[]+$").expect("valid regex"));
static UTIL_COMMAND_TIMEOUT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)deadline[_ ]?exceeded|timed out|timeout").expect("valid regex")
});
static UTIL_DIRECTORY_READ_ERR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)EISDIR|is a directory").expect("valid regex"));

/// Reports whether `pattern` contains only safe glob/path characters.
pub fn is_valid_glob(pattern: &str) -> bool {
    UTIL_VALID_GLOB_RE.is_match(pattern)
}

/// Expands one level of `{a,b}` alternatives, returning `None` if invalid.
pub fn expand_brace_glob(pattern: &str) -> Option<Vec<String>> {
    let Some(open) = pattern.find('{') else {
        return is_valid_glob(pattern).then(|| vec![pattern.to_string()]);
    };
    let close_rel = pattern[open + 1..].find('}')?;
    let close_idx = open + 1 + close_rel;
    if pattern[open + 1..close_idx].contains('{') || pattern[close_idx + 1..].contains('}') {
        return None;
    }
    let alts: Vec<&str> = pattern[open + 1..close_idx].split(',').collect();
    if alts.len() > MAX_BRACE_GLOB_ALTERNATIVES {
        return None;
    }
    let prefix = &pattern[..open];
    let suffix = &pattern[close_idx + 1..];
    let mut expanded = Vec::with_capacity(alts.len());
    for alt in alts {
        if alt.is_empty() {
            return None;
        }
        let candidate = format!("{prefix}{alt}{suffix}");
        if !is_valid_glob(&candidate) {
            return None;
        }
        expanded.push(candidate);
    }
    Some(expanded)
}

fn path_pattern_variants(pattern: &str) -> Vec<String> {
    let rooted = UTIL_LEADING_DOT_SLASH_RE.replace(pattern, "").into_owned();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut pending = vec![(rooted, 0usize)];
    while let Some((text, from)) = pending.pop() {
        let Some(rel) = text[from..].find("**/") else {
            if seen.insert(text.clone()) {
                out.push(text);
            }
            continue;
        };
        let at = from + rel;
        pending.push((text.clone(), at + 3));
        pending.push((format!("{}{}", &text[..at], &text[at + 3..]), at));
    }
    out
}

/// Returns `-path` predicates (ORed in escaped parens when multiple) for `find(1)`.
pub fn find_path_args(pattern: &str) -> String {
    let variants = path_pattern_variants(pattern);
    let parts: Vec<String> = variants
        .into_iter()
        .map(|v| format!("-path {}", shell_quote(&format!("*/{v}"))))
        .collect();
    if parts.len() == 1 {
        parts.into_iter().next().unwrap_or_default()
    } else {
        format!(r"\( {} \)", parts.join(" -o "))
    }
}

/// Returns `-name` for bare patterns and `-path` predicates for slash patterns.
pub fn find_pattern_args(pattern: &str) -> String {
    if !pattern.contains('/') {
        format!("-name {}", shell_quote(pattern))
    } else {
        find_path_args(pattern)
    }
}

/// Extracts a literal multi-segment directory prefix before the first glob character
/// (or a single npm `@scope` segment directly inside a `node_modules` root), or `None`.
pub fn literal_dir_prefix(pattern: &str, root: Option<&str>) -> Option<String> {
    let stripped = UTIL_LEADING_DOT_SLASH_RE.replace(pattern, "");
    let first_glob = stripped.find(['?', '*', '['])?;
    let at = stripped[..first_glob].rfind('/')?;
    if at == 0 {
        return None;
    }
    let prefix = &stripped[..at];
    if prefix.contains('/') {
        return Some(prefix.to_string());
    }
    let root = root?;
    if !UTIL_SCOPE_SEGMENT_RE.is_match(prefix) {
        return None;
    }
    let clean_root = root.trim_end_matches('/');
    let root_name = clean_root.rsplit('/').next().unwrap_or(clean_root);
    (root_name == "node_modules").then(|| prefix.to_string())
}

/// Reports whether an error message reads as a sandbox/command deadline timeout.
pub fn is_command_timeout(message: &str) -> bool {
    UTIL_COMMAND_TIMEOUT_RE.is_match(message)
}

/// Formats the actionable timeout error for `find_files`/`search_files`.
pub fn search_timeout_error(
    tool: &str,
    searched: &str,
    pattern: &str,
    seconds: u64,
    hint: &str,
) -> String {
    format!(
        "{tool} timed out after {seconds}s searching {searched} for \"{pattern}\" — the sandbox stopped the command at its deadline, so there is no result (this is not an empty directory). {hint}"
    )
}

/// Returns an actionable error when `path` is missing or not a non-empty string.
pub fn path_arg_error(path: Option<&Value>, tool: &str) -> Option<String> {
    match path.and_then(Value::as_str) {
        Some(s) if !s.trim().is_empty() => None,
        _ => Some(format!(
            "{tool} requires a non-empty \"path\" argument (a file path relative to the project root, e.g. \"api/src/handlers/index.ts\")."
        )),
    }
}

/// Returns a truncation error when a tool call arrived with an empty argument map.
pub fn empty_call_error(input: &Map<String, Value>, tool: &str) -> Option<String> {
    if input.is_empty() {
        Some(format!(
            "{tool} arrived with no arguments at all — the call was cut short, usually a truncated response. Send the whole call again."
        ))
    } else {
        None
    }
}

/// Returns a `list_files` hint when a read/edit failed because the target is a directory.
pub fn directory_read_hint(message: &str, path: &str) -> Option<String> {
    if UTIL_DIRECTORY_READ_ERR_RE.is_match(message) {
        Some(format!(
            "{path} is a directory, not a file. Use list_files to see its contents, then read_file a specific file inside it."
        ))
    } else {
        None
    }
}

// ── Line slicing, HTML outlining, truncation ─────────────────────────────────

/// Result of [`slice_lines`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineWindowResult {
    pub text: String,
    pub offset: usize,
    pub lines: usize,
    pub total_lines: usize,
    pub truncated: bool,
}

/// Returns a 1-based line window (negative `offset` counts from the end), or `None` when
/// neither `offset` nor `limit` is specified.
pub fn slice_lines(
    content: &str,
    offset: Option<f64>,
    limit: Option<f64>,
) -> Option<LineWindowResult> {
    let has_offset = offset.is_some_and(|o| o.is_finite() && o != 0.0);
    let has_limit = limit.is_some_and(|l| l.is_finite() && l > 0.0);
    if !has_offset && !has_limit {
        return None;
    }
    let all: Vec<&str> = content.split('\n').collect();
    let total_lines = all.len();
    let start: usize = if has_offset {
        let trunc_off = offset.unwrap().trunc() as isize;
        if trunc_off < 0 {
            let candidate = total_lines as isize + trunc_off + 1;
            candidate.max(1) as usize
        } else {
            (trunc_off as usize).min(total_lines)
        }
    } else {
        1
    };
    let lim: usize = if has_limit {
        limit.unwrap().trunc() as usize
    } else {
        total_lines - start + 1
    };
    let end = total_lines.min(start.saturating_sub(1).saturating_add(lim));
    let picked = &all[start - 1..end];
    Some(LineWindowResult {
        text: picked.join("\n"),
        offset: start,
        lines: picked.len(),
        total_lines,
        truncated: start > 1 || start - 1 + picked.len() < total_lines,
    })
}

/// JSON-encoded string length of `text`, excluding the surrounding quotes.
pub fn serialized_chars(text: &str) -> usize {
    match serde_json::to_string(text) {
        Ok(encoded) => encoded.len().saturating_sub(2),
        Err(_) => text.len(),
    }
}

/// How many leading lines of `content` fit within `chars` JSON-serialized characters (at least 1).
pub fn lines_within_serialized(content: &str, chars: usize) -> usize {
    let mut used = 0usize;
    let mut lines = 0usize;
    for line in content.split('\n') {
        used += serialized_chars(line) + 2;
        if used > chars && lines > 0 {
            break;
        }
        lines += 1;
    }
    lines.max(1)
}

static UTIL_LOOKS_LIKE_HTML_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*(?:<!doctype\s+html|<html[\s>])").expect("valid regex"));

/// Reports whether `text` begins with an HTML doctype or `<html>` root tag.
pub fn looks_like_html(text: &str) -> bool {
    UTIL_LOOKS_LIKE_HTML_RE.is_match(text)
}

/// Returns a navigable tag outline for an HTML document, or `None` if `text` is not HTML.
pub fn html_outline(text: &str, label: Option<&str>) -> Option<String> {
    if !looks_like_html(text) {
        return None;
    }
    let doc_label = label.filter(|s| !s.is_empty()).unwrap_or("document");
    let format_size = |chars: usize| -> String {
        if chars >= 1024 {
            format!("{} KB", (chars as f64 / 1024.0).round() as usize)
        } else if chars == 1 {
            "1 char".to_string()
        } else {
            format!("{chars} chars")
        }
    };
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<String> = Vec::new();
    let mut skipped = 0usize;
    let mut skipped_chars = 0usize;
    let mut truncated = false;
    let flush_skipped = |out: &mut Vec<String>, skipped: &mut usize, skipped_chars: &mut usize| {
        if *skipped == 0 {
            return;
        }
        let plural = if *skipped == 1 { "" } else { "s" };
        out.push(format!(
            "        … {} more line{plural} ({}) …",
            *skipped,
            format_size(*skipped_chars)
        ));
        *skipped = 0;
        *skipped_chars = 0;
    };
    for (i, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if !trimmed.is_empty() && trimmed.starts_with('<') {
            if out.len() >= MAX_HTML_OUTLINE_LINES {
                truncated = true;
                break;
            }
            flush_skipped(&mut out, &mut skipped, &mut skipped_chars);
            let shown = if trimmed.len() > MAX_HTML_OUTLINE_LINE_CHARS {
                format!(
                    "{}… ({} chars on this line)",
                    trim_utf8(trimmed, MAX_HTML_OUTLINE_LINE_CHARS),
                    trimmed.len()
                )
            } else {
                trimmed.to_string()
            };
            out.push(format!("{:>6}  {shown}", i + 1));
        } else {
            skipped += 1;
            skipped_chars += line.len() + 1;
        }
    }
    flush_skipped(&mut out, &mut skipped, &mut skipped_chars);
    let mut header = format!(
        "OUTLINE of {doc_label} — {}, {} lines. Its tags and the tags that open each section, one line each; tag bodies (CSS, JS, text) are not shown.",
        format_size(text.len()),
        lines.len()
    );
    if truncated {
        header.push_str(&format!(
            " (Outline capped at {MAX_HTML_OUTLINE_LINES} lines.)"
        ));
    }
    Some(format!("{header}\n\n{}", out.join("\n")))
}

/// Truncates `s` to `max_length` bytes with a trailing truncation notice.
pub fn truncate(s: &str, max_length: usize) -> String {
    if s.len() <= max_length {
        return s.to_string();
    }
    format!("{}\n\n... (truncated)", trim_utf8(s, max_length))
}

static UTIL_RUN_TALLY_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*\d+ (?:failed|passed|flaky|skipped|did not run|interrupted)\b[^\n]{0,40}$")
        .expect("valid regex")
});
static UTIL_FAILURE_TALLY_STOP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*\d+ (?:passed|failed|flaky|skipped|did not run)\b").expect("valid regex")
});
static UTIL_ANSI_ESCAPE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").expect("valid regex"));
static UTIL_FAIL_HDR_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*\d+\)\s+(?:\[[^\]\n]*\]\s*›\s*)?").expect("valid regex"));
static UTIL_FAIL_NUM_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*\d+\)\s*").expect("valid regex"));
pub(crate) static UTIL_RETRY_START_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*Retry #\d+\b").expect("valid regex"));

pub(crate) fn match_failure_block_header(line: &str) -> Option<String> {
    let m = UTIL_FAIL_HDR_PREFIX_RE.find(line)?;
    let rest = &line[m.end()..];
    if !rest.contains('›') {
        return None;
    }
    let trimmed = rest.trim_end_matches([' ', '\t', '\r', '─']);
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Extracts numbered Playwright failure blocks, merging retry sections under the original test identity.
pub fn failure_blocks(s: &str) -> Vec<String> {
    let no_ansi = UTIL_ANSI_ESCAPE_RE.replace_all(s, "");
    let clean = strip_control_chars(&no_ansi);
    let mut blocks: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let flush = |blocks: &mut Vec<String>, current: &mut Vec<&str>| {
        if !current.is_empty() {
            blocks.push(
                current
                    .join("\n")
                    .trim_end_matches([' ', '\t', '\r', '\n'])
                    .to_string(),
            );
            current.clear();
        }
    };
    for line in clean.split('\n') {
        if match_failure_block_header(line).is_some() {
            flush(&mut blocks, &mut current);
            current.push(line);
        } else if !current.is_empty() {
            if UTIL_FAILURE_TALLY_STOP_RE.is_match(line) {
                flush(&mut blocks, &mut current);
            } else {
                current.push(line);
            }
        }
    }
    flush(&mut blocks, &mut current);

    let mut merged: Vec<String> = Vec::new();
    let mut tests: HashMap<String, usize> = HashMap::new();
    for block in blocks {
        let nl = block.find('\n');
        let header = nl.map_or(block.as_str(), |pos| &block[..pos]);
        let identity = UTIL_FAIL_NUM_PREFIX_RE
            .replace(header, "")
            .trim_end_matches([' ', '\t', '\r', '─'])
            .to_string();
        if let (Some(&prev_idx), Some(pos)) = (tests.get(&identity), nl) {
            if UTIL_RETRY_START_RE.is_match(&block[pos + 1..]) {
                merged[prev_idx].push_str(&block[pos..]);
                continue;
            }
        }
        tests.insert(identity, merged.len());
        merged.push(block);
    }
    merged
}

fn with_run_tally(original: &str, cut: String) -> String {
    let mut lost: Vec<String> = Vec::new();
    for m in UTIL_RUN_TALLY_LINE_RE.find_iter(original) {
        let line = m.as_str().trim();
        if !cut.contains(line) {
            lost.push(line.to_string());
        }
    }
    if lost.is_empty() {
        return cut;
    }
    format!("{cut}\n[run tally] {}", lost.join(" · "))
}

fn truncate_middle_body(s: &str, max_length: usize) -> String {
    const NOTICE_RESERVE: usize = 140;
    let failures = failure_blocks(s);
    if max_length <= NOTICE_RESERVE && failures.is_empty() {
        return trim_utf8(s, max_length).to_string();
    }
    let budget = max_length.saturating_sub(NOTICE_RESERVE);
    if !failures.is_empty() {
        let head_len = 400.min(budget / 10);
        let tail_len = 600.min(budget / 10);
        let names: Vec<&str> = failures
            .iter()
            .map(|b| b.split('\n').next().unwrap_or(b.as_str()))
            .collect();
        let mut names_len: usize = names.iter().map(|n| n.len()).sum();
        if names.len() > 1 {
            names_len += names.len() - 1;
        }
        let mut room = budget
            .saturating_sub(head_len)
            .saturating_sub(tail_len)
            .saturating_sub(names_len)
            .saturating_sub(failures.len());
        let mut kept: Vec<String> = Vec::with_capacity(failures.len());
        let mut detailed = 0usize;
        for (i, block) in failures.iter().enumerate() {
            let body = block
                .find('\n')
                .map(|nl| block[nl + 1..].trim_end_matches([' ', '\t', '\r', '\n']))
                .unwrap_or("");
            let details = if !body.is_empty() && room >= 200 {
                bounded_failure_text(body, 1500.min(room))
            } else {
                String::new()
            };
            if !details.is_empty() {
                room = room.saturating_sub(details.len());
                kept.push(format!("{}\n{details}", names[i]));
                detailed += 1;
            } else {
                kept.push(names[i].to_string());
            }
        }
        let left = failures.len().saturating_sub(detailed);
        let left_suffix = if left > 0 {
            format!(", {left} with details omitted")
        } else {
            String::new()
        };
        return format!(
            "{}\n\n... [middle truncated — progress lines left out; all {} failure blocks named{left_suffix}] ...\n\n{}\n\n{}",
            trim_utf8(s, head_len),
            failures.len(),
            kept.join("\n"),
            suffix_utf8(s, tail_len)
        );
    }
    let head_len = (budget as f64 * 0.4) as usize;
    let tail_len = budget - head_len;
    let omitted = s.len().saturating_sub(head_len + tail_len);
    format!(
        "{}\n\n... [middle truncated — {omitted} chars omitted; the head AND the tail are shown, a failing command's error is usually near the end] ...\n\n{}",
        trim_utf8(s, head_len),
        suffix_utf8(s, tail_len)
    )
}

/// Keeps head, tail, failure blocks, and run tallies while eliding the middle.
pub fn truncate_middle(s: &str, max_length: usize) -> String {
    if s.len() <= max_length {
        return s.to_string();
    }
    let inner = (max_length / 2).max(max_length.saturating_sub(200));
    with_run_tally(s, truncate_middle_body(s, inner))
}

// ── Whitespace-tolerant replace & parse checks ────────────────────────────────

static UTIL_NORM_PUNCT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*([,;:{}()\[\]=<>.])\s*").expect("valid regex"));
static UTIL_NORM_SPACE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("valid regex"));
static UTIL_PARSE_CHECKABLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(m?js|cjs|jsx|ts|tsx|mts|cts|json)$").expect("valid regex"));
static UTIL_TSCONFIG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:ts|js)config(?:\.[^/\\]+)?\.json$").expect("valid regex"));
static UTIL_JS_EXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(m?js|cjs)$").expect("valid regex"));
static UTIL_TSX_EXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.tsx?$").expect("valid regex"));
static UTIL_MISSING_PARSER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)Cannot find module|not found").expect("valid regex"));

/// Replaces a unique contiguous line run matching `old_string` under whitespace/punctuation
/// normalization, returning `None` if 0 or >1 matches exist.
pub fn whitespace_tolerant_replace(
    content: &str,
    old_string: &str,
    new_string: &str,
) -> Option<String> {
    let norm = |s: &str| -> String {
        let p = UTIL_NORM_PUNCT_RE.replace_all(s, "$1");
        UTIL_NORM_SPACE_RE.replace_all(&p, " ").trim().to_string()
    };
    let file_lines: Vec<&str> = content.split('\n').collect();
    let norm_old: Vec<String> = old_string.split('\n').map(norm).collect();
    if norm_old.is_empty() || norm_old.iter().all(|l| l.is_empty()) {
        return None;
    }
    let mut match_start: Option<usize> = None;
    if file_lines.len() >= norm_old.len() {
        for i in 0..=file_lines.len() - norm_old.len() {
            let ok = norm_old
                .iter()
                .enumerate()
                .all(|(j, expected)| norm(file_lines[i + j]) == *expected);
            if ok {
                if match_start.is_some() {
                    return None;
                }
                match_start = Some(i);
            }
        }
    }
    let start = match_start?;
    let mut out_lines: Vec<&str> = Vec::with_capacity(file_lines.len() - norm_old.len() + 1);
    out_lines.extend_from_slice(&file_lines[..start]);
    out_lines.push(new_string);
    out_lines.extend_from_slice(&file_lines[start + norm_old.len()..]);
    Some(out_lines.join("\n"))
}

/// Reports whether `path` has a file extension supported by [`parse_check_command`].
pub fn parse_checkable(path: &str) -> bool {
    UTIL_PARSE_CHECKABLE_RE.is_match(path)
}

const SAME_MODULE_PROBE: &str = "try{const x=['.ts','.tsx','.js','.jsx'];\
const ext=(f)=>f.slice(f.lastIndexOf('.'));const stem=(f)=>f.slice(0,f.lastIndexOf('.'));\
const i=p.lastIndexOf('/');const b=p.slice(i+1);if(x.includes(ext(b))){\
const s=require('fs').readdirSync(i<0?'.':p.slice(0,i)||'/')\
.filter((f)=>f!==b&&x.includes(ext(f))&&stem(f)===stem(b)).sort();\
if(s.length)console.log('MOL_SAME_MODULE '+JSON.stringify(s))}}catch(_error){}";

/// Returns a warning note when sibling files in the same folder shadow the written TS/JS module.
pub fn same_module_note(path: &str, stdout: &str) -> Option<String> {
    let mark_line = stdout
        .split('\n')
        .find(|l| l.starts_with(SAME_MODULE_MARK))?;
    let others: Vec<String> = serde_json::from_str(&mark_line[SAME_MODULE_MARK.len()..]).ok()?;
    if others.is_empty() {
        return None;
    }
    let name = path.rsplit('/').next().unwrap_or(path);
    let stem = name.rfind('.').map_or(name, |dot| &name[..dot]);
    let all_ts =
        UTIL_TSX_EXT_RE.is_match(name) && others.iter().all(|o| UTIL_TSX_EXT_RE.is_match(o));
    let listed = others
        .iter()
        .map(|o| format!("`{o}`"))
        .collect::<Vec<_>>()
        .join(" and ");
    let verb = if others.len() == 1 {
        "answers"
    } else {
        "answer"
    };
    let specifier = format!("`./{stem}.js`");
    if !all_ts {
        return Some(format!(
            "{listed} in this folder also {verb} the import {specifier}, and the type-checker and the bundler can load different ones of these files. Keep one and delete the others."
        ));
    }
    let loaded = format!("{stem}.ts");
    if name == loaded {
        Some(format!(
            "{listed} in this folder also {verb} the import {specifier}. TypeScript and Vite load this file (`{loaded}`), so {listed} never runs, but it is still type-checked and shipped. If this file replaces it, delete {listed}."
        ))
    } else {
        Some(format!(
            "`{loaded}` in this folder also answers the import {specifier}, and TypeScript and Vite load `{loaded}`, so the code in this file never runs. Put it in `{loaded}`, or delete `{loaded}` if this file replaces it."
        ))
    }
}

/// Returns a fast syntax-check shell command for JS/TS/JSON/tsconfig files, or `None`.
pub fn parse_check_command(path: &str) -> Option<String> {
    if !parse_checkable(path) {
        return None;
    }
    let q = shell_quote(path);
    if UTIL_JS_EXT_RE.is_match(path) {
        return Some(format!("node --check {q}"));
    }
    let base = path.rsplit('/').next().unwrap_or(path);
    if UTIL_TSCONFIG_RE.is_match(base) {
        return Some(format!(
            "node -e \"const p=process.argv[1];const src=require('fs').readFileSync(p,'utf8');\
const ts=require('typescript');const r=ts.parseConfigFileTextToJson(p,src);\
if(r.error){{const d=r.error;const at=d.start||0;const before=src.slice(0,at);\
const nl=String.fromCharCode(10);const lines=src.split(nl);\
const line=before.split(nl).length;const col=at-before.lastIndexOf(nl);\
const shown=(lines[line-1]||'').slice(0,240);\
console.error(line+':'+col+': '+ts.flattenDiagnosticMessageText(d.messageText,' ')+nl+shown+nl+' '.repeat(Math.min(col-1,240))+'^');process.exit(1)}}\" {q}"
        ));
    }
    if path.ends_with(".json") {
        return Some(format!(
            "node -e \"JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))\" {q}"
        ));
    }
    Some(format!(
        "node -e \"const p=process.argv[1];const src=require('fs').readFileSync(p,'utf8');\
{SAME_MODULE_PROBE}\
try{{require('esbuild').transformSync(src,{{loader:p.endsWith('x')?'tsx':'ts',logLevel:'silent'}})}}\
catch(e){{const m=(e.errors||[])[0];if(!m||!m.location)throw e;const l=m.location;\
console.error(l.line+':'+(l.column+1)+': '+m.text+String.fromCharCode(10)+l.lineText.slice(0,240)+String.fromCharCode(10)+' '.repeat(Math.min(l.column,240))+'^');process.exit(1)}}\" {q}"
    ))
}

/// Extracts syntax error text from a failed parse check, or `None` if clean or parser missing.
pub fn parse_check_problem(result: &ExecResult) -> Option<String> {
    if result.exit_code == 0 {
        return None;
    }
    let text = if !result.stderr.trim().is_empty() {
        result.stderr.trim()
    } else {
        result.stdout.trim()
    };
    if text.is_empty() {
        return None;
    }
    if UTIL_MISSING_PARSER_RE.is_match(text) && !text.contains("SyntaxError") {
        return None;
    }
    Some(trim_utf8(text, 1200).to_string())
}

/// Identifies a line fused by a replacement that dropped a trailing newline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FusedLineResult {
    pub line: usize,
    pub text: String,
}

/// Checks whether `new_string` in `content` is immediately followed on the same line by more text.
pub fn fused_line(content: &str, new_string: &str) -> Option<FusedLineResult> {
    if new_string.is_empty() {
        return None;
    }
    let bytes = content.as_bytes();
    let mut offset = 0usize;
    while offset + new_string.len() <= content.len() {
        let rel = content[offset..].find(new_string)?;
        let at = offset + rel;
        let ends_at = at + new_string.len();
        if ends_at >= bytes.len() || bytes[ends_at] == b'\n' {
            offset = at + 1;
            while offset < content.len() && !content.is_char_boundary(offset) {
                offset += 1;
            }
            continue;
        }
        let line_start = content[..at].rfind('\n').map_or(0, |p| p + 1);
        let line_end = content[ends_at..]
            .find('\n')
            .map_or(content.len(), |p| ends_at + p);
        let line_num = content[..line_start]
            .bytes()
            .filter(|&b| b == b'\n')
            .count()
            + 1;
        return Some(FusedLineResult {
            line: line_num,
            text: content[line_start..line_end].to_string(),
        });
    }
    None
}
