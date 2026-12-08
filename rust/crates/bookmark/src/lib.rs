//! User-owned bookmarks with optional folders.

mod routes;
mod store;

pub use routes::Bookmarks;
pub use store::{Bookmark, BookmarkPage, BookmarkQuery, BookmarkStore};
