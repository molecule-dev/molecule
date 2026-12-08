use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::{
    hotels::HotelOffers,
    travel::{
        ActivityOffer, CarOffer, Destination, FlightOffer, FlightSegment, GeoLocation, HotelOffer,
        MoneyAmount, SearchActivities, SearchCars, SearchTrip, TravelError, TravelProvider,
        TripSearchResult,
    },
};
use serde::Deserialize;

use crate::{
    AmadeusGateway, flights,
    hotels::{Collection, Coordinates, HOTEL_BATCH, Numeric, decimal, locations, nonempty, offers},
};

/// Amadeus trip search combining priced flight, hotel and activity offers.
pub struct AmadeusTravel(Arc<AmadeusGateway>);

impl AmadeusTravel {
    pub fn new(gateway: Arc<AmadeusGateway>) -> Self {
        Self(gateway)
    }

    async fn flights(&self, options: &SearchTrip) -> Result<Vec<FlightOffer>, TravelError> {
        if !options.include_flights.unwrap_or(true) {
            return Ok(Vec::new());
        }
        let travelers = options.travelers.unwrap_or_default();
        let mut query = vec![
            ("originLocationCode", options.origin.clone()),
            ("destinationLocationCode", options.destination.clone()),
            ("departureDate", options.departure_date.to_string()),
            ("adults", travelers.adults.unwrap_or(1).to_string()),
        ];
        if let Some(date) = options.return_date {
            query.push(("returnDate", date.to_string()));
        }
        for (key, value) in [
            ("children", travelers.children),
            ("infants", travelers.infants),
            ("max", options.max_results_per_category),
        ] {
            if let Some(value) = value.filter(|value| *value > 0) {
                query.push((key, value.to_string()));
            }
        }
        let result: Collection<flights::Offer> = self
            .0
            .request(&["v2", "shopping", "flight-offers"], &query, None)
            .await?;
        result
            .data
            .unwrap_or_default()
            .into_iter()
            .map(|row| {
                let offer = row.normalized()?;
                Ok(FlightOffer {
                    id: offer.id,
                    price: MoneyAmount {
                        currency: offer.currency,
                        total: offer.price,
                    },
                    duration: offer.duration,
                    segments: offer
                        .segments
                        .into_iter()
                        .map(|segment| FlightSegment {
                            departure: segment.departure,
                            arrival: segment.arrival,
                            carrier: segment.carrier,
                            flight_number: segment.flight_number,
                            duration: segment.duration,
                        })
                        .collect(),
                })
            })
            .collect()
    }

    async fn hotels(&self, options: &SearchTrip) -> Result<Vec<HotelOffer>, TravelError> {
        let Some(check_out_date) = options
            .return_date
            .filter(|_| options.include_hotels.unwrap_or(true))
        else {
            return Ok(Vec::new());
        };
        let maximum = options
            .max_results_per_category
            .filter(|limit| *limit > 0)
            .unwrap_or(20) as usize;
        let found = locations(
            &self.0,
            "by-city",
            &[("cityCode", options.destination.clone())],
        )
        .await?;
        let ids: Vec<_> = found
            .into_iter()
            .filter_map(|row| nonempty(row.hotel_id))
            .take(maximum)
            .collect();
        let criteria = HotelOffers {
            check_in_date: options.departure_date,
            check_out_date,
            adults: options.travelers.and_then(|travelers| travelers.adults),
        };
        let mut result = Vec::new();
        for batch in ids.chunks(HOTEL_BATCH) {
            let Ok(hits) = offers(&self.0, &batch.join(","), &criteria, None).await else {
                continue;
            };
            for hit in hits {
                let Some(hotel) = hit.hotel else {
                    continue;
                };
                let Some(hotel_id) = nonempty(hotel.hotel_id) else {
                    continue;
                };
                let Some(name) = hotel.name else {
                    continue;
                };
                let rating = hotel.rating.and_then(Numeric::decimal);
                result.extend(
                    hit.offers
                        .into_iter()
                        .filter_map(|row| {
                            let offer = row.normalized(hotel_id.clone())?;
                            Some(HotelOffer {
                                id: offer.offer_id,
                                hotel_id: offer.hotel_id,
                                name: name.clone(),
                                price: offer.price,
                                check_in_date: offer.check_in_date,
                                check_out_date: offer.check_out_date,
                                rating,
                                room_description: offer.room_description,
                                refundable: offer.refundable,
                            })
                        })
                        .take(maximum - result.len()),
                );
                if result.len() == maximum {
                    return Ok(result);
                }
            }
        }
        Ok(result)
    }

    async fn activities(
        &self,
        destination: &Destination,
        maximum: Option<u32>,
    ) -> Result<Vec<ActivityOffer>, TravelError> {
        let point = match destination {
            Destination::Code(code) => {
                let cities: Collection<City> = self
                    .0
                    .request(
                        &["v1", "reference-data", "locations", "cities"],
                        &[("keyword", code.clone()), ("max", "1".to_owned())],
                        None,
                    )
                    .await?;
                cities
                    .data
                    .unwrap_or_default()
                    .into_iter()
                    .find_map(|city| city.geo_code.and_then(point_from))
            }
            Destination::Coordinates(point) => Some(*point),
        };
        let Some(point) = point else {
            return Ok(Vec::new());
        };
        if !(-90.0..=90.0).contains(&point.lat) || !(-180.0..=180.0).contains(&point.lon) {
            return Err(TravelError::InvalidCriteria);
        }
        let rows: Collection<Activity> = self
            .0
            .request(
                &["v1", "shopping", "activities"],
                &[
                    ("latitude", point.lat.to_string()),
                    ("longitude", point.lon.to_string()),
                ],
                None,
            )
            .await?;
        let count = maximum
            .filter(|limit| *limit > 0)
            .map_or(usize::MAX, |limit| limit as usize);
        Ok(rows
            .data
            .unwrap_or_default()
            .into_iter()
            .filter_map(Activity::normalized)
            .take(count)
            .collect())
    }
}

#[async_trait]
impl TravelProvider for AmadeusTravel {
    async fn search_trip(&self, options: &SearchTrip) -> Result<TripSearchResult, TravelError> {
        self.0.authorization().await?;
        let activities = async {
            if !options.include_activities.unwrap_or(false) {
                return Ok(Vec::new());
            }
            self.activities(
                &Destination::Code(options.destination.clone()),
                options.max_results_per_category,
            )
            .await
        };
        let (flights, hotels, activities) =
            tokio::try_join!(self.flights(options), self.hotels(options), activities)?;
        Ok(TripSearchResult {
            flights,
            hotels,
            cars: Vec::new(),
            activities,
        })
    }

    async fn search_activities(
        &self,
        options: &SearchActivities,
    ) -> Result<Vec<ActivityOffer>, TravelError> {
        self.activities(&options.destination, options.max_results)
            .await
    }

    async fn search_cars(&self, _options: &SearchCars) -> Result<Vec<CarOffer>, TravelError> {
        Ok(Vec::new())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct City {
    geo_code: Option<Coordinates>,
}

fn point_from(coordinates: Coordinates) -> Option<GeoLocation> {
    Some(GeoLocation {
        lat: coordinates.latitude?,
        lon: coordinates.longitude?,
        radius: None,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Activity {
    id: Option<String>,
    name: Option<String>,
    short_description: Option<String>,
    description: Option<String>,
    geo_code: Option<Coordinates>,
    pictures: Option<Vec<String>>,
    booking_link: Option<String>,
    minimum_duration: Option<String>,
    price: Option<Price>,
}

impl Activity {
    fn normalized(self) -> Option<ActivityOffer> {
        let price = self.price?;
        Some(ActivityOffer {
            id: nonempty(self.id)?,
            name: nonempty(self.name)?,
            description: nonempty(self.short_description.or(self.description)),
            price: MoneyAmount {
                total: decimal(&price.amount?)?,
                currency: price.currency_code?,
            },
            location: self.geo_code.and_then(point_from),
            picture_url: nonempty(
                self.pictures
                    .and_then(|pictures| pictures.into_iter().next()),
            ),
            booking_url: nonempty(self.booking_link),
            minimum_duration: nonempty(self.minimum_duration),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Price {
    amount: Option<String>,
    currency_code: Option<String>,
}
