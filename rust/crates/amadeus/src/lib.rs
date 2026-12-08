//! Amadeus Self-Service provider bonds.

mod auth;
mod flights;

pub use auth::{AmadeusConfig, AmadeusGateway};
pub use flights::AmadeusFlights;
