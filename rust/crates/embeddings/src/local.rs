//! Local text and EmbeddingGemma providers over an isolated inference worker.

use std::{num::NonZeroUsize, sync::Arc, time::Duration};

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
pub const MATRYOSHKA_DIMENSIONS: &[usize] = &[768, 512, 256, 128];
const MAX_MEDIA_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Pooling {
    #[default]
    Cls,
    Mean,
    None,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub model: String,
    pub pooling: Pooling,
    pub normalize: bool,
    pub batch_size: NonZeroUsize,
    pub request_timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            model: LOCAL_MODEL.into(),
            pooling: Pooling::Cls,
            normalize: true,
            batch_size: NonZeroUsize::new(32).unwrap(),
            request_timeout: Duration::from_secs(300),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InferenceOptions<'a> {
    pub model: &'a str,
    pub pooling: Pooling,
    pub normalize: bool,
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
        let deadline = self.config.request_timeout;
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
}

impl Default for GemmaConfig {
    fn default() -> Self {
        Self {
            worker: Config {
                model: EMBEDDINGGEMMA_MODEL.into(),
                pooling: Pooling::None,
                batch_size: NonZeroUsize::new(16).unwrap(),
                ..Config::default()
            },
            dimensions: NonZeroUsize::new(768).unwrap(),
            task: Task::Search,
            apply_prefixes: true,
            modalities: &[Modality::Text],
        }
    }
}

pub struct EmbeddingGemma {
    local: Local,
    dimensions: NonZeroUsize,
    task: Task,
    apply_prefixes: bool,
    modalities: &'static [Modality],
}

impl EmbeddingGemma {
    pub fn new(worker: Arc<dyn Inference>, config: GemmaConfig) -> Result<Self> {
        validate_dimensions(config.dimensions)?;
        if config.modalities.contains(&Modality::Video) {
            return Err(HttpError::InvalidConfiguration);
        }
        let first = |modality| config.modalities.iter().position(|item| *item == modality);
        use Modality::{Audio, Image, Text};
        let modalities: &'static [Modality] = match (first(Image), first(Audio)) {
            (None, None) => &[Text],
            (Some(_), None) => &[Text, Image],
            (None, Some(_)) => &[Text, Audio],
            (Some(image), Some(audio)) if image < audio => &[Text, Image, Audio],
            (Some(_), Some(_)) => &[Text, Audio, Image],
        };
        Ok(Self {
            local: Local::new(worker, config.worker)?,
            dimensions: config.dimensions,
            task: config.task,
            apply_prefixes: config.apply_prefixes,
            modalities,
        })
    }

    async fn vectors(
        &self,
        inputs: &[Input<'_>],
        dimensions: NonZeroUsize,
    ) -> Result<Vec<Embedding>> {
        let vectors = self.local.infer(inputs).await?;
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
