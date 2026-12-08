use std::{fmt, time::Duration};

use async_trait::async_trait;
use http::{Method, header};
use molecule_api::{
    geolocation::{GeoResult, GeolocationProvider, LatLng},
    http::HttpError,
};
use molecule_api_http::{
    ServiceClient,
    hosted_services::{DEFAULT_SERVICES_URL, is_service_key, secure_services_endpoint},
    json, send,
};
use serde::{Deserialize, Serialize};
use url::Url;

pub struct MoleculeConfig {
    pub services_url: String,
    pub timeout: Duration,
}

impl Default for MoleculeConfig {
    fn default() -> Self {
        Self {
            services_url: DEFAULT_SERVICES_URL.into(),
            timeout: Duration::from_secs(15),
        }
    }
}

pub struct Molecule {
    http: ServiceClient,
    authenticated: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostedGeocodeError {
    pub kind: HttpError,
    pub error_key: Option<String>,
}

impl From<HttpError> for HostedGeocodeError {
    fn from(kind: HttpError) -> Self {
        Self {
            kind,
            error_key: None,
        }
    }
}

impl fmt::Display for HostedGeocodeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.kind.fmt(formatter)
    }
}

impl std::error::Error for HostedGeocodeError {}

impl Molecule {
    pub fn new(key: Option<&str>, config: MoleculeConfig) -> Result<Self, HttpError> {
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

    pub fn from_env() -> Result<Self, HttpError> {
        let config = MoleculeConfig::default();
        Self::new(
            std::env::var("MOLECULE_API_KEY").ok().as_deref(),
            MoleculeConfig {
                services_url: std::env::var("MOLECULE_SERVICES_URL").unwrap_or(config.services_url),
                ..config
            },
        )
    }

    pub async fn search_address(
        &self,
        address: &str,
    ) -> Result<Vec<GeoResult>, HostedGeocodeError> {
        if address.trim().is_empty() {
            return Err(rejected(400, Some("hostedServices.error.invalidInput")));
        }
        if address.encode_utf16().count() > 300 {
            return Err(rejected(413, Some("hostedServices.error.inputTooLarge")));
        }
        self.request("geocode", &AddressQuery { address }).await
    }

    pub async fn search_coordinates(
        &self,
        point: LatLng,
    ) -> Result<Vec<GeoResult>, HostedGeocodeError> {
        if !point.is_valid() {
            return Err(rejected(400, Some("hostedServices.error.invalidInput")));
        }
        self.request("reverse", &point).await
    }

    async fn request(
        &self,
        operation: &str,
        request: &impl Serialize,
    ) -> Result<Vec<GeoResult>, HostedGeocodeError> {
        if !self.authenticated {
            return Err(rejected(401, Some("hostedServices.error.tokenInvalid")));
        }
        let response = send(
            self.http
                .request(Method::POST, &["geocoding", operation])?
                .json(request),
        )
        .await?;
        let status = response.status();
        if !status.is_success() {
            let refusal = json::<Refusal>(response)
                .await
                .ok()
                .and_then(|response| response.error_key)
                .filter(|key| is_service_key(key));
            return Err(rejected(status.as_u16(), refusal.as_deref()));
        }
        let results: Vec<GeoResult> = json(response).await?;
        if results.iter().any(|result| !result.location.is_valid()) {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(results)
    }
}

#[async_trait]
impl GeolocationProvider for Molecule {
    async fn geocode(&self, address: &str) -> Result<Vec<GeoResult>, HttpError> {
        self.search_address(address)
            .await
            .map_err(|error| error.kind)
    }

    async fn reverse_geocode(&self, point: LatLng) -> Result<Vec<GeoResult>, HttpError> {
        self.search_coordinates(point)
            .await
            .map_err(|error| error.kind)
    }
}

#[derive(Serialize)]
struct AddressQuery<'a> {
    address: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    error_key: Option<String>,
}

fn rejected(status: u16, error_key: Option<&str>) -> HostedGeocodeError {
    HostedGeocodeError {
        kind: HttpError::Rejected(status),
        error_key: error_key.map(str::to_owned),
    }
}
