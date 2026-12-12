use std::{fmt, sync::Arc};

use super::{
    ActivityOffer, CarOffer, SearchActivities, SearchCars, SearchTrip, TRAVEL, TravelError,
    TravelProvider, TripSearchResult,
};
use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    flights::{
        FLIGHTS, FlightOffer, FlightOfferDetail, FlightsProvider, PricingResult, SearchFlights,
    },
    hotels::{
        Guest, HOTELS, HotelBooking, HotelOffer, HotelOffers, HotelSearch, HotelSearchResult,
        HotelsProvider,
    },
    i18n::{TranslateOptions, translate},
};

pub type FlightProviderClient<'a> = ProviderClient<'a, dyn FlightsProvider>;
pub type HotelProviderClient<'a> = ProviderClient<'a, dyn HotelsProvider>;
/// Trip and activity operations through one application's travel provider.
pub type TravelClient<'a> = ProviderClient<'a, dyn TravelProvider>;

pub struct ProviderClient<'a, P: ?Sized> {
    registry: &'a Registry,
    category: Category<P>,
    title: &'static str,
}

impl<'a, P: ?Sized + Send + Sync + 'static> ProviderClient<'a, P> {
    fn bind(registry: &'a Registry, category: Category<P>, title: &'static str) -> Self {
        registry.expect_bond(category);
        Self {
            registry,
            category,
            title,
        }
    }

    pub fn set_provider(&self, provider: Arc<P>) -> Result<(), AlreadyBonded> {
        self.registry.register(self.category, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.registry.is_bonded(self.category)
    }

    pub fn provider(&self) -> Result<Arc<P>, TravelClientError> {
        self.registry.require(self.category).map_err(|source| {
            let category = self.category.name();
            let fallback = format!(
                "{} provider not configured. Bond one first using bond('{category}', provider).",
                self.title
            );
            TravelClientError::NotConfigured {
                source,
                message: translate(
                    self.registry,
                    &format!("{category}.error.noProvider"),
                    None,
                    TranslateOptions {
                        default_value: Some(&fallback),
                        ..TranslateOptions::default()
                    },
                ),
            }
        })
    }
}

impl<'a> FlightProviderClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        Self::bind(registry, FLIGHTS, "Flights")
    }

    pub async fn search_flights(
        &self,
        options: &SearchFlights,
    ) -> Result<Vec<FlightOffer>, TravelClientError> {
        Ok(self.provider()?.search_flights(options).await?)
    }

    pub async fn get_offer(&self, offer: &str) -> Result<FlightOfferDetail, TravelClientError> {
        Ok(self.provider()?.get_offer(offer).await?)
    }

    pub async fn price_offer(&self, offer: &str) -> Result<PricingResult, TravelClientError> {
        Ok(self.provider()?.price_offer(offer).await?)
    }
}

impl<'a> HotelProviderClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        Self::bind(registry, HOTELS, "Hotels")
    }

    pub async fn search_hotels(
        &self,
        criteria: &HotelSearch,
    ) -> Result<Vec<HotelSearchResult>, TravelClientError> {
        Ok(self.provider()?.search_hotels(criteria).await?)
    }

    pub async fn get_hotel_offers(
        &self,
        hotel: &str,
        criteria: &HotelOffers,
    ) -> Result<Vec<HotelOffer>, TravelClientError> {
        Ok(self.provider()?.get_hotel_offers(hotel, criteria).await?)
    }

    pub async fn book_hotel(
        &self,
        offer: &str,
        guest: &Guest,
    ) -> Result<HotelBooking, TravelClientError> {
        Ok(self.provider()?.book_hotel(offer, guest).await?)
    }
}

impl<'a> TravelClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        Self::bind(registry, TRAVEL, "Travel")
    }

    pub async fn search_trip_options(
        &self,
        options: &SearchTrip,
    ) -> Result<TripSearchResult, TravelClientError> {
        Ok(self.provider()?.search_trip(options).await?)
    }

    pub async fn search_activities(
        &self,
        options: &SearchActivities,
    ) -> Result<Vec<ActivityOffer>, TravelClientError> {
        Ok(self.provider()?.search_activities(options).await?)
    }

    pub async fn search_cars(
        &self,
        options: &SearchCars,
    ) -> Result<Vec<CarOffer>, TravelClientError> {
        Ok(self.provider()?.search_cars(options).await?)
    }
}

#[derive(Debug)]
pub enum TravelClientError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Provider(TravelError),
}

impl From<TravelError> for TravelClientError {
    fn from(error: TravelError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for TravelClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for TravelClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}
