//! Comprehensive contract tests for the full `@molecule/api-ai-tools` Rust port.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use async_trait::async_trait;
use molecule_api::{
    ai_tools::{
        ALL_TOOL_SCHEMA_NAMES, BACKGROUND_SCRIPT_SHELL, CUT_AT_BUDGET, CausePageErrors,
        CommandPlanStepInput, CutBy, DeferredToolCatalogOptions, DiagnosisRunContext,
        DiagnosisTraceArgs, DirEntry, ExecOptions, ExecResult, ExecutionBackend, FailureRunContext,
        FeedbackProcessOptions, FeedbackProject, FeedbackSource, FeedbackSpec, FileChangeEvent,
        FileDiffEvent, ForegroundBrowserProbe, ForegroundServer, GuardOptions,
        INLINE_SCRIPT_BUDGET_MS, NormalizableSchema, PLATFORM_PROOF_KEY,
        PlaywrightFeedbackCheckOptions, PlaywrightFeedbackOptions, PlaywrightFeedbackResult,
        PlaywrightReportStatus, PlaywrightTimingStep, PromptContext, RepeatingFailureNoteOptions,
        RequiredLandmark, RunEnvSetting, RunFailureKind, ScopedRerunOptions, SuiteBudgetDrift,
        SuiteRunInFlight, ToolBuildConfig, ToolHandlerError, ToolInputError, ToolSchemas,
        TraceArtifact, TraceCountMatch, TraceCountMismatch, TraceHiddenBox, TraceHiddenBoxImage,
        TraceRequest, add_change_span, all_connection_failures, bounded_failure_text,
        browser_probe_over_budget_advice, browser_probe_refusal, build_agent_prompt, build_tools,
        changed_span, check_blocked_command, classify_run_failure, code_with_module_specifiers,
        command_cut_run, command_plan, command_plan_log_read, command_run_state,
        command_runs_no_tests, command_segments, command_step_view, command_substitutions,
        command_timeout_seconds, command_with_plan, command_writes_report_to, count_mismatch_note,
        count_mismatch_sentence, create_command_plan, create_deferred_tool_catalog,
        create_local_backend, create_playwright_feedback, create_sandbox_backend, cut_run_facts,
        cut_run_sentence, declared_budget_seconds, detect_required_landmark,
        detect_universal_cause, diagnosis_trace_command, diff_line_count, discover_skills,
        duration_seconds, early_return_cause, ends_in_background, executed_commands,
        expand_brace_glob, failed_request, failure_blocks, failure_causes_note, failure_trace_note,
        failures_by_cause, feedback_process_source, feedback_reporter_source, find_path_args,
        find_pattern_args, find_repeating_failure, foreground_browser_probe,
        foreground_server_command, fused_line, guard_ai_tool, guard_tool_execute, hidden_box_note,
        html_outline, inline_local_script_command, inline_script_runaway_sentence,
        installed_package_write_refusal, is_credential_exchange_path, is_diagnosis_run,
        is_env_file_path, is_output_only_filter, is_outside_root, is_platform_proof_launch,
        is_playwright_feedback_source, is_playwright_run_command, is_read_only_inspection,
        is_static_asset_request, is_suite_run_command, is_valid_glob, join_serial_groups,
        leading_sleep_peek, literal_dir_prefix, located_command_segments,
        log_shows_inline_failure_bodies, logical_command_text, matching_excluded_titles,
        missing_header_note, missing_param_error, molecule_dist_read_note, names_no_retries,
        names_suite_config, native_feedback_failures, native_test_outcomes, normalize_tool_input,
        output_filter_after_runner, output_is_withheld_until_exit, output_redirect_target,
        parse_check_command, parse_check_problem, parse_checkable, parse_running_log_read,
        parse_trace_artifacts, pipeline_exit_code_note, playwright_attempt_timings,
        playwright_command_target, playwright_report_path_for, prints_only_source,
        read_playwright_run_report, redact_secrets, registered_task_log_command,
        render_edit_excerpt, render_small_file, repeated_suite_run_error, repeating_failure_note,
        report_carries_identities, report_test_artifact_dir, report_test_attachment_paths,
        request_exclusion_pattern, request_scoped_command, rerun_of_running_suite, resolve_path,
        resolve_playwright_selection_paths, running_cause_command, running_log_read_command,
        running_output_slice_command, runs_in_command_position, same_module_note,
        scoped_rerun_command, select_feedback_specs, server_command_refusal,
        shell_installed_package_probe, shell_quote, slice_lines, spec_files_selected,
        stalled_document_subresource, standalone_browser_leak, starts_server_program,
        statement_argument_end, statement_boundary, streaming_background_command,
        suite_command_target, suite_records_traces, suite_run_budget_command,
        suite_run_config_command, suite_run_directory, suite_run_exit_code, suite_run_in_the_way,
        suite_run_piped_after_runner, suite_run_pipeline_placement_of, suite_run_priority_launch,
        suite_summary, suite_tally, summarize_playwright_report, task_stop_command, task_stop_file,
        task_stop_script, tool_schema_by_name, tool_schemas, trace_artifacts_script, truncate,
        truncate_middle, unanswered_request, whitespace_tolerant_replace,
        with_playwright_run_report, with_run_env, with_serial_groups, with_suite_config,
        without_heredocs, without_suite_timeout, without_timeout_wrapper,
    },
    code_sandbox::{
        DirEntry as SandboxDirEntry, DirEntryType as SandboxDirEntryType,
        ExecOptions as SandboxExecOptions, ExecResult as SandboxExecResult, FileChangeCallback,
        Sandbox, SandboxError, Status as SandboxStatus,
    },
};
use regex_lite::Regex;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).expect("create temp test dir");
        Self { path: dir }
    }

    fn path_str(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }

    fn join(&self, rel: &str) -> PathBuf {
        self.path.join(rel)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn find_tool<'a>(
    tools: &'a [molecule_api::ai_tools::AiTool],
    name: &str,
) -> &'a molecule_api::ai_tools::AiTool {
    tools
        .iter()
        .find(|t| t.name == name)
        .unwrap_or_else(|| panic!("tool {name} not found"))
}

fn synthetic_secret() -> String {
    let part_a = "demo_tok";
    let part_b = "sample_val_99";
    format!("{part_a}_{part_b}")
}

type MockCommandHandler = Arc<dyn Fn(&str) -> SandboxExecResult + Send + Sync>;

struct MockSandbox {
    id: String,
    files: Mutex<HashMap<String, String>>,
    commands: Mutex<Vec<(String, Option<String>)>>,
    command_handler: Option<MockCommandHandler>,
}

impl MockSandbox {
    fn new() -> Self {
        Self {
            id: "mock-sbx-1".to_string(),
            files: Mutex::new(HashMap::new()),
            commands: Mutex::new(Vec::new()),
            command_handler: None,
        }
    }

    fn with_handler(handler: impl Fn(&str) -> SandboxExecResult + Send + Sync + 'static) -> Self {
        Self {
            id: "mock-sbx-1".to_string(),
            files: Mutex::new(HashMap::new()),
            commands: Mutex::new(Vec::new()),
            command_handler: Some(Arc::new(handler)),
        }
    }
}

#[async_trait]
impl Sandbox for MockSandbox {
    fn id(&self) -> &str {
        &self.id
    }

    fn status(&self) -> SandboxStatus {
        SandboxStatus::Running
    }

    async fn start(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn sleep(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn wake(&self) -> Result<(), SandboxError> {
        Ok(())
    }

    async fn exec(
        &self,
        command: &str,
        opts: Option<SandboxExecOptions>,
    ) -> Result<SandboxExecResult, SandboxError> {
        let cwd = opts.and_then(|o| o.cwd);
        self.commands
            .lock()
            .unwrap()
            .push((command.to_string(), cwd));
        if let Some(ref handler) = self.command_handler {
            return Ok(handler(command));
        }
        Ok(SandboxExecResult {
            stdout: format!("ran:{command}"),
            stderr: String::new(),
            exit_code: 0,
        })
    }

    async fn read_file(&self, path: &str) -> Result<String, SandboxError> {
        self.files
            .lock()
            .unwrap()
            .get(path)
            .cloned()
            .ok_or_else(|| SandboxError::Io(format!("ENOENT: {path}")))
    }

    async fn write_file(&self, path: &str, content: &str) -> Result<(), SandboxError> {
        self.files
            .lock()
            .unwrap()
            .insert(path.to_string(), content.to_string());
        Ok(())
    }

    async fn delete_file(&self, path: &str) -> Result<(), SandboxError> {
        self.files.lock().unwrap().remove(path);
        Ok(())
    }

    async fn read_dir(&self, path: &str) -> Result<Vec<SandboxDirEntry>, SandboxError> {
        let prefix = format!("{}/", path.trim_end_matches('/'));
        let files = self.files.lock().unwrap();
        let mut names = BTreeMap::new();
        for key in files.keys() {
            if let Some(rest) = key.strip_prefix(&prefix) {
                if let Some((dir, _)) = rest.split_once('/') {
                    names.insert(dir.to_string(), true);
                } else {
                    names.entry(rest.to_string()).or_insert(false);
                }
            }
        }
        Ok(names
            .into_iter()
            .map(|(name, is_dir)| SandboxDirEntry {
                name,
                entry_type: if is_dir {
                    SandboxDirEntryType::Directory
                } else {
                    SandboxDirEntryType::File
                },
                size: None,
                symlink_target: None,
            })
            .collect())
    }

    fn get_preview_url(&self, port: Option<u16>) -> Option<String> {
        Some(format!("http://127.0.0.1:{}", port.unwrap_or(3000)))
    }

    fn on_file_change(&self, _callback: FileChangeCallback) {}
}

#[tokio::test]
async fn schemas_and_tool_catalog_contract() {
    let schemas = tool_schemas();
    assert_eq!(schemas.len(), ALL_TOOL_SCHEMA_NAMES.len());
    for &name in &[
        "read_file",
        "write_file",
        "edit_file",
        "delete_file",
        "rename_file",
        "list_files",
        "create_directory",
        "search_files",
        "find_files",
        "exec_command",
        "wait_for_task",
        "save_plan",
        "load_skill",
    ] {
        let schema = tool_schema_by_name(name).expect("schema exists");
        assert_eq!(schema.name, name);
        assert!(!schema.description.is_empty());
        assert_eq!(schema.parameters["type"], "object");
    }
    assert!(tool_schema_by_name("nonexistent_tool").is_none());
    assert_eq!(ToolSchemas::read_file().name, "read_file");
    assert_eq!(ToolSchemas::save_plan().name, "save_plan");
    assert_eq!(ToolSchemas::load_skill().name, "load_skill");

    let dir = TempDirGuard::new("mol-catalog");
    let backend = create_local_backend(dir.path_str());
    let tools = build_tools(backend, None);
    let tools_arc = Arc::new(tools);
    let loaded_events: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let loaded_events_c = Arc::clone(&loaded_events);
    let catalog = create_deferred_tool_catalog(DeferredToolCatalogOptions {
        available: Arc::new(move || (*tools_arc).clone()),
        initial_names: HashSet::from(["read_file".to_string(), "exec_command".to_string()]),
        loaded_names: vec!["write_file".to_string()],
        on_load: Some(Arc::new(move |names| {
            loaded_events_c.lock().unwrap().push(names);
        })),
    });

    let initial_names: Vec<String> = catalog.select().into_iter().map(|t| t.name).collect();
    assert!(initial_names.contains(&"read_file".to_string()));
    assert!(initial_names.contains(&"write_file".to_string()));
    assert!(initial_names.contains(&"load_tools".to_string()));
    assert!(!initial_names.contains(&"save_plan".to_string()));
    assert!(catalog.loader.current_description().contains("save_plan"));

    let bad = catalog
        .loader
        .call(json!({ "names": ["save_plan", "missing_one"] }))
        .await
        .expect("refuse unavailable");
    assert!(bad["error"].as_str().unwrap().contains("missing_one"));

    let ok = catalog
        .loader
        .call(json!({ "names": ["save_plan", "load_skill"] }))
        .await
        .expect("load_tools call");
    assert_eq!(ok["loaded"], json!(["save_plan", "load_skill"]));
    assert!(catalog.loaded_names().contains(&"save_plan".to_string()));
    assert!(catalog.select().iter().any(|t| t.name == "save_plan"));
    assert_eq!(loaded_events.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn input_normalizer_and_guard_contract() {
    let schema = NormalizableSchema::from_json("write_file", &ToolSchemas::write_file().parameters);
    let normalized = normalize_tool_input(
        &schema,
        &json!({ "file_path": "src/a.ts", "contents": "hello" }),
    );
    assert!(normalized.missing.is_empty());
    assert_eq!(normalized.input.get("path"), Some(&json!("src/a.ts")));
    assert_eq!(normalized.input.get("content"), Some(&json!("hello")));
    assert_eq!(normalized.aliased.len(), 2);

    // Empty string content is allowed for write_file, whereas missing path is reported
    let empty_content = normalize_tool_input(&schema, &json!({ "path": "a.txt", "content": "" }));
    assert!(empty_content.missing.is_empty());
    let missing = normalize_tool_input(&schema, &json!({ "content": "x" }));
    assert_eq!(missing.missing, vec!["path".to_string()]);
    let err_msg = missing_param_error(&schema, &missing.input, &missing.missing);
    assert!(err_msg.contains("write_file"));
    assert!(err_msg.contains("\"path\""));

    // Number coercion to string
    let exec_schema =
        NormalizableSchema::from_json("exec_command", &ToolSchemas::exec_command().parameters);
    let coerced = normalize_tool_input(&exec_schema, &json!({ "cmd": 42 }));
    assert_eq!(coerced.input.get("command"), Some(&json!("42")));

    // Guarded execution: verbatim ToolInputError vs redacted Runtime error
    let secret = synthetic_secret();
    let secret_c = secret.clone();
    let guarded = guard_tool_execute(
        exec_schema.clone(),
        Arc::new(move |input: Map<String, Value>, _cancel| {
            let secret = secret_c.clone();
            Box::pin(async move {
                let cmd = input.get("command").and_then(Value::as_str).unwrap_or("");
                if cmd == "verbatim" {
                    return Err(ToolHandlerError::Input(ToolInputError::new(
                        "custom refusal",
                    )));
                }
                if cmd == "boom" {
                    return Err(ToolHandlerError::runtime(format!("API_KEY={secret}")));
                }
                Ok(json!({ "ok": true, "command": cmd }))
            })
        }),
        GuardOptions::default(),
    );

    let ok_out = guarded(json!({ "cmd": "echo hi" }), CancellationToken::new())
        .await
        .expect("ok");
    assert_eq!(ok_out["ok"], true);
    assert_eq!(ok_out["command"], "echo hi");

    let verbatim_out = guarded(json!({ "command": "verbatim" }), CancellationToken::new())
        .await
        .expect("verbatim");
    assert_eq!(verbatim_out["error"], "custom refusal");

    let boom_out = guarded(json!({ "command": "boom" }), CancellationToken::new())
        .await
        .expect("boom");
    let boom_err = boom_out["error"].as_str().unwrap();
    assert!(!boom_err.contains(&secret));
    assert!(boom_err.contains("[REDACTED]"));

    // guard_ai_tool wraps an existing AiTool
    let raw_tool = molecule_api::ai_tools::AiTool::new(
        "echo_tool",
        "Echoes path",
        json!({
            "type": "object",
            "properties": { "path": { "type": "string" } },
            "required": ["path"]
        }),
        Arc::new(|input, _| {
            Box::pin(async move {
                let p = input.get("path").and_then(Value::as_str).ok_or("missing")?;
                Ok(json!({ "path": p }))
            })
        }),
    );
    let wrapped = guard_ai_tool(raw_tool, GuardOptions::default());
    let aliased_res = wrapped.call(json!({ "filePath": "foo.ts" })).await.unwrap();
    assert_eq!(aliased_res["path"], "foo.ts");
    let missing_res = wrapped.call(json!({})).await.unwrap();
    assert!(
        missing_res["error"]
            .as_str()
            .unwrap()
            .contains("needs the parameter \"path\"")
    );
}

#[tokio::test]
async fn local_backend_contract() {
    let dir = TempDirGuard::new("mol-local");
    let backend = create_local_backend(dir.path_str());
    assert!(backend.host_fs());
    assert_eq!(backend.project_root(), dir.path_str());

    let nested = dir.join("nested/sub/hello.txt");
    let nested_str = nested.to_string_lossy().into_owned();
    backend
        .write_file(&nested_str, "line1\nline2\n")
        .await
        .expect("write nested");
    assert_eq!(
        backend.read_file(&nested_str).await.expect("read nested"),
        "line1\nline2\n"
    );

    let entries = backend
        .read_dir(&dir.join("nested").to_string_lossy())
        .await
        .expect("read_dir");
    assert_eq!(entries, vec![DirEntry::directory("sub")]);

    let run_ok = backend
        .run("printf 'out'; printf 'err' >&2", None)
        .await
        .expect("run ok");
    assert_eq!(run_ok.exit_code, 0);
    assert_eq!(run_ok.stdout, "out");
    assert_eq!(run_ok.stderr, "err");

    let run_timeout = backend
        .run(
            "sleep 5",
            Some(ExecOptions {
                cwd: None,
                timeout: Some(250),
                budget_ms: None,
            }),
        )
        .await
        .expect("run timeout");
    assert_eq!(run_timeout.exit_code, 124);

    backend
        .delete_file(&nested_str)
        .await
        .expect("delete nested");
    assert!(backend.read_file(&nested_str).await.is_err());
}

#[tokio::test]
async fn sandbox_backend_contract() {
    let sbx = Arc::new(MockSandbox::new());
    let backend = create_sandbox_backend(sbx.clone(), Some("/workspace"));
    assert!(!backend.host_fs());
    assert_eq!(backend.project_root(), "/workspace");

    backend
        .write_file("/workspace/src/app.ts", "export const x = 1;\n")
        .await
        .expect("sbx write");
    assert_eq!(
        backend.read_file("/workspace/src/app.ts").await.unwrap(),
        "export const x = 1;\n"
    );
    let entries = backend.read_dir("/workspace").await.unwrap();
    assert_eq!(entries, vec![DirEntry::directory("src")]);

    let run_res = backend
        .run(
            "echo hi",
            Some(ExecOptions {
                cwd: Some("/workspace/src".to_string()),
                timeout: Some(5_000),
                budget_ms: Some(10_000),
            }),
        )
        .await
        .unwrap();
    assert_eq!(run_res.exit_code, 0);
    assert!(run_res.stdout.contains("timeout -k 5 10"));

    // Test batched read_file_for_update and replace_file_and_check via SandboxFileOperations
    let sbx_batch = Arc::new(MockSandbox::with_handler(|cmd| {
        if cmd.contains("MOL_FILE_REFUSED") {
            return SandboxExecResult {
                stdout: format!("MOL_FILE_REFUSED\n{}", json!({ "realPath": "/etc/passwd" })),
                stderr: String::new(),
                exit_code: 0,
            };
        }
        SandboxExecResult {
            stdout: json!({
                "realPath": "/workspace/a.ts",
                "content": "existing"
            })
            .to_string(),
            stderr: String::new(),
            exit_code: 0,
        }
    }));
    let backend_batch = create_sandbox_backend(sbx_batch, Some("/workspace"));
    let rfu = backend_batch
        .read_file_for_update("/workspace/a.ts", Some("/workspace"))
        .await
        .unwrap()
        .expect("batch rfu");
    assert_eq!(rfu.real_path, "/workspace/a.ts");
    assert_eq!(rfu.content, Some(Some("existing".to_string())));

    let rfc = backend_batch
        .replace_file_and_check("/workspace/escape.ts", "x", None, Some("/workspace"))
        .await
        .unwrap()
        .expect("batch rfc");
    assert!(rfc.refused);
    assert_eq!(rfc.real_path, "/etc/passwd");

    backend.delete_file("/workspace/src/app.ts").await.unwrap();
    assert!(backend.read_file("/workspace/src/app.ts").await.is_err());
}

#[tokio::test]
async fn build_tools_file_lifecycle_contract() {
    let dir = TempDirGuard::new("mol-files");
    let backend = create_local_backend(dir.path_str());

    let diffs: Arc<Mutex<Vec<FileDiffEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let changes: Arc<Mutex<Vec<FileChangeEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let diffs_c = Arc::clone(&diffs);
    let changes_c = Arc::clone(&changes);

    let cfg = ToolBuildConfig {
        path_guards: true,
        symlink_guards: true,
        redact_secrets: true,
        outline_large_html: Some(Arc::new(|| true)),
        on_file_diff: Some(Arc::new(move |ev| diffs_c.lock().unwrap().push(ev))),
        on_file_change: Some(Arc::new(move |ev| changes_c.lock().unwrap().push(ev))),
        ..ToolBuildConfig::default()
    };
    let tools = build_tools(backend.clone(), Some(cfg));
    assert_eq!(tools.len(), ALL_TOOL_SCHEMA_NAMES.len());

    // Include / exclude filtering
    let subset = build_tools(
        backend.clone(),
        Some(ToolBuildConfig {
            include: Some(vec![
                "read_file".to_string(),
                "write_file".to_string(),
                "delete_file".to_string(),
            ]),
            exclude: Some(vec!["delete_file".to_string()]),
            ..ToolBuildConfig::default()
        }),
    );
    let subset_names: Vec<&str> = subset.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(subset_names, vec!["read_file", "write_file"]);

    // create_directory
    let mkdir_res = find_tool(&tools, "create_directory")
        .call(json!({ "path": "src/components" }))
        .await
        .unwrap();
    assert_eq!(mkdir_res["ok"], true);

    // write_file create + diff + small-file echo
    let write_res = find_tool(&tools, "write_file")
        .call(json!({
            "path": "src/components/hello.txt",
            "content": "alpha\nbeta\ngamma\n"
        }))
        .await
        .unwrap();
    assert_eq!(write_res["ok"], true);
    assert_eq!(write_res["diff"]["type"], "created");
    assert!(write_res["excerpt"].as_str().unwrap().contains("1: alpha"));

    // write_file redaction mask refusal & opt-in
    let mask_refusal = find_tool(&tools, "write_file")
        .call(json!({
            "path": "src/config.txt",
            "content": "TOKEN=[REDACTED]\n"
        }))
        .await
        .unwrap();
    assert!(mask_refusal["error"].as_str().unwrap().contains("Refused"));
    let mask_allowed = find_tool(&tools, "write_file")
        .call(json!({
            "path": "src/config.txt",
            "content": "TOKEN=[REDACTED]\n",
            "intentional_redaction_placeholder": true
        }))
        .await
        .unwrap();
    assert_eq!(mask_allowed["ok"], true);

    // read_file: single, window, second paged read returns whole small file
    let read_res = find_tool(&tools, "read_file")
        .call(json!({ "path": "src/components/hello.txt" }))
        .await
        .unwrap();
    assert_eq!(read_res["content"], "alpha\nbeta\ngamma\n");

    let win1 = find_tool(&tools, "read_file")
        .call(json!({ "path": "src/components/hello.txt", "offset": 1, "limit": 2 }))
        .await
        .unwrap();
    assert_eq!(win1["truncated"], true);
    assert_eq!(win1["lines"], 2);
    let win2 = find_tool(&tools, "read_file")
        .call(json!({ "path": "src/components/hello.txt", "offset": 3, "limit": 1 }))
        .await
        .unwrap();
    assert!(
        win2["note"]
            .as_str()
            .unwrap()
            .contains("whole file is returned")
    );

    // read_file: batch paths, directory fallback, missing file siblings, empty file, binary refusal, outside root
    let batch_res = find_tool(&tools, "read_file")
        .call(json!({ "paths": ["src/components/hello.txt", "src/config.txt"] }))
        .await
        .unwrap();
    assert_eq!(batch_res["files"].as_array().unwrap().len(), 2);

    let dir_read = find_tool(&tools, "read_file")
        .call(json!({ "path": "src/components" }))
        .await
        .unwrap();
    assert_eq!(dir_read["isDirectory"], true);

    let missing_read = find_tool(&tools, "read_file")
        .call(json!({ "path": "src/components/nope.txt" }))
        .await
        .unwrap();
    assert!(
        missing_read["error"]
            .as_str()
            .unwrap()
            .contains("hello.txt")
    );

    fs::write(dir.join("empty.txt"), "").unwrap();
    let empty_read = find_tool(&tools, "read_file")
        .call(json!({ "path": "empty.txt" }))
        .await
        .unwrap();
    assert_eq!(empty_read["empty"], true);

    fs::write(dir.join("pic.png"), "not really png bytes").unwrap();
    let bin_read = find_tool(&tools, "read_file")
        .call(json!({ "path": "pic.png" }))
        .await
        .unwrap();
    assert!(bin_read["error"].as_str().unwrap().contains("binary file"));

    let outside = find_tool(&tools, "read_file")
        .call(json!({ "path": "/etc/hosts" }))
        .await
        .unwrap();
    assert!(
        outside["error"]
            .as_str()
            .unwrap()
            .contains("outside the workspace")
    );

    // HTML outline for large HTML document
    let mut large_html =
        String::from("<!doctype html>\n<html><head><title>Big</title></head><body>\n");
    for i in 0..450 {
        large_html.push_str(&format!(
            "<div id=\"row-{i}\">Some repeated html content padding text here</div>\n"
        ));
    }
    large_html.push_str("</body></html>\n");
    fs::write(dir.join("big.html"), &large_html).unwrap();
    let html_res = find_tool(&tools, "read_file")
        .call(json!({ "path": "big.html" }))
        .await
        .unwrap();
    assert_eq!(html_res["outline"], true);

    // list_files
    let list_res = find_tool(&tools, "list_files")
        .call(json!({ "path": "src" }))
        .await
        .unwrap();
    assert!(list_res["entries"].as_array().is_some_and(|a| a.len() >= 2));

    // search_files & find_files
    let search_res = find_tool(&tools, "search_files")
        .call(
            json!({ "pattern": "beta", "path": "src", "include": "*.{txt,ts}", "contextLines": 1 }),
        )
        .await
        .unwrap();
    assert!(
        search_res["matches"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
    );

    let find_res = find_tool(&tools, "find_files")
        .call(json!({ "pattern": "src/components/*.txt" }))
        .await
        .unwrap();
    assert_eq!(find_res["files"].as_array().unwrap().len(), 1);

    // rename_file & delete_file
    let ren = find_tool(&tools, "rename_file")
        .call(json!({
            "old_path": "src/components/hello.txt",
            "new_path": "src/components/moved.txt"
        }))
        .await
        .unwrap();
    assert_eq!(ren["ok"], true);
    assert!(dir.join("src/components/moved.txt").exists());

    let del = find_tool(&tools, "delete_file")
        .call(json!({ "path": "src/components/moved.txt" }))
        .await
        .unwrap();
    assert_eq!(del["ok"], true);
    assert!(!dir.join("src/components/moved.txt").exists());

    assert!(!diffs.lock().unwrap().is_empty());
    assert!(changes.lock().unwrap().len() >= 4);
}

#[tokio::test]
async fn build_tools_edit_file_and_guards_contract() {
    let dir = TempDirGuard::new("mol-edit");
    let backend = create_local_backend(dir.path_str());
    let tools = build_tools(backend.clone(), None);

    fs::write(
        dir.join("sample.txt"),
        "line one\nline two\nline three\nline two\n",
    )
    .unwrap();

    // Mixed format refusal
    let mixed = find_tool(&tools, "edit_file")
        .call(json!({
            "path": "sample.txt",
            "old_string": "line one",
            "new_string": "LINE ONE",
            "replacements": [{ "old_string": "line three", "new_string": "LINE THREE" }]
        }))
        .await
        .unwrap();
    assert!(
        mixed["error"]
            .as_str()
            .unwrap()
            .contains("both edit formats")
    );

    // Duplicate match error names lines
    let dup = find_tool(&tools, "edit_file")
        .call(json!({
            "path": "sample.txt",
            "old_string": "line two",
            "new_string": "LINE TWO"
        }))
        .await
        .unwrap();
    assert!(dup["error"].as_str().unwrap().contains("found 2 times"));

    // replace_all succeeds
    let all_edit = find_tool(&tools, "edit_file")
        .call(json!({
            "path": "sample.txt",
            "old_string": "line two",
            "new_string": "LINE TWO",
            "replace_all": true
        }))
        .await
        .unwrap();
    assert_eq!(all_edit["ok"], true);
    assert_eq!(all_edit["replacementsApplied"], 1);
    assert!(all_edit["excerpt"].as_str().unwrap().contains("LINE TWO"));

    // Batch all-or-nothing leaves file untouched when one fails
    let before_batch = fs::read_to_string(dir.join("sample.txt")).unwrap();
    let failed_batch = find_tool(&tools, "edit_file")
        .call(json!({
            "path": "sample.txt",
            "replacements": [
                { "old_string": "line one", "new_string": "changed" },
                { "old_string": "totally absent text", "new_string": "nope" }
            ]
        }))
        .await
        .unwrap();
    assert!(
        failed_batch["error"]
            .as_str()
            .unwrap()
            .contains("all-or-nothing")
    );
    assert_eq!(
        fs::read_to_string(dir.join("sample.txt")).unwrap(),
        before_batch
    );

    // Boundary-newline refusal: removing trailing newline mid-file skips replacement cleanly
    let boundary_removed = find_tool(&tools, "edit_file")
        .call(json!({
            "path": "sample.txt",
            "old_string": "line one\n",
            "new_string": "line one"
        }))
        .await
        .unwrap();
    assert_eq!(boundary_removed["ok"], true);
    assert_eq!(boundary_removed["replacementsApplied"], 0);
    assert!(
        boundary_removed["skippedNote"]
            .as_str()
            .unwrap()
            .contains("minus the trailing newline")
    );

    // Dropped-newline newlineNote: changing content AND dropping trailing newline warns
    let dropped_nl = find_tool(&tools, "edit_file")
        .call(json!({
            "path": "sample.txt",
            "old_string": "line one\n",
            "new_string": "LINE ONE"
        }))
        .await
        .unwrap();
    assert_eq!(dropped_nl["ok"], true);
    assert!(
        dropped_nl["newlineNote"]
            .as_str()
            .unwrap()
            .contains("removed the line break")
    );

    // Literal \n hint
    let lit_nl = find_tool(&tools, "edit_file")
        .call(json!({
            "path": "sample.txt",
            "old_string": "line\\nthree",
            "new_string": "x"
        }))
        .await
        .unwrap();
    assert!(
        lit_nl["error"]
            .as_str()
            .unwrap()
            .contains(r#"literal "\n""#)
    );

    // installed_package_write_refusal + shell_installed_package_probe + molecule_dist_read_note
    fs::create_dir_all(dir.join("node_modules/@molecule/api-auth/dist")).unwrap();
    fs::write(
        dir.join("node_modules/@molecule/api-auth/package.json"),
        r#"{"name":"@molecule/api-auth","version":"1.0.0"}"#,
    )
    .unwrap();
    let backend_c = Arc::clone(&backend);
    let probe = shell_installed_package_probe(move |cmd: String| {
        let b = Arc::clone(&backend_c);
        Box::pin(async move { b.run(&cmd, None).await })
    });
    let pkg_file = dir
        .join("node_modules/@molecule/api-auth/dist/index.js")
        .to_string_lossy()
        .into_owned();
    let refusal = installed_package_write_refusal(&pkg_file, Some(&probe)).await;
    assert!(
        refusal
            .as_deref()
            .is_some_and(|r| r.contains("Not written:") && r.contains("@molecule/api-auth"))
    );
    assert!(
        installed_package_write_refusal(
            &dir.join(".mol-scratch/node_modules/a/index.js")
                .to_string_lossy(),
            Some(&probe)
        )
        .await
        .is_none()
    );
    let uninstalled = installed_package_write_refusal(
        &dir.join("node_modules/not-installed/index.js")
            .to_string_lossy(),
        Some(&probe),
    )
    .await;
    assert!(uninstalled.is_none());
    let dist_note = molecule_dist_read_note(&pkg_file).unwrap();
    assert!(dist_note.contains("read_molecule_doc(\"@molecule/api-auth\")"));
    assert!(molecule_dist_read_note("/workspace/src/index.ts").is_none());

    // save_plan & load_skill
    let bad_plan = find_tool(&tools, "save_plan")
        .call(json!({ "name": "Demo", "content": "No checkboxes here." }))
        .await
        .unwrap();
    assert!(
        bad_plan["error"]
            .as_str()
            .unwrap()
            .contains("Plan rejected")
    );
    let plan1 = find_tool(&tools, "save_plan")
        .call(json!({
            "name": "Auth Feature",
            "content": "# Auth\n- [ ] Add handler\n- [ ] Add test\n",
            "packages": ["@molecule/api-auth"]
        }))
        .await
        .unwrap();
    assert_eq!(plan1["ok"], true);
    assert!(plan1["path"].as_str().unwrap().contains("01-auth-feature-"));
    let plan2 = find_tool(&tools, "save_plan")
        .call(json!({
            "name": "Second Plan",
            "content": "- [ ] Ship it\n"
        }))
        .await
        .unwrap();
    assert!(plan2["path"].as_str().unwrap().contains("02-second-plan-"));

    fs::create_dir_all(dir.join(".agents/skills/demo-skill")).unwrap();
    fs::write(
        dir.join(".agents/skills/demo-skill/SKILL.md"),
        "---\nname: demo-skill\ndescription: Demo guide\n---\n# Body\n",
    )
    .unwrap();
    let loaded_skill = find_tool(&tools, "load_skill")
        .call(json!({ "name": "demo-skill" }))
        .await
        .unwrap();
    assert_eq!(loaded_skill["path"], ".agents/skills/demo-skill/SKILL.md");
    assert!(loaded_skill["content"].as_str().unwrap().contains("# Body"));
    let missing_skill = find_tool(&tools, "load_skill")
        .call(json!({ "name": "no-such-skill" }))
        .await
        .unwrap();
    assert!(
        missing_skill["error"]
            .as_str()
            .unwrap()
            .contains("not found")
    );
}

#[tokio::test]
async fn build_tools_exec_and_background_tasks_contract() {
    let dir = TempDirGuard::new("mol-exec");
    let backend = create_local_backend(dir.path_str());
    let prepared_count = Arc::new(AtomicUsize::new(0));
    let prepared_c = Arc::clone(&prepared_count);

    let tools = build_tools(
        backend.clone(),
        Some(ToolBuildConfig {
            block_dangerous_commands: true,
            block_command: Some(Arc::new(|cmd, _cwd| {
                cmd.contains("FORBIDDEN_OP")
                    .then(|| "Blocked by custom policy".to_string())
            })),
            prepare_background_script: Some(Arc::new(move |_path, _body| {
                prepared_c.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(()) })
            })),
            ..ToolBuildConfig::default()
        }),
    );

    let exec_tool = find_tool(&tools, "exec_command");
    let wait_tool = find_tool(&tools, "wait_for_task");

    // Foreground command
    let fg = exec_tool
        .call(json!({ "command": "echo hello-rust-tools" }))
        .await
        .unwrap();
    assert_eq!(fg["exitCode"], 0);
    assert_eq!(fg["stdout"].as_str().unwrap().trim(), "hello-rust-tools");

    // Dangerous command block & custom block
    let blocked_env = exec_tool
        .call(json!({ "command": "printenv" }))
        .await
        .unwrap();
    assert!(
        blocked_env["error"]
            .as_str()
            .unwrap()
            .contains("Command blocked")
    );
    let blocked_custom = exec_tool
        .call(json!({ "command": "echo FORBIDDEN_OP" }))
        .await
        .unwrap();
    assert_eq!(blocked_custom["error"], "Blocked by custom policy");

    // Foreground server refusal
    let srv_ref = exec_tool
        .call(json!({ "command": "npm run dev" }))
        .await
        .unwrap();
    assert!(
        srv_ref["error"]
            .as_str()
            .unwrap()
            .contains("starts a server")
    );

    // Foreground leaking browser probe refusal
    fs::write(
        dir.join("leak-probe.mjs"),
        "import { chromium } from 'playwright';\nconst browser = await chromium.launch();\nconst page = await browser.newPage();\nconsole.log(await page.title());\n",
    )
    .unwrap();
    let probe_ref = exec_tool
        .call(json!({ "command": "node leak-probe.mjs" }))
        .await
        .unwrap();
    assert!(
        probe_ref["error"]
            .as_str()
            .unwrap()
            .contains("never closes it")
    );

    // Background execution + wait_for_task completion + stop helpers
    let bg = exec_tool
        .call(json!({
            "command": "echo bg-line-one && echo bg-line-two",
            "run_in_background": true
        }))
        .await
        .unwrap();
    let task_id = bg["taskId"].as_str().expect("taskId").to_string();
    assert!(task_id.starts_with("mol-bg-"));
    assert_eq!(prepared_count.load(Ordering::SeqCst), 1);
    assert_eq!(task_stop_file(&task_id), format!("/tmp/{task_id}.stop"));
    assert!(task_stop_script(&task_id).contains(&format!("/tmp/{task_id}.pid")));
    let stop_cmd = task_stop_command(backend.as_ref(), &task_id).await;
    assert_eq!(stop_cmd, format!("sh /tmp/{task_id}.stop"));
    assert!(registered_task_log_command(&task_id).is_some());
    assert!(registered_task_log_command("not-a-task-id").is_none());

    let done = wait_tool
        .call(json!({ "taskId": task_id, "timeout": 10000 }))
        .await
        .unwrap();
    assert_eq!(done["status"], "completed");
    assert_eq!(done["exitCode"], 0);
    assert!(done["stdout"].as_str().unwrap().contains("bg-line-two"));

    // Invalid & unknown taskId handling
    let invalid = wait_tool.call(json!({ "taskId": "bad-id" })).await.unwrap();
    assert!(invalid["error"].as_str().unwrap().contains("mol-bg-"));
    let unknown = wait_tool
        .call(json!({ "taskId": "mol-bg-zzzzzz-000000" }))
        .await
        .unwrap();
    assert_eq!(unknown["status"], "unknown");
    assert!(unknown["note"].as_str().unwrap().contains(&task_id));

    // Clean up our /tmp task scratch files
    for ext in ["sh", "log", "exit", "pid", "stop"] {
        let _ = fs::remove_file(format!("/tmp/{task_id}.{ext}"));
    }
    assert_eq!(BACKGROUND_SCRIPT_SHELL, "bash");
}

#[tokio::test]
async fn shell_and_runtime_analyzers_contract() {
    // command_position
    assert_eq!(duration_seconds("30"), Some(30.0));
    assert_eq!(duration_seconds("2m"), Some(120.0));
    assert_eq!(duration_seconds("1.5h"), Some(5400.0));
    assert!(ends_in_background("node server.js &"));
    assert!(!ends_in_background("echo a && echo b"));
    let segs = command_segments("NODE_ENV=test npx playwright test tests/a.spec.ts | tail -20");
    assert_eq!(segs.len(), 2);
    assert_eq!(segs[0].program, "playwright");
    assert_eq!(segs[1].program, "tail");
    let located = located_command_segments("echo a && echo b");
    assert_eq!(located.len(), 2);
    assert_eq!(
        command_substitutions("echo $(cat foo) `id`"),
        vec!["cat foo".to_string(), "id".to_string()]
    );
    assert!(!executed_commands("npx vitest run").is_empty());
    let (s0, e0) = (located[0].start.unwrap(), located[0].end.unwrap());
    assert!(statement_argument_end("echo a && echo b", s0, e0).is_some());
    assert!(statement_boundary("echo a && echo b", s0, e0).is_some());
    assert_eq!(
        command_timeout_seconds("timeout 90 npx playwright test"),
        Some(90.0)
    );
    let (stripped_to, stripped_secs) =
        without_timeout_wrapper("timeout 90 npx playwright test", |seg| {
            seg.program == "playwright"
        });
    assert_eq!(stripped_to, "npx playwright test");
    assert_eq!(stripped_secs, Some(90.0));
    let printenv_re = Regex::new(r"^printenv\b").unwrap();
    assert!(runs_in_command_position(
        "echo hi && printenv",
        &printenv_re
    ));
    assert!(!runs_in_command_position("echo printenv", &printenv_re));

    // output_filter
    let tail_seg = &command_segments("tail -n 40")[0];
    let tee_seg = &command_segments("tee /tmp/out.log")[0];
    assert!(is_output_only_filter(tail_seg));
    assert!(!is_output_only_filter(tee_seg));
    let of = output_filter_after_runner(
        "npx playwright test | tail -n 50",
        |seg| seg.program == "playwright",
        1,
    )
    .expect("output filter detected");
    assert_eq!(of.stage, "tail -n 50");
    assert_eq!(of.pipe, "| tail -n 50");
    assert_eq!(of.command, "npx playwright test");

    // server_command & browser_probe
    assert!(starts_server_program("npm run dev"));
    assert!(!starts_server_program("npm run dev &"));
    assert!(!starts_server_program("npm run build"));
    let srv = foreground_server_command("node api/serve.js", |_p| async {
        Ok::<_, String>("app.listen(4000)".to_string())
    })
    .await
    .expect("detects listen()");
    assert!(server_command_refusal(&srv, 290).contains("starts a server"));
    assert!(
        server_command_refusal(
            &ForegroundServer {
                program: "vite".to_string()
            },
            120
        )
        .contains("120 s")
    );

    let leak_code = "import { chromium } from 'playwright';\nconst browser = await chromium.launch();\nawait browser.newPage();\n";
    let closed_code = "import { chromium } from 'playwright';\nconst browser = await chromium.launch();\ntry { await browser.newPage(); } finally { await browser.close(); }\n";
    assert_eq!(
        standalone_browser_leak(leak_code).unwrap().variable,
        "browser"
    );
    assert!(standalone_browser_leak(closed_code).is_none());
    let probe = foreground_browser_probe("node check.mjs", |_p| async {
        Ok::<_, String>(leak_code.to_string())
    })
    .await
    .expect("detects leaking browser probe");
    assert!(browser_probe_refusal(&probe, 290, true).contains("tail"));
    assert!(
        browser_probe_over_budget_advice(&ForegroundBrowserProbe {
            variable: "browser".to_string(),
            script: "check.mjs".to_string(),
        })
        .contains("finally")
    );

    // inline_script
    assert_eq!(INLINE_SCRIPT_BUDGET_MS, 20_000);
    assert_eq!(
        inline_local_script_command("python3 -c \"print('ok')\""),
        Some("python3".to_string())
    );
    assert_eq!(
        inline_local_script_command("python3 -c \"import urllib.request\""),
        None
    );
    assert!(inline_script_runaway_sentence("python3", 20).contains("runaway"));

    // source_code, no_test_run, sleep_peek
    let stripped = code_with_module_specifiers(
        "import x from 'playwright'; // comment with browser.close()\nconst s = 'browser.close()';\n",
    );
    assert!(stripped.contains("'playwright'"));
    assert!(!stripped.contains("browser.close()"));

    assert!(command_runs_no_tests("npx playwright test --list"));
    assert!(!command_runs_no_tests(
        "npx playwright test tests/a.spec.ts"
    ));

    let sp = leading_sleep_peek("sleep 3 4 && tail /tmp/mol-bg-1-abc.log").unwrap();
    assert_eq!(sp.seconds, 7.0);
    assert_eq!(sp.rest, "tail /tmp/mol-bg-1-abc.log");
    assert!(leading_sleep_peek("sleep 2 && echo hi").is_none());

    // command_plan
    let plan = create_command_plan(&[
        CommandPlanStepInput {
            id: "build".to_string(),
            command: "npm run build".to_string(),
        },
        CommandPlanStepInput {
            id: "test".to_string(),
            command: "npx playwright test".to_string(),
        },
    ]);
    let wrapped_cmd = command_with_plan("npm run build && npx playwright test", &plan);
    assert!(command_plan(&wrapped_cmd).is_some());
    assert_eq!(
        logical_command_text(&wrapped_cmd),
        "npm run build;\nnpx playwright test"
    );
    let step_view = command_step_view(
        &wrapped_cmd,
        &format!("{}\nhello", plan.steps[0].start_marker),
    );
    assert!(step_view.output.contains("hello"));
    let awk_prog = command_plan_log_read(&plan, 1000);
    assert!(awk_prog.contains("BEGIN {"));
    assert!(awk_prog.contains(&plan.steps[0].start_marker));

    // suite_overlap
    assert!(!without_heredocs("cat <<EOF\nhello\nEOF\necho ok").contains("hello"));
    assert_eq!(
        suite_command_target("BASE_URL=https://app.example.com npx playwright test"),
        "app.example.com"
    );
    assert_eq!(
        playwright_command_target("npx playwright test", false),
        "local"
    );
    assert!(names_suite_config(
        "npx playwright test --config=pw.config.ts"
    ));
    assert!(
        with_suite_config("npx playwright test", Some("pw.config.ts")).contains("pw.config.ts")
    );
    assert_eq!(
        suite_run_directory("cd e2e && npx playwright test", Some("/workspace")),
        Some("/workspace/e2e".to_string())
    );
    assert!(
        resolve_playwright_selection_paths("npx playwright test ./a.spec.ts", Some("/workspace"))
            .contains(r"'/workspace/a\.spec\.ts'")
    );
    let with_env = with_run_env(
        "npx playwright test",
        &[RunEnvSetting {
            name: "BASE_URL".to_string(),
            value: "http://127.0.0.1:3000".to_string(),
        }],
    );
    assert!(with_env.contains("BASE_URL="));
    let rerun = scoped_rerun_command(
        "npx playwright test",
        &["e2e/auth.spec.ts".to_string()],
        &[],
        None,
        Some("/workspace"),
        &[],
        ScopedRerunOptions::default(),
    );
    assert!(rerun.contains("auth.spec.ts"));
    let in_flight = vec![SuiteRunInFlight {
        runs_suite: true,
        target: "local".to_string(),
        stopped_by_command: false,
    }];
    assert!(suite_run_in_the_way("local", &in_flight).is_some());
    assert!(is_platform_proof_launch(
        &json!({ PLATFORM_PROOF_KEY: true })
    ));
    assert!(!is_platform_proof_launch(&json!({})));
    assert!(is_diagnosis_run(
        "npx playwright test tests/a.spec.ts",
        Some(&DiagnosisRunContext {
            approved_exclusions: Vec::new(),
            platform_proof: false,
        })
    ));

    // line_diff, edit_excerpt, failure_kind
    let ld = diff_line_count(&["a", "b", "c"], &["a", "x", "c", "d"]);
    assert_eq!(ld.added, 2);
    assert_eq!(ld.removed, 1);
    let span = changed_span("hello world", "hello rust").unwrap();
    let spans = add_change_span(&[], "hello world", "hello rust");
    assert_eq!(spans, vec![span]);
    assert!(render_edit_excerpt("hello rust\nline 2", &spans).contains("1: hello rust"));
    assert!(render_small_file("a\nb").unwrap().contains("2: b"));
    let fk = classify_run_failure("Error: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:4000")
        .expect("classified");
    assert_eq!(fk.kind, RunFailureKind::Connection);
    assert!(all_connection_failures(&[Some(fk)]));
    assert!(!bounded_failure_text("line1\nline2", 100).is_empty());

    // cut_run
    let pw_sum = suite_summary("Running 4 tests using 2 workers\n  3 passed (2.1s)\n  1 failed\n")
        .expect("pw summary");
    assert!(pw_sum.finished);
    assert_eq!(pw_sum.announced, Some(4));
    assert!(suite_tally("Tests  3 passed (3)\n"));
    assert_eq!(suite_run_exit_code(Some(0), "1 failed", false), None);
    assert_eq!(suite_run_exit_code(Some(0), "3 passed", true), None);
    let cut = command_cut_run(
        "npx playwright test",
        &json!({ "stdout": "Running 10 tests using 1 worker\n[2/10] a.spec.ts", "stderr": "", "exitCode": 124 }),
        65_000.0,
        60.0,
        None,
    )
    .expect("cut run");
    assert_eq!(cut.stopped_by, CutBy::ToolBudget);
    assert_eq!(cut.ran, Some(2));
    assert_eq!(cut.total, Some(10));
    let cut_json = json!({ "status": CUT_AT_BUDGET, "cutRun": cut });
    assert_eq!(
        command_run_state(&cut_json),
        molecule_api::ai_tools::CommandRunState::CutAtBudget
    );
    assert_eq!(cut_run_facts(&cut_json).unwrap().ran, Some(2));
    assert!(cut_run_sentence(&cut).contains("Ran 2 of 10 tests"));

    // utilities & utilities_failures
    assert!(prints_only_source("cat src/index.ts"));
    assert!(is_read_only_inspection("head -n 20 src/index.ts"));
    assert!(is_env_file_path(".env.local"));
    assert!(!is_env_file_path("src/env.ts"));
    assert_eq!(declared_budget_seconds("timeout 90 echo hi", None), 90);
    assert!(output_is_withheld_until_exit(
        "npx playwright test | tail -20"
    ));
    assert_eq!(
        output_redirect_target("npx playwright test > /tmp/out.log 2>&1"),
        Some("/tmp/out.log".to_string())
    );
    let stream_bg = streaming_background_command(
        "npx playwright test | tail -20",
        None,
        Some("/tmp/mol-bg-1-abc.playwright-report.json"),
    );
    assert!(!stream_bg.command.contains("tail -20"));
    assert!(stream_bg.report_path.is_some());
    let (_, bare_rep) = with_playwright_run_report("npx playwright test", "/tmp/rep.json");
    assert_eq!(bare_rep, None);
    let (with_rep, rep_path) =
        with_playwright_run_report("npx playwright test --reporter=list", "/tmp/rep.json");
    assert_eq!(rep_path.as_deref(), Some("/tmp/rep.json"));
    assert!(with_rep.contains("PLAYWRIGHT_JSON_OUTPUT_FILE"));
    assert!(with_rep.contains("--reporter=list,json"));
    assert!(is_suite_run_command("npx vitest run"));
    assert!(is_playwright_run_command("npx playwright test"));
    assert!(repeated_suite_run_error("npx playwright test && npx playwright test").is_some());
    let (budget_cmd, placed, _) =
        suite_run_budget_command("npx playwright test", &["--retries=1".to_string()]);
    assert_eq!(placed, vec!["--retries=1".to_string()]);
    assert!(budget_cmd.contains("--retries=1"));
    let (cfg_cmd, cfg_placed) =
        suite_run_config_command("npx playwright test", "playwright.config.ts");
    assert!(cfg_placed);
    assert!(cfg_cmd.contains("--config=playwright.config.ts"));
    let (no_to, secs) = without_suite_timeout("timeout 120 npx playwright test");
    assert_eq!(secs, Some(120.0));
    assert_eq!(no_to, "npx playwright test");
    let placement = suite_run_pipeline_placement_of("npx playwright test | grep -E fail");
    assert!(placement.piped);
    assert!(suite_run_piped_after_runner(
        "npx playwright test | grep -E fail"
    ));
    let (prio_cmd, prio_note) = suite_run_priority_launch("npx playwright test", "bash /tmp/a.sh");
    assert!(prio_cmd.contains("nice") || prio_note.is_some());
    assert!(check_blocked_command("printenv").is_some());
    assert_eq!(
        resolve_path("src/a.ts", "/workspace"),
        "/workspace/src/a.ts"
    );
    assert!(is_outside_root("../etc/passwd", "/workspace"));
    assert!(is_valid_glob("*.tsx"));
    assert_eq!(
        expand_brace_glob("*.{ts,tsx}"),
        Some(vec!["*.ts".to_string(), "*.tsx".to_string()])
    );
    assert!(find_path_args("src/*.ts").contains("-path"));
    assert!(find_pattern_args("*.ts").contains("-name"));
    assert_eq!(
        literal_dir_prefix("api/src/*.ts", Some("/workspace")),
        Some("api/src".to_string())
    );
    let sliced = slice_lines("a\nb\nc\nd", Some(2.0), Some(2.0)).unwrap();
    assert_eq!(sliced.text, "b\nc");
    assert!(
        html_outline(
            "<html><body><h1>Title</h1><p>hi</p></body></html>",
            Some("a.html")
        )
        .is_some()
    );
    assert!(truncate("abcdefghij", 5).contains("truncated"));
    assert!(truncate_middle(&"a".repeat(400), 100).len() < 400);
    assert!(
        whitespace_tolerant_replace("  const  a = 1;\n", "const a = 1;", "const a = 2;").is_some()
    );
    assert!(parse_checkable("src/app.tsx"));
    assert!(parse_check_command("src/app.ts").is_some());
    assert!(
        parse_check_problem(&ExecResult {
            stdout: String::new(),
            stderr: "SyntaxError: Unexpected token".to_string(),
            exit_code: 1,
        })
        .is_some()
    );
    assert!(same_module_note("src/a.ts", r#"MOL_SAME_MODULE ["a.js"]"#).is_some());
    let fl = fused_line("line1\nconst x = 1;const y = 2;\nline3", "const x = 1;").unwrap();
    assert_eq!(fl.line, 2);

    // utilities_failures
    assert!(running_output_slice_command("/tmp/a.log", None).contains("/tmp/a.log"));
    assert!(running_cause_command("/tmp/a.log", None, None).contains("/tmp/a.log"));
    assert!(running_log_read_command("/tmp/a.log", None).contains("wc -c"));
    let parsed_read = parse_running_log_read("12\nhello world\n").unwrap();
    assert_eq!(parsed_read.bytes, Some(12));
    assert!(parsed_read.text.contains("hello world"));
    let rep_log = "\
  ✘  1 [chromium] › e2e/a.spec.ts:10:5 › test one (1.1s)\n\
  ✘  2 [chromium] › e2e/b.spec.ts:12:5 › test two (1.2s)\n\
  ✘  3 [chromium] › e2e/c.spec.ts:14:5 › test three (1.3s)\n\
  1) [chromium] › e2e/a.spec.ts:10:5 › test one\n    Error: page.goto: net::ERR_CONNECTION_REFUSED\n\
  2) [chromium] › e2e/b.spec.ts:12:5 › test two\n    Error: page.goto: net::ERR_CONNECTION_REFUSED\n\
  3) [chromium] › e2e/c.spec.ts:14:5 › test three\n    Error: page.goto: net::ERR_CONNECTION_REFUSED\n";
    assert_eq!(failure_blocks(rep_log).len(), 3);
    let rep = find_repeating_failure(rep_log).expect("repeating failure");
    assert_eq!(rep.count, 3);
    let _ = log_shows_inline_failure_bodies(rep_log, &[], None);
    assert_eq!(
        spec_files_selected("npx playwright test a.spec.ts b.spec.ts"),
        Some(2)
    );
    let univ = detect_universal_cause(rep_log, Some(&rep), Some("npx playwright test"));
    assert!(early_return_cause(Some(&rep), univ.as_ref()).is_some());
    assert_eq!(
        matching_excluded_titles("e2e/a.spec.ts › Skip Me", &["Skip Me".to_string()]),
        vec!["Skip Me".to_string()]
    );
    let grouped = failures_by_cause(rep_log, &[]);
    assert_eq!(grouped.len(), 1);
    assert_eq!(
        detect_required_landmark("header a[href='/login']"),
        Some(RequiredLandmark::Banner)
    );
    let _ = missing_header_note(
        rep_log,
        &[CausePageErrors {
            where_: "e2e/a.spec.ts:10".to_string(),
            items: vec!["500".to_string()],
            landmarks: Some(vec![]),
            populated: Some(false),
        }],
    );
    let run_ctx = FailureRunContext {
        command: "npx playwright test".to_string(),
        cwd: Some("/workspace".to_string()),
        log: Some("/tmp/a.log".to_string()),
        config: None,
        env: Vec::new(),
    };
    let fcn = failure_causes_note(rep_log, &[], Some(&run_ctx), &[], &[], None).unwrap();
    assert!(fcn.contains("CONNECTION error"));
    assert!(rerun_of_running_suite(&run_ctx, &["e2e/a.spec.ts:10".to_string()], &[]).is_some());
    let rfn = repeating_failure_note(
        &rep,
        &RepeatingFailureNoteOptions {
            task_id: "mol-bg-1-abc".to_string(),
            log: "/tmp/a.log".to_string(),
            stop: "sh /tmp/mol-bg-1-abc.stop".to_string(),
            universal: univ,
            run: Some(run_ctx),
            edits_invalidate_run: true,
        },
    );
    assert!(rfn.contains("mol-bg-1-abc"));

    let _drift = SuiteBudgetDrift {
        used: "1".to_string(),
        suite: "2".to_string(),
    };
}

#[tokio::test]
async fn diagnostics_prompt_and_feedback_contract() {
    let dir = TempDirGuard::new("mol-diag");
    let backend = create_local_backend(dir.path_str());

    // playwright_report
    let secret = synthetic_secret();
    let report_json = json!({
        "stats": {
            "expected": 2,
            "unexpected": 1,
            "flaky": 0,
            "skipped": 0,
            "duration": 1500
        },
        "suites": [{
            "title": "e2e/login.spec.ts",
            "file": "e2e/login.spec.ts",
            "specs": [{
                "title": "logs in",
                "file": "e2e/login.spec.ts",
                "line": 14,
                "tests": [{
                    "projectName": "chromium",
                    "status": "unexpected",
                    "results": [{
                        "status": "failed",
                        "retry": 0,
                        "duration": 900,
                        "error": { "message": format!("API_KEY={secret}\nExpected visible") },
                        "attachments": [{
                            "name": "trace",
                            "contentType": "application/zip",
                            "path": "/workspace/test-results/login/trace.zip"
                        }]
                    }]
                }]
            }]
        }]
    })
    .to_string();

    let summary = summarize_playwright_report(&report_json, "/tmp/r.json", Some(&redact_secrets));
    assert_eq!(summary.status, PlaywrightReportStatus::Complete);
    assert!(report_carries_identities(summary.status));
    assert_eq!(summary.failures.len(), 1);
    let err_msg = summary.failures[0].error.as_deref().unwrap();
    assert!(!err_msg.contains(&secret));
    assert!(err_msg.contains("[REDACTED]"));
    assert_eq!(
        report_test_attachment_paths(&summary.failures[0]),
        vec!["/workspace/test-results/login/trace.zip".to_string()]
    );
    assert_eq!(
        report_test_artifact_dir(&summary.failures[0]).as_deref(),
        Some("/workspace/test-results/login")
    );
    let rp = playwright_report_path_for("mol-bg-1-abc");
    assert!(command_writes_report_to(
        &format!("PLAYWRIGHT_JSON_OUTPUT_FILE={rp} npx playwright test"),
        &rp
    ));
    let missing_rep = read_playwright_run_report(
        backend.as_ref(),
        "/tmp/definitely-missing-pw-rep.json",
        None,
    )
    .await;
    assert_eq!(missing_rep.status, PlaywrightReportStatus::Missing);
    assert!(
        missing_rep
            .reason
            .unwrap()
            .contains("no report at this path")
    );
    let timings = playwright_attempt_timings(
        1_700_000_000_000.0,
        900.0,
        &[PlaywrightTimingStep {
            category: "pw:api".to_string(),
            title: Some("page.goto('/login')".to_string()),
            start_time_ms: 1_700_000_000_050.0,
            duration: 420.0,
            location: None,
            has_error: false,
            steps: Vec::new(),
        }],
    );
    assert_eq!(timings.version, 1);
    assert_eq!(timings.steps.len(), 1);

    // playwright_feedback pure helpers + engine lifecycle
    let project = FeedbackProject {
        root: Some(dir.path_str()),
        sources: vec![FeedbackSource {
            path: "app/src/Login.tsx".to_string(),
            content: "<button data-testid=\"login-btn\">Sign in</button>".to_string(),
        }],
        specs: vec![FeedbackSpec {
            path: "e2e/auth.spec.ts".to_string(),
            content: "test('login', () => { page.getByTestId('login-btn'); })".to_string(),
            command: "npx playwright test e2e/auth.spec.ts".to_string(),
            cwd: dir.path_str(),
        }],
        test_roots: vec!["e2e".to_string()],
    };
    let selected = select_feedback_specs(&project, &["app/src/Login.tsx".to_string()]);
    assert_eq!(selected.len(), 1);
    let groups = vec![vec!["t1".to_string(), "t2".to_string()]];
    assert_eq!(
        with_serial_groups(&["t2".to_string()], &groups),
        vec!["t1".to_string(), "t2".to_string()]
    );
    assert_eq!(join_serial_groups(&groups, &groups).len(), 1);
    assert!(feedback_reporter_source().contains("FeedbackReporter"));
    let ev_jsonl = "{\"type\":\"selected\",\"ids\":[\"t1\"],\"serial\":[]}\n{\"type\":\"end\",\"id\":\"t1\",\"status\":\"failed\",\"startedAfterMs\":5}\n{\"spec\":\"e2e/auth.spec.ts\",\"line\":10,\"id\":\"t1\",\"error\":\"TimeoutError: locator.click: Timeout 5000ms exceeded.\"}\n";
    let outcomes = native_test_outcomes(ev_jsonl);
    assert_eq!(outcomes.failed, vec!["t1".to_string()]);
    let fb_fails = native_feedback_failures(ev_jsonl, &["app/src/Login.tsx".to_string()]);
    assert_eq!(fb_fails.len(), 1);
    assert_eq!(fb_fails[0].locator, "locator.click");
    let proc_src = feedback_process_source(&FeedbackProcessOptions {
        command: "npx playwright test".to_string(),
        cwd: dir.path_str(),
        root: dir.path_str(),
        directory: "/tmp/fb".to_string(),
        foreground: false,
    });
    assert!(proc_src.contains("feedbackProcess"));
    assert!(is_playwright_feedback_source("app/src/App.tsx"));
    assert!(is_playwright_feedback_source("README.md"));
    assert!(!is_playwright_feedback_source("assets/logo.png"));

    let project_c = project.clone();
    let feedback = create_playwright_feedback(PlaywrightFeedbackOptions {
        load: Arc::new(move |_cancel| {
            let p = project_c.clone();
            Box::pin(async move { Ok(p) })
        }),
        run: Arc::new(|_cancel, spec, _sources, revision, _emit, _known| {
            Box::pin(async move {
                Ok(PlaywrightFeedbackResult {
                    spec: spec.path,
                    revision,
                    duration_ms: 15,
                    status: "passed".to_string(),
                    failures: Vec::new(),
                    native_stats: None,
                    reason: None,
                    tests: Vec::new(),
                    selected_tests: None,
                    last_run: None,
                    passed_tests: Vec::new(),
                    serial_groups: Vec::new(),
                    selection: None,
                })
            })
        }),
        on_result: None,
    });
    feedback.changed(&["app/src/Login.tsx".to_string()]);
    assert_eq!(feedback.revision(), 1);
    let fb_results = feedback
        .check(
            CancellationToken::new(),
            PlaywrightFeedbackCheckOptions::default(),
        )
        .await
        .expect("check succeeds");
    assert_eq!(fb_results.len(), 1);
    assert_eq!(fb_results[0].status, "passed");
    assert!(feedback.failing_specs().is_empty());
    feedback.close().await;

    // trace_artifacts
    assert!(trace_artifacts_script().contains("trace.zip"));
    let trace_line = format!(
        "TRACE {}",
        json!({
            "spec": "e2e/auth.spec.ts",
            "line": 22,
            "requests": [{
                "method": "POST",
                "path": "/api/users/login",
                "status": 500,
                "got": "Internal Server Error"
            }]
        })
    );
    let parsed_traces = parse_trace_artifacts(&trace_line);
    assert_eq!(parsed_traces.len(), 1);
    let asset_req = TraceRequest {
        method: "GET".to_string(),
        path: "/assets/app.js".to_string(),
        status: 200,
        resource_type: Some("script".to_string()),
        ..TraceRequest::default()
    };
    let api_req = TraceRequest {
        method: "GET".to_string(),
        path: "/api/users".to_string(),
        status: 500,
        ..TraceRequest::default()
    };
    assert!(is_static_asset_request(&asset_req));
    assert!(!is_static_asset_request(&api_req));
    assert!(is_credential_exchange_path("/api/users/login", &[]));
    assert!(failed_request(&parsed_traces[0].requests[0]));
    assert!(unanswered_request(&TraceRequest {
        method: "GET".to_string(),
        path: "/api/items".to_string(),
        status: 0,
        ..TraceRequest::default()
    }));
    assert!(stalled_document_subresource(&TraceRequest {
        method: "GET".to_string(),
        path: "/app.js".to_string(),
        status: 0,
        resource_type: Some("script".to_string()),
        ..TraceRequest::default()
    }));

    let hidden_artifact = TraceArtifact {
        spec: "e2e/modal.spec.ts".to_string(),
        line: 10,
        hidden_box: Some(TraceHiddenBox {
            locator: "div.modal".to_string(),
            tag: "div".to_string(),
            style: Some("display: none".to_string()),
            image: Some(TraceHiddenBoxImage {
                src: Some("/logo.png".to_string()),
                ..TraceHiddenBoxImage::default()
            }),
            empty: false,
        }),
        ..TraceArtifact::default()
    };
    assert!(
        hidden_box_note(&[hidden_artifact])
            .unwrap()
            .contains("div.modal")
    );

    let cm = TraceCountMismatch {
        locator: ".card".to_string(),
        selector: Some(".card".to_string()),
        expected: 3,
        received: 1,
        source: "assertion".to_string(),
        matched: vec![TraceCountMatch {
            tag: "div".to_string(),
            classes: Some("card".to_string()),
            text: Some("Card 1".to_string()),
            path: Some("main".to_string()),
            in_form: false,
        }],
        matched_total: Some(1),
        matched_from: Some("snapshot-targets".to_string()),
        unreadable: None,
    };
    assert!(count_mismatch_sentence(&cm).contains("expected"));
    let count_artifact = TraceArtifact {
        spec: "e2e/cards.spec.ts".to_string(),
        line: 5,
        count_mismatch: Some(cm),
        ..TraceArtifact::default()
    };
    assert!(
        count_mismatch_note(&[count_artifact])
            .unwrap()
            .contains("COUNT")
    );

    let trace_note = failure_trace_note(&parsed_traces, "local", &[], &[], None).unwrap();
    assert!(trace_note.contains("POST /api/users/login"));
    assert!(suite_records_traces(
        "export default { use: { trace: 'retain-on-failure' } }"
    ));
    assert!(!suite_records_traces(
        "export default { use: { trace: 'off' } }"
    ));
    assert!(names_no_retries("npx playwright test --retries=0"));

    fs::write(
        dir.join("playwright.config.ts"),
        "export default { use: { trace: 'off' } };\n",
    )
    .unwrap();
    let diag_trace = diagnosis_trace_command(DiagnosisTraceArgs::from_backend(
        "npx playwright test e2e/auth.spec.ts",
        Some(dir.path_str()),
        backend.as_ref(),
        Vec::new(),
    ))
    .await;
    assert!(diag_trace.command.contains("--trace=retain-on-failure"));
    assert!(diag_trace.change.is_some());

    // system_prompt
    fs::create_dir_all(dir.join(".agents/skills/api-guide")).unwrap();
    fs::write(
        dir.join(".agents/skills/api-guide/SKILL.md"),
        "---\nname: api-guide\ndescription: API patterns\n---\nContent\n",
    )
    .unwrap();
    let discovered = discover_skills(backend.as_ref()).await;
    assert_eq!(discovered.len(), 1);
    assert_eq!(discovered[0].name, "api-guide");
    let prompt = build_agent_prompt(&PromptContext {
        agent_name: "Synthase".to_string(),
        project_root: dir.path_str(),
        tools: vec!["read_file".to_string(), "exec_command".to_string()],
        project_docs: Some("Follow strict ESM.".to_string()),
        skills: Some(vec!["Inline tip".to_string()]),
        discovered_skills: Some(discovered),
        custom_sections: Some(vec!["## Extra\nKeep it clean.".to_string()]),
    });
    assert!(prompt.contains("Synthase"));
    assert!(prompt.contains("api-guide"));
    assert!(prompt.contains("Follow strict ESM."));
    assert!(prompt.contains("## Extra"));

    // pipeline_exit_note
    let tsc_note = pipeline_exit_code_note(
        "npx tsc --noEmit | tail -20",
        0,
        "src/a.ts:1:1 error TS2322",
    )
    .unwrap();
    assert!(tsc_note.contains("exit code 0"));
    assert!(
        pipeline_exit_code_note(
            "set -o pipefail; npx tsc --noEmit | tail -20",
            0,
            "src/a.ts:1:1 error TS2322"
        )
        .is_none()
    );

    // request_test_exclusions
    let pat =
        request_exclusion_pattern(&["test".to_string()], &["flaky test".to_string()]).unwrap();
    assert!(pat.contains("flaky test"));
    let scoped = request_scoped_command(
        "npx playwright test",
        &["flaky test".to_string()],
        shell_quote,
    );
    assert!(scoped.command.contains("--grep-invert"));
    assert!(scoped.note.is_some());
}
