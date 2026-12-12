//! Polymorphic follow relationships and owner-scoped management routes.

mod routes;
mod store;

pub use routes::FollowResource;
pub use store::{Follow, FollowPage, Follows};
