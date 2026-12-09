//! SQLite-backed local mailboxes with atomic sends, claims, and read receipts.

pub mod cli;
mod delivery;
mod filesystem;
mod legacy;

use std::{
    env,
    path::{Path, PathBuf},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::paracrine::{
    AgentId, Error, Message, MessageId, Purge, Query, Receipt, Recipient, SendInput, Store,
};
use sqlx::{
    Row, Sqlite, SqliteConnection, SqlitePool, Transaction,
    sqlite::{
        SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteRow, SqliteSynchronous,
    },
};
use tokio::time::{Instant, sleep_until, timeout_at};
use uuid::Uuid;

pub use delivery::{Claim, ClaimOptions, ClaimPage, ClaimRef};

const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
const MAX_RECEIVE_LIMIT: usize = 10_000;
const SQLITE_BUSY: u32 = 5;
const SQLITE_LOCKED: u32 = 6;
const SQLITE_BUSY_TIMEOUT: Duration = Duration::from_secs(5);
const WAL_FIRST_RETRY_MS: u64 = 10;
const WAL_MAX_RETRY_MS: u64 = 200;

pub struct FileStore {
    pool: SqlitePool,
}

impl FileStore {
    /// Resolve the explicit root, `PARACRINE_DIR`, or the current user's default mailbox.
    pub async fn open_configured(root: Option<&Path>) -> Result<Self, Error> {
        let root = root
            .map(Path::to_path_buf)
            .or_else(|| env::var_os("PARACRINE_DIR").map(PathBuf::from))
            .or_else(|| env::home_dir().map(|home| home.join(".agents").join("paracrine")))
            .ok_or(Error::Unavailable)?;
        Self::open(root).await
    }

    /// Open a private SQLite mailbox root, including stores written by the TypeScript bond.
    pub async fn open(root: impl AsRef<Path>) -> Result<Self, Error> {
        let root = root.as_ref().to_path_buf();
        let prepare_root = root.clone();
        let filename = tokio::task::spawn_blocking(move || filesystem::prepare(&prepare_root))
            .await
            .map_err(|_| Error::Unavailable)?
            .map_err(|_| Error::Unavailable)?;
        let options = SqliteConnectOptions::new()
            .filename(filename)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Full)
            .foreign_keys(true)
            .busy_timeout(SQLITE_BUSY_TIMEOUT);
        let pool = open_pool(options).await?;
        let store = Self { pool };
        let mut tx = store.write().await?;
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut *tx)
            .await
            .map_err(unavailable)?;
        if version > 1 {
            return Err(Error::CorruptStore);
        }
        sqlx::raw_sql(include_str!("schema.sql"))
            .execute(&mut *tx)
            .await
            .map_err(unavailable)?;
        legacy::import(&mut tx, root).await?;
        tx.commit().await.map_err(unavailable)?;
        Ok(store)
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }

    async fn write(&self) -> Result<Transaction<'static, Sqlite>, Error> {
        self.pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(unavailable)
    }
}

async fn open_pool(options: SqliteConnectOptions) -> Result<SqlitePool, Error> {
    let deadline = Instant::now() + SQLITE_BUSY_TIMEOUT;
    let mut delay_ms = WAL_FIRST_RETRY_MS;
    loop {
        let connecting = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(options.clone());
        match timeout_at(deadline, connecting).await {
            Ok(Ok(pool)) => return Ok(pool),
            Ok(Err(error)) if sqlite_lock_conflict(&error) && Instant::now() < deadline => {
                // SQLite can skip its busy handler when WAL activation needs to upgrade a lock.
                let jitter_ms = u64::from(Uuid::new_v4().as_bytes()[0]) % delay_ms;
                sleep_until(
                    (Instant::now() + Duration::from_millis(delay_ms + jitter_ms)).min(deadline),
                )
                .await;
                delay_ms = (delay_ms * 2).min(WAL_MAX_RETRY_MS);
            }
            Ok(Err(error)) => return Err(unavailable(error)),
            Err(_) => return Err(Error::Unavailable),
        }
    }
}

fn sqlite_lock_conflict(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .and_then(|database| database.code())
        .and_then(|code| code.parse::<u32>().ok())
        .is_some_and(|code| matches!(code & 0xff, SQLITE_BUSY | SQLITE_LOCKED))
}

#[async_trait]
impl Store for FileStore {
    fn name(&self) -> &str {
        "file"
    }

    async fn send(&self, input: SendInput) -> Result<Message, Error> {
        let size = input
            .body
            .len()
            .saturating_add(input.subject.as_ref().map_or(0, String::len))
            .saturating_add(input.thread_id.as_ref().map_or(0, String::len));
        if size > MAX_MESSAGE_BYTES {
            return Err(Error::LimitExceeded);
        }
        let mut tx = self.write().await?;
        let sent = Utc::now().timestamp_millis();
        let since = DateTime::from_timestamp_millis(sent).ok_or(Error::Unavailable)?;
        let sequence: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(rowid), 0) + 1 FROM messages")
            .fetch_one(&mut *tx)
            .await
            .map_err(unavailable)?;
        let id = MessageId::try_from(format!(
            "{}-{:0>13}-{}",
            base36(sent as u64),
            base36(sequence as u64),
            Uuid::new_v4()
        ))?;
        sqlx::query(
            "INSERT INTO messages(id,sender,recipient,subject,body,sent_at,sent_ms,thread_id)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        )
        .bind(id.as_str())
        .bind(input.from.as_str())
        .bind(input.to.as_str())
        .bind(&input.subject)
        .bind(&input.body)
        .bind(iso(since))
        .bind(sent)
        .bind(&input.thread_id)
        .execute(&mut *tx)
        .await
        .map_err(unavailable)?;
        match &input.to {
            Recipient::Broadcast => {
                sqlx::query(
                    "INSERT INTO deliveries(message_id,recipient,state,sent_ms,selection_group)
                     SELECT ?1,id,'pending',?2,1 FROM recipients",
                )
                .bind(id.as_str())
                .bind(sent)
                .execute(&mut *tx)
                .await
                .map_err(unavailable)?;
            }
            Recipient::Agent(recipient) => {
                sqlx::query(
                    "INSERT INTO deliveries(message_id,recipient,state,sent_ms,selection_group)
                     VALUES (?1,?2,'pending',?3,0)",
                )
                .bind(id.as_str())
                .bind(recipient.as_str())
                .bind(sent)
                .execute(&mut *tx)
                .await
                .map_err(unavailable)?;
            }
        }
        tx.commit().await.map_err(unavailable)?;
        Ok(Message {
            id,
            content: input,
            sent_at: since,
        })
    }

    async fn receive(&self, query: Query) -> Result<Vec<Message>, Error> {
        self.register(&query.recipient).await?;
        let since = query.since.map_or(i64::MIN, |time| time.timestamp_millis());
        let rows = sqlx::query(
            "SELECT m.* FROM messages m
             WHERE m.recipient IN (?1,'*') AND m.sent_ms >= ?2
             AND NOT (?3 AND EXISTS (
               SELECT 1 FROM receipts r WHERE r.message_id = m.id
                 AND r.kind = 'read' AND r.recipient = ?1
             ))
             AND (?4 IS NULL OR substr(COALESCE(m.subject,''),1,length(?4)) = ?4)
             ORDER BY m.sent_ms,m.id LIMIT ?5",
        )
        .bind(query.recipient.as_str())
        .bind(since)
        .bind(query.unread_only)
        .bind(query.subject_prefix.as_deref())
        .bind((MAX_RECEIVE_LIMIT + 1) as i64)
        .fetch_all(&self.pool)
        .await
        .map_err(unavailable)?;
        if rows.len() > MAX_RECEIVE_LIMIT {
            return Err(Error::LimitExceeded);
        }
        rows.iter().map(message).collect()
    }

    async fn ack(&self, message_id: &MessageId, by: &AgentId) -> Result<(), Error> {
        let mut tx = self.write().await?;
        record_receipt(&mut tx, message_id, by, "read").await?;
        sqlx::query(
            "UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
             WHERE message_id = ?1 AND recipient = ?2",
        )
        .bind(message_id.as_str())
        .bind(by.as_str())
        .execute(&mut *tx)
        .await
        .map_err(unavailable)?;
        tx.commit().await.map_err(unavailable)
    }

    async fn reads(&self, message_id: &MessageId) -> Result<Vec<Receipt>, Error> {
        let rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT recipient,kind,at FROM receipts WHERE message_id = ?1 ORDER BY recipient,kind",
        )
        .bind(message_id.as_str())
        .fetch_all(&self.pool)
        .await
        .map_err(unavailable)?;
        rows.into_iter()
            .map(|(mut by, kind, at)| {
                if kind == "delivery" {
                    by.push_str(".delivered");
                }
                Ok(Receipt {
                    message_id: message_id.clone(),
                    by,
                    at: at.parse().map_err(|_| Error::CorruptStore)?,
                })
            })
            .collect()
    }

    async fn purge(&self, options: Purge) -> Result<u64, Error> {
        let mut tx = self.write().await?;
        let before = options.before.timestamp_millis();
        if options.include_receipts {
            sqlx::query("DELETE FROM receipts WHERE message_id IN (SELECT id FROM messages WHERE sent_ms < ?1)")
                .bind(before).execute(&mut *tx).await.map_err(unavailable)?;
        }
        let removed = sqlx::query("DELETE FROM messages WHERE sent_ms < ?1")
            .bind(before)
            .execute(&mut *tx)
            .await
            .map_err(unavailable)?
            .rows_affected();
        tx.commit().await.map_err(unavailable)?;
        Ok(removed)
    }
}

async fn record_receipt(
    tx: &mut SqliteConnection,
    message_id: &MessageId,
    recipient: &AgentId,
    kind: &str,
) -> Result<(), Error> {
    sqlx::query("INSERT OR IGNORE INTO receipts(message_id,kind,recipient,at,legacy) VALUES (?1,?2,?3,?4,0)")
        .bind(message_id.as_str()).bind(kind).bind(recipient.as_str()).bind(iso(Utc::now()))
        .execute(tx).await.map_err(unavailable)?;
    Ok(())
}

fn message(row: &SqliteRow) -> Result<Message, Error> {
    let raw_id: String = row.try_get("id").map_err(corrupt)?;
    let sender: String = row.try_get("sender").map_err(corrupt)?;
    let recipient: String = row.try_get("recipient").map_err(corrupt)?;
    let sent_at: &str = row.try_get("sent_at").map_err(corrupt)?;
    Ok(Message {
        id: raw_id.try_into().map_err(|_| Error::CorruptStore)?,
        content: SendInput {
            from: sender.try_into().map_err(|_| Error::CorruptStore)?,
            to: recipient.try_into().map_err(|_| Error::CorruptStore)?,
            subject: row.try_get("subject").map_err(corrupt)?,
            body: row.try_get("body").map_err(corrupt)?,
            thread_id: row.try_get("thread_id").map_err(corrupt)?,
        },
        sent_at: sent_at.parse().map_err(|_| Error::CorruptStore)?,
    })
}

fn iso(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn base36(mut value: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut digits = Vec::new();
    loop {
        digits.push(char::from(DIGITS[(value % 36) as usize]));
        value /= 36;
        if value == 0 {
            break;
        }
    }
    digits.into_iter().rev().collect()
}

fn unavailable(_error: sqlx::Error) -> Error {
    Error::Unavailable
}

fn corrupt(_error: sqlx::Error) -> Error {
    Error::CorruptStore
}
