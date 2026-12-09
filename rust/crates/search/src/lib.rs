//! Search providers for Elasticsearch, Meilisearch, Typesense, and SQL databases.

pub mod database;

use std::time::Instant;

use molecule_api::search::{Document, SearchError, SearchQuery, SearchResult};
use molecule_api_http::{ServiceClient as Http, accepted, body, json, send};
use serde_json::Value;

mod elasticsearch;
mod meilisearch;
mod typesense;

pub use elasticsearch::{Elasticsearch, ElasticsearchAuth, ElasticsearchOptions};
pub use meilisearch::{Meilisearch, MeilisearchOptions, register_meilisearch_definitions};
pub use typesense::{Typesense, TypesenseOptions, register_typesense_definitions};

type Result<T> = std::result::Result<T, SearchError>;

fn record(id: &str, fields: &Document) -> Document {
    let mut record = fields.clone();
    record.insert("id".into(), Value::String(id.to_owned()));
    record
}

fn sorts(query: &SearchQuery) -> Result<Vec<String>> {
    query
        .sort
        .iter()
        .map(|sort| {
            field(&sort.field)?;
            Ok(format!("{}:{}", sort.field, sort.direction.as_str()))
        })
        .collect()
}

fn field(name: &str) -> Result<()> {
    if name.is_empty()
        || !name.bytes().all(
            |byte| matches!(byte, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'.' | b'-'),
        )
    {
        return Err(SearchError::InvalidInput);
    }
    Ok(())
}

fn suggestion(document: &Document, fields: &[String]) -> String {
    fields
        .iter()
        .filter_map(|field| document.get(field))
        .find_map(Value::as_str)
        .or_else(|| {
            document
                .iter()
                .filter(|(field, _)| field.as_str() != "id" && !field.starts_with('_'))
                .find_map(|(_, value)| value.as_str())
        })
        .unwrap_or_default()
        .to_owned()
}

fn page(query: &SearchQuery, start: Instant) -> SearchResult {
    SearchResult {
        hits: Vec::new(),
        total: 0,
        page: query.page,
        per_page: query.per_page,
        facets: None,
        processing_time_ms: start.elapsed().as_millis().try_into().unwrap_or(u64::MAX),
    }
}
