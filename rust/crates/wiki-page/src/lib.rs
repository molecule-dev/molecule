//! Space-scoped wiki pages and transactional hierarchy edits.

mod model;
mod routes;
mod store;
mod validation;

pub use model::{Breadcrumb, Create, Filter, Page, Space, Update};
pub use routes::WikiRoutes;
pub use store::{WikiError, WikiPages};
pub use validation::{is_valid_slug, slugify};
