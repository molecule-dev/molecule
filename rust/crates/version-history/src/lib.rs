//! Append-only snapshots and owner-authorized version history routes.

mod model;
mod routes;
mod store;

pub use model::{
    CreateVersion, Version, VersionChanges, VersionDiff, VersionFieldChange, VersionPage,
    diff_snapshots, json_equal,
};
pub use routes::{
    DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, MAX_REASON_CHARS, OWNER_RESOLVER,
    TrustedVersionHistoryAdmin, VERSION_HISTORY_ADMIN_PERMISSION,
    VERSION_HISTORY_PERMISSION_ACTION, VERSION_HISTORY_PERMISSION_RESOURCE, VersionHistoryRoutes,
    VersionHistorySession, VersionOwnerContext, VersionOwnershipResolver,
    clear_ownership_resolvers, get_ownership_resolver, is_version_history_admin,
    register_ownership_resolver, unregister_ownership_resolver,
};
pub use store::Versions;
