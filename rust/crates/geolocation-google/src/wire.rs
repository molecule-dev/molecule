//! Provider-specific wire responses and their normalized representations.

use molecule_api::geolocation::{
    AddressComponents, Bounds, GeoResult, LatLng, PlaceSuggestion, Timezone,
};
use molecule_api::http::HttpError;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Reply<T> {
    status: String,
    #[serde(flatten)]
    pub value: T,
}

impl<T> Reply<T> {
    pub fn check(&self, empty_allowed: bool) -> Result<(), HttpError> {
        match self.status.as_str() {
            "OK" => Ok(()),
            "ZERO_RESULTS" if empty_allowed => Ok(()),
            "ZERO_RESULTS" | "NOT_FOUND" => Err(HttpError::Rejected(404)),
            "INVALID_REQUEST" => Err(HttpError::Rejected(400)),
            "REQUEST_DENIED" => Err(HttpError::Rejected(403)),
            "OVER_QUERY_LIMIT" | "OVER_DAILY_LIMIT" => Err(HttpError::Rejected(429)),
            "UNKNOWN_ERROR" => Err(HttpError::Unavailable),
            _ => Err(HttpError::InvalidResponse),
        }
    }
}

#[derive(Deserialize)]
pub struct Geocoded {
    #[serde(default)]
    pub results: Vec<Geo>,
}

#[derive(Deserialize)]
pub struct Geo {
    #[serde(default)]
    address_components: Vec<Component>,
    formatted_address: String,
    geometry: Geometry,
    place_id: Option<String>,
}

#[derive(Deserialize)]
struct Geometry {
    location: LatLng,
    bounds: Option<Bounds>,
    viewport: Option<Bounds>,
}

#[derive(Deserialize)]
struct Component {
    long_name: String,
    short_name: String,
    types: Vec<String>,
}

impl TryFrom<Geo> for GeoResult {
    type Error = HttpError;

    fn try_from(geo: Geo) -> Result<Self, Self::Error> {
        if !geo.geometry.location.is_valid() {
            return Err(HttpError::InvalidResponse);
        }
        let component = |kind: &str| {
            geo.address_components
                .iter()
                .find(|item| item.types.iter().any(|label| label == kind))
        };
        let name = |kind: &str| component(kind).map(|item| item.long_name.clone());
        let short = |kind: &str| component(kind).map(|item| item.short_name.clone());
        Ok(Self {
            location: geo.geometry.location,
            formatted_address: geo.formatted_address,
            place_id: geo.place_id,
            bounds: geo.geometry.bounds.or(geo.geometry.viewport),
            components: AddressComponents {
                street_number: name("street_number"),
                street: name("route"),
                city: name("locality").or_else(|| name("sublocality_level_1")),
                state: name("administrative_area_level_1"),
                state_code: short("administrative_area_level_1"),
                country: name("country"),
                country_code: short("country"),
                postal_code: name("postal_code"),
                county: name("administrative_area_level_2"),
                neighborhood: name("neighborhood"),
            },
        })
    }
}

#[derive(Deserialize)]
pub struct Predictions {
    #[serde(default)]
    pub predictions: Vec<Prediction>,
}

#[derive(Deserialize)]
pub struct Prediction {
    place_id: String,
    structured_formatting: Formatting,
    description: String,
}

#[derive(Deserialize)]
struct Formatting {
    main_text: String,
    #[serde(default)]
    secondary_text: String,
}

impl From<Prediction> for PlaceSuggestion {
    fn from(item: Prediction) -> Self {
        Self {
            place_id: item.place_id,
            main_text: item.structured_formatting.main_text,
            secondary_text: item.structured_formatting.secondary_text,
            description: item.description,
            location: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimezoneReply {
    time_zone_id: Option<String>,
    time_zone_name: Option<String>,
    raw_offset: Option<i32>,
    dst_offset: Option<i32>,
}

impl TryFrom<TimezoneReply> for Timezone {
    type Error = HttpError;

    fn try_from(item: TimezoneReply) -> Result<Self, Self::Error> {
        Ok(Self {
            time_zone_id: item.time_zone_id.ok_or(HttpError::InvalidResponse)?,
            time_zone_name: item.time_zone_name.ok_or(HttpError::InvalidResponse)?,
            raw_offset: item.raw_offset.ok_or(HttpError::InvalidResponse)?,
            dst_offset: item.dst_offset.ok_or(HttpError::InvalidResponse)?,
        })
    }
}
