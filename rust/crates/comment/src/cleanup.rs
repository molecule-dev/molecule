use molecule_api::database::SqlDialect;
use molecule_api::database::migration::{MigrationError, MigrationPlan};

/// Standard parent tables whose deletion must clean up the associated comment threads.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CommentParents {
    Users,
    UsersAndArticles,
    /// The articles table has an author foreign key that cascades user deletions.
    UsersAndCascadingArticles,
}

/// Install cleanup with the active migrator after the comment and selected parent tables exist.
pub fn parent_cleanup_migrations(
    dialect: SqlDialect,
    parents: CommentParents,
) -> Result<MigrationPlan, MigrationError> {
    let (users, articles) = match dialect {
        SqlDialect::Sqlite => (
            include_str!("../../../../packages/api/resources/comment/sql/sqlite/user.sql"),
            include_str!("../../../../packages/api/resources/comment/sql/sqlite/article.sql"),
        ),
        SqlDialect::Postgres | SqlDialect::DuckDb => (
            include_str!("cleanup_postgres_users.sql"),
            include_str!("../../../../packages/api/resources/comment/sql/postgresql/article.sql"),
        ),
        SqlDialect::Mysql => (
            include_str!("../../../../packages/api/resources/comment/sql/mysql/user.sql"),
            include_str!("../../../../packages/api/resources/comment/sql/mysql/article.sql"),
        ),
    };
    let cascade = include_str!(
        "../../../../packages/api/resources/comment/sql/mysql/user-article-cascade.sql"
    );
    let migrations = std::iter::once(("001-deleted-users.sql", users))
        .chain((parents != CommentParents::Users).then_some(("002-deleted-articles.sql", articles)))
        .chain(
            (dialect == SqlDialect::Mysql && parents == CommentParents::UsersAndCascadingArticles)
                .then_some(("003-cascading-articles.sql", cascade)),
        );
    MigrationPlan::embedded("molecule-comments-parent-cleanup", migrations)
}
