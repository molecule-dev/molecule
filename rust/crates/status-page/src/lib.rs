//! Public service status and incident history with permission-gated operator writes.

mod routes;
mod store;
mod types;

pub use routes::{MANAGE_STATUS, STATUS_ACTION, STATUS_RESOURCE, StatusPage, TrustedStatusClaims};
pub use store::StatusStore;
pub use types::{
    IncidentInput, IncidentPatch, IncidentSeverity, IncidentStatus, ProbeMethod, ServiceInput,
    ServicePatch,
};
