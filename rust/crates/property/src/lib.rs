//! Tenant-owned properties, units, photos, and amenities.

mod inputs;
mod routes;
mod store;

pub use inputs::{PropertyStatus, PropertyType};
pub use routes::PropertyResource;
pub use store::{Dialect, PropertyStore};
