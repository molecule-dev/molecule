//! Shared credential and error-key rules for the Molecule hosted services gateway.

use std::time::Duration;

use chrono::{DateTime, Utc};
use http::{HeaderValue, Method, header};
pub use molecule_api::http::ServiceError;
use molecule_api::{http::HttpError, secrets::Definition};
use reqwest::Url;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{MAX_RESPONSE, ServiceClient, json_with_limit, send};

pub const DEFAULT_SERVICES_URL: &str = "https://api.molecule.dev/api/v1/services";
const MAX_REFUSAL_BYTES: usize = 8 * 1024;

/// The shared setup metadata for a Molecule project API key.
pub fn project_key_definition() -> Definition {
    let mut definition = Definition::required(
        "MOLECULE_API_KEY",
        "molecule.dev project API key — Create one for your project with `mlcl apikey create --project <id> --name <name>` (keys start with mk_).",
    );
    definition.help_url = Some("https://www.molecule.dev".to_owned());
    definition.example = Some("mk_...".to_owned());
    definition
}

/// Permit cleartext project credentials only on explicitly supported private gateway hosts.
pub fn secure_services_endpoint(endpoint: &Url) -> bool {
    let private = endpoint.host_str().is_some_and(|host| {
        host == "localhost"
            || host.ends_with(".docker.internal")
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|address| {
                    address.is_loopback()
                        || matches!(address, std::net::IpAddr::V4(v4) if v4.is_private())
                })
    });
    endpoint.scheme() == "https" || endpoint.scheme() == "http" && private
}

/// Accept only service-owned public translation keys from an upstream error.
pub fn is_service_key(key: &str) -> bool {
    key.len() <= 100
        && ["broker.error.", "hostedServices.error."]
            .iter()
            .filter_map(|prefix| key.strip_prefix(prefix))
            .any(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

pub struct GatewayConfig {
    pub services_url: String,
    pub timeout: Duration,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            services_url: DEFAULT_SERVICES_URL.to_owned(),
            timeout: Duration::from_secs(120),
        }
    }
}

impl GatewayConfig {
    pub fn from_env() -> Self {
        let config = Self::default();
        Self {
            services_url: std::env::var("MOLECULE_SERVICES_URL").unwrap_or(config.services_url),
            ..config
        }
    }
}

pub struct HostedClient {
    http: ServiceClient,
    authenticated: bool,
}

impl HostedClient {
    pub fn new(key: Option<&str>, config: GatewayConfig) -> Result<Self, HttpError> {
        let endpoint =
            Url::parse(&config.services_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_services_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key
            .filter(|key| !key.trim().is_empty())
            .map(|key| (header::AUTHORIZATION, format!("Bearer {key}")));
        let authenticated = credential.is_some();
        Ok(Self {
            http: ServiceClient::new(endpoint.as_str(), credential, config.timeout)?,
            authenticated,
        })
    }

    pub fn has_project_key(&self) -> bool {
        self.authenticated
    }

    pub async fn post<T: DeserializeOwned>(
        &self,
        service: &str,
        endpoint: &str,
        input: &impl Serialize,
        missing_key: &'static str,
    ) -> Result<T, ServiceError> {
        self.post_with_limit(service, endpoint, input, missing_key, MAX_RESPONSE)
            .await
    }

    /// Send a service request with an explicit successful-response cap.
    pub async fn post_with_limit<T: DeserializeOwned>(
        &self,
        service: &str,
        endpoint: &str,
        input: &impl Serialize,
        missing_key: &'static str,
        limit: usize,
    ) -> Result<T, ServiceError> {
        self.post_with_error_key_filter(
            service,
            endpoint,
            input,
            missing_key,
            limit,
            is_service_key,
        )
        .await
    }

    /// Use a specific service's public translation keys for the upstream failure body.
    pub async fn post_with_error_key_filter<T: DeserializeOwned>(
        &self,
        service: &str,
        endpoint: &str,
        input: &impl Serialize,
        missing_key: &'static str,
        limit: usize,
        is_public_key: fn(&str) -> bool,
    ) -> Result<T, ServiceError> {
        if !self.authenticated {
            return Err(ServiceError::refused(401, Some(missing_key)));
        }
        let response = send(
            self.http
                .request(Method::POST, &[service, endpoint])?
                .json(input),
        )
        .await?;
        if response.status().is_success() {
            return json_with_limit(response, limit).await.map_err(Into::into);
        }
        let status = response.status().as_u16();
        let retry_after_seconds = retry_after_hint(response.headers().get(header::RETRY_AFTER));
        let body = json_with_limit::<Refusal>(response, MAX_REFUSAL_BYTES)
            .await
            .ok();
        let key = body.as_ref().and_then(|body| {
            [&body.error_key, &body.code]
                .into_iter()
                .filter_map(Value::as_str)
                .find(|key| is_public_key(key))
        });
        let mut failure = ServiceError::refused(status, key);
        failure.retry_after_seconds = retry_after_seconds;
        Err(failure)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    #[serde(default)]
    error_key: Value,
    #[serde(default)]
    code: Value,
}

/// Read a bounded retry delay from standard HTTP dates or delta seconds.
pub fn retry_after_hint(value: Option<&HeaderValue>) -> Option<u64> {
    let value = value?.to_str().ok()?.trim();
    if let Ok(seconds) = value.parse::<f64>() {
        return (0.0..u64::MAX as f64)
            .contains(&seconds)
            .then(|| seconds.ceil() as u64);
    }
    let deadline = DateTime::parse_from_rfc2822(value).ok()?.timestamp_millis();
    let millis = (deadline - Utc::now().timestamp_millis()).max(0) as u64;
    Some(millis.div_ceil(1000))
}
