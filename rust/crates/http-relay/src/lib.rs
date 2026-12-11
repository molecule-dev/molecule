//! An authenticated client for configured egress destinations through Molecule Relay.

use std::{
    collections::{BTreeMap, HashSet},
    fmt,
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use http::{HeaderMap, Method, Request, Response, StatusCode, header};
use molecule_api::{
    http::{HttpClient, HttpError, RedirectMode, ResponseStatusText},
    secrets::{Definition, Definitions, SecretValue},
};
use molecule_api_http::{
    ServiceClient, ai_transport::secure_endpoint, body, outbound::is_private_host,
    retain_cross_origin_redirect_headers, send,
};
use serde::{Deserialize, Serialize};
use url::{Origin, Url};

pub const RELAY_URL_ENV: &str = "MOLECULE_EGRESS_RELAY_URL";
pub const RELAY_CREDENTIAL_ENV: &str = "MOLECULE_EGRESS_CREDENTIAL";
pub const DEFAULT_MAX_REDIRECTS: u8 = 5;

const MAX_BYTES: usize = 8 * 1024 * 1024;
const HOP_HEADERS: &[&str] = &[
    "connection",
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RelayErrorKind {
    Refused,
    Unavailable,
    Protocol,
    Redirect,
    Config,
    Unsupported,
}

impl RelayErrorKind {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Refused => "RELAY_REFUSED",
            Self::Unavailable => "RELAY_UNAVAILABLE",
            Self::Protocol => "RELAY_PROTOCOL",
            Self::Redirect => "RELAY_REDIRECT",
            Self::Config => "RELAY_CONFIG",
            Self::Unsupported => "RELAY_UNSUPPORTED",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RelayError {
    pub kind: RelayErrorKind,
    pub status: Option<u16>,
    pub message: String,
}

impl RelayError {
    pub fn new(kind: RelayErrorKind, message: impl Into<String>, status: Option<u16>) -> Self {
        Self {
            kind,
            status,
            message: message.into(),
        }
    }

    pub const fn code(&self) -> &'static str {
        self.kind.code()
    }

    pub fn to_http_error(&self) -> HttpError {
        match self.kind {
            RelayErrorKind::Refused => HttpError::Rejected(self.status.unwrap_or(502)),
            RelayErrorKind::Unavailable => HttpError::Unavailable,
            RelayErrorKind::Protocol | RelayErrorKind::Redirect => HttpError::InvalidResponse,
            RelayErrorKind::Config => HttpError::InvalidConfiguration,
            RelayErrorKind::Unsupported => HttpError::InvalidRequest,
        }
    }
}

impl fmt::Display for RelayError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for RelayError {}

/// Build the `Authorization: Basic ...` header value from a raw `<projectId>:<mac>`
/// pair or an already base64-encoded credential (with optional `Basic ` prefix).
pub fn authorization_for(credential: &str) -> Result<String, HttpError> {
    let raw = credential.trim();
    let stripped = raw
        .split_once(char::is_whitespace)
        .filter(|(prefix, _)| prefix.eq_ignore_ascii_case("basic"))
        .map_or(raw, |(_, value)| value.trim());
    if stripped.is_empty() {
        return Err(HttpError::InvalidConfiguration);
    }
    let encoded = if stripped.contains(':') {
        STANDARD.encode(stripped)
    } else {
        stripped.to_owned()
    };
    Ok(format!("Basic {encoded}"))
}

/// Predicate returning `true` for URLs that should not be sent through the relay.
pub type BypassPredicate = Arc<dyn Fn(&Url) -> bool + Send + Sync>;

pub struct Config {
    pub relay_url: Url,
    pub destinations: Vec<Url>,
    pub timeout: Duration,
    pub max_redirects: u8,
}

pub struct Relay {
    client: ServiceClient,
    endpoint: Url,
    origins: HashSet<Origin>,
    timeout: Duration,
    max_redirects: u8,
    bypass: Option<BypassPredicate>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Hop<'a> {
    url: &'a str,
    method: &'a str,
    headers: BTreeMap<&'a str, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_base64: Option<String>,
}

#[derive(Deserialize)]
struct RefusalBody {
    error: Option<String>,
}

impl Relay {
    pub fn register_secrets(definitions: &Definitions) {
        let mut url = Definition::required(
            RELAY_URL_ENV,
            "molecule.dev egress relay endpoint — outbound HTTP from a runtime that cannot dial out (e.g. a server running in the browser) is sent here.",
        );
        url.help_url = Some("https://www.molecule.dev/packages/api-http-relay".to_owned());
        url.example = Some("https://api.molecule.dev/api/egress-relay".to_owned());
        definitions.register(url);

        let mut credential = Definition::required(
            RELAY_CREDENTIAL_ENV,
            "Project egress credential (<projectId>:<mac>) minted by the molecule.dev platform for this sandbox; the relay applies the project egress allowlist under it.",
        );
        credential.help_url = Some("https://www.molecule.dev/packages/api-http-relay".to_owned());
        credential.example = Some("<projectId>:<mac>".to_owned());
        definitions.register(credential);
    }

    pub fn from_env(destinations: Vec<Url>, timeout: Duration) -> Result<Self, HttpError> {
        let relay_url = std::env::var(RELAY_URL_ENV)
            .ok()
            .filter(|value| !value.trim().is_empty())
            .and_then(|value| Url::parse(&value).ok())
            .ok_or(HttpError::InvalidConfiguration)?;
        let credential = std::env::var(RELAY_CREDENTIAL_ENV)
            .ok()
            .filter(|value| !value.trim().is_empty())
            .ok_or(HttpError::InvalidConfiguration)?;
        Self::new(
            Config {
                relay_url,
                destinations,
                timeout,
                max_redirects: DEFAULT_MAX_REDIRECTS,
            },
            &SecretValue::new(credential),
        )
    }

    pub fn new(config: Config, credential: &SecretValue) -> Result<Self, HttpError> {
        let authorization = authorization_for(credential.expose())?;
        if !secure_endpoint(&config.relay_url)
            || config.relay_url.query().is_some()
            || config.relay_url.fragment().is_some()
            || config.timeout.is_zero()
            || config.destinations.is_empty()
            || config.max_redirects > 10
            || !config.destinations.iter().all(valid_destination)
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(
            config.relay_url.as_str(),
            Some((header::AUTHORIZATION, authorization)),
            config.timeout,
        )?;
        Ok(Self {
            endpoint: config.relay_url,
            client,
            origins: config
                .destinations
                .into_iter()
                .map(|url| url.origin())
                .collect(),
            timeout: config.timeout,
            max_redirects: config.max_redirects,
            bypass: None,
        })
    }

    /// Attach a predicate for URLs that should not be relayed (rejected with
    /// `RelayErrorKind::Unsupported` if routed through this relay-only client).
    pub fn with_bypass<F>(mut self, bypass: F) -> Self
    where
        F: Fn(&Url) -> bool + Send + Sync + 'static,
    {
        self.bypass = Some(Arc::new(bypass));
        self
    }

    /// Whether a target URL addresses the relay endpoint itself or matches `bypass`.
    pub fn should_bypass(&self, url: &Url) -> bool {
        let is_self = url.origin() == self.endpoint.origin()
            && url.path().trim_end_matches('/') == self.endpoint.path().trim_end_matches('/');
        is_self || self.bypass.as_ref().is_some_and(|check| check(url))
    }

    /// Send a request through the relay, preserving structured [`RelayError`] details
    /// (including verbatim relay refusal messages on `X-Relay-Error: 1`).
    pub async fn send_relayed(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>, RelayError> {
        let duration = timeout.unwrap_or(self.timeout).min(self.timeout);
        tokio::time::timeout(duration, self.run_detailed(request))
            .await
            .map_err(|_| {
                RelayError::new(
                    RelayErrorKind::Unavailable,
                    "The egress relay request timed out.",
                    None,
                )
            })?
    }

    async fn run_detailed(
        &self,
        request: Request<Vec<u8>>,
    ) -> Result<Response<Vec<u8>>, RelayError> {
        let (mut parts, mut payload) = request.into_parts();
        let redirect_mode = parts
            .extensions
            .get::<RedirectMode>()
            .copied()
            .unwrap_or_default();
        let mut url = Url::parse(&parts.uri.to_string()).map_err(|_| {
            RelayError::new(
                RelayErrorKind::Unsupported,
                "The target URL is invalid.",
                None,
            )
        })?;
        if payload.len() > MAX_BYTES
            || (!payload.is_empty() && matches!(parts.method, Method::GET | Method::HEAD))
            || !matches!(
                parts.method,
                Method::GET
                    | Method::HEAD
                    | Method::POST
                    | Method::PUT
                    | Method::PATCH
                    | Method::DELETE
            )
        {
            return Err(RelayError::new(
                RelayErrorKind::Unsupported,
                "The request method or body cannot be relayed.",
                None,
            ));
        }
        let mut visited = HashSet::new();
        for count in 0..=self.max_redirects {
            if !valid_destination(&url)
                || !self.origins.contains(&url.origin())
                || self.should_bypass(&url)
            {
                return Err(RelayError::new(
                    RelayErrorKind::Unsupported,
                    "The destination origin is not allowed for this relay client.",
                    None,
                ));
            }
            if !visited.insert((parts.method.clone(), url.clone())) {
                return Err(RelayError::new(
                    RelayErrorKind::Redirect,
                    "Redirect loop detected.",
                    None,
                ));
            }
            let answer = self
                .send_hop(&url, &parts.method, &parts.headers, &payload)
                .await?;
            let Some(location) = answer
                .headers()
                .get(header::LOCATION)
                .filter(|_| matches!(answer.status().as_u16(), 301 | 302 | 303 | 307 | 308))
            else {
                return Ok(answer);
            };
            match redirect_mode {
                RedirectMode::Manual => return Ok(answer),
                RedirectMode::Error => {
                    return Err(RelayError::new(
                        RelayErrorKind::Redirect,
                        format!(
                            "The server answered with a redirect (HTTP {}) and redirect is set to \"error\".",
                            answer.status().as_u16()
                        ),
                        None,
                    ));
                }
                RedirectMode::Follow => {}
            }
            if count == self.max_redirects {
                return Err(RelayError::new(
                    RelayErrorKind::Redirect,
                    format!("Too many redirects (more than {}).", self.max_redirects),
                    None,
                ));
            }
            let next = url
                .join(location.to_str().map_err(|_| {
                    RelayError::new(
                        RelayErrorKind::Redirect,
                        "The redirect location is not valid UTF-8.",
                        None,
                    )
                })?)
                .map_err(|_| {
                    RelayError::new(
                        RelayErrorKind::Redirect,
                        "The redirect location is not a valid URL.",
                        None,
                    )
                })?;
            if !matches!(next.scheme(), "http" | "https") {
                return Err(RelayError::new(
                    RelayErrorKind::Redirect,
                    format!("A redirect to a {}: URL cannot be followed.", next.scheme()),
                    None,
                ));
            }
            if next.origin() != url.origin() {
                retain_cross_origin_redirect_headers(&mut parts.headers);
            }
            if matches!(answer.status().as_u16(), 301..=303) && parts.method != Method::HEAD {
                parts.method = Method::GET;
                payload.clear();
                parts.headers.remove(header::CONTENT_TYPE);
                parts.headers.remove(header::CONTENT_ENCODING);
                parts.headers.remove(header::CONTENT_LANGUAGE);
                parts.headers.remove(header::CONTENT_LOCATION);
            }
            url = next;
        }
        Err(RelayError::new(
            RelayErrorKind::Redirect,
            format!("Too many redirects (more than {}).", self.max_redirects),
            None,
        ))
    }

    async fn send_hop(
        &self,
        url: &Url,
        method: &Method,
        headers: &HeaderMap,
        payload: &[u8],
    ) -> Result<Response<Vec<u8>>, RelayError> {
        let named_hops = headers
            .get_all(header::CONNECTION)
            .iter()
            .filter_map(|header| header.to_str().ok())
            .flat_map(|value| {
                value
                    .split(',')
                    .map(|value| value.trim().to_ascii_lowercase())
            })
            .collect::<HashSet<_>>();
        let mut forwarded: BTreeMap<&str, String> = BTreeMap::new();
        for (name, value) in headers {
            let key = name.as_str();
            if HOP_HEADERS.contains(&key)
                || named_hops.contains(key)
                || key == "content-length"
                || key.starts_with("x-relay-")
            {
                continue;
            }
            let value = value.to_str().map_err(|_| {
                RelayError::new(
                    RelayErrorKind::Unsupported,
                    "Header value is not valid ASCII.",
                    None,
                )
            })?;
            match forwarded.get_mut(key) {
                Some(previous) => {
                    previous.push_str(if name == header::COOKIE { "; " } else { ", " });
                    previous.push_str(value);
                }
                None => {
                    forwarded.insert(key, value.to_owned());
                }
            }
        }
        let req = self
            .client
            .request(Method::POST, &[])
            .map_err(|_| {
                RelayError::new(
                    RelayErrorKind::Config,
                    "Failed to build relay request.",
                    None,
                )
            })?
            .json(&Hop {
                url: url.as_str(),
                method: method.as_str(),
                headers: forwarded,
                body_base64: (!payload.is_empty()).then(|| STANDARD.encode(payload)),
            });
        let response = send(req).await.map_err(|_| {
            RelayError::new(
                RelayErrorKind::Unavailable,
                "The egress relay could not be reached.",
                None,
            )
        })?;
        if response
            .headers()
            .get("x-relay-error")
            .is_some_and(|value| value == "1")
        {
            let status = response.status().as_u16();
            let raw = body(response).await.unwrap_or_default();
            let text = String::from_utf8_lossy(&raw);
            let message = serde_json::from_str::<RefusalBody>(&text)
                .ok()
                .and_then(|parsed| parsed.error)
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        format!("The egress relay refused the request (HTTP {status}).")
                    } else {
                        trimmed.to_owned()
                    }
                });
            return Err(RelayError::new(
                RelayErrorKind::Refused,
                message,
                Some(status),
            ));
        }
        if response.status() != StatusCode::OK {
            let status = response.status().as_u16();
            return Err(RelayError::new(
                RelayErrorKind::Unavailable,
                format!(
                    "The egress relay answered HTTP {status} without a relay error; it may be down or the URL may be wrong."
                ),
                Some(status),
            ));
        }
        let status = response
            .headers()
            .get("x-relay-status")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|status| (200..=599).contains(status))
            .and_then(|status| StatusCode::from_u16(status).ok())
            .ok_or_else(|| {
                RelayError::new(
                    RelayErrorKind::Protocol,
                    "The egress relay answered without a valid X-Relay-Status header; check that the relay URL points at the relay.",
                    Some(response.status().as_u16()),
                )
            })?;
        let mut headers = HeaderMap::new();
        for (name, value) in response.headers() {
            let key = name.as_str();
            if !key.starts_with("x-relay-")
                && !key.starts_with("access-control-")
                && !HOP_HEADERS.contains(&key)
                && name != header::CONTENT_LENGTH
                && name != header::SET_COOKIE
            {
                headers.append(name.clone(), value.clone());
            }
        }
        let bytes = if *method == Method::HEAD || matches!(status.as_u16(), 204 | 205 | 304) {
            Vec::new()
        } else {
            body(response).await.map_err(|_| {
                RelayError::new(
                    RelayErrorKind::Protocol,
                    "Failed to read relayed response body.",
                    None,
                )
            })?
        };
        if bytes.len() > MAX_BYTES {
            return Err(RelayError::new(
                RelayErrorKind::Protocol,
                "Relayed response body exceeded size limit.",
                None,
            ));
        }
        let mut out = Response::new(bytes);
        *out.status_mut() = status;
        *out.headers_mut() = headers;
        if let Some(reason) = status.canonical_reason() {
            out.extensions_mut()
                .insert(ResponseStatusText(reason.to_owned()));
        }
        Ok(out)
    }
}

#[async_trait]
impl HttpClient for Relay {
    async fn request(
        &self,
        request: Request<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>, HttpError> {
        let duration = timeout.unwrap_or(self.timeout).min(self.timeout);
        tokio::time::timeout(duration, self.run_detailed(request))
            .await
            .map_err(|_| HttpError::TimedOut)?
            .map_err(|error| error.to_http_error())
    }
}

fn valid_destination(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|host| !is_private_host(host))
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}
