//! Carrier-independent quotes, shipping labels and tracking.

use std::{error::Error, fmt};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::{
    bond::Category,
    http::HttpError,
    timestamp::{serialize_iso_millis, serialize_optional_iso_millis},
};

pub const SHIPPING: Category<dyn ShippingProvider> = Category::new("shipping");

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingAddress {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub company: Option<String>,
    pub street1: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub street2: Option<String>,
    pub city: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    pub postal_code: String,
    pub country: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DistanceUnit {
    #[default]
    In,
    Cm,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MassUnit {
    #[default]
    Lb,
    Oz,
    Kg,
    G,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Parcel {
    pub length: f64,
    pub width: f64,
    pub height: f64,
    pub weight: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distance_unit: Option<DistanceUnit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mass_unit: Option<MassUnit>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct MonetaryAmount {
    pub amount: String,
    pub currency: String,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryEstimate {
    #[serde(
        default,
        serialize_with = "serialize_optional_iso_millis",
        skip_serializing_if = "Option::is_none"
    )]
    pub earliest: Option<DateTime<Utc>>,
    #[serde(
        default,
        serialize_with = "serialize_optional_iso_millis",
        skip_serializing_if = "Option::is_none"
    )]
    pub latest: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub business_days: Option<i32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shipment {
    pub from: ShippingAddress,
    pub to: ShippingAddress,
    pub parcels: Vec<Parcel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub declared_value: Option<MonetaryAmount>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingRate {
    pub carrier: String,
    pub service: String,
    pub amount: MonetaryAmount,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_estimate: Option<DeliveryEstimate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentQuote {
    pub shipment_id: String,
    pub rates: Vec<ShippingRate>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingLabel {
    pub id: String,
    pub tracking_number: String,
    pub label_url: String,
    pub carrier: String,
    pub service: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amount: Option<MonetaryAmount>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TrackingStatusCode {
    PreTransit,
    InTransit,
    OutForDelivery,
    Delivered,
    AvailableForPickup,
    ReturnToSender,
    Failure,
    #[default]
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackingEvent {
    #[serde(serialize_with = "serialize_iso_millis")]
    pub timestamp: DateTime<Utc>,
    pub status: TrackingStatusCode,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackingStatus {
    pub carrier: String,
    pub tracking_number: String,
    pub status: TrackingStatusCode,
    pub events: Vec<TrackingEvent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_delivery: Option<DeliveryEstimate>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ShippingError {
    MissingApiKey,
    MissingParcel,
    TooManyParcels,
    InvalidParcel,
    MissingRateId,
    RejectedTransaction,
    Transport(HttpError),
}

impl From<HttpError> for ShippingError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for ShippingError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingApiKey => out.write_str("Shipping provider API key is missing."),
            Self::MissingParcel => out.write_str("createShipment requires at least one parcel."),
            Self::TooManyParcels => {
                out.write_str("This shipping provider requires one parcel per shipment.")
            }
            Self::InvalidParcel => {
                out.write_str("Parcel dimensions and weight must be finite and positive.")
            }
            Self::MissingRateId => {
                out.write_str("createLabel requires rate.rateId from a prior getRates() call.")
            }
            Self::RejectedTransaction => {
                out.write_str("Shipping provider rejected the label purchase.")
            }
            Self::Transport(error) => error.fmt(out),
        }
    }
}

impl Error for ShippingError {}

#[async_trait]
pub trait ShippingProvider: Send + Sync {
    async fn list_supported_carriers(&self) -> Result<Vec<String>, ShippingError>;
    async fn create_shipment(&self, shipment: &Shipment) -> Result<ShipmentQuote, ShippingError>;

    async fn get_rates(&self, shipment: &Shipment) -> Result<Vec<ShippingRate>, ShippingError> {
        Ok(self.create_shipment(shipment).await?.rates)
    }

    async fn create_label(
        &self,
        shipment_id: &str,
        rate: &ShippingRate,
    ) -> Result<ShippingLabel, ShippingError>;
    async fn void_label(&self, label_id: &str) -> Result<(), ShippingError>;
    async fn track_package(
        &self,
        carrier: &str,
        tracking_number: &str,
    ) -> Result<TrackingStatus, ShippingError>;
}
