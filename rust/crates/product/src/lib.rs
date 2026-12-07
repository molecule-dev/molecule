//! Public product information and operator-only catalog mutations.

mod routes;
mod store;

pub use routes::{Products, TrustedProductClaims};
pub use store::{Dialect, ProductStore};
