//! Tenant-owned properties, units, photos, and amenities.

mod inputs;
mod routes;
mod store;

pub use inputs::{PROPERTY_STATUSES, PROPERTY_TYPES, PropertyStatus, PropertyType};
pub use routes::PropertyResource;
pub use store::{Dialect, PropertyStore};
