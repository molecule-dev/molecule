//! Suite-overlap collision rule, target normalization, config/env preservation,
//! narrowed re-run command composition, and diagnosis vs. proof classification.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use fancy_regex::Regex as FancyRegex;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use super::command_plan::logical_command_text;
use super::command_position::{
    LocatedCommandSegment, command_segments, located_command_segments, statement_boundary,
};
use super::no_test_run::command_runs_no_tests;
use super::request_test_exclusions::escape_regex_literal;
use super::shell_quote;
pub use super::types::RunEnvSetting;
use super::utilities::{posix_normalize, posix_resolve, suite_run_statements};
use super::utilities_failures::matching_excluded_titles;

static HEREDOC_RE: LazyLock<FancyRegex> = LazyLock::new(|| {
    FancyRegex::new(r#"<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b"#).expect("valid regex")
});
static NAMED_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(?:\b(?:HOST|BASE_URL|PLAYWRIGHT_BASE_URL|E2E_BASE_URL)|--variable\s+host)\s*=\s*['"]?([^\s'"|;&]+)"#,
    )
    .expect("valid regex")
});
static BARE_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)https?://[^\s'"|;&]+"#).expect("valid regex"));
static SCHEME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://").expect("valid regex"));
static LOCALHOST_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|\[::1\])$").expect("valid regex")
});
static NAMES_CONFIG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|\s)(?:-c|--config)(?:\s+|=)").expect("valid regex"));
static FILE_REDIRECT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(^|\s)(&>>?|1?>>?)(\s*)(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))"#)
        .expect("valid regex")
});
static DEVICE_TARGET_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/dev/").expect("valid regex"));
static ARGUMENT_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#""(?:\\.|[^"\\])*"|'[^']*'|\S+"#).expect("valid regex"));
static DIGITS_ONLY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+$").expect("valid regex"));
static ARGUMENT_REDIRECT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)(?:&?\d+|-|[^\s;&|()<>]*)?$")
        .expect("valid regex")
});
static ARGUMENT_REDIRECT_OPERATOR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)$").expect("valid regex"));
static GREP_EMBEDDED_PATTERN_FLAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:--(?:regexp|file)=|-[ef].)").expect("valid regex"));
static PLATFORM_RECORDING_TRACE_RE: LazyLock<FancyRegex> = LazyLock::new(|| {
    FancyRegex::new(r"\s*--trace=retain-on-failure(?![\w-])").expect("valid regex")
});
static LAST_FAILED_FLAG_RE: LazyLock<FancyRegex> =
    LazyLock::new(|| FancyRegex::new(r"\s*--last-failed(?!-)").expect("valid regex"));
static RETRIES_FLAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*--retries(?:[= ]\d+)?").expect("valid regex"));
static GREP_INVERT_BOUNDARY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"--grep-invert\b").expect("valid regex"));
static WHITESPACE_RUN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("valid regex"));
static ENV_WORD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(^|[\s;&|(])(?:export[ \t]+|env[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|"[^"]*"|[^\s;&|]+)"#)
        .expect("valid regex")
});
static LITERAL_DIR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_./+-]+$").expect("valid regex"));
static LOCATION_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.*?)(:\d+(?::\d+)?)$").expect("valid regex"));
static LEADING_DOT_SEGMENTS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\.{1,2}/)+").expect("valid regex"));
static DOT_RELATIVE_SELECTION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\.\.?/)+[A-Za-z0-9_./+@-]*$").expect("valid regex"));
static PLAYWRIGHT_RUN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:@playwright/test|playwright)(?:@\S+)?\s+test(?:\s|$)").expect("valid regex")
});
static NON_WHITESPACE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\S+").expect("valid regex"));
static NAMED_SELECTION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\.(?:spec|test)\.[cm]?[jt]sx?\b|\.[cm]?[jt]sx?:\d+").expect("valid regex")
});
static FILTERED_SELECTION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|\s)(?:-g|--grep|--grep-invert|-G|--last-failed|--only-changed)\b")
        .expect("valid regex")
});
static GREP_INVERT_VALUE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:^|[\s;&|(])(?:--grep-invert|-G)(?:=|\s+)(?:'([^']*)'|"([^"]*)"|([^\s;&|]+))"#)
        .expect("valid regex")
});
static MAX_FAILURES_FLAG_RE: LazyLock<FancyRegex> = LazyLock::new(|| {
    FancyRegex::new(r"(?:^|[\s;&|(])--max-failures(?![-\w])").expect("valid regex")
});
static MAX_FAILURES_VALUE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:^|[\s;&|(])--max-failures(?:=|\s+)(['"]?)(\d[\d_]*)"#).expect("valid regex")
});
static TRAILING_HSPACE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[ \t]*$").expect("valid regex"));
static LEADING_HSPACE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ \t]*").expect("valid regex"));
static LEADING_CHAIN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ \t]*(?:&&|\|\||;)[ \t]*").expect("valid regex"));

const FILE_READERS: &[&str] = &["cat", "head", "tail"];
const GREP_READERS: &[&str] = &["egrep", "fgrep", "grep"];
const GREP_PATTERN_FLAGS: &[&str] = &["-e", "--regexp", "-f", "--file"];

const SUITE_VALUE_FLAGS: &[&str] = &[
    "--add-reporter",
    "--browser",
    "-c",
    "--config",
    "--global-timeout",
    "-g",
    "--grep",
    "-G",
    "--grep-invert",
    "--last-failed-file",
    "--max-failures",
    "--output",
    "--repeat-each",
    "--reporter",
    "--retries",
    "--run-agents",
    "--shard",
    "--test-list",
    "--test-list-invert",
    "--timeout",
    "--trace",
    "--tsconfig",
    "--ui-host",
    "--ui-port",
    "--update-source-method",
    "-j",
    "--workers",
];

const SUITE_OPTIONAL_VALUE_FLAGS: &[&str] =
    &["--debug", "--only-changed", "-u", "--update-snapshots"];
const SUITE_VARIADIC_VALUE_FLAGS: &[&str] = &["--project"];

/// Key host code sets on an `exec_command` input object to mark a platform-composed proof launch.
pub const PLATFORM_PROOF_KEY: &str = "@molecule/api-ai-tools/platform-proof";

/// Options for [`scoped_rerun_command`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ScopedRerunOptions {
    pub suite_settings: bool,
}

/// One suite run in flight, as checked by [`suite_run_in_the_way`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuiteRunInFlight {
    pub runs_suite: bool,
    pub target: String,
    #[serde(default)]
    pub stopped_by_command: bool,
}

/// Context a caller knows about a run being classified by [`is_diagnosis_run`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosisRunContext {
    #[serde(default)]
    pub approved_exclusions: Vec<String>,
    #[serde(default)]
    pub platform_proof: bool,
}

fn unquoted(word: &str) -> &str {
    let s = word.strip_prefix(['\'', '"']).unwrap_or(word);
    s.strip_suffix(['\'', '"']).unwrap_or(s)
}

fn strip_matching_quotes(word: &str) -> &str {
    let b = word.as_bytes();
    if b.len() >= 2
        && ((b[0] == b'\'' && b[b.len() - 1] == b'\'') || (b[0] == b'"' && b[b.len() - 1] == b'"'))
    {
        &word[1..word.len() - 1]
    } else {
        word
    }
}

/// Strips heredoc bodies while retaining headers.
pub fn without_heredocs(command: &str) -> String {
    if !command.contains("<<") {
        return command.to_string();
    }
    HEREDOC_RE.replace_all(command, " ").into_owned()
}

/// Comparable key for the server a suite command targets (`"local"` or `host[:port]`).
pub fn suite_command_target(command: &str) -> String {
    let logical = logical_command_text(command);
    let text = without_heredocs(&logical);
    let named = NAMED_TARGET_RE
        .captures(&text)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
        .or_else(|| BARE_URL_RE.find(&text).map(|m| m.as_str()));
    let Some(named) = named else {
        return "local".to_string();
    };
    let value = named.trim();
    let candidate = if SCHEME_RE.is_match(value) {
        value.to_string()
    } else {
        format!("http://{value}")
    };
    match Url::parse(&candidate) {
        Ok(url) => {
            let host = url.host_str().unwrap_or("").to_ascii_lowercase();
            if host.is_empty() {
                return value.to_ascii_lowercase();
            }
            if !LOCALHOST_RE.is_match(&host) {
                return match url.port() {
                    Some(port) => format!("{host}:{port}"),
                    None => host,
                };
            }
            "local".to_string()
        }
        Err(_) => value.to_ascii_lowercase(),
    }
}

/// Target of the actual Playwright step, including inherited exports in scope.
pub fn playwright_command_target(command: &str, last: bool) -> String {
    let steps = located_command_segments(command);
    let runners: Vec<usize> = steps
        .iter()
        .enumerate()
        .filter_map(|(idx, step)| {
            let seg = step.segment.as_ref()?;
            (seg.program == "playwright" && seg.args.first().map(|s| s.as_str()) == Some("test"))
                .then_some(idx)
        })
        .collect();
    let Some(&runner_idx) = (if last {
        runners.last()
    } else {
        runners.first()
    }) else {
        return suite_command_target(command);
    };
    let runner = &steps[runner_idx];
    let mut parts: Vec<String> = Vec::new();
    let prefix = match (runner.start, runner.program_offset) {
        (Some(s), Some(p)) if s <= p && p <= command.len() => command[s..p].to_string(),
        _ => runner.assignments.join(" "),
    };
    parts.push(prefix);
    for step in steps[..runner_idx].iter().rev() {
        let same_scope = step
            .shell_scope
            .iter()
            .enumerate()
            .all(|(i, s)| runner.shell_scope.get(i) == Some(s));
        let is_env =
            step.segment.is_none() || step.segment.as_ref().is_some_and(|s| s.program == "export");
        if same_scope && is_env {
            let text = step
                .segment
                .as_ref()
                .map(|s| s.text.clone())
                .unwrap_or_else(|| step.assignments.join(" "));
            parts.push(text);
        }
    }
    suite_command_target(&parts.join("; "))
}

/// Whether a Playwright statement already names its own `--config` / `-c`.
pub fn names_suite_config(command: &str) -> bool {
    NAMES_CONFIG_RE.is_match(command)
}

struct PlaywrightStatement {
    start: usize,
    end: usize,
    after_runner: usize,
}

fn playwright_statement(command: &str) -> Option<PlaywrightStatement> {
    for located in located_command_segments(command) {
        let Some(seg) = located.segment else {
            continue;
        };
        if !PLAYWRIGHT_RUN_RE.is_match(&seg.text) {
            continue;
        }
        let (Some(start), Some(end), Some(prog_off)) =
            (located.start, located.end, located.program_offset)
        else {
            return None;
        };
        let rest = command.get(prog_off..)?;
        let subcommand = NON_WHITESPACE_RE.find_iter(rest).nth(1)?;
        return Some(PlaywrightStatement {
            start,
            end,
            after_runner: prog_off + subcommand.end(),
        });
    }
    None
}

/// Adds `--config <config>` to the Playwright invocation when it does not already name one.
pub fn with_suite_config(command: &str, config: Option<&str>) -> String {
    let Some(config) = config.filter(|c| !c.is_empty()) else {
        return command.to_string();
    };
    let Some(run) = playwright_statement(command) else {
        return command.to_string();
    };
    if names_suite_config(&command[run.start..run.end]) {
        return command.to_string();
    }
    format!(
        "{} --config {}{}",
        &command[..run.after_runner],
        shell_quote(config),
        &command[run.after_runner..]
    )
}

#[derive(Clone, Copy)]
struct CommandSpan {
    start: usize,
    end: usize,
}

struct TextEdit {
    start: usize,
    end: usize,
    text: String,
}

fn word_spans(command: &str) -> Vec<CommandSpan> {
    ARGUMENT_WORD_RE
        .find_iter(command)
        .map(|m| CommandSpan {
            start: m.start(),
            end: m.end(),
        })
        .collect()
}

fn inside_word(at: usize, words: &[CommandSpan]) -> bool {
    words.iter().any(|w| at > w.start && at < w.end)
}

fn apply_text_edits(command: &str, mut edits: Vec<TextEdit>) -> String {
    edits.sort_by_key(|a| std::cmp::Reverse(a.start));
    let mut out = command.to_string();
    for edit in edits {
        if edit.start <= edit.end && edit.end <= out.len() {
            out.replace_range(edit.start..edit.end, &edit.text);
        }
    }
    out
}

fn fresh_redirect_edits(
    statement: &str,
    offset: usize,
    words: &[CommandSpan],
    fresh: &mut HashMap<String, String>,
) -> Vec<TextEdit> {
    let mut edits = Vec::new();
    for caps in FILE_REDIRECT_RE.captures_iter(statement) {
        let Some(full) = caps.get(0) else {
            continue;
        };
        let before = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let op = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let space = caps.get(3).map(|m| m.as_str()).unwrap_or("");
        let single = caps.get(4).map(|m| m.as_str());
        let double = caps.get(5).map(|m| m.as_str());
        let target = single
            .or(double)
            .or_else(|| caps.get(6).map(|m| m.as_str()))
            .unwrap_or("");
        if inside_word(offset + full.start() + before.len(), words) {
            continue;
        }
        if target.is_empty() || DEVICE_TARGET_RE.is_match(target) {
            continue;
        }
        if target.starts_with('&') || target.starts_with('(') || DIGITS_ONLY_RE.is_match(target) {
            continue;
        }
        let quote = if single.is_some() || double.is_some() {
            1
        } else {
            0
        };
        let start = offset + full.start() + before.len() + op.len() + space.len() + quote;
        let rewritten = format!("{target}.rerun.log");
        fresh.insert(target.to_string(), rewritten.clone());
        edits.push(TextEdit {
            start,
            end: start + target.len(),
            text: rewritten,
        });
    }
    edits
}

fn fresh_tee_edits(
    statement: &str,
    offset: usize,
    fresh: &mut HashMap<String, String>,
) -> Vec<TextEdit> {
    struct WordPos<'a> {
        text: &'a str,
        start: usize,
    }
    let words: Vec<WordPos<'_>> = ARGUMENT_WORD_RE
        .find_iter(statement)
        .map(|m| WordPos {
            text: m.as_str(),
            start: offset + m.start(),
        })
        .collect();
    let program = words
        .iter()
        .position(|w| unquoted(w.text).trim_end_matches('/').rsplit('/').next() == Some("tee"));
    let Some(program) = program else {
        return Vec::new();
    };
    let mut edits = Vec::new();
    for word in &words[program + 1..] {
        let bare = unquoted(word.text);
        if bare.is_empty() || bare.starts_with('-') || DEVICE_TARGET_RE.is_match(bare) {
            continue;
        }
        let quote = if word.text.starts_with(['\'', '"']) {
            1
        } else {
            0
        };
        let rewritten = format!("{bare}.rerun.log");
        fresh.insert(bare.to_string(), rewritten.clone());
        edits.push(TextEdit {
            start: word.start + quote,
            end: word.start + word.text.len() - quote,
            text: rewritten,
        });
    }
    edits
}

struct RunnerOutputStatement {
    start: usize,
    end: usize,
    tee: bool,
}

fn runner_output_statements(command: &str) -> Option<Vec<RunnerOutputStatement>> {
    let located = located_command_segments(command);
    let at = located.iter().position(|e| {
        e.segment
            .as_ref()
            .is_some_and(|s| PLAYWRIGHT_RUN_RE.is_match(&s.text))
    })?;
    let place = |entry: &LocatedCommandSegment, tee: bool| -> Option<RunnerOutputStatement> {
        let (start, raw_end) = (entry.start?, entry.end?);
        let end = statement_boundary(command, start, raw_end)
            .map(|b| b.text_end)
            .unwrap_or(raw_end);
        Some(RunnerOutputStatement { start, end, tee })
    };
    let first = place(located.get(at)?, false)?;
    let mut statements = vec![first];
    for entry in &located[at + 1..] {
        if entry.separator != "|" {
            break;
        }
        let is_tee = entry.segment.as_ref().is_some_and(|s| s.program == "tee");
        if let Some(stage) = place(entry, is_tee) {
            statements.push(stage);
        }
    }
    Some(statements)
}

fn fresh_report_read_edits(
    command: &str,
    statements: &[RunnerOutputStatement],
    fresh: &HashMap<String, String>,
) -> Vec<TextEdit> {
    if fresh.is_empty() {
        return Vec::new();
    }
    let after = statements.iter().map(|s| s.end).max().unwrap_or(0);
    let mut edits = Vec::new();
    for entry in located_command_segments(command) {
        let (Some(seg), Some(start), Some(end), Some(program_offset)) =
            (entry.segment, entry.start, entry.end, entry.program_offset)
        else {
            continue;
        };
        if start < after {
            continue;
        }
        let all_files = FILE_READERS.contains(&seg.program.as_str());
        let grep = GREP_READERS.contains(&seg.program.as_str());
        if !all_files && !grep {
            continue;
        }
        let Some(text) = command.get(start..end) else {
            continue;
        };
        struct WordPos<'a> {
            text: &'a str,
            start: usize,
        }
        let words: Vec<WordPos<'_>> = ARGUMENT_WORD_RE
            .find_iter(text)
            .map(|m| WordPos {
                text: m.as_str(),
                start: start + m.start(),
            })
            .collect();
        let Some(program) = words.iter().position(|w| w.start == program_offset) else {
            continue;
        };
        let mut pattern_pending = grep;
        let mut i = program + 1;
        while i < words.len() {
            let word = &words[i];
            if ARGUMENT_REDIRECT_OPERATOR_RE.is_match(word.text) {
                i += 2;
                continue;
            }
            if ARGUMENT_REDIRECT_RE.is_match(word.text) {
                i += 1;
                continue;
            }
            let flag = unquoted(word.text);
            if flag.starts_with('-') && flag != "-" {
                if grep {
                    if GREP_PATTERN_FLAGS.contains(&flag) {
                        pattern_pending = false;
                        i += 2;
                        continue;
                    } else if GREP_EMBEDDED_PATTERN_FLAG_RE.is_match(flag) {
                        pattern_pending = false;
                    }
                }
                i += 1;
                continue;
            }
            if pattern_pending {
                pattern_pending = false;
                i += 1;
                continue;
            }
            if let Some(to) = fresh.get(unquoted(word.text)) {
                let quote = if word.text.starts_with(['\'', '"']) {
                    1
                } else {
                    0
                };
                edits.push(TextEdit {
                    start: word.start + quote,
                    end: word.start + word.text.len() - quote,
                    text: to.clone(),
                });
            }
            i += 1;
        }
    }
    edits
}

fn redirect_runner_outputs_to_fresh_files(command: &str) -> String {
    let Some(statements) = runner_output_statements(command) else {
        return command.to_string();
    };
    let words = word_spans(command);
    let mut edits = Vec::new();
    let mut fresh = HashMap::new();
    for statement in &statements {
        if let Some(text) = command.get(statement.start..statement.end) {
            edits.extend(fresh_redirect_edits(
                text,
                statement.start,
                &words,
                &mut fresh,
            ));
            if statement.tee {
                edits.extend(fresh_tee_edits(text, statement.start, &mut fresh));
            }
        }
    }
    edits.extend(fresh_report_read_edits(command, &statements, &fresh));
    apply_text_edits(command, edits)
}

fn rewrite_positional_selections<F>(args: &str, mut rewrite: F) -> String
where
    F: FnMut(&str) -> Option<String>,
{
    struct ArgWord<'a> {
        text: &'a str,
        start: usize,
    }
    let words: Vec<ArgWord<'_>> = ARGUMENT_WORD_RE
        .find_iter(args)
        .map(|m| ArgWord {
            text: m.as_str(),
            start: m.start(),
        })
        .collect();
    let mut edits: HashMap<usize, Option<String>> = HashMap::new();
    let mut at = 0usize;
    while at < words.len() {
        let word = words[at].text;
        if ARGUMENT_REDIRECT_OPERATOR_RE.is_match(word) {
            at += 2;
            continue;
        }
        if ARGUMENT_REDIRECT_RE.is_match(word) {
            at += 1;
            continue;
        }
        if word.starts_with('-') && word != "-" {
            if word.contains('=') {
                at += 1;
                continue;
            }
            if SUITE_OPTIONAL_VALUE_FLAGS.contains(&word) {
                let next_is_val = words.get(at + 1).is_some_and(|w| !w.text.starts_with('-'));
                at += if next_is_val { 2 } else { 1 };
                continue;
            }
            if SUITE_VARIADIC_VALUE_FLAGS.contains(&word) {
                at += 1;
                while at < words.len() && !words[at].text.starts_with('-') {
                    at += 1;
                }
                continue;
            }
            at += if SUITE_VALUE_FLAGS.contains(&word) {
                2
            } else {
                1
            };
            continue;
        }
        edits.insert(at, rewrite(word));
        at += 1;
    }
    let bytes = args.as_bytes();
    let mut out = String::with_capacity(args.len());
    let mut cursor = 0usize;
    for (i, word) in words.iter().enumerate() {
        let Some(replacement) = edits.get(&i) else {
            continue;
        };
        let mut start = word.start;
        if replacement.is_none() {
            while start > cursor && bytes[start - 1].is_ascii_whitespace() {
                start -= 1;
            }
        }
        out.push_str(&args[cursor..start]);
        if let Some(rep) = replacement {
            out.push_str(rep);
        }
        cursor = word.start + word.text.len();
    }
    out.push_str(&args[cursor..]);
    out
}

fn drop_superseded_selections(args: &str, locations: &[String]) -> String {
    if locations.is_empty() {
        return args.to_string();
    }
    rewrite_positional_selections(args, |_| None)
}

/// Absolute working directory of the first `playwright test` statement in `command`, or `None`.
pub fn suite_run_directory(command: &str, cwd: Option<&str>) -> Option<String> {
    let mut dirs: HashMap<String, Option<String>> = HashMap::new();
    let initial = cwd.filter(|c| c.starts_with('/')).map(posix_normalize);
    dirs.insert(String::new(), initial);

    for located in located_command_segments(command) {
        let scope = &located.shell_scope;
        let key = scope.join("\0");
        if !dirs.contains_key(&key) {
            let mut parent_len = scope.len().saturating_sub(1);
            while !dirs.contains_key(&scope[..parent_len].join("\0")) && parent_len > 0 {
                parent_len -= 1;
            }
            let parent_dir = dirs.get(&scope[..parent_len].join("\0")).cloned().flatten();
            dirs.insert(key.clone(), parent_dir);
        }
        let Some(seg) = located.segment else {
            continue;
        };
        if seg.program == "cd" {
            let mut words: Vec<&str> = seg.args.iter().map(|a| unquoted(a)).collect();
            while matches!(words.first().copied(), Some("--" | "-L" | "-P")) {
                words.remove(0);
            }
            let target = words.first().copied().unwrap_or("");
            let current = dirs.get(&key).cloned().flatten();
            let next_dir = if target.is_empty()
                || target.starts_with('-')
                || target.starts_with('~')
                || !LITERAL_DIR_RE.is_match(target)
            {
                None
            } else if target.starts_with('/') {
                Some(posix_normalize(target))
            } else {
                current.map(|base| posix_resolve(&base, target))
            };
            dirs.insert(key.clone(), next_dir);
        }
        if seg.program == "playwright" && seg.args.first().map(|s| s.as_str()) == Some("test") {
            return dirs.get(&key).cloned().flatten();
        }
    }
    None
}

fn playwright_locations(locations: &[String], command: &str, cwd: Option<&str>) -> Vec<String> {
    let base = suite_run_directory(command, cwd);
    locations
        .iter()
        .map(|location| {
            let (file, suffix) = match LOCATION_LINE_RE.captures(location) {
                Some(caps) => (
                    caps.get(1).map(|m| m.as_str()).unwrap_or(""),
                    caps.get(2).map(|m| m.as_str()).unwrap_or(""),
                ),
                None => ("", ""),
            };
            if !file.starts_with("./") && !file.starts_with("../") {
                return location.clone();
            }
            let resolved = match &base {
                None => LEADING_DOT_SEGMENTS_RE.replace(file, "").into_owned(),
                Some(b) => posix_resolve(b, file),
            };
            format!("{resolved}{suffix}")
        })
        .collect()
}

/// Resolves literal `./`/`../` Playwright positional file selections against the runner's directory.
pub fn resolve_playwright_selection_paths(command: &str, cwd: Option<&str>) -> String {
    let Some(run) = playwright_statement(command) else {
        return command.to_string();
    };
    let Some(base) = suite_run_directory(command, cwd) else {
        return command.to_string();
    };
    let args = &command[run.after_runner..run.end];
    let resolved = rewrite_positional_selections(args, |word| {
        let raw = unquoted(word);
        let (file, suffix) = match LOCATION_LINE_RE.captures(raw) {
            Some(caps) => (
                caps.get(1).map(|m| m.as_str()).unwrap_or(raw),
                caps.get(2).map(|m| m.as_str()).unwrap_or(""),
            ),
            None => (raw, ""),
        };
        if !DOT_RELATIVE_SELECTION_RE.is_match(file) {
            return Some(word.to_string());
        }
        let abs = posix_resolve(&base, file);
        Some(shell_quote(&format!(
            "{}{}",
            escape_regex_literal(&abs),
            suffix
        )))
    });
    format!(
        "{}{}{}",
        &command[..run.after_runner],
        resolved,
        &command[run.end..]
    )
}

fn env_value_of(command: &str, name: &str) -> Option<String> {
    for caps in ENV_WORD_RE.captures_iter(command) {
        if caps.get(2).map(|m| m.as_str()) != Some(name) {
            continue;
        }
        let val = caps.get(3).map(|m| m.as_str()).unwrap_or("");
        return Some(strip_matching_quotes(val).to_string());
    }
    None
}

fn without_env_word(command: &str, name: &str) -> String {
    let escaped = escape_regex_literal(name);
    let Ok(pattern) = Regex::new(&format!(
        r#"(^|[\s;&|(])(?:export[ \t]+|env[ \t]+)?{escaped}=('[^']*'|"[^"]*"|[^\s;&|]+)"#
    )) else {
        return command.to_string();
    };
    let Some(caps) = pattern.captures(command) else {
        return command.to_string();
    };
    let Some(full) = caps.get(0) else {
        return command.to_string();
    };
    let lead_len = caps.get(1).map(|m| m.len()).unwrap_or(0);
    let start = full.start() + lead_len;
    let end = full.end();
    let left = TRAILING_HSPACE_RE
        .find(&command[..start])
        .map(|m| m.as_str())
        .unwrap_or("");
    if let Some(chain) = LEADING_CHAIN_RE.find(&command[end..]) {
        if !left.is_empty() {
            return format!("{}{}", &command[..start], &command[end + chain.len()..]);
        }
    }
    if !left.is_empty() {
        return format!("{}{}", &command[..start - left.len()], &command[end..]);
    }
    let right = LEADING_HSPACE_RE
        .find(&command[end..])
        .map(|m| m.len())
        .unwrap_or(0);
    format!("{}{}", &command[..start], &command[end + right..])
}

/// Inserts or updates required `NAME=value` settings at the Playwright statement's assignment offset.
pub fn with_run_env(command: &str, settings: &[RunEnvSetting]) -> String {
    let mut added: Vec<String> = Vec::new();
    let mut out = command.to_string();
    for setting in settings {
        if env_value_of(&out, &setting.name).as_deref() == Some(setting.value.as_str()) {
            continue;
        }
        out = without_env_word(&out, &setting.name);
        added.push(format!("{}={}", setting.name, setting.value));
    }
    if added.is_empty() {
        return command.to_string();
    }
    let at = located_command_segments(&out)
        .into_iter()
        .find(|entry| {
            entry
                .segment
                .as_ref()
                .is_some_and(|s| PLAYWRIGHT_RUN_RE.is_match(&s.text))
        })
        .and_then(|e| e.assignment_offset);
    let words = added.join(" ");
    match at {
        None => format!("export {words} && {out}"),
        Some(pos) => format!("{}{} {}", &out[..pos], words, &out[pos..]),
    }
}

/// Composes a narrowed Playwright re-run command targeting `locations`, dropping superseded
/// positional selections and rewriting suite-output redirects/reads to fresh `.rerun.log` siblings.
pub fn scoped_rerun_command(
    command: &str,
    locations: &[String],
    excluded: &[String],
    config: Option<&str>,
    cwd: Option<&str>,
    env: &[RunEnvSetting],
    options: ScopedRerunOptions,
) -> String {
    let Some(run) = playwright_statement(command) else {
        return command.to_string();
    };
    let statement = &command[run.start..run.end];
    let tail = &command[run.end..];
    let args = &command[run.after_runner..run.end];

    let invert = if !excluded.is_empty() && !GREP_INVERT_BOUNDARY_RE.is_match(command) {
        let joined: Vec<String> = excluded
            .iter()
            .map(|t| WHITESPACE_RUN_RE.replace_all(t, " ").trim().to_string())
            .filter(|t| !t.is_empty())
            .map(|t| escape_regex_literal(&t))
            .collect();
        if joined.is_empty() {
            String::new()
        } else {
            format!(" --grep-invert {}", shell_quote(&joined.join("|")))
        }
    } else {
        String::new()
    };

    let carry = match config {
        Some(cfg) if !cfg.is_empty() && !names_suite_config(statement) => {
            format!(" --config {}", shell_quote(cfg))
        }
        _ => String::new(),
    };

    let narrowed = playwright_locations(locations, command, cwd);
    let kept_settings = options.suite_settings;
    let mut dropped = drop_superseded_selections(args, &narrowed);
    if kept_settings {
        dropped = PLATFORM_RECORDING_TRACE_RE
            .replace_all(&dropped, "")
            .into_owned();
    }
    dropped = LAST_FAILED_FLAG_RE.replace_all(&dropped, "").into_owned();
    dropped = RETRIES_FLAG_RE.replace_all(&dropped, "").into_owned();

    let retries_part = if kept_settings { "" } else { " --retries=0" };
    let scoped = format!(
        "{} {}{}{}{}{}",
        &command[..run.after_runner],
        narrowed.join(" "),
        retries_part,
        carry,
        invert,
        dropped
    );
    let rerun_tail = if !suite_run_statements(tail).is_empty() {
        ""
    } else {
        tail
    };
    let combined = format!("{scoped}{rerun_tail}");
    with_run_env(&redirect_runner_outputs_to_fresh_files(&combined), env)
}

/// Returns the first in-flight suite run that collides with `candidate_target`, or `None`.
pub fn suite_run_in_the_way<'a>(
    candidate_target: &str,
    in_flight: &'a [SuiteRunInFlight],
) -> Option<&'a SuiteRunInFlight> {
    in_flight
        .iter()
        .find(|run| run.runs_suite && run.target == candidate_target && !run.stopped_by_command)
}

/// Whether an `exec_command` input object carries the host's [`PLATFORM_PROOF_KEY`] mark.
pub fn is_platform_proof_launch(input: &Value) -> bool {
    input
        .as_object()
        .and_then(|obj| obj.get(PLATFORM_PROOF_KEY))
        .and_then(Value::as_bool)
        == Some(true)
}

fn playwright_run(command: &str) -> Option<String> {
    command_segments(&without_heredocs(command))
        .into_iter()
        .find(|seg| PLAYWRIGHT_RUN_RE.is_match(&seg.text))
        .map(|seg| seg.text)
}

fn bounds_failures(command: &str) -> bool {
    if !MAX_FAILURES_FLAG_RE.is_match(command).unwrap_or(false) {
        return false;
    }
    let Some(caps) = MAX_FAILURES_VALUE_RE.captures(command) else {
        return true;
    };
    let Some(val) = caps.get(2).map(|m| m.as_str()) else {
        return true;
    };
    val.replace('_', "").parse::<u64>().unwrap_or(1) != 0
}

fn grep_invert_pattern(run: &str) -> Option<String> {
    let last = GREP_INVERT_VALUE_RE.captures_iter(run).last()?;
    last.get(1)
        .or_else(|| last.get(2))
        .or_else(|| last.get(3))
        .map(|m| m.as_str().to_string())
}

fn without_grep_invert(run: &str) -> String {
    GREP_INVERT_VALUE_RE.replace_all(run, " ").into_owned()
}

fn names_only_selection(run: &str) -> bool {
    NAMED_SELECTION_RE.is_match(run) && !FILTERED_SELECTION_RE.is_match(run)
}

/// Whether `command` walks a narrowed/diagnosis part of a Playwright suite rather than
/// the whole suite (or a platform-composed deployed proof selection).
pub fn is_diagnosis_run(command: &str, context: Option<&DiagnosisRunContext>) -> bool {
    if bounds_failures(command) {
        return true;
    }
    let Some(run) = playwright_run(command) else {
        return false;
    };
    if command_runs_no_tests(&run) {
        return true;
    }
    let inverted = grep_invert_pattern(&run);
    let selection = match &inverted {
        None => run.clone(),
        Some(_) => without_grep_invert(&run),
    };
    if NAMED_SELECTION_RE.is_match(&selection) || FILTERED_SELECTION_RE.is_match(&selection) {
        if context.is_some_and(|c| c.platform_proof)
            && names_only_selection(&selection)
            && suite_command_target(command) != "local"
        {
            return false;
        }
        return true;
    }
    let Some(inverted) = inverted else {
        return false;
    };
    let approved = context
        .map(|c| c.approved_exclusions.as_slice())
        .unwrap_or(&[]);
    matching_excluded_titles(&inverted, approved).is_empty()
}

/// Deduplicated helper for tests/callers inspecting unique spec files.
#[allow(dead_code)]
pub(crate) fn unique_in_order(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}
