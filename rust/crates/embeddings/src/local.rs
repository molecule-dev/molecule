//! Local text and EmbeddingGemma providers over an isolated inference worker.

use std::{num::NonZeroUsize, str::FromStr, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    embeddings::{
        Batch, Content, Embedder, InputType, Media, MediaSource, Modality, Options, Task, Usage,
    },
    http::HttpError,
    vector::Embedding,
};
use molecule_api_http::ServiceClient;
use serde::{Deserialize, Serialize};
use tokio::{
    sync::{Mutex, OnceCell},
    time::timeout,
};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::{Result, add, post};

pub const LOCAL_MODEL: &str = "Xenova/bge-small-en-v1.5";
pub const EMBEDDINGGEMMA_MODEL: &str = "onnx-community/embeddinggemma-2-ONNX";
pub const EMBEDDINGGEMMA_DEFAULT_MODEL: &str = EMBEDDINGGEMMA_MODEL;
pub const MATRYOSHKA_DIMENSIONS: &[usize] = &[768, 512, 256, 128];
pub const AUDIO_SAMPLE_RATE: u32 = 16_000;
const DEFAULT_LOCAL_BATCH_SIZE: usize = 32;
const DEFAULT_GEMMA_BATCH_SIZE: usize = 16;
const DEFAULT_LOCAL_TIMEOUT_MS: u64 = 300_000;
const MAX_LOCAL_TIMEOUT_MS: u64 = 2_147_483_647;
const MAX_MEDIA_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Pooling {
    #[default]
    Cls,
    Mean,
    None,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmbeddingGemmaDtype {
    Fp32,
    Fp16,
    #[default]
    Q8,
    Q4,
    Q4f16,
}

impl FromStr for EmbeddingGemmaDtype {
    type Err = HttpError;

    fn from_str(value: &str) -> Result<Self> {
        match value {
            "fp32" => Ok(Self::Fp32),
            "fp16" => Ok(Self::Fp16),
            "q8" => Ok(Self::Q8),
            "q4" => Ok(Self::Q4),
            "q4f16" => Ok(Self::Q4f16),
            _ => Err(HttpError::InvalidConfiguration),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmbeddingGemmaDevice {
    #[default]
    Cpu,
    Webgpu,
    Wasm,
}

impl FromStr for EmbeddingGemmaDevice {
    type Err = HttpError;

    fn from_str(value: &str) -> Result<Self> {
        match value {
            "cpu" => Ok(Self::Cpu),
            "webgpu" => Ok(Self::Webgpu),
            "wasm" => Ok(Self::Wasm),
            _ => Err(HttpError::InvalidConfiguration),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    pub model: String,
    pub pooling: Pooling,
    pub normalize: bool,
    pub batch_size: NonZeroUsize,
    pub request_timeout: Duration,
    pub inference_threads: NonZeroUsize,
    pub cache_dir: Option<String>,
    pub local_model_path: Option<String>,
    pub allow_remote_models: Option<bool>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            model: LOCAL_MODEL.into(),
            pooling: Pooling::Cls,
            normalize: true,
            batch_size: NonZeroUsize::new(DEFAULT_LOCAL_BATCH_SIZE).unwrap(),
            request_timeout: Duration::from_millis(DEFAULT_LOCAL_TIMEOUT_MS),
            inference_threads: NonZeroUsize::new(1).unwrap(),
            cache_dir: None,
            local_model_path: None,
            allow_remote_models: None,
        }
    }
}

impl Config {
    pub fn effective_allow_remote_models(&self) -> bool {
        match self.allow_remote_models {
            Some(allow) => allow,
            None => self.local_model_path.as_deref().is_none_or(str::is_empty),
        }
    }

    pub fn from_env() -> Self {
        Self::from_env_with(|key| std::env::var(key).ok())
    }

    pub fn from_env_with<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let mut config = Self::default();
        if let Some(model) = lookup("MOL_EMBEDDINGS_LOCAL_MODEL") {
            config.model = model;
        }
        config.local_model_path = lookup("MOL_EMBEDDINGS_LOCAL_MODEL_PATH");
        config.cache_dir = lookup("MOL_EMBEDDINGS_LOCAL_CACHE_DIR");
        let batch_size = parse_positive_int(
            lookup("MOL_EMBEDDINGS_LOCAL_BATCH_SIZE").as_deref(),
            DEFAULT_LOCAL_BATCH_SIZE,
        );
        config.batch_size = NonZeroUsize::new(batch_size).unwrap();
        let threads = parse_positive_int(lookup("MOL_EMBEDDINGS_LOCAL_THREADS").as_deref(), 1);
        config.inference_threads = NonZeroUsize::new(threads).unwrap();
        let timeout_ms = parse_positive_u64(
            lookup("MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS").as_deref(),
            DEFAULT_LOCAL_TIMEOUT_MS,
        )
        .min(MAX_LOCAL_TIMEOUT_MS);
        config.request_timeout = Duration::from_millis(timeout_ms);
        config
    }
}

fn parse_positive_int(raw: Option<&str>, fallback: usize) -> usize {
    raw.and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value.floor().clamp(1.0, usize::MAX as f64) as usize)
        .unwrap_or(fallback)
}

fn parse_positive_u64(raw: Option<&str>, fallback: u64) -> u64 {
    raw.and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value.floor().clamp(1.0, u64::MAX as f64) as u64)
        .unwrap_or(fallback)
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InferenceOptions<'a> {
    pub model: &'a str,
    pub pooling: Pooling,
    pub normalize: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inference_threads: Option<NonZeroUsize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_dir: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_model_path: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_remote_models: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dtype: Option<EmbeddingGemmaDtype>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<EmbeddingGemmaDevice>,
}

#[derive(Default)]
pub struct Input<'a> {
    pub text: Option<&'a str>,
    pub image: Option<&'a Media>,
    pub audio: Option<&'a Media>,
}

/// An inference worker owns loading, execution, and shutdown of the selected model.
#[async_trait]
pub trait Inference: Send + Sync {
    async fn infer(
        &self,
        inputs: &[Input<'_>],
        options: InferenceOptions<'_>,
    ) -> Result<Vec<Embedding>>;

    async fn close(&self) {}
}

/// A local worker accessed over the loopback interface. Requests carry inline media.
pub struct InferenceHttp(ServiceClient);

impl InferenceHttp {
    pub fn new(endpoint: &str, timeout: Duration) -> Result<Self> {
        let endpoint = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !matches!(
            endpoint.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]")
        ) || !matches!(endpoint.scheme(), "http" | "https")
        {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self(ServiceClient::new(endpoint.as_str(), None, timeout)?))
    }
}

#[derive(Serialize)]
struct WireMedia<'a> {
    #[serde(rename = "mimeType")]
    mime_type: &'a str,
    data: String,
}

#[derive(Serialize)]
struct WireInput<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<WireMedia<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio: Option<WireMedia<'a>>,
}

#[derive(Serialize)]
struct WireRequest<'a> {
    #[serde(flatten)]
    options: InferenceOptions<'a>,
    inputs: Vec<WireInput<'a>>,
}

#[derive(Deserialize)]
struct WireReply {
    embeddings: Vec<Embedding>,
}

#[async_trait]
impl Inference for InferenceHttp {
    async fn infer(
        &self,
        inputs: &[Input<'_>],
        options: InferenceOptions<'_>,
    ) -> Result<Vec<Embedding>> {
        let inputs = inputs
            .iter()
            .map(|input| {
                Ok(WireInput {
                    text: input.text,
                    image: input.image.map(wire_media).transpose()?,
                    audio: input.audio.map(wire_media).transpose()?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let response: WireReply = post(
            &self.0,
            &["embed"],
            &WireRequest { options, inputs },
            &[],
            None,
        )
        .await?;
        Ok(response.embeddings)
    }
}

fn wire_media(media: &Media) -> Result<WireMedia<'_>> {
    let MediaSource::Bytes(bytes) = &media.source else {
        return Err(HttpError::InvalidRequest);
    };
    if bytes.is_empty() || bytes.len() > MAX_MEDIA_BYTES {
        return Err(HttpError::InvalidRequest);
    }
    Ok(WireMedia {
        mime_type: &media.mime_type,
        data: STANDARD.encode(bytes),
    })
}

pub struct Local {
    worker: Arc<dyn Inference>,
    config: Config,
    queue: Mutex<()>,
    cancellation: CancellationToken,
    closed: OnceCell<()>,
}

impl Local {
    pub fn new(worker: Arc<dyn Inference>, config: Config) -> Result<Self> {
        if config.model.trim().is_empty() || config.request_timeout.is_zero() {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self {
            worker,
            config,
            queue: Mutex::new(()),
            cancellation: CancellationToken::new(),
            closed: OnceCell::new(),
        })
    }

    pub async fn close(&self) {
        self.closed
            .get_or_init(|| async {
                self.cancellation.cancel();
                let _idle = self.queue.lock().await;
                self.worker.close().await;
            })
            .await;
    }

    async fn infer(&self, inputs: &[Input<'_>]) -> Result<Vec<Embedding>> {
        self.infer_with_backend(inputs, None, None).await
    }

    async fn infer_with_backend(
        &self,
        inputs: &[Input<'_>],
        dtype: Option<EmbeddingGemmaDtype>,
        device: Option<EmbeddingGemmaDevice>,
    ) -> Result<Vec<Embedding>> {
        let deadline = self.config.request_timeout;
        let allow_remote = if self.config.allow_remote_models.is_some()
            || self
                .config
                .local_model_path
                .as_deref()
                .is_some_and(|path| !path.is_empty())
        {
            Some(self.config.effective_allow_remote_models())
        } else {
            None
        };
        let work = async {
            let _slot = self.queue.lock().await;
            if self.cancellation.is_cancelled() {
                return Err(HttpError::Unavailable);
            }
            self.worker
                .infer(
                    inputs,
                    InferenceOptions {
                        model: &self.config.model,
                        pooling: self.config.pooling,
                        normalize: self.config.normalize,
                        inference_threads: (self.config.inference_threads.get() != 1)
                            .then_some(self.config.inference_threads),
                        cache_dir: self
                            .config
                            .cache_dir
                            .as_deref()
                            .filter(|value| !value.is_empty()),
                        local_model_path: self
                            .config
                            .local_model_path
                            .as_deref()
                            .filter(|value| !value.is_empty()),
                        allow_remote_models: allow_remote,
                        dtype,
                        device,
                    },
                )
                .await
        };
        tokio::select! {
            biased;
            _=self.cancellation.cancelled()=>Err(HttpError::Unavailable),
            result=timeout(deadline,work)=>result.map_err(|_|HttpError::TimedOut)?,
        }
    }

    fn empty(&self) -> Batch {
        Batch {
            embeddings: Vec::new(),
            model: self.config.model.clone(),
            usage: Usage::default(),
        }
    }
}

#[async_trait]
impl Embedder for Local {
    fn name(&self) -> &'static str {
        "local"
    }

    async fn embed(&self, texts: &[String], _options: Options) -> Result<Batch> {
        let mut batch = self.empty();
        for slice in texts.chunks(self.config.batch_size.get()) {
            let input = slice
                .iter()
                .map(|text| Input {
                    text: Some(text),
                    ..Input::default()
                })
                .collect::<Vec<_>>();
            add(
                &mut batch,
                self.infer(&input).await?,
                input.len(),
                None,
                0,
                0,
            )?;
        }
        Ok(batch)
    }
}

pub struct GemmaConfig {
    pub worker: Config,
    pub dimensions: NonZeroUsize,
    pub task: Task,
    pub apply_prefixes: bool,
    pub modalities: &'static [Modality],
    pub dtype: EmbeddingGemmaDtype,
    pub device: EmbeddingGemmaDevice,
}

impl Default for GemmaConfig {
    fn default() -> Self {
        Self {
            worker: Config {
                model: EMBEDDINGGEMMA_MODEL.into(),
                pooling: Pooling::None,
                batch_size: NonZeroUsize::new(DEFAULT_GEMMA_BATCH_SIZE).unwrap(),
                ..Config::default()
            },
            dimensions: NonZeroUsize::new(768).unwrap(),
            task: Task::Search,
            apply_prefixes: true,
            modalities: &[Modality::Text],
            dtype: EmbeddingGemmaDtype::Q8,
            device: EmbeddingGemmaDevice::Cpu,
        }
    }
}

impl GemmaConfig {
    pub fn from_env() -> Result<Self> {
        Self::from_env_with(|key| std::env::var(key).ok())
    }

    pub fn from_env_with<F>(lookup: F) -> Result<Self>
    where
        F: Fn(&str) -> Option<String>,
    {
        let mut config = Self::default();
        if let Some(model) = lookup("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL") {
            config.worker.model = model;
        }
        if let Some(dtype) = lookup("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DTYPE") {
            config.dtype = EmbeddingGemmaDtype::from_str(&dtype)?;
        }
        if let Some(device) = lookup("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DEVICE") {
            config.device = EmbeddingGemmaDevice::from_str(&device)?;
        }
        if let Some(raw_modalities) = lookup("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES") {
            let mut parsed = Vec::new();
            for entry in raw_modalities
                .split(',')
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                let modality = match entry {
                    "text" => Modality::Text,
                    "image" => Modality::Image,
                    "audio" => Modality::Audio,
                    _ => return Err(HttpError::InvalidConfiguration),
                };
                parsed.push(modality);
            }
            config.modalities = canonical_modalities(&parsed)?;
        }
        if let Some(raw_dimensions) = lookup("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DIMENSIONS") {
            let dimensions = raw_dimensions
                .trim()
                .parse::<usize>()
                .ok()
                .and_then(NonZeroUsize::new)
                .ok_or(HttpError::InvalidConfiguration)?;
            validate_dimensions(dimensions).map_err(|_| HttpError::InvalidConfiguration)?;
            config.dimensions = dimensions;
        }
        if let Some(task) = lookup("MOL_EMBEDDINGS_EMBEDDINGGEMMA_TASK") {
            config.task = parse_embedding_task(&task)?;
        }
        config.worker.cache_dir = lookup("MOL_EMBEDDINGS_EMBEDDINGGEMMA_CACHE_DIR");
        config.worker.local_model_path = lookup("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL_PATH");
        let batch_size = parse_positive_int(
            lookup("MOL_EMBEDDINGS_EMBEDDINGGEMMA_BATCH_SIZE").as_deref(),
            DEFAULT_GEMMA_BATCH_SIZE,
        );
        config.worker.batch_size = NonZeroUsize::new(batch_size).unwrap();
        Ok(config)
    }
}

fn canonical_modalities(configured: &[Modality]) -> Result<&'static [Modality]> {
    if configured.contains(&Modality::Video) {
        return Err(HttpError::InvalidConfiguration);
    }
    let first = |modality| configured.iter().position(|item| *item == modality);
    use Modality::{Audio, Image, Text};
    Ok(match (first(Image), first(Audio)) {
        (None, None) => &[Text],
        (Some(_), None) => &[Text, Image],
        (None, Some(_)) => &[Text, Audio],
        (Some(image), Some(audio)) if image < audio => &[Text, Image, Audio],
        (Some(_), Some(_)) => &[Text, Audio, Image],
    })
}

pub struct EmbeddingGemma {
    local: Local,
    dimensions: NonZeroUsize,
    task: Task,
    apply_prefixes: bool,
    modalities: &'static [Modality],
    dtype: EmbeddingGemmaDtype,
    device: EmbeddingGemmaDevice,
}

impl EmbeddingGemma {
    pub fn new(worker: Arc<dyn Inference>, config: GemmaConfig) -> Result<Self> {
        validate_dimensions(config.dimensions).map_err(|_| HttpError::InvalidConfiguration)?;
        let modalities = canonical_modalities(config.modalities)?;
        Ok(Self {
            local: Local::new(worker, config.worker)?,
            dimensions: config.dimensions,
            task: config.task,
            apply_prefixes: config.apply_prefixes,
            modalities,
            dtype: config.dtype,
            device: config.device,
        })
    }

    pub async fn close(&self) {
        self.local.close().await;
    }

    async fn vectors(
        &self,
        inputs: &[Input<'_>],
        dimensions: NonZeroUsize,
    ) -> Result<Vec<Embedding>> {
        let dtype = (self.dtype != EmbeddingGemmaDtype::Q8).then_some(self.dtype);
        let device = (self.device != EmbeddingGemmaDevice::Cpu).then_some(self.device);
        let vectors = self.local.infer_with_backend(inputs, dtype, device).await?;
        if vectors.len() != inputs.len()
            || vectors.iter().any(|vector| vector.as_slice().len() != 768)
        {
            return Err(HttpError::InvalidResponse);
        }
        vectors
            .into_iter()
            .map(|vector| truncate_embedding(vector, dimensions))
            .collect()
    }

    fn prefix(&self, text: &str, task: Task, input_type: InputType) -> String {
        if self.apply_prefixes {
            task_prefix(text, task, input_type)
        } else {
            text.to_owned()
        }
    }
}

#[async_trait]
impl Embedder for EmbeddingGemma {
    fn name(&self) -> &'static str {
        "embeddinggemma"
    }

    fn modalities(&self) -> &'static [Modality] {
        self.modalities
    }

    async fn embed(&self, texts: &[String], options: Options) -> Result<Batch> {
        let mut batch = self.local.empty();
        let dimensions = options.dimensions.unwrap_or(self.dimensions);
        validate_dimensions(dimensions)?;
        let task = options.task.unwrap_or(self.task);
        let input_type = options.input_type.unwrap_or(InputType::Document);
        for slice in texts.chunks(self.local.config.batch_size.get()) {
            let prefixed = slice
                .iter()
                .map(|text| self.prefix(text, task, input_type))
                .collect::<Vec<_>>();
            let inputs = prefixed
                .iter()
                .map(|text| Input {
                    text: Some(text),
                    ..Input::default()
                })
                .collect::<Vec<_>>();
            batch
                .embeddings
                .extend(self.vectors(&inputs, dimensions).await?);
        }
        Ok(batch)
    }

    async fn embed_content(&self, inputs: &[Content], options: Options) -> Result<Batch> {
        let mut batch = self.local.empty();
        let dimensions = options.dimensions.unwrap_or(self.dimensions);
        validate_dimensions(dimensions)?;
        let task = options.task.unwrap_or(self.task);
        let input_type = options.input_type.unwrap_or(InputType::Document);
        for input in inputs {
            if input.video.is_some()
                || (input.text.is_none() && input.image.is_none() && input.audio.is_none())
                || (input.image.is_some() && !self.modalities.contains(&Modality::Image))
                || (input.audio.is_some() && !self.modalities.contains(&Modality::Audio))
            {
                return Err(HttpError::InvalidRequest);
            }
            if let Some(audio) = &input.audio
                && !audio.mime_type.is_empty()
                && !is_wav_mime_type(&audio.mime_type)
            {
                return Err(HttpError::InvalidRequest);
            }
            let text = input.text.as_ref().map(|text| {
                let mut text = text.clone();
                if input.image.is_some() && !text.contains("<|image|>") {
                    text.push_str(" <|image|>");
                }
                if input.audio.is_some() && !text.contains("<|audio|>") {
                    text.push_str(" <|audio|>");
                }
                self.prefix(&text, task, input_type)
            });
            let prepared = Input {
                text: text.as_deref(),
                image: input.image.as_ref(),
                audio: input.audio.as_ref(),
            };
            batch
                .embeddings
                .extend(self.vectors(&[prepared], dimensions).await?);
        }
        Ok(batch)
    }
}

fn validate_dimensions(dimensions: NonZeroUsize) -> Result<()> {
    if MATRYOSHKA_DIMENSIONS.contains(&dimensions.get()) {
        Ok(())
    } else {
        Err(HttpError::InvalidRequest)
    }
}

pub fn truncate_embedding(vector: Embedding, dimensions: NonZeroUsize) -> Result<Embedding> {
    validate_dimensions(dimensions)?;
    let prefix = vector.as_slice();
    if prefix.len() <= dimensions.get() {
        return Ok(vector);
    }
    let prefix = &prefix[..dimensions.get()];
    let norm = prefix
        .iter()
        .map(|component| f64::from(*component).powi(2))
        .sum::<f64>()
        .sqrt();
    let normalized = prefix
        .iter()
        .map(|component| {
            if norm > 0.0 {
                (f64::from(*component) / norm) as f32
            } else {
                *component
            }
        })
        .collect::<Vec<_>>();
    Embedding::try_from(normalized).map_err(|_| HttpError::InvalidResponse)
}

pub fn is_embedding_task(value: &str) -> bool {
    parse_embedding_task(value).is_ok()
}

pub fn parse_embedding_task(value: &str) -> Result<Task> {
    match value {
        "search" => Ok(Task::Search),
        "question-answering" => Ok(Task::QuestionAnswering),
        "fact-checking" => Ok(Task::FactChecking),
        "code-retrieval" => Ok(Task::CodeRetrieval),
        "classification" => Ok(Task::Classification),
        "clustering" => Ok(Task::Clustering),
        "similarity" => Ok(Task::Similarity),
        _ => Err(HttpError::InvalidConfiguration),
    }
}

pub fn task_prefix(text: &str, task: Task, input_type: InputType) -> String {
    if text.starts_with("task: ") || text.starts_with("title: ") {
        return text.into();
    }
    let name = match task {
        Task::Search => "search result",
        Task::QuestionAnswering => "question answering",
        Task::FactChecking => "fact checking",
        Task::CodeRetrieval => "code retrieval",
        Task::Classification => "classification",
        Task::Clustering => "clustering",
        Task::Similarity => "sentence similarity",
    };
    if input_type == InputType::Query
        || matches!(
            task,
            Task::Classification | Task::Clustering | Task::Similarity
        )
    {
        format!("task: {name} | query: {text}")
    } else {
        format!("title: none | text: {text}")
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DecodedAudio {
    pub samples: Vec<f32>,
    pub sample_rate: u32,
}

pub fn is_wav_mime_type(mime_type: &str) -> bool {
    matches!(
        mime_type.trim().to_ascii_lowercase().as_str(),
        "audio/wav" | "audio/wave" | "audio/x-wav" | "audio/vnd.wave"
    )
}

pub fn decode_wav(bytes: &[u8]) -> Result<DecodedAudio> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(HttpError::InvalidRequest);
    }
    let mut format = 0u16;
    let mut channels = 0u16;
    let mut sample_rate = 0u32;
    let mut bits = 0u16;
    let mut data_start = None;
    let mut data_length = 0usize;
    let mut offset = 12usize;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap());
        let payload_start = offset + 8;
        if id == b"fmt " {
            if size < 16 || payload_start + 16 > bytes.len() {
                return Err(HttpError::InvalidRequest);
            }
            format =
                u16::from_le_bytes(bytes[payload_start..payload_start + 2].try_into().unwrap());
            channels = u16::from_le_bytes(
                bytes[payload_start + 2..payload_start + 4]
                    .try_into()
                    .unwrap(),
            );
            sample_rate = u32::from_le_bytes(
                bytes[payload_start + 4..payload_start + 8]
                    .try_into()
                    .unwrap(),
            );
            bits = u16::from_le_bytes(
                bytes[payload_start + 14..payload_start + 16]
                    .try_into()
                    .unwrap(),
            );
            if format == 0xfffe && size >= 26 && payload_start + 26 <= bytes.len() {
                format = u16::from_le_bytes(
                    bytes[payload_start + 24..payload_start + 26]
                        .try_into()
                        .unwrap(),
                );
            }
        } else if id == b"data" {
            data_start = Some(payload_start);
            data_length = (size as usize).min(bytes.len().saturating_sub(payload_start));
            break;
        }
        let padded = (size as usize).saturating_add((size % 2) as usize);
        let Some(next) = payload_start.checked_add(padded) else {
            break;
        };
        offset = next;
    }
    let supported = (format == 1 && matches!(bits, 8 | 16 | 24 | 32))
        || (format == 3 && matches!(bits, 32 | 64));
    let Some(data_start) = data_start else {
        return Err(HttpError::InvalidRequest);
    };
    if !supported || channels < 1 || sample_rate < 1 {
        return Err(HttpError::InvalidRequest);
    }
    let bytes_per_sample = usize::from(bits / 8);
    let frame_size = bytes_per_sample * usize::from(channels);
    let frames = data_length / frame_size;
    let mut samples = Vec::with_capacity(frames);
    for frame in 0..frames {
        let mut sum = 0.0f64;
        for channel in 0..usize::from(channels) {
            let sample_offset = data_start + frame * frame_size + channel * bytes_per_sample;
            sum += read_wav_sample(bytes, sample_offset, format, bits);
        }
        samples.push((sum / f64::from(channels)) as f32);
    }
    Ok(DecodedAudio {
        samples,
        sample_rate,
    })
}

fn read_wav_sample(bytes: &[u8], offset: usize, format: u16, bits: u16) -> f64 {
    if format == 3 {
        return if bits == 64 {
            f64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
        } else {
            f64::from(f32::from_le_bytes(
                bytes[offset..offset + 4].try_into().unwrap(),
            ))
        };
    }
    match bits {
        8 => (f64::from(bytes[offset]) - 128.0) / 128.0,
        16 => {
            f64::from(i16::from_le_bytes(
                bytes[offset..offset + 2].try_into().unwrap(),
            )) / 32_768.0
        }
        24 => {
            let value = i32::from(bytes[offset])
                | (i32::from(bytes[offset + 1]) << 8)
                | (i32::from(bytes[offset + 2] as i8) << 16);
            f64::from(value) / 8_388_608.0
        }
        _ => {
            f64::from(i32::from_le_bytes(
                bytes[offset..offset + 4].try_into().unwrap(),
            )) / 2_147_483_648.0
        }
    }
}

pub fn resample(audio: &DecodedAudio, target_rate: u32) -> Vec<f32> {
    if audio.sample_rate == target_rate || target_rate == 0 {
        return audio.samples.clone();
    }
    if audio.samples.is_empty() {
        return Vec::new();
    }
    let ratio = f64::from(audio.sample_rate) / f64::from(target_rate);
    let length = (audio.samples.len() as f64 / ratio).floor() as usize;
    let last = audio.samples.len() - 1;
    let mut out = Vec::with_capacity(length);
    for index_out in 0..length {
        let position = index_out as f64 * ratio;
        let index = position.floor() as usize;
        let fraction = position - index as f64;
        let current = f64::from(*audio.samples.get(index).unwrap_or(&0.0));
        let next = f64::from(*audio.samples.get((index + 1).min(last)).unwrap_or(&0.0));
        out.push((current * (1.0 - fraction) + next * fraction) as f32);
    }
    out
}

pub fn load_audio_bytes(bytes: &[u8], mime_type: Option<&str>) -> Result<Vec<f32>> {
    if let Some(mime) = mime_type
        && !mime.is_empty()
        && !is_wav_mime_type(mime)
    {
        return Err(HttpError::InvalidRequest);
    }
    let decoded = decode_wav(bytes)?;
    Ok(resample(&decoded, AUDIO_SAMPLE_RATE))
}
