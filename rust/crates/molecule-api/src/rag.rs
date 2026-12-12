//! Typed document retrieval and grounded answer contracts.

use std::{fmt, num::NonZeroUsize, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

use crate::{
    ai::Usage,
    bond::{Category, Registry},
    vector::Filter,
};

pub const RAG: Category<dyn RagProvider> = Category::new("ai-rag");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Document {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub metadata: Map<String, Value>,
}

pub struct Ingest {
    pub collection: String,
    pub documents: Vec<Document>,
    pub model: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
pub struct Indexed {
    pub indexed: usize,
    pub dimension: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Source {
    pub id: String,
    pub score: f64,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub metadata: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

#[derive(Default)]
pub struct Question {
    pub collection: String,
    pub query: String,
    pub top_k: Option<NonZeroUsize>,
    pub filter: Vec<Filter>,
    pub min_score: Option<f64>,
    pub system: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub cancellation: CancellationToken,
}

#[derive(Clone, Debug, Serialize)]
pub struct Answer {
    pub answer: String,
    pub sources: Vec<Source>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Error {
    MissingProvider,
    MissingChat,
    ChatConfiguration(String),
    MissingRetrieval,
    RetrievalFailed,
    GenerationFailed,
    GenerationRejected(GenerationRejection),
    InvalidInput,
    SizeLimit,
    Cancelled,
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::MissingProvider => "RAG provider is not bonded",
            Self::MissingChat => "RAG chat provider is not bonded",
            Self::ChatConfiguration(message) => message,
            Self::MissingRetrieval => "RAG retrieval providers are not bonded",
            Self::RetrievalFailed => "RAG retrieval operation failed",
            Self::GenerationFailed | Self::GenerationRejected(_) => {
                "AI generation failed while producing a grounded answer"
            }
            Self::InvalidInput => "invalid RAG request",
            Self::SizeLimit => "RAG request or answer exceeded its size limit",
            Self::Cancelled => "RAG request was cancelled",
        })
    }
}

impl std::error::Error for Error {}

/// The provider's structured error key. Raw provider messages are discarded.
#[derive(Clone, Eq, PartialEq)]
pub struct GenerationRejection(Option<String>);

impl GenerationRejection {
    pub fn new(error_key: Option<String>) -> Self {
        Self(error_key)
    }

    /// Return the opaque and untrusted key for explicit handling by the caller.
    pub fn error_key(&self) -> Option<&str> {
        self.0.as_deref()
    }
}

impl fmt::Debug for GenerationRejection {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("GenerationRejection")
    }
}

#[async_trait]
pub trait RagProvider: Send + Sync {
    fn name(&self) -> &str;

    async fn ingest(&self, input: Ingest) -> Result<Indexed, Error>;

    async fn query(&self, input: Question) -> Result<Answer, Error>;

    async fn remove(&self, collection: &str, ids: &[String]) -> Result<(), Error>;
}

pub fn bond_named(registry: &Registry, name: &str, provider: Arc<dyn RagProvider>) {
    registry.bond_named(RAG, name, provider.clone());
    registry.get_or_bond(RAG, provider);
}

pub fn provider(registry: &Registry, name: Option<&str>) -> Result<Arc<dyn RagProvider>, Error> {
    let selected = if let Some(name) = name.filter(|name| !name.is_empty()) {
        registry.get_named(RAG, name)
    } else {
        registry.get(RAG).or_else(|| {
            let mut named = registry.named_in_order(RAG).into_iter();
            let (_, candidate) = named.next()?;
            named.next().is_none().then_some(candidate)
        })
    };
    selected.ok_or(Error::MissingProvider)
}
