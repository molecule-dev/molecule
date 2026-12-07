//! Threaded comments with stable numbering and policy-scoped access.

mod routes;
mod store;

pub use routes::CommentResource;
pub use store::{Author, Comment, CommentAuthor, CommentError, Comments, Paginated, Target};
