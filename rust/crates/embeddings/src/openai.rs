use std::num::NonZeroUsize;
use std::time::Duration;

use async_trait::async_trait;
use http::header;
use molecule_api::embeddings::{Batch, Embedder, Options, Usage};
use molecule_api::http::HttpError;
use molecule_api::vector::Embedding;
use molecule_api_http::ServiceClient;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::{Result, add, client, post, token_count};

const MAX_RESPONSE_BYTES: usize = 170_000_000;
const OFFICIAL_BATCH_LIMIT: NonZeroUsize =
    NonZeroUsize::new(2048).expect("constant batch limit is positive");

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
            batch_size: OFFICIAL_BATCH_LIMIT,
            timeout: Duration::from_secs(60),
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
    pub fn new(key: Option<&str>, mut options: OpenAiOptions) -> Result<Self> {
        let mut endpoint = Url::parse(options.base_url.trim_end_matches('/'))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        let official = endpoint
            .domain()
            .is_some_and(|domain| domain.trim_end_matches('.') == "api.openai.com");
        if options.model.is_empty() || (key.is_none_or(str::is_empty) && official) {
            return Err(HttpError::InvalidConfiguration);
        }
        if official {
            options.batch_size = options.batch_size.min(OFFICIAL_BATCH_LIMIT);
        }
        if !endpoint.path().ends_with("/v1") {
            endpoint
                .path_segments_mut()
                .map_err(|_| HttpError::InvalidConfiguration)?
                .pop_if_empty()
                .push("v1");
        }
        let credential = key
            .filter(|value| !value.is_empty())
            .map(|value| (header::AUTHORIZATION, format!("Bearer {value}")));
        let http = client(endpoint.as_str(), credential, options.timeout)?;
        Ok(Self { http, options })
    }

    /// Resolve the configured OpenAI key and optional base URL.
    pub fn from_env() -> Result<Self> {
        let key = std::env::var("OPENAI_API_KEY").ok();
        let mut options = OpenAiOptions::default();
        if let Ok(url) = std::env::var("OPENAI_BASE_URL")
            && !url.is_empty()
        {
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
    #[serde(default)]
    model: Value,
    #[serde(default)]
    usage: Value,
}

#[derive(Deserialize)]
struct Indexed {
    index: usize,
    embedding: Embedding,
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
        for group in inputs.chunks(self.options.batch_size.get()) {
            let body = Request {
                model,
                input: group,
                encoding_format: "float",
                dimensions: dims,
            };
            let mut reply: Reply = post(
                &self.http,
                &["embeddings"],
                &body,
                &[429, 503, 529],
                Some(MAX_RESPONSE_BYTES),
            )
            .await?;
            reply.data.sort_unstable_by_key(|item| item.index);
            let reply_model = reply.model.as_str().filter(|name| !name.is_empty());
            if (!batch.embeddings.is_empty() && reply_model.is_some_and(|name| batch.model != name))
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
                token_count(&reply.usage["prompt_tokens"]),
                token_count(&reply.usage["total_tokens"]),
            )?;
            if let Some(name) = reply_model {
                batch.model = name.to_owned();
            }
        }
        Ok(batch)
    }
}

#[cfg(test)]
mod tests {
    use super::{OFFICIAL_BATCH_LIMIT, OpenAi, OpenAiOptions};

    #[test]
    fn official_openai_keeps_its_supported_batch_limit() {
        let provider = OpenAi::new(
            Some("rust-official-config-fixture"),
            OpenAiOptions {
                batch_size: OFFICIAL_BATCH_LIMIT.saturating_add(2),
                ..OpenAiOptions::default()
            },
        )
        .unwrap();
        assert_eq!(provider.options.batch_size, OFFICIAL_BATCH_LIMIT);
    }
}
