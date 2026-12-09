use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use molecule_api::search::{
    BulkIndexResult, Document, FacetCount, FieldType, FilterValue, IndexDocument, IndexSchema,
    SearchError, SearchHit, SearchProvider, SearchQuery, SearchResult, SuggestOptions, Suggestion,
};
use reqwest::header::HeaderName;
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::json;

use crate::{Http, Result, accepted, body, field, json, page, record, send, sorts, suggestion};

/// Typesense provider with per-document outcomes for bulk writes.
pub struct Typesense {
    http: Http,
}

impl Typesense {
    /// Connect to a configured Typesense endpoint.
    pub fn new(endpoint: &str, api_key: &str, timeout: Duration) -> Result<Self> {
        if api_key.is_empty() {
            return Err(SearchError::InvalidConfiguration);
        }
        let name = HeaderName::from_static("x-typesense-api-key");
        Ok(Self {
            http: Http::new(endpoint, Some((name, api_key.to_owned())), timeout)?,
        })
    }

    /// Read TYPESENSE_URL or the configured host, port, and protocol.
    pub fn from_environment() -> Result<Self> {
        let endpoint = std::env::var("TYPESENSE_URL").unwrap_or_else(|_| {
            let host = std::env::var("TYPESENSE_HOST").unwrap_or_else(|_| "localhost".to_owned());
            let port = std::env::var("TYPESENSE_PORT").unwrap_or_else(|_| "8108".to_owned());
            let protocol =
                std::env::var("TYPESENSE_PROTOCOL").unwrap_or_else(|_| "http".to_owned());
            format!("{protocol}://{host}:{port}")
        });
        let key =
            std::env::var("TYPESENSE_API_KEY").map_err(|_| SearchError::InvalidConfiguration)?;
        Self::new(&endpoint, &key, Duration::from_secs(5))
    }

    async fn lookup(
        &self,
        name: &str,
        mut params: Vec<(&str, String)>,
        fields: &[String],
    ) -> Result<Response> {
        let fields = if fields.is_empty() {
            let request = self.http.request(Method::GET, &["collections", name])?;
            let schema: Collection = json(accepted(send(request).await?)?).await?;
            schema
                .fields
                .into_iter()
                .filter(|field| matches!(field.kind.as_str(), "string" | "string[]") && field.index)
                .map(|field| field.name)
                .collect::<Vec<_>>()
                .join(",")
        } else {
            for name in fields {
                field(name)?;
            }
            fields.join(",")
        };
        params.push(("query_by", fields));
        let request = self
            .http
            .request(Method::GET, &["collections", name, "documents", "search"])?
            .query(&params);
        Ok(json(accepted(send(request).await?)?).await?)
    }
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
                let kind = match kind {
                    FieldType::Text | FieldType::Keyword => "string",
                    FieldType::Number => "float",
                    FieldType::Boolean => "bool",
                    FieldType::Date => "int64",
                    FieldType::Geo => "geopoint",
                };
                fields.push(json!({
                    "name": name,
                    "type": kind,
                    "facet": schema.filterable_fields.contains(name),
                    "sort": schema.sortable_fields.contains(name),
                }));
            }
        } else {
            fields.push(json!({ "name": ".*", "type": "auto" }));
        }
        let request = self
            .http
            .request(Method::POST, &["collections"])?
            .json(&json!({ "name": name, "fields": fields, "enable_nested_fields": true }));
        accepted(send(request).await?)?;
        Ok(())
    }

    async fn delete_index(&self, name: &str) -> Result<()> {
        accepted(send(self.http.request(Method::DELETE, &["collections", name])?).await?)?;
        Ok(())
    }

    async fn index(&self, name: &str, id: &str, document: &Document) -> Result<()> {
        let request = self
            .http
            .request(Method::POST, &["collections", name, "documents"])?
            .query(&[("action", "upsert")])
            .json(&record(id, document));
        accepted(send(request).await?)?;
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
        let request = self
            .http
            .request(Method::POST, &["collections", name, "documents", "import"])?
            .query(&[("action", "upsert")])
            .header(reqwest::header::CONTENT_TYPE, "text/plain")
            .body(records);
        let bytes = body(accepted(send(request).await?)?).await?;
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
        let response = self.lookup(name, params, &[]).await?;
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
        accepted(
            send(
                self.http
                    .request(Method::DELETE, &["collections", name, "documents", id])?,
            )
            .await?,
        )?;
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
        let response = self.lookup(name, params, &options.fields).await?;
        Ok(response
            .hits
            .into_iter()
            .map(|hit| Suggestion {
                text: suggestion(&hit.document, &options.fields),
                score: hit.text_match,
                highlighted: None,
            })
            .collect())
    }

    async fn get_document(&self, name: &str, id: &str) -> Result<Option<Document>> {
        let response = send(
            self.http
                .request(Method::GET, &["collections", name, "documents", id])?,
        )
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let mut document: Document = json(accepted(response)?).await?;
        document.remove("id");
        Ok(Some(document))
    }
}
