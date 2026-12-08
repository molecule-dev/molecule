//! Shared credential and error-key rules for the Molecule hosted services gateway.

use std::{fmt, time::Duration};

use http::{Method, header};
use molecule_api::http::HttpError;
use reqwest::Url;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::{ServiceClient, json, send};

pub const DEFAULT_SERVICES_URL: &str = "https://api.molecule.dev/api/v1/services";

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

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServiceError {
    pub kind: HttpError,
    pub error_key: Option<String>,
}

impl ServiceError {
    pub fn refused(status: u16, key: Option<&str>) -> Self {
        Self {
            kind: HttpError::Rejected(status),
            error_key: key.map(str::to_owned),
        }
    }
}

impl From<HttpError> for ServiceError {
    fn from(kind: HttpError) -> Self {
        Self {
            kind,
            error_key: None,
        }
    }
}

impl fmt::Display for ServiceError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.kind.fmt(formatter)
    }
}

impl std::error::Error for ServiceError {}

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

    pub async fn post<T: DeserializeOwned>(
        &self,
        service: &str,
        endpoint: &str,
        input: &impl Serialize,
        missing_key: &'static str,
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
            return json(response).await.map_err(Into::into);
        }
        let status = response.status().as_u16();
        let key = json::<Refusal>(response)
            .await
            .ok()
            .and_then(|body| body.error_key)
            .filter(|key| is_service_key(key));
        Err(ServiceError::refused(status, key.as_deref()))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    error_key: Option<String>,
}
