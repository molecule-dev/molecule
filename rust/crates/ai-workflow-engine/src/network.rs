use std::{collections::BTreeMap, time::Duration};

use http::{HeaderName, Request, header};
use molecule_api::{
    bond::Registry,
    http::{HTTP, HttpError},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use url::Url;

use crate::{Context, Error, MAX_VALUE_BYTES};

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Method {
    #[default]
    Get,
    Post,
    Put,
    Patch,
    Delete,
    Head,
    Options,
}

impl From<Method> for http::Method {
    fn from(method: Method) -> Self {
        match method {
            Method::Get => Self::GET,
            Method::Post => Self::POST,
            Method::Put => Self::PUT,
            Method::Patch => Self::PATCH,
            Method::Delete => Self::DELETE,
            Method::Head => Self::HEAD,
            Method::Options => Self::OPTIONS,
        }
    }
}

/// One application-owned origin and path subtree permitted for workflow requests.
#[derive(Clone)]
pub struct HttpTarget(Url);

impl HttpTarget {
    pub fn new(scope: &str) -> Result<Self, Error> {
        let url = parse(scope)?;
        if url.query().is_some() {
            return Err(Error::InvalidInput);
        }
        Ok(Self(url))
    }

    fn contains(&self, endpoint: &Url) -> bool {
        if self.0.origin() != endpoint.origin() {
            return false;
        }
        let scope = self.0.path().trim_end_matches('/');
        endpoint.path() == scope
            || endpoint
                .path()
                .strip_prefix(scope)
                .is_some_and(|remainder| remainder.starts_with('/'))
    }
}

pub(super) async fn request(
    registry: &Registry,
    targets: &[HttpTarget],
    endpoint: &str,
    method: Method,
    headers: BTreeMap<String, String>,
    params: Context,
    body: Option<Value>,
) -> Result<Value, Error> {
    let mut endpoint = parse(endpoint)?;
    if !targets.iter().any(|target| target.contains(&endpoint)) {
        return Err(Error::DestinationDenied);
    }
    let http = registry.require(HTTP).map_err(|_| Error::MissingProvider)?;
    if !params.is_empty() {
        let mut query = endpoint.query_pairs_mut();
        for (key, value) in params {
            if !value.is_null() {
                query.append_pair(&key, &crate::evaluator::stringify(&value));
            }
        }
    }
    if endpoint.as_str().len() > 8192 {
        return Err(Error::SizeLimit);
    }
    let mut request = Request::builder()
        .method(http::Method::from(method))
        .uri(endpoint.as_str());
    for (name, value) in headers {
        let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| Error::InvalidInput)?;
        if forbidden_header(&name) {
            return Err(Error::InvalidInput);
        }
        request = request.header(name, value);
    }
    let has_content_type = request
        .headers_ref()
        .is_some_and(|headers| headers.contains_key(header::CONTENT_TYPE));
    let bytes = match body {
        Some(Value::String(text)) => {
            if !has_content_type {
                request = request.header(header::CONTENT_TYPE, "text/plain;charset=UTF-8");
            }
            text.into_bytes()
        }
        Some(body @ (Value::Object(_) | Value::Array(_))) => {
            if !has_content_type {
                request = request.header(header::CONTENT_TYPE, "application/json");
            }
            serde_json::to_vec(&body).map_err(|_| Error::InvalidInput)?
        }
        _ => Vec::new(),
    };
    if bytes.len() > MAX_VALUE_BYTES {
        return Err(Error::SizeLimit);
    }
    let request = request.body(bytes).map_err(|_| Error::InvalidInput)?;
    let response = http
        .request(request, Some(Duration::from_secs(15)))
        .await
        .map_err(|error| match error {
            HttpError::Rejected(status) => Error::RequestRejected(status),
            _ => Error::RequestFailed,
        })?;
    let status = response.status();
    if !status.is_success() {
        return Err(Error::RequestRejected(status.as_u16()));
    }
    if response.body().len() > MAX_VALUE_BYTES {
        return Err(Error::SizeLimit);
    }
    let headers = response
        .headers()
        .iter()
        .filter(|(name, _)| {
            !matches!(
                name.as_str(),
                "set-cookie" | "authorization" | "proxy-authorization" | "cookie"
            )
        })
        .filter_map(|(name, value)| {
            value
                .to_str()
                .ok()
                .map(|value| (name.to_string(), Value::String(value.into())))
        })
        .collect::<Map<String, Value>>();
    let data: Value = serde_json::from_slice(response.body()).unwrap_or(Value::Null);
    Ok(
        json!({"status":status.as_u16(), "statusText":status.canonical_reason().unwrap_or_default(), "headers":headers, "data":data}),
    )
}

fn parse(endpoint: &str) -> Result<Url, Error> {
    let url = Url::parse(endpoint).map_err(|_| Error::InvalidInput)?;
    let transport = url.scheme() == "https"
        || url.scheme() == "http"
            && url.host_str().is_some_and(|host| {
                host == "localhost"
                    || host
                        .trim_matches(['[', ']'])
                        .parse::<std::net::IpAddr>()
                        .is_ok_and(|ip| ip.is_loopback())
            });
    let path = url.path().to_ascii_lowercase();
    let ambiguous_path = ["%2f", "%5c", "%25"]
        .iter()
        .any(|escape| path.contains(escape));
    if !transport
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || ambiguous_path
    {
        return Err(Error::DestinationDenied);
    }
    Ok(url)
}

fn forbidden_header(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "host"
            | "content-length"
            | "transfer-encoding"
            | "connection"
            | "upgrade"
            | "te"
            | "trailer"
            | "proxy-authorization"
    )
}
