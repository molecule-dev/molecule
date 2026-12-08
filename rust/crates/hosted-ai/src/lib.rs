//! Typed speech and translation clients for the Molecule hosted services gateway.

mod speech;
mod translation;

use std::{fmt, time::Duration};

use http::{Method, header};
use molecule_api::http::HttpError;
use molecule_api_http::{
    ServiceClient,
    hosted_services::{DEFAULT_SERVICES_URL, is_service_key, secure_services_endpoint},
    json, send,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use url::Url;

pub use speech::{MAX_SYNTHESIS_CHARS, MAX_TRANSCRIPTION_BYTES, Speech, SpeechConfig};
pub use translation::Translation;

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
    fn environment() -> Self {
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
    fn refused(status: u16, key: Option<&str>) -> Self {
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

struct Gateway {
    http: ServiceClient,
    authenticated: bool,
}

impl Gateway {
    fn new(key: Option<&str>, config: GatewayConfig) -> Result<Self, HttpError> {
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

    async fn post<T: DeserializeOwned>(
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
