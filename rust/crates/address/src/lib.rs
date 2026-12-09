//! User-owned shipping and billing addresses.

mod routes;
mod store;
pub mod validation;

pub use routes::Addresses;
pub use store::{Address, AddressCreate, AddressStore, AddressUpdate, DefaultAddressKind};
