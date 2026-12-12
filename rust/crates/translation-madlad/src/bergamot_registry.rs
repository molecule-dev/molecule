//! Mozilla Remote Settings model registry, SHA-256 verified downloads, and disk caching
//! for `@molecule/api-ai-translation-bergamot`.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fmt, fs,
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use http::Method;
use molecule_api::http::HttpError;
use molecule_api_http::{
    ServiceClient, accepted, ai_transport::secure_endpoint, body_with_limit, send,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as AsyncMutex;
use url::Url;

/// Firefox's model list (Mozilla Remote Settings collection).
pub const DEFAULT_RECORDS_URL: &str = "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records";

/// Firefox's model file CDN base URL.
pub const DEFAULT_ATTACHMENTS_URL: &str = "https://firefox-settings-attachments.cdn.mozilla.net/";

/// Newest model major version the v0.6.0 Bergamot WASM runtime supports.
pub const MAX_MODEL_MAJOR_VERSION: u32 = 2;

/// Maximum downloadable model/runtime artifact size (128 MiB).
pub const MAX_FILE_BYTES: usize = 128 * 1024 * 1024;

/// Maximum Remote Settings catalog JSON size (4 MiB).
pub const MAX_RECORDS_BYTES: usize = 4 * 1024 * 1024;

const DEFAULT_RECORDS_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const DEFAULT_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

/// One pinned artifact of the Bergamot WASM runtime.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BergamotRuntimeArtifact {
    pub path_or_url: &'static str,
    pub sha256: &'static str,
    pub filename: &'static str,
}

/// Pinned Bergamot v0.6.0 runtime coordinates matching `@molecule/api-ai-translation-bergamot`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BergamotRuntimeSpec {
    pub release: &'static str,
    pub wasm: BergamotRuntimeArtifact,
    pub glue: BergamotRuntimeArtifact,
}

/// Pinned Bergamot runtime metadata (`BERGAMOT_RUNTIME`).
pub const BERGAMOT_RUNTIME: BergamotRuntimeSpec = BergamotRuntimeSpec {
    release: "v0.6.0",
    wasm: BergamotRuntimeArtifact {
        path_or_url: "main-workspace/translations-wasm/05082c31-aee8-4249-9e01-c1865afd7520.wasm",
        sha256: "a3a89d9ad0a4ed8f27bf3e403701b23f5709816f6376438503f2fa5b0182c2dc",
        filename: "bergamot-translator-v0.6.0.wasm",
    },
    glue: BergamotRuntimeArtifact {
        path_or_url: "https://raw.githubusercontent.com/mozilla-firefox/firefox/48d55cf7ec80093903e2ef7f58b61a84a22ef716/toolkit/components/translations/bergamot-translator/bergamot-translator.js",
        sha256: "faff1ef6285b0d26f01787776fd49299dfb756ecb9688aa990c250e66797b47d",
        filename: "bergamot-translator-v0.6.0.js",
    },
};

static HEX_SHA256: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("sha256 regex"));
static TARGET_ATOM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*env\.([A-Za-z0-9_.]+)\s*(==|!=)\s*'([^']*)'\s*$")
        .expect("remote settings filter atom regex")
});
static VERSION_SPEC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([0-9]{1,3})\.([0-9]{1,4})$").expect("version regex"));

static PARTIAL_SEQ: AtomicU64 = AtomicU64::new(0);

/// Typed errors emitted by the Bergamot registry, downloader, and worker engine.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BergamotError {
    InvalidConfig(String),
    InvalidInput(String),
    UnsupportedLanguagePair {
        source: String,
        target: String,
        missing_legs: Vec<String>,
    },
    Registry(String),
    Download {
        status: Option<u16>,
        message: String,
    },
    HashMismatch {
        url: String,
        expected: String,
        actual: String,
    },
    Engine(String),
    Closed,
}

impl BergamotError {
    /// Machine-readable error code matching TS `@molecule/api-ai-translation-bergamot`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidConfig(_) => "INVALID_CONFIGURATION",
            Self::InvalidInput(_) => "INVALID_INPUT",
            Self::UnsupportedLanguagePair { .. } => "UNSUPPORTED_LANGUAGE_PAIR",
            Self::Registry(_) => "REGISTRY_UNAVAILABLE",
            Self::Download { .. } => "DOWNLOAD_FAILED",
            Self::HashMismatch { .. } => "HASH_MISMATCH",
            Self::Engine(_) => "ENGINE_FAILED",
            Self::Closed => "ENGINE_CLOSED",
        }
    }
}

impl fmt::Display for BergamotError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfig(msg) => write!(formatter, "Bergamot configuration error: {msg}"),
            Self::InvalidInput(msg) => write!(formatter, "Bergamot invalid input: {msg}"),
            Self::UnsupportedLanguagePair {
                source,
                target,
                missing_legs,
            } => {
                let detail = if missing_legs.is_empty() {
                    format!("{source}→{target}")
                } else {
                    missing_legs.join(", ")
                };
                write!(
                    formatter,
                    "Bergamot has no model for {source}→{target} (missing: {detail}). Use another translation provider for this language."
                )
            }
            Self::Registry(msg) => write!(formatter, "Bergamot registry error: {msg}"),
            Self::Download {
                status: Some(status),
                message,
            } => write!(formatter, "Bergamot download failed ({status}): {message}"),
            Self::Download {
                status: None,
                message,
            } => write!(formatter, "Bergamot download failed: {message}"),
            Self::HashMismatch {
                url,
                expected,
                actual,
            } => write!(
                formatter,
                "Bergamot download hash mismatch for {url}: expected {expected}, got {actual}"
            ),
            Self::Engine(msg) => write!(formatter, "Bergamot translation failed: {msg}"),
            Self::Closed => formatter.write_str("Bergamot engine is closed"),
        }
    }
}

impl std::error::Error for BergamotError {}

impl From<BergamotError> for HttpError {
    fn from(error: BergamotError) -> Self {
        match error {
            BergamotError::InvalidConfig(_) => Self::InvalidConfiguration,
            BergamotError::InvalidInput(_) | BergamotError::UnsupportedLanguagePair { .. } => {
                Self::InvalidRequest
            }
            BergamotError::Download {
                status: Some(code), ..
            } => Self::Rejected(code),
            BergamotError::HashMismatch { .. } => Self::InvalidResponse,
            BergamotError::Registry(_)
            | BergamotError::Download { status: None, .. }
            | BergamotError::Engine(_)
            | BergamotError::Closed => Self::Unavailable,
        }
    }
}

/// Remote Settings attachment metadata for one model file.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ModelAttachment {
    pub hash: String,
    pub size: u64,
    pub location: String,
}

/// One record of Firefox's Remote Settings `translations-models` collection.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ModelRecord {
    #[serde(default)]
    pub name: String,
    #[serde(rename = "fromLang")]
    pub from_lang: String,
    #[serde(rename = "toLang")]
    pub to_lang: String,
    pub version: String,
    #[serde(rename = "fileType")]
    pub file_type: String,
    #[serde(default)]
    pub filter_expression: Option<String>,
    pub attachment: ModelAttachment,
}

/// Complete file set for one language pair at one released version.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModelSet {
    pub from: String,
    pub to: String,
    pub version: String,
    pub files: BTreeMap<String, ModelRecord>,
}

/// Paths of one model's files on disk, keyed by Bergamot role.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct BergamotModelFiles {
    pub model: PathBuf,
    pub lex: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vocab: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub srcvocab: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trgvocab: Option<PathBuf>,
}

/// One translation model spec handed to a [`crate::bergamot::BergamotEngine`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct BergamotModelSpec {
    pub key: String,
    pub from: String,
    pub to: String,
    pub files: BergamotModelFiles,
}

/// Local paths to the pinned Bergamot WASM binary and JS glue loader.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RuntimeFiles {
    pub wasm_path: PathBuf,
    pub glue_path: PathBuf,
}

/// Evaluates a Remote Settings targeting rule (`filter_expression`) for a desktop Linux
/// release server (`matchesServer`).
pub fn matches_server(expression: Option<&str>) -> bool {
    let Some(expr) = expression.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    expr.split("||").any(|clause| {
        clause.split("&&").all(|atom| {
            let Some(captures) = TARGET_ATOM.captures(atom) else {
                return false;
            };
            let key = &captures[1];
            let op = &captures[2];
            let expected = &captures[3];
            let actual = match key {
                "appinfo.OS" => "Linux",
                "channel" => "release",
                _ => return false,
            };
            if op == "==" {
                actual == expected
            } else {
                actual != expected
            }
        })
    })
}

fn parse_version(version: &str) -> Option<(u32, u32)> {
    let captures = VERSION_SPEC.captures(version)?;
    let major = captures[1].parse::<u32>().ok()?;
    let minor = captures[2].parse::<u32>().ok()?;
    (major > 0 && major <= MAX_MODEL_MAJOR_VERSION).then_some((major, minor))
}

fn safe_location(location: &str) -> bool {
    if location.is_empty()
        || location.starts_with('/')
        || location.contains([':', '?', '#', '%', '\\', '\0', '\r', '\n'])
    {
        return false;
    }
    let parts: Vec<&str> = location.split('/').collect();
    !parts.iter().any(|part| matches!(*part, "" | "." | ".."))
}

fn sanitize_filename(name: &str) -> String {
    let sanitized: String = name
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
        .collect();
    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        "artifact.bin".to_owned()
    } else {
        sanitized
    }
}

/// Picks the newest complete, released model set for `from` -> `to` that applies to a server
/// without mixing files across versions (`selectModelSet`).
pub fn select_model_set(records: &[ModelRecord], from: &str, to: &str) -> Option<ModelSet> {
    let mut by_version: BTreeMap<String, ModelSet> = BTreeMap::new();
    for record in records {
        if record.from_lang != from
            || record.to_lang != to
            || !matches_server(record.filter_expression.as_deref())
        {
            continue;
        }
        if !matches!(
            record.file_type.as_str(),
            "model" | "lex" | "vocab" | "srcvocab" | "trgvocab"
        ) {
            continue;
        }
        if parse_version(&record.version).is_none()
            || !HEX_SHA256.is_match(&record.attachment.hash)
            || record.attachment.size == 0
            || record.attachment.size > MAX_FILE_BYTES as u64
            || !safe_location(&record.attachment.location)
        {
            continue;
        }
        let set = by_version
            .entry(record.version.clone())
            .or_insert_with(|| ModelSet {
                from: from.to_owned(),
                to: to.to_owned(),
                version: record.version.clone(),
                files: BTreeMap::new(),
            });
        set.files
            .entry(record.file_type.clone())
            .or_insert_with(|| record.clone());
    }
    by_version
        .into_values()
        .filter(|set| {
            set.files.contains_key("model")
                && set.files.contains_key("lex")
                && (set.files.contains_key("vocab")
                    || (set.files.contains_key("srcvocab") && set.files.contains_key("trgvocab")))
        })
        .max_by_key(|set| parse_version(&set.version).unwrap_or((0, 0)))
}

/// Every `(from, to)` language pair the catalog has a complete usable model set for (`availablePairs`).
pub fn available_pairs(records: &[ModelRecord]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut pairs = Vec::new();
    for record in records {
        let key = (record.from_lang.clone(), record.to_lang.clone());
        if !seen.insert(key.clone()) {
            continue;
        }
        if select_model_set(records, &key.0, &key.1).is_some() {
            pairs.push(key);
        }
    }
    pairs
}

/// Pure-Rust SHA-256 hex digest (FIPS 180-4) with zero external crate dependencies.
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, delta) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(delta);
        }
    }
    let mut out = String::with_capacity(64);
    for word in h {
        for byte in word.to_be_bytes() {
            use std::fmt::Write;
            let _ = write!(&mut out, "{byte:02x}");
        }
    }
    out
}

/// Abstraction over HTTP GET downloads (matches TS `config.fetch` for tests/proxies).
#[async_trait]
pub trait BergamotFetcher: Send + Sync {
    async fn get(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>, BergamotError>;
}

/// Default bounded HTTPS / loopback-HTTP downloader with redirects disabled.
pub struct HttpBergamotFetcher {
    timeout: Duration,
}

impl Default for HttpBergamotFetcher {
    fn default() -> Self {
        Self {
            timeout: DEFAULT_DOWNLOAD_TIMEOUT,
        }
    }
}

impl HttpBergamotFetcher {
    pub fn new(timeout: Duration) -> Self {
        Self { timeout }
    }
}

#[async_trait]
impl BergamotFetcher for HttpBergamotFetcher {
    async fn get(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>, BergamotError> {
        let parsed = Url::parse(url)
            .map_err(|_| BergamotError::InvalidConfig(format!("invalid download URL: {url}")))?;
        if !secure_endpoint(&parsed)
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(BergamotError::InvalidConfig(format!(
                "refused insecure or malformed download URL: {url}"
            )));
        }
        let client = ServiceClient::new(parsed.as_str(), None, self.timeout).map_err(|_| {
            BergamotError::Download {
                status: None,
                message: url.to_owned(),
            }
        })?;
        let response = send(client.request_endpoint(Method::GET))
            .await
            .map_err(|err| BergamotError::Download {
                status: None,
                message: format!("{url}: {err}"),
            })?;
        let accepted = accepted(response).map_err(|err| match err {
            HttpError::Rejected(status) => BergamotError::Download {
                status: Some(status),
                message: url.to_owned(),
            },
            other => BergamotError::Download {
                status: None,
                message: format!("{url}: {other}"),
            },
        })?;
        body_with_limit(accepted, max_bytes)
            .await
            .map_err(|err| BergamotError::Download {
                status: None,
                message: format!("{url}: {err}"),
            })
    }
}

fn validate_cached_file(path: &Path, expected_sha256: &str, expected_size: Option<u64>) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.file_type().is_file() || meta.len() == 0 || meta.len() > MAX_FILE_BYTES as u64 {
        return false;
    }
    if expected_size.is_some_and(|size| size != meta.len()) {
        return false;
    }
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    sha256_hex(&bytes) == expected_sha256
}

fn write_atomic(dest: &Path, bytes: &[u8]) -> Result<(), BergamotError> {
    let Some(parent) = dest.parent() else {
        return Err(BergamotError::Download {
            status: None,
            message: format!("invalid destination path: {}", dest.display()),
        });
    };
    fs::create_dir_all(parent).map_err(|err| BergamotError::Download {
        status: None,
        message: format!("create dir {}: {err}", parent.display()),
    })?;
    let seq = PARTIAL_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = dest
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("artifact");
    let partial = parent.join(format!(".{file_name}.{}.{seq}.partial", std::process::id()));
    if let Err(err) = fs::write(&partial, bytes) {
        let _ = fs::remove_file(&partial);
        return Err(BergamotError::Download {
            status: None,
            message: format!("write {}: {err}", partial.display()),
        });
    }
    if let Err(err) = fs::rename(&partial, dest) {
        let _ = fs::remove_file(&partial);
        return Err(BergamotError::Download {
            status: None,
            message: format!("rename {}: {err}", dest.display()),
        });
    }
    Ok(())
}

/// Downloads a file once, verifies its SHA-256 (and optional byte length), and atomically moves
/// it into place (`downloadVerified`).
pub async fn download_verified(
    fetcher: &dyn BergamotFetcher,
    url: &str,
    expected_sha256: &str,
    expected_size: Option<u64>,
    dest: &Path,
) -> Result<PathBuf, BergamotError> {
    if !HEX_SHA256.is_match(expected_sha256) {
        return Err(BergamotError::InvalidConfig(format!(
            "invalid expected sha256: {expected_sha256}"
        )));
    }
    if validate_cached_file(dest, expected_sha256, expected_size) {
        return Ok(dest.to_path_buf());
    }
    let bytes = fetcher.get(url, MAX_FILE_BYTES).await?;
    if bytes.is_empty() || expected_size.is_some_and(|size| size != bytes.len() as u64) {
        return Err(BergamotError::HashMismatch {
            url: url.to_owned(),
            expected: expected_sha256.to_owned(),
            actual: sha256_hex(&bytes),
        });
    }
    let actual = sha256_hex(&bytes);
    if actual != expected_sha256 {
        return Err(BergamotError::HashMismatch {
            url: url.to_owned(),
            expected: expected_sha256.to_owned(),
            actual,
        });
    }
    write_atomic(dest, &bytes)?;
    Ok(dest.to_path_buf())
}

/// Options for [`ModelStore`].
#[derive(Clone)]
pub struct ModelStoreOptions {
    pub cache_dir: PathBuf,
    pub records_url: String,
    pub attachments_url: String,
    pub glue_url: String,
    pub records_max_age: Duration,
    pub fetcher: Arc<dyn BergamotFetcher>,
}

impl Default for ModelStoreOptions {
    fn default() -> Self {
        Self {
            cache_dir: default_cache_dir(),
            records_url: DEFAULT_RECORDS_URL.to_owned(),
            attachments_url: DEFAULT_ATTACHMENTS_URL.to_owned(),
            glue_url: BERGAMOT_RUNTIME.glue.path_or_url.to_owned(),
            records_max_age: DEFAULT_RECORDS_MAX_AGE,
            fetcher: Arc::new(HttpBergamotFetcher::default()),
        }
    }
}

pub(crate) fn default_cache_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("BERGAMOT_CACHE_DIR")
        && !dir.trim().is_empty()
    {
        return PathBuf::from(dir);
    }
    if let Ok(xdg) = std::env::var("XDG_CACHE_HOME")
        && !xdg.trim().is_empty()
    {
        return PathBuf::from(xdg).join("molecule").join("bergamot");
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.trim().is_empty()
    {
        return PathBuf::from(home)
            .join(".cache")
            .join("molecule")
            .join("bergamot");
    }
    std::env::temp_dir().join("molecule").join("bergamot")
}

#[derive(Deserialize, Serialize)]
struct RecordsEnvelope {
    data: Vec<ModelRecord>,
}

#[derive(Deserialize, Serialize)]
struct CachedRecordsFile {
    #[serde(rename = "fetchedAt")]
    fetched_at_ms: u64,
    data: Vec<ModelRecord>,
}

struct CachedRecords {
    data: Vec<ModelRecord>,
    loaded_at: SystemTime,
}

/// Remote Settings catalog + SHA-256 verified model/runtime disk cache (`ModelStore`).
pub struct ModelStore {
    options: ModelStoreOptions,
    records_lock: AsyncMutex<()>,
    records_cache: Mutex<Option<CachedRecords>>,
    download_locks: Mutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>,
}

impl ModelStore {
    pub fn new(mut options: ModelStoreOptions) -> Result<Self, BergamotError> {
        if options.cache_dir.as_os_str().is_empty() {
            return Err(BergamotError::InvalidConfig("empty cache_dir".into()));
        }
        let records_url = Url::parse(&options.records_url)
            .map_err(|_| BergamotError::InvalidConfig("invalid records_url".into()))?;
        let attachments_url = Url::parse(&options.attachments_url)
            .map_err(|_| BergamotError::InvalidConfig("invalid attachments_url".into()))?;
        let glue_url = Url::parse(&options.glue_url)
            .map_err(|_| BergamotError::InvalidConfig("invalid glue_url".into()))?;
        for url in [&records_url, &attachments_url, &glue_url] {
            if !secure_endpoint(url)
                || url.query().is_some()
                || url.fragment().is_some()
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Err(BergamotError::InvalidConfig(format!(
                    "refused insecure or malformed URL: {url}"
                )));
            }
        }
        options.attachments_url = format!("{}/", options.attachments_url.trim_end_matches('/'));
        Ok(Self {
            options,
            records_lock: AsyncMutex::new(()),
            records_cache: Mutex::new(None),
            download_locks: Mutex::new(HashMap::new()),
        })
    }

    pub fn cache_dir(&self) -> &Path {
        &self.options.cache_dir
    }

    /// Loads the Remote Settings model list from memory, disk TTL cache, or network
    /// (falling back to a stale on-disk copy on transient network outage).
    pub async fn records(&self) -> Result<Vec<ModelRecord>, BergamotError> {
        if let Some(fresh) = self.fresh_memory_records() {
            return Ok(fresh);
        }
        let _guard = self.records_lock.lock().await;
        if let Some(fresh) = self.fresh_memory_records() {
            return Ok(fresh);
        }
        let disk_path = self.records_cache_path();
        let disk_cached = read_cached_records(&disk_path);
        if let Some((data, fetched_at)) = &disk_cached
            && is_fresh(*fetched_at, self.options.records_max_age)
        {
            self.store_memory_records(data.clone(), *fetched_at);
            return Ok(data.clone());
        }
        match self
            .options
            .fetcher
            .get(&self.options.records_url, MAX_RECORDS_BYTES)
            .await
        {
            Ok(body) => {
                let parsed: RecordsEnvelope = serde_json::from_slice(&body)
                    .map_err(|_| BergamotError::Registry("invalid records JSON".into()))?;
                if parsed.data.is_empty() {
                    return Err(BergamotError::Registry("empty records catalog".into()));
                }
                let now = SystemTime::now();
                let payload = serde_json::to_vec(&CachedRecordsFile {
                    fetched_at_ms: system_time_ms(now),
                    data: parsed.data.clone(),
                })
                .map_err(|err| BergamotError::Registry(err.to_string()))?;
                write_atomic(&disk_path, &payload)
                    .map_err(|err| BergamotError::Registry(err.to_string()))?;
                self.store_memory_records(parsed.data.clone(), now);
                Ok(parsed.data)
            }
            Err(err) => {
                if let Some((stale, _)) = disk_cached {
                    // Stale but usable: catalog outage must not block already-cached pairs.
                    self.store_memory_records(stale.clone(), SystemTime::now());
                    return Ok(stale);
                }
                Err(BergamotError::Registry(format!(
                    "could not load model list from {}: {err}",
                    self.options.records_url
                )))
            }
        }
    }

    /// Downloads (if not already cached and verified) all files of `set`.
    pub async fn ensure_model(&self, set: &ModelSet) -> Result<BergamotModelSpec, BergamotError> {
        let mut paths = BTreeMap::new();
        for (role, record) in &set.files {
            let short_hash = &record.attachment.hash[..16.min(record.attachment.hash.len())];
            let safe_name = sanitize_filename(&record.name);
            let dest = self
                .options
                .cache_dir
                .join("models")
                .join(format!("{}-{}", set.from, set.to))
                .join(&set.version)
                .join(format!("{short_hash}-{safe_name}"));
            let remote = format!(
                "{}{}",
                self.options.attachments_url, record.attachment.location
            );
            let path = self
                .download_locked(
                    &remote,
                    &record.attachment.hash,
                    Some(record.attachment.size),
                    &dest,
                )
                .await?;
            paths.insert(role.clone(), path);
        }
        let model = paths
            .remove("model")
            .ok_or_else(|| BergamotError::Registry("incomplete model set: missing model".into()))?;
        let lex = paths
            .remove("lex")
            .ok_or_else(|| BergamotError::Registry("incomplete model set: missing lex".into()))?;
        let vocab = paths.remove("vocab");
        let srcvocab = paths.remove("srcvocab");
        let trgvocab = paths.remove("trgvocab");
        if vocab.is_none() && !(srcvocab.is_some() && trgvocab.is_some()) {
            return Err(BergamotError::Registry(
                "incomplete model set: missing vocabulary".into(),
            ));
        }
        Ok(BergamotModelSpec {
            key: format!("{}-{}@{}", set.from, set.to, set.version),
            from: set.from.clone(),
            to: set.to.clone(),
            files: BergamotModelFiles {
                model,
                lex,
                vocab,
                srcvocab,
                trgvocab,
            },
        })
    }

    /// Downloads (if not cached and verified) the pinned Bergamot v0.6.0 WASM binary and JS glue.
    pub async fn ensure_runtime(&self) -> Result<RuntimeFiles, BergamotError> {
        let dir = self.options.cache_dir.join("runtime");
        let wasm_url = format!(
            "{}{}",
            self.options.attachments_url, BERGAMOT_RUNTIME.wasm.path_or_url
        );
        let wasm_dest = dir.join(BERGAMOT_RUNTIME.wasm.filename);
        let glue_dest = dir.join(BERGAMOT_RUNTIME.glue.filename);
        let wasm_path = self
            .download_locked(&wasm_url, BERGAMOT_RUNTIME.wasm.sha256, None, &wasm_dest)
            .await?;
        let glue_path = self
            .download_locked(
                &self.options.glue_url,
                BERGAMOT_RUNTIME.glue.sha256,
                None,
                &glue_dest,
            )
            .await?;
        Ok(RuntimeFiles {
            wasm_path,
            glue_path,
        })
    }

    async fn download_locked(
        &self,
        url: &str,
        expected_sha256: &str,
        expected_size: Option<u64>,
        dest: &Path,
    ) -> Result<PathBuf, BergamotError> {
        let lock = {
            let mut map = self.download_locks.lock().expect("bergamot download locks");
            map.entry(dest.to_path_buf())
                .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                .clone()
        };
        let _guard = lock.lock().await;
        download_verified(
            self.options.fetcher.as_ref(),
            url,
            expected_sha256,
            expected_size,
            dest,
        )
        .await
    }

    fn records_cache_path(&self) -> PathBuf {
        let hash = sha256_hex(self.options.records_url.as_bytes());
        self.options
            .cache_dir
            .join(format!("records-{}.json", &hash[..16]))
    }

    fn fresh_memory_records(&self) -> Option<Vec<ModelRecord>> {
        let guard = self.records_cache.lock().expect("bergamot records cache");
        let cached = guard.as_ref()?;
        is_fresh(cached.loaded_at, self.options.records_max_age).then(|| cached.data.clone())
    }

    fn store_memory_records(&self, data: Vec<ModelRecord>, loaded_at: SystemTime) {
        let mut guard = self.records_cache.lock().expect("bergamot records cache");
        *guard = Some(CachedRecords { data, loaded_at });
    }
}

fn read_cached_records(path: &Path) -> Option<(Vec<ModelRecord>, SystemTime)> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_RECORDS_BYTES as u64 {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let parsed: CachedRecordsFile = serde_json::from_slice(&bytes).ok()?;
    if parsed.data.is_empty() {
        return None;
    }
    let fetched_at = UNIX_EPOCH + Duration::from_millis(parsed.fetched_at_ms);
    Some((parsed.data, fetched_at))
}

fn is_fresh(loaded_at: SystemTime, max_age: Duration) -> bool {
    if max_age.is_zero() {
        return false;
    }
    SystemTime::now()
        .duration_since(loaded_at)
        .is_ok_and(|age| age < max_age)
}

fn system_time_ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}
