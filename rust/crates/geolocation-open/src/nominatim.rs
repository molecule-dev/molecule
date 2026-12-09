use std::time::Duration;

use async_trait::async_trait;
use http::HeaderValue;
use molecule_api::{
    geolocation::{
        AddressComponents, AutocompleteOptions, Bounds, GeoResult, GeolocationProvider, LatLng,
        PlaceSuggestion,
    },
    http::HttpError,
};
use molecule_api_http::ServiceClient;
use serde::Deserialize;
use serde_json::Value;
use tokio::{
    sync::Mutex,
    time::{Instant, sleep_until},
};
use url::Url;

use crate::{client, coordinate, number, query, secondary};

const PUBLIC_ENDPOINT: &str = "https://nominatim.openstreetmap.org";

pub struct NominatimOptions {
    pub base_url: String,
    pub user_agent: String,
    pub email: Option<String>,
    pub language: Option<String>,
    pub country_codes: Vec<String>,
    pub limit: u32,
    pub timeout: Duration,
}

impl Default for NominatimOptions {
    fn default() -> Self {
        Self {
            base_url: PUBLIC_ENDPOINT.to_owned(),
            user_agent: "molecule.dev/geolocation".to_owned(),
            email: None,
            language: None,
            country_codes: Vec::new(),
            limit: 10,
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct Nominatim {
    endpoint: ServiceClient,
    config: NominatimOptions,
    public: bool,
    next_request: Mutex<Instant>,
}

impl Nominatim {
    pub fn new(config: NominatimOptions) -> Result<Self, HttpError> {
        let url = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if config.user_agent.trim().is_empty() || HeaderValue::from_str(&config.user_agent).is_err()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let public = url.host_str() == Some("nominatim.openstreetmap.org");
        Ok(Self {
            endpoint: client(&url, config.timeout)?,
            config,
            public,
            next_request: Mutex::new(Instant::now()),
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let mut config = NominatimOptions::default();
        if let Ok(endpoint) = std::env::var("NOMINATIM_BASE_URL") {
            config.base_url = endpoint;
        }
        if let Ok(user_agent) = std::env::var("NOMINATIM_USER_AGENT") {
            config.user_agent = user_agent;
        }
        config.email = std::env::var("NOMINATIM_EMAIL").ok();
        Self::new(config)
    }

    fn common(&self, language: Option<&str>) -> Vec<(&'static str, String)> {
        let mut query = vec![
            ("format", "jsonv2".to_owned()),
            ("addressdetails", "1".to_owned()),
        ];
        if let Some(language) = language
            .filter(|value| !value.is_empty())
            .or(self.config.language.as_deref())
            .filter(|value| !value.is_empty())
        {
            query.push(("accept-language", language.to_owned()));
        }
        if let Some(email) = self
            .config
            .email
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            query.push(("email", email.to_owned()));
        }
        query
    }

    async fn send<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        spec: &[(&str, String)],
    ) -> Result<T, HttpError> {
        if self.public {
            let mut next = self.next_request.lock().await;
            sleep_until(*next).await;
            *next = Instant::now() + Duration::from_secs(1);
        }
        query(&self.endpoint, path, spec, &self.config.user_agent).await
    }
}

#[async_trait]
impl GeolocationProvider for Nominatim {
    fn capabilities(&self) -> molecule_api::geolocation::Capabilities {
        molecule_api::geolocation::Capabilities {
            autocomplete: !self.public,
            timezone: false,
        }
    }

    async fn geocode(&self, address: &str) -> Result<Vec<GeoResult>, HttpError> {
        if address.trim().is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let mut spec = self.common(None);
        spec.extend([
            ("q", address.to_owned()),
            ("limit", self.config.limit.clamp(1, 50).to_string()),
        ]);
        countries(&mut spec, &self.config.country_codes);
        let rows: Vec<Place> = self.send("search", &spec).await?;
        Ok(rows.into_iter().filter_map(Place::normalized).collect())
    }

    async fn reverse_geocode(&self, point: LatLng) -> Result<Vec<GeoResult>, HttpError> {
        if !point.is_valid() {
            return Err(HttpError::InvalidRequest);
        }
        let mut spec = self.common(None);
        spec.extend([
            ("lat", point.lat.to_string()),
            ("lon", point.lng.to_string()),
        ]);
        let wire: Reverse = self.send("reverse", &spec).await?;
        Ok(match wire {
            Reverse::Place(place) => (*place).normalized().into_iter().collect(),
            Reverse::Missing { error: _error } => Vec::new(),
        })
    }

    async fn autocomplete(
        &self,
        search: &str,
        options: Option<&AutocompleteOptions>,
    ) -> Result<Vec<PlaceSuggestion>, HttpError> {
        // The public OSM endpoint does not provide an autocomplete service.
        if self.public {
            return Err(HttpError::Unavailable);
        }
        if search.trim().is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let default = AutocompleteOptions::default();
        let options = options.unwrap_or(&default);
        let mut spec = self.common(options.language.as_deref());
        let limit = options
            .limit
            .unwrap_or(self.config.limit.min(10))
            .clamp(1, 50);
        spec.extend([("q", search.to_owned()), ("limit", limit.to_string())]);
        countries(
            &mut spec,
            options
                .countries
                .as_deref()
                .filter(|countries| !countries.is_empty())
                .unwrap_or(&self.config.country_codes),
        );
        if let Some(point) = options.location {
            if !point.is_valid() {
                return Err(HttpError::InvalidRequest);
            }
            let radius = f64::from(options.radius.unwrap_or(50_000));
            let lat_delta = radius / 111_320.0;
            let lng_delta = radius / (111_320.0 * point.lat.to_radians().cos()).max(1.0);
            let west = (point.lng - lng_delta).max(-180.0);
            let east = (point.lng + lng_delta).min(180.0);
            let south = (point.lat - lat_delta).max(-90.0);
            let north = (point.lat + lat_delta).min(90.0);
            spec.extend([
                ("viewbox", format!("{west},{south},{east},{north}")),
                ("bounded", "0".to_owned()),
            ]);
        }
        let rows: Vec<Place> = self.send("search", &spec).await?;
        Ok(rows
            .into_iter()
            .filter_map(|row| {
                let label = row.name.clone();
                let normalized = row.normalized()?;
                let main_text = label
                    .or_else(|| normalized.components.street.clone())
                    .unwrap_or_else(|| {
                        normalized
                            .formatted_address
                            .split(',')
                            .next()
                            .unwrap_or_default()
                            .to_owned()
                    });
                Some(PlaceSuggestion {
                    place_id: normalized.place_id?,
                    main_text,
                    secondary_text: secondary(&normalized.components),
                    description: normalized.formatted_address,
                    location: Some(normalized.location),
                })
            })
            .collect())
    }
}

fn countries(spec: &mut Vec<(&'static str, String)>, countries: &[String]) {
    if !countries.is_empty() {
        spec.push(("countrycodes", countries.join(",").to_lowercase()));
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Reverse {
    Missing { error: Value },
    Place(Box<Place>),
}

#[derive(Deserialize)]
struct Place {
    place_id: u64,
    lat: Value,
    lon: Value,
    display_name: String,
    address: Option<Address>,
    boundingbox: Option<[Value; 4]>,
    name: Option<String>,
}

impl Place {
    fn normalized(self) -> Option<GeoResult> {
        let location = coordinate(number(&self.lat)?, number(&self.lon)?)?;
        let bounds = self.boundingbox.and_then(|[south, north, west, east]| {
            Some(Bounds {
                northeast: coordinate(number(&north)?, number(&east)?)?,
                southwest: coordinate(number(&south)?, number(&west)?)?,
            })
        });
        Some(GeoResult {
            location,
            formatted_address: self.display_name,
            components: self
                .address
                .map_or_else(AddressComponents::default, Address::normalized),
            place_id: Some(self.place_id.to_string()),
            bounds,
        })
    }
}

#[derive(Deserialize)]
struct Address {
    house_number: Option<String>,
    road: Option<String>,
    suburb: Option<String>,
    neighbourhood: Option<String>,
    city: Option<String>,
    town: Option<String>,
    village: Option<String>,
    municipality: Option<String>,
    county: Option<String>,
    state: Option<String>,
    #[serde(rename = "ISO3166-2-lvl4")]
    state_id: Option<String>,
    country: Option<String>,
    country_code: Option<String>,
    postcode: Option<String>,
}

impl Address {
    fn normalized(self) -> AddressComponents {
        AddressComponents {
            street_number: self.house_number,
            street: self.road,
            city: self
                .city
                .or(self.town)
                .or(self.village)
                .or(self.municipality),
            state: self.state,
            state_code: self
                .state_id
                .as_deref()
                .and_then(|code| code.split('-').nth(1))
                .map(str::to_owned),
            country: self.country,
            country_code: self.country_code.as_deref().map(str::to_uppercase),
            postal_code: self.postcode,
            county: self.county,
            neighborhood: self.neighbourhood.or(self.suburb),
        }
    }
}
