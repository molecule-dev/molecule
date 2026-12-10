use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use indexmap::IndexMap;
use molecule_api::{
    bond::Registry,
    config::CONFIG,
    search::{
        BulkIndexResult, Document, FacetCount, FilterValue, IndexDocument, IndexSchema, SEARCH,
        SearchError, SearchHit, SearchProvider, SearchQuery, SearchResult, SuggestOptions,
        Suggestion,
    },
    secrets::{self, Definition, Definitions, SecretValue},
};
use regex::Regex;
use reqwest::header::AUTHORIZATION;
use reqwest::{Method, RequestBuilder, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{Http, Result, accepted, json, page, record, send, sorts};

const URL: &str = "MEILISEARCH_URL";
const API_KEY: &str = "MEILISEARCH_API_KEY";
const DEFAULT_URL: &str = "http://localhost:7700";
static FILTER_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A[\p{L}\p{N}_.-]+\z").expect("static Meilisearch field pattern")
});

/// Declare the optional connection settings for an application's startup report.
pub fn register_meilisearch_definitions(definitions: &Definitions) {
    let mut url = Definition::required(
        URL,
        "Meilisearch URL — Origin of your Meilisearch instance. molecule.dev runs Meilisearch inside your app's container automatically (dev and production) — set this only to use an external/managed instance; locally, run the official meilisearch Docker container or binary. Provisioned automatically in molecule.dev sandboxes.",
    );
    url.required = false;
    url.example = Some(DEFAULT_URL.to_owned());
    url.default = Some(SecretValue::new(DEFAULT_URL));
    definitions.register(url);
    let mut key = Definition::required(
        API_KEY,
        "Meilisearch API key — The master key (or a scoped API key) you configured when launching Meilisearch (--master-key / MEILI_MASTER_KEY). Optional for keyless local or in-container instances. Provisioned automatically in molecule.dev sandboxes.",
    );
    key.required = false;
    definitions.register(key);
}

/// Explicit Meilisearch options override application settings. Zero disables the task deadline.
pub struct MeilisearchOptions {
    pub endpoint: Option<String>,
    pub api_key: Option<SecretValue>,
    pub task_timeout: Duration,
}

impl Default for MeilisearchOptions {
    fn default() -> Self {
        Self {
            endpoint: None,
            api_key: None,
            task_timeout: Duration::from_secs(30),
        }
    }
}

/// Meilisearch provider that waits for the server to apply each write.
pub struct Meilisearch {
    http: Http,
    task_timeout: Duration,
}

impl Meilisearch {
    /// Connect to a configured Meilisearch endpoint.
    pub fn new(endpoint: &str, api_key: Option<&str>, task_timeout: Duration) -> Result<Self> {
        let credential = api_key
            .filter(|key| !key.is_empty())
            .map(|key| (AUTHORIZATION, format!("Bearer {key}")));
        Ok(Self {
            http: Http::new(endpoint, credential, Duration::from_secs(10))?,
            task_timeout,
        })
    }

    /// Read MEILISEARCH_URL and MEILISEARCH_API_KEY.
    pub fn from_environment() -> Result<Self> {
        let endpoint = std::env::var(URL).unwrap_or_else(|_| DEFAULT_URL.to_owned());
        let key = secrets::environment(API_KEY);
        Self::new(
            &endpoint,
            key.as_ref().map(SecretValue::expose),
            MeilisearchOptions::default().task_timeout,
        )
    }

    /// Select the app's Meilisearch default while preserving an explicit search bond.
    pub async fn application_provider(
        registry: &Registry,
        options: MeilisearchOptions,
    ) -> Result<Arc<dyn SearchProvider>> {
        if let Some(provider) = registry.get(SEARCH) {
            return Ok(provider);
        }
        let endpoint = options.endpoint.unwrap_or_else(|| {
            registry
                .get(CONFIG)
                .map_or_else(|| secrets::environment(URL), |config| config.get(URL))
                .map_or_else(|| DEFAULT_URL.to_owned(), |value| value.expose().to_owned())
        });
        let key = match options.api_key {
            Some(key) => Some(key),
            None => secrets::get(registry, API_KEY)
                .await
                .map_err(|_| SearchError::InvalidConfiguration)?,
        };
        let provider = Self::new(
            &endpoint,
            key.as_ref().map(SecretValue::expose),
            options.task_timeout,
        )?;
        Ok(registry.get_or_bond(SEARCH, Arc::new(provider)))
    }

    async fn apply(&self, request: RequestBuilder, operation: &'static str) -> Result<()> {
        let task: TaskId = json(accepted(send(request).await?)?).await?;
        let id = task.task_uid.to_string();
        let wait = async {
            loop {
                let request = self.http.request(Method::GET, &["tasks", &id])?;
                let task: Task = json(accepted(send(request).await?)?).await?;
                match task.status {
                    TaskStatus::Succeeded => return Ok(()),
                    TaskStatus::Failed | TaskStatus::Canceled => {
                        return Err(SearchError::FailedProviderTask {
                            operation,
                            code: task.error.and_then(|error| task_error_code(&error.code)),
                        });
                    }
                    TaskStatus::Enqueued | TaskStatus::Processing => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        };
        if self.task_timeout.is_zero() {
            wait.await
        } else {
            tokio::time::timeout(self.task_timeout, wait)
                .await
                .map_err(|_| SearchError::TimedOut)?
        }
    }

    async fn upsert(
        &self,
        name: &str,
        documents: &[Document],
        operation: &'static str,
    ) -> Result<()> {
        self.apply(
            self.http
                .request(Method::POST, &["indexes", name, "documents"])?
                .query(&[("primaryKey", "id")])
                .json(documents),
            operation,
        )
        .await
    }

    async fn lookup(&self, name: &str, params: &Value) -> Result<Response> {
        let request = self
            .http
            .request(Method::POST, &["indexes", name, "search"])?
            .json(params);
        Ok(json(accepted(send(request).await?)?).await?)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskId {
    task_uid: u64,
}

#[derive(Deserialize)]
struct Task {
    status: TaskStatus,
    error: Option<TaskError>,
}

#[derive(Deserialize)]
struct TaskError {
    #[serde(default)]
    code: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum TaskStatus {
    Succeeded,
    Failed,
    Canceled,
    Enqueued,
    Processing,
}

fn task_error_code(code: &str) -> Option<&'static str> {
    const PUBLIC_CODES: &[&str] = &[
        "document_not_found",
        "index_already_exists",
        "index_not_found",
        "invalid_document_id",
        "invalid_index_uid",
        "missing_document_id",
        "primary_key_inference_failed",
    ];
    PUBLIC_CODES.iter().copied().find(|known| *known == code)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    hits: Option<Vec<IndexMap<String, Value>>>,
    estimated_total_hits: Option<u64>,
    facet_distribution: Option<BTreeMap<String, BTreeMap<String, u64>>>,
}

#[derive(Deserialize)]
struct Missing {
    code: String,
}

#[async_trait]
impl SearchProvider for Meilisearch {
    async fn create_index(&self, name: &str, schema: Option<&IndexSchema>) -> Result<()> {
        let mut settings = Document::new();
        if let Some(schema) = schema {
            for (key, fields) in [
                (
                    "searchableAttributes",
                    schema.searchable_fields.as_deref().unwrap_or_default(),
                ),
                ("filterableAttributes", schema.filterable_fields.as_slice()),
                ("sortableAttributes", schema.sortable_fields.as_slice()),
            ] {
                if !fields.is_empty() {
                    settings.insert(key.to_owned(), json!(fields));
                }
            }
        }
        let created = self
            .apply(
                self.http
                    .request(Method::POST, &["indexes"])?
                    .json(&json!({ "uid": name, "primaryKey": "id" })),
                "Meilisearch createIndex",
            )
            .await;
        match created {
            Ok(())
            | Err(SearchError::FailedProviderTask {
                code: Some("index_already_exists"),
                ..
            }) => {}
            Err(error) => return Err(error),
        }
        if !settings.is_empty() {
            self.apply(
                self.http
                    .request(Method::PATCH, &["indexes", name, "settings"])?
                    .json(&settings),
                "Meilisearch settings update",
            )
            .await?;
        }
        Ok(())
    }

    async fn delete_index(&self, name: &str) -> Result<()> {
        self.apply(
            self.http.request(Method::DELETE, &["indexes", name])?,
            "Meilisearch deleteIndex",
        )
        .await
    }

    async fn index(&self, name: &str, id: &str, document: &Document) -> Result<()> {
        self.upsert(name, &[record(id, document)], "Meilisearch index")
            .await
    }

    async fn bulk_index(&self, name: &str, documents: &[IndexDocument]) -> Result<BulkIndexResult> {
        if documents.is_empty() {
            return Ok(BulkIndexResult::default());
        }
        let records = documents
            .iter()
            .map(|document| record(&document.id, &document.document))
            .collect::<Vec<_>>();
        match self.upsert(name, &records, "Meilisearch bulkIndex").await {
            Ok(()) => Ok(BulkIndexResult {
                indexed: documents.len(),
                ..BulkIndexResult::default()
            }),
            Err(error) => Ok(BulkIndexResult {
                indexed: 0,
                failed: documents.len(),
                errors: documents
                    .iter()
                    .map(|document| (document.id.clone(), error.to_string()))
                    .collect(),
            }),
        }
    }

    async fn search(&self, name: &str, query: &SearchQuery) -> Result<SearchResult> {
        let start = Instant::now();
        let filters = query
            .filters
            .iter()
            .map(|(key, value)| {
                if !FILTER_FIELD.is_match(key) {
                    return Err(SearchError::InvalidInput);
                }
                let value = match value {
                    FilterValue::Boolean(value) => value.to_string(),
                    FilterValue::Number(value) => value.to_string(),
                    FilterValue::Text(value) => value.to_owned(),
                    FilterValue::Json(value) => string_filter(value),
                };
                Ok(format!("{key} = {}", json!(value)))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut params = json!({
            "q": query.text,
            "limit": query.per_page,
            "offset": u64::from(query.page.get() - 1) * u64::from(query.per_page),
            "showRankingScore": true,
        });
        for (key, values) in [
            ("filter", &filters),
            ("sort", &sorts(query)?),
            ("facets", &query.facets),
        ] {
            if !values.is_empty() {
                params[key] = json!(values);
            }
        }
        let marker = query.highlight.then(|| Uuid::new_v4().simple().to_string());
        if let Some(marker) = &marker {
            params["attributesToHighlight"] = json!(["*"]);
            params["highlightPreTag"] = json!(format!("{marker}["));
            params["highlightPostTag"] = json!(format!("{marker}]"));
        }
        let response = self.lookup(name, &params).await?;
        let hits = response.hits.unwrap_or_default();
        let mut result = page(query, start);
        result.total = response.estimated_total_hits.unwrap_or(hits.len() as u64);
        result.hits = hits
            .into_iter()
            .map(|document| hit(document.into_iter().collect(), marker.as_deref()))
            .collect::<Result<_>>()?;
        result.facets = response.facet_distribution.map(|facets| {
            facets
                .into_iter()
                .map(|(key, values)| {
                    let counts = values
                        .into_iter()
                        .map(|(value, count)| FacetCount { value, count })
                        .collect();
                    (key, counts)
                })
                .collect()
        });
        Ok(result)
    }

    async fn delete(&self, name: &str, id: &str) -> Result<()> {
        self.apply(
            self.http
                .request(Method::DELETE, &["indexes", name, "documents", id])?,
            "Meilisearch delete",
        )
        .await
    }

    async fn suggest(
        &self,
        name: &str,
        text: &str,
        options: &SuggestOptions,
    ) -> Result<Vec<Suggestion>> {
        let mut params = json!({ "q": text, "limit": options.limit, "showRankingScore": true });
        if let Some(fields) = &options.fields {
            params["attributesToSearchOn"] = json!(fields);
        }
        let response = self.lookup(name, &params).await?;
        Ok(response
            .hits
            .unwrap_or_default()
            .into_iter()
            .map(|document| Suggestion {
                text: suggestion_text(&document, options.fields.as_deref().unwrap_or_default()),
                score: document
                    .get("_rankingScore")
                    .and_then(Value::as_f64)
                    .unwrap_or_default(),
                highlighted: None,
            })
            .collect())
    }

    async fn get_document(&self, name: &str, id: &str) -> Result<Option<Document>> {
        let response = send(
            self.http
                .request(Method::GET, &["indexes", name, "documents", id])?,
        )
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            let error: Missing = json(response).await?;
            return if error.code == "document_not_found" {
                Ok(None)
            } else {
                Err(SearchError::Rejected(404))
            };
        }
        let mut document: Document = json(accepted(response)?).await?;
        document.remove("id");
        Ok(Some(document))
    }
}

fn suggestion_text(document: &IndexMap<String, Value>, fields: &[String]) -> String {
    let public = |field: &str| field != "id" && !field.starts_with('_');
    fields
        .iter()
        .filter(|field| public(field))
        .filter_map(|name| document.get(name))
        .find_map(Value::as_str)
        .or_else(|| {
            document
                .iter()
                .filter(|(field, _)| public(field))
                .find_map(|(_, value)| value.as_str())
        })
        .unwrap_or_default()
        .to_owned()
}

fn string_filter(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(values) => values
            .iter()
            .map(|element| {
                if element.is_null() {
                    String::new()
                } else {
                    string_filter(element)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        scalar => scalar.to_string(),
    }
}

fn hit(mut document: Document, marker: Option<&str>) -> Result<SearchHit> {
    let id = match document.get("id") {
        Some(Value::String(value)) => value.to_owned(),
        Some(Value::Number(value)) => value.to_string(),
        _ => return Err(SearchError::InvalidResponse),
    };
    let score = document
        .remove("_rankingScore")
        .and_then(|value| value.as_f64())
        .unwrap_or_default();
    let formatted = document.remove("_formatted");
    for metadata in ["_matchesPosition", "_rankingScoreDetails", "_federation"] {
        document.remove(metadata);
    }
    let mut highlights = BTreeMap::new();
    if let (Some(Value::Object(formatted)), Some(marker)) = (formatted, marker) {
        let start = format!("{marker}[");
        let end = format!("{marker}]");
        for (field, value) in formatted {
            if let Value::String(value) = value
                && value.contains(&start)
            {
                let snippet = value
                    .replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;")
                    .replace(&start, "<em>")
                    .replace(&end, "</em>");
                highlights.insert(field, vec![snippet]);
            }
        }
    }
    Ok(SearchHit {
        id,
        score,
        document,
        highlights,
    })
}
