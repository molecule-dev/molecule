//! Provider-neutral text and multimodal embedding contracts.

use std::{fmt, io::Read, num::NonZeroUsize, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::http::HttpError;
use crate::secrets::SecretValue;
use crate::vector::Embedding;

/// Application category for swappable embedding providers.
pub const EMBEDDINGS: Category<dyn Embedder> = Category::new("ai-embeddings");

/// Access to the embeddings provider registered for one application.
pub struct EmbeddingsClient<'a>(&'a Registry);

impl<'a> EmbeddingsClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(EMBEDDINGS);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn Embedder>) -> Result<(), AlreadyBonded> {
        self.0.register(EMBEDDINGS, provider).map(|_| ())
    }

    pub fn provider(&self) -> Option<Arc<dyn Embedder>> {
        self.0.get(EMBEDDINGS)
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(EMBEDDINGS)
    }

    pub fn require_provider(&self) -> Result<Arc<dyn Embedder>, MissingEmbedder> {
        self.0.require(EMBEDDINGS).map_err(MissingEmbedder)
    }
}

#[derive(Debug)]
pub struct MissingEmbedder(MissingBond);

impl fmt::Display for MissingEmbedder {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .write_str("AIEmbeddings provider not configured. Bond a ai-embeddings provider first.")
    }
}

impl std::error::Error for MissingEmbedder {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

/// Common provider configuration. The API key requires explicit exposure.
#[derive(Default)]
pub struct Config {
    pub api_key: Option<SecretValue>,
    pub default_model: Option<String>,
    pub base_url: Option<url::Url>,
    pub provider_options: Map<String, Value>,
}

/// Intended downstream use of a vector from an instruction-aware model.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Task {
    Search,
    QuestionAnswering,
    FactChecking,
    CodeRetrieval,
    Classification,
    Clustering,
    Similarity,
}

/// Query or document side of an asymmetric embedding task.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InputType {
    Query,
    Document,
}

/// Input kinds a provider is able to represent.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Modality {
    Text,
    Image,
    Audio,
    Video,
}

/// Model and vector-shape options shared by text and multimodal requests.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub model: Option<String>,
    pub dimensions: Option<NonZeroUsize>,
    pub task: Option<Task>,
    pub input_type: Option<InputType>,
}

/// One media attachment with its MIME type and raw content.
pub struct Media {
    pub mime_type: String,
    pub source: MediaSource,
}

impl Media {
    /// Read media from a caller-opened file or stream while enforcing a byte limit.
    pub fn read(
        reader: impl Read,
        mime_type: impl Into<String>,
        maximum_bytes: NonZeroUsize,
    ) -> Result<Self, HttpError> {
        let mut bytes = Vec::new();
        let limit = maximum_bytes.get();
        reader
            .take((limit as u64).saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|_| HttpError::InvalidRequest)?;
        if bytes.is_empty() || bytes.len() > limit {
            return Err(HttpError::InvalidRequest);
        }
        Ok(Self {
            mime_type: mime_type.into(),
            source: MediaSource::Bytes(bytes),
        })
    }
}

/// Inline media bytes or a file URI already accessible to the vendor.
pub enum MediaSource {
    Bytes(Vec<u8>),
    Uri(url::Url),
}

/// Text and attachments that share a single resulting embedding vector.
#[derive(Default)]
pub struct Content {
    pub text: Option<String>,
    pub image: Option<Media>,
    pub audio: Option<Media>,
    pub video: Option<Media>,
}

/// Reported embedding usage.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub prompt_tokens: u64,
    pub total_tokens: u64,
}

/// Vectors returned in input order together with model and usage metadata.
#[derive(Debug, Deserialize, Serialize)]
pub struct Batch {
    pub embeddings: Vec<Embedding>,
    pub model: String,
    pub usage: Usage,
}

/// Typed embedding provider. Providers declare supported modalities before accepting media.
#[async_trait]
pub trait Embedder: Send + Sync {
    fn name(&self) -> &'static str;

    fn modalities(&self) -> &'static [Modality] {
        &[Modality::Text]
    }

    async fn embed(&self, inputs: &[String], options: Options) -> Result<Batch, HttpError>;

    async fn embed_content(
        &self,
        inputs: &[Content],
        options: Options,
    ) -> Result<Batch, HttpError> {
        let texts = inputs
            .iter()
            .map(|input| {
                if input.image.is_some() || input.audio.is_some() || input.video.is_some() {
                    return Err(HttpError::InvalidRequest);
                }
                input.text.clone().ok_or(HttpError::InvalidRequest)
            })
            .collect::<Result<Vec<_>, _>>()?;
        self.embed(&texts, options).await
    }

    async fn embed_query(&self, text: String) -> Result<Embedding, HttpError> {
        let options = Options {
            input_type: Some(InputType::Query),
            ..Options::default()
        };
        let batch = self.embed(&[text], options).await?;
        batch
            .embeddings
            .into_iter()
            .next()
            .ok_or(HttpError::InvalidResponse)
    }

    async fn embed_documents(&self, texts: &[String]) -> Result<Vec<Embedding>, HttpError> {
        let options = Options {
            input_type: Some(InputType::Document),
            ..Options::default()
        };
        Ok(self.embed(texts, options).await?.embeddings)
    }
}
