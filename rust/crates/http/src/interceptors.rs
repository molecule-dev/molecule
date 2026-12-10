//! Application-scoped defaults and asynchronous HTTP request, response, and error hooks.

use std::{
    future::Future,
    sync::{Arc, RwLock},
    time::Duration,
};

use async_trait::async_trait;
use futures_util::future::BoxFuture;
use http::{HeaderMap, Request, Response, Uri};
use molecule_api::http::{HttpClient, HttpError};
use reqwest::Url;

use crate::{Fetch, ai_transport::secure_endpoint};

type Result<T> = std::result::Result<T, HttpError>;
type RequestBody = Request<Vec<u8>>;
type ResponseBody = Response<Vec<u8>>;
type Hook<T, U> = Arc<dyn Fn(T) -> BoxFuture<'static, U> + Send + Sync>;

enum ResponseMode {
    Successful,
    AllStatuses,
}

pub struct Config {
    pub base_url: Option<String>,
    pub headers: HeaderMap,
    pub timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            base_url: None,
            headers: HeaderMap::new(),
            timeout: Duration::from_secs(30),
        }
    }
}

/// A configured client. All hooks belong to this instance and run in registration order.
pub struct Intercepted {
    transport: Arc<dyn HttpClient>,
    base: Option<Url>,
    default_headers: HeaderMap,
    default_timeout: Duration,
    requests: Hooks<RequestBody, Result<RequestBody>>,
    responses: Hooks<ResponseBody, Result<ResponseBody>>,
    errors: Hooks<HttpError, HttpError>,
}

impl Intercepted {
    pub fn new(config: Config) -> Result<Self> {
        let transport = Arc::new(Fetch::following_origin_redirects(config.timeout)?);
        Self::with_transport(transport, config)
    }

    pub fn with_transport(transport: Arc<dyn HttpClient>, config: Config) -> Result<Self> {
        let base = config.base_url.as_deref().map(base_url).transpose()?;
        if config.timeout.is_zero()
            || config
                .headers
                .keys()
                .any(|name| forbidden_header(name.as_str()))
            || base.is_none()
                && config
                    .headers
                    .iter()
                    .any(|(name, value)| confidential(name.as_str()) || value.is_sensitive())
        {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self {
            transport,
            base,
            default_headers: config.headers,
            default_timeout: config.timeout,
            requests: Hooks::default(),
            responses: Hooks::default(),
            errors: Hooks::default(),
        })
    }

    pub fn add_request<F, Fut>(&self, callback: F) -> Removal
    where
        F: Fn(RequestBody) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<RequestBody>> + Send + 'static,
    {
        self.requests.add(callback)
    }

    pub fn add_response<F, Fut>(&self, callback: F) -> Removal
    where
        F: Fn(ResponseBody) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<ResponseBody>> + Send + 'static,
    {
        self.responses.add(callback)
    }

    pub fn add_error<F, Fut>(&self, callback: F) -> Removal
    where
        F: Fn(HttpError) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = HttpError> + Send + 'static,
    {
        self.errors.add(callback)
    }

    fn resolve(&self, uri: &Uri) -> Result<Url> {
        let raw = uri.to_string();
        let endpoint = if uri.scheme().is_some() {
            Url::parse(&raw).map_err(|_| HttpError::InvalidRequest)?
        } else {
            let base = self.base.as_ref().ok_or(HttpError::InvalidRequest)?;
            if !raw.starts_with('/') || raw.starts_with("//") || raw.contains('\\') {
                return Err(HttpError::InvalidRequest);
            }
            base.join(raw.trim_start_matches('/'))
                .map_err(|_| HttpError::InvalidRequest)?
        };
        check(&endpoint).map_err(|_| HttpError::InvalidRequest)?;
        if self
            .base
            .as_ref()
            .is_some_and(|base| base.origin() != endpoint.origin())
        {
            return Err(HttpError::InvalidRequest);
        }
        Ok(endpoint)
    }

    async fn send(
        &self,
        mut request: RequestBody,
        timeout: Option<Duration>,
        response_mode: ResponseMode,
    ) -> Result<ResponseBody> {
        let endpoint = self.resolve(request.uri())?;
        *request.uri_mut() = endpoint
            .as_str()
            .parse()
            .map_err(|_| HttpError::InvalidRequest)?;
        for name in self.default_headers.keys() {
            if !request.headers().contains_key(name) {
                for value in self.default_headers.get_all(name) {
                    request.headers_mut().append(name, value.clone());
                }
            }
        }
        redact_headers(request.headers_mut());
        for hook in self.requests.snapshot() {
            request = hook(request).await?;
        }
        self.finish(request, timeout, response_mode).await
    }

    async fn finish(
        &self,
        mut request: RequestBody,
        timeout: Option<Duration>,
        response_mode: ResponseMode,
    ) -> Result<ResponseBody> {
        let endpoint = self.resolve(request.uri())?;
        if request
            .headers()
            .keys()
            .any(|name| forbidden_header(name.as_str()))
        {
            return Err(HttpError::InvalidRequest);
        }
        redact_headers(request.headers_mut());
        if endpoint.scheme() != "https"
            && self.base.is_none()
            && request
                .headers()
                .values()
                .any(http::HeaderValue::is_sensitive)
        {
            return Err(HttpError::InvalidRequest);
        }
        *request.uri_mut() = endpoint
            .as_str()
            .parse()
            .map_err(|_| HttpError::InvalidRequest)?;
        let deadline = timeout.unwrap_or(self.default_timeout);
        if deadline.is_zero() {
            return Err(HttpError::InvalidRequest);
        }
        let mut response = match response_mode {
            ResponseMode::Successful => self.transport.request(request, Some(deadline)).await?,
            ResponseMode::AllStatuses => {
                let response = self
                    .transport
                    .request_with_status(request, Some(deadline))
                    .await?;
                if !response.status().is_success() {
                    return Ok(response);
                }
                response
            }
        };
        for hook in self.responses.snapshot() {
            response = hook(response).await?;
        }
        Ok(response)
    }

    async fn map_error(&self, mut error: HttpError) -> HttpError {
        for hook in self.errors.snapshot() {
            error = hook(error).await;
        }
        error
    }
}

#[async_trait]
impl HttpClient for Intercepted {
    async fn request(
        &self,
        request: RequestBody,
        timeout: Option<Duration>,
    ) -> Result<ResponseBody> {
        match self.send(request, timeout, ResponseMode::Successful).await {
            Ok(response) => Ok(response),
            Err(error) => Err(self.map_error(error).await),
        }
    }

    async fn request_with_status(
        &self,
        request: RequestBody,
        timeout: Option<Duration>,
    ) -> Result<ResponseBody> {
        match self.send(request, timeout, ResponseMode::AllStatuses).await {
            Ok(response) if response.status().is_success() => Ok(response),
            Ok(response) => {
                let rejected = HttpError::Rejected(response.status().as_u16());
                let error = self.map_error(rejected).await;
                if error == rejected {
                    Ok(response)
                } else {
                    Err(error)
                }
            }
            Err(error) => Err(self.map_error(error).await),
        }
    }
}

struct Hooks<T, U>(Arc<RwLock<Vec<Hook<T, U>>>>);

impl<T: 'static, U: 'static> Hooks<T, U> {
    fn add<F, Fut>(&self, callback: F) -> Removal
    where
        F: Fn(T) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = U> + Send + 'static,
    {
        let hook: Hook<T, U> = Arc::new(move |value| Box::pin(callback(value)));
        self.0
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
            .push(hook.clone());
        let hooks = Arc::downgrade(&self.0);
        Removal(Box::new(move || {
            if let Some(hooks) = hooks.upgrade() {
                hooks
                    .write()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .retain(|candidate| !Arc::ptr_eq(&hook, candidate));
            }
        }))
    }

    fn snapshot(&self) -> Vec<Hook<T, U>> {
        self.0
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
    }
}

impl<T, U> Default for Hooks<T, U> {
    fn default() -> Self {
        Self(Arc::default())
    }
}

/// Removes one registration when explicitly called. Dropping the handle leaves the hook active.
pub struct Removal(Box<dyn FnOnce() + Send + Sync>);

impl Removal {
    pub fn remove(self) {
        (self.0)();
    }
}

fn base_url(raw: &str) -> Result<Url> {
    let mut url = Url::parse(raw).map_err(|_| HttpError::InvalidConfiguration)?;
    check(&url)?;
    if url.query().is_some() {
        return Err(HttpError::InvalidConfiguration);
    }
    if !url.path().ends_with('/') {
        url.path_segments_mut()
            .map_err(|_| HttpError::InvalidConfiguration)?
            .push("");
    }
    Ok(url)
}

fn check(url: &Url) -> Result<()> {
    crate::check_url(url)?;
    if !secure_endpoint(url) {
        return Err(HttpError::InvalidConfiguration);
    }
    Ok(())
}

fn redact_headers(headers: &mut HeaderMap) {
    for (name, value) in headers.iter_mut() {
        if confidential(name.as_str()) {
            value.set_sensitive(true);
        }
    }
}

fn confidential(name: &str) -> bool {
    matches!(name, "authorization" | "cookie" | "x-api-key")
}

fn forbidden_header(name: &str) -> bool {
    matches!(
        name,
        "host"
            | "connection"
            | "upgrade"
            | "transfer-encoding"
            | "proxy-authorization"
            | "proxy-connection"
            | "content-length"
    )
}
