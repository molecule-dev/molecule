use std::time::Duration;

use async_trait::async_trait;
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
use url::Url;

use crate::{client, coordinate, number, query, secondary};

pub struct PhotonOptions {
    pub base_url: String,
    pub language: Option<String>,
    pub country_codes: Vec<String>,
    pub limit: u32,
    pub timeout: Duration,
}

impl Default for PhotonOptions {
    fn default() -> Self {
        Self {
            base_url: "https://photon.komoot.io".to_owned(),
            language: None,
            country_codes: Vec::new(),
            limit: 10,
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct Photon {
    endpoint: ServiceClient,
    config: PhotonOptions,
}

impl Photon {
    pub fn new(config: PhotonOptions) -> Result<Self, HttpError> {
        let endpoint = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        Ok(Self {
            endpoint: client(&endpoint, config.timeout)?,
            config,
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let mut config = PhotonOptions::default();
        if let Ok(url) = std::env::var("PHOTON_BASE_URL") {
            config.base_url = url;
        }
        config.language = std::env::var("PHOTON_LANG").ok();
        Self::new(config)
    }

    fn common(&self, language: Option<&str>) -> Vec<(&'static str, String)> {
        language
            .filter(|value| !value.is_empty())
            .or(self.config.language.as_deref())
            .filter(|value| !value.is_empty())
            .map(|value| vec![("lang", value.to_owned())])
            .unwrap_or_default()
    }

    async fn search(
        &self,
        path: &str,
        spec: &[(&str, String)],
        countries: &[String],
    ) -> Result<Vec<GeoResult>, HttpError> {
        let result: Collection =
            query(&self.endpoint, path, spec, "molecule.dev/geolocation").await?;
        Ok(result
            .features
            .unwrap_or_default()
            .into_iter()
            .filter_map(Feature::normalized)
            .filter(|result| {
                countries.is_empty()
                    || result
                        .components
                        .country_code
                        .as_deref()
                        .is_some_and(|code| {
                            countries
                                .iter()
                                .any(|allowed| code.eq_ignore_ascii_case(allowed))
                        })
            })
            .collect())
    }
}

#[async_trait]
impl GeolocationProvider for Photon {
    fn capabilities(&self) -> molecule_api::geolocation::Capabilities {
        molecule_api::geolocation::Capabilities {
            autocomplete: true,
            timezone: false,
        }
    }

    async fn geocode(&self, address: &str) -> Result<Vec<GeoResult>, HttpError> {
        if address.trim().is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let mut params = self.common(None);
        params.extend([
            ("q", address.to_owned()),
            ("limit", self.config.limit.clamp(1, 50).to_string()),
        ]);
        self.search("api", &params, &self.config.country_codes)
            .await
    }

    async fn reverse_geocode(&self, point: LatLng) -> Result<Vec<GeoResult>, HttpError> {
        if !point.is_valid() {
            return Err(HttpError::InvalidRequest);
        }
        let mut params = self.common(None);
        params.extend([
            ("lat", point.lat.to_string()),
            ("lon", point.lng.to_string()),
            ("limit", "1".to_owned()),
        ]);
        self.search("reverse", &params, &[]).await
    }

    async fn autocomplete(
        &self,
        search: &str,
        options: Option<&AutocompleteOptions>,
    ) -> Result<Vec<PlaceSuggestion>, HttpError> {
        if search.trim().is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let lang = options.and_then(|value| value.language.as_deref());
        let mut params = self.common(lang);
        let limit = options
            .and_then(|options| options.limit)
            .unwrap_or(self.config.limit)
            .clamp(1, 50);
        params.extend([("q", search.to_owned()), ("limit", limit.to_string())]);
        if let Some(point) = options.and_then(|options| options.location) {
            if !point.is_valid() {
                return Err(HttpError::InvalidRequest);
            }
            params.extend([
                ("lat", point.lat.to_string()),
                ("lon", point.lng.to_string()),
            ]);
            if let Some(radius) = options
                .and_then(|options| options.radius)
                .filter(|radius| *radius > 0)
            {
                let zoom = (40_075_016.0 / f64::from(radius))
                    .log2()
                    .round()
                    .clamp(1.0, 16.0);
                params.push(("zoom", zoom.to_string()));
            }
        }
        let countries = options
            .and_then(|options| options.countries.as_deref())
            .unwrap_or(&self.config.country_codes);
        Ok(self
            .search("api", &params, countries)
            .await?
            .into_iter()
            .map(|result| {
                let main_text = result.components.street.clone().unwrap_or_else(|| {
                    result
                        .formatted_address
                        .split(',')
                        .next()
                        .unwrap_or_default()
                        .to_owned()
                });
                let point = result.location;
                PlaceSuggestion {
                    place_id: result
                        .place_id
                        .unwrap_or_else(|| format!("photon:{},{}", point.lat, point.lng)),
                    main_text,
                    secondary_text: secondary(&result.components),
                    description: result.formatted_address,
                    location: Some(point),
                }
            })
            .collect())
    }
}

#[derive(Deserialize)]
struct Collection {
    features: Option<Vec<Feature>>,
}

#[derive(Deserialize)]
struct Feature {
    geometry: Option<Geometry>,
    properties: Option<Value>,
}

#[derive(Deserialize)]
struct Geometry {
    coordinates: Option<Vec<Value>>,
}

impl Feature {
    fn normalized(self) -> Option<GeoResult> {
        let coordinates = self.geometry?.coordinates?;
        let location = coordinate(number(coordinates.get(1)?)?, number(coordinates.first()?)?)?;
        let properties = self.properties.unwrap_or(Value::Null);
        let text = |key| text_property(&properties[key]);
        let components = AddressComponents {
            street_number: text("housenumber").map(str::to_owned),
            street: text("street").map(str::to_owned),
            city: text("city").map(str::to_owned),
            state: text("state").map(str::to_owned),
            country: text("country").map(str::to_owned),
            country_code: text("countrycode").map(str::to_uppercase),
            postal_code: text("postcode").map(str::to_owned),
            county: text("county").map(str::to_owned),
            neighborhood: text("district").map(str::to_owned),
            ..AddressComponents::default()
        };
        let street = [text("housenumber"), text("street")]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" ");
        let formatted_address = [
            text("name").filter(|name| *name != street),
            (!street.is_empty()).then_some(street.as_str()),
            text("city"),
            text("state"),
            text("country"),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(", ");
        let place_id = text("osm_type")
            .zip(number(&properties["osm_id"]))
            .map(|(kind, id)| format!("photon:{}{id}", kind.to_lowercase()));
        let bounds = properties["extent"].as_array().and_then(|extent| {
            let [west, north, east, south] = extent.as_slice() else {
                return None;
            };
            Some(Bounds {
                northeast: coordinate(number(north)?, number(east)?)?,
                southwest: coordinate(number(south)?, number(west)?)?,
            })
        });
        Some(GeoResult {
            location,
            formatted_address,
            components,
            place_id,
            bounds,
        })
    }
}

fn text_property(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty()).or_else(|| {
        value
            .as_array()?
            .iter()
            .filter_map(Value::as_str)
            .find(|value| !value.is_empty())
    })
}
