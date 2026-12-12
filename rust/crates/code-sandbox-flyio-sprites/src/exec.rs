//! Binary-framed WebSocket command execution (`/v1/sprites/{name}/exec`) and archive import helpers.

use std::{io::Read, time::Duration};

use flate2::read::MultiGzDecoder;
use futures_util::{SinkExt, StreamExt};
use http::{HeaderValue, StatusCode, header};
use molecule_api::{
    code_sandbox::{ExecOptions, ExecResult, SandboxError},
    http::HttpError,
};
use serde_json::Value;
use tokio::{net::TcpStream, time::Instant};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{self, Message, client::IntoClientRequest, protocol::WebSocketConfig},
};
use url::Url;

/// Binary stream ID for stdin frames sent from client to sprite.
pub const STREAM_ID_STDIN: u8 = 0;

/// Binary stream ID for stdout frames sent from sprite to client.
pub const STREAM_ID_STDOUT: u8 = 1;

/// Binary stream ID for stderr frames sent from sprite to client.
pub const STREAM_ID_STDERR: u8 = 2;

/// Binary stream ID for process exit frames (`[3, exit_code]`) sent from sprite to client.
pub const STREAM_ID_EXIT: u8 = 3;

/// Binary stream ID for stdin EOF (`[4]`) sent from client to sprite.
pub const STREAM_ID_STDIN_EOF: u8 = 4;

/// Maximum buffered stdout or stderr bytes per `exec` invocation (10 MiB, matching `@fly/sprites`).
pub const MAX_EXEC_OUTPUT_BYTES: usize = 10 * 1024 * 1024;

/// Default timeout for `import_files` archive extraction when called without explicit transfer options.
pub(crate) const IMPORT_EXTRACT_TIMEOUT_MS: u64 = 55_000;

const MAX_WS_FRAME_BYTES: usize = 16 * 1024 * 1024;
const STDIN_CHUNK_BYTES: usize = 32 * 1024;
const CLOSE_GRACE: Duration = Duration::from_millis(50);

type WsSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum TextFrameOutcome {
    Exit(i32),
    Error(String),
    Ignore,
}

/// Shell-safe single-quoting for paths interpolated into `sh -c` commands.
pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Returns whether `bytes` begins with the RFC 1952 gzip magic header (`0x1f 0x8b`).
pub(crate) fn is_gzip_archive(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b
}

/// Validates an archive upload against compressed (`max_archive_bytes`) and uncompressed
/// (`max_bytes`) budgets, returning `Ok(true)` if the archive is gzip-compressed.
pub(crate) fn validate_import_archive(
    archive: &[u8],
    max_bytes: u64,
    max_archive_bytes: Option<u64>,
) -> Result<bool, SandboxError> {
    if max_bytes == 0 {
        return Err(SandboxError::InvalidConfiguration);
    }
    let max_archive = max_archive_bytes.unwrap_or(max_bytes);
    if max_archive == 0 || (archive.len() as u64) > max_archive {
        return Err(SandboxError::InvalidConfiguration);
    }
    if is_gzip_archive(archive) {
        let mut decoder = MultiGzDecoder::new(archive);
        let mut scratch = [0u8; 8192];
        let mut uncompressed = 0u64;
        loop {
            let read = decoder
                .read(&mut scratch)
                .map_err(|_| SandboxError::InvalidConfiguration)?;
            if read == 0 {
                break;
            }
            uncompressed = uncompressed.saturating_add(read as u64);
            if uncompressed > max_bytes {
                return Err(SandboxError::InvalidConfiguration);
            }
        }
        Ok(true)
    } else {
        if (archive.len() as u64) > max_bytes {
            return Err(SandboxError::InvalidConfiguration);
        }
        Ok(false)
    }
}

/// Builds the authenticated WebSocket URL for `/v1/sprites/{sprite_name}/exec`.
///
/// Always wraps the caller's shell command in `sh -c <command>` because the Sprites exec API runs
/// argv directly without a shell.
pub(crate) fn build_exec_ws_url(
    endpoint: &Url,
    sprite_name: &str,
    command: &str,
    opts: &ExecOptions,
) -> Result<Url, SandboxError> {
    if command.trim().is_empty()
        || command.contains('\0')
        || sprite_name.is_empty()
        || matches!(sprite_name, "." | "..")
    {
        return Err(SandboxError::InvalidConfiguration);
    }
    let ws_scheme = match endpoint.scheme() {
        "https" => "wss",
        "http" => "ws",
        _ => return Err(SandboxError::InvalidConfiguration),
    };
    let mut ws_url = endpoint.clone();
    ws_url
        .set_scheme(ws_scheme)
        .map_err(|_| SandboxError::InvalidConfiguration)?;
    {
        let mut segments = ws_url
            .path_segments_mut()
            .map_err(|_| SandboxError::InvalidConfiguration)?;
        segments
            .pop_if_empty()
            .extend(["v1", "sprites", sprite_name, "exec"]);
    }
    {
        let mut query = ws_url.query_pairs_mut();
        query.append_pair("cmd", "sh");
        query.append_pair("cmd", "-c");
        query.append_pair("cmd", command);
        query.append_pair("path", "sh");
        query.append_pair("stdin", "true");
        if let Some(cwd) = opts.cwd.as_deref() {
            if cwd.contains('\0') {
                return Err(SandboxError::InvalidConfiguration);
            }
            if !cwd.is_empty() {
                query.append_pair("dir", cwd);
            }
        }
        if let Some(env) = opts.env.as_ref() {
            for (key, value) in env {
                if key.is_empty() || key.contains('=') || key.contains('\0') || value.contains('\0')
                {
                    return Err(SandboxError::InvalidConfiguration);
                }
                query.append_pair("env", &format!("{key}={value}"));
            }
        }
    }
    Ok(ws_url)
}

/// Parses a JSON text frame emitted on `/v1/sprites/{name}/exec`.
pub(crate) fn parse_text_frame(text: &str) -> TextFrameOutcome {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return TextFrameOutcome::Ignore;
    };
    let Some(obj) = value.as_object() else {
        return TextFrameOutcome::Ignore;
    };

    let extract_code = || {
        obj.get("exit_code")
            .or_else(|| obj.get("exitCode"))
            .or_else(|| obj.get("code"))
            .and_then(Value::as_i64)
            .or_else(|| {
                obj.get("args").and_then(Value::as_object).and_then(|args| {
                    args.get("exit_code")
                        .or_else(|| args.get("exitCode"))
                        .or_else(|| args.get("code"))
                        .and_then(Value::as_i64)
                })
            })
    };

    let extract_error = || {
        obj.get("error")
            .or_else(|| obj.get("message"))
            .and_then(Value::as_str)
            .filter(|msg| !msg.is_empty())
            .or_else(|| {
                obj.get("args").and_then(Value::as_object).and_then(|args| {
                    args.get("error")
                        .or_else(|| args.get("message"))
                        .and_then(Value::as_str)
                        .filter(|msg| !msg.is_empty())
                })
            })
    };

    match obj.get("type").and_then(Value::as_str) {
        Some("exit" | "complete" | "op.complete") => {
            let code = extract_code().unwrap_or(0);
            TextFrameOutcome::Exit(i32::try_from(code).unwrap_or(1))
        }
        Some("error" | "op.error") => {
            TextFrameOutcome::Error(extract_error().unwrap_or("Sprites exec failed").to_owned())
        }
        None => {
            if let Some(error) = obj
                .get("error")
                .and_then(Value::as_str)
                .filter(|msg| !msg.is_empty())
            {
                TextFrameOutcome::Error(error.to_owned())
            } else if let Some(code) = obj
                .get("exit_code")
                .or_else(|| obj.get("exitCode"))
                .and_then(Value::as_i64)
            {
                TextFrameOutcome::Exit(i32::try_from(code).unwrap_or(1))
            } else {
                TextFrameOutcome::Ignore
            }
        }
        Some(_) => TextFrameOutcome::Ignore,
    }
}

fn map_connect_error(error: tungstenite::Error) -> SandboxError {
    match error {
        tungstenite::Error::Http(response) => {
            let status = response.status();
            if status == StatusCode::NOT_FOUND {
                SandboxError::NotFound
            } else {
                SandboxError::Transport(HttpError::Rejected(status.as_u16()))
            }
        }
        _ => SandboxError::Transport(HttpError::Unavailable),
    }
}

async fn best_effort_close(socket: &mut WsSocket) {
    let _ = tokio::time::timeout(CLOSE_GRACE, socket.send(Message::Close(None))).await;
}

async fn close_with_sigterm(socket: &mut WsSocket) {
    let _ = tokio::time::timeout(
        CLOSE_GRACE,
        socket.send(Message::Text(
            r#"{"type":"signal","signal":"SIGTERM"}"#.into(),
        )),
    )
    .await;
    best_effort_close(socket).await;
}

/// Runs one command over the Sprites binary-framed WebSocket exec protocol.
pub(crate) async fn run_ws_exec(
    endpoint: &Url,
    authorization: &HeaderValue,
    default_timeout: Duration,
    sprite_name: &str,
    command: &str,
    opts: Option<ExecOptions>,
    stdin: Option<&[u8]>,
) -> Result<ExecResult, SandboxError> {
    let opts = opts.unwrap_or_default();
    let exec_timeout = match opts.timeout {
        Some(0) => return Err(SandboxError::InvalidConfiguration),
        Some(ms) => Duration::from_millis(ms),
        None => default_timeout,
    };
    let ws_url = build_exec_ws_url(endpoint, sprite_name, command, &opts)?;
    let mut request = ws_url
        .as_str()
        .into_client_request()
        .map_err(|_| SandboxError::InvalidConfiguration)?;
    request
        .headers_mut()
        .insert(header::AUTHORIZATION, authorization.clone());

    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_WS_FRAME_BYTES))
        .max_frame_size(Some(MAX_WS_FRAME_BYTES));

    let deadline = Instant::now() + exec_timeout;
    let (mut socket, _) = tokio::time::timeout_at(
        deadline,
        connect_async_with_config(request, Some(ws_config), false),
    )
    .await
    .map_err(|_| SandboxError::Timeout)?
    .map_err(map_connect_error)?;

    let send_stdin = async {
        if let Some(input) = stdin {
            for chunk in input.chunks(STDIN_CHUNK_BYTES) {
                let mut frame = Vec::with_capacity(1 + chunk.len());
                frame.push(STREAM_ID_STDIN);
                frame.extend_from_slice(chunk);
                if socket.send(Message::Binary(frame.into())).await.is_err() {
                    return;
                }
            }
        }
        let _ = socket
            .send(Message::Binary(vec![STREAM_ID_STDIN_EOF].into()))
            .await;
    };
    if tokio::time::timeout_at(deadline, send_stdin).await.is_err() {
        close_with_sigterm(&mut socket).await;
        return Err(SandboxError::Timeout);
    }

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    loop {
        let next_frame = match tokio::time::timeout_at(deadline, socket.next()).await {
            Ok(item) => item,
            Err(_) => {
                close_with_sigterm(&mut socket).await;
                return Err(SandboxError::Timeout);
            }
        };
        let Some(message) = next_frame else {
            return Err(SandboxError::Transport(HttpError::InvalidResponse));
        };
        let message = message.map_err(|_| SandboxError::Transport(HttpError::Unavailable))?;
        match message {
            Message::Binary(data) => {
                if data.is_empty() {
                    continue;
                }
                let stream_id = data[0];
                let payload = &data[1..];
                match stream_id {
                    STREAM_ID_STDOUT => {
                        if stdout.len().saturating_add(payload.len()) > MAX_EXEC_OUTPUT_BYTES {
                            close_with_sigterm(&mut socket).await;
                            return Err(SandboxError::ExecutionFailed(
                                "Sprites exec stdout exceeded maximum buffer size.".into(),
                            ));
                        }
                        stdout.extend_from_slice(payload);
                    }
                    STREAM_ID_STDERR => {
                        if stderr.len().saturating_add(payload.len()) > MAX_EXEC_OUTPUT_BYTES {
                            close_with_sigterm(&mut socket).await;
                            return Err(SandboxError::ExecutionFailed(
                                "Sprites exec stderr exceeded maximum buffer size.".into(),
                            ));
                        }
                        stderr.extend_from_slice(payload);
                    }
                    STREAM_ID_EXIT => {
                        let exit_code = payload.first().copied().map(i32::from).unwrap_or(0);
                        best_effort_close(&mut socket).await;
                        return Ok(ExecResult {
                            stdout: String::from_utf8_lossy(&stdout).into_owned(),
                            stderr: String::from_utf8_lossy(&stderr).into_owned(),
                            exit_code,
                        });
                    }
                    _ => {}
                }
            }
            Message::Text(text) => match parse_text_frame(text.as_str()) {
                TextFrameOutcome::Exit(exit_code) => {
                    best_effort_close(&mut socket).await;
                    return Ok(ExecResult {
                        stdout: String::from_utf8_lossy(&stdout).into_owned(),
                        stderr: String::from_utf8_lossy(&stderr).into_owned(),
                        exit_code,
                    });
                }
                TextFrameOutcome::Error(error) => {
                    best_effort_close(&mut socket).await;
                    return Err(SandboxError::ExecutionFailed(error));
                }
                TextFrameOutcome::Ignore => {}
            },
            Message::Close(_) => {
                return Err(SandboxError::Transport(HttpError::InvalidResponse));
            }
            Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, io::Write};

    use flate2::{Compression, write::GzEncoder};

    use super::*;

    #[test]
    fn build_exec_ws_url_converts_https_to_wss_and_validates_inputs() {
        let base = Url::parse("https://api.sprites.dev/").unwrap();
        let opts = ExecOptions {
            cwd: Some("/workspace/app".to_owned()),
            timeout: Some(5_000),
            env: Some(BTreeMap::from([("A".to_owned(), "1=2".to_owned())])),
        };
        let built = build_exec_ws_url(&base, "mol-demo", "echo hi && ls", &opts).unwrap();
        assert_eq!(built.scheme(), "wss");
        assert_eq!(built.path(), "/v1/sprites/mol-demo/exec");
        let pairs: Vec<(String, String)> = built
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("cmd".into(), "sh".into()),
                ("cmd".into(), "-c".into()),
                ("cmd".into(), "echo hi && ls".into()),
                ("path".into(), "sh".into()),
                ("stdin".into(), "true".into()),
                ("dir".into(), "/workspace/app".into()),
                ("env".into(), "A=1=2".into()),
            ]
        );

        assert_eq!(
            build_exec_ws_url(&base, "mol-demo", "   ", &ExecOptions::default()),
            Err(SandboxError::InvalidConfiguration)
        );
        assert_eq!(
            build_exec_ws_url(&base, "mol-demo", "echo\0bad", &ExecOptions::default()),
            Err(SandboxError::InvalidConfiguration)
        );
        assert_eq!(
            build_exec_ws_url(
                &base,
                "mol-demo",
                "echo ok",
                &ExecOptions {
                    env: Some(BTreeMap::from([("BAD=KEY".to_owned(), "v".to_owned())])),
                    ..ExecOptions::default()
                }
            ),
            Err(SandboxError::InvalidConfiguration)
        );
    }

    #[test]
    fn parse_text_frame_handles_exit_complete_error_and_info_variants() {
        assert_eq!(
            parse_text_frame(r#"{"type":"exit","exit_code":0}"#),
            TextFrameOutcome::Exit(0)
        );
        assert_eq!(
            parse_text_frame(r#"{"type":"exit","exitCode":12}"#),
            TextFrameOutcome::Exit(12)
        );
        assert_eq!(
            parse_text_frame(r#"{"type":"op.complete","args":{"exitCode":3}}"#),
            TextFrameOutcome::Exit(3)
        );
        assert_eq!(
            parse_text_frame(r#"{"exit_code":5}"#),
            TextFrameOutcome::Exit(5)
        );
        assert_eq!(
            parse_text_frame(r#"{"type":"error","message":"sprite cold"}"#),
            TextFrameOutcome::Error("sprite cold".into())
        );
        assert_eq!(
            parse_text_frame(r#"{"type":"op.error","args":{"error":"boom"}}"#),
            TextFrameOutcome::Error("boom".into())
        );
        assert_eq!(
            parse_text_frame(r#"{"error":"denied"}"#),
            TextFrameOutcome::Error("denied".into())
        );
        assert_eq!(
            parse_text_frame(r#"{"type":"session_info","tty":false}"#),
            TextFrameOutcome::Ignore
        );
        assert_eq!(parse_text_frame("not json"), TextFrameOutcome::Ignore);
    }

    #[test]
    fn validate_import_archive_catches_multi_member_gzip_overflow() {
        let mut member1 = GzEncoder::new(Vec::new(), Compression::default());
        member1.write_all(&[b'x'; 600]).unwrap();
        let mut combined = member1.finish().unwrap();

        let mut member2 = GzEncoder::new(Vec::new(), Compression::default());
        member2.write_all(&[b'y'; 600]).unwrap();
        combined.extend_from_slice(&member2.finish().unwrap());

        assert_eq!(
            validate_import_archive(&combined, 1200, Some(1024)),
            Ok(true)
        );
        assert_eq!(
            validate_import_archive(&combined, 1000, Some(1024)),
            Err(SandboxError::InvalidConfiguration)
        );
    }
}
