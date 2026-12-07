use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use http::{Method, header};
use molecule_api::{
    http::HttpError,
    shipping::{
        DeliveryEstimate, DistanceUnit, MassUnit, MonetaryAmount, Parcel, Shipment, ShipmentQuote,
        ShippingAddress, ShippingError, ShippingLabel, ShippingProvider, ShippingRate,
        TrackingEvent, TrackingStatus, TrackingStatusCode,
    },
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, body, json, send};
use serde::{Deserialize, Serialize, de::IgnoredAny};
use url::Url;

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
    "purolator",
];

pub struct ShippoConfig {
    pub base_url: String,
    pub timeout: Duration,
}

impl Default for ShippoConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.goshippo.com".to_owned(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct Shippo(ServiceClient);

impl Shippo {
    pub fn new(api_key: &str, config: ShippoConfig) -> Result<Self, ShippingError> {
        if api_key.is_empty() {
            return Err(ShippingError::MissingApiKey);
        }
        let base = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&base) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        Ok(Self(ServiceClient::new(
            base.as_str(),
            Some((header::AUTHORIZATION, format!("ShippoToken {api_key}"))),
            config.timeout,
        )?))
    }

    pub fn from_env() -> Result<Self, ShippingError> {
        let config = ShippoConfig::default();
        Self::new(
            &std::env::var("SHIPPO_API_KEY").unwrap_or_default(),
            ShippoConfig {
                base_url: std::env::var("SHIPPO_API_URL")
                    .ok()
                    .filter(|url| !url.is_empty())
                    .unwrap_or(config.base_url),
                ..config
            },
        )
    }

    async fn post(
        &self,
        endpoint: &str,
        data: &impl Serialize,
    ) -> Result<molecule_api_http::Incoming, ShippingError> {
        let request = self
            .0
            .request_directory(Method::POST, &[endpoint])?
            .header(header::ACCEPT, "application/json")
            .json(data);
        Ok(accepted(send(request).await?)?)
    }
}

#[async_trait]
impl ShippingProvider for Shippo {
    async fn list_supported_carriers(&self) -> Result<Vec<String>, ShippingError> {
        Ok(CARRIERS
            .iter()
            .map(|carrier| (*carrier).to_owned())
            .collect())
    }

    async fn create_shipment(&self, shipment: &Shipment) -> Result<ShipmentQuote, ShippingError> {
        if shipment.parcels.is_empty() {
            return Err(ShippingError::MissingParcel);
        }
        let request = QuoteRequest {
            address_from: Address::from(&shipment.from),
            address_to: Address::from(&shipment.to),
            parcels: shipment.parcels.iter().map(ParcelWire::from).collect(),
            asynchronous: false,
        };
        let response: QuoteResponse = json(self.post("shipments", &request).await?).await?;
        Ok(ShipmentQuote {
            shipment_id: response.object_id,
            rates: response
                .rates
                .unwrap_or_default()
                .into_iter()
                .map(Into::into)
                .collect(),
        })
    }

    async fn create_label(
        &self,
        _shipment_id: &str,
        rate: &ShippingRate,
    ) -> Result<ShippingLabel, ShippingError> {
        let rate_id = rate
            .rate_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or(ShippingError::MissingRateId)?;
        let request = LabelRequest {
            rate: rate_id,
            label_file_type: "PDF",
            asynchronous: false,
        };
        let response: LabelResponse = json(self.post("transactions", &request).await?).await?;
        if response
            .status
            .as_deref()
            .is_some_and(|status| !status.is_empty() && !status.eq_ignore_ascii_case("SUCCESS"))
        {
            return Err(ShippingError::RejectedTransaction);
        }
        Ok(ShippingLabel {
            id: response.object_id,
            tracking_number: response.tracking_number.unwrap_or_default(),
            label_url: response.label_url.unwrap_or_default(),
            carrier: rate.carrier.to_lowercase(),
            service: rate.service.clone(),
            amount: Some(rate.amount.clone()),
        })
    }

    async fn void_label(&self, label_id: &str) -> Result<(), ShippingError> {
        let request = RefundRequest {
            transaction: label_id,
            asynchronous: false,
        };
        let response = body(self.post("refunds", &request).await?).await?;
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
        let request = self
            .0
            .request(
                Method::GET,
                &["tracks", &carrier.to_lowercase(), tracking_number],
            )?
            .header(header::ACCEPT, "application/json");
        let response: TrackResponse = json(accepted(send(request).await?)?).await?;
        response.try_into()
    }
}

#[derive(Serialize)]
struct QuoteRequest<'a> {
    address_from: Address<'a>,
    address_to: Address<'a>,
    parcels: Vec<ParcelWire>,
    #[serde(rename = "async")]
    asynchronous: bool,
}

#[derive(Serialize)]
struct Address<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    company: Option<&'a str>,
    street1: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    street2: Option<&'a str>,
    city: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<&'a str>,
    zip: &'a str,
    country: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    phone: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<&'a str>,
}

impl<'a> From<&'a ShippingAddress> for Address<'a> {
    fn from(address: &'a ShippingAddress) -> Self {
        Self {
            name: address.name.as_deref(),
            company: address.company.as_deref(),
            street1: &address.street1,
            street2: address.street2.as_deref(),
            city: &address.city,
            state: address.state.as_deref(),
            zip: &address.postal_code,
            country: &address.country,
            phone: address.phone.as_deref(),
            email: address.email.as_deref(),
        }
    }
}

#[derive(Serialize)]
struct ParcelWire {
    length: String,
    width: String,
    height: String,
    distance_unit: DistanceUnit,
    weight: String,
    mass_unit: MassUnit,
}

impl From<&Parcel> for ParcelWire {
    fn from(parcel: &Parcel) -> Self {
        Self {
            length: parcel.length.to_string(),
            width: parcel.width.to_string(),
            height: parcel.height.to_string(),
            distance_unit: parcel.distance_unit.unwrap_or_default(),
            weight: parcel.weight.to_string(),
            mass_unit: parcel.mass_unit.unwrap_or_default(),
        }
    }
}

#[derive(Deserialize)]
struct QuoteResponse {
    object_id: String,
    rates: Option<Vec<RateWire>>,
}

#[derive(Deserialize)]
struct RateWire {
    object_id: String,
    provider: String,
    servicelevel: Option<ServiceLevel>,
    amount: String,
    currency: String,
    estimated_days: Option<i32>,
}

#[derive(Deserialize)]
struct ServiceLevel {
    name: Option<String>,
    token: Option<String>,
}

impl From<RateWire> for ShippingRate {
    fn from(rate: RateWire) -> Self {
        Self {
            carrier: rate.provider.to_lowercase(),
            service: rate
                .servicelevel
                .and_then(|service| service.name.or(service.token))
                .unwrap_or_default(),
            amount: MonetaryAmount {
                amount: rate.amount,
                currency: rate.currency,
            },
            delivery_estimate: rate.estimated_days.map(|business_days| DeliveryEstimate {
                business_days: Some(business_days),
                ..DeliveryEstimate::default()
            }),
            rate_id: Some(rate.object_id),
        }
    }
}

#[derive(Serialize)]
struct LabelRequest<'a> {
    rate: &'a str,
    label_file_type: &'static str,
    #[serde(rename = "async")]
    asynchronous: bool,
}

#[derive(Deserialize)]
struct LabelResponse {
    object_id: String,
    status: Option<String>,
    tracking_number: Option<String>,
    label_url: Option<String>,
}

#[derive(Serialize)]
struct RefundRequest<'a> {
    transaction: &'a str,
    #[serde(rename = "async")]
    asynchronous: bool,
}

#[derive(Deserialize)]
struct TrackResponse {
    carrier: Option<String>,
    tracking_number: Option<String>,
    tracking_status: Option<EventWire>,
    tracking_history: Option<Vec<EventWire>>,
    eta: Option<String>,
}

#[derive(Deserialize)]
struct EventWire {
    status: Option<String>,
    status_details: Option<String>,
    status_date: Option<String>,
    location: Option<Location>,
}

#[derive(Deserialize)]
struct Location {
    city: Option<String>,
    state: Option<String>,
    country: Option<String>,
}

impl TryFrom<TrackResponse> for TrackingStatus {
    type Error = ShippingError;

    fn try_from(track: TrackResponse) -> Result<Self, Self::Error> {
        let events = track
            .tracking_history
            .unwrap_or_default()
            .into_iter()
            .map(TrackingEvent::try_from)
            .collect::<Result<_, _>>()?;
        let estimated_delivery = date(track.eta.as_deref())?.map(|latest| DeliveryEstimate {
            latest: Some(latest),
            ..DeliveryEstimate::default()
        });
        Ok(Self {
            carrier: track.carrier.unwrap_or_default().to_lowercase(),
            tracking_number: track.tracking_number.unwrap_or_default(),
            status: status(
                track
                    .tracking_status
                    .and_then(|entry| entry.status)
                    .as_deref(),
            ),
            events,
            estimated_delivery,
        })
    }
}

impl TryFrom<EventWire> for TrackingEvent {
    type Error = ShippingError;

    fn try_from(entry: EventWire) -> Result<Self, Self::Error> {
        let location = entry.location.and_then(|location| {
            let parts = [location.city, location.state, location.country]
                .into_iter()
                .flatten()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>();
            (!parts.is_empty()).then(|| parts.join(", "))
        });
        Ok(Self {
            timestamp: date(entry.status_date.as_deref())?.unwrap_or(DateTime::UNIX_EPOCH),
            status: status(entry.status.as_deref()),
            description: entry.status_details.unwrap_or_default(),
            location,
        })
    }
}

fn status(value: Option<&str>) -> TrackingStatusCode {
    match value.unwrap_or_default().to_ascii_uppercase().as_str() {
        "PRE_TRANSIT" => TrackingStatusCode::PreTransit,
        "TRANSIT" => TrackingStatusCode::InTransit,
        "OUT_FOR_DELIVERY" => TrackingStatusCode::OutForDelivery,
        "DELIVERED" => TrackingStatusCode::Delivered,
        "AVAILABLE_FOR_PICKUP" => TrackingStatusCode::AvailableForPickup,
        "RETURNED" => TrackingStatusCode::ReturnToSender,
        "FAILURE" | "CANCELLED" | "ERROR" => TrackingStatusCode::Failure,
        _ => TrackingStatusCode::Unknown,
    }
}

fn date(value: Option<&str>) -> Result<Option<DateTime<Utc>>, ShippingError> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if let Ok(date) = DateTime::parse_from_rfc3339(value) {
        return Ok(Some(date.to_utc()));
    }
    if let Ok(date) = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f") {
        return Ok(Some(date.and_utc()));
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .ok()
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .map(|date| Some(date.and_utc()))
        .ok_or_else(|| HttpError::InvalidResponse.into())
}
