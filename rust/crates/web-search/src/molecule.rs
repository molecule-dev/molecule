use std::time::Duration;

use async_trait::async_trait;
use http::{Method, header::AUTHORIZATION};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, environment};
use molecule_api::web_search::{Options, SearchResult, WebSearchError, WebSearchProvider};
use molecule_api_http::hosted_services::{
    is_service_key, project_key_definition, secure_services_endpoint,
};
use molecule_api_http::{ServiceClient, json, send};
use serde::{Deserialize, Serialize};
use url::Url;

pub use molecule_api_http::hosted_services::DEFAULT_SERVICES_URL;

/// Query length limit in UTF-16 code units, as used by the hosted gateway.
pub const MOLECULE_MAX_QUERY_CHARS: usize = crate::MAX_QUERY_CHARS;
/// Maximum result count accepted by the hosted gateway.
pub const MOLECULE_MAX_COUNT: i32 = 20;

pub struct MoleculeConfig {
    pub services_url: String,
    pub timeout: Duration,
}

impl Default for MoleculeConfig {
    fn default() -> Self {
        Self {
            services_url: DEFAULT_SERVICES_URL.to_owned(),
            timeout: Duration::from_secs(15),
        }
    }
}

pub struct Molecule {
    client: ServiceClient,
    authenticated: bool,
}

impl Molecule {
    pub fn new(key: Option<&str>, config: MoleculeConfig) -> Result<Self, HttpError> {
        let endpoint = Url::parse(config.services_url.trim_end_matches('/'))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_services_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key
            .filter(|value| !value.is_empty())
            .map(|value| (AUTHORIZATION, format!("Bearer {value}")));
        let authenticated = credential.is_some();
        let client = ServiceClient::new(endpoint.as_str(), credential, config.timeout)?;
        Ok(Self {
            client,
            authenticated,
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = environment("MOLECULE_API_KEY");
        let mut config = MoleculeConfig::default();
        if let Ok(url) = std::env::var("MOLECULE_SERVICES_URL") {
            config.services_url = url;
        }
        Self::new(key.as_ref().map(|value| value.expose()), config)
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(project_key_definition());
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    query: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    count: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    country: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    search_lang: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    error_key: Option<String>,
}

fn rejected(status: u16, error_key: &'static str) -> WebSearchError {
    WebSearchError {
        kind: HttpError::Rejected(status),
        error_key: Some(error_key.to_owned()),
        status,
    }
}

#[async_trait]
impl WebSearchProvider for Molecule {
    fn name(&self) -> &'static str {
        "molecule"
    }

    async fn search(&self, query: &str, options: &Options) -> Result<SearchResult, WebSearchError> {
        if query.encode_utf16().count() > MOLECULE_MAX_QUERY_CHARS {
            return Err(rejected(413, "hostedServices.error.inputTooLarge"));
        }
        if !self.authenticated {
            return Err(rejected(401, "hostedServices.error.tokenInvalid"));
        }
        let request = Request {
            query,
            count: options.count,
            country: options.country.as_deref().filter(|value| !value.is_empty()),
            search_lang: options
                .search_lang
                .as_deref()
                .filter(|value| !value.is_empty()),
        };
        let response = send(
            self.client
                .request(Method::POST, &["web-search", "search"])?
                .json(&request),
        )
        .await?;
        let status = response.status();
        if !status.is_success() {
            let error_key = json::<Refusal>(response)
                .await
                .ok()
                .and_then(|refusal| refusal.error_key)
                .filter(|key| is_service_key(key));
            return Err(WebSearchError {
                kind: HttpError::Rejected(status.as_u16()),
                error_key,
                status: status.as_u16(),
            });
        }
        json(response).await.map_err(|kind| WebSearchError {
            status: status.as_u16(),
            ..kind.into()
        })
    }
}
