//! Running log inspection, repeating-failure detection, universal-cause analysis,
//! grouped failure-cause summaries, and missing-landmark diagnostics.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};

use super::command_plan::{command_plan, command_plan_log_read, logical_command_text};
use super::command_position::{command_segments, cp_unquoted_word};
use super::failure_kind::{RunFailureKind, classify_run_failure};
use super::shell_quote;
use super::suite_overlap::{
    RunEnvSetting, ScopedRerunOptions, SuiteRunInFlight, names_suite_config, scoped_rerun_command,
    suite_command_target, suite_run_in_the_way, with_suite_config, without_heredocs,
};
use super::utilities::{
    UTIL_PLAYWRIGHT_TEST_SEG_RE, UTIL_RETRY_START_RE, failure_blocks, is_word_byte,
    match_failure_block_header, trim_utf8,
};

pub const RUNNING_FAILURE_LINES: usize = 40;
pub const RUNNING_TAIL_BYTES: usize = 1000;
pub const RUNNING_FAILURE_LINE_RE: &str = r"^[[:space:]]*(✘|✗|×|✖|✕|[0-9]+\)|[0-9]+ (passed|failed|flaky|skipped|did not run)|FAIL|FAILED|ERROR|Error:|error:|Traceback|AssertionError)";
pub const REPEATING_CAUSE_TAIL_BYTES: usize = 40_000;
pub const COMMAND_PLAN_LOG_CHARS: usize = 4_000_000;
pub const RUNNING_LOG_READ_BYTES: usize = REPEATING_CAUSE_TAIL_BYTES;
pub const REPEATING_FAILURE_MIN: usize = 3;
pub const REPEATING_FAILURE_LISTED: usize = 5;
pub const TOOL_RESULT_CHARS: usize = 8000;
pub const FAILURE_CAUSES_CHARS: usize = TOOL_RESULT_CHARS - 2600;
pub const FAILURE_CAUSES_LISTED: usize = 12;
const FAILURE_CAUSES_OMIT_CHARS: usize = 800;
pub const FAILURE_CAUSE_TESTS_LISTED: usize = 6;
pub const UNIVERSAL_CAUSE_FILES: usize = 3;
pub const EMPTY_PAGE_CAUSE_TESTS: usize = 3;
pub const CONNECTION_CAUSE_TESTS: usize = 3;
const FAILURE_EVIDENCE_CHARS: usize = 200;

/// Bounded contiguous tail of a running task log and its total size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningLogRead {
    pub text: String,
    pub bytes: Option<usize>,
}

/// One failed test parsed from a runner log.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedTest {
    #[serde(rename = "where")]
    pub where_: String,
    pub title: String,
    pub seconds: Option<f64>,
}

/// Cause repeating across distinct failing tests.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepeatingFailure {
    pub count: usize,
    pub message: Option<String>,
    pub seconds: Option<f64>,
    pub tests: Vec<FailedTest>,
}

/// Repeating cause failing an entire suite run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniversalCause {
    pub count: usize,
    pub files: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub page_renders_nothing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tests: Vec<FailedTest>,
}

/// Adjacent awaited click directly before a timed-out wait.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrecedingClick {
    pub call: String,
    #[serde(rename = "where", default, skip_serializing_if = "Option::is_none")]
    pub where_: Option<String>,
}

/// Distinct failing tests grouped under one cause signature or duration band.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailureCause {
    pub message: Option<String>,
    pub seconds: Option<f64>,
    pub tests: Vec<FailedTest>,
    pub evidence: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_ms: Option<usize>,
    pub kind: RunFailureKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub page_showed: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preceding_click: Option<PrecedingClick>,
}

/// Page error alerts and landmark facts read from `error-context.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CausePageErrors {
    #[serde(rename = "where")]
    pub where_: String,
    pub items: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub landmarks: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub populated: Option<bool>,
}

/// Landmark role required by a failing selector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RequiredLandmark {
    Navigation,
    Banner,
}

impl RequiredLandmark {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Navigation => "navigation",
            Self::Banner => "banner",
        }
    }
}

/// Run metadata passed to [`failure_causes_note`] and [`rerun_of_running_suite`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailureRunContext {
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<String>,
    #[serde(default)]
    pub env: Vec<RunEnvSetting>,
}

/// Options for [`repeating_failure_note`].
#[derive(Debug, Clone, Default)]
pub struct RepeatingFailureNoteOptions {
    pub task_id: String,
    pub log: String,
    pub stop: String,
    pub universal: Option<UniversalCause>,
    pub run: Option<FailureRunContext>,
    pub edits_invalidate_run: bool,
}

/// Options for [`log_shows_inline_failure_bodies`].
#[derive(Default)]
pub struct InlineFailureBodyOptions<'a> {
    pub final_only: bool,
    pub no_retries: bool,
    pub exclude_test_budget: bool,
    pub on_cause: Option<&'a mut dyn FnMut(&str)>,
}

// ── Running-log read commands ────────────────────────────────────────────────

/// Builds the shell command returning the first failure lines + tail of a running log.
pub fn running_output_slice_command(log: &str, own: Option<&str>) -> String {
    let own_part = own
        .filter(|s| !s.is_empty())
        .map(|s| format!(" {}", shell_quote(s)))
        .unwrap_or_default();
    let read = format!("cat {log}{own_part} 2>/dev/null");
    format!(
        "{{ {read} | grep -aE {} | head -{RUNNING_FAILURE_LINES} | cut -c1-300; echo; {read} | tail -c {RUNNING_TAIL_BYTES}; }}",
        shell_quote(RUNNING_FAILURE_LINE_RE)
    )
}

/// Builds the shell command reading enough of a running log to diagnose repeating causes.
pub fn running_cause_command(log: &str, own: Option<&str>, command: Option<&str>) -> String {
    let own_part = own
        .filter(|s| !s.is_empty())
        .map(|s| format!(" {}", shell_quote(s)))
        .unwrap_or_default();
    let read = format!("cat {log}{own_part} 2>/dev/null");
    if let Some(cmd) = command.filter(|s| !s.is_empty()) {
        if let Some(plan) = command_plan(cmd) {
            return format!(
                "{read} | awk {}",
                shell_quote(&command_plan_log_read(&plan, COMMAND_PLAN_LOG_CHARS))
            );
        }
    }
    format!("{read} | tail -c {REPEATING_CAUSE_TAIL_BYTES}")
}

/// Builds the shell command returning the log byte count followed by its bounded tail.
pub fn running_log_read_command(log: &str, own: Option<&str>) -> String {
    let own_part = own
        .filter(|s| !s.is_empty())
        .map(|s| format!(" {}", shell_quote(s)))
        .unwrap_or_default();
    let read = format!("cat {log}{own_part} 2>/dev/null");
    format!("{{ {read} | wc -c; {read} | tail -c {RUNNING_LOG_READ_BYTES}; }}")
}

static RUNNING_LOG_SIZE_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\t ]*(\d+)[\t ]*\r?\n").expect("valid regex"));

/// Parses stdout from [`running_log_read_command`], returning `None` if size header is missing.
pub fn parse_running_log_read(stdout: &str) -> Option<RunningLogRead> {
    let caps = RUNNING_LOG_SIZE_LINE_RE.captures(stdout)?;
    let full = caps.get(0)?;
    let n: usize = caps.get(1)?.as_str().parse().ok()?;
    Some(RunningLogRead {
        text: stdout[full.end()..].to_string(),
        bytes: Some(n),
    })
}

// ── Regexes for failure log parsing ──────────────────────────────────────────

static FAIL_ANSI_SGR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;]*[A-Za-z]").expect("valid regex"));
static FAIL_LIST_RESULT_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s*([✓✘])\s+\d+\s+(?:\[[^\]\n]*\]\s*›\s*)?(.+?)\s+\((\d+(?:\.\d+)?)\s*(ms|s|m)\)\s*$",
    )
    .expect("valid regex")
});
static FAIL_TITLE_LOCATION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.*?:\d+)(?::\d+)?$").expect("valid regex"));
static FAIL_TEST_BUDGET_ERR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:Error: )?Test timeout of (\d+)ms exceeded\b").expect("valid regex")
});
static FAIL_THROWN_ERR_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[A-Za-z_$][\w.$]*)?(?:Error|Exception)\b").expect("valid regex")
});
static FAIL_TARGET_CLOSED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^Error: (?:page|locator)\.[^:]+: Target page, context or browser has been closed")
        .expect("valid regex")
});
static FAIL_RETRY_SPLIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*Retry #\d+[^\n]*$").expect("valid regex"));
static FAIL_SKIPPED_ROW_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*-\s+\d+\s+").expect("valid regex"));
static FAIL_CODE_FRAME_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:at\s|\d+ \||>\s*\d+ \||\|)").expect("valid regex"));
static FAIL_BODY_ERR_OR_BUDGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:(?:[A-Za-z_$][\w.$]*)?(?:Error|Exception)\b|Test timeout of \d+ms exceeded)")
        .expect("valid regex")
});
static FAIL_WAITED_DETAIL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^-?\s*waiting for (?:locator\(|navigation|element|selector)").expect("valid regex")
});
static FAIL_RESOLVED_ELEMS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)resolved to \d+ elements?").expect("valid regex"));
static FAIL_NUMBERED_ELEM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+\)\s").expect("valid regex"));
static FAIL_TIMEOUT_EXPECT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?:TimeoutError:|(?:Error: )?Test timeout of |Error: expect\().*(?:exceeded|failed)",
    )
    .expect("valid regex")
});
static FAIL_SOURCE_FRAME_ROW_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(>)?\s*(\d+)\s*\|\s?(.*)$").expect("valid regex"));
static FAIL_STATE_OPT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:\bstate|['"]state['"])\s*:\s*([^,}]+)"#).expect("valid regex")
});
static FAIL_STATE_VIS_ATT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^['"](?:visible|attached)['"]$"#).expect("valid regex"));
static FAIL_AT_LOCATION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*at\s+(\S+?):(\d+)(?::\d+)?\s*$").expect("valid regex"));
static FAIL_NORM_DURATION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b\d+(?:\.\d+)?\s*(?:ms|s|m)\b").expect("valid regex"));
static FAIL_NORM_HOST_PORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(\d{1,3}(?:\.\d{1,3}){3}|localhost|0\.0\.0\.0):\d+").expect("valid regex")
});
static FAIL_NORM_BIG_NUM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b\d{5,}\b").expect("valid regex"));
static FAIL_NORM_UUID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")
        .expect("valid regex")
});
static FAIL_RETRY_ROW_SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*\(retry #\d+\)$").expect("valid regex"));
static FAIL_RETRY_BODY_SEP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*Retry #\d+\b").expect("valid regex"));
static FAIL_SPEC_LINE_SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r":\d+$").expect("valid regex"));
static FAIL_LOCATOR_WAIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"waiting for locator\(|element\(s\) not found|toBeVisible\(\) failed")
        .expect("valid regex")
});
static FAIL_ELEMENT_FOUND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"locator resolved to (?:<|[1-9]\d* elements?\b)|element is (?:not (?:visible|enabled|stable|attached)\b|outside of the viewport)")
        .expect("valid regex")
});
static FAIL_PAGE_ERROR_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*(?:\[pageerror\]|pageerror:)\s*(.+)$").expect("valid regex")
});
static FAIL_UNCAUGHT_PAGE_ERR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*Uncaught(?:\s+Error)?:\s*(.+)$").expect("valid regex"));
static FAIL_CONNECTION_CAUSE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bpage\.goto\b[^\n]*\btimeout\b|\bnet::ERR_[A-Z0-9_]+\b|\bECONNREFUSED\b")
        .expect("valid regex")
});
static FAIL_SPEC_FILE_ARG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\.(?:spec|test)\.[cm]?[jt]sx?(?::\d+(?::\d+)?)?$").expect("valid regex")
});
static FAIL_LINE_COL_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r":\d+(?::\d+)?$").expect("valid regex"));
static FAIL_SPEC_FILE_LINE_REF_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(.*\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)(?::\d+)?$").expect("valid regex")
});
static FAIL_SPEC_WHERE_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(.*\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)$").expect("valid regex")
});
static FAIL_FLAKY_TALLY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*[1-9]\d*\s+flaky\b").expect("valid regex"));
static FAIL_FLAKY_HEADING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s+\[[^\]\n]+\]\s*›\s*(.+)$").expect("valid regex"));
static FAIL_INVALID_NAV_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)Cannot navigate to invalid URL").expect("valid regex"));
static FAIL_NETWORK_ERR_TEXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bnet::ERR_[A-Z0-9_]+\b").expect("valid regex"));
static FAIL_CLIPPED_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^…\((\d+) earlier (characters|bytes) omitted\)").expect("valid regex")
});
static FAIL_FORM_VALIDATION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:blank|required|invalid|must be)\b").expect("valid regex")
});
static FAIL_PLAYWRIGHT_PKG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:playwright|@playwright/test)(?:@.+)?$").expect("valid regex")
});
static FAIL_TIMEOUT_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)timeout|timed out").expect("valid regex"));
static FAIL_PAGE_GOTO_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bpage\.goto\b|navigating to").expect("valid regex"));
static WHITESPACE_RUN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("valid regex"));

static FAIL_WAIT_RE1: LazyLock<Regex> = LazyLock::new(|| {
    let args = r#"(?:[^()'"`;\n]|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`$]*`)*"#;
    let lit = r#"(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`$]*`)"#;
    let opts = r"\{[^{};]*\}";
    let loc = format!(
        r"(?:locator|getByRole|getByText|getByTestId)\({args}\)(?:\.(?:first|last)\(\)|\.nth\(\d+\))?"
    );
    let page = r"([$A-Z_a-z][$\w]*)";
    Regex::new(&format!(
        r"^await\s+{page}\.(?:waitForSelector\(\s*{lit}\s*(?:,\s*{opts}\s*)?\)|{loc}\.waitFor\(\s*(?:{opts}\s*)?\));?$"
    ))
    .expect("valid regex")
});
static FAIL_WAIT_RE2: LazyLock<Regex> = LazyLock::new(|| {
    let args = r#"(?:[^()'"`;\n]|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`$]*`)*"#;
    let opts = r"\{[^{};]*\}";
    let loc = format!(
        r"(?:locator|getByRole|getByText|getByTestId)\({args}\)(?:\.(?:first|last)\(\)|\.nth\(\d+\))?"
    );
    let page = r"([$A-Z_a-z][$\w]*)";
    Regex::new(&format!(
        r"^await\s+expect\({page}\.{loc}\)\.toBeVisible\(\s*(?:{opts}\s*)?\);?$"
    ))
    .expect("valid regex")
});
static FAIL_CLICK_RE: LazyLock<Regex> = LazyLock::new(|| {
    let args = r#"(?:[^()'"`;\n]|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`$]*`)*"#;
    let loc = format!(
        r"(?:locator|getByRole|getByText|getByTestId)\({args}\)(?:\.(?:first|last)\(\)|\.nth\(\d+\))?"
    );
    let page = r"([$A-Z_a-z][$\w]*)";
    Regex::new(&format!(
        r"^await\s+{page}\.(?:(?:click|dblclick|tap)\({args}\)|{loc}\.(?:click|dblclick|tap)\({args}\));?$"
    ))
    .expect("valid regex")
});

static FAIL_QUOTED_LOCATOR_SQ: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"locator\(\s*'([^']*)'").expect("valid regex"));
static FAIL_QUOTED_LOCATOR_DQ: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"locator\(\s*"([^"]*)""#).expect("valid regex"));
static FAIL_QUOTED_ROLE_SQ: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)getByRole\(\s*'(navigation|banner)'").expect("valid regex"));
static FAIL_QUOTED_ROLE_DQ: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)getByRole\(\s*"(navigation|banner)""#).expect("valid regex")
});
static FAIL_HREF_FILTER_SQ: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[(?:href|to)\s*=\s*'([^']+)'\]").expect("valid regex"));
static FAIL_HREF_FILTER_DQ: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\[(?:href|to)\s*=\s*"([^"]+)"\]"#).expect("valid regex"));
static FAIL_NAV_ROLE_ATTR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\[role\s*=\s*['"]?navigation['"]?\]"#).expect("valid regex")
});
static FAIL_BANNER_ROLE_ATTR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\[role\s*=\s*['"]?banner['"]?\]"#).expect("valid regex"));
static FAIL_NAVBAR_CLASS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.navbar(?:-[a-z-]+)?").expect("valid regex"));
static FAIL_NAV_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:^|[\s>+~,(])nav").expect("valid regex"));
static FAIL_HEADER_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:^|[\s>+~,(])header").expect("valid regex"));

const FAIL_PLAYWRIGHT_VALUE_FLAGS: &[&str] = &[
    "-c",
    "-g",
    "-j",
    "-x",
    "--config",
    "--global-timeout",
    "--grep",
    "--grep-invert",
    "--max-failures",
    "--output",
    "--project",
    "--repeat-each",
    "--reporter",
    "--retries",
    "--shard",
    "--timeout",
    "--trace",
    "--ui-host",
    "--ui-port",
    "--workers",
];

fn split_title_path(title_path: &str) -> (String, String) {
    let parts: Vec<&str> = title_path.split(" › ").collect();
    if let Some(first) = parts.first() {
        if let Some(caps) = FAIL_TITLE_LOCATION_RE.captures(first.trim()) {
            let where_ = caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string();
            let title = if parts.len() > 1 {
                parts.last().unwrap().trim().to_string()
            } else {
                String::new()
            };
            return (where_, title);
        }
    }
    (String::new(), parts.join(" › ").trim().to_string())
}

fn parse_pw_duration_seconds(value: &str, unit: &str) -> f64 {
    let n: f64 = value.parse().unwrap_or(0.0);
    match unit {
        "ms" => n / 1000.0,
        "m" => n * 60.0,
        _ => n,
    }
}

fn failed_tests_from_log(log: &str) -> Vec<FailedTest> {
    let mut out = Vec::new();
    for line in log.split('\n') {
        let Some(caps) = FAIL_LIST_RESULT_LINE_RE.captures(line) else {
            continue;
        };
        if caps.get(1).map(|m| m.as_str()) != Some("✘") {
            continue;
        }
        let (where_, title) = split_title_path(caps.get(2).map(|m| m.as_str()).unwrap_or(""));
        let secs = parse_pw_duration_seconds(
            caps.get(3).map(|m| m.as_str()).unwrap_or("0"),
            caps.get(4).map(|m| m.as_str()).unwrap_or("s"),
        );
        out.push(FailedTest {
            where_,
            title,
            seconds: Some(secs),
        });
    }
    out
}

fn failure_body_lines(block: &str) -> Vec<String> {
    let attempts: Vec<&str> = FAIL_RETRY_SPLIT_RE.split(block).collect();
    let mut bodies: Vec<Vec<String>> = Vec::with_capacity(attempts.len());
    for (idx, attempt) in attempts.into_iter().enumerate() {
        let mut raw_lines: Vec<&str> = attempt.split('\n').collect();
        if idx == 0 && !raw_lines.is_empty() {
            raw_lines.remove(0);
        }
        let mut cleaned = Vec::new();
        for raw in raw_lines {
            let l = FAIL_ANSI_SGR_RE.replace_all(raw, "").trim().to_string();
            if l.is_empty()
                || FAIL_LIST_RESULT_LINE_RE.is_match(&l)
                || FAIL_SKIPPED_ROW_RE.is_match(&l)
                || FAIL_CODE_FRAME_LINE_RE.is_match(&l)
                || l.starts_with("Error Context:")
            {
                continue;
            }
            cleaned.push(l);
        }
        bodies.push(cleaned);
    }
    for b in &bodies {
        if b.iter().any(|l| FAIL_BODY_ERR_OR_BUDGET_RE.is_match(l)) {
            return b.clone();
        }
    }
    for b in bodies {
        if !b.is_empty() {
            return b;
        }
    }
    Vec::new()
}

fn failure_error_line(body: &[String]) -> Option<String> {
    let timeout = body
        .iter()
        .find(|l| FAIL_TEST_BUDGET_ERR_RE.is_match(l))
        .cloned();
    for l in body {
        if !FAIL_THROWN_ERR_LINE_RE.is_match(l) {
            continue;
        }
        if let Some(ref t) = timeout {
            if l == t || FAIL_TARGET_CLOSED_RE.is_match(l) {
                continue;
            }
        }
        return Some(l.clone());
    }
    if timeout.is_some() {
        return timeout;
    }
    body.iter()
        .find(|l| !UTIL_RETRY_START_RE.is_match(l))
        .cloned()
}

fn starts_with_word(line: &str, word: &str) -> bool {
    line.strip_prefix(word)
        .is_some_and(|rest| rest.is_empty() || !is_word_byte(rest.as_bytes()[0]))
}

fn failure_detail_line(body: &[String]) -> Option<String> {
    if let Some(l) = body.iter().find(|l| FAIL_WAITED_DETAIL_RE.is_match(l)) {
        let stripped = l
            .strip_prefix("- ")
            .or_else(|| l.strip_prefix('-'))
            .unwrap_or(l);
        return Some(stripped.to_string());
    }
    let locator = body.iter().find(|l| l.starts_with("Locator: "))?;
    let mut parts = vec![locator.as_str()];
    if let Some(exp) = body.iter().find(|l| starts_with_word(l, "Expected")) {
        parts.push(exp.as_str());
    }
    if let Some(rec) = body.iter().find(|l| starts_with_word(l, "Received")) {
        parts.push(rec.as_str());
    }
    Some(parts.join(" · "))
}

fn failure_evidence_lines(body: &[String], message: &str) -> Vec<String> {
    let carried = |line: &str| !message.is_empty() && message.contains(line);
    if !message.is_empty() && FAIL_RESOLVED_ELEMS_RE.is_match(message) {
        let elems: Vec<String> = body
            .iter()
            .filter(|l| FAIL_NUMBERED_ELEM_RE.is_match(l))
            .take(2)
            .cloned()
            .collect();
        if !elems.is_empty() {
            return elems;
        }
    }
    let expected = body.iter().find(|l| starts_with_word(l, "Expected"));
    let received = body.iter().find(|l| starts_with_word(l, "Received"));
    if let (Some(exp), Some(rec)) = (expected, received) {
        return vec![exp.clone(), rec.clone()];
    }
    let mut picked: Vec<String> = Vec::new();
    if let Some(w) = body.iter().find(|l| FAIL_WAITED_DETAIL_RE.is_match(l)) {
        picked.push(w.trim_start_matches('-').trim().to_string());
    }
    if let Some(loc) = body.iter().find(|l| l.starts_with("Locator: ")) {
        picked.push(loc.clone());
    }
    if let Some(err) = body
        .get(1..)
        .and_then(|rest| rest.iter().find(|l| l.starts_with("Error: ")))
    {
        picked.push(err.clone());
    }
    picked.into_iter().filter(|l| !carried(l)).take(2).collect()
}

fn completed_click_before_wait(block: &str) -> Option<PrecedingClick> {
    let err_line = failure_error_line(&failure_body_lines(block))?;
    if !FAIL_TIMEOUT_EXPECT_RE.is_match(&err_line) {
        return None;
    }
    struct FrameRow {
        failed: bool,
        line: usize,
        code: String,
    }
    let mut frame = Vec::new();
    for l in block.split('\n') {
        if let Some(caps) = FAIL_SOURCE_FRAME_ROW_RE.captures(l) {
            let line: usize = caps
                .get(2)
                .and_then(|m| m.as_str().parse().ok())
                .unwrap_or(0);
            frame.push(FrameRow {
                failed: caps.get(1).is_some(),
                line,
                code: caps
                    .get(3)
                    .map(|m| m.as_str().trim().to_string())
                    .unwrap_or_default(),
            });
        }
    }
    let failed_idx = frame.iter().position(|r| r.failed)?;
    if failed_idx < 1 {
        return None;
    }
    let waiting = &frame[failed_idx].code;
    let wait_match = FAIL_WAIT_RE1
        .captures(waiting)
        .or_else(|| FAIL_WAIT_RE2.captures(waiting))?;
    if waiting.contains("...") {
        return None;
    }
    for st in FAIL_STATE_OPT_RE.captures_iter(waiting) {
        let val = st.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        if !FAIL_STATE_VIS_ATT_RE.is_match(val) {
            return None;
        }
    }
    let wait_page = wait_match.get(1).map(|m| m.as_str()).unwrap_or("");
    let mut prev = failed_idx - 1;
    loop {
        if frame[prev].line + 1 != frame[prev + 1].line {
            return None;
        }
        let action = frame[prev].code.as_str();
        if action.is_empty() || action.starts_with("//") {
            if prev == 0 {
                return None;
            }
            prev -= 1;
            continue;
        }
        let click_match = FAIL_CLICK_RE.captures(action)?;
        if click_match.get(1).map(|m| m.as_str()) != Some(wait_page) {
            return None;
        }
        let where_ = FAIL_AT_LOCATION_RE.captures(block).and_then(|loc| {
            let ln: usize = loc.get(2)?.as_str().parse().ok()?;
            let file = loc.get(1)?.as_str();
            (ln == frame[failed_idx].line).then(|| format!("{file}:{}", frame[prev].line))
        });
        return Some(PrecedingClick {
            call: action.strip_suffix(';').unwrap_or(action).to_string(),
            where_,
        });
    }
}

fn normalized_signature(s: &str) -> String {
    let s = FAIL_NORM_DURATION_RE.replace_all(s, "<n>");
    let s = FAIL_NORM_HOST_PORT_RE.replace_all(&s, "$1:<n>");
    let s = FAIL_NORM_BIG_NUM_RE.replace_all(&s, "<n>");
    FAIL_NORM_UUID_RE.replace_all(&s, "<id>").into_owned()
}

fn failure_budget_ms(block: &str) -> Option<usize> {
    if !block.contains("Test timeout of ") {
        return None;
    }
    let err = failure_error_line(&failure_body_lines(block))?;
    FAIL_TEST_BUDGET_ERR_RE
        .captures(&err)?
        .get(1)?
        .as_str()
        .parse()
        .ok()
}

fn signature_with_budget(message: &str, budget_ms: usize) -> String {
    message.replacen(
        "Test timeout of <n> exceeded",
        &format!("Test timeout of {budget_ms}ms exceeded"),
        1,
    )
}

fn failure_message(block: &str) -> Option<String> {
    let body = failure_body_lines(block);
    let line = failure_error_line(&body)?;
    let sig = match failure_detail_line(&body) {
        Some(detail) if !line.contains(&detail) => format!("{line} — {detail}"),
        _ => line,
    };
    Some(normalized_signature(&sig))
}

fn test_key(t: &FailedTest) -> String {
    format!("{}|{}", t.where_, t.title)
}

fn retryless_test_key(t: &FailedTest) -> String {
    format!(
        "{}|{}",
        t.where_,
        FAIL_RETRY_ROW_SUFFIX_RE.replace(&t.title, "")
    )
}

fn distinct_failed_tests(tests: Vec<FailedTest>) -> Vec<FailedTest> {
    let mut seen = HashSet::with_capacity(tests.len());
    let mut out = Vec::new();
    for t in tests {
        if seen.insert(test_key(&t)) {
            out.push(t);
        }
    }
    out
}

/// Detects a cause repeating across at least [`REPEATING_FAILURE_MIN`] distinct failing tests.
pub fn find_repeating_failure(log: &str) -> Option<RepeatingFailure> {
    let text = FAIL_ANSI_SGR_RE.replace_all(log, "");
    let mut by_msg: HashMap<String, Vec<FailedTest>> = HashMap::new();
    let mut msg_order: Vec<String> = Vec::new();
    let mut with_body: HashSet<String> = HashSet::new();

    for block in failure_blocks(&text) {
        let first_line = block.split('\n').next().unwrap_or(&block);
        let hdr = match_failure_block_header(first_line).unwrap_or_default();
        let (where_, title) = split_title_path(&hdr);
        let Some(msg) = failure_message(&block) else {
            continue;
        };
        let ft = FailedTest {
            where_,
            title,
            seconds: None,
        };
        with_body.insert(test_key(&ft));
        if failure_budget_ms(&block).is_some() {
            continue;
        }
        if !by_msg.contains_key(&msg) {
            msg_order.push(msg.clone());
        }
        by_msg.entry(msg).or_default().push(ft);
    }

    let mut best_msg = String::new();
    let mut best_members: Vec<FailedTest> = Vec::new();
    for msg in msg_order {
        let members = distinct_failed_tests(by_msg.remove(&msg).unwrap_or_default());
        if members.len() > best_members.len() {
            best_msg = msg;
            best_members = members;
        }
    }
    if best_members.len() >= REPEATING_FAILURE_MIN {
        return Some(RepeatingFailure {
            count: best_members.len(),
            message: Some(best_msg),
            seconds: None,
            tests: best_members,
        });
    }

    let with_seconds: Vec<FailedTest> = distinct_failed_tests(failed_tests_from_log(&text))
        .into_iter()
        .filter(|t| !with_body.contains(&test_key(t)) && t.seconds.is_some())
        .collect();
    let mut best: Vec<FailedTest> = Vec::new();
    for t in &with_seconds {
        let secs = t.seconds.unwrap();
        let band = 0.5_f64.max(secs * 0.05);
        let near: Vec<FailedTest> = with_seconds
            .iter()
            .filter(|x| (x.seconds.unwrap() - secs).abs() <= band)
            .cloned()
            .collect();
        if near.len() > best.len() {
            best = near;
        }
    }
    if best.len() < REPEATING_FAILURE_MIN {
        return None;
    }
    let sum: f64 = best.iter().filter_map(|t| t.seconds).sum();
    let mean = ((sum / best.len() as f64) * 10.0).round() / 10.0;
    Some(RepeatingFailure {
        count: best.len(),
        message: None,
        seconds: Some(mean),
        tests: best,
    })
}

struct ResultRow {
    test: FailedTest,
    mark: String,
    retry: bool,
}

fn parse_result_rows(log: &str) -> Vec<ResultRow> {
    let mut rows = Vec::new();
    for line in log.split('\n') {
        let Some(caps) = FAIL_LIST_RESULT_LINE_RE.captures(line) else {
            continue;
        };
        let (where_, title) = split_title_path(caps.get(2).map(|m| m.as_str()).unwrap_or(""));
        let secs = parse_pw_duration_seconds(
            caps.get(3).map(|m| m.as_str()).unwrap_or("0"),
            caps.get(4).map(|m| m.as_str()).unwrap_or("s"),
        );
        let retry = FAIL_RETRY_ROW_SUFFIX_RE.is_match(&title);
        rows.push(ResultRow {
            test: FailedTest {
                where_,
                title,
                seconds: Some(secs),
            },
            mark: caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string(),
            retry,
        });
    }
    rows
}

fn failure_block_key(block: &str) -> String {
    let first_line = block.split('\n').next().unwrap_or(block);
    let Some(hdr) = match_failure_block_header(first_line) else {
        return String::new();
    };
    let (where_, title) = split_title_path(&hdr);
    retryless_test_key(&FailedTest {
        where_,
        title,
        seconds: None,
    })
}

fn failure_is_final(rows: &[ResultRow], blocks: &[String], key: &str, no_retries: bool) -> bool {
    if no_retries {
        return true;
    }
    if blocks
        .iter()
        .any(|b| failure_block_key(b) == key && FAIL_RETRY_BODY_SEP_RE.is_match(b))
    {
        return true;
    }
    let Some(last_idx) = rows
        .iter()
        .rposition(|row| retryless_test_key(&row.test) == key)
    else {
        return false;
    };
    let last = &rows[last_idx];
    if last.retry {
        return last.mark == "✘";
    }
    rows[last_idx + 1..]
        .iter()
        .any(|row| retryless_test_key(&row.test) != key)
}

/// Reports whether `log` carries inline failure bodies under `✘` rows.
pub fn log_shows_inline_failure_bodies(
    log: &str,
    excluded: &[String],
    mut opts: Option<InlineFailureBodyOptions<'_>>,
) -> bool {
    let final_only = opts.as_ref().is_some_and(|o| o.final_only);
    let no_retries = opts.as_ref().is_some_and(|o| o.no_retries);
    let exclude_budget = opts.as_ref().is_some_and(|o| o.exclude_test_budget);

    let text = FAIL_ANSI_SGR_RE.replace_all(log, "");
    let failed_set: HashSet<String> = distinct_failed_tests(failed_tests_from_log(&text))
        .into_iter()
        .map(|t| retryless_test_key(&t))
        .collect();
    if failed_set.is_empty() {
        return false;
    }
    let blocks = failure_blocks(&text);
    let rows = if final_only {
        parse_result_rows(&text)
    } else {
        Vec::new()
    };
    let mut matched: Vec<&String> = Vec::new();
    for block in &blocks {
        let first_line = block.split('\n').next().unwrap_or(block);
        let Some(hdr) = match_failure_block_header(first_line) else {
            continue;
        };
        let (where_, title) = split_title_path(&hdr);
        let heading = if where_.is_empty() {
            title.clone()
        } else {
            format!("{where_} › {title}")
        };
        if !matching_excluded_titles(&heading, excluded).is_empty() {
            continue;
        }
        let key = retryless_test_key(&FailedTest {
            where_,
            title,
            seconds: None,
        });
        if !failed_set.contains(&key) {
            continue;
        }
        if final_only && !failure_is_final(&rows, &blocks, &key, no_retries) {
            continue;
        }
        if exclude_budget && failure_budget_ms(block).is_some() {
            continue;
        }
        matched.push(block);
    }
    if let Some(ref mut o) = opts {
        if let Some(ref mut cb) = o.on_cause {
            let mut seen = HashSet::new();
            for block in &matched {
                if let Some(msg) = failure_message(block) {
                    if seen.insert(msg.clone()) {
                        cb(&msg);
                    }
                }
            }
        }
    }
    !matched.is_empty()
}

fn short_spec_file(file: &str) -> String {
    let parts: Vec<&str> = file.split('/').collect();
    if parts.len() <= 2 {
        file.to_string()
    } else {
        parts[parts.len() - 2..].join("/")
    }
}

fn spec_file_of(where_: &str) -> String {
    FAIL_SPEC_LINE_SUFFIX_RE.replace(where_, "").into_owned()
}

fn result_marks(text: &str) -> Vec<String> {
    text.split('\n')
        .filter_map(|line| {
            FAIL_LIST_RESULT_LINE_RE
                .captures(line)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().to_string())
        })
        .collect()
}

fn failure_block_tests(text: &str) -> Vec<FailedTest> {
    failure_blocks(text)
        .into_iter()
        .map(|block| {
            let first_line = block.split('\n').next().unwrap_or(&block);
            let hdr = match_failure_block_header(first_line).unwrap_or_default();
            let (where_, title) = split_title_path(&hdr);
            FailedTest {
                where_,
                title,
                seconds: None,
            }
        })
        .collect()
}

fn page_error_in_log(text: &str) -> Option<String> {
    if let Some(caps) = FAIL_PAGE_ERROR_LINE_RE.captures(text) {
        return caps.get(1).map(|m| m.as_str().trim().to_string());
    }
    if let Some(caps) = FAIL_UNCAUGHT_PAGE_ERR_RE.captures(text) {
        return caps.get(1).map(|m| m.as_str().trim().to_string());
    }
    None
}

/// Returns the count of explicit spec files selected by a Playwright command, or `None`.
pub fn spec_files_selected(command: &str) -> Option<usize> {
    let logical = logical_command_text(command);
    for seg in command_segments(&logical) {
        if !UTIL_PLAYWRIGHT_TEST_SEG_RE.is_match(&seg.text) {
            continue;
        }
        let mut files = HashSet::new();
        let mut flag_value = false;
        for word in seg.args.iter().skip(1) {
            let token = cp_unquoted_word(word);
            if flag_value {
                flag_value = false;
                continue;
            }
            if token.starts_with('-') {
                let (flag, has_eq) = match token.find('=') {
                    Some(eq) => (&token[..eq], true),
                    None => (token, false),
                };
                flag_value = !has_eq && FAIL_PLAYWRIGHT_VALUE_FLAGS.contains(&flag);
                continue;
            }
            if FAIL_SPEC_FILE_ARG_RE.is_match(token) {
                files.insert(FAIL_LINE_COL_STRIP_RE.replace(token, "").into_owned());
                continue;
            }
            return None;
        }
        return (!files.is_empty()).then_some(files.len());
    }
    None
}

struct SelectedTestRef {
    path: String,
    line: usize,
}

fn selected_test_refs(command: &str) -> Option<Vec<SelectedTestRef>> {
    for seg in command_segments(command) {
        if !UTIL_PLAYWRIGHT_TEST_SEG_RE.is_match(&seg.text) {
            continue;
        }
        let mut refs = Vec::new();
        let mut flag_value = false;
        for word in seg.args.iter().skip(1) {
            let token = cp_unquoted_word(word);
            if flag_value {
                flag_value = false;
                continue;
            }
            if token.starts_with('-') {
                let (flag, has_eq) = match token.find('=') {
                    Some(eq) => (&token[..eq], true),
                    None => (token, false),
                };
                flag_value = !has_eq && FAIL_PLAYWRIGHT_VALUE_FLAGS.contains(&flag);
                continue;
            }
            let caps = FAIL_SPEC_FILE_LINE_REF_RE.captures(token)?;
            let ln: usize = caps.get(2)?.as_str().parse().ok()?;
            refs.push(SelectedTestRef {
                path: caps.get(1)?.as_str().to_string(),
                line: ln,
            });
        }
        return (!refs.is_empty()).then_some(refs);
    }
    None
}

fn same_test_ref(r: &SelectedTestRef, where_: &str) -> bool {
    let Some(caps) = FAIL_SPEC_WHERE_LINE_RE.captures(where_) else {
        return false;
    };
    let ln: usize = caps
        .get(2)
        .and_then(|m| m.as_str().parse().ok())
        .unwrap_or(0);
    if ln != r.line {
        return false;
    }
    let p = caps.get(1).map(|m| m.as_str()).unwrap_or("");
    p == r.path || p.ends_with(&format!("/{}", r.path)) || r.path.ends_with(&format!("/{p}"))
}

fn empty_page_cause(
    text: &str,
    found: Option<&RepeatingFailure>,
    command: Option<&str>,
) -> Option<UniversalCause> {
    let marks = result_marks(text);
    let first_failure = marks.iter().position(|m| m == "✘")?;
    if marks[first_failure..].iter().any(|m| m == "✓") {
        return None;
    }
    let blocks = failure_blocks(text);
    if blocks.is_empty() {
        return None;
    }
    for block in &blocks {
        if !FAIL_LOCATOR_WAIT_RE.is_match(block) {
            return None;
        }
        if FAIL_ELEMENT_FOUND_RE.is_match(block) || failure_budget_ms(block).is_some() {
            return None;
        }
    }
    let by_list = distinct_failed_tests(failed_tests_from_log(text));
    let by_block = distinct_failed_tests(failure_block_tests(text));
    let tests = if by_block.len() >= by_list.len() {
        by_block
    } else {
        by_list
    };
    if let Some(cmd) = command.filter(|s| !s.is_empty()) {
        if let Some(selected) = selected_test_refs(cmd) {
            if !tests.is_empty()
                && tests
                    .iter()
                    .all(|t| selected.iter().any(|r| same_test_ref(r, &t.where_)))
            {
                return None;
            }
        }
    }
    if found.is_some_and(|f| f.message.is_some() && f.count >= tests.len()) {
        return None;
    }
    if tests.len() < EMPTY_PAGE_CAUSE_TESTS {
        return None;
    }
    let mut file_set = HashSet::new();
    let mut files = Vec::new();
    for t in &tests {
        let f = spec_file_of(&t.where_);
        if !f.is_empty() && file_set.insert(f.clone()) {
            files.push(f);
        }
    }
    if files.len() < UNIVERSAL_CAUSE_FILES {
        return None;
    }
    Some(UniversalCause {
        count: tests.len(),
        files,
        page_renders_nothing: true,
        page_error: page_error_in_log(text),
        tests,
    })
}

/// Determines whether a repeating failure (or blank page) is failing the entire suite run.
pub fn detect_universal_cause(
    log: &str,
    found: Option<&RepeatingFailure>,
    command: Option<&str>,
) -> Option<UniversalCause> {
    let text = FAIL_ANSI_SGR_RE.replace_all(log, "");
    let mut threshold = UNIVERSAL_CAUSE_FILES;
    if let Some(cmd) = command.filter(|s| !s.is_empty()) {
        if let Some(sel) = spec_files_selected(cmd) {
            threshold = threshold.min(sel);
        }
    }
    if let Some(ep) = empty_page_cause(&text, found, command) {
        return Some(ep);
    }
    let found = found?;
    let mut file_set = HashSet::new();
    let mut files = Vec::new();
    for t in &found.tests {
        let f = spec_file_of(&t.where_);
        if !f.is_empty() && file_set.insert(f.clone()) {
            files.push(f);
        }
    }
    let unreachable = found
        .message
        .as_deref()
        .is_some_and(|m| FAIL_CONNECTION_CAUSE_RE.is_match(m))
        && found.count >= CONNECTION_CAUSE_TESTS;
    if !unreachable && files.len() < threshold {
        return None;
    }
    let named = distinct_failed_tests(failed_tests_from_log(&text))
        .len()
        .max(distinct_failed_tests(failure_block_tests(&text)).len());
    if found.count < named {
        return None;
    }
    let marks = result_marks(&text);
    let first_failure = marks.iter().position(|m| m == "✘")?;
    if marks[first_failure..].iter().any(|m| m == "✓") {
        return None;
    }
    Some(UniversalCause {
        count: found.count,
        files,
        page_renders_nothing: false,
        page_error: None,
        tests: Vec::new(),
    })
}

/// Returns the universal cause that justifies stopping a running suite early, or `None`.
pub fn early_return_cause<'a>(
    found: Option<&RepeatingFailure>,
    universal: Option<&'a UniversalCause>,
) -> Option<&'a UniversalCause> {
    let u = universal?;
    if u.page_renders_nothing {
        return Some(u);
    }
    found.filter(|f| f.message.is_some()).map(|_| u)
}

/// Returns the request-excluded titles matched by `heading`.
pub fn matching_excluded_titles(heading: &str, excluded: &[String]) -> Vec<String> {
    let norm = |s: &str| {
        WHITESPACE_RUN_RE
            .replace_all(s, " ")
            .trim()
            .to_ascii_lowercase()
    };
    let haystack = norm(heading);
    if haystack.is_empty() {
        return Vec::new();
    }
    excluded
        .iter()
        .filter(|title| {
            let needle = norm(title);
            !needle.is_empty() && haystack.contains(&needle)
        })
        .cloned()
        .collect()
}

fn flaky_tests_declared(text: &str) -> Vec<FailedTest> {
    let mut tests = Vec::new();
    let mut under_flaky = false;
    for line in text.split('\n') {
        if FAIL_FLAKY_TALLY_RE.is_match(line) {
            under_flaky = true;
            continue;
        }
        if !under_flaky {
            continue;
        }
        let Some(caps) = FAIL_FLAKY_HEADING_RE.captures(line) else {
            under_flaky = false;
            continue;
        };
        let raw = caps
            .get(1)
            .map(|m| m.as_str())
            .unwrap_or("")
            .trim_end_matches([' ', '\t', '\r', '─']);
        let (where_, title) = split_title_path(raw);
        tests.push(FailedTest {
            where_,
            title,
            seconds: None,
        });
    }
    distinct_failed_tests(tests)
}

fn group_failures(
    log: &str,
    excluded: &[String],
    page_errors: &[CausePageErrors],
) -> (Vec<FailureCause>, Vec<FailedTest>, Vec<FailedTest>) {
    let text = FAIL_ANSI_SGR_RE.replace_all(log, "");
    let flaky_tests = flaky_tests_declared(&text);
    let flaky_set: HashSet<String> = flaky_tests.iter().map(test_key).collect();

    struct MsgGroup {
        tests: Vec<FailedTest>,
        evidence: Vec<String>,
        budget_ms: Option<usize>,
        kind: RunFailureKind,
        preceding_click: Option<PrecedingClick>,
    }
    let mut by_msg: HashMap<String, MsgGroup> = HashMap::new();
    let mut msg_order: Vec<String> = Vec::new();
    let mut named: Vec<FailedTest> = Vec::new();

    for block in failure_blocks(&text) {
        let Some(msg) = failure_message(&block) else {
            continue;
        };
        let first_line = block.split('\n').next().unwrap_or(&block);
        let hdr = match_failure_block_header(first_line).unwrap_or_default();
        let (where_, title) = split_title_path(&hdr);
        let t = FailedTest {
            where_,
            title,
            seconds: None,
        };
        if flaky_set.contains(&test_key(&t)) {
            continue;
        }
        named.push(t.clone());
        if !matching_excluded_titles(&t.title, excluded).is_empty() {
            continue;
        }
        if let Some(g) = by_msg.get_mut(&msg) {
            g.tests.push(t);
        } else {
            let kind = classify_run_failure(&block)
                .map(|c| c.kind)
                .unwrap_or(RunFailureKind::Assertion);
            msg_order.push(msg.clone());
            by_msg.insert(
                msg.clone(),
                MsgGroup {
                    tests: vec![t],
                    evidence: failure_evidence_lines(&failure_body_lines(&block), &msg),
                    budget_ms: failure_budget_ms(&block),
                    kind,
                    preceding_click: completed_click_before_wait(&block),
                },
            );
        }
    }

    let mut showed_by: HashMap<&str, &[String]> = HashMap::new();
    for entry in page_errors {
        if !entry.items.is_empty() {
            showed_by.insert(entry.where_.as_str(), entry.items.as_slice());
        }
    }

    let mut causes: Vec<FailureCause> = Vec::new();
    for msg in msg_order {
        let Some(g) = by_msg.remove(&msg) else {
            continue;
        };
        let tests = distinct_failed_tests(g.tests);
        if tests.is_empty() {
            continue;
        }
        let page_showed = tests
            .iter()
            .find_map(|t| showed_by.get(t.where_.as_str()).map(|s| s.to_vec()))
            .unwrap_or_default();
        causes.push(FailureCause {
            message: Some(msg),
            seconds: None,
            tests,
            evidence: g.evidence,
            budget_ms: g.budget_ms,
            kind: g.kind,
            page_showed,
            preceding_click: g.preceding_click,
        });
    }

    let listed = failed_tests_from_log(&text);
    named.extend(listed.clone());
    let mut claimed: HashSet<String> = HashSet::new();
    let mut proven: HashSet<String> = HashSet::new();
    for c in &causes {
        for t in &c.tests {
            claimed.insert(test_key(t));
            proven.insert(retryless_test_key(t));
        }
    }

    struct DurGroup {
        seconds: f64,
        tests: Vec<FailedTest>,
    }
    let mut by_dur: Vec<DurGroup> = Vec::new();
    for t in distinct_failed_tests(listed) {
        let Some(secs) = t.seconds else {
            continue;
        };
        if claimed.contains(&test_key(&t))
            || flaky_set.contains(&test_key(&t))
            || !matching_excluded_titles(&t.title, excluded).is_empty()
        {
            continue;
        }
        let band = 0.5_f64.max(secs * 0.05);
        if let Some(g) = by_dur
            .iter_mut()
            .find(|g| (g.seconds - secs).abs() <= band.max(g.seconds * 0.05))
        {
            g.tests.push(t);
        } else {
            by_dur.push(DurGroup {
                seconds: secs,
                tests: vec![t],
            });
        }
    }

    for g in by_dur {
        let kept: Vec<FailedTest> = g
            .tests
            .into_iter()
            .filter(|t| !proven.contains(&retryless_test_key(t)))
            .collect();
        if kept.is_empty() {
            continue;
        }
        causes.push(FailureCause {
            message: None,
            seconds: Some(g.seconds),
            tests: kept,
            evidence: Vec::new(),
            budget_ms: None,
            kind: RunFailureKind::Assertion,
            page_showed: Vec::new(),
            preceding_click: None,
        });
    }

    let ignored: Vec<FailedTest> = distinct_failed_tests(named)
        .into_iter()
        .filter(|t| !matching_excluded_titles(&t.title, excluded).is_empty())
        .collect();

    causes.sort_by_key(|a| std::cmp::Reverse(a.tests.len()));
    (causes, ignored, flaky_tests)
}

/// Groups every non-excluded, non-flaky failure in `log` by cause.
pub fn failures_by_cause(log: &str, excluded: &[String]) -> Vec<FailureCause> {
    group_failures(log, excluded, &[]).0
}

fn is_selector_tag_end(b: u8) -> bool {
    b.is_ascii_whitespace()
        || matches!(
            b,
            b'.' | b'#' | b':' | b'[' | b'>' | b'+' | b'~' | b',' | b')'
        )
}

fn matches_tag_selector(selector: &str, re: &Regex) -> bool {
    let bytes = selector.as_bytes();
    re.find_iter(selector)
        .any(|m| m.end() == bytes.len() || is_selector_tag_end(bytes[m.end()]))
}

fn matches_navbar_class(selector: &str) -> bool {
    let bytes = selector.as_bytes();
    FAIL_NAVBAR_CLASS_RE.find_iter(selector).any(|m| {
        m.end() == bytes.len() || (!is_word_byte(bytes[m.end()]) && bytes[m.end()] != b'-')
    })
}

/// Returns the landmark role required by a CSS/role selector, or `None`.
pub fn detect_required_landmark(selector: &str) -> Option<RequiredLandmark> {
    if matches_tag_selector(selector, &FAIL_NAV_TAG_RE)
        || matches_navbar_class(selector)
        || FAIL_NAV_ROLE_ATTR_RE.is_match(selector)
    {
        return Some(RequiredLandmark::Navigation);
    }
    if matches_tag_selector(selector, &FAIL_HEADER_TAG_RE)
        || FAIL_BANNER_ROLE_ATTR_RE.is_match(selector)
    {
        return Some(RequiredLandmark::Banner);
    }
    None
}

fn route_named_by_selector(selector: &str) -> Option<String> {
    for re in [&*FAIL_HREF_FILTER_SQ, &*FAIL_HREF_FILTER_DQ] {
        for caps in re.captures_iter(selector) {
            let Some(val) = caps.get(1).map(|m| m.as_str()) else {
                continue;
            };
            if !val.starts_with('/') || val.starts_with("//") {
                continue;
            }
            let route = match val.find(['?', '#']) {
                Some(idx) => &val[..idx],
                None => val,
            };
            return Some(if route.is_empty() {
                "/".to_string()
            } else {
                route.to_string()
            });
        }
    }
    None
}

struct MissingLandmarkFailure {
    where_: String,
    landmark: RequiredLandmark,
    selectors: Vec<String>,
    route: Option<String>,
}

fn missing_landmark_failures(text: &str) -> Vec<MissingLandmarkFailure> {
    let mut out = Vec::new();
    for block in failure_blocks(text) {
        let first_line = block.split('\n').next().unwrap_or(&block);
        let hdr = match_failure_block_header(first_line).unwrap_or_default();
        let (where_, _) = split_title_path(&hdr);
        let words = failure_body_lines(&block).join("\n");
        let mut seen = HashSet::new();
        let mut needing: Vec<String> = Vec::new();
        let mut add_sel = |s: String| {
            if seen.insert(s.clone()) && detect_required_landmark(&s).is_some() {
                needing.push(s);
            }
        };
        for re in [&*FAIL_QUOTED_LOCATOR_SQ, &*FAIL_QUOTED_LOCATOR_DQ] {
            for caps in re.captures_iter(&words) {
                if let Some(m) = caps.get(1) {
                    add_sel(m.as_str().to_string());
                }
            }
        }
        for re in [&*FAIL_QUOTED_ROLE_SQ, &*FAIL_QUOTED_ROLE_DQ] {
            for caps in re.captures_iter(&words) {
                if let Some(m) = caps.get(1) {
                    add_sel(format!("[role=\"{}\"]", m.as_str()));
                }
            }
        }
        if needing.is_empty() {
            continue;
        }
        let mut landmark = RequiredLandmark::Banner;
        let mut route: Option<String> = None;
        for sel in &needing {
            if detect_required_landmark(sel) == Some(RequiredLandmark::Navigation) {
                landmark = RequiredLandmark::Navigation;
            }
            if route.is_none() {
                route = route_named_by_selector(sel);
            }
        }
        out.push(MissingLandmarkFailure {
            where_,
            landmark,
            selectors: needing,
            route,
        });
    }
    out
}

fn page_snapshot_for<'a>(
    where_: &str,
    page_errors: &'a [CausePageErrors],
) -> Option<&'a CausePageErrors> {
    if let Some(found) = page_errors.iter().find(|e| e.where_ == where_) {
        return Some(found);
    }
    if !where_.is_empty() {
        return page_errors.iter().find(|e| {
            e.where_.ends_with(&format!("/{where_}")) || where_.ends_with(&format!("/{}", e.where_))
        });
    }
    None
}

/// Detects when multiple failures on one route miss a navigation/banner landmark despite
/// populated page snapshots.
pub fn missing_header_note(log: &str, page_errors: &[CausePageErrors]) -> Option<String> {
    if page_errors.is_empty() {
        return None;
    }
    let clean = FAIL_ANSI_SGR_RE.replace_all(log, "");
    let failures = missing_landmark_failures(&clean);
    for landmark in [RequiredLandmark::Navigation, RequiredLandmark::Banner] {
        let needing: Vec<&MissingLandmarkFailure> =
            failures.iter().filter(|f| f.landmark == landmark).collect();
        if needing.len() < 2 {
            continue;
        }
        let mut routes: Vec<&str> = Vec::new();
        for f in &needing {
            if let Some(ref r) = f.route {
                if !routes.contains(&r.as_str()) {
                    routes.push(r.as_str());
                }
            }
        }
        if routes.len() != 1 {
            continue;
        }
        let route = routes[0];
        let group: Vec<&MissingLandmarkFailure> = needing
            .into_iter()
            .filter(|f| f.route.as_deref().is_none_or(|r| r == route))
            .collect();
        if group.len() < 2 {
            continue;
        }
        let proven = group.iter().all(|f| {
            let Some(snap) = page_snapshot_for(&f.where_, page_errors) else {
                return false;
            };
            let Some(ref landmarks) = snap.landmarks else {
                return false;
            };
            if snap.populated != Some(true) {
                return false;
            }
            !landmarks.iter().any(|l| l == landmark.as_str())
        });
        if !proven {
            continue;
        }
        let mut sel_set = HashSet::new();
        let mut named = Vec::new();
        for f in &group {
            for sel in &f.selectors {
                if sel_set.insert(sel.as_str()) {
                    named.push(format!("`{sel}`"));
                }
            }
        }
        let list = match named.len() {
            0 => String::new(),
            1 => named[0].clone(),
            _ => format!(
                "{} and {}",
                named[..named.len() - 1].join(", "),
                named[named.len() - 1]
            ),
        };
        let landmark_word = match landmark {
            RequiredLandmark::Navigation => "navigation",
            RequiredLandmark::Banner => "header",
        };
        return Some(format!(
            "The `{route}` snapshots contain populated main content but no {landmark_word} landmark. These {list} failures share the missing header; check whether the route actually renders its shared header before changing authentication or the header component’s internals."
        ));
    }
    None
}

fn bounded_failure_recap(recap: &str, tail: &str) -> String {
    let available = TOOL_RESULT_CHARS.saturating_sub(tail.len());
    if recap.len() <= available {
        return format!("{recap}{tail}");
    }
    const MARKER: &str = "\n… (recap shortened; read the full log for the remaining detail) …\n";
    let room = available.saturating_sub(MARKER.len());
    let head = (room as f64 * 0.6) as usize;
    let tail_len = room - head;
    let tail_slice = super::utilities::suffix_utf8(recap, tail_len);
    format!("{}{MARKER}{tail_slice}{tail}", trim_utf8(recap, head))
}

fn failure_rerun_sentence(command: Option<&str>, prefix: &str) -> String {
    let Some(cmd) = command.filter(|s| !s.is_empty()) else {
        return String::new();
    };
    if cmd.len() <= FAILURE_CAUSES_CHARS {
        format!("{prefix}`{cmd}`")
    } else {
        " The narrowed re-run command was omitted to keep the recap within one tool result; use the original invocation restricted to the failing locations.".to_string()
    }
}

fn failure_titles_recap(titles: &[String]) -> String {
    let mut kept: Vec<&str> = Vec::new();
    for title in titles {
        let candidate_len: usize = kept.iter().map(|s| s.len() + 2).sum::<usize>() + title.len();
        if candidate_len > 700 {
            break;
        }
        kept.push(title.as_str());
    }
    let omitted = titles.len() - kept.len();
    if omitted == 0 {
        return kept.join(", ");
    }
    let sep = if kept.is_empty() { "" } else { ", " };
    let more = if kept.is_empty() { "" } else { "more " };
    let noun = if omitted == 1 { "name" } else { "names" };
    format!("{}{sep}… ({omitted} {more}{noun} omitted)", kept.join(", "))
}

fn failure_cause_line(cause: &FailureCause, index: usize) -> String {
    let limit = cause.tests.len().min(FAILURE_CAUSE_TESTS_LISTED);
    let tests: Vec<&str> = cause.tests[..limit]
        .iter()
        .map(|t| {
            if !t.where_.is_empty() {
                t.where_.as_str()
            } else {
                t.title.as_str()
            }
        })
        .collect();
    let more = if cause.tests.len() > tests.len() {
        format!(", … and {} more", cause.tests.len() - tests.len())
    } else {
        String::new()
    };
    let signature = match &cause.message {
        Some(m) => {
            let sig = match cause.budget_ms {
                Some(b) => signature_with_budget(m, b),
                None => m.clone(),
            };
            format!("`{sig}`")
        }
        None => format!(
            "each after ~{}s (a shared duration, not a proven cause)",
            cause.seconds.unwrap_or(0.0)
        ),
    };
    let file_set: HashSet<String> = cause
        .tests
        .iter()
        .map(|t| spec_file_of(&t.where_))
        .filter(|f| !f.is_empty())
        .collect();
    let shortened: Vec<String> = cause
        .evidence
        .iter()
        .filter(|line| {
            cause
                .message
                .as_deref()
                .is_none_or(|m| !m.contains(line.as_str()))
        })
        .map(|line| {
            if line.len() > FAILURE_EVIDENCE_CHARS {
                format!("{}…", trim_utf8(line, FAILURE_EVIDENCE_CHARS - 1))
            } else {
                line.clone()
            }
        })
        .collect();
    let showed = if cause.page_showed.is_empty() {
        String::new()
    } else {
        let quoted: Vec<String> = cause.page_showed.iter().map(|t| format!("`{t}`")).collect();
        let form_val = cause
            .page_showed
            .iter()
            .any(|t| FAIL_FORM_VALIDATION_RE.is_match(t));
        let suffix = if form_val {
            " (the action ran before the form’s values had loaded)"
        } else {
            ""
        };
        format!("\n     the page showed: {}{suffix}", quoted.join(", "))
    };
    let after_click = match &cause.preceding_click {
        None => String::new(),
        Some(pc) => {
            let call = if pc.call.len() > FAILURE_EVIDENCE_CHARS {
                format!("{}…", trim_utf8(&pc.call, FAILURE_EVIDENCE_CHARS - 1))
            } else {
                pc.call.clone()
            };
            let where_suffix = pc
                .where_
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|w| format!(" ({w})"))
                .unwrap_or_default();
            format!(
                "\n     The preceding awaited click returned: `{call}`{where_suffix}. If this is an optimistic toggle, its label/class can change while the first request is still pending. Check guards that ignore the next click: disable the control while pending or queue the next intent. Re-test both directions with a delayed first response before redeploying."
            )
        }
    };
    let conn_prefix = if cause.kind == RunFailureKind::Connection {
        "CONNECTION error, not the app’s — "
    } else {
        ""
    };
    let test_plural = if cause.tests.len() == 1 { "" } else { "s" };
    let file_plural = if file_set.len() == 1 { "" } else { "s" };
    let ev_block = if shortened.is_empty() {
        String::new()
    } else {
        format!("\n     {}", shortened.join(" · "))
    };
    format!(
        "  {}. {conn_prefix}{signature} — {} test{test_plural} in {} file{file_plural}: {}{more}{ev_block}{showed}{after_click}",
        index + 1,
        cause.tests.len(),
        file_set.len(),
        tests.join(", ")
    )
}

fn omitted_causes_recap(
    omitted: &[FailureCause],
    run: Option<&FailureRunContext>,
    excluded: &[String],
) -> String {
    if omitted.is_empty() {
        return String::new();
    }
    let all: Vec<String> = omitted
        .iter()
        .filter_map(|c| c.tests.first())
        .filter_map(|t| {
            if !t.where_.is_empty() {
                Some(t.where_.clone())
            } else if !t.title.is_empty() {
                Some(t.title.clone())
            } else {
                None
            }
        })
        .collect();
    let print_cmd = |named: &[String]| -> String {
        if let Some(log) = run.and_then(|r| r.log.as_deref()).filter(|s| !s.is_empty()) {
            if !named.is_empty() {
                let flags: Vec<String> = named
                    .iter()
                    .map(|l| format!("-e {}", shell_quote(l)))
                    .collect();
                return format!(
                    " Print them: `grep -n -A 40 {} {}`.",
                    flags.join(" "),
                    shell_quote(log)
                );
            }
        }
        if let Some(r) = run {
            if let Some(rerun) = rerun_of_running_suite(r, named, excluded) {
                return format!(" Print them by re-running just these: `{rerun}`.");
            }
        }
        if let Some(first) = named.first() {
            format!(
                " Print one with `grep -n -A 40 -e {} <the run's log>`.",
                shell_quote(first)
            )
        } else {
            String::new()
        }
    };
    let mut keep = all.len();
    loop {
        let named = &all[..keep];
        let dropped = all.len() - keep;
        let plural = if omitted.len() == 1 { "" } else { "s" };
        let named_part = if !named.is_empty() {
            let drop_note = if dropped > 0 {
                format!(" (+{dropped} more, also in the log)")
            } else {
                String::new()
            };
            format!(": {}{drop_note}", named.join(", "))
        } else {
            String::new()
        };
        let sentence = format!(
            "\n  … and {} more cause{plural}{named_part} — their bodies are past the part of this result the cut keeps.{}",
            omitted.len(),
            print_cmd(named)
        );
        if sentence.len() <= FAILURE_CAUSES_OMIT_CHARS || keep <= 1 {
            return sentence;
        }
        keep = (keep / 2).max(1);
    }
}

fn every_cause_is_navigation_timeout(causes: &[FailureCause]) -> bool {
    !causes.is_empty()
        && causes.iter().all(|c| {
            c.message
                .as_deref()
                .is_some_and(|m| FAIL_PAGE_GOTO_RE.is_match(m) && FAIL_TIMEOUT_WORD_RE.is_match(m))
        })
}

fn invalid_navigation_config_note(
    causes: &[FailureCause],
    run: Option<&FailureRunContext>,
    excluded: &[String],
) -> String {
    let mut total = 0usize;
    let mut loc_set = HashSet::new();
    let mut locations = Vec::new();
    for c in causes {
        total += c.tests.len();
        for t in &c.tests {
            if !t.where_.is_empty() && loc_set.insert(t.where_.clone()) {
                locations.push(t.where_.clone());
            }
        }
    }
    let config = run.and_then(|r| r.config.as_deref()).unwrap_or("");
    let named_config = run.is_some_and(|r| {
        command_segments(&logical_command_text(&r.command))
            .iter()
            .any(|seg| {
                FAIL_PLAYWRIGHT_PKG_RE.is_match(&seg.program) && names_suite_config(&seg.text)
            })
    });
    let cmd = if let Some(r) = run {
        if !config.is_empty() && !named_config {
            rerun_of_running_suite(r, &locations, excluded)
                .or_else(|| Some(with_suite_config(&r.command, Some(config))))
        } else {
            None
        }
    } else {
        None
    };
    let lead = if total == 1 {
        "This failure is a navigation configuration failure: ".to_string()
    } else {
        format!(
            "Every one of these {total} failures is the same navigation configuration failure: "
        )
    };
    let cfg_note = if named_config {
        "The command already names a Playwright config; the error does not establish that it was omitted or that its base URL was unset. ".to_string()
    } else if !config.is_empty() {
        format!("A previously recorded config is `{config}`; a diagnostic rerun with it is below. ")
    } else {
        "The failure output does not establish whether a config was loaded; Playwright may discover one without a `--config` flag. ".to_string()
    };
    let failing_list = if cmd
        .as_deref()
        .is_some_and(|c| c.len() > FAILURE_CAUSES_CHARS)
        && !locations.is_empty()
    {
        format!("Failing tests: {}. ", locations.join(", "))
    } else {
        String::new()
    };
    let body = format!(
        "{lead}Playwright reported `Cannot navigate to invalid URL` before loading the requested page. \
Check the test's navigation URL, the runner's effective `use.baseURL` and its target environment. \
{cfg_note}{failing_list}"
    );
    bounded_failure_recap(
        &body,
        &failure_rerun_sentence(cmd.as_deref(), "Send exactly this: "),
    )
}

fn unique_non_empty_titles(tests: &[FailedTest], prefer_title: bool) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for t in tests {
        let v = if prefer_title {
            if !t.title.is_empty() {
                t.title.as_str()
            } else {
                t.where_.as_str()
            }
        } else if !t.where_.is_empty() {
            t.where_.as_str()
        } else {
            t.title.as_str()
        };
        if !v.is_empty() && seen.insert(v.to_string()) {
            out.push(v.to_string());
        }
    }
    out
}

/// Returns a bounded one-line-per-cause diagnostic recap for a suite run, or `None`.
pub fn failure_causes_note(
    log: &str,
    excluded: &[String],
    run: Option<&FailureRunContext>,
    page_errors: &[CausePageErrors],
    regressed_specs: &[String],
    displayed_log: Option<&str>,
) -> Option<String> {
    let disp = displayed_log.unwrap_or(log);
    let (causes, ignored, flaky) = group_failures(log, excluded, page_errors);
    let total: usize = causes.iter().map(|c| c.tests.len()).sum();
    let timed_out_count = causes.iter().filter(|c| c.budget_ms.is_some()).count();
    if total == 0
        || (timed_out_count == 0 && total == 1 && log.len() <= TOOL_RESULT_CHARS && disp == log)
    {
        return None;
    }
    if causes.iter().all(|c| {
        c.message
            .as_deref()
            .is_some_and(|m| FAIL_INVALID_NAV_URL_RE.is_match(m))
    }) {
        return Some(invalid_navigation_config_note(&causes, run, excluded));
    }

    let mut loc_set = HashSet::new();
    let mut locations = Vec::new();
    for c in &causes {
        for t in &c.tests {
            if !t.where_.is_empty() && loc_set.insert(t.where_.clone()) {
                locations.push(t.where_.clone());
            }
        }
    }
    for spec in regressed_specs {
        if !spec.is_empty() && loc_set.insert(spec.clone()) {
            locations.push(spec.clone());
        }
    }

    let rerun = run.and_then(|r| rerun_of_running_suite(r, &locations, excluded));

    if let Some(net_err) = FAIL_NETWORK_ERR_TEXT_RE.find(log).map(|m| m.as_str()) {
        if every_cause_is_navigation_timeout(&causes) {
            let plural = if total == 1 { "" } else { "s" };
            let detail = if net_err == "net::ERR_CONTENT_DECODING_FAILED" {
                ": a body whose gzip `content-encoding` no longer matches its bytes does this, and a \
`vite preview` over a build must be started with \
`MOL_E2E_PREVIEW_PLUGIN=0 npx vite preview --host 127.0.0.1 --port 4173 --strictPort`"
            } else {
                " (what the run hit, and why it refused the connection)"
            };
            let loc_part = if locations.is_empty() {
                String::new()
            } else {
                format!(". Failing tests: {}.", locations.join(", "))
            };
            let body = format!(
                "{total} failure{plural} in this run, and every one is a `page.goto` that never loaded while the browser reported `{net_err}` — the document request itself failed, so none of these is the app’s code or a selector. Fix the server first{detail}{loc_part}"
            );
            return Some(bounded_failure_recap(
                &body,
                &failure_rerun_sentence(rerun.as_deref(), ". Then send exactly this: "),
            ));
        }
    }

    let ignored_titles = unique_non_empty_titles(&ignored, true);
    let flaky_titles = unique_non_empty_titles(&flaky, false);

    let connections: Vec<&FailureCause> = causes
        .iter()
        .filter(|c| c.kind == RunFailureKind::Connection)
        .collect();
    if !causes.is_empty() && connections.len() == causes.len() {
        let mut at_set = HashSet::new();
        let mut at = Vec::new();
        for c in &connections {
            for t in &c.tests {
                if !t.where_.is_empty() && at_set.insert(t.where_.clone()) {
                    at.push(t.where_.clone());
                }
            }
        }
        let plural = if total == 1 { "" } else { "s" };
        let at_suffix = if at.is_empty() {
            String::new()
        } else {
            format!(": {}", at.join(", "))
        };
        let (file_word, pronoun) = if at.len() == 1 {
            ("file", "it is")
        } else {
            ("files", "they are")
        };
        let body = format!(
            "{total} failure{plural} in this run, and every one is a CONNECTION error — the requests never reached the app, so nothing here is an app-code cause{at_suffix}. Send the same {file_word} once more as {pronoun}; if the failure repeats, read the app's own log (`read_logs`) — a connection error is never a handler shape, a header or CORS."
        );
        return Some(bounded_failure_recap(&body, ""));
    }

    let clipped = FAIL_CLIPPED_HEADER_RE.captures(log);
    let mut header = missing_header_note(log, page_errors)
        .map(|h| format!("{h}\n"))
        .unwrap_or_default();
    if timed_out_count > 0 {
        if clipped.is_some() {
            header.push_str("These are the failures in the retained tail of the run. ");
        }
        header.push_str(
            "Playwright exhausted the whole-test time limit. The final operation shows where it stopped. \
Re-run the timed-out tests on the same target with the original settings after this walk finishes. \
If a timeout repeats, inspect the native step timings before editing for it.",
        );
        if timed_out_count < causes.len() {
            header.push_str(" Use the other failures below to guide repairs.\n");
        } else {
            header.push('\n');
        }
    } else if let Some(clip) = clipped {
        let plural = if total == 1 { "" } else { "s" };
        let conn_clause = if !connections.is_empty() {
            " the app’s code can produce, and re-send the connection error once as it is"
        } else {
            ""
        };
        header.push_str(&format!(
            "{total} failure{plural} in the LAST part of this run’s log — its first {} {} were clipped, so a cause that failed earlier is missing here. Fix every cause below{conn_clause}, and read the whole run log before concluding:\n",
            clip.get(1).map(|m| m.as_str()).unwrap_or(""),
            clip.get(2).map(|m| m.as_str()).unwrap_or("")
        ));
    } else if total == 1 {
        header.push_str("1 failure in this run — fix this cause before the next deploy:\n");
    } else {
        let conn_clause = if !connections.is_empty() {
            " the app’s code can produce, and re-send the connection error once as it is"
        } else {
            " before the next deploy"
        };
        header.push_str(&format!(
            "{total} failures in this run, grouped by cause — fix every cause below{conn_clause}:\n"
        ));
    }

    let rerun_prompt = if timed_out_count > 0 {
        if timed_out_count == causes.len() && regressed_specs.is_empty() {
            " Run the timed-out checks once more with "
        } else {
            " After diagnosing the timeouts and repairing any other failures, verify with "
        }
    } else {
        " Re-run just these once they are fixed: "
    };
    let mut tail = failure_rerun_sentence(rerun.as_deref(), rerun_prompt);
    if !flaky_titles.is_empty() {
        tail.push_str(&format!(
            " Flaky (failed once, passed on the config retry — the runner counts these as flaky, not as failures): {}.",
            failure_titles_recap(&flaky_titles)
        ));
    }
    if !ignored_titles.is_empty() {
        tail.push_str(&format!(
            " Ignored (excluded by the request): {}.",
            failure_titles_recap(&ignored_titles)
        ));
    }
    if !connections.is_empty() {
        tail.push_str(
            " The connection error is not app code: send that file once more as it is, and if it repeats, read the app's own log (`read_logs`) — it never reached the app.",
        );
    }

    let room = FAILURE_CAUSES_CHARS.min(
        TOOL_RESULT_CHARS
            .saturating_sub(header.len())
            .saturating_sub(tail.len())
            .saturating_sub(FAILURE_CAUSES_OMIT_CHARS),
    );
    let mut lines: Vec<String> = Vec::new();
    let mut used = 0usize;
    for cause in &causes {
        if lines.len() >= FAILURE_CAUSES_LISTED {
            break;
        }
        let line = failure_cause_line(cause, lines.len());
        if !lines.is_empty() && used + line.len() + 1 > room {
            break;
        }
        used += line.len() + 1;
        lines.push(line);
    }
    let recap = format!(
        "{header}{}{}",
        lines.join("\n"),
        omitted_causes_recap(&causes[lines.len()..], run, excluded)
    );
    Some(bounded_failure_recap(&recap, &tail))
}

/// Builds the narrowed rerun command for a running or finished Playwright suite.
pub fn rerun_of_running_suite(
    run: &FailureRunContext,
    locations: &[String],
    excluded: &[String],
) -> Option<String> {
    if locations.is_empty() {
        return None;
    }
    let scoped = scoped_rerun_command(
        &run.command,
        locations,
        excluded,
        run.config.as_deref(),
        run.cwd.as_deref(),
        &run.env,
        ScopedRerunOptions {
            suite_settings: suite_command_target(&run.command) != "local",
        },
    );
    if scoped == run.command {
        return None;
    }
    let Some(cwd) = run.cwd.as_deref().filter(|s| !s.is_empty()) else {
        return Some(scoped);
    };
    if command_segments(&without_heredocs(&run.command))
        .iter()
        .any(|seg| seg.program == "cd")
    {
        return Some(scoped);
    }
    Some(format!("cd {} && {scoped}", shell_quote(cwd)))
}

fn format_failed_test_rows(tests: &[FailedTest]) -> String {
    tests
        .iter()
        .map(|t| {
            let mut parts: Vec<&str> = Vec::new();
            if !t.where_.is_empty() {
                parts.push(t.where_.as_str());
            }
            if !t.title.is_empty() {
                parts.push(t.title.as_str());
            }
            let suffix = t.seconds.map(|s| format!(" ({s}s)")).unwrap_or_default();
            format!("  ✘ {}{suffix}", parts.join(" › "))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Formats the mid-run diagnostic note for a repeating failure or universal-cause stop.
pub fn repeating_failure_note(found: &RepeatingFailure, o: &RepeatingFailureNoteOptions) -> String {
    let listed = &found.tests[..found.tests.len().min(REPEATING_FAILURE_LISTED)];
    let rows = format_failed_test_rows(listed);
    let more = if found.count > listed.len() {
        format!("\n  … and {} more", found.count - listed.len())
    } else {
        String::new()
    };
    let is_cause = found.message.is_some();
    let signature = match &found.message {
        Some(m) => format!("every one with `{m}`"),
        None => format!(
            "each after ~{}s — the same duration to within half a second",
            found.seconds.unwrap_or(0.0)
        ),
    };
    let first_at = found.tests.first().map(|t| t.where_.as_str()).unwrap_or("");
    let rerun = if !first_at.is_empty() {
        o.run
            .as_ref()
            .and_then(|r| rerun_of_running_suite(r, &[first_at.to_string()], &[]))
    } else {
        None
    };
    let a_run_is_in_the_way = match &o.run {
        Some(r) => {
            let measured = suite_command_target(&r.command);
            let cand_target = rerun
                .as_deref()
                .map(suite_command_target)
                .unwrap_or_else(|| measured.clone());
            suite_run_in_the_way(
                &cand_target,
                &[SuiteRunInFlight {
                    runs_suite: true,
                    target: measured,
                    stopped_by_command: false,
                }],
            )
            .is_some()
        }
        None => true,
    };
    let reproduce = if !first_at.is_empty() {
        format!(
            " Read `{first_at}` and the code it drives now, and fix it: nothing may run against this app while the run walks — a second run against the same app and database is refused — so run it alone once the run has ended."
        )
    } else {
        String::new()
    };
    let then_run = match rerun {
        Some(r) if a_run_is_in_the_way => format!("\nSend this once the run ends:\n  {r}"),
        _ => String::new(),
    };
    let where_str = format!("task {}, log {}", o.task_id, o.log);

    if let Some(stop) = early_return_cause(Some(found), o.universal.as_ref()) {
        let short_files: Vec<String> = stop.files.iter().map(|f| short_spec_file(f)).collect();
        let shown = short_files[..short_files.len().min(4)].join(", ");
        let more_files = if short_files.len() > 4 {
            format!(", … and {} more", short_files.len() - 4)
        } else {
            String::new()
        };
        let span = if !short_files.is_empty() {
            let plural = if short_files.len() == 1 { "" } else { "s" };
            format!(
                " — across {} file{plural} ({shown}{more_files})",
                short_files.len()
            )
        } else {
            String::new()
        };
        if stop.page_renders_nothing {
            let src_tests = if stop.tests.is_empty() {
                &found.tests
            } else {
                &stop.tests
            };
            let page_tests = &src_tests[..src_tests.len().min(REPEATING_FAILURE_LISTED)];
            let page_rows = format_failed_test_rows(page_tests);
            let more_failures = if stop.count > page_tests.len() {
                format!("\n  … and {} more", stop.count - page_tests.len())
            } else {
                String::new()
            };
            let page_err = stop
                .page_error
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|e| format!(" The page itself threw: `{e}`."))
                .unwrap_or_default();
            return format!(
                "Every test this run has walked so far has failed at its first locator — all {} of them{span}, with nothing passing since the first:\n{page_rows}{more_failures}\nEach is waiting for an element the page never painted, so one cause explains all of them: the app is rendering NOTHING — its bundle throws while it loads, or it never mounts.{page_err} Every remaining test will fail the same way too, so walking the rest of this run only repeats this one cause. Stop it and fix that cause first: `exec_command: {}`, then run the whole suite again. It is still going ({where_str}).{reproduce}",
                stop.count, o.stop
            );
        }
        return format!(
            "Every test this run has walked so far has failed the same way — all {} of them, {signature}{span}, with nothing passing since the first:\n{rows}{more}\nEvery remaining test will fail the same way too, so walking the rest of this run only repeats this one cause. Stop it and fix that cause first: `exec_command: {}`, then run the whole suite again. It is still going ({where_str}).{reproduce}",
            found.count, o.stop
        );
    }

    let keep_going = format!(
        "Let the rest of the run finish — it is the only thing that will name the causes that are NOT this one, and a run stopped at its first repeating cause costs a second whole run to find them. It is still going ({where_str})."
    );
    if is_cause {
        let action = if o.edits_invalidate_run {
            "Work out the fix now: apply it when the run ends, not while it walks."
        } else {
            "Start fixing it now, while the run keeps walking."
        };
        format!(
            "{} different tests in this run have already failed the same way — {signature} — so one cause is repeating:\n{rows}{more}\n{action}{reproduce} {keep_going}{then_run}",
            found.count
        )
    } else {
        let action = if o.edits_invalidate_run {
            "Work out the fixes now: apply them when the run ends, not while it walks."
        } else {
            "Start on them now, while the run keeps walking."
        };
        format!(
            "{} different tests in this run each failed after ~{}s — the same duration to within half a second. A shared duration is a lead, not a cause: a suite whose config sets a timeout spends that timeout on every failure that waits for anything, so different missing elements land on the same number. Read these failures before fixing one of them:\n{rows}{more}\n{action}{reproduce} {keep_going}{then_run}",
            found.count,
            found.seconds.unwrap_or(0.0)
        )
    }
}
