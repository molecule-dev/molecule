//! OpenAI multimodal classification over the Moderations API.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use http::{Method, header::AUTHORIZATION};
use indexmap::IndexMap;
use molecule_api::http::HttpError;
use molecule_api::moderation::{
    CategoryResult, Classifier, ModerationError, ModerationResult, Options,
};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::{choose_mime, validate_threshold};

pub struct OpenAiConfig {
    pub base_url: String,
    pub model: String,
    pub timeout: Duration,
}

impl Default for OpenAiConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.openai.com".to_owned(),
            model: "omni-moderation-latest".to_owned(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct OpenAi {
    client: ServiceClient,
    model: String,
    authenticated: bool,
}

impl OpenAi {
    pub fn new(key: Option<&str>, config: OpenAiConfig) -> Result<Self, HttpError> {
        let mut endpoint =
            Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) || config.model.is_empty() {
            return Err(HttpError::InvalidConfiguration);
        }
        if !endpoint.path().trim_end_matches('/').ends_with("/v1") {
            endpoint
                .path_segments_mut()
                .map_err(|_| HttpError::InvalidConfiguration)?
                .pop_if_empty()
                .push("v1");
        }
        let header = key
            .filter(|value| !value.is_empty())
            .map(|value| (AUTHORIZATION, format!("Bearer {value}")));
        let authenticated = header.is_some();
        let client = ServiceClient::new(endpoint.as_str(), header, config.timeout)?;
        Ok(Self {
            client,
            model: config.model,
            authenticated,
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var("OPENAI_API_KEY").ok();
        let mut config = OpenAiConfig::default();
        if let Ok(url) = std::env::var("OPENAI_BASE_URL") {
            config.base_url = url;
        }
        Self::new(key.as_deref(), config)
    }

    async fn moderate(
        &self,
        input: Input<'_>,
        options: &Options,
    ) -> Result<ModerationResult, ModerationError> {
        if !self.authenticated {
            return Err(HttpError::Rejected(401).into());
        }
        validate_threshold(options)?;
        let body = Request {
            model: &self.model,
            input: [input],
        };
        let response = send(
            self.client
                .request(Method::POST, &["moderations"])?
                .json(&body),
        )
        .await?;
        let body: Reply = json(accepted(response)?).await?;
        let entry = body
            .results
            .into_iter()
            .next()
            .ok_or(HttpError::InvalidResponse)?;
        let selected: BTreeSet<_> = options.categories.iter().map(String::as_str).collect();
        let mut categories = Vec::new();
        for (category, score) in entry.category_scores {
            if !(0.0..=1.0).contains(&score) {
                return Err(HttpError::InvalidResponse.into());
            }
            if !selected.is_empty() && !selected.contains(category.as_str()) {
                continue;
            }
            let flagged = match options.threshold {
                Some(threshold) => score >= threshold,
                None => entry.categories.get(&category).copied().unwrap_or(false),
            };
            categories.push(CategoryResult {
                category,
                flagged,
                score,
            });
        }
        categories.sort_by(|first, second| second.score.total_cmp(&first.score));
        let flagged = categories.iter().any(|entry| entry.flagged);
        Ok(ModerationResult {
            flagged,
            categories,
            reasoning: None,
        })
    }
}

#[derive(Serialize)]
struct Request<'a> {
    model: &'a str,
    input: [Input<'a>; 1],
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Input<'a> {
    Text { text: &'a str },
    ImageUrl { image_url: InlineImage },
}

#[derive(Serialize)]
struct InlineImage {
    url: String,
}

#[derive(Deserialize)]
struct Reply {
    results: Vec<WireEntry>,
}

#[derive(Deserialize)]
struct WireEntry {
    categories: BTreeMap<String, bool>,
    category_scores: IndexMap<String, f64>,
}

#[async_trait]
impl Classifier for OpenAi {
    fn name(&self) -> &'static str {
        "openai"
    }

    async fn check(
        &self,
        text: &str,
        options: &Options,
    ) -> Result<ModerationResult, ModerationError> {
        self.moderate(Input::Text { text }, options).await
    }

    async fn check_image(
        &self,
        image: &[u8],
        mime_type: Option<&str>,
        options: &Options,
    ) -> Result<ModerationResult, ModerationError> {
        let mime = choose_mime(mime_type)?;
        let url = format!("data:{mime};base64,{}", STANDARD.encode(image));
        self.moderate(
            Input::ImageUrl {
                image_url: InlineImage { url },
            },
            options,
        )
        .await
    }
}
