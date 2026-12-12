//! Owner-scoped trash, reversible snapshots, and retention operations.

mod model;
mod routes;
mod store;

pub use model::{RestoreResult, TrashFilter, TrashItem, TrashPage, TrashedItem};
pub use routes::{
    TRASH_ADMIN_PERMISSION, TRASH_PERMISSION_ACTION, TRASH_PERMISSION_RESOURCE, TrashRoutes,
    TrustedTrashAdmin, is_trash_admin,
};
pub use store::{RESTORE_CALLBACK, RestoreCallback, Trash};
