//! Bounded, text-only Pi CLI inference with an explicitly selected credential.

mod catalog;
mod events;

use std::{
    io::{Seek, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};

use molecule_api::{
    agent_run::{Error, ExitStatus, Options, Usage},
    ai_tools::redact_run_output,
};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

pub use events::{RunSummary, summarize_events};

pub const PI_CLI_PACKAGE: &str = "@earendil-works/pi-coding-agent@1.0.0";
const MAX_PROMPT: usize = 1024 * 1024;
const MAX_RESULT: usize = 8 * 1024 * 1024;

pub struct PiCli {
    node: PathBuf,
    cli: PathBuf,
}

pub struct Invocation {
    pub status: ExitStatus,
    pub output: String,
    pub usage: Option<Usage>,
    pub compute_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Model<'a> {
    pub qualified: &'a str,
    pub provider: &'a str,
    pub model: &'a str,
    pub key_environment: &'static str,
}

pub fn resolve_model(model: &str) -> Result<Model<'_>, Error> {
    let qualified = catalog::catalog_model(model).unwrap_or(model);
    let (provider, model) = qualified
        .split_once('/')
        .ok_or(Error::InvalidConfiguration)?;
    if model.is_empty()
        || model.len() > 160
        || !model.split('/').all(|part| {
            part.as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
                && part.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':')
                })
        })
    {
        return Err(Error::InvalidConfiguration);
    }
    let key_environment = match provider {
        "anthropic" => "ANTHROPIC_API_KEY",
        "openai" => "OPENAI_API_KEY",
        "google" => "GEMINI_API_KEY",
        "xai" => "XAI_API_KEY",
        "deepseek" => "DEEPSEEK_API_KEY",
        "moonshotai" => "MOONSHOT_API_KEY",
        "minimax" => "MINIMAX_API_KEY",
        "openrouter" => "OPENROUTER_API_KEY",
        _ => return Err(Error::InvalidConfiguration),
    };
    Ok(Model {
        qualified,
        provider,
        model,
        key_environment,
    })
}

impl PiCli {
    pub fn new(node: PathBuf, cli: PathBuf) -> Result<Self, Error> {
        if !node.is_absolute() || !cli.is_absolute() {
            return Err(Error::InvalidConfiguration);
        }
        Ok(Self { node, cli })
    }

    pub async fn ask(
        &self,
        model: &str,
        prompt: &str,
        options: &Options,
        budget: Duration,
    ) -> Result<Invocation, Error> {
        let model = resolve_model(model)?;
        if prompt.trim().is_empty() || prompt.len() > MAX_PROMPT {
            return Err(Error::InvalidConfiguration);
        }
        if options.cancellation.is_cancelled() {
            return Ok(empty(ExitStatus::Cancelled, Duration::ZERO));
        }
        if budget.is_zero() {
            return Ok(empty(ExitStatus::Timeout, Duration::ZERO));
        }
        let credential = options
            .env
            .get(model.key_environment)
            .filter(|value| !value.expose().is_empty())
            .ok_or(Error::InvalidConfiguration)?;
        let scratch = tempfile::tempdir().map_err(|_| Error::IsolationUnavailable)?;
        let mut stdin =
            tempfile::tempfile_in(scratch.path()).map_err(|_| Error::IsolationUnavailable)?;
        stdin
            .write_all(prompt.as_bytes())
            .and_then(|()| stdin.rewind())
            .map_err(|_| Error::IsolationUnavailable)?;
        let mut command = self.restricted(scratch.path(), model.qualified);
        command
            .env(model.key_environment, credential.expose())
            .stdin(Stdio::from(stdin));
        let start = Instant::now();
        let (success, output) = tokio::select! {
            _ = options.cancellation.cancelled() => return Ok(empty(ExitStatus::Cancelled, start.elapsed())),
            result = timeout(budget, capture(command)) => match result {
                Ok(result) => result?,
                Err(_) => return Ok(empty(ExitStatus::Timeout, start.elapsed())),
            },
        };
        let result = summarize_events(&output)?;
        if !result.saw_session_header
            || result.attempted_tools
            || result
                .answered_by
                .iter()
                .any(|id| id != without_thinking(model.qualified))
        {
            return Err(Error::RuntimeUnavailable);
        }
        let status = if success
            && result.settled
            && !result.failed
            && !result.last_text.is_empty()
            && !result.answered_by.is_empty()
        {
            ExitStatus::Completed
        } else {
            ExitStatus::Failed
        };
        let output = if status == ExitStatus::Completed {
            redact_run_output(&result.last_text, &options.env)
        } else {
            String::new()
        };
        Ok(Invocation {
            status,
            output,
            usage: result.usage,
            compute_ms: elapsed(start.elapsed()),
        })
    }

    fn restricted(&self, work: &Path, model: &str) -> Command {
        let mut command = Command::new(&self.node);
        command
            .arg(&self.cli)
            .env_clear()
            .kill_on_drop(true)
            .current_dir(work)
            .env("PI_CODING_AGENT_DIR", work.join("pi-config"))
            .env("PI_OFFLINE", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .args([
                "--print",
                "--mode",
                "json",
                "--no-session",
                "--no-tools",
                "--no-extensions",
                "--no-skills",
                "--no-prompt-templates",
                "--no-context-files",
                "--no-approve",
                "--offline",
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
}

fn without_thinking(qualified: &str) -> &str {
    let Some((model, level)) = qualified.rsplit_once(':') else {
        return qualified;
    };
    if matches!(
        level,
        "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    ) {
        model
    } else {
        qualified
    }
}

async fn capture(mut command: Command) -> Result<(bool, Vec<u8>), Error> {
    let mut child = command.spawn().map_err(|_| Error::RuntimeUnavailable)?;
    let stdout = child.stdout.take().ok_or(Error::RuntimeUnavailable)?;
    let mut bytes = Vec::new();
    stdout
        .take(MAX_RESULT as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| Error::RuntimeUnavailable)?;
    if bytes.len() > MAX_RESULT {
        return Err(Error::RuntimeUnavailable);
    }
    let status = child.wait().await.map_err(|_| Error::RuntimeUnavailable)?;
    Ok((status.success(), bytes))
}

fn elapsed(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

fn empty(status: ExitStatus, duration: Duration) -> Invocation {
    Invocation {
        status,
        output: String::new(),
        usage: None,
        compute_ms: elapsed(duration),
    }
}
