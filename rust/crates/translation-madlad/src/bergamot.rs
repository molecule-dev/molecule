//! Bergamot translation routing with direct models, an English pivot, Mozilla Remote
//! Settings catalog caching, and a pooled Node WASM worker bridge.

#[path = "bergamot_registry.rs"]
pub mod registry;

use std::{
    collections::{BTreeSet, HashSet},
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use http::Method;
use molecule_api::{
    ai_translation::{
        LanguageType, SupportedLanguage, TranslateParams, TranslatedText, TranslationResult,
        TranslationUsage, Translator, language_name,
    },
    http::HttpError,
};
use molecule_api_http::{ServiceClient, accepted, json, send};
use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex as AsyncMutex, OnceCell};
use url::Url;

pub use registry::{
    BERGAMOT_RUNTIME, BergamotError, BergamotFetcher, BergamotModelFiles, BergamotModelSpec,
    BergamotRuntimeArtifact, BergamotRuntimeSpec, DEFAULT_ATTACHMENTS_URL, DEFAULT_RECORDS_URL,
    HttpBergamotFetcher, MAX_FILE_BYTES, MAX_MODEL_MAJOR_VERSION, MAX_RECORDS_BYTES,
    ModelAttachment, ModelRecord, ModelSet, ModelStore, ModelStoreOptions, RuntimeFiles,
    available_pairs, download_verified, matches_server, select_model_set, sha256_hex,
};

use crate::{
    MAX_REQUEST_BYTES, MAX_REQUEST_TEXTS,
    protect::{MARKER_FORMS, Marker, Pieces, js_whitespace, pattern},
};

const PIVOT: &str = "en";
const MAX_ENGINE_LINE_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_MAX_LOADED_PAIRS: usize = 4;
const NODE_ENGINE_SCRIPT: &str = include_str!("bergamot_engine.mjs");
const JS_NON_NEWLINE_SPACE: &str = r"[\t\x0b\x0c\r\u{0020}\u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

static HTML_MARKER: LazyLock<Marker> = LazyLock::new(|| {
    Marker::new(
        "html",
        "<x id=\"",
        "\"></x>",
        r#"<x\s+id="([0-9]+)"\s*></x>"#,
    )
});

static HTML_TAG_SPACED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"({JS_NON_NEWLINE_SPACE}*)<x\s+id="([0-9]+)"\s*></x>({JS_NON_NEWLINE_SPACE}*)"#
    ))
    .expect("bergamot spaced html marker regex")
});

static ENTITY_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);").expect("html entity regex")
});

static NO_SPACE_SCRIPT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}\u{3000}-\u{303f}\u{ff00}-\u{ffef}]")
        .expect("no-space script regex")
});

static LETTER_OR_NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]").expect("letter or number regex"));

/// One protected occurrence and the spacing around it in the source text.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProtectedSpan {
    pub text: String,
    pub space_before: bool,
    pub space_after: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
pub struct LanguagePair {
    pub from: String,
    pub to: String,
}

#[derive(Deserialize)]
struct ModelList {
    pairs: Vec<LanguagePair>,
}

#[derive(Serialize)]
struct TranslationRequest<'a> {
    route: &'a [LanguagePair],
    texts: &'a [String],
    html: bool,
}

#[derive(Deserialize)]
struct TranslationReply {
    translations: Vec<String>,
}

pub struct Bergamot {
    client: ServiceClient,
    pairs: OnceCell<HashSet<LanguagePair>>,
    characters: AtomicU64,
}

impl Bergamot {
    pub fn new(endpoint: &str, timeout: Duration) -> Result<Self, HttpError> {
        let endpoint = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !matches!(
            endpoint.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]")
        ) || !matches!(endpoint.scheme(), "https" | "http")
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(endpoint.as_str(), None, timeout)?;
        Ok(Self {
            client,
            pairs: OnceCell::new(),
            characters: AtomicU64::new(0),
        })
    }

    async fn pairs(&self) -> Result<&HashSet<LanguagePair>, HttpError> {
        self.pairs
            .get_or_try_init(|| async {
                let reply = accepted(send(self.client.request(Method::GET, &["models"])?).await?)?;
                let list: ModelList = json(reply).await?;
                if list.pairs.is_empty()
                    || list.pairs.len() > 4096
                    || list
                        .pairs
                        .iter()
                        .any(|pair| !proper_code(&pair.from) || !proper_code(&pair.to))
                {
                    return Err(HttpError::InvalidResponse);
                }
                Ok(list.pairs.into_iter().collect())
            })
            .await
    }

    async fn route(&self, source: &str, target: &str) -> Result<Vec<LanguagePair>, HttpError> {
        let model = |from: &str, to: &str| LanguagePair {
            from: from.into(),
            to: to.into(),
        };
        let direct = model(source, target);
        let available = self.pairs().await?;
        if available.contains(&direct) {
            return Ok(vec![direct]);
        }
        let via = [model(source, PIVOT), model(PIVOT, target)];
        if via.iter().all(|leg| available.contains(leg)) {
            Ok(via.into())
        } else {
            Err(HttpError::InvalidRequest)
        }
    }

    async fn batch(
        &self,
        route: &[LanguagePair],
        texts: &[String],
        html: bool,
    ) -> Result<Vec<String>, HttpError> {
        let request = self
            .client
            .request(Method::POST, &["translate"])?
            .json(&TranslationRequest { route, texts, html });
        let response = accepted(send(request).await?)?;
        let data: TranslationReply = json(response).await?;
        if data.translations.len() != texts.len() {
            return Err(HttpError::InvalidResponse);
        }
        Ok(data.translations)
    }
}

#[async_trait]
impl Translator for Bergamot {
    fn name(&self) -> &'static str {
        "bergamot"
    }

    async fn translate(&self, params: &TranslateParams) -> Result<TranslationResult, HttpError> {
        let texts = params.text.as_slice();
        if texts.is_empty() {
            return Ok(TranslationResult::default());
        }
        let bytes = texts
            .iter()
            .map(String::len)
            .fold(0usize, usize::saturating_add);
        if texts.len() > MAX_REQUEST_TEXTS
            || bytes > MAX_REQUEST_BYTES
            || params.protect.len() > MAX_REQUEST_TEXTS
            || params.protect.iter().any(|token| token.len() > 4096)
        {
            return Err(HttpError::InvalidRequest);
        }
        let source = language_code(params.source_lang.as_deref().unwrap_or(PIVOT));
        let target = language_code(&params.target_lang);
        if !proper_code(&source) || !proper_code(&target) {
            return Err(HttpError::InvalidRequest);
        }
        let total = texts
            .iter()
            .map(|text| text.encode_utf16().count() as u64)
            .sum::<u64>();
        self.characters.fetch_add(total, Ordering::Relaxed);
        let translated = if source == target {
            texts.to_vec()
        } else {
            let route = self.route(&source, &target).await?;
            let matcher = pattern(&params.protect).map_err(|_| HttpError::InvalidRequest)?;
            let pieces = texts
                .iter()
                .map(|text| Pieces::split(text, matcher.as_ref()))
                .collect::<Vec<_>>();
            let markup = params.tag_handling.is_some();
            let mut result = vec![None; texts.len()];
            if !markup {
                let masked = pieces
                    .iter()
                    .map(|piece| MARKER_FORMS[2].mask(piece))
                    .collect::<Vec<_>>();
                for (index, translation) in
                    self.batch(&route, &masked, false).await?.iter().enumerate()
                {
                    result[index] = MARKER_FORMS[2].restore(translation, &pieces[index]);
                }
            }
            let missing = result
                .iter()
                .enumerate()
                .filter_map(|(index, item)| item.is_none().then_some(index))
                .collect::<Vec<_>>();
            if !missing.is_empty() {
                let masked = missing
                    .iter()
                    .map(|index| html_mask(&pieces[*index], markup))
                    .collect::<Vec<_>>();
                let output = self.batch(&route, &masked, true).await?;
                for (index, translation) in missing.into_iter().zip(output) {
                    if !HTML_MARKER.intact(&translation, &pieces[index]) {
                        continue;
                    }
                    let spans = find_protected_with_pattern(&texts[index], matcher.as_ref());
                    result[index] = Some(unmask_html(&translation, &spans, &texts[index], markup));
                }
            }
            result
                .into_iter()
                .collect::<Option<Vec<_>>>()
                .ok_or(HttpError::InvalidResponse)?
        };
        Ok(TranslationResult {
            translations: translated
                .into_iter()
                .map(|text| TranslatedText {
                    text,
                    detected_source_lang: source.clone(),
                })
                .collect(),
        })
    }

    async fn supported_languages(
        &self,
        language_type: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, HttpError> {
        let side = language_type.unwrap_or(LanguageType::Source);
        let mut codes = BTreeSet::from([PIVOT]);
        for pair in self.pairs().await? {
            match side {
                LanguageType::Source if pair.to == PIVOT => {
                    codes.insert(&pair.from);
                }
                LanguageType::Target if pair.from == PIVOT => {
                    codes.insert(&pair.to);
                }
                _ => {}
            }
        }
        Ok(codes
            .into_iter()
            .map(|language| SupportedLanguage {
                language: language.into(),
                name: language_name(language).into(),
                supports_formality: None,
            })
            .collect())
    }

    async fn usage(&self) -> Result<TranslationUsage, HttpError> {
        Ok(TranslationUsage {
            character_count: self.characters.load(Ordering::Relaxed),
            character_limit: None,
        })
    }
}

pub fn language_code(code: &str) -> String {
    let lower = code.trim().to_ascii_lowercase().replace('_', "-");
    let mut segments = lower.split('-');
    match segments.next().unwrap_or_default() {
        "zh" => {
            if segments.any(|segment| matches!(segment, "hant" | "tw" | "hk" | "mo")) {
                "zh-Hant".into()
            } else {
                "zh-Hans".into()
            }
        }
        "no" => "nb".into(),
        "iw" => "he".into(),
        "in" => "id".into(),
        "tl" => "fil".into(),
        base => base.into(),
    }
}

fn proper_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= 12
        && code
            .bytes()
            .all(|byte| byte.is_ascii_alphabetic() || byte == b'-')
}

/// Escape the HTML-significant characters of plain text (`&`, `<`, `>`).
pub fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Decode named and numeric HTML character entities back to plain text in a single pass.
pub fn decode_entities(value: &str) -> String {
    ENTITY_PATTERN
        .replace_all(value, |captures: &Captures<'_>| {
            let full = &captures[0];
            let entity = &captures[1];
            if let Some(rest) = entity.strip_prefix('#') {
                let parsed =
                    if let Some(hex) = rest.strip_prefix('x').or_else(|| rest.strip_prefix('X')) {
                        u32::from_str_radix(hex, 16).ok()
                    } else {
                        rest.parse::<u32>().ok()
                    };
                parsed
                    .and_then(char::from_u32)
                    .map(|ch| ch.to_string())
                    .unwrap_or_else(|| full.to_owned())
            } else {
                match entity.to_ascii_lowercase().as_str() {
                    "amp" => "&",
                    "lt" => "<",
                    "gt" => ">",
                    "quot" => "\"",
                    "apos" => "'",
                    "nbsp" => "\u{00a0}",
                    _ => full,
                }
                .to_owned()
            }
        })
        .into_owned()
}

/// Find every protected occurrence in `text` along with its surrounding spacing.
pub fn find_protected(text: &str, protect: &[String]) -> Result<Vec<ProtectedSpan>, regex::Error> {
    let matcher = pattern(protect)?;
    Ok(find_protected_with_pattern(text, matcher.as_ref()))
}

fn find_protected_with_pattern(text: &str, matcher: Option<&Regex>) -> Vec<ProtectedSpan> {
    let Some(matcher) = matcher else {
        return Vec::new();
    };
    matcher
        .find_iter(text)
        .map(|found| {
            let space_before = text[..found.start()]
                .chars()
                .next_back()
                .is_some_and(js_whitespace);
            let space_after = text[found.end()..]
                .chars()
                .next()
                .is_some_and(js_whitespace);
            ProtectedSpan {
                text: found.as_str().to_owned(),
                space_before,
                space_after,
            }
        })
        .collect()
}

/// Restore `<x id="N"></x>` placeholders and rebuild spacing around them from `source`.
pub fn unmask_html(
    translated: &str,
    spans: &[ProtectedSpan],
    source: &str,
    caller_markup: bool,
) -> String {
    let decoded = if caller_markup {
        translated.to_owned()
    } else {
        decode_entities(translated)
    };
    let mut restored = String::with_capacity(decoded.len());
    let mut last = 0;
    for captures in HTML_TAG_SPACED.captures_iter(&decoded) {
        let full = captures.get(0).expect("full match");
        restored.push_str(&decoded[last..full.start()]);
        let before = captures.get(1).map_or("", |m| m.as_str());
        let index = captures
            .get(2)
            .and_then(|m| m.as_str().parse::<usize>().ok());
        let after = captures.get(3).map_or("", |m| m.as_str());
        if let Some(span) = index.and_then(|i| spans.get(i)) {
            let prev = decoded[..full.start()].chars().next_back();
            let next = decoded[full.end()..].chars().next();
            let prev_str = prev.map(|ch| ch.to_string());
            let next_str = next.map(|ch| ch.to_string());
            let space_before = prev_str.as_deref().is_some_and(|ch| {
                !NO_SPACE_SCRIPT.is_match(ch) && (!before.is_empty() || span.space_before)
            });
            let space_after = next_str.as_deref().is_some_and(|ch| {
                !NO_SPACE_SCRIPT.is_match(ch)
                    && (!after.is_empty() || (span.space_after && LETTER_OR_NUMBER.is_match(ch)))
            });
            if space_before {
                restored.push(' ');
            }
            restored.push_str(&span.text);
            if space_after {
                restored.push(' ');
            }
        } else {
            restored.push_str(full.as_str());
        }
        last = full.end();
    }
    restored.push_str(&decoded[last..]);
    if !source.chars().next().is_some_and(js_whitespace) {
        restored = restored.trim_start_matches(js_whitespace).to_owned();
    }
    if !source.chars().next_back().is_some_and(js_whitespace) {
        restored = restored.trim_end_matches(js_whitespace).to_owned();
    }
    restored
}

fn html_mask(pieces: &Pieces<'_>, already_markup: bool) -> String {
    if already_markup {
        return HTML_MARKER.mask(pieces);
    }
    let mut result = String::new();
    for (index, text) in pieces.segments().iter().enumerate() {
        if index > 0 {
            result.push_str(&format!("<x id=\"{}\"></x>", index - 1));
        }
        result.push_str(&escape_html(text));
    }
    result
}

/// Alias matching `@molecule/api-ai-translation-bergamot`'s `toBergamotLanguage`.
pub fn to_bergamot_language(code: &str) -> String {
    language_code(code)
}

/// One batch sent to a [`BergamotEngine`] (`BergamotRequest`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct BergamotRequest {
    pub models: Vec<BergamotModelSpec>,
    pub texts: Vec<String>,
    pub html: bool,
}

/// Execution backend that runs Bergamot models (`BergamotEngine`).
#[async_trait]
pub trait BergamotEngine: Send + Sync {
    async fn translate(&self, request: BergamotRequest) -> Result<Vec<String>, BergamotError>;
    async fn close(&self) -> Result<(), BergamotError>;
}

/// Configuration for [`NodeBergamotEngine`] (`WorkerEngineOptions`).
#[derive(Clone)]
pub struct WorkerEngineOptions {
    pub store: Arc<ModelStore>,
    pub local_runtime: Option<RuntimeFiles>,
    pub workers: usize,
    pub max_loaded_routes: usize,
    pub node_binary: PathBuf,
}

#[derive(Serialize)]
struct WorkerInitMessage<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    wasm: &'a PathBuf,
    glue: &'a PathBuf,
    models: &'a [BergamotModelSpec],
}

#[derive(Serialize)]
struct WorkerTranslateMessage<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    texts: &'a [String],
    html: bool,
}

#[derive(Deserialize)]
struct WorkerReply {
    #[serde(default)]
    ready: bool,
    #[serde(default)]
    texts: Option<Vec<String>>,
    #[serde(default)]
    error: Option<String>,
}

struct NodeWorkerProcess {
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    child: Child,
}

impl NodeWorkerProcess {
    fn spawn(
        node_binary: &PathBuf,
        runtime: &RuntimeFiles,
        models: &[BergamotModelSpec],
    ) -> Result<Self, BergamotError> {
        let mut cmd = Command::new(node_binary);
        cmd.args(["--input-type=module", "-e", NODE_ENGINE_SCRIPT])
            .env_clear()
            .env("LANG", "C")
            .env("NO_COLOR", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(path) = std::env::var_os("PATH") {
            cmd.env("PATH", path);
        }
        let mut child = cmd
            .spawn()
            .map_err(|err| BergamotError::Engine(format!("failed to spawn node worker: {err}")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| BergamotError::Engine("node worker missing stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| BergamotError::Engine("node worker missing stdout".into()))?;
        let mut process = Self {
            stdin: Some(stdin),
            stdout: BufReader::new(stdout),
            child,
        };
        let init = WorkerInitMessage {
            kind: "init",
            wasm: &runtime.wasm_path,
            glue: &runtime.glue_path,
            models,
        };
        let reply = process.round_trip(&init)?;
        if let Some(error) = reply.error {
            return Err(BergamotError::Engine(error));
        }
        if !reply.ready {
            return Err(BergamotError::Engine(
                "node worker did not acknowledge initialization".into(),
            ));
        }
        Ok(process)
    }

    fn translate(&mut self, texts: &[String], html: bool) -> Result<Vec<String>, BergamotError> {
        let message = WorkerTranslateMessage {
            kind: "translate",
            texts,
            html,
        };
        let reply = self.round_trip(&message)?;
        if let Some(error) = reply.error {
            return Err(BergamotError::Engine(error));
        }
        let out = reply
            .texts
            .ok_or_else(|| BergamotError::Engine("node worker omitted translated texts".into()))?;
        if out.len() != texts.len() {
            return Err(BergamotError::Engine(format!(
                "node worker returned {} translations for {} inputs",
                out.len(),
                texts.len()
            )));
        }
        Ok(out)
    }

    fn round_trip<T: Serialize>(&mut self, payload: &T) -> Result<WorkerReply, BergamotError> {
        let mut encoded =
            serde_json::to_vec(payload).map_err(|err| BergamotError::Engine(err.to_string()))?;
        if encoded.len() > MAX_ENGINE_LINE_BYTES {
            return Err(BergamotError::InvalidInput(
                "translation batch exceeds worker transport limit".into(),
            ));
        }
        encoded.push(b'\n');
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| BergamotError::Engine("node worker stdin closed".into()))?;
        stdin
            .write_all(&encoded)
            .and_then(|()| stdin.flush())
            .map_err(|err| BergamotError::Engine(format!("write to node worker failed: {err}")))?;
        let line = read_bounded_line(&mut self.stdout, MAX_ENGINE_LINE_BYTES)?;
        serde_json::from_slice(&line)
            .map_err(|err| BergamotError::Engine(format!("invalid node worker response: {err}")))
    }

    fn shutdown(&mut self) {
        if let Some(mut stdin) = self.stdin.take() {
            let _ = stdin.write_all(b"{\"type\":\"close\"}\n");
            let _ = stdin.flush();
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for NodeWorkerProcess {
    fn drop(&mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn read_bounded_line(
    reader: &mut BufReader<ChildStdout>,
    limit: usize,
) -> Result<Vec<u8>, BergamotError> {
    let mut line = Vec::new();
    let mut limited = reader.take(limit as u64 + 1);
    let read = limited
        .read_until(b'\n', &mut line)
        .map_err(|err| BergamotError::Engine(format!("read from node worker failed: {err}")))?;
    if read == 0 {
        return Err(BergamotError::Engine(
            "node worker closed stdout unexpectedly".into(),
        ));
    }
    if line.len() > limit {
        return Err(BergamotError::Engine(
            "node worker output exceeded 16 MiB limit".into(),
        ));
    }
    while matches!(line.last(), Some(b'\n' | b'\r')) {
        line.pop();
    }
    Ok(line)
}

struct WorkerSlot {
    models: Vec<BergamotModelSpec>,
    in_flight: AtomicUsize,
    process: AsyncMutex<Option<NodeWorkerProcess>>,
}

struct InFlightGuard(Arc<WorkerSlot>);

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.0.in_flight.fetch_sub(1, Ordering::Release);
    }
}

struct RouteEntry {
    key: String,
    workers: Vec<Arc<WorkerSlot>>,
}

struct RouteTable {
    entries: Vec<RouteEntry>,
    closed: bool,
}

/// Persistent route-pooled Node WASM worker bridge matching TS `createWorkerEngine`.
///
/// Each route keeps up to `workers` persistent Node child processes loaded with the route's
/// 1 (direct) or 2 (pivot) Bergamot models. Batches are split across the route's workers,
/// least-recently-used idle routes beyond `max_loaded_routes` are shut down, and crashed
/// workers are automatically replaced on the next request.
pub struct NodeBergamotEngine {
    options: WorkerEngineOptions,
    runtime: OnceCell<RuntimeFiles>,
    routes: AsyncMutex<RouteTable>,
}

impl NodeBergamotEngine {
    pub fn new(options: WorkerEngineOptions) -> Result<Self, BergamotError> {
        if options.workers == 0 || options.max_loaded_routes == 0 {
            return Err(BergamotError::InvalidConfig(
                "workers and max_loaded_routes must be >= 1".into(),
            ));
        }
        Ok(Self {
            options,
            runtime: OnceCell::new(),
            routes: AsyncMutex::new(RouteTable {
                entries: Vec::new(),
                closed: false,
            }),
        })
    }

    /// Number of language routes currently cached in this engine's LRU pool.
    pub async fn active_route_count(&self) -> usize {
        self.routes.lock().await.entries.len()
    }

    async fn ensure_runtime(&self) -> Result<RuntimeFiles, BergamotError> {
        if let Some(local) = &self.options.local_runtime {
            return Ok(local.clone());
        }
        self.runtime
            .get_or_try_init(|| async { self.options.store.ensure_runtime().await })
            .await
            .cloned()
    }

    async fn workers_for_route(
        &self,
        models: &[BergamotModelSpec],
    ) -> Result<(Vec<Arc<WorkerSlot>>, Vec<Arc<WorkerSlot>>), BergamotError> {
        let key = models
            .iter()
            .map(|model| model.key.as_str())
            .collect::<Vec<_>>()
            .join(">");
        let mut table = self.routes.lock().await;
        if table.closed {
            return Err(BergamotError::Closed);
        }
        if let Some(pos) = table.entries.iter().position(|entry| entry.key == key) {
            let entry = table.entries.remove(pos);
            table.entries.push(entry);
        } else {
            let workers = (0..self.options.workers)
                .map(|_| {
                    Arc::new(WorkerSlot {
                        models: models.to_vec(),
                        in_flight: AtomicUsize::new(0),
                        process: AsyncMutex::new(None),
                    })
                })
                .collect();
            table.entries.push(RouteEntry { key, workers });
        }
        let selected = table
            .entries
            .last()
            .expect("route entry just pushed")
            .workers
            .clone();
        let mut evicted = Vec::new();
        let mut idx = 0;
        while table.entries.len() > self.options.max_loaded_routes && idx + 1 < table.entries.len()
        {
            let idle = table.entries[idx]
                .workers
                .iter()
                .all(|slot| slot.in_flight.load(Ordering::Acquire) == 0);
            if idle {
                let removed = table.entries.remove(idx);
                evicted.extend(removed.workers);
            } else {
                idx += 1;
            }
        }
        Ok((selected, evicted))
    }

    async fn run_on_slot(
        slot: Arc<WorkerSlot>,
        node_binary: PathBuf,
        runtime: RuntimeFiles,
        texts: Vec<String>,
        html: bool,
    ) -> Result<Vec<String>, BergamotError> {
        slot.in_flight.fetch_add(1, Ordering::AcqRel);
        let _guard = InFlightGuard(Arc::clone(&slot));
        let mut process_guard = slot.process.lock().await;
        let existing = process_guard.take();
        let models = slot.models.clone();
        let (returned_process, outcome) = tokio::task::spawn_blocking(move || {
            let mut proc = match existing {
                Some(proc) => proc,
                None => match NodeWorkerProcess::spawn(&node_binary, &runtime, &models) {
                    Ok(proc) => proc,
                    Err(err) => return (None, Err(err)),
                },
            };
            match proc.translate(&texts, html) {
                Ok(out) => (Some(proc), Ok(out)),
                Err(err) => {
                    proc.shutdown();
                    (None, Err(err))
                }
            }
        })
        .await
        .map_err(|err| BergamotError::Engine(format!("worker task failed: {err}")))?;
        *process_guard = returned_process;
        outcome
    }

    async fn shutdown_slots(slots: Vec<Arc<WorkerSlot>>) {
        for slot in slots {
            let mut guard = slot.process.lock().await;
            if let Some(mut process) = guard.take() {
                let _ = tokio::task::spawn_blocking(move || process.shutdown()).await;
            }
        }
    }
}

#[async_trait]
impl BergamotEngine for NodeBergamotEngine {
    async fn translate(&self, request: BergamotRequest) -> Result<Vec<String>, BergamotError> {
        if request.texts.is_empty() {
            return Ok(Vec::new());
        }
        if request.models.is_empty() || request.models.len() > 2 {
            return Err(BergamotError::InvalidInput(format!(
                "Bergamot takes one or two models, got {}",
                request.models.len()
            )));
        }
        let runtime = self.ensure_runtime().await?;
        let (workers, evicted) = self.workers_for_route(&request.models).await?;
        if !evicted.is_empty() {
            Self::shutdown_slots(evicted).await;
        }
        if workers.len() == 1 || request.texts.len() == 1 {
            let slot = workers
                .iter()
                .min_by_key(|slot| slot.in_flight.load(Ordering::Acquire))
                .cloned()
                .expect("at least one worker");
            return Self::run_on_slot(
                slot,
                self.options.node_binary.clone(),
                runtime,
                request.texts,
                request.html,
            )
            .await;
        }
        let chunk_size = request.texts.len().div_ceil(workers.len());
        let mut handles = Vec::new();
        for (idx, chunk) in request.texts.chunks(chunk_size).enumerate() {
            let slot = Arc::clone(&workers[idx % workers.len()]);
            let node_binary = self.options.node_binary.clone();
            let runtime = runtime.clone();
            let texts = chunk.to_vec();
            let html = request.html;
            handles.push(tokio::spawn(async move {
                Self::run_on_slot(slot, node_binary, runtime, texts, html).await
            }));
        }
        let mut combined = Vec::with_capacity(request.texts.len());
        for handle in handles {
            let part = handle
                .await
                .map_err(|err| BergamotError::Engine(format!("worker join failed: {err}")))??;
            combined.extend(part);
        }
        Ok(combined)
    }

    async fn close(&self) -> Result<(), BergamotError> {
        let slots = {
            let mut table = self.routes.lock().await;
            table.closed = true;
            table
                .entries
                .drain(..)
                .flat_map(|entry| entry.workers)
                .collect::<Vec<_>>()
        };
        Self::shutdown_slots(slots).await;
        Ok(())
    }
}

/// Configuration for [`BergamotProvider`] matching TS `BergamotConfig`.
#[derive(Clone, Default)]
pub struct BergamotConfig {
    pub cache_dir: Option<PathBuf>,
    pub workers: Option<usize>,
    pub max_loaded_pairs: Option<usize>,
    pub records_url: Option<String>,
    pub attachments_url: Option<String>,
    pub glue_url: Option<String>,
    pub records_max_age: Option<Duration>,
    pub wasm_path: Option<PathBuf>,
    pub glue_path: Option<PathBuf>,
    pub engine: Option<Arc<dyn BergamotEngine>>,
    pub fetcher: Option<Arc<dyn BergamotFetcher>>,
    pub node_binary: Option<PathBuf>,
}

/// Full local Firefox Translations (Bergamot) provider backed by [`ModelStore`] and
/// [`BergamotEngine`] (`NodeBergamotEngine` by default).
pub struct BergamotProvider {
    store: Arc<ModelStore>,
    engine: Arc<dyn BergamotEngine>,
    characters: AtomicU64,
    closed: AtomicBool,
}

/// Create a [`BergamotProvider`] matching TS `createProvider(config)`.
pub fn create_provider(config: BergamotConfig) -> Result<BergamotProvider, BergamotError> {
    BergamotProvider::new(config)
}

impl BergamotProvider {
    pub fn new(config: BergamotConfig) -> Result<Self, BergamotError> {
        if config.wasm_path.is_some() != config.glue_path.is_some() {
            return Err(BergamotError::InvalidConfig(
                "wasm_path and glue_path must either both be set or both be omitted".into(),
            ));
        }
        let local_runtime = match (config.wasm_path, config.glue_path) {
            (Some(wasm_path), Some(glue_path)) => {
                if !wasm_path.is_absolute() || !glue_path.is_absolute() {
                    return Err(BergamotError::InvalidConfig(
                        "wasm_path and glue_path must be absolute paths".into(),
                    ));
                }
                if !wasm_path.is_file() || !glue_path.is_file() {
                    return Err(BergamotError::InvalidConfig(
                        "wasm_path and glue_path must point to existing files".into(),
                    ));
                }
                Some(RuntimeFiles {
                    wasm_path,
                    glue_path,
                })
            }
            _ => None,
        };
        let workers = match config.workers {
            Some(0) => {
                return Err(BergamotError::InvalidConfig("workers must be >= 1".into()));
            }
            Some(n) => n,
            None => std::env::var("BERGAMOT_WORKERS")
                .ok()
                .and_then(|v| v.trim().parse::<usize>().ok())
                .filter(|&n| n >= 1)
                .unwrap_or(1),
        };
        let max_loaded_routes = match config.max_loaded_pairs {
            Some(0) => {
                return Err(BergamotError::InvalidConfig(
                    "max_loaded_pairs must be >= 1".into(),
                ));
            }
            Some(n) => n,
            None => DEFAULT_MAX_LOADED_PAIRS,
        };
        let mut store_options = ModelStoreOptions::default();
        if let Some(cache_dir) = config.cache_dir {
            store_options.cache_dir = cache_dir;
        }
        if let Some(records_url) = config.records_url {
            store_options.records_url = records_url;
        }
        if let Some(attachments_url) = config.attachments_url {
            store_options.attachments_url = attachments_url;
        }
        if let Some(glue_url) = config.glue_url {
            store_options.glue_url = glue_url;
        }
        if let Some(records_max_age) = config.records_max_age {
            store_options.records_max_age = records_max_age;
        }
        if let Some(fetcher) = config.fetcher {
            store_options.fetcher = fetcher;
        }
        let store = Arc::new(ModelStore::new(store_options)?);
        let engine: Arc<dyn BergamotEngine> = match config.engine {
            Some(engine) => engine,
            None => Arc::new(NodeBergamotEngine::new(WorkerEngineOptions {
                store: Arc::clone(&store),
                local_runtime,
                workers,
                max_loaded_routes,
                node_binary: config.node_binary.unwrap_or_else(|| PathBuf::from("node")),
            })?),
        };
        Ok(Self {
            store,
            engine,
            characters: AtomicU64::new(0),
            closed: AtomicBool::new(false),
        })
    }

    pub fn store(&self) -> &Arc<ModelStore> {
        &self.store
    }

    pub async fn close(&self) -> Result<(), BergamotError> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        self.engine.close().await
    }

    pub fn usage_detailed(&self) -> TranslationUsage {
        TranslationUsage {
            character_count: self.characters.load(Ordering::Relaxed),
            character_limit: None,
        }
    }

    async fn route(
        &self,
        source: &str,
        target: &str,
    ) -> Result<Vec<BergamotModelSpec>, BergamotError> {
        let records = self.store.records().await?;
        if let Some(direct) = select_model_set(&records, source, target) {
            return Ok(vec![self.store.ensure_model(&direct).await?]);
        }
        let first = (source != PIVOT).then(|| select_model_set(&records, source, PIVOT));
        let second = (target != PIVOT).then(|| select_model_set(&records, PIVOT, target));
        let mut missing_legs = Vec::new();
        if source != PIVOT && matches!(first, Some(None)) {
            missing_legs.push(format!("{source}→{PIVOT}"));
        }
        if target != PIVOT && matches!(second, Some(None)) {
            missing_legs.push(format!("{PIVOT}→{target}"));
        }
        let sets: Vec<ModelSet> = first
            .flatten()
            .into_iter()
            .chain(second.flatten())
            .collect();
        if !missing_legs.is_empty() || sets.is_empty() {
            return Err(BergamotError::UnsupportedLanguagePair {
                source: source.to_owned(),
                target: target.to_owned(),
                missing_legs,
            });
        }
        let mut models = Vec::with_capacity(sets.len());
        for set in &sets {
            models.push(self.store.ensure_model(set).await?);
        }
        Ok(models)
    }

    /// Translate texts with full typed [`BergamotError`] diagnostics (including
    /// `UNSUPPORTED_LANGUAGE_PAIR`).
    pub async fn translate_detailed(
        &self,
        params: &TranslateParams,
    ) -> Result<TranslationResult, BergamotError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(BergamotError::Closed);
        }
        let texts = params.text.as_slice();
        if texts.is_empty() {
            return Ok(TranslationResult::default());
        }
        let bytes = texts
            .iter()
            .map(String::len)
            .fold(0usize, usize::saturating_add);
        if texts.len() > MAX_REQUEST_TEXTS
            || bytes > MAX_REQUEST_BYTES
            || params.protect.len() > MAX_REQUEST_TEXTS
            || params.protect.iter().any(|token| token.len() > 4096)
        {
            return Err(BergamotError::InvalidInput(
                "translation request exceeds payload bounds".into(),
            ));
        }
        let source = language_code(params.source_lang.as_deref().unwrap_or(PIVOT));
        let target = language_code(&params.target_lang);
        if !proper_code(&source) || !proper_code(&target) {
            return Err(BergamotError::InvalidInput(format!(
                "invalid language code: {source} -> {target}"
            )));
        }
        let total = texts
            .iter()
            .map(|text| text.encode_utf16().count() as u64)
            .sum::<u64>();
        self.characters.fetch_add(total, Ordering::Relaxed);
        if source == target {
            return Ok(TranslationResult {
                translations: texts
                    .iter()
                    .map(|text| TranslatedText {
                        text: text.clone(),
                        detected_source_lang: source.clone(),
                    })
                    .collect(),
            });
        }
        let models = self.route(&source, &target).await?;
        let matcher = pattern(&params.protect)
            .map_err(|err| BergamotError::InvalidInput(format!("invalid protect token: {err}")))?;
        let pieces: Vec<_> = texts
            .iter()
            .map(|text| Pieces::split(text, matcher.as_ref()))
            .collect();
        let markup = params.tag_handling.is_some();
        let mut result = vec![None; texts.len()];
        if !markup {
            let masked: Vec<String> = pieces
                .iter()
                .map(|piece| MARKER_FORMS[2].mask(piece))
                .collect();
            let output = self
                .engine
                .translate(BergamotRequest {
                    models: models.clone(),
                    texts: masked,
                    html: false,
                })
                .await?;
            if output.len() != texts.len() {
                return Err(BergamotError::Engine(
                    "engine returned mismatched translation count".into(),
                ));
            }
            for (index, translation) in output.iter().enumerate() {
                result[index] = MARKER_FORMS[2].restore(translation, &pieces[index]);
            }
        }
        let missing: Vec<usize> = result
            .iter()
            .enumerate()
            .filter_map(|(index, item)| item.is_none().then_some(index))
            .collect();
        if !missing.is_empty() {
            let masked: Vec<String> = missing
                .iter()
                .map(|&index| html_mask(&pieces[index], markup))
                .collect();
            let output = self
                .engine
                .translate(BergamotRequest {
                    models,
                    texts: masked,
                    html: true,
                })
                .await?;
            if output.len() != missing.len() {
                return Err(BergamotError::Engine(
                    "engine returned mismatched HTML fallback count".into(),
                ));
            }
            for (index, translation) in missing.into_iter().zip(output) {
                let spans = find_protected_with_pattern(&texts[index], matcher.as_ref());
                result[index] = Some(unmask_html(&translation, &spans, &texts[index], markup));
            }
        }
        let translations = result
            .into_iter()
            .map(|item| {
                Ok(TranslatedText {
                    text: item.ok_or_else(|| {
                        BergamotError::Engine("incomplete translation batch".into())
                    })?,
                    detected_source_lang: source.clone(),
                })
            })
            .collect::<Result<Vec<_>, BergamotError>>()?;
        Ok(TranslationResult { translations })
    }

    pub async fn supported_languages_detailed(
        &self,
        language_type: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, BergamotError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(BergamotError::Closed);
        }
        let side = language_type.unwrap_or(LanguageType::Source);
        let records = self.store.records().await?;
        let pairs = available_pairs(&records);
        let mut codes = BTreeSet::from([PIVOT.to_owned()]);
        for (from, to) in pairs {
            if !proper_code(&from) || !proper_code(&to) {
                continue;
            }
            match side {
                LanguageType::Source if to == PIVOT => {
                    codes.insert(from);
                }
                LanguageType::Target if from == PIVOT => {
                    codes.insert(to);
                }
                _ => {}
            }
        }
        Ok(codes
            .into_iter()
            .map(|language| {
                let name = language_name(&language).to_owned();
                SupportedLanguage {
                    language,
                    name,
                    supports_formality: None,
                }
            })
            .collect())
    }
}

#[async_trait]
impl Translator for BergamotProvider {
    fn name(&self) -> &'static str {
        "bergamot"
    }

    async fn translate(&self, params: &TranslateParams) -> Result<TranslationResult, HttpError> {
        self.translate_detailed(params).await.map_err(Into::into)
    }

    async fn supported_languages(
        &self,
        language_type: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, HttpError> {
        self.supported_languages_detailed(language_type)
            .await
            .map_err(Into::into)
    }

    async fn usage(&self) -> Result<TranslationUsage, HttpError> {
        Ok(self.usage_detailed())
    }
}
