//! User-owned shipping and billing addresses.

mod routes;
mod store;
mod validation;

pub use routes::Addresses;
pub use store::{Address, AddressCreate, AddressStore, AddressUpdate, DefaultAddressKind};
