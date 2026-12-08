//! Search and price hotel inventory over a swappable provider.

use async_trait::async_trait;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::{
    bond::Category,
    travel::{GeoLocation, MoneyAmount, TravelError},
};

pub const HOTELS: Category<dyn HotelsProvider> = Category::new("hotels");

/// Hotel operations through one application's hotel provider.
pub type HotelsClient<'a> = crate::travel::HotelProviderClient<'a>;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotelSearch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub city_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<GeoLocation>,
    pub check_in_date: NaiveDate,
    pub check_out_date: NaiveDate,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adults: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rooms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ratings: Option<Vec<u8>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotelOffers {
    pub check_in_date: NaiveDate,
    pub check_out_date: NaiveDate,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adults: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotelAddress {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub country_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub city_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub postal_code: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotelSearchResult {
    pub hotel_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub city_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latitude: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub longitude: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<HotelAddress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distance: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_price: Option<MoneyAmount>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotelOffer {
    pub offer_id: String,
    pub hotel_id: String,
    pub check_in_date: NaiveDate,
    pub check_out_date: NaiveDate,
    pub price: MoneyAmount,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adults: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refundable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_code: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Guest {
    pub first_name: String,
    pub last_name: String,
    pub email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phone: Option<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotelBooking {
    pub booking_id: String,
    pub hotel_id: String,
    pub offer_id: String,
    pub price: MoneyAmount,
    pub check_in_date: NaiveDate,
    pub check_out_date: NaiveDate,
    pub guest: Guest,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmation_number: Option<String>,
}

#[async_trait]
pub trait HotelsProvider: Send + Sync {
    async fn search_hotels(
        &self,
        criteria: &HotelSearch,
    ) -> Result<Vec<HotelSearchResult>, TravelError>;
    async fn get_hotel_offers(
        &self,
        hotel_id: &str,
        criteria: &HotelOffers,
    ) -> Result<Vec<HotelOffer>, TravelError>;
    async fn book_hotel(&self, offer_id: &str, guest: &Guest) -> Result<HotelBooking, TravelError>;
}
