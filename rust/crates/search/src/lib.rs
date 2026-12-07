//! Search providers for Meilisearch and Typesense.

use std::time::{Duration, Instant};

use molecule_api::search::{Document, SearchError, SearchQuery, SearchResult};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, RequestBuilder, Response, Url};
use serde::de::DeserializeOwned;
use serde_json::Value;

mod meilisearch;
mod typesense;

pub use meilisearch::Meilisearch;
pub use typesense::Typesense;

const MAX_RESPONSE: usize = 16 * 1024 * 1024;
type Result<T> = std::result::Result<T, SearchError>;

struct Http {
    client: Client,
    endpoint: Url,
}

impl Http {
    fn new(
        endpoint: &str,
        credential: Option<(HeaderName, String)>,
        timeout: Duration,
    ) -> Result<Self> {
        let endpoint = Url::parse(endpoint).map_err(|_| SearchError::InvalidConfiguration)?;
        if !matches!(endpoint.scheme(), "http" | "https")
            || endpoint.host().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || timeout.is_zero()
        {
            return Err(SearchError::InvalidConfiguration);
        }
        let mut headers = HeaderMap::new();
        if let Some((name, value)) = credential {
            let mut value =
                HeaderValue::from_str(&value).map_err(|_| SearchError::InvalidConfiguration)?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        let client = Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .default_headers(headers)
            .build()
            .map_err(|_| SearchError::InvalidConfiguration)?;
        Ok(Self { client, endpoint })
    }

    fn request(&self, method: Method, path: &[&str]) -> Result<RequestBuilder> {
        if path
            .iter()
            .any(|segment| matches!(*segment, "" | "." | ".."))
        {
            return Err(SearchError::InvalidInput);
        }
        let mut url = self.endpoint.clone();
        url.path_segments_mut()
            .map_err(|_| SearchError::InvalidConfiguration)?
            .pop_if_empty()
            .extend(path);
        Ok(self.client.request(method, url))
    }
}

async fn send(request: RequestBuilder) -> Result<Response> {
    request.send().await.map_err(|error| {
        if error.is_timeout() {
            SearchError::TimedOut
        } else {
            SearchError::Unavailable
        }
    })
}

fn accepted(response: Response) -> Result<Response> {
    if response.status().is_success() {
        Ok(response)
    } else {
        Err(SearchError::Rejected(response.status().as_u16()))
    }
}

async fn body(mut response: Response) -> Result<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE as u64)
    {
        return Err(SearchError::InvalidResponse);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| SearchError::Unavailable)?
    {
        if chunk.len() > MAX_RESPONSE - bytes.len() {
            return Err(SearchError::InvalidResponse);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn json<T: DeserializeOwned>(response: Response) -> Result<T> {
    serde_json::from_slice(&body(response).await?).map_err(|_| SearchError::InvalidResponse)
}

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
