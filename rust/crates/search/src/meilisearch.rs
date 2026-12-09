use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use molecule_api::search::{
    BulkIndexResult, Document, FacetCount, FilterValue, IndexDocument, IndexSchema, SearchError,
    SearchHit, SearchProvider, SearchQuery, SearchResult, SuggestOptions, Suggestion,
};
use reqwest::header::AUTHORIZATION;
use reqwest::{Method, RequestBuilder, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{Http, Result, accepted, field, json, page, record, send, sorts, suggestion};

/// Meilisearch provider that waits for the server to apply each write.
pub struct Meilisearch {
    http: Http,
    task_timeout: Duration,
}

impl Meilisearch {
    /// Connect to a configured Meilisearch endpoint.
    pub fn new(endpoint: &str, api_key: Option<&str>, task_timeout: Duration) -> Result<Self> {
        if task_timeout.is_zero() {
            return Err(SearchError::InvalidConfiguration);
        }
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
        let endpoint =
            std::env::var("MEILISEARCH_URL").unwrap_or_else(|_| "http://localhost:7700".to_owned());
        let key = std::env::var("MEILISEARCH_API_KEY").ok();
        Self::new(&endpoint, key.as_deref(), Duration::from_secs(30))
    }

    async fn apply(&self, request: RequestBuilder) -> Result<()> {
        let task: TaskId = json(accepted(send(request).await?)?).await?;
        let id = task.task_uid.to_string();
        tokio::time::timeout(self.task_timeout, async {
            loop {
                let request = self.http.request(Method::GET, &["tasks", &id])?;
                let task: Task = json(accepted(send(request).await?)?).await?;
                match task.status {
                    TaskStatus::Succeeded => return Ok(()),
                    TaskStatus::Failed | TaskStatus::Canceled => {
                        return Err(SearchError::FailedTask);
                    }
                    TaskStatus::Enqueued | TaskStatus::Processing => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        })
        .await
        .map_err(|_| SearchError::TimedOut)?
    }

    async fn upsert(&self, name: &str, documents: &[Document]) -> Result<()> {
        self.apply(
            self.http
                .request(Method::POST, &["indexes", name, "documents"])?
                .query(&[("primaryKey", "id")])
                .json(documents),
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    hits: Vec<Document>,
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
                ("searchableAttributes", &schema.searchable_fields),
                ("filterableAttributes", &schema.filterable_fields),
                ("sortableAttributes", &schema.sortable_fields),
            ] {
                if !fields.is_empty() {
                    settings.insert(key.to_owned(), json!(fields));
                }
            }
        }
        self.apply(
            self.http
                .request(Method::POST, &["indexes"])?
                .json(&json!({ "uid": name, "primaryKey": "id" })),
        )
        .await?;
        if !settings.is_empty() {
            self.apply(
                self.http
                    .request(Method::PATCH, &["indexes", name, "settings"])?
                    .json(&settings),
            )
            .await?;
        }
        Ok(())
    }

    async fn delete_index(&self, name: &str) -> Result<()> {
        self.apply(self.http.request(Method::DELETE, &["indexes", name])?)
            .await
    }

    async fn index(&self, name: &str, id: &str, document: &Document) -> Result<()> {
        self.upsert(name, &[record(id, document)]).await
    }

    async fn bulk_index(&self, name: &str, documents: &[IndexDocument]) -> Result<BulkIndexResult> {
        if documents.is_empty() {
            return Ok(BulkIndexResult::default());
        }
        let records = documents
            .iter()
            .map(|document| record(&document.id, &document.document))
            .collect::<Vec<_>>();
        match self.upsert(name, &records).await {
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
                field(key)?;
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
            "q": query.text.trim(),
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
        if query.highlight {
            params["attributesToHighlight"] = json!(["*"]);
            params["highlightPreTag"] = json!("<em>");
            params["highlightPostTag"] = json!("</em>");
        }
        let response = self.lookup(name, &params).await?;
        let mut result = page(query, start);
        result.total = response
            .estimated_total_hits
            .unwrap_or(response.hits.len() as u64);
        result.hits = response
            .hits
            .into_iter()
            .map(|document| hit(document, query.highlight))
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
        if !options.fields.is_empty() {
            params["attributesToSearchOn"] = json!(options.fields);
        }
        let response = self.lookup(name, &params).await?;
        Ok(response
            .hits
            .into_iter()
            .map(|document| Suggestion {
                text: suggestion(&document, &options.fields),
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

fn hit(mut document: Document, highlight: bool) -> Result<SearchHit> {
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
    if let Some(Value::Object(formatted)) = formatted.filter(|_| highlight) {
        for (field, value) in formatted {
            if let Value::String(value) = value {
                if value.contains("<em>") {
                    highlights.insert(field, vec![value]);
                }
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
