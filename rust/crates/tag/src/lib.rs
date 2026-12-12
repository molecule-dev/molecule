//! Global tags and host-authorized resource associations.

mod routes;
mod store;

pub use routes::{TagResource, TrustedTagClaims};
pub use store::{Dialect, TagStore};

use async_trait::async_trait;
use molecule_api::bond::Category;
use uuid::Uuid;

pub const OWNERSHIP: Category<dyn TagOwnership> = Category::new("tag-ownership");

/// Install this only for parent resource types whose associations are published
/// by the public tag index.
#[async_trait]
pub trait TagOwnership: Send + Sync {
    async fn can_write(&self, resource: Uuid, user: Uuid) -> bool;
}
