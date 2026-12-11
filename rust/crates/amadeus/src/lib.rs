//! Amadeus Self-Service provider bonds.

mod auth;
mod flights;
mod hotels;
mod travel;

pub const RATE_LIMITED: &str = "RATE_LIMITED";
pub const MISSING_CREDENTIALS: &str = "MISSING_CREDENTIALS";
pub const UNKNOWN_OFFER: &str = "UNKNOWN_OFFER";
pub const TOKEN_MINT_FAILED: &str = "TOKEN_MINT_FAILED";
pub const UPSTREAM_ERROR: &str = "UPSTREAM_ERROR";
pub const BOOKING_NOT_SUPPORTED: &str = "BOOKING_NOT_SUPPORTED";

pub use auth::{
    AMADEUS_CLIENT_ID_KEY, AMADEUS_CLIENT_SECRET_KEY, AmadeusConfig, AmadeusGateway,
    register_secrets, secret_definitions,
};
pub use flights::AmadeusFlights;
pub use hotels::{AmadeusHotels, sanitize_error_message};
pub use travel::AmadeusTravel;
