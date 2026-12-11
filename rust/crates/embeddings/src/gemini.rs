use std::num::NonZeroUsize;
use std::sync::LazyLock;
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use http::HeaderName;
use molecule_api::embeddings::{
    Batch, Content, Embedder, InputType, Media, MediaSource, Modality, Options, Task, Usage,
};
use molecule_api::http::HttpError;
use molecule_api::middleware::validation::trim_coercion_whitespace;
use molecule_api::vector::Embedding;
use molecule_api_http::ServiceClient;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::{Result, add, client, post, token_count};

const DEFAULT_HOST: &str = "https://generativelanguage.googleapis.com/v1beta";
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// Gemini embedding endpoint, default model, dimensions, and task-prefix policy.
pub struct GeminiOptions {
    pub base_url: String,
    pub model: String,
    pub dimensions: Option<NonZeroUsize>,
    pub task: Task,
    pub apply_prefixes: bool,
    pub batch_size: NonZeroUsize,
    pub timeout: Duration,
}

impl Default for GeminiOptions {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_HOST.to_owned(),
            model: "gemini-embedding-2".to_owned(),
            dimensions: None,
            task: Task::Search,
            apply_prefixes: true,
            batch_size: NonZeroUsize::new(100).expect("fixed batch size is positive"),
            timeout: Duration::from_secs(30),
        }
    }
}

/// Gemini multimodal embeddings with instruction-aware task and input prefixes.
pub struct Gemini {
    http: ServiceClient,
    options: GeminiOptions,
}

impl Gemini {
    /// Configure an explicit key, or omit it when using a custom keyless gateway.
    pub fn new(key: Option<&str>, options: GeminiOptions) -> Result<Self> {
        let endpoint = Url::parse(options.base_url.trim_end_matches('/'))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        let official = endpoint.domain().is_some_and(|domain| {
            domain.trim_end_matches('.') == "generativelanguage.googleapis.com"
        });
        if options.model.is_empty() || (key.is_none_or(str::is_empty) && official) {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key
            .filter(|value| !value.is_empty())
            .map(|value| (HeaderName::from_static("x-goog-api-key"), value.to_owned()));
        Ok(Self {
            http: client(endpoint.as_str(), credential, options.timeout)?,
            options,
        })
    }

    /// Read Gemini credentials and an optional API base URL from the environment.
    pub fn from_env() -> Result<Self> {
        let key = ["GOOGLE_AI_API_KEY", "GEMINI_API_KEY"]
            .into_iter()
            .find_map(|name| std::env::var(name).ok().filter(|value| !value.is_empty()));
        let mut options = GeminiOptions::default();
        if let Ok(url) = std::env::var("GOOGLE_AI_BASE_URL")
            && !url.is_empty()
        {
            options.base_url = url;
        }
        Self::new(key.as_deref(), options)
    }

    fn text(&self, text: &str, options: &Options) -> Part {
        let text = if self.options.apply_prefixes {
            prefix(
                text,
                options.task.unwrap_or(self.options.task),
                options.input_type.unwrap_or(InputType::Document),
            )
        } else {
            text.to_owned()
        };
        Part::Text { text }
    }

    fn parts(&self, input: &Content, options: &Options) -> Result<Vec<Part>> {
        static PLACEHOLDERS: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\s*<\|(image|audio|video)\|>").expect("valid media placeholder pattern")
        });
        let mut parts = Vec::new();
        if let Some(text) = input.text.as_deref() {
            let text = PLACEHOLDERS.replace_all(text, "");
            let text = trim_coercion_whitespace(&text);
            if !text.is_empty() {
                parts.push(self.text(text, options));
            }
        }
        for item in [&input.image, &input.audio, &input.video]
            .into_iter()
            .flatten()
        {
            parts.push(media(item)?);
        }
        if parts.is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        Ok(parts)
    }

    async fn run(&self, inputs: &[Vec<Part>], options: &Options) -> Result<Batch> {
        let model = options.model.as_deref().unwrap_or(&self.options.model);
        if model.is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let mut batch = Batch {
            embeddings: Vec::new(),
            model: model.to_owned(),
            usage: Usage::default(),
        };
        if inputs.is_empty() {
            return Ok(batch);
        }
        let dims = options.dimensions.or(self.options.dimensions);
        if dims.is_some_and(|dimension| !(128..=3072).contains(&dimension.get())) {
            return Err(HttpError::InvalidRequest);
        }
        let qualified = format!("models/{model}");
        let operation = format!("{model}:batchEmbedContents");
        for group in inputs.chunks(self.options.batch_size.get().min(100)) {
            let requests = group
                .iter()
                .map(|parts| Request {
                    model: &qualified,
                    content: WireContent { parts },
                    output_dimensionality: dims,
                })
                .collect();
            let reply: Reply = post(
                &self.http,
                &["models", &operation],
                &Requests { requests },
                &[429, 500, 503],
                Some(MAX_RESPONSE_BYTES),
            )
            .await?;
            let prompt = token_count(&reply.usage_metadata["promptTokenCount"]);
            let vectors = reply
                .embeddings
                .into_iter()
                .map(|item| item.values)
                .collect();
            add(&mut batch, vectors, group.len(), dims, prompt, prompt)?;
        }
        Ok(batch)
    }
}

/// Apply Google's documented embedding task prefix without duplicating an existing prefix.
pub fn prefix(text: &str, task: Task, input_type: InputType) -> String {
    if text.starts_with("task: ") || text.starts_with("title: ") {
        return text.to_owned();
    }
    if input_type == InputType::Document
        && !matches!(
            task,
            Task::Classification | Task::Clustering | Task::Similarity
        )
    {
        return format!("title: none | text: {text}");
    }
    let task = match task {
        Task::Search => "search result",
        Task::QuestionAnswering => "question answering",
        Task::FactChecking => "fact checking",
        Task::CodeRetrieval => "code retrieval",
        Task::Classification => "classification",
        Task::Clustering => "clustering",
        Task::Similarity => "sentence similarity",
    };
    format!("task: {task} | query: {text}")
}

fn media(item: &Media) -> Result<Part> {
    if item.mime_type.is_empty() {
        return Err(HttpError::InvalidRequest);
    }
    Ok(match &item.source {
        MediaSource::Bytes(bytes) if !bytes.is_empty() => Part::Inline {
            inline_data: Inline {
                mime_type: item.mime_type.clone(),
                data: STANDARD.encode(bytes),
            },
        },
        MediaSource::Bytes(_) => return Err(HttpError::InvalidRequest),
        MediaSource::Uri(uri) => Part::File {
            file_data: File {
                mime_type: item.mime_type.clone(),
                file_uri: uri.as_str().to_owned(),
            },
        },
    })
}

#[derive(Serialize)]
#[serde(untagged)]
enum Part {
    Text { text: String },
    Inline { inline_data: Inline },
    File { file_data: File },
}

#[derive(Serialize)]
struct Inline {
    mime_type: String,
    data: String,
}

#[derive(Serialize)]
struct File {
    mime_type: String,
    file_uri: String,
}

#[derive(Serialize)]
struct WireContent<'a> {
    parts: &'a [Part],
}

#[derive(Serialize)]
struct Request<'a> {
    model: &'a str,
    content: WireContent<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_dimensionality: Option<NonZeroUsize>,
}

#[derive(Serialize)]
struct Requests<'a> {
    requests: Vec<Request<'a>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    embeddings: Vec<Vector>,
    #[serde(default)]
    usage_metadata: Value,
}

#[derive(Deserialize)]
struct Vector {
    values: Embedding,
}

#[async_trait]
impl Embedder for Gemini {
    fn name(&self) -> &'static str {
        "gemini"
    }

    fn modalities(&self) -> &'static [Modality] {
        &[
            Modality::Text,
            Modality::Image,
            Modality::Audio,
            Modality::Video,
        ]
    }

    async fn embed(&self, inputs: &[String], options: Options) -> Result<Batch> {
        let contents = inputs
            .iter()
            .map(|text| vec![self.text(text, &options)])
            .collect::<Vec<_>>();
        self.run(&contents, &options).await
    }

    async fn embed_content(&self, inputs: &[Content], options: Options) -> Result<Batch> {
        let contents = inputs
            .iter()
            .map(|input| self.parts(input, &options))
            .collect::<Result<Vec<_>>>()?;
        self.run(&contents, &options).await
    }
}
