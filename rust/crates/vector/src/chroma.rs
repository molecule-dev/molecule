use std::num::NonZeroUsize;
use std::time::Duration;

use async_trait::async_trait;
use molecule_api::vector::{
    Collection, Condition, Embedding, Filter, Match, Membership, Metric, Query, Record,
    VectorError, VectorStore,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use reqwest::header::AUTHORIZATION;
use reqwest::{Method, RequestBuilder, Url};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::Result;

const CONTENT: &str = "_content";
const PAGE_SIZE: usize = 100;
type Metadata = Map<String, Value>;

/// Chroma tenant, database and collection namespace.
pub struct ChromaOptions {
    pub tenant: String,
    pub database: String,
    pub collection_prefix: String,
    pub default_metric: Metric,
}

impl Default for ChromaOptions {
    fn default() -> Self {
        Self {
            tenant: "default_tenant".to_owned(),
            database: "default_database".to_owned(),
            collection_prefix: "mol_".to_owned(),
            default_metric: Metric::Cosine,
        }
    }
}

/// ChromaDB vector store using the v2 HTTP API.
pub struct Chroma {
    http: ServiceClient,
    options: ChromaOptions,
}

impl Chroma {
    /// Configure access to a Chroma endpoint and a collection namespace.
    pub fn new(endpoint: &str, api_key: Option<&str>, options: ChromaOptions) -> Result<Self> {
        let credential = api_key
            .filter(|key| !key.is_empty())
            .map(|key| (AUTHORIZATION, format!("Bearer {key}")));
        if credential.is_some() {
            let url = Url::parse(endpoint).map_err(|_| VectorError::InvalidConfiguration)?;
            if !secure_endpoint(&url) {
                return Err(VectorError::InvalidConfiguration);
            }
        }
        Ok(Self {
            http: ServiceClient::new(endpoint, credential, Duration::from_secs(30))?,
            options,
        })
    }

    /// Read CHROMA_URL and CHROMA_API_KEY with the supplied namespace options.
    pub fn from_environment(options: ChromaOptions) -> Result<Self> {
        let url =
            std::env::var("CHROMA_URL").unwrap_or_else(|_| "http://localhost:8000".to_owned());
        let key = std::env::var("CHROMA_API_KEY").ok();
        Self::new(&url, key.as_deref(), options)
    }

    fn request(&self, method: Method, path: &[&str]) -> Result<RequestBuilder> {
        let mut segments = vec![
            "api",
            "v2",
            "tenants",
            &self.options.tenant,
            "databases",
            &self.options.database,
            "collections",
        ];
        segments.extend_from_slice(path);
        Ok(self.http.request(method, &segments)?)
    }

    fn collection_name(&self, name: &str) -> String {
        format!("{}{name}", self.options.collection_prefix)
    }

    async fn collection(&self, name: &str) -> Result<Info> {
        let request = self.request(Method::GET, &[&self.collection_name(name)])?;
        Ok(json(accepted(send(request).await?)?).await?)
    }
}

#[derive(Deserialize)]
struct Info {
    id: String,
    name: String,
    dimension: Option<NonZeroUsize>,
    metadata: Option<CollectionMetadata>,
}

#[derive(Deserialize)]
struct CollectionMetadata {
    #[serde(rename = "_mol_dimension")]
    dimension: Option<NonZeroUsize>,
    #[serde(rename = "_mol_metric")]
    metric: Option<Metric>,
}

impl Info {
    fn dimension(&self) -> Result<NonZeroUsize> {
        self.metadata
            .as_ref()
            .and_then(|meta| meta.dimension)
            .or(self.dimension)
            .ok_or(VectorError::InvalidResponse)
    }

    fn metric(&self, default: Metric) -> Metric {
        self.metadata
            .as_ref()
            .and_then(|meta| meta.metric)
            .unwrap_or(default)
    }
}

#[derive(Deserialize)]
struct GetResponse {
    ids: Vec<String>,
    embeddings: Option<Vec<Option<Embedding>>>,
    metadatas: Option<Vec<Option<Metadata>>>,
}

#[derive(Deserialize)]
struct QueryResponse {
    ids: Vec<Vec<String>>,
    embeddings: Option<Vec<Vec<Option<Embedding>>>>,
    metadatas: Option<Vec<Vec<Option<Metadata>>>>,
    distances: Option<Vec<Vec<Option<f64>>>>,
}

#[async_trait]
impl VectorStore for Chroma {
    fn name(&self) -> &'static str {
        "chroma"
    }

    async fn create_collection(&self, collection: &Collection) -> Result<()> {
        let metric = collection.metric.unwrap_or(self.options.default_metric);
        let space = match metric {
            Metric::Cosine => "cosine",
            Metric::Euclidean => "l2",
            Metric::InnerProduct => "ip",
        };
        let request = self.request(Method::POST, &[])?.json(&json!({
            "name": self.collection_name(&collection.name),
            "get_or_create": true,
            "configuration": { "hnsw": { "space": space } },
            "metadata": {
                "_mol_dimension": collection.dimension,
                "_mol_metric": metric,
            },
        }));
        let info: Info = json(accepted(send(request).await?)?).await?;
        if info.dimension()? != collection.dimension {
            return Err(VectorError::DimensionConflict);
        }
        Ok(())
    }

    async fn delete_collection(&self, name: &str) -> Result<()> {
        let request = self.request(Method::DELETE, &[&self.collection_name(name)])?;
        accepted(send(request).await?)?;
        Ok(())
    }

    async fn list_collections(&self) -> Result<Vec<String>> {
        let mut names = Vec::new();
        let mut offset = 0;
        loop {
            let request = self
                .request(Method::GET, &[])?
                .query(&[("limit", PAGE_SIZE), ("offset", offset)]);
            let collections: Vec<Info> = json(accepted(send(request).await?)?).await?;
            let count = collections.len();
            names.extend(collections.into_iter().filter_map(|info| {
                info.name
                    .strip_prefix(&self.options.collection_prefix)
                    .map(str::to_owned)
            }));
            if count < PAGE_SIZE {
                break;
            }
            offset += count;
        }
        names.sort();
        Ok(names)
    }

    async fn upsert(&self, name: &str, records: &[Record]) -> Result<()> {
        if records.is_empty() {
            return Ok(());
        }
        let collection = self.collection(name).await?;
        let dimension = collection.dimension()?;
        let mut ids = Vec::with_capacity(records.len());
        let mut embeddings = Vec::with_capacity(records.len());
        let mut metadata = Vec::with_capacity(records.len());
        for record in records {
            record.embedding.validate_dimension(dimension)?;
            ids.push(&record.id);
            embeddings.push(&record.embedding);
            let mut fields: Metadata = record
                .metadata
                .iter()
                .filter(|(key, value)| {
                    key.as_str() != CONTENT
                        && (value.is_string() || value.is_boolean() || value.is_number())
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            if let Some(content) = &record.content {
                fields.insert(CONTENT.to_owned(), json!(content));
            }
            metadata.push((!fields.is_empty()).then_some(fields));
        }
        let request = self
            .request(Method::POST, &[&collection.id, "upsert"])?
            .json(&json!({ "ids": ids, "embeddings": embeddings, "metadatas": metadata }));
        accepted(send(request).await?)?;
        Ok(())
    }

    async fn query(&self, name: &str, query: &Query) -> Result<Vec<Match>> {
        let collection = self.collection(name).await?;
        query
            .embedding
            .validate_dimension(collection.dimension()?)?;
        if query
            .filters
            .iter()
            .any(|filter| matches!(&filter.condition, Condition::In(values) if values.is_empty()))
        {
            return Ok(Vec::new());
        }
        let top_k = i32::try_from(query.top_k.get()).map_err(|_| VectorError::InvalidInput)?;
        let mut parameters = json!({
            "query_embeddings": [&query.embedding],
            "n_results": top_k,
            "include": ["embeddings", "metadatas", "distances"],
        });
        if !query.filters.is_empty() {
            parameters["where"] = predicates(&query.filters)?;
        }
        let request = self
            .request(Method::POST, &[&collection.id, "query"])?
            .json(&parameters);
        let response: QueryResponse = json(accepted(send(request).await?)?).await?;
        let ids = batch(response.ids)?;
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let embeddings = response.embeddings.map(batch).transpose()?;
        let metadata = response.metadatas.map(batch).transpose()?;
        let distances = batch(response.distances.ok_or(VectorError::InvalidResponse)?)?;
        let records = records(ids, embeddings, metadata)?;
        if records.len() != distances.len() {
            return Err(VectorError::InvalidResponse);
        }
        let metric = collection.metric(self.options.default_metric);
        Ok(records
            .into_iter()
            .zip(distances)
            .filter_map(|(record, distance)| {
                let record = record?;
                let distance = distance?;
                let score = match metric {
                    Metric::Cosine => 1.0 - distance,
                    Metric::Euclidean => 1.0 / (1.0 + distance),
                    Metric::InnerProduct => -distance,
                };
                query
                    .min_score
                    .is_none_or(|minimum| score >= minimum)
                    .then_some(Match { record, score })
            })
            .collect())
    }

    async fn fetch(&self, name: &str, ids: &[String]) -> Result<Vec<Record>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let collection = self.collection(name).await?;
        let request = self
            .request(Method::POST, &[&collection.id, "get"])?
            .json(&json!({ "ids": ids, "include": ["embeddings", "metadatas"] }));
        let response: GetResponse = json(accepted(send(request).await?)?).await?;
        Ok(
            records(response.ids, response.embeddings, response.metadatas)?
                .into_iter()
                .flatten()
                .collect(),
        )
    }

    async fn delete(&self, name: &str, ids: &[String]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let collection = self.collection(name).await?;
        let request = self
            .request(Method::POST, &[&collection.id, "delete"])?
            .json(&json!({ "ids": ids }));
        accepted(send(request).await?)?;
        Ok(())
    }
}

fn predicates(filters: &[Filter]) -> Result<Value> {
    let conditions = filters
        .iter()
        .map(|filter| {
            if filter.field.is_empty() || filter.field.starts_with('$') || filter.field == CONTENT {
                return Err(VectorError::InvalidInput);
            }
            let (operator, value) = match &filter.condition {
                Condition::Eq(value) => ("$eq", json!(value)),
                Condition::Ne(value) => ("$ne", json!(value)),
                Condition::Gt(value) => ("$gt", json!(value)),
                Condition::Gte(value) => ("$gte", json!(value)),
                Condition::Lt(value) => ("$lt", json!(value)),
                Condition::Lte(value) => ("$lte", json!(value)),
                // Chroma's $in requires one element type. Equality clauses preserve mixed lists.
                Condition::In(Membership::Mixed(values)) => {
                    let mut choices = values
                        .iter()
                        .map(|value| json!({ &filter.field: { "$eq": value } }))
                        .collect::<Vec<_>>();
                    if choices.len() == 1 {
                        return Ok(choices.pop().expect("checked one membership value"));
                    }
                    return Ok(json!({ "$or": choices }));
                }
                Condition::In(value) => ("$in", json!(value)),
            };
            Ok(json!({ &filter.field: { operator: value } }))
        })
        .collect::<Result<Vec<_>>>()?;
    if let [condition] = conditions.as_slice() {
        return Ok(condition.clone());
    }
    Ok(json!({ "$and": conditions }))
}

fn batch<T>(mut batches: Vec<Vec<T>>) -> Result<Vec<T>> {
    if batches.len() != 1 {
        return Err(VectorError::InvalidResponse);
    }
    Ok(batches.pop().expect("checked one result batch"))
}

fn records(
    ids: Vec<String>,
    embeddings: Option<Vec<Option<Embedding>>>,
    metadatas: Option<Vec<Option<Metadata>>>,
) -> Result<Vec<Option<Record>>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let embeddings = embeddings.unwrap_or_else(|| vec![None; ids.len()]);
    let metadatas = metadatas.unwrap_or_else(|| vec![None; ids.len()]);
    if ids.len() != embeddings.len() || ids.len() != metadatas.len() {
        return Err(VectorError::InvalidResponse);
    }
    Ok(ids
        .into_iter()
        .zip(embeddings)
        .zip(metadatas)
        .map(|((id, embedding), metadata)| {
            embedding.map(|embedding| {
                let mut metadata = metadata.unwrap_or_default();
                let content = match metadata.remove(CONTENT) {
                    Some(Value::String(value)) => Some(value),
                    _ => None,
                };
                Record {
                    id,
                    embedding,
                    metadata,
                    content,
                }
            })
        })
        .collect())
}
