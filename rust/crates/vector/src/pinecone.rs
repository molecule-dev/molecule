use std::{collections::BTreeMap, num::NonZeroUsize, time::Duration};

use async_trait::async_trait;
use molecule_api::{
    secrets::SecretValue,
    vector::{
        Collection, Condition, Embedding, Filter, Match, Metric, Query, Record, VectorError,
        VectorStore,
    },
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use reqwest::{Method, RequestBuilder, Url, header::HeaderName};
use serde::Deserialize;
use serde_json::{Map, Value, json as value};
use tokio::time::{Instant, sleep};

use crate::Result;

const CONTROL: &str = "https://api.pinecone.io";
const API_VERSION: &str = "2026-04";
const UPSERT_BATCH: usize = 100;
const ID_BATCH: usize = 1000;
const CONTENT: &str = "_content";

#[derive(Clone, Copy, Debug, Default)]
pub enum Cloud {
    #[default]
    Aws,
    Azure,
    Gcp,
}

impl Cloud {
    fn name(self) -> &'static str {
        match self {
            Self::Aws => "aws",
            Self::Azure => "azure",
            Self::Gcp => "gcp",
        }
    }
}

pub struct PineconeOptions {
    pub endpoint: String,
    pub prefix: String,
    pub cloud: Cloud,
    pub region: String,
    pub default_metric: Metric,
    pub wait_until_ready: bool,
    pub readiness_timeout: Duration,
    pub request_timeout: Duration,
}

impl Default for PineconeOptions {
    fn default() -> Self {
        Self {
            endpoint: CONTROL.into(),
            prefix: "mol-".into(),
            cloud: Cloud::Aws,
            region: "us-east-1".into(),
            default_metric: Metric::Cosine,
            wait_until_ready: true,
            readiness_timeout: Duration::from_secs(120),
            request_timeout: Duration::from_secs(30),
        }
    }
}

pub struct Pinecone {
    control: ServiceClient,
    control_origin: Url,
    key: Option<SecretValue>,
    options: PineconeOptions,
}

impl Pinecone {
    pub fn new(key: Option<SecretValue>, options: PineconeOptions) -> Result<Self> {
        let endpoint =
            Url::parse(&options.endpoint).map_err(|_| VectorError::InvalidConfiguration)?;
        let official = endpoint.scheme() == "https"
            && endpoint.host_str() == Some("api.pinecone.io")
            && endpoint.port_or_known_default() == Some(443);
        if !secure_endpoint(&endpoint)
            || (!official && !loopback(&endpoint))
            || !valid_slug_prefix(&options.prefix)
            || !valid_slug_prefix(&options.region)
            || options.region.is_empty()
        {
            return Err(VectorError::InvalidConfiguration);
        }
        let key = key.filter(|key| !key.expose().is_empty());
        let control = ServiceClient::new(
            endpoint.as_str(),
            key.as_ref().map(credential),
            options.request_timeout,
        )?;
        Ok(Self {
            control,
            control_origin: endpoint,
            key,
            options,
        })
    }

    pub fn from_env(options: PineconeOptions) -> Result<Self> {
        Self::new(
            std::env::var("PINECONE_API_KEY").ok().map(SecretValue::new),
            options,
        )
    }

    fn index_name(&self, name: &str) -> Result<String> {
        let index = format!("{}{name}", self.options.prefix);
        if name.is_empty()
            || index.len() > 45
            || !valid_slug_prefix(&index)
            || index.starts_with('-')
            || index.ends_with('-')
        {
            return Err(VectorError::InvalidInput);
        }
        Ok(index)
    }

    fn control(&self, method: Method, name: Option<&str>) -> Result<RequestBuilder> {
        self.key.as_ref().ok_or(VectorError::InvalidConfiguration)?;
        let mut path = vec!["indexes"];
        if let Some(name) = name {
            path.push(name);
        }
        Ok(version(self.control.request(method, &path)?))
    }

    async fn describe(&self, index: &str) -> Result<Index> {
        checked_json(self.control(Method::GET, Some(index))?).await
    }

    async fn data(&self, name: &str) -> Result<(Index, ServiceClient)> {
        let key = self.key.as_ref().ok_or(VectorError::InvalidConfiguration)?;
        let index = self.describe(&self.index_name(name)?).await?;
        let host = index.host.as_deref().ok_or(VectorError::InvalidResponse)?;
        let loc = if host.contains("://") {
            host.to_owned()
        } else {
            format!("{}://{host}", self.control_origin.scheme())
        };
        let endpoint = Url::parse(&loc).map_err(|_| VectorError::InvalidResponse)?;
        if !self.permits_returned_host(&endpoint)
            || !secure_endpoint(&endpoint)
            || endpoint.path() != "/"
            || endpoint.query().is_some()
        {
            return Err(VectorError::InvalidResponse);
        }
        let data = ServiceClient::new(
            endpoint.as_str(),
            Some(credential(key)),
            self.options.request_timeout,
        )?;
        Ok((index, data))
    }

    fn permits_returned_host(&self, endpoint: &Url) -> bool {
        if loopback(&self.control_origin) {
            return loopback(endpoint) && endpoint.origin() == self.control_origin.origin();
        }
        endpoint.scheme() == "https"
            && endpoint.port_or_known_default() == Some(443)
            && endpoint
                .host_str()
                .is_some_and(|name| name.ends_with(".pinecone.io"))
    }

    async fn wait(&self, name: &str, initial: Index) -> Result<()> {
        if !self.options.wait_until_ready || initial.status.is_some_and(|status| status.ready) {
            return Ok(());
        }
        let deadline = Instant::now()
            .checked_add(self.options.readiness_timeout)
            .ok_or(VectorError::InvalidConfiguration)?;
        tokio::time::timeout_at(deadline, async {
            loop {
                if self
                    .describe(name)
                    .await?
                    .status
                    .is_some_and(|status| status.ready)
                {
                    return Ok(());
                }
                sleep(Duration::from_millis(250)).await;
            }
        })
        .await
        .map_err(|_| VectorError::TimedOut)?
    }
}

#[derive(Deserialize)]
struct Index {
    dimension: NonZeroUsize,
    metric: String,
    host: Option<String>,
    status: Option<Ready>,
}

impl Index {
    fn metric(&self) -> Result<Metric> {
        match self.metric.as_str() {
            "cosine" => Ok(Metric::Cosine),
            "euclidean" => Ok(Metric::Euclidean),
            "dotproduct" => Ok(Metric::InnerProduct),
            _ => Err(VectorError::InvalidResponse),
        }
    }
}

#[derive(Deserialize)]
struct Ready {
    ready: bool,
}

#[derive(Deserialize)]
struct IndexList {
    #[serde(default)]
    indexes: Vec<IndexName>,
}
#[derive(Deserialize)]
struct IndexName {
    name: String,
}

#[derive(Deserialize)]
struct Vectors {
    #[serde(default, alias = "records")]
    vectors: BTreeMap<String, Vector>,
}

#[derive(Deserialize)]
struct Matches {
    #[serde(default)]
    matches: Vec<VectorMatch>,
}

#[derive(Deserialize)]
struct VectorMatch {
    #[serde(flatten)]
    vector: Vector,
    #[serde(default)]
    score: f64,
}

#[derive(Deserialize)]
struct Vector {
    id: String,
    values: Embedding,
    #[serde(default)]
    metadata: Map<String, Value>,
}

impl Vector {
    fn into_record(mut self, dimension: NonZeroUsize) -> Result<Record> {
        if !valid_id(&self.id) {
            return Err(VectorError::InvalidResponse);
        }
        self.values
            .validate_dimension(dimension)
            .map_err(|_| VectorError::InvalidResponse)?;
        let content = self
            .metadata
            .remove(CONTENT)
            .and_then(|value| value.as_str().map(str::to_owned));
        Ok(Record {
            id: self.id,
            embedding: self.values,
            metadata: self.metadata,
            content,
        })
    }
}

#[async_trait]
impl VectorStore for Pinecone {
    fn name(&self) -> &'static str {
        "pinecone"
    }

    async fn create_collection(&self, collection: &Collection) -> Result<()> {
        let index = self.index_name(&collection.name)?;
        let metric = collection.metric.unwrap_or(self.options.default_metric);
        let request = self.control(Method::POST, None)?.json(&value!({
            "name":index,"dimension":collection.dimension,"metric":wire_metric(metric),
            "spec":{"serverless":{"cloud":self.options.cloud.name(),"region":self.options.region}},
        }));
        let info = match checked_json(request).await {
            Ok(info) => info,
            Err(VectorError::Rejected(409)) => self.describe(&index).await?,
            Err(error) => return Err(error),
        };
        if info.dimension != collection.dimension {
            return Err(VectorError::DimensionConflict);
        }
        if info.metric()? != metric {
            return Err(VectorError::InvalidInput);
        }
        self.wait(&index, info).await
    }

    async fn delete_collection(&self, name: &str) -> Result<()> {
        let index = self.index_name(name)?;
        accepted(send(self.control(Method::DELETE, Some(&index))?).await?)?;
        Ok(())
    }

    async fn list_collections(&self) -> Result<Vec<String>> {
        let list: IndexList = checked_json(self.control(Method::GET, None)?).await?;
        let mut names = list
            .indexes
            .into_iter()
            .filter_map(|entry| {
                entry
                    .name
                    .strip_prefix(&self.options.prefix)
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned)
            })
            .collect::<Vec<_>>();
        names.sort_unstable();
        names.dedup();
        Ok(names)
    }

    async fn upsert(&self, name: &str, records: &[Record]) -> Result<()> {
        if records.is_empty() {
            return Ok(());
        }
        let (index, data) = self.data(name).await?;
        let checked = records
            .iter()
            .map(|record| {
                if !valid_id(&record.id) {
                    return Err(VectorError::InvalidInput);
                }
                record.embedding.validate_dimension(index.dimension)?;
                let mut metadata = record.metadata.clone();
                metadata.remove(CONTENT);
                if let Some(content) = &record.content {
                    metadata.insert(CONTENT.into(), Value::from(content.as_str()));
                }
                if metadata.values().any(|value| match value {
                    Value::Number(_) | Value::Bool(_) | Value::String(_) => false,
                    Value::Array(values) => values.iter().any(|value| !value.is_string()),
                    _ => true,
                }) {
                    return Err(VectorError::InvalidInput);
                }
                Ok(value!({"id":record.id,"values":record.embedding,"metadata":metadata}))
            })
            .collect::<Result<Vec<_>>>()?;
        for vectors in checked.chunks(UPSERT_BATCH) {
            let request = version(data.request(Method::POST, &["vectors", "upsert"])?)
                .json(&value!({"vectors":vectors}));
            accepted(send(request).await?)?;
        }
        Ok(())
    }

    async fn query(&self, name: &str, query: &Query) -> Result<Vec<Match>> {
        if query.top_k.get() > 10_000 || query.min_score.is_some_and(|value| !value.is_finite()) {
            return Err(VectorError::InvalidInput);
        }
        let (index, data) = self.data(name).await?;
        query.embedding.validate_dimension(index.dimension)?;
        let mut body = value!({"vector":query.embedding,"topK":query.top_k,"includeValues":true,"includeMetadata":true});
        if !query.filters.is_empty() {
            body["filter"] = filters(&query.filters)?;
        }
        let request = version(data.request(Method::POST, &["query"])?).json(&body);
        let response: Matches = checked_json(request).await?;
        let mut results = Vec::new();
        let metric = index.metric()?;
        for matched in response.matches {
            let score = normalize(matched.score, metric)?;
            if query.min_score.is_none_or(|minimum| score >= minimum) {
                results.push(Match {
                    record: matched.vector.into_record(index.dimension)?,
                    score,
                });
            }
        }
        results.sort_by(|a, b| b.score.total_cmp(&a.score));
        results.truncate(query.top_k.get());
        Ok(results)
    }

    async fn fetch(&self, name: &str, ids: &[String]) -> Result<Vec<Record>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        if ids.iter().any(|id| !valid_id(id)) {
            return Err(VectorError::InvalidInput);
        }
        let (index, data) = self.data(name).await?;
        let mut found = BTreeMap::new();
        for ids in ids.chunks(ID_BATCH) {
            let query = ids
                .iter()
                .map(|id| ("ids", id.as_str()))
                .collect::<Vec<_>>();
            let request = version(data.request(Method::GET, &["vectors", "fetch"])?).query(&query);
            let response: Vectors = checked_json(request).await?;
            for vector in response.vectors.into_values() {
                let record = vector.into_record(index.dimension)?;
                found.insert(record.id.clone(), record);
            }
        }
        Ok(ids.iter().filter_map(|id| found.remove(id)).collect())
    }

    async fn delete(&self, name: &str, ids: &[String]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        if ids.iter().any(|id| !valid_id(id)) {
            return Err(VectorError::InvalidInput);
        }
        let (_, data) = self.data(name).await?;
        for ids in ids.chunks(ID_BATCH) {
            let request = version(data.request(Method::POST, &["vectors", "delete"])?)
                .json(&value!({"ids":ids}));
            accepted(send(request).await?)?;
        }
        Ok(())
    }
}

fn normalize(score: f64, metric: Metric) -> Result<f64> {
    if !score.is_finite() || metric == Metric::Euclidean && score < 0.0 {
        return Err(VectorError::InvalidResponse);
    }
    Ok(if metric == Metric::Euclidean {
        (1.0 + score).recip()
    } else {
        score
    })
}

fn wire_metric(metric: Metric) -> &'static str {
    match metric {
        Metric::Cosine => "cosine",
        Metric::Euclidean => "euclidean",
        Metric::InnerProduct => "dotproduct",
    }
}

fn filters(filters: &[Filter]) -> Result<Value> {
    let mut conditions = Vec::with_capacity(filters.len());
    for filter in filters {
        if filter.field.is_empty() || filter.field.starts_with('$') || filter.field == CONTENT {
            return Err(VectorError::InvalidInput);
        }
        let operation = match &filter.condition {
            Condition::Eq(v) => value!({"$eq":v}),
            Condition::Ne(v) => value!({"$ne":v}),
            Condition::Gt(v) => value!({"$gt":v}),
            Condition::Gte(v) => value!({"$gte":v}),
            Condition::Lt(v) => value!({"$lt":v}),
            Condition::Lte(v) => value!({"$lte":v}),
            Condition::In(v) => value!({"$in":v}),
        };
        conditions.push(value!({(&filter.field):operation}));
    }
    if conditions.len() == 1 {
        Ok(conditions.pop().expect("one filter"))
    } else {
        Ok(value!({"$and":conditions}))
    }
}

async fn checked_json<T: serde::de::DeserializeOwned>(request: RequestBuilder) -> Result<T> {
    Ok(json(accepted(send(request).await?)?).await?)
}

fn credential(key: &SecretValue) -> (HeaderName, String) {
    (HeaderName::from_static("api-key"), key.expose().to_owned())
}

fn version(request: RequestBuilder) -> RequestBuilder {
    request.header("x-pinecone-api-version", API_VERSION)
}

fn valid_slug_prefix(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn loopback(endpoint: &Url) -> bool {
    endpoint.host_str().is_some_and(|host| {
        host.trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback())
    })
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 512
}
