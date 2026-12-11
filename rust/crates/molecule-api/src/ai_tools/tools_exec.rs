//! `exec_command` and `wait_for_task` implementations and background-task registry helpers.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use regex_lite::Regex;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

use super::{
    browser_probe::{browser_probe_over_budget_advice, browser_probe_refusal},
    command_plan::{command_plan, command_step_view, logical_command_text},
    command_position::{command_timeout_seconds, ends_in_background},
    cut_run::{
        CUT_AT_BUDGET, CutBy, command_cut_run, cut_run_sentence, suite_run_exit_code, suite_summary,
    },
    inline_script::{
        INLINE_SCRIPT_BUDGET_MS, inline_local_script_command, inline_script_runaway_sentence,
    },
    input_normalizer::{NormalizableSchema, ToolHandlerError, missing_param_error},
    pipeline_exit_note::pipeline_exit_code_note,
    playwright_report::{
        PLAYWRIGHT_REPORT_SUFFIX, PlaywrightRunReport, command_writes_report_to,
        playwright_report_path_for, read_playwright_run_report,
    },
    request_test_exclusions::request_scoped_command,
    schemas::tool_schemas,
    server_command::{
        SERVER_OVER_BUDGET_ADVICE, foreground_browser_probe, foreground_server_command,
        server_command_refusal, starts_server_program,
    },
    shell_quote,
    sleep_peek::leading_sleep_peek,
    suite_overlap::{DiagnosisRunContext, is_platform_proof_launch, suite_command_target},
    tools::{
        BG_TASKS, BgTaskRunRecord, CEILING_FITTED_SLACK_SECONDS, CEILING_NOTE_MIN_USED,
        FILTERED_EXIT_NOTE, RE_ALL_DIGITS, RE_PIPE_TAIL_HEAD, RE_TASK_ID, RE_WHITESPACE_COLLAPSE,
        SPLIT_WORK_ADVICE, SUITE_OVER_BUDGET_ADVICE, TASK_END_LOOK_MS, TASK_OUTPUT_END_BYTES,
        TASK_POLL_MS, ToolBuilder, UNPLACED_KEPT_NOTE, UNPLACED_PIPED_NOTE, backend_key,
        input_bool, input_f64, input_str, sleep_with_cancel, task_stop_command, task_stop_file,
        task_stop_script,
    },
    trace_artifacts::{DiagnosisTraceArgs, diagnosis_trace_command, names_no_retries},
    types::{BACKGROUND_SCRIPT_SHELL, ExecOptions, ExecutionBackend, SuiteBudgetDrift},
    utilities::{
        MAX_OUTPUT_SIZE, SuiteRunPipelinePlacement, check_blocked_command, declared_budget_seconds,
        is_playwright_run_command, is_read_only_inspection, is_suite_run_command,
        output_is_withheld_until_exit, output_redirect_target, posix_normalize,
        streaming_background_command, suite_run_budget_command, suite_run_config_command,
        suite_run_pipeline_placement_of, suite_run_priority_launch, truncate_middle,
        with_playwright_run_report, without_suite_timeout,
    },
    utilities_failures::{
        FailureRunContext, InlineFailureBodyOptions, RUNNING_FAILURE_LINES, RepeatingFailure,
        RepeatingFailureNoteOptions, TOOL_RESULT_CHARS, detect_universal_cause, early_return_cause,
        failure_causes_note, find_repeating_failure, log_shows_inline_failure_bodies,
        repeating_failure_note, running_cause_command, running_output_slice_command,
    },
};

static RE_OWN_TASK_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^MOL_OWN_TASK (\S+)$").expect("valid regex"));
static RE_TASK_STATE_HDR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^MOL_TASK_STATE (alive|gone|unknown)$").expect("valid regex"));
static RE_TASK_EXIT_HDR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^MOL_TASK_EXIT (\d+)$").expect("valid regex"));
static RE_OUTPUT_EXIT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|\n)EXIT=(\d+)\s*$").expect("valid regex"));
static RE_TALLY_LINE_PW: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\d+\s+(?:passed|failed|flaky|skipped|interrupted|timed out|did not run)\b")
        .expect("valid regex")
});
static RE_TALLY_LINE_VT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^Tests\s+.+\(\d+\)$").expect("valid regex"));
static RE_TALLY_LINE_HURL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bExecuted files:\s*\d+").expect("valid regex"));
static RE_LOG_PROGRESS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[(\d+)/(\d+)\]").expect("valid regex"));
static RE_WALK_START: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^[ \t]*Running \d+ tests?\b").expect("valid regex"));
static RE_TALLY_STATUS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)^[ \t]*(\d+)[ \t]+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b[^\n]*",
    )
    .expect("valid regex")
});
static RE_FINISHED_TALLY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)\b\d+[ \t]+(?:passed|failed)[ \t]+\(\d+(?:\.\d+)?(?:ms|s|m|h)\)|^[ \t]*\d+[ \t]+flaky\b|^[ \t]*Executed files:",
    )
    .expect("valid regex")
});

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn to_base36(mut n: u128) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".to_string();
    }
    let mut buf = Vec::new();
    while n > 0 {
        buf.push(DIGITS[(n % 36) as usize] as char);
        n /= 36;
    }
    buf.into_iter().rev().collect()
}

fn stuck_after_ms() -> i64 {
    env::var("MOL_AI_BG_STUCK_AFTER_MS")
        .ok()
        .and_then(|raw| raw.parse::<i64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(5 * 60 * 1000)
}

fn repeating_cause_look_ms() -> u64 {
    env::var("MOL_AI_BG_CAUSE_LOOK_MS")
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(10_000)
}

fn new_bg_task_id() -> String {
    let ts = to_base36(now_epoch_ms().max(0) as u128);
    let hex = Uuid::new_v4().simple().to_string();
    format!("mol-bg-{ts}-{}", &hex[..6])
}

fn new_pw_report_id() -> String {
    let ts = to_base36(now_epoch_ms().max(0) as u128);
    let hex = Uuid::new_v4().simple().to_string();
    format!("/tmp/mol-pw-{ts}-{}{PLAYWRIGHT_REPORT_SUFFIX}", &hex[..6])
}

fn exit_code_in(raw: &str) -> Option<i32> {
    let trimmed = raw.trim();
    if !RE_ALL_DIGITS.is_match(trimmed) {
        return None;
    }
    trimmed.parse::<i32>().ok()
}

async fn owned_task_ids(
    backend: &Arc<dyn ExecutionBackend>,
    ids: &[String],
) -> Option<HashSet<String>> {
    let mut owned = HashSet::new();
    let mut rest = Vec::new();
    let mut seen_rest = HashSet::new();
    {
        let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
        let key = backend_key(backend);
        let launched = reg.launched_by_backend.get(&key);
        for id in ids {
            if launched.is_some_and(|set| set.contains(id)) {
                owned.insert(id.clone());
                continue;
            }
            if RE_TASK_ID.is_match(id) && seen_rest.insert(id.clone()) {
                rest.push(id.clone());
            }
        }
    }
    if rest.is_empty() {
        return Some(owned);
    }
    let cmd = format!(
        r#"for i in {}; do {{ [ -e /tmp/$i.sh ] || [ -e /tmp/$i.log ] || [ -e /tmp/$i.pid ]; }} && echo "MOL_OWN_TASK $i"; done; echo MOL_OWN_TASKS_END"#,
        rest.join(" ")
    );
    let r = match backend
        .run(
            &cmd,
            Some(ExecOptions {
                cwd: None,
                timeout: Some(5_000),
                budget_ms: None,
            }),
        )
        .await
    {
        Ok(res) if res.stdout.contains("MOL_OWN_TASKS_END") => res,
        _ => {
            if !owned.is_empty() {
                return Some(owned);
            }
            return None;
        }
    };
    for caps in RE_OWN_TASK_LINE.captures_iter(&r.stdout) {
        if let Some(m) = caps.get(1)
            && seen_rest.contains(m.as_str())
        {
            owned.insert(m.as_str().to_string());
        }
    }
    Some(owned)
}

fn suite_exit_code_note(
    placement: SuiteRunPipelinePlacement,
    reported: Option<i32>,
) -> Option<&'static str> {
    if placement.unplaced {
        if reported.is_none() {
            Some(UNPLACED_PIPED_NOTE)
        } else {
            Some(UNPLACED_KEPT_NOTE)
        }
    } else if reported.is_none() {
        Some(FILTERED_EXIT_NOTE)
    } else {
        None
    }
}

#[derive(Default)]
struct TaskEndStateResult {
    ended: bool,
    exit_code: Option<i32>,
}

fn task_state_command(task_id: &str, own: Option<&str>) -> String {
    let tail = match own.filter(|s| !s.is_empty()) {
        Some(path) => format!(
            "tail -c {TASK_OUTPUT_END_BYTES} {} 2>/dev/null",
            shell_quote(path)
        ),
        None => "true".to_string(),
    };
    format!(
        r#"P=$(cat /tmp/{task_id}.pid 2>/dev/null); if [ -z "$P" ] || [ ! -f /tmp/{task_id}.sh ]; then S=unknown; elif kill -0 "$P" 2>/dev/null; then S=alive; else S=gone; fi; c=$(cat /tmp/{task_id}.exit 2>/dev/null); case "$c" in ''|*[!0-9]*) X=unknown;; *) X=$c;; esac; echo MOL_TASK_STATE "$S"; echo MOL_TASK_EXIT "$X"; {tail}"#
    )
}

fn output_ending(text: &str) -> TaskEndStateResult {
    let trimmed = text.trim_end_matches([' ', '\t', '\r', '\n']);
    if trimmed.is_empty() {
        return TaskEndStateResult::default();
    }
    if let Some(caps) = RE_OUTPUT_EXIT.captures(trimmed)
        && let Ok(n) = caps[1].parse::<i32>()
    {
        return TaskEndStateResult {
            ended: true,
            exit_code: Some(n),
        };
    }
    let last_line = trimmed
        .rfind('\n')
        .map_or(trimmed, |idx| &trimmed[idx + 1..])
        .trim();
    if !RE_TALLY_LINE_PW.is_match(last_line)
        && !RE_TALLY_LINE_VT.is_match(last_line)
        && !RE_TALLY_LINE_HURL.is_match(last_line)
    {
        return TaskEndStateResult::default();
    }
    let sum = suite_summary(trimmed);
    TaskEndStateResult {
        ended: sum.is_some_and(|s| s.finished),
        exit_code: None,
    }
}

async fn task_end_state(backend: &dyn ExecutionBackend, task_id: &str) -> TaskEndStateResult {
    let (own, detached) = {
        let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
        (
            reg.output_file_by_task.get(task_id).cloned(),
            reg.detached_by_task.contains(task_id),
        )
    };
    let Ok(r) = backend
        .run(
            &task_state_command(task_id, own.as_deref()),
            Some(ExecOptions {
                cwd: None,
                timeout: Some(5_000),
                budget_ms: None,
            }),
        )
        .await
    else {
        return TaskEndStateResult::default();
    };
    let raw_lines: Vec<&str> = r
        .stdout
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let state = raw_lines
        .first()
        .and_then(|l| RE_TASK_STATE_HDR.captures(l))
        .and_then(|c| c.get(1))
        .map_or("unknown", |m| m.as_str());
    let reported = raw_lines
        .get(1)
        .and_then(|l| RE_TASK_EXIT_HDR.captures(l))
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<i32>().ok());
    let tail = if raw_lines.len() > 2 {
        raw_lines[2..].join("\n")
    } else {
        String::new()
    };
    let own_ending = output_ending(&tail);
    if own_ending.ended && (own_ending.exit_code.is_some() || state == "gone") {
        return own_ending;
    }
    if !detached && reported.is_some() && state == "gone" {
        return TaskEndStateResult {
            ended: true,
            exit_code: reported,
        };
    }
    if !detached && state == "gone" {
        return TaskEndStateResult {
            ended: true,
            exit_code: None,
        };
    }
    TaskEndStateResult::default()
}

fn duration_text(ms: i64) -> String {
    let s = ((ms as f64 / 1000.0).round() as i64).max(0);
    let mins = s / 60;
    if s < 90 {
        format!("{s} s")
    } else if s % 60 != 0 {
        format!("{mins} min {} s", s % 60)
    } else {
        format!("{mins} min")
    }
}

fn task_started_at(task_id: &str) -> Option<i64> {
    let parts: Vec<&str> = task_id.split('-').collect();
    if parts.len() < 3 {
        return None;
    }
    let stamp = i64::from_str_radix(parts[2], 36).ok()?;
    let now = now_epoch_ms();
    if stamp > now - 24 * 3_600_000 && stamp < now + 60_000 {
        Some(stamp)
    } else {
        None
    }
}

fn log_progress(log_text: &str) -> Option<(usize, usize)> {
    let last = RE_LOG_PROGRESS.captures_iter(log_text).last()?;
    let d: usize = last.get(1)?.as_str().parse().ok()?;
    let t: usize = last.get(2)?.as_str().parse().ok()?;
    if t == 0 || d > t {
        return None;
    }
    Some((d, t))
}

fn second_suite_walk(slice: &str) -> Option<String> {
    let header_idx = RE_WALK_START.find_iter(slice).last()?.start();
    let fin = RE_FINISHED_TALLY.find(slice)?;
    if fin.start() > header_idx {
        return None;
    }
    let mut seen: HashMap<String, (usize, String)> = HashMap::new();
    for caps in RE_TALLY_STATUS.captures_iter(slice) {
        let Some(full) = caps.get(0) else { continue };
        if full.start() >= header_idx {
            continue;
        }
        let Some(status_m) = caps.get(2) else {
            continue;
        };
        let txt = RE_WHITESPACE_COLLAPSE
            .replace_all(full.as_str(), " ")
            .trim()
            .to_string();
        seen.insert(status_m.as_str().to_string(), (full.start(), txt));
    }
    let mut entries: Vec<(usize, String)> = seen.into_values().collect();
    entries.sort_by_key(|(at, _)| *at);
    if entries.is_empty() {
        Some("its closing tally".to_string())
    } else {
        Some(
            entries
                .into_iter()
                .map(|(_, t)| t)
                .collect::<Vec<_>>()
                .join(" / "),
        )
    }
}

struct WaitProgressInput<'a> {
    task_id: &'a str,
    slice: &'a str,
    still_writing: bool,
    bytes: Option<usize>,
    ceiling_ms: i64,
    waited_ms: i64,
    observation_ms: i64,
}

fn wait_progress_clauses(o: WaitProgressInput<'_>) -> Vec<String> {
    let started_at = task_started_at(o.task_id);
    let mut since_start = 0i64;
    let mut clauses = Vec::new();
    match started_at {
        None => clauses.push(format!(
            "it has been running at least {}",
            duration_text(o.waited_ms)
        )),
        Some(stamp) => {
            since_start = (now_epoch_ms() - stamp).max(0);
            clauses.push(format!(
                "it has been running {}",
                duration_text(since_start)
            ));
        }
    }
    let second_walk = second_suite_walk(o.slice);
    if o.observation_ms >= TASK_POLL_MS as i64
        && second_walk.is_none()
        && let Some(bytes) = o.bytes
    {
        if o.still_writing {
            clauses.push(format!(
                "its output is still growing ({bytes} bytes) — slow, not stuck"
            ));
        } else {
            clauses.push(format!(
                "its log has not grown during this wait ({bytes} bytes)"
            ));
        }
    }
    if let Some(ref sw) = second_walk {
        clauses.push(format!(
            "the first walk in this command has finished ({sw}); the command started a second run in this command; collect its result to compare the executions"
        ));
    }
    if second_walk.is_none()
        && let Some((done, total)) = log_progress(o.slice)
    {
        clauses.push(format!("its log is at {done} of {total}"));
        if started_at.is_some() && done > 0 && done < total && o.ceiling_ms > 0 {
            let left_ms =
                ((since_start as f64) * ((total - done) as f64) / (done as f64)).round() as i64;
            if left_ms <= o.ceiling_ms {
                clauses.push(format!(
                    "about {} left at that rate — one more wait covers it",
                    duration_text(left_ms)
                ));
            } else {
                let waits = ((left_ms as f64) / (o.ceiling_ms as f64)).ceil() as i64;
                clauses.push(format!(
                    "about {} left at that rate ({waits} more waits)",
                    duration_text(left_ms)
                ));
            }
        }
    }
    clauses
}

fn running_note(clauses: &[String]) -> String {
    if clauses.is_empty() {
        return String::new();
    }
    let joined = clauses.join("; ");
    let mut chars = joined.chars();
    match chars.next() {
        None => String::new(),
        Some(first) => format!("{}{}.", first.to_uppercase(), chars.as_str()),
    }
}

struct BgTaskStateResult {
    note: String,
    slice: String,
}

fn recent_task_ids(limit: usize) -> Vec<String> {
    let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
    if reg.run_order.len() <= limit {
        reg.run_order.clone()
    } else {
        reg.run_order[reg.run_order.len() - limit..].to_vec()
    }
}

async fn background_task_state(
    backend: &Arc<dyn ExecutionBackend>,
    command: &str,
    seconds: f64,
    ceiling_ms: i64,
) -> Option<BgTaskStateResult> {
    let recent = recent_task_ids(64);
    if recent.is_empty() {
        return None;
    }
    let owned = owned_task_ids(backend, &recent).await?;
    if owned.is_empty() {
        return None;
    }
    let ids: Vec<String> = recent.into_iter().filter(|id| owned.contains(id)).collect();
    if ids.is_empty() {
        return None;
    }

    let names = |id: &str| -> bool {
        if command.contains(&format!("/tmp/{id}.log")) {
            return true;
        }
        let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
        reg.output_file_by_task
            .get(id)
            .is_some_and(|own| !own.is_empty() && command.contains(own.as_str()))
    };

    struct TargetState {
        id: String,
        ended: bool,
        exit_code: Option<i32>,
    }

    async fn state_of(backend: &dyn ExecutionBackend, id: &str) -> TargetState {
        let detached = {
            let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
            reg.detached_by_task.contains(id)
        };
        if !detached
            && let Ok(raw) = backend.read_file(&format!("/tmp/{id}.exit")).await
            && let Some(code) = exit_code_in(&raw)
        {
            return TargetState {
                id: id.to_string(),
                ended: true,
                exit_code: Some(code),
            };
        }
        let st = task_end_state(backend, id).await;
        TargetState {
            id: id.to_string(),
            ended: st.ended,
            exit_code: st.exit_code,
        }
    }

    let newest_first: Vec<&String> = ids.iter().rev().collect();
    let mut target: Option<TargetState> = None;
    for id in &newest_first {
        if names(id) {
            target = Some(state_of(backend.as_ref(), id).await);
            break;
        }
    }
    if target.is_none() {
        for id in newest_first.iter().take(8) {
            let st = state_of(backend.as_ref(), id).await;
            if !st.ended {
                target = Some(st);
                break;
            }
        }
    }
    let target = target?;

    let own = {
        let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
        reg.output_file_by_task.get(&target.id).cloned()
    };
    let slice_cmd =
        running_output_slice_command(&format!("/tmp/{}.log", target.id), own.as_deref());
    let slice = backend
        .run(
            &slice_cmd,
            Some(ExecOptions {
                cwd: None,
                timeout: Some(5_000),
                budget_ms: None,
            }),
        )
        .await
        .map(|r| r.stdout)
        .unwrap_or_default();

    let seconds_text = format!(
        "Did not sleep {} s: background task `{}`",
        seconds.round() as i64,
        target.id
    );
    let failures_clause = if !slice.trim().is_empty() {
        "; the failures already in its log are in outputSoFar"
    } else {
        ""
    };
    if !target.ended {
        let facts = wait_progress_clauses(WaitProgressInput {
            task_id: &target.id,
            slice: &slice,
            still_writing: false,
            bytes: None,
            ceiling_ms,
            waited_ms: 0,
            observation_ms: 0,
        });
        return Some(BgTaskStateResult {
            note: format!(
                "{seconds_text} is live ({}){failures_clause} — `wait_for_task {}` returns its result the moment it ends.",
                facts.join("; "),
                target.id
            ),
            slice,
        });
    }
    let progress = log_progress(&slice)
        .map(|(done, total)| format!(", at {done} of {total} in its log"))
        .unwrap_or_default();
    let ended_failures = if !slice.trim().is_empty() {
        "; the failures in its log are in outputSoFar"
    } else {
        ""
    };
    let verdict = match target.exit_code {
        Some(code) => format!("exit code {code}"),
        None => "no exit code — its process is gone and its output recorded none".to_string(),
    };
    Some(BgTaskStateResult {
        note: format!(
            "{seconds_text} had already ended ({verdict}){progress}{ended_failures} — `wait_for_task {}` returns its result now.",
            target.id
        ),
        slice,
    })
}

#[derive(Default)]
struct SuiteBudgetOutcome {
    pinned: Vec<String>,
    config: Option<String>,
    values: BTreeMap<String, String>,
    drift: BTreeMap<String, SuiteBudgetDrift>,
}

fn suite_budget_field(outcome: &SuiteBudgetOutcome) -> Option<Value> {
    let mut field = Map::new();
    if !outcome.pinned.is_empty() {
        field.insert("pinned".to_string(), json!(outcome.pinned));
    }
    if let Some(ref cfg) = outcome.config
        && !cfg.is_empty()
    {
        field.insert("config".to_string(), Value::String(cfg.clone()));
    }
    let mut values = BTreeMap::new();
    if outcome.config.as_deref().is_some_and(|c| !c.is_empty()) {
        for (k, v) in &outcome.values {
            values.insert(k.clone(), v.clone());
        }
    }
    if !values.is_empty() {
        field.insert("values".to_string(), json!(values));
    }
    let mut carried = HashSet::new();
    for flag in &outcome.pinned {
        let trimmed = flag.strip_prefix("--").unwrap_or(flag);
        let key = trimmed.split('=').next().unwrap_or(trimmed);
        carried.insert(key.to_string());
    }
    for k in values.keys() {
        carried.insert(k.clone());
    }
    let mut drift = BTreeMap::new();
    for (k, v) in &outcome.drift {
        if !carried.contains(k) {
            drift.insert(k.clone(), v.clone());
        }
    }
    if !drift.is_empty() {
        field.insert("drift".to_string(), json!(drift));
    }
    if field.is_empty() {
        None
    } else {
        Some(Value::Object(field))
    }
}

fn apply_finished_notes(
    out: &mut Map<String, Value>,
    notes: &[Option<String>],
    causes: Option<&str>,
) {
    let present: Vec<&str> = notes
        .iter()
        .filter_map(|n| n.as_deref().filter(|s| !s.is_empty()))
        .collect();
    if present.is_empty() {
        return;
    }
    let joined = present.join(" ");
    if let Some(c) = causes.filter(|s| !s.is_empty())
        && joined.len() > TOOL_RESULT_CHARS
    {
        out.insert("note".to_string(), Value::String(c.to_string()));
        let rest: Vec<&str> = present.into_iter().filter(|&n| n != c).collect();
        if !rest.is_empty() {
            out.insert("executionNote".to_string(), Value::String(rest.join(" ")));
        }
        return;
    }
    out.insert("note".to_string(), Value::String(joined));
}

fn format_seconds_float(secs: f64) -> String {
    if secs.fract() == 0.0 {
        format!("{}", secs as i64)
    } else {
        format!("{secs}")
    }
}

impl ToolBuilder {
    async fn read_script_for_cwd(&self, cwd: &str, script: &str) -> Result<String, String> {
        if script.starts_with('/') {
            return self.backend.read_file(script).await;
        }
        let resolved = posix_normalize(&format!("{cwd}/{script}"));
        match self.backend.read_file(&resolved).await {
            Ok(s) => Ok(s),
            Err(_) => self.backend.read_file(script).await,
        }
    }

    async fn finished_failure_causes(
        &self,
        output: &str,
        run: Option<&FailureRunContext>,
    ) -> Option<String> {
        let excluded = self
            .config
            .excluded_test_titles
            .as_ref()
            .map(|f| f())
            .unwrap_or_default();
        let mut note = failure_causes_note(output, &excluded, run, &[], &[], None)?;
        if let Some(r) = run
            && let Some(ref req_env) = self.config.required_suite_env
            && let Some(ref cwd) = r.cwd
            && let Ok(Some(env)) = req_env(r.command.clone(), cwd.clone()).await
            && !env.is_empty()
        {
            let mut with_env = r.clone();
            with_env.env = env;
            if let Some(updated) =
                failure_causes_note(output, &excluded, Some(&with_env), &[], &[], None)
            {
                note = updated;
            }
        }
        Some(self.sanitize_output(&note))
    }

    pub(crate) async fn exec_command(
        self: &Arc<Self>,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        let raw_command = input_str(input, "command");
        let raw_cwd = input_str(input, "cwd");
        let cwd = if raw_cwd.is_empty() {
            self.root.clone()
        } else {
            self.resolve_exec_cwd(raw_cwd, raw_command)?
        };
        if raw_command.trim().is_empty() {
            let schemas = tool_schemas();
            let schema = schemas.get("exec_command").unwrap();
            let norm = NormalizableSchema::from_json(&schema.name, &schema.parameters);
            return Ok(json!({
                "error": missing_param_error(&norm, input, &["command".to_string()])
            }));
        }
        if self.block_dangerous_commands
            && let Some(blocked) = check_blocked_command(raw_command)
        {
            return Ok(json!({ "error": blocked }));
        }
        if let Some(ref block_cmd) = self.config.block_command
            && let Some(blocked) = block_cmd(raw_command, &cwd)
        {
            return Ok(json!({ "error": blocked }));
        }

        let run_in_bg = input_bool(input, "run_in_background");
        let default_budget_ms = if self.command_budget_ms > 0 {
            self.command_budget_ms
        } else {
            290_000
        };
        let default_budget_secs = ((default_budget_ms as f64 / 1000.0).round() as u64).max(1);
        if !run_in_bg {
            let tb_c = Arc::clone(self);
            let cwd_c = cwd.clone();
            if let Some(srv) = foreground_server_command(raw_command, move |script: String| {
                let tb = Arc::clone(&tb_c);
                let cwd = cwd_c.clone();
                async move { tb.read_script_for_cwd(&cwd, &script).await }
            })
            .await
            {
                return Ok(json!({
                    "error": server_command_refusal(&srv, default_budget_secs)
                }));
            }
            let tb_c = Arc::clone(self);
            let cwd_c = cwd.clone();
            if let Some(probe) = foreground_browser_probe(raw_command, move |script: String| {
                let tb = Arc::clone(&tb_c);
                let cwd = cwd_c.clone();
                async move { tb.read_script_for_cwd(&cwd, &script).await }
            })
            .await
            {
                return Ok(json!({
                    "error": browser_probe_refusal(
                        &probe,
                        default_budget_secs,
                        RE_PIPE_TAIL_HEAD.is_match(raw_command)
                    )
                }));
            }
        }

        let excluded = self
            .config
            .excluded_test_titles
            .as_ref()
            .map(|f| f())
            .unwrap_or_default();
        let traced = diagnosis_trace_command(DiagnosisTraceArgs::from_backend(
            raw_command,
            Some(cwd.clone()),
            self.backend.as_ref(),
            excluded.clone(),
        ))
        .await;
        let scoped = request_scoped_command(&traced.command, &excluded, shell_quote);
        let mut command = scoped.command;
        let scoped_note = scoped.note;

        let sleep_peek = leading_sleep_peek(&command);
        let peeked_task = if let Some(ref sp) = sleep_peek {
            background_task_state(
                &self.backend,
                &command,
                sp.seconds,
                self.wait_ceiling_ms as i64,
            )
            .await
        } else {
            None
        };
        let sleep_note = peeked_task.as_ref().map(|pt| pt.note.clone());
        if let (Some(sp), Some(pt)) = (&sleep_peek, &peeked_task) {
            command = sp.rest.clone();
            if command.is_empty() {
                let mut out = Map::new();
                out.insert(
                    "status".to_string(),
                    Value::String("task_state".to_string()),
                );
                out.insert("note".to_string(), Value::String(pt.note.clone()));
                if !pt.slice.trim().is_empty() {
                    out.insert(
                        "outputSoFar".to_string(),
                        Value::String(self.sanitize_output(&pt.slice)),
                    );
                }
                return Ok(Value::Object(out));
            }
        }

        let mut budget_note: Option<String> = None;
        let mut budget = SuiteBudgetOutcome::default();
        if let Some(ref suite_budget_fn) = self.config.suite_budget
            && is_playwright_run_command(&command)
            && let Ok(Some(pin)) = suite_budget_fn(command.clone(), cwd.clone()).await
        {
            if !pin.note.is_empty() {
                budget_note = Some(pin.note.clone());
            }
            if !pin.flags.is_empty() {
                let (rewritten, placed, _) = suite_run_budget_command(&command, &pin.flags);
                command = rewritten;
                budget.pinned = placed;
            }
            if let Some(ref cfg) = pin.config
                && !cfg.is_empty()
            {
                let (rewritten, placed) = suite_run_config_command(&command, cfg);
                if placed {
                    command = rewritten;
                    budget.config = Some(cfg.clone());
                }
            }
            if let Some(vals) = pin.values {
                budget.values = vals;
            }
            if let Some(drift) = pin.drift {
                budget.drift = drift;
            }
        }

        let mut ceiling_seconds = 0u64;
        let mut declared_seconds = 0u64;
        if self.command_budget_ms > 0 {
            ceiling_seconds = ((self.command_budget_ms as f64 / 1000.0).round() as u64).max(1);
            declared_seconds = declared_budget_seconds(&command, input_f64(input, "timeout"));
        }
        let over_ceiling = self.command_budget_ms > 0
            && ((output_is_withheld_until_exit(&command)
                && (declared_seconds > ceiling_seconds || is_playwright_run_command(&command)))
                || (is_playwright_run_command(&command)
                    && output_redirect_target(&command).is_some()));

        if run_in_bg || over_ceiling {
            let id = new_bg_task_id();
            let log_path = format!("/tmp/{id}.log");
            let exit_file = format!("/tmp/{id}.exit");
            let script_path = format!("/tmp/{id}.sh");

            let mut whole_run_ms: Option<u64> = None;
            let mut lifted_seconds: Option<f64> = None;
            if over_ceiling && !run_in_bg {
                let (rewritten, secs) = without_suite_timeout(&command);
                if let Some(s) = secs {
                    command = rewritten;
                    lifted_seconds = Some(s);
                }
            } else if run_in_bg && is_suite_run_command(&command) {
                let (rewritten, secs) = without_suite_timeout(&command);
                if let Some(s) = secs
                    && s > 0.0
                {
                    let measured = if let Some(ref suite_run_fn) = self.config.suite_run_ms {
                        suite_run_fn(command.clone(), cwd.clone())
                            .await
                            .ok()
                            .flatten()
                    } else {
                        None
                    };
                    let fits_ceiling = ceiling_seconds > 0
                        && s <= ceiling_seconds as f64 + CEILING_FITTED_SLACK_SECONDS;
                    let shorter_than_walk =
                        measured.is_some_and(|m| m > 0 && s * 1000.0 < m as f64);
                    if fits_ceiling || shorter_than_walk {
                        command = rewritten;
                        lifted_seconds = Some(s);
                        if shorter_than_walk {
                            whole_run_ms = measured;
                        }
                    }
                }
            }

            let diag_ctx = DiagnosisRunContext {
                approved_exclusions: excluded.clone(),
                platform_proof: is_platform_proof_launch(&Value::Object(input.clone())),
            };
            let report_target = playwright_report_path_for(&id);
            let mut streaming =
                streaming_background_command(&command, Some(&diag_ctx), Some(&report_target));
            if let Some(err) = streaming.error {
                return Ok(json!({ "error": err }));
            }
            if ends_in_background(&streaming.command) {
                streaming.command.push_str("\nwait \"$!\"");
            }

            let mut changes: Vec<String> = Vec::new();
            if let Some(secs) = lifted_seconds {
                let secs_str = format_seconds_float(secs);
                if let Some(w_ms) = whole_run_ms {
                    changes.push(format!(
                        "Dropped your `timeout {secs_str}` from the suite run: a whole walk takes ~{} and runs in the background, where it is bounded by `wait_for_task` and the turn’s deadline — the bound would only have killed the walk.",
                        duration_text(w_ms as i64)
                    ));
                } else {
                    changes.push(format!(
                        "Dropped your `timeout {secs_str}` from the suite run: in the background it is bounded by `wait_for_task` and the turn’s deadline, not by this tool’s ceiling, so the bound you wrote would only have killed the walk."
                    ));
                }
            }
            if let Some(ref sn) = scoped_note {
                changes.push(sn.clone());
            }
            if let Some(ref tc) = traced.change {
                changes.push(tc.clone());
            }
            changes.extend(streaming.changes.iter().cloned());

            let (prioritized_launch, prioritized_note) = suite_run_priority_launch(
                &streaming.command,
                &format!(
                    "{BACKGROUND_SCRIPT_SHELL} {script_path} > {log_path} 2>&1; echo $? > {exit_file}"
                ),
            );
            let own_file = output_redirect_target(&streaming.command).map(|own_target| {
                if own_target.starts_with('/') {
                    posix_normalize(&own_target)
                } else {
                    posix_normalize(&format!("{cwd}/{own_target}"))
                }
            });

            {
                let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(ref rp) = streaming.report_path {
                    reg.report_by_task.insert(id.clone(), rp.clone());
                }
                if let Some(ref of) = own_file {
                    reg.output_file_by_task.insert(id.clone(), of.clone());
                }
                reg.run_by_task.insert(
                    id.clone(),
                    BgTaskRunRecord {
                        command: streaming.command.clone(),
                        cwd: Some(cwd.clone()),
                        diagnostic_causes: HashSet::new(),
                    },
                );
                reg.run_order.push(id.clone());
                let bkey = backend_key(&self.backend);
                reg.launched_by_backend
                    .entry(bkey)
                    .or_default()
                    .insert(id.clone());
            }

            let script_body = format!("{}\n", streaming.command);
            if let Err(err) = self.backend.write_file(&script_path, &script_body).await {
                return Ok(json!({
                    "error": format!("Could not start the background command: {err}")
                }));
            }
            if let Err(err) = self
                .backend
                .write_file(&task_stop_file(&id), &task_stop_script(&id))
                .await
            {
                return Ok(json!({
                    "error": format!("Could not start the background command: {err}")
                }));
            }
            if let Some(ref prep) = self.config.prepare_background_script
                && let Err(err) = prep(script_path.clone(), script_body.clone()).await
            {
                return Ok(json!({
                    "error": format!("Could not start the background command: {err}")
                }));
            }

            let launched_at = Instant::now();
            let launch_cmd = format!(
                "nohup sh -c {} > /dev/null 2>&1 & echo $! > /tmp/{id}.pid",
                shell_quote(&prioritized_launch)
            );
            if let Err(err) = self
                .backend
                .run(
                    &launch_cmd,
                    Some(ExecOptions {
                        cwd: Some(cwd.clone()),
                        timeout: Some(15_000),
                        budget_ms: None,
                    }),
                )
                .await
            {
                return Ok(json!({
                    "error": format!("Could not start the background command: {err}")
                }));
            }

            if over_ceiling && !run_in_bg {
                let grace_until =
                    Instant::now() + Duration::from_millis(self.over_ceiling_grace_ms);
                while Instant::now() < grace_until {
                    let code = self
                        .backend
                        .read_file(&exit_file)
                        .await
                        .ok()
                        .and_then(|raw| exit_code_in(&raw));
                    if let Some(exit_code) = code {
                        let output = self.backend.read_file(&log_path).await.unwrap_or_default();
                        let stdout =
                            self.sanitize_output(&truncate_middle(&output, MAX_OUTPUT_SIZE));
                        let placement = suite_run_pipeline_placement_of(&streaming.command);
                        let res_val = json!({
                            "stdout": stdout,
                            "stderr": "",
                            "exitCode": exit_code,
                        });
                        let cut = command_cut_run(
                            &command,
                            &res_val,
                            launched_at.elapsed().as_secs_f64() * 1000.0,
                            0.0,
                            Some(&output),
                        );
                        let grace_report = match streaming.report_path.as_deref() {
                            Some(rp) => {
                                let san = |s: &str| self.sanitize_output(s);
                                Some(
                                    read_playwright_run_report(
                                        self.backend.as_ref(),
                                        rp,
                                        Some(&san),
                                    )
                                    .await,
                                )
                            }
                            None => None,
                        };
                        let cause_log = own_file.as_deref().unwrap_or(&log_path).to_string();
                        let run_ctx = FailureRunContext {
                            command: streaming.command.clone(),
                            cwd: Some(cwd.clone()),
                            log: Some(cause_log),
                            config: None,
                            env: Vec::new(),
                        };
                        let causes = self.finished_failure_causes(&output, Some(&run_ctx)).await;
                        if let Some(cut) = cut {
                            let advice = if !cut.background {
                                if is_suite_run_command(&command) {
                                    format!(" {SUITE_OVER_BUDGET_ADVICE}")
                                } else {
                                    format!(" {SPLIT_WORK_ADVICE}")
                                }
                            } else {
                                String::new()
                            };
                            let mut err_text = String::new();
                            if let Some(ref sn) = sleep_note {
                                err_text.push_str(sn);
                                err_text.push(' ');
                            }
                            if let Some(ref bn) = budget_note {
                                err_text.push_str(bn);
                                err_text.push(' ');
                            }
                            err_text.push_str(&cut_run_sentence(&cut));
                            err_text.push_str(&advice);
                            let mut res = Map::new();
                            res.insert("stdout".to_string(), Value::String(stdout));
                            res.insert("stderr".to_string(), Value::String(String::new()));
                            res.insert(
                                "status".to_string(),
                                Value::String(CUT_AT_BUDGET.to_string()),
                            );
                            res.insert("exitCode".to_string(), json!(cut.exit_code));
                            res.insert("cutRun".to_string(), json!(cut));
                            res.insert("error".to_string(), Value::String(err_text));
                            if output.len() > MAX_OUTPUT_SIZE {
                                res.insert("truncated".to_string(), Value::Bool(true));
                                res.insert("fullOutput".to_string(), Value::String(log_path));
                            }
                            if let Some(gr) = grace_report {
                                res.insert("runReport".to_string(), json!(gr));
                            }
                            if let Some(c) = causes {
                                res.insert("note".to_string(), Value::String(c));
                            }
                            return Ok(Value::Object(res));
                        }
                        let reported =
                            suite_run_exit_code(Some(exit_code), &output, placement.piped);
                        let exit_note = suite_exit_code_note(placement, reported);
                        let pipe_note = reported.and_then(|rc| {
                            pipeline_exit_code_note(&streaming.command, rc, &output)
                        });
                        let mut notes: Vec<Option<String>> = Vec::new();
                        notes.push(sleep_note.clone());
                        notes.push(budget_note.clone());
                        for ch in &changes {
                            notes.push(Some(ch.clone()));
                        }
                        notes.push(exit_note.map(ToString::to_string));
                        notes.push(causes.clone());
                        let mut res = Map::new();
                        res.insert("stdout".to_string(), Value::String(stdout));
                        res.insert("stderr".to_string(), Value::String(String::new()));
                        res.insert("exitCode".to_string(), json!(reported));
                        if let Some(pn) = pipe_note {
                            res.insert("exitCodeNote".to_string(), Value::String(pn));
                        }
                        if output.len() > MAX_OUTPUT_SIZE {
                            res.insert("truncated".to_string(), Value::Bool(true));
                            res.insert("fullOutput".to_string(), Value::String(log_path));
                        }
                        apply_finished_notes(&mut res, &notes, causes.as_deref());
                        if let Some(bf) = suite_budget_field(&budget) {
                            res.insert("suiteBudget".to_string(), bf);
                        }
                        if let Some(gr) = grace_report {
                            res.insert("runReport".to_string(), json!(gr));
                        }
                        return Ok(Value::Object(res));
                    }
                    if !sleep_with_cancel(cancel, Duration::from_millis(1_500)).await {
                        break;
                    }
                }
            }

            let mut note = String::new();
            if let Some(ref sn) = sleep_note {
                note.push_str(sn);
                note.push(' ');
            }
            if let Some(ref bn) = budget_note {
                note.push_str(bn);
                note.push(' ');
            }
            if over_ceiling {
                if declared_seconds > ceiling_seconds {
                    note.push_str(&format!(
                        "This command asks for {declared_seconds}s, more than this tool's {ceiling_seconds}s, and its output only appears when it ends — so it was started in the background instead. "
                    ));
                } else {
                    note.push_str(&format!(
                        "A Playwright run can take longer than this tool's {ceiling_seconds}s, and behind a pipe its output only appears when it ends — so it was started in the background instead. "
                    ));
                }
            }
            note.push_str(&format!(
                "Started in the background. Its output is written to {log_path} and comes back as the stdout of wait_for_task when the command finishes (read_file cannot reach /tmp). If you have other work, do it and check back. If you need this result before you can continue, call wait_for_task with this taskId: it returns the moment the command ends, returns early when a failure cause repeats, and reports progress and the failures so far — never sleep and read the log by hand."
            ));
            if !changes.is_empty() {
                note.push(' ');
                note.push_str(&changes.join(" "));
            }
            if let Some(ref pn) = prioritized_note {
                note.push(' ');
                note.push_str(pn);
            }
            if let Some(ref of) = own_file {
                note.push_str(&format!(
                    " This command writes its own output to {of}, so the task log stays empty: wait_for_task reads that file when the command ends and reports its progress while it runs — never sleep and tail it by hand."
                ));
            }
            let mut res = Map::new();
            res.insert("taskId".to_string(), Value::String(id));
            res.insert("log".to_string(), Value::String(log_path));
            res.insert("exitFile".to_string(), Value::String(exit_file));
            res.insert("note".to_string(), Value::String(note));
            if let Some(ref pt) = peeked_task
                && !pt.slice.trim().is_empty()
            {
                res.insert(
                    "outputSoFar".to_string(),
                    Value::String(self.sanitize_output(&pt.slice)),
                );
            }
            if let Some(bf) = suite_budget_field(&budget) {
                res.insert("suiteBudget".to_string(), bf);
            }
            return Ok(Value::Object(res));
        }

        // Foreground execution
        let inline_script = inline_local_script_command(&command);
        let mut tool_ceiling_ms = self.command_budget_ms;
        if inline_script.is_some()
            && (tool_ceiling_ms == 0 || INLINE_SCRIPT_BUDGET_MS < tool_ceiling_ms)
        {
            tool_ceiling_ms = INLINE_SCRIPT_BUDGET_MS;
        }
        let budget_seconds = if tool_ceiling_ms > 0 {
            ((tool_ceiling_ms as f64 / 1000.0).round() as u64).max(1)
        } else {
            0
        };
        let requested_ms = input_f64(input, "timeout").filter(|&t| t > 0.0);
        let wants_more =
            inline_script.is_none() && requested_ms.is_some_and(|r| r > tool_ceiling_ms as f64);
        let mut effective_budget_ms = tool_ceiling_ms;
        if let Some(req) = requested_ms
            && tool_ceiling_ms > 0
            && (req as u64) < tool_ceiling_ms
        {
            effective_budget_ms = req as u64;
        }

        let started_at = Instant::now();
        let (reported_cmd, report_path) = with_playwright_run_report(&command, &new_pw_report_id());
        let opts = ExecOptions {
            cwd: Some(cwd.clone()),
            timeout: Some(self.exec_timeout_ms),
            budget_ms: (effective_budget_ms > 0).then_some(effective_budget_ms),
        };
        let result = match self.backend.run(&reported_cmd, Some(opts)).await {
            Ok(r) => r,
            Err(err) => {
                return Ok(json!({ "error": format!("Command failed: {err}") }));
            }
        };
        let elapsed = started_at.elapsed();

        let run_report: Option<PlaywrightRunReport> = match report_path.as_deref() {
            Some(rp) => {
                let san = |s: &str| self.sanitize_output(s);
                Some(read_playwright_run_report(self.backend.as_ref(), rp, Some(&san)).await)
            }
            None => None,
        };

        let ceiling_note = if wants_more
            && budget_seconds > 0
            && effective_budget_ms > 0
            && (elapsed.as_millis() as f64) >= (effective_budget_ms as f64) * CEILING_NOTE_MIN_USED
        {
            Some(format!(
                "You asked for {}s; this tool's ceiling is {budget_seconds}s. Split the work into smaller commands (one test file, one build step) rather than re-running the same long one.",
                (requested_ms.unwrap_or(0.0) / 1000.0).round() as u64
            ))
        } else {
            None
        };

        let stdout_trunc = truncate_middle(&result.stdout, MAX_OUTPUT_SIZE);
        let stdout = if is_read_only_inspection(&command) {
            self.sanitize_file_content(&stdout_trunc, "printed.ts")
        } else {
            self.sanitize_output(&stdout_trunc)
        };
        let stderr = self.sanitize_output(&truncate_middle(&result.stderr, MAX_OUTPUT_SIZE));
        let raw_combined = format!("{}\n{}", result.stdout, result.stderr);
        let causes = if is_suite_run_command(&command) {
            let run_ctx = FailureRunContext {
                command: command.clone(),
                cwd: Some(cwd.clone()),
                log: None,
                config: None,
                env: Vec::new(),
            };
            self.finished_failure_causes(&raw_combined, Some(&run_ctx))
                .await
        } else {
            None
        };
        let stdout_truncated = result.stdout.len() > MAX_OUTPUT_SIZE;

        let res_val = json!({
            "stdout": stdout,
            "stderr": stderr,
            "exitCode": result.exit_code,
        });
        let cut = command_cut_run(
            &command,
            &res_val,
            elapsed.as_secs_f64() * 1000.0,
            budget_seconds as f64,
            Some(&raw_combined),
        );
        if let Some(mut cut) = cut {
            let cut_browser_probe = if inline_script.is_none()
                && !starts_server_program(&command)
                && !is_suite_run_command(&command)
            {
                let tb_c = Arc::clone(self);
                let cwd_c = cwd.clone();
                foreground_browser_probe(&command, move |script: String| {
                    let tb = Arc::clone(&tb_c);
                    let cwd = cwd_c.clone();
                    async move { tb.read_script_for_cwd(&cwd, &script).await }
                })
                .await
            } else {
                None
            };
            if let Some(ref probe) = cut_browser_probe {
                cut.browser_probe = Some(probe.variable.clone());
            }
            let cut_lead = cut_run_sentence(&cut);
            let mut err_buf = String::new();
            if let Some(ref sn) = sleep_note {
                err_buf.push_str(sn);
                err_buf.push(' ');
            }
            if let Some(ref bn) = budget_note {
                err_buf.push_str(bn);
                err_buf.push(' ');
            }
            err_buf.push_str(&cut_lead);
            err_buf.push(' ');
            if cut.stopped_by == CutBy::ToolBudget {
                err_buf.push_str("The output above is everything it printed until then");
                if RE_PIPE_TAIL_HEAD.is_match(&command) {
                    err_buf.push_str(" — and a pipe through tail/head holds everything back until the command ends, so it printed nothing: run it without the pipe (use a line reporter and let the output stream)");
                }
                err_buf.push_str(". ");
            }
            if let Some(ref interp) = inline_script {
                err_buf.push_str(&inline_script_runaway_sentence(
                    interp,
                    cut.seconds.round() as u64,
                ));
            } else if starts_server_program(&command) {
                err_buf.push_str(SERVER_OVER_BUDGET_ADVICE);
            } else if let Some(ref probe) = cut_browser_probe {
                err_buf.push_str(&browser_probe_over_budget_advice(probe));
            } else if is_suite_run_command(&command) {
                err_buf.push_str(SUITE_OVER_BUDGET_ADVICE);
            } else {
                err_buf.push_str(SPLIT_WORK_ADVICE);
            }
            let mut res = Map::new();
            res.insert("stdout".to_string(), Value::String(stdout));
            res.insert("stderr".to_string(), Value::String(stderr));
            res.insert(
                "status".to_string(),
                Value::String(CUT_AT_BUDGET.to_string()),
            );
            res.insert("exitCode".to_string(), json!(cut.exit_code));
            res.insert("cutRun".to_string(), json!(cut));
            res.insert("error".to_string(), Value::String(err_buf));
            if let Some(rr) = run_report {
                res.insert("runReport".to_string(), json!(rr));
            }
            if stdout_truncated {
                res.insert("stdoutTruncated".to_string(), Value::Bool(true));
            }
            if let Some(c) = causes {
                res.insert("note".to_string(), Value::String(c));
            }
            return Ok(Value::Object(res));
        }

        let exit_code_note = pipeline_exit_code_note(&command, result.exit_code, &raw_combined);
        let mut res = Map::new();
        res.insert("stdout".to_string(), Value::String(stdout));
        res.insert("stderr".to_string(), Value::String(stderr));
        res.insert("exitCode".to_string(), json!(result.exit_code));
        if let Some(ecn) = exit_code_note {
            res.insert("exitCodeNote".to_string(), Value::String(ecn));
        }
        if let Some(ref pt) = peeked_task
            && !pt.slice.trim().is_empty()
        {
            res.insert(
                "outputSoFar".to_string(),
                Value::String(self.sanitize_output(&pt.slice)),
            );
        }
        if let Some(bf) = suite_budget_field(&budget) {
            res.insert("suiteBudget".to_string(), bf);
        }
        apply_finished_notes(
            &mut res,
            &[
                sleep_note,
                ceiling_note,
                traced.change,
                scoped_note,
                budget_note,
                causes.clone(),
            ],
            causes.as_deref(),
        );
        if let Some(rr) = run_report {
            res.insert("runReport".to_string(), json!(rr));
        }
        if stdout_truncated {
            res.insert("stdoutTruncated".to_string(), Value::Bool(true));
        }
        Ok(Value::Object(res))
    }

    pub(crate) async fn wait_for_task(
        self: &Arc<Self>,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        let task_id = input_str(input, "taskId").trim().to_string();
        let mut recovered_command = String::new();

        if RE_TASK_ID.is_match(&task_id) {
            let owned = owned_task_ids(&self.backend, std::slice::from_ref(&task_id)).await;
            if let Some(ref owned_set) = owned
                && !owned_set.contains(&task_id)
            {
                let recent = recent_task_ids(64);
                let mine = owned_task_ids(&self.backend, &recent).await;
                let mut list = Vec::new();
                for id in recent.iter().rev() {
                    if mine.as_ref().is_some_and(|m| m.contains(id)) {
                        list.push(format!("`{id}`"));
                    }
                }
                let tail = if list.is_empty() {
                    "this project has launched no background task.".to_string()
                } else {
                    format!("the ids this project launched are: {}.", list.join(", "))
                };
                return Ok(json!({
                    "taskId": task_id,
                    "status": "unknown",
                    "note": format!("No background task `{task_id}` was started in this project — {tail}"),
                }));
            }
        }

        if RE_TASK_ID.is_match(&task_id) {
            let needs_probe = {
                let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                let needed = !reg.output_file_by_task.contains_key(&task_id)
                    && !reg.output_file_probed.contains(&task_id);
                if needed {
                    reg.output_file_probed.insert(task_id.clone());
                }
                needed
            };
            if needs_probe
                && let Ok(script) = self.backend.read_file(&format!("/tmp/{task_id}.sh")).await
            {
                recovered_command = script.clone();
                let target = output_redirect_target(&script);
                let expected_report = playwright_report_path_for(&task_id);
                let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(t) = target {
                    let resolved = if t.starts_with('/') {
                        posix_normalize(&t)
                    } else {
                        posix_normalize(&format!("{}/{t}", self.root))
                    };
                    reg.output_file_by_task.insert(task_id.clone(), resolved);
                }
                if ends_in_background(&script) {
                    reg.detached_by_task.insert(task_id.clone());
                }
                if !reg.report_by_task.contains_key(&task_id)
                    && command_writes_report_to(&script, &expected_report)
                {
                    reg.report_by_task.insert(task_id.clone(), expected_report);
                }
            }
        }

        if !RE_TASK_ID.is_match(&task_id) {
            return Ok(json!({
                "error": "taskId must be the id a run_in_background command returned (it looks like `mol-bg-…`)."
            }));
        }

        let (waited_before, own_log, detached_run, mut executed_command, mut record_cwd) = {
            let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
            let rec = reg.run_by_task.get(&task_id);
            (
                reg.waited_by_task.get(&task_id).copied().unwrap_or(0),
                reg.output_file_by_task.get(&task_id).cloned(),
                reg.detached_by_task.contains(&task_id),
                rec.map(|r| r.command.clone())
                    .unwrap_or_else(|| recovered_command.clone()),
                rec.and_then(|r| r.cwd.clone()),
            )
        };
        if !recovered_command.is_empty()
            && executed_command == recovered_command
            && record_cwd.is_none()
            && command_plan(&executed_command).is_some()
        {
            let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
            reg.run_by_task
                .entry(task_id.clone())
                .or_insert_with(|| BgTaskRunRecord {
                    command: executed_command.clone(),
                    cwd: None,
                    diagnostic_causes: HashSet::new(),
                });
            if !reg.run_order.contains(&task_id) {
                reg.run_order.push(task_id.clone());
            }
        }
        // Keep executed_command & record_cwd up to date if record already existed
        let mut started: Option<FailureRunContext> =
            record_cwd.as_ref().map(|c| FailureRunContext {
                command: logical_command_text(&executed_command),
                cwd: Some(c.clone()),
                log: None,
                config: None,
                env: Vec::new(),
            });

        let log_path = format!("/tmp/{task_id}.log");
        let read_log = own_log.as_deref().unwrap_or(&log_path).to_string();
        let exit_file = format!("/tmp/{task_id}.exit");
        let ceiling = self.wait_ceiling_ms as i64;
        let mut budget_ms = ceiling;
        if let Some(req) = input_f64(input, "timeout")
            && req > 0.0
            && (req as i64) < budget_ms
        {
            budget_ms = req as i64;
        }
        let started_at = Instant::now();

        let read_exit = || async {
            if detached_run {
                return None;
            }
            self.backend
                .read_file(&exit_file)
                .await
                .ok()
                .and_then(|raw| exit_code_in(&raw))
        };

        let diagnostic_target = self
            .config
            .yield_on_first_failure_for
            .as_ref()
            .and_then(|f| f(&task_id))
            .and_then(|target| Url::parse(&target).ok())
            .filter(|u| matches!(u.scheme(), "http" | "https"))
            .and_then(|u| {
                u.host_str().map(|h| match u.port() {
                    Some(p) => format!("{}:{p}", h.to_ascii_lowercase()),
                    None => h.to_ascii_lowercase(),
                })
            });

        let mut mid_run_note = String::new();
        let cause_interval = Duration::from_millis(repeating_cause_look_ms());
        let end_interval = Duration::from_millis(TASK_END_LOOK_MS);
        let mut last_cause_look: Option<Instant> = None;
        let mut last_end_look: Option<Instant> = None;
        let mut ended_without_code = false;
        let mut exit_code = read_exit().await;

        while exit_code.is_none() && (started_at.elapsed().as_millis() as i64) < budget_ms {
            let remaining = (budget_ms - started_at.elapsed().as_millis() as i64).max(0) as u64;
            let poll = TASK_POLL_MS.min(remaining);
            if !sleep_with_cancel(cancel, Duration::from_millis(poll)).await {
                break;
            }
            exit_code = read_exit().await;
            if exit_code.is_some() {
                break;
            }
            if last_end_look.is_none_or(|t| t.elapsed() >= end_interval) {
                last_end_look = Some(Instant::now());
                let st = task_end_state(self.backend.as_ref(), &task_id).await;
                if st.ended {
                    exit_code = st.exit_code;
                    ended_without_code = st.exit_code.is_none();
                    break;
                }
            }
            if last_cause_look.is_some_and(|t| t.elapsed() < cause_interval) {
                continue;
            }
            last_cause_look = Some(Instant::now());
            let own_now = {
                let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                reg.output_file_by_task.get(&task_id).cloned()
            };
            let cause_cmd = running_cause_command(
                &log_path,
                own_now.as_deref(),
                (!executed_command.is_empty()).then_some(executed_command.as_str()),
            );
            let Ok(r) = self
                .backend
                .run(
                    &cause_cmd,
                    Some(ExecOptions {
                        cwd: None,
                        timeout: Some(10_000),
                        budget_ms: None,
                    }),
                )
                .await
            else {
                continue;
            };
            let step = command_step_view(&executed_command, &r.stdout);
            let cause_log = step.output;
            let step_identity = step
                .step_key
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| step.command.clone());

            let already_noted = {
                let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(prev_step) = reg.diagnostic_step_by_task.get(&task_id)
                    && prev_step != &step_identity
                {
                    reg.repeating_cause_noted.remove(&task_id);
                    reg.mid_run_lead_noted.remove(&task_id);
                    reg.inline_failures_by_task.remove(&task_id);
                    mid_run_note.clear();
                    if let Some(rec) = reg.run_by_task.get_mut(&task_id) {
                        rec.diagnostic_causes.clear();
                    }
                }
                reg.diagnostic_step_by_task
                    .insert(task_id.clone(), step_identity);
                reg.repeating_cause_noted.contains(&task_id)
            };

            let has_plan = command_plan(&executed_command).is_some();
            if !step.command.is_empty() && (record_cwd.is_some() || has_plan) {
                let c = record_cwd.clone().unwrap_or_else(|| self.root.clone());
                started = Some(FailureRunContext {
                    command: step.command.clone(),
                    cwd: Some(c),
                    log: None,
                    config: None,
                    env: Vec::new(),
                });
            } else {
                started = None;
            }
            if (has_plan && step.command.is_empty()) || already_noted {
                continue;
            }

            let run_target = suite_command_target(&step.command);
            let local_diagnostic =
                budget_ms > 30_000 && run_target == "local" && names_no_retries(&step.command);
            let yield_diagnostic = is_suite_run_command(&step.command)
                && (local_diagnostic
                    || diagnostic_target
                        .as_deref()
                        .is_some_and(|dt| run_target != "local" && run_target == dt));
            if yield_diagnostic {
                let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                if !reg.run_by_task.contains_key(&task_id) {
                    reg.run_by_task.insert(
                        task_id.clone(),
                        BgTaskRunRecord {
                            command: executed_command.clone(),
                            cwd: record_cwd.clone(),
                            diagnostic_causes: HashSet::new(),
                        },
                    );
                    if !reg.run_order.contains(&task_id) {
                        reg.run_order.push(task_id.clone());
                    }
                }
            }

            let has_inline = {
                let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                reg.inline_failures_by_task.contains(&task_id)
            };
            if !has_inline && log_shows_inline_failure_bodies(&cause_log, &[], None) {
                let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                reg.inline_failures_by_task.insert(task_id.clone());
            }

            let found = find_repeating_failure(&cause_log);
            let universal = if step.complete {
                detect_universal_cause(&cause_log, found.as_ref(), Some(&step.command))
            } else {
                None
            };
            if let Some(stop_cause) = early_return_cause(found.as_ref(), universal.as_ref()) {
                let noted = found.clone().unwrap_or(RepeatingFailure {
                    count: stop_cause.count,
                    message: None,
                    seconds: None,
                    tests: stop_cause.tests.clone(),
                });
                let early_ms = started_at.elapsed().as_millis() as i64;
                {
                    let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                    reg.repeating_cause_noted.insert(task_id.clone());
                    reg.waited_by_task
                        .insert(task_id.clone(), waited_before + early_ms);
                }
                let stop_cmd = task_stop_command(self.backend.as_ref(), &task_id).await;
                let note = repeating_failure_note(
                    &noted,
                    &RepeatingFailureNoteOptions {
                        task_id: task_id.clone(),
                        log: read_log.clone(),
                        stop: stop_cmd,
                        universal: Some(stop_cause.clone()),
                        run: started.clone(),
                        edits_invalidate_run: false,
                    },
                );
                return Ok(json!({
                    "taskId": task_id,
                    "status": "repeating_failure",
                    "waitedMs": early_ms,
                    "note": note,
                }));
            }

            let mut final_causes: Vec<String> = Vec::new();
            if yield_diagnostic {
                let excluded = self
                    .config
                    .excluded_test_titles
                    .as_ref()
                    .map(|f| f())
                    .unwrap_or_default();
                let mut collect = |cause: &str| {
                    final_causes.push(cause.to_string());
                };
                let opts = InlineFailureBodyOptions {
                    final_only: true,
                    no_retries: names_no_retries(&step.command),
                    exclude_test_budget: !local_diagnostic,
                    on_cause: Some(&mut collect),
                };
                log_shows_inline_failure_bodies(&cause_log, &excluded, Some(opts));
            }

            let has_fresh = if !final_causes.is_empty() {
                let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                reg.run_by_task.get(&task_id).is_some_and(|rec| {
                    final_causes
                        .iter()
                        .any(|c| !rec.diagnostic_causes.contains(c))
                })
            } else {
                false
            };

            if has_fresh {
                exit_code = read_exit().await;
                if exit_code.is_some() {
                    break;
                }
                let early_ms = started_at.elapsed().as_millis() as i64;
                let fresh: Vec<String> = {
                    let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                    let mut added = Vec::new();
                    if let Some(rec) = reg.run_by_task.get_mut(&task_id) {
                        for c in &final_causes {
                            if rec.diagnostic_causes.insert(c.clone()) {
                                added.push(c.clone());
                            }
                        }
                    }
                    if !added.is_empty() {
                        reg.waited_by_task
                            .insert(task_id.clone(), waited_before + early_ms);
                    }
                    added
                };
                if fresh.is_empty() {
                    continue;
                }
                let sanitized_fresh: Vec<String> =
                    fresh.iter().map(|c| self.sanitize_output(c)).collect();
                let note = if local_diagnostic {
                    let stop_cmd = task_stop_command(self.backend.as_ref(), &task_id).await;
                    let mut n = format!(
                        "A test in this local diagnostic has failed on its final attempt. This is partial output, not a completed result; the task is still running against mutable local source. While it runs, editing app/src or api/src now changes the code the run is testing, and its result no longer counts. Read the failure and plan its fix now. Before editing app source, either collect the completed run with `wait_for_task`, or stop this diagnostic and collect its stopped result: `exec_command: {stop_cmd}`. A stopped diagnostic is not a passing suite proof. Do not start another test run against this app until this task ends."
                    );
                    if let Some(ref f) = found {
                        n.push('\n');
                        n.push_str(&repeating_failure_note(
                            f,
                            &RepeatingFailureNoteOptions {
                                task_id: task_id.clone(),
                                log: read_log.clone(),
                                stop: String::new(),
                                universal: None,
                                run: started.clone(),
                                edits_invalidate_run: true,
                            },
                        ));
                    }
                    n
                } else {
                    "A test in this run has failed on its final attempt, so this deployed run will not pass. This is partial log output, not a completed result: leave the task running while you fix and collect any new causes it exposes. Local edits do not change this deployed build, so start on this failure now: read the failing spec and the code it drives, and fix it while the run keeps walking. Once every known cause is fixed, deploy now. When a newer deployment of this project lands, the platform stops its own superseded proof, keeps its results as diagnosis, and starts the new proof. Collect the platform-started task with `wait_for_task`; do not stop it or start its replacement by hand. A user-started run or a run against another host is left running; collect that run before starting another browser walk. Do not start a second test run while this task is running. Its remaining tests stay unmeasured; hand-back still requires the full supplied suite against the new deployed build to pass with its own settings.".to_string()
                };
                return Ok(json!({
                    "taskId": task_id,
                    "status": "running",
                    "waitedMs": early_ms,
                    "outputSoFar": self.sanitize_output(&truncate_middle(&cause_log, MAX_OUTPUT_SIZE)),
                    "newFailureCauses": sanitized_fresh,
                    "note": note,
                }));
            }

            if let Some(ref f) = found {
                let should_set = {
                    let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                    let lead_already = reg.mid_run_lead_noted.contains(&task_id);
                    if !lead_already || !mid_run_note.is_empty() {
                        reg.mid_run_lead_noted.insert(task_id.clone());
                        true
                    } else {
                        false
                    }
                };
                if should_set {
                    let edits_invalidate = started
                        .as_ref()
                        .is_none_or(|s| suite_command_target(&s.command) == "local");
                    mid_run_note = repeating_failure_note(
                        f,
                        &RepeatingFailureNoteOptions {
                            task_id: task_id.clone(),
                            log: read_log.clone(),
                            stop: String::new(),
                            universal: None,
                            run: started.clone(),
                            edits_invalidate_run: edits_invalidate,
                        },
                    );
                }
            }
        }

        // Suppress unused-mut warnings on record_cwd / executed_command
        let _ = (&mut executed_command, &mut record_cwd);

        let waited_ms = started_at.elapsed().as_millis() as i64;
        {
            let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
            reg.waited_by_task
                .insert(task_id.clone(), waited_before + waited_ms);
        }

        if exit_code.is_none() && !ended_without_code {
            let own_now = {
                let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                reg.output_file_by_task.get(&task_id).cloned()
            };
            let own_part = own_now
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|s| format!(" {}", shell_quote(s)))
                .unwrap_or_default();
            let grown_to = self
                .backend
                .run(
                    &format!("cat /tmp/{task_id}.log{own_part} 2>/dev/null | wc -c"),
                    Some(ExecOptions {
                        cwd: None,
                        timeout: Some(5_000),
                        budget_ms: None,
                    }),
                )
                .await
                .ok()
                .and_then(|r| r.stdout.trim().parse::<usize>().ok());

            let last_size = {
                let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                let prev = reg.log_bytes_by_task.get(&task_id).copied();
                if let Some(g) = grown_to {
                    reg.log_bytes_by_task.insert(task_id.clone(), g);
                }
                prev
            };
            let still_writing = grown_to.is_some_and(|g| match last_size {
                None => g > 0,
                Some(prev) => g > prev,
            });
            let slice_cmd = running_output_slice_command(&log_path, own_now.as_deref());
            let so_far = self
                .backend
                .run(
                    &slice_cmd,
                    Some(ExecOptions {
                        cwd: None,
                        timeout: Some(5_000),
                        budget_ms: None,
                    }),
                )
                .await
                .map(|r| r.stdout)
                .unwrap_or_default();
            let has_inline = {
                let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                let mut hi = reg.inline_failures_by_task.contains(&task_id);
                if !hi && log_shows_inline_failure_bodies(&so_far, &[], None) {
                    reg.inline_failures_by_task.insert(task_id.clone());
                    hi = true;
                }
                hi
            };

            let progress = running_note(&wait_progress_clauses(WaitProgressInput {
                task_id: &task_id,
                slice: &so_far,
                still_writing,
                bytes: grown_to,
                ceiling_ms: ceiling,
                waited_ms: waited_before + waited_ms,
                observation_ms: budget_ms.min(waited_ms),
            }));
            let mid_run = if mid_run_note.is_empty() {
                String::new()
            } else {
                format!(" {mid_run_note}")
            };
            let mut res = Map::new();
            res.insert("taskId".to_string(), Value::String(task_id.clone()));
            res.insert("status".to_string(), Value::String("running".to_string()));
            res.insert("waitedMs".to_string(), json!(waited_ms));
            if !so_far.trim().is_empty() {
                res.insert(
                    "outputSoFar".to_string(),
                    Value::String(self.sanitize_output(&so_far)),
                );
            }
            if still_writing && waited_before + waited_ms >= stuck_after_ms() {
                let mut reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
                reg.waited_by_task.insert(task_id.clone(), 0);
                res.insert(
                    "note".to_string(),
                    Value::String(format!(
                        "{progress} Call wait_for_task again to keep waiting — it returns the moment the command ends and reports the failures as they appear.{mid_run}"
                    )),
                );
                return Ok(Value::Object(res));
            }
            let body = if !so_far.trim().is_empty() {
                let inline_clause = if has_inline {
                    "this run writes each failure's own report into the log as that test fails, right under its ✘ line, not only in the summary at the end. "
                } else {
                    "this run prints each failure's error only in the summary at the end; until then the ✘ rows are all there is. "
                };
                format!(
                    "outputSoFar is the failure lines so far (up to {RUNNING_FAILURE_LINES}) and then the end of the log, not the whole run — `grep -n '✘' {read_log} | head -40` lists every failure, `grep -n -A 20 '<test name>' {read_log}` reads one failure's error: {inline_clause}"
                )
            } else {
                format!(
                    "Nothing has been printed yet — `grep -n '✘' {read_log} | head -40` lists failures as they appear. "
                )
            };
            let meanwhile = if started
                .as_ref()
                .is_some_and(|s| suite_command_target(&s.command) != "local")
            {
                "Meanwhile fix what it has already named: this run tests the deployed build, so editing app/src or api/src now does not change what it tests — fix the causes it has already named while it walks, run nothing against the app until it ends, then deploy once."
            } else {
                "Meanwhile do work that leaves the code under test alone (read the failures so far, plan the fixes): editing app/src or api/src now changes the code the run is testing, and its result no longer counts."
            };
            res.insert(
                "note".to_string(),
                Value::String(format!(
                    "{progress} Call wait_for_task again to keep waiting — its result carries the log output. {body}{meanwhile}{mid_run}"
                )),
            );
            return Ok(Value::Object(res));
        }

        // Task finished
        let mut output = self.backend.read_file(&log_path).await.unwrap_or_default();
        let (own_file, rec_cmd, rec_cwd, report_path) = {
            let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
            let rec = reg.run_by_task.get(&task_id);
            (
                reg.output_file_by_task.get(&task_id).cloned(),
                rec.map(|r| r.command.clone()),
                rec.and_then(|r| r.cwd.clone()),
                reg.report_by_task.get(&task_id).cloned(),
            )
        };
        if let Some(ref of) = own_file
            && output.trim().len() < 2000
            && let Ok(own_text) = self.backend.read_file(of).await
            && !own_text.trim().is_empty()
        {
            if !output.trim().is_empty() {
                output = format!(
                    "{}\n{own_text}",
                    output.trim_end_matches([' ', '\t', '\r', '\n'])
                );
            } else {
                output = own_text;
            }
        }

        let run = match (rec_cmd, rec_cwd) {
            (Some(cmd), Some(c)) => {
                let cause_log = own_file.as_deref().unwrap_or(&log_path).to_string();
                Some(FailureRunContext {
                    command: logical_command_text(&cmd),
                    cwd: Some(c),
                    log: Some(cause_log),
                    config: None,
                    env: Vec::new(),
                })
            }
            _ => None,
        };
        let run_report = match report_path.as_deref() {
            Some(rp) => {
                let san = |s: &str| self.sanitize_output(s);
                Some(read_playwright_run_report(self.backend.as_ref(), rp, Some(&san)).await)
            }
            None => None,
        };
        let causes = self.finished_failure_causes(&output, run.as_ref()).await;

        let sanitized_stdout = self.sanitize_output(&truncate_middle(&output, MAX_OUTPUT_SIZE));

        if let Some(ref r) = run
            && let Some(started_at_ms) = task_started_at(&task_id)
        {
            let elapsed_ms = (now_epoch_ms() - started_at_ms).max(0) as f64;
            let res_val = json!({
                "stdout": sanitized_stdout,
                "stderr": "",
                "exitCode": exit_code,
            });
            let _ = command_timeout_seconds(&r.command);
            if let Some(cut) = command_cut_run(&r.command, &res_val, elapsed_ms, 0.0, Some(&output))
            {
                let mut res = Map::new();
                res.insert("taskId".to_string(), Value::String(task_id));
                res.insert(
                    "status".to_string(),
                    Value::String(CUT_AT_BUDGET.to_string()),
                );
                res.insert("exitCode".to_string(), json!(cut.exit_code));
                res.insert("waitedMs".to_string(), json!(waited_ms));
                res.insert("cutRun".to_string(), json!(cut));
                res.insert("stdout".to_string(), Value::String(sanitized_stdout));
                apply_finished_notes(
                    &mut res,
                    &[Some(cut_run_sentence(&cut)), causes.clone()],
                    causes.as_deref(),
                );
                if output.len() > MAX_OUTPUT_SIZE {
                    res.insert("truncated".to_string(), Value::Bool(true));
                    res.insert("fullOutput".to_string(), Value::String(log_path));
                }
                if let Some(rr) = run_report {
                    res.insert("runReport".to_string(), json!(rr));
                }
                return Ok(Value::Object(res));
            }
        }

        let placement = run
            .as_ref()
            .map(|r| suite_run_pipeline_placement_of(&r.command))
            .unwrap_or_default();
        let reported = suite_run_exit_code(exit_code, &output, placement.piped);
        let no_code_note = if !ended_without_code {
            suite_exit_code_note(placement, reported).map(ToString::to_string)
        } else {
            None
        };
        let ended_note = if ended_without_code {
            let own_clause = own_file
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|of| format!(", and its own output ({of}) is the result below"))
                .unwrap_or_default();
            Some(format!(
                "It ended without writing an exit code — its process is gone{own_clause}. Read that result; do not wait on this task again."
            ))
        } else {
            None
        };

        let mut res = Map::new();
        res.insert("taskId".to_string(), Value::String(task_id));
        res.insert("status".to_string(), Value::String("completed".to_string()));
        res.insert("exitCode".to_string(), json!(reported));
        res.insert("waitedMs".to_string(), json!(waited_ms));
        res.insert("stdout".to_string(), Value::String(sanitized_stdout));
        apply_finished_notes(
            &mut res,
            &[causes.clone(), no_code_note, ended_note],
            causes.as_deref(),
        );
        if output.len() > MAX_OUTPUT_SIZE {
            res.insert("truncated".to_string(), Value::Bool(true));
            res.insert("fullOutput".to_string(), Value::String(log_path));
        }
        if let Some(rr) = run_report {
            res.insert("runReport".to_string(), json!(rr));
        }
        Ok(Value::Object(res))
    }
}
