//! Google Maps Geocoding, Places autocomplete, and Time Zone APIs.

mod wire;

use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use http::Method;
use molecule_api::config::ConfigProvider;
use molecule_api::geolocation::{
    AutocompleteOptions, GeoResult, GeolocationProvider, LatLng, PlaceSuggestion, Timezone,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue, environment};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::de::DeserializeOwned;
use url::Url;

use wire::{Geocoded, Predictions, Reply, TimezoneReply};

const API_KEY: &str = "GOOGLE_MAPS_API_KEY";
const BASE_URL: &str = "GOOGLE_MAPS_BASE_URL";

/// Default Google Maps API base URL.
pub const DEFAULT_BASE_URL: &str = "https://maps.googleapis.com";

/// Default Google Maps request timeout in milliseconds.
pub const DEFAULT_TIMEOUT_MS: u64 = 10_000;

#[derive(Clone, Debug)]
pub struct Options {
    pub base_url: String,
    pub language: Option<String>,
    pub region: Option<String>,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_BASE_URL.to_owned(),
            language: None,
            region: None,
            timeout: Duration::from_millis(DEFAULT_TIMEOUT_MS),
        }
    }
}

/// Alias matching the TypeScript `createProvider` factory convention.
pub fn create_provider(key: &str, options: Options) -> Result<GoogleMaps, HttpError> {
    GoogleMaps::new(key, options)
}

pub struct GoogleMaps {
    client: ServiceClient,
    key: SecretValue,
    options: Options,
}

impl GoogleMaps {
    /// Return the Maps credential definitions matching `@molecule/api-geolocation-google`.
    pub fn secret_definitions() -> Vec<Definition> {
        let mut definition = Definition::required(
            API_KEY,
            "Google Maps API key — Enable the Geocoding API, Places API, and Time Zone API in Google Cloud Console and create an API key restricted to those three APIs.",
        );
        definition.help_url =
            Some("https://console.cloud.google.com/google/maps-apis/credentials".into());
        definition.example = Some("AIza...".into());
        vec![definition]
    }

    /// Register the Maps credential and setup information for value-free configuration reports.
    pub fn register_secrets(definitions: &Definitions) {
        for definition in Self::secret_definitions() {
            definitions.register(definition);
        }
    }

    pub fn new(key: &str, options: Options) -> Result<Self, HttpError> {
        let mut endpoint =
            Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if key.is_empty() || !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        endpoint.set_path("/");
        let client = ServiceClient::new(endpoint.as_str(), None, options.timeout)?;
        Ok(Self {
            client,
            key: SecretValue::new(key),
            options,
        })
    }

    pub fn from_config(settings: &dyn ConfigProvider) -> Result<Self, HttpError> {
        let key = settings
            .get(API_KEY)
            .filter(|value| !value.expose().is_empty())
            .ok_or(HttpError::InvalidConfiguration)?;
        let mut options = Options::default();
        if let Some(url) = settings
            .get(BASE_URL)
            .filter(|value| !value.expose().is_empty())
        {
            options.base_url = url.expose().to_owned();
        }
        Self::new(key.expose(), options)
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = environment(API_KEY).ok_or(HttpError::InvalidConfiguration)?;
        let mut options = Options::default();
        if let Some(url) = std::env::var(BASE_URL).ok().filter(|url| !url.is_empty()) {
            options.base_url = url;
        }
        Self::new(key.expose(), options)
    }

    async fn get<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, String)],
        language: Option<&str>,
    ) -> Result<Reply<T>, HttpError> {
        let mut params = vec![("key", self.key.expose())];
        if let Some(language) = language
            .or(self.options.language.as_deref())
            .filter(|value| !value.is_empty())
        {
            params.push(("language", language));
        }
        if let Some(region) = self
            .options
            .region
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            params.push(("region", region));
        }
        params.extend(
            query
                .iter()
                .filter(|(_, value)| !value.is_empty())
                .map(|(key, value)| (*key, value.as_str())),
        );
        let req = self.client.request(Method::GET, path)?.query(&params);
        // Google requires credentials in the query. The shared transport discards request URLs on failure.
        json(accepted(send(req).await?)?).await
    }

    async fn geocode_query(&self, query: &[(&str, String)]) -> Result<Vec<GeoResult>, HttpError> {
        let reply: Reply<Geocoded> = self
            .get(&["maps", "api", "geocode", "json"], query, None)
            .await?;
        reply.check(true)?;
        reply
            .value
            .results
            .into_iter()
            .map(TryInto::try_into)
            .collect()
    }
}

#[async_trait]
impl GeolocationProvider for GoogleMaps {
    fn capabilities(&self) -> molecule_api::geolocation::Capabilities {
        molecule_api::geolocation::Capabilities {
            autocomplete: true,
            timezone: true,
        }
    }

    async fn geocode(&self, address: &str) -> Result<Vec<GeoResult>, HttpError> {
        self.geocode_query(&[("address", address.to_owned())]).await
    }

    async fn reverse_geocode(&self, point: LatLng) -> Result<Vec<GeoResult>, HttpError> {
        self.geocode_query(&[("latlng", coordinates(point)?)]).await
    }

    async fn autocomplete(
        &self,
        query: &str,
        options: Option<&AutocompleteOptions>,
    ) -> Result<Vec<PlaceSuggestion>, HttpError> {
        let defaults = AutocompleteOptions::default();
        let options = options.unwrap_or(&defaults);
        let mut params = vec![("input", query.to_owned())];
        if let Some(location) = options.location {
            params.push(("location", coordinates(location)?));
        }
        if let Some(radius) = options.radius {
            params.push(("radius", radius.to_string()));
        }
        if let Some(countries) = options
            .countries
            .as_deref()
            .filter(|countries| !countries.is_empty())
        {
            params.push((
                "components",
                countries
                    .iter()
                    .map(|country| format!("country:{country}"))
                    .collect::<Vec<_>>()
                    .join("|"),
            ));
        }
        if let Some(session) = &options.session_token {
            params.push(("sessiontoken", session.clone()));
        }
        let language = options
            .language
            .as_deref()
            .filter(|value| !value.is_empty());
        let reply: Reply<Predictions> = self
            .get(
                &["maps", "api", "place", "autocomplete", "json"],
                &params,
                language,
            )
            .await?;
        reply.check(true)?;
        let limit = options
            .limit
            .filter(|value| *value > 0)
            .map_or(usize::MAX, |value| value as usize);
        Ok(reply
            .value
            .predictions
            .into_iter()
            .take(limit)
            .map(Into::into)
            .collect())
    }

    async fn timezone(&self, point: LatLng) -> Result<Timezone, HttpError> {
        let params = [
            ("location", coordinates(point)?),
            ("timestamp", Utc::now().timestamp().to_string()),
        ];
        let reply: Reply<TimezoneReply> = self
            .get(&["maps", "api", "timezone", "json"], &params, None)
            .await?;
        reply.check(false)?;
        reply.value.try_into()
    }
}

fn coordinates(point: LatLng) -> Result<String, HttpError> {
    if !point.is_valid() {
        return Err(HttpError::InvalidRequest);
    }
    Ok(format!("{},{}", point.lat, point.lng))
}
