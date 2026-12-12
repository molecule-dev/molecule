//! Bounded HTTP transport with credential redaction and origin-pinned requests.

pub mod ai_transport;
pub mod content_encoding;
pub mod hosted_services;
pub mod interceptors;
pub mod outbound;
pub mod proxy_agent;
pub mod sse;

use std::{
    sync::{Arc, RwLock},
    time::Duration,
};

use async_trait::async_trait;
use bytes::Bytes;
use http::{Request, Response, StatusCode, header};
use molecule_api::{
    bond::Registry,
    http::{
        ApplicationClient, HttpClient, HttpError, RedirectMode, ResponseStatusText, ResponseType,
        response_json,
    },
};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, RequestBuilder, Url};
use serde::de::DeserializeOwned;
use tokio::time::Instant;

use content_encoding::Mode as ContentMode;

pub use reqwest::Response as Incoming;

const MAX_RESPONSE: usize = 16 * 1024 * 1024;
const MAX_FETCH_REDIRECTS: usize = 20;
const MAX_INTERCEPTED_REDIRECTS: usize = 21;
type Result<T> = std::result::Result<T, HttpError>;

/// Use the application's HTTP bond with a bounded fetch client as the default.
pub fn application_client(registry: &Registry) -> Result<ApplicationClient<'_>> {
    Ok(ApplicationClient::new(registry, Arc::new(default_fetch()?)))
}

/// Create the published fetch-style client with shared bounded transport and registry wiring.
pub fn fetch_client(registry: &Registry) -> Result<ApplicationClient<'_>> {
    Ok(ApplicationClient::new(
        registry,
        Arc::new(Fetch::fetch_provider(Duration::from_secs(30))?),
    )
    .with_fetch_defaults())
}

fn default_fetch() -> Result<Fetch> {
    Ok(Fetch {
        content_mode: ContentMode::Fetch,
        ..Fetch::following_redirects(Duration::from_secs(30))?
    })
}

/// A fetch-style HTTP bond that accepts absolute HTTP or HTTPS addresses.
pub struct Fetch {
    client: RwLock<Client>,
    timeout: Duration,
    redirects: usize,
    content_mode: ContentMode,
    restrict_redirect_origin: bool,
    default_json_content_type: bool,
}

impl Fetch {
    /// Create a client with a default deadline and bounded response bodies.
    pub fn new(timeout: Duration) -> Result<Self> {
        Ok(Self {
            client: RwLock::new(client(HeaderMap::new(), timeout)?),
            timeout,
            redirects: 0,
            content_mode: ContentMode::Raw,
            restrict_redirect_origin: false,
            default_json_content_type: false,
        })
    }

    /// Use Fetch redirect semantics with one deadline and origin-scoped request headers.
    pub fn following_redirects(timeout: Duration) -> Result<Self> {
        Ok(Self {
            redirects: MAX_FETCH_REDIRECTS,
            ..Self::new(timeout)?
        })
    }

    /// Create a Fetch-mode transport with Fetch redirect, JSON default header, and `Content-Encoding` semantics.
    pub fn fetch_provider(timeout: Duration) -> Result<Self> {
        Ok(Self {
            content_mode: ContentMode::Fetch,
            default_json_content_type: true,
            ..Self::following_redirects(timeout)?
        })
    }

    pub(crate) fn following_origin_redirects(timeout: Duration) -> Result<Self> {
        Ok(Self {
            redirects: MAX_INTERCEPTED_REDIRECTS,
            content_mode: ContentMode::Axios,
            restrict_redirect_origin: true,
            ..Self::new(timeout)?
        })
    }

    async fn send_request(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<SentResponse> {
        let (parts, data) = request.into_parts();
        let redirect = parts
            .extensions
            .get::<RedirectMode>()
            .copied()
            .unwrap_or_default();
        let response_type = parts.extensions.get::<ResponseType>().copied();
        let mut method = if self.content_mode == ContentMode::Fetch {
            normalize_fetch_method(parts.method, !data.is_empty())?
        } else {
            parts.method
        };
        let mut url = Url::parse(&parts.uri.to_string()).map_err(|_| HttpError::InvalidRequest)?;
        check_url(&url).map_err(|_| HttpError::InvalidRequest)?;
        let deadline = Instant::now()
            .checked_add(timeout.unwrap_or(self.timeout))
            .ok_or(HttpError::InvalidRequest)?;
        let mut headers = parts.headers;
        if self.default_json_content_type {
            headers
                .entry(header::CONTENT_TYPE)
                .or_insert(HeaderValue::from_static("application/json"));
        }
        let mut data = Bytes::from(data);
        for redirects in 0..=self.redirects {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(HttpError::TimedOut);
            }
            let mut request_headers = headers.clone();
            content_encoding::advertise(
                self.content_mode,
                &mut request_headers,
                url.scheme() == "https",
            );
            let mut request = self
                .client
                .read()
                .map_err(|_| HttpError::Unavailable)?
                .request(method.clone(), url.clone())
                .headers(request_headers)
                .timeout(remaining);
            if !data.is_empty() {
                request = request.body(data.clone());
            }
            let response = send(request).await?;
            let status = response.status();
            if !redirects_on(status) || redirect == RedirectMode::Manual {
                return Ok(SentResponse {
                    reply: response,
                    deadline,
                    head: method == Method::HEAD,
                    response_type,
                });
            }
            if redirect == RedirectMode::Error {
                return Err(HttpError::Unavailable);
            }
            if self.redirects == 0 {
                return Ok(SentResponse {
                    reply: response,
                    deadline,
                    head: method == Method::HEAD,
                    response_type,
                });
            }
            let Some(location) = response.headers().get(header::LOCATION) else {
                return Ok(SentResponse {
                    reply: response,
                    deadline,
                    head: method == Method::HEAD,
                    response_type,
                });
            };
            if redirects == self.redirects {
                return Err(HttpError::Unavailable);
            }
            let mut destination = url
                .join(location.to_str().map_err(|_| HttpError::InvalidResponse)?)
                .map_err(|_| HttpError::InvalidResponse)?;
            destination.set_fragment(None);
            check_url(&destination).map_err(|_| HttpError::InvalidResponse)?;
            if redirect_uses_get(status, &method) {
                method = Method::GET;
                data = Bytes::new();
                for name in [
                    header::CONTENT_TYPE,
                    header::CONTENT_LENGTH,
                    header::CONTENT_ENCODING,
                    header::CONTENT_LANGUAGE,
                    header::CONTENT_LOCATION,
                    header::TRANSFER_ENCODING,
                ] {
                    headers.remove(name);
                }
            }
            if destination.origin() != url.origin() {
                if self.restrict_redirect_origin {
                    return Err(HttpError::InvalidResponse);
                }
                retain_cross_origin_redirect_headers(&mut headers);
            }
            url = destination;
        }
        Err(HttpError::Unavailable)
    }
}

struct SentResponse {
    reply: Incoming,
    deadline: Instant,
    head: bool,
    response_type: Option<ResponseType>,
}

fn normalize_fetch_method(method: Method, has_body: bool) -> Result<Method> {
    let name = method.as_str();
    if ["CONNECT", "TRACE", "TRACK"]
        .into_iter()
        .any(|forbidden| name.eq_ignore_ascii_case(forbidden))
    {
        return Err(HttpError::InvalidRequest);
    }
    let normalized = [
        Method::DELETE,
        Method::GET,
        Method::HEAD,
        Method::OPTIONS,
        Method::POST,
        Method::PUT,
    ]
    .into_iter()
    .find(|standard| name.eq_ignore_ascii_case(standard.as_str()))
    .unwrap_or(method);
    if has_body && matches!(normalized, Method::GET | Method::HEAD) {
        return Err(HttpError::InvalidRequest);
    }
    Ok(normalized)
}

/// Retain only known representation headers when a redirect changes the request origin.
pub fn retain_cross_origin_redirect_headers(headers: &mut HeaderMap) {
    headers.retain(|name, value| {
        !value.is_sensitive()
            && matches!(
                *name,
                header::ACCEPT
                    | header::ACCEPT_LANGUAGE
                    | header::CONTENT_TYPE
                    | header::CONTENT_ENCODING
                    | header::CONTENT_LANGUAGE
            )
    });
}

fn redirects_on(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    )
}

fn redirect_uses_get(status: StatusCode, method: &Method) -> bool {
    matches!(status, StatusCode::MOVED_PERMANENTLY | StatusCode::FOUND) && *method == Method::POST
        || status == StatusCode::SEE_OTHER && !matches!(*method, Method::GET | Method::HEAD)
}

#[async_trait]
impl HttpClient for Fetch {
    async fn request(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>> {
        let sent = self.send_request(request, timeout).await?;
        let reply = accepted(sent.reply)?;
        response_bytes(
            reply,
            self.content_mode,
            sent.deadline,
            sent.head,
            sent.response_type,
        )
        .await
    }

    async fn request_with_status(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>> {
        let sent = self.send_request(request, timeout).await?;
        response_bytes(
            sent.reply,
            self.content_mode,
            sent.deadline,
            sent.head,
            sent.response_type,
        )
        .await
    }
}

async fn response_bytes(
    reply: Incoming,
    mode: ContentMode,
    deadline: Instant,
    head: bool,
    response_type: Option<ResponseType>,
) -> Result<Response<Vec<u8>>> {
    let without_entity = head
        || matches!(
            reply.status(),
            StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED
        );
    let mut response = Response::builder()
        .status(reply.status())
        .version(reply.version());
    if let Some(reason) = reply.extensions().get::<hyper::ext::ReasonPhrase>() {
        response = response.extension(ResponseStatusText(
            reason.as_bytes().iter().copied().map(char::from).collect(),
        ));
    }
    if let Some(response_type) = response_type {
        response = response.extension(response_type);
    }
    *response.headers_mut().ok_or(HttpError::InvalidResponse)? = reply.headers().clone();
    let bytes = tokio::time::timeout_at(deadline, body(reply))
        .await
        .map_err(|_| HttpError::TimedOut)??;
    let bytes = if mode == ContentMode::Raw {
        bytes
    } else {
        let headers = response.headers_mut().ok_or(HttpError::InvalidResponse)?;
        tokio::time::timeout_at(
            deadline,
            content_encoding::decode(mode, headers, bytes, without_entity),
        )
        .await
        .map_err(|_| HttpError::TimedOut)??
    };
    let response = response
        .body(bytes)
        .map_err(|_| HttpError::InvalidResponse)?;
    if response_type == Some(ResponseType::Json) && response.status().is_success() {
        let _ = response_json::<serde_json::Value>(&response)?;
    }
    Ok(response)
}

/// A client pinned to one provider endpoint with optional sensitive credentials.
pub struct ServiceClient {
    client: Client,
    endpoint: Url,
}

impl ServiceClient {
    /// Validate the endpoint and install the provider credential as a sensitive header.
    pub fn new(
        endpoint: &str,
        credential: Option<(HeaderName, String)>,
        timeout: Duration,
    ) -> Result<Self> {
        let endpoint = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        check_url(&endpoint)?;
        if endpoint.query().is_some() {
            return Err(HttpError::InvalidConfiguration);
        }
        let mut headers = HeaderMap::new();
        if let Some((name, value)) = credential {
            let mut value =
                HeaderValue::from_str(&value).map_err(|_| HttpError::InvalidConfiguration)?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        Ok(Self {
            client: client(headers, timeout)?,
            endpoint,
        })
    }

    /// Build a request beneath the configured endpoint with encoded path segments.
    pub fn request(&self, method: Method, path: &[&str]) -> Result<RequestBuilder> {
        self.request_path(method, path, false)
    }

    /// Use the configured endpoint exactly, including any trailing slash.
    pub fn request_endpoint(&self, method: Method) -> RequestBuilder {
        self.client.request(method, self.endpoint.clone())
    }

    /// Build a request for a provider endpoint that requires a trailing slash.
    pub fn request_directory(&self, method: Method, path: &[&str]) -> Result<RequestBuilder> {
        self.request_path(method, path, true)
    }

    fn request_path(
        &self,
        method: Method,
        path: &[&str],
        trailing_slash: bool,
    ) -> Result<RequestBuilder> {
        if path
            .iter()
            .any(|segment| matches!(*segment, "" | "." | ".."))
        {
            return Err(HttpError::InvalidRequest);
        }
        let mut url = self.endpoint.clone();
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|_| HttpError::InvalidConfiguration)?;
            segments.pop_if_empty().extend(path);
            if trailing_slash {
                segments.push("");
            }
        }
        Ok(self.client.request(method, url))
    }
}

fn check_url(endpoint: &Url) -> Result<()> {
    if !matches!(endpoint.scheme(), "http" | "https")
        || endpoint.host().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.fragment().is_some()
    {
        return Err(HttpError::InvalidConfiguration);
    }
    Ok(())
}

fn client(headers: HeaderMap, timeout: Duration) -> Result<Client> {
    if timeout.is_zero() {
        return Err(HttpError::InvalidConfiguration);
    }
    Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .default_headers(headers)
        .build()
        .map_err(|_| HttpError::InvalidConfiguration)
}

fn transport_error(error: reqwest::Error) -> HttpError {
    if error.is_timeout() {
        HttpError::TimedOut
    } else {
        HttpError::Unavailable
    }
}

/// Send a request and classify any network failure without the original URL.
pub async fn send(request: RequestBuilder) -> Result<Incoming> {
    request.send().await.map_err(transport_error)
}

/// Accept a successful response and classify other status codes.
pub fn accepted(response: Incoming) -> Result<Incoming> {
    if response.status().is_success() {
        Ok(response)
    } else {
        Err(HttpError::Rejected(response.status().as_u16()))
    }
}

/// Read a response while enforcing the transport's body limit.
pub async fn body(response: Incoming) -> Result<Vec<u8>> {
    body_with_limit(response, MAX_RESPONSE).await
}

/// Read a binary provider response with an explicit byte limit.
pub async fn body_with_limit(mut response: Incoming, limit: usize) -> Result<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(HttpError::InvalidResponse);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        if chunk.len() > limit - bytes.len() {
            return Err(HttpError::InvalidResponse);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Read a bounded JSON response into its provider-specific type.
pub async fn json<T: DeserializeOwned>(response: Incoming) -> Result<T> {
    json_with_limit(response, MAX_RESPONSE).await
}

/// Decode JSON while enforcing the provider's documented response size limit.
pub async fn json_with_limit<T: DeserializeOwned>(response: Incoming, limit: usize) -> Result<T> {
    serde_json::from_slice(&body_with_limit(response, limit).await?)
        .map_err(|_| HttpError::InvalidResponse)
}
