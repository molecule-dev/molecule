use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs::{self, OpenOptions},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

use fs2::FileExt;
use molecule_api::middleware::validation::is_javascript_whitespace;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::TextError;

use super::{SummarizeInput, SummarizeResult, Summarizer};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedSummary {
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub within_cap: Option<bool>,
}

#[derive(Deserialize, Serialize)]
struct CacheFile {
    #[serde(default)]
    entries: BTreeMap<String, CachedSummary>,
}

/// The summary cache format shared with the TypeScript provider.
pub struct SummaryCache {
    path: PathBuf,
    entries: BTreeMap<String, CachedSummary>,
    pending: BTreeMap<String, CachedSummary>,
}

impl SummaryCache {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, TextError> {
        let path = path.into();
        let entries = read_entries(&path)?;
        Ok(Self {
            path,
            entries,
            pending: BTreeMap::new(),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn get(&self, key: &str) -> Option<&CachedSummary> {
        self.entries.get(key)
    }

    pub fn set(&mut self, key: String, value: CachedSummary) {
        self.pending.insert(key.clone(), value.clone());
        self.entries.insert(key, value);
    }

    pub fn entries(&self) -> &BTreeMap<String, CachedSummary> {
        &self.entries
    }

    /// Saves a complete snapshot and merges concurrent writes from other cache instances.
    pub fn save(&mut self) -> Result<(), TextError> {
        let directory = self
            .path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        fs::create_dir_all(directory).map_err(|_| TextError::Cache)?;
        let mut lock = OsString::from(self.path.file_name().ok_or(TextError::Cache)?);
        lock.push(".lock");
        let lock = open_private(&directory.join(lock), false)?;
        FileExt::lock_exclusive(&lock).map_err(|_| TextError::Cache)?;
        let mut entries = read_entries(&self.path)?;
        entries.extend(self.pending.clone());
        let temporary = directory.join(format!(".rust-summary-cache-{}", Uuid::new_v4()));
        let write = write_cache(&temporary, &self.path, &entries);
        if write.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        write?;
        self.pending.clear();
        self.entries = entries;
        Ok(())
    }
}

fn read_entries(path: &Path) -> Result<BTreeMap<String, CachedSummary>, TextError> {
    match fs::read(path) {
        Ok(data) => Ok(serde_json::from_slice::<CacheFile>(&data)
            .ok()
            .map(|cache| cache.entries)
            .unwrap_or_default()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(_) => Err(TextError::Cache),
    }
}

fn open_private(path: &Path, unique: bool) -> Result<fs::File, TextError> {
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    if unique {
        options.create_new(true);
    } else {
        options.create(true).truncate(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map_err(|_| TextError::Cache)
}

fn write_cache(
    temporary: &Path,
    output: &Path,
    entries: &BTreeMap<String, CachedSummary>,
) -> Result<(), TextError> {
    #[derive(Serialize)]
    struct Snapshot<'a> {
        version: u32,
        entries: &'a BTreeMap<String, CachedSummary>,
    }
    let mut file = open_private(temporary, true)?;
    serde_json::to_writer_pretty(
        &mut file,
        &Snapshot {
            version: 1,
            entries,
        },
    )
    .map_err(|_| TextError::Cache)?;
    file.write_all(b"\n").map_err(|_| TextError::Cache)?;
    file.sync_all().map_err(|_| TextError::Cache)?;
    drop(file);
    fs::rename(temporary, output).map_err(|_| TextError::Cache)
}

pub fn summary_key(input: &SummarizeInput) -> String {
    let text = input
        .text
        .split(is_javascript_whitespace)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let basis = json!([
        text,
        input.max_words,
        input.sentences,
        input.max_length,
        input.format,
        input.focus,
        input.model
    ]);
    format!("{:x}", Sha256::digest(basis.to_string().as_bytes()))
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SummaryOutcome {
    #[serde(flatten)]
    pub result: SummarizeResult,
    pub cached: bool,
    pub key: String,
}

pub async fn summarize_cached(
    input: SummarizeInput,
    cache: &mut SummaryCache,
    summarizer: &dyn Summarizer,
) -> Result<SummaryOutcome, TextError> {
    let key = summary_key(&input);
    if let Some(hit) = cache.get(&key) {
        return Ok(SummaryOutcome {
            result: SummarizeResult {
                summary: hit.summary.clone(),
                usage: None,
                within_cap: hit.within_cap,
                attempts: None,
            },
            cached: true,
            key,
        });
    }
    let result = summarizer.summarize(input).await?;
    if result.within_cap != Some(false) && !result.summary.is_empty() {
        cache.set(
            key.clone(),
            CachedSummary {
                summary: result.summary.clone(),
                within_cap: result.within_cap,
            },
        );
    }
    Ok(SummaryOutcome {
        result,
        cached: false,
        key,
    })
}
