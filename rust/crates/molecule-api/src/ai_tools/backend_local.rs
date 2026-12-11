//! Local filesystem execution backend — safe `std::fs` + `std::process::Command` via `spawn_blocking`.

use std::{
    env, fs,
    io::Read,
    path::Path,
    process::{Command, Stdio},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use async_trait::async_trait;

use super::types::{DirEntry, ExecOptions, ExecResult, ExecutionBackend};

/// Maximum combined stdout + stderr bytes captured by [`LocalBackend::run`] (10 MB).
pub const LOCAL_BACKEND_MAX_OUTPUT_BYTES: usize = 10 * 1024 * 1024;

static COMMAND_SHELL: LazyLock<&'static str> = LazyLock::new(|| {
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            let candidate = dir.join("bash");
            if is_executable_file(&candidate) {
                return "bash";
            }
        }
    }
    "sh"
});

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    fs::metadata(path).map(|m| m.is_file()).unwrap_or(false)
}

/// Execution backend operating directly on the host filesystem.
#[derive(Clone, Debug)]
pub struct LocalBackend {
    project_root: String,
}

impl LocalBackend {
    pub fn new(project_root: impl Into<String>) -> Self {
        Self {
            project_root: project_root.into(),
        }
    }
}

/// Create an [`ExecutionBackend`] operating on the local host filesystem.
pub fn create_local_backend(project_root: impl Into<String>) -> Arc<LocalBackend> {
    Arc::new(LocalBackend::new(project_root))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StopReason {
    Timeout,
    Output,
}

#[derive(Default)]
struct OutputCollector {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    stopped: Option<StopReason>,
}

fn spawn_pipe_reader<R: Read + Send + 'static>(
    mut reader: R,
    collector: Arc<Mutex<OutputCollector>>,
    stop_flag: Arc<AtomicBool>,
    is_stderr: bool,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut guard = collector
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if guard.stopped.is_some() {
                        break;
                    }
                    if guard.stdout.len() + guard.stderr.len() + n > LOCAL_BACKEND_MAX_OUTPUT_BYTES
                    {
                        guard
                            .stderr
                            .extend_from_slice(b"\nCommand exceeded the 10 MB output limit.");
                        guard.stopped = Some(StopReason::Output);
                        stop_flag.store(true, Ordering::SeqCst);
                        break;
                    }
                    if is_stderr {
                        guard.stderr.extend_from_slice(&buf[..n]);
                    } else {
                        guard.stdout.extend_from_slice(&buf[..n]);
                    }
                }
            }
        }
    })
}

fn run_local_command_blocking(command: String, cwd: String, timeout_ms: u64) -> ExecResult {
    let mut cmd = Command::new(*COMMAND_SHELL);
    cmd.args(["-c", &command])
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => {
            return ExecResult {
                stdout: String::new(),
                stderr: err.to_string(),
                exit_code: 1,
            };
        }
    };

    let collector = Arc::new(Mutex::new(OutputCollector::default()));
    let stop_flag = Arc::new(AtomicBool::new(false));

    let stdout_handle = child
        .stdout
        .take()
        .map(|pipe| spawn_pipe_reader(pipe, Arc::clone(&collector), Arc::clone(&stop_flag), false));
    let stderr_handle = child
        .stderr
        .take()
        .map(|pipe| spawn_pipe_reader(pipe, Arc::clone(&collector), Arc::clone(&stop_flag), true));

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut exit_code: i32 = 1;
    let mut timed_out = false;

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code().unwrap_or(1);
                break;
            }
            Ok(None) => {
                if stop_flag.load(Ordering::SeqCst) {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                if Instant::now() >= deadline {
                    timed_out = true;
                    {
                        let mut guard = collector
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if guard.stopped.is_none() {
                            guard.stopped = Some(StopReason::Timeout);
                        }
                    }
                    stop_flag.store(true, Ordering::SeqCst);
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(err) => {
                let mut guard = collector
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.stderr.extend_from_slice(err.to_string().as_bytes());
                exit_code = 1;
                break;
            }
        }
    }

    // On clean completion join readers so all buffered output is captured.
    // On timeout/output stop, do not block forever if a grandchild inherited the pipe.
    if !timed_out && !stop_flag.load(Ordering::SeqCst) {
        if let Some(handle) = stdout_handle {
            let _ = handle.join();
        }
        if let Some(handle) = stderr_handle {
            let _ = handle.join();
        }
    } else {
        // Give pipe readers a brief moment to observe EOF after child termination.
        thread::sleep(Duration::from_millis(15));
    }

    let guard = collector
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let stdout = String::from_utf8_lossy(&guard.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&guard.stderr).into_owned();
    let final_code = match guard.stopped {
        Some(StopReason::Timeout) => 124,
        Some(StopReason::Output) => 1,
        None => exit_code,
    };

    ExecResult {
        stdout,
        stderr,
        exit_code: final_code,
    }
}

#[async_trait]
impl ExecutionBackend for LocalBackend {
    fn project_root(&self) -> &str {
        &self.project_root
    }

    fn host_fs(&self) -> bool {
        true
    }

    async fn read_file(&self, path: &str) -> Result<String, String> {
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || fs::read_to_string(&path).map_err(|e| e.to_string()))
            .await
            .map_err(|e| e.to_string())?
    }

    async fn write_file(&self, path: &str, content: &str) -> Result<(), String> {
        let path = path.to_owned();
        let content = content.to_owned();
        tokio::task::spawn_blocking(move || {
            if let Some(parent) = Path::new(&path).parent()
                && !parent.as_os_str().is_empty()
            {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            fs::write(&path, content.as_bytes()).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    async fn delete_file(&self, path: &str) -> Result<(), String> {
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || fs::remove_file(&path).map_err(|e| e.to_string()))
            .await
            .map_err(|e| e.to_string())?
    }

    async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, String> {
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            let entries = fs::read_dir(&path).map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for entry in entries {
                let entry = entry.map_err(|e| e.to_string())?;
                let file_type = entry.file_type().map_err(|e| e.to_string())?;
                let name = entry.file_name().to_string_lossy().into_owned();
                if file_type.is_dir() {
                    out.push(DirEntry::directory(name));
                } else {
                    out.push(DirEntry::file(name));
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    async fn run(&self, command: &str, opts: Option<ExecOptions>) -> Result<ExecResult, String> {
        let cwd = opts
            .as_ref()
            .and_then(|o| o.cwd.clone())
            .filter(|c| !c.is_empty())
            .unwrap_or_else(|| self.project_root.clone());
        let base_timeout = opts
            .as_ref()
            .and_then(|o| o.timeout)
            .filter(|&t| t > 0)
            .unwrap_or(30_000);
        let timeout_ms = opts
            .as_ref()
            .and_then(|o| o.budget_ms)
            .filter(|&b| b > 0)
            .map_or(base_timeout, |b| base_timeout.min(b));
        let command = command.to_owned();
        tokio::task::spawn_blocking(move || run_local_command_blocking(command, cwd, timeout_ms))
            .await
            .map_err(|e| e.to_string())
    }
}
