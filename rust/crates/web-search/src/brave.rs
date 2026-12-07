use std::time::Duration;

use async_trait::async_trait;
use http::{HeaderName, Method, header::ACCEPT};
use molecule_api::http::HttpError;
use molecule_api::web_search::{Hit, Options, SearchResult, WebSearchError, WebSearchProvider};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::Deserialize;
use url::Url;

use crate::MAX_QUERY_CHARS;

pub struct BraveConfig {
    pub base_url: String,
    pub timeout: Duration,
    pub defaults: Options,
}

impl Default for BraveConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.search.brave.com".to_owned(),
            timeout: Duration::from_secs(15),
            defaults: Options::default(),
        }
    }
}

pub struct Brave {
    client: ServiceClient,
    defaults: Options,
    authenticated: bool,
}

impl Brave {
    pub fn new(key: Option<&str>, config: BraveConfig) -> Result<Self, HttpError> {
        let endpoint = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key.filter(|value| !value.is_empty()).map(|value| {
            (
                HeaderName::from_static("x-subscription-token"),
                value.to_owned(),
            )
        });
        let authenticated = credential.is_some();
        let client = ServiceClient::new(endpoint.as_str(), credential, config.timeout)?;
        Ok(Self {
            client,
            defaults: config.defaults,
            authenticated,
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var("BRAVE_SEARCH_API_KEY").ok();
        Self::new(key.as_deref(), BraveConfig::default())
    }
}

#[derive(Deserialize)]
struct BraveResponse {
    query: Option<BraveQuery>,
    web: Option<BraveWeb>,
}

#[derive(Deserialize)]
struct BraveQuery {
    original: Option<String>,
}

#[derive(Deserialize)]
struct BraveWeb {
    results: Option<Vec<BraveHit>>,
}

#[derive(Deserialize)]
struct BraveHit {
    title: Option<String>,
    url: Option<String>,
    description: Option<String>,
}

#[async_trait]
impl WebSearchProvider for Brave {
    fn name(&self) -> &'static str {
        "brave"
    }

    async fn search(&self, query: &str, options: &Options) -> Result<SearchResult, WebSearchError> {
        if query.trim().is_empty() || query.encode_utf16().count() > MAX_QUERY_CHARS {
            return Err(HttpError::InvalidRequest.into());
        }
        if !self.authenticated {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let count = options
            .count
            .or(self.defaults.count)
            .unwrap_or(5)
            .clamp(1, 20)
            .to_string();
        let mut query_params = vec![("q", query), ("count", count.as_str())];
        for (name, value) in [
            (
                "country",
                options
                    .country
                    .as_deref()
                    .or(self.defaults.country.as_deref()),
            ),
            (
                "search_lang",
                options
                    .search_lang
                    .as_deref()
                    .or(self.defaults.search_lang.as_deref()),
            ),
        ] {
            if let Some(value) = value.filter(|value| !value.is_empty()) {
                query_params.push((name, value));
            }
        }
        let request = self
            .client
            .request(Method::GET, &["res", "v1", "web", "search"])?
            .header(ACCEPT, "application/json")
            .query(&query_params);
        let response: BraveResponse = json(accepted(send(request).await?)?).await?;
        Ok(SearchResult {
            query: response
                .query
                .and_then(|query| query.original)
                .unwrap_or_else(|| query.to_owned()),
            results: response
                .web
                .and_then(|web| web.results)
                .unwrap_or_default()
                .into_iter()
                .map(|hit| Hit {
                    title: hit.title.unwrap_or_default(),
                    url: hit.url.unwrap_or_default(),
                    description: hit.description.filter(|value| !value.is_empty()),
                })
                .collect(),
        })
    }
}
