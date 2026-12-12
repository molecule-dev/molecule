//! Ephemeral cloud sandbox runtime implementing `molecule_api::agent_run::Provider`.

use std::{
    collections::{BTreeMap, HashSet},
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use molecule_api::{
    agent_run::{Artifact, Error, ExitStatus, Options, Provider, Spec, Usage},
    ai_tools::{redact_run_output, redact_secrets, shell_quote},
    bond::Registry,
    code_sandbox::{self, ExecOptions, Sandbox, SandboxConfig, SandboxError},
};
use serde::{Deserialize, Serialize};
use tokio::task::JoinSet;

use crate::CLI_VERSION;

/// Hosts the runtime's own tooling needs, always allowed on top of the spec's.
pub const RUNTIME_ALLOWED_HOSTS: [&str; 6] = [
    "api.anthropic.com",
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "registry.npmjs.org",
];

/// Default pinned Claude Code CLI npm package spec.
pub const DEFAULT_CLI_PACKAGE: &str = "@anthropic-ai/claude-code@2.1.289";

/// Default catalog model passed when `Spec::model` is omitted.
pub const DEFAULT_MODEL: &str = "claude-sonnet-5-5";

/// Default task budget in milliseconds.
pub const DEFAULT_TIMEOUT_MS: u64 = 600_000;

/// Default extra setup slack in milliseconds beyond the task budget.
pub const DEFAULT_SETUP_SLACK_MS: u64 = 240_000;

const REPO_DIR: &str = "/workspace/repo";
const PROMPT_PATH: &str = "/workspace/prompt.md";
const EGRESS_CANARY_HOST: &str = "example.com";
const GIT_TOKEN_USERNAME: &str = "x-access-token";

/// Configuration for [`ClaudeCodeAgentRuntime`].
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeCodeRuntimeConfig {
    /// Task budget in milliseconds. Defaults to `600_000`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    /// Pinned npm package spec for the Claude Code CLI.
    /// Defaults to `@anthropic-ai/claude-code@2.1.289`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_package: Option<String>,
    /// Model id passed to the CLI when `Spec::model` is `None`.
    /// Defaults to `claude-sonnet-5-5`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    /// Extra environment setup slack in milliseconds beyond `timeout_ms`.
    /// Defaults to `240_000`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_slack_ms: Option<u64>,
}

/// Optional per-sandbox egress policy applier for sandbox providers that support
/// deny-by-default network enforcement (e.g. E2B).
pub trait NetworkPolicyApplier: Send + Sync {
    /// Apply a deny-by-default outbound allowlist to `sandbox_id`.
    fn apply_network<'a>(
        &'a self,
        sandbox_id: &'a str,
        allow_out: &'a [String],
    ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send + 'a>>;
}

/// Claude Code agent runtime backed by an ephemeral cloud sandbox bonded in `Registry`.
pub struct ClaudeCodeAgentRuntime {
    registry: Arc<Registry>,
    timeout_ms: u64,
    cli_package: String,
    default_model: String,
    setup_slack_ms: u64,
    network_policy: Option<Arc<dyn NetworkPolicyApplier>>,
}

impl ClaudeCodeAgentRuntime {
    /// Create a runtime reading the bonded `code-sandbox` provider from `registry`.
    ///
    /// Per-run egress enforcement delegates directly to
    /// [`Sandbox::apply_network`] on the created sandbox handle (or an explicit
    /// [`NetworkPolicyApplier`] attached via [`Self::with_network_policy`]).
    /// Sandboxes returning [`SandboxError::Unsupported`] are refused before any
    /// credential enters the sandbox (matching the M-3 egress enforcement contract).
    pub fn new(registry: Arc<Registry>, config: ClaudeCodeRuntimeConfig) -> Self {
        Self {
            registry,
            timeout_ms: config.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS),
            cli_package: config
                .cli_package
                .unwrap_or_else(|| format!("@anthropic-ai/claude-code@{CLI_VERSION}")),
            default_model: config
                .default_model
                .unwrap_or_else(|| DEFAULT_MODEL.to_owned()),
            setup_slack_ms: config.setup_slack_ms.unwrap_or(DEFAULT_SETUP_SLACK_MS),
            network_policy: None,
        }
    }

    /// Create a runtime with an explicit per-run egress policy applier.
    pub fn with_network_policy(
        registry: Arc<Registry>,
        config: ClaudeCodeRuntimeConfig,
        network_policy: Arc<dyn NetworkPolicyApplier>,
    ) -> Self {
        let mut runtime = Self::new(registry, config);
        runtime.network_policy = Some(network_policy);
        runtime
    }

    /// Configured CLI npm package spec.
    pub fn cli_package(&self) -> &str {
        &self.cli_package
    }

    /// Configured default model id.
    pub fn default_model(&self) -> &str {
        &self.default_model
    }

    /// Configured default task budget.
    pub fn default_timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms)
    }

    /// Configured setup slack duration.
    pub fn setup_slack(&self) -> Duration {
        Duration::from_millis(self.setup_slack_ms)
    }

    async fn run_inner(&self, spec: &Spec, options: Options) -> Result<Artifact, Error> {
        let provider = code_sandbox::require_provider(&self.registry, None)
            .map_err(|err| Error::NotConfigured(err.to_string()))?;

        let total_budget_ms = spec.timeout_ms.unwrap_or(self.timeout_ms);
        let sandbox_budget_ms = total_budget_ms.saturating_add(self.setup_slack_ms);
        let started = Instant::now();
        let mut logs: Vec<String> = Vec::new();
        let mut sandbox_id: Option<String> = None;

        let outcome = self
            .execute_phases(
                &*provider,
                spec,
                &options,
                total_budget_ms,
                sandbox_budget_ms,
                started,
                &mut logs,
                &mut sandbox_id,
            )
            .await;

        // Destroy the sandbox BEFORE returning the artifact on every exit path.
        if let Some(id) = sandbox_id.as_deref() {
            let _ = provider.destroy(id).await;
        }

        let compute_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        match outcome {
            Ok(RunOutput {
                exit_status,
                patch,
                usage,
            }) => Ok(Artifact {
                exit_status,
                patch,
                logs: redact_output(&logs.join("\n"), &options.env),
                usage,
                sandbox_id,
                compute_ms: Some(compute_ms),
            }),
            Err(PhaseError::Cancelled) => Ok(Artifact {
                exit_status: ExitStatus::Cancelled,
                patch: String::new(),
                logs: redact_output(
                    &format!(
                        "{}\n[agent-run] cancelled by caller: cancelled",
                        logs.join("\n")
                    ),
                    &options.env,
                ),
                usage: None,
                sandbox_id,
                compute_ms: Some(compute_ms),
            }),
            Err(PhaseError::Timeout(message)) => Ok(Artifact {
                exit_status: ExitStatus::Timeout,
                patch: String::new(),
                logs: redact_output(
                    &format!(
                        "{}\n[agent-run] task budget exhausted: {message}",
                        logs.join("\n")
                    ),
                    &options.env,
                ),
                usage: None,
                sandbox_id,
                compute_ms: Some(compute_ms),
            }),
            Err(PhaseError::Failed(message)) => Ok(Artifact {
                exit_status: ExitStatus::Failed,
                patch: String::new(),
                logs: redact_output(
                    &format!("{}\n[agent-run] run failed: {message}", logs.join("\n")),
                    &options.env,
                ),
                usage: None,
                sandbox_id,
                compute_ms: Some(compute_ms),
            }),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_phases(
        &self,
        provider: &dyn code_sandbox::SandboxProvider,
        spec: &Spec,
        options: &Options,
        total_budget_ms: u64,
        sandbox_budget_ms: u64,
        started: Instant,
        logs: &mut Vec<String>,
        sandbox_id: &mut Option<String>,
    ) -> Result<RunOutput, PhaseError> {
        check_cancelled(options)?;

        // Validate caller input BEFORE any sandbox or exec exists (M-1).
        if !is_valid_github_repo_url(&spec.repo_url) {
            let preview: String = spec.repo_url.chars().take(100).collect();
            return Err(PhaseError::Failed(format!(
                "repoUrl must be an https GitHub repo URL (https://github.com/owner/repo), got: {}",
                serde_json::to_string(&preview).unwrap_or_else(|_| format!("\"{preview}\""))
            )));
        }
        let github_token = options
            .env
            .get("GITHUB_TOKEN")
            .map(|secret| secret.expose())
            .unwrap_or("");
        if !github_token.is_empty() && !is_valid_github_token(github_token) {
            return Err(PhaseError::Failed(
                "GITHUB_TOKEN does not look like a GitHub token (expected ghp_/gho_/ghu_/ghs_/github_pat_ followed by at least 20 more characters) — refusing the run rather than placing a malformed credential into the sandbox.".to_owned(),
            ));
        }

        let allow_out = build_allow_out(spec.allowed_hosts.as_deref());
        validate_probe_safe_hosts(&allow_out)?;

        // Create bare ephemeral sandbox with empty env and agent-run label.
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let mut labels = BTreeMap::new();
        labels.insert("molecule.agent-run".to_owned(), "1".to_owned());
        let handle = provider
            .create(SandboxConfig {
                project_id: format!("agent-run-{}", radix36(now_ms)),
                env: Some(BTreeMap::new()),
                labels: Some(labels),
                ..SandboxConfig::default()
            })
            .await
            .map_err(phase_error_from_sandbox)?;
        *sandbox_id = Some(handle.id().to_owned());

        // Enforce per-run egress policy BEFORE any credential enters the sandbox (M-3).
        let network_result = match &self.network_policy {
            Some(policy) => policy.apply_network(handle.id(), &allow_out).await,
            None => handle.apply_network(&allow_out).await,
        };
        match network_result {
            Ok(()) => {}
            Err(SandboxError::Unsupported) => {
                return Err(PhaseError::Failed(
                    "sandbox provider cannot enforce per-run egress; refusing agent run".to_owned(),
                ));
            }
            Err(err) => return Err(phase_error_from_sandbox(err)),
        }
        assert_egress(handle.clone(), &allow_out).await?;
        check_cancelled(options)?;

        // Stage GIT_ASKPASS helper if GITHUB_TOKEN is provided, clone, optional branch checkout, then clean up.
        let askpass = if github_token.is_empty() {
            None
        } else {
            Some(build_askpass_helper(github_token))
        };
        let git_env_prefix = askpass
            .as_ref()
            .map(|helper| {
                format!(
                    "GIT_ASKPASS={} GIT_TERMINAL_PROMPT=0 ",
                    shell_quote(&helper.path)
                )
            })
            .unwrap_or_default();

        if let Some(helper) = &askpass {
            let staged = handle
                .exec(
                    &helper.stage_command,
                    Some(ExecOptions {
                        timeout: Some(5_000),
                        ..ExecOptions::default()
                    }),
                )
                .await
                .map_err(phase_error_from_sandbox)?;
            if staged.exit_code != 0 {
                return Err(PhaseError::Failed(
                    "failed to stage the git credential helper inside the sandbox".to_owned(),
                ));
            }
        }

        let clone_phase: Result<(), PhaseError> = async {
            let clone_cmd = format!(
                "{git_env_prefix}git clone --depth 1 {} {REPO_DIR}",
                shell_quote(&spec.repo_url)
            );
            let clone = handle
                .exec(
                    &clone_cmd,
                    Some(ExecOptions {
                        timeout: Some(180_000u64.min(sandbox_budget_ms)),
                        ..ExecOptions::default()
                    }),
                )
                .await
                .map_err(phase_error_from_sandbox)?;
            if clone.exit_code != 0 {
                let raw = if clone.stderr.is_empty() {
                    &clone.stdout
                } else {
                    &clone.stderr
                };
                let redacted = redact_output(raw, &options.env);
                let excerpt: String = redacted.chars().take(300).collect();
                return Err(PhaseError::Failed(format!("clone failed: {excerpt}")));
            }
            if let Some(base_branch) = spec.base_branch.as_deref().filter(|b| !b.is_empty()) {
                let quoted = shell_quote(base_branch);
                let checkout_cmd = format!(
                    "cd {REPO_DIR} && {git_env_prefix}git fetch --depth 1 origin {quoted} && git checkout {quoted}"
                );
                let co = handle
                    .exec(
                        &checkout_cmd,
                        Some(ExecOptions {
                            timeout: Some(120_000),
                            ..ExecOptions::default()
                        }),
                    )
                    .await
                    .map_err(phase_error_from_sandbox)?;
                if co.exit_code != 0 {
                    let redacted = redact_output(&co.stderr, &options.env);
                    let excerpt: String = redacted.chars().take(200).collect();
                    return Err(PhaseError::Failed(format!(
                        "checkout {base_branch} failed: {excerpt}"
                    )));
                }
            }
            Ok(())
        }
        .await;

        if let Some(helper) = &askpass {
            let _ = handle
                .exec(
                    &helper.cleanup_command,
                    Some(ExecOptions {
                        timeout: Some(5_000),
                        ..ExecOptions::default()
                    }),
                )
                .await;
        }
        clone_phase?;
        check_cancelled(options)?;

        // Install pinned Claude Code CLI at run start.
        let install_cmd = format!("npm install -g {}", shell_quote(&self.cli_package));
        let install = handle
            .exec(
                &install_cmd,
                Some(ExecOptions {
                    timeout: Some(300_000u64.min(sandbox_budget_ms)),
                    ..ExecOptions::default()
                }),
            )
            .await
            .map_err(phase_error_from_sandbox)?;
        if install.exit_code != 0 {
            let redacted = redact_secrets(&install.stderr);
            let excerpt: String = redacted.chars().take(300).collect();
            return Err(PhaseError::Failed(format!(
                "claude CLI install failed: {excerpt}"
            )));
        }
        check_cancelled(options)?;

        // Write instructions to file; pipe via stdin, never argv or env.
        handle
            .write_file(PROMPT_PATH, &spec.instructions)
            .await
            .map_err(phase_error_from_sandbox)?;

        let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let deadline_ms = total_budget_ms.saturating_sub(elapsed).max(30_000);
        let model = spec
            .model
            .as_deref()
            .filter(|m| !m.is_empty())
            .unwrap_or(&self.default_model);
        let flag = model_flag(model);
        let agent_cmd = format!(
            "cd {REPO_DIR} && cat {PROMPT_PATH} | claude -p --output-format json {flag} --dangerously-skip-permissions"
        );

        let mut agent_env = BTreeMap::new();
        agent_env.insert(
            "ANTHROPIC_API_KEY".to_owned(),
            options
                .env
                .get("ANTHROPIC_API_KEY")
                .map(|secret| secret.expose().to_owned())
                .unwrap_or_default(),
        );
        if let Some(base_url) = options
            .env
            .get("ANTHROPIC_BASE_URL")
            .map(|secret| secret.expose())
            .filter(|value| !value.is_empty())
        {
            agent_env.insert("ANTHROPIC_BASE_URL".to_owned(), base_url.to_owned());
        }
        if let Some(auth_token) = options
            .env
            .get("ANTHROPIC_AUTH_TOKEN")
            .map(|secret| secret.expose())
            .filter(|value| !value.is_empty())
        {
            agent_env.insert("ANTHROPIC_AUTH_TOKEN".to_owned(), auth_token.to_owned());
        }
        agent_env.insert("GITHUB_TOKEN".to_owned(), github_token.to_owned());

        let agent = handle
            .exec(
                &agent_cmd,
                Some(ExecOptions {
                    env: Some(agent_env),
                    timeout: Some(deadline_ms),
                    ..ExecOptions::default()
                }),
            )
            .await
            .map_err(phase_error_from_sandbox)?;
        check_cancelled(options)?;

        let cli = parse_claude_json(&agent.stdout);
        let raw_log = cli.result.as_deref().unwrap_or(&agent.stdout);
        let tail = tail_chars(raw_log, 4000);
        let redacted_line = redact_output(tail, &options.env);
        logs.push(redacted_line.clone());
        if let Some(sink) = &options.on_log {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                sink(&redacted_line);
            }));
        }

        // Collect staged diff inside the sandbox.
        let stage = handle
            .exec(
                &format!(
                    "cd {REPO_DIR} && git add -A && (git diff --cached --stat && git diff --cached)"
                ),
                Some(ExecOptions {
                    timeout: Some(60_000),
                    ..ExecOptions::default()
                }),
            )
            .await
            .map_err(phase_error_from_sandbox)?;
        let patch = extract_patch(&stage.stdout);

        let exit_status = if cli.is_error || agent.exit_code != 0 {
            ExitStatus::Failed
        } else {
            ExitStatus::Completed
        };

        Ok(RunOutput {
            exit_status,
            patch,
            usage: first_usage(&cli),
        })
    }
}

/// Create a Claude Code agent runtime bound to `registry`.
pub fn create_provider(
    registry: Arc<Registry>,
    config: ClaudeCodeRuntimeConfig,
) -> ClaudeCodeAgentRuntime {
    ClaudeCodeAgentRuntime::new(registry, config)
}

impl Provider for ClaudeCodeAgentRuntime {
    fn name(&self) -> &str {
        "claude-code"
    }

    fn run<'life0, 'life1, 'async_trait>(
        &'life0 self,
        spec: &'life1 Spec,
        options: Options,
    ) -> Pin<Box<dyn Future<Output = Result<Artifact, Error>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move { self.run_inner(spec, options).await })
    }
}

struct RunOutput {
    exit_status: ExitStatus,
    patch: String,
    usage: Option<Usage>,
}

enum PhaseError {
    Cancelled,
    Timeout(String),
    Failed(String),
}

fn check_cancelled(options: &Options) -> Result<(), PhaseError> {
    if options.cancellation.is_cancelled() {
        Err(PhaseError::Cancelled)
    } else {
        Ok(())
    }
}

fn phase_error_from_sandbox(error: SandboxError) -> PhaseError {
    let message = error.to_string();
    if matches!(error, SandboxError::Timeout) || is_timeout_message(&message) {
        PhaseError::Timeout(message)
    } else {
        PhaseError::Failed(message)
    }
}

fn is_timeout_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("timeout")
        || lower.contains("timed out")
        || lower.contains("time out")
        || lower.contains("etimedout")
}

/// Validate `https://github.com/<owner>/<repo>[.git]` with safe owner/repo segments.
pub fn is_valid_github_repo_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://github.com/") else {
        return false;
    };
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let mut parts = rest.split('/');
    let (Some(owner), Some(repo), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    is_github_segment(owner) && is_github_segment(repo)
}

fn is_github_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// Validate classic (`ghp_`/`gho_`/`ghu_`/`ghs_`) and fine-grained (`github_pat_`) token shape.
pub fn is_valid_github_token(token: &str) -> bool {
    let rest = ["ghp_", "gho_", "ghu_", "ghs_", "github_pat_"]
        .into_iter()
        .find_map(|prefix| token.strip_prefix(prefix));
    let Some(suffix) = rest else {
        return false;
    };
    suffix.len() >= 20
        && suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Validate that a host entry is a bare hostname (`[a-z0-9.-]+`, no `..`).
pub fn is_probe_safe_host(host: &str) -> bool {
    !host.is_empty()
        && !host.contains("..")
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
}

fn build_allow_out(extra: Option<&[String]>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut hosts = Vec::new();
    for host in RUNTIME_ALLOWED_HOSTS {
        if seen.insert(host.to_owned()) {
            hosts.push(host.to_owned());
        }
    }
    if let Some(extra) = extra {
        for host in extra {
            if seen.insert(host.clone()) {
                hosts.push(host.clone());
            }
        }
    }
    hosts
}

fn validate_probe_safe_hosts(hosts: &[String]) -> Result<(), PhaseError> {
    for host in hosts {
        if !is_probe_safe_host(host) {
            let preview: String = host.chars().take(100).collect();
            return Err(PhaseError::Failed(format!(
                "allowedHosts entry {} is not a bare hostname — refusing the run before it can reach the egress probe.",
                serde_json::to_string(&preview).unwrap_or_else(|_| format!("\"{preview}\""))
            )));
        }
    }
    Ok(())
}

async fn assert_egress(
    handle: Arc<dyn Sandbox>,
    allowed_hosts: &[String],
) -> Result<(), PhaseError> {
    let mut probes: JoinSet<(usize, String, Result<bool, SandboxError>)> = JoinSet::new();
    // Index 0 = canary host, indices 1.. = allowed_hosts in order.
    {
        let sandbox = handle.clone();
        let host = EGRESS_CANARY_HOST.to_owned();
        probes.spawn(async move {
            let reached = probe_host(&*sandbox, &host).await;
            (0, host, reached)
        });
    }
    for (idx, host) in allowed_hosts.iter().enumerate() {
        let sandbox = handle.clone();
        let host = host.clone();
        probes.spawn(async move {
            let reached = probe_host(&*sandbox, &host).await;
            (idx + 1, host, reached)
        });
    }

    let mut canary_reached = false;
    let mut allowed_results = vec![false; allowed_hosts.len()];
    while let Some(joined) = probes.join_next().await {
        let (index, _host, result) =
            joined.map_err(|err| PhaseError::Failed(format!("egress probe task failed: {err}")))?;
        let reached = result.map_err(phase_error_from_sandbox)?;
        if index == 0 {
            canary_reached = reached;
        } else {
            allowed_results[index - 1] = reached;
        }
    }

    if let Some(failed_host) = allowed_hosts
        .iter()
        .zip(allowed_results.iter())
        .find_map(|(host, reached)| (!*reached).then_some(host))
    {
        return Err(PhaseError::Failed(format!(
            "Egress pre-flight failed: {failed_host} is on the run's allowlist but was not reachable — refusing to inject credentials into a sandbox whose network is not what the run assumed."
        )));
    }
    if canary_reached {
        return Err(PhaseError::Failed(format!(
            "Egress pre-flight failed: {EGRESS_CANARY_HOST} is NOT on the run's allowlist but was reachable — egress is not deny-by-default. Refusing to inject credentials."
        )));
    }
    Ok(())
}

async fn probe_host(handle: &dyn Sandbox, host: &str) -> Result<bool, SandboxError> {
    let cmd = format!(
        "node -e \"fetch('https://{host}/').then(r => process.exit(0)).catch(() => process.exit(1))\" --input-type=module 2>/dev/null"
    );
    let result = handle
        .exec(
            &cmd,
            Some(ExecOptions {
                timeout: Some(15_000),
                ..ExecOptions::default()
            }),
        )
        .await?;
    Ok(result.exit_code == 0)
}

struct AskpassHelper {
    path: String,
    stage_command: String,
    cleanup_command: String,
}

fn build_askpass_helper(token: &str) -> AskpassHelper {
    let path = format!("/tmp/.mol-git-askpass-{}", random_hex_16());
    let script = format!(
        "#!/bin/sh\ncase \"$1\" in\n  Username*) printf %s {} ;;\n  *) printf %s {} ;;\nesac\n",
        shell_quote(GIT_TOKEN_USERNAME),
        shell_quote(token),
    );
    let b64 = encode_base64(script.as_bytes());
    AskpassHelper {
        stage_command: format!("printf %s '{b64}' | base64 -d > {path} && chmod 700 {path}"),
        cleanup_command: format!("rm -f {path}"),
        path,
    }
}

fn random_hex_16() -> String {
    let mut bytes = [0u8; 16];
    let mut filled = false;
    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut file) = std::fs::File::open("/dev/urandom") {
            if file.read_exact(&mut bytes).is_ok() {
                filled = true;
            }
        }
    }
    if !filled {
        use std::collections::hash_map::RandomState;
        use std::hash::{BuildHasher, Hasher};
        for chunk in bytes.chunks_exact_mut(8) {
            let state = RandomState::new();
            let mut hasher = state.build_hasher();
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            hasher.write_u128(nanos);
            chunk.copy_from_slice(&hasher.finish().to_le_bytes());
        }
    }
    let mut out = String::with_capacity(32);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn radix36(mut value: u128) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return "0".to_owned();
    }
    let mut chars = Vec::new();
    while value > 0 {
        chars.push(DIGITS[(value % 36) as usize] as char);
        value /= 36;
    }
    chars.reverse();
    chars.into_iter().collect()
}

fn model_flag(model: &str) -> String {
    if model.is_empty() {
        String::new()
    } else {
        format!("--model {}", shell_quote(model))
    }
}

fn tail_chars(text: &str, max_chars: usize) -> &str {
    let total = text.chars().count();
    if total <= max_chars {
        return text;
    }
    let skip = total - max_chars;
    match text.char_indices().nth(skip) {
        Some((byte_idx, _)) => &text[byte_idx..],
        None => text,
    }
}

fn redact_output(text: &str, env: &molecule_api::agent_run::Credentials) -> String {
    // Only redact env values with length >= 8 explicitly (matching TS), plus generic patterns.
    let mut long_env = molecule_api::agent_run::Credentials::new();
    for (key, value) in env {
        if value.expose().len() >= 8 {
            long_env.insert(key.clone(), value.clone());
        }
    }
    redact_run_output(text, &long_env)
}

#[derive(Default, Deserialize)]
struct ClaudeJsonResult {
    #[serde(default)]
    is_error: bool,
    result: Option<String>,
    #[serde(default, rename = "modelUsage")]
    model_usage: Option<BTreeMap<String, ModelUsageEntry>>,
    usage: Option<RawUsage>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelUsageEntry {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
}

#[derive(Default, Deserialize)]
struct RawUsage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
}

fn parse_claude_json(stdout: &str) -> ClaudeJsonResult {
    let Some(start) = stdout.find('{') else {
        return ClaudeJsonResult::default();
    };
    serde_json::from_str(&stdout[start..]).unwrap_or_default()
}

fn first_usage(cli: &ClaudeJsonResult) -> Option<Usage> {
    if let Some(model_usage) = &cli.model_usage {
        if let Some(entry) = model_usage
            .values()
            .find(|u| u.input_tokens.saturating_add(u.output_tokens) > 0)
        {
            return Some(Usage {
                input_tokens: entry.input_tokens,
                output_tokens: entry.output_tokens,
                cache_read_tokens: entry.cache_read_input_tokens,
                cache_creation_tokens: entry.cache_creation_input_tokens,
            });
        }
    }
    if let Some(u) = &cli.usage {
        if u.input_tokens.saturating_add(u.output_tokens) > 0 {
            return Some(Usage {
                input_tokens: u.input_tokens,
                output_tokens: u.output_tokens,
                cache_read_tokens: u.cache_read_input_tokens,
                cache_creation_tokens: u.cache_creation_input_tokens,
            });
        }
    }
    None
}

/// Extract the unified diff portion starting at `diff --git ` with a single trailing newline.
pub fn extract_patch(stdout: &str) -> String {
    let Some(at) = stdout.find("diff --git ") else {
        return String::new();
    };
    let trimmed = stdout[at..].trim_end_matches('\n');
    format!("{trimmed}\n")
}
