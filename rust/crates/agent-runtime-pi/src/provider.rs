//! Sandbox-backed Pi coding-agent runtime implementing `molecule_api::agent_run::Provider`.

use std::{
    collections::{BTreeMap, HashSet},
    future::Future,
    io::Read,
    pin::Pin,
    sync::Arc,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use molecule_api::{
    agent_run::{Artifact, Credentials, Error, ExitStatus, Options, Provider, Spec},
    ai_tools::{redact_run_output, redact_secrets, shell_quote},
    bond::Registry,
    code_sandbox::{
        ExecOptions, Sandbox, SandboxConfig, SandboxError,
        require_provider as require_sandbox_provider,
    },
};

use crate::{
    PI_CLI_PACKAGE,
    catalog::{
        PiProviderAccess, ResolvedPiModel, default_model_map, default_providers, resolve_pi_model,
    },
    events::summarize_pi_events,
    without_thinking,
};

/// Hosts the runtime's own tooling needs, always allowed alongside the model provider's host.
pub const RUNTIME_ALLOWED_HOSTS: [&str; 5] = [
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "registry.npmjs.org",
];

/// Default Pi CLI npm package spec (exact version).
pub const DEFAULT_PI_CLI_PACKAGE: &str = PI_CLI_PACKAGE;

const REPO_DIR: &str = "/workspace/repo";
const PROMPT_PATH: &str = "/workspace/prompt.md";
const EGRESS_CANARY_HOST: &str = "example.com";
const GIT_TOKEN_USERNAME: &str = "x-access-token";
const DEFAULT_TIMEOUT_MS: u64 = 600_000;
const DEFAULT_SETUP_SLACK_MS: u64 = 240_000;
const DEFAULT_MODEL: &str = "claude-sonnet-5-5";

/// Hook enforcing a per-run egress allowlist on a sandbox handle.
pub type NetworkEnforcer = Arc<
    dyn Fn(
            Arc<dyn Sandbox>,
            Vec<String>,
        ) -> Pin<Box<dyn Future<Output = Result<(), SandboxError>> + Send>>
        + Send
        + Sync,
>;

/// Configuration for [`PiAgentRuntime`].
#[derive(Clone, Debug, Default)]
pub struct PiRuntimeConfig {
    pub timeout_ms: Option<u64>,
    pub cli_package: Option<String>,
    pub default_model: Option<String>,
    pub model_map: BTreeMap<String, String>,
    pub providers: BTreeMap<String, PiProviderAccess>,
    pub approve_project_files: bool,
    pub tools: Option<Vec<String>>,
    pub setup_slack_ms: Option<u64>,
}

/// Pi coding-agent runtime backed by an ephemeral cloud sandbox from an application [`Registry`].
#[derive(Clone)]
pub struct PiAgentRuntime {
    registry: Arc<Registry>,
    network_enforcer: Option<NetworkEnforcer>,
    timeout_ms: u64,
    cli_package: String,
    default_model: String,
    setup_slack_ms: u64,
    approve_project_files: bool,
    tools: Option<Vec<String>>,
    model_map: BTreeMap<String, String>,
    providers: BTreeMap<String, PiProviderAccess>,
}

impl PiAgentRuntime {
    /// Create a runtime reading the bonded `code-sandbox` provider from `registry`.
    ///
    /// Per-run egress enforcement delegates directly to
    /// [`Sandbox::apply_network`] on the created sandbox handle (or an explicit
    /// [`NetworkEnforcer`] attached via [`Self::with_network_enforcer`]).
    /// Sandboxes returning [`SandboxError::Unsupported`] are refused before any
    /// credential enters the sandbox (matching the M-3 egress enforcement contract).
    pub fn new(registry: Arc<Registry>, config: PiRuntimeConfig) -> Self {
        let mut model_map = default_model_map();
        model_map.extend(config.model_map);
        let mut providers = default_providers();
        providers.extend(config.providers);
        Self {
            registry,
            network_enforcer: None,
            timeout_ms: config.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS),
            cli_package: config
                .cli_package
                .unwrap_or_else(|| DEFAULT_PI_CLI_PACKAGE.to_owned()),
            default_model: config
                .default_model
                .unwrap_or_else(|| DEFAULT_MODEL.to_owned()),
            setup_slack_ms: config.setup_slack_ms.unwrap_or(DEFAULT_SETUP_SLACK_MS),
            approve_project_files: config.approve_project_files,
            tools: config.tools,
            model_map,
            providers,
        }
    }

    /// Attach a per-run egress policy enforcer for sandboxes created by the bonded provider.
    pub fn with_network_enforcer(mut self, enforcer: NetworkEnforcer) -> Self {
        self.network_enforcer = Some(enforcer);
        self
    }

    fn pi_command(&self, resolved: &ResolvedPiModel) -> String {
        let mut parts = vec![
            "pi".to_owned(),
            "--mode json".to_owned(),
            "--no-session".to_owned(),
            "--offline".to_owned(),
            if self.approve_project_files {
                "--approve".to_owned()
            } else {
                "--no-approve".to_owned()
            },
            format!("--model {}", shell_quote(&resolved.qualified)),
        ];
        if let Some(tools) = self.tools.as_ref().filter(|tools| !tools.is_empty()) {
            parts.push(format!("--tools {}", shell_quote(&tools.join(","))));
        }
        parts.join(" ")
    }

    async fn run_inner(&self, spec: &Spec, options: Options) -> Result<Artifact, Error> {
        let sandbox_provider = require_sandbox_provider(&self.registry, None)
            .map_err(|err| Error::NotConfigured(err.to_string()))?;
        let total_budget_ms = spec.timeout_ms.unwrap_or(self.timeout_ms);
        let sandbox_budget_ms = total_budget_ms.saturating_add(self.setup_slack_ms);
        let started = Instant::now();
        let mut logs = Vec::new();
        let on_log = options.on_log.clone();
        let mut log = |line: String| {
            if let Some(sink) = &on_log {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink(&line)));
            }
            logs.push(line);
        };

        let mut sandbox_id: Option<String> = None;

        let outcome = async {
            check_cancelled(&options)?;

            if !is_valid_github_repo_url(&spec.repo_url) {
                return Err(RunFailure::Failed(format!(
                    "repoUrl must be an https GitHub repo URL (https://github.com/owner/repo), got: {}",
                    serde_json::to_string(&truncate_chars(&spec.repo_url, 100))
                        .unwrap_or_else(|_| "\"\"".to_owned())
                )));
            }
            if let Some(token) = options
                .env
                .get("GITHUB_TOKEN")
                .map(|value| value.expose())
                .filter(|value| !value.is_empty())
                && !is_valid_github_token(token)
            {
                return Err(RunFailure::Failed(
                    "GITHUB_TOKEN does not look like a GitHub token (expected ghp_/gho_/ghu_/ghs_/github_pat_ followed by at least 20 more characters) — refusing the run rather than placing a malformed credential into the sandbox.".to_owned(),
                ));
            }

            let requested_model = spec
                .model
                .as_deref()
                .filter(|model| !model.is_empty())
                .unwrap_or(&self.default_model);
            let resolved = resolve_pi_model(requested_model, &self.model_map, &self.providers)
                .map_err(RunFailure::Failed)?;
            let model_key = options
                .env
                .get(&resolved.access.key_env)
                .map(|value| value.expose())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    RunFailure::Failed(format!(
                        "{} is missing from opts.env — Pi needs it to call {} ({}).",
                        resolved.access.key_env, resolved.provider, resolved.qualified
                    ))
                })?
                .to_owned();

            let allow_out = build_allow_out(
                &resolved.access.host,
                spec.allowed_hosts.as_deref().unwrap_or(&[]),
            );
            assert_probe_safe_hosts(&allow_out)?;

            let project_id = format!("agent-run-{}", base36_timestamp_millis());
            let handle = sandbox_provider
                .create(SandboxConfig {
                    project_id,
                    env: Some(BTreeMap::new()),
                    labels: Some(BTreeMap::from([(
                        "molecule.agent-run".to_owned(),
                        "1".to_owned(),
                    )])),
                    ..SandboxConfig::default()
                })
                .await
                .map_err(RunFailure::from_sandbox)?;
            sandbox_id = Some(handle.id().to_owned());

            let network_result = match &self.network_enforcer {
                Some(enforcer) => enforcer(Arc::clone(&handle), allow_out.clone()).await,
                None => handle.apply_network(&allow_out).await,
            };
            network_result.map_err(|err| match err {
                SandboxError::Unsupported => RunFailure::Failed(
                    "sandbox provider cannot enforce per-run egress; refusing agent run".to_owned(),
                ),
                other => RunFailure::from_sandbox(other),
            })?;

            assert_egress(&handle, &allow_out).await?;
            check_cancelled(&options)?;

            let github_token = options
                .env
                .get("GITHUB_TOKEN")
                .map(|value| value.expose())
                .unwrap_or("");
            let askpass = if !github_token.is_empty() {
                let helper = build_askpass_helper(github_token)?;
                let staged = handle
                    .exec(
                        &helper.stage_command,
                        Some(ExecOptions {
                            timeout: Some(5_000),
                            ..ExecOptions::default()
                        }),
                    )
                    .await
                    .map_err(RunFailure::from_sandbox)?;
                if staged.exit_code != 0 {
                    return Err(RunFailure::Failed(
                        "failed to stage the git credential helper inside the sandbox".to_owned(),
                    ));
                }
                Some(helper)
            } else {
                None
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

            let git_outcome = async {
                let clone = handle
                    .exec(
                        &format!(
                            "{git_env_prefix}git clone --depth 1 {} {REPO_DIR}",
                            shell_quote(&spec.repo_url)
                        ),
                        Some(ExecOptions {
                            timeout: Some(180_000u64.min(sandbox_budget_ms)),
                            ..ExecOptions::default()
                        }),
                    )
                    .await
                    .map_err(RunFailure::from_sandbox)?;
                if clone.exit_code != 0 {
                    let detail = if clone.stderr.is_empty() {
                        &clone.stdout
                    } else {
                        &clone.stderr
                    };
                    return Err(RunFailure::Failed(format!(
                        "clone failed: {}",
                        truncate_chars(&redact(detail, &options.env), 300)
                    )));
                }
                if let Some(base_branch) = spec
                    .base_branch
                    .as_deref()
                    .filter(|branch| !branch.is_empty())
                {
                    let co = handle
                        .exec(
                            &format!(
                                "cd {REPO_DIR} && {git_env_prefix}git fetch --depth 1 origin {} && git checkout {}",
                                shell_quote(base_branch),
                                shell_quote(base_branch)
                            ),
                            Some(ExecOptions {
                                timeout: Some(120_000),
                                ..ExecOptions::default()
                            }),
                        )
                        .await
                        .map_err(RunFailure::from_sandbox)?;
                    if co.exit_code != 0 {
                        return Err(RunFailure::Failed(format!(
                            "checkout {base_branch} failed: {}",
                            truncate_chars(&redact(&co.stderr, &options.env), 200)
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
            git_outcome?;
            check_cancelled(&options)?;

            let node_check = handle
                .exec(
                    "node -e \"const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)\"",
                    Some(ExecOptions {
                        timeout: Some(15_000),
                        ..ExecOptions::default()
                    }),
                )
                .await
                .map_err(RunFailure::from_sandbox)?;
            if node_check.exit_code != 0 {
                return Err(RunFailure::Failed(
                    "pi CLI needs Node.js >= 22.19 in the sandbox image.".to_owned(),
                ));
            }

            let install = handle
                .exec(
                    &format!(
                        "npm install -g --ignore-scripts {}",
                        shell_quote(&self.cli_package)
                    ),
                    Some(ExecOptions {
                        timeout: Some(300_000u64.min(sandbox_budget_ms)),
                        ..ExecOptions::default()
                    }),
                )
                .await
                .map_err(RunFailure::from_sandbox)?;
            if install.exit_code != 0 {
                return Err(RunFailure::Failed(format!(
                    "pi CLI install failed: {}",
                    truncate_chars(&redact_secrets(&install.stderr), 300)
                )));
            }
            check_cancelled(&options)?;

            handle
                .write_file(PROMPT_PATH, &spec.instructions)
                .await
                .map_err(RunFailure::from_sandbox)?;

            let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            let deadline_ms = 30_000u64.max(total_budget_ms.saturating_sub(elapsed_ms));
            let agent_started = Instant::now();
            let mut agent_env = BTreeMap::new();
            agent_env.insert("PI_OFFLINE".to_owned(), "1".to_owned());
            agent_env.insert("PI_SKIP_VERSION_CHECK".to_owned(), "1".to_owned());
            agent_env.insert("PI_TELEMETRY".to_owned(), "0".to_owned());
            agent_env.insert(resolved.access.key_env.clone(), model_key);

            let agent = handle
                .exec(
                    &format!(
                        "cd {REPO_DIR} && cat {PROMPT_PATH} | {}",
                        self.pi_command(&resolved)
                    ),
                    Some(ExecOptions {
                        env: Some(agent_env),
                        timeout: Some(deadline_ms),
                        ..ExecOptions::default()
                    }),
                )
                .await
                .map_err(RunFailure::from_sandbox)?;
            check_cancelled(&options)?;

            let events = summarize_pi_events(&agent.stdout);
            for line in &events.lines {
                log(redact(line, &options.env));
            }
            if !events.last_text.is_empty() {
                log(redact(&tail_chars(&events.last_text, 4000), &options.env));
            }
            if events.unparsed > 0 {
                log(format!(
                    "[agent-run] {} non-JSON stdout record(s) ignored",
                    events.unparsed
                ));
            }
            if !events.saw_session_header {
                log(format!(
                    "[agent-run] pi wrote no session header: {}",
                    tail_chars(&redact(&agent.stderr, &options.env), 1000)
                ));
            }

            let mut exit_status = ExitStatus::Completed;
            if !events.settled {
                let agent_elapsed_ms =
                    u64::try_from(agent_started.elapsed().as_millis()).unwrap_or(u64::MAX);
                let ran_out = agent_elapsed_ms >= deadline_ms.saturating_sub(1_000);
                exit_status = if ran_out {
                    ExitStatus::Timeout
                } else {
                    ExitStatus::Failed
                };
                log(format!(
                    "[agent-run] pi ended before agent_settled (exit {})",
                    agent.exit_code
                ));
            } else if events.last_stop_reason.as_deref() == Some("aborted") {
                exit_status = ExitStatus::Cancelled;
            } else if events.last_stop_reason.as_deref() == Some("error")
                || events.last_stop_reason.is_none()
                || events.retry_failure.is_some()
                || agent.exit_code != 0
            {
                exit_status = ExitStatus::Failed;
            }

            let expected_answered = format!(
                "{}/{}",
                resolved.provider,
                without_thinking(&resolved.model)
            );
            let wrong_model: Vec<&str> = events
                .answered_by
                .iter()
                .filter(|who| who.as_str() != expected_answered)
                .map(String::as_str)
                .collect();
            if !wrong_model.is_empty() {
                exit_status = ExitStatus::Failed;
                log(format!(
                    "[agent-run] pi answered with {}, not the requested {}",
                    wrong_model.join(", "),
                    resolved.qualified
                ));
            }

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
                .map_err(RunFailure::from_sandbox)?;
            let patch = extract_patch(&stage.stdout);

            Ok((exit_status, patch, events.usage))
        }
        .await;

        if let Some(id) = &sandbox_id {
            let _ = sandbox_provider.destroy(id).await;
        }

        let compute_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        match outcome {
            Ok((exit_status, patch, usage)) => Ok(Artifact {
                exit_status,
                patch,
                logs: redact(&logs.join("\n"), &options.env),
                usage,
                sandbox_id,
                compute_ms: Some(compute_ms),
            }),
            Err(failure) => {
                let (exit_status, label, message) = match failure {
                    RunFailure::Cancelled => (
                        ExitStatus::Cancelled,
                        "cancelled by caller",
                        "cancelled".to_owned(),
                    ),
                    RunFailure::Timeout(msg) => (ExitStatus::Timeout, "task budget exhausted", msg),
                    RunFailure::Failed(msg) => (ExitStatus::Failed, "run failed", msg),
                };
                let joined = format!("{}\n[agent-run] {label}: {message}", logs.join("\n"));
                Ok(Artifact {
                    exit_status,
                    patch: String::new(),
                    logs: redact(&joined, &options.env),
                    usage: None,
                    sandbox_id,
                    compute_ms: Some(compute_ms),
                })
            }
        }
    }
}

impl Provider for PiAgentRuntime {
    fn name(&self) -> &str {
        "pi"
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
        Box::pin(self.run_inner(spec, options))
    }
}

/// Create a sandbox-backed Pi agent runtime using the bonded sandbox provider in `registry`.
pub fn create_provider(registry: Arc<Registry>, config: PiRuntimeConfig) -> PiAgentRuntime {
    PiAgentRuntime::new(registry, config)
}

enum RunFailure {
    Cancelled,
    Timeout(String),
    Failed(String),
}

impl RunFailure {
    fn from_sandbox(error: SandboxError) -> Self {
        let message = error.to_string();
        if matches!(error, SandboxError::Timeout) || is_timeout_message(&message) {
            Self::Timeout(message)
        } else {
            Self::Failed(message)
        }
    }
}

fn check_cancelled(options: &Options) -> Result<(), RunFailure> {
    if options.cancellation.is_cancelled() {
        Err(RunFailure::Cancelled)
    } else {
        Ok(())
    }
}

fn is_timeout_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("timeout")
        || lower.contains("timed out")
        || lower.contains("time out")
        || lower.contains("etimedout")
}

fn is_valid_github_repo_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://github.com/") else {
        return false;
    };
    let mut parts = rest.split('/');
    let Some(owner) = parts.next() else {
        return false;
    };
    let Some(repo) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    let repo_base = repo.strip_suffix(".git").unwrap_or(repo);
    is_repo_segment(owner) && is_repo_segment(repo_base)
}

fn is_repo_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn is_valid_github_token(token: &str) -> bool {
    let rest = ["ghp_", "gho_", "ghu_", "ghs_", "github_pat_"]
        .iter()
        .find_map(|prefix| token.strip_prefix(prefix));
    rest.is_some_and(|suffix| {
        suffix.len() >= 20
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    })
}

fn build_allow_out(provider_host: &str, extra_hosts: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for host in std::iter::once(provider_host)
        .chain(RUNTIME_ALLOWED_HOSTS)
        .chain(extra_hosts.iter().map(String::as_str))
    {
        if seen.insert(host.to_owned()) {
            out.push(host.to_owned());
        }
    }
    out
}

fn assert_probe_safe_hosts(hosts: &[String]) -> Result<(), RunFailure> {
    for host in hosts {
        let valid = !host.is_empty()
            && !host.contains("..")
            && host
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'));
        if !valid {
            return Err(RunFailure::Failed(format!(
                "allowedHosts entry {} is not a bare hostname — refusing the run before it can reach the egress probe.",
                serde_json::to_string(&truncate_chars(host, 100))
                    .unwrap_or_else(|_| "\"\"".to_owned())
            )));
        }
    }
    Ok(())
}

async fn assert_egress(
    handle: &Arc<dyn Sandbox>,
    allowed_hosts: &[String],
) -> Result<(), RunFailure> {
    let canary_handle = Arc::clone(handle);
    let canary_task =
        tokio::spawn(async move { probe_host(&canary_handle, EGRESS_CANARY_HOST).await });

    let mut allowed_tasks = Vec::with_capacity(allowed_hosts.len());
    for host in allowed_hosts {
        let probe_handle = Arc::clone(handle);
        let host_owned = host.clone();
        allowed_tasks.push(tokio::spawn(async move {
            probe_host(&probe_handle, &host_owned).await
        }));
    }

    let canary_reached = canary_task
        .await
        .map_err(|err| RunFailure::Failed(err.to_string()))??;
    let mut allowed_results = Vec::with_capacity(allowed_tasks.len());
    for task in allowed_tasks {
        allowed_results.push(
            task.await
                .map_err(|err| RunFailure::Failed(err.to_string()))??,
        );
    }

    if let Some((host, _)) = allowed_hosts
        .iter()
        .zip(allowed_results.iter())
        .find(|(_, reached)| !**reached)
    {
        return Err(RunFailure::Failed(format!(
            "Egress pre-flight failed: {host} is on the run's allowlist but was not reachable — refusing to inject credentials into a sandbox whose network is not what the run assumed."
        )));
    }
    if canary_reached {
        return Err(RunFailure::Failed(format!(
            "Egress pre-flight failed: {EGRESS_CANARY_HOST} is NOT on the run's allowlist but was reachable — egress is not deny-by-default. Refusing to inject credentials."
        )));
    }
    Ok(())
}

async fn probe_host(handle: &Arc<dyn Sandbox>, host: &str) -> Result<bool, RunFailure> {
    let command = format!(
        "node -e \"fetch('https://{host}/').then(r => process.exit(0)).catch(() => process.exit(1))\" --input-type=module 2>/dev/null"
    );
    let result = handle
        .exec(
            &command,
            Some(ExecOptions {
                timeout: Some(15_000),
                ..ExecOptions::default()
            }),
        )
        .await
        .map_err(RunFailure::from_sandbox)?;
    Ok(result.exit_code == 0)
}

struct AskpassHelper {
    path: String,
    stage_command: String,
    cleanup_command: String,
}

fn build_askpass_helper(token: &str) -> Result<AskpassHelper, RunFailure> {
    let mut bytes = [0u8; 16];
    let mut urandom = std::fs::File::open("/dev/urandom")
        .map_err(|_| RunFailure::Failed("could not read randomness for git askpass".to_owned()))?;
    urandom
        .read_exact(&mut bytes)
        .map_err(|_| RunFailure::Failed("could not read randomness for git askpass".to_owned()))?;
    let hex = encode_hex(&bytes);
    let path = format!("/tmp/.mol-git-askpass-{hex}");
    let script = format!(
        "#!/bin/sh\ncase \"$1\" in\n  Username*) printf %s {} ;;\n  *) printf %s {} ;;\nesac\n",
        shell_quote(GIT_TOKEN_USERNAME),
        shell_quote(token)
    );
    let b64 = encode_base64(script.as_bytes());
    Ok(AskpassHelper {
        stage_command: format!("printf %s '{b64}' | base64 -d > {path} && chmod 700 {path}"),
        cleanup_command: format!("rm -f {path}"),
        path,
    })
}

fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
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
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn extract_patch(stdout: &str) -> String {
    let Some(at) = stdout.find("diff --git ") else {
        return String::new();
    };
    let trimmed = stdout[at..].trim_end_matches('\n');
    format!("{trimmed}\n")
}

fn redact(text: &str, env: &Credentials) -> String {
    let filtered: Credentials = env
        .iter()
        .filter(|(_, value)| value.expose().len() >= 8)
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    redact_run_output(text, &filtered)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

fn tail_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        text.to_owned()
    } else {
        text.chars().skip(count - max_chars).collect()
    }
}

fn base36_timestamp_millis() -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    if n == 0 {
        return "0".to_owned();
    }
    let mut buf = Vec::new();
    while n > 0 {
        buf.push(DIGITS[(n % 36) as usize] as char);
        n /= 36;
    }
    buf.into_iter().rev().collect()
}
