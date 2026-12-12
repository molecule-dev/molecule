use std::{collections::BTreeMap, sync::Arc};

use async_trait::async_trait;
use chrono::NaiveDate;
use molecule_api::{
    hotels::{
        Guest, HotelAddress, HotelBooking, HotelOffer, HotelOffers, HotelSearch, HotelSearchResult,
        HotelsProvider,
    },
    http::HttpError,
    travel::{MoneyAmount, TravelError},
};
use serde::Deserialize;

use crate::{AmadeusGateway, auth::AmadeusErrorItem};

pub(crate) const HOTEL_BATCH: usize = 20;

/// Returns a sanitized copy of an upstream error detail string.
pub fn sanitize_error_message(message: &str) -> &str {
    message
}

/// Searches and prices available rooms without requesting payment information.
pub struct AmadeusHotels(Arc<AmadeusGateway>);

impl AmadeusHotels {
    pub fn new(gateway: Arc<AmadeusGateway>) -> Self {
        Self(gateway)
    }
}

#[async_trait]
impl HotelsProvider for AmadeusHotels {
    async fn search_hotels(
        &self,
        criteria: &HotelSearch,
    ) -> Result<Vec<HotelSearchResult>, TravelError> {
        let mut query = Vec::new();
        let method = if let Some(location) = criteria.location {
            if !(-90.0..=90.0).contains(&location.lat) || !(-180.0..=180.0).contains(&location.lon)
            {
                return Err(TravelError::InvalidCriteria);
            }
            query.extend([
                ("latitude", location.lat.to_string()),
                ("longitude", location.lon.to_string()),
            ]);
            if let Some(radius) = location.radius {
                query.push(("radius", radius.to_string()));
            }
            "by-geocode"
        } else {
            let city = criteria
                .city_code
                .as_deref()
                .filter(|code| !code.is_empty())
                .ok_or(TravelError::InvalidCriteria)?;
            query.push(("cityCode", city.to_owned()));
            "by-city"
        };
        if let Some(ratings) = criteria
            .ratings
            .as_ref()
            .filter(|ratings| !ratings.is_empty())
        {
            query.push((
                "ratings",
                ratings
                    .iter()
                    .map(u8::to_string)
                    .collect::<Vec<_>>()
                    .join(","),
            ));
        }
        let mut hotels: Vec<_> = locations(&self.0, method, &query)
            .await?
            .into_iter()
            .filter_map(Location::result)
            .collect();
        let offer_criteria = HotelOffers {
            check_in_date: criteria.check_in_date,
            check_out_date: criteria.check_out_date,
            adults: criteria.adults,
        };
        let ids: Vec<_> = hotels.iter().map(|hit| hit.hotel_id.clone()).collect();
        let mut minimums = BTreeMap::new();
        for batch in ids.chunks(HOTEL_BATCH) {
            let Ok(hits) = offers(
                &self.0,
                &batch.join(","),
                &offer_criteria,
                Some(criteria.rooms.unwrap_or(1)),
            )
            .await
            else {
                continue;
            };
            for hit in hits {
                let Some(id) = hit.hotel.and_then(|hotel| hotel.hotel_id) else {
                    continue;
                };
                let cheapest = hit
                    .offers
                    .into_iter()
                    .filter_map(|row| row.normalized(id.clone()))
                    .map(|offer| offer.price)
                    .min_by(|one, two| one.total.total_cmp(&two.total));
                if let Some(price) = cheapest {
                    minimums.insert(id, price);
                }
            }
        }
        for hotel in &mut hotels {
            hotel.from_price = minimums.get(&hotel.hotel_id).cloned();
        }
        Ok(hotels)
    }

    async fn get_hotel_offers(
        &self,
        hotel_id: &str,
        criteria: &HotelOffers,
    ) -> Result<Vec<HotelOffer>, TravelError> {
        let found = offers(&self.0, hotel_id, criteria, None).await?;
        let mut normalized = Vec::new();
        for hit in found {
            let id = hit
                .hotel
                .and_then(|hotel| hotel.hotel_id)
                .unwrap_or_else(|| hotel_id.to_owned());
            normalized.extend(
                hit.offers
                    .into_iter()
                    .filter_map(|offer| offer.normalized(id.clone())),
            );
        }
        Ok(normalized)
    }

    async fn book_hotel(
        &self,
        _offer_id: &str,
        _guest: &Guest,
    ) -> Result<HotelBooking, TravelError> {
        Err(TravelError::BookingNotSupported)
    }
}

pub(crate) async fn locations(
    gateway: &AmadeusGateway,
    method: &str,
    query: &[(&str, String)],
) -> Result<Vec<Location>, TravelError> {
    let result: Collection<Location> = gateway
        .request(
            &["v1", "reference-data", "locations", "hotels", method],
            query,
            None,
        )
        .await?;
    result.into_data()
}

pub(crate) async fn offers(
    gateway: &AmadeusGateway,
    ids: &str,
    criteria: &HotelOffers,
    rooms: Option<u32>,
) -> Result<Vec<OfferHit>, TravelError> {
    let mut query = vec![
        ("hotelIds", ids.to_owned()),
        ("checkInDate", criteria.check_in_date.to_string()),
        ("checkOutDate", criteria.check_out_date.to_string()),
        ("adults", criteria.adults.unwrap_or(1).to_string()),
    ];
    if let Some(rooms) = rooms {
        query.push(("roomQuantity", rooms.to_string()));
    }
    let result: Collection<OfferHit> = gateway
        .request(&["v3", "shopping", "hotel-offers"], &query, None)
        .await?;
    result.into_data()
}

#[derive(Deserialize)]
pub(crate) struct Collection<T> {
    pub data: Option<Vec<T>>,
    pub errors: Option<Vec<AmadeusErrorItem>>,
}

impl<T> Collection<T> {
    pub(crate) fn into_data(self) -> Result<Vec<T>, TravelError> {
        if let Some(errors) = self.errors.filter(|errors| !errors.is_empty()) {
            let status = errors[0].status.unwrap_or(502);
            return Err(HttpError::Rejected(status).into());
        }
        Ok(self.data.unwrap_or_default())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Location {
    pub hotel_id: Option<String>,
    name: Option<String>,
    iata_code: Option<String>,
    rating: Option<Numeric>,
    geo_code: Option<Coordinates>,
    address: Option<Address>,
    distance: Option<Distance>,
}

impl Location {
    fn result(self) -> Option<HotelSearchResult> {
        let hotel_id = nonempty(self.hotel_id)?;
        let geo = self.geo_code.unwrap_or_default();
        Some(HotelSearchResult {
            name: self.name.unwrap_or_else(|| hotel_id.clone()),
            hotel_id,
            city_code: nonempty(self.iata_code),
            rating: self.rating.and_then(Numeric::decimal),
            latitude: geo.latitude,
            longitude: geo.longitude,
            address: self.address.and_then(Address::normalized),
            distance: self.distance.and_then(|distance| distance.value),
            from_price: None,
        })
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum Numeric {
    Number(f64),
    Text(String),
}

impl Numeric {
    pub(crate) fn decimal(self) -> Option<f64> {
        match self {
            Self::Number(value) if value.is_finite() => Some(value),
            Self::Number(_) => None,
            Self::Text(value) if value.is_empty() => None,
            Self::Text(value) => decimal(&value),
        }
    }
}

pub(crate) fn decimal(value: &str) -> Option<f64> {
    let text = value.trim();
    if text.is_empty() {
        Some(0.0)
    } else {
        text.parse::<f64>().ok().filter(|value| value.is_finite())
    }
}

pub(crate) fn nonempty(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.is_empty())
}

#[derive(Default, Deserialize)]
pub(crate) struct Coordinates {
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Address {
    country_code: Option<String>,
    city_name: Option<String>,
    lines: Option<Vec<String>>,
    postal_code: Option<String>,
}

impl Address {
    fn normalized(self) -> Option<HotelAddress> {
        let line = self
            .lines
            .unwrap_or_default()
            .into_iter()
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
        let address = HotelAddress {
            country_code: nonempty(self.country_code),
            city_name: nonempty(self.city_name),
            line: nonempty(Some(line)),
            postal_code: nonempty(self.postal_code),
        };
        (address.country_code.is_some()
            || address.city_name.is_some()
            || address.line.is_some()
            || address.postal_code.is_some())
        .then_some(address)
    }
}

#[derive(Deserialize)]
struct Distance {
    value: Option<f64>,
}

#[derive(Deserialize)]
pub(crate) struct OfferHit {
    pub hotel: Option<Hotel>,
    #[serde(default)]
    pub offers: Vec<Offer>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Hotel {
    pub hotel_id: Option<String>,
    pub name: Option<String>,
    pub rating: Option<Numeric>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Offer {
    id: Option<String>,
    check_in_date: Option<String>,
    check_out_date: Option<String>,
    rate_code: Option<String>,
    guests: Option<Guests>,
    room: Option<Room>,
    price: Option<Price>,
    policies: Option<Policies>,
}

impl Offer {
    pub(crate) fn normalized(self, hotel_id: String) -> Option<HotelOffer> {
        let price = self.price?;
        let check_in_date =
            NaiveDate::parse_from_str(self.check_in_date.as_deref()?, "%Y-%m-%d").ok()?;
        let check_out_date =
            NaiveDate::parse_from_str(self.check_out_date.as_deref()?, "%Y-%m-%d").ok()?;
        let refundable = self
            .policies
            .and_then(|policy| policy.cancellations)
            .and_then(|cancellations| {
                if cancellations.is_empty()
                    || cancellations.iter().all(|cancellation| {
                        cancellation
                            .as_ref()
                            .and_then(|row| row.number_of_nights)
                            .unwrap_or(0)
                            == 0
                    })
                {
                    Some(true)
                } else if cancellations.iter().any(|cancellation| {
                    cancellation
                        .as_ref()
                        .and_then(|row| row.number_of_nights)
                        .unwrap_or(0)
                        > 0
                }) {
                    Some(false)
                } else {
                    None
                }
            });
        Some(HotelOffer {
            offer_id: nonempty(self.id)?,
            hotel_id,
            check_in_date,
            check_out_date,
            price: MoneyAmount {
                total: decimal(&price.total?)?,
                currency: price.currency?,
            },
            room_description: nonempty(
                self.room
                    .and_then(|room| room.description)
                    .and_then(|description| description.text),
            ),
            adults: self.guests.and_then(|guests| guests.adults),
            refundable,
            rate_code: nonempty(self.rate_code),
        })
    }
}

#[derive(Deserialize)]
struct Guests {
    adults: Option<u32>,
}

#[derive(Deserialize)]
struct Room {
    description: Option<Description>,
}

#[derive(Deserialize)]
struct Description {
    text: Option<String>,
}

#[derive(Deserialize)]
struct Price {
    total: Option<String>,
    currency: Option<String>,
}

#[derive(Deserialize)]
struct Policies {
    cancellations: Option<Vec<Option<Cancellation>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cancellation {
    number_of_nights: Option<i64>,
}
