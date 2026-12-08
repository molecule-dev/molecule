//! Owner-scoped trash, reversible snapshots, and retention operations.

mod model;
mod routes;
mod store;

pub use model::{RestoreResult, TrashFilter, TrashItem, TrashPage, TrashedItem};
pub use routes::{TrashRoutes, TrustedTrashAdmin};
pub use store::{RESTORE_CALLBACK, RestoreCallback, Trash};
