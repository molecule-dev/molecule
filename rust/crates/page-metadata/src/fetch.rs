use std::{
    fmt,
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use molecule_api_http::{
    content_encoding::{BodyDecodeError, decode_bounded},
    outbound::{PublicDns, is_private_dns_error, is_private_host},
};
use reqwest::{Client, header, redirect::Policy};
use url::Url;

#[derive(Clone, Copy, Debug, Default)]
pub enum NetworkPolicy {
    #[default]
    Public,
    /// Permit internal services when the tool is explicitly configured for a trusted network.
    AllowPrivate,
    /// Confine fixtures to exactly one loopback origin.
    LoopbackOnly(SocketAddr),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FetchCode {
    InvalidUrl,
    PrivateNetworkBlocked,
    UnsupportedProtocol,
    HttpError,
    UnsupportedContentType,
    BodyTooLarge,
    TooManyRedirects,
    Timeout,
    FetchFailed,
}

impl FetchCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidUrl => "invalid-url",
            Self::PrivateNetworkBlocked => "private-network-blocked",
            Self::UnsupportedProtocol => "unsupported-protocol",
            Self::HttpError => "http-error",
            Self::UnsupportedContentType => "unsupported-content-type",
            Self::BodyTooLarge => "body-too-large",
            Self::TooManyRedirects => "too-many-redirects",
            Self::Timeout => "timeout",
            Self::FetchFailed => "fetch-failed",
        }
    }
}

pub struct FetchError {
    pub code: FetchCode,
    url: String,
    pub status: Option<u16>,
}

impl FetchError {
    pub fn new(code: FetchCode, url: &str) -> Self {
        Self {
            code,
            url: url.to_owned(),
            status: None,
        }
    }

    fn http(url: &Url, status: u16) -> Self {
        Self {
            code: FetchCode::HttpError,
            url: url.to_string(),
            status: Some(status),
        }
    }

    fn from_request(error: &reqwest::Error, url: &Url) -> Self {
        let code = if error.is_timeout() {
            FetchCode::Timeout
        } else if is_private_dns_error(error) {
            FetchCode::PrivateNetworkBlocked
        } else {
            FetchCode::FetchFailed
        };
        Self::new(code, url.as_str())
    }

    /// Request location for trusted diagnostics. The formatted error omits this field.
    pub fn url(&self) -> &str {
        &self.url
    }
}

impl fmt::Debug for FetchError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("FetchError")
            .field("code", &self.code)
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

impl fmt::Display for FetchError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(status) = self.status {
            return write!(formatter, "HTTP {status}");
        }
        formatter.write_str(match self.code {
            FetchCode::InvalidUrl => "Invalid URL",
            FetchCode::PrivateNetworkBlocked => "Refusing to fetch a private network address",
            FetchCode::UnsupportedProtocol => "Unsupported URL protocol",
            FetchCode::HttpError => "Invalid HTTP response",
            FetchCode::UnsupportedContentType => "Unsupported content type",
            FetchCode::BodyTooLarge => "Response body is too large",
            FetchCode::TooManyRedirects => "Too many redirects",
            FetchCode::Timeout => "Request timed out",
            FetchCode::FetchFailed => "Fetch failed",
        })
    }
}

impl std::error::Error for FetchError {}

#[derive(Clone, Debug)]
pub struct FetchOptions {
    pub user_agent: String,
    pub timeout: Duration,
    pub max_body_bytes: usize,
    pub max_redirects: u16,
    pub accepted_content_types: Vec<String>,
    pub network: NetworkPolicy,
}

#[derive(Debug)]
pub struct Fetched {
    pub body: String,
    pub final_url: Url,
}

/// Response metadata and bytes from a completed bounded page fetch.
pub struct PageResponse {
    pub body: Vec<u8>,
    pub final_url: Url,
    pub status_code: u16,
    pub content_type: Option<String>,
}

/// A page fetcher with an explicit redirect, network, deadline, and body policy.
pub struct Transport {
    client: Client,
    options: FetchOptions,
    accept: &'static str,
    accept_language: Option<&'static str>,
}

impl Transport {
    pub fn new(options: FetchOptions, accept: &'static str) -> Result<Self, FetchError> {
        if options.timeout.is_zero()
            || options
                .accepted_content_types
                .iter()
                .any(|item| item.trim().is_empty())
        {
            return Err(FetchError::new(FetchCode::FetchFailed, ""));
        }
        let mut client = Client::builder()
            .redirect(Policy::none())
            .no_proxy()
            .user_agent(options.user_agent.as_str());
        if matches!(options.network, NetworkPolicy::Public) {
            client = client.dns_resolver(PublicDns);
        }
        let client = client
            .build()
            .map_err(|_| FetchError::new(FetchCode::FetchFailed, ""))?;
        Ok(Self {
            client,
            options,
            accept,
            accept_language: Some("en;q=0.9, *;q=0.5"),
        })
    }

    pub fn with_accept_language(mut self, accept_language: Option<&'static str>) -> Self {
        self.accept_language = accept_language;
        self
    }

    pub async fn get(&self, input: &str) -> Result<Fetched, FetchError> {
        let (response, current, deadline) = self.request(input).await?;
        let status = response.status();
        if !status.is_success() {
            return Err(FetchError::http(&current, status.as_u16()));
        }
        let content_type = content_type(&response)
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if content_type.is_empty()
            || !self
                .options
                .accepted_content_types
                .iter()
                .any(|accepted| content_type.starts_with(&accepted.to_ascii_lowercase()))
        {
            return Err(FetchError::new(
                FetchCode::UnsupportedContentType,
                current.as_str(),
            ));
        }
        let response_headers = response.headers().clone();
        let compressed = response_headers.contains_key(header::CONTENT_ENCODING);
        let wire_limit = if compressed {
            self.options.max_body_bytes.clamp(1024, 16 * 1024 * 1024)
        } else {
            self.options.max_body_bytes
        };
        let mut bytes = Self::read(response, &current, deadline, wire_limit).await?;
        if compressed {
            bytes = decode_bounded(&response_headers, bytes, self.options.max_body_bytes.max(1))
                .await
                .map_err(|_| FetchError::new(FetchCode::FetchFailed, current.as_str()))?;
            bytes.truncate(self.options.max_body_bytes);
        }
        let text = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
        Ok(Fetched {
            body: String::from_utf8_lossy(text).into_owned(),
            final_url: current,
        })
    }

    /// Read a complete document up to the byte limit, including non-success responses.
    pub async fn read_page(&self, input: &str) -> Result<PageResponse, FetchError> {
        let (response, current, deadline) = self.request(input).await?;
        let status_code = response.status().as_u16();
        let content_type = content_type(&response).map(str::to_owned);
        let response_headers = response.headers().clone();
        let compressed = response_headers.contains_key(header::CONTENT_ENCODING);
        let body = Self::read(
            response,
            &current,
            deadline,
            self.options.max_body_bytes.saturating_add(1),
        )
        .await?;
        if body.len() > self.options.max_body_bytes {
            return Err(FetchError::new(FetchCode::BodyTooLarge, current.as_str()));
        }
        let body = if compressed {
            decode_bounded(&response_headers, body, self.options.max_body_bytes)
                .await
                .map_err(|error| {
                    let code = match error {
                        BodyDecodeError::TooLarge => FetchCode::BodyTooLarge,
                        BodyDecodeError::InvalidData => FetchCode::FetchFailed,
                    };
                    FetchError::new(code, current.as_str())
                })?
        } else {
            body
        };
        Ok(PageResponse {
            body,
            final_url: current,
            status_code,
            content_type,
        })
    }

    async fn request(
        &self,
        input: &str,
    ) -> Result<(reqwest::Response, Url, tokio::time::Instant), FetchError> {
        let mut current =
            Url::parse(input).map_err(|_| FetchError::new(FetchCode::InvalidUrl, input))?;
        let mut redirects = 0;
        let deadline = tokio::time::Instant::now()
            .checked_add(self.options.timeout)
            .ok_or_else(|| timed_out(&current))?;
        loop {
            validate_url(&current, self.options.network)?;
            let mut builder = self
                .client
                .get(current.clone())
                .header(header::ACCEPT, self.accept)
                .header(header::ACCEPT_ENCODING, "gzip, deflate, br");
            if let Some(accept_language) = self.accept_language {
                builder = builder.header(header::ACCEPT_LANGUAGE, accept_language);
            }
            let task = builder.send();
            let response = tokio::time::timeout_at(deadline, task)
                .await
                .map_err(|_| timed_out(&current))?
                .map_err(|error| FetchError::from_request(&error, &current))?;
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|header| header.to_str().ok())
                .filter(|header| !header.is_empty());
            if response.status().is_redirection()
                && let Some(location) = location
            {
                if redirects >= self.options.max_redirects {
                    return Err(FetchError::new(
                        FetchCode::TooManyRedirects,
                        current.as_str(),
                    ));
                }
                current = current
                    .join(location)
                    .map_err(|_| FetchError::http(&current, response.status().as_u16()))?;
                redirects += 1;
            } else {
                return Ok((response, current, deadline));
            }
        }
    }

    async fn read(
        response: reqwest::Response,
        url: &Url,
        deadline: tokio::time::Instant,
        limit: usize,
    ) -> Result<Vec<u8>, FetchError> {
        tokio::time::timeout_at(deadline, read_prefix(response, limit))
            .await
            .map_err(|_| timed_out(url))?
            .map_err(|error| FetchError::from_request(&error, url))
    }
}

fn content_type(response: &reqwest::Response) -> Option<&str> {
    response.headers().get(header::CONTENT_TYPE)?.to_str().ok()
}

pub fn validate_url(url: &Url, network: NetworkPolicy) -> Result<(), FetchError> {
    if !matches!(url.scheme(), "https" | "http") {
        return Err(FetchError::new(
            FetchCode::UnsupportedProtocol,
            url.as_str(),
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(FetchError::new(FetchCode::InvalidUrl, url.as_str()));
    }
    let host = url
        .host_str()
        .ok_or_else(|| FetchError::new(FetchCode::InvalidUrl, url.as_str()))?;
    let blocked = match network {
        NetworkPolicy::Public => is_private_host(host),
        NetworkPolicy::AllowPrivate => false,
        NetworkPolicy::LoopbackOnly(expected) => {
            let literal = host.trim_matches(['[', ']']).parse::<IpAddr>().ok();
            !expected.ip().is_loopback()
                || literal != Some(expected.ip())
                || url.port_or_known_default() != Some(expected.port())
        }
    };
    if blocked {
        return Err(FetchError::new(
            FetchCode::PrivateNetworkBlocked,
            url.as_str(),
        ));
    }
    Ok(())
}

fn timed_out(url: &Url) -> FetchError {
    FetchError::new(FetchCode::Timeout, url.as_str())
}

async fn read_prefix(
    mut response: reqwest::Response,
    maximum: usize,
) -> Result<Vec<u8>, reqwest::Error> {
    let mut bytes = Vec::with_capacity(maximum.min(8192));
    while bytes.len() < maximum {
        let Some(chunk) = response.chunk().await? else {
            break;
        };
        let remaining = maximum - bytes.len();
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
    }
    Ok(bytes)
}
