//! Draft-aware articles, ordered tags, and attachment access policies.

mod model;
mod queries;
mod routes;
mod search;
mod store;

use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    data_store::DataStore,
    database::DatabaseError,
    resource::{PARENT_ACCESS, ParentAction, ParentContext, ParentPolicy},
};

pub use model::{
    Article, ArticleInputError, ArticlePage, AuthorChange, ListArticles, NewArticle, PreserveSlug,
    PublicAuthor, Status, StatusFilter, TagCount, UpdateArticle,
};
pub use routes::{ArticleRoutes, Articles};
pub use store::{ArticlesStore, Dialect};

pub const RESOURCE_TYPE: &str = "article";
pub const SEARCH_INDEX: &str = "articles";
pub const FAVORITE_REACTION: &str = "favorite";
pub const RESERVED_ARTICLE_SLUGS: [&str; 2] = ["feed", "tags"];
pub const MAX_ARTICLES_PAGE: u32 = 100;

pub fn register_article_resource_access(registry: &Registry, force: bool) {
    let policy: Arc<dyn ParentPolicy> = Arc::new(ArticleAccess);
    for kind in [RESOURCE_TYPE, "articles"] {
        if force || registry.get_named(PARENT_ACCESS, kind).is_none() {
            registry.bond_named(PARENT_ACCESS, kind, policy.clone());
        }
    }
}

/// Evaluate parent-resource visibility/moderation policy for an article by UUID or slug.
pub async fn check_article_resource_access(
    parent: ParentContext<'_>,
    data: &DataStore<'_>,
) -> Result<bool, DatabaseError> {
    let by_id = match parent.resource_id.parse() {
        Ok(id) => store::find_id(data, id).await?,
        Err(_) => None,
    };
    let row = match by_id {
        Some(row) => Some(row),
        None => store::find_slug(data, parent.resource_id).await?,
    };
    Ok(row.is_some_and(|row| match parent.action {
        ParentAction::Read => row.visible_to(parent.viewer),
        ParentAction::Create => row.status == Status::Published,
        ParentAction::Moderate => parent.viewer == Some(row.author_id),
    }))
}

struct ArticleAccess;

#[async_trait]
impl ParentPolicy for ArticleAccess {
    async fn allows(
        &self,
        parent: ParentContext<'_>,
        data: &DataStore<'_>,
    ) -> Result<bool, DatabaseError> {
        check_article_resource_access(parent, data).await
    }
}
