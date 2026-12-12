use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::bond::Registry;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
    migration::{CREATED_AT, UPDATED_AT, UUID_ID, ensure_postgres_defaults},
    with_transaction,
};
use molecule_api::search::Document;
use molecule_api_utilities::slug::{UniqueError, UniqueOptions, unique_slug};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::model::{
    Article, AuthorChange, Fields, NewArticle, PreserveSlug, PublicAuthor, Status, UpdateArticle,
    iso,
};
use crate::{
    FAVORITE_REACTION, RESERVED_ARTICLE_SLUGS, RESOURCE_TYPE, SEARCH_INDEX, search::ArticleSearch,
};

const SCHEMA: &str = r#"CREATE TABLE IF NOT EXISTS articles (
    id UUID PRIMARY KEY NOT NULL, slug VARCHAR(255) NOT NULL UNIQUE,
    title VARCHAR(300) NOT NULL, description TEXT NOT NULL DEFAULT '', body TEXT NOT NULL,
    "tagList" TEXT NOT NULL DEFAULT '[]', "authorId" UUID NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
    "publishedAt" TIMESTAMPTZ, metadata TEXT NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
)"#;
const TAGS: &str = r#"CREATE TABLE IF NOT EXISTS article_tags (
    id UUID PRIMARY KEY NOT NULL, "articleId" UUID NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    tag VARCHAR(100) NOT NULL, position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
    "createdAt" TIMESTAMPTZ NOT NULL, UNIQUE ("articleId", tag)
)"#;
const INDEXES: [&str; 4] = [
    r#"CREATE INDEX IF NOT EXISTS idx_articles_author ON articles ("authorId", "updatedAt" DESC)"#,
    r#"CREATE INDEX IF NOT EXISTS idx_articles_status_published ON articles (status, "publishedAt" DESC, "createdAt" DESC)"#,
    r#"CREATE INDEX IF NOT EXISTS idx_articles_created ON articles ("createdAt")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_article_tags_tag_article ON article_tags (tag, "articleId")"#,
];
const UPGRADES: [(&str, &str, &str); 4] = [
    (
        "articles",
        "status",
        "VARCHAR(20) NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'published'))",
    ),
    ("articles", "publishedAt", "TIMESTAMPTZ"),
    ("articles", "metadata", "TEXT NOT NULL DEFAULT '{}'"),
    (
        "article_tags",
        "position",
        "INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0)",
    ),
];
const ARTICLE: &str = RESOURCE_TYPE;
const FAVORITE: &str = FAVORITE_REACTION;
const WRITE_ATTEMPTS: u8 = 12;

#[derive(Clone, Copy, Debug)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone)]
pub struct ArticlesStore {
    pub(crate) database: Arc<dyn Database>,
    pub(crate) dialect: Dialect,
    pub(crate) search: Option<Arc<ArticleSearch>>,
    last_created_millis: Arc<AtomicI64>,
}

impl ArticlesStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema("articles").await?;
        transaction.query(SCHEMA, &[]).await?;
        transaction.query(TAGS, &[]).await?;
        for (table, column, definition) in UPGRADES {
            match dialect {
                Dialect::Postgres => {
                    let sql = format!(
                        r#"ALTER TABLE "{table}" ADD COLUMN IF NOT EXISTS "{column}" {definition}"#
                    );
                    transaction.query(&sql, &[]).await?;
                }
                Dialect::Sqlite => {
                    let sql =
                        format!("SELECT name FROM pragma_table_info('{table}') WHERE name = $1");
                    if transaction
                        .query(&sql, &[Parameter::Text(column)])
                        .await?
                        .rows
                        .is_empty()
                    {
                        let sql =
                            format!(r#"ALTER TABLE "{table}" ADD COLUMN "{column}" {definition}"#);
                        transaction.query(&sql, &[]).await?;
                    }
                }
            }
        }
        for statement in INDEXES {
            transaction.query(statement, &[]).await?;
        }
        ensure_postgres_defaults(
            transaction.as_mut(),
            &[
                ("articles", &[UUID_ID, CREATED_AT, UPDATED_AT]),
                ("article_tags", &[UUID_ID, CREATED_AT]),
            ],
        )
        .await?;
        transaction.commit().await?;
        Ok(Self {
            database,
            dialect,
            search: None,
            last_created_millis: Arc::new(AtomicI64::new(0)),
        })
    }

    /// Use the application's search bond with an explicitly named index.
    pub fn with_search_index(mut self, registry: Arc<Registry>, index: impl Into<String>) -> Self {
        self.search = Some(Arc::new(ArticleSearch::new(registry, index.into())));
        self
    }

    pub(crate) fn with_default_search(self, registry: Arc<Registry>) -> Self {
        if self.search.is_some() {
            self
        } else {
            self.with_search_index(registry, SEARCH_INDEX)
        }
    }

    pub async fn unique_slug(
        &self,
        title: &str,
        exclude: Option<Uuid>,
    ) -> Result<String, DatabaseError> {
        unique_slug(
            title,
            &UniqueOptions {
                fallback: "article",
                ..UniqueOptions::default()
            },
            |candidate| {
                let candidate = candidate.to_owned();
                async move {
                    if RESERVED_ARTICLE_SLUGS.contains(&candidate.as_str()) {
                        return Ok(true);
                    }
                    Ok(find_slug(&self.data(), &candidate)
                        .await?
                        .is_some_and(|row| Some(row.id) != exclude))
                }
            },
        )
        .await
        .map_err(|error| match error {
            UniqueError::Lookup(error) => error,
            UniqueError::Exhausted => write_error(),
        })
    }

    pub async fn create(
        &self,
        author: Uuid,
        request: NewArticle,
    ) -> Result<Article, DatabaseError> {
        let Fields {
            title,
            description,
            body,
            tags,
            status,
            metadata,
            ..
        } = request.0;
        let title = title.expect("create request validated its title");
        let description = description.unwrap_or_default();
        let body = body.expect("create request validated its body");
        let tags = tags.unwrap_or_default();
        let status = status.unwrap_or_default();
        let tag_json = tags_json(&tags);
        let metadata =
            metadata.map_or_else(|| "{}".to_owned(), |map| Value::Object(map).to_string());
        for _ in 0..WRITE_ATTEMPTS {
            let slug = self.unique_slug(&title, None).await?;
            let id = Uuid::new_v4();
            let now = self.creation_stamp();
            let fields = [
                (column("id"), Parameter::Uuid(id)),
                (column("slug"), Parameter::Text(&slug)),
                (column("title"), Parameter::Text(&title)),
                (column("description"), Parameter::Text(&description)),
                (column("body"), Parameter::Text(&body)),
                (column("tagList"), Parameter::Text(&tag_json)),
                (column("authorId"), Parameter::Uuid(author)),
                (column("status"), Parameter::Text(status.as_str())),
                (column("publishedAt"), publication_date(status, now)),
                (column("metadata"), Parameter::Text(&metadata)),
                (column("createdAt"), Parameter::Timestamp(now)),
                (column("updatedAt"), Parameter::Timestamp(now)),
            ];
            let tags_ref = &tags;
            let created = with_transaction(self.database.as_ref(), |transaction| {
                let fields = fields.map(|(key, value)| (key, OwnedParameter::new(value)));
                let tags = tags_ref.to_owned();
                Box::pin(async move {
                    let fields = fields
                        .iter()
                        .map(|(key, value)| (key.clone(), value.borrow()))
                        .collect::<Vec<_>>();
                    let data = DataStore::in_transaction(transaction);
                    let row = data
                        .create(&column("articles"), &fields, &[column("slug")])
                        .await?;
                    if row.is_some() {
                        write_tags(&data, id, &tags, now).await?;
                    }
                    row.map(Stored::parse).transpose()
                })
            })
            .await?;
            if let Some(created) = created {
                if let Some(search) = &self.search {
                    search.sync(self, created.id).await?;
                }
                return self.hydrate_one(created, Some(author)).await;
            }
        }
        Err(write_error())
    }

    pub async fn read(
        &self,
        slug: &str,
        viewer: Option<Uuid>,
    ) -> Result<Option<Article>, DatabaseError> {
        match find_slug(&self.data(), slug).await? {
            Some(row) if row.visible_to(viewer) => self.hydrate_one(row, viewer).await.map(Some),
            _ => Ok(None),
        }
    }

    pub async fn read_by_id(
        &self,
        id: Uuid,
        viewer: Option<Uuid>,
    ) -> Result<Option<Article>, DatabaseError> {
        match find_id(&self.data(), id).await? {
            Some(row) if row.visible_to(viewer) => self.hydrate_one(row, viewer).await.map(Some),
            _ => Ok(None),
        }
    }

    pub async fn update(
        &self,
        slug: &str,
        author: Uuid,
        request: UpdateArticle,
    ) -> Result<AuthorChange<Article>, DatabaseError> {
        let Fields {
            title,
            description,
            body,
            tags,
            status,
            preserve_slug,
            metadata,
        } = request.0;
        let tag_json = tags.as_ref().map(|tags| tags_json(tags));
        let metadata = metadata.map(|map| Value::Object(map).to_string());
        for _ in 0..WRITE_ATTEMPTS {
            let lookup = self.database.query(
                r#"SELECT *, CAST("updatedAt" AS TEXT) AS "writeVersion" FROM articles WHERE slug = $1"#,
                &[Parameter::Text(slug)],
            ).await?.rows.into_iter().next();
            let Some(mut row) = lookup else {
                return Ok(AuthorChange::NotFound);
            };
            let version = text(&mut row, "writeVersion")?;
            let current = match permission(Some(Stored::parse(row)?), author) {
                AuthorChange::Changed(current) => current,
                AuthorChange::NotFound => return Ok(AuthorChange::NotFound),
                AuthorChange::Forbidden => return Ok(AuthorChange::Forbidden),
            };
            let now = DateTime::from_timestamp_millis(Utc::now().timestamp_millis())
                .expect("current time fits the database timestamp")
                .max(current.updated_at + TimeDelta::milliseconds(1));
            let keep_slug = preserve_slug == PreserveSlug::Always
                || preserve_slug == PreserveSlug::Published
                    && (current.status == Status::Published || current.published_at.is_some());
            let mut fields = vec![(column("updatedAt"), OwnedParameter::Timestamp(now))];
            if let Some(title) = title.as_ref().filter(|title| **title != current.title) {
                if !keep_slug {
                    let slug = self.unique_slug(title, Some(current.id)).await?;
                    fields.push((column("slug"), OwnedParameter::Text(slug)));
                }
                fields.push((column("title"), OwnedParameter::Text(title.clone())));
            }
            for (key, value) in [
                ("description", &description),
                ("body", &body),
                ("tagList", &tag_json),
                ("metadata", &metadata),
            ] {
                if let Some(value) = value {
                    fields.push((column(key), OwnedParameter::Text(value.clone())));
                }
            }
            if let Some(status) = status.filter(|status| *status != current.status) {
                fields.push((
                    column("status"),
                    OwnedParameter::Text(status.as_str().to_owned()),
                ));
                fields.push((
                    column("publishedAt"),
                    OwnedParameter::new(publication_date(status, now)),
                ));
            }
            let tags = tags.clone();
            let result = with_transaction(self.database.as_ref(), |transaction| {
                Box::pin(async move {
                    let row = {
                        let mut sql = String::from("UPDATE articles SET ");
                        let mut values = Vec::with_capacity(fields.len() + 2);
                        for (index, (key, value)) in fields.iter().enumerate() {
                            if index > 0 {
                                sql.push_str(", ");
                            }
                            values.push(value.borrow());
                            write!(sql, "{key} = ${}", values.len())
                                .expect("writing SQL cannot fail");
                        }
                        write!(
                            sql,
                            r#" WHERE id = ${} AND CAST("updatedAt" AS TEXT) = ${} RETURNING *"#,
                            values.len() + 1,
                            values.len() + 2
                        )
                        .expect("writing SQL cannot fail");
                        values.push(Parameter::Uuid(current.id));
                        values.push(Parameter::Text(&version));
                        transaction
                            .query(&sql, &values)
                            .await?
                            .rows
                            .into_iter()
                            .next()
                    };
                    if let (Some(_), Some(tags)) = (&row, tags) {
                        write_tags(
                            &DataStore::in_transaction(transaction),
                            current.id,
                            &tags,
                            now,
                        )
                        .await?;
                    }
                    row.map(Stored::parse).transpose()
                })
            })
            .await;
            match result {
                Ok(Some(row)) => {
                    if let Some(search) = &self.search {
                        search.sync(self, row.id).await?;
                    }
                    return self
                        .hydrate_one(row, Some(author))
                        .await
                        .map(AuthorChange::Changed);
                }
                Ok(None) => continue,
                Err(error) if error.kind() == ErrorKind::UniqueViolation => continue,
                Err(error) => return Err(error),
            }
        }
        Err(write_error())
    }

    pub async fn delete(
        &self,
        slug: &str,
        author: Uuid,
    ) -> Result<AuthorChange<()>, DatabaseError> {
        let current = match permission(find_slug(&self.data(), slug).await?, author) {
            AuthorChange::Changed(current) => current,
            AuthorChange::NotFound => return Ok(AuthorChange::NotFound),
            AuthorChange::Forbidden => return Ok(AuthorChange::Forbidden),
        };
        let (comments, reactions) =
            tokio::try_join!(self.has_table("comments"), self.has_table("reactions"))?;
        let slug = slug.to_owned();
        let id = current.id;
        let deleted = with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let data = DataStore::in_transaction(transaction);
                let removed = data
                    .delete_where(
                        &column("articles"),
                        &[
                            equals("id", Parameter::Uuid(current.id)),
                            equals("slug", Parameter::Text(&slug)),
                            equals("authorId", Parameter::Uuid(author)),
                        ],
                    )
                    .await?;
                if removed.is_empty() {
                    return Ok::<_, DatabaseError>(AuthorChange::NotFound);
                }
                data.delete_where(
                    &column("article_tags"),
                    &[equals("articleId", Parameter::Uuid(current.id))],
                )
                .await?;
                let id = current.id.to_string();
                let filters = resource_filters(&id);
                for table in [
                    comments.then_some("comments"),
                    reactions.then_some("reactions"),
                ]
                .into_iter()
                .flatten()
                {
                    data.delete_where(&column(table), &filters).await?;
                }
                Ok(AuthorChange::Changed(()))
            })
        })
        .await?;
        if matches!(deleted, AuthorChange::Changed(()))
            && let Some(search) = &self.search
        {
            search.sync(self, id).await?;
        }
        Ok(deleted)
    }

    pub async fn set_favorite(
        &self,
        slug: &str,
        viewer: Uuid,
        enabled: bool,
    ) -> Result<Option<Article>, DatabaseError> {
        let slug = slug.to_owned();
        let row = with_transaction(self.database.as_ref(), |transaction| Box::pin(async move {
            // Serialize the favorite with draft transitions and deletes. SQLite takes
            // its write reservation before any read, and PostgreSQL takes the row lock.
            let row = transaction.query(
                r#"UPDATE articles SET status = status WHERE slug = $1 AND status = 'published' RETURNING *"#,
                &[Parameter::Text(&slug)],
            ).await?.rows.into_iter().next();
            let Some(row) = row else { return Ok::<_, DatabaseError>(None) };
            let row = Stored::parse(row)?;
            let id = row.id.to_string();
            let data = DataStore::in_transaction(transaction);
            let table = column("reactions");
            if enabled {
                let now = Utc::now();
                data.create(&table, &[
                    (column("id"), Parameter::Uuid(Uuid::new_v4())),
                    (column("userId"), Parameter::Uuid(viewer)),
                    (column("resourceType"), Parameter::Text(ARTICLE)),
                    (column("resourceId"), Parameter::Text(&id)),
                    (column("type"), Parameter::Text(FAVORITE)),
                    (column("createdAt"), Parameter::Timestamp(now)),
                    (column("updatedAt"), Parameter::Timestamp(now)),
                ], &[column("resourceType"), column("resourceId"), column("userId"), column("type")]).await?;
            } else {
                let [kind, resource] = resource_filters(&id);
                data.delete_where(&table, &[kind, resource,
                    equals("userId", Parameter::Uuid(viewer)),
                    equals("type", Parameter::Text(FAVORITE)),
                ]).await?;
            }
            Ok(Some(row))
        })).await?;
        match row {
            Some(row) => self.hydrate_one(row, Some(viewer)).await.map(Some),
            None => Ok(None),
        }
    }

    pub(crate) async fn has_table(&self, table: &str) -> Result<bool, DatabaseError> {
        let sql = match self.dialect {
            Dialect::Sqlite => "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = $1",
            Dialect::Postgres => {
                "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1"
            }
        };
        Ok(!self
            .database
            .query(sql, &[Parameter::Text(table)])
            .await?
            .rows
            .is_empty())
    }

    pub(crate) fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }

    fn creation_stamp(&self) -> DateTime<Utc> {
        let now = Utc::now().timestamp_millis();
        let mut previous = self.last_created_millis.load(Ordering::Relaxed);
        loop {
            let stamp = now.max(previous + 1);
            match self.last_created_millis.compare_exchange_weak(
                previous,
                stamp,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => {
                    return DateTime::from_timestamp_millis(stamp)
                        .expect("current time fits the database timestamp");
                }
                Err(latest) => previous = latest,
            }
        }
    }

    pub(crate) async fn hydrate(
        &self,
        rows: Vec<Stored>,
        viewer: Option<Uuid>,
    ) -> Result<Vec<Article>, DatabaseError> {
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let (favorites, authors) =
            tokio::try_join!(self.favorites(&rows, viewer), self.authors(&rows))?;
        Ok(rows
            .into_iter()
            .map(|row| {
                let (favorites_count, favorited) = favorites
                    .get(&row.id.to_string())
                    .copied()
                    .unwrap_or_default();
                let author = authors.get(&row.author_id).cloned();
                let published_at = (row.status == Status::Published)
                    .then(|| iso(row.published_at.unwrap_or(row.created_at)));
                Article {
                    id: row.id,
                    slug: row.slug,
                    title: row.title,
                    description: row.description,
                    body: row.body,
                    tag_list: row.tags,
                    author_id: row.author_id,
                    status: row.status,
                    published_at,
                    metadata: row.metadata,
                    created_at: iso(row.created_at),
                    updated_at: iso(row.updated_at),
                    favorites_count,
                    favorited,
                    author,
                }
            })
            .collect())
    }

    async fn hydrate_one(
        &self,
        row: Stored,
        viewer: Option<Uuid>,
    ) -> Result<Article, DatabaseError> {
        self.hydrate(vec![row], viewer)
            .await?
            .pop()
            .ok_or_else(decode_error)
    }

    async fn favorites(
        &self,
        rows: &[Stored],
        viewer: Option<Uuid>,
    ) -> Result<BTreeMap<String, (u64, bool)>, DatabaseError> {
        if !self.has_table("reactions").await? {
            return Ok(BTreeMap::new());
        }
        let ids: Vec<_> = rows.iter().map(|row| row.id.to_string()).collect();
        let ids: Vec<_> = ids.iter().map(|id| Parameter::Text(id)).collect();
        let data = self.data();
        let found = data
            .find_all(
                &column("reactions"),
                &[
                    equals("resourceType", Parameter::Text(ARTICLE)),
                    equals("type", Parameter::Text(FAVORITE)),
                    Filter {
                        column: column("resourceId"),
                        comparison: Comparison::In(&ids),
                    },
                ],
                &[],
            )
            .await?;
        let mut result: BTreeMap<String, (u64, bool)> = BTreeMap::new();
        for mut row in found {
            let favorite = result.entry(text(&mut row, "resourceId")?).or_default();
            favorite.0 += 1;
            favorite.1 |= viewer == Some(uuid(&mut row, "userId")?);
        }
        Ok(result)
    }

    async fn table_columns(&self, table: &str) -> Result<BTreeSet<String>, DatabaseError> {
        let (sql, column_key) = match self.dialect {
            Dialect::Sqlite => (
                format!("SELECT name FROM pragma_table_info('{table}')"),
                "name",
            ),
            Dialect::Postgres => (
                "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1".to_owned(),
                "column_name",
            ),
        };
        let result = match self.dialect {
            Dialect::Sqlite => self.database.query(&sql, &[]).await?,
            Dialect::Postgres => self.database.query(&sql, &[Parameter::Text(table)]).await?,
        };
        Ok(result
            .rows
            .into_iter()
            .filter_map(|mut row| optional_text(&mut row, column_key))
            .collect())
    }

    async fn authors(
        &self,
        rows: &[Stored],
    ) -> Result<BTreeMap<Uuid, PublicAuthor>, DatabaseError> {
        if !self.has_table("users").await? {
            return Ok(BTreeMap::new());
        }
        let available = self.table_columns("users").await?;
        if !available.contains("id") {
            return Ok(BTreeMap::new());
        }
        let selected: Vec<&str> = ["id", "username", "name", "bio", "avatar"]
            .into_iter()
            .filter(|col| available.contains(*col))
            .collect();
        let ids = rows
            .iter()
            .map(|row| row.author_id.to_string())
            .collect::<BTreeSet<_>>();
        let params: Vec<_> = ids.iter().map(|id| Parameter::Text(id)).collect();
        let slots = (1..=params.len())
            .map(|index| format!("${index}"))
            .collect::<Vec<_>>()
            .join(",");
        let columns = selected.join(", ");
        let sql = format!("SELECT {columns} FROM users WHERE CAST(id AS TEXT) IN ({slots})");
        self.database
            .query(&sql, &params)
            .await?
            .rows
            .into_iter()
            .map(|mut row| {
                let id = uuid(&mut row, "id")?;
                Ok((
                    id,
                    PublicAuthor {
                        id,
                        username: optional_text(&mut row, "username"),
                        name: optional_text(&mut row, "name"),
                        bio: optional_text(&mut row, "bio"),
                        avatar: optional_text(&mut row, "avatar"),
                    },
                ))
            })
            .collect()
    }
}

enum OwnedParameter {
    Text(String),
    Timestamp(DateTime<Utc>),
    Uuid(Uuid),
    Null(ParameterType),
}

impl OwnedParameter {
    fn new(value: Parameter<'_>) -> Self {
        match value {
            Parameter::Text(text) => Self::Text(text.to_owned()),
            Parameter::Timestamp(value) => Self::Timestamp(value),
            Parameter::Uuid(value) => Self::Uuid(value),
            Parameter::Null(kind) => Self::Null(kind),
            _ => unreachable!(
                "article write fields only use text, timestamps, identifiers, and null"
            ),
        }
    }

    fn borrow(&self) -> Parameter<'_> {
        match self {
            Self::Text(text) => Parameter::Text(text),
            Self::Timestamp(time) => Parameter::Timestamp(*time),
            Self::Uuid(id) => Parameter::Uuid(*id),
            Self::Null(kind) => Parameter::Null(*kind),
        }
    }
}

pub(crate) struct Stored {
    pub id: Uuid,
    slug: String,
    title: String,
    description: String,
    body: String,
    tags: Vec<String>,
    pub author_id: Uuid,
    pub status: Status,
    published_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    metadata: Option<Map<String, Value>>,
}

impl Stored {
    pub(crate) fn search_document(&self) -> Document {
        [
            ("title".into(), json!(self.title)),
            ("description".into(), json!(self.description)),
            ("body".into(), json!(self.body)),
            ("tagList".into(), json!(self.tags)),
        ]
        .into_iter()
        .collect()
    }
}

impl Stored {
    pub fn parse(mut row: Row) -> Result<Self, DatabaseError> {
        let status = if optional_text(&mut row, "status").as_deref() == Some("draft") {
            Status::Draft
        } else {
            Status::Published
        };
        let tags = optional_text(&mut row, "tagList")
            .and_then(|value| serde_json::from_str::<Vec<Value>>(&value).ok())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|tag| tag.as_str().map(str::to_owned))
            .collect();
        let metadata = optional_text(&mut row, "metadata")
            .and_then(|value| serde_json::from_str::<Map<String, Value>>(&value).ok())
            .filter(|metadata| !metadata.is_empty());
        let published_at = optional_text(&mut row, "publishedAt")
            .map(parse_stamp)
            .transpose()?;
        Ok(Self {
            id: uuid(&mut row, "id")?,
            slug: text(&mut row, "slug")?,
            title: text(&mut row, "title")?,
            description: optional_text(&mut row, "description").unwrap_or_default(),
            body: text(&mut row, "body")?,
            tags,
            author_id: uuid(&mut row, "authorId")?,
            status,
            published_at,
            created_at: parse_stamp(text(&mut row, "createdAt")?)?,
            updated_at: parse_stamp(text(&mut row, "updatedAt")?)?,
            metadata,
        })
    }

    pub fn visible_to(&self, viewer: Option<Uuid>) -> bool {
        self.status == Status::Published || viewer == Some(self.author_id)
    }
}

fn permission(row: Option<Stored>, author: Uuid) -> AuthorChange<Stored> {
    match row {
        Some(row) if row.author_id == author => AuthorChange::Changed(row),
        Some(row) if row.status == Status::Published => AuthorChange::Forbidden,
        _ => AuthorChange::NotFound,
    }
}

pub(crate) async fn find_id(
    data: &DataStore<'_>,
    id: Uuid,
) -> Result<Option<Stored>, DatabaseError> {
    data.find_by_id(&column("articles"), Parameter::Uuid(id))
        .await?
        .map(Stored::parse)
        .transpose()
}

pub(crate) async fn find_slug(
    data: &DataStore<'_>,
    slug: &str,
) -> Result<Option<Stored>, DatabaseError> {
    data.find_one(
        &column("articles"),
        &[equals("slug", Parameter::Text(slug))],
    )
    .await?
    .map(Stored::parse)
    .transpose()
}

async fn write_tags(
    data: &DataStore<'_>,
    article: Uuid,
    tags: &[String],
    stamp: DateTime<Utc>,
) -> Result<(), DatabaseError> {
    let table = column("article_tags");
    data.delete_where(&table, &[equals("articleId", Parameter::Uuid(article))])
        .await?;
    for (position, tag) in tags.iter().enumerate() {
        data.create(
            &table,
            &[
                (column("id"), Parameter::Uuid(Uuid::new_v4())),
                (column("articleId"), Parameter::Uuid(article)),
                (column("tag"), Parameter::Text(tag)),
                (
                    column("position"),
                    Parameter::Integer(i64::try_from(position).expect("at most 20 tags")),
                ),
                (column("createdAt"), Parameter::Timestamp(stamp)),
            ],
            &[],
        )
        .await?;
    }
    Ok(())
}

fn tags_json(tags: &[String]) -> String {
    serde_json::to_string(tags).expect("string list always serializes")
}

fn publication_date(status: Status, stamp: DateTime<Utc>) -> Parameter<'static> {
    match status {
        Status::Draft => Parameter::Null(ParameterType::Timestamp),
        Status::Published => Parameter::Timestamp(stamp),
    }
}

fn resource_filters(id: &str) -> [Filter<'_>; 2] {
    [
        equals("resourceType", Parameter::Text(ARTICLE)),
        equals("resourceId", Parameter::Text(id)),
    ]
}

fn column(name: &'static str) -> Identifier {
    Identifier::new(name).expect("known column name")
}

fn equals<'a>(name: &'static str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(parameter),
    }
}

pub(crate) fn text(row: &mut Row, name: &str) -> Result<String, DatabaseError> {
    optional_text(row, name).ok_or_else(decode_error)
}

fn optional_text(row: &mut Row, name: &str) -> Option<String> {
    match row.remove(name) {
        Some(Cell::Text(value)) => Some(value),
        _ => None,
    }
}

fn uuid(row: &mut Row, name: &str) -> Result<Uuid, DatabaseError> {
    Uuid::parse_str(&text(row, name)?).map_err(|_| decode_error())
}

fn parse_stamp(value: String) -> Result<DateTime<Utc>, DatabaseError> {
    DateTime::parse_from_rfc3339(&value)
        .map(|value| value.with_timezone(&Utc))
        .map_err(|_| decode_error())
}

pub(crate) fn count(row: &mut Row) -> Result<u64, DatabaseError> {
    match row.remove("count") {
        Some(Cell::Integer(value)) => u64::try_from(value).map_err(|_| decode_error()),
        _ => Err(decode_error()),
    }
}

fn write_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Query, None, None)
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
