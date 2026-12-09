//! An authenticated client for configured egress destinations through Molecule Relay.

use std::{
    collections::{BTreeMap, HashSet},
    time::Duration,
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use http::{HeaderMap, Method, Request, Response, StatusCode, header};
use molecule_api::{
    http::{HttpClient, HttpError},
    secrets::SecretValue,
};
use molecule_api_http::{
    ServiceClient, ai_transport::secure_endpoint, body, outbound::is_private_host,
    retain_cross_origin_redirect_headers, send,
};
use serde::Serialize;
use url::{Origin, Url};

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

impl Relay {
    pub fn new(config: Config, credential: &SecretValue) -> Result<Self, HttpError> {
        let raw = credential.expose().trim();
        let credential = raw
            .split_once(char::is_whitespace)
            .filter(|(prefix, _)| prefix.eq_ignore_ascii_case("basic"))
            .map_or(raw, |(_, value)| value.trim());
        if credential.is_empty()
            || !secure_endpoint(&config.relay_url)
            || config.relay_url.query().is_some()
            || config.relay_url.fragment().is_some()
            || config.timeout.is_zero()
            || config.destinations.is_empty()
            || config.max_redirects > 10
            || !config.destinations.iter().all(valid_destination)
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let encoded = if credential.contains(':') {
            STANDARD.encode(credential)
        } else {
            credential.to_owned()
        };
        let client = ServiceClient::new(
            config.relay_url.as_str(),
            Some((header::AUTHORIZATION, format!("Basic {encoded}"))),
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
        })
    }

    async fn run(&self, request: Request<Vec<u8>>) -> Result<Response<Vec<u8>>, HttpError> {
        let (mut parts, mut payload) = request.into_parts();
        let mut url = Url::parse(&parts.uri.to_string()).map_err(|_| HttpError::InvalidRequest)?;
        if payload.len() > MAX_BYTES
            || (!payload.is_empty() && matches!(parts.method, Method::GET | Method::HEAD))
        {
            return Err(HttpError::InvalidRequest);
        }
        let mut visited = HashSet::new();
        for count in 0..=self.max_redirects {
            if !valid_destination(&url)
                || !self.origins.contains(&url.origin())
                || url.origin() == self.endpoint.origin()
                    && url.path().trim_end_matches('/')
                        == self.endpoint.path().trim_end_matches('/')
                || !visited.insert((parts.method.clone(), url.clone()))
            {
                return Err(HttpError::InvalidRequest);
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
            if count == self.max_redirects {
                return Err(HttpError::InvalidResponse);
            }
            let next = url
                .join(location.to_str().map_err(|_| HttpError::InvalidResponse)?)
                .map_err(|_| HttpError::InvalidResponse)?;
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
        Err(HttpError::InvalidResponse)
    }

    async fn send_hop(
        &self,
        url: &Url,
        method: &Method,
        headers: &HeaderMap,
        payload: &[u8],
    ) -> Result<Response<Vec<u8>>, HttpError> {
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
            let value = value.to_str().map_err(|_| HttpError::InvalidRequest)?;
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
        let response = send(self.client.request(Method::POST, &[])?.json(&Hop {
            url: url.as_str(),
            method: method.as_str(),
            headers: forwarded,
            body_base64: (!payload.is_empty()).then(|| STANDARD.encode(payload)),
        }))
        .await?;
        if response
            .headers()
            .get("x-relay-error")
            .is_some_and(|value| value == "1")
        {
            return Err(HttpError::Rejected(response.status().as_u16()));
        }
        if response.status() != StatusCode::OK {
            return Err(HttpError::Unavailable);
        }
        let status = response
            .headers()
            .get("x-relay-status")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|status| (200..=599).contains(status))
            .and_then(|status| StatusCode::from_u16(status).ok())
            .ok_or(HttpError::InvalidResponse)?;
        let mut headers = HeaderMap::new();
        for (name, value) in response.headers() {
            let key = name.as_str();
            if !key.starts_with("x-relay-")
                && !key.starts_with("access-control-")
                && !HOP_HEADERS.contains(&key)
                && name != header::CONTENT_LENGTH
            {
                headers.append(name.clone(), value.clone());
            }
        }
        let bytes = if *method == Method::HEAD || matches!(status.as_u16(), 204 | 205 | 304) {
            Vec::new()
        } else {
            body(response).await?
        };
        if bytes.len() > MAX_BYTES {
            return Err(HttpError::InvalidResponse);
        }
        let mut out = Response::new(bytes);
        *out.status_mut() = status;
        *out.headers_mut() = headers;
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
        tokio::time::timeout(duration, self.run(request))
            .await
            .map_err(|_| HttpError::TimedOut)?
    }
}

fn valid_destination(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|host| !is_private_host(host))
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}
