//! Resource ACL grants and explicitly governed public share links.

mod model;
mod routes;
mod store;

pub use model::{
    Grant, Link, LinkInput, Paginated, Principal, Role, SHARE_ROLES, Share, ShareQuery, Update,
};
pub use routes::{ShareAccessPolicy, ShareRoutes};
pub use store::{ShareError, ShareStore, generate_slug, is_expired};
