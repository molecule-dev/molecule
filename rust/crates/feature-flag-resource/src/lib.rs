//! Owner-scoped flag administration and targeting rules.

mod model;
mod routes;
mod store;

pub use model::{
    CreateFlag, CreateRule, Flag, FlagPage, FlagQuery, FlagState, FlagType, PatchFlag, Rule,
};
pub use routes::FeatureFlagResource;
pub use store::FeatureFlags;
