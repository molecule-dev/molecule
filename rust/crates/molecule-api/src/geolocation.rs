//! Provider-neutral coordinates, address search, distance, and timezone types.

use std::{fmt, sync::Arc, time::Duration};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::http::HttpError;
use crate::i18n::{TranslateOptions, translate};
use crate::secrets::SecretValue;

pub const GEOLOCATION: Category<dyn GeolocationProvider> = Category::new("geolocation");

/// Geolocation operations supplied by the active provider in one application.
pub struct GeolocationClient<'a>(&'a Registry);

impl<'a> GeolocationClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(GEOLOCATION);
        Self(registry)
    }

    pub fn set_provider(
        &self,
        provider: Arc<dyn GeolocationProvider>,
    ) -> Result<(), AlreadyBonded> {
        self.0.register(GEOLOCATION, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(GEOLOCATION)
    }

    pub fn provider(&self) -> Result<Arc<dyn GeolocationProvider>, GeolocationError> {
        self.0.require(GEOLOCATION).map_err(|source| GeolocationError::NotConfigured {
            message: self.localize("geolocation.error.noProvider",
                "Geolocation provider not configured. Bond one first using bond('geolocation', provider)."),
            source,
        })
    }

    pub async fn geocode(&self, address: &str) -> Result<Vec<GeoResult>, GeolocationError> {
        Ok(self.provider()?.geocode(address).await?)
    }

    pub async fn reverse_geocode(&self, point: LatLng) -> Result<Vec<GeoResult>, GeolocationError> {
        Ok(self.provider()?.reverse_geocode(point).await?)
    }

    pub fn distance(
        &self,
        from: LatLng,
        to: LatLng,
        unit: DistanceUnit,
    ) -> Result<f64, GeolocationError> {
        Ok(self.provider()?.distance(from, to, unit))
    }

    pub async fn autocomplete(
        &self,
        query: &str,
        options: Option<&AutocompleteOptions>,
    ) -> Result<Vec<PlaceSuggestion>, GeolocationError> {
        let provider = self.provider()?;
        if !provider.capabilities().autocomplete {
            return Err(GeolocationError::Unsupported(self.localize(
                "geolocation.error.autocompleteNotSupported",
                "The bonded geolocation provider does not support autocomplete.",
            )));
        }
        Ok(provider.autocomplete(query, options).await?)
    }

    pub async fn timezone(&self, point: LatLng) -> Result<Timezone, GeolocationError> {
        let provider = self.provider()?;
        if !provider.capabilities().timezone {
            return Err(GeolocationError::Unsupported(self.localize(
                "geolocation.error.getTimezoneNotSupported",
                "The bonded geolocation provider does not support timezone lookups.",
            )));
        }
        Ok(provider.timezone(point).await?)
    }

    fn localize(&self, key: &str, fallback: &str) -> String {
        translate(
            self.0,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        )
    }
}

#[derive(Debug)]
pub enum GeolocationError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Unsupported(String),
    Provider(HttpError),
}

impl From<HttpError> for GeolocationError {
    fn from(error: HttpError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for GeolocationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } | Self::Unsupported(message) => {
                formatter.write_str(message)
            }
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for GeolocationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Unsupported(_) => None,
            Self::Provider(error) => Some(error),
        }
    }
}

/// Common provider configuration, including credentials that require explicit exposure.
#[derive(Default)]
pub struct Config {
    pub api_key: Option<SecretValue>,
    pub base_url: Option<url::Url>,
    pub language: Option<String>,
    pub region: Option<String>,
    pub timeout: Option<Duration>,
}

/// Operations outside basic forward and reverse geocoding.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Capabilities {
    pub autocomplete: bool,
    pub timezone: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub struct LatLng {
    pub lat: f64,
    pub lng: f64,
}

impl LatLng {
    pub fn is_valid(self) -> bool {
        (-90.0..=90.0).contains(&self.lat) && (-180.0..=180.0).contains(&self.lng)
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DistanceUnit {
    #[default]
    Km,
    Mi,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressComponents {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub street_number: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub street: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub city: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub country_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub postal_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub county: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub neighborhood: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Bounds {
    pub northeast: LatLng,
    pub southwest: LatLng,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoResult {
    #[serde(flatten)]
    pub location: LatLng,
    pub formatted_address: String,
    pub components: AddressComponents,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Bounds>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AutocompleteOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<LatLng>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub radius: Option<u32>,
    /// Omit to inherit the provider's country filter. Photon accepts an empty list to clear it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub countries: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceSuggestion {
    pub place_id: String,
    pub main_text: String,
    pub secondary_text: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<LatLng>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timezone {
    pub time_zone_id: String,
    pub time_zone_name: String,
    pub raw_offset: i32,
    pub dst_offset: i32,
}

#[async_trait]
pub trait GeolocationProvider: Send + Sync {
    /// Advertise optional operations implemented by this provider.
    fn capabilities(&self) -> Capabilities {
        Capabilities::default()
    }

    async fn geocode(&self, address: &str) -> Result<Vec<GeoResult>, HttpError>;
    async fn reverse_geocode(&self, point: LatLng) -> Result<Vec<GeoResult>, HttpError>;

    fn distance(&self, from: LatLng, to: LatLng, unit: DistanceUnit) -> f64 {
        distance(from, to, unit)
    }

    async fn autocomplete(
        &self,
        _query: &str,
        _options: Option<&AutocompleteOptions>,
    ) -> Result<Vec<PlaceSuggestion>, HttpError> {
        Ok(Vec::new())
    }

    async fn timezone(&self, _point: LatLng) -> Result<Timezone, HttpError> {
        Err(HttpError::Unavailable)
    }
}

/// Great-circle distance over the provider's 6371-kilometer Earth model.
pub fn distance(from: LatLng, to: LatLng, unit: DistanceUnit) -> f64 {
    let dlat = (to.lat - from.lat).to_radians();
    let dlng = (to.lng - from.lng).to_radians();
    let a = (dlat / 2.0).sin().powi(2)
        + from.lat.to_radians().cos() * to.lat.to_radians().cos() * (dlng / 2.0).sin().powi(2);
    let a = a.clamp(0.0, 1.0);
    let kilometers = 2.0 * 6371.0 * a.sqrt().atan2((1.0 - a).sqrt());
    match unit {
        DistanceUnit::Km => kilometers,
        DistanceUnit::Mi => kilometers * 0.621371,
    }
}
