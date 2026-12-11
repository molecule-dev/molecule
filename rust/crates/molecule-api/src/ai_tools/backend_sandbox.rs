//! Sandbox execution backend and single-round-trip sandbox file batching operations.

use std::sync::{
    Arc, LazyLock,
    atomic::{AtomicBool, Ordering},
};

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use regex_lite::Regex;
use serde_json::{Value, json};

use crate::code_sandbox::{self, DirEntryType as SandboxDirEntryType, Sandbox};

use super::{
    shell_quote,
    types::{
        DirEntry, ExecOptions, ExecResult, ExecutionBackend, ReadFileForUpdateResult,
        ReplaceFileAndCheckResult,
    },
};

const MAX_ENVELOPE: usize = 24_000;
const WRITE_MARK: &str = "MOL_FILE_WRITTEN\n";
const NO_WRITE_MARK: &str = "MOL_FILE_NOT_WRITTEN\n";
const REFUSED_MARK: &str = "MOL_FILE_REFUSED\n";

const READ_SCRIPT: &str = "const fs=require('fs'),cp=require('child_process');const p=process.argv[1],root=process.argv[2];let realPath='';if(root){const r=cp.spawnSync('readlink',['-f',p],{encoding:'utf8'});realPath=(r.status===0?r.stdout:p).trim()}let out={realPath};if(!root||!realPath||realPath===root||realPath.startsWith(root==='/'?'/':root+'/')){try{if(fs.statSync(p).size<=24000){const content=fs.readFileSync(p,'utf8');if(content.charCodeAt(0)!==65279&&Buffer.byteLength(JSON.stringify({realPath,content}))<=24000)out={realPath,content}}}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')out.content=null;}}process.stdout.write(JSON.stringify(out))";

const WRITE_SCRIPT: &str = "const fs=require('fs'),cp=require('child_process'),path=require('path');const r=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));try{fs.mkdirSync(path.dirname(r.path),{recursive:true});fs.writeFileSync(r.path,r.content,'utf8')}catch(e){process.stdout.write('MOL_FILE_NOT_WRITTEN\\n');process.exit(1)}process.stdout.write('MOL_FILE_WRITTEN\\n');const c=cp.spawnSync('sh',['-c',r.command],{cwd:path.dirname(r.path),encoding:'utf8',timeout:15000,maxBuffer:10*1024*1024});process.stdout.write(JSON.stringify({stdout:c.stdout||'',stderr:c.stderr||'',exitCode:c.status??1}))";

const REPLACE_SCRIPT: &str = "const fs=require('fs'),cp=require('child_process'),path=require('path');const r=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));const p=r.path,root=r.root;let realPath='';if(root){const x=cp.spawnSync('readlink',['-f',p],{encoding:'utf8'});realPath=(x.status===0?x.stdout:p).trim()}if(root&&realPath&&realPath!==root&&!realPath.startsWith(root==='/'?'/':root+'/')){process.stdout.write('MOL_FILE_REFUSED\\n'+JSON.stringify({realPath}));process.exit(0)}let old;try{if(fs.statSync(p).size<=22000){const t=fs.readFileSync(p,'utf8');if(t.charCodeAt(0)!==65279&&Buffer.byteLength(JSON.stringify({realPath,oldContent:t}))<=22000)old=t}}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')old=null}if(old===undefined){process.stdout.write('MOL_FILE_NOT_WRITTEN\\n');process.exit(0)}try{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,r.content,'utf8')}catch(e){process.stdout.write('MOL_FILE_NOT_WRITTEN\\n');process.exit(1)}process.stdout.write('MOL_FILE_WRITTEN\\n'+JSON.stringify({realPath,oldContent:old})+'\\n');if(r.command){const c=cp.spawnSync('sh',['-c',r.command],{cwd:path.dirname(p),encoding:'utf8',timeout:15000,maxBuffer:10*1024*1024});process.stdout.write(JSON.stringify({stdout:c.stdout||'',stderr:c.stderr||'',exitCode:c.status??1}))}";

static NODE_NOT_FOUND_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"node.*not found").expect("valid node-not-found pattern"));

fn parse_check_result(text: &str) -> Option<ExecResult> {
    let val: Value = serde_json::from_str(text).ok()?;
    let obj = val.as_object()?;
    let stdout = obj.get("stdout")?.as_str()?.to_owned();
    let stderr = obj.get("stderr")?.as_str()?.to_owned();
    let exit_code = obj.get("exitCode")?.as_i64()? as i32;
    Some(ExecResult {
        stdout,
        stderr,
        exit_code,
    })
}

/// Bounded file/command batching for sandbox transports, retaining native fallbacks.
#[derive(Debug)]
pub struct SandboxFileOperations {
    supported: AtomicBool,
}

impl Default for SandboxFileOperations {
    fn default() -> Self {
        Self::new()
    }
}

impl SandboxFileOperations {
    pub fn new() -> Self {
        Self {
            supported: AtomicBool::new(false),
        }
    }

    pub fn is_supported(&self) -> bool {
        self.supported.load(Ordering::SeqCst)
    }

    /// Resolve `path` and optionally return its bounded content in one round trip.
    pub async fn read_file_for_update<B: ExecutionBackend + ?Sized>(
        &self,
        backend: &B,
        path: &str,
        symlink_root: Option<&str>,
    ) -> Result<ReadFileForUpdateResult, String> {
        let q = shell_quote(path);
        if !path.starts_with('/') {
            let Some(_root) = symlink_root.filter(|r| !r.is_empty()) else {
                return Ok(ReadFileForUpdateResult {
                    real_path: String::new(),
                    content: None,
                });
            };
            let checked = backend
                .run(
                    &format!("readlink -f {q} 2>/dev/null || echo {q}"),
                    Some(ExecOptions {
                        timeout: Some(5_000),
                        ..ExecOptions::default()
                    }),
                )
                .await?;
            return Ok(ReadFileForUpdateResult {
                real_path: checked.stdout.trim().to_owned(),
                content: None,
            });
        }
        let root_arg = symlink_root.unwrap_or("");
        let cmd = format!(
            "node -e {} {} {}",
            shell_quote(READ_SCRIPT),
            q,
            shell_quote(root_arg)
        );
        if let Ok(result) = backend
            .run(
                &cmd,
                Some(ExecOptions {
                    timeout: Some(5_000),
                    ..ExecOptions::default()
                }),
            )
            .await
            && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&result.stdout)
            && let Some(real_path) = map.get("realPath").and_then(Value::as_str)
        {
            self.supported.store(true, Ordering::SeqCst);
            let content = match map.get("content") {
                Some(Value::Null) => Some(None),
                Some(Value::String(text)) => Some(Some(text.clone())),
                _ => None,
            };
            return Ok(ReadFileForUpdateResult {
                real_path: real_path.to_owned(),
                content,
            });
        }

        self.supported.store(false, Ordering::SeqCst);
        if symlink_root.is_none_or(str::is_empty) {
            return Ok(ReadFileForUpdateResult {
                real_path: String::new(),
                content: None,
            });
        }
        let checked = backend
            .run(
                &format!("readlink -f {q} 2>/dev/null || echo {q}"),
                Some(ExecOptions {
                    timeout: Some(5_000),
                    ..ExecOptions::default()
                }),
            )
            .await?;
        Ok(ReadFileForUpdateResult {
            real_path: checked.stdout.trim().to_owned(),
            content: None,
        })
    }

    /// Write a file and run a parse check command in one round trip.
    pub async fn write_file_and_check<B: ExecutionBackend + ?Sized>(
        &self,
        backend: &B,
        path: &str,
        content: &str,
        command: &str,
    ) -> Result<Option<ExecResult>, String> {
        if !path.starts_with('/') || !self.is_supported() {
            return Ok(None);
        }
        let payload = serde_json::to_vec(&json!({
            "path": path,
            "content": content,
            "command": command,
        }))
        .map_err(|e| e.to_string())?;
        let request = BASE64_STANDARD.encode(&payload);
        if request.len() > MAX_ENVELOPE {
            return Ok(None);
        }
        let result = backend
            .run(
                &format!(
                    "node -e {} {}",
                    shell_quote(WRITE_SCRIPT),
                    shell_quote(&request)
                ),
                Some(ExecOptions {
                    cwd: Some(backend.project_root().to_owned()),
                    timeout: Some(20_000),
                    budget_ms: None,
                }),
            )
            .await?;
        if !result.stdout.starts_with(WRITE_MARK) {
            if result.stdout.starts_with(NO_WRITE_MARK)
                || (result.exit_code == 127 && NODE_NOT_FOUND_RE.is_match(&result.stderr))
            {
                return Ok(None);
            }
            return Err(
                "Sandbox file write returned no completion acknowledgement; not retrying an uncertain write"
                    .to_owned(),
            );
        }
        if let Some(check) = parse_check_result(&result.stdout[WRITE_MARK.len()..]) {
            return Ok(Some(check));
        }
        let dir = match path.rfind('/') {
            Some(0) | None => "/",
            Some(idx) => &path[..idx],
        };
        let rerun = backend
            .run(
                command,
                Some(ExecOptions {
                    cwd: Some(dir.to_owned()),
                    timeout: Some(15_000),
                    budget_ms: None,
                }),
            )
            .await
            .unwrap_or_else(|_| ExecResult {
                stdout: String::new(),
                stderr: String::new(),
                exit_code: 0,
            });
        Ok(Some(rerun))
    }

    /// Resolve symlink, read previous text, write replacement, and run optional parse check in one call.
    pub async fn replace_file_and_check<B: ExecutionBackend + ?Sized>(
        &self,
        backend: &B,
        path: &str,
        content: &str,
        command: Option<&str>,
        symlink_root: Option<&str>,
    ) -> Result<Option<ReplaceFileAndCheckResult>, String> {
        if !path.starts_with('/') || !self.is_supported() {
            return Ok(None);
        }
        let payload = serde_json::to_vec(&json!({
            "path": path,
            "content": content,
            "command": command,
            "root": symlink_root.unwrap_or(""),
        }))
        .map_err(|e| e.to_string())?;
        let request = BASE64_STANDARD.encode(&payload);
        if request.len() > MAX_ENVELOPE {
            return Ok(None);
        }
        let result = backend
            .run(
                &format!(
                    "node -e {} {}",
                    shell_quote(REPLACE_SCRIPT),
                    shell_quote(&request)
                ),
                Some(ExecOptions {
                    cwd: Some(backend.project_root().to_owned()),
                    timeout: Some(20_000),
                    budget_ms: None,
                }),
            )
            .await?;

        if let Some(tail) = result.stdout.strip_prefix(REFUSED_MARK) {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(tail)
                && let Some(real_path) = map.get("realPath").and_then(Value::as_str)
            {
                return Ok(Some(ReplaceFileAndCheckResult {
                    real_path: real_path.to_owned(),
                    refused: true,
                    old_content: None,
                    check: None,
                }));
            }
            return Ok(None);
        }
        let Some(rest) = result.stdout.strip_prefix(WRITE_MARK) else {
            if result.stdout.starts_with(NO_WRITE_MARK) {
                return Ok(None);
            }
            if result.exit_code == 127 && NODE_NOT_FOUND_RE.is_match(&result.stderr) {
                self.supported.store(false, Ordering::SeqCst);
                return Ok(None);
            }
            return Err(
                "Sandbox file write returned no completion acknowledgement; not retrying an uncertain write"
                    .to_owned(),
            );
        };
        let (head_line, tail_line) = match rest.find('\n') {
            Some(idx) => (&rest[..idx], Some(&rest[idx + 1..])),
            None => (rest, None),
        };
        let head = serde_json::from_str::<Value>(head_line).ok();
        let Some(head_obj) = head.as_ref().and_then(Value::as_object) else {
            return Err(
                "Sandbox file write was acknowledged without its previous text; not retrying an uncertain write"
                    .to_owned(),
            );
        };
        let Some(real_path) = head_obj.get("realPath").and_then(Value::as_str) else {
            return Err(
                "Sandbox file write was acknowledged without its previous text; not retrying an uncertain write"
                    .to_owned(),
            );
        };
        let old_content = match head_obj.get("oldContent") {
            Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            _ => {
                return Err(
                    "Sandbox file write was acknowledged without its previous text; not retrying an uncertain write"
                        .to_owned(),
                );
            }
        };
        let check = match (command, tail_line) {
            (Some(_), Some(tail)) => parse_check_result(tail),
            _ => None,
        };
        Ok(Some(ReplaceFileAndCheckResult {
            real_path: real_path.to_owned(),
            refused: false,
            old_content,
            check,
        }))
    }
}

/// Execution backend bridging `molecule_api::code_sandbox::Sandbox` to [`ExecutionBackend`].
pub struct SandboxBackend {
    sandbox: Arc<dyn Sandbox>,
    project_root: String,
    batch: SandboxFileOperations,
}

impl std::fmt::Debug for SandboxBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SandboxBackend")
            .field("sandbox_id", &self.sandbox.id())
            .field("project_root", &self.project_root)
            .field("batch_supported", &self.batch.is_supported())
            .finish()
    }
}

impl SandboxBackend {
    pub fn new(sandbox: Arc<dyn Sandbox>, project_root: impl Into<String>) -> Self {
        let root = project_root.into();
        let project_root = if root.is_empty() {
            "/workspace".to_owned()
        } else {
            root
        };
        Self {
            sandbox,
            project_root,
            batch: SandboxFileOperations::new(),
        }
    }

    pub fn sandbox(&self) -> &Arc<dyn Sandbox> {
        &self.sandbox
    }

    pub fn batch_operations(&self) -> &SandboxFileOperations {
        &self.batch
    }
}

/// Create an [`ExecutionBackend`] backed by an isolated `code_sandbox::Sandbox`.
/// Defaults `project_root` to `"/workspace"` when `None` or empty.
pub fn create_sandbox_backend(
    sandbox: Arc<dyn Sandbox>,
    project_root: Option<&str>,
) -> Arc<SandboxBackend> {
    let root = project_root
        .filter(|s| !s.is_empty())
        .unwrap_or("/workspace");
    Arc::new(SandboxBackend::new(sandbox, root))
}

#[async_trait]
impl ExecutionBackend for SandboxBackend {
    fn project_root(&self) -> &str {
        &self.project_root
    }

    fn host_fs(&self) -> bool {
        false
    }

    async fn read_file(&self, path: &str) -> Result<String, String> {
        self.sandbox
            .read_file(path)
            .await
            .map_err(|e| e.to_string())
    }

    async fn write_file(&self, path: &str, content: &str) -> Result<(), String> {
        self.sandbox
            .write_file(path, content)
            .await
            .map_err(|e| e.to_string())
    }

    async fn delete_file(&self, path: &str) -> Result<(), String> {
        self.sandbox
            .delete_file(path)
            .await
            .map_err(|e| e.to_string())
    }

    async fn read_dir(&self, path: &str) -> Result<Vec<DirEntry>, String> {
        let entries = self
            .sandbox
            .read_dir(path)
            .await
            .map_err(|e| e.to_string())?;
        Ok(entries
            .into_iter()
            .map(|entry| match entry.entry_type {
                SandboxDirEntryType::Directory => DirEntry::directory(entry.name),
                SandboxDirEntryType::File => DirEntry::file(entry.name),
            })
            .collect())
    }

    async fn run(&self, command: &str, opts: Option<ExecOptions>) -> Result<ExecResult, String> {
        let anchored = match opts.as_ref().and_then(|o| o.cwd.as_deref()) {
            Some(cwd) if !cwd.is_empty() => format!("cd {} && {}", shell_quote(cwd), command),
            _ => command.to_owned(),
        };
        let budget_seconds = opts
            .as_ref()
            .and_then(|o| o.budget_ms)
            .filter(|&ms| ms > 0)
            .map(|ms| ((ms as f64 / 1000.0).round() as u64).max(1))
            .unwrap_or(0);
        let full_command = if budget_seconds > 0 {
            format!(
                r#"o=$(mktemp); e=$(mktemp); timeout -k 5 {} bash -c {} > "$o" 2> "$e" < /dev/null; c=$?; cat "$o"; cat "$e" >&2; rm -f "$o" "$e"; exit $c"#,
                budget_seconds,
                shell_quote(&anchored)
            )
        } else {
            anchored
        };
        let sandbox_opts = code_sandbox::ExecOptions {
            timeout: opts.and_then(|o| o.timeout),
            ..code_sandbox::ExecOptions::default()
        };
        let result = self
            .sandbox
            .exec(&full_command, Some(sandbox_opts))
            .await
            .map_err(|e| e.to_string())?;
        Ok(ExecResult {
            stdout: result.stdout,
            stderr: result.stderr,
            exit_code: result.exit_code,
        })
    }

    async fn read_file_for_update(
        &self,
        path: &str,
        symlink_root: Option<&str>,
    ) -> Result<Option<ReadFileForUpdateResult>, String> {
        self.batch
            .read_file_for_update(self, path, symlink_root)
            .await
            .map(Some)
    }

    async fn write_file_and_check(
        &self,
        path: &str,
        content: &str,
        command: &str,
    ) -> Result<Option<ExecResult>, String> {
        self.batch
            .write_file_and_check(self, path, content, command)
            .await
    }

    async fn replace_file_and_check(
        &self,
        path: &str,
        content: &str,
        command: Option<&str>,
        symlink_root: Option<&str>,
    ) -> Result<Option<ReplaceFileAndCheckResult>, String> {
        self.batch
            .replace_file_and_check(self, path, content, command, symlink_root)
            .await
    }
}
