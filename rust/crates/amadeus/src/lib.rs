//! Amadeus Self-Service provider bonds.

mod auth;
mod flights;
mod hotels;
mod travel;

pub use auth::{AmadeusConfig, AmadeusGateway};
pub use flights::AmadeusFlights;
pub use hotels::AmadeusHotels;
pub use travel::AmadeusTravel;
