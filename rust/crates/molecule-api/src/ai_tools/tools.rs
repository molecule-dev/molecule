//! Guarded AI tool suite (`build_tools`) and installed-package / background-task helpers.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

use chrono::Utc;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use super::{
    added_redaction_mask,
    edit_excerpt::{
        CharSpan, add_change_span, changed_span, count_lines, render_edit_excerpt,
        render_small_file,
    },
    input_normalizer::{
        GuardOptions, NormalizableSchema, ToolHandlerError, ToolInputError, guard_tool_execute,
        missing_param_error,
    },
    line_diff::diff_line_count,
    redact_secrets, redact_secrets_in_code,
    schemas::{ALL_TOOL_SCHEMA_NAMES, tool_schemas},
    shell_quote, strip_control_chars,
    types::{
        AiTool, BoxFuture, DirEntry, DirEntryType, ExecOptions, ExecResult, ExecutionBackend,
        FileChangeEvent, FileChangeKind, FileDiffEvent, ToolBuildConfig,
    },
    utilities::{
        BRACE_GLOB_HINT, DEFAULT_SEARCH_EXCLUDED_DIRS, MAX_BATCH_READ_FILES, MAX_FIND_RESULTS,
        MAX_HTML_INLINE_CHARS, MAX_READ_CALL_CHARS, MAX_READ_RETURN_CHARS, MAX_READ_SIZE,
        MAX_SEARCH_CONTEXT_LINES, MAX_SEARCH_RESULTS, MAX_WRITE_SIZE, READ_RESULT_ENVELOPE_CHARS,
        SMALL_FILE_WHOLE_CHARS, command_starts_with_cd_into, directory_read_hint, empty_call_error,
        expand_brace_glob, find_path_args, find_pattern_args, fused_line, html_outline,
        is_command_timeout, is_env_file_path, is_outside_root, lines_within_serialized,
        literal_dir_prefix, parse_check_command, parse_check_problem, path_arg_error,
        posix_normalize, resolve_path, same_module_note, search_timeout_error, serialized_chars,
        slice_lines, trim_utf8, whitespace_tolerant_replace,
    },
    utilities_failures::{TOOL_RESULT_CHARS, running_log_read_command},
};

/// Closing advice on an over-budget message for a non-suite command.
pub const SPLIT_WORK_ADVICE: &str = "Run a smaller unit per command (one test file, one build step) instead of chaining a build and a whole suite.";

/// Closing advice on an over-budget message for a test suite command.
pub const SUITE_OVER_BUDGET_ADVICE: &str = "A test suite is not a bigger unit to split: stopped here it reports no tally at all, so nothing in this result says which test or request never finished — run it in the background (`run_in_background`, then `wait_for_task`), which takes it off this budget and writes its output to a log, and read that log (or the app's own log) for what it was waiting on.";

pub(crate) const OVER_CEILING_GRACE_DEFAULT_MS: u64 = 45_000;
pub(crate) const CEILING_FITTED_SLACK_SECONDS: f64 = 30.0;
const SEARCH_TIMEOUT_MS: u64 = 10_000;
pub(crate) const CEILING_NOTE_MIN_USED: f64 = 0.5;
const MAX_REPORTED_REPLACEMENT_FAILURES: usize = 5;
const LIST_FILES_HEAD_ENTRIES: usize = 20;
const BINARY_SAMPLE_CHARS: usize = 512;
const BINARY_MIN_REPLACEMENTS: usize = 8;
const BINARY_REPLACEMENT_DENSITY: f64 = 0.05;
const OUTSIDE_WORKSPACE_ERROR: &str = "Access denied: path resolves outside the project workspace";
const MOLECULE_CATALOG_POINTER: &str = "use find_package(query) to search the @molecule catalog by what you need, and read_molecule_doc(name) for one package";
pub(crate) const FILTERED_EXIT_NOTE: &str = "No exit code is reported for this run: a stage after the test runner produced the pipeline’s code (or the code says 0 beside a failure in the tally), so read the pass/fail tally in the log instead.";
pub(crate) const UNPLACED_KEPT_NOTE: &str = "The suite sits inside a `sh -c` string, so its stages cannot be placed in the command’s own text; nothing follows the runner there, so the exit code above is the run’s own — read the pass/fail tally in the log for the verdict.";
pub(crate) const UNPLACED_PIPED_NOTE: &str = "The suite sits inside a `sh -c` string, so its stages cannot be placed in the command’s own text, and a stage after the runner may have produced the pipeline’s code: none is reported, so read the pass/fail tally in the log instead.";
pub(crate) const TASK_END_LOOK_MS: u64 = 3_000;
pub(crate) const TASK_POLL_MS: u64 = 2_000;
pub(crate) const TASK_OUTPUT_END_BYTES: usize = 4_000;

const SANDBOX_STARTING_BACKOFF_MS: &[u64] = &[300, 800, 1_500];

const BINARY_FILE_EXTENSIONS: &[&str] = &[
    "avif", "gif", "gz", "ico", "jpeg", "jpg", "otf", "pdf", "png", "tgz", "ttf", "wasm", "webp",
    "woff", "woff2", "zip",
];

pub(crate) static RE_TASK_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^mol-bg-[a-z0-9]+-[a-z0-9]+$").expect("valid regex"));
static RE_MOLECULE_DIST_READ: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"node_modules/@molecule/([a-z0-9-]+)/dist/").expect("valid regex")
});
static RE_MOLECULE_NODE_MODULES_PKG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"node_modules/(@molecule/[^/]+)/").expect("valid regex"));
static RE_NODE_MODULES_ENTRY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|/)node_modules(?:/|$)").expect("valid regex"));
static RE_NODE_MODULES_PKG_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"node_modules/((?:@[^/]+/)?[^/]+)(?:/|$)").expect("valid regex"));
static RE_SCOPE_ONLY_PKG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^@[^/]+$").expect("valid regex"));
static RE_MOL_SCRATCH_PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|/)\.mol-scratch(?:/|$)").expect("valid regex"));
static RE_SAFE_EXCLUDED_DIR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]+$").expect("valid regex"));
static RE_TRAILING_DIGITS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(\d+)\s*$").expect("valid regex"));
pub(crate) static RE_ALL_DIGITS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+$").expect("valid regex"));
static RE_SANDBOX_NOT_FOUND_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^SandboxNotFound(?:Error)?$").expect("valid regex"));
static RE_SANDBOX_STARTING_MSG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)not (?:found|running)|notfound|not attached|still starting")
        .expect("valid regex")
});
static RE_PKG_CATALOG_MOLECULE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(^|/)node_modules/@molecule$").expect("valid regex"));
static RE_PKG_CATALOG_ROOT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(^|/)node_modules$").expect("valid regex"));
static RE_JSX_IN_TS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)Expected ">" but found|JSX"#).expect("valid regex"));
static RE_NOT_FOUND_MSG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)No such file or directory|does not exist|ENOENT").expect("valid regex")
});
static RE_LIST_NOT_FOUND_MSG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)No such file or directory|cannot access|does not exist|ENOENT")
        .expect("valid regex")
});
static RE_MOL_BRIDGE_COMMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<!--\s*mol:[a-z0-9-]+-(?:bridge|shim)").expect("valid regex"));
static RE_IMPORT_BLOCK_DOUBLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(?:\s*import\b[^;]*?\bfrom\s+"([^"]+)"\s*;?)+\s*$"#).expect("valid regex")
});
static RE_IMPORT_BLOCK_SINGLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:\s*import\b[^;]*?\bfrom\s+'([^']+)'\s*;?)+\s*$").expect("valid regex")
});
static RE_IMPORT_STMT_START: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*import\b").expect("valid regex"));
static RE_GREP_MATCH_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.+?):(\d+):(.*)$").expect("valid regex"));
static RE_GREP_CONTEXT_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.+?)-(\d+)-(.*)$").expect("valid regex"));
static RE_CHECKLIST_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*[-*] \[[ xX]\]").expect("valid regex"));
static RE_PLAN_SLUG_BAD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[^a-z0-9]+").expect("valid regex"));
static RE_PLAN_SEQ_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d+)-").expect("valid regex"));
static RE_LEADING_DOT_SLASHES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\.?/)+").expect("valid regex"));
pub(crate) static RE_PIPE_TAIL_HEAD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\|\s*(?:tail|head)\b").expect("valid regex"));
pub(crate) static RE_WHITESPACE_COLLAPSE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("valid regex"));

/// Filesystem facts about a `node_modules` write target.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPackageFacts {
    pub symlink: bool,
    pub installed: bool,
}

/// Async probe inspecting the target filesystem for [`InstalledPackageFacts`].
pub type InstalledPackageProbe =
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<InstalledPackageFacts, String>> + Send + Sync>;

pub(crate) type BackendKey = (usize, String);

pub(crate) struct BgTaskRunRecord {
    pub(crate) command: String,
    pub(crate) cwd: Option<String>,
    pub(crate) diagnostic_causes: HashSet<String>,
}

#[derive(Default)]
pub(crate) struct BgTaskRegistry {
    pub(crate) waited_by_task: HashMap<String, i64>,
    pub(crate) log_bytes_by_task: HashMap<String, usize>,
    pub(crate) output_file_by_task: HashMap<String, String>,
    pub(crate) report_by_task: HashMap<String, String>,
    pub(crate) detached_by_task: HashSet<String>,
    pub(crate) inline_failures_by_task: HashSet<String>,
    pub(crate) run_by_task: HashMap<String, BgTaskRunRecord>,
    pub(crate) run_order: Vec<String>,
    pub(crate) diagnostic_step_by_task: HashMap<String, String>,
    pub(crate) output_file_probed: HashSet<String>,
    pub(crate) repeating_cause_noted: HashSet<String>,
    pub(crate) mid_run_lead_noted: HashSet<String>,
    pub(crate) launched_by_backend: HashMap<BackendKey, HashSet<String>>,
}

pub(crate) static BG_TASKS: LazyLock<Mutex<BgTaskRegistry>> =
    LazyLock::new(|| Mutex::new(BgTaskRegistry::default()));

pub(crate) fn backend_key(backend: &Arc<dyn ExecutionBackend>) -> BackendKey {
    (
        Arc::as_ptr(backend).cast::<()>().addr(),
        backend.project_root().to_string(),
    )
}

/// Returns the stop script path for a background task handle.
pub fn task_stop_file(task_id: &str) -> String {
    format!("/tmp/{task_id}.stop")
}

/// Returns the POSIX shell script that stops a background task and its entire process tree.
pub fn task_stop_script(task_id: &str) -> String {
    [
        format!("# Stops background task {task_id} and every process it started."),
        format!("R=$(cat /tmp/{task_id}.pid 2>/dev/null)"),
        "all() {".to_string(),
        r#"  echo "$1""#.to_string(),
        r#"  k=$(cat /proc/"$1"/task/*/children 2>/dev/null) || k=$(pgrep -P "$1" 2>/dev/null)"#
            .to_string(),
        r#"  for c in $k; do all "$c"; done"#.to_string(),
        "}".to_string(),
        r#"if [ -n "$R" ]; then"#.to_string(),
        r#"  P=$(all "$R")"#.to_string(),
        r#"  kill $P 2>/dev/null"#.to_string(),
        "  sleep 1".to_string(),
        r#"  kill -9 $P 2>/dev/null"#.to_string(),
        "fi".to_string(),
        format!("[ -s /tmp/{task_id}.exit ] || echo 143 > /tmp/{task_id}.exit"),
        "exit 0".to_string(),
        String::new(),
    ]
    .join("\n")
}

fn task_pids_command(task_id: &str) -> String {
    format!(
        r#"R=$(cat /tmp/{task_id}.pid 2>/dev/null); all() {{ echo "$1"; for c in $(pgrep -P "$1" 2>/dev/null); do all "$c"; done; }}; all "$R" | tr "\n" " ""#
    )
}

/// Returns the command to stop a running background task (`sh /tmp/<id>.stop` or a pid kill).
pub async fn task_stop_command(backend: &dyn ExecutionBackend, task_id: &str) -> String {
    let fallback = format!("kill $(cat /tmp/{task_id}.pid)");
    let stop_file = task_stop_file(task_id);
    let cmd = format!(
        "[ -s {stop_file} ] && echo MOL_STOP_SCRIPT || {{ {}; }}",
        task_pids_command(task_id)
    );
    let Ok(r) = backend
        .run(
            &cmd,
            Some(ExecOptions {
                cwd: None,
                timeout: Some(10_000),
                budget_ms: None,
            }),
        )
        .await
    else {
        return fallback;
    };
    if r.stdout.trim() == "MOL_STOP_SCRIPT" {
        return format!("sh {stop_file}");
    }
    let pids: Vec<&str> = r
        .stdout
        .split_whitespace()
        .filter(|tok| RE_ALL_DIGITS.is_match(tok))
        .collect();
    if !pids.is_empty() {
        return format!("kill {}", pids.join(" "));
    }
    fallback
}

/// Returns a pointer to `read_molecule_doc` when reading compiled `@molecule` dist files.
pub fn molecule_dist_read_note(path: &str) -> Option<String> {
    let caps = RE_MOLECULE_DIST_READ.captures(path)?;
    let pkg = caps.get(1)?.as_str();
    let tail = if path.ends_with(".d.ts") {
        " The declarations above are generated from it."
    } else {
        " For one signature, read the matching .d.ts file."
    };
    Some(format!(
        "This is @molecule/{pkg}'s compiled dist, not its API: read_molecule_doc(\"@molecule/{pkg}\") returns its README.md — the functions, options and bond wiring — in one call.{tail}"
    ))
}

/// Returns the bounded log-read command for a registered background task id.
pub fn registered_task_log_command(task_id: &str) -> Option<String> {
    if !RE_TASK_ID.is_match(task_id) {
        return None;
    }
    let own = {
        let reg = BG_TASKS.lock().unwrap_or_else(|e| e.into_inner());
        reg.output_file_by_task.get(task_id).cloned()
    };
    let log = format!("/tmp/{task_id}.log");
    Some(running_log_read_command(&log, own.as_deref()))
}

fn node_modules_parts(path: &str) -> Option<(String, Option<String>)> {
    let m = RE_NODE_MODULES_ENTRY.find(path)?;
    let head = &path[..m.start()];
    let sep = if head.is_empty() || head.ends_with('/') {
        ""
    } else {
        "/"
    };
    let entry = format!("{head}{sep}node_modules");
    let name = RE_NODE_MODULES_PKG_NAME
        .captures(&path[m.start()..])
        .and_then(|c| c.get(1))
        .map(|s| s.as_str().to_string());
    Some((entry, name))
}

/// Builds an [`InstalledPackageProbe`] backed by a shell command runner.
pub fn shell_installed_package_probe<F>(run: F) -> InstalledPackageProbe
where
    F: Fn(String) -> BoxFuture<'static, Result<ExecResult, String>> + Send + Sync + 'static,
{
    let run = Arc::new(run);
    Arc::new(move |path: String| {
        let run = Arc::clone(&run);
        Box::pin(async move {
            let Some((entry, name)) = node_modules_parts(&path) else {
                return Ok(InstalledPackageFacts::default());
            };
            let scope_only = name
                .as_deref()
                .is_some_and(|n| RE_SCOPE_ONLY_PKG.is_match(n));
            let install = if let Some(ref pkg) = name
                && !scope_only
            {
                format!(
                    "if [ -e {} ]; then echo installed; fi",
                    shell_quote(&format!("{entry}/{pkg}/package.json"))
                )
            } else {
                let target = match name.as_deref() {
                    Some(n) => format!("{entry}/{n}"),
                    None => entry.clone(),
                };
                format!(
                    "if find {} -maxdepth 3 -name package.json -print -quit 2>/dev/null | grep -q .; then echo installed; fi",
                    shell_quote(&target)
                )
            };
            let cmd = format!(
                "if [ -L {} ]; then echo symlink; fi; {install}",
                shell_quote(&entry)
            );
            let res = run(cmd).await?;
            Ok(InstalledPackageFacts {
                symlink: res.stdout.contains("symlink"),
                installed: res.stdout.contains("installed"),
            })
        })
    })
}

/// Returns a model-facing refusal when writing inside an installed package, or `None` when allowed.
pub async fn installed_package_write_refusal(
    path: &str,
    probe: Option<&InstalledPackageProbe>,
) -> Option<String> {
    let (entry, name) = node_modules_parts(path)?;
    if RE_MOL_SCRATCH_PATH.is_match(path) {
        return None;
    }
    let mut symlink = false;
    let mut installed = true;
    if let Some(p) = probe
        && let Ok(facts) = p(path.to_string()).await
    {
        symlink = facts.symlink;
        installed = facts.installed;
    }
    if name.is_none() && (symlink || !installed) {
        return None;
    }
    if name.is_some() && !installed {
        return None;
    }
    let (dir, what) = match name.as_deref() {
        Some(n) => (
            Some(format!("{entry}/{n}")),
            format!("the installed package {n}"),
        ),
        None => (None, "an installed node_modules tree".to_string()),
    };
    let change = "Installed packages are read-only: the next install replaces that file and a deploy never carries it. Change its behaviour from your app instead (its options, your own handler, a bond), and where the package itself is wrong, report it rather than patching it here. Reading these files is fine.";
    let restore = match (name.as_deref(), dir.as_deref()) {
        (Some(n), Some(d)) => format!(
            " If you have already overwritten one there, restore the package before anything else: `npm pack {n}@<version>` (the version is in {d}/package.json), then `tar -xzf <the tarball npm pack printed> --strip-components=1 -C {d}` — never a hand-edit."
        ),
        _ => String::new(),
    };
    Some(format!(
        "Not written: {path} is inside {what} (node_modules). {change}{restore}"
    ))
}

struct ReplacementFailure {
    index: usize,
    start: String,
    message: String,
}

fn batch_failure_error(path: &str, total: usize, failures: &[ReplacementFailure]) -> String {
    if total == 1 && failures.len() == 1 {
        return failures[0].message.clone();
    }
    let shown = &failures[..failures.len().min(MAX_REPORTED_REPLACEMENT_FAILURES)];
    let omitted = failures.len().saturating_sub(shown.len());
    let blocks: Vec<String> = shown
        .iter()
        .map(|f| {
            let head = if f.start.is_empty() {
                String::new()
            } else {
                format!(r#" (its old_string starts "{}")"#, f.start)
            };
            format!(
                "Replacement {} of {total} failed{head}:\n{}",
                f.index, f.message
            )
        })
        .collect();
    let tail = if omitted > 0 {
        let plural = if omitted == 1 { "" } else { "s" };
        format!("\n\n({omitted} more replacement{plural} also failed and are not shown.)")
    } else {
        String::new()
    };
    format!(
        "edit_file ({path}): nothing was written — {} of the {total} replacements do not match the file, and the batch is all-or-nothing, so re-send it with every one of these fixed.\n\n{}{tail}",
        failures.len(),
        blocks.join("\n\n")
    )
}

fn sandbox_still_starting(err: &str) -> bool {
    RE_SANDBOX_STARTING_MSG.is_match(err) || RE_SANDBOX_NOT_FOUND_NAME.is_match(err)
}

fn package_catalog_kind(path: &str) -> Option<&'static str> {
    if RE_PKG_CATALOG_MOLECULE.is_match(path) {
        Some("molecule")
    } else if RE_PKG_CATALOG_ROOT.is_match(path) {
        Some("packages")
    } else {
        None
    }
}

fn join_find_args(args: &[String]) -> String {
    if args.len() == 1 {
        args[0].clone()
    } else {
        format!(r"\( {} \)", args.join(" -o "))
    }
}

fn find_args_for_patterns(patterns: &[String]) -> String {
    let args: Vec<String> = patterns.iter().map(|p| find_pattern_args(p)).collect();
    join_find_args(&args)
}

pub(crate) fn posix_dir(path: &str) -> String {
    let trimmed = if path.len() > 1 {
        path.trim_end_matches('/')
    } else {
        path
    };
    match trimmed.rfind('/') {
        None => ".".to_string(),
        Some(0) => "/".to_string(),
        Some(idx) => trimmed[..idx].to_string(),
    }
}

fn posix_ext(path: &str) -> &str {
    let base = path.rsplit('/').next().unwrap_or(path);
    match base.rfind('.') {
        Some(idx) if idx > 0 => &base[idx..],
        _ => "",
    }
}

pub(crate) async fn sleep_with_cancel(cancel: &CancellationToken, duration: Duration) -> bool {
    if duration.is_zero() {
        return !cancel.is_cancelled();
    }
    tokio::select! {
        _ = cancel.cancelled() => false,
        _ = tokio::time::sleep(duration) => true,
    }
}

pub(crate) fn input_str<'a>(input: &'a Map<String, Value>, key: &str) -> &'a str {
    input.get(key).and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn input_f64(input: &Map<String, Value>, key: &str) -> Option<f64> {
    input.get(key).and_then(Value::as_f64)
}

pub(crate) fn input_bool(input: &Map<String, Value>, key: &str) -> bool {
    input.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn include_glob_error() -> String {
    format!(
        "Invalid include glob pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ), {BRACE_GLOB_HINT}"
    )
}

fn find_pattern_error() -> String {
    format!(
        "Invalid pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ) (brackets/parens support Next.js route dirs like [id] or (group)), {BRACE_GLOB_HINT}"
    )
}

fn redaction_mask_error(path: &str, mask: &str) -> String {
    format!(
        "Refused: the new content adds {mask}, which may be the tool output filter's placeholder rather than the original value. Use read_file ({path} itself, or the source of the value) to recover the original. If the application intentionally defines this redaction literal, retry with intentional_redaction_placeholder: true."
    )
}

fn binary_file_kind(path: &str, content: &str) -> Option<String> {
    let ext = posix_ext(path).trim_start_matches('.').to_ascii_lowercase();
    if BINARY_FILE_EXTENSIONS.contains(&ext.as_str()) {
        return Some(ext);
    }
    let mut sample_count = 0usize;
    let mut replacements = 0usize;
    for ch in content.chars().take(BINARY_SAMPLE_CHARS) {
        sample_count += 1;
        if ch == '\0' {
            return Some("binary data".to_string());
        }
        if ch == '\u{FFFD}' {
            replacements += 1;
        }
    }
    if sample_count > 0
        && replacements >= BINARY_MIN_REPLACEMENTS
        && (replacements as f64 / sample_count as f64) >= BINARY_REPLACEMENT_DENSITY
    {
        return Some("binary data".to_string());
    }
    None
}

fn compute_file_diff(old_content: Option<&str>, new_content: &str) -> Value {
    match old_content {
        None => json!({
            "type": "created",
            "linesAdded": count_lines(new_content),
            "linesRemoved": 0,
        }),
        Some(old) if old == new_content => json!({
            "type": "unchanged",
            "linesAdded": 0,
            "linesRemoved": 0,
        }),
        Some(old) => {
            let old_lines: Vec<&str> = old.split('\n').collect();
            let new_lines: Vec<&str> = new_content.split('\n').collect();
            let ch = diff_line_count(&old_lines, &new_lines);
            json!({
                "type": "modified",
                "linesAdded": ch.added,
                "linesRemoved": ch.removed,
            })
        }
    }
}

fn json_type_of(v: Option<&Value>) -> &'static str {
    match v {
        None | Some(Value::Null) => "undefined",
        Some(Value::String(_)) => "string",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::Array(_)) | Some(Value::Object(_)) => "object",
    }
}

fn boundary_only(old_text: &str, new_text: &str) -> Option<&'static str> {
    let old_body = old_text
        .strip_suffix('\n')
        .unwrap_or(old_text)
        .strip_suffix('\r')
        .unwrap_or(old_text.strip_suffix('\n').unwrap_or(old_text));
    if !new_text.is_empty() && old_body != old_text && new_text == old_body {
        return Some("removed");
    }
    if !old_text.ends_with('\n')
        && new_text.len() == old_text.len() + 1
        && new_text.starts_with(old_text)
        && new_text.ends_with('\n')
    {
        return Some("added");
    }
    None
}

fn start_of(text: &str) -> String {
    let first = text.split('\n').next().unwrap_or("").trim();
    first.chars().take(80).collect()
}

#[derive(Default)]
struct ReadState {
    windowed_reads: HashSet<String>,
    whole_returned: HashMap<String, String>,
}

pub(crate) struct ToolBuilder {
    pub(crate) backend: Arc<dyn ExecutionBackend>,
    pub(crate) config: ToolBuildConfig,
    pub(crate) root: String,
    pub(crate) path_guards: bool,
    pub(crate) symlink_guards: bool,
    pub(crate) do_redact: bool,
    pub(crate) block_dangerous_commands: bool,
    pub(crate) exec_timeout_ms: u64,
    pub(crate) command_budget_ms: u64,
    pub(crate) wait_ceiling_ms: u64,
    pub(crate) over_ceiling_grace_ms: u64,
    excluded_dirs: Vec<String>,
    read_state: Mutex<ReadState>,
}

/// Constructs the complete guarded [`AiTool`] suite bound to `backend` and `config`.
pub fn build_tools(
    backend: Arc<dyn ExecutionBackend>,
    config: Option<ToolBuildConfig>,
) -> Vec<AiTool> {
    let cfg = config.unwrap_or_default();
    let path_guards = cfg.path_guards;
    let symlink_guards = cfg.symlink_guards;
    let do_redact = cfg.redact_secrets;
    let exec_timeout_ms = cfg.exec_timeout_ms.filter(|&v| v > 0).unwrap_or(120_000);
    let command_budget_ms = cfg.command_budget_ms.unwrap_or(0);
    let over_ceiling_grace_ms = cfg
        .over_ceiling_grace_ms
        .filter(|&v| v > 0)
        .unwrap_or(OVER_CEILING_GRACE_DEFAULT_MS);
    let wait_ceiling_ms = match cfg.wait_budget_ms.filter(|&v| v > 0) {
        Some(v) => v.max(5_000),
        None => {
            let base = if command_budget_ms > 0 {
                command_budget_ms
            } else {
                290_000
            };
            base.saturating_sub(10_000).max(5_000)
        }
    };
    let clean_root = posix_normalize(backend.project_root());
    let root = if clean_root.starts_with('/') {
        clean_root
    } else {
        format!("/{clean_root}")
    };

    let raw_excluded: Vec<String> = match &cfg.search_excluded_dirs {
        Some(list) if !list.is_empty() => list.clone(),
        _ => DEFAULT_SEARCH_EXCLUDED_DIRS
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
    };
    let excluded_dirs: Vec<String> = raw_excluded
        .into_iter()
        .filter(|d| RE_SAFE_EXCLUDED_DIR.is_match(d))
        .collect();

    let tb = Arc::new(ToolBuilder {
        backend,
        config: cfg.clone(),
        root,
        path_guards,
        symlink_guards,
        do_redact,
        block_dangerous_commands: cfg.block_dangerous_commands,
        exec_timeout_ms,
        command_budget_ms,
        wait_ceiling_ms,
        over_ceiling_grace_ms,
        excluded_dirs,
        read_state: Mutex::new(ReadState::default()),
    });

    let include_set: HashSet<&str> = cfg
        .include
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();
    let exclude_set: HashSet<&str> = cfg
        .exclude
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();

    let guard_opts = GuardOptions {
        redact_error: Some(Arc::new(move |msg: &str| {
            if do_redact {
                redact_secrets(msg)
            } else {
                msg.to_string()
            }
        })),
    };

    let schemas = tool_schemas();
    let mut tools = Vec::with_capacity(ALL_TOOL_SCHEMA_NAMES.len());
    for &name in ALL_TOOL_SCHEMA_NAMES {
        if !include_set.is_empty() && !include_set.contains(name) {
            continue;
        }
        if exclude_set.contains(name) {
            continue;
        }
        let Some(schema) = schemas.get(name) else {
            continue;
        };
        let norm_schema = NormalizableSchema::from_json(&schema.name, &schema.parameters);
        let tb_c = Arc::clone(&tb);
        let tool_name = schema.name.clone();
        let guarded = guard_tool_execute(
            norm_schema,
            Arc::new(
                move |input: Map<String, Value>, cancel: CancellationToken| {
                    let tb = Arc::clone(&tb_c);
                    let tool_name = tool_name.clone();
                    Box::pin(async move {
                        match tool_name.as_str() {
                            "list_files" => tb.list_files(&input, &cancel).await,
                            "read_file" => tb.read_file(&input, &cancel).await,
                            "write_file" => tb.write_file(&input, &cancel).await,
                            "edit_file" => tb.edit_file(&input, &cancel).await,
                            "search_files" => tb.search_files(&input, &cancel).await,
                            "find_files" => tb.find_files(&input, &cancel).await,
                            "create_directory" => tb.create_directory(&input, &cancel).await,
                            "rename_file" => tb.rename_file(&input, &cancel).await,
                            "delete_file" => tb.delete_file(&input, &cancel).await,
                            "exec_command" => tb.exec_command(&input, &cancel).await,
                            "load_skill" => tb.load_skill(&input, &cancel).await,
                            "wait_for_task" => tb.wait_for_task(&input, &cancel).await,
                            "save_plan" => tb.save_plan(&input).await,
                            _ => Err(ToolHandlerError::runtime(format!(
                                "Unknown tool: {tool_name}"
                            ))),
                        }
                    })
                },
            ),
            guard_opts.clone(),
        );
        tools.push(AiTool::new(
            schema.name.clone(),
            schema.description.clone(),
            schema.parameters.clone(),
            guarded,
        ));
    }
    tools
}

impl ToolBuilder {
    fn excludes_for(&self, path: &str) -> Vec<&str> {
        if !RE_NODE_MODULES_ENTRY.is_match(path) {
            return self.excluded_dirs.iter().map(String::as_str).collect();
        }
        self.excluded_dirs
            .iter()
            .map(String::as_str)
            .filter(|&d| d != "dist")
            .collect()
    }

    fn grep_exclude_args(&self, path: &str) -> String {
        self.excludes_for(path)
            .into_iter()
            .map(|d| format!("--exclude-dir={}", shell_quote(d)))
            .collect::<Vec<_>>()
            .join(" ")
    }

    fn find_prune_args(&self, path: &str) -> String {
        let dirs = self.excludes_for(path);
        if dirs.is_empty() {
            return String::new();
        }
        let parts: Vec<String> = dirs
            .into_iter()
            .map(|d| format!("-name {}", shell_quote(d)))
            .collect();
        format!(
            r"-mindepth 1 \( -type d \( {} \) -prune \) -o",
            parts.join(" -o ")
        )
    }

    pub(crate) fn resolve(&self, path: &str, use_kind: &str) -> Result<String, ToolHandlerError> {
        if self.path_guards && is_outside_root(path, &self.root) {
            if use_kind == "cwd" {
                return Err(ToolHandlerError::Input(ToolInputError::new(format!(
                    "`cwd` must be inside the workspace ({}); {path} is outside it — leave `cwd` unset and start the command with `cd {path} && `.",
                    self.root
                ))));
            }
            return Err(ToolHandlerError::Input(ToolInputError::new(format!(
                "{path} is outside the workspace ({}). The file tools only reach files inside it — read or list anything else with exec_command (e.g. `cat {path}` or `ls {path}`).",
                self.root
            ))));
        }
        if self.path_guards {
            Ok(resolve_path(path, &self.root))
        } else {
            Ok(path.to_string())
        }
    }

    pub(crate) fn resolve_exec_cwd(
        &self,
        requested: &str,
        command: &str,
    ) -> Result<String, ToolHandlerError> {
        if self.path_guards
            && is_outside_root(requested, &self.root)
            && !command.is_empty()
            && command_starts_with_cd_into(command, requested, &self.root)
        {
            return Ok(self.root.clone());
        }
        self.resolve(requested, "cwd")
    }

    async fn resolve_write(&self, path: &str) -> Result<String, ToolHandlerError> {
        let resolved = self.resolve(path, "file")?;
        let backend = Arc::clone(&self.backend);
        let probe = shell_installed_package_probe(move |cmd: String| {
            let backend = Arc::clone(&backend);
            Box::pin(async move {
                backend
                    .run(
                        &cmd,
                        Some(ExecOptions {
                            cwd: None,
                            timeout: Some(8_000),
                            budget_ms: None,
                        }),
                    )
                    .await
            })
        });
        if let Some(refusal) = installed_package_write_refusal(&resolved, Some(&probe)).await {
            return Err(ToolHandlerError::Input(ToolInputError::new(refusal)));
        }
        Ok(resolved)
    }

    fn verify_real_path(&self, real_path: &str) -> Option<String> {
        let rp = real_path.trim();
        let prefix = if self.root == "/" {
            "/".to_string()
        } else {
            format!("{}/", self.root)
        };
        if !rp.is_empty() && rp != self.root && !rp.starts_with(&prefix) {
            Some(OUTSIDE_WORKSPACE_ERROR.to_string())
        } else {
            None
        }
    }

    async fn check_symlink(&self, path: &str, cancel: &CancellationToken) -> Option<String> {
        if !self.symlink_guards {
            return None;
        }
        let mut last_err;
        let mut last_elapsed;
        let mut attempts = 0usize;
        loop {
            attempts += 1;
            let started = Instant::now();
            let cmd = format!(
                "readlink -f {} 2>/dev/null || echo {}",
                shell_quote(path),
                shell_quote(path)
            );
            match self
                .backend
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
                Ok(res) => return self.verify_real_path(&res.stdout),
                Err(err) => {
                    last_elapsed = started.elapsed();
                    let wait_ms = if sandbox_still_starting(&err)
                        && attempts - 1 < SANDBOX_STARTING_BACKOFF_MS.len()
                    {
                        SANDBOX_STARTING_BACKOFF_MS[attempts - 1]
                    } else if !sandbox_still_starting(&err) && attempts == 1 {
                        300
                    } else {
                        last_err = err;
                        break;
                    };
                    last_err = err;
                    if !sleep_with_cancel(cancel, Duration::from_millis(wait_ms)).await {
                        break;
                    }
                }
            }
        }
        Some(format_symlink_check_failure(&last_err, last_elapsed))
    }

    async fn read_before_write(
        &self,
        path: &str,
        cancel: &CancellationToken,
    ) -> (Option<String>, Option<Option<String>>) {
        let sym_root = if self.symlink_guards {
            Some(self.root.as_str())
        } else {
            None
        };
        let mut last_err;
        let mut last_elapsed;
        let mut attempts = 0usize;
        loop {
            attempts += 1;
            let started = Instant::now();
            match self.backend.read_file_for_update(path, sym_root).await {
                Ok(Some(res)) => {
                    let sym_err = if self.symlink_guards {
                        self.verify_real_path(&res.real_path)
                    } else {
                        None
                    };
                    return (sym_err, res.content);
                }
                Ok(None) => {
                    return (self.check_symlink(path, cancel).await, None);
                }
                Err(err) => {
                    if !self.symlink_guards {
                        return (None, None);
                    }
                    last_elapsed = started.elapsed();
                    let wait_ms = if sandbox_still_starting(&err)
                        && attempts - 1 < SANDBOX_STARTING_BACKOFF_MS.len()
                    {
                        SANDBOX_STARTING_BACKOFF_MS[attempts - 1]
                    } else if !sandbox_still_starting(&err) && attempts == 1 {
                        300
                    } else {
                        last_err = err;
                        break;
                    };
                    last_err = err;
                    if !sleep_with_cancel(cancel, Duration::from_millis(wait_ms)).await {
                        break;
                    }
                }
            }
        }
        (
            Some(format_symlink_check_failure(&last_err, last_elapsed)),
            None,
        )
    }

    async fn replace_in_one_call(
        &self,
        path: &str,
        content: &str,
        mask_allowed: bool,
    ) -> Result<Option<super::types::ReplaceFileAndCheckResult>, String> {
        if self.config.on_after_write.is_some() {
            return Ok(None);
        }
        if self.do_redact && !mask_allowed && added_redaction_mask(content, "").is_some() {
            return Ok(None);
        }
        let sym_root = if self.symlink_guards {
            Some(self.root.as_str())
        } else {
            None
        };
        let cmd = parse_check_command(path);
        match self
            .backend
            .replace_file_and_check(path, content, cmd.as_deref(), sym_root)
            .await
        {
            Ok(res) => Ok(res),
            Err(err) => {
                if sandbox_still_starting(&err) {
                    Ok(None)
                } else {
                    Err(err)
                }
            }
        }
    }

    async fn write_and_check(
        &self,
        path: &str,
        content: &str,
    ) -> Result<Option<ExecResult>, String> {
        let cmd = parse_check_command(path);
        if self.config.on_after_write.is_none()
            && let Some(ref c) = cmd
            && let Some(res) = self.backend.write_file_and_check(path, content, c).await?
        {
            return Ok(Some(res));
        }
        self.backend.write_file(path, content).await?;
        Ok(None)
    }

    async fn syntax_error_after_write(
        &self,
        path: &str,
        checked: Option<&ExecResult>,
    ) -> (Option<String>, Option<String>) {
        let Some(cmd) = parse_check_command(path) else {
            return (None, None);
        };
        let owned_res;
        let res = match checked {
            Some(r) => r,
            None => {
                let cwd = match path.rfind('/') {
                    Some(idx) if idx > 0 => path[..idx].to_string(),
                    _ => "/".to_string(),
                };
                match self
                    .backend
                    .run(
                        &cmd,
                        Some(ExecOptions {
                            cwd: Some(cwd),
                            timeout: Some(15_000),
                            budget_ms: None,
                        }),
                    )
                    .await
                {
                    Ok(r) => {
                        owned_res = r;
                        &owned_res
                    }
                    Err(_) => return (None, None),
                }
            }
        };
        let problem = parse_check_problem(res);
        let syntax_error = problem.map(|prob| {
            let jsx_in_ts = if path.ends_with(".ts") && RE_JSX_IN_TS.is_match(&prob) {
                "\nThis looks like JSX in a `.ts` file: JSX only parses in a `.tsx` file — rename it (and its imports keep the `.js` extension)."
            } else {
                ""
            };
            format!(
                "The file no longer parses after this change — fix it before anything else, every build and test fails until it does:\n{prob}{jsx_in_ts}"
            )
        });
        let same_mod = same_module_note(path, &res.stdout);
        (syntax_error, same_mod)
    }

    pub(crate) fn sanitize_output(&self, s: &str) -> String {
        let stripped = strip_control_chars(s);
        if self.do_redact {
            redact_secrets(&stripped)
        } else {
            stripped.into_owned()
        }
    }

    pub(crate) fn sanitize_file_content(&self, s: &str, path: &str) -> String {
        let stripped = strip_control_chars(s);
        if self.do_redact {
            if is_env_file_path(path) {
                redact_secrets(&stripped)
            } else {
                redact_secrets_in_code(&stripped)
            }
        } else {
            stripped.into_owned()
        }
    }

    async fn probe_file_size(&self, path: &str) -> Option<usize> {
        let res = self
            .backend
            .run(
                &format!("wc -c < {}", shell_quote(path)),
                Some(ExecOptions {
                    cwd: None,
                    timeout: Some(10_000),
                    budget_ms: None,
                }),
            )
            .await
            .ok()?;
        if res.exit_code != 0 {
            return None;
        }
        RE_TRAILING_DIGITS
            .captures(&res.stdout)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<usize>().ok())
    }

    async fn classify_empty_read(
        &self,
        path: &str,
        tool: &str,
    ) -> Result<(String, Option<String>), String> {
        let Some(bytes) = self.probe_file_size(path).await else {
            return Err(format!(
                "{tool} obtained NO CONTENT for {path}, and could not confirm the file's size (the `wc -c {path}` probe failed), so this may be a FAILED read rather than an empty file. Do NOT write or edit {path} from memory or from the plan — that would overwrite a file you have never seen. Call read_file again, or run `cat {path}` with exec_command, and only proceed once you actually have its contents."
            ));
        };
        if bytes == 0 {
            return Ok((
                String::new(),
                Some(format!(
                    "{path} exists and is EMPTY (0 bytes) — that is the file's real content, not a failed read."
                )),
            ));
        }
        if let Ok(retry) = self.backend.read_file(path).await
            && !retry.is_empty()
        {
            return Ok((
                retry,
                Some(format!(
                    "The first read of {path} returned nothing; this content came from an immediate retry."
                )),
            ));
        }
        Err(format!(
            "{tool} obtained NO CONTENT for {path}, but the file is {bytes} bytes on disk — the read FAILED, this is not an empty file (a retry returned nothing either). Do NOT write or edit {path} from memory or from the plan — that would overwrite a file you have never seen. Call read_file again, or run `cat {path}` with exec_command, and only proceed once you actually have its contents."
        ))
    }

    fn list_files_result(&self, path: &str, entries: &[DirEntry]) -> Value {
        let list: Vec<Value> = entries
            .iter()
            .map(|e| {
                json!({
                    "name": e.name,
                    "type": if e.entry_type == DirEntryType::Directory { "directory" } else { "file" },
                })
            })
            .collect();
        let listing = json!({ "path": path, "entries": list });
        let catalog = package_catalog_kind(path);
        let raw_len = serde_json::to_string(&listing).map_or(0, |s| s.len());
        if catalog.is_none() && raw_len <= TOOL_RESULT_CHARS {
            return listing;
        }
        let head_len = list.len().min(LIST_FILES_HEAD_ENTRIES);
        let head = &list[..head_len];
        let cut = head_len < entries.len();
        let note = match catalog {
            Some("molecule") => {
                let cut_clause = if cut {
                    format!("; this listing is cut to {head_len} names")
                } else {
                    String::new()
                };
                format!(
                    "{} @molecule packages are installed here{cut_clause}. {MOLECULE_CATALOG_POINTER}.",
                    entries.len()
                )
            }
            Some("packages") => {
                let cut_clause = if cut {
                    format!("; this listing is cut to {head_len} names")
                } else {
                    String::new()
                };
                format!(
                    "This node_modules holds {} entries{cut_clause}. {MOLECULE_CATALOG_POINTER}.",
                    entries.len()
                )
            }
            _ => {
                let cut_clause = if cut {
                    format!("; this listing is cut to {head_len}")
                } else {
                    String::new()
                };
                format!(
                    "This directory holds {} entries{cut_clause}. Narrow it with find_files (by path pattern) or search_files (by content), or list a subdirectory.",
                    entries.len()
                )
            }
        };
        json!({
            "path": path,
            "count": entries.len(),
            "entries": head,
            "note": note,
        })
    }

    async fn list_files(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        let p = self.resolve(input_str(input, "path"), "file")?;
        if let Some(sym_err) = self.check_symlink(&p, cancel).await {
            return Ok(json!({ "error": sym_err }));
        }
        match self.backend.read_dir(&p).await {
            Ok(entries) => Ok(self.list_files_result(&p, &entries)),
            Err(msg) => {
                if RE_LIST_NOT_FOUND_MSG.is_match(&msg) {
                    let parent = match posix_dir(&p).as_str() {
                        "" | "." => "/".to_string(),
                        other => other.to_string(),
                    };
                    if let Ok(siblings) = self.backend.read_dir(&parent).await {
                        let lim = siblings.len().min(40);
                        let names: Vec<String> = siblings[..lim]
                            .iter()
                            .map(|s| {
                                if s.is_dir() {
                                    format!("{}/", s.name)
                                } else {
                                    s.name.clone()
                                }
                            })
                            .collect();
                        let listed = if names.is_empty() {
                            "(nothing)".to_string()
                        } else {
                            names.join(", ")
                        };
                        let more = if siblings.len() > 40 { ", …" } else { "" };
                        return Ok(json!({
                            "error": format!("No such directory: {p}. {parent} contains: {listed}{more}.")
                        }));
                    }
                    return Ok(json!({
                        "error": format!("No such directory: {p} (and {parent} does not exist either).")
                    }));
                }
                Ok(json!({ "error": format!("Failed to list {p}: {msg}") }))
            }
        }
    }

    async fn read_one_file(
        &self,
        raw_path: Option<&Value>,
        offset: Option<f64>,
        limit: Option<f64>,
        ceiling: usize,
        cancel: &CancellationToken,
    ) -> Result<Map<String, Value>, ToolHandlerError> {
        let max_chars = if ceiling > 0 {
            ceiling
        } else {
            MAX_READ_RETURN_CHARS
        };
        if let Some(arg_err) = path_arg_error(raw_path, "read_file") {
            let mut m = Map::new();
            m.insert("error".to_string(), Value::String(arg_err));
            return Ok(m);
        }
        let path_str = raw_path.and_then(Value::as_str).unwrap_or("");
        let p = self.resolve(path_str, "file")?;
        if let Some(sym_err) = self.check_symlink(&p, cancel).await {
            let mut m = Map::new();
            m.insert("error".to_string(), Value::String(sym_err));
            return Ok(m);
        }
        let dist_note = molecule_dist_read_note(&p);
        let with_dist = |mut r: Map<String, Value>| -> Map<String, Value> {
            if let Some(ref dn) = dist_note {
                r.insert("distNote".to_string(), Value::String(dn.clone()));
            }
            r
        };

        let content = match self.backend.read_file(&p).await {
            Ok(c) => c,
            Err(raw_msg) => {
                let prefix = format!("Failed to read {p}: ");
                let msg = raw_msg.strip_prefix(&prefix).unwrap_or(&raw_msg);
                if directory_read_hint(msg, &p).is_some()
                    && let Ok(entries) = self.backend.read_dir(&p).await
                {
                    let list: Vec<Value> = entries
                        .iter()
                        .map(|e| {
                            json!({
                                "name": e.name,
                                "type": if e.is_dir() { "directory" } else { "file" },
                            })
                        })
                        .collect();
                    let mut m = Map::new();
                    m.insert("path".to_string(), Value::String(p.clone()));
                    m.insert("isDirectory".to_string(), Value::Bool(true));
                    m.insert(
                        "note".to_string(),
                        Value::String(format!(
                            "{p} is a directory, not a file — returning its contents. read_file a specific entry inside it to see that file's content."
                        )),
                    );
                    m.insert("entries".to_string(), Value::Array(list));
                    return Ok(m);
                }
                let not_found = RE_NOT_FOUND_MSG.is_match(msg);
                if not_found && let Some(caps) = RE_MOLECULE_NODE_MODULES_PKG.captures(&p) {
                    let pkg = &caps[1];
                    let mut m = Map::new();
                    m.insert(
                        "error".to_string(),
                        Value::String(format!(
                            "No such file: {p}. Read {pkg}'s documentation with read_molecule_doc(\"{pkg}\") instead of looking for it in node_modules."
                        )),
                    );
                    return Ok(m);
                }
                if not_found {
                    let parent = match posix_dir(&p).as_str() {
                        "" | "." => "/".to_string(),
                        other => other.to_string(),
                    };
                    let listing = match self.backend.read_dir(&parent).await {
                        Ok(entries) if !entries.is_empty() => {
                            let lim = entries.len().min(40);
                            let names: Vec<String> = entries[..lim]
                                .iter()
                                .map(|e| {
                                    if e.is_dir() {
                                        format!("{}/", e.name)
                                    } else {
                                        e.name.clone()
                                    }
                                })
                                .collect();
                            let more = if entries.len() > 40 { ", …" } else { "" };
                            format!(
                                "The directory {parent} exists and contains: {}{more}.",
                                names.join(", ")
                            )
                        }
                        Ok(_) => format!("The directory {parent} exists but is EMPTY."),
                        Err(_) => format!("The directory {parent} does not exist either."),
                    };
                    let mut m = Map::new();
                    m.insert(
                        "error".to_string(),
                        Value::String(format!(
                            "No such file: {p}. {listing} Read one of the real entries (or use find_files) — do not guess paths."
                        )),
                    );
                    return Ok(m);
                }
                if let Some(hint) = directory_read_hint(msg, &p) {
                    let mut m = Map::new();
                    m.insert("error".to_string(), Value::String(hint));
                    return Ok(m);
                }
                let mut m = Map::new();
                m.insert(
                    "error".to_string(),
                    Value::String(format!("Failed to read {p}: {msg}")),
                );
                return Ok(m);
            }
        };

        if content.is_empty() {
            match self.classify_empty_read(&p, "read_file").await {
                Err(verdict_err) => {
                    let mut m = Map::new();
                    m.insert("error".to_string(), Value::String(verdict_err));
                    return Ok(m);
                }
                Ok((verdict_content, verdict_note)) => {
                    let mut m = Map::new();
                    m.insert("path".to_string(), Value::String(p.clone()));
                    m.insert(
                        "content".to_string(),
                        Value::String(self.sanitize_file_content(&verdict_content, &p)),
                    );
                    if verdict_content.is_empty() {
                        m.insert("empty".to_string(), Value::Bool(true));
                    }
                    if let Some(note) = verdict_note {
                        m.insert("note".to_string(), Value::String(note));
                    }
                    return Ok(with_dist(m));
                }
            }
        }

        if let Some(binary_kind) = binary_file_kind(&p, &content) {
            let bytes = self.probe_file_size(&p).await.unwrap_or(content.len());
            let kb = ((bytes as f64 / 1024.0).round() as usize).max(1);
            let mut m = Map::new();
            m.insert(
                "error".to_string(),
                Value::String(format!(
                    "{p} is a binary file ({binary_kind}, {kb} KB). read_file returns text only — to look at a page use screenshot_preview; to inspect an image you produced, measure it in a script and print the numbers (its size, pixel counts)."
                )),
            );
            return Ok(m);
        }

        if content.len() > MAX_READ_SIZE {
            let mut m = Map::new();
            m.insert(
                "error".to_string(),
                Value::String(format!(
                    "File too large ({}KB). Maximum is {}MB.",
                    (content.len() as f64 / 1024.0).round() as usize,
                    MAX_READ_SIZE / 1024 / 1024
                )),
            );
            return Ok(m);
        }

        let req_window = slice_lines(&content, offset, limit);
        if req_window.is_none()
            && content.len() > MAX_HTML_INLINE_CHARS
            && self.config.outline_large_html.as_ref().is_some_and(|f| f())
            && let Some(outline) = html_outline(&content, Some(&p))
        {
            let total_lines = content.split('\n').count();
            let bridge = if RE_MOL_BRIDGE_COMMENT.is_match(&content) {
                " The `mol:*-bridge` scripts the IDE injects belong to the platform, not to the app: leave them as they are."
            } else {
                ""
            };
            let mut m = Map::new();
            m.insert("path".to_string(), Value::String(p.clone()));
            m.insert(
                "content".to_string(),
                Value::String(self.sanitize_file_content(&outline, &p)),
            );
            m.insert("outline".to_string(), Value::Bool(true));
            m.insert("bytes".to_string(), json!(content.len()));
            m.insert("totalLines".to_string(), json!(total_lines));
            m.insert(
                "note".to_string(),
                Value::String(format!(
                    "Outlined, not returned whole: a {} KB HTML document is its tags plus a lot of plumbing, and the tags are what matter. The whole file is ONE call — read_file {{path, offset: 1, limit: {total_lines}}} — and any line range works the same way.{bridge}",
                    (content.len() as f64 / 1024.0).round() as usize
                )),
            );
            return Ok(with_dist(m));
        }

        let (eff_offset, eff_limit) =
            if req_window.is_none() && serialized_chars(&content) > max_chars {
                (
                    Some(1.0),
                    Some(lines_within_serialized(&content, max_chars) as f64),
                )
            } else {
                (offset, limit)
            };

        let sent_whole = {
            let mut st = self.read_state.lock().unwrap_or_else(|e| e.into_inner());
            let mut paged_before = false;
            if let Some(ref w) = req_window
                && w.truncated
            {
                paged_before = st.windowed_reads.contains(&p);
                st.windowed_reads.insert(p.clone());
            }
            let sent = st
                .whole_returned
                .get(&p)
                .is_some_and(|prev| prev == &content);
            if let Some(ref w) = req_window
                && w.truncated
                && paged_before
                && !sent
                && serialized_chars(&content) <= SMALL_FILE_WHOLE_CHARS.min(max_chars)
            {
                st.whole_returned.insert(p.clone(), content.clone());
                let mut m = Map::new();
                m.insert("path".to_string(), Value::String(p.clone()));
                m.insert(
                    "content".to_string(),
                    Value::String(self.sanitize_file_content(&content, &p)),
                );
                m.insert("offset".to_string(), json!(1));
                m.insert("lines".to_string(), json!(w.total_lines));
                m.insert("totalLines".to_string(), json!(w.total_lines));
                m.insert(
                    "note".to_string(),
                    Value::String(format!(
                        "The whole file is returned ({} KB, {} lines): a file this small fits in one call, so it is not paged.",
                        (content.len() as f64 / 1024.0).round() as usize,
                        w.total_lines
                    )),
                );
                return Ok(with_dist(m));
            }
            sent
        };

        if let Some(windowed) = slice_lines(&content, eff_offset, eff_limit) {
            let mut m = Map::new();
            m.insert("path".to_string(), Value::String(p.clone()));
            m.insert(
                "content".to_string(),
                Value::String(self.sanitize_file_content(&windowed.text, &p)),
            );
            m.insert("offset".to_string(), json!(windowed.offset));
            m.insert("lines".to_string(), json!(windowed.lines));
            m.insert("totalLines".to_string(), json!(windowed.total_lines));
            if windowed.truncated {
                m.insert("truncated".to_string(), Value::Bool(true));
                let end_line = windowed.offset + windowed.lines.saturating_sub(1);
                let note = if sent_whole {
                    format!(
                        "Lines {}-{end_line} of {}; the whole file, unchanged, was returned earlier in this conversation.",
                        windowed.offset, windowed.total_lines
                    )
                } else if serialized_chars(&content) <= MAX_READ_RETURN_CHARS {
                    format!(
                        "Lines {}-{end_line} of {}. The whole file is {} KB and fits in ONE call — read it again with no offset/limit instead of paging.",
                        windowed.offset,
                        windowed.total_lines,
                        (content.len() as f64 / 1024.0).round() as usize
                    )
                } else {
                    format!(
                        "Lines {}-{end_line} of {}. Next window: offset {}, limit {}.",
                        windowed.offset,
                        windowed.total_lines,
                        windowed.offset + windowed.lines,
                        windowed.lines
                    )
                };
                m.insert("note".to_string(), Value::String(note));
            }
            return Ok(with_dist(m));
        }

        let mut m = Map::new();
        m.insert("path".to_string(), Value::String(p.clone()));
        m.insert(
            "content".to_string(),
            Value::String(self.sanitize_file_content(&content, &p)),
        );
        Ok(with_dist(m))
    }

    async fn read_file(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        if let Some(empty_err) = empty_call_error(input, "read_file") {
            return Ok(json!({ "error": empty_err }));
        }
        let offset = input_f64(input, "offset");
        let limit = input_f64(input, "limit");
        if let Some(raw_paths) = input.get("paths").and_then(Value::as_array) {
            let mut requested: Vec<String> = Vec::new();
            for p in raw_paths {
                match p {
                    Value::Null => continue,
                    Value::String(s) if !s.is_empty() => requested.push(s.clone()),
                    other => {
                        let s = other.to_string();
                        if !s.is_empty() {
                            requested.push(s);
                        }
                    }
                }
            }
            if requested.is_empty() {
                return Ok(json!({
                    "error": r#"read_file got an empty "paths" array. Pass "path" for one file, or "paths" with at least one path for several."#
                }));
            }
            struct MissingEntry {
                path: String,
                reason: &'static str,
            }
            let mut files: Vec<Map<String, Value>> = Vec::new();
            let mut not_returned: Vec<MissingEntry> = Vec::new();
            let explicit_window = offset.is_some() || limit.is_some();

            for (idx, req_path) in requested.iter().enumerate() {
                if idx >= MAX_BATCH_READ_FILES {
                    let resolved = self.resolve(req_path, "file")?;
                    not_returned.push(MissingEntry {
                        path: resolved,
                        reason: "count",
                    });
                    continue;
                }
                let files_json_len = serde_json::to_string(&files).map_or(0, |s| s.len());
                let room = MAX_READ_CALL_CHARS
                    .saturating_sub(files_json_len)
                    .saturating_sub(READ_RESULT_ENVELOPE_CHARS);
                if room == 0 {
                    let resolved = self.resolve(req_path, "file")?;
                    not_returned.push(MissingEntry {
                        path: resolved,
                        reason: "budget",
                    });
                    continue;
                }
                let req_val = Value::String(req_path.clone());
                let one = self
                    .read_one_file(Some(&req_val), offset, limit, room, cancel)
                    .await?;
                let trunc = one
                    .get("truncated")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if trunc && !explicit_window && !files.is_empty() {
                    let resolved = self.resolve(req_path, "file")?;
                    not_returned.push(MissingEntry {
                        path: resolved,
                        reason: "budget",
                    });
                    continue;
                }
                files.push(one);
            }

            let entry_error = |reason: &str| -> String {
                if reason == "count" {
                    format!(
                        "not returned: one read_file call returns at most {MAX_BATCH_READ_FILES} files. Read this file in its own read_file call."
                    )
                } else {
                    format!(
                        "not returned: this call goes in order and has reached the {} KB one read_file result carries. Read this file in its own read_file call.",
                        (MAX_READ_CALL_CHARS as f64 / 1024.0).round() as usize
                    )
                }
            };

            let build = |returned: &[Map<String, Value>], missing: &[MissingEntry]| -> Value {
                let mut returned_chars = 0usize;
                let mut windowed = 0usize;
                for f in returned {
                    if let Some(s) = f.get("content").and_then(Value::as_str) {
                        returned_chars += s.len();
                    }
                    if f.get("truncated").and_then(Value::as_bool).unwrap_or(false) {
                        windowed += 1;
                    }
                }
                let size = format!(
                    "{} KB of the {} KB one read_file result carries",
                    (returned_chars as f64 / 1024.0).round() as usize,
                    (MAX_READ_CALL_CHARS as f64 / 1024.0).round() as usize
                );
                let mut all: Vec<Value> = returned.iter().cloned().map(Value::Object).collect();
                let mut missing_paths = Vec::with_capacity(missing.len());
                for m in missing {
                    all.push(json!({ "path": m.path, "error": entry_error(m.reason) }));
                    missing_paths.push(m.path.clone());
                }
                let mut out = Map::new();
                out.insert("files".to_string(), Value::Array(all));
                if !missing.is_empty() {
                    let lead = if windowed > 0 {
                        format!(
                            "Returned {} of {} files ({size}); the {windowed} marked truncated is a first window — its own note names the next one. ",
                            returned.len(),
                            requested.len()
                        )
                    } else {
                        format!(
                            "Returned whole: {} of {} files ({size}). ",
                            returned.len(),
                            requested.len()
                        )
                    };
                    out.insert(
                        "note".to_string(),
                        Value::String(format!(
                            "{lead}Not returned — read these next, in this order, in further read_file calls: {}.",
                            missing_paths.join(", ")
                        )),
                    );
                }
                Value::Object(out)
            };

            let mut result = build(&files, &not_returned);
            while !not_returned.is_empty() && !files.is_empty() {
                let encoded_len = serde_json::to_string(&result).map_or(0, |s| s.len());
                if encoded_len <= MAX_READ_CALL_CHARS {
                    break;
                }
                let last = files.pop().unwrap();
                let last_path = last
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                not_returned.insert(
                    0,
                    MissingEntry {
                        path: last_path,
                        reason: "budget",
                    },
                );
                result = build(&files, &not_returned);
            }
            return Ok(result);
        }

        let one = self
            .read_one_file(input.get("path"), offset, limit, 0, cancel)
            .await?;
        Ok(Value::Object(one))
    }

    async fn write_file(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        if let Some(empty_err) = empty_call_error(input, "write_file") {
            return Ok(json!({ "error": empty_err }));
        }
        if let Some(arg_err) = path_arg_error(input.get("path"), "write_file") {
            return Ok(json!({ "error": arg_err }));
        }
        let p = self.resolve_write(input_str(input, "path")).await?;
        let Some(content) = input.get("content").and_then(Value::as_str) else {
            let schemas = tool_schemas();
            let schema = schemas.get("write_file").unwrap();
            let norm = NormalizableSchema::from_json(&schema.name, &schema.parameters);
            return Ok(json!({
                "error": missing_param_error(&norm, input, &["content".to_string()])
            }));
        };
        if content.len() > MAX_WRITE_SIZE {
            return Ok(json!({
                "error": format!(
                    "Content too large ({}KB). Maximum is {}MB.",
                    (content.len() as f64 / 1024.0).round() as usize,
                    MAX_WRITE_SIZE / 1024 / 1024
                )
            }));
        }
        let mask_allowed = input_bool(input, "intentional_redaction_placeholder");
        let one_call = match self.replace_in_one_call(&p, content, mask_allowed).await {
            Ok(v) => v,
            Err(err) => {
                return Ok(json!({ "error": format!("Failed to write {p}: {err}") }));
            }
        };
        if one_call.as_ref().is_some_and(|r| r.refused) {
            return Ok(json!({ "error": OUTSIDE_WORKSPACE_ERROR }));
        }

        let (before_err, before_content) = if one_call.is_none() {
            self.read_before_write(&p, cancel).await
        } else {
            (None, None)
        };
        if let Some(err) = before_err {
            return Ok(json!({ "error": err }));
        }

        let old_content: Option<String> = if let Some(ref oc) = one_call {
            oc.old_content.clone()
        } else if let Some(bc) = before_content {
            bc
        } else {
            self.backend.read_file(&p).await.ok()
        };

        if one_call.is_none() && self.do_redact && !mask_allowed {
            let prev = old_content.as_deref().unwrap_or("");
            if let Some(mask) = added_redaction_mask(content, prev) {
                return Ok(json!({ "error": redaction_mask_error(&p, mask) }));
            }
        }

        if let Some(ref on_diff) = self.config.on_file_diff {
            on_diff(FileDiffEvent {
                path: p.clone(),
                old_content: old_content.clone(),
                new_content: content.to_string(),
            });
        }

        let checked = if let Some(oc) = one_call {
            oc.check
        } else {
            match self.write_and_check(&p, content).await {
                Ok(c) => c,
                Err(err) => {
                    return Ok(json!({ "error": format!("Failed to write {p}: {err}") }));
                }
            }
        };

        let mut final_content = content.to_string();
        if let Some(ref after_write) = self.config.on_after_write {
            let _ = after_write(p.clone()).await;
            if let Ok(reread) = self.backend.read_file(&p).await {
                final_content = reread;
            }
        }
        let diff = compute_file_diff(old_content.as_deref(), &final_content);
        if let Some(ref on_change) = self.config.on_file_change {
            let kind = if old_content.is_none() {
                FileChangeKind::Created
            } else {
                FileChangeKind::Modified
            };
            on_change(FileChangeEvent {
                event_type: kind,
                path: p.clone(),
            });
        }

        let mut res = Map::new();
        res.insert("path".to_string(), Value::String(p.clone()));
        res.insert("ok".to_string(), Value::Bool(true));
        res.insert("diff".to_string(), diff);
        res.insert("totalLines".to_string(), json!(count_lines(&final_content)));
        if let Some(echo) = render_small_file(&final_content) {
            res.insert(
                "excerpt".to_string(),
                Value::String(self.sanitize_file_content(&echo, &p)),
            );
        }
        let (syntax_err, same_mod) = self.syntax_error_after_write(&p, checked.as_ref()).await;
        if let Some(se) = syntax_err {
            res.insert("syntaxError".to_string(), Value::String(se));
        }
        if let Some(sm) = same_mod {
            res.insert("sameModuleNote".to_string(), Value::String(sm));
        }
        Ok(Value::Object(res))
    }

    async fn edit_file(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        if let Some(empty_err) = empty_call_error(input, "edit_file") {
            return Ok(json!({ "error": empty_err }));
        }
        if let Some(arg_err) = path_arg_error(input.get("path"), "edit_file") {
            return Ok(json!({ "error": arg_err }));
        }
        let raw_batch = input.get("replacements").and_then(Value::as_array);
        let has_batch = raw_batch.is_some_and(|a| !a.is_empty());
        let has_old_top = input.contains_key("old_string");
        let has_new_top = input.contains_key("new_string");
        if has_batch && (has_old_top || has_new_top) {
            let head = input
                .get("old_string")
                .and_then(Value::as_str)
                .map(start_of)
                .unwrap_or_default();
            let head_clause = if head.is_empty() {
                String::new()
            } else {
                format!(r#" (the top-level edit starts "{head}")"#)
            };
            return Ok(json!({
                "error": format!(
                    "Nothing changed: edit_file received both edit formats{head_clause}. Put EVERY edit, including the top-level old_string/new_string pair, in replacements, in the intended order — or send only the top-level pair with no replacements array. Never mix the two."
                )
            }));
        }

        let p = self.resolve_write(input_str(input, "path")).await?;

        struct EditRep {
            old_val: Option<Value>,
            new_val: Option<Value>,
            replace_all: bool,
            old_str: Option<String>,
            new_str: Option<String>,
        }
        let mut replacements: Vec<EditRep> = Vec::new();
        if let Some(batch) = raw_batch.filter(|a| !a.is_empty()) {
            for item in batch {
                if let Some(obj) = item.as_object() {
                    let old_val = obj.get("old_string").cloned();
                    let new_val = obj.get("new_string").cloned();
                    let old_str = old_val
                        .as_ref()
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let new_str = new_val
                        .as_ref()
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let replace_all = obj
                        .get("replace_all")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                        || obj
                            .get("replaceAll")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                    replacements.push(EditRep {
                        old_val,
                        new_val,
                        replace_all,
                        old_str,
                        new_str,
                    });
                } else {
                    replacements.push(EditRep {
                        old_val: None,
                        new_val: None,
                        replace_all: false,
                        old_str: None,
                        new_str: None,
                    });
                }
            }
        } else if let (Some(old_s), Some(new_s)) = (
            input.get("old_string").and_then(Value::as_str),
            input.get("new_string").and_then(Value::as_str),
        ) {
            replacements.push(EditRep {
                old_val: Some(Value::String(old_s.to_string())),
                new_val: Some(Value::String(new_s.to_string())),
                replace_all: input_bool(input, "replace_all"),
                old_str: Some(old_s.to_string()),
                new_str: Some(new_s.to_string()),
            });
        }

        if replacements.is_empty() {
            return Ok(json!({
                "error": "No replacements provided. Use { replacements: [{ old_string, new_string }] } or { old_string, new_string }."
            }));
        }

        let (before_err, before_content) = self.read_before_write(&p, cancel).await;
        if let Some(err) = before_err {
            return Ok(json!({ "error": err }));
        }
        let mut content = match before_content {
            Some(Some(s)) => s,
            _ => match self.backend.read_file(&p).await {
                Ok(s) => s,
                Err(err) => {
                    return Ok(json!({ "error": format!("Failed to edit {p}: {err}") }));
                }
            },
        };
        if content.is_empty() {
            match self.classify_empty_read(&p, "edit_file").await {
                Err(err) => return Ok(json!({ "error": err })),
                Ok((vc, _)) => content = vc,
            }
        }

        let old_content = content.clone();
        let mut already_applied = 0usize;
        struct SkippedRep {
            position: usize,
            shape: &'static str,
        }
        let mut skipped: Vec<SkippedRep> = Vec::new();
        let mut failures: Vec<ReplacementFailure> = Vec::new();
        let mut spans: Vec<CharSpan> = Vec::new();
        let mask_allowed = input_bool(input, "intentional_redaction_placeholder");

        let normalize_ws = |s: &str| -> String {
            RE_WHITESPACE_COLLAPSE
                .replace_all(s, " ")
                .trim()
                .to_string()
        };
        let visible_ws = |l: &str| -> String { l.replace(' ', "·").replace('\t', "⇥") };

        for (idx, rep) in replacements.iter().enumerate() {
            let (Some(old_string), Some(new_string)) = (&rep.old_str, &rep.new_str) else {
                let old_desc = if rep.old_str.as_deref() == Some("") {
                    "empty"
                } else {
                    json_type_of(rep.old_val.as_ref())
                };
                failures.push(ReplacementFailure {
                    index: idx + 1,
                    start: start_of(rep.old_str.as_deref().unwrap_or("")),
                    message: format!(
                        "each replacement needs a non-empty string old_string and a string new_string (got old_string: {old_desc}, new_string: {}). To delete text, pass new_string: \"\".",
                        json_type_of(rep.new_val.as_ref())
                    ),
                });
                continue;
            };
            if old_string.is_empty() {
                failures.push(ReplacementFailure {
                    index: idx + 1,
                    start: String::new(),
                    message: format!(
                        "each replacement needs a non-empty string old_string and a string new_string (got old_string: empty, new_string: {}). To delete text, pass new_string: \"\".",
                        json_type_of(rep.new_val.as_ref())
                    ),
                });
                continue;
            }
            if self.do_redact
                && !mask_allowed
                && let Some(mask) = added_redaction_mask(new_string, old_string)
            {
                failures.push(ReplacementFailure {
                    index: idx + 1,
                    start: start_of(old_string),
                    message: redaction_mask_error(&p, mask),
                });
                continue;
            }

            let count = content.matches(old_string.as_str()).count();
            if count == 0
                && new_string != old_string
                && new_string.trim().len() >= 20
                && content.matches(new_string.as_str()).count() == 1
            {
                already_applied += 1;
                continue;
            }
            if count == 0 {
                if old_string.contains(r"\n") {
                    failures.push(ReplacementFailure {
                        index: idx + 1,
                        start: start_of(old_string),
                        message: format!(
                            r#"old_string not found in {p} (hint: old_string contains literal "\n" — use actual newlines in JSON strings, not escaped \n)"#
                        ),
                    });
                    continue;
                }
                if let Some(fuzzy) = whitespace_tolerant_replace(&content, old_string, new_string) {
                    spans = add_change_span(&spans, &content, &fuzzy);
                    content = fuzzy;
                    continue;
                }
                let norm_old = normalize_ws(old_string);
                if !norm_old.is_empty() && normalize_ws(&content).contains(&norm_old) {
                    failures.push(ReplacementFailure {
                        index: idx + 1,
                        start: start_of(old_string),
                        message: format!(
                            "old_string not found in {p} — a match exists but whitespace/indentation differs and is not unique enough to apply automatically. Re-read the file and copy the exact text (tabs vs spaces, trailing spaces, blank lines must match), or include more surrounding context."
                        ),
                    });
                    continue;
                }

                let file_lines: Vec<&str> = content.split('\n').collect();
                let show_snippet = |line_idx: usize| -> String {
                    let start = line_idx.saturating_sub(3);
                    let end = (line_idx + 8).min(file_lines.len());
                    let rows: Vec<String> = (start..end)
                        .map(|i| format!("{}: {}", i + 1, file_lines[i]))
                        .collect();
                    format!(
                        "old_string not found in {p}. The file's ACTUAL content near your target (copy the exact text from here):\n{}",
                        rows.join("\n")
                    )
                };

                let imported = RE_IMPORT_BLOCK_DOUBLE
                    .captures(old_string)
                    .or_else(|| RE_IMPORT_BLOCK_SINGLE.captures(old_string))
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().to_string());
                if let Some(imp) = imported {
                    let single_q = format!("'{imp}'");
                    let double_q = format!("\"{imp}\"");
                    if let Some(at) = file_lines
                        .iter()
                        .position(|l| l.contains(&single_q) || l.contains(&double_q))
                    {
                        let mut start = at;
                        while start > 0 && !RE_IMPORT_STMT_START.is_match(file_lines[start]) {
                            start -= 1;
                        }
                        let rows: Vec<String> = (start..=at)
                            .map(|i| format!("{}: {}", i + 1, file_lines[i]))
                            .collect();
                        failures.push(ReplacementFailure {
                            index: idx + 1,
                            start: start_of(old_string),
                            message: format!(
                                "old_string not found in {p}: it is an import block, and the linter's import sort decides its order, so do not rebuild it. The file's import from '{imp}' reads:\n{}\nEdit one line of it, or add your import as a new line and let the linter sort it.",
                                rows.join("\n")
                            ),
                        });
                        continue;
                    }
                }

                let old_lines: Vec<&str> = old_string.split('\n').collect();
                let mut seen_dist = HashSet::new();
                let mut distinctive_lines: Vec<&str> = Vec::new();
                for &l in &old_lines {
                    let t = l.trim();
                    if t.len() >= 8 && seen_dist.insert(t) {
                        distinctive_lines.push(t);
                    }
                }
                distinctive_lines.sort_by_key(|a| std::cmp::Reverse(a.len()));

                let show_divergence = |base: usize, k: usize| -> String {
                    let expected = old_lines[k];
                    let actual = file_lines.get(base + k).copied().unwrap_or("(end of file)");
                    let ws_only = RE_WHITESPACE_COLLAPSE.replace_all(expected, "")
                        == RE_WHITESPACE_COLLAPSE.replace_all(actual, "");
                    let col = expected
                        .chars()
                        .zip(actual.chars())
                        .take_while(|(a, b)| a == b)
                        .count();
                    let how_far = if ws_only {
                        " (whitespace only — · is a space, ⇥ a tab)".to_string()
                    } else if col > 0 {
                        format!(" (first character difference at column {})", col + 1)
                    } else {
                        String::new()
                    };
                    let start = (base + k).saturating_sub(2);
                    let end = (base + k + 6).min(file_lines.len());
                    let rows: Vec<String> = (start..end)
                        .map(|i| format!("{}: {}", i + 1, file_lines[i]))
                        .collect();
                    let (shown_exp, shown_act) = if ws_only {
                        (visible_ws(expected), visible_ws(actual))
                    } else {
                        (expected.to_string(), actual.to_string())
                    };
                    format!(
                        "old_string not found in {p} — it matches the file through line {}, then diverges at your line {} of {}{how_far}.\nYour old_string line {}: {shown_exp}\nThe file's line {}: {shown_act}\nThe file's ACTUAL content near your target (copy the exact text from here):\n{}",
                        base + k,
                        k + 1,
                        old_lines.len(),
                        k + 1,
                        base + k + 1,
                        rows.join("\n")
                    )
                };

                let mut best: Option<(usize, usize)> = None;
                let mut first_unique_hit: Option<usize> = None;
                for &anchor in &distinctive_lines {
                    let hits: Vec<usize> = file_lines
                        .iter()
                        .enumerate()
                        .filter_map(|(i, l)| l.contains(anchor).then_some(i))
                        .collect();
                    if hits.len() != 1 {
                        continue;
                    }
                    if first_unique_hit.is_none() {
                        first_unique_hit = Some(hits[0]);
                    }
                    let Some(old_idx) = old_lines.iter().position(|l| l.trim() == anchor) else {
                        continue;
                    };
                    if hits[0] < old_idx {
                        continue;
                    }
                    let base = hits[0] - old_idx;
                    let mut k = 0usize;
                    while k < old_lines.len()
                        && base + k < file_lines.len()
                        && file_lines[base + k] == old_lines[k]
                    {
                        k += 1;
                    }
                    if k > 0 && k < old_lines.len() && best.is_none_or(|(_, bk)| k > bk) {
                        best = Some((base, k));
                    }
                }
                if let Some((base, k)) = best {
                    failures.push(ReplacementFailure {
                        index: idx + 1,
                        start: start_of(old_string),
                        message: show_divergence(base, k),
                    });
                    continue;
                }
                if let Some(hit) = first_unique_hit {
                    failures.push(ReplacementFailure {
                        index: idx + 1,
                        start: start_of(old_string),
                        message: show_snippet(hit),
                    });
                    continue;
                }
                if let Some(first_line) = old_lines.iter().map(|l| l.trim()).find(|t| !t.is_empty())
                    && let Some(found_idx) = file_lines.iter().position(|l| l.contains(first_line))
                {
                    failures.push(ReplacementFailure {
                        index: idx + 1,
                        start: start_of(old_string),
                        message: show_snippet(found_idx),
                    });
                    continue;
                }
                let anchors_present = distinctive_lines
                    .iter()
                    .any(|&anchor| file_lines.iter().any(|l| l.contains(anchor)));
                let msg = if anchors_present {
                    format!(
                        "old_string not found in {p}. Parts of it ARE in the file but no single line is distinctive enough to locate the target. read_file the region you mean and copy old_string verbatim from what it returns — including indentation — or include more surrounding context to make it unique."
                    )
                } else {
                    format!(
                        "old_string not found in {p} — and NONE of its lines appear anywhere in that file, so this is not a whitespace problem. Either the edit was already applied, or this is the wrong file. read_file it and look before trying again; do not retry the same old_string."
                    )
                };
                failures.push(ReplacementFailure {
                    index: idx + 1,
                    start: start_of(old_string),
                    message: msg,
                });
                continue;
            }

            if count > 1 && rep.replace_all {
                let replaced = content.replace(old_string.as_str(), new_string);
                spans = add_change_span(&spans, &content, &replaced);
                content = replaced;
                continue;
            }
            if count > 1 {
                let mut line_nums: Vec<String> = Vec::new();
                let mut pos = 0usize;
                while line_nums.len() < 10 && pos < content.len() {
                    let Some(at) = content[pos..].find(old_string.as_str()) else {
                        break;
                    };
                    let abs_at = pos + at;
                    let line_no = content[..abs_at].bytes().filter(|&b| b == b'\n').count() + 1;
                    line_nums.push(line_no.to_string());
                    // Advance to next char boundary after abs_at
                    pos = abs_at + content[abs_at..].chars().next().map_or(1, char::len_utf8);
                }
                let more = if count > line_nums.len() { ", …" } else { "" };
                failures.push(ReplacementFailure {
                    index: idx + 1,
                    start: start_of(old_string),
                    message: format!(
                        "old_string found {count} times in {p} (starting at lines {}{more}) — must be unique. Include more surrounding context from the one you mean, or set replace_all: true on this replacement to change every occurrence.",
                        line_nums.join(", ")
                    ),
                });
                continue;
            }

            let at = content.find(old_string.as_str()).unwrap();
            let after_idx = at + old_string.len();
            if let Some(boundary) = boundary_only(old_string, new_string)
                && after_idx < content.len()
                && content.as_bytes()[after_idx] != b'\n'
            {
                skipped.push(SkippedRep {
                    position: idx + 1,
                    shape: boundary,
                });
                continue;
            }
            let mut spliced = String::with_capacity(content.len() + new_string.len());
            spliced.push_str(&content[..at]);
            spliced.push_str(new_string);
            spliced.push_str(&content[after_idx..]);
            spans = add_change_span(&spans, &content, &spliced);
            content = spliced;
        }

        if !failures.is_empty() {
            return Ok(json!({
                "error": batch_failure_error(&p, replacements.len(), &failures)
            }));
        }

        let skipped_note = if !skipped.is_empty() {
            let lines: Vec<String> = skipped
                .iter()
                .map(|s| {
                    if s.shape == "removed" {
                        format!("replacement {} was skipped, nothing was changed for it: its new_string is its old_string minus the trailing newline, so the only thing it changes is the line break between that text and the line after it — applying it would run the two lines together. To join two lines on purpose, include the next line in old_string.", s.position)
                    } else {
                        format!("replacement {} was skipped, nothing was changed for it: its new_string is its old_string plus a trailing newline, so the only thing it changes is the line break after that text — applying it would move the rest of that line down. To split a line on purpose, include the text that follows it in old_string.", s.position)
                    }
                })
                .collect();
            Some(lines.join("\n"))
        } else {
            None
        };

        let already_note = if already_applied > 0 {
            let (verb, pron) = if already_applied == 1 {
                ("was", "it")
            } else {
                ("were", "them")
            };
            Some(format!(
                "{already_applied} of these edits {verb} already in the file (its new_string is there and its old_string is not) — nothing to do for {pron}."
            ))
        } else {
            None
        };

        if content == old_content {
            let identical = replacements
                .iter()
                .filter(|r| {
                    r.old_str
                        .as_deref()
                        .zip(r.new_str.as_deref())
                        .is_some_and(|(o, n)| o == n)
                })
                .count();
            let note = if let Some(ref sn) = skipped_note {
                sn.clone()
            } else if let Some(ref an) = already_note {
                an.clone()
            } else if identical > 0 {
                let phrase = if identical == 1 {
                    "the replacement’s new_string is".to_string()
                } else {
                    format!("{identical} replacements’ new_string are")
                };
                format!(
                    "Nothing changed: {phrase} identical to old_string, so the file is exactly as it was. Write the text you want in new_string."
                )
            } else {
                "Nothing changed: the file is exactly as it was.".to_string()
            };
            let mut res = Map::new();
            res.insert("path".to_string(), Value::String(p));
            res.insert("ok".to_string(), Value::Bool(true));
            res.insert("replacementsApplied".to_string(), json!(0));
            res.insert("alreadyApplied".to_string(), json!(already_applied));
            res.insert("note".to_string(), Value::String(note));
            if let Some(sn) = skipped_note {
                res.insert("skippedNote".to_string(), Value::String(sn));
            }
            return Ok(Value::Object(res));
        }

        if let Some(ref on_diff) = self.config.on_file_diff {
            on_diff(FileDiffEvent {
                path: p.clone(),
                old_content: Some(old_content.clone()),
                new_content: content.clone(),
            });
        }

        let checked = match self.write_and_check(&p, &content).await {
            Ok(c) => c,
            Err(err) => {
                return Ok(json!({ "error": format!("Failed to edit {p}: {err}") }));
            }
        };

        let mut final_content = content.clone();
        if let Some(ref after_write) = self.config.on_after_write {
            let _ = after_write(p.clone()).await;
            if let Ok(reread) = self.backend.read_file(&p).await
                && !reread.is_empty()
                && reread != content
            {
                spans = changed_span(&old_content, &reread).into_iter().collect();
                final_content = reread;
            }
        }
        if let Some(ref on_change) = self.config.on_file_change {
            on_change(FileChangeEvent {
                event_type: FileChangeKind::Modified,
                path: p.clone(),
            });
        }

        let excerpt = render_edit_excerpt(&final_content, &spans);
        let refused_set: HashSet<usize> = skipped.iter().map(|s| s.position).collect();
        let dropped: Vec<(usize, &str)> = replacements
            .iter()
            .enumerate()
            .filter_map(|(i, r)| {
                let pos = i + 1;
                let (Some(o), Some(n)) = (r.old_str.as_deref(), r.new_str.as_deref()) else {
                    return None;
                };
                if !refused_set.contains(&pos)
                    && o.ends_with('\n')
                    && !n.is_empty()
                    && !n.ends_with('\n')
                {
                    Some((pos, n))
                } else {
                    None
                }
            })
            .collect();

        let (syntax_err, same_mod) = self.syntax_error_after_write(&p, checked.as_ref()).await;
        let located: Vec<_> = dropped
            .iter()
            .filter_map(|&(_, new_s)| fused_line(&final_content, new_s))
            .collect();

        let fused_note = if let Some(ref se) = syntax_err
            && !located.is_empty()
        {
            let which = if dropped.len() == 1 {
                format!("replacement {}", dropped[0].0)
            } else {
                let nums: Vec<String> = dropped.iter().map(|(pos, _)| pos.to_string()).collect();
                format!("replacements {}", nums.join(", "))
            };
            let lim = located.len().min(3);
            let shown_lines: Vec<String> = located[..lim]
                .iter()
                .map(|fl| {
                    let txt = if fl.text.chars().count() > 200 {
                        let cut: String = fl.text.chars().take(200).collect();
                        format!("{cut}…")
                    } else {
                        fl.text.clone()
                    };
                    format!("  {}: {txt}", fl.line)
                })
                .collect();
            let omitted_clause = if located.len() > lim {
                format!(
                    "\n  ({} more joined line(s) — read_file {p})",
                    located.len() - lim
                )
            } else {
                String::new()
            };
            Some(format!(
                "A replacement removed a line break. Check whether the join was intended; the parser diagnostic below may have another cause.\nJoined by {which}:\n{}{omitted_clause}\n{se}",
                shown_lines.join("\n")
            ))
        } else {
            None
        };

        let mut res = Map::new();
        res.insert("path".to_string(), Value::String(p.clone()));
        res.insert("ok".to_string(), Value::Bool(true));
        res.insert(
            "replacementsApplied".to_string(),
            json!(replacements.len() - already_applied - skipped.len()),
        );
        res.insert("totalLines".to_string(), json!(count_lines(&final_content)));
        if let Some(fn_note) = fused_note {
            res.insert("syntaxError".to_string(), Value::String(fn_note));
        } else {
            if !dropped.is_empty() && !located.is_empty() {
                let prefix = if dropped.len() == 1 {
                    "A replacement".to_string()
                } else {
                    format!("{} replacements", dropped.len())
                };
                res.insert(
                    "newlineNote".to_string(),
                    Value::String(format!(
                        "{prefix} removed the line break after the replaced text (old_string ended with a newline, new_string does not), so the next line now continues on the same line. Check the excerpt; add the newline back if that was not intended."
                    )),
                );
            }
            if let Some(se) = syntax_err {
                res.insert("syntaxError".to_string(), Value::String(se));
            }
        }
        if let Some(sm) = same_mod {
            res.insert("sameModuleNote".to_string(), Value::String(sm));
        }
        if let Some(sn) = skipped_note {
            res.insert("skippedNote".to_string(), Value::String(sn));
        }
        if already_applied > 0 {
            res.insert("alreadyApplied".to_string(), json!(already_applied));
            if let Some(an) = already_note {
                res.insert("note".to_string(), Value::String(an));
            }
        }
        if !excerpt.is_empty() {
            res.insert(
                "excerpt".to_string(),
                Value::String(self.sanitize_file_content(&excerpt, &p)),
            );
        }
        Ok(Value::Object(res))
    }

    async fn search_files(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        let pattern = input_str(input, "pattern");
        let p = self.resolve(input_str(input, "path"), "file")?;
        let include = input_str(input, "include");
        let context_lines = input_f64(input, "contextLines")
            .or_else(|| input_f64(input, "context"))
            .map(|v| (v.max(0.0) as usize).min(MAX_SEARCH_CONTEXT_LINES))
            .unwrap_or(0);
        let includes = if !include.is_empty() {
            match expand_brace_glob(include) {
                Some(list) => list,
                None => return Ok(json!({ "error": include_glob_error() })),
            }
        } else {
            Vec::new()
        };
        if let Some(sym_err) = self.check_symlink(&p, cancel).await {
            return Ok(json!({ "error": sym_err }));
        }
        let glob_arg = includes
            .iter()
            .map(|inc| format!("--include={}", shell_quote(inc)))
            .collect::<Vec<_>>()
            .join(" ");
        let ctx_arg = if context_lines > 0 {
            format!("-C {context_lines}")
        } else {
            String::new()
        };
        let grep_args = format!(
            "-rnH {glob_arg} {ctx_arg} {} --max-count={MAX_SEARCH_RESULTS} -- {} {}",
            self.grep_exclude_args(&p),
            shell_quote(pattern),
            shell_quote(&p)
        );
        let cmd = format!(
            r#"{{ grep -E {grep_args}; s=$?; if [ "$s" -eq 2 ]; then grep -F {grep_args}; fi; }} 2>/dev/null || true"#
        );
        let res = match self
            .backend
            .run(
                &cmd,
                Some(ExecOptions {
                    cwd: None,
                    timeout: Some(SEARCH_TIMEOUT_MS),
                    budget_ms: None,
                }),
            )
            .await
        {
            Ok(r) => r,
            Err(err) => {
                if is_command_timeout(&err) {
                    return Ok(json!({
                        "error": search_timeout_error(
                            "search_files",
                            &p,
                            pattern,
                            SEARCH_TIMEOUT_MS / 1000,
                            r#"Give `path` the subdirectory you mean and narrow with `include` (e.g. "*.ts"), or use find_files with the directory in the pattern."#
                        )
                    }));
                }
                return Ok(json!({ "error": format!("Search failed: {err}") }));
            }
        };
        let output = strip_control_chars(res.stdout.trim()).into_owned();
        if output.is_empty() {
            return Ok(json!({ "pattern": pattern, "path": p, "matches": [] }));
        }
        let cap_limit = if context_lines > 0 {
            MAX_SEARCH_RESULTS * (context_lines * 2 + 2)
        } else {
            MAX_SEARCH_RESULTS
        };
        let mut matches = Vec::new();
        for line in output.split('\n').take(cap_limit) {
            if line == "--" {
                continue;
            }
            if let Some(caps) = RE_GREP_MATCH_LINE.captures(line) {
                let file = &caps[1];
                let line_no = caps[2].parse::<usize>().unwrap_or(0);
                let mut m = Map::new();
                m.insert("file".to_string(), Value::String(file.to_string()));
                m.insert("line".to_string(), json!(line_no));
                m.insert(
                    "content".to_string(),
                    Value::String(self.sanitize_file_content(&caps[3], file)),
                );
                if context_lines > 0 {
                    m.insert("match".to_string(), Value::Bool(true));
                }
                matches.push(Value::Object(m));
                continue;
            }
            if context_lines > 0
                && let Some(caps) = RE_GREP_CONTEXT_LINE.captures(line)
            {
                let file = &caps[1];
                let line_no = caps[2].parse::<usize>().unwrap_or(0);
                matches.push(json!({
                    "file": file,
                    "line": line_no,
                    "content": self.sanitize_file_content(&caps[3], file),
                    "match": false,
                }));
                continue;
            }
            matches.push(json!({
                "file": "",
                "line": 0,
                "content": self.sanitize_file_content(line, ""),
            }));
        }
        Ok(json!({ "pattern": pattern, "path": p, "matches": matches }))
    }

    async fn find_files(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        let pattern = input_str(input, "pattern");
        let p = self.resolve(input_str(input, "path"), "file")?;
        if pattern.trim().is_empty() {
            return Ok(json!({
                "error": r#"find_files requires a non-empty "pattern" argument (a filename or glob, e.g. "*.tsx" or "index.ts")."#
            }));
        }
        let Some(patterns) = expand_brace_glob(pattern) else {
            return Ok(json!({ "error": find_pattern_error() }));
        };
        if let Some(sym_err) = self.check_symlink(&p, cancel).await {
            return Ok(json!({ "error": sym_err }));
        }
        let prefixes: Vec<Option<String>> = patterns
            .iter()
            .map(|pat| literal_dir_prefix(pat, Some(&p)))
            .collect();
        let prefix_dir = prefixes
            .first()
            .and_then(|first| first.as_ref())
            .filter(|first| prefixes.iter().all(|pr| pr.as_ref() == Some(*first)))
            .cloned();

        let mut find_root = p.clone();
        let mut find_args = find_args_for_patterns(&patterns);
        let mut missing_prefix: Option<String> = None;

        if let Some(pref) = prefix_dir {
            let candidate = format!("{}/{}", p.trim_end_matches('/'), pref);
            let probe = match self
                .backend
                .run(
                    &format!("test -d {}", shell_quote(&candidate)),
                    Some(ExecOptions {
                        cwd: None,
                        timeout: Some(SEARCH_TIMEOUT_MS),
                        budget_ms: None,
                    }),
                )
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    if is_command_timeout(&err) {
                        return Ok(json!({
                            "error": search_timeout_error(
                                "find_files",
                                &p,
                                pattern,
                                SEARCH_TIMEOUT_MS / 1000,
                                &format!("Give `path` the directory you mean (a package's own folder rather than all of {p}) or use list_files on it, and keep the pattern narrow.")
                            )
                        }));
                    }
                    return Ok(json!({ "error": format!("Find failed: {err}") }));
                }
            };
            if probe.exit_code == 0 {
                find_root = candidate;
                let rem_args: Vec<String> = patterns
                    .iter()
                    .map(|pat| {
                        let clean = RE_LEADING_DOT_SLASHES.replace(pat, "");
                        let rem = if clean.len() > pref.len() + 1 {
                            &clean[pref.len() + 1..]
                        } else {
                            ""
                        };
                        find_path_args(rem)
                    })
                    .collect();
                find_args = join_find_args(&rem_args);
            } else {
                missing_prefix = Some(format!(
                    r#""{candidate}" does not exist; searched all of {p}."#
                ));
            }
        }

        let cmd = format!(
            "find {} {} {find_args} -print 2>/dev/null | head -{MAX_FIND_RESULTS}",
            shell_quote(&find_root),
            self.find_prune_args(&find_root)
        );
        let res = match self
            .backend
            .run(
                &cmd,
                Some(ExecOptions {
                    cwd: None,
                    timeout: Some(SEARCH_TIMEOUT_MS),
                    budget_ms: None,
                }),
            )
            .await
        {
            Ok(r) => r,
            Err(err) => {
                if is_command_timeout(&err) {
                    let searched = if find_root != p {
                        format!("{find_root} (under {p})")
                    } else {
                        p.clone()
                    };
                    return Ok(json!({
                        "error": search_timeout_error(
                            "find_files",
                            &searched,
                            pattern,
                            SEARCH_TIMEOUT_MS / 1000,
                            &format!("Give `path` the directory you mean (a package's own folder rather than all of {p}) or use list_files on it, and keep the pattern narrow.")
                        )
                    }));
                }
                return Ok(json!({ "error": format!("Find failed: {err}") }));
            }
        };
        let files: Vec<String> = res
            .stdout
            .trim()
            .split('\n')
            .filter(|l| !l.is_empty())
            .map(ToString::to_string)
            .collect();
        let mut notes: Vec<String> = Vec::new();
        if let Some(mp) = missing_prefix {
            notes.push(mp);
        }
        if files.is_empty() && pattern.contains('/') {
            notes.push(format!(
                r#""{pattern}" contains a "/", so it was matched against each file's PATH below {p} (a leading "*/" is implicit), not against the file name — no path matched it. list_files shows the real entries."#
            ));
        }
        let mut out = Map::new();
        out.insert("pattern".to_string(), Value::String(pattern.to_string()));
        out.insert("path".to_string(), Value::String(p));
        out.insert("files".to_string(), json!(files));
        if !notes.is_empty() {
            out.insert("note".to_string(), Value::String(notes.join(" ")));
        }
        Ok(Value::Object(out))
    }

    async fn create_directory(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        let p = self.resolve_write(input_str(input, "path")).await?;
        let parent = match posix_dir(&p).as_str() {
            "" | "." => self.root.clone(),
            other => other.to_string(),
        };
        if let Some(sym_err) = self.check_symlink(&parent, cancel).await {
            return Ok(json!({ "error": sym_err }));
        }
        if let Err(err) = self
            .backend
            .run(&format!("mkdir -p {}", shell_quote(&p)), None)
            .await
        {
            return Ok(json!({ "error": format!("Failed to create directory {p}: {err}") }));
        }
        if let Some(ref on_change) = self.config.on_file_change {
            on_change(FileChangeEvent {
                event_type: FileChangeKind::Created,
                path: p.clone(),
            });
        }
        Ok(json!({ "path": p, "ok": true }))
    }

    async fn rename_file(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        let old_path = self.resolve_write(input_str(input, "old_path")).await?;
        let new_path = self.resolve_write(input_str(input, "new_path")).await?;
        if let Some(sym_err) = self.check_symlink(&old_path, cancel).await {
            return Ok(json!({ "error": sym_err }));
        }
        let new_parent = match posix_dir(&new_path).as_str() {
            "" | "." => self.root.clone(),
            other => other.to_string(),
        };
        if let Some(sym_err) = self.check_symlink(&new_parent, cancel).await {
            return Ok(json!({ "error": sym_err }));
        }
        if let Err(err) = self
            .backend
            .run(&format!("mkdir -p {}", shell_quote(&new_parent)), None)
            .await
        {
            return Ok(json!({ "error": format!("Failed to rename {old_path}: {err}") }));
        }
        if let Err(err) = self
            .backend
            .run(
                &format!("mv {} {}", shell_quote(&old_path), shell_quote(&new_path)),
                None,
            )
            .await
        {
            return Ok(json!({ "error": format!("Failed to rename {old_path}: {err}") }));
        }
        if let Some(ref on_change) = self.config.on_file_change {
            on_change(FileChangeEvent {
                event_type: FileChangeKind::Deleted,
                path: old_path.clone(),
            });
            on_change(FileChangeEvent {
                event_type: FileChangeKind::Created,
                path: new_path.clone(),
            });
        }
        Ok(json!({ "old_path": old_path, "new_path": new_path, "ok": true }))
    }

    async fn delete_file(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        let p = self.resolve_write(input_str(input, "path")).await?;
        if let Some(sym_err) = self.check_symlink(&p, cancel).await {
            return Ok(json!({ "error": sym_err }));
        }
        if let Err(err) = self.backend.delete_file(&p).await {
            return Ok(json!({ "error": format!("Failed to delete {p}: {err}") }));
        }
        if let Some(ref on_change) = self.config.on_file_change {
            on_change(FileChangeEvent {
                event_type: FileChangeKind::Deleted,
                path: p.clone(),
            });
        }
        Ok(json!({ "path": p, "ok": true }))
    }

    async fn load_skill(
        &self,
        input: &Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, ToolHandlerError> {
        let name = input_str(input, "name");
        if name.is_empty() {
            return Ok(json!({ "error": "Skill name is required." }));
        }
        if name.contains('/') {
            let p = self.resolve(name, "file")?;
            if let Some(sym_err) = self.check_symlink(&p, cancel).await {
                return Ok(json!({ "error": sym_err }));
            }
            return match self.backend.read_file(&p).await {
                Ok(content) => Ok(json!({
                    "name": name,
                    "path": p,
                    "content": self.sanitize_file_content(&content, &p),
                })),
                Err(_) => Ok(json!({ "error": format!("Skill not found at path: {name}") })),
            };
        }
        for dir in [".agents/skills", ".claude/skills"] {
            let skill_path = format!("{}/{dir}/{name}/SKILL.md", self.root);
            if self.check_symlink(&skill_path, cancel).await.is_some() {
                continue;
            }
            if let Ok(content) = self.backend.read_file(&skill_path).await {
                return Ok(json!({
                    "name": name,
                    "path": format!("{dir}/{name}/SKILL.md"),
                    "content": self.sanitize_file_content(&content, &skill_path),
                }));
            }
        }
        Ok(json!({
            "error": format!("Skill '{name}' not found. Searched .agents/skills/{name}/SKILL.md and .claude/skills/{name}/SKILL.md")
        }))
    }

    async fn save_plan(&self, input: &Map<String, Value>) -> Result<Value, ToolHandlerError> {
        let name = input_str(input, "name");
        let content = ["content", "body", "plan", "markdown", "text"]
            .iter()
            .find_map(|key| input.get(*key).and_then(Value::as_str))
            .unwrap_or("");
        let packages = input
            .get("packages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if content.trim().is_empty() {
            return Ok(json!({
                "error": "save_plan received no plan text. Put the full markdown plan in the `content` field — a checklist with every actionable step as a `- [ ]` checkbox."
            }));
        }
        if !RE_CHECKLIST_LINE.is_match(content) {
            return Ok(json!({
                "error": "Plan rejected: it must be a markdown checklist. Resend the SAME plan with every actionable step as a `- [ ]` checkbox line (grouped under short headings) so each step can be marked `- [x]` as it is completed."
            }));
        }
        let lower_name = name.to_ascii_lowercase();
        let slug_full = RE_PLAN_SLUG_BAD.replace_all(&lower_name, "-");
        let slug = trim_utf8(&slug_full, 60);
        let date = Utc::now().format("%Y-%m-%d").to_string();
        let plans_dir = format!("{}/.agents/plans", self.root);
        if let Err(err) = self
            .backend
            .run(&format!("mkdir -p {}", shell_quote(&plans_dir)), None)
            .await
        {
            return Ok(json!({ "error": format!("Failed to save plan: {err}") }));
        }
        let mut next_num = 1usize;
        if let Ok(entries) = self.backend.read_dir(&plans_dir).await {
            for e in entries {
                if let Some(caps) = RE_PLAN_SEQ_PREFIX.captures(&e.name)
                    && let Ok(n) = caps[1].parse::<usize>()
                    && n + 1 > next_num
                {
                    next_num = n + 1;
                }
            }
        }
        let filename = format!("{next_num:02}-{slug}-{date}.md");
        let plan_path = format!("{plans_dir}/{filename}");
        if let Err(err) = self.backend.write_file(&plan_path, content).await {
            return Ok(json!({ "error": format!("Failed to save plan: {err}") }));
        }
        Ok(json!({
            "path": plan_path,
            "ok": true,
            "content": content,
            "name": name,
            "packages": packages,
        }))
    }
}

fn format_symlink_check_failure(last_err: &str, last_elapsed: Duration) -> String {
    let timed_out = is_command_timeout(last_err) || last_elapsed >= Duration::from_millis(4_900);
    if timed_out {
        return "Unable to verify path safety: the sandbox did not answer the check within 5 s (it may be restarting or out of memory), so the path was refused to stay safe. Retry in a moment; if every file tool fails this way, the sandbox needs a restart.".to_string();
    }
    if sandbox_still_starting(last_err) {
        return "Unable to verify path safety: the sandbox is still starting (its command channel is not attached yet), so the path was refused to stay safe. Retry in a few seconds — a freshly created sandbox can take a moment to attach.".to_string();
    }
    let msg = trim_utf8(last_err, 160);
    format!(
        "Unable to verify path safety: the sandbox's command channel failed (Error: {msg}), so the path was refused to stay safe. Retry the call; if every file tool fails this way, the sandbox needs a restart."
    )
}
