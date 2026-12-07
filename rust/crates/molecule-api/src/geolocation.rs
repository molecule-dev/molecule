//! Provider-neutral coordinates, address search, distance, and timezone types.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::http::HttpError;

pub const GEOLOCATION: Category<dyn GeolocationProvider> = Category::new("geolocation");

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
    pub location: Option<LatLng>,
    pub radius: Option<u32>,
    pub countries: Vec<String>,
    pub limit: Option<u32>,
    pub language: Option<String>,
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
