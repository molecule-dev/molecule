//! Bounded text-only invocation of the Claude Code CLI and ephemeral cloud sandbox runtime.

pub mod provider;

pub use provider::{
    ClaudeCodeAgentRuntime, ClaudeCodeRuntimeConfig, DEFAULT_CLI_PACKAGE, DEFAULT_MODEL,
    DEFAULT_SETUP_SLACK_MS, DEFAULT_TIMEOUT_MS, NetworkPolicyApplier, RUNTIME_ALLOWED_HOSTS,
    create_provider, extract_patch, is_probe_safe_host, is_valid_github_repo_url,
    is_valid_github_token,
};

use std::{
    collections::BTreeMap,
    io::{Seek, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};

use molecule_api::{
    agent_run::{Error, ExitStatus, Options, Usage},
    ai_tools::redact_run_output,
};
use serde::Deserialize;
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

pub const CLI_VERSION: &str = "2.1.289";
const MAX_PROMPT: usize = 1024 * 1024;
const MAX_RESULT: usize = 8 * 1024 * 1024;
const EMPTY_MCP: &str = r#"{"mcpServers":{}}"#;

pub struct ClaudeCli {
    executable: PathBuf,
}

pub struct Invocation {
    pub status: ExitStatus,
    pub output: String,
    pub usage: Option<Usage>,
    pub compute_ms: u64,
}

impl ClaudeCli {
    pub fn new(executable: PathBuf) -> Result<Self, Error> {
        if !executable.is_absolute() {
            return Err(Error::InvalidConfiguration);
        }
        Ok(Self { executable })
    }

    pub async fn ask(
        &self,
        model: &str,
        prompt: &str,
        options: &Options,
        budget: Duration,
    ) -> Result<Invocation, Error> {
        if !valid_model(model) || prompt.trim().is_empty() || prompt.len() > MAX_PROMPT {
            return Err(Error::InvalidConfiguration);
        }
        if options.cancellation.is_cancelled() {
            return Ok(terminated(ExitStatus::Cancelled, Duration::ZERO));
        }
        if budget.is_zero() {
            return Ok(terminated(ExitStatus::Timeout, Duration::ZERO));
        }
        let credential = options
            .env
            .get("ANTHROPIC_API_KEY")
            .filter(|value| !value.expose().is_empty())
            .ok_or(Error::InvalidConfiguration)?;
        let scratch = tempfile::tempdir().map_err(|_| Error::IsolationUnavailable)?;
        let mut stdin =
            tempfile::tempfile_in(scratch.path()).map_err(|_| Error::IsolationUnavailable)?;
        stdin
            .write_all(prompt.as_bytes())
            .and_then(|()| stdin.rewind())
            .map_err(|_| Error::IsolationUnavailable)?;

        let mut command = restricted(&self.executable, scratch.path(), model);
        command
            .env("ANTHROPIC_API_KEY", credential.expose())
            .stdin(Stdio::from(stdin));
        for key in ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] {
            if let Some(value) = options
                .env
                .get(key)
                .map(|secret| secret.expose())
                .filter(|value| !value.is_empty())
            {
                command.env(key, value);
            }
        }
        let started = Instant::now();
        let collected = tokio::select! {
            _=options.cancellation.cancelled()=>return Ok(terminated(ExitStatus::Cancelled,started.elapsed())),
            result=timeout(budget,capture(command))=>match result {
                Ok(result)=>result?,
                Err(_)=>return Ok(terminated(ExitStatus::Timeout,started.elapsed())),
            },
        };

        let reply: Reply =
            serde_json::from_slice(&collected.1).map_err(|_| Error::RuntimeUnavailable)?;
        if reply.kind != "result" {
            return Err(Error::RuntimeUnavailable);
        }
        let status = if collected.0 && !reply.is_error {
            ExitStatus::Completed
        } else {
            ExitStatus::Failed
        };
        let usage = reply
            .model_usage
            .as_ref()
            .and_then(|models| {
                models
                    .values()
                    .find(|entry| entry.input_tokens.saturating_add(entry.output_tokens) > 0)
                    .map(|entry| Usage {
                        input_tokens: entry.input_tokens,
                        output_tokens: entry.output_tokens,
                        cache_read_tokens: entry.cache_read_input_tokens,
                        cache_creation_tokens: entry.cache_creation_input_tokens,
                    })
            })
            .or_else(|| {
                reply.usage.map(|usage| Usage {
                    input_tokens: usage.input_tokens,
                    output_tokens: usage.output_tokens,
                    cache_read_tokens: usage.cache_read_input_tokens,
                    cache_creation_tokens: usage.cache_creation_input_tokens,
                })
            });
        Ok(Invocation {
            status,
            output: redact_run_output(&reply.result, &options.env),
            usage,
            compute_ms: elapsed_ms(started.elapsed()),
        })
    }
}

fn restricted(program: &Path, work: &Path, model: &str) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .kill_on_drop(true)
        .current_dir(work)
        .env("CLAUDE_CONFIG_DIR", work.join("config"))
        .env("DISABLE_TELEMETRY", "1")
        .env("DISABLE_ERROR_REPORTING", "1")
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .args([
            "--print",
            "--bare",
            "--restricted",
            "--no-chrome",
            "--disable-slash-commands",
            "--tools",
            "",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--mcp-config",
            EMPTY_MCP,
            "--setting-sources",
            "",
            "--permission-mode",
            "plan",
            "--output-format",
            "json",
            "--model",
            model,
        ]);
    for key in [
        "PATH",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "NODE_EXTRA_CA_CERTS",
        "NODE_USE_SYSTEM_CA",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    command
}

async fn capture(mut command: Command) -> Result<(bool, Vec<u8>), Error> {
    let mut attempts = 0u8;
    let mut child = loop {
        match command.spawn() {
            Ok(child) => break child,
            Err(err) if err.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 5 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(10 * u64::from(attempts))).await;
            }
            Err(_) => return Err(Error::RuntimeUnavailable),
        }
    };
    let stdout = child.stdout.take().ok_or(Error::RuntimeUnavailable)?;
    let mut result = Vec::new();
    stdout
        .take((MAX_RESULT as u64) + 1)
        .read_to_end(&mut result)
        .await
        .map_err(|_| Error::RuntimeUnavailable)?;
    if result.len() > MAX_RESULT {
        return Err(Error::RuntimeUnavailable);
    }
    let status = child.wait().await.map_err(|_| Error::RuntimeUnavailable)?;
    Ok((status.success(), result))
}

fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 128
        && model.as_bytes()[0].is_ascii_alphanumeric()
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn elapsed_ms(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

fn terminated(status: ExitStatus, duration: Duration) -> Invocation {
    Invocation {
        status,
        output: String::new(),
        usage: None,
        compute_ms: elapsed_ms(duration),
    }
}

#[derive(Deserialize)]
struct Reply {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    is_error: bool,
    #[serde(default)]
    result: String,
    #[serde(default, rename = "modelUsage")]
    model_usage: Option<BTreeMap<String, ModelTokenUsage>>,
    usage: Option<TokenUsage>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelTokenUsage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct TokenUsage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
}
