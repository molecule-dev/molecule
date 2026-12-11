use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::DateTime;
use http::{Method, header};
use molecule_api::{
    http::HttpError,
    secrets::{Definition, Definitions},
    shipping::{
        DeliveryEstimate, DistanceUnit, MassUnit, MonetaryAmount, Parcel, Shipment, ShipmentQuote,
        ShippingError, ShippingLabel, ShippingProvider, ShippingRate, TrackingEvent,
        TrackingStatus, TrackingStatusCode,
    },
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, body, json, send};
use serde::{Deserialize, Serialize, de::IgnoredAny};
use url::Url;

use crate::wire::{Address, Location, date};

const CARRIERS: &[&str] = &[
    "usps",
    "ups",
    "fedex",
    "dhl_express",
    "dhl_ecommerce",
    "canada_post",
    "royal_mail",
    "australia_post",
    "aramex",
    "on_trac",
    "lasership",
    "amazon_mws",
];

pub struct EasyPostConfig {
    pub base_url: String,
    pub timeout: Duration,
}

impl Default for EasyPostConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.easypost.com/v2".into(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct EasyPost(ServiceClient);

impl EasyPost {
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition {
            help_url: Some("https://app.easypost.com/account/api-keys".to_owned()),
            example: Some("EZAK...".to_owned()),
            ..Definition::required(
                "EASYPOST_API_KEY",
                "EasyPost API key — Copy the test or production API key from EasyPost → Account → API Keys.",
            )
        });
    }

    pub fn new(api_key: &str, config: EasyPostConfig) -> Result<Self, ShippingError> {
        let api_key = api_key.trim();
        if api_key.is_empty() {
            return Err(ShippingError::MissingApiKey);
        }
        let base_url = config.base_url.trim_end_matches('/');
        let endpoint = Url::parse(base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let token = STANDARD.encode(format!("{api_key}:"));
        Ok(Self(ServiceClient::new(
            endpoint.as_str(),
            Some((header::AUTHORIZATION, format!("Basic {token}"))),
            config.timeout,
        )?))
    }

    pub fn from_env() -> Result<Self, ShippingError> {
        let config = EasyPostConfig::default();
        Self::new(
            &std::env::var("EASYPOST_API_KEY").unwrap_or_default(),
            EasyPostConfig {
                base_url: std::env::var("EASYPOST_API_URL")
                    .ok()
                    .filter(|url| !url.trim().is_empty())
                    .unwrap_or(config.base_url),
                ..config
            },
        )
    }

    async fn post(
        &self,
        path: &[&str],
        payload: Option<&impl Serialize>,
    ) -> Result<molecule_api_http::Incoming, ShippingError> {
        let mut request = self
            .0
            .request(Method::POST, path)?
            .header(header::ACCEPT, "application/json");
        if let Some(payload) = payload {
            request = request.json(payload);
        }
        Ok(accepted(send(request).await?)?)
    }
}

#[async_trait]
impl ShippingProvider for EasyPost {
    async fn list_supported_carriers(&self) -> Result<Vec<String>, ShippingError> {
        Ok(CARRIERS
            .iter()
            .map(|carrier| (*carrier).to_owned())
            .collect())
    }

    async fn create_shipment(&self, shipment: &Shipment) -> Result<ShipmentQuote, ShippingError> {
        let parcel = match shipment.parcels.as_slice() {
            [] => return Err(ShippingError::MissingParcel),
            [parcel] => ParcelWire::try_from(parcel)?,
            _ => return Err(ShippingError::TooManyParcels),
        };
        let payload = ShipmentRequest {
            shipment: ShipmentWire {
                from_address: Address::from(&shipment.from),
                to_address: Address::from(&shipment.to),
                parcel,
            },
        };
        let record: ShipmentWireResponse =
            json(self.post(&["shipments"], Some(&payload)).await?).await?;
        let rates = record
            .rates
            .unwrap_or_default()
            .into_iter()
            .map(ShippingRate::try_from)
            .collect::<Result<_, _>>()?;
        Ok(ShipmentQuote {
            shipment_id: record.id,
            rates,
        })
    }

    async fn create_label(
        &self,
        shipment_id: &str,
        rate: &ShippingRate,
    ) -> Result<ShippingLabel, ShippingError> {
        let id = rate
            .rate_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or(ShippingError::MissingRateId)?;
        let payload = BuyRequest {
            rate: BuyRate { id },
        };
        let record: ShipmentWireResponse = json(
            self.post(&["shipments", shipment_id, "buy"], Some(&payload))
                .await?,
        )
        .await?;
        let (carrier, service, amount) = match record.selected_rate {
            Some(selected) => (
                selected.carrier.to_lowercase(),
                selected.service,
                MonetaryAmount {
                    amount: selected.rate,
                    currency: selected.currency,
                },
            ),
            None => (
                rate.carrier.to_lowercase(),
                rate.service.clone(),
                rate.amount.clone(),
            ),
        };
        Ok(ShippingLabel {
            id: record.id,
            tracking_number: record.tracking_code.unwrap_or_default(),
            label_url: record
                .postage_label
                .and_then(|label| label.label_url)
                .unwrap_or_default(),
            carrier,
            service,
            amount: Some(amount),
        })
    }

    async fn void_label(&self, label_id: &str) -> Result<(), ShippingError> {
        let response = body(
            self.post(&["shipments", label_id, "refund"], None::<&()>)
                .await?,
        )
        .await?;
        if !response.is_empty() {
            serde_json::from_slice::<IgnoredAny>(&response)
                .map_err(|_| HttpError::InvalidResponse)?;
        }
        Ok(())
    }

    async fn track_package(
        &self,
        carrier: &str,
        tracking_number: &str,
    ) -> Result<TrackingStatus, ShippingError> {
        let payload = TrackerRequest {
            tracker: TrackerQuery {
                carrier,
                tracking_code: tracking_number,
            },
        };
        let tracker: TrackerResponse =
            json(self.post(&["trackers"], Some(&payload)).await?).await?;
        tracker.try_into()
    }
}

#[derive(Serialize)]
struct ShipmentRequest<'a> {
    shipment: ShipmentWire<'a>,
}

#[derive(Serialize)]
struct ShipmentWire<'a> {
    from_address: Address<'a>,
    to_address: Address<'a>,
    parcel: ParcelWire,
}

#[derive(Serialize)]
struct ParcelWire {
    length: f64,
    width: f64,
    height: f64,
    weight: f64,
}

impl TryFrom<&Parcel> for ParcelWire {
    type Error = ShippingError;

    fn try_from(parcel: &Parcel) -> Result<Self, Self::Error> {
        let measure = |value| match parcel.distance_unit.unwrap_or_default() {
            DistanceUnit::In => round(value),
            DistanceUnit::Cm => round(value / 2.54),
        };
        let weight = match parcel.mass_unit.unwrap_or_default() {
            MassUnit::Oz => parcel.weight,
            MassUnit::Lb => parcel.weight * 16.0,
            MassUnit::G => parcel.weight / 28.3495,
            MassUnit::Kg => (parcel.weight * 1_000.0) / 28.3495,
        };
        Ok(Self {
            length: measure(parcel.length)?,
            width: measure(parcel.width)?,
            height: measure(parcel.height)?,
            weight: round(weight)?,
        })
    }
}

fn round(value: f64) -> Result<f64, ShippingError> {
    let measurement = (value * 10_000.0).round() / 10_000.0;
    if !measurement.is_finite() || measurement <= 0.0 {
        return Err(ShippingError::InvalidParcel);
    }
    Ok(measurement)
}

#[derive(Deserialize)]
struct ShipmentWireResponse {
    id: String,
    rates: Option<Vec<RateWire>>,
    selected_rate: Option<RateWire>,
    tracking_code: Option<String>,
    postage_label: Option<LabelWire>,
}

#[derive(Deserialize)]
struct LabelWire {
    label_url: Option<String>,
}

#[derive(Deserialize)]
struct RateWire {
    id: Option<String>,
    carrier: String,
    service: String,
    rate: String,
    currency: String,
    delivery_days: Option<i32>,
    est_delivery_days: Option<i32>,
    delivery_date: Option<String>,
}

impl TryFrom<RateWire> for ShippingRate {
    type Error = ShippingError;

    fn try_from(rate: RateWire) -> Result<Self, Self::Error> {
        let latest = date(rate.delivery_date.as_deref())?;
        let business_days = rate.delivery_days.or(rate.est_delivery_days);
        let id = rate
            .id
            .filter(|id| !id.is_empty())
            .ok_or(HttpError::InvalidResponse)?;
        Ok(Self {
            carrier: rate.carrier.to_lowercase(),
            service: rate.service,
            amount: MonetaryAmount {
                amount: rate.rate,
                currency: rate.currency,
            },
            delivery_estimate: (latest.is_some() || business_days.is_some()).then_some(
                DeliveryEstimate {
                    latest,
                    business_days,
                    earliest: None,
                },
            ),
            rate_id: Some(id),
        })
    }
}

#[derive(Serialize)]
struct BuyRequest<'a> {
    rate: BuyRate<'a>,
}

#[derive(Serialize)]
struct BuyRate<'a> {
    id: &'a str,
}

#[derive(Serialize)]
struct TrackerRequest<'a> {
    tracker: TrackerQuery<'a>,
}

#[derive(Serialize)]
struct TrackerQuery<'a> {
    carrier: &'a str,
    tracking_code: &'a str,
}

#[derive(Deserialize)]
struct TrackerResponse {
    carrier: String,
    tracking_code: String,
    status: Option<String>,
    est_delivery_date: Option<String>,
    tracking_details: Option<Vec<TrackingDetail>>,
}

#[derive(Deserialize)]
struct TrackingDetail {
    datetime: Option<String>,
    status: Option<String>,
    message: Option<String>,
    tracking_location: Option<Location>,
}

impl TryFrom<TrackerResponse> for TrackingStatus {
    type Error = ShippingError;

    fn try_from(response: TrackerResponse) -> Result<Self, Self::Error> {
        let events = response
            .tracking_details
            .unwrap_or_default()
            .into_iter()
            .map(|detail| {
                Ok(TrackingEvent {
                    timestamp: date(detail.datetime.as_deref())?.unwrap_or(DateTime::UNIX_EPOCH),
                    status: status(detail.status.as_deref()),
                    description: detail.message.unwrap_or_default(),
                    location: detail.tracking_location.and_then(Location::into_label),
                })
            })
            .collect::<Result<_, ShippingError>>()?;
        let estimated_delivery =
            date(response.est_delivery_date.as_deref())?.map(|latest| DeliveryEstimate {
                latest: Some(latest),
                ..DeliveryEstimate::default()
            });
        Ok(Self {
            carrier: response.carrier.to_lowercase(),
            tracking_number: response.tracking_code,
            status: status(response.status.as_deref()),
            events,
            estimated_delivery,
        })
    }
}

fn status(value: Option<&str>) -> TrackingStatusCode {
    match value.unwrap_or_default().to_ascii_lowercase().as_str() {
        "pre_transit" => TrackingStatusCode::PreTransit,
        "in_transit" => TrackingStatusCode::InTransit,
        "out_for_delivery" => TrackingStatusCode::OutForDelivery,
        "delivered" => TrackingStatusCode::Delivered,
        "available_for_pickup" => TrackingStatusCode::AvailableForPickup,
        "return_to_sender" => TrackingStatusCode::ReturnToSender,
        "failure" | "cancelled" | "error" => TrackingStatusCode::Failure,
        _ => TrackingStatusCode::Unknown,
    }
}
