//! Bounded HTTP transport with credential redaction and origin-pinned requests.

pub mod ai_transport;
pub mod hosted_services;
pub mod interceptors;
pub mod outbound;
pub mod proxy_agent;
pub mod sse;

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use http::{Request, Response};
use molecule_api::{
    bond::Registry,
    http::{ApplicationClient, HttpClient, HttpError},
};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, RequestBuilder, Url};
use serde::de::DeserializeOwned;

pub use reqwest::Response as Incoming;

const MAX_RESPONSE: usize = 16 * 1024 * 1024;
type Result<T> = std::result::Result<T, HttpError>;

/// Use the application's HTTP bond with a bounded fetch client as the default.
pub fn application_client(registry: &Registry) -> Result<ApplicationClient<'_>> {
    Ok(ApplicationClient::new(
        registry,
        Arc::new(Fetch::new(Duration::from_secs(30))?),
    ))
}

/// A fetch-style HTTP bond that accepts absolute HTTP or HTTPS addresses.
pub struct Fetch(Client);

impl Fetch {
    /// Create a client with a default deadline and bounded response bodies.
    pub fn new(timeout: Duration) -> Result<Self> {
        Ok(Self(client(HeaderMap::new(), timeout)?))
    }

    async fn send_request(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Incoming> {
        let (parts, bytes) = request.into_parts();
        let url = Url::parse(&parts.uri.to_string()).map_err(|_| HttpError::InvalidRequest)?;
        check_url(&url).map_err(|_| HttpError::InvalidRequest)?;
        let mut request = self.0.request(parts.method, url).headers(parts.headers);
        if !bytes.is_empty() {
            request = request.body(bytes);
        }
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }
        send(request).await
    }
}

#[async_trait]
impl HttpClient for Fetch {
    async fn request(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>> {
        response_bytes(accepted(self.send_request(request, timeout).await?)?).await
    }

    async fn request_with_status(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>> {
        response_bytes(self.send_request(request, timeout).await?).await
    }
}

async fn response_bytes(reply: Incoming) -> Result<Response<Vec<u8>>> {
    let mut response = Response::builder()
        .status(reply.status())
        .version(reply.version());
    *response.headers_mut().ok_or(HttpError::InvalidResponse)? = reply.headers().clone();
    response
        .body(body(reply).await?)
        .map_err(|_| HttpError::InvalidResponse)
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

async fn body_with_limit(mut response: Incoming, limit: usize) -> Result<Vec<u8>> {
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

async fn json_with_limit<T: DeserializeOwned>(response: Incoming, limit: usize) -> Result<T> {
    serde_json::from_slice(&body_with_limit(response, limit).await?)
        .map_err(|_| HttpError::InvalidResponse)
}
