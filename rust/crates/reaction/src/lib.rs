//! Polymorphic reactions with policy-scoped reads and owner-scoped mutations.

mod routes;
mod store;

pub use routes::ReactionResource;
pub use store::{DEFAULT_REACTION_TYPES, Reaction, ReactionError, ReactionSummary, Reactions};
