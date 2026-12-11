//! Command execution on Fly Machines, including large-script spilling and detach-and-poll
//! execution beyond Fly's 60-second exec ceiling.

use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::code_sandbox::{ExecOptions, ExecResult, SandboxError};
use serde::{Deserialize, Serialize};
use tokio::time::{Instant, sleep};

use crate::{
    ids::is_machine_warming_up,
    utilities::{base64_decode, base64_encode, render_env_exports, shell_quote},
};

/// Fly's hard ceiling on `POST .../exec`'s `timeout` field, in seconds.
pub const FLY_EXEC_MAX_TIMEOUT_SECONDS: u64 = 60;

/// Largest command budget executed as a single direct exec call, in seconds.
pub const DIRECT_EXEC_BUDGET_SECONDS: u64 = 55;

/// Seconds the detached launcher waits inline before switching to polling.
pub const LAUNCH_WAIT_SECONDS: u64 = 20;

/// Cap on captured stdout/stderr per detached command, in bytes (5 MiB).
pub const MAX_CAPTURED_OUTPUT_BYTES: usize = 5 * 1024 * 1024;

/// Safe ceiling for inline `sh -c <script>` arguments sent to Fly's exec API.
pub const FLY_EXEC_MAX_ARG_BYTES: usize = 15_000;

/// Exit code returned when a command's exit status is unknown (timeout or rejection).
pub const INDETERMINATE_EXIT_CODE: i32 = -1;

const CONTROL_EXEC_TIMEOUT_SECONDS: u64 = 30;
const POLL_INTERVAL_MS: u64 = 2_000;
const DEFAULT_TIMEOUT_MS: u64 = 600_000;
const COLLECT_CHUNK_BYTES: usize = 128 * 1024;
const MIN_COLLECT_CHUNK_BYTES: usize = 16 * 1024;
const COLLECT_ATTEMPTS: usize = 4;
const SCRIPT_SPILL_CHUNK_BASE64: usize = 12_000;
const LAUNCH_DONE_MARKER: &str = "mol-exec-done";
const FLY_EXEC_REJECTION: &str = "Rejection([";
const WORK_DIR: &str = "/tmp/.mol-exec";

static RUN_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Raw response payload from `POST /v1/apps/{app}/machines/{id}/exec`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct FlyExecResponse {
    #[serde(default)]
    pub stdout: Option<String>,
    #[serde(default)]
    pub stderr: Option<String>,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub exit_signal: Option<i32>,
}

/// Low-level transport callback executing one command array against a Fly Machine.
#[async_trait]
pub trait RawExec: Send + Sync {
    async fn run(
        &self,
        command: Vec<String>,
        timeout_seconds: u64,
    ) -> Result<FlyExecResponse, SandboxError>;
}

/// Normalizes a raw Fly exec response into a core [`ExecResult`].
pub fn to_exec_result(response: FlyExecResponse) -> ExecResult {
    let stdout = response.stdout.unwrap_or_default();
    let stderr = response.stderr.unwrap_or_default();
    if stderr.contains(FLY_EXEC_REJECTION) || stdout.contains(FLY_EXEC_REJECTION) {
        return ExecResult {
            stdout,
            stderr,
            exit_code: INDETERMINATE_EXIT_CODE,
        };
    }
    let exit_code = if let Some(code) = response.exit_code {
        code
    } else if let Some(signal) = response.exit_signal.filter(|&signal| signal > 0) {
        128 + signal
    } else {
        INDETERMINATE_EXIT_CODE
    };
    ExecResult {
        stdout,
        stderr,
        exit_code,
    }
}

/// Returns whether a 412 exec refusal is transient and safe to retry after backoff.
pub fn is_transient_exec_precondition(
    status: u16,
    body: &str,
    machine_state: Option<&str>,
) -> bool {
    if status != 412 {
        return false;
    }
    let lower = body.to_ascii_lowercase();
    if lower.contains("exec request failed") {
        return true;
    }
    lower.contains("machine not running") && is_machine_warming_up(machine_state)
}

/// Builds the shell script body for a command (`cd`, env exports, then command).
pub fn build_script(
    command: &str,
    opts: Option<&ExecOptions>,
    default_cwd: &str,
) -> Result<String, SandboxError> {
    let cwd = opts.and_then(|o| o.cwd.as_deref()).unwrap_or(default_cwd);
    let mut lines = vec![format!("cd {} || exit 127", shell_quote(cwd))];
    lines.extend(render_env_exports(opts.and_then(|o| o.env.as_ref()))?);
    lines.push(command.to_owned());
    Ok(lines.join("\n"))
}

fn new_run_id() -> String {
    let seq = RUN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos() as u64);
    let mixed = nanos ^ seq.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    format!("{mixed:016x}")
}

async fn write_script_chunked(
    raw_exec: &dyn RawExec,
    path: &str,
    script: &str,
) -> Result<(), SandboxError> {
    let encoded = base64_encode(script.as_bytes());
    let mut offset = 0usize;
    loop {
        let first = offset == 0;
        let end = (offset + SCRIPT_SPILL_CHUNK_BASE64).min(encoded.len());
        let chunk = &encoded[offset..end];
        let op = if first { ">" } else { ">>" };
        let write = format!("printf %s {} | base64 -d {op} {path}", shell_quote(chunk));
        let cmd = if first {
            format!("mkdir -p {WORK_DIR} && {write}")
        } else {
            write
        };
        let result = to_exec_result(
            raw_exec
                .run(
                    vec!["sh".into(), "-c".into(), cmd],
                    CONTROL_EXEC_TIMEOUT_SECONDS,
                )
                .await?,
        );
        if result.exit_code != 0 {
            let detail = if result.stderr.is_empty() {
                result.stdout
            } else {
                result.stderr
            };
            return Err(SandboxError::ExecutionFailed(format!(
                "Failed to stage Fly exec script: {detail}"
            )));
        }
        offset = end;
        if offset >= encoded.len() {
            break;
        }
    }
    Ok(())
}

/// Executes a command using either direct exec (with large-script spilling) or detached poll execution.
pub async fn exec_command(
    raw_exec: &dyn RawExec,
    command: &str,
    opts: Option<&ExecOptions>,
    default_cwd: &str,
) -> Result<ExecResult, SandboxError> {
    let budget_ms = opts.and_then(|o| o.timeout).unwrap_or(DEFAULT_TIMEOUT_MS);
    let script = build_script(command, opts, default_cwd)?;

    if budget_ms <= DIRECT_EXEC_BUDGET_SECONDS * 1_000 {
        let seconds = budget_ms
            .div_ceil(1_000)
            .clamp(1, FLY_EXEC_MAX_TIMEOUT_SECONDS);
        if script.len() > FLY_EXEC_MAX_ARG_BYTES {
            let path = format!("{WORK_DIR}/direct-{}.sh", new_run_id());
            write_script_chunked(raw_exec, &path, &script).await?;
            let response = raw_exec
                .run(
                    vec![
                        "sh".into(),
                        "-c".into(),
                        format!("sh {path}; ec=$?; rm -f {path}; exit $ec"),
                    ],
                    seconds,
                )
                .await?;
            return Ok(to_exec_result(response));
        }
        let response = raw_exec
            .run(vec!["sh".into(), "-c".into(), script], seconds)
            .await?;
        return Ok(to_exec_result(response));
    }

    exec_detached(raw_exec, &script, budget_ms).await
}

async fn spool_sizes(
    raw_exec: &dyn RawExec,
    out_path: &str,
    err_path: &str,
) -> Result<(usize, usize), SandboxError> {
    let result = to_exec_result(
        raw_exec
            .run(
                vec![
                    "sh".into(),
                    "-c".into(),
                    format!(
                        "stat -c %s {out_path} 2>/dev/null || echo 0; stat -c %s {err_path} 2>/dev/null || echo 0"
                    ),
                ],
                CONTROL_EXEC_TIMEOUT_SECONDS,
            )
            .await?,
    );
    if result.exit_code != 0 {
        let detail = if result.stderr.is_empty() {
            result.stdout
        } else {
            result.stderr
        };
        return Err(SandboxError::ExecutionFailed(format!(
            "Failed to inspect detached output spools: {detail}"
        )));
    }
    let mut lines = result.stdout.trim().lines();
    let stdout = lines
        .next()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let stderr = lines
        .next()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(0);
    Ok((stdout, stderr))
}

async fn collect_spool(
    raw_exec: &dyn RawExec,
    path: &str,
    size: usize,
) -> Result<String, SandboxError> {
    let mut collected = Vec::with_capacity(size);
    let mut chunk_bytes = COLLECT_CHUNK_BYTES;
    let mut offset = 0usize;
    while offset < size {
        let mut received = None;
        let mut want = 0usize;
        let mut last_len = 0usize;
        for _ in 0..COLLECT_ATTEMPTS {
            want = chunk_bytes.min(size - offset);
            let cmd = format!(
                "tail -c +{} {path} 2>/dev/null | head -c {want} | base64 -w0",
                offset + 1
            );
            let result = to_exec_result(
                raw_exec
                    .run(
                        vec!["sh".into(), "-c".into(), cmd],
                        CONTROL_EXEC_TIMEOUT_SECONDS,
                    )
                    .await?,
            );
            if result.exit_code != 0 {
                let detail = if result.stderr.is_empty() {
                    result.stdout
                } else {
                    result.stderr
                };
                return Err(SandboxError::ExecutionFailed(format!(
                    "Failed to collect detached output: {detail}"
                )));
            }
            let decoded = base64_decode(result.stdout.trim())?;
            last_len = decoded.len();
            if decoded.len() == want {
                received = Some(decoded);
                break;
            }
            chunk_bytes = MIN_COLLECT_CHUNK_BYTES.max(want / 2);
        }
        let Some(chunk) = received else {
            return Err(SandboxError::Io(format!(
                "Short Fly output read at offset {offset} of {path}: got {last_len} of {want} bytes"
            )));
        };
        collected.extend_from_slice(&chunk);
        offset += want;
    }
    Ok(String::from_utf8_lossy(&collected).into_owned())
}

fn parse_done_marker(stdout: &str) -> Option<(String, usize, usize)> {
    for line in stdout.lines() {
        let Some(rest) = line.strip_prefix(&format!("{LAUNCH_DONE_MARKER} ")) else {
            continue;
        };
        let mut parts = rest.split_whitespace();
        let rc = parts.next()?.to_owned();
        let out = parts.next()?.parse::<usize>().ok()?;
        let err = parts.next()?.parse::<usize>().ok()?;
        if parts.next().is_none() {
            return Some((rc, out, err));
        }
    }
    None
}

async fn exec_detached(
    raw_exec: &dyn RawExec,
    script: &str,
    budget_ms: u64,
) -> Result<ExecResult, SandboxError> {
    let run_id = new_run_id();
    let script_path = format!("{WORK_DIR}/{run_id}.sh");
    let out_path = format!("{WORK_DIR}/{run_id}.out");
    let err_path = format!("{WORK_DIR}/{run_id}.err");
    let rc_path = format!("{WORK_DIR}/{run_id}.rc");

    write_script_chunked(raw_exec, &script_path, script).await?;

    let wait_steps = LAUNCH_WAIT_SECONDS * 5;
    let launcher = [
        format!(
            "nohup sh -c 'sh {script_path} > {out_path} 2> {err_path}; printf %s \"$?\" > {rc_path}' > /dev/null 2>&1 < /dev/null &"
        ),
        format!("printf %s {run_id}"),
        format!(
            "i=0; while [ ! -s {rc_path} ] && [ \"$i\" -lt {wait_steps} ]; do sleep 0.2; i=$((i+1)); done"
        ),
        format!(
            "if [ -s {rc_path} ]; then printf '\\n{LAUNCH_DONE_MARKER} %s %s %s\\n' \"$(cat {rc_path})\" \
             \"$(stat -c %s {out_path} 2>/dev/null || echo 0)\" \"$(stat -c %s {err_path} 2>/dev/null || echo 0)\"; fi"
        ),
    ]
    .join("\n");

    let deadline = Instant::now() + Duration::from_millis(budget_ms);
    let launch = to_exec_result(
        raw_exec
            .run(
                vec!["sh".into(), "-c".into(), launcher],
                CONTROL_EXEC_TIMEOUT_SECONDS,
            )
            .await?,
    );
    if launch.exit_code != 0 {
        let detail = if launch.stderr.is_empty() {
            launch.stdout
        } else {
            launch.stderr
        };
        return Err(SandboxError::ExecutionFailed(format!(
            "Failed to launch detached command on Fly Machine: {detail}"
        )));
    }

    let (mut rc, mut sizes) = match parse_done_marker(&launch.stdout) {
        Some((rc, out, err)) => (Some(rc), Some((out, err))),
        None => (None, None),
    };

    while rc.is_none() && Instant::now() < deadline {
        sleep(Duration::from_millis(POLL_INTERVAL_MS)).await;
        let poll = to_exec_result(
            raw_exec
                .run(
                    vec![
                        "sh".into(),
                        "-c".into(),
                        format!("cat {rc_path} 2>/dev/null"),
                    ],
                    CONTROL_EXEC_TIMEOUT_SECONDS.min(FLY_EXEC_MAX_TIMEOUT_SECONDS),
                )
                .await?,
        );
        let value = poll.stdout.trim();
        if !value.is_empty() {
            rc = Some(value.to_owned());
            break;
        }
    }

    let (out_size, err_size) = match sizes.take() {
        Some(sizes) => sizes,
        None => spool_sizes(raw_exec, &out_path, &err_path).await?,
    };
    let stdout =
        collect_spool(raw_exec, &out_path, out_size.min(MAX_CAPTURED_OUTPUT_BYTES)).await?;
    let stderr =
        collect_spool(raw_exec, &err_path, err_size.min(MAX_CAPTURED_OUTPUT_BYTES)).await?;

    let Some(rc_text) = rc else {
        return Ok(ExecResult {
            stdout,
            stderr,
            exit_code: INDETERMINATE_EXIT_CODE,
        });
    };

    let _ = raw_exec
        .run(
            vec![
                "sh".into(),
                "-c".into(),
                format!("rm -f {WORK_DIR}/{run_id}.*"),
            ],
            CONTROL_EXEC_TIMEOUT_SECONDS,
        )
        .await;

    let exit_code = rc_text.parse::<i32>().unwrap_or(INDETERMINATE_EXIT_CODE);
    Ok(ExecResult {
        stdout,
        stderr,
        exit_code,
    })
}
