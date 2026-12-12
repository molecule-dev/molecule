use std::collections::BTreeMap;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use bytes::Bytes;
use molecule_api::{
    bond::Registry,
    config::CONFIG,
    http::HttpError,
    search::{
        BulkIndexResult, Document, FacetCount, FieldType, FilterValue, IndexDocument, IndexSchema,
        SEARCH, SearchError, SearchHit, SearchProvider, SearchQuery, SearchResult, SuggestOptions,
        Suggestion,
    },
    secrets::{self, Definition, Definitions, SecretValue},
};
use reqwest::header::HeaderName;
use reqwest::{Method, RequestBuilder, StatusCode};
use serde::Deserialize;
use serde_json::json;

use crate::{Http, Result, accepted, body, field, json, page, record, send, sorts, suggestion};

const API_KEY: &str = "TYPESENSE_API_KEY";
const HOST: &str = "TYPESENSE_HOST";

/// Declare the connection settings used by the application search bond.
pub fn register_typesense_definitions(definitions: &Definitions) {
    let mut host = Definition::required(
        HOST,
        "Typesense host — Hostname of your Typesense node (Typesense Cloud or self-hosted).",
    );
    host.example = Some("localhost".to_owned());
    definitions.register(host);
    definitions.register(Definition::required(API_KEY, "Typesense API key — The API key you configured when launching Typesense (or from Typesense Cloud)."));
}

/// One or more nodes of the same Typesense cluster with a shared API key.
pub struct TypesenseOptions {
    pub endpoints: Vec<String>,
    pub api_key: Option<SecretValue>,
    pub connection_timeout: Duration,
    pub num_retries: usize,
}

impl Default for TypesenseOptions {
    fn default() -> Self {
        Self {
            endpoints: Vec::new(),
            api_key: None,
            connection_timeout: Duration::from_secs(5),
            num_retries: 3,
        }
    }
}

/// Typesense provider with per-document outcomes for bulk writes.
pub struct Typesense {
    nodes: Vec<Http>,
    preferred: AtomicUsize,
    retries: usize,
}

impl Typesense {
    /// Connect to a configured Typesense endpoint.
    pub fn new(endpoint: &str, api_key: &str, timeout: Duration) -> Result<Self> {
        Self::connect(&[endpoint], api_key, timeout, 0)
    }

    fn connect(
        endpoints: &[impl AsRef<str>],
        api_key: &str,
        timeout: Duration,
        retries: usize,
    ) -> Result<Self> {
        if endpoints.is_empty() || api_key.is_empty() {
            return Err(SearchError::InvalidConfiguration);
        }
        let name = HeaderName::from_static("x-typesense-api-key");
        let nodes = endpoints
            .iter()
            .map(|endpoint| {
                Http::new(
                    endpoint.as_ref(),
                    Some((name.clone(), api_key.to_owned())),
                    timeout,
                )
                .map_err(SearchError::from)
            })
            .collect::<Result<_>>()?;
        Ok(Self {
            nodes,
            preferred: AtomicUsize::new(0),
            retries,
        })
    }

    /// Read TYPESENSE_URL or the configured host, port, and protocol.
    pub fn from_environment() -> Result<Self> {
        let options = TypesenseOptions::default();
        let endpoint = configured_endpoint(secrets::environment);
        let key = secrets::environment(API_KEY).ok_or(SearchError::InvalidConfiguration)?;
        Self::connect(
            &[endpoint],
            key.expose(),
            options.connection_timeout,
            options.num_retries,
        )
    }

    /// Select the application's Typesense provider and honor an existing search bond.
    pub async fn application_provider(
        registry: &Registry,
        mut options: TypesenseOptions,
    ) -> Result<Arc<dyn SearchProvider>> {
        if let Some(provider) = registry.get(SEARCH) {
            return Ok(provider);
        }
        if options.endpoints.is_empty() {
            let config = registry.get(CONFIG);
            options.endpoints.push(configured_endpoint(|key| {
                config
                    .as_ref()
                    .map_or_else(|| secrets::environment(key), |config| config.get(key))
            }));
        }
        let key = match options.api_key {
            Some(key) => key,
            None => secrets::get_required(registry, API_KEY)
                .await
                .map_err(|_| SearchError::InvalidConfiguration)?,
        };
        let provider = Self::connect(
            &options.endpoints,
            key.expose(),
            options.connection_timeout,
            options.num_retries,
        )?;
        Ok(registry.get_or_bond(SEARCH, Arc::new(provider)))
    }

    async fn send_request(
        &self,
        retry: bool,
        build: impl Fn(&Http) -> Result<RequestBuilder> + Send,
    ) -> Result<reqwest::Response> {
        let mut node = self.preferred.load(Ordering::Relaxed);
        let mut remaining = if retry { self.retries } else { 0 };
        loop {
            let response = send(build(&self.nodes[node])?).await;
            let retryable = response
                .as_ref()
                .is_ok_and(|response| response.status().is_server_error())
                || matches!(&response, Err(HttpError::TimedOut | HttpError::Unavailable));
            if remaining == 0 || !retryable {
                if !retryable && response.is_ok() {
                    self.preferred.store(node, Ordering::Relaxed);
                }
                return response.map_err(SearchError::from);
            }
            remaining -= 1;
            node = (node + 1) % self.nodes.len();
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    async fn lookup(
        &self,
        name: &str,
        mut params: Vec<(&str, String)>,
        fields: Option<&[String]>,
    ) -> Result<Response> {
        let fields = if let Some(fields) = fields {
            for name in fields {
                field(name)?;
            }
            fields.join(",")
        } else {
            let response = self
                .send_request(true, |http| {
                    Ok(http.request(Method::GET, &["collections", name])?)
                })
                .await?;
            let schema: Collection = json(accepted(response)?).await?;
            schema
                .fields
                .into_iter()
                .filter(|field| matches!(field.kind.as_str(), "string" | "string[]") && field.index)
                .map(|field| field.name)
                .collect::<Vec<_>>()
                .join(",")
        };
        params.push(("query_by", fields));
        let response = self
            .send_request(true, |http| {
                Ok(http
                    .request(Method::GET, &["collections", name, "documents", "search"])?
                    .query(&params))
            })
            .await?;
        Ok(json(accepted(response)?).await?)
    }
}

fn configured_endpoint(get: impl Fn(&str) -> Option<SecretValue>) -> String {
    if let Some(endpoint) = get("TYPESENSE_URL") {
        return endpoint.expose().to_owned();
    }
    let host = get(HOST);
    let port = get("TYPESENSE_PORT");
    let protocol = get("TYPESENSE_PROTOCOL");
    let host = host.as_ref().map_or("localhost", SecretValue::expose);
    let port = port.as_ref().map_or("8108", SecretValue::expose);
    let protocol = protocol.as_ref().map_or("http", SecretValue::expose);
    format!("{protocol}://{host}:{port}")
}

#[derive(Deserialize)]
struct Collection {
    fields: Vec<CollectionField>,
}

#[derive(Deserialize)]
struct CollectionField {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    index: bool,
}

#[derive(Deserialize)]
struct Response {
    found: u64,
    #[serde(default)]
    hits: Vec<Hit>,
    #[serde(default)]
    facet_counts: Vec<Facet>,
}

#[derive(Deserialize)]
struct Facet {
    field_name: String,
    counts: Vec<FacetCount>,
}

#[derive(Deserialize)]
struct Highlight {
    field: String,
    snippet: Option<String>,
}

#[derive(Deserialize)]
struct Hit {
    document: Document,
    #[serde(default)]
    text_match: f64,
    #[serde(default)]
    highlights: Vec<Highlight>,
}

#[derive(Deserialize)]
struct ImportResult {
    success: bool,
    code: Option<u16>,
}

#[async_trait]
impl SearchProvider for Typesense {
    async fn create_index(&self, name: &str, schema: Option<&IndexSchema>) -> Result<()> {
        let mut fields = Vec::new();
        if let Some(schema) = schema {
            for (name, kind) in &schema.fields {
                field(name)?;
                let optional = matches!(kind, FieldType::Text);
                let kind = match kind {
                    FieldType::Text => "string*",
                    FieldType::Keyword => "string",
                    FieldType::Number => "float",
                    FieldType::Boolean => "bool",
                    FieldType::Date => "int64",
                    FieldType::Geo => "geopoint",
                };
                let mut definition = json!({
                    "name": name,
                    "type": kind,
                    "facet": schema.filterable_fields.contains(name),
                    "sort": schema.sortable_fields.contains(name),
                });
                if optional {
                    definition["optional"] = json!(true);
                }
                fields.push(definition);
            }
        } else {
            fields.push(json!({ "name": ".*", "type": "auto" }));
        }
        let payload = json!({ "name": name, "fields": fields, "enable_nested_fields": true });
        let response = self
            .send_request(false, |http| {
                Ok(http.request(Method::POST, &["collections"])?.json(&payload))
            })
            .await?;
        if response.status() != StatusCode::CONFLICT {
            accepted(response)?;
        }
        Ok(())
    }

    async fn delete_index(&self, name: &str) -> Result<()> {
        let response = self
            .send_request(false, |http| {
                Ok(http.request(Method::DELETE, &["collections", name])?)
            })
            .await?;
        accepted(response)?;
        Ok(())
    }

    async fn index(&self, name: &str, id: &str, document: &Document) -> Result<()> {
        let payload = record(id, document);
        let response = self
            .send_request(true, |http| {
                Ok(http
                    .request(Method::POST, &["collections", name, "documents"])?
                    .query(&[("action", "upsert")])
                    .json(&payload))
            })
            .await?;
        accepted(response)?;
        Ok(())
    }

    async fn bulk_index(&self, name: &str, documents: &[IndexDocument]) -> Result<BulkIndexResult> {
        let mut result = BulkIndexResult::default();
        if documents.is_empty() {
            return Ok(result);
        }
        let mut records = Vec::new();
        for document in documents {
            serde_json::to_writer(&mut records, &record(&document.id, &document.document))
                .map_err(|_| SearchError::InvalidInput)?;
            records.push(b'\n');
        }
        let records = Bytes::from(records);
        let response = self
            .send_request(true, |http| {
                Ok(http
                    .request(Method::POST, &["collections", name, "documents", "import"])?
                    .query(&[("action", "upsert")])
                    .header(reqwest::header::CONTENT_TYPE, "text/plain")
                    .body(records.clone()))
            })
            .await?;
        let bytes = body(accepted(response)?).await?;
        let text = std::str::from_utf8(&bytes).map_err(|_| SearchError::InvalidResponse)?;
        let outcomes = text
            .lines()
            .map(serde_json::from_str::<ImportResult>)
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| SearchError::InvalidResponse)?;
        if outcomes.len() != documents.len() {
            return Err(SearchError::InvalidResponse);
        }
        for (outcome, document) in outcomes.into_iter().zip(documents) {
            if outcome.success {
                result.indexed += 1;
            } else {
                result.failed += 1;
                let error = outcome.code.map_or_else(
                    || SearchError::InvalidInput.to_string(),
                    |code| SearchError::Rejected(code).to_string(),
                );
                result.errors.insert(document.id.clone(), error);
            }
        }
        Ok(result)
    }

    async fn search(&self, name: &str, query: &SearchQuery) -> Result<SearchResult> {
        let start = Instant::now();
        let text = query.text.trim();
        let mut params = vec![
            (
                "q",
                if text.is_empty() {
                    "*".into()
                } else {
                    text.to_owned()
                },
            ),
            ("page", query.page.to_string()),
            ("per_page", query.per_page.to_string()),
        ];
        let filters = query
            .filters
            .iter()
            .map(|(key, value)| {
                field(key)?;
                let value = match value {
                    FilterValue::Boolean(value) => value.to_string(),
                    FilterValue::Number(value) => value.to_string(),
                    FilterValue::Text(value) if !value.contains('`') => format!("`{value}`"),
                    FilterValue::Text(_) | FilterValue::Json(_) => {
                        return Err(SearchError::InvalidInput);
                    }
                };
                Ok(format!("{key}:={value}"))
            })
            .collect::<Result<Vec<_>>>()?;
        for (key, values, join) in [
            ("filter_by", &filters, " && "),
            ("sort_by", &sorts(query)?, ","),
            ("facet_by", &query.facets, ","),
        ] {
            if !values.is_empty() {
                params.push((key, values.join(join)));
            }
        }
        if query.highlight {
            params.push(("highlight_full_fields", "*".into()));
        }
        let response = self.lookup(name, params, None).await?;
        let mut result = page(query, start);
        result.total = response.found;
        result.hits = response
            .hits
            .into_iter()
            .map(|hit| {
                let mut document = hit.document;
                let id = document
                    .remove("id")
                    .and_then(|id| id.as_str().map(str::to_owned))
                    .ok_or(SearchError::InvalidResponse)?;
                let highlights = if query.highlight {
                    hit.highlights
                        .into_iter()
                        .filter_map(|highlight| {
                            highlight
                                .snippet
                                .map(|snippet| (highlight.field, vec![snippet]))
                        })
                        .collect()
                } else {
                    BTreeMap::new()
                };
                Ok(SearchHit {
                    id,
                    score: hit.text_match,
                    document,
                    highlights,
                })
            })
            .collect::<Result<_>>()?;
        if !response.facet_counts.is_empty() {
            result.facets = Some(
                response
                    .facet_counts
                    .into_iter()
                    .map(|facet| (facet.field_name, facet.counts))
                    .collect(),
            );
        }
        Ok(result)
    }

    async fn delete(&self, name: &str, id: &str) -> Result<()> {
        let response = self
            .send_request(false, |http| {
                Ok(http.request(Method::DELETE, &["collections", name, "documents", id])?)
            })
            .await?;
        accepted(response)?;
        Ok(())
    }

    async fn suggest(
        &self,
        name: &str,
        text: &str,
        options: &SuggestOptions,
    ) -> Result<Vec<Suggestion>> {
        let mut params = vec![
            ("q", text.to_owned()),
            ("per_page", options.limit.to_string()),
            ("prefix", "true".into()),
        ];
        if options.fuzzy {
            params.push(("num_typos", "2".into()));
        }
        let response = self.lookup(name, params, options.fields.as_deref()).await?;
        Ok(response
            .hits
            .into_iter()
            .map(|hit| Suggestion {
                text: suggestion(&hit.document, options.fields.as_deref().unwrap_or_default()),
                score: hit.text_match,
                highlighted: None,
            })
            .collect())
    }

    async fn get_document(&self, name: &str, id: &str) -> Result<Option<Document>> {
        let response = self
            .send_request(true, |http| {
                Ok(http.request(Method::GET, &["collections", name, "documents", id])?)
            })
            .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let mut document: Document = json(accepted(response)?).await?;
        document.remove("id");
        Ok(Some(document))
    }
}
