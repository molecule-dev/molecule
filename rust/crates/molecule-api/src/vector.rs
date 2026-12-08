//! Embedding collections, metadata predicates, and similarity search.

use std::fmt;
use std::num::NonZeroUsize;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::database::{DatabaseError, ErrorKind};
use crate::http::HttpError;
use crate::secrets::SecretValue;

/// The application vector store.
pub const VECTOR_STORE: Category<dyn VectorStore> = Category::new("ai-vector-store");

/// Provider access through the application's vector store bond.
pub struct VectorStoreClient<'a>(&'a Registry);

impl<'a> VectorStoreClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(VECTOR_STORE);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn VectorStore>) -> Result<(), AlreadyBonded> {
        self.0.register(VECTOR_STORE, provider).map(|_| ())
    }

    pub fn provider(&self) -> Option<Arc<dyn VectorStore>> {
        self.0.get(VECTOR_STORE)
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(VECTOR_STORE)
    }

    pub fn require_provider(&self) -> Result<Arc<dyn VectorStore>, MissingVectorStore> {
        self.0.require(VECTOR_STORE).map_err(MissingVectorStore)
    }
}

#[derive(Debug)]
pub struct MissingVectorStore(MissingBond);

impl fmt::Display for MissingVectorStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(
            "AIVectorStore provider not configured. Bond a ai-vector-store provider first.",
        )
    }
}

impl std::error::Error for MissingVectorStore {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

/// Provider settings. Both connection strings and keys may carry credentials.
#[derive(Default)]
pub struct Config {
    pub connection_string: Option<SecretValue>,
    pub api_key: Option<SecretValue>,
    pub provider_options: Map<String, Value>,
}

/// A nonempty embedding with finite components.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(try_from = "Vec<f32>")]
pub struct Embedding(Vec<f32>);

impl Embedding {
    /// Borrow the embedding components.
    pub fn as_slice(&self) -> &[f32] {
        &self.0
    }

    /// Check the collection's fixed dimensionality.
    pub fn validate_dimension(&self, dimension: NonZeroUsize) -> Result<(), VectorError> {
        if self.0.len() != dimension.get() {
            return Err(VectorError::DimensionConflict);
        }
        Ok(())
    }
}

impl TryFrom<Vec<f32>> for Embedding {
    type Error = VectorError;

    fn try_from(value: Vec<f32>) -> Result<Self, Self::Error> {
        if value.is_empty() || value.iter().any(|component| !component.is_finite()) {
            return Err(VectorError::InvalidEmbedding);
        }
        Ok(Self(value))
    }
}

/// Distance used when ranking records within a collection.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Metric {
    #[default]
    Cosine,
    Euclidean,
    InnerProduct,
}

/// Schema for a collection with fixed-size embeddings.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Collection {
    pub name: String,
    pub dimension: NonZeroUsize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metric: Option<Metric>,
}

/// A vector record with optional source content and metadata.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Record {
    pub id: String,
    pub embedding: Embedding,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub metadata: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

/// Supported values for metadata equality comparisons.
#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Scalar {
    Boolean(bool),
    Number(Number),
    Text(String),
}

/// A list of numeric and text values for a membership filter.
#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Membership {
    Numbers(Vec<Number>),
    Text(Vec<String>),
    Mixed(Vec<MembershipValue>),
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum MembershipValue {
    Number(Number),
    Text(String),
}

impl Membership {
    pub fn is_empty(&self) -> bool {
        match self {
            Self::Numbers(values) => values.is_empty(),
            Self::Text(values) => values.is_empty(),
            Self::Mixed(values) => values.is_empty(),
        }
    }
}

/// Metadata predicate and its typed operand.
#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "operator", content = "value", rename_all = "lowercase")]
pub enum Condition {
    Eq(Scalar),
    Ne(Scalar),
    Gt(Number),
    Gte(Number),
    Lt(Number),
    Lte(Number),
    In(Membership),
}

/// One metadata field and its predicate.
#[derive(Clone, Deserialize, Serialize)]
pub struct Filter {
    pub field: String,
    #[serde(flatten)]
    pub condition: Condition,
}

/// A query for neighbors within a collection's fixed dimensionality.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    pub embedding: Embedding,
    #[serde(default = "default_top_k")]
    pub top_k: NonZeroUsize,
    #[serde(rename = "filter", default, skip_serializing_if = "Vec::is_empty")]
    pub filters: Vec<Filter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_score: Option<f64>,
}

impl Query {
    /// Search for up to ten nearest vectors.
    pub fn new(embedding: Embedding) -> Self {
        Self {
            embedding,
            top_k: default_top_k(),
            filters: Vec::new(),
            min_score: None,
        }
    }
}

fn default_top_k() -> NonZeroUsize {
    NonZeroUsize::new(10).expect("positive result count")
}

/// A matching record and its score, with higher scores ranked first.
#[derive(Debug, Deserialize, Serialize)]
pub struct Match {
    pub record: Record,
    pub score: f64,
}

/// Safe vector store errors that exclude document data and connection details.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum VectorError {
    InvalidConfiguration,
    InvalidInput,
    InvalidEmbedding,
    InvalidResponse,
    DimensionConflict,
    NotFound,
    Unavailable,
    TimedOut,
    Rejected(u16),
}

impl fmt::Display for VectorError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfiguration => formatter.write_str("invalid vector store configuration"),
            Self::InvalidInput => formatter.write_str("invalid vector store request"),
            Self::InvalidEmbedding => {
                formatter.write_str("an embedding must contain finite values")
            }
            Self::InvalidResponse => formatter.write_str("invalid vector store response"),
            Self::DimensionConflict => {
                formatter.write_str("embedding dimension conflicts with the collection")
            }
            Self::NotFound => formatter.write_str("vector collection was not found"),
            Self::Unavailable => formatter.write_str("vector store unavailable"),
            Self::TimedOut => formatter.write_str("vector store request timed out"),
            Self::Rejected(status) => {
                write!(formatter, "vector store rejected the request ({status})")
            }
        }
    }
}

impl std::error::Error for VectorError {}

impl From<HttpError> for VectorError {
    fn from(error: HttpError) -> Self {
        match error {
            HttpError::InvalidConfiguration => Self::InvalidConfiguration,
            HttpError::InvalidRequest => Self::InvalidInput,
            HttpError::Unavailable => Self::Unavailable,
            HttpError::TimedOut => Self::TimedOut,
            HttpError::Rejected(404) => Self::NotFound,
            HttpError::Rejected(status) => Self::Rejected(status),
            HttpError::InvalidResponse => Self::InvalidResponse,
        }
    }
}

impl From<DatabaseError> for VectorError {
    fn from(error: DatabaseError) -> Self {
        if error.code() == Some("42P01") {
            return Self::NotFound;
        }
        match error.kind() {
            ErrorKind::Connection => Self::Unavailable,
            ErrorKind::InvalidParameters => Self::InvalidInput,
            _ => Self::InvalidResponse,
        }
    }
}

/// A swappable backend for fixed-dimension collections and their vectors.
#[async_trait]
pub trait VectorStore: Send + Sync {
    fn name(&self) -> &'static str;
    /// Creating an existing collection with the same dimension succeeds.
    async fn create_collection(&self, collection: &Collection) -> Result<(), VectorError>;
    async fn delete_collection(&self, name: &str) -> Result<(), VectorError>;
    async fn list_collections(&self) -> Result<Vec<String>, VectorError>;
    async fn upsert(&self, name: &str, records: &[Record]) -> Result<(), VectorError>;
    async fn query(&self, name: &str, query: &Query) -> Result<Vec<Match>, VectorError>;
    async fn fetch(&self, name: &str, ids: &[String]) -> Result<Vec<Record>, VectorError>;
    async fn delete(&self, name: &str, ids: &[String]) -> Result<(), VectorError>;
}
