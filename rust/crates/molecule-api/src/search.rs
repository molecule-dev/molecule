//! Search requests and results shared by index providers.

mod client;

pub use client::{SearchClient, SearchClientError};

use std::collections::BTreeMap;
use std::fmt;
use std::num::NonZeroU32;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::Category;
use crate::http::HttpError;

/// The application search provider.
pub const SEARCH: Category<dyn SearchProvider> = Category::new("search");

/// Search document fields.
pub type Document = Map<String, Value>;

/// Portable search index field types.
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FieldType {
    Text,
    Keyword,
    Number,
    Boolean,
    Date,
    Geo,
}

/// Index schema and field roles used by full-text operations.
#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IndexSchema {
    pub fields: BTreeMap<String, FieldType>,
    /// Omission lets the provider choose the searchable fields.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub searchable_fields: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub filterable_fields: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sortable_fields: Vec<String>,
}

/// Document identifier and fields supplied to the bulk writer.
#[derive(Deserialize, Serialize)]
pub struct IndexDocument {
    pub id: String,
    pub document: Document,
}

/// Per-document outcomes from the bulk writer.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct BulkIndexResult {
    pub indexed: usize,
    pub failed: usize,
    pub errors: BTreeMap<String, String>,
}

/// Supported equality filter values.
#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum FilterValue {
    Boolean(bool),
    Number(serde_json::Number),
    Text(String),
    /// Structured equality values supported by the provider's query language.
    Json(Value),
}

/// Result order for a sortable field.
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Asc,
    Desc,
}

impl Direction {
    /// The direction used by provider sort expressions.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Asc => "asc",
            Self::Desc => "desc",
        }
    }
}

/// A field and direction in a search sort clause.
#[derive(Deserialize, Serialize)]
pub struct SortField {
    pub field: String,
    pub direction: Direction,
}

/// Empty or whitespace-only text browses all documents subject to filters.
#[derive(Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchQuery {
    pub text: String,
    pub filters: BTreeMap<String, FilterValue>,
    pub facets: Vec<String>,
    pub sort: Vec<SortField>,
    pub page: NonZeroU32,
    /// Zero requests metadata without the document page.
    pub per_page: u32,
    pub highlight: bool,
}

impl Default for SearchQuery {
    fn default() -> Self {
        Self {
            text: String::new(),
            filters: BTreeMap::new(),
            facets: Vec::new(),
            sort: Vec::new(),
            page: NonZeroU32::MIN,
            per_page: 20,
            highlight: false,
        }
    }
}

/// A matched document and its optional highlighted fields.
#[derive(Debug, Deserialize, Serialize)]
pub struct SearchHit {
    pub id: String,
    pub score: f64,
    pub document: Document,
    #[serde(skip_serializing_if = "BTreeMap::is_empty", default)]
    pub highlights: BTreeMap<String, Vec<String>>,
}

/// Count for one value in a faceted result set.
#[derive(Debug, Deserialize, Serialize)]
pub struct FacetCount {
    pub value: String,
    pub count: u64,
}

/// A page of matched documents and its aggregate metadata.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub hits: Vec<SearchHit>,
    pub total: u64,
    pub page: NonZeroU32,
    pub per_page: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub facets: Option<BTreeMap<String, Vec<FacetCount>>>,
    pub processing_time_ms: u64,
}

/// Optional restrictions for autocomplete.
#[derive(Deserialize, Serialize)]
#[serde(default)]
pub struct SuggestOptions {
    /// Zero requests no suggestions.
    pub limit: u32,
    /// Omission uses the provider's default fields.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<String>>,
    pub fuzzy: bool,
}

impl Default for SuggestOptions {
    fn default() -> Self {
        Self {
            limit: 10,
            fields: None,
            fuzzy: false,
        }
    }
}

/// One autocomplete suggestion and its ranking score.
#[derive(Debug, Deserialize, Serialize)]
pub struct Suggestion {
    pub text: String,
    pub score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub highlighted: Option<String>,
}

/// Search failures with formatting safe for application logs.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SearchError {
    InvalidConfiguration,
    InvalidInput,
    Unavailable,
    TimedOut,
    InvalidResponse,
    Rejected(u16),
    FailedTask,
    FailedProviderTask {
        operation: &'static str,
        code: Option<&'static str>,
    },
}

impl fmt::Display for SearchError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfiguration => {
                formatter.write_str("invalid search provider configuration")
            }
            Self::InvalidInput => formatter.write_str("invalid search request"),
            Self::Unavailable => formatter.write_str("search provider unavailable"),
            Self::TimedOut => formatter.write_str("search operation timed out"),
            Self::InvalidResponse => formatter.write_str("invalid search provider response"),
            Self::Rejected(status) => {
                write!(formatter, "search provider rejected the request ({status})")
            }
            Self::FailedTask => formatter.write_str("search update failed"),
            Self::FailedProviderTask { operation, code } => {
                write!(formatter, "{operation} failed")?;
                if let Some(code) = code {
                    write!(formatter, " ({code})")?;
                }
                Ok(())
            }
        }
    }
}

impl std::error::Error for SearchError {}

impl From<HttpError> for SearchError {
    fn from(error: HttpError) -> Self {
        match error {
            HttpError::InvalidConfiguration => Self::InvalidConfiguration,
            HttpError::InvalidRequest => Self::InvalidInput,
            HttpError::Unavailable => Self::Unavailable,
            HttpError::TimedOut => Self::TimedOut,
            HttpError::Rejected(status) => Self::Rejected(status),
            HttpError::InvalidResponse => Self::InvalidResponse,
        }
    }
}

/// A swappable backend for search indexes, lookups, and autocomplete.
#[async_trait]
pub trait SearchProvider: Send + Sync {
    async fn create_index(
        &self,
        name: &str,
        schema: Option<&IndexSchema>,
    ) -> Result<(), SearchError>;
    async fn delete_index(&self, name: &str) -> Result<(), SearchError>;
    async fn index(&self, name: &str, id: &str, document: &Document) -> Result<(), SearchError>;
    async fn bulk_index(
        &self,
        name: &str,
        documents: &[IndexDocument],
    ) -> Result<BulkIndexResult, SearchError>;
    async fn search(&self, name: &str, query: &SearchQuery) -> Result<SearchResult, SearchError>;
    async fn delete(&self, name: &str, id: &str) -> Result<(), SearchError>;
    async fn suggest(
        &self,
        name: &str,
        text: &str,
        options: &SuggestOptions,
    ) -> Result<Vec<Suggestion>, SearchError>;
    async fn get_document(&self, name: &str, id: &str) -> Result<Option<Document>, SearchError>;
}
