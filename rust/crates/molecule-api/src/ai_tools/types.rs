//! Core types for the shared AI agent tool system.

use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::{ai::Tool, ai_agents::AgentTool};

/// Boxed `Send` future used for async callbacks and tool handlers.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The shell that executes background task scripts.
pub const BACKGROUND_SCRIPT_SHELL: &str = "bash";

/// Advertises that `exec_command` honors [`ToolBuildConfig::prepare_background_script`].
pub const SUPPORTS_BACKGROUND_SCRIPT_PREPARATION: bool = true;

/// Directory entry type returned by [`ExecutionBackend::read_dir`].
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DirEntryType {
    File,
    Directory,
}

/// One directory entry returned by [`ExecutionBackend::read_dir`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: DirEntryType,
}

impl DirEntry {
    pub fn file(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            entry_type: DirEntryType::File,
        }
    }

    pub fn directory(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            entry_type: DirEntryType::Directory,
        }
    }

    pub fn is_dir(&self) -> bool {
        self.entry_type == DirEntryType::Directory
    }
}

/// One grep match returned by `search_files`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub file: String,
    pub line: usize,
    pub content: String,
    #[serde(rename = "match", default, skip_serializing_if = "Option::is_none")]
    pub is_match: Option<bool>,
}

/// Options for one [`ExecutionBackend::run`] call.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Hard execution timeout in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout: Option<u64>,
    /// Budget in milliseconds enforced inside the backend shell (`timeout`), returning exit 124.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_ms: Option<u64>,
}

/// Stdout, stderr, and exit code returned by [`ExecutionBackend::run`].
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

/// Result of [`ExecutionBackend::read_file_for_update`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReadFileForUpdateResult {
    pub real_path: String,
    /// `None` means fall back to native `read_file`; `Some(None)` means missing file; `Some(Some(s))` is text.
    pub content: Option<Option<String>>,
}

/// Result of [`ExecutionBackend::replace_file_and_check`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReplaceFileAndCheckResult {
    pub real_path: String,
    pub refused: bool,
    pub old_content: Option<String>,
    pub check: Option<ExecResult>,
}

/// Abstraction over the execution environment (local filesystem or isolated code sandbox).
#[async_trait]
pub trait ExecutionBackend: Send + Sync {
    /// Root directory for all operations (e.g. `/workspace` or host path).
    fn project_root(&self) -> &str;

    /// True for backends operating directly on the host filesystem.
    fn host_fs(&self) -> bool {
        false
    }

    /// Read a file's content as UTF-8 text.
    async fn read_file(&self, path: &str) -> Result<String, String>;

    /// Write UTF-8 content to a file, creating parent directories as needed.
    async fn write_file(&self, path: &str, content: &str) -> Result<(), String>;

    /// Delete a file.
    async fn delete_file(&self, path: &str) -> Result<(), String>;

    /// List entries in a directory.
    async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, String>;

    /// Execute a shell command.
    async fn run(&self, command: &str, opts: Option<ExecOptions>) -> Result<ExecResult, String>;

    /// Optional single-call path resolution and bounded text read for write/edit tools.
    async fn read_file_for_update(
        &self,
        _path: &str,
        _symlink_root: Option<&str>,
    ) -> Result<Option<ReadFileForUpdateResult>, String> {
        Ok(None)
    }

    /// Optional write followed by a parse check in one transport round trip.
    async fn write_file_and_check(
        &self,
        _path: &str,
        _content: &str,
        _command: &str,
    ) -> Result<Option<ExecResult>, String> {
        Ok(None)
    }

    /// Optional whole-file replacement plus symlink check and parse check in one transport call.
    async fn replace_file_and_check(
        &self,
        _path: &str,
        _content: &str,
        _command: Option<&str>,
        _symlink_root: Option<&str>,
    ) -> Result<Option<ReplaceFileAndCheckResult>, String> {
        Ok(None)
    }
}

/// One setting where the run's config differed from the supplied suite's.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuiteBudgetDrift {
    pub used: String,
    pub suite: String,
}

/// Supplied suite settings restored onto a Playwright run command.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuiteBudgetPin {
    pub flags: Vec<String>,
    pub note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub values: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drift: Option<BTreeMap<String, SuiteBudgetDrift>>,
}

/// One `NAME=value` setting required of a suite rerun.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunEnvSetting {
    pub name: String,
    pub value: String,
}

/// Payload emitted when a tracked file changes contents.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffEvent {
    pub path: String,
    pub old_content: Option<String>,
    pub new_content: String,
}

/// Structural file change kind.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FileChangeKind {
    Created,
    Modified,
    Deleted,
}

/// Payload emitted when a file is created, modified, or deleted.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeEvent {
    #[serde(rename = "type")]
    pub event_type: FileChangeKind,
    pub path: String,
}

/// Metadata for a discovered skill (used in [`PromptContext`]).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillEntry {
    pub name: String,
    pub description: String,
    pub path: String,
}

/// Backwards-compatible alias for [`SkillEntry`].
pub type DiscoveredSkill = SkillEntry;

/// Context for building a composable system prompt.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptContext {
    pub agent_name: String,
    pub project_root: String,
    pub tools: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_docs: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discovered_skills: Option<Vec<SkillEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_sections: Option<Vec<String>>,
}

pub type BlockCommandHook = Arc<dyn Fn(&str, &str) -> Option<String> + Send + Sync>;
pub type YieldOnFirstFailureHook = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
pub type BoolHook = Arc<dyn Fn() -> bool + Send + Sync>;
pub type ExcludedTestTitlesHook = Arc<dyn Fn() -> Vec<String> + Send + Sync>;
pub type RequiredSuiteEnvHook = Arc<
    dyn Fn(String, String) -> BoxFuture<'static, Result<Option<Vec<RunEnvSetting>>, String>>
        + Send
        + Sync,
>;
pub type SuiteBudgetHook = Arc<
    dyn Fn(String, String) -> BoxFuture<'static, Result<Option<SuiteBudgetPin>, String>>
        + Send
        + Sync,
>;
pub type SuiteRunMsHook =
    Arc<dyn Fn(String, String) -> BoxFuture<'static, Result<Option<u64>, String>> + Send + Sync>;
pub type AfterWriteHook =
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;
pub type PrepareBackgroundScriptHook =
    Arc<dyn Fn(String, String) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;
pub type FileDiffHook = Arc<dyn Fn(FileDiffEvent) + Send + Sync>;
pub type FileChangeHook = Arc<dyn Fn(FileChangeEvent) + Send + Sync>;

/// Configuration for [`super::build_tools`].
#[derive(Clone)]
pub struct ToolBuildConfig {
    /// Which tools to include. `None` / empty includes all.
    pub include: Option<Vec<String>>,
    /// Which tools to exclude (applied after `include`).
    pub exclude: Option<Vec<String>>,
    /// Validate paths stay within `project_root`. Default: `true`.
    pub path_guards: bool,
    /// Validate symlinks resolve within `project_root`. Default: `false`.
    pub symlink_guards: bool,
    /// Redact secrets in file reads and command output. Default: `true`.
    pub redact_secrets: bool,
    /// Block dangerous shell commands (env dumps, `/proc` access). Default: `false`.
    pub block_dangerous_commands: bool,
    /// Consumer-specific command guard checked before execution.
    pub block_command: Option<BlockCommandHook>,
    /// Timeout (ms) for a single `exec_command` run. Default: `120_000`.
    pub exec_timeout_ms: Option<u64>,
    /// Budget (ms) enforced inside the backend shell (`timeout`).
    pub command_budget_ms: Option<u64>,
    /// Maximum wait (ms) for a single `wait_for_task` call.
    pub wait_budget_ms: Option<u64>,
    /// Opt-in hook returning deployed target URL for partial failure yields.
    pub yield_on_first_failure_for: Option<YieldOnFirstFailureHook>,
    /// Grace period (ms) for over-ceiling auto-backgrounded commands. Default: `45_000`.
    pub over_ceiling_grace_ms: Option<u64>,
    /// Directory names skipped by `search_files` and `find_files`.
    pub search_excluded_dirs: Option<Vec<String>>,
    /// Return true when large HTML reads should return an outline.
    pub outline_large_html: Option<BoolHook>,
    /// Request-excluded test titles queried per turn.
    pub excluded_test_titles: Option<ExcludedTestTitlesHook>,
    /// Required `NAME=value` settings for suite reruns.
    pub required_suite_env: Option<RequiredSuiteEnvHook>,
    /// Supplied suite budget settings to pin onto Playwright runs.
    pub suite_budget: Option<SuiteBudgetHook>,
    /// Measured whole-walk duration (ms) for lifting short user `timeout` prefixes.
    pub suite_run_ms: Option<SuiteRunMsHook>,
    /// Post-write hook (e.g. formatter) awaited before parse checks.
    pub on_after_write: Option<AfterWriteHook>,
    /// Hook run after writing a background command script and before launching it.
    pub prepare_background_script: Option<PrepareBackgroundScriptHook>,
    /// Diff tracking callback called before writes with old/new content.
    pub on_file_diff: Option<FileDiffHook>,
    /// Structural change notification callback called after writes/deletes/renames.
    pub on_file_change: Option<FileChangeHook>,
}

impl Default for ToolBuildConfig {
    fn default() -> Self {
        Self {
            include: None,
            exclude: None,
            path_guards: true,
            symlink_guards: false,
            redact_secrets: true,
            block_dangerous_commands: false,
            block_command: None,
            exec_timeout_ms: None,
            command_budget_ms: None,
            wait_budget_ms: None,
            yield_on_first_failure_for: None,
            over_ceiling_grace_ms: None,
            search_excluded_dirs: None,
            outline_large_html: None,
            excluded_test_titles: None,
            required_suite_env: None,
            suite_budget: None,
            suite_run_ms: None,
            on_after_write: None,
            prepare_background_script: None,
            on_file_diff: None,
            on_file_change: None,
        }
    }
}

/// Executable AI tool handler function.
pub type ToolExecuteFn = Arc<
    dyn Fn(Value, CancellationToken) -> BoxFuture<'static, Result<Value, String>> + Send + Sync,
>;

/// Ready-to-use executable AI tool returned by [`super::build_tools`] and [`super::create_deferred_tool_catalog`].
///
/// Implements [`AgentTool`] so tools plug directly into `molecule_api::ai_agents`.
#[derive(Clone)]
pub struct AiTool {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub execute: ToolExecuteFn,
    /// Optional dynamic description supplier (used by deferred tool catalog's `load_tools`).
    pub dynamic_description: Option<Arc<dyn Fn() -> String + Send + Sync>>,
}

impl std::fmt::Debug for AiTool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AiTool")
            .field("name", &self.name)
            .field("description", &self.current_description())
            .field("parameters", &self.parameters)
            .finish_non_exhaustive()
    }
}

impl AiTool {
    pub fn new(
        name: impl Into<String>,
        description: impl Into<String>,
        parameters: Value,
        execute: ToolExecuteFn,
    ) -> Self {
        Self {
            name: name.into(),
            description: description.into(),
            parameters,
            execute,
            dynamic_description: None,
        }
    }

    pub fn current_description(&self) -> String {
        match &self.dynamic_description {
            Some(supplier) => supplier(),
            None => self.description.clone(),
        }
    }

    pub fn to_definition(&self) -> Tool {
        Tool {
            name: self.name.clone(),
            description: self.current_description(),
            input_schema: self.parameters.clone(),
        }
    }

    pub async fn call(&self, input: Value) -> Result<Value, String> {
        (self.execute)(input, CancellationToken::new()).await
    }

    pub async fn call_with_cancel(
        &self,
        input: Value,
        cancel: CancellationToken,
    ) -> Result<Value, String> {
        (self.execute)(input, cancel).await
    }
}

#[async_trait]
impl AgentTool for AiTool {
    fn definition(&self) -> Tool {
        self.to_definition()
    }

    async fn execute(&self, input: Value, cancel: CancellationToken) -> Result<Value, String> {
        (self.execute)(input, cancel).await
    }
}
