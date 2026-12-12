//! Playwright `trace.zip` artifact parsing, request/failure diagnosis, and diagnosis trace config rewriting.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::LazyLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use super::command_plan::logical_command_text;
use super::command_position::{located_command_segments, statement_argument_end};
use super::redact_secrets;
use super::request_test_exclusions::escape_regex_literal;
use super::source_code::code_with_module_specifiers;
use super::suite_overlap::{
    DiagnosisRunContext, is_diagnosis_run, playwright_command_target, suite_run_directory,
};
use super::types::{DirEntry, DirEntryType, ExecutionBackend};
use super::utilities::is_playwright_run_command;

pub const MAX_TRACE_ARTIFACTS: usize = 12;
pub const MAX_TRACED_REQUESTS: usize = 6;
pub const MAX_TRACED_CONSOLE: usize = 4;
pub const MAX_TRACED_ACTIONS: usize = 40;
pub const MAX_TRACED_BODY_CHARS: usize = 300;
pub const MAX_TRACE_NOTE_TESTS: usize = 5;
pub const MAX_TRACE_NOTE_REQUESTS: usize = 4;
pub const TRACE_NOTE_LOOP_REPEATS: usize = 20;
pub const TRACE_NOTE_URL_CHARS: usize = 96;
pub const TRACE_NOTE_SENT_CHARS: usize = 160;
pub const TRACE_NOTE_GOT_CHARS: usize = 120;
pub const TRACE_NOTE_LEAD_GOT_CHARS: usize = 200;
pub const DIAGNOSIS_TRACE_FLAG: &str = "--trace=retain-on-failure";

pub(crate) const MAX_TRACED_WEBSOCKET_CHARS: usize = 600;
pub(crate) const MAX_COUNT_MATCHES: usize = 6;
pub(crate) const MAX_COUNT_TEXT_CHARS: usize = 90;
pub(crate) const MAX_COUNT_PATH_DEPTH: usize = 4;
const TRACE_NOTE_FAILURE_CHARS: usize = 120;
const RECURRENCE_LINE_WINDOW: usize = 40;
const DEFAULT_API_PREFIX: &str = "/api";
const TRACE_CONFIG_READ_BUDGET: usize = 6;
const TRACE_IMPORT_READ_BUDGET: usize = 6;

/// One request a traced page made, as `*.network` records it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceRequest {
    pub method: String,
    pub path: String,
    pub status: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub got: Option<String>,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<f64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sent_authorization: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorization: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sent_cookie: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_id: Option<String>,
}

/// Test's last user action before the failing assertion and the requests it caused.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceLastAction {
    pub api: String,
    pub start: f64,
    pub end: Option<f64>,
    pub requests: Vec<TraceRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_after: Option<String>,
}

/// One timed action the traced page performed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceAction {
    pub api: String,
    pub start: f64,
    pub end: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selector: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

/// App requests recorded by another browser context opened by the test.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceContextEvidence {
    pub context: String,
    pub requests: Vec<TraceRequest>,
}

/// Text a failing assertion waited for that a same-page API response carried.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceMissingText {
    pub text: String,
    pub method: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dropped: bool,
}

/// Write response boolean contradicted by a later GET of the same resource.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceReadContradiction {
    pub field: String,
    pub write_value: bool,
    pub read_value: bool,
    pub write: TraceRequest,
    pub read: TraceRequest,
}

/// Lone `<img>` child inside an element Playwright reported as hidden.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceHiddenBoxImage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub src: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub class_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt: Option<String>,
}

/// Resolved visibility failure whose box is empty or hidden.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceHiddenBox {
    pub locator: String,
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<TraceHiddenBoxImage>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub empty: bool,
}

/// One element matched by a failing locator count assertion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceCountMatch {
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub in_form: bool,
}

/// Failing locator count assertion and its matched snapshot elements.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceCountMismatch {
    pub locator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selector: Option<String>,
    pub expected: usize,
    pub received: usize,
    pub source: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub matched: Vec<TraceCountMatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_total: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unreadable: Option<String>,
}

/// One method+path sent repeatedly by a test's page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceRequestRepeat {
    pub method: String,
    pub path: String,
    pub count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<i32>,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ms: Option<f64>,
}

/// One slowest successful response recorded inside a whole-test timeout.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceTimeoutTimingSlowest {
    pub method: String,
    pub path: String,
    pub status: i32,
    pub wait_ms: f64,
    pub total_ms: f64,
}

/// Browser response wait attribution for a whole-test timeout.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceTimeoutTiming {
    pub budget_ms: f64,
    pub response_wait_ms: f64,
    pub slowest: Vec<TraceTimeoutTimingSlowest>,
}

/// Parsed evidence from one Playwright `trace.zip`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceArtifact {
    pub spec: String,
    pub line: usize,
    pub requests: Vec<TraceRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_timing: Option<TraceTimeoutTiming>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead: Option<TraceRequest>,
    pub console: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_action: Option<TraceLastAction>,
    pub actions: Vec<TraceAction>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unattributed: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub other_contexts: Vec<TraceContextEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing_text: Option<TraceMissingText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_contradiction: Option<TraceReadContradiction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden_box: Option<TraceHiddenBox>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count_mismatch: Option<TraceCountMismatch>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repeated: Vec<TraceRequestRepeat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
}

/// Runner's own report for one failing test.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceRunFailure {
    pub spec: String,
    pub line: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_ms: Option<f64>,
}

/// Maps an app request method+path to the source file sending it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceCallSite {
    pub method: String,
    pub path: String,
    pub file: String,
}

/// Runner's own report supplied alongside parsed traces.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceRunReport {
    #[serde(default)]
    pub failures: Vec<TraceRunFailure>,
    #[serde(default)]
    pub production_build_advised: bool,
    #[serde(default)]
    pub auth_endpoints: Vec<String>,
    #[serde(default)]
    pub call_sites: Vec<TraceCallSite>,
}

/// Result of [`diagnosis_trace_command`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosisTraceRewrite {
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change: Option<String>,
}

static RE_WHITESPACE_COLLAPSE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("valid regex"));
static RE_WRAPPED_DATA_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^\{\s*"data"\s*:"#).expect("valid regex"));
static RE_STATIC_ASSET_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^/(?:sw|service-worker)\.js(?:[?#]|$)|/manifest\.webmanifest(?:[?#]|$)|/favicon[^/]*(?:[?#]|$)|/fonts?/")
        .expect("valid regex")
});
static RE_SHELL_FILE_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^/workbox-[^/]*\.js(?:[?#]|$)|^/icons/|^/(?:apple-touch-icon|og-image|splash)[^/]*(?:[?#]|$)")
        .expect("valid regex")
});
static RE_STATIC_ASSET_DIR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/(?:assets|@vite|__mol)/").expect("valid regex"));
static RE_REQUEST_CANCELLED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:net::ERR_ABORTED|NS_BINDING_ABORTED|AbortError)\b|^(?:aborted|cancelled|canceled)$")
        .expect("valid regex")
});
static RE_SPLIT_LOCATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.*):(\d+)$").expect("valid regex"));
static RE_NETWORK_ERROR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bnet::ERR_[A-Z0-9_]+\b").expect("valid regex"));
static RE_ONE_SEGMENT_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/[^/]+$").expect("valid regex"));
static RE_ABSOLUTE_URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://").expect("valid regex"));
static RE_HOST_PORT_TARGET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9.-]+(?::\d+)?$").expect("valid regex"));
static RE_CRED_EXCHANGE_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|/)(?:login|log-in|signin|sign-in|register|signup|sign-up|token)(?:/|$)")
        .expect("valid regex")
});
static RE_CRED_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)"(?:password|credentials|grant_type|refresh_token)"\s*:"#)
        .expect("valid regex")
});
static RE_CRED_IDENTITY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)"(?:email|username)"\s*:"#).expect("valid regex"));
static RE_CRED_GRANT_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)"(?:credentials|grant_type|refresh_token)"\s*:"#).expect("valid regex")
});
static RE_NAVIGATION_ACTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(?:goto|reload|goBack|goForward)$").expect("valid regex"));
static RE_GOTO_ACTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.goto$").expect("valid regex"));
static RE_LOGOUT_PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)/(?:users/)?logout$").expect("valid regex"));
static RE_FIELD_NAME_DOUBLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\[\s*name\s*=\s*"([^"]*)"\s*\]"#).expect("valid regex"));
static RE_FIELD_NAME_SINGLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[\s*name\s*=\s*'([^']*)'\s*\]").expect("valid regex"));
static RE_FIELD_NAME_BARE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[\s*name\s*=\s*([^\s\]]+)\s*\]").expect("valid regex"));
static RE_WRITE_HTTP_METHOD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:POST|PUT|PATCH)$").expect("valid regex"));
static RE_FONT_DECODE_FAILURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)Failed to decode downloaded font:\s*(\S+)\s*\|\s*OTS parsing error:\s*(.+?)\s*$",
    )
    .expect("valid regex")
});
static RE_INVALID_SFNT_VERSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)invalid sfntVersion:\s*(\d+)").expect("valid regex"));
static RE_IMAGE_SIZE_RULE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|;)\s*(?:width|height|max-width|max-height)\s*:").expect("valid regex")
});
static RE_HIDING_RULE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)").expect("valid regex")
});
static RE_TRACE_SETTING_RAW: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"trace:\s*(?:\{[^{}]*?mode:\s*)?['"]?(on-first-retry|on-all-retries|retain-on-failure|on|off)"#)
        .expect("valid regex")
});
static RE_TRACE_KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"trace:").expect("valid regex"));
static RE_PW_VALUE_FLAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:--config|-c|--grep|-g|--grep-invert|-G|--reporter|--project|--output|--timeout|--repeat-each|--browser|--trace|--retries|--workers|--global-timeout|--max-failures|--update-source-method)$")
        .expect("valid regex")
});
static RE_PW_TEST_SEGMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^playwright\s+test\b").expect("valid regex"));
static RE_IMPORT_EXPORT_FROM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\b(import|export)\s+([^;'"`]*?)\bfrom\s*(['"])([^'"\n]+)(['"])"#)
        .expect("valid regex")
});
static RE_REQUIRE_IMPORT_CALL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\b(?:require|import)\s*\(\s*(['"])(\.\.?/[^'"\n]+)(['"])\s*\)"#)
        .expect("valid regex")
});
static RE_BARE_RELATIVE_IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\bimport\s*(['"])(\.\.?/[^'"\n]+)(['"])"#).expect("valid regex")
});
static RE_VAR_REQUIRE_IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\b(?:const|let|var)\s+([\w$]+)\s*=\s*\(?\s*(?:await\s+)?(?:require|import)\s*\(\s*(['"])([^'"\n]+)(['"])"#)
        .expect("valid regex")
});
static RE_IDENT_TOKENS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\w$]+").expect("valid regex"));
static RE_MODULE_EXT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.[cm]?[jt]sx?$").expect("valid regex"));

const STATIC_ASSET_TYPES: &[&str] = &["font", "image", "stylesheet", "script", "manifest"];
const NAVIGATION_OPERATIONS: &[&str] = &["goto", "waitForURL", "waitForLoadState", "reload"];
const PLAYWRIGHT_CONFIG_NAMES: &[&str] = &[
    "playwright.config.ts",
    "playwright.config.js",
    "playwright.config.mts",
    "playwright.config.mjs",
    "playwright.config.cts",
    "playwright.config.cjs",
];

fn json_float(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|f| f.is_finite()),
        _ => None,
    }
}

fn json_strict_float(v: Option<&Value>) -> Option<f64> {
    v?.as_f64().filter(|f| f.is_finite())
}

fn json_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn opt_non_empty_str(obj: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn parse_trace_request(value: Option<&Value>) -> Option<TraceRequest> {
    let r = value?.as_object()?;
    let status = json_float(r.get("status")).unwrap_or(0.0) as i32;
    Some(TraceRequest {
        method: json_string(r.get("method")),
        path: json_string(r.get("path")),
        status,
        failure: opt_non_empty_str(r, "failure"),
        sent: opt_non_empty_str(r, "sent"),
        got: opt_non_empty_str(r, "got"),
        resource_type: opt_non_empty_str(r, "type"),
        started_at: json_float(r.get("startedAt")),
        sent_authorization: r
            .get("sentAuthorization")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        authorization: opt_non_empty_str(r, "authorization"),
        sent_cookie: r
            .get("sentCookie")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        context: opt_non_empty_str(r, "context"),
        page_id: opt_non_empty_str(r, "pageId"),
    })
}

fn parse_timeout_timing(value: Option<&Value>) -> Option<TraceTimeoutTiming> {
    let r = value?.as_object()?;
    let budget_ms = json_strict_float(r.get("budgetMs"))?;
    let response_wait_ms = json_strict_float(r.get("responseWaitMs"))?;
    if budget_ms <= 0.0 || response_wait_ms < budget_ms * 0.5 || response_wait_ms > budget_ms {
        return None;
    }
    let raw_slowest = r.get("slowest").and_then(Value::as_array)?;
    if raw_slowest.is_empty() || raw_slowest.len() > 3 {
        return None;
    }
    let mut slowest = Vec::with_capacity(raw_slowest.len());
    let mut any_one_second = false;
    for entry in raw_slowest {
        let m = entry.as_object()?;
        let method = m.get("method").and_then(Value::as_str)?;
        let path = m.get("path").and_then(Value::as_str)?;
        let status_f = json_strict_float(m.get("status"))?;
        let wait_ms = json_strict_float(m.get("waitMs"))?;
        let total_ms = json_strict_float(m.get("totalMs"))?;
        if !(200.0..400.0).contains(&status_f)
            || wait_ms < 0.0
            || total_ms < wait_ms
            || total_ms > budget_ms + 1.0
        {
            return None;
        }
        if wait_ms >= 1000.0 {
            any_one_second = true;
        }
        slowest.push(TraceTimeoutTimingSlowest {
            method: method.to_string(),
            path: path.to_string(),
            status: status_f as i32,
            wait_ms,
            total_ms,
        });
    }
    any_one_second.then_some(TraceTimeoutTiming {
        budget_ms,
        response_wait_ms,
        slowest,
    })
}

fn parse_missing_text(value: Option<&Value>) -> Option<TraceMissingText> {
    let raw = value?.as_object()?;
    Some(TraceMissingText {
        text: opt_non_empty_str(raw, "text")?,
        method: opt_non_empty_str(raw, "method")?,
        path: opt_non_empty_str(raw, "path")?,
        dropped: raw.get("dropped").and_then(Value::as_bool).unwrap_or(false),
    })
}

fn parse_read_contradiction(value: Option<&Value>) -> Option<TraceReadContradiction> {
    let raw = value?.as_object()?;
    Some(TraceReadContradiction {
        field: opt_non_empty_str(raw, "field")?,
        write_value: raw.get("writeValue").and_then(Value::as_bool)?,
        read_value: raw.get("readValue").and_then(Value::as_bool)?,
        write: parse_trace_request(raw.get("write"))?,
        read: parse_trace_request(raw.get("read"))?,
    })
}

fn parse_hidden_box(value: Option<&Value>) -> Option<TraceHiddenBox> {
    let raw = value?.as_object()?;
    let image = raw
        .get("image")
        .and_then(Value::as_object)
        .map(|img| TraceHiddenBoxImage {
            src: opt_non_empty_str(img, "src"),
            width: opt_non_empty_str(img, "width"),
            height: opt_non_empty_str(img, "height"),
            style: opt_non_empty_str(img, "style"),
            class_name: opt_non_empty_str(img, "className"),
            alt: opt_non_empty_str(img, "alt"),
        });
    Some(TraceHiddenBox {
        locator: opt_non_empty_str(raw, "locator")?,
        tag: opt_non_empty_str(raw, "tag")?,
        style: opt_non_empty_str(raw, "style"),
        image,
        empty: raw.get("empty").and_then(Value::as_bool).unwrap_or(false),
    })
}

fn parse_count_mismatch(value: Option<&Value>) -> Option<TraceCountMismatch> {
    let raw = value?.as_object()?;
    let locator = opt_non_empty_str(raw, "locator")?;
    let expected = json_strict_float(raw.get("expected"))? as usize;
    let received = json_strict_float(raw.get("received"))? as usize;
    let source = raw.get("source").and_then(Value::as_str)?;
    if source != "assertion" && source != "locator-count" {
        return None;
    }
    let matched: Vec<TraceCountMatch> = raw
        .get("matched")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    let m = e.as_object()?;
                    Some(TraceCountMatch {
                        tag: opt_non_empty_str(m, "tag")?,
                        classes: opt_non_empty_str(m, "classes"),
                        text: opt_non_empty_str(m, "text"),
                        path: opt_non_empty_str(m, "path"),
                        in_form: m.get("inForm").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let matched_from = raw
        .get("matchedFrom")
        .and_then(Value::as_str)
        .filter(|&s| s == "snapshot-targets" || s == "selector-replay")
        .map(ToString::to_string);
    let unreadable = raw
        .get("unreadable")
        .and_then(Value::as_str)
        .filter(|&s| {
            matches!(
                s,
                "unsupported-selector" | "no-snapshot" | "count-mismatch" | "browser-unavailable"
            )
        })
        .map(ToString::to_string);
    Some(TraceCountMismatch {
        locator,
        selector: opt_non_empty_str(raw, "selector"),
        expected,
        received,
        source: source.to_string(),
        matched,
        matched_total: json_strict_float(raw.get("matchedTotal")).map(|n| n as usize),
        matched_from,
        unreadable,
    })
}

fn parse_last_action(value: Option<&Value>) -> Option<TraceLastAction> {
    let raw = value?.as_object()?;
    let api = raw.get("api").and_then(Value::as_str)?.to_string();
    let start = json_float(raw.get("start"))?;
    let requests = raw
        .get("requests")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|r| parse_trace_request(Some(r)))
                .collect()
        })
        .unwrap_or_default();
    Some(TraceLastAction {
        api,
        start,
        end: json_float(raw.get("end")),
        requests,
        page_before: opt_non_empty_str(raw, "pageBefore"),
        page_after: opt_non_empty_str(raw, "pageAfter"),
    })
}

fn parse_repeated(value: Option<&Value>) -> Vec<TraceRequestRepeat> {
    let Some(arr) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in arr {
        let Some(raw) = entry.as_object() else {
            continue;
        };
        let (Some(method), Some(path), Some(count_f)) = (
            raw.get("method").and_then(Value::as_str),
            raw.get("path").and_then(Value::as_str),
            json_float(raw.get("count")),
        ) else {
            continue;
        };
        if count_f < 2.0 {
            continue;
        }
        out.push(TraceRequestRepeat {
            method: method.to_string(),
            path: path.to_string(),
            count: count_f as usize,
            status: json_float(raw.get("status"))
                .filter(|&s| s > 0.0)
                .map(|s| s as i32),
            resource_type: opt_non_empty_str(raw, "type"),
            ms: json_float(raw.get("ms")).filter(|&m| m >= 0.0),
        });
    }
    out
}

/// Parses `TRACE <json>` lines emitted by [`super::trace_artifacts_script::trace_artifacts_script`].
pub fn parse_trace_artifacts(stdout: &str) -> Vec<TraceArtifact> {
    let mut out = Vec::new();
    for line in stdout.split('\n') {
        let Some(rest) = line.strip_prefix("TRACE ") else {
            continue;
        };
        let Ok(Value::Object(raw)) = serde_json::from_str::<Value>(rest) else {
            continue;
        };
        let requests = raw
            .get("requests")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|r| parse_trace_request(Some(r)))
                    .collect()
            })
            .unwrap_or_default();
        let console = raw
            .get("console")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().map(|m| json_string(Some(m))).collect())
            .unwrap_or_default();
        let actions = raw
            .get("actions")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| {
                        let m = a.as_object()?;
                        Some(TraceAction {
                            api: m.get("api").and_then(Value::as_str)?.to_string(),
                            start: json_float(m.get("start"))?,
                            end: json_float(m.get("end")),
                            context: m
                                .get("context")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                            page_id: m
                                .get("pageId")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                            frame_id: m
                                .get("frameId")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                            selector: opt_non_empty_str(m, "selector"),
                            value: m
                                .get("value")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let other_contexts = raw
            .get("otherContexts")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|c| {
                        let m = c.as_object()?;
                        let context = m.get("context").and_then(Value::as_str)?.to_string();
                        let reqs = m
                            .get("requests")
                            .and_then(Value::as_array)
                            .map(|r| {
                                r.iter()
                                    .filter_map(|x| parse_trace_request(Some(x)))
                                    .collect()
                            })
                            .unwrap_or_default();
                        Some(TraceContextEvidence {
                            context,
                            requests: reqs,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        out.push(TraceArtifact {
            spec: raw
                .get("spec")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            line: json_strict_float(raw.get("line")).unwrap_or(0.0) as usize,
            requests,
            timeout_timing: parse_timeout_timing(raw.get("timeoutTiming")),
            lead: parse_trace_request(raw.get("lead")),
            console,
            last_action: parse_last_action(raw.get("lastAction")),
            actions,
            unattributed: raw
                .get("unattributed")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            other_contexts,
            missing_text: parse_missing_text(raw.get("missingText")),
            read_contradiction: parse_read_contradiction(raw.get("readContradiction")),
            hidden_box: parse_hidden_box(raw.get("hiddenBox")),
            count_mismatch: parse_count_mismatch(raw.get("countMismatch")),
            repeated: parse_repeated(raw.get("repeated")),
            dir: opt_non_empty_str(&raw, "dir"),
        });
    }
    out
}

fn rune_slice_max(s: &str, max_chars: usize) -> (String, bool) {
    let count = s.chars().count();
    if count <= max_chars {
        (s.to_string(), false)
    } else {
        (s.chars().take(max_chars).collect(), true)
    }
}

fn trace_where_of(item: &TraceArtifact) -> String {
    if item.spec.is_empty() {
        return "a failing test".to_string();
    }
    if item.line > 0 {
        format!("{}:{}", item.spec, item.line)
    } else {
        item.spec.clone()
    }
}

fn trace_body_line(text: &str, max_chars: usize) -> String {
    let one_line = RE_WHITESPACE_COLLAPSE.replace_all(text, " ");
    let trimmed = one_line.trim();
    let (cut, truncated) = rune_slice_max(trimmed, max_chars);
    if truncated { format!("{cut}…") } else { cut }
}

fn trace_request_label(method: &str, path: &str) -> String {
    let (cut, truncated) = rune_slice_max(path, TRACE_NOTE_URL_CHARS);
    if truncated {
        format!("{method} {cut}…")
    } else {
        format!("{method} {cut}")
    }
}

fn trace_request_with_body(request: &TraceRequest, got_chars: usize) -> String {
    let status = if request.status > 0 {
        request.status.to_string()
    } else if let Some(f) = request.failure.as_deref().filter(|s| !s.is_empty()) {
        format!(
            "no response ({})",
            trace_body_line(&redact_secrets(f), TRACE_NOTE_FAILURE_CHARS)
        )
    } else {
        "no response".to_string()
    };
    let mut out = format!(
        "{} → {status}",
        trace_request_label(&request.method, &request.path)
    );
    if let Some(sent) = request.sent.as_deref().filter(|s| !s.is_empty()) {
        out.push_str(" sent ");
        out.push_str(&trace_body_line(
            &redact_secrets(sent),
            TRACE_NOTE_SENT_CHARS,
        ));
    }
    if let Some(got) = request.got.as_deref().filter(|s| !s.is_empty()) {
        out.push_str(" got ");
        out.push_str(&trace_body_line(&redact_secrets(got), got_chars));
    }
    out
}

fn trace_request_line(request: &TraceRequest) -> String {
    trace_request_with_body(request, TRACE_NOTE_GOT_CHARS)
}

fn same_trace_path(a: &str, b: &str) -> bool {
    let a_parts: Vec<&str> = a.split('/').filter(|s| !s.is_empty()).collect();
    let b_parts: Vec<&str> = b.split('/').filter(|s| !s.is_empty()).collect();
    if a_parts.len() != b_parts.len() {
        return false;
    }
    a_parts
        .iter()
        .zip(b_parts.iter())
        .all(|(x, y)| x == y || x.starts_with(':') || y.starts_with(':'))
}

struct TraceNoteRequest<'a> {
    request: &'a TraceRequest,
    count: usize,
    ms: Option<f64>,
}

fn collapse_trace_requests<'a>(
    requests: &'a [TraceRequest],
    repeated: &[TraceRequestRepeat],
) -> Vec<TraceNoteRequest<'a>> {
    let counts: HashMap<String, (usize, Option<f64>)> = repeated
        .iter()
        .map(|g| (format!("{} {}", g.method, g.path), (g.count, g.ms)))
        .collect();
    let mut out: Vec<TraceNoteRequest<'a>> = Vec::with_capacity(requests.len());
    let mut seen: HashMap<String, usize> = HashMap::new();
    for req in requests {
        let key = format!("{} {}", req.method, req.path);
        if let Some(&idx) = seen.get(&key) {
            if !counts.contains_key(&key) {
                out[idx].count += 1;
            }
            continue;
        }
        let (count, ms) = match counts.get(&key) {
            Some(&(c, m)) => (c.max(1), m),
            None => (1, None),
        };
        seen.insert(key, out.len());
        out.push(TraceNoteRequest {
            request: req,
            count,
            ms,
        });
    }
    out
}

fn format_thousands(n: usize) -> String {
    let s = n.to_string();
    if s.len() <= 3 {
        return s;
    }
    let bytes = s.as_bytes();
    let rem = bytes.len() % 3;
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    if rem > 0 {
        out.push_str(&s[..rem]);
    }
    let mut i = rem;
    while i < bytes.len() {
        if !out.is_empty() {
            out.push(',');
        }
        out.push_str(&s[i..i + 3]);
        i += 3;
    }
    out
}

fn trace_shown_request(shown: &TraceNoteRequest<'_>, got_chars: Option<usize>) -> String {
    let line = match got_chars {
        Some(n) => trace_request_with_body(shown.request, n),
        None => trace_request_line(shown.request),
    };
    if shown.count <= 1 {
        return line;
    }
    match shown.ms {
        None => format!("{line} ×{}", shown.count),
        Some(ms) => format!("{line} ×{} (in {:.1} s)", shown.count, ms / 1000.0),
    }
}

fn request_loop_sentence(group: &TraceRequestRepeat, file: Option<&str>) -> String {
    let where_str = match file.filter(|s| !s.is_empty()) {
        Some(f) => format!("`{f}`."),
        None => "the component that fetches it.".to_string(),
    };
    format!(
        "`{} {}` was sent {} times in this test — a render loop: an effect whose dependency changes on every render (an object/array/function created in render, or state the effect itself sets) re-fetches forever; read {where_str}",
        group.method,
        group.path,
        format_thousands(group.count)
    )
}

fn trace_call_site_of<'a>(
    group: &TraceRequestRepeat,
    call_sites: &'a [TraceCallSite],
) -> Option<&'a str> {
    if let Some(site) = call_sites
        .iter()
        .find(|s| s.method == group.method && s.path == group.path)
    {
        return Some(site.file.as_str());
    }
    call_sites
        .iter()
        .find(|s| s.method == group.method && same_trace_path(&s.path, &group.path))
        .map(|s| s.file.as_str())
}

fn trace_request_key(r: &TraceRequest) -> String {
    format!("{} {} {}", r.method, r.path, r.status)
}

fn trace_action_clock(item: &TraceArtifact, start: f64) -> String {
    let first_start = item.actions.first().map(|a| a.start);
    match first_start {
        Some(fs) if fs.is_finite() && start >= fs => format!("+{:.1} s", (start - fs) / 1000.0),
        _ => format!("{} ms", start.round() as i64),
    }
}

fn wrapped_in_data(text: &str) -> bool {
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text) {
        return map.len() == 1 && map.contains_key("data");
    }
    RE_WRAPPED_DATA_PREFIX.is_match(text.trim())
}

fn trace_request_path(request: &TraceRequest) -> String {
    if let Ok(base) = Url::parse("http://trace.local") {
        if let Ok(parsed) = base.join(&request.path) {
            return parsed.path().to_string();
        }
    }
    match request.path.find(['?', '#']) {
        Some(idx) => request.path[..idx].to_string(),
        None => request.path.clone(),
    }
}

/// Reports whether a request is one of the page shell's static assets rather than the app's API/doc.
pub fn is_static_asset_request(request: &TraceRequest) -> bool {
    if request.resource_type.as_deref() == Some("document") {
        return false;
    }
    if let Some(ref rt) = request.resource_type {
        if STATIC_ASSET_TYPES.contains(&rt.as_str()) {
            return true;
        }
    }
    let p = trace_request_path(request);
    RE_STATIC_ASSET_PATH.is_match(&p)
        || RE_STATIC_ASSET_DIR.is_match(&p)
        || RE_SHELL_FILE_PATH.is_match(&p)
}

fn recorded_request_failure(request: &TraceRequest) -> bool {
    request.failure.as_deref().is_some_and(|f| {
        let trimmed = f.trim();
        !trimmed.is_empty() && !RE_REQUEST_CANCELLED.is_match(trimmed)
    })
}

/// Reports whether a trace recorded a failed response or non-cancellation request error.
pub fn failed_request(request: &TraceRequest) -> bool {
    if is_static_asset_request(request) && request.status == 404 {
        return false;
    }
    request.status >= 400 || (request.status <= 0 && recorded_request_failure(request))
}

/// Reports whether a non-shell request recorded no response and no non-cancellation error.
pub fn unanswered_request(request: &TraceRequest) -> bool {
    if is_static_asset_request(request) {
        return false;
    }
    request.status <= 0 && !recorded_request_failure(request)
}

/// Reports whether a document subresource (CSS/JS/assets) had no response or error.
pub fn stalled_document_subresource(request: &TraceRequest) -> bool {
    if request.status > 0 || request.failure.as_deref().is_some_and(|f| !f.is_empty()) {
        return false;
    }
    if matches!(
        request.resource_type.as_deref(),
        Some("document" | "font" | "manifest")
    ) {
        return false;
    }
    if RE_STATIC_ASSET_PATH.is_match(&trace_request_path(request)) {
        return false;
    }
    is_static_asset_request(request)
}

fn split_trace_location(location: &str) -> (String, usize) {
    let trimmed = location.trim().trim_start_matches("./");
    match RE_SPLIT_LOCATION.captures(trimmed) {
        Some(caps) => (
            caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string(),
            caps.get(2)
                .and_then(|m| m.as_str().parse().ok())
                .unwrap_or(0),
        ),
        None => (trimmed.to_string(), 0),
    }
}

fn same_location_file(left: &str, right: &str) -> bool {
    left == right || left.ends_with(&format!("/{right}")) || right.ends_with(&format!("/{left}"))
}

fn repeats_earlier_failure(item: &TraceArtifact, earlier: &[String]) -> bool {
    if item.spec.is_empty() {
        return false;
    }
    for location in earlier {
        let (before_file, before_line) = split_trace_location(location);
        if !same_location_file(&item.spec, &before_file) {
            continue;
        }
        if item.line == 0 || before_line == 0 {
            return true;
        }
        if before_line <= item.line && item.line - before_line <= RECURRENCE_LINE_WINDOW {
            return true;
        }
    }
    false
}

fn navigation_method(operation: Option<&str>) -> Option<&str> {
    let op = operation.filter(|s| !s.is_empty())?;
    let method = op.rsplit('.').next().unwrap_or(op);
    NAVIGATION_OPERATIONS.contains(&method).then_some(method)
}

fn run_failure_of<'a>(
    item: &TraceArtifact,
    failures: &'a [TraceRunFailure],
) -> Option<&'a TraceRunFailure> {
    if item.spec.is_empty() {
        return None;
    }
    failures.iter().find(|f| {
        same_location_file(&item.spec, &f.spec)
            && item.line >= f.line
            && item.line - f.line <= RECURRENCE_LINE_WINDOW
    })
}

fn failure_where_of(item: &TraceArtifact, failures: &[TraceRunFailure]) -> String {
    if item.spec.is_empty() {
        return trace_where_of(item);
    }
    let reported = run_failure_of(item, failures).or_else(|| {
        let same_file: Vec<&TraceRunFailure> = failures
            .iter()
            .filter(|f| same_location_file(&item.spec, &f.spec))
            .collect();
        (same_file.len() == 1).then(|| same_file[0])
    });
    match reported {
        None => trace_where_of(item),
        Some(rep) if rep.line > 0 => format!("{}:{}", rep.spec, rep.line),
        Some(rep) => rep.spec.clone(),
    }
}

struct StalledNav<'a> {
    reported: String,
    assets: Vec<&'a TraceRequest>,
    budget_ms: Option<f64>,
}

fn request_covers_wait(request: &TraceRequest, wait: &TraceAction) -> bool {
    request.started_at.is_some_and(|s| s >= wait.start - 1.0)
}

fn stalled_navigation<'a>(
    item: &'a TraceArtifact,
    report: &TraceRunReport,
) -> Option<StalledNav<'a>> {
    let failure = run_failure_of(item, &report.failures)?;
    let method = navigation_method(failure.operation.as_deref())?;
    let suffix = format!(".{method}");
    let wait = item
        .actions
        .iter()
        .filter(|a| a.api.ends_with(&suffix))
        .max_by(|a, b| a.start.total_cmp(&b.start))?;
    if wait.end.is_some() {
        return None;
    }
    let assets: Vec<&TraceRequest> = item
        .requests
        .iter()
        .filter(|req| stalled_document_subresource(req) && request_covers_wait(req, wait))
        .collect();
    if assets.is_empty() {
        return None;
    }
    let reported = failure
        .operation
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&wait.api)
        .to_string();
    Some(StalledNav {
        reported,
        assets,
        budget_ms: failure.budget_ms,
    })
}

fn trace_row_evidence(item: &TraceArtifact, report: &TraceRunReport) -> bool {
    if item.hidden_box.is_some() || item.count_mismatch.is_some() || !item.console.is_empty() {
        return true;
    }
    if item
        .requests
        .iter()
        .any(|req| !is_static_asset_request(req) && !unanswered_request(req))
    {
        return true;
    }
    stalled_navigation(item, report).is_some()
}

fn trace_row_tier(item: &TraceArtifact, earlier: &[String], report: &TraceRunReport) -> u8 {
    if item.requests.iter().any(failed_request) || stalled_navigation(item, report).is_some() {
        return 0;
    }
    if repeats_earlier_failure(item, earlier) {
        return 1;
    }
    2
}

fn navigation_never_finished(item: &TraceArtifact) -> bool {
    item.actions
        .iter()
        .any(|a| RE_GOTO_ACTION.is_match(&a.api) && a.end.is_none())
}

struct TraceTransportFailure {
    err: String,
    where_: String,
}

fn trace_transport_failure_of(items: &[&TraceArtifact]) -> Option<TraceTransportFailure> {
    for item in items {
        let doc = item
            .requests
            .iter()
            .find(|r| r.resource_type.as_deref() == Some("document"));
        for req in &item.requests {
            if let Some(ref failure) = req.failure {
                if recorded_request_failure(req) && RE_NETWORK_ERROR.is_match(failure) {
                    let err_code = RE_NETWORK_ERROR
                        .find(failure)
                        .map(|m| m.as_str())
                        .unwrap_or(failure)
                        .to_string();
                    return Some(TraceTransportFailure {
                        err: err_code,
                        where_: req.path.clone(),
                    });
                }
            }
        }
        for line in &item.console {
            if let Some(m) = RE_NETWORK_ERROR.find(line) {
                let err_code = m.as_str();
                if !RE_REQUEST_CANCELLED.is_match(err_code) {
                    let where_ = doc
                        .map(|d| d.path.clone())
                        .or_else(|| item.requests.first().map(|r| r.path.clone()))
                        .unwrap_or_else(|| "the page".to_string());
                    return Some(TraceTransportFailure {
                        err: err_code.to_string(),
                        where_,
                    });
                }
            }
        }
    }
    None
}

fn same_origin_path(request: &TraceRequest) -> Option<String> {
    let raw = match request.path.find(['?', '#']) {
        Some(idx) => &request.path[..idx],
        None => request.path.as_str(),
    };
    if !raw.starts_with('/') || raw == "/" {
        return None;
    }
    Some(raw.trim_end_matches('/').to_string())
}

fn is_api_path(path: &str, prefixes: &[String]) -> bool {
    if prefixes.is_empty() {
        return path == DEFAULT_API_PREFIX || path.starts_with(&format!("{DEFAULT_API_PREFIX}/"));
    }
    prefixes.iter().any(|prefix| {
        let base = prefix.trim_end_matches('/');
        path == base || path.starts_with(&format!("{base}/"))
    })
}

struct UnansweredApiRequest {
    method: String,
    path: String,
    count: usize,
}

fn failed_api_requests(
    items: &[&TraceArtifact],
    api_prefixes: &[String],
) -> Vec<UnansweredApiRequest> {
    let mut groups: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<UnansweredApiRequest> = Vec::new();
    for item in items {
        let mut seen = HashSet::new();
        let all = item
            .requests
            .iter()
            .chain(item.last_action.iter().flat_map(|la| la.requests.iter()));
        for req in all {
            if req.status > 0 || !failed_request(req) {
                continue;
            }
            let Some(p) = same_origin_path(req) else {
                continue;
            };
            if !is_api_path(&p, api_prefixes) {
                continue;
            }
            let key = format!("{} {p}", req.method);
            if !seen.insert(key.clone()) {
                continue;
            }
            if let Some(&idx) = groups.get(&key) {
                out[idx].count += 1;
            } else {
                groups.insert(key, out.len());
                out.push(UnansweredApiRequest {
                    method: req.method.clone(),
                    path: p,
                    count: 1,
                });
            }
        }
    }
    out
}

fn navigation_timed_out(item: &TraceArtifact, failures: &[TraceRunFailure]) -> bool {
    run_failure_of(item, failures)
        .and_then(|f| navigation_method(f.operation.as_deref()))
        .is_some()
}

fn server_silent_reading(
    requests: &[UnansweredApiRequest],
    navigations: usize,
    capital: bool,
) -> String {
    let shown: Vec<String> = requests
        .iter()
        .take(3)
        .map(|r| {
            if r.count > 1 {
                format!("{} {} ×{}", r.method, r.path, r.count)
            } else {
                format!("{} {}", r.method, r.path)
            }
        })
        .collect();
    let more = if requests.len() > shown.len() {
        format!(" and {} more", requests.len() - shown.len())
    } else {
        String::new()
    };
    let mut parts = Vec::new();
    if !requests.is_empty() {
        let noun = if requests.len() == 1 {
            "request"
        } else {
            "requests"
        };
        let mut asked = format!("{} API {noun} failed without a response", requests.len());
        if !shown.is_empty() {
            asked.push_str(&format!(" ({}{more})", shown.join(", ")));
        }
        parts.push(asked);
    }
    if navigations > 0 {
        let noun = if navigations == 1 { "load" } else { "loads" };
        parts.push(format!("{navigations} page {noun} never finished"));
    }
    let lead = if capital { "The" } else { "the" };
    format!(
        "{lead} trace recorded incomplete requests or page loads: {}. This does not identify whether the cause is in the server, network, or browser.",
        parts.join(" and ")
    )
}

fn credential_exchange_body(sent: Option<&str>) -> bool {
    let Some(sent) = sent.filter(|s| !s.is_empty()) else {
        return false;
    };
    let (text, _) = rune_slice_max(sent, MAX_TRACED_BODY_CHARS);
    RE_CRED_FIELD.is_match(&text)
        && (RE_CRED_IDENTITY.is_match(&text) || RE_CRED_GRANT_FIELD.is_match(&text))
}

/// Reports whether a request path asks the app to mint a credential.
pub fn is_credential_exchange_path(path: &str, auth_endpoints: &[String]) -> bool {
    let clean = match path.find(['?', '#']) {
        Some(idx) => &path[..idx],
        None => path,
    }
    .trim_end_matches('/');
    if clean.is_empty() {
        return false;
    }
    for endpoint in auth_endpoints {
        let named = format!("/{}", endpoint.trim_matches('/'));
        if named.len() > 1 && (clean == named || clean.ends_with(&named)) {
            return true;
        }
    }
    RE_CRED_EXCHANGE_PATH.is_match(clean)
}

fn is_credential_exchange(request: &TraceRequest, auth_endpoints: &[String]) -> bool {
    if request.method != "POST" {
        return false;
    }
    let Some(p) = same_origin_path(request) else {
        return false;
    };
    is_credential_exchange_path(&p, auth_endpoints)
        || credential_exchange_body(request.sent.as_deref())
}

struct TraceSignInEvidence<'a> {
    request: &'a TraceRequest,
    kind: &'static str,
    prior: bool,
}

struct AuthRefusalContext<'a> {
    where_: Option<String>,
    sign_in: Option<TraceSignInEvidence<'a>>,
    page_before: Option<&'a str>,
    page_after: Option<&'a str>,
    last_action: Option<&'a str>,
}

fn same_request_record(left: &TraceRequest, right: &TraceRequest) -> bool {
    left.method == right.method
        && left.path == right.path
        && left.status == right.status
        && left.started_at == right.started_at
}

fn sign_in_evidence_for<'a>(
    item: &'a TraceArtifact,
    request: &TraceRequest,
    auth_endpoints: &[String],
) -> Option<TraceSignInEvidence<'a>> {
    let candidates = item
        .last_action
        .iter()
        .flat_map(|la| la.requests.iter())
        .chain(item.requests.iter());
    for candidate in candidates {
        if same_request_record(candidate, request) {
            continue;
        }
        if let (Some(rc), Some(cc)) = (request.context.as_deref(), candidate.context.as_deref()) {
            if !rc.is_empty() && !cc.is_empty() && rc != cc {
                continue;
            }
        }
        if let (Some(cs), Some(rs)) = (candidate.started_at, request.started_at) {
            if cs >= rs {
                continue;
            }
            if candidate.sent_authorization {
                return Some(TraceSignInEvidence {
                    request: candidate,
                    kind: "authorization",
                    prior: true,
                });
            }
            if (200..300).contains(&candidate.status)
                && is_credential_exchange(candidate, auth_endpoints)
            {
                return Some(TraceSignInEvidence {
                    request: candidate,
                    kind: "exchange",
                    prior: true,
                });
            }
            continue;
        }
        if candidate.sent_authorization {
            return Some(TraceSignInEvidence {
                request: candidate,
                kind: "authorization",
                prior: false,
            });
        }
        if (200..300).contains(&candidate.status)
            && is_credential_exchange(candidate, auth_endpoints)
        {
            return Some(TraceSignInEvidence {
                request: candidate,
                kind: "exchange",
                prior: false,
            });
        }
    }
    None
}

fn sign_in_evidence_line(evidence: &TraceSignInEvidence<'_>) -> String {
    let status = if evidence.request.status > 0 {
        format!(" → {}", evidence.request.status)
    } else {
        String::new()
    };
    let when = if evidence.prior {
        " before this request"
    } else {
        ""
    };
    if evidence.kind == "exchange" {
        format!(
            "`{}{status}` is a sign-in this browser context completed{when}",
            trace_request_label(&evidence.request.method, &evidence.request.path)
        )
    } else {
        format!(
            "the client attached an `Authorization` header to `{}` in this browser context{when}",
            trace_request_label(&evidence.request.method, &evidence.request.path)
        )
    }
}

fn route_guard_sentence(ctx: &AuthRefusalContext<'_>) -> String {
    let (Some(page_after), Some(last_action)) = (
        ctx.page_after.filter(|s| !s.is_empty()),
        ctx.last_action.filter(|s| !s.is_empty()),
    ) else {
        return String::new();
    };
    if !RE_NAVIGATION_ACTION.is_match(last_action) {
        return String::new();
    }
    let where_str = match ctx.where_.as_deref().filter(|s| !s.is_empty()) {
        Some(w) => format!(" In `{w}` the last action"),
        None => " The test’s last action".to_string(),
    };
    let moved = match ctx.page_before.filter(|s| !s.is_empty()) {
        Some(pb) if pb != page_after => format!("moved from {pb} to {page_after}"),
        _ => format!("stayed at {page_after}"),
    };
    format!(
        "{where_str} was `{last_action}` and the page {moved}. If the assertion waits for a redirect (a `toHaveURL` after visiting a protected route), the missing step is that route’s guard: read where the page or router redirects a visitor with no stored session for that path, not the HTTP client."
    )
}

fn auth_refusal_sentence(
    request: &TraceRequest,
    unbonded_client: bool,
    auth_endpoints: &[String],
    ctx: &AuthRefusalContext<'_>,
) -> String {
    let label = trace_request_label(&request.method, &request.path);
    let where_str = match ctx.where_.as_deref().filter(|s| !s.is_empty()) {
        Some(w) => format!("In `{w}`, "),
        None => String::new(),
    };
    let carried = match request.authorization.as_deref().filter(|s| !s.is_empty()) {
        Some(auth) => format!("with `Authorization: {auth} …`"),
        None => "with an `Authorization` header".to_string(),
    };
    if is_credential_exchange(request, auth_endpoints) {
        let got = match request.got.as_deref().filter(|s| !s.is_empty()) {
            Some(g) => format!(
                " got {}",
                trace_body_line(&redact_secrets(g), TRACE_NOTE_GOT_CHARS)
            ),
            None => String::new(),
        };
        return format!(
            "The browser sent `{label}`{got} and the API answered {} — this is a credential exchange (a login/registration/token endpoint), so the client is not expected to attach a token: the credentials were rejected. Check that the account the test logs in with was created on THIS app — the same database and origin this run drives; a user seeded somewhere else is unknown here — and read the response body’s `errors` (a login answers 401 `{{\"errors\":{{\"credentials\":[\"invalid\"]}}}}` for a wrong email/password or a user that does not exist here).",
            request.status
        );
    }
    let unbonded = if unbonded_client {
        " The page logged `no client is bonded` — something called `getClient()` from `@molecule/app-http` before `setupHttpDefault()` ran and kept that fallback client; in `app/src/bonds/index.ts` call `setupHttpDefault()` before `setupAuthDefault()`, and read the client per request instead of capturing it at setup."
    } else {
        ""
    };
    if request.status == 403 {
        if request.sent_authorization {
            return format!(
                "The browser sent `{label}` {carried} and the API answered 403 — the token was accepted but this user may not do it: read the route’s role/permission check in your own source, and the account the session belongs to."
            );
        }
        if let Some(ref ev) = ctx.sign_in {
            return format!(
                "{where_str}the browser sent `{label}` with no `Authorization` header and this context had already signed in — {} — so a token existed and this request did not carry it: check that the request goes through the app’s HTTP client that the auth bond configures, and that the token is stored where the client reads it. If the request did carry one, the route refuses this user: read the route’s role/permission check in your own source.{unbonded}",
                sign_in_evidence_line(ev)
            );
        }
        return format!(
            "{where_str}the browser sent `{label}` and the API answered 403 — the request carried no `Authorization` header, so the route refused it without a viewer. If this test is signed out, that refusal is expected: inspect the page's redirect/guard instead. Diagnose token attachment only if this same page/context had completed sign-in or held a restored session before this request; otherwise read the route’s role/permission check in your own source.{}{unbonded}",
            route_guard_sentence(ctx)
        );
    }
    if request.sent_authorization {
        return format!(
            "The browser sent `{label}` {carried} and the API refused it: the token was sent and rejected — the scheme (the client’s `authScheme`, e.g. `Token` vs `Bearer`) or the token’s issuer differs from what the server verifies; read the verify middleware this route reaches."
        );
    }
    let cookie_clause = if request.sent_cookie {
        " The request did carry a `Cookie` header, so if this app signs in with a session cookie that is the credential the server did not accept. "
    } else {
        ""
    };
    if let Some(ref ev) = ctx.sign_in {
        return format!(
            "{where_str}the browser sent `{label}` with no `Authorization` header, and this context had already signed in — {} — so the token exists and this request did not carry it. In the HTTP bond, register `setAuthTokenSource(() => <your existing synchronous in-memory token getter>)` before requests run, and update that same source on sign-in, session restore and sign-out. Do not initialize a second auth client to obtain another token: the getter must return the real token synchronously (`null` when signed out), with the stored session restored before protected requests.{cookie_clause}{unbonded}",
            sign_in_evidence_line(ev)
        );
    }
    format!(
        "This request carried no `Authorization` header and the API answered {}. If this test is signed out, that refusal is expected: inspect the page's redirect/guard instead. Diagnose token attachment only if this same page/context had completed sign-in or held a restored session before this request.{}{cookie_clause}{unbonded}",
        request.status,
        route_guard_sentence(ctx)
    )
}

fn is_logout_request(request: &TraceRequest) -> bool {
    request.method == "POST" && RE_LOGOUT_PATH.is_match(&trace_request_path(request))
}

fn logout_ignored_sentence(request: &TraceRequest, page_url: Option<&str>) -> String {
    let where_str = match page_url.filter(|s| !s.is_empty()) {
        Some(u) => format!("`{u}`"),
        None => "The page".to_string(),
    };
    format!(
        "The {} on `{}` is ignored by the auth client — `logout()` catches that call and clears the session in `finally` (`@molecule/app-auth`), so the request is not what broke the test and the API is not the fix; do not add or change a logout route. {where_str} stayed on the same URL: the page has to navigate itself after `logout()` (call `navigate('/')`, or the route the suite waits for) in the handler that signs out.",
        request.status,
        trace_request_label(&request.method, &request.path)
    )
}

fn auth_refusal_advice(
    items: &[&TraceArtifact],
    auth_endpoints: &[String],
    failures: &[TraceRunFailure],
) -> String {
    let mut sentences = Vec::new();
    let mut seen = HashSet::new();
    let unbonded_client = items.iter().any(|item| {
        item.console
            .iter()
            .any(|l| l.contains("no client is bonded"))
    });
    for item in items {
        for req in &item.requests {
            if (req.status != 401 && req.status != 403)
                || same_origin_path(req).is_none()
                || is_logout_request(req)
            {
                continue;
            }
            let exchange = is_credential_exchange(req, auth_endpoints);
            let sign_in = if !exchange && !req.sent_authorization {
                sign_in_evidence_for(item, req, auth_endpoints)
            } else {
                None
            };
            let scheme_key = if exchange {
                "exchange"
            } else if req.sent_authorization {
                req.authorization
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("header")
            } else {
                "none"
            };
            let cookie_key = if req.sent_cookie { "cookie" } else { "" };
            let sign_in_key = match &sign_in {
                Some(ev) => format!("signed-in:{}", ev.kind),
                None => "unverified".to_string(),
            };
            let key = format!("{} {scheme_key} {cookie_key} {sign_in_key}", req.status);
            if !seen.insert(key) {
                continue;
            }
            let ctx = AuthRefusalContext {
                where_: (!item.spec.is_empty()).then(|| failure_where_of(item, failures)),
                sign_in,
                page_before: item
                    .last_action
                    .as_ref()
                    .and_then(|la| la.page_before.as_deref()),
                page_after: item
                    .last_action
                    .as_ref()
                    .and_then(|la| la.page_after.as_deref()),
                last_action: item.last_action.as_ref().map(|la| la.api.as_str()),
            };
            sentences.push(auth_refusal_sentence(
                req,
                unbonded_client,
                auth_endpoints,
                &ctx,
            ));
            if sentences.len() == 2 {
                return format!(" {}", sentences.join(" "));
            }
        }
    }
    if sentences.is_empty() {
        String::new()
    } else {
        format!(" {}", sentences.join(" "))
    }
}

fn traced_api_prefixes(items: &[&TraceArtifact]) -> Vec<String> {
    let paths: Vec<String> = items
        .iter()
        .flat_map(|item| item.requests.iter().filter_map(same_origin_path))
        .collect();
    let mut set = HashSet::new();
    for longer in &paths {
        for shorter in &paths {
            if longer == shorter || shorter.len() < 2 || !longer.ends_with(shorter.as_str()) {
                continue;
            }
            let prefix = &longer[..longer.len() - shorter.len()];
            if RE_ONE_SEGMENT_PREFIX.is_match(prefix) {
                set.insert(prefix.to_string());
            }
        }
    }
    let mut out: Vec<String> = set.into_iter().collect();
    out.sort();
    out
}

fn known_api_prefixes(items: &[&TraceArtifact], api_prefixes: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut add = |raw: &str| {
        let p = format!("/{}", raw.trim_matches('/'));
        if p != "/" && seen.insert(p.clone()) {
            out.push(p);
        }
    };
    for p in api_prefixes {
        add(p);
    }
    for p in traced_api_prefixes(items) {
        add(&p);
    }
    out
}

struct ForeignOriginRequest<'a> {
    origin: String,
    prefix: String,
    request: &'a TraceRequest,
}

fn foreign_origin_api_requests<'a>(
    items: &[&'a TraceArtifact],
    api_prefixes: &[String],
) -> Vec<ForeignOriginRequest<'a>> {
    let prefixes = known_api_prefixes(items, api_prefixes);
    if prefixes.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        for req in &item.requests {
            if !RE_ABSOLUTE_URL.is_match(&req.path) {
                continue;
            }
            let Ok(parsed) = Url::parse(&req.path) else {
                continue;
            };
            let Some(host) = parsed.host_str() else {
                continue;
            };
            let origin = match parsed.port() {
                Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
                None => format!("{}://{host}", parsed.scheme()),
            };
            let Some(matched_prefix) = prefixes.iter().find(|one| {
                parsed.path() == one.as_str() || parsed.path().starts_with(&format!("{one}/"))
            }) else {
                continue;
            };
            let key = format!("{origin}{matched_prefix}");
            if seen.insert(key) {
                out.push(ForeignOriginRequest {
                    origin,
                    prefix: matched_prefix.clone(),
                    request: req,
                });
            }
        }
    }
    out
}

fn app_origin_of_target(target: &str) -> Option<String> {
    let text = target.trim();
    if RE_ABSOLUTE_URL.is_match(text) {
        let parsed = Url::parse(text).ok()?;
        let host = parsed.host_str()?;
        return Some(match parsed.port() {
            Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
            None => format!("{}://{host}", parsed.scheme()),
        });
    }
    if RE_HOST_PORT_TARGET.is_match(text) {
        let parsed = Url::parse(&format!("https://{text}")).ok()?;
        let host = parsed.host_str()?;
        return Some(match parsed.port() {
            Some(port) => format!("https://{host}:{port}"),
            None => format!("https://{host}"),
        });
    }
    None
}

fn foreign_origin_sentence(found: &ForeignOriginRequest<'_>, target: &str) -> String {
    let app_origin = app_origin_of_target(target);
    let where_str = app_origin.as_deref().unwrap_or("this app’s origin");
    let api_base_origin = app_origin.as_deref().unwrap_or("<this app’s origin>");
    let api_base = format!("{api_base_origin}{}", found.prefix);
    format!(
        "The suite’s setup ran against {}, not this app (`{}`) — its set-up/API traffic went to another origin while this app serves its own API at `{}` on {where_str}. Set `API_BASE={api_base}` on the run — the supplied suite reads it (verify the variable name in the suite’s own helpers before writing it) — so the rows it creates are in the database this app reads.\n\n",
        found.origin,
        trace_request_label(&found.request.method, &found.request.path),
        found.prefix
    )
}

struct MissingApiPrefixRequest {
    method: String,
    path: String,
    prefix: String,
}

fn missing_api_prefix_requests(
    items: &[&TraceArtifact],
    api_prefixes: &[String],
) -> Vec<MissingApiPrefixRequest> {
    let known = known_api_prefixes(items, api_prefixes);
    if known.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        for req in &item.requests {
            if req.status != 404
                || req.resource_type.as_deref() == Some("document")
                || !failed_request(req)
            {
                continue;
            }
            let Some(p) = same_origin_path(req) else {
                continue;
            };
            if known
                .iter()
                .any(|prefix| p == *prefix || p.starts_with(&format!("{prefix}/")))
            {
                continue;
            }
            let key = format!("{} {p}", req.method);
            if seen.insert(key) {
                out.push(MissingApiPrefixRequest {
                    method: req.method.clone(),
                    path: p,
                    prefix: known[0].clone(),
                });
            }
        }
    }
    out
}

fn missing_api_prefix_sentence(req: &MissingApiPrefixRequest) -> String {
    format!(
        "`{} {}` → 404: this request went to `{}` without the `{}` prefix — the HTTP client's base URL is not set: is `setupProviders()` (which runs the HTTP bond setup) called in `main.tsx`?",
        req.method, req.path, req.path, req.prefix
    )
}

fn missing_text_sentence(missing: &TraceMissingText) -> String {
    if !missing.dropped {
        format!(
            "The response {} {} contained \"{}\".",
            missing.method, missing.path, missing.text
        )
    } else {
        format!(
            "The API returned \"{}\" (in {} {}), but the page did not render it — the page drops it before rendering (a slice/filter/limit in the component that renders that list); find where that response is mapped.",
            missing.text, missing.method, missing.path
        )
    }
}

fn field_name_of(selector: &str) -> Option<&str> {
    RE_FIELD_NAME_DOUBLE
        .captures(selector)
        .or_else(|| RE_FIELD_NAME_SINGLE.captures(selector))
        .or_else(|| RE_FIELD_NAME_BARE.captures(selector))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
}

fn body_carries_empty_field(sent: &str, key: &str) -> bool {
    let Ok(parsed) = serde_json::from_str::<Value>(sent) else {
        return false;
    };
    fn read(value: &Value, key: &str, level: usize) -> Option<bool> {
        if level > 4 {
            return None;
        }
        match value {
            Value::Array(arr) => arr.iter().find_map(|item| read(item, key, level + 1)),
            Value::Object(map) => {
                if let Some(val) = map.get(key) {
                    return Some(val.is_null() || val.as_str() == Some(""));
                }
                map.values().find_map(|nested| read(nested, key, level + 1))
            }
            _ => None,
        }
    }
    read(&parsed, key, 0) == Some(true)
}

struct FormResetEvidence<'a> {
    value: &'a str,
    selector: &'a str,
    field: String,
    request: &'a TraceRequest,
}

fn form_reset_of(item: &TraceArtifact) -> Option<FormResetEvidence<'_>> {
    let requests: Vec<&TraceRequest> = item
        .last_action
        .iter()
        .flat_map(|la| la.requests.iter())
        .chain(item.requests.iter())
        .collect();
    for action in &item.actions {
        let (Some(selector), Some(value)) = (
            action.selector.as_deref().filter(|s| !s.is_empty()),
            action.value.as_deref().filter(|s| !s.is_empty()),
        ) else {
            continue;
        };
        let Some(field) = field_name_of(selector) else {
            continue;
        };
        let mut next: Option<&TraceRequest> = None;
        for &req in &requests {
            let Some(sent) = req.sent.as_deref().filter(|s| !s.is_empty()) else {
                continue;
            };
            if !RE_WRITE_HTTP_METHOD.is_match(&req.method) {
                continue;
            }
            if req.started_at.is_some_and(|s| s < action.start) {
                continue;
            }
            if let (Some(ap), Some(rp)) = (action.page_id.as_deref(), req.page_id.as_deref()) {
                if !ap.is_empty() && !rp.is_empty() && ap != rp {
                    continue;
                }
            }
            if !body_carries_empty_field(sent, field) {
                continue;
            }
            let earlier = match next {
                None => true,
                Some(prev) => req
                    .started_at
                    .is_some_and(|s| prev.started_at.is_none_or(|ps| s < ps)),
            };
            if earlier {
                next = Some(req);
            }
        }
        if let Some(req) = next {
            return Some(FormResetEvidence {
                value,
                selector,
                field: field.to_string(),
                request: req,
            });
        }
    }
    None
}

fn form_reset_sentence(reset: &FormResetEvidence<'_>) -> String {
    format!(
        "The test typed \"{}\" into {}, but {} sent \"{}\": \"\" — the form's state was reset after typing (an effect re-seeding the form from data that changed identity ran again after the test typed). Seed the form once, not every time that data changes.",
        reset.value,
        reset.selector,
        trace_request_label(&reset.request.method, &reset.request.path),
        reset.field
    )
}

fn read_contradiction_sentence(c: &TraceReadContradiction) -> String {
    format!(
        "The server answered `{}`: {} to {} and `{}`: {} to {} — the read route does not see the viewer (a missing auth/optional-auth middleware on that route, or a different user); check the route's middleware, not the page.",
        c.field,
        c.write_value,
        trace_request_label(&c.write.method, &c.write.path),
        c.field,
        c.read_value,
        trace_request_label(&c.read.method, &c.read.path)
    )
}

fn sfnt_version_is_html(reason: &str) -> bool {
    RE_INVALID_SFNT_VERSION
        .captures(reason)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u32>().ok())
        .is_some_and(|v| ((v >> 24) & 0xff) as u8 == b'<')
}

fn trace_console_line(text: &str) -> String {
    let normalized = RE_WHITESPACE_COLLAPSE.replace_all(text, " ");
    let trimmed = normalized.trim();
    if let Some(caps) = RE_FONT_DECODE_FAILURE.captures(trimmed) {
        let url_str = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let reason = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if sfnt_version_is_html(reason) {
            return format!(
                "{url_str} answered the app's index.html, not a font — the file is missing from `app/public/` (or the asset import); copy/import it"
            );
        }
    }
    trimmed.to_string()
}

fn image_markup(img: &TraceHiddenBoxImage) -> String {
    let mut attrs = Vec::new();
    if let Some(ref v) = img.src.as_deref().filter(|s| !s.is_empty()) {
        attrs.push(format!("src=\"{v}\""));
    }
    if let Some(ref v) = img.alt.as_deref().filter(|s| !s.is_empty()) {
        attrs.push(format!("alt=\"{v}\""));
    }
    if let Some(ref v) = img.width.as_deref().filter(|s| !s.is_empty()) {
        attrs.push(format!("width=\"{v}\""));
    }
    if let Some(ref v) = img.height.as_deref().filter(|s| !s.is_empty()) {
        attrs.push(format!("height=\"{v}\""));
    }
    if let Some(ref v) = img.class_name.as_deref().filter(|s| !s.is_empty()) {
        attrs.push(format!("class=\"{v}\""));
    }
    if let Some(ref v) = img.style.as_deref().filter(|s| !s.is_empty()) {
        attrs.push(format!("style=\"{v}\""));
    }
    if attrs.is_empty() {
        "<img>".to_string()
    } else {
        format!("<img {}>", attrs.join(" "))
    }
}

/// Returns the diagnostic sentence when a visibility failure resolved to a hidden/zero-size box.
pub fn hidden_box_note(items: &[TraceArtifact]) -> Option<String> {
    let box_info = items.iter().find_map(|item| item.hidden_box.as_ref())?;
    hidden_box_note_ref(box_info)
}

fn hidden_box_note_ref(box_info: &TraceHiddenBox) -> Option<String> {
    let element = format!("`{}`", box_info.locator);
    if let Some(ref style) = box_info.style.as_deref().filter(|s| !s.is_empty()) {
        if RE_HIDING_RULE.is_match(style) {
            return Some(format!(
                "{element} resolved but Playwright calls it hidden: its own inline style sets `{style}`. Remove that declaration (or the rule that sets it) so the element has a box."
            ));
        }
    }
    if let Some(ref img) = box_info.image {
        let shown = image_markup(img);
        let sized = img.class_name.as_deref().is_some_and(|s| !s.is_empty())
            || img
                .style
                .as_deref()
                .is_some_and(|s| RE_IMAGE_SIZE_RULE.is_match(s));
        if sized {
            let rule = match img.class_name.as_deref().filter(|s| !s.is_empty()) {
                Some(cn) => format!("`{cn}`"),
                None => "its inline size".to_string(),
            };
            return Some(format!(
                "{element} resolved but Playwright calls it hidden: its box has no size, and its only content is {shown}. That image declares a size ({rule}), so the rule is not applying on this page — check that the stylesheet defining it is actually loaded (a supplied theme has to be linked in index.html, not only imported) and that the class name is spelled the way the theme defines it."
            ));
        }
        return Some(format!(
            "{element} resolved but Playwright calls it hidden: the element's box is empty, and its only content is {shown} — an image with no CSS size. An <img> takes its size from CSS or from the file; an SVG that declares only a viewBox has no intrinsic size, and a width/height ATTRIBUTE loses to any stylesheet rule (Tailwind's preflight, which the scaffold's index.css imports, sets img {{ max-width: 100%; height: auto }}). Give the image a CSS width/height — a class the supplied theme already defines for it, or style={{{{ height: … }}}} — rather than changing the SVG or rasterising it to PNG."
        ));
    }
    if box_info.empty {
        return Some(format!(
            "{element} resolved but Playwright calls it hidden: the element has no text and no children, so its box has zero size. Give it content or an explicit width/height."
        ));
    }
    None
}

fn count_match_sentence(m: &TraceCountMatch) -> String {
    let classes = match m.classes.as_deref().filter(|s| !s.is_empty()) {
        Some(c) => {
            let fields: Vec<&str> = c.split_whitespace().collect();
            if fields.is_empty() {
                String::new()
            } else {
                format!(".{}", fields.join("."))
            }
        }
        None => String::new(),
    };
    let text = match m.text.as_deref().filter(|s| !s.is_empty()) {
        Some(t) => format!(" \"{t}\""),
        None => String::new(),
    };
    let mut where_parts = Vec::new();
    if let Some(ref p) = m.path.as_deref().filter(|s| !s.is_empty()) {
        where_parts.push(format!("in `{p}`"));
    }
    if m.in_form {
        where_parts.push("inside a form".to_string());
    }
    let where_str = if where_parts.is_empty() {
        String::new()
    } else {
        format!(" ({})", where_parts.join(", "))
    };
    format!("`{}{classes}`{text}{where_str}", m.tag)
}

/// Formats one failing locator count assertion with its matched elements or unreadability reason.
pub fn count_mismatch_sentence(mismatch: &TraceCountMismatch) -> String {
    let verb = if mismatch.expected == 1 {
        "was"
    } else {
        "were"
    };
    let counted = format!(
        "the failing assertion counted `{}`: {} matched where {} {verb} expected",
        mismatch.locator, mismatch.received, mismatch.expected
    );
    if !mismatch.matched.is_empty() {
        if let Some(total) = mismatch.matched_total {
            let extra = total.saturating_sub(mismatch.matched.len());
            let how = if mismatch.matched_from.as_deref() == Some("snapshot-targets") {
                let noun = if total == 1 { "match" } else { "matches" };
                format!("the trace's failure snapshot marks the assertion's {total} {noun}")
            } else {
                format!(
                    "the selector replayed against the trace's failure snapshot matched {total}"
                )
            };
            let rendered: Vec<String> = mismatch.matched.iter().map(count_match_sentence).collect();
            let tail = if extra > 0 {
                format!("; and {extra} more")
            } else {
                String::new()
            };
            return format!("{counted}; {how}: {}{tail}", rendered.join("; "));
        }
    }
    match mismatch.unreadable.as_deref() {
        Some("unsupported-selector") => format!(
            "{counted}. The trace records the locator and the count but not the elements it selected (a browser's own CSS query cannot express that locator for the failure snapshot), so read that helper's selector against the page yourself"
        ),
        Some("browser-unavailable") => format!(
            "{counted}. The failure snapshot could not be replayed because the project's Playwright module or the recorded browser's executable was not available, so the matched elements are not named — read that helper's selector against the page yourself"
        ),
        Some("count-mismatch") => format!(
            "{counted}. The failure snapshot's DOM replayed to a different count, so it is not evidence for this assertion and the matched elements are not named"
        ),
        _ => format!(
            "{counted}. The trace recorded no readable DOM snapshot at the failure, so the matched elements are not named"
        ),
    }
}

/// Returns summary advice when every traced failure is a locator count mismatch.
pub fn count_mismatch_note(items: &[TraceArtifact]) -> Option<String> {
    if items.is_empty() || !items.iter().all(|i| i.count_mismatch.is_some()) {
        return None;
    }
    Some(
        "No listed request failed — none got a 4xx/5xx or a network error. Every failure here is a COUNT over a locator, and each row names the locator the trace recorded and the elements its failure snapshot held. Read the extra element and the selector before changing the request or the API: a match that sits inside another element (a form, a wrapper) is the selector reaching it, not the list rendering it."
            .to_string(),
    )
}

/// Formats the diagnostic note for a failed Playwright run from its parsed traces.
pub fn failure_trace_note(
    items: &[TraceArtifact],
    target: &str,
    earlier_failures: &[String],
    api_prefixes: &[String],
    report: Option<&TraceRunReport>,
) -> Option<String> {
    let default_rep = TraceRunReport::default();
    let rep = report.unwrap_or(&default_rep);
    let failures = &rep.failures;

    let (timed, untimed): (Vec<&TraceArtifact>, Vec<&TraceArtifact>) =
        items.iter().partition(|i| i.timeout_timing.is_some());
    if !timed.is_empty() {
        let lines: Vec<String> = timed
            .iter()
            .take(MAX_TRACE_NOTE_TESTS)
            .map(|item| {
                let timing = item.timeout_timing.as_ref().unwrap();
                let slowest_parts: Vec<String> = timing
                    .slowest
                    .iter()
                    .map(|r| {
                        format!(
                            "`{}` → {}: {:.2} s waiting for the response ({:.2} s total)",
                            redact_secrets(&trace_request_label(&r.method, &r.path)),
                            r.status,
                            r.wait_ms / 1000.0,
                            r.total_ms / 1000.0
                        )
                    })
                    .collect();
                format!(
                    "`{}` hit its whole-test timeout. Its browser record shows {:.2} s of its {:.2} s budget waiting for server responses (overlapping waits counted once). Slowest requests: {}. Re-run only the timed-out tests against the same build and URL with the suite’s normal settings before changing the app. Do not remove a session hold or service worker to fix this server wait. These response clocks include network and server queueing; they do not identify server CPU time or prove the app is correct.",
                    failure_where_of(item, failures),
                    timing.response_wait_ms / 1000.0,
                    timing.budget_ms / 1000.0,
                    slowest_parts.join("; ")
                )
            })
            .collect();
        let timing_note = lines.join("\n");
        let untimed_owned: Vec<TraceArtifact> = untimed.into_iter().cloned().collect();
        return match failure_trace_note(
            &untimed_owned,
            target,
            earlier_failures,
            api_prefixes,
            report,
        ) {
            None => Some(timing_note),
            Some(other) => Some(format!("{timing_note}\n\n{other}")),
        };
    }

    let candidates: Vec<&TraceArtifact> = items
        .iter()
        .filter(|item| trace_row_evidence(item, rep))
        .collect();
    if candidates.is_empty() {
        return None;
    }
    let mut ranked: Vec<(&TraceArtifact, usize, u8)> = candidates
        .iter()
        .enumerate()
        .map(|(i, &item)| (item, i, trace_row_tier(item, earlier_failures, rep)))
        .collect();
    ranked.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.1.cmp(&b.1)));

    let mut traced: Vec<&TraceArtifact> = Vec::with_capacity(MAX_TRACE_NOTE_TESTS);
    let mut seen_where = HashSet::new();
    for (item, idx, _) in ranked {
        let where_key = if item.spec.is_empty() {
            format!("#{idx}")
        } else {
            failure_where_of(item, failures)
        };
        if !seen_where.insert(where_key) {
            continue;
        }
        traced.push(item);
        if traced.len() == MAX_TRACE_NOTE_TESTS {
            break;
        }
    }

    let mut wrapped = false;
    let mut failed_reqs: Vec<&TraceRequest> = Vec::new();
    for item in &traced {
        for req in &item.requests {
            if req.sent.as_deref().is_some_and(wrapped_in_data) {
                wrapped = true;
            }
            if failed_request(req) {
                failed_reqs.push(req);
            }
        }
    }
    let any_failed = !failed_reqs.is_empty();
    let hidden_box = traced
        .iter()
        .find_map(|item| item.hidden_box.as_ref().and_then(hidden_box_note_ref));
    let every_count_mismatch = if !traced.is_empty()
        && traced.iter().all(|i| i.count_mismatch.is_some())
    {
        Some(
            "No listed request failed — none got a 4xx/5xx or a network error. Every failure here is a COUNT over a locator, and each row names the locator the trace recorded and the elements its failure snapshot held. Read the extra element and the selector before changing the request or the API: a match that sits inside another element (a form, a wrapper) is the selector reaching it, not the list rendering it."
                .to_string(),
        )
    } else {
        None
    };

    let missing_prefix = missing_api_prefix_requests(&traced, api_prefixes);
    let missing_keys: HashSet<String> = missing_prefix
        .iter()
        .map(|r| format!("{} {}", r.method, r.path))
        .collect();
    let every_failure_lacks_prefix = any_failed
        && failed_reqs.iter().all(|req| {
            same_origin_path(req)
                .is_some_and(|p| missing_keys.contains(&format!("{} {p}", req.method)))
        });
    let prefix_advice = if missing_prefix.is_empty() {
        String::new()
    } else {
        let parts: Vec<String> = missing_prefix
            .iter()
            .take(2)
            .map(missing_api_prefix_sentence)
            .collect();
        format!(" {}", parts.join(" "))
    };

    let mut auth_refusals = Vec::new();
    let mut only_logout_failures = any_failed;
    for &req in &failed_reqs {
        if !is_logout_request(req) {
            only_logout_failures = false;
            if same_origin_path(req).is_some() && (req.status == 401 || req.status == 403) {
                auth_refusals.push(req);
            }
        }
    }
    let every_failure_auth = any_failed && auth_refusals.len() == failed_reqs.len();
    let auth_advice = auth_refusal_advice(&traced, &rep.auth_endpoints, failures);

    let foreign_origins = foreign_origin_api_requests(&traced, api_prefixes);
    let setup_origin_lead = foreign_origins
        .first()
        .map(|f| foreign_origin_sentence(f, target))
        .unwrap_or_default();

    let stalls: Vec<Option<StalledNav<'_>>> = traced
        .iter()
        .map(|item| stalled_navigation(item, rep))
        .collect();
    let every_traced_stalls = stalls.iter().all(Option::is_some);
    let any_stalled = stalls.iter().any(Option::is_some);
    let mut stalled_waits = Vec::new();
    let mut stalled_waits_seen = HashSet::new();
    for s in stalls.iter().flatten() {
        if stalled_waits_seen.insert(s.reported.clone()) {
            stalled_waits.push(s.reported.clone());
        }
    }
    let mut stalled_assets = Vec::new();
    if every_traced_stalls {
        let mut seen_assets = HashSet::new();
        for s in stalls.iter().flatten() {
            for a in &s.assets {
                let lbl = trace_request_label(&a.method, &a.path);
                if seen_assets.insert(lbl.clone()) {
                    stalled_assets.push(lbl);
                }
            }
        }
    }

    let silent_api_requests = failed_api_requests(&traced, api_prefixes);
    let mut has_pending_requests = false;
    let mut silent_navigations = 0usize;
    for item in &traced {
        if navigation_timed_out(item, failures) {
            silent_navigations += 1;
        }
        if !has_pending_requests
            && (item.requests.iter().any(unanswered_request)
                || item
                    .last_action
                    .as_ref()
                    .is_some_and(|la| la.requests.iter().any(unanswered_request)))
        {
            has_pending_requests = true;
        }
    }
    let server_silent = silent_api_requests.len() >= 2 || silent_navigations > 0;
    let server_silent_lead = if silent_api_requests.len() >= 2 {
        format!(
            "{}\n\n",
            server_silent_reading(&silent_api_requests, silent_navigations, true)
        )
    } else {
        String::new()
    };

    let mut rows = Vec::with_capacity(traced.len());
    let mut stale_route_rows = 0usize;
    for (index, item) in traced.iter().enumerate() {
        let lead = item.lead.as_ref();
        let step = item.last_action.as_ref();
        let stall = stalls[index].as_ref();
        let stalled_nav_flag = stall.is_some();
        let stalled: Vec<&TraceRequest> = stall.map(|s| s.assets.clone()).unwrap_or_default();
        let stalled_keys: HashSet<String> = stalled.iter().map(|r| trace_request_key(r)).collect();
        let mut pending_assets: Vec<&TraceRequest> = Vec::new();
        let mut pending_keys: HashSet<String> = HashSet::new();
        for r in &item.requests {
            let k = trace_request_key(r);
            if stalled_document_subresource(r) && !stalled_keys.contains(&k) {
                pending_assets.push(r);
                pending_keys.insert(k);
            }
        }
        let mut step_requests: Vec<TraceRequest> = Vec::new();
        let mut step_keys: HashSet<String> = HashSet::new();
        if let Some(st) = step {
            if !stalled_nav_flag {
                for r in &st.requests {
                    let k = trace_request_key(r);
                    if !pending_keys.contains(&k) {
                        step_requests.push(r.clone());
                        step_keys.insert(k);
                    }
                }
            }
        }
        let mut requests: Vec<TraceRequest> = Vec::new();
        for r in &item.requests {
            let k = trace_request_key(r);
            if is_static_asset_request(r) || step_keys.contains(&k) {
                continue;
            }
            if lead.is_some_and(|l| trace_request_key(l) == k) {
                continue;
            }
            requests.push(r.clone());
        }
        let mut failed_list = Vec::new();
        let mut unanswered_list = Vec::new();
        let mut answered_list = Vec::new();
        for r in requests {
            if failed_request(&r) {
                failed_list.push(r);
            } else if unanswered_request(&r) {
                unanswered_list.push(r);
            } else {
                answered_list.push(r);
            }
        }
        let budget = stall.and_then(|s| s.budget_ms);
        let mut room = MAX_TRACE_NOTE_REQUESTS;
        let mut parts: Vec<String> = Vec::new();
        if let Some(ref cm) = item.count_mismatch {
            parts.push(count_mismatch_sentence(cm));
        }
        if let Some(st) = step.filter(|_| !stalled_nav_flag) {
            let head = format!(
                "the test's last action was {} at {}",
                st.api,
                trace_action_clock(item, st.start)
            );
            let page_before = st.page_before.as_deref().unwrap_or("");
            let page_after = st.page_after.as_deref().unwrap_or("");
            let stale_route = step_requests.is_empty()
                && !page_before.is_empty()
                && !page_after.is_empty()
                && page_before != page_after;
            if stale_route {
                stale_route_rows += 1;
                parts.push(format!(
                    "{head}, and it sent no request — the page moved from {page_before} to {page_after}. The page changed route but fetched nothing new, so it is still showing the previous route's data: check how the page reads the route (a param the route does not define is always undefined; a missing effect dependency on the route means the fetch never re-runs), not the markup or the CSS"
                ));
            } else if step_requests.is_empty() {
                parts.push(format!("{head}, and it sent no request"));
            } else {
                let shown = collapse_trace_requests(&step_requests, &item.repeated);
                let take = shown.len().min(room);
                room -= take;
                let rendered: Vec<String> = shown[..take]
                    .iter()
                    .map(|e| trace_shown_request(e, Some(TRACE_NOTE_LEAD_GOT_CHARS)))
                    .collect();
                parts.push(format!("{head}, and it sent {}", rendered.join("; ")));
            }
            if !stale_route && !page_after.is_empty() {
                if !page_before.is_empty() && page_before != page_after {
                    parts.push(format!("the page then navigated to {page_after}"));
                } else {
                    parts.push(format!("the page stayed at {page_after}"));
                }
            }
            if let Some(step_last) = step_requests.last() {
                if (400..500).contains(&step_last.status)
                    && is_logout_request(step_last)
                    && !page_before.is_empty()
                    && page_before == page_after
                {
                    parts.push(logout_ignored_sentence(step_last, Some(page_after)));
                }
            }
        } else if let Some(l) = lead {
            let one = [l.clone()];
            let collapsed = collapse_trace_requests(&one, &item.repeated);
            let txt = match collapsed.first() {
                Some(c) => trace_shown_request(c, Some(TRACE_NOTE_LEAD_GOT_CHARS)),
                None => trace_request_with_body(l, TRACE_NOTE_LEAD_GOT_CHARS),
            };
            parts.push(format!("the failing step sent {txt}"));
            room = room.saturating_sub(1);
        }
        if !failed_list.is_empty() && room > 0 {
            let shown = collapse_trace_requests(&failed_list, &item.repeated);
            let take = shown.len().min(room);
            room -= take;
            let rendered: Vec<String> = shown[..take]
                .iter()
                .map(|e| trace_shown_request(e, None))
                .collect();
            parts.push(format!("failed: {}", rendered.join("; ")));
        }
        if !stalled.is_empty() && room > 0 {
            let take = stalled.len().min(room);
            room -= take;
            let lbls: Vec<String> = stalled[..take]
                .iter()
                .map(|r| trace_request_label(&r.method, &r.path))
                .collect();
            let nav_name = stall
                .map(|s| s.reported.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("navigation");
            let budget_tail = budget
                .map(|b| {
                    format!(
                        " of the suite's {} s per-test budget",
                        (b / 1000.0).round() as i64
                    )
                })
                .unwrap_or_default();
            parts.push(format!(
                "never finished: {} — a document subresource with no response, still in flight when the {nav_name} wait ran out{budget_tail}",
                lbls.join("; ")
            ));
        }
        if !pending_assets.is_empty() && room > 0 {
            let take = pending_assets.len().min(room);
            room -= take;
            let lbls: Vec<String> = pending_assets[..take]
                .iter()
                .map(|r| trace_request_label(&r.method, &r.path))
                .collect();
            parts.push(format!(
                "had no recorded response when the test ended; that alone does not establish the cause: {}",
                lbls.join("; ")
            ));
        }
        if !unanswered_list.is_empty() && room > 0 {
            let take = unanswered_list.len().min(room);
            room -= take;
            let lbls: Vec<String> = unanswered_list[..take]
                .iter()
                .map(|r| trace_request_label(&r.method, &r.path))
                .collect();
            parts.push(format!(
                "no response recorded — possibly still in flight when the test ended or cancelled; that alone does not establish the cause: {}",
                lbls.join("; ")
            ));
        }
        if !answered_list.is_empty() && room > 0 {
            let label = if step.is_some() && !stalled_nav_flag && step_requests.is_empty() {
                "also answered (started before the action)"
            } else {
                "answered"
            };
            let shown = collapse_trace_requests(&answered_list, &item.repeated);
            let take = shown.len().min(room);
            let rendered: Vec<String> = shown[..take]
                .iter()
                .map(|e| trace_shown_request(e, None))
                .collect();
            parts.push(format!("{label}: {}", rendered.join("; ")));
        }
        if !item.console.is_empty() {
            let lines: Vec<String> = item
                .console
                .iter()
                .take(2)
                .map(|l| rune_slice_max(&trace_console_line(l), 160).0)
                .collect();
            parts.push(format!("console: {}", lines.join(" | ")));
        }
        let others: Vec<&TraceContextEvidence> = item
            .other_contexts
            .iter()
            .filter(|c| !c.requests.is_empty())
            .take(2)
            .collect();
        for (oi, ctx) in others.iter().enumerate() {
            let label = if oi == 0 {
                "a second browser context, opened by the test for set-up and not the page the assertion ran on"
            } else {
                "another browser context the test opened"
            };
            let r_lines: Vec<String> = ctx
                .requests
                .iter()
                .take(2)
                .map(trace_request_line)
                .collect();
            parts.push(format!("{label}: {}", r_lines.join("; ")));
        }
        if parts.is_empty() && item.hidden_box.is_some() {
            parts.push(
                "the failing assertion resolved its locator and Playwright calls the element hidden"
                    .to_string(),
            );
        }
        rows.push(format!(
            "  {}. {} — {}",
            index + 1,
            failure_where_of(item, failures),
            parts.join(" — ")
        ));
    }

    let distinct: HashSet<String> = candidates
        .iter()
        .enumerate()
        .map(|(i, item)| {
            if item.spec.is_empty() {
                format!("#{i}")
            } else {
                failure_where_of(item, failures)
            }
        })
        .collect();
    let more = if distinct.len() > traced.len() {
        format!(
            "\n  … and {} more traced failures",
            distinct.len() - traced.len()
        )
    } else {
        String::new()
    };

    let all_unattributed = traced.iter().all(|i| i.unattributed);
    let all_nav_never_finished =
        !candidates.is_empty() && candidates.iter().all(|i| navigation_never_finished(i));
    let transport = if all_nav_never_finished {
        trace_transport_failure_of(&candidates)
    } else {
        None
    };
    let transport_lead = match &transport {
        Some(t) => {
            let gzip_hint = if t.err == "net::ERR_CONTENT_DECODING_FAILED" {
                "A body whose gzip `content-encoding` no longer matches its bytes does this; a `vite preview` over a build must be started with `MOL_E2E_PREVIEW_PLUGIN=0 npx vite preview --host 127.0.0.1 --port 4173 --strictPort`. "
            } else {
                ""
            };
            format!(
                "Every failure this run traced is the same browser TRANSPORT failure: `page.goto` timed out because the document at {} ended `{}` — the page never loaded, so none of these failures is the app's code or a selector. {gzip_hint}Fix the server before the app.\n\n",
                t.where_, t.err
            )
        }
        None => String::new(),
    };

    let stalled_lead = if transport.is_none() && !stalled_assets.is_empty() {
        let (noun, pronoun) = if stalled_assets.len() == 1 {
            ("subresource", "it")
        } else {
            ("subresources", "them")
        };
        let next_step = if rep.production_build_advised {
            "the run's own test note already names the next measurement — the same suite against a production build, because the dev server's page load is not the built app's — take that one step first, and come back to the app only if the same navigation times out there too with a stalled asset in the trace.\n\n".to_string()
        } else {
            format!(
                "re-run the same tests once, unchanged, against {target} before editing anything, and if the stall repeats measure that exact fetch (`curl -o /dev/null -w '%{{time_starttransfer}} %{{time_total}}' <url>`) before treating it as the app's.\n\n"
            )
        };
        format!(
            "Every failure this run traced is a navigation the runner reported failing ({}), and the document's own {noun} {} never got a response — the navigation was waiting on {pronoun} when the test's budget ran out. That is the host or the network serving the asset, not the app's state or a selector: {next_step}",
            stalled_waits.join(", "),
            stalled_assets.join(", ")
        )
    } else {
        String::new()
    };

    let every_stale_route = stale_route_rows > 0
        && stale_route_rows == traced.len()
        && !any_failed
        && !any_stalled
        && !all_unattributed
        && transport.is_none();
    let stale_route_lead = if every_stale_route {
        "Every failure this run traced is the same shape: the failing action asked the API for nothing and the page changed route, so the page is still showing the data it fetched for the route before. Read how each page derives its query from the route — a param the route does not define is always undefined, and a missing effect dependency on the route means the fetch never re-runs — before touching the markup or the CSS.\n\n"
    } else {
        ""
    };

    let mut missing_order = Vec::new();
    let mut missing_by_resp: HashMap<String, &TraceMissingText> = HashMap::new();
    for item in &traced {
        let Some(ref m) = item.missing_text else {
            continue;
        };
        let key = format!("{} {}\0{}", m.method, m.path, m.text);
        match missing_by_resp.get(&key) {
            None => {
                missing_order.push(key.clone());
                missing_by_resp.insert(key, m);
            }
            Some(prev) if !prev.dropped && m.dropped => {
                missing_by_resp.insert(key, m);
            }
            _ => {}
        }
    }
    let missing_text_lead = if missing_order.is_empty() {
        String::new()
    } else {
        let parts: Vec<String> = missing_order
            .iter()
            .take(2)
            .map(|k| missing_text_sentence(missing_by_resp[k]))
            .collect();
        format!("{}\n\n", parts.join(" "))
    };

    let mut rc_order = Vec::new();
    let mut rc_map: HashMap<String, &TraceReadContradiction> = HashMap::new();
    for item in &traced {
        let Some(ref rc) = item.read_contradiction else {
            continue;
        };
        let key = format!("{}\0{} {}", rc.field, rc.write.method, rc.write.path);
        rc_map.entry(key.clone()).or_insert_with(|| {
            rc_order.push(key);
            rc
        });
    }
    let read_contradiction_lead = if rc_order.is_empty() {
        String::new()
    } else {
        let parts: Vec<String> = rc_order
            .iter()
            .take(2)
            .map(|k| read_contradiction_sentence(rc_map[k]))
            .collect();
        format!("{}\n\n", parts.join(" "))
    };

    let mut fr_order = Vec::new();
    let mut fr_map: HashMap<String, FormResetEvidence<'_>> = HashMap::new();
    for item in &traced {
        let Some(fr) = form_reset_of(item) else {
            continue;
        };
        let key = format!("{} {}\0{}", fr.request.method, fr.request.path, fr.field);
        fr_map.entry(key.clone()).or_insert_with(|| {
            fr_order.push(key);
            fr
        });
    }
    let form_reset_lead = if fr_order.is_empty() {
        String::new()
    } else {
        let parts: Vec<String> = fr_order
            .iter()
            .take(2)
            .map(|k| form_reset_sentence(&fr_map[k]))
            .collect();
        format!("{}\n\n", parts.join(" "))
    };

    let loop_group = traced
        .iter()
        .flat_map(|item| item.repeated.iter())
        .filter(|g| g.count >= TRACE_NOTE_LOOP_REPEATS)
        .max_by_key(|g| g.count);
    let loop_lead = match loop_group {
        Some(g) => format!(
            "{}\n\n",
            request_loop_sentence(g, trace_call_site_of(g, &rep.call_sites))
        ),
        None => String::new(),
    };

    let header = if all_unattributed {
        format!(
            "The platform read the failing tests' own Playwright traces from the run against {target} (what each page sent and got — the requests their contexts recorded, with no claim about which action caused them, then the ones that failed, the ones that got no response, and the last answered ones):\n"
        )
    } else {
        format!(
            "The platform read the failing tests' own Playwright traces from the run against {target} (what each page sent and got — first what the test's last action sent and where the page went next, then the requests that failed, the ones that got no response, and its last answered ones):\n"
        )
    };

    let closing = if any_failed {
        if every_failure_lacks_prefix || only_logout_failures {
            String::new()
        } else if every_failure_auth {
            auth_advice.clone()
        } else {
            format!(
                "A click that changed nothing is usually one of these requests failing, not the selector: read the handler this route reaches in your own source, and stop `catch`-ing the request of a user action silently — log it.{auth_advice}"
            )
        }
    } else if any_stalled {
        if rep.production_build_advised {
            "No listed request failed — none got a 4xx/5xx or a network error — but a navigation the runner reported failing was still waiting on a document subresource that never answered. Do not read this as a page-state bug, and do not re-run the same tests unchanged: the run’s own test note names the production build as the next measurement — take that one step first, and change the app only if the same navigation times out there with no stalled asset in the trace.".to_string()
        } else {
            "No listed request failed — none got a 4xx/5xx or a network error — but the document did not finish loading because its own subresource never answered. Do not read this as a page-state bug: re-run these tests against the same URL first, and change the app only if the same navigation times out again with no stalled asset in the trace.".to_string()
        }
    } else if all_unattributed {
        "No listed request failed — none got a 4xx/5xx or a network error. The trace held more than one browser context and nothing ties a page to the failing assertion, so no action or URL is attributed here: read the requests above together with the runner’s own failure text to tell which page the test asserted on, and read that page’s state, not the selector.".to_string()
    } else if every_stale_route {
        "No listed request failed — none got a 4xx/5xx or a network error — and the failing action sent no request at all, so there is no response to read. The page changed route and fetched nothing, which is why it still shows the previous route’s data: fix how the page reads the route, not the selector.".to_string()
    } else if let Some(hb) = hidden_box {
        hb
    } else if server_silent {
        format!(
            "No listed request failed — none got a 4xx/5xx or a network error — but {} Re-run only these tests against {target} (`--last-failed`) or inspect the app's runtime log for the same window to distinguish the cause.",
            server_silent_reading(&silent_api_requests, silent_navigations, false)
        )
    } else if let Some(ecm) = every_count_mismatch {
        ecm
    } else if has_pending_requests {
        "No listed request failed with a 4xx/5xx or a network error, but some requests have no recorded response. This does not establish whether the server stalled or the browser cancelled the request. Read the pending paths alongside the failed action and its timeout.".to_string()
    } else {
        "No listed request failed with a 4xx/5xx or a network error. That does not establish that its response body or the page state was correct. Read what the test's last action sent (the first line of each row) and what the page did next: a request that answered (2xx included) while the page still did not show the state the assertion waited on is the fact to read — its status and response body, not the selector. If the request is not the one the test meant — an unfollow sent where the test clicked follow — the state the action read was stale before it.".to_string()
    };

    let wrapped_note = if wrapped {
        " The API received a body wrapped in `data`: app-http’s `post(url, data, config)` / `put(url, data, config)` / `patch(url, data, config)` take the body as their SECOND argument — `post('/users', { user })`, not `post('/users', { data: { user } })`."
    } else {
        ""
    };

    Some(format!(
        "{server_silent_lead}{loop_lead}{read_contradiction_lead}{form_reset_lead}{missing_text_lead}{transport_lead}{setup_origin_lead}{stalled_lead}{stale_route_lead}{header}{}{more}\n{closing}{prefix_advice}{wrapped_note}",
        rows.join("\n")
    ))
}

// ── Playwright config trace detection & diagnosis_trace_command ──────────────

fn is_word_or_hyphen_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn trace_settings(text: &str) -> Vec<String> {
    let code = code_with_module_specifiers(text);
    let bytes = text.as_bytes();
    let mut modes = Vec::new();
    for caps in RE_TRACE_SETTING_RAW.captures_iter(text) {
        let Some(full) = caps.get(0) else {
            continue;
        };
        if full.end() < bytes.len() && is_word_or_hyphen_byte(bytes[full.end()]) {
            continue;
        }
        if code.get(full.start()..full.start() + "trace:".len()) != Some("trace:") {
            continue;
        }
        if let Some(m) = caps.get(1) {
            modes.push(m.as_str().to_string());
        }
    }
    modes
}

/// Reports whether a Playwright config records traces for failing tests regardless of retries.
pub fn suite_records_traces(config_text: &str) -> bool {
    let settings = trace_settings(config_text);
    !settings.is_empty()
        && settings
            .iter()
            .all(|m| m == "on" || m == "retain-on-failure")
}

fn suite_traces_on_retry(config_text: &str) -> Option<String> {
    trace_settings(config_text)
        .into_iter()
        .find(|m| m == "on-first-retry" || m == "on-all-retries")
}

fn unquote_shell_arg(word: &str) -> &str {
    let b = word.as_bytes();
    if b.len() >= 2 && (b[0] == b'\'' || b[0] == b'"') && b[b.len() - 1] == b[0] {
        &word[1..word.len() - 1]
    } else {
        word
    }
}

fn playwright_option(command: &str, name: &str) -> Option<String> {
    let args = located_command_segments(command)
        .into_iter()
        .filter_map(|l| l.segment)
        .find(|s| s.program == "playwright" && s.args.first().map(|a| a.as_str()) == Some("test"))
        .map(|s| s.args)?;
    let mut found: Option<String> = None;
    let prefix = format!("{name}=");
    let mut i = 1usize;
    while i < args.len() {
        let word = unquote_shell_arg(&args[i]);
        if word == "--" {
            break;
        }
        if word == name {
            i += 1;
            let val = args
                .get(i)
                .map(|w| unquote_shell_arg(w))
                .unwrap_or("")
                .to_string();
            found = Some(val);
        } else if let Some(rest) = word.strip_prefix(&prefix) {
            found = Some(unquote_shell_arg(rest).to_string());
        } else if RE_PW_VALUE_FLAG.is_match(word) {
            i += 1;
        }
        i += 1;
    }
    found
}

/// Reports whether `command` pins `--retries=0` (either spelling).
pub fn names_no_retries(command: &str) -> bool {
    playwright_option(&logical_command_text(command), "--retries").as_deref() == Some("0")
}

fn names_trace_mode(command: &str) -> bool {
    playwright_option(command, "--trace").is_some()
}

fn playwright_option_offset(command: &str) -> Option<usize> {
    for located in located_command_segments(command) {
        let (Some(seg), Some(start), Some(end)) = (located.segment, located.start, located.end)
        else {
            continue;
        };
        if located.program_offset.is_none() || !RE_PW_TEST_SEGMENT.is_match(&seg.text) {
            continue;
        }
        return statement_argument_end(command, start, end);
    }
    None
}

fn starts_with_type_keyword(clause: &str) -> bool {
    let trimmed = clause.trim();
    let Some(rest) = trimmed.strip_prefix("type") else {
        return false;
    };
    rest.as_bytes()
        .first()
        .is_none_or(|&b| !b.is_ascii_alphanumeric() && b != b'_' && b != b'$')
}

fn relative_imports(text: &str) -> Vec<String> {
    let code = code_with_module_specifiers(text);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |spec: &str| {
        if !spec.is_empty() && seen.insert(spec.to_string()) {
            out.push(spec.to_string());
        }
    };
    for caps in RE_IMPORT_EXPORT_FROM.captures_iter(&code) {
        let q1 = caps.get(3).map(|m| m.as_str()).unwrap_or("");
        let q2 = caps.get(5).map(|m| m.as_str()).unwrap_or("");
        let clause = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let spec = caps.get(4).map(|m| m.as_str()).unwrap_or("");
        if q1 == q2
            && !starts_with_type_keyword(clause)
            && (spec.starts_with("./") || spec.starts_with("../"))
        {
            add(spec);
        }
    }
    for caps in RE_REQUIRE_IMPORT_CALL.captures_iter(&code) {
        if caps.get(1).map(|m| m.as_str()) == caps.get(3).map(|m| m.as_str()) {
            if let Some(m) = caps.get(2) {
                add(m.as_str());
            }
        }
    }
    for caps in RE_BARE_RELATIVE_IMPORT.captures_iter(&code) {
        if caps.get(1).map(|m| m.as_str()) == caps.get(3).map(|m| m.as_str()) {
            if let Some(m) = caps.get(2) {
                add(m.as_str());
            }
        }
    }
    out
}

fn uses_imported_settings(text: &str, specifier: &str) -> bool {
    let code = code_with_module_specifiers(text);
    let mut bindings: Vec<String> = Vec::new();
    for caps in RE_IMPORT_EXPORT_FROM.captures_iter(&code) {
        let q1 = caps.get(3).map(|m| m.as_str()).unwrap_or("");
        let q2 = caps.get(5).map(|m| m.as_str()).unwrap_or("");
        let clause = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let spec = caps.get(4).map(|m| m.as_str()).unwrap_or("");
        if q1 != q2 || starts_with_type_keyword(clause) || spec != specifier {
            continue;
        }
        if caps.get(1).map(|m| m.as_str()) == Some("export") {
            return true;
        }
        for tok in RE_IDENT_TOKENS.find_iter(clause) {
            bindings.push(tok.as_str().to_string());
        }
    }
    for caps in RE_VAR_REQUIRE_IMPORT.captures_iter(&code) {
        if caps.get(2).map(|m| m.as_str()) == caps.get(4).map(|m| m.as_str())
            && caps.get(3).map(|m| m.as_str()) == Some(specifier)
        {
            if let Some(name) = caps.get(1) {
                bindings.push(name.as_str().to_string());
            }
        }
    }
    for name in bindings {
        let pat = format!(
            r"(?:\.\.\.\s*|export\s+default\s+(?:defineConfig\s*\(\s*)?|module\.exports\s*=\s*){}\b",
            escape_regex_literal(&name)
        );
        if Regex::new(&pat).is_ok_and(|re| re.is_match(&code)) {
            return true;
        }
    }
    false
}

fn trace_module_names(target: &str) -> Vec<String> {
    let ext = RE_MODULE_EXT.find(target).map(|m| m.as_str()).unwrap_or("");
    let stem = &target[..target.len() - ext.len()];
    let replacements: &[&str] = match ext {
        ".js" => &[".jsx", ".ts", ".tsx"],
        ".jsx" => &[".tsx"],
        ".cjs" => &[".cts"],
        ".mjs" => &[".mts"],
        "" => &[".js", ".ts", ".jsx", ".tsx", ".cjs", ".mjs", ".cts", ".mts"],
        _ => &[],
    };
    let mut out = vec![target.to_string()];
    for suffix in replacements {
        out.push(format!("{stem}{suffix}"));
    }
    out
}

fn trace_directory_of(p: &str) -> &str {
    match p.rfind('/') {
        Some(at) if at > 0 => &p[..at],
        _ => "/",
    }
}

fn trace_normalized_path(p: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for part in p.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            out.pop();
        } else {
            out.push(part);
        }
    }
    format!("/{}", out.join("/"))
}

fn trace_under(base: &str, p: &str) -> String {
    if p.starts_with('/') {
        trace_normalized_path(p)
    } else {
        trace_normalized_path(&format!("{base}/{p}"))
    }
}

pub type ReadFileFn<'a> = Box<
    dyn Fn(String) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>>
        + Send
        + Sync
        + 'a,
>;
pub type ReadDirFn<'a> = Box<
    dyn Fn(String) -> Pin<Box<dyn Future<Output = Result<Vec<DirEntry>, String>> + Send + 'a>>
        + Send
        + Sync
        + 'a,
>;

/// Arguments configuring [`diagnosis_trace_command`].
pub struct DiagnosisTraceArgs<'a> {
    pub command: String,
    pub cwd: Option<String>,
    pub read_file: Option<ReadFileFn<'a>>,
    pub read_dir: Option<ReadDirFn<'a>>,
    pub approved_exclusions: Vec<String>,
}

impl<'a> DiagnosisTraceArgs<'a> {
    /// Builds [`DiagnosisTraceArgs`] wired to an [`ExecutionBackend`].
    pub fn from_backend(
        command: impl Into<String>,
        cwd: Option<String>,
        backend: &'a dyn ExecutionBackend,
        approved_exclusions: Vec<String>,
    ) -> Self {
        Self {
            command: command.into(),
            cwd,
            read_file: Some(Box::new(move |path| {
                Box::pin(async move { backend.read_file(&path).await })
            })),
            read_dir: Some(Box::new(move |path| {
                Box::pin(async move { backend.read_dir(&path).await })
            })),
            approved_exclusions,
        }
    }
}

#[derive(Clone)]
struct TraceConfigFile {
    path: String,
    text: String,
}

async fn read_run_config(args: &DiagnosisTraceArgs<'_>) -> String {
    let Some(ref read_file) = args.read_file else {
        return String::new();
    };
    let Some(base) = suite_run_directory(&args.command, args.cwd.as_deref()) else {
        return String::new();
    };
    let pw_args = located_command_segments(&args.command)
        .into_iter()
        .filter_map(|l| l.segment)
        .find(|s| s.program == "playwright" && s.args.first().map(|a| a.as_str()) == Some("test"))
        .map(|s| s.args)
        .unwrap_or_default();
    let mut explicit = String::new();
    let mut i = 1usize;
    while i < pw_args.len() {
        let arg = unquote_shell_arg(&pw_args[i]);
        if arg == "--" {
            break;
        }
        if arg == "--config" || arg == "-c" {
            i += 1;
            explicit = pw_args
                .get(i)
                .map(|w| unquote_shell_arg(w))
                .unwrap_or("")
                .to_string();
        } else if let Some(rest) = arg.strip_prefix("--config=") {
            explicit = unquote_shell_arg(rest).to_string();
        } else if let Some(rest) = arg.strip_prefix("-c") {
            if !rest.is_empty() {
                explicit = unquote_shell_arg(rest).to_string();
            }
        }
        i += 1;
    }

    let mut directories: HashMap<String, Vec<DirEntry>> = HashMap::new();
    let mut dir_queried: HashSet<String> = HashSet::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut config_reads = 0usize;
    let mut import_reads = 0usize;

    async fn list_dir<'a>(
        p: &str,
        read_dir: &Option<ReadDirFn<'a>>,
        directories: &mut HashMap<String, Vec<DirEntry>>,
        dir_queried: &mut HashSet<String>,
    ) -> Option<Vec<DirEntry>> {
        if !dir_queried.contains(p) {
            if dir_queried.len() >= 6 {
                return None;
            }
            dir_queried.insert(p.to_string());
            if let Some(rd) = read_dir {
                if let Ok(entries) = rd(p.to_string()).await {
                    directories.insert(p.to_string(), entries.clone());
                    return Some(entries);
                }
            }
            return None;
        }
        directories.get(p).cloned()
    }

    async fn read_one<'a>(
        p: &str,
        imported: bool,
        read_file: &ReadFileFn<'a>,
        seen: &mut HashSet<String>,
        config_reads: &mut usize,
        import_reads: &mut usize,
    ) -> Option<TraceConfigFile> {
        let norm = trace_normalized_path(p);
        if seen.contains(&norm) {
            return None;
        }
        if imported && *import_reads >= TRACE_IMPORT_READ_BUDGET {
            return None;
        }
        if !imported && *config_reads >= TRACE_CONFIG_READ_BUDGET {
            return None;
        }
        seen.insert(norm.clone());
        if imported {
            *import_reads += 1;
        } else {
            *config_reads += 1;
        }
        match read_file(norm.clone()).await {
            Ok(text) if !text.is_empty() => Some(TraceConfigFile { path: norm, text }),
            _ => None,
        }
    }

    async fn filter_existing<'a>(
        names: Vec<String>,
        read_dir: &Option<ReadDirFn<'a>>,
        directories: &mut HashMap<String, Vec<DirEntry>>,
        dir_queried: &mut HashSet<String>,
    ) -> Vec<String> {
        let Some(first) = names.first() else {
            return Vec::new();
        };
        let dir = trace_directory_of(first).to_string();
        let Some(entries) = list_dir(&dir, read_dir, directories, dir_queried).await else {
            return names;
        };
        names
            .into_iter()
            .filter(|name| {
                let base_name = name.rsplit('/').next().unwrap_or(name);
                entries
                    .iter()
                    .any(|e| e.entry_type == DirEntryType::File && e.name == base_name)
            })
            .collect()
    }

    let config_path = if explicit.is_empty() {
        base.clone()
    } else {
        trace_under(&base, &explicit)
    };
    let mut is_config_dir = explicit.is_empty() || config_path == "/";
    if !is_config_dir {
        let parent = trace_directory_of(&config_path).to_string();
        if let Some(entries) =
            list_dir(&parent, &args.read_dir, &mut directories, &mut dir_queried).await
        {
            let base_name = config_path.rsplit('/').next().unwrap_or(&config_path);
            if entries
                .iter()
                .any(|e| e.entry_type == DirEntryType::Directory && e.name == base_name)
            {
                is_config_dir = true;
            }
        }
    }
    let candidates = if is_config_dir {
        let all = PLAYWRIGHT_CONFIG_NAMES
            .iter()
            .map(|name| trace_under(&config_path, name))
            .collect();
        filter_existing(all, &args.read_dir, &mut directories, &mut dir_queried).await
    } else {
        vec![config_path]
    };

    let mut found: Option<TraceConfigFile> = None;
    for candidate in candidates {
        if let Some(file) = read_one(
            &candidate,
            false,
            read_file,
            &mut seen,
            &mut config_reads,
            &mut import_reads,
        )
        .await
        {
            found = Some(file);
            break;
        }
    }
    let Some(found) = found else {
        return String::new();
    };

    struct TargetResolver<'r, 'a> {
        read_file: &'r ReadFileFn<'a>,
        read_dir: &'r Option<ReadDirFn<'a>>,
        directories: HashMap<String, Vec<DirEntry>>,
        dir_queried: HashSet<String>,
        seen: HashSet<String>,
        config_reads: usize,
        import_reads: usize,
    }

    async fn resolve_target(
        resolver: &mut TargetResolver<'_, '_>,
        target: String,
        depth: usize,
    ) -> Option<TraceConfigFile> {
        let names = filter_existing(
            trace_module_names(&target),
            resolver.read_dir,
            &mut resolver.directories,
            &mut resolver.dir_queried,
        )
        .await;
        for name in names {
            if let Some(file) = read_one(
                &name,
                true,
                resolver.read_file,
                &mut resolver.seen,
                &mut resolver.config_reads,
                &mut resolver.import_reads,
            )
            .await
            {
                return Some(file);
            }
        }
        if resolver.read_dir.is_none() || depth > 1 {
            return None;
        }
        let entries = list_dir(
            &target,
            resolver.read_dir,
            &mut resolver.directories,
            &mut resolver.dir_queried,
        )
        .await?;
        let has_pkg = entries
            .iter()
            .any(|e| e.name == "package.json" && e.entry_type == DirEntryType::File);
        if has_pkg
            && let Some(metadata) = read_one(
                &trace_under(&target, "package.json"),
                true,
                resolver.read_file,
                &mut resolver.seen,
                &mut resolver.config_reads,
                &mut resolver.import_reads,
            )
            .await
        {
            let Ok(Value::Object(pkg)) = serde_json::from_str::<Value>(&metadata.text) else {
                return None;
            };
            if let Some(main_val) = pkg
                .get("main")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let joined = trace_under(&target, main_val);
                if joined != target
                    && let Some(file) = Box::pin(resolve_target(resolver, joined, depth + 1)).await
                {
                    return Some(file);
                }
            }
        }
        let idx_names = filter_existing(
            trace_module_names(&trace_under(&target, "index")),
            resolver.read_dir,
            &mut resolver.directories,
            &mut resolver.dir_queried,
        )
        .await;
        for name in idx_names {
            if let Some(file) = read_one(
                &name,
                true,
                resolver.read_file,
                &mut resolver.seen,
                &mut resolver.config_reads,
                &mut resolver.import_reads,
            )
            .await
            {
                return Some(file);
            }
        }
        None
    }

    let mut resolver = TargetResolver {
        read_file,
        read_dir: &args.read_dir,
        directories,
        dir_queried,
        seen,
        config_reads,
        import_reads,
    };

    let mut imports: HashMap<String, Vec<TraceConfigFile>> = HashMap::new();
    let mut level = vec![found.clone()];
    for _depth in 0..2 {
        if level.is_empty() {
            break;
        }
        let mut next = Vec::new();
        for file in level {
            for spec in relative_imports(&file.text) {
                let target = trace_under(trace_directory_of(&file.path), &spec);
                let Some(imported) = resolve_target(&mut resolver, target, 0).await else {
                    continue;
                };
                if uses_imported_settings(&file.text, &spec) {
                    imports
                        .entry(file.path.clone())
                        .or_default()
                        .push(imported.clone());
                }
                next.push(imported);
            }
        }
        level = next;
    }

    fn effective(
        file: &TraceConfigFile,
        imports: &HashMap<String, Vec<TraceConfigFile>>,
        visited: &mut HashSet<String>,
    ) -> String {
        if !visited.insert(file.path.clone()) {
            return String::new();
        }
        if !trace_settings(&file.text).is_empty() {
            return file.text.clone();
        }
        let mut parts = vec![file.text.clone()];
        if let Some(children) = imports.get(&file.path) {
            for child in children {
                let sub = effective(child, imports, visited);
                if !sub.is_empty() {
                    parts.push(sub);
                }
            }
        }
        parts.join("\n")
    }
    let mut visited = HashSet::new();
    effective(&found, &imports, &mut visited)
}

/// Adds `--trace=retain-on-failure` to a diagnosis Playwright run when its suite config
/// would otherwise leave no trace behind.
pub async fn diagnosis_trace_command(args: DiagnosisTraceArgs<'_>) -> DiagnosisTraceRewrite {
    let unchanged = DiagnosisTraceRewrite {
        command: args.command.clone(),
        change: None,
    };
    if names_trace_mode(&args.command) || !is_playwright_run_command(&args.command) {
        return unchanged;
    }
    let target = playwright_command_target(&args.command, false);
    if target != "local" && !names_no_retries(&args.command) {
        return unchanged;
    }
    let diag_ctx = DiagnosisRunContext {
        approved_exclusions: args.approved_exclusions.clone(),
        platform_proof: false,
    };
    if target == "local" && !is_diagnosis_run(&args.command, Some(&diag_ctx)) {
        return unchanged;
    }
    let config = read_run_config(&args).await;
    if suite_records_traces(&config) {
        return unchanged;
    }
    let retry_trace = suite_traces_on_retry(&config);
    let Some(at) = playwright_option_offset(&args.command) else {
        return unchanged;
    };
    let reason = match retry_trace {
        None => {
            let suffix = if RE_TRACE_KEY.is_match(&config) {
                ""
            } else {
                " (it sets none)"
            };
            format!("the suite's config records no trace for a failure{suffix}")
        }
        Some(rt) => {
            format!("the suite records traces only on a retry (`{rt}`), and this run allows none")
        }
    };
    DiagnosisTraceRewrite {
        command: format!(
            "{} {DIAGNOSIS_TRACE_FLAG}{}",
            &args.command[..at],
            &args.command[at..]
        ),
        change: Some(format!(
            "Added `{DIAGNOSIS_TRACE_FLAG}`: {reason}, and a failing test's own network log is what the platform reads the cause from. It keeps a trace only for a test that fails; the recording still runs for every action of every test and slows each one, so measure a timing budget once with `--trace=off` before changing the app."
        )),
    }
}
