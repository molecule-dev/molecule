use std::{borrow::Cow, fmt, fmt::Write as _, sync::Arc, time::Duration};

use http::{HeaderMap, HeaderValue, Method, Request, Response, Uri, header};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use url::{Url, form_urlencoded};

use super::{HTTP, HttpClient, HttpError};
use crate::bond::{AlreadyBonded, Registry};

const QUERY_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[derive(Default)]
pub struct RequestOptions {
    pub base_url: Option<String>,
    pub headers: HeaderMap,
    pub query: Vec<(String, String)>,
    pub timeout: Option<Duration>,
    pub cancel: CancellationToken,
    pub redirect: RedirectMode,
    pub credentials: Option<CredentialsMode>,
    pub response_type: Option<ResponseType>,
}

/// Whether to include credentials (cookies) in an outbound HTTP request.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CredentialsMode {
    Omit,
    SameOrigin,
    Include,
}

/// Expected response payload representation for an outbound HTTP request.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ResponseType {
    Json,
    Text,
    Blob,
    #[serde(rename = "arraybuffer")]
    ArrayBuffer,
}

/// How an outbound HTTP client handles redirect status codes.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum RedirectMode {
    #[default]
    Follow,
    Manual,
    Error,
}

#[derive(Default)]
pub enum RequestBody {
    #[default]
    Empty,
    Json(Value),
    Text(String),
    Bytes(Vec<u8>),
}

pub enum RequestError {
    Cancelled,
    Transport(HttpError),
    Rejected(Box<Response<Vec<u8>>>),
}

impl RequestError {
    pub fn response(&self) -> Option<&Response<Vec<u8>>> {
        match self {
            Self::Rejected(response) => Some(response),
            _ => None,
        }
    }

    /// Return whether the request failed due to a timeout.
    pub fn is_timeout(&self) -> bool {
        matches!(self, Self::Transport(error) if error.is_timeout())
    }

    /// Return whether the request was explicitly cancelled.
    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled)
    }
}

impl fmt::Debug for RequestError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => output.write_str("Cancelled"),
            Self::Transport(error) => output.debug_tuple("Transport").field(error).finish(),
            Self::Rejected(response) => output
                .debug_struct("Rejected")
                .field("status", &response.status().as_u16())
                .finish_non_exhaustive(),
        }
    }
}

impl From<HttpError> for RequestError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for RequestError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => output.write_str("HTTP request was cancelled"),
            Self::Transport(error) => error.fmt(output),
            Self::Rejected(response) => {
                let status = response.status();
                write!(
                    output,
                    "HTTP {}: {}",
                    status.as_u16(),
                    status.canonical_reason().unwrap_or("")
                )
            }
        }
    }
}

impl std::error::Error for RequestError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        if let Self::Transport(error) = self {
            return Some(error);
        }
        None
    }
}

/// Application HTTP requests through a registry or a fallback supplied by the transport.
pub struct ApplicationClient<'a> {
    registry: &'a Registry,
    fallback: Arc<dyn HttpClient>,
    wire_format: WireFormat,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WireFormat {
    Application,
    Fetch,
}

impl<'a> ApplicationClient<'a> {
    pub fn new(registry: &'a Registry, fallback: Arc<dyn HttpClient>) -> Self {
        Self {
            registry,
            fallback,
            wire_format: WireFormat::Application,
        }
    }

    /// Apply the published fetch bond's form query encoding and JSON header default.
    pub fn with_fetch_defaults(mut self) -> Self {
        self.wire_format = WireFormat::Fetch;
        self
    }

    pub fn set_client(&self, client: Arc<dyn HttpClient>) -> Result<(), AlreadyBonded> {
        self.registry.register(HTTP, client).map(|_| ())
    }

    /// Swap the application's transport and return the previous binding.
    pub fn replace_client(&self, client: Arc<dyn HttpClient>) -> Option<Arc<dyn HttpClient>> {
        self.registry.bond(HTTP, client)
    }

    pub fn has_client(&self) -> bool {
        self.registry.is_bonded(HTTP)
    }

    pub fn client(&self) -> Arc<dyn HttpClient> {
        self.registry
            .get(HTTP)
            .unwrap_or_else(|| self.fallback.clone())
    }

    pub async fn request(
        &self,
        method: Method,
        url: &str,
        body: RequestBody,
        mut options: RequestOptions,
    ) -> Result<Response<Vec<u8>>, RequestError> {
        let bonded = self.registry.get(HTTP);
        let method = if self.wire_format == WireFormat::Fetch || bonded.is_none() {
            fetch_method(method)?
        } else {
            method
        };
        let has_base = options
            .base_url
            .as_deref()
            .is_some_and(|base| !base.is_empty());
        let (wire_uri, requested_url) = if has_base || Url::parse(url).is_ok() {
            let parsed = build_url(
                options.base_url.as_deref(),
                url,
                &options.query,
                self.wire_format,
            )?;
            let mut wire_url = parsed.clone();
            wire_url.set_fragment(None);
            let uri: Uri = wire_url
                .as_str()
                .parse()
                .map_err(|_| HttpError::InvalidRequest)?;
            (uri, Some(parsed))
        } else if bonded.is_some() {
            (
                build_relative_uri(url, &options.query, self.wire_format)?,
                None,
            )
        } else {
            return Err(HttpError::InvalidRequest.into());
        };
        if matches!(method, Method::GET | Method::HEAD) && !matches!(body, RequestBody::Empty) {
            return Err(HttpError::InvalidRequest.into());
        }
        let (data, content_type) = match body {
            RequestBody::Empty => (Vec::new(), None),
            RequestBody::Text(value) => (value.into_bytes(), Some("text/plain;charset=UTF-8")),
            RequestBody::Json(value) => (
                serde_json::to_vec(&value).map_err(|_| HttpError::InvalidRequest)?,
                Some("application/json"),
            ),
            RequestBody::Bytes(value) => (value, None),
        };
        if bonded.is_none()
            && let Some(content_type) = if self.wire_format == WireFormat::Fetch {
                Some("application/json")
            } else {
                content_type
            }
        {
            options
                .headers
                .entry(header::CONTENT_TYPE)
                .or_insert(HeaderValue::from_static(content_type));
        }
        let mut builder = Request::builder()
            .method(method)
            .uri(wire_uri)
            .extension(options.redirect);
        if let Some(credentials) = options.credentials {
            builder = builder.extension(credentials);
        }
        if let Some(response_type) = options.response_type {
            builder = builder.extension(response_type);
        }
        let mut request = builder.body(data).map_err(|_| HttpError::InvalidRequest)?;
        *request.headers_mut() = options.headers;
        let client = bonded.unwrap_or_else(|| self.fallback.clone());
        let timeout = options.timeout.filter(|timeout| !timeout.is_zero());
        let mut response = tokio::select! {
            biased;
            _ = options.cancel.cancelled() => return Err(RequestError::Cancelled),
            result = client.request_with_status(request, timeout) => result?,
        };
        if let Some(url) = requested_url {
            response.extensions_mut().insert(RequestedUrl(url));
        }
        if response.status().is_success() {
            Ok(response)
        } else {
            Err(RequestError::Rejected(Box::new(response)))
        }
    }

    pub async fn get(
        &self,
        url: &str,
        options: RequestOptions,
    ) -> Result<Response<Vec<u8>>, RequestError> {
        self.request(Method::GET, url, RequestBody::Empty, options)
            .await
    }

    pub async fn post(
        &self,
        url: &str,
        body: RequestBody,
        options: RequestOptions,
    ) -> Result<Response<Vec<u8>>, RequestError> {
        self.request(Method::POST, url, body, options).await
    }

    pub async fn put(
        &self,
        url: &str,
        body: RequestBody,
        options: RequestOptions,
    ) -> Result<Response<Vec<u8>>, RequestError> {
        self.request(Method::PUT, url, body, options).await
    }

    pub async fn patch(
        &self,
        url: &str,
        body: RequestBody,
        options: RequestOptions,
    ) -> Result<Response<Vec<u8>>, RequestError> {
        self.request(Method::PATCH, url, body, options).await
    }

    pub async fn delete(
        &self,
        url: &str,
        body: RequestBody,
        options: RequestOptions,
    ) -> Result<Response<Vec<u8>>, RequestError> {
        self.request(Method::DELETE, url, body, options).await
    }
}

fn fetch_method(method: Method) -> Result<Method, HttpError> {
    let name = method.as_str();
    if ["CONNECT", "TRACE", "TRACK"]
        .into_iter()
        .any(|forbidden| name.eq_ignore_ascii_case(forbidden))
    {
        return Err(HttpError::InvalidRequest);
    }
    Ok([
        Method::DELETE,
        Method::GET,
        Method::HEAD,
        Method::OPTIONS,
        Method::POST,
        Method::PUT,
    ]
    .into_iter()
    .find(|standard| name.eq_ignore_ascii_case(standard.as_str()))
    .unwrap_or(method))
}

fn build_url(
    base: Option<&str>,
    url: &str,
    query: &[(String, String)],
    wire_format: WireFormat,
) -> Result<Url, HttpError> {
    let mut url = if let Some(base) = base.filter(|base| !base.is_empty()) {
        let origin = Url::parse(base).map_err(|_| HttpError::InvalidRequest)?;
        let combined =
            Url::parse(&format!("{base}{url}")).map_err(|_| HttpError::InvalidRequest)?;
        if combined.origin() != origin.origin()
            || origin.query().is_some()
            || origin.fragment().is_some()
        {
            return Err(HttpError::InvalidRequest);
        }
        combined
    } else {
        Url::parse(url).map_err(|_| HttpError::InvalidRequest)?
    };
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(HttpError::InvalidRequest);
    }
    if query.is_empty() {
        return Ok(url);
    }
    if wire_format == WireFormat::Fetch {
        url.query_pairs_mut().extend_pairs(query);
    } else {
        let mut params = url.query().unwrap_or_default().to_owned();
        for (name, value) in query {
            if !params.is_empty() {
                params.push('&');
            }
            write!(
                &mut params,
                "{}={}",
                utf8_percent_encode(name, QUERY_COMPONENT),
                utf8_percent_encode(value, QUERY_COMPONENT),
            )
            .expect("string formatting succeeds");
        }
        url.set_query(Some(&params));
    }
    Ok(url)
}

fn build_relative_uri(
    url: &str,
    query: &[(String, String)],
    wire_format: WireFormat,
) -> Result<Uri, HttpError> {
    if url.is_empty()
        || url.starts_with("//")
        || url.contains('\\')
        || url.chars().any(char::is_control)
    {
        return Err(HttpError::InvalidRequest);
    }
    let without_fragment = url.split_once('#').map_or(url, |(before, _)| before);
    if without_fragment.is_empty() {
        return Err(HttpError::InvalidRequest);
    }
    let mut wire = without_fragment.to_owned();
    if !query.is_empty() {
        let encoded = if wire_format == WireFormat::Fetch {
            form_urlencoded::Serializer::new(String::new())
                .extend_pairs(query)
                .finish()
        } else {
            let mut params = String::new();
            for (name, value) in query {
                if !params.is_empty() {
                    params.push('&');
                }
                write!(
                    &mut params,
                    "{}={}",
                    utf8_percent_encode(name, QUERY_COMPONENT),
                    utf8_percent_encode(value, QUERY_COMPONENT),
                )
                .expect("string formatting succeeds");
            }
            params
        };
        if !encoded.is_empty() {
            wire.push(if wire.contains('?') { '&' } else { '?' });
            wire.push_str(&encoded);
        }
    }
    let uri: Uri = wire.parse().map_err(|_| HttpError::InvalidRequest)?;
    if uri.scheme().is_some() || uri.authority().is_some() {
        return Err(HttpError::InvalidRequest);
    }
    Ok(uri)
}

#[derive(Clone)]
struct RequestedUrl(Url);

/// Recover the original request address from a response produced by the application client.
pub fn request_url(response: &Response<Vec<u8>>) -> Option<&Url> {
    response
        .extensions()
        .get::<RequestedUrl>()
        .map(|url| &url.0)
}

/// Decode the JSON response when the server returned one.
///
/// Returns `Ok(None)` for `204 No Content`, an empty body, or a literal JSON `null`,
/// and `Err(HttpError::InvalidResponse)` when a non-empty body contains malformed JSON.
pub fn response_json<T: DeserializeOwned>(
    response: &Response<Vec<u8>>,
) -> Result<Option<T>, HttpError> {
    if response.status() == http::StatusCode::NO_CONTENT {
        return Ok(None);
    }
    let text = response_text(response);
    if text.is_empty() {
        return Ok(None);
    }
    serde_json::from_str::<Option<T>>(&text).map_err(|_| HttpError::InvalidResponse)
}

/// Wire status text supplied by a transport with HTTP/1 reason phrase support.
#[derive(Clone)]
pub struct ResponseStatusText(pub String);

/// Read the status text separately from error diagnostics.
pub fn response_status_text(response: &Response<Vec<u8>>) -> &str {
    if let Some(reason) = response.extensions().get::<ResponseStatusText>() {
        return &reason.0;
    }
    match response.version() {
        http::Version::HTTP_10 | http::Version::HTTP_11 => {
            response.status().canonical_reason().unwrap_or("")
        }
        _ => "",
    }
}

/// Read the response as UTF-8, replacing invalid bytes with the replacement character.
pub fn response_text(response: &Response<Vec<u8>>) -> Cow<'_, str> {
    String::from_utf8_lossy(text_bytes(response))
}

fn text_bytes(response: &Response<Vec<u8>>) -> &[u8] {
    let bytes = response.body();
    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
}
