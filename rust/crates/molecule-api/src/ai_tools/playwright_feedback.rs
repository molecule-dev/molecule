//! Write-tracking, checkpoint-driven native Playwright feedback engine and reporter helpers.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::playwright_report::{
    PlaywrightReportStats, PlaywrightReportStatus, summarize_playwright_report,
};
use super::types::{ExecOptions, ExecutionBackend};
use super::utilities::{posix_normalize, posix_resolve, trim_utf8};
use super::{redact_secrets, shell_quote};

/// Source file already read by the caller (absolute path).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackSource {
    pub path: String,
    pub content: String,
}

/// One project spec with its normal locally targeted runner command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackSpec {
    pub path: String,
    pub content: String,
    pub command: String,
    pub cwd: String,
}

/// Caller's known source and spec inventory.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackProject {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
    pub sources: Vec<FeedbackSource>,
    pub specs: Vec<FeedbackSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub test_roots: Vec<String>,
}

/// One native Playwright test failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightFeedbackFailure {
    pub spec: String,
    pub line: usize,
    pub error: String,
    pub locator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rendered: Option<String>,
    pub source_files: Vec<String>,
}

/// One completed native test with a conservative monotonic start clock.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackTestOutcome {
    pub id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<usize>,
    pub started_after: f64,
}

/// Diagnosis of one spec file at one source revision.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaywrightFeedbackResult {
    pub spec: String,
    pub revision: usize,
    pub duration_ms: i64,
    pub status: String,
    pub failures: Vec<PlaywrightFeedbackFailure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_stats: Option<PlaywrightReportStats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tests: Vec<FeedbackTestOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_tests: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub passed_tests: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub serial_groups: Vec<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection: Option<String>,
}

/// Spec paired with its triggering source paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedFeedbackSpec {
    pub spec: FeedbackSpec,
    pub source_files: Vec<String>,
}

/// Options for [`PlaywrightFeedback::check`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PlaywrightFeedbackCheckOptions {
    pub failed_only: bool,
}

/// Keeps the caller's test inventory order and attaches changed source paths.
pub fn select_feedback_specs(
    project: &FeedbackProject,
    changed: &[String],
) -> Vec<SelectedFeedbackSpec> {
    project
        .specs
        .iter()
        .map(|spec| SelectedFeedbackSpec {
            spec: spec.clone(),
            source_files: changed.to_vec(),
        })
        .collect()
}

/// Expands test IDs to include every member of any serial group they belong to.
pub fn with_serial_groups(ids: &[String], groups: &[Vec<String>]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in ids {
        let found = groups.iter().find(|members| members.contains(id));
        match found {
            Some(members) => {
                for member in members {
                    if seen.insert(member.clone()) {
                        out.push(member.clone());
                    }
                }
            }
            None => {
                if seen.insert(id.clone()) {
                    out.push(id.clone());
                }
            }
        }
    }
    out
}

/// Merges overlapping serial groups, keeping only groups with length > 1.
pub fn join_serial_groups(known: &[Vec<String>], seen: &[Vec<String>]) -> Vec<Vec<String>> {
    let mut groups: Vec<Vec<String>> = known.to_vec();
    for group in seen {
        let mut kept: Vec<Vec<String>> = Vec::new();
        let mut joined_set = HashSet::new();
        let mut joined: Vec<String> = Vec::new();
        for existing in groups {
            let overlaps = existing.iter().any(|id| group.contains(id));
            if overlaps {
                for id in existing {
                    if joined_set.insert(id.clone()) {
                        joined.push(id);
                    }
                }
            } else {
                kept.push(existing);
            }
        }
        for id in group {
            if joined_set.insert(id.clone()) {
                joined.push(id.clone());
            }
        }
        kept.push(joined);
        groups = kept;
    }
    groups.into_iter().filter(|g| g.len() > 1).collect()
}

/// CommonJS Playwright reporter source used by [`run_playwright_feedback`].
pub fn feedback_reporter_source() -> &'static str {
    r#"
const fs = require('node:fs');
module.exports = class FeedbackReporter {
  began = performance.now();
  starts = new Map();
  onTestBegin(test) { this.starts.set(test.id, performance.now() - this.began); }
  onBegin(config, suite) {
    if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;
    this.began = performance.now();
    // The selected tests, and the tests of each outermost serial group (describe.serial or
    // describe.configure({mode:'serial'})): those depend on each other and only run together.
    const serial = [];
    const walk = (s) => { if (s._parallelMode === 'serial') { serial.push(s.allTests().map((t) => t.id)); return; } s.suites.forEach(walk); };
    walk(suite);
    fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({selected: suite.allTests().map((t) => t.id), serial}) + '\n');
  }
  onTestEnd(test, result) {
    if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;
    const timing = this.starts.has(test.id) ? {startedAfterMs: this.starts.get(test.id)} : {};
    if (result.status !== 'skipped' && result.status === test.expectedStatus) {
      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, passed: true, ...timing}) + '\n');
      return;
    }
    if (result.status === 'skipped') {
      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, skipped: true, ...timing}) + '\n');
      return;
    }
    if (result.status === test.expectedStatus || !['failed','timedOut'].includes(result.status)) return;
    const errors = result.errors || [];
    const error = errors.map(e => e.message || '').join('\n');
    const location = [...errors].reverse().find(e => e.location)?.location || test.location;
    const attachment = result.attachments.find(a => a.name === 'error-context' && a.path);
    let rendered;
    if (attachment) try {
      const text = fs.readFileSync(attachment.path, 'utf8');
      const fence = String.fromCharCode(96).repeat(3);
      const yaml = text.split(fence + 'yaml\n')[1];
      if (yaml) rendered = yaml.split(fence)[0].trim().slice(0, 2000);
      else {
        const section = text.split('# Page snapshot')[1];
        if (section) rendered = section.split(fence)[1]?.split('\n').slice(1).join('\n').trim().slice(0, 2000);
      }
    } catch {}
    fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS,
      JSON.stringify({id: test.id, ...timing, spec: location.file, line: location.line, error: error.slice(0, 6000), rendered}) + '\n');
  }
};"#
}

/// One test outcome with its monotonic start offset since `onBegin`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTimedTest {
    pub id: String,
    pub status: String,
    pub started_after_ms: f64,
}

/// Summary of FeedbackReporter JSONL events by outcome, selection, and serial groups.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTestOutcomes {
    pub failed: Vec<String>,
    pub passed: Vec<String>,
    pub skipped: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<Vec<String>>,
    pub serial: Vec<Vec<String>>,
    pub tests: Vec<NativeTimedTest>,
}

fn is_valid_test_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 200
}

/// Parses FeedbackReporter JSONL lines (ignoring an incomplete trailing line).
pub fn native_test_outcomes(text: &str) -> NativeTestOutcomes {
    let mut out = NativeTestOutcomes::default();
    if text.len() > 1_000_000 {
        return out;
    }
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.len() <= 1 {
        return out;
    }
    let mut failed_set = HashSet::new();
    let mut passed_set = HashSet::new();
    let mut skipped_set = HashSet::new();

    for line in &lines[..lines.len() - 1] {
        let Ok(Value::Object(event)) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(raw_selected) = event.get("selected").and_then(Value::as_array) {
            let sel: Vec<String> = raw_selected
                .iter()
                .filter_map(Value::as_str)
                .filter(|s| is_valid_test_id(s))
                .take(1000)
                .map(ToString::to_string)
                .collect();
            out.selected = Some(sel);
            let mut serial = Vec::new();
            if let Some(raw_serial) = event.get("serial").and_then(Value::as_array) {
                for raw_group in raw_serial {
                    let Some(arr) = raw_group.as_array() else {
                        continue;
                    };
                    let group: Vec<String> = arr
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|s| is_valid_test_id(s))
                        .take(1000)
                        .map(ToString::to_string)
                        .collect();
                    if group.len() > 1 {
                        serial.push(group);
                    }
                }
            }
            out.serial = serial;
            continue;
        }
        let Some(id) = event.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !is_valid_test_id(id) {
            continue;
        }
        let passed = event
            .get("passed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let skipped = event
            .get("skipped")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let has_error = event.get("error").and_then(Value::as_str).is_some();
        let status = if passed {
            if (failed_set.contains(id) || passed_set.insert(id.to_string()))
                && !out.passed.iter().any(|p| p == id)
            {
                out.passed.push(id.to_string());
            }
            "passed"
        } else if skipped {
            if skipped_set.insert(id.to_string()) {
                out.skipped.push(id.to_string());
            }
            "skipped"
        } else if has_error {
            if failed_set.insert(id.to_string()) {
                out.failed.push(id.to_string());
            }
            "failed"
        } else {
            ""
        };
        if let Some(started_after) = event.get("startedAfterMs").and_then(Value::as_f64) {
            if started_after.is_finite() && started_after >= 0.0 && !status.is_empty() {
                out.tests.push(NativeTimedTest {
                    id: id.to_string(),
                    status: status.to_string(),
                    started_after_ms: started_after,
                });
            }
        }
    }
    out
}

static FB_STRIP_VT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")
        .expect("valid regex")
});
static FB_LOCATOR_WAIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:Locator:\s*|waiting for )(locator\([^\n]+|getBy[^\n]+)").expect("valid regex")
});
static FB_STRICT_MODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"strict mode violation: ([^\n]+)").expect("valid regex"));
static FB_EXPECT_ASSERT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|\n)((?:Error: )?expect\([^\n]+|AssertionError:[^\n]+)").expect("valid regex")
});
static FB_TIMEOUT_OP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|\n)TimeoutError: ((?:page|locator)\.[\w.]+): Timeout \d+ms exceeded\.")
        .expect("valid regex")
});
static FB_TEST_TIMEOUT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"Test timeout of \d+ms exceeded\.").expect("valid regex"));
static FB_ERROR_OP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|\n)Error: ((?:page|locator)\.[\w.]+):").expect("valid regex")
});
static FB_SOURCE_EXT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|json|mdx?)$").expect("valid regex")
});
static FB_NPM_NOTICE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^npm (?:warn|notice)\b").expect("valid regex"));

/// Parses completed failure events from FeedbackReporter JSONL.
pub fn native_feedback_failures(
    text: &str,
    source_files: &[String],
) -> Vec<PlaywrightFeedbackFailure> {
    let mut out = Vec::new();
    if text.len() > 1_000_000 {
        return out;
    }
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.len() <= 1 {
        return out;
    }
    for line in &lines[..lines.len() - 1] {
        let Ok(Value::Object(event)) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let (Some(spec), Some(line_num), Some(raw_err)) = (
            event.get("spec").and_then(Value::as_str),
            event.get("line").and_then(Value::as_f64),
            event.get("error").and_then(Value::as_str),
        ) else {
            continue;
        };
        let stripped = FB_STRIP_VT_RE.replace_all(raw_err, "");
        let clean = trim_utf8(&stripped, 6000);
        let err_msg = redact_secrets(clean);
        let mut locator = FB_LOCATOR_WAIT_RE
            .captures(&err_msg)
            .or_else(|| FB_STRICT_MODE_RE.captures(&err_msg))
            .or_else(|| FB_EXPECT_ASSERT_RE.captures(&err_msg))
            .or_else(|| FB_TIMEOUT_OP_RE.captures(&err_msg))
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().to_string())
            .unwrap_or_default();
        if locator.is_empty() && FB_TEST_TIMEOUT_RE.is_match(&err_msg) {
            if let Some(m) = FB_ERROR_OP_RE.captures(&err_msg).and_then(|c| c.get(1)) {
                locator = m.as_str().to_string();
            }
        }
        if locator.is_empty() {
            if let Some(first) = err_msg.split('\n').find(|l| !l.trim().is_empty()) {
                locator = first.to_string();
            }
        }
        if locator.is_empty() {
            continue;
        }
        let test_id = event
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| is_valid_test_id(s))
            .map(ToString::to_string);
        let rendered = event
            .get("rendered")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|r| redact_secrets(trim_utf8(r, 2000)));
        out.push(PlaywrightFeedbackFailure {
            spec: spec.to_string(),
            line: line_num as usize,
            error: err_msg,
            locator,
            test_id,
            rendered,
            source_files: source_files.to_vec(),
        });
    }
    out
}

/// Configuration for [`feedback_process_source`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackProcessOptions {
    pub command: String,
    pub cwd: String,
    pub root: String,
    pub directory: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub foreground: bool,
}

const FEEDBACK_PROCESS_FN_SOURCE: &str = r#"function feedbackProcess(loadModule, config) {
  const fs = loadModule('node:fs');
  const cp = loadModule('node:child_process');
  const os = loadModule('node:os');
  const path = loadModule('node:path');
  const stopFile = path.join(config.directory, 'stop');
  const yielded = path.join(config.directory, 'yielded');
  const reasonPath = path.join(config.directory, 'yield-reason.json');
  let reason;
  const preemptedBy = (pid, kind) => { reason = { pid: Number(pid), kind }; return true; };
  const recordYield = () => { fs.writeFileSync(yielded, 'foreground'); if (reason) fs.writeFileSync(reasonPath, JSON.stringify(reason)); };
  if (!config.foreground) try { os.setPriority(0, 19); } catch (_) {}
  let child = undefined;
  let done = false;
  const owned = new Map();
  const rememberChildren = () => {
    if (!child?.pid || process.platform !== 'linux') return;
    const processes = new Map();
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        processes.set(Number(pid), { parent: Number(fields[1]), ticks: fields[19] });
      } catch (_) {}
    }
    for (const [pid, entry] of processes) {
      const seen = new Set();
      let ancestor = pid;
      while (ancestor > 1 && !seen.has(ancestor)) {
        const ticks = owned.get(ancestor);
        if (ancestor === child.pid || (ticks !== undefined && ticks === processes.get(ancestor)?.ticks)) {
          owned.set(pid, entry.ticks);
          break;
        }
        seen.add(ancestor);
        ancestor = processes.get(ancestor)?.parent ?? 0;
      }
    }
  };
  const stop = (fg = false) => {
    if (done) return;
    done = true;
    if (fg) recordYield();
    rememberChildren();
    for (const [pid, ticks] of [...owned].reverse()) {
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        if (stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === ticks) process.kill(pid, 'SIGKILL');
      } catch (_) {}
    }
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {} }
  };
  const ancestors = new Set();
  let parent = process.pid;
  while (parent > 1 && !ancestors.has(parent)) {
    ancestors.add(parent);
    try {
      const stat = fs.readFileSync('/proc/' + parent + '/stat', 'utf8');
      parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch (_) { break; }
  }
  const foreground = () => {
    if (config.foreground) return false;
    if (process.platform !== 'linux') return false;
    const project = fs.statSync(config.root);
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || ancestors.has(Number(pid))) continue;
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'Z' || Number(fields[2]) === child?.pid || owned.get(Number(pid)) === fields[19]) continue;
        const cwd = fs.readlinkSync('/proc/' + pid + '/cwd');
        if (cwd !== config.root && !cwd.startsWith(config.root + path.sep)) continue;
        const other = fs.statSync('/proc/' + pid + '/root' + config.root);
        if (other.dev !== project.dev || other.ino !== project.ino) continue;
        let environ = '';
        try { environ = fs.readFileSync('/proc/' + pid + '/environ', 'utf8'); } catch (_) {}
        if (environ.split('\0').some((entry) => entry.startsWith('MOL_TEST_FEEDBACK_EVENTS='))) continue;
        const argv = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean);
        const executable = path.basename(argv[0] || '');
        if (/^(?:npm|npx|pnpm|yarn|bun)(?: run)? (?:test(?::[\w-]+)?|build|deploy|install|ci|i|add)(?: |$)/.test(executable)) return preemptedBy(pid, 'package script');
        const native = argv.slice(0, 3).some((a) => /(?:^|\/)(?:@playwright\/test|playwright(?:-core)?)(?:\/|$)/.test(a));
        if (native || /^(?:playwright|fly|flyctl|vercel|netlify)$/.test(executable)) return preemptedBy(pid, native || executable === 'playwright' ? 'browser work' : 'deployment');
        if (argv.slice(1, 4).some((a) => a === 'deploy' || a === 'build')) return preemptedBy(pid, 'build/deploy');
        if (/^(?:npm|npx|pnpm|yarn|bun|corepack)(?:\.c?js)?$/.test(executable) || argv.some((a) => /\/(?:npm|npx)-cli\.js$/.test(a))) {
          if (argv.some((a) => /^(?:test(?::[\w-]+)?|e2e|build|deploy|install|ci|i|add)$/.test(a))) return preemptedBy(pid, 'test/build/deploy/install');
        }
      } catch (_) {}
    }
    return false;
  };
  if (fs.existsSync(stopFile) || foreground()) { recordYield(); process.exitCode = 125; return; }
  const lowPriority = 'if command -v ionice >/dev/null 2>&1; then ionice -c 3 -p $$ 2>/dev/null; fi; if command -v chrt >/dev/null 2>&1; then chrt --idle --pid 0 $$ 2>/dev/null; fi; if [ -w /proc/$$/oom_score_adj ]; then { echo 1000 > /proc/$$/oom_score_adj; } 2>/dev/null; fi; exec sh -c "$1"';
  child = cp.spawn('sh', config.foreground ? ['-c', config.command] : ['-c', lowPriority, 'feedback', config.command], { cwd: config.cwd, detached: true, stdio: 'inherit' });
  const watch = fs.watch(config.directory, () => { if (fs.existsSync(stopFile)) stop(); });
  const poll = setInterval(() => { rememberChildren(); if (foreground()) stop(true); }, 100);
  const terminate = () => stop();
  process.on('SIGINT', terminate);
  process.on('SIGTERM', terminate);
  process.on('exit', terminate);
  const ownedAlive = () => {
    if (process.platform !== 'linux') return false;
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'Z' || fields[0] === 'X') continue;
        if (owned.get(Number(pid)) === fields[19] || Number(fields[2]) === child?.pid) return true;
      } catch (_) {}
    }
    return false;
  };
  let finished = false;
  const finish = (code) => {
    if (finished) return;
    finished = true;
    stop();
    watch.close();
    clearInterval(poll);
    process.off('SIGINT', terminate);
    process.off('SIGTERM', terminate);
    process.off('exit', terminate);
    process.exitCode = code;
    const deadline = Date.now() + 10000;
    const settle = () => { if (ownedAlive() && Date.now() < deadline) setTimeout(settle, 20); };
    settle();
  };
  child.on('error', () => finish(1));
  child.on('close', (code) => finish(done ? 125 : (code ?? 1)));
  if (fs.existsSync(stopFile)) stop();
}"#;

/// Self-contained Node supervisor script for [`run_playwright_feedback`].
pub fn feedback_process_source(config: &FeedbackProcessOptions) -> String {
    let encoded = serde_json::to_string(config).unwrap_or_else(|_| "{}".to_string());
    format!("({FEEDBACK_PROCESS_FN_SOURCE})(require,{encoded});\n")
}

/// Reports whether `path` can alter markup, copy, styling, or local runner config.
pub fn is_playwright_feedback_source(path: &str) -> bool {
    FB_SOURCE_EXT_RE.is_match(path)
}

fn feedback_settled_clean(result: &PlaywrightFeedbackResult) -> bool {
    result.status == "passed" || result.status == "skipped"
}

fn feedback_runner_output(text: &str) -> String {
    text.split('\n')
        .filter(|line| {
            let trimmed = line.trim();
            !trimmed.is_empty() && !FB_NPM_NOTICE_RE.is_match(trimmed)
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn feedback_recorded_test_ids(text: &str) -> Vec<String> {
    if text.len() > 200_000 {
        return Vec::new();
    }
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    obj.get("failedTests")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| s.len() <= 200)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn feedback_failed_tests_record(ids: &[String]) -> Option<String> {
    let mut seen = HashSet::new();
    let mut distinct = Vec::new();
    for id in ids {
        if seen.insert(id.clone()) {
            distinct.push(id.clone());
        }
    }
    if distinct.is_empty() {
        return None;
    }
    serde_json::to_string(&json!({
        "status": "failed",
        "failedTests": distinct,
    }))
    .ok()
}

fn feedback_last_run_record(text: &str) -> Option<String> {
    feedback_failed_tests_record(&feedback_recorded_test_ids(text))
}

// ── Engine ───────────────────────────────────────────────────────────────────

use super::types::BoxFuture;

pub type FeedbackLoadFn = Arc<
    dyn Fn(CancellationToken) -> BoxFuture<'static, Result<FeedbackProject, String>> + Send + Sync,
>;

pub type FeedbackRunFn = Arc<
    dyn Fn(
            CancellationToken,
            FeedbackSpec,
            Vec<String>,
            usize,
            Arc<dyn Fn(PlaywrightFeedbackResult) + Send + Sync>,
            Option<String>,
        ) -> BoxFuture<'static, Result<PlaywrightFeedbackResult, String>>
        + Send
        + Sync,
>;

pub type FeedbackResultCallback = Arc<dyn Fn(PlaywrightFeedbackResult) + Send + Sync>;

/// Options configuring [`create_playwright_feedback`].
pub struct PlaywrightFeedbackOptions {
    pub load: FeedbackLoadFn,
    pub run: FeedbackRunFn,
    pub on_result: Option<FeedbackResultCallback>,
}

struct CheckFlight {
    notify: Arc<Notify>,
    outcome: Mutex<Option<Result<Vec<PlaywrightFeedbackResult>, String>>>,
}

struct FeedbackEngineState {
    revision: usize,
    stopped: bool,
    root: Option<String>,
    test_roots: Vec<String>,
    commands: HashMap<String, String>,
    failing: HashSet<String>,
    failing_order: Vec<String>,
    outcomes: HashMap<String, PlaywrightFeedbackResult>,
    failed_records: HashMap<String, String>,
    serial_groups: HashMap<String, Vec<Vec<String>>>,
    revision_sources: HashSet<String>,
    rev_source_order: Vec<String>,
    active_cancel: Option<CancellationToken>,
    checking: Option<Arc<CheckFlight>>,
}

impl FeedbackEngineState {
    fn new() -> Self {
        Self {
            revision: 0,
            stopped: false,
            root: None,
            test_roots: Vec::new(),
            commands: HashMap::new(),
            failing: HashSet::new(),
            failing_order: Vec::new(),
            outcomes: HashMap::new(),
            failed_records: HashMap::new(),
            serial_groups: HashMap::new(),
            revision_sources: HashSet::new(),
            rev_source_order: Vec::new(),
            active_cancel: None,
            checking: None,
        }
    }

    fn add_failing(&mut self, path: &str) {
        if self.failing.insert(path.to_string()) {
            self.failing_order.push(path.to_string());
        }
    }

    fn remove_failing(&mut self, path: &str) {
        if self.failing.remove(path) {
            self.failing_order.retain(|p| p != path);
        }
    }

    fn learn_groups(&mut self, path: &str, result: &PlaywrightFeedbackResult) {
        if !result.serial_groups.is_empty() {
            let known = self.serial_groups.get(path).cloned().unwrap_or_default();
            let merged = join_serial_groups(&known, &result.serial_groups);
            self.serial_groups.insert(path.to_string(), merged);
        }
    }

    fn grouped(&self, path: &str, ids: &[String]) -> Option<String> {
        let groups = self
            .serial_groups
            .get(path)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        feedback_failed_tests_record(&with_serial_groups(ids, groups))
    }

    fn remember(&mut self, path: &str, result: &PlaywrightFeedbackResult) {
        let rec = result
            .last_run
            .as_deref()
            .and_then(|lr| self.grouped(path, &feedback_recorded_test_ids(lr)));
        match rec {
            Some(r) => {
                self.failed_records.insert(path.to_string(), r);
            }
            None => {
                self.failed_records.remove(path);
            }
        }
    }

    fn remember_selection(&mut self, path: &str, result: &PlaywrightFeedbackResult) {
        let failed_now = result
            .last_run
            .as_deref()
            .map(feedback_recorded_test_ids)
            .unwrap_or_default();
        let passed_set: HashSet<&str> = result.passed_tests.iter().map(String::as_str).collect();
        if failed_now.is_empty() && passed_set.is_empty() {
            return;
        }
        let known = self.failed_records.get(path).cloned();
        let mut combined: Vec<String> = Vec::new();
        if let Some(ref k) = known {
            for id in feedback_recorded_test_ids(k) {
                if !passed_set.contains(id.as_str()) {
                    combined.push(id);
                }
            }
        }
        combined.extend(failed_now);
        match self.grouped(path, &combined) {
            Some(merged) => {
                self.add_failing(path);
                self.failed_records.insert(path.to_string(), merged);
            }
            None if known.is_some() => {
                self.remove_failing(path);
                self.failed_records.remove(path);
            }
            None => {}
        }
    }

    fn learn_project(&mut self, project: &FeedbackProject) {
        self.root = project.root.clone();
        self.test_roots = project
            .test_roots
            .iter()
            .map(|r| posix_normalize(r))
            .collect();
        for spec in &project.specs {
            let identity = serde_json::to_string(&[&spec.cwd, &spec.command]).unwrap_or_default();
            let prev = self.commands.insert(spec.path.clone(), identity.clone());
            if prev.is_some_and(|p| p != identity) {
                self.failed_records.remove(&spec.path);
                self.serial_groups.remove(&spec.path);
                self.outcomes.remove(&spec.path);
            }
        }
    }
}

/// Write-tracking, checkpoint-driven native Playwright feedback engine.
#[derive(Clone)]
pub struct PlaywrightFeedback {
    options: Arc<PlaywrightFeedbackOptions>,
    state: Arc<Mutex<FeedbackEngineState>>,
}

/// Creates a new [`PlaywrightFeedback`] engine.
pub fn create_playwright_feedback(options: PlaywrightFeedbackOptions) -> PlaywrightFeedback {
    PlaywrightFeedback {
        options: Arc::new(options),
        state: Arc::new(Mutex::new(FeedbackEngineState::new())),
    }
}

impl PlaywrightFeedback {
    /// Records edited source paths, bumps revision, invalidates cached outcomes, and cancels active checks.
    pub fn changed(&self, paths: &[String]) {
        if paths.is_empty() {
            return;
        }
        let cancel =
            {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.stopped {
                    return;
                }
                st.revision += 1;
                let mut invalidate_identities = false;
                for p in paths {
                    let abs = match st.root.as_deref() {
                        Some(root) if !root.is_empty() => posix_resolve(root, p),
                        _ => p.clone(),
                    };
                    if st.commands.contains_key(&abs) {
                        invalidate_identities = true;
                        break;
                    }
                    if st.test_roots.iter().any(|root| {
                        root == "/" || abs == *root || abs.starts_with(&format!("{root}/"))
                    }) {
                        invalidate_identities = true;
                        break;
                    }
                }
                if invalidate_identities {
                    st.failed_records.clear();
                    st.serial_groups.clear();
                }
                for p in paths {
                    if st.revision_sources.insert(p.clone()) {
                        st.rev_source_order.push(p.clone());
                    }
                }
                st.outcomes.clear();
                st.active_cancel.clone()
            };
        if let Some(token) = cancel {
            token.cancel();
        }
    }

    /// Returns currently known failing spec paths in discovery order.
    pub fn failing_specs(&self) -> Vec<String> {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.failing_order.clone()
    }

    /// Returns the current write revision counter.
    pub fn revision(&self) -> usize {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.revision
    }

    /// Records external checkpoint results produced at `at` revision.
    pub fn record(&self, results: &[PlaywrightFeedbackResult], at: usize) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.stopped || at != st.revision {
            return;
        }
        for result in results {
            if result.status != "failed" && !feedback_settled_clean(result) {
                continue;
            }
            st.learn_groups(&result.spec, result);
            if result.selection.is_none() {
                let mut copied = result.clone();
                copied.revision = st.revision;
                st.outcomes.insert(result.spec.clone(), copied);
            } else {
                st.outcomes.remove(&result.spec);
            }
            if result.selection.is_some() {
                st.remember_selection(&result.spec, result);
                if result.status == "failed" && result.last_run.is_none() {
                    st.add_failing(&result.spec);
                    st.failed_records.remove(&result.spec);
                }
            } else if result.status == "failed" {
                st.add_failing(&result.spec);
                st.remember(&result.spec, result);
            } else {
                st.remove_failing(&result.spec);
                st.failed_records.remove(&result.spec);
            }
        }
    }

    /// Stops the engine, cancels any in-flight check, and waits for it to settle.
    pub async fn close(&self) {
        let (cancel, flight) = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.stopped = true;
            (st.active_cancel.clone(), st.checking.clone())
        };
        if let Some(token) = cancel {
            token.cancel();
        }
        if let Some(flight) = flight {
            loop {
                if flight
                    .outcome
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .is_some()
                {
                    break;
                }
                flight.notify.notified().await;
            }
        }
    }

    /// Runs an explicit checkpoint against the current revision, coalescing concurrent callers.
    pub async fn check(
        &self,
        cancel: CancellationToken,
        options: PlaywrightFeedbackCheckOptions,
    ) -> Result<Vec<PlaywrightFeedbackResult>, String> {
        let failed_only = options.failed_only;
        enum CheckAction {
            Wait(Arc<CheckFlight>),
            Empty,
            Run(usize, CancellationToken, Arc<CheckFlight>),
        }
        let action = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = st.checking.clone() {
                CheckAction::Wait(existing)
            } else if st.stopped || (failed_only && st.failing.is_empty()) {
                CheckAction::Empty
            } else {
                let version = st.revision;
                let run_token = cancel.child_token();
                let flight = Arc::new(CheckFlight {
                    notify: Arc::new(Notify::new()),
                    outcome: Mutex::new(None),
                });
                st.checking = Some(flight.clone());
                st.active_cancel = Some(run_token.clone());
                CheckAction::Run(version, run_token, flight)
            }
        };
        let (version, run_token, flight) = match action {
            CheckAction::Wait(existing) => loop {
                if let Some(res) = existing
                    .outcome
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                {
                    return res;
                }
                existing.notify.notified().await;
            },
            CheckAction::Empty => return Ok(Vec::new()),
            CheckAction::Run(version, run_token, flight) => (version, run_token, flight),
        };

        let out = self
            .run_check_body(version, run_token.clone(), failed_only)
            .await;

        run_token.cancel();
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.active_cancel = None;
            st.checking = None;
        }
        {
            let mut slot = flight.outcome.lock().unwrap_or_else(|e| e.into_inner());
            *slot = Some(out.clone());
        }
        flight.notify.notify_waiters();
        out
    }

    async fn run_check_body(
        &self,
        version: usize,
        run_token: CancellationToken,
        failed_only: bool,
    ) -> Result<Vec<PlaywrightFeedbackResult>, String> {
        let is_aborted = || {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.stopped || run_token.is_cancelled() || version != st.revision
        };

        let project = match (self.options.load)(run_token.clone()).await {
            Ok(p) => p,
            Err(err) => {
                if is_aborted() {
                    return Ok(Vec::new());
                }
                return Err(err);
            }
        };
        if is_aborted() {
            return Ok(Vec::new());
        }

        let selected = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.learn_project(&project);
            let paths: Vec<String> = st
                .rev_source_order
                .iter()
                .map(|p| match project.root.as_deref() {
                    Some(root) if !root.is_empty() => posix_resolve(root, p),
                    _ => p.clone(),
                })
                .collect();
            let mut selected: Vec<SelectedFeedbackSpec> = select_feedback_specs(&project, &paths)
                .into_iter()
                .filter(|item| !failed_only || st.failing.contains(&item.spec.path))
                .collect();
            selected.sort_by_key(|item| {
                if st.failing.contains(&item.spec.path) {
                    0u8
                } else {
                    1u8
                }
            });
            selected
        };

        let noop_emit: Arc<dyn Fn(PlaywrightFeedbackResult) + Send + Sync> = Arc::new(|_| {});
        let mut results = Vec::new();
        for item in selected {
            if is_aborted() {
                break;
            }
            let spec = item.spec;
            let source_files = item.source_files;

            let (cached, record) = {
                let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                let cached = st.outcomes.get(&spec.path).cloned();
                let record = if failed_only {
                    st.failed_records.get(&spec.path).and_then(|stored| {
                        st.grouped(&spec.path, &feedback_recorded_test_ids(stored))
                    })
                } else {
                    None
                };
                (cached, record)
            };

            let mut result_opt = cached;
            let mut answered = false;

            if result_opt
                .as_ref()
                .is_none_or(|r| !feedback_settled_clean(r))
            {
                if let Some(rec) = record {
                    let known = match (self.options.run)(
                        run_token.clone(),
                        spec.clone(),
                        source_files.clone(),
                        version,
                        noop_emit.clone(),
                        Some(rec),
                    )
                    .await
                    {
                        Ok(k) => k,
                        Err(err) => {
                            if is_aborted() {
                                break;
                            }
                            return Err(err);
                        }
                    };
                    let aborted = {
                        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        st.learn_groups(&spec.path, &known);
                        st.stopped || run_token.is_cancelled() || version != st.revision
                    };
                    if aborted {
                        break;
                    }
                    if let Some(ref on_result) = self.options.on_result {
                        on_result(known.clone());
                    }
                    if known.selection.as_deref() == Some("last-failed") && known.status == "failed"
                    {
                        {
                            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                            st.add_failing(&spec.path);
                            st.remember(&spec.path, &known);
                        }
                        results.push(known);
                        continue;
                    }
                    if known.selection.as_deref() == Some("last-failed")
                        && feedback_settled_clean(&known)
                    {
                        {
                            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                            st.remove_failing(&spec.path);
                            st.failed_records.remove(&spec.path);
                        }
                        results.push(known);
                        continue;
                    }
                    if known.selection.as_deref() == Some("last-failed") {
                        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        st.failed_records.remove(&spec.path);
                    } else {
                        {
                            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                            st.outcomes.insert(spec.path.clone(), known.clone());
                        }
                        result_opt = Some(known);
                        answered = true;
                    }
                }
            }

            if result_opt.is_none()
                || (!answered
                    && result_opt
                        .as_ref()
                        .is_some_and(|r| !feedback_settled_clean(r)))
            {
                let res = match (self.options.run)(
                    run_token.clone(),
                    spec.clone(),
                    source_files.clone(),
                    version,
                    noop_emit.clone(),
                    None,
                )
                .await
                {
                    Ok(r) => r,
                    Err(err) => {
                        if is_aborted() {
                            break;
                        }
                        return Err(err);
                    }
                };
                let aborted = {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.learn_groups(&spec.path, &res);
                    let ab = st.stopped || run_token.is_cancelled() || version != st.revision;
                    if !ab {
                        st.outcomes.insert(spec.path.clone(), res.clone());
                    }
                    ab
                };
                if aborted {
                    break;
                }
                if let Some(ref on_result) = self.options.on_result {
                    on_result(res.clone());
                }
                result_opt = Some(res);
            }

            let Some(result) = result_opt else {
                continue;
            };
            let is_failed = result.status == "failed";
            let is_clean = feedback_settled_clean(&result);
            results.push(result.clone());
            if is_failed {
                {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.add_failing(&spec.path);
                    st.remember(&spec.path, &result);
                }
                if failed_only {
                    continue;
                }
            }
            if !is_clean {
                break;
            }
            {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.remove_failing(&spec.path);
                st.failed_records.remove(&spec.path);
            }
        }

        if is_aborted() {
            return Ok(Vec::new());
        }
        Ok(results)
    }
}

/// Reads source roots and supplied spec/helper paths in one backend round trip.
pub async fn read_feedback_sources(
    backend: &dyn ExecutionBackend,
    source_roots: &[String],
    suite_files: &[String],
) -> Vec<FeedbackSource> {
    if source_roots.is_empty() && suite_files.is_empty() {
        return Vec::new();
    }
    let mut all_paths = Vec::with_capacity(source_roots.len() + suite_files.len());
    all_paths.extend_from_slice(source_roots);
    all_paths.extend_from_slice(suite_files);
    let encoded_paths = serde_json::to_string(&all_paths).unwrap_or_else(|_| "[]".to_string());
    let program = format!(
        r#"const fs=require('node:fs'),p=require('node:path');const seen=new Set(),out=[];let bytes=0;
const read=f=>{{if(seen.has(f)||out.length>=1000||bytes>=4000000)return;seen.add(f);try{{const s=fs.lstatSync(f);if(s.isSymbolicLink())return;if(s.isDirectory()){{for(const n of fs.readdirSync(f))if(!['node_modules','.git','dist','build'].includes(n))read(p.join(f,n));}}else if(/\.[cm]?[jt]sx?$/.test(f)&&s.size<=250000){{const content=fs.readFileSync(f,'utf8');bytes+=content.length;out.push({{path:f,content}});}}}}catch{{}}}};
for(const f of {encoded_paths})read(f);process.stdout.write(JSON.stringify(out));"#
    );
    let Ok(res) = backend
        .run(
            &format!("node -e {}", shell_quote(&program)),
            Some(ExecOptions {
                cwd: None,
                timeout: Some(10_000),
                budget_ms: None,
            }),
        )
        .await
    else {
        return Vec::new();
    };
    if res.exit_code != 0 {
        return Vec::new();
    }
    serde_json::from_str(&res.stdout).unwrap_or_default()
}

/// Command builder callback for [`RunPlaywrightFeedbackOptions`].
pub type FeedbackCommandFn = Box<dyn Fn(&[String]) -> String + Send + Sync>;

/// Options configuring [`run_playwright_feedback`].
pub struct RunPlaywrightFeedbackOptions {
    pub command: FeedbackCommandFn,
    pub scratch_root: Option<String>,
    pub timeout_ms: Option<u64>,
    pub emit: Option<FeedbackResultCallback>,
    pub poll_ms: Option<u64>,
    pub foreground: bool,
    pub last_failed: Option<String>,
}

/// Runs one spec's native Playwright command with private reporter, JSON report, and
/// last-run tracking files under `backend`.
pub async fn run_playwright_feedback(
    backend: Arc<dyn ExecutionBackend>,
    spec: &FeedbackSpec,
    source_files: &[String],
    revision: usize,
    options: RunPlaywrightFeedbackOptions,
    cancel: CancellationToken,
) -> PlaywrightFeedbackResult {
    let started = Instant::now();
    let scratch_root = options.scratch_root.unwrap_or_else(|| {
        let base_tmp = if backend.host_fs() {
            std::env::temp_dir().to_string_lossy().into_owned()
        } else {
            "/tmp".to_string()
        };
        format!(
            "{}/molecule-playwright-feedback",
            base_tmp.trim_end_matches('/')
        )
    });
    let dir = format!("{}/{}", scratch_root.trim_end_matches('/'), Uuid::new_v4());
    let report_path = format!("{dir}/report.json");
    let reporter_path = format!("{dir}/feedback-reporter.cjs");
    let events_path = format!("{dir}/failures.jsonl");
    let last_run_path = format!("{dir}/last-run.json");
    let known = options
        .last_failed
        .as_deref()
        .and_then(feedback_last_run_record);
    let timeout_ms = options.timeout_ms.filter(|&t| t > 0).unwrap_or(120_000);
    let selection = known.as_ref().map(|_| "last-failed".to_string());

    let make_base = || PlaywrightFeedbackResult {
        spec: spec.path.clone(),
        revision,
        duration_ms: started.elapsed().as_millis() as i64,
        status: String::new(),
        failures: Vec::new(),
        native_stats: None,
        reason: None,
        tests: Vec::new(),
        selected_tests: None,
        last_run: None,
        passed_tests: Vec::new(),
        serial_groups: Vec::new(),
        selection: selection.clone(),
    };

    let unavailable = |reason: String| {
        let mut r = make_base();
        r.status = "unavailable".to_string();
        r.reason = Some(reason);
        r
    };

    let mut flags = vec![
        format!(
            "--reporter={}",
            shell_quote(&format!("{reporter_path},json"))
        ),
        "--workers=1".to_string(),
        "--retries=0".to_string(),
        format!("--global-timeout={timeout_ms}"),
        format!("--output={}", shell_quote(&format!("{dir}/results"))),
    ];
    if options.foreground && known.is_none() {
        flags.push("--max-failures=1".to_string());
    }
    if known.is_some() {
        flags.push("--last-failed".to_string());
    }
    let native_cmd = (options.command)(&flags);
    let run_script_path = format!("{dir}/run.cjs");
    let command = format!(
        "export MOL_TEST_INTERNAL=1 PLAYWRIGHT_JSON_OUTPUT_FILE={} PLAYWRIGHT_LAST_RUN_OUTPUT_FILE={} MOL_TEST_FEEDBACK_EVENTS={}; node {}",
        shell_quote(&report_path),
        shell_quote(&last_run_path),
        shell_quote(&events_path),
        shell_quote(&run_script_path)
    );

    async fn cleanup_dir(b: &Arc<dyn ExecutionBackend>, d: &str) {
        let dir_json = serde_json::to_string(d).unwrap_or_else(|_| "\"\"".to_string());
        let rm_cmd = format!(
            "node -e {}",
            shell_quote(&format!(
                "require('node:fs').rmSync({dir_json},{{recursive:true,force:true}})"
            ))
        );
        let _ = b
            .run(
                &rm_cmd,
                Some(ExecOptions {
                    cwd: None,
                    timeout: Some(5_000),
                    budget_ms: None,
                }),
            )
            .await;
    }

    if cancel.is_cancelled() {
        let mut r = make_base();
        r.status = "cancelled".to_string();
        r.reason = Some("cancelled by host".to_string());
        return r;
    }

    let dir_json = serde_json::to_string(&dir).unwrap_or_else(|_| "\"\"".to_string());
    let _ = backend
        .run(
            &format!(
                "node -e {}",
                shell_quote(&format!(
                    "require('node:fs').mkdirSync({dir_json},{{recursive:true,mode:0o700}})"
                ))
            ),
            Some(ExecOptions {
                cwd: None,
                timeout: Some(5_000),
                budget_ms: None,
            }),
        )
        .await;

    if let Err(err) = backend
        .write_file(&reporter_path, feedback_reporter_source())
        .await
    {
        cleanup_dir(&backend, &dir).await;
        if cancel.is_cancelled() {
            let mut r = make_base();
            r.status = "cancelled".to_string();
            r.reason = Some("cancelled by host".to_string());
            return r;
        }
        return unavailable(redact_secrets(&err));
    }
    if let Some(ref k) = known {
        if let Err(err) = backend.write_file(&last_run_path, k).await {
            cleanup_dir(&backend, &dir).await;
            if cancel.is_cancelled() {
                let mut r = make_base();
                r.status = "cancelled".to_string();
                r.reason = Some("cancelled by host".to_string());
                return r;
            }
            return unavailable(redact_secrets(&err));
        }
    }
    let proc_src = feedback_process_source(&FeedbackProcessOptions {
        command: native_cmd,
        cwd: spec.cwd.clone(),
        root: backend.project_root().to_string(),
        directory: dir.clone(),
        foreground: options.foreground,
    });
    if let Err(err) = backend.write_file(&run_script_path, &proc_src).await {
        cleanup_dir(&backend, &dir).await;
        if cancel.is_cancelled() {
            let mut r = make_base();
            r.status = "cancelled".to_string();
            r.reason = Some("cancelled by host".to_string());
            return r;
        }
        return unavailable(redact_secrets(&err));
    }

    let dispatched_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);

    // Watch cancellation and touch the stop file so run.cjs kills its child cleanly.
    let stop_watch = CancellationToken::new();
    let stop_task = {
        let cancel_clone = cancel.clone();
        let watch_clone = stop_watch.clone();
        let backend_clone = backend.clone();
        let stop_path = format!("{dir}/stop");
        tokio::spawn(async move {
            tokio::select! {
                _ = cancel_clone.cancelled() => {
                    let _ = backend_clone.write_file(&stop_path, "").await;
                }
                _ = watch_clone.cancelled() => {}
            }
        })
    };

    // Shared event accumulator (for optional live polling + final read).
    struct EventState {
        emitted: HashSet<String>,
        native_failures: HashMap<String, PlaywrightFeedbackFailure>,
        native_failure_order: Vec<String>,
        failed_ids: HashSet<String>,
        failed_id_order: Vec<String>,
        passed_ids: HashSet<String>,
        passed_id_order: Vec<String>,
        selected_ids: Option<Vec<String>>,
        test_results: HashMap<String, FeedbackTestOutcome>,
        test_result_order: Vec<String>,
        serial: Vec<Vec<String>>,
    }
    let event_state = Arc::new(Mutex::new(EventState {
        emitted: HashSet::new(),
        native_failures: HashMap::new(),
        native_failure_order: Vec::new(),
        failed_ids: HashSet::new(),
        failed_id_order: Vec::new(),
        passed_ids: HashSet::new(),
        passed_id_order: Vec::new(),
        selected_ids: None,
        test_results: HashMap::new(),
        test_result_order: Vec::new(),
        serial: Vec::new(),
    }));

    let read_events = {
        let backend_c = backend.clone();
        let events_p = events_path.clone();
        let sources_c = source_files.to_vec();
        let state_c = event_state.clone();
        let emit_c = options.emit.clone();
        let cancel_c = cancel.clone();
        let spec_path_c = spec.path.clone();
        let selection_c = selection.clone();
        move || {
            let backend_c = backend_c.clone();
            let events_p = events_p.clone();
            let sources_c = sources_c.clone();
            let state_c = state_c.clone();
            let emit_c = emit_c.clone();
            let cancel_c = cancel_c.clone();
            let spec_path_c = spec_path_c.clone();
            let selection_c = selection_c.clone();
            async move {
                let Ok(text) = backend_c.read_file(&events_p).await else {
                    return;
                };
                let ended = native_test_outcomes(&text);
                let failures = native_feedback_failures(&text, &sources_c);
                let to_emit: Vec<PlaywrightFeedbackResult> = {
                    let mut st = state_c.lock().unwrap_or_else(|e| e.into_inner());
                    let mut fresh_tests = Vec::new();
                    for t in ended.tests {
                        let outcome = FeedbackTestOutcome {
                            id: t.id.clone(),
                            status: t.status,
                            revision: None,
                            started_after: dispatched_ms + t.started_after_ms,
                        };
                        if !st.test_results.contains_key(&t.id) {
                            fresh_tests.push(outcome.clone());
                            st.test_result_order.push(t.id.clone());
                        }
                        st.test_results.insert(t.id, outcome);
                    }
                    for id in ended.failed {
                        if st.failed_ids.insert(id.clone()) {
                            st.failed_id_order.push(id);
                        }
                    }
                    for id in ended.passed {
                        if st.passed_ids.insert(id.clone()) {
                            st.passed_id_order.push(id);
                        }
                    }
                    if let Some(sel) = ended.selected {
                        st.selected_ids = Some(sel);
                        st.serial = ended.serial;
                    }
                    let mut batch = Vec::new();
                    for failure in failures {
                        let identity = serde_json::to_string(&failure).unwrap_or_default();
                        if !st.native_failures.contains_key(&identity) {
                            st.native_failure_order.push(identity.clone());
                        }
                        st.native_failures.insert(identity.clone(), failure.clone());
                        if !st.emitted.insert(identity) {
                            continue;
                        }
                        if !cancel_c.is_cancelled() && emit_c.is_some() {
                            batch.push(PlaywrightFeedbackResult {
                                spec: spec_path_c.clone(),
                                revision,
                                duration_ms: started.elapsed().as_millis() as i64,
                                status: "failed".to_string(),
                                failures: vec![failure],
                                native_stats: None,
                                reason: None,
                                tests: fresh_tests.clone(),
                                selected_tests: st.selected_ids.clone(),
                                last_run: None,
                                passed_tests: Vec::new(),
                                serial_groups: Vec::new(),
                                selection: selection_c.clone(),
                            });
                        }
                    }
                    batch
                };
                if let Some(ref emit_fn) = emit_c {
                    for ev in to_emit {
                        emit_fn(ev);
                    }
                }
            }
        }
    };

    let poll_stop = CancellationToken::new();
    let poll_handle = if options.emit.is_some() {
        let poll_ms = options.poll_ms.filter(|&p| p > 0).unwrap_or(1000);
        let poll_stop_c = poll_stop.clone();
        let read_fn = read_events.clone();
        Some(tokio::spawn(async move {
            read_fn().await;
            let mut interval = tokio::time::interval(Duration::from_millis(poll_ms));
            interval.tick().await;
            loop {
                tokio::select! {
                    _ = poll_stop_c.cancelled() => break,
                    _ = interval.tick() => read_fn().await,
                }
            }
        }))
    } else {
        None
    };

    let run_res = backend
        .run(
            &command,
            Some(ExecOptions {
                cwd: Some(spec.cwd.clone()),
                timeout: Some(timeout_ms + 10_000),
                budget_ms: Some(timeout_ms + 5_000),
            }),
        )
        .await;

    poll_stop.cancel();
    if let Some(h) = poll_handle {
        let _ = h.await;
    }
    stop_watch.cancel();
    let _ = stop_task.await;

    let apply_groups = |r: &mut PlaywrightFeedbackResult| {
        let st = event_state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.serial.is_empty() {
            r.serial_groups = st.serial.clone();
        }
        r.tests = st
            .test_result_order
            .iter()
            .filter_map(|id| st.test_results.get(id).cloned())
            .collect();
        r.selected_tests = st.selected_ids.clone();
    };

    let grouped_ids = |ids: &[String]| -> Option<String> {
        let serial = {
            let st = event_state.lock().unwrap_or_else(|e| e.into_inner());
            st.serial.clone()
        };
        feedback_failed_tests_record(&with_serial_groups(ids, &serial))
    };

    let finish_early = |yield_reason: Option<String>| {
        let mut r = make_base();
        r.status = "cancelled".to_string();
        r.reason = if cancel.is_cancelled() {
            Some("cancelled by host".to_string())
        } else {
            yield_reason
        };
        let (f_ids, p_ids) = {
            let st = event_state.lock().unwrap_or_else(|e| e.into_inner());
            (st.failed_id_order.clone(), st.passed_id_order.clone())
        };
        r.last_run = grouped_ids(&f_ids);
        if !p_ids.is_empty() {
            r.passed_tests = p_ids;
        }
        apply_groups(&mut r);
        r
    };

    if cancel.is_cancelled() {
        read_events().await;
        let out = finish_early(None);
        cleanup_dir(&backend, &dir).await;
        return out;
    }

    let run_res = match run_res {
        Ok(r) => r,
        Err(err) => {
            cleanup_dir(&backend, &dir).await;
            return unavailable(redact_secrets(&err));
        }
    };

    if let Ok(yielded_text) = backend.read_file(&format!("{dir}/yielded")).await {
        if yielded_text == "foreground" {
            let mut yield_reason = None;
            if let Ok(reason_text) = backend.read_file(&format!("{dir}/yield-reason.json")).await {
                if let Ok(val) = serde_json::from_str::<Value>(&reason_text) {
                    if let (Some(pid), Some(kind)) = (
                        val.get("pid").and_then(Value::as_f64),
                        val.get("kind").and_then(Value::as_str),
                    ) {
                        yield_reason = Some(format!("yielded to {kind} (pid {})", pid as i64));
                    }
                }
            }
            read_events().await;
            let out = finish_early(yield_reason);
            cleanup_dir(&backend, &dir).await;
            return out;
        }
    }

    read_events().await;

    let last_run = match backend.read_file(&last_run_path).await {
        Ok(lr_text) => grouped_ids(&feedback_recorded_test_ids(&lr_text)),
        Err(_) => None,
    };

    let attach_record = |r: &mut PlaywrightFeedbackResult| {
        if let Some(ref lr) = last_run {
            r.last_run = Some(lr.clone());
        }
        let p_ids = {
            let st = event_state.lock().unwrap_or_else(|e| e.into_inner());
            st.passed_id_order.clone()
        };
        if known.is_some() && !p_ids.is_empty() {
            r.passed_tests = p_ids;
        }
        apply_groups(r);
    };

    let collect_failures = || -> Vec<PlaywrightFeedbackFailure> {
        let st = event_state.lock().unwrap_or_else(|e| e.into_inner());
        st.native_failure_order
            .iter()
            .filter_map(|k| st.native_failures.get(k).cloned())
            .collect()
    };

    let report_text = match backend.read_file(&report_path).await {
        Ok(t) => t,
        Err(_) => {
            let failures = collect_failures();
            cleanup_dir(&backend, &dir).await;
            if !failures.is_empty() {
                let mut r = make_base();
                attach_record(&mut r);
                r.failures = failures;
                r.status = "failed".to_string();
                return r;
            }
            let raw_out = if !run_res.stderr.is_empty() {
                &run_res.stderr
            } else {
                &run_res.stdout
            };
            let trimmed = trim_utf8(raw_out.trim(), 2000);
            return unavailable(format!(
                "the native runner produced no JSON report: {}",
                redact_secrets(trimmed)
            ));
        }
    };

    cleanup_dir(&backend, &dir).await;

    let report = summarize_playwright_report(&report_text, &report_path, Some(&redact_secrets));
    let failures = collect_failures();
    if !failures.is_empty() {
        let mut r = make_base();
        attach_record(&mut r);
        r.failures = failures;
        r.native_stats = report.stats;
        r.status = "failed".to_string();
        return r;
    }

    if let Some(stats) = report.stats {
        if report.status == PlaywrightReportStatus::Complete
            && run_res.exit_code == 0
            && stats.expected + stats.unexpected + stats.flaky == 0.0
            && stats.skipped > 0.0
        {
            let mut r = make_base();
            attach_record(&mut r);
            r.native_stats = Some(stats);
            r.status = "skipped".to_string();
            r.reason = Some(format!(
                "every selected test skipped itself ({} skipped)",
                stats.skipped
            ));
            return r;
        }
    }

    let executed_any = report
        .stats
        .is_some_and(|s| s.expected + s.unexpected + s.flaky > 0.0);
    if report.status != PlaywrightReportStatus::Complete || !executed_any {
        let mut msgs: Vec<String> = Vec::new();
        if let Ok(Value::Object(raw_rep)) = serde_json::from_str::<Value>(&report_text) {
            if let Some(errs) = raw_rep.get("errors").and_then(Value::as_array) {
                for e in errs {
                    if let Some(m) = e.get("message").and_then(Value::as_str) {
                        msgs.push(m.to_string());
                    }
                }
            }
        }
        let mut detail = msgs.join("\n");
        if detail.is_empty() {
            detail = report.reason.unwrap_or_default();
        }
        if detail.is_empty() {
            detail = feedback_runner_output(&run_res.stderr);
        }
        if detail.is_empty() {
            detail = match report.stats {
                Some(st) => format!(
                    "the runner executed no test ({} skipped, exit code {})",
                    st.skipped, run_res.exit_code
                ),
                None => "zero executed tests".to_string(),
            };
        }
        let detail = trim_utf8(&detail, 2000);
        let mut r = unavailable(format!(
            "the native runner did not complete every selected test: {}",
            redact_secrets(detail)
        ));
        r.native_stats = report.stats;
        return r;
    }

    let stats = report.stats.unwrap();
    if run_res.exit_code != 0 || stats.unexpected != 0.0 || stats.flaky != 0.0 {
        return unavailable("the native run failed outside a locator assertion".to_string());
    }

    let mut r = make_base();
    attach_record(&mut r);
    r.native_stats = Some(stats);
    r.status = "passed".to_string();
    r
}
