//! Budget-cut command detection, closing-summary reconciliation, and cut-run reporting.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::command_position::command_timeout_seconds;
use super::inline_script::inline_local_script_command;
use super::utilities::is_suite_run_command;

/// Status string recorded when a budget stops a command before it finishes.
pub const CUT_AT_BUDGET: &str = "cut_at_budget";

/// State recorded on a command's result: finished normally or cut at budget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CommandRunState {
    #[serde(rename = "ran")]
    Ran,
    #[serde(rename = "cut_at_budget")]
    CutAtBudget,
}

/// What a runner's closing summary accounts for, and whether it covers the announced total.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuiteSummary {
    pub announced: Option<usize>,
    pub accounted: usize,
    pub finished: bool,
}

/// What stopped a cut run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CutBy {
    #[serde(rename = "tool-budget")]
    ToolBudget,
    #[serde(rename = "command-timeout")]
    CommandTimeout,
    #[serde(rename = "process-stop")]
    ProcessStop,
}

/// Noun counted by a cut run (`"files"` or `"tests"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CutRunNoun {
    Files,
    Tests,
}

impl CutRunNoun {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Files => "files",
            Self::Tests => "tests",
        }
    }
}

/// Facts recorded for a command stopped by a budget or external kill.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CutRun {
    pub seconds: f64,
    pub stopped_by: CutBy,
    pub background: bool,
    pub exit_code: Option<i32>,
    pub ran: Option<usize>,
    pub total: Option<usize>,
    pub noun: CutRunNoun,
    pub doing: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inline_script: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_probe: Option<String>,
}

static ANNOUNCED_TOTAL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*Running\s+(\d+)\s+tests?\s+using\b").expect("valid regex")
});
static SUMMARY_STATUS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*(\d+)\s+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b")
        .expect("valid regex")
});
static VITEST_TESTS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$").expect("valid regex"));
static VITEST_STATUS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(\d+)\s+(passed|failed|skipped|todo)\b").expect("valid regex"));
static HURL_TALLY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bExecuted files:\s*\d+").expect("valid regex"));
static RESTORED_TALLY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[run tally\]\s*([^\n]*)").expect("valid regex"));
static RESTORED_STATUS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(\d+)\s+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b")
        .expect("valid regex")
});
static FAILED_TALLY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[1-9]\d*\s+failed\b").expect("valid regex"));
static HURL_FILE_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^(?:Success|Failure)\s+(\S+)").expect("valid regex"));
static PROGRESS_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*\[(\d+)/(\d+)\]").expect("valid regex"));
static WITHHELD_PIPE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\|\s*(?:tail|head|grep|egrep|fgrep|sort|uniq|wc|jq)\b").expect("valid regex")
});

/// Reads the state recorded on an `exec_command` / `wait_for_task` JSON result.
pub fn command_run_state(result: &Value) -> CommandRunState {
    if result.get("status").and_then(Value::as_str) == Some(CUT_AT_BUDGET) {
        CommandRunState::CutAtBudget
    } else {
        CommandRunState::Ran
    }
}

fn at_bound_ms(bound_seconds: f64) -> f64 {
    bound_seconds * 1000.0
}

fn add_statuses(text: &str, re: &Regex, accounted: &mut usize, saw: &mut bool) {
    for caps in re.captures_iter(text) {
        *saw = true;
        if let Some(n) = caps.get(1).and_then(|m| m.as_str().parse::<usize>().ok()) {
            *accounted += n;
        }
    }
}

/// Reads Playwright, Vitest, or Hurl closing summaries from raw output and reconciles them
/// against the announced test total.
pub fn suite_summary(text: &str) -> Option<SuiteSummary> {
    if text.is_empty() {
        return None;
    }
    let mut announced: Option<usize> = None;
    for caps in ANNOUNCED_TOTAL_RE.captures_iter(text) {
        if let Some(n) = caps.get(1).and_then(|m| m.as_str().parse::<usize>().ok()) {
            announced = Some(n);
        }
    }
    let mut accounted = 0usize;
    let mut saw = false;
    add_statuses(text, &SUMMARY_STATUS_RE, &mut accounted, &mut saw);
    if !saw {
        for caps in RESTORED_TALLY_RE.captures_iter(text) {
            if let Some(line) = caps.get(1) {
                add_statuses(line.as_str(), &RESTORED_STATUS_RE, &mut accounted, &mut saw);
            }
        }
    }
    if saw {
        return Some(SuiteSummary {
            announced,
            accounted,
            finished: announced.is_none_or(|a| accounted >= a),
        });
    }
    if let Some(vitest) = VITEST_TESTS_RE.captures_iter(text).last() {
        let total = vitest
            .get(2)
            .and_then(|m| m.as_str().parse::<usize>().ok())
            .unwrap_or(0);
        let mut line_accounted = 0usize;
        let mut line_saw = true;
        if let Some(body) = vitest.get(1) {
            add_statuses(
                body.as_str(),
                &VITEST_STATUS_RE,
                &mut line_accounted,
                &mut line_saw,
            );
        }
        return Some(SuiteSummary {
            announced: Some(total),
            accounted: line_accounted,
            finished: line_accounted >= total,
        });
    }
    if HURL_TALLY_RE.is_match(text) {
        return Some(SuiteSummary {
            announced: None,
            accounted: 0,
            finished: true,
        });
    }
    None
}

/// Reports whether `text` carries a runner's closing summary.
pub fn suite_tally(text: &str) -> bool {
    suite_summary(text).is_some()
}

/// Returns the exit code a finished suite run may report (`None` when shadowed by a pipe
/// or contradicting a failed tally).
pub fn suite_run_exit_code(exit_code: Option<i32>, output: &str, piped: bool) -> Option<i32> {
    if piped {
        return None;
    }
    if exit_code == Some(0) && FAILED_TALLY_RE.is_match(output) {
        return None;
    }
    exit_code
}

fn last_printed(text: &str) -> Option<String> {
    for raw in text.lines().rev() {
        let line = raw.trim();
        if !line.is_empty() {
            if line.chars().count() > 180 {
                let prefix: String = line.chars().take(177).collect();
                return Some(format!("{prefix}…"));
            }
            return Some(line.to_string());
        }
    }
    None
}

fn run_progress(
    text: &str,
    suite: bool,
    summary: Option<SuiteSummary>,
) -> (Option<usize>, Option<usize>, CutRunNoun) {
    let mut files = HashSet::new();
    for caps in HURL_FILE_LINE_RE.captures_iter(text) {
        if let Some(m) = caps.get(1) {
            files.insert(m.as_str().to_string());
        }
    }
    if !files.is_empty() {
        return (Some(files.len()), None, CutRunNoun::Files);
    }
    if let Some(sum) = summary {
        if let Some(announced) = sum.announced {
            return (Some(sum.accounted), Some(announced), CutRunNoun::Tests);
        }
    }
    let mut ran: Option<usize> = None;
    let mut total: Option<usize> = None;
    for caps in PROGRESS_LINE_RE.captures_iter(text) {
        ran = caps.get(1).and_then(|m| m.as_str().parse().ok());
        total = caps.get(2).and_then(|m| m.as_str().parse().ok());
    }
    if ran.is_some() {
        return (ran, total, CutRunNoun::Tests);
    }
    (
        None,
        None,
        if suite {
            CutRunNoun::Tests
        } else {
            CutRunNoun::Files
        },
    )
}

/// Determines whether a command's result was cut short by a budget, a command `timeout`,
/// or an external process kill.
pub fn command_cut_run(
    command: &str,
    result: &Value,
    elapsed_ms: f64,
    budget_seconds: f64,
    raw_output: Option<&str>,
) -> Option<CutRun> {
    if command.trim().is_empty() || !result.is_object() || !elapsed_ms.is_finite() {
        return None;
    }
    let exit_code = result
        .get("exitCode")
        .and_then(Value::as_i64)
        .map(|n| n as i32);
    let stdout = result.get("stdout").and_then(Value::as_str).unwrap_or("");
    let stderr = result.get("stderr").and_then(Value::as_str).unwrap_or("");
    let text = format!("{stdout}\n{stderr}");
    let detected = raw_output.unwrap_or(&text);
    let summary = suite_summary(detected);
    if summary.is_some_and(|s| s.finished) {
        return None;
    }
    let suite = is_suite_run_command(command);
    let inline_script = inline_local_script_command(command);
    let withheld = WITHHELD_PIPE_RE.is_match(command);
    let (ran, total, noun) = run_progress(detected, suite, summary);
    let doing = last_printed(&text);
    let declared = command_timeout_seconds(command);
    let own_bound_stops = budget_seconds == 0.0 || declared.is_some_and(|d| d < budget_seconds);
    let background = budget_seconds == 0.0;

    if budget_seconds > 0.0 && exit_code == Some(124) {
        let own_fired = declared.is_some_and(|d| {
            own_bound_stops
                && elapsed_ms >= at_bound_ms(d)
                && elapsed_ms < at_bound_ms(budget_seconds)
        });
        if own_fired || elapsed_ms >= at_bound_ms(budget_seconds) {
            return Some(CutRun {
                seconds: if own_fired {
                    declared.unwrap_or(budget_seconds)
                } else {
                    budget_seconds
                },
                stopped_by: if own_fired {
                    CutBy::CommandTimeout
                } else {
                    CutBy::ToolBudget
                },
                background,
                exit_code,
                ran,
                total,
                noun,
                doing,
                inline_script,
                browser_probe: None,
            });
        }
    }

    if let Some(d) = declared {
        if own_bound_stops && elapsed_ms >= at_bound_ms(d) {
            return Some(CutRun {
                seconds: d,
                stopped_by: CutBy::CommandTimeout,
                background,
                exit_code: if withheld || exit_code == Some(0) {
                    None
                } else {
                    exit_code
                },
                ran,
                total,
                noun,
                doing,
                inline_script,
                browser_probe: None,
            });
        }
    }

    if budget_seconds > 0.0 && withheld && elapsed_ms >= at_bound_ms(budget_seconds) {
        return Some(CutRun {
            seconds: budget_seconds,
            stopped_by: CutBy::ToolBudget,
            background,
            exit_code: if exit_code == Some(0) {
                None
            } else {
                exit_code
            },
            ran,
            total,
            noun,
            doing,
            inline_script,
            browser_probe: None,
        });
    }

    if suite {
        if let Some(sum) = summary {
            if sum.announced.is_some() {
                let used_budget = budget_seconds > 0.0 && elapsed_ms >= at_bound_ms(budget_seconds);
                return Some(CutRun {
                    seconds: if used_budget {
                        budget_seconds
                    } else {
                        (elapsed_ms / 1000.0).round().max(1.0)
                    },
                    stopped_by: if used_budget {
                        CutBy::ToolBudget
                    } else {
                        CutBy::ProcessStop
                    },
                    background,
                    exit_code: if withheld || exit_code == Some(0) {
                        None
                    } else {
                        exit_code
                    },
                    ran,
                    total,
                    noun,
                    doing,
                    inline_script,
                    browser_probe: None,
                });
            }
        }
    }
    None
}

/// Reads structured [`CutRun`] facts from an `exec_command` / `wait_for_task` JSON result.
pub fn cut_run_facts(result: &Value) -> Option<CutRun> {
    if command_run_state(result) != CommandRunState::CutAtBudget {
        return None;
    }
    let cut = result.get("cutRun")?.as_object()?;
    let seconds = cut.get("seconds")?.as_f64()?;
    let stopped_by = match cut.get("stoppedBy")?.as_str()? {
        "tool-budget" => CutBy::ToolBudget,
        "command-timeout" => CutBy::CommandTimeout,
        "process-stop" => CutBy::ProcessStop,
        _ => return None,
    };
    let background = cut
        .get("background")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let exit_code = cut
        .get("exitCode")
        .and_then(Value::as_i64)
        .map(|n| n as i32);
    let ran = cut.get("ran").and_then(Value::as_u64).map(|n| n as usize);
    let total = cut.get("total").and_then(Value::as_u64).map(|n| n as usize);
    let noun = if cut.get("noun").and_then(Value::as_str) == Some("tests") {
        CutRunNoun::Tests
    } else {
        CutRunNoun::Files
    };
    let doing = cut
        .get("doing")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let inline_script = cut
        .get("inlineScript")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let browser_probe = cut
        .get("browserProbe")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    Some(CutRun {
        seconds,
        stopped_by,
        background,
        exit_code,
        ran,
        total,
        noun,
        doing,
        inline_script,
        browser_probe,
    })
}

/// Formats the opening diagnostic sentence for a stopped run.
pub fn cut_run_sentence(run: &CutRun) -> String {
    let by = match run.stopped_by {
        CutBy::ToolBudget => "this tool's limit".to_string(),
        CutBy::CommandTimeout => {
            if run.background {
                format!(
                    "the command's own `timeout {}`, which killed it at {} s",
                    run.seconds, run.seconds
                )
            } else {
                format!("its own `timeout {}`", run.seconds)
            }
        }
        CutBy::ProcessStop => {
            "a process kill outside this tool (no `timeout` of its own and no limit of this tool had fired)"
                .to_string()
        }
    };
    let background = if run.inline_script.as_deref().is_some_and(|s| !s.is_empty()) {
        "do not run it in the background — the transform is stuck, not slow".to_string()
    } else if let Some(var) = run.browser_probe.as_deref().filter(|s| !s.is_empty()) {
        format!(
            "do not run it in the background — the browser (`{var}`) is never closed, so it would hang there too; close it in a `finally` block, or let the Playwright runner's browser fixture own it"
        )
    } else if run.background {
        if run.stopped_by == CutBy::CommandTimeout {
            "drop the `timeout` prefix and send it again — in the background a run is bounded by `wait_for_task` and the turn's deadline, not by this tool's ceiling, so the bound you wrote is what killed it"
                .to_string()
        } else {
            "send it again when you are ready".to_string()
        }
    } else {
        "run it in the background (run_in_background + wait_for_task)".to_string()
    };

    let lead = match (run.ran, run.total) {
        (Some(ran), Some(total)) => {
            let missing = total.saturating_sub(ran);
            let verb = if missing == 1 { "has" } else { "have" };
            format!(
                "Ran {ran} of {total} {} in {} s and was stopped by {by} — the {missing} it never reached {verb} not run; {background}",
                run.noun.as_str(),
                run.seconds
            )
        }
        (Some(ran), None) => format!(
            "Ran {ran} {} in {} s and was stopped by {by} — the rest have not run; {background}",
            run.noun.as_str(),
            run.seconds
        ),
        _ => format!(
            "This run was stopped after {}s ({by}) before it finished; {background}",
            run.seconds
        ),
    };
    let doing = match run.doing.as_deref().filter(|s| !s.is_empty()) {
        Some(d) => format!(" The last thing it was doing: {d}."),
        None => String::new(),
    };
    let code = if run.exit_code.is_none() {
        " It has no exit code of its own to report — the one this pipeline produced belongs to the filter, not to the run."
    } else {
        ""
    };
    format!("{lead}.{doing}{code}")
}
