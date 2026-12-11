//! Public forum threads with authenticated replies and transactional vote counters.

mod model;
mod routes;
mod store;

pub const SCHEMA_SQL: &str = include_str!("schema.sql");

pub use model::{
    CreateReply, CreateThread, ForumReply, ForumThread, ForumVote, Listing, Score, Sort, Status,
    THREAD_STATUSES, Target, UpdateThread, Vote,
};
pub use routes::{ForumModerator, ForumRoutes};
pub use store::Forum;
