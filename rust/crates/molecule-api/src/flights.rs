//! Flight offer search and repricing over a swappable provider.

use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};

use crate::{bond::Category, timestamp::serialize_iso_millis, travel::TravelError};

pub const FLIGHTS: Category<dyn FlightsProvider> = Category::new("flights");

/// Flight operations through one application's flight provider.
pub type FlightsClient<'a> = crate::travel::FlightProviderClient<'a>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CabinClass {
    Economy,
    PremiumEconomy,
    Business,
    First,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TravelerType {
    Adult,
    Child,
    HeldInfant,
    SeatedInfant,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SegmentEndpoint {
    pub airport: String,
    pub at: String,
    pub terminal: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub departure: SegmentEndpoint,
    pub arrival: SegmentEndpoint,
    pub carrier: String,
    pub flight_number: String,
    pub aircraft: Option<String>,
    pub duration: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FlightOffer {
    pub id: String,
    pub price: f64,
    pub currency: String,
    pub segments: Vec<Segment>,
    pub duration: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TravelerPricing {
    pub traveler_id: String,
    pub traveler_type: TravelerType,
    pub price: f64,
    pub cabin: Option<CabinClass>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightOfferDetail {
    #[serde(flatten)]
    pub offer: FlightOffer,
    pub traveler_pricings: Option<Vec<TravelerPricing>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingResult {
    pub offer_id: String,
    pub price: f64,
    pub currency: String,
    pub traveler_pricings: Option<Vec<TravelerPricing>>,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub priced_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFlights {
    pub origin: String,
    pub destination: String,
    pub departure_date: NaiveDate,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub return_date: Option<NaiveDate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adults: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub infants: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cabin: Option<CabinClass>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_results: Option<u32>,
}

#[async_trait]
pub trait FlightsProvider: Send + Sync {
    async fn search_flights(
        &self,
        options: &SearchFlights,
    ) -> Result<Vec<FlightOffer>, TravelError>;
    async fn get_offer(&self, offer_id: &str) -> Result<FlightOfferDetail, TravelError>;
    async fn price_offer(&self, offer_id: &str) -> Result<PricingResult, TravelError>;
}
