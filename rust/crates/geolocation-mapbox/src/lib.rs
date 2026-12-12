//! Mapbox Geocoding v6 and Search Box suggestions.

use std::time::Duration;

use async_trait::async_trait;
use http::Method;
use molecule_api::geolocation::{
    AddressComponents, AutocompleteOptions, Bounds, GeoResult, GeolocationProvider, LatLng,
    PlaceSuggestion,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue, environment};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde_json::Value;
use url::Url;

const ACCESS_TOKEN: &str = "MAPBOX_ACCESS_TOKEN";

pub struct Options {
    pub base_url: String,
    pub language: Option<String>,
    pub country: Option<String>,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            base_url: "https://api.mapbox.com".to_owned(),
            language: None,
            country: None,
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct Mapbox {
    client: ServiceClient,
    token: SecretValue,
    options: Options,
}

impl Mapbox {
    /// Publish the credential name and setup metadata for configuration reporting.
    pub fn register_secrets(definitions: &Definitions) {
        let mut token = Definition::required(
            ACCESS_TOKEN,
            "Mapbox access token — Copy the default public token (or create a scoped one) from your Mapbox account.",
        );
        token.help_url = Some("https://account.mapbox.com/access-tokens/".into());
        token.example = Some("pk.ey...".into());
        definitions.register(token);
    }

    pub fn new(token: &str, options: Options) -> Result<Self, HttpError> {
        let endpoint =
            Url::parse(&options.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if token.is_empty() || !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(endpoint.as_str(), None, options.timeout)?;
        Ok(Self {
            client,
            token: SecretValue::new(token),
            options,
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let token = environment(ACCESS_TOKEN).ok_or(HttpError::InvalidConfiguration)?;
        let mut options = Options::default();
        if let Ok(url) = std::env::var("MAPBOX_BASE_URL") {
            options.base_url = url;
        }
        Self::new(token.expose(), options)
    }

    async fn query(&self, path: &[&str], query: &[(&str, String)]) -> Result<Value, HttpError> {
        // Mapbox requires this credential as a query parameter. No URL is returned or logged.
        let request = self
            .client
            .request(Method::GET, path)?
            .query(&[("access_token", self.token.expose())])
            .query(query);
        json(accepted(send(request).await?)?).await
    }
}

#[async_trait]
impl GeolocationProvider for Mapbox {
    fn capabilities(&self) -> molecule_api::geolocation::Capabilities {
        molecule_api::geolocation::Capabilities {
            autocomplete: true,
            timezone: false,
        }
    }

    async fn geocode(&self, address: &str) -> Result<Vec<GeoResult>, HttpError> {
        let mut query = vec![("q", address.to_owned())];
        if let Some(language) = self
            .options
            .language
            .as_ref()
            .filter(|value| !value.is_empty())
        {
            query.push(("language", language.clone()));
        }
        if let Some(country) = self
            .options
            .country
            .as_ref()
            .filter(|value| !value.is_empty())
        {
            query.push(("country", country.clone()));
        }
        let data = self
            .query(&["search", "geocode", "v6", "forward"], &query)
            .await?;
        features(&data)
    }

    async fn reverse_geocode(&self, point: LatLng) -> Result<Vec<GeoResult>, HttpError> {
        if !point.is_valid() {
            return Err(HttpError::InvalidRequest);
        }
        let mut query = vec![
            ("longitude", point.lng.to_string()),
            ("latitude", point.lat.to_string()),
        ];
        if let Some(language) = self
            .options
            .language
            .as_ref()
            .filter(|value| !value.is_empty())
        {
            query.push(("language", language.clone()));
        }
        let data = self
            .query(&["search", "geocode", "v6", "reverse"], &query)
            .await?;
        features(&data)
    }

    async fn autocomplete(
        &self,
        query: &str,
        options: Option<&AutocompleteOptions>,
    ) -> Result<Vec<PlaceSuggestion>, HttpError> {
        let defaults = AutocompleteOptions::default();
        let options = options.unwrap_or(&defaults);
        let mut params = vec![("q", query.to_owned())];
        if let Some(language) = options
            .language
            .as_ref()
            .or(self.options.language.as_ref())
            .filter(|value| !value.is_empty())
        {
            params.push(("language", language.clone()));
        }
        if let Some(countries) = options
            .countries
            .as_deref()
            .filter(|countries| !countries.is_empty())
        {
            params.push(("country", countries.join(",")));
        } else if let Some(country) = self
            .options
            .country
            .as_ref()
            .filter(|value| !value.is_empty())
        {
            params.push(("country", country.clone()));
        }
        if let Some(location) = options.location {
            if !location.is_valid() {
                return Err(HttpError::InvalidRequest);
            }
            params.push(("proximity", format!("{},{}", location.lng, location.lat)));
        }
        if let Some(limit) = options.limit {
            params.push(("limit", limit.min(10).to_string()));
        }
        if let Some(token) = options
            .session_token
            .as_ref()
            .filter(|value| !value.is_empty())
        {
            params.push(("session_token", token.clone()));
        }
        let data = self
            .query(&["search", "searchbox", "v1", "suggest"], &params)
            .await?;
        data["suggestions"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|value| {
                let main = required(value, "name")?;
                let formatted = value["place_formatted"].as_str();
                let full = value["full_address"].as_str();
                Ok(PlaceSuggestion {
                    place_id: required(value, "mapbox_id")?.to_owned(),
                    main_text: main.to_owned(),
                    secondary_text: formatted.or(full).unwrap_or_default().to_owned(),
                    description: full.or(formatted).unwrap_or(main).to_owned(),
                    location: None,
                })
            })
            .collect()
    }
}

fn features(data: &Value) -> Result<Vec<GeoResult>, HttpError> {
    data["features"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|feature| {
            let geometry = &feature["geometry"]["coordinates"];
            let properties = &feature["properties"];
            let context = &properties["context"];
            let address = &context["address"];
            let formatted_address = properties["full_address"]
                .as_str()
                .or_else(|| properties["place_formatted"].as_str())
                .or_else(|| properties["name"].as_str())
                .ok_or(HttpError::InvalidResponse)?
                .to_owned();
            let bounds = feature
                .get("bbox")
                .filter(|value| !value.is_null())
                .map(|bbox| -> Result<_, HttpError> {
                    Ok(Bounds {
                        northeast: point(&bbox[3], &bbox[2])?,
                        southwest: point(&bbox[1], &bbox[0])?,
                    })
                })
                .transpose()?;
            Ok(GeoResult {
                location: point(&geometry[1], &geometry[0])?,
                formatted_address,
                bounds,
                place_id: text(properties, "mapbox_id"),
                components: AddressComponents {
                    street_number: text(address, "address_number")
                        .or_else(|| text(address, "street_number")),
                    street: text(&context["street"], "name").or_else(|| text(address, "name")),
                    city: text(&context["place"], "name"),
                    state: text(&context["region"], "name"),
                    state_code: text(&context["region"], "region_code"),
                    country: text(&context["country"], "name"),
                    country_code: context["country"]["country_code"]
                        .as_str()
                        .map(str::to_uppercase),
                    postal_code: text(&context["postcode"], "name"),
                    county: text(&context["district"], "name"),
                    neighborhood: text(&context["neighborhood"], "name"),
                },
            })
        })
        .collect()
}

fn point(lat: &Value, lng: &Value) -> Result<LatLng, HttpError> {
    let location = LatLng {
        lat: lat.as_f64().ok_or(HttpError::InvalidResponse)?,
        lng: lng.as_f64().ok_or(HttpError::InvalidResponse)?,
    };
    if location.is_valid() {
        Ok(location)
    } else {
        Err(HttpError::InvalidResponse)
    }
}

fn text(data: &Value, key: &str) -> Option<String> {
    data[key].as_str().map(str::to_owned)
}

fn required<'a>(data: &'a Value, key: &str) -> Result<&'a str, HttpError> {
    data[key].as_str().ok_or(HttpError::InvalidResponse)
}
