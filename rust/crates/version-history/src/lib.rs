//! Append-only snapshots and owner-authorized version history routes.

mod model;
mod routes;
mod store;

pub use model::{
    CreateVersion, Version, VersionChanges, VersionDiff, VersionFieldChange, VersionPage,
    diff_snapshots, json_equal,
};
pub use routes::{
    OWNER_RESOLVER, TrustedVersionHistoryAdmin, VersionHistoryRoutes, VersionOwnerContext,
    VersionOwnershipResolver,
};
pub use store::Versions;
