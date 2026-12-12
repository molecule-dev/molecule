//! Output-only filter safety and trailing runner output-filter detection.

use std::sync::LazyLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};

use super::command_position::{CommandSegment, LocatedCommandSegment, located_command_segments};

const OUTPUT_ONLY_FILTERS: &[&str] = &[
    "awk", "cat", "column", "cut", "egrep", "fgrep", "fmt", "fold", "grep", "head", "jq", "nl",
    "rg", "sed", "sort", "tail", "tr", "uniq", "wc",
];

const CUTTING_FILTERS: &[&str] = &["awk", "cut", "grep", "head", "sed", "tail"];

static OUTPUT_REDIRECT_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\d*|&)>>?").expect("valid regex"));
static SUBSHELL_EXPANSION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\$\(|`|[<>]\(").expect("valid regex"));
static SINGLE_QUOTED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^'[^']*'$").expect("valid regex"));
static DOLLAR_EXPANSION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\$[A-Za-z0-9_('"{?$!#*@-]"#).expect("valid regex"));
static SED_IN_PLACE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:--in-place\b|-[A-Za-z]*i)").expect("valid regex"));
static AWK_SAFE_FLAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:-[Fv]|--(?:field-separator|assign)(?:=|$)|--$)").expect("valid regex")
});
static EXTERNAL_PROGRAM_FLAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:-[fEiIl]|--(?:file|include|load))(?:=|$|[^-])").expect("valid regex")
});
static AWK_SED_DANGEROUS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bsystem\s*\(|>|\bw\s+\S").expect("valid regex"));

fn is_output_redirect(arg: &str) -> bool {
    let Some(m) = OUTPUT_REDIRECT_PREFIX_RE.find(arg) else {
        return false;
    };
    !arg[m.end()..].starts_with('&')
}

/// Whether dropping a pipeline stage can only change what is printed.
/// A redirect, in-place edit, expansion, or a filter program that writes or executes
/// another command must retain its pipeline.
pub fn is_output_only_filter(segment: &CommandSegment) -> bool {
    if !OUTPUT_ONLY_FILTERS.contains(&segment.program.as_str()) {
        return false;
    }
    if segment.args.iter().any(|arg| is_output_redirect(arg)) {
        return false;
    }
    if segment
        .args
        .iter()
        .any(|arg| SUBSHELL_EXPANSION_RE.is_match(arg))
    {
        return false;
    }
    if segment.args.iter().any(|arg| {
        if SINGLE_QUOTED_RE.is_match(arg) {
            return false;
        }
        let word = arg.strip_suffix('"').unwrap_or(arg);
        DOLLAR_EXPANSION_RE.is_match(word) || word.contains("$[")
    }) {
        return false;
    }
    if segment.program == "sed" && segment.args.iter().any(|arg| SED_IN_PLACE_RE.is_match(arg)) {
        return false;
    }
    if segment.program == "awk" || segment.program == "sed" {
        if segment.program == "awk"
            && segment
                .args
                .iter()
                .any(|arg| arg.starts_with('-') && !AWK_SAFE_FLAG_RE.is_match(arg))
        {
            return false;
        }
        if segment
            .args
            .iter()
            .any(|arg| EXTERNAL_PROGRAM_FLAG_RE.is_match(arg))
        {
            return false;
        }
        let program = segment
            .args
            .iter()
            .map(|arg| {
                let s = arg.strip_prefix(['\'', '"']).unwrap_or(arg);
                s.strip_suffix(['\'', '"']).unwrap_or(s)
            })
            .collect::<Vec<_>>()
            .join(" ");
        if AWK_SED_DANGEROUS_RE.is_match(&program) {
            return false;
        }
        if segment.program == "awk" && (program.contains('|') || program.contains('@')) {
            return false;
        }
        if segment.program == "sed" && program.contains(['e', 'w', 'W']) {
            return false;
        }
    }
    true
}

/// A cutting stage that follows the runner, and the command with the whole pipe removed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerOutputFilter {
    /// The trailing filter chain as written (`tail -6`, or `grep ... | head -40`).
    pub stage: String,
    /// The pipe as a sentence names it (`| tail -6`).
    pub pipe: String,
    /// The command with the pipe and cutting filter stages removed.
    pub command: String,
}

/// Returns the trailing output-cutting filter following the `occurrence`-th (1-based)
/// runner invocation in `command`, or `None` when there is none.
pub fn output_filter_after_runner<F>(
    command: &str,
    runs: F,
    occurrence: usize,
) -> Option<RunnerOutputFilter>
where
    F: Fn(&CommandSegment) -> bool,
{
    if command.trim().is_empty() || occurrence == 0 {
        return None;
    }
    let entries = located_command_segments(command);
    let runners: Vec<usize> = entries
        .iter()
        .enumerate()
        .filter_map(|(idx, entry)| entry.segment.as_ref().filter(|seg| runs(seg)).map(|_| idx))
        .collect();
    let runner_at = *runners.get(occurrence - 1)?;
    let runner = entries.get(runner_at)?;
    let runner_end = runner.end?;

    let mut chain: Vec<&LocatedCommandSegment> = Vec::new();
    for entry in entries.iter().skip(runner_at + 1) {
        if entry.separator.trim() != "|" {
            break;
        }
        let Some(seg) = entry.segment.as_ref() else {
            break;
        };
        if !CUTTING_FILTERS.contains(&seg.program.as_str()) || !is_output_only_filter(seg) {
            break;
        }
        chain.push(entry);
        if entry.terminator.trim() != "|" {
            break;
        }
    }
    let first = *chain.first()?;
    let last = *chain.last()?;
    if last.terminator.trim() == "|" {
        return None;
    }
    let first_start = first.start?;
    let last_end = last.end?;
    let stage = command.get(first_start..last_end)?.to_string();
    let unfiltered = format!("{}{}", command.get(..runner_end)?, command.get(last_end..)?);
    Some(RunnerOutputFilter {
        pipe: format!("| {stage}"),
        stage,
        command: unfiltered,
    })
}
