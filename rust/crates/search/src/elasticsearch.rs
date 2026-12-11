use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use indexmap::IndexMap;
use molecule_api::middleware::validation::trim_coercion_whitespace;
use molecule_api::search::{
    BulkIndexResult, Document, FacetCount, FieldType, IndexDocument, IndexSchema, SearchError,
    SearchHit, SearchProvider, SearchQuery, SearchResult, SuggestOptions, Suggestion,
};
use molecule_api_http::{Incoming, hosted_services::secure_services_endpoint};
use reqwest::{Method, RequestBuilder, Url, header};
use serde::Deserialize;
use serde_json::{Value, json as value};

use crate::{Http, Result, accepted, field, json, page, send};

const MAX_BULK_BYTES: usize = 16 * 1024 * 1024;

pub enum ElasticsearchAuth {
    ApiKey(String),
    Basic { username: String, password: String },
}

pub struct ElasticsearchOptions {
    pub url: String,
    pub auth: Option<ElasticsearchAuth>,
    pub index_prefix: Option<String>,
    pub timeout: Duration,
    pub max_retries: u8,
}

impl Default for ElasticsearchOptions {
    fn default() -> Self {
        Self {
            url: "http://localhost:9200".into(),
            auth: None,
            index_prefix: None,
            timeout: Duration::from_secs(30),
            max_retries: 3,
        }
    }
}

pub struct Elasticsearch {
    client: Http,
    prefix: Option<String>,
    max_retries: u8,
}

impl Elasticsearch {
    pub fn new(options: ElasticsearchOptions) -> Result<Self> {
        let endpoint = Url::parse(&options.url).map_err(|_| SearchError::InvalidConfiguration)?;
        let credential = match options.auth {
            Some(ElasticsearchAuth::ApiKey(key)) if !key.trim().is_empty() => {
                Some((header::AUTHORIZATION, format!("ApiKey {key}")))
            }
            Some(ElasticsearchAuth::Basic { username, password })
                if !username.is_empty() && !username.contains(':') && !password.is_empty() =>
            {
                Some((
                    header::AUTHORIZATION,
                    format!(
                        "Basic {}",
                        STANDARD.encode(format!("{username}:{password}"))
                    ),
                ))
            }
            Some(_) => return Err(SearchError::InvalidConfiguration),
            None => None,
        };
        if credential.is_some() && !secure_services_endpoint(&endpoint)
            || options
                .index_prefix
                .as_deref()
                .is_some_and(|prefix| !valid_index(prefix))
        {
            return Err(SearchError::InvalidConfiguration);
        }
        let client = Http::new(endpoint.as_str(), credential, options.timeout)?;
        Ok(Self {
            client,
            prefix: options.index_prefix,
            max_retries: options.max_retries.min(8),
        })
    }

    pub fn from_env() -> Result<Self> {
        let defaults = ElasticsearchOptions::default();
        let auth = if let Ok(api_key) = std::env::var("ELASTICSEARCH_API_KEY") {
            Some(ElasticsearchAuth::ApiKey(api_key))
        } else if let (Ok(username), Ok(password)) = (
            std::env::var("ELASTICSEARCH_USERNAME"),
            std::env::var("ELASTICSEARCH_PASSWORD"),
        ) {
            Some(ElasticsearchAuth::Basic { username, password })
        } else {
            None
        };
        Self::new(ElasticsearchOptions {
            url: std::env::var("ELASTICSEARCH_URL").unwrap_or(defaults.url),
            auth,
            ..defaults
        })
    }

    fn index_name(&self, name: &str) -> Result<String> {
        if !valid_index(name) {
            return Err(SearchError::InvalidInput);
        }
        let resolved = self
            .prefix
            .as_ref()
            .map_or_else(|| name.to_owned(), |prefix| format!("{prefix}-{name}"));
        if resolved.len() > 255 {
            return Err(SearchError::InvalidInput);
        }
        Ok(resolved)
    }

    async fn read(&self, request: impl Fn() -> Result<RequestBuilder>) -> Result<Incoming> {
        for attempt in 0..self.max_retries {
            match send(request()?).await {
                Ok(response) if !matches!(response.status().as_u16(), 502..=504) => {
                    return Ok(response);
                }
                Err(error)
                    if !matches!(
                        error,
                        molecule_api::http::HttpError::Unavailable
                            | molecule_api::http::HttpError::TimedOut
                    ) =>
                {
                    return Err(error.into());
                }
                _ => tokio::time::sleep(Duration::from_millis(50_u64 << attempt.min(4))).await,
            }
        }
        Ok(send(request()?).await?)
    }
}

#[async_trait]
impl SearchProvider for Elasticsearch {
    async fn create_index(&self, name: &str, schema: Option<&IndexSchema>) -> Result<()> {
        let name = self.index_name(name)?;
        let mut request = self.client.request(Method::PUT, &[&name])?;
        if let Some(schema) = schema {
            let mut properties = Document::new();
            for (name, kind) in &schema.fields {
                field(name)?;
                let mapping = match kind {
                    FieldType::Text if schema.filterable_fields.contains(name) => {
                        return Err(SearchError::InvalidInput);
                    }
                    FieldType::Text => "text",
                    FieldType::Keyword => "keyword",
                    FieldType::Number => "double",
                    FieldType::Boolean => "boolean",
                    FieldType::Date => "date",
                    FieldType::Geo => "geo_point",
                };
                properties.insert(name.clone(), value!({"type":mapping}));
            }
            request = request.json(&value!({"mappings":{"properties":properties}}));
        }
        let response = send(request).await?;
        let status = response.status();
        if matches!(status.as_u16(), 400 | 409)
            && json::<Value>(response).await.is_ok_and(|body| {
                body.pointer("/error/type").and_then(Value::as_str)
                    == Some("resource_already_exists_exception")
            })
        {
            return Ok(());
        }
        if !status.is_success() {
            return Err(SearchError::Rejected(status.as_u16()));
        }
        Ok(())
    }

    async fn delete_index(&self, name: &str) -> Result<()> {
        let name = self.index_name(name)?;
        accepted(send(self.client.request(Method::DELETE, &[&name])?).await?)?;
        Ok(())
    }

    async fn index(&self, name: &str, id: &str, document: &Document) -> Result<()> {
        let name = self.index_name(name)?;
        accepted(
            send(
                self.client
                    .request(Method::PUT, &[&name, "_doc", id])?
                    .query(&[("refresh", "wait_for")])
                    .json(document),
            )
            .await?,
        )?;
        Ok(())
    }

    async fn bulk_index(&self, name: &str, documents: &[IndexDocument]) -> Result<BulkIndexResult> {
        let name = self.index_name(name)?;
        if documents.is_empty() {
            return Ok(BulkIndexResult::default());
        }
        let mut bytes = Vec::new();
        for document in documents {
            if document.id.is_empty() {
                return Err(SearchError::InvalidInput);
            }
            write_line(
                &mut bytes,
                &value!({"index":{"_index":name,"_id":document.id}}),
            )?;
            write_line(&mut bytes, &document.document)?;
        }
        let response = accepted(
            send(
                self.client
                    .request(Method::POST, &["_bulk"])?
                    .query(&[("refresh", "wait_for")])
                    .header(header::CONTENT_TYPE, "application/x-ndjson")
                    .body(bytes),
            )
            .await?,
        )?;
        let response: BulkResponse = json(response).await?;
        if response.items.len() != documents.len() {
            return Err(SearchError::InvalidResponse);
        }
        let mut result = BulkIndexResult::default();
        for (operation, original) in response.items.iter().zip(documents) {
            let operation = &operation.index;
            if operation.error.is_some() || !(200..300).contains(&operation.status) {
                result.failed += 1;
                result.errors.insert(
                    original.id.clone(),
                    "Elasticsearch rejected the document.".into(),
                );
            } else {
                result.indexed += 1;
            }
        }
        Ok(result)
    }

    async fn search(&self, name: &str, query: &SearchQuery) -> Result<SearchResult> {
        let name = self.index_name(name)?;
        let start = Instant::now();
        let browse = trim_coercion_whitespace(&query.text).is_empty();
        let selector = if browse {
            value!({"match_all":{}})
        } else {
            value!({"multi_match":{"query":query.text,"type":"best_fields"}})
        };
        let mut boolean = value!({"must":[selector]});
        if !query.filters.is_empty() {
            let filters = query
                .filters
                .iter()
                .map(|(name, filter)| {
                    field(name)?;
                    Ok(value!({"term":{name:{"value":filter}}}))
                })
                .collect::<Result<Vec<_>>>()?;
            boolean["filter"] = filters.into();
        }
        let from = u64::from(query.page.get() - 1) * u64::from(query.per_page);
        let mut payload = value!({
            "query":{"bool":boolean},"from":from,"size":query.per_page,"track_total_hits":true
        });
        if !query.sort.is_empty() {
            payload["sort"] = query
                .sort
                .iter()
                .map(|sort| {
                    field(&sort.field)?;
                    Ok(value!({sort.field.as_str():{"order":sort.direction.as_str()}}))
                })
                .collect::<Result<Vec<_>>>()?
                .into();
        }
        if query.highlight && !browse {
            payload["highlight"] = value!({"fields":{"*":{}},"pre_tags":["<em>"],"post_tags":["</em>"],"encoder":"html"});
        }
        if !query.facets.is_empty() {
            let aggregations = query
                .facets
                .iter()
                .map(|name| {
                    field(name)?;
                    Ok((name.clone(), value!({"terms":{"field":name,"size":100}})))
                })
                .collect::<Result<Document>>()?;
            payload["aggs"] = aggregations.into();
        }
        let response = accepted(
            self.read(|| {
                Ok(self
                    .client
                    .request(Method::POST, &[&name, "_search"])?
                    .json(&payload))
            })
            .await?,
        )?;
        let response: SearchResponse = json(response).await?;
        let mut result = page(query, start);
        result.total = response.hits.total.map_or(0, |total| match total {
            Total::Value(value) | Total::Object { value } => value,
        });
        result.hits = response
            .hits
            .hits
            .into_iter()
            .map(|hit| SearchHit {
                id: hit.id.unwrap_or_default(),
                score: hit.score.unwrap_or_default(),
                document: hit.source.unwrap_or_default().into_iter().collect(),
                highlights: hit.highlight,
            })
            .collect();
        let mut facets = BTreeMap::new();
        for name in &query.facets {
            if let Some(values) = response.aggregations.get(name) {
                facets.insert(
                    name.clone(),
                    values
                        .buckets
                        .iter()
                        .map(|bucket| FacetCount {
                            value: bucket
                                .key
                                .as_str()
                                .map_or_else(|| bucket.key.to_string(), str::to_owned),
                            count: bucket.doc_count,
                        })
                        .collect(),
                );
            }
        }
        result.facets = (!facets.is_empty()).then_some(facets);
        Ok(result)
    }

    async fn delete(&self, name: &str, id: &str) -> Result<()> {
        let name = self.index_name(name)?;
        accepted(
            send(
                self.client
                    .request(Method::DELETE, &[&name, "_doc", id])?
                    .query(&[("refresh", "wait_for")]),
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
        let name = self.index_name(name)?;
        let mut selector = if options.fuzzy {
            value!({"query":text,"fuzziness":"AUTO"})
        } else {
            value!({"query":text,"type":"phrase_prefix"})
        };
        if let Some(fields) = &options.fields {
            for name in fields {
                field(name)?;
            }
            selector["fields"] = value!(fields);
        }
        let payload = value!({"query":{"multi_match":selector},"size":options.limit});
        let response = accepted(
            self.read(|| {
                Ok(self
                    .client
                    .request(Method::POST, &[&name, "_search"])?
                    .json(&payload))
            })
            .await?,
        )?;
        let result: SearchResponse = json(response).await?;
        Ok(result
            .hits
            .hits
            .into_iter()
            .map(|entry| Suggestion {
                text: entry
                    .source
                    .as_ref()
                    .map_or_else(String::new, first_text_value),
                score: entry.score.unwrap_or_default(),
                highlighted: None,
            })
            .collect())
    }

    async fn get_document(&self, name: &str, id: &str) -> Result<Option<Document>> {
        let name = self.index_name(name)?;
        let response = self
            .read(|| Ok(self.client.request(Method::GET, &[&name, "_doc", id])?))
            .await?;
        if response.status() == 404 {
            return Ok(None);
        }
        let document: Hit = json(accepted(response)?).await?;
        Ok(document.source.map(|fields| fields.into_iter().collect()))
    }
}

fn first_text_value(fields: &IndexMap<String, Value>) -> String {
    fields
        .iter()
        .filter_map(|(key, value)| {
            let text = value.as_str()?;
            let array_index = key
                .parse::<u32>()
                .ok()
                .filter(|index| *index < u32::MAX && index.to_string() == *key);
            Some((array_index.unwrap_or(u32::MAX), text))
        })
        .min_by_key(|(index, _)| *index)
        .map_or_else(String::new, |(_, text)| text.to_owned())
}

fn valid_index(name: &str) -> bool {
    name.len() <= 255
        && name
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && name.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_' | b'.')
        })
}

fn write_line(bytes: &mut Vec<u8>, line: &impl serde::Serialize) -> Result<()> {
    serde_json::to_writer(&mut *bytes, line).map_err(|_| SearchError::InvalidInput)?;
    bytes.push(b'\n');
    if bytes.len() > MAX_BULK_BYTES {
        return Err(SearchError::InvalidInput);
    }
    Ok(())
}

#[derive(Deserialize)]
struct SearchResponse {
    hits: Hits,
    #[serde(default)]
    aggregations: BTreeMap<String, Aggregate>,
}

#[derive(Deserialize)]
struct Hits {
    total: Option<Total>,
    hits: Vec<Hit>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Total {
    Value(u64),
    Object { value: u64 },
}

#[derive(Deserialize)]
struct Hit {
    #[serde(rename = "_id")]
    id: Option<String>,
    #[serde(rename = "_source")]
    source: Option<IndexMap<String, Value>>,
    #[serde(rename = "_score")]
    score: Option<f64>,
    #[serde(default)]
    highlight: BTreeMap<String, Vec<String>>,
}

#[derive(Deserialize)]
struct Aggregate {
    buckets: Vec<Bucket>,
}

#[derive(Deserialize)]
struct Bucket {
    key: Value,
    doc_count: u64,
}

#[derive(Deserialize)]
struct BulkResponse {
    items: Vec<BulkItem>,
}

#[derive(Deserialize)]
struct BulkItem {
    index: BulkStatus,
}

#[derive(Deserialize)]
struct BulkStatus {
    status: u16,
    error: Option<Value>,
}
