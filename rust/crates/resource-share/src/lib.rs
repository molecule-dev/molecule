//! Resource ACL grants and explicitly governed public share links.

mod model;
mod routes;
mod store;

pub use model::{Grant, Link, LinkInput, Paginated, Principal, Role, Share, ShareQuery, Update};
pub use routes::{ShareAccessPolicy, ShareRoutes};
pub use store::{ShareStore, generate_slug};
