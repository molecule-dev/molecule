use std::num::NonZeroUsize;
use std::time::Duration;

use async_trait::async_trait;
use http::header;
use molecule_api::embeddings::{Batch, Embedder, Options, Usage};
use molecule_api::http::HttpError;
use molecule_api::vector::Embedding;
use molecule_api_http::ServiceClient;
use serde::{Deserialize, Serialize};

use crate::{Result, add, client, post};

/// OpenAI embedding endpoint, default model, batch size, and timeout.
pub struct OpenAiOptions {
    pub base_url: String,
    pub model: String,
    pub dimensions: Option<NonZeroUsize>,
    pub batch_size: NonZeroUsize,
    pub timeout: Duration,
}

impl Default for OpenAiOptions {
    fn default() -> Self {
        Self {
            base_url: "https://api.openai.com".to_owned(),
            model: "text-embedding-3-small".to_owned(),
            dimensions: None,
            batch_size: NonZeroUsize::new(2048).expect("fixed batch size is positive"),
            timeout: Duration::from_secs(30),
        }
    }
}

/// OpenAI embeddings with ordered batches and verified output dimensions.
pub struct OpenAi {
    http: ServiceClient,
    options: OpenAiOptions,
}

impl OpenAi {
    /// Configure an explicit key. A keyless local gateway can omit authentication.
    pub fn new(key: Option<&str>, options: OpenAiOptions) -> Result<Self> {
        if options.model.is_empty()
            || (key.is_none_or(str::is_empty)
                && options.base_url == OpenAiOptions::default().base_url)
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key
            .filter(|value| !value.is_empty())
            .map(|value| (header::AUTHORIZATION, format!("Bearer {value}")));
        let http = client(&options.base_url, credential, options.timeout)?;
        Ok(Self { http, options })
    }

    /// Resolve the configured OpenAI key and optional base URL.
    pub fn from_env() -> Result<Self> {
        let key = std::env::var("OPENAI_API_KEY").ok();
        let mut options = OpenAiOptions::default();
        if let Ok(url) = std::env::var("OPENAI_BASE_URL") {
            options.base_url = url;
        }
        Self::new(key.as_deref(), options)
    }
}

#[derive(Serialize)]
struct Request<'a> {
    model: &'a str,
    input: &'a [String],
    encoding_format: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    dimensions: Option<NonZeroUsize>,
}

#[derive(Deserialize)]
struct Reply {
    data: Vec<Indexed>,
    model: String,
    usage: WireUsage,
}

#[derive(Deserialize)]
struct Indexed {
    index: usize,
    embedding: Embedding,
}

#[derive(Deserialize)]
struct WireUsage {
    prompt_tokens: u64,
    total_tokens: u64,
}

#[async_trait]
impl Embedder for OpenAi {
    fn name(&self) -> &'static str {
        "openai"
    }

    async fn embed(&self, inputs: &[String], options: Options) -> Result<Batch> {
        let model = options.model.as_deref().unwrap_or(&self.options.model);
        if model.is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let dims = options.dimensions.or(self.options.dimensions);
        let mut batch = Batch {
            embeddings: Vec::new(),
            model: model.to_owned(),
            usage: Usage::default(),
        };
        for group in inputs.chunks(self.options.batch_size.get().min(2048)) {
            let body = Request {
                model,
                input: group,
                encoding_format: "float",
                dimensions: dims,
            };
            let mut reply: Reply =
                post(&self.http, &["v1", "embeddings"], &body, &[429, 503, 529]).await?;
            reply.data.sort_unstable_by_key(|item| item.index);
            if reply.model.is_empty()
                || (!batch.embeddings.is_empty() && batch.model != reply.model)
                || reply
                    .data
                    .iter()
                    .enumerate()
                    .any(|(index, item)| index != item.index)
            {
                return Err(HttpError::InvalidResponse);
            }
            let vectors = reply.data.into_iter().map(|item| item.embedding).collect();
            add(
                &mut batch,
                vectors,
                group.len(),
                dims,
                reply.usage.prompt_tokens,
                reply.usage.total_tokens,
            )?;
            batch.model = reply.model;
        }
        Ok(batch)
    }
}
