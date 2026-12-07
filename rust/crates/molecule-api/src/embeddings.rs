//! Provider-neutral text and multimodal embedding contracts.

use std::num::NonZeroUsize;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::http::HttpError;
use crate::vector::Embedding;

/// Application category for swappable embedding providers.
pub const EMBEDDINGS: Category<dyn Embedder> = Category::new("ai-embeddings");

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
