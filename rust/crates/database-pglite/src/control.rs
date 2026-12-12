//! Newline-delimited JSON control channel between Rust and the embedded `engine.mjs` worker.

use std::{path::Path, time::Duration};

use molecule_api::database::{DatabaseError, ErrorKind};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt},
    time,
};

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum ControlReply {
    ExecOk { row_count: Option<u64> },
    DumpOk { bytes: usize },
    SizeLimit,
    QueryError { code: Option<String> },
    InvalidCommand,
}

pub(crate) struct ControlChannel<W, R> {
    writer: W,
    reader: R,
}

impl<W, R> ControlChannel<W, R>
where
    W: AsyncWrite + Unpin,
    R: AsyncBufRead + Unpin,
{
    pub(crate) fn new(writer: W, reader: R) -> Self {
        Self { writer, reader }
    }

    pub(crate) async fn exec(
        &mut self,
        sql: &str,
        timeout: Duration,
    ) -> Result<Option<u64>, DatabaseError> {
        let payload = json!({ "cmd": "exec", "sql": sql });
        match self.roundtrip(&payload, timeout).await? {
            ControlReply::ExecOk { row_count } => Ok(row_count),
            ControlReply::QueryError { code } => Err(map_pg_error(code)),
            ControlReply::SizeLimit
            | ControlReply::InvalidCommand
            | ControlReply::DumpOk { .. } => Err(DatabaseError::new(ErrorKind::Query, None, None)),
        }
    }

    pub(crate) async fn dump_data_dir(
        &mut self,
        out_path: &Path,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<usize, DatabaseError> {
        let out_str = out_path
            .to_str()
            .ok_or_else(|| DatabaseError::new(ErrorKind::InvalidParameters, None, None))?;
        let payload = json!({
            "cmd": "dump",
            "outPath": out_str,
            "maxBytes": max_bytes,
        });
        match self.roundtrip(&payload, timeout).await? {
            ControlReply::DumpOk { bytes } => Ok(bytes),
            ControlReply::SizeLimit => Err(DatabaseError::new(
                ErrorKind::InvalidParameters,
                Some("SIZE_LIMIT".to_owned()),
                None,
            )),
            ControlReply::QueryError { code } => Err(map_pg_error(code)),
            ControlReply::InvalidCommand | ControlReply::ExecOk { .. } => {
                Err(DatabaseError::new(ErrorKind::Connection, None, None))
            }
        }
    }

    async fn roundtrip(
        &mut self,
        request: &Value,
        timeout: Duration,
    ) -> Result<ControlReply, DatabaseError> {
        let mut encoded = serde_json::to_string(request)
            .map_err(|_| DatabaseError::new(ErrorKind::InvalidParameters, None, None))?;
        encoded.push('\n');
        time::timeout(timeout, async {
            self.writer
                .write_all(encoded.as_bytes())
                .await
                .map_err(|_| DatabaseError::new(ErrorKind::Connection, None, None))?;
            self.writer
                .flush()
                .await
                .map_err(|_| DatabaseError::new(ErrorKind::Connection, None, None))?;
            let mut line = String::new();
            let read = self
                .reader
                .read_line(&mut line)
                .await
                .map_err(|_| DatabaseError::new(ErrorKind::Connection, None, None))?;
            if read == 0 {
                return Err(DatabaseError::new(ErrorKind::Connection, None, None));
            }
            parse_reply(&line)
        })
        .await
        .map_err(|_| DatabaseError::new(ErrorKind::Connection, None, None))?
    }
}

pub(crate) fn parse_reply(line: &str) -> Result<ControlReply, DatabaseError> {
    let value: Value = serde_json::from_str(line.trim())
        .map_err(|_| DatabaseError::new(ErrorKind::Decode, None, None))?;
    let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if ok {
        if let Some(bytes) = value.get("bytes").and_then(Value::as_u64) {
            let bytes = usize::try_from(bytes)
                .map_err(|_| DatabaseError::new(ErrorKind::Decode, None, None))?;
            return Ok(ControlReply::DumpOk { bytes });
        }
        let row_count = value.get("rowCount").and_then(Value::as_u64);
        return Ok(ControlReply::ExecOk { row_count });
    }
    let error = value
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("query_failed");
    match error {
        "size_limit" => Ok(ControlReply::SizeLimit),
        "invalid_command" => Ok(ControlReply::InvalidCommand),
        _ => Ok(ControlReply::QueryError {
            code: value.get("code").and_then(Value::as_str).map(str::to_owned),
        }),
    }
}

fn map_pg_error(code: Option<String>) -> DatabaseError {
    let kind = match code.as_deref() {
        Some("23505") => ErrorKind::UniqueViolation,
        Some("23503") => ErrorKind::ForeignKeyViolation,
        Some("23502") => ErrorKind::NotNullViolation,
        Some("23514") => ErrorKind::CheckViolation,
        _ => ErrorKind::Query,
    };
    DatabaseError::new(kind, code, None)
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    use super::*;

    #[tokio::test]
    async fn control_channel_handles_exec_dump_size_limit_and_pg_error_codes() {
        let (client_io, server_io) = tokio::io::duplex(4096);
        let (client_read, client_write) = tokio::io::split(client_io);
        let (server_read, mut server_write) = tokio::io::split(server_io);

        let server = tokio::spawn(async move {
            let mut lines = BufReader::new(server_read).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let req: Value = serde_json::from_str(&line).unwrap();
                let resp = match req["cmd"].as_str().unwrap() {
                    "exec" if req["sql"] == "CREATE TABLE t(id INT); INSERT INTO t VALUES (1);" => {
                        json!({"ok": true, "rowCount": 1})
                    }
                    "exec" => json!({"ok": false, "error": "query_failed", "code": "23505"}),
                    "dump" if req["maxBytes"].as_u64().unwrap() < 10 => {
                        json!({"ok": false, "error": "size_limit"})
                    }
                    "dump" => json!({"ok": true, "bytes": 128}),
                    _ => json!({"ok": false, "error": "invalid_command"}),
                };
                server_write
                    .write_all(format!("{resp}\n").as_bytes())
                    .await
                    .unwrap();
                server_write.flush().await.unwrap();
            }
        });

        let mut channel = ControlChannel::new(client_write, BufReader::new(client_read));
        let count = channel
            .exec(
                "CREATE TABLE t(id INT); INSERT INTO t VALUES (1);",
                Duration::from_secs(2),
            )
            .await
            .unwrap();
        assert_eq!(count, Some(1));

        let dup_err = channel
            .exec("INSERT INTO t VALUES (1);", Duration::from_secs(2))
            .await
            .unwrap_err();
        assert_eq!(dup_err.kind(), ErrorKind::UniqueViolation);
        assert_eq!(dup_err.code(), Some("23505"));

        let size_err = channel
            .dump_data_dir(Path::new("/tmp/x.tar.gz"), 4, Duration::from_secs(2))
            .await
            .unwrap_err();
        assert_eq!(size_err.kind(), ErrorKind::InvalidParameters);
        assert_eq!(size_err.code(), Some("SIZE_LIMIT"));

        let dumped = channel
            .dump_data_dir(Path::new("/tmp/x.tar.gz"), 1024, Duration::from_secs(2))
            .await
            .unwrap();
        assert_eq!(dumped, 128);

        drop(channel);
        server.await.unwrap();
    }
}
