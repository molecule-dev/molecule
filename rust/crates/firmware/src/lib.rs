//! Owner-scoped firmware artifacts and authenticated device rollout reporting.

mod model;
mod routes;
mod store;

pub use model::{
    Artifact, ArtifactStatus, CreateArtifact, CreateRollout, DeviceIdentity, DeviceReport, Rollout,
    RolloutStatus, RolloutStrategy, TaskStatus, UpdateArtifact,
};
pub use routes::{DeviceAuthorization, FirmwareRoutes};
pub use store::{Firmware, RolloutError};

/// Whether a string is a syntactically valid canonical UUID matching `@molecule/api-resource-firmware`'s `isUuid`.
pub fn is_uuid(value: &str) -> bool {
    uuid::Uuid::try_parse(value).is_ok()
        && value.len() == 36
        && value.as_bytes()[8] == b'-'
        && value.as_bytes()[13] == b'-'
        && value.as_bytes()[18] == b'-'
        && value.as_bytes()[23] == b'-'
}
