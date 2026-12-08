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
