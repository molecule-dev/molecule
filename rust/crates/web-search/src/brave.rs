use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use http::{HeaderName, Method, header::ACCEPT};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};
use molecule_api::web_search::{
    Hit, Options, SearchResult, WEB_SEARCH, WebSearchError, WebSearchProvider,
};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::Deserialize;
use url::Url;

use crate::MAX_QUERY_CHARS;

const API_KEY: &str = "BRAVE_SEARCH_API_KEY";

pub fn register_brave_definitions(definitions: &Definitions) {
    let mut definition = Definition::required(
        API_KEY,
        "Brave Search API subscription token — subscribe at https://brave.com/search/api/ (the Search plan includes free monthly credits); the key starts with BSAV.",
    );
    definition.help_url = Some("https://brave.com/search/api/".to_owned());
    definition.example = Some("BSAV...".to_owned());
    definitions.register(definition);
}

/// The Brave search failure and its HTTP status.
pub type BraveError = WebSearchError;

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
        Self::from_environment_with(BraveConfig::default())
    }

    pub fn from_environment_with(config: BraveConfig) -> Result<Self, HttpError> {
        let key = molecule_api::secrets::environment(API_KEY);
        Self::new(key.as_ref().map(|value| value.expose()), config)
    }

    /// Use the configured search bond, or install the environment-backed Brave default on first access.
    pub fn application_provider(
        registry: &Registry,
    ) -> Result<Arc<dyn WebSearchProvider>, HttpError> {
        if let Some(provider) = registry.get(WEB_SEARCH) {
            return Ok(provider);
        }
        Ok(registry.get_or_bond(WEB_SEARCH, Arc::new(Self::from_environment()?)))
    }
}

#[async_trait]
impl WebSearchProvider for Brave {
    fn name(&self) -> &'static str {
        "brave"
    }

    async fn search(&self, query: &str, options: &Options) -> Result<SearchResult, BraveError> {
        let text = query.trim_matches(|character: char| {
            character == '\u{feff}' || (character.is_whitespace() && character != '\u{0085}')
        });
        if text.is_empty() || query.encode_utf16().count() > MAX_QUERY_CHARS {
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
        let response = accepted(send(request).await?)?;
        let status = response.status().as_u16();
        let response: BraveResponse = json(response).await.map_err(|kind| BraveError {
            status,
            ..kind.into()
        })?;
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
