use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    num::NonZeroU64,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
};

use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, NaiveTime, Utc};
use molecule_api::audit::{
    AuditEntry, AuditError, AuditProvider, AuditQuery, AuditRecord, ExportFormat, PaginatedResult,
};
use molecule_api::timestamp::parse_iso_date_with_rollover;
use serde::{Deserialize, Deserializer, de::Error as _};

use crate::{Pagination, export, filtered, make_record};

#[derive(Clone, Debug)]
pub struct FileOptions {
    pub directory: PathBuf,
    pub max_file_size: NonZeroU64,
    pub prefix: String,
}

impl Default for FileOptions {
    fn default() -> Self {
        Self {
            directory: PathBuf::from("./audit-logs"),
            max_file_size: NonZeroU64::new(10_485_760).unwrap(),
            prefix: "audit".to_owned(),
        }
    }
}

#[derive(Clone)]
pub struct FileAudit {
    inner: Arc<Storage>,
}

struct Storage {
    options: FileOptions,
    active: Mutex<Option<(NaiveDate, PathBuf)>>,
}

#[derive(Deserialize)]
struct StoredRecord {
    id: String,
    #[serde(flatten)]
    entry: AuditEntry,
    #[serde(deserialize_with = "read_timestamp")]
    timestamp: DateTime<Utc>,
}

fn read_timestamp<'de, D: Deserializer<'de>>(input: D) -> Result<DateTime<Utc>, D::Error> {
    let text = String::deserialize(input)?;
    let instant = if let Ok(value) = DateTime::parse_from_rfc3339(&text) {
        value.to_utc()
    } else {
        parse_iso_date_with_rollover(&text)
            .map_err(|_| D::Error::custom("invalid audit timestamp"))?
            .and_time(NaiveTime::MIN)
            .and_utc()
    };
    DateTime::from_timestamp_millis(instant.timestamp_millis())
        .ok_or_else(|| D::Error::custom("invalid audit timestamp"))
}

impl FileAudit {
    /// Open a local append-only store in an application-controlled directory.
    pub fn new(options: FileOptions) -> Result<Self, AuditError> {
        let prefix = &options.prefix;
        if !prefix
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
            || prefix.len() > 128
            || !prefix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        {
            return Err(AuditError::InvalidOptions);
        }
        Ok(Self {
            inner: Arc::new(Storage {
                options,
                active: Mutex::new(None),
            }),
        })
    }

    async fn on_disk<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&Storage, &mut Option<(NaiveDate, PathBuf)>) -> Result<T, AuditError>
        + Send
        + 'static,
    ) -> Result<T, AuditError> {
        let inner = Arc::clone(&self.inner);
        tokio::task::spawn_blocking(move || {
            let mut active = inner.active.lock().unwrap_or_else(PoisonError::into_inner);
            operation(&inner, &mut active)
        })
        .await
        .map_err(|_| AuditError::Unavailable)?
    }
}

#[async_trait]
impl AuditProvider for FileAudit {
    async fn log(&self, entry: AuditEntry) -> Result<(), AuditError> {
        let record = make_record(entry);
        let mut bytes = serde_json::to_vec(&record).map_err(|_| AuditError::CorruptRecord)?;
        bytes.push(b'\n');
        self.on_disk(move |storage, active| {
            storage
                .append(active, &record, &bytes)
                .map_err(io_unavailable)
        })
        .await
    }

    async fn query(&self, query: AuditQuery) -> Result<PaginatedResult<AuditRecord>, AuditError> {
        let page = Pagination::from(&query);
        let records = self.on_disk(move |storage, _| storage.read(&query)).await?;
        let total = records.len() as u64;
        let offset = usize::try_from(page.offset()).unwrap_or(usize::MAX);
        let data = records
            .into_iter()
            .skip(offset)
            .take(page.per_page.get() as usize)
            .collect();
        Ok(page.result(data, total))
    }

    async fn export(&self, query: AuditQuery, format: ExportFormat) -> Result<Vec<u8>, AuditError> {
        let records = self.on_disk(move |storage, _| storage.read(&query)).await?;
        export(&records, format)
    }
}

impl Storage {
    fn append(
        &self,
        active: &mut Option<(NaiveDate, PathBuf)>,
        record: &AuditRecord,
        bytes: &[u8],
    ) -> io::Result<()> {
        let date = record.timestamp.date_naive();
        let base = format!("{}-{date}", self.options.prefix);
        let path = active
            .as_ref()
            .filter(|(previous, _)| *previous == date)
            .map_or_else(
                || self.options.directory.join(format!("{base}.ndjson")),
                |(_, path)| path.clone(),
            );
        let (mut file, readable) = match writable(&path, false, true) {
            Ok(file) => (file, true),
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                (writable(&path, false, false)?, false)
            }
            Err(error) => return Err(error),
        };
        let length = file.metadata()?.len();
        let separator = if length == 0 || !readable {
            false
        } else {
            let mut tail = [0];
            file.seek(SeekFrom::End(-1))?;
            file.read_exact(&mut tail)?;
            tail[0] != b'\n'
        };
        if length > 0
            && length.saturating_add(bytes.len() as u64 + u64::from(separator))
                > self.options.max_file_size.get()
        {
            let timestamp = Utc::now().timestamp_millis();
            for suffix in 0..100u32 {
                let name = if suffix == 0 {
                    format!("{base}-{timestamp}.ndjson")
                } else {
                    format!("{base}-{timestamp}-{suffix}.ndjson")
                };
                let path = self.options.directory.join(name);
                match writable(&path, true, false) {
                    Ok(mut rotated) => {
                        rotated.write_all(bytes)?;
                        *active = Some((date, path));
                        return Ok(());
                    }
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error),
                }
            }
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        if separator {
            let mut record = Vec::with_capacity(bytes.len() + 1);
            record.push(b'\n');
            record.extend_from_slice(bytes);
            file.write_all(&record)?;
        } else {
            file.write_all(bytes)?;
        }
        *active = Some((date, path));
        Ok(())
    }

    fn read(&self, query: &AuditQuery) -> Result<Vec<AuditRecord>, AuditError> {
        let directory = match fs::read_dir(&self.options.directory) {
            Ok(directory) => directory,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(_) => return Err(AuditError::Unavailable),
        };
        let prefix = format!("{}-", self.options.prefix);
        let mut records = Vec::new();
        for candidate in directory.flatten() {
            let name = candidate.file_name();
            if !name
                .to_str()
                .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".ndjson"))
                || !candidate.file_type().is_ok_and(|kind| kind.is_file())
            {
                continue;
            }
            let mut options = OpenOptions::new();
            options.read(true);
            no_follow(&mut options);
            let Ok(file) = options.open(candidate.path()) else {
                continue;
            };
            for line in BufReader::new(file).split(b'\n').map_while(Result::ok) {
                let Ok(StoredRecord {
                    id,
                    entry,
                    timestamp,
                }) = serde_json::from_slice(&line)
                else {
                    continue;
                };
                let record = AuditRecord {
                    id,
                    entry,
                    timestamp,
                };
                if matches(&record, query) {
                    records.push(record);
                }
            }
        }
        records.sort_by(|a, b| {
            b.timestamp
                .timestamp_millis()
                .cmp(&a.timestamp.timestamp_millis())
                .then_with(|| b.id.encode_utf16().cmp(a.id.encode_utf16()))
        });
        Ok(records)
    }
}

fn writable(path: &Path, new_file: bool, readable: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options
        .read(readable)
        .append(true)
        .create(!new_file)
        .create_new(new_file);
    no_follow(&mut options);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

#[cfg(unix)]
fn no_follow(options: &mut OpenOptions) {
    use std::os::unix::fs::OpenOptionsExt;
    options.custom_flags(libc::O_NOFOLLOW);
}

#[cfg(not(unix))]
fn no_follow(_options: &mut OpenOptions) {}

fn matches(record: &AuditRecord, query: &AuditQuery) -> bool {
    let entry = &record.entry;
    let timestamp = record.timestamp.timestamp_millis();
    filtered(query.actor.as_deref()).is_none_or(|value| entry.actor == value)
        && filtered(query.action.as_deref()).is_none_or(|value| entry.action == value)
        && filtered(query.resource.as_deref()).is_none_or(|value| entry.resource == value)
        && filtered(query.resource_id.as_deref())
            .is_none_or(|value| entry.resource_id.as_deref() == Some(value))
        && query
            .start_date
            .is_none_or(|start| timestamp >= start.timestamp_millis())
        && query
            .end_date
            .is_none_or(|end| timestamp <= end.timestamp_millis())
}

fn io_unavailable(_: io::Error) -> AuditError {
    AuditError::Unavailable
}
