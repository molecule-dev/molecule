//! Pipeline exit-code diagnostic note when a piped filter masks a checker's status.

use std::sync::LazyLock;

use regex_lite::Regex;

use super::command_position::{CommandSegment, located_command_segments};

const PIPEFAIL_SHELLS: &[&str] = &["ash", "bash", "dash", "ksh", "sh", "zsh"];

const OUTPUT_ONLY_FILTERS: &[&str] = &[
    "awk", "cat", "column", "cut", "egrep", "fgrep", "fmt", "fold", "grep", "head", "jq", "nl",
    "rg", "sed", "sort", "tail", "tr", "uniq", "wc",
];

static FAILED_TALLY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(\d+) failed\b").expect("valid regex"));
static TSC_ERROR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\berror TS\d+").expect("valid regex"));
static TSC_FOUND_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bFound (\d+) errors?").expect("valid regex"));
static ESLINT_PROBLEMS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"✖\s*(\d+)\s+problems?").expect("valid regex"));
static PLAYWRIGHT_TEST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^playwright\s+test\b").expect("valid regex"));

#[derive(Clone, Copy)]
enum CheckerKind {
    Tsc,
    Eslint,
    Vitest,
    Playwright,
}

impl CheckerKind {
    fn name(self) -> &'static str {
        match self {
            Self::Tsc => "tsc",
            Self::Eslint => "eslint",
            Self::Vitest => "vitest",
            Self::Playwright => "playwright",
        }
    }

    fn matches(self, program: &str, text: &str) -> bool {
        match self {
            Self::Tsc => program == "tsc" || program == "vue-tsc",
            Self::Eslint => program == "eslint",
            Self::Vitest => program == "vitest",
            Self::Playwright => PLAYWRIGHT_TEST_RE.is_match(text),
        }
    }

    fn failures(self, output: &str) -> usize {
        match self {
            Self::Tsc => {
                let errors = TSC_ERROR_RE.find_iter(output).count();
                if errors > 0 {
                    return errors;
                }
                TSC_FOUND_RE
                    .captures(output)
                    .and_then(|c| c.get(1))
                    .and_then(|m| m.as_str().parse().ok())
                    .unwrap_or(0)
            }
            Self::Eslint => ESLINT_PROBLEMS_RE
                .captures(output)
                .and_then(|c| c.get(1))
                .and_then(|m| m.as_str().parse().ok())
                .unwrap_or(0),
            Self::Vitest | Self::Playwright => FAILED_TALLY_RE
                .captures_iter(output)
                .last()
                .and_then(|c| c.get(1))
                .and_then(|m| m.as_str().parse().ok())
                .unwrap_or(0),
        }
    }

    fn label(self, count: usize) -> String {
        let (one, many) = match self {
            Self::Tsc => ("type error", "type errors"),
            Self::Eslint => ("lint problem", "lint problems"),
            Self::Vitest | Self::Playwright => ("failing test", "failing tests"),
        };
        format!("{count} {}", if count == 1 { one } else { many })
    }
}

const ALL_CHECKERS: &[CheckerKind] = &[
    CheckerKind::Tsc,
    CheckerKind::Eslint,
    CheckerKind::Vitest,
    CheckerKind::Playwright,
];

fn guarded_by_pipefail(segments: &[&CommandSegment]) -> bool {
    segments.iter().any(|seg| {
        (seg.program == "set" || PIPEFAIL_SHELLS.contains(&seg.program.as_str()))
            && seg.args.iter().any(|a| a == "pipefail")
    })
}

/// Explains when an unguarded pipeline's `exit_code` belongs to the last stage rather than
/// to the checker (`tsc`, `eslint`, `vitest`, `playwright`) that printed the output.
pub fn pipeline_exit_code_note(command: &str, exit_code: i32, output: &str) -> Option<String> {
    let entries = located_command_segments(command);
    let running: Vec<_> = entries.iter().filter(|e| e.segment.is_some()).collect();
    if running.len() < 2 {
        return None;
    }
    if !running.iter().any(|e| e.separator.trim() == "|") {
        return None;
    }
    let segments: Vec<&CommandSegment> =
        running.iter().filter_map(|e| e.segment.as_ref()).collect();
    if guarded_by_pipefail(&segments) {
        return None;
    }
    let mut checker_at: Option<(usize, CheckerKind)> = None;
    for (i, seg) in segments.iter().enumerate().rev() {
        if let Some(&checker) = ALL_CHECKERS
            .iter()
            .find(|c| c.matches(&seg.program, &seg.text))
        {
            checker_at = Some((i, checker));
            break;
        }
    }
    let (idx, checker) = checker_at?;
    if running.get(idx + 1).map(|e| e.separator.trim()) != Some("|") {
        return None;
    }
    let last = *segments.last()?;
    let failures = checker.failures(output);
    if exit_code == 0 && failures > 0 {
        return Some(format!(
            "the exit code 0 is the last stage's ({}), not {}'s — the output carries {}",
            last.program,
            checker.name(),
            checker.label(failures)
        ));
    }
    if exit_code != 0 && failures == 0 && OUTPUT_ONLY_FILTERS.contains(&last.program.as_str()) {
        return Some(format!(
            "the exit code {exit_code} is the last stage's ({}), not {}'s — the checker printed no errors",
            last.program,
            checker.name()
        ));
    }
    None
}
