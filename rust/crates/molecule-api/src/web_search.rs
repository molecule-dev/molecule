//! Abstract web search and the shape of one provider-ranked result page.

use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::http::HttpError;

pub const WEB_SEARCH: Category<dyn WebSearchProvider> = Category::new("web-search");

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_lang: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SearchResult {
    pub query: String,
    pub results: Vec<Hit>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Hit {
    pub title: String,
    /// A vendor-supplied result URL. Treat it as untrusted input.
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WebSearchError {
    pub kind: HttpError,
    pub error_key: Option<String>,
    /// The HTTP response status, or zero when the request did not reach a response.
    pub status: u16,
}

impl From<HttpError> for WebSearchError {
    fn from(kind: HttpError) -> Self {
        let status = match kind {
            HttpError::Rejected(status) => status,
            _ => 0,
        };
        Self {
            kind,
            error_key: None,
            status,
        }
    }
}

impl fmt::Display for WebSearchError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.kind.fmt(out)
    }
}

impl std::error::Error for WebSearchError {}

#[async_trait]
pub trait WebSearchProvider: Send + Sync {
    fn name(&self) -> &'static str;
    async fn search(&self, query: &str, options: &Options) -> Result<SearchResult, WebSearchError>;
}
