//! One-time import of the JSON mailbox layout written by the original file bond.

use std::{
    ffi::OsStr,
    fs::{self, DirBuilder, DirEntry},
    io,
    path::{Component, Path, PathBuf},
    time::{Duration, SystemTime},
};

#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;

use molecule_api::paracrine::{AgentId, BROADCAST, Error, Message, MessageId, Recipient};
use serde_json::Value;
use sqlx::SqliteConnection;
use tokio::sync::mpsc::{self, Sender};

use crate::{delivery::register, iso, unavailable};

const QUARANTINE: &str = "legacy-unreadable";
const RECENT_WRITE: Duration = Duration::from_secs(60);
const EPOCH: &str = "1970-01-01T00:00:00.000Z";

enum LegacyEntry {
    Recipient(AgentId),
    Message(Message),
    Read(LegacyRead),
    Unreadable(PathBuf),
}

struct LegacyRead {
    id: MessageId,
    reader: AgentId,
    at: Option<String>,
}

/// Read and import while the caller holds SQLite's startup write transaction.
pub(super) async fn import(tx: &mut SqliteConnection, root: PathBuf) -> Result<(), Error> {
    let already_migrated: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM migration WHERE key = 'legacy-complete')")
            .fetch_one(&mut *tx)
            .await
            .map_err(unavailable)?;
    if already_migrated {
        return Ok(());
    }
    let (sender, mut entries) = mpsc::channel(32);
    let scan = tokio::task::spawn_blocking(move || collect(&root, &sender));
    while let Some(entry) = entries.recv().await {
        match entry {
            LegacyEntry::Recipient(recipient) => register(tx, &recipient).await?,
            LegacyEntry::Message(message) => import_message(tx, message).await?,
            LegacyEntry::Read(read) => import_read(tx, read).await?,
            LegacyEntry::Unreadable(path) => record_unreadable(tx, &path).await?,
        }
    }
    scan.await
        .map_err(|_| Error::Unavailable)?
        .map_err(|error| match error.kind() {
            io::ErrorKind::InvalidData => Error::CorruptStore,
            _ => Error::Unavailable,
        })?;

    sqlx::query("INSERT INTO migration(key, value) VALUES ('legacy-complete', 'done')")
        .execute(tx)
        .await
        .map_err(unavailable)?;
    Ok(())
}

async fn record_unreadable(tx: &mut SqliteConnection, path: &Path) -> Result<(), Error> {
    let original = path
        .strip_prefix(QUARANTINE)
        .map_err(|_| Error::CorruptStore)?;
    sqlx::query("INSERT OR IGNORE INTO legacy_unreadable(path, original_path) VALUES (?1, ?2)")
        .bind(path.to_string_lossy().as_ref())
        .bind(original.to_string_lossy().as_ref())
        .execute(tx)
        .await
        .map_err(unavailable)?;
    Ok(())
}

async fn import_message(tx: &mut SqliteConnection, message: Message) -> Result<(), Error> {
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO messages(id,sender,recipient,subject,body,sent_at,sent_ms,thread_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
    )
    .bind(message.id.as_str())
    .bind(message.content.from.as_str())
    .bind(message.content.to.as_str())
    .bind(message.content.subject)
    .bind(message.content.body)
    .bind(iso(message.sent_at))
    .bind(message.sent_at.timestamp_millis())
    .bind(message.content.thread_id)
    .execute(&mut *tx)
    .await
    .map_err(unavailable)?;
    if inserted.rows_affected() == 0 {
        return Ok(());
    }
    match message.content.to {
        Recipient::Agent(recipient) => sqlx::query(
            "INSERT OR IGNORE INTO deliveries(message_id,recipient,state,sent_ms,selection_group)
             VALUES (?1,?2,'pending',?3,0)",
        )
        .bind(message.id.as_str())
        .bind(recipient.as_str())
        .bind(message.sent_at.timestamp_millis())
        .execute(&mut *tx)
        .await,
        Recipient::Broadcast => sqlx::query(
            "INSERT OR IGNORE INTO deliveries(message_id,recipient,state,sent_ms,selection_group)
             SELECT ?1,id,'pending',?2,1 FROM recipients",
        )
        .bind(message.id.as_str())
        .bind(message.sent_at.timestamp_millis())
        .execute(&mut *tx)
        .await,
    }
    .map_err(unavailable)?;
    sqlx::query(
        "UPDATE deliveries SET state='acknowledged', claim_token=NULL, claimed_at=NULL
         WHERE message_id=?1 AND state='pending' AND EXISTS (
             SELECT 1 FROM receipts r WHERE r.message_id=?1 AND r.recipient=deliveries.recipient
         )",
    )
    .bind(message.id.as_str())
    .execute(tx)
    .await
    .map_err(unavailable)?;
    Ok(())
}

async fn import_read(tx: &mut SqliteConnection, read: LegacyRead) -> Result<(), Error> {
    sqlx::query(
        "INSERT OR IGNORE INTO receipts(message_id,kind,recipient,at,legacy)
         VALUES (?1,'read',?2,COALESCE(?3,(SELECT sent_at FROM messages WHERE id=?1),?4),1)",
    )
    .bind(read.id.as_str())
    .bind(read.reader.as_str())
    .bind(read.at)
    .bind(EPOCH)
    .execute(&mut *tx)
    .await
    .map_err(unavailable)?;
    sqlx::query(
        "UPDATE deliveries SET state='acknowledged', claim_token=NULL, claimed_at=NULL
         WHERE message_id=?1 AND recipient=?2",
    )
    .bind(read.id.as_str())
    .bind(read.reader.as_str())
    .execute(tx)
    .await
    .map_err(unavailable)?;
    Ok(())
}

fn collect(root: &Path, sender: &Sender<LegacyEntry>) -> io::Result<()> {
    let mut archived = vec![PathBuf::from(QUARANTINE)];
    while let Some(directory) = archived.pop() {
        for entry in entries(&root.join(&directory))? {
            let path = directory.join(entry.file_name());
            let kind = entry.file_type()?;
            if kind.is_dir() {
                archived.push(path);
            } else if kind.is_file() {
                emit(sender, LegacyEntry::Unreadable(path))?;
            }
        }
    }
    for entry in entries(&root.join("pending"))? {
        if !entry.file_type()?.is_dir() {
            continue;
        }
        if let Some(recipient) = flat_name(&entry).and_then(|name| name.try_into().ok()) {
            emit(sender, LegacyEntry::Recipient(recipient))?;
        }
    }
    for mailbox in entries(&root.join("messages"))? {
        let Some(name) = flat_name(&mailbox) else {
            continue;
        };
        if !mailbox.file_type()?.is_dir()
            || (name != BROADCAST && AgentId::try_from(name.clone()).is_err())
        {
            continue;
        }
        let directory = Path::new("messages").join(&name);
        for entry in json_entries(&mailbox.path())? {
            let path = directory.join(entry.file_name());
            let Some(value) = legacy_json(root, &path, sender)? else {
                continue;
            };
            if let Some(message) = legacy_message(value, &name) {
                emit(sender, LegacyEntry::Message(message))?;
            }
        }
    }
    for directory in entries(&root.join("reads"))? {
        let Some(id) = flat_name(&directory).and_then(|value| MessageId::try_from(value).ok())
        else {
            continue;
        };
        if !directory.file_type()?.is_dir() {
            continue;
        }
        let relative = Path::new("reads").join(id.as_str());
        for entry in json_entries(&directory.path())? {
            let file = entry.file_name();
            let reader = Path::new(&file)
                .file_stem()
                .and_then(OsStr::to_str)
                .and_then(|name| AgentId::try_from(name.to_owned()).ok());
            let value = legacy_json(root, &relative.join(file), sender)?;
            let (Some(reader), Some(value)) = (reader, value) else {
                continue;
            };
            let at = value
                .get("at")
                .and_then(Value::as_str)
                .filter(|at| chrono::DateTime::parse_from_rfc3339(at).is_ok())
                .map(str::to_owned);
            emit(
                sender,
                LegacyEntry::Read(LegacyRead {
                    id: id.clone(),
                    reader,
                    at,
                }),
            )?;
        }
    }
    Ok(())
}

fn emit(sender: &Sender<LegacyEntry>, entry: LegacyEntry) -> io::Result<()> {
    sender
        .blocking_send(entry)
        .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
}

fn legacy_message(value: Value, mailbox: &str) -> Option<Message> {
    let valid_fields = ["subject", "threadId"]
        .iter()
        .all(|key| value.get(key).is_none_or(Value::is_string));
    let valid_timestamp = value
        .get("sentAt")
        .and_then(Value::as_str)
        .is_some_and(|date| date.len() <= 32);
    if !valid_fields || !valid_timestamp {
        return None;
    }
    serde_json::from_value::<Message>(value)
        .ok()
        .filter(|message| message.content.to.as_str() == mailbox)
}

fn flat_name(entry: &DirEntry) -> Option<String> {
    entry.file_name().into_string().ok()
}

fn entries(directory: &Path) -> io::Result<Vec<DirEntry>> {
    match directory.symlink_metadata() {
        Ok(metadata) if metadata.is_dir() => {
            let mut entries = fs::read_dir(directory)?.collect::<io::Result<Vec<_>>>()?;
            entries.sort_by_key(DirEntry::file_name);
            Ok(entries)
        }
        Ok(_) => Err(io::Error::from(io::ErrorKind::InvalidData)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

fn json_entries(directory: &Path) -> io::Result<Vec<DirEntry>> {
    entries(directory)?
        .into_iter()
        .filter_map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_file() && entry.path().extension() == Some(OsStr::new("json")) => {
                Some(Ok(entry))
            }
            Ok(_) => None,
            Err(error) => Some(Err(error)),
        })
        .collect()
}

fn legacy_json(
    root: &Path,
    relative: &Path,
    sender: &Sender<LegacyEntry>,
) -> io::Result<Option<Value>> {
    let source = root.join(relative);
    let bytes = fs::read(&source)?;
    if let Ok(parsed) = serde_json::from_slice(&bytes) {
        return Ok(Some(parsed));
    }
    let age = SystemTime::now()
        .duration_since(source.metadata()?.modified()?)
        .unwrap_or_default();
    if age < RECENT_WRITE {
        return Err(io::Error::from(io::ErrorKind::InvalidData));
    }

    let retained = Path::new(QUARANTINE).join(relative);
    let parent = retained.parent().ok_or(io::ErrorKind::InvalidData)?;
    make_directories(root, parent)?;
    let destination = root.join(&retained);
    match fs::hard_link(&source, &destination) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if !destination.symlink_metadata()?.is_file() || fs::read(&destination)? != bytes {
                return Err(io::Error::from(io::ErrorKind::InvalidData));
            }
        }
        Err(error) => return Err(error),
    }
    fs::remove_file(source)?;
    emit(sender, LegacyEntry::Unreadable(retained))?;
    Ok(None)
}

fn make_directories(root: &Path, relative: &Path) -> io::Result<()> {
    let mut directory = root.to_path_buf();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        };
        directory.push(name);
        let mut builder = DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);
        match builder.recursive(false).create(&directory) {
            Ok(()) => {}
            Err(error)
                if error.kind() == io::ErrorKind::AlreadyExists
                    && directory.symlink_metadata()?.is_dir() => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}
