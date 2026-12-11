use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use chrono::Utc;
use molecule_api::{
    flights::{
        CabinClass, FlightOffer, FlightOfferDetail, FlightsProvider, PricingResult, SearchFlights,
        Segment, SegmentEndpoint, TravelerPricing, TravelerType,
    },
    http::HttpError,
    travel::TravelError,
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{AmadeusGateway, auth::AmadeusErrorItem};

const MAX_CACHE_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_CACHE_CAPACITY: usize = 1000;

#[derive(Default)]
struct StoredOffers {
    entries: VecDeque<(String, Vec<u8>)>,
    bytes: usize,
}

/// Searches flights and retains a bounded copy of the offer payloads needed for repricing.
pub struct AmadeusFlights {
    gateway: Arc<AmadeusGateway>,
    offers: Mutex<StoredOffers>,
    capacity: usize,
}

impl AmadeusFlights {
    pub fn new(gateway: Arc<AmadeusGateway>) -> Self {
        Self::with_capacity(gateway, DEFAULT_CACHE_CAPACITY)
    }

    pub fn with_capacity(gateway: Arc<AmadeusGateway>, capacity: usize) -> Self {
        Self {
            gateway,
            offers: Mutex::new(StoredOffers::default()),
            capacity,
        }
    }

    async fn reprice(&self, id: &str) -> Result<Offer, TravelError> {
        let raw = self
            .offers
            .lock()
            .expect("Amadeus offer cache lock")
            .entries
            .iter()
            .find(|(offer, _)| *offer == id)
            .map(|(_, bytes)| bytes.clone())
            .ok_or(TravelError::UnknownOffer)?;
        let raw: Value = serde_json::from_slice(&raw).map_err(|_| HttpError::InvalidResponse)?;
        let body = serde_json::to_vec(
            &json!({"data":{"type":"flight-offers-pricing","flightOffers":[raw]}}),
        )
        .map_err(|_| HttpError::InvalidRequest)?;
        let priced: Envelope<Priced> = self
            .gateway
            .request(
                &["v1", "shopping", "flight-offers", "pricing"],
                &[],
                Some(body),
            )
            .await
            .map_err(flight_error)?;
        priced
            .into_data()?
            .flight_offers
            .into_iter()
            .next()
            .ok_or_else(|| HttpError::Rejected(502).into())
    }
}

#[async_trait]
impl FlightsProvider for AmadeusFlights {
    async fn search_flights(
        &self,
        options: &SearchFlights,
    ) -> Result<Vec<FlightOffer>, TravelError> {
        let query = search_query(options);
        let found: Envelope<Vec<Value>> = self
            .gateway
            .request(&["v2", "shopping", "flight-offers"], &query, None)
            .await
            .map_err(flight_error)?;
        let raw_offers = found.into_data()?;
        let mut normalized = Vec::with_capacity(raw_offers.len());
        let mut next = Vec::with_capacity(raw_offers.len());
        for raw in raw_offers {
            let bytes = serde_json::to_vec(&raw).map_err(|_| HttpError::InvalidResponse)?;
            let offer: Offer =
                serde_json::from_value(raw).map_err(|_| HttpError::InvalidResponse)?;
            let offer = offer.normalized()?;
            next.push((offer.id.clone(), bytes));
            normalized.push(offer);
        }
        let mut cache = self.offers.lock().expect("Amadeus offer cache lock");
        for (id, raw) in next {
            let existing = cache.entries.iter().position(|(value, _)| value == &id);
            if let Some((_, previous)) = existing.and_then(|index| cache.entries.remove(index)) {
                cache.bytes -= previous.len();
            }
            cache.bytes += raw.len();
            cache.entries.push_back((id, raw));
            while cache.entries.len() > self.capacity || cache.bytes > MAX_CACHE_BYTES {
                let (_, oldest) = cache.entries.pop_front().expect("an offer was inserted");
                cache.bytes -= oldest.len();
            }
        }
        Ok(normalized)
    }

    async fn get_offer(&self, offer_id: &str) -> Result<FlightOfferDetail, TravelError> {
        let repriced = self.reprice(offer_id).await?;
        Ok(FlightOfferDetail {
            offer: repriced.normalized()?,
            traveler_pricings: repriced.travelers()?,
        })
    }

    async fn price_offer(&self, offer_id: &str) -> Result<PricingResult, TravelError> {
        let repriced = self.reprice(offer_id).await?;
        Ok(PricingResult {
            offer_id: offer_id.to_owned(),
            price: repriced.price.amount()?,
            currency: repriced.price.currency.clone(),
            traveler_pricings: repriced.travelers()?,
            priced_at: Utc::now(),
        })
    }
}

fn flight_error(error: TravelError) -> TravelError {
    match error {
        TravelError::TokenMintFailed(Some(status)) => HttpError::Rejected(status).into(),
        TravelError::TokenMintFailed(None) => HttpError::Unavailable.into(),
        error => error,
    }
}

fn search_query(options: &SearchFlights) -> Vec<(&'static str, String)> {
    let cabin = match options.cabin.unwrap_or(CabinClass::Economy) {
        CabinClass::Economy => "ECONOMY",
        CabinClass::PremiumEconomy => "PREMIUM_ECONOMY",
        CabinClass::Business => "BUSINESS",
        CabinClass::First => "FIRST",
    };
    let mut query = vec![
        ("originLocationCode", options.origin.clone()),
        ("destinationLocationCode", options.destination.clone()),
        ("departureDate", options.departure_date.to_string()),
        ("adults", options.adults.unwrap_or(1).to_string()),
        ("travelClass", cabin.to_owned()),
        ("nonStop", "false".to_owned()),
    ];
    if let Some(date) = options.return_date {
        query.push(("returnDate", date.to_string()));
    }
    for (key, value) in [
        ("children", options.children),
        ("infants", options.infants),
        ("max", options.max_results),
    ] {
        if let Some(value) = value.filter(|value| *value > 0) {
            query.push((key, value.to_string()));
        }
    }
    query
}

#[derive(Deserialize)]
struct Envelope<T> {
    data: Option<T>,
    errors: Option<Vec<AmadeusErrorItem>>,
}

impl<T> Envelope<T> {
    fn into_data(self) -> Result<T, TravelError> {
        if let Some(errors) = self.errors.filter(|errors| !errors.is_empty()) {
            let status = errors[0].status.unwrap_or(502);
            return Err(HttpError::Rejected(status).into());
        }
        self.data.ok_or_else(|| HttpError::InvalidResponse.into())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Priced {
    flight_offers: Vec<Offer>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Offer {
    id: String,
    itineraries: Vec<Itinerary>,
    price: Price,
    traveler_pricings: Option<Vec<Traveler>>,
}

impl Offer {
    pub(crate) fn normalized(&self) -> Result<FlightOffer, TravelError> {
        let minutes = self
            .itineraries
            .iter()
            .filter_map(|itinerary| itinerary.duration.as_deref().and_then(duration_minutes))
            .fold(0u64, u64::saturating_add);
        let duration = match (minutes / 60, minutes % 60) {
            (0, minutes) => format!("PT{minutes}M"),
            (hours, 0) => format!("PT{hours}H"),
            (hours, minutes) => format!("PT{hours}H{minutes}M"),
        };
        Ok(FlightOffer {
            id: self.id.clone(),
            price: self.price.amount()?,
            currency: self.price.currency.clone(),
            segments: self
                .itineraries
                .iter()
                .flat_map(|itinerary| itinerary.segments.iter())
                .map(Segment::from)
                .collect(),
            duration,
        })
    }

    fn travelers(&self) -> Result<Option<Vec<TravelerPricing>>, TravelError> {
        self.traveler_pricings
            .as_ref()
            .map(|rows| rows.iter().map(Traveler::normalized).collect())
            .transpose()
    }
}

fn duration_minutes(duration: &str) -> Option<u64> {
    let mut remaining = duration.strip_prefix("PT")?;
    let mut hours = 0u64;
    if let Some((value, tail)) = remaining.split_once('H') {
        if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        hours = value.parse().ok()?;
        remaining = tail;
    }
    let minutes = if remaining.is_empty() {
        0
    } else {
        let value = remaining.strip_suffix('M')?;
        if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        value.parse().ok()?
    };
    hours.checked_mul(60)?.checked_add(minutes)
}

#[derive(Deserialize)]
struct Itinerary {
    duration: Option<String>,
    segments: Vec<WireSegment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSegment {
    departure: Endpoint,
    arrival: Endpoint,
    carrier_code: String,
    number: String,
    aircraft: Option<Aircraft>,
    duration: Option<String>,
}

impl From<&WireSegment> for Segment {
    fn from(segment: &WireSegment) -> Self {
        Self {
            departure: SegmentEndpoint::from(&segment.departure),
            arrival: SegmentEndpoint::from(&segment.arrival),
            carrier: segment.carrier_code.clone(),
            flight_number: segment.number.clone(),
            aircraft: segment.aircraft.as_ref().map(|model| model.code.clone()),
            duration: segment.duration.clone(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Endpoint {
    iata_code: String,
    at: String,
    terminal: Option<String>,
}

impl From<&Endpoint> for SegmentEndpoint {
    fn from(value: &Endpoint) -> Self {
        Self {
            airport: value.iata_code.clone(),
            at: value.at.clone(),
            terminal: value.terminal.clone(),
        }
    }
}

#[derive(Deserialize)]
struct Aircraft {
    code: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Price {
    total: String,
    currency: String,
    grand_total: Option<String>,
}

impl Price {
    fn amount(&self) -> Result<f64, TravelError> {
        amount(self.grand_total.as_deref().unwrap_or(&self.total))
    }
}

fn amount(value: &str) -> Result<f64, TravelError> {
    value
        .parse::<f64>()
        .ok()
        .filter(|val| val.is_finite())
        .ok_or_else(|| HttpError::InvalidResponse.into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Traveler {
    traveler_id: String,
    traveler_type: String,
    price: Option<TravelerAmount>,
    #[serde(default)]
    fare_details_by_segment: Vec<Fare>,
}

impl Traveler {
    fn normalized(&self) -> Result<TravelerPricing, TravelError> {
        let traveler_type = match self.traveler_type.as_str() {
            "CHILD" => TravelerType::Child,
            "HELD_INFANT" => TravelerType::HeldInfant,
            "SEATED_INFANT" => TravelerType::SeatedInfant,
            _ => TravelerType::Adult,
        };
        let cabin = self
            .fare_details_by_segment
            .first()
            .and_then(|first| first.cabin.as_deref())
            .filter(|first| {
                self.fare_details_by_segment
                    .iter()
                    .all(|fare| fare.cabin.as_deref() == Some(first))
            })
            .and_then(|cabin| match cabin {
                "ECONOMY" => Some(CabinClass::Economy),
                "PREMIUM_ECONOMY" => Some(CabinClass::PremiumEconomy),
                "BUSINESS" => Some(CabinClass::Business),
                "FIRST" => Some(CabinClass::First),
                _ => None,
            });
        let price = self
            .price
            .as_ref()
            .and_then(|price| price.total.as_deref())
            .filter(|price| !price.is_empty())
            .map(amount)
            .transpose()?
            .unwrap_or_default();
        Ok(TravelerPricing {
            traveler_id: self.traveler_id.clone(),
            traveler_type,
            price,
            cabin,
        })
    }
}

#[derive(Deserialize)]
struct TravelerAmount {
    total: Option<String>,
}

#[derive(Deserialize)]
struct Fare {
    cabin: Option<String>,
}
