//! Composable travel planning across flights, hotels, cars and activities.

mod clients;

pub(crate) use clients::{FlightProviderClient, HotelProviderClient};
pub use clients::{TravelClient, TravelClientError};

use std::fmt;

use async_trait::async_trait;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::{bond::Category, flights::SegmentEndpoint, http::HttpError};

pub const TRAVEL: Category<dyn TravelProvider> = Category::new("travel");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TravelError {
    MissingCredentials,
    InvalidCriteria,
    TokenMintFailed(Option<u16>),
    UnknownOffer,
    RateLimited { retry_after_seconds: Option<u64> },
    BookingNotSupported,
    Upstream(HttpError),
}

impl TravelError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::MissingCredentials => "MISSING_CREDENTIALS",
            Self::InvalidCriteria | Self::Upstream(_) => "UPSTREAM_ERROR",
            Self::TokenMintFailed(_) => "TOKEN_MINT_FAILED",
            Self::UnknownOffer => "UNKNOWN_OFFER",
            Self::RateLimited { .. } => "RATE_LIMITED",
            Self::BookingNotSupported => "BOOKING_NOT_SUPPORTED",
        }
    }
}

impl fmt::Display for TravelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingCredentials => f.write_str("travel provider credentials are missing"),
            Self::InvalidCriteria => f.write_str("invalid travel search criteria"),
            Self::TokenMintFailed(status) => match status {
                Some(status) => write!(f, "travel provider authentication failed ({status})"),
                None => f.write_str("travel provider authentication failed"),
            },
            Self::UnknownOffer => f.write_str("travel offer is no longer available"),
            Self::RateLimited { .. } => f.write_str("travel provider rate limit exceeded"),
            Self::BookingNotSupported => {
                f.write_str("travel provider does not support direct booking")
            }
            Self::Upstream(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for TravelError {}

impl From<HttpError> for TravelError {
    fn from(error: HttpError) -> Self {
        Self::Upstream(error)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct GeoLocation {
    pub lat: f64,
    pub lon: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub radius: Option<f64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TravelerCounts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adults: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub infants: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MoneyAmount {
    pub total: f64,
    pub currency: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightSegment {
    pub departure: SegmentEndpoint,
    pub arrival: SegmentEndpoint,
    pub carrier: String,
    pub flight_number: String,
    pub duration: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FlightOffer {
    pub id: String,
    pub price: MoneyAmount,
    pub segments: Vec<FlightSegment>,
    pub duration: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotelOffer {
    pub id: String,
    pub hotel_id: String,
    pub name: String,
    pub price: MoneyAmount,
    pub check_in_date: NaiveDate,
    pub check_out_date: NaiveDate,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refundable: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarOffer {
    pub id: String,
    pub vendor: String,
    pub vehicle_description: String,
    pub price: MoneyAmount,
    pub pickup_location: String,
    pub pickup_at: String,
    pub return_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unlimited_mileage: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityOffer {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub price: MoneyAmount,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<GeoLocation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub picture_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub booking_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minimum_duration: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchTrip {
    pub origin: String,
    pub destination: String,
    pub departure_date: NaiveDate,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub return_date: Option<NaiveDate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub travelers: Option<TravelerCounts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_flights: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_hotels: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_cars: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_activities: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_results_per_category: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TripSearchResult {
    pub flights: Vec<FlightOffer>,
    pub hotels: Vec<HotelOffer>,
    pub cars: Vec<CarOffer>,
    pub activities: Vec<ActivityOffer>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Destination {
    Code(String),
    Coordinates(GeoLocation),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DateRange {
    pub start: NaiveDate,
    pub end: NaiveDate,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchActivities {
    pub destination: Destination,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dates: Option<DateRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_results: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchCars {
    pub pickup_location: String,
    pub pickup_date: String,
    pub return_date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dropoff_location: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_results: Option<u32>,
}

#[async_trait]
pub trait TravelProvider: Send + Sync {
    async fn search_trip(&self, options: &SearchTrip) -> Result<TripSearchResult, TravelError>;
    async fn search_activities(
        &self,
        options: &SearchActivities,
    ) -> Result<Vec<ActivityOffer>, TravelError>;
    async fn search_cars(&self, options: &SearchCars) -> Result<Vec<CarOffer>, TravelError>;
}
