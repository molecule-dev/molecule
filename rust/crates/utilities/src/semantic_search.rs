//! Semantic discovery over the application's embedding and vector store bonds.

use std::fmt;
use std::num::NonZeroUsize;

use molecule_api::bond::{MissingBond, Registry};
use molecule_api::embeddings::{EMBEDDINGS, Options};
use molecule_api::http::HttpError;
use molecule_api::vector::{Collection, Filter, Metric, Query, Record, VECTOR_STORE, VectorError};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Document {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub metadata: Map<String, Value>,
}

pub struct IndexDocuments {
    pub collection: String,
    pub documents: Vec<Document>,
    pub model: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct IndexResult {
    pub indexed: usize,
    pub dimension: usize,
}

pub struct SearchParams {
    pub collection: String,
    pub query: String,
    pub top_k: Option<NonZeroUsize>,
    pub filter: Vec<Filter>,
    pub min_score: Option<f64>,
    pub model: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SearchHit {
    pub id: String,
    pub score: f64,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub metadata: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

#[derive(Debug)]
pub enum Error {
    MissingBond(MissingBond),
    Embedding(HttpError),
    Store(VectorError),
    InvalidBatch,
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingBond(error) => fmt::Display::fmt(error, out),
            Self::Embedding(error) => write!(out, "embedding request failed ({error})"),
            Self::Store(error) => write!(out, "semantic search store failed ({error})"),
            Self::InvalidBatch => {
                out.write_str("embedding batch does not match the document corpus")
            }
        }
    }
}

impl std::error::Error for Error {}

/// Upsert a document corpus, creating a cosine collection on its first nonempty batch.
pub async fn index_documents(
    registry: &Registry,
    params: IndexDocuments,
) -> Result<IndexResult, Error> {
    let IndexDocuments {
        collection,
        documents,
        model,
    } = params;
    if documents.is_empty() {
        return Ok(IndexResult::default());
    }
    let embeddings = registry.require(EMBEDDINGS).map_err(Error::MissingBond)?;
    let store = registry.require(VECTOR_STORE).map_err(Error::MissingBond)?;
    let texts = documents
        .iter()
        .map(|document| document.text.clone())
        .collect::<Vec<_>>();
    let vectors = if let Some(model) = model.filter(|value| !value.is_empty()) {
        embeddings
            .embed(
                &texts,
                Options {
                    model: Some(model),
                    ..Options::default()
                },
            )
            .await
            .map_err(Error::Embedding)?
            .embeddings
    } else {
        embeddings
            .embed_documents(&texts)
            .await
            .map_err(Error::Embedding)?
    };
    let dimension = vectors
        .first()
        .and_then(|vector| NonZeroUsize::new(vector.as_slice().len()))
        .ok_or(Error::InvalidBatch)?;
    if vectors.len() != documents.len()
        || vectors
            .iter()
            .any(|vector| vector.as_slice().len() != dimension.get())
    {
        return Err(Error::InvalidBatch);
    }
    if !store
        .list_collections()
        .await
        .map_err(Error::Store)?
        .contains(&collection)
    {
        store
            .create_collection(&Collection {
                name: collection.clone(),
                dimension,
                metric: Some(Metric::Cosine),
            })
            .await
            .map_err(Error::Store)?;
    }
    let records = documents
        .into_iter()
        .zip(vectors)
        .map(|(document, embedding)| Record {
            id: document.id,
            content: Some(document.text),
            metadata: document.metadata,
            embedding,
        })
        .collect::<Vec<_>>();
    store
        .upsert(&collection, &records)
        .await
        .map_err(Error::Store)?;
    Ok(IndexResult {
        indexed: records.len(),
        dimension: dimension.get(),
    })
}

/// Find the most similar documents subject to the supplied metadata and score constraints.
pub async fn search(registry: &Registry, params: SearchParams) -> Result<Vec<SearchHit>, Error> {
    let embeddings = registry.require(EMBEDDINGS).map_err(Error::MissingBond)?;
    let store = registry.require(VECTOR_STORE).map_err(Error::MissingBond)?;
    let embedding = if let Some(model) = params.model.filter(|value| !value.is_empty()) {
        let batch = embeddings
            .embed(
                &[params.query],
                Options {
                    model: Some(model),
                    ..Options::default()
                },
            )
            .await
            .map_err(Error::Embedding)?;
        let [embedding] = batch
            .embeddings
            .try_into()
            .map_err(|_| Error::InvalidBatch)?;
        embedding
    } else {
        embeddings
            .embed_query(params.query)
            .await
            .map_err(Error::Embedding)?
    };
    let mut query = Query::new(embedding);
    if let Some(top_k) = params.top_k {
        query.top_k = top_k;
    }
    query.filters = params.filter;
    query.min_score = params.min_score;
    Ok(store
        .query(&params.collection, &query)
        .await
        .map_err(Error::Store)?
        .into_iter()
        .map(|hit| SearchHit {
            id: hit.record.id,
            score: hit.score,
            metadata: hit.record.metadata,
            content: hit.record.content,
        })
        .collect())
}

/// Remove the named documents using the currently bonded vector store.
pub async fn remove_documents(
    registry: &Registry,
    collection: &str,
    ids: &[String],
) -> Result<(), Error> {
    registry
        .require(VECTOR_STORE)
        .map_err(Error::MissingBond)?
        .delete(collection, ids)
        .await
        .map_err(Error::Store)
}
