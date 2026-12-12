//! Playwright JSON report summarization, attempt timing timelines, and artifact retention.

use std::sync::LazyLock;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use chrono::{DateTime, Utc};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::failure_kind::bounded_failure_text;
use super::request_test_exclusions::escape_regex_literal;
use super::shell_quote;
use super::types::{ExecOptions, ExecutionBackend};

pub const PLAYWRIGHT_REPORT_ENV: &str = "PLAYWRIGHT_JSON_OUTPUT_FILE";
pub const PLAYWRIGHT_REPORT_SUFFIX: &str = ".playwright.json";
pub const MAX_REPORT_PARSE_CHARS: usize = 8_000_000;
pub const MAX_REPORTED_FAILURES: usize = 12;
pub const MAX_REPORTED_ATTACHMENTS: usize = 4;
pub const MAX_REPORTED_ERROR_CHARS: usize = 400;
pub const MAX_REPORTED_LABEL_CHARS: usize = 300;
pub const MAX_RETAINED_ATTACHMENT_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_RETAINED_RUN_BYTES: usize = 128 * 1024 * 1024;

/// Status of a summarized Playwright JSON report.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaywrightReportStatus {
    Complete,
    Partial,
    Malformed,
    Missing,
}

/// One attachment recorded on a Playwright test attempt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightReportAttachment {
    pub name: String,
    pub content_type: Option<String>,
    pub path: String,
}

/// One failing or flaky test extracted from a Playwright JSON report.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightReportTest {
    pub id: Option<String>,
    pub project: Option<String>,
    pub file: String,
    pub line: f64,
    pub column: f64,
    pub title_path: Vec<String>,
    pub title: String,
    pub status: String,
    pub attempts: usize,
    pub retry: f64,
    pub duration_ms: f64,
    pub error: Option<String>,
    pub attachments: Vec<PlaywrightReportAttachment>,
}

/// Top-level stats recorded in a Playwright JSON report.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightReportStats {
    pub expected: f64,
    pub skipped: f64,
    pub unexpected: f64,
    pub flaky: f64,
    pub duration_ms: f64,
}

/// Retention outcome for attachments copied out of mutable runner output directories.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightArtifactRetention {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    pub omitted_attachments: usize,
    pub bytes: usize,
}

/// Bounded diagnostic summary of a Playwright `json` report.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightRunReport {
    pub status: PlaywrightReportStatus,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub stats: Option<PlaywrightReportStats>,
    pub failures: Vec<PlaywrightReportTest>,
    pub omitted_failures: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omitted_failure_names: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_retention: Option<PlaywrightArtifactRetention>,
}

static PLAYWRIGHT_ANSI_CODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").expect("valid regex"));
static RETENTION_SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9]{6}$").expect("valid regex"));

fn report_limit_offset(text: &str, limit: usize) -> usize {
    let mut units = 0usize;
    for (idx, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > limit {
            return idx;
        }
    }
    text.len()
}

fn bound_playwright_label(value: &str) -> String {
    let idx = report_limit_offset(value, MAX_REPORTED_LABEL_CHARS);
    if idx < value.len() {
        format!("{}…", &value[..idx])
    } else {
        value.to_string()
    }
}

fn val_str<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> &'a str {
    obj.get(key).and_then(Value::as_str).unwrap_or("")
}

fn val_opt_str(obj: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    let s = val_str(obj, key);
    if s.is_empty() {
        None
    } else {
        Some(s.to_string())
    }
}

fn val_num(obj: &serde_json::Map<String, Value>, key: &str, fallback: f64) -> f64 {
    obj.get(key)
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .unwrap_or(fallback)
}

fn val_arr<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a [Value]> {
    obj.get(key).and_then(Value::as_array).map(Vec::as_slice)
}

fn playwright_report_stats(
    record: Option<&serde_json::Map<String, Value>>,
) -> Option<PlaywrightReportStats> {
    let rec = record?;
    let expected = val_num(rec, "expected", f64::NAN);
    let skipped = val_num(rec, "skipped", f64::NAN);
    let unexpected = val_num(rec, "unexpected", f64::NAN);
    let flaky = val_num(rec, "flaky", f64::NAN);
    let duration_ms = val_num(rec, "duration", f64::NAN);
    if expected.is_nan()
        || skipped.is_nan()
        || unexpected.is_nan()
        || flaky.is_nan()
        || duration_ms.is_nan()
    {
        return None;
    }
    Some(PlaywrightReportStats {
        expected,
        skipped,
        unexpected,
        flaky,
        duration_ms,
    })
}

fn playwright_evidence_attempt(
    results: &[Value],
) -> (Option<&serde_json::Map<String, Value>>, usize, bool) {
    let mut chosen: Option<&serde_json::Map<String, Value>> = None;
    let mut retry = 0usize;
    let mut failed = false;
    for (index, entry) in results.iter().enumerate() {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let status = val_str(obj, "status");
        if matches!(status, "failed" | "timedOut" | "interrupted") {
            failed = true;
        }
        if !status.is_empty() && status != "passed" && status != "skipped" {
            chosen = Some(obj);
            retry = index;
        }
    }
    if chosen.is_none() && !results.is_empty() {
        retry = results.len() - 1;
        chosen = results[retry].as_object();
    }
    (chosen, retry, failed)
}

fn playwright_report_attachments(
    attempt: Option<&serde_json::Map<String, Value>>,
) -> Vec<PlaywrightReportAttachment> {
    let Some(attempt) = attempt else {
        return Vec::new();
    };
    let mut attachments: Vec<PlaywrightReportAttachment> = Vec::new();
    for entry in val_arr(attempt, "attachments").unwrap_or(&[]) {
        let Some(item) = entry.as_object() else {
            continue;
        };
        let path = val_str(item, "path");
        if path.is_empty() {
            continue;
        }
        attachments.push(PlaywrightReportAttachment {
            name: val_str(item, "name").to_string(),
            content_type: val_opt_str(item, "contentType"),
            path: bound_playwright_label(path),
        });
    }
    attachments.sort_by_key(|a| if a.name == "trace" { 0u8 } else { 1u8 });
    attachments.truncate(MAX_REPORTED_ATTACHMENTS);
    attachments
}

fn playwright_report_error(
    attempt: Option<&serde_json::Map<String, Value>>,
    sanitize: Option<&dyn Fn(&str) -> String>,
) -> Option<String> {
    let sanitize = sanitize?;
    let attempt = attempt?;
    let text_of = |rec: &serde_json::Map<String, Value>| -> Option<String> {
        for field in ["message", "value", "stack"] {
            let t = val_str(rec, field);
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
        None
    };
    let messages: Vec<String> = val_arr(attempt, "errors")
        .unwrap_or(&[])
        .iter()
        .filter_map(|e| e.as_object().and_then(text_of))
        .collect();
    let text = if !messages.is_empty() {
        messages.join("\n\n")
    } else {
        attempt
            .get("error")
            .and_then(Value::as_object)
            .and_then(text_of)?
    };
    let stripped = PLAYWRIGHT_ANSI_CODE_RE.replace_all(&text, "");
    Some(bounded_failure_text(
        &sanitize(&stripped),
        MAX_REPORTED_ERROR_CHARS,
    ))
}

struct FailureEntryInput<'a> {
    spec: &'a serde_json::Map<String, Value>,
    test: &'a serde_json::Map<String, Value>,
    attempt: Option<&'a serde_json::Map<String, Value>>,
    parents: &'a [String],
    attempts: usize,
    retry: usize,
}

fn add_playwright_failure(
    report: &mut PlaywrightRunReport,
    entry: FailureEntryInput<'_>,
    sanitize: Option<&dyn Fn(&str) -> String>,
) {
    let FailureEntryInput {
        spec,
        test,
        attempt,
        parents,
        attempts,
        mut retry,
    } = entry;
    let title = bound_playwright_label(val_str(spec, "title"));
    let file = bound_playwright_label(val_str(spec, "file"));
    let mut titles = parents.to_vec();
    if !title.is_empty() {
        titles.push(title.clone());
    }
    let project = val_str(test, "projectName");
    let line = val_num(spec, "line", 0.0);
    let column = val_num(spec, "column", 0.0);
    if report.failures.len() >= MAX_REPORTED_FAILURES {
        report.omitted_failures += 1;
        let prefix = if project.is_empty() {
            String::new()
        } else {
            format!("[{project}] › ")
        };
        report
            .omitted_failure_names
            .get_or_insert_with(Vec::new)
            .push(format!(
                "{prefix}{file}:{line}:{column} › {}",
                titles.join(" › ")
            ));
        return;
    }
    if attempt.is_none() {
        retry = 0;
    }
    report.failures.push(PlaywrightReportTest {
        id: val_opt_str(spec, "id"),
        project: (!project.is_empty()).then(|| project.to_string()),
        file,
        line,
        column,
        title_path: titles,
        title,
        status: val_str(test, "status").to_string(),
        attempts,
        retry: attempt
            .map(|a| val_num(a, "retry", retry as f64))
            .unwrap_or(retry as f64),
        duration_ms: attempt.map(|a| val_num(a, "duration", 0.0)).unwrap_or(0.0),
        error: playwright_report_error(attempt, sanitize),
        attachments: playwright_report_attachments(attempt),
    });
}

fn collect_playwright_failures(
    report: &mut PlaywrightRunReport,
    suites: &[Value],
    sanitize: Option<&dyn Fn(&str) -> String>,
) {
    struct SuiteFrame<'a> {
        suites: &'a [Value],
        cursor: usize,
        depth: usize,
    }
    let mut stack = vec![SuiteFrame {
        suites,
        cursor: 0,
        depth: 0,
    }];
    let mut titles: Vec<String> = Vec::new();
    while let Some(frame) = stack.last_mut() {
        if frame.cursor >= frame.suites.len() {
            stack.pop();
            continue;
        }
        let entry = &frame.suites[frame.cursor];
        frame.cursor += 1;
        let frame_depth = frame.depth;
        let is_nested = stack.len() > 1;
        let Some(suite) = entry.as_object() else {
            continue;
        };
        titles.truncate(frame_depth);
        if is_nested {
            let suite_title = val_str(suite, "title");
            if !suite_title.is_empty() {
                titles.push(bound_playwright_label(suite_title));
            }
        }
        for raw_spec in val_arr(suite, "specs").unwrap_or(&[]) {
            let Some(spec) = raw_spec.as_object() else {
                continue;
            };
            for raw_test in val_arr(spec, "tests").unwrap_or(&[]) {
                let Some(test) = raw_test.as_object() else {
                    continue;
                };
                let status = val_str(test, "status");
                let attempts = val_arr(test, "results").unwrap_or(&[]);
                let (attempt_obj, attempt_idx, failed) = playwright_evidence_attempt(attempts);
                if status != "unexpected" && status != "flaky" && !failed {
                    continue;
                }
                add_playwright_failure(
                    report,
                    FailureEntryInput {
                        spec,
                        test,
                        attempt: attempt_obj,
                        parents: &titles,
                        attempts: attempts.len(),
                        retry: attempt_idx,
                    },
                    sanitize,
                );
            }
        }
        if let Some(children) = val_arr(suite, "suites") {
            if !children.is_empty() {
                stack.push(SuiteFrame {
                    suites: children,
                    cursor: 0,
                    depth: titles.len(),
                });
            }
        }
    }
}

/// Summarizes a Playwright `json` report string into a bounded [`PlaywrightRunReport`].
/// Pass `sanitize = None` to omit raw failure error text while keeping test identities and attachments.
pub fn summarize_playwright_report(
    text: &str,
    path: &str,
    sanitize: Option<&dyn Fn(&str) -> String>,
) -> PlaywrightRunReport {
    let mut result = PlaywrightRunReport {
        status: PlaywrightReportStatus::Partial,
        path: path.to_string(),
        reason: None,
        stats: None,
        failures: Vec::new(),
        omitted_failures: 0,
        omitted_failure_names: None,
        artifact_retention: None,
    };
    if text.trim().is_empty() {
        result.status = PlaywrightReportStatus::Malformed;
        result.reason = Some("the report file is empty".to_string());
        return result;
    }
    if report_limit_offset(text, MAX_REPORT_PARSE_CHARS) < text.len() {
        result.status = PlaywrightReportStatus::Partial;
        result.reason = Some(format!(
            "the report is larger than {MAX_REPORT_PARSE_CHARS} characters and was not summarized"
        ));
        return result;
    }
    let root: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => {
            result.status = PlaywrightReportStatus::Malformed;
            result.reason =
                Some("the report file is not valid JSON (it may be truncated)".to_string());
            return result;
        }
    };
    let Some(report) = root.as_object() else {
        result.status = PlaywrightReportStatus::Malformed;
        result.reason = Some("the report is not a JSON object".to_string());
        return result;
    };
    let Some(suites) = val_arr(report, "suites") else {
        result.status = PlaywrightReportStatus::Partial;
        result.reason =
            Some("the report carries no suite tree (the run was cut short)".to_string());
        return result;
    };
    collect_playwright_failures(&mut result, suites, sanitize);
    result.stats = playwright_report_stats(report.get("stats").and_then(Value::as_object));
    let named = result.failures.len() + result.omitted_failures;
    let errors_len = val_arr(report, "errors").map_or(0, |a| a.len());
    if result.stats.is_none() {
        result.status = PlaywrightReportStatus::Partial;
        result.reason = Some("the report carries no run stats".to_string());
    } else if errors_len > 0 {
        result.status = PlaywrightReportStatus::Partial;
        result.reason = Some(format!("the run reported {errors_len} error(s) of its own"));
    } else if let Some(st) = result.stats {
        if (named as f64) < st.unexpected + st.flaky {
            result.status = PlaywrightReportStatus::Partial;
            result.reason = Some(format!(
                "the run’s stats name {} failing test(s) but its tree lists {named}",
                st.unexpected + st.flaky
            ));
        } else {
            result.status = PlaywrightReportStatus::Complete;
        }
    }
    result
}

/// Reports whether a report's parsed test identities and attachments come from the runner itself.
pub fn report_carries_identities(status: PlaywrightReportStatus) -> bool {
    matches!(
        status,
        PlaywrightReportStatus::Complete | PlaywrightReportStatus::Partial
    )
}

/// Returns every non-empty attachment path recorded on a test.
pub fn report_test_attachment_paths(test: &PlaywrightReportTest) -> Vec<String> {
    test.attachments
        .iter()
        .filter(|a| !a.path.is_empty())
        .map(|a| a.path.clone())
        .collect()
}

/// Returns the POSIX directory of the first recorded attachment path for a test, or `None`.
pub fn report_test_artifact_dir(test: &PlaywrightReportTest) -> Option<String> {
    let path = test
        .attachments
        .iter()
        .find(|a| !a.path.is_empty())?
        .path
        .as_str();
    match path.rfind('/') {
        None => Some(".".to_string()),
        Some(0) => Some("/".to_string()),
        Some(pos) => Some(path[..pos].to_string()),
    }
}

/// Reports whether a launched command sets `PLAYWRIGHT_JSON_OUTPUT_FILE` to `expected_path`.
pub fn command_writes_report_to(command: &str, expected_path: &str) -> bool {
    let escaped = escape_regex_literal(expected_path);
    for quote in ["", "'", "\""] {
        let pattern =
            format!(r"(?:^|[\s;]){PLAYWRIGHT_REPORT_ENV}={quote}{escaped}{quote}(?:[\s;]|$)");
        if Regex::new(&pattern).is_ok_and(|re| re.is_match(command)) {
            return true;
        }
    }
    false
}

/// Per-task machine report path beside its scratch files.
pub fn playwright_report_path_for(task_id: &str) -> String {
    format!("/tmp/{task_id}{PLAYWRIGHT_REPORT_SUFFIX}")
}

/// Reads and summarizes a Playwright report file via `backend`, retaining attachments, or returning `Missing` if absent.
pub async fn read_playwright_run_report(
    backend: &dyn ExecutionBackend,
    path: &str,
    sanitize: Option<&(dyn Fn(&str) -> String + Sync)>,
) -> PlaywrightRunReport {
    match backend.read_file(path).await {
        Ok(text) => {
            let sync_san = sanitize.map(|f| f as &dyn Fn(&str) -> String);
            let summary = summarize_playwright_report(&text, path, sync_san);
            retain_playwright_artifacts(backend, summary).await
        }
        Err(err) => {
            let reason = if err.is_empty() {
                "the run left no report at this path".to_string()
            } else {
                format!("the run left no report at this path ({err})")
            };
            PlaywrightRunReport {
                status: PlaywrightReportStatus::Missing,
                path: path.to_string(),
                reason: Some(reason),
                stats: None,
                failures: Vec::new(),
                omitted_failures: 0,
                omitted_failure_names: None,
                artifact_retention: None,
            }
        }
    }
}

// ── Artifact retention ───────────────────────────────────────────────────────

const RETAIN_COPY_SCRIPT: &str = r#"
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const input=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));
const digest=crypto.createHash('sha256').update(JSON.stringify(input.report)).digest('hex');
const cache=input.report.path+'.attachments-'+digest+'.json';
function previous(){
  const value=JSON.parse(fs.readFileSync(cache,'utf8'));
  if(value.schema!==1||value.report.path!==input.report.path)throw Error('invalid artifact record');
  return value.report;
}
if(fs.existsSync(cache)){process.stdout.write(JSON.stringify(previous()));process.exit(0)}
const directory=fs.mkdtempSync(input.report.path+'.attachments-');
let bytes=0,omitted=0;
const report=input.report;
try{
  for(let i=0;i<report.failures.length;i++){
    const test=report.failures[i],kept=[];
    for(let j=0;j<test.attachments.length;j++){
      const attachment=test.attachments[j];
      let destination;
      try{
        if(!path.isAbsolute(attachment.path))throw Error('relative attachment');
        const before=fs.lstatSync(attachment.path);
        if(!before.isFile()||before.size>input.single||bytes+before.size>input.total)throw Error('artifact unavailable or over budget');
        const folder=path.join(directory,String(i));fs.mkdirSync(folder,{recursive:true,mode:0o700});
        let name=path.basename(attachment.path);
        if(name.length>100)name=crypto.createHash('sha256').update(name).digest('hex').slice(0,16)+path.extname(name).slice(0,12);
        destination=path.join(folder,name);
        if(fs.existsSync(destination))destination=path.join(folder,String(j)+'-'+name);
        fs.copyFileSync(attachment.path,destination,fs.constants.COPYFILE_EXCL);
        const after=fs.lstatSync(attachment.path);
        if(before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('artifact changed while copying');
        fs.utimesSync(destination,before.atimeMs/1000,before.mtimeMs/1000);
        fs.chmodSync(destination,0o400);bytes+=before.size;
        kept.push({...attachment,path:destination});
      }catch(error){if(destination)fs.rmSync(destination,{force:true});omitted++}
    }
    test.attachments=kept;
  }
  report.artifactRetention={status:omitted?'partial':'retained',directory,omittedAttachments:omitted,bytes};
  const temporary=path.join(directory,'record.json');
  fs.writeFileSync(temporary,JSON.stringify({schema:1,report}),{mode:0o600,flag:'wx'});
  try{fs.linkSync(temporary,cache)}catch(error){
    if(error.code!=='EEXIST')throw error;
    const winner=previous();fs.rmSync(directory,{recursive:true,force:true});
    process.stdout.write(JSON.stringify(winner));process.exit(0);
  }
  fs.rmSync(temporary);process.stdout.write(JSON.stringify(report));
}catch(error){fs.rmSync(directory,{recursive:true,force:true});throw error}
"#;

/// Copies bounded report attachments into an immutable per-call scratch directory beside `report.path`.
pub async fn retain_playwright_artifacts(
    backend: &dyn ExecutionBackend,
    report: PlaywrightRunReport,
) -> PlaywrightRunReport {
    if !report.failures.iter().any(|t| !t.attachments.is_empty()) {
        return report;
    }
    let make_unavailable = |rep: &PlaywrightRunReport| -> PlaywrightRunReport {
        let omitted: usize = rep.failures.iter().map(|t| t.attachments.len()).sum();
        let mut out = rep.clone();
        for t in &mut out.failures {
            t.attachments.clear();
        }
        out.artifact_retention = Some(PlaywrightArtifactRetention {
            status: "unavailable".to_string(),
            directory: None,
            omitted_attachments: omitted,
            bytes: 0,
        });
        out
    };
    let payload = json!({
        "report": &report,
        "single": MAX_RETAINED_ATTACHMENT_BYTES,
        "total": MAX_RETAINED_RUN_BYTES,
    });
    let encoded = match serde_json::to_vec(&payload) {
        Ok(bytes) => BASE64.encode(bytes),
        Err(_) => return make_unavailable(&report),
    };
    let cmd = format!(
        "node -e {} {}",
        shell_quote(RETAIN_COPY_SCRIPT),
        shell_quote(&encoded)
    );
    let result = match backend
        .run(
            &cmd,
            Some(ExecOptions {
                cwd: None,
                timeout: Some(10_000),
                budget_ms: Some(10_000),
            }),
        )
        .await
    {
        Ok(res) if res.exit_code == 0 => res,
        _ => return make_unavailable(&report),
    };
    let retained: PlaywrightRunReport = match serde_json::from_str(&result.stdout) {
        Ok(r) => r,
        Err(_) => return make_unavailable(&report),
    };
    let prefix = format!("{}.attachments-", report.path);
    let valid_dir = retained
        .artifact_retention
        .as_ref()
        .and_then(|ar| ar.directory.as_deref())
        .is_some_and(|dir| {
            dir.strip_prefix(&prefix)
                .is_some_and(|suffix| RETENTION_SUFFIX_RE.is_match(suffix))
                && retained.failures.iter().all(|test| {
                    test.attachments.iter().all(|item| {
                        item.path.starts_with(&format!("{dir}/"))
                            && !item.path.split('/').any(|seg| seg == "..")
                    })
                })
        });
    if retained.path != report.path || !valid_dir {
        return make_unavailable(&report);
    }
    retained
}

// ── Attempt timings timeline ─────────────────────────────────────────────────

/// Source location for one Playwright timing step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightStepLocation {
    pub file: String,
    pub line: usize,
    pub column: usize,
}

/// Native action clock input for [`playwright_attempt_timings`].
#[derive(Debug, Clone, PartialEq)]
pub struct PlaywrightTimingStep {
    pub title: Option<String>,
    pub category: String,
    pub start_time_ms: f64,
    pub duration: f64,
    pub location: Option<PlaywrightStepLocation>,
    pub has_error: bool,
    pub steps: Vec<PlaywrightTimingStep>,
}

/// One serialized step in a [`PlaywrightAttemptTimings`] timeline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightAttemptTimingStep {
    pub parent: Option<usize>,
    pub category: String,
    pub start_time: Option<String>,
    pub duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unfinished: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<PlaywrightStepLocation>,
    pub failed: bool,
}

/// Bounded timeline of the actions Playwright recorded for one failed attempt.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightAttemptTimings {
    pub version: u8,
    pub start_time: Option<String>,
    pub duration_ms: f64,
    pub steps: Vec<PlaywrightAttemptTimingStep>,
    pub omitted_steps: usize,
}

fn iso_from_epoch_ms(ms: f64) -> Option<String> {
    if !ms.is_finite() {
        return None;
    }
    let trunc = ms.trunc() as i64;
    DateTime::<Utc>::from_timestamp_millis(trunc)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

/// Preserves native action clocks (at most 2,000 steps in native tree order) without browser tracing.
pub fn playwright_attempt_timings(
    start_time_ms: f64,
    duration: f64,
    steps: &[PlaywrightTimingStep],
) -> PlaywrightAttemptTimings {
    let cutoff = steps
        .iter()
        .find(|s| s.category == "hook" && s.title.as_deref() == Some("After Hooks"))
        .map(|s| s.start_time_ms)
        .unwrap_or(start_time_ms + duration);
    let mut timeline = PlaywrightAttemptTimings {
        version: 1,
        start_time: iso_from_epoch_ms(start_time_ms),
        duration_ms: duration,
        steps: Vec::new(),
        omitted_steps: 0,
    };
    let mut pending: Vec<(&PlaywrightTimingStep, Option<usize>)> =
        steps.iter().rev().map(|s| (s, None)).collect();
    while let Some((step, parent)) = pending.pop() {
        let index = timeline.steps.len();
        if index < 2_000 {
            let unfinished = step.duration < 0.0;
            let elapsed = cutoff - step.start_time_ms;
            let duration_ms = if unfinished {
                if elapsed.is_finite() && elapsed >= 0.0 {
                    Some(elapsed)
                } else {
                    None
                }
            } else {
                Some(step.duration)
            };
            timeline.steps.push(PlaywrightAttemptTimingStep {
                parent,
                category: step.category.clone(),
                start_time: iso_from_epoch_ms(step.start_time_ms),
                duration_ms,
                unfinished: unfinished.then_some(true),
                location: step.location.clone(),
                failed: step.has_error,
            });
        } else {
            timeline.omitted_steps += 1;
        }
        let next_parent = (index < 2_000).then_some(index);
        for child in step.steps.iter().rev() {
            pending.push((child, next_parent));
        }
    }
    timeline
}
