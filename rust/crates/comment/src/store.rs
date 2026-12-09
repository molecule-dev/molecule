use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::num::NonZeroU32;
use std::sync::Arc;

use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::bond::Registry;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, with_transaction,
};
use molecule_api::resource::{PARENT_ACCESS, ParentAccess, ParentAction, ParentContext};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const TABLE: &str = "comments";
const NUMBERS: &str = "comment_numbers";
const LOCK: &str = "comment_number_allocator";
const SCHEMA: &[&str] = &[
    r#"CREATE TABLE IF NOT EXISTS comments (
        id UUID PRIMARY KEY NOT NULL, "resourceType" VARCHAR(255) NOT NULL,
        "resourceId" VARCHAR(255) NOT NULL, "userId" UUID, "authorName" VARCHAR(120),
        "parentId" UUID REFERENCES comments (id) ON DELETE CASCADE,
        body TEXT NOT NULL, "editedAt" TIMESTAMPTZ,
        "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
    )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_comments_resource_created
        ON comments ("resourceType", "resourceId", "createdAt")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments ("parentId")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_comments_user ON comments ("userId")"#,
    r#"CREATE TABLE IF NOT EXISTS comment_numbers (
        number INT PRIMARY KEY NOT NULL CHECK (number > 0),
        "commentId" UUID NOT NULL UNIQUE REFERENCES comments (id) ON DELETE CASCADE
    )"#,
    "CREATE TABLE IF NOT EXISTS comment_number_allocator (id INT PRIMARY KEY NOT NULL CHECK (id = 1))",
    "INSERT INTO comment_number_allocator (id) VALUES (1) ON CONFLICT (id) DO NOTHING",
];

/// A comment's polymorphic attachment.
#[derive(Clone, Debug, Deserialize)]
pub struct Target {
    pub resource_type: String,
    pub resource_id: String,
}

/// The authenticated user or an explicitly enabled guest from a service caller.
pub enum Author {
    User(Uuid),
    Guest(String),
}

impl Author {
    fn parts(&self) -> Result<(Option<Uuid>, Option<&str>), CommentError> {
        match self {
            Self::User(id) => Ok((Some(*id), None)),
            Self::Guest(name) => {
                let name = name.trim();
                if !(1..=120).contains(&name.encode_utf16().count()) {
                    return Err(CommentError::InvalidInput);
                }
                Ok((None, Some(name)))
            }
        }
    }
}

/// Public fields from the authenticated user directory.
#[derive(Debug, Serialize)]
pub struct CommentAuthor {
    pub id: Uuid,
    pub username: Option<String>,
    pub name: Option<String>,
    pub bio: Option<String>,
    pub avatar: Option<String>,
}

/// One comment, optionally numbered and hydrated with a public author profile.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub number: Option<NonZeroU32>,
    pub resource_type: String,
    pub resource_id: String,
    pub user_id: Option<Uuid>,
    pub author_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<CommentAuthor>,
    pub parent_id: Option<Uuid>,
    pub body: String,
    pub edited_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl Comment {
    fn target(&self) -> Target {
        Target {
            resource_type: self.resource_type.clone(),
            resource_id: self.resource_id.clone(),
        }
    }
}

/// Paged top-level or reply results with the unpaged count.
#[derive(Debug, Serialize)]
pub struct Paginated {
    pub data: Vec<Comment>,
    pub total: u64,
    pub limit: NonZeroU32,
    pub offset: u32,
}

/// A public validation failure, inaccessible attachment, or database error.
#[derive(Debug)]
pub enum CommentError {
    InvalidInput,
    NotFound,
    Forbidden,
    Database(DatabaseError),
}

impl CommentError {
    fn hide_forbidden(self) -> Self {
        match self {
            Self::Forbidden => Self::NotFound,
            other => other,
        }
    }
}

impl From<DatabaseError> for CommentError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl fmt::Display for CommentError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput => formatter.write_str("invalid comment input"),
            Self::NotFound => formatter.write_str("comment or attachment unavailable to viewer"),
            Self::Forbidden => formatter.write_str("this viewer cannot mutate the comment"),
            Self::Database(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for CommentError {}

/// Application comment store sharing the attachment policy registry.
pub struct Comments {
    database: Arc<dyn Database>,
    data: DataStore<'static>,
    registry: Arc<Registry>,
    public_profiles: bool,
}

impl Comments {
    /// Create or open the portable SQLite and PostgreSQL comment tables.
    pub async fn open(
        database: Arc<dyn Database>,
        registry: Arc<Registry>,
    ) -> Result<Self, DatabaseError> {
        for statement in SCHEMA {
            database.query(statement, &[]).await?;
        }
        Ok(Self {
            data: DataStore::new(database.clone()),
            database,
            registry,
            public_profiles: false,
        })
    }

    /// Hydrate comments with the public projection of the colocated user resource.
    pub fn with_public_profiles(mut self) -> Self {
        self.public_profiles = true;
        self
    }

    /// Atomically check the attachment, create the comment, and allocate its number.
    pub async fn create(
        &self,
        target: Target,
        author: Author,
        body: String,
        parent_id: Option<Uuid>,
    ) -> Result<Comment, CommentError> {
        let body = checked_body(&body)?.to_owned();
        let registry = self.registry.clone();
        let mut comment =
            with_transaction::<_, CommentError>(self.database.as_ref(), |transaction| {
                Box::pin(async move {
                    let store = DataStore::in_transaction(transaction);
                    let (user, guest) = author.parts()?;
                    lock_numbers(&store).await?;
                    authorize(&registry, &store, &target, user, ParentAction::Create).await?;
                    if let Some(parent_id) = parent_id {
                        let mut filters = Vec::from(target.filters());
                        filters.push(equal("id", Parameter::Uuid(parent_id)));
                        if store.find_one(&name(TABLE), &filters).await?.is_none() {
                            return Err(CommentError::NotFound);
                        }
                    }
                    let now = Utc::now();
                    let id = Uuid::new_v4();
                    let fields = [
                        (name("id"), Parameter::Uuid(id)),
                        (name("resourceType"), Parameter::Text(&target.resource_type)),
                        (name("resourceId"), Parameter::Text(&target.resource_id)),
                        (name("userId"), uuid_parameter(user)),
                        (
                            name("authorName"),
                            guest.map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                        ),
                        (name("parentId"), uuid_parameter(parent_id)),
                        (name("body"), Parameter::Text(&body)),
                        (name("createdAt"), Parameter::Timestamp(now)),
                        (name("updatedAt"), Parameter::Timestamp(now)),
                    ];
                    let mut comment = decode(
                        store
                            .create(&name(TABLE), &fields, &[])
                            .await?
                            .ok_or_else(decode_error)?,
                    )?;
                    comment.number = Some(allocate_number(&store, id).await?);
                    Ok(comment)
                })
            })
            .await?;
        hydrate(
            &self.data,
            self.public_profiles,
            std::slice::from_mut(&mut comment),
        )
        .await;
        Ok(comment)
    }

    /// Read one visible comment by UUID. The single-comment HTTP contract omits the number.
    pub async fn read(&self, id: Uuid, viewer: Option<Uuid>) -> Result<Comment, CommentError> {
        let mut comment = read_comment(&self.data, id).await?;
        self.authorize(&comment.target(), viewer).await?;
        hydrate(
            &self.data,
            self.public_profiles,
            std::slice::from_mut(&mut comment),
        )
        .await;
        Ok(comment)
    }

    /// Fetch one visible comment by its stable integer identity.
    pub async fn by_number(
        &self,
        number: NonZeroU32,
        viewer: Option<Uuid>,
    ) -> Result<Comment, CommentError> {
        let row = self
            .data
            .find_one(
                &name(NUMBERS),
                &[equal("number", Parameter::Integer(i64::from(number.get())))],
            )
            .await?
            .ok_or(CommentError::NotFound)?;
        let mut comment = self.read(uuid(&row, "commentId")?, viewer).await?;
        comment.number = Some(number);
        Ok(comment)
    }

    /// Allocate a number for an existing legacy import. This trusted operation does not expose a route.
    pub async fn number_comment(&self, id: Uuid) -> Result<NonZeroU32, CommentError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let store = DataStore::in_transaction(transaction);
                lock_numbers(&store).await?;
                read_comment(&store, id).await?;
                Ok(allocate_number(&store, id).await?)
            })
        })
        .await
    }

    /// Read existing integer identities for a trusted caller without numbering legacy rows.
    pub async fn numbers_for(
        &self,
        comment_ids: &[Uuid],
    ) -> Result<BTreeMap<Uuid, NonZeroU32>, CommentError> {
        if comment_ids.is_empty() {
            return Ok(BTreeMap::new());
        }
        let ids = comment_ids
            .iter()
            .copied()
            .map(Parameter::Uuid)
            .collect::<Vec<_>>();
        let rows = self
            .data
            .project(
                &name(NUMBERS),
                &[name("commentId"), name("number")],
                &[Filter {
                    column: name("commentId"),
                    comparison: Comparison::In(&ids),
                }],
            )
            .await?;
        Ok(rows
            .iter()
            .map(|row| Ok((uuid(row, "commentId")?, number(row)?)))
            .collect::<Result<_, DatabaseError>>()?)
    }

    /// Read a bounded page of visible top-level comments.
    pub async fn list(
        &self,
        target: &Target,
        viewer: Option<Uuid>,
        page: Page,
        descending: bool,
    ) -> Result<Paginated, CommentError> {
        self.authorize(target, viewer).await?;
        let mut filters = Vec::from(target.filters());
        filters.push(Filter {
            column: name("parentId"),
            comparison: Comparison::IsNull,
        });
        self.page(&filters, page, descending).await
    }

    /// Count all visible comments on a target, including replies.
    pub async fn count(&self, target: &Target, viewer: Option<Uuid>) -> Result<u64, CommentError> {
        self.authorize(target, viewer).await?;
        Ok(self.data.count(&name(TABLE), &target.filters()).await?)
    }

    /// Read a bounded page of visible direct replies to a comment.
    pub async fn replies(
        &self,
        id: Uuid,
        viewer: Option<Uuid>,
        page: Page,
        descending: bool,
    ) -> Result<Paginated, CommentError> {
        self.replies_visible(id, viewer, page, descending, false)
            .await
    }

    pub(crate) async fn replies_visible(
        &self,
        id: Uuid,
        viewer: Option<Uuid>,
        page: Page,
        descending: bool,
        require_parent: bool,
    ) -> Result<Paginated, CommentError> {
        if require_parent || !self.registry.named(PARENT_ACCESS).is_empty() {
            let parent = read_comment(&self.data, id).await?;
            self.authorize(&parent.target(), viewer).await?;
        }
        self.page(&[equal("parentId", Parameter::Uuid(id))], page, descending)
            .await
    }

    /// Edit a visible comment owned by the authenticated user.
    pub async fn edit(&self, id: Uuid, user: Uuid, body: String) -> Result<Comment, CommentError> {
        self.edit_visible(id, user, body)
            .await
            .map_err(CommentError::hide_forbidden)
    }

    pub(crate) async fn edit_visible(
        &self,
        id: Uuid,
        user: Uuid,
        body: String,
    ) -> Result<Comment, CommentError> {
        let body = checked_body(&body)?.to_owned();
        let registry = self.registry.clone();
        let mut comment =
            with_transaction::<_, CommentError>(self.database.as_ref(), |transaction| {
                Box::pin(async move {
                    let store = DataStore::in_transaction(transaction);
                    let owner = [
                        equal("id", Parameter::Uuid(id)),
                        equal("userId", Parameter::Uuid(user)),
                    ];
                    let owns_comment = store
                        .update_count(
                            &name(TABLE),
                            &owner,
                            &[(name("userId"), Parameter::Uuid(user))],
                        )
                        .await?
                        > 0;
                    let existing = read_comment(&store, id).await?;
                    authorize(
                        &registry,
                        &store,
                        &existing.target(),
                        Some(user),
                        ParentAction::Read,
                    )
                    .await?;
                    if !owns_comment {
                        return Err(CommentError::Forbidden);
                    }
                    let now = Utc::now();
                    let prior = DateTime::parse_from_rfc3339(&existing.updated_at)
                        .map_err(|_| decode_error())?
                        .to_utc();
                    let next = prior
                        .checked_add_signed(TimeDelta::milliseconds(1))
                        .ok_or_else(decode_error)?;
                    let fields = [
                        (name("body"), Parameter::Text(&body)),
                        (name("editedAt"), Parameter::Timestamp(now)),
                        (name("updatedAt"), Parameter::Timestamp(now.max(next))),
                    ];
                    Ok(decode(
                        store
                            .update_by_id(&name(TABLE), Parameter::Uuid(id), &fields)
                            .await?
                            .ok_or(CommentError::NotFound)?,
                    )?)
                })
            })
            .await?;
        hydrate(
            &self.data,
            self.public_profiles,
            std::slice::from_mut(&mut comment),
        )
        .await;
        Ok(comment)
    }

    /// Delete a visible comment as its author or an explicitly authorized parent moderator.
    pub async fn delete(&self, id: Uuid, viewer: Uuid) -> Result<(), CommentError> {
        self.delete_visible(id, viewer)
            .await
            .map_err(CommentError::hide_forbidden)
    }

    pub(crate) async fn delete_visible(&self, id: Uuid, viewer: Uuid) -> Result<(), CommentError> {
        let registry = self.registry.clone();
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let store = DataStore::in_transaction(transaction);
                lock_numbers(&store).await?;
                let existing = read_comment(&store, id).await?;
                let target = existing.target();
                authorize(&registry, &store, &target, Some(viewer), ParentAction::Read).await?;
                if existing.user_id != Some(viewer) {
                    match ParentAccess::resolve(&registry, &target.resource_type) {
                        access @ ParentAccess::Policy(_)
                            if access
                                .allows(
                                    target.context(Some(viewer), ParentAction::Moderate),
                                    &store,
                                )
                                .await? => {}
                        _ => return Err(CommentError::Forbidden),
                    }
                }
                store
                    .delete_by_id(&name(TABLE), Parameter::Uuid(id))
                    .await?
                    .ok_or(CommentError::NotFound)?;
                Ok(())
            })
        })
        .await
    }

    async fn authorize(&self, target: &Target, viewer: Option<Uuid>) -> Result<(), CommentError> {
        authorize(
            &self.registry,
            &self.data,
            target,
            viewer,
            ParentAction::Read,
        )
        .await
    }

    async fn page(
        &self,
        filters: &[Filter<'_>],
        page: Page,
        descending: bool,
    ) -> Result<Paginated, CommentError> {
        let table = name(TABLE);
        let order = [
            Order {
                column: name("createdAt"),
                descending,
            },
            Order {
                column: name("id"),
                descending,
            },
        ];
        let mut comments = self
            .data
            .find_many(&table, filters, &order, page)
            .await?
            .into_iter()
            .map(decode)
            .collect::<Result<Vec<_>, _>>()?;
        let total = self.data.count(&table, filters).await?;
        if !comments.is_empty() {
            let ids: Vec<Uuid> = comments.iter().map(|comment| comment.id).collect();
            let numbers = self.numbers_for(&ids).await?;
            for comment in &mut comments {
                comment.number = numbers.get(&comment.id).copied();
            }
            hydrate(&self.data, self.public_profiles, &mut comments).await;
        }
        Ok(Paginated {
            data: comments,
            total,
            limit: page.limit,
            offset: page.offset,
        })
    }
}

impl Target {
    fn filters(&self) -> [Filter<'_>; 2] {
        [
            equal("resourceType", Parameter::Text(&self.resource_type)),
            equal("resourceId", Parameter::Text(&self.resource_id)),
        ]
    }

    fn context(&self, viewer: Option<Uuid>, action: ParentAction) -> ParentContext<'_> {
        ParentContext {
            resource_type: &self.resource_type,
            resource_id: &self.resource_id,
            viewer,
            action,
        }
    }
}

async fn authorize(
    registry: &Registry,
    store: &DataStore<'_>,
    target: &Target,
    viewer: Option<Uuid>,
    action: ParentAction,
) -> Result<(), CommentError> {
    let access = ParentAccess::resolve(registry, &target.resource_type);
    if access.allows(target.context(viewer, action), store).await? {
        Ok(())
    } else {
        Err(CommentError::NotFound)
    }
}

async fn lock_numbers(store: &DataStore<'_>) -> Result<(), DatabaseError> {
    let id = Parameter::Integer(1);
    let updated = store
        .update_count(&name(LOCK), &[equal("id", id)], &[(name("id"), id)])
        .await?;
    if updated != 1 {
        return Err(decode_error());
    }
    Ok(())
}

async fn allocate_number(store: &DataStore<'_>, id: Uuid) -> Result<NonZeroU32, DatabaseError> {
    let table = name(NUMBERS);
    if let Some(row) = store
        .find_one(&table, &[equal("commentId", Parameter::Uuid(id))])
        .await?
    {
        return number(&row);
    }
    let highest = store
        .find_many(
            &table,
            &[],
            &[Order {
                column: name("number"),
                descending: true,
            }],
            Page {
                limit: NonZeroU32::MIN,
                offset: 0,
            },
        )
        .await?;
    let next = highest
        .first()
        .map(number)
        .transpose()?
        .map_or(Ok(NonZeroU32::MIN), |current| {
            current.checked_add(1).ok_or_else(decode_error)
        })?;
    let value = i32::try_from(next.get()).map_err(|_| decode_error())?;
    store
        .create(
            &table,
            &[
                (name("number"), Parameter::Integer(i64::from(value))),
                (name("commentId"), Parameter::Uuid(id)),
            ],
            &[],
        )
        .await?
        .ok_or_else(decode_error)?;
    Ok(next)
}

async fn read_comment(store: &DataStore<'_>, id: Uuid) -> Result<Comment, CommentError> {
    Ok(decode(
        store
            .find_by_id(&name(TABLE), Parameter::Uuid(id))
            .await?
            .ok_or(CommentError::NotFound)?,
    )?)
}

async fn hydrate(store: &DataStore<'_>, enabled: bool, comments: &mut [Comment]) {
    if !enabled || comments.is_empty() {
        return;
    }
    let ids = comments
        .iter()
        .filter_map(|comment| comment.user_id.map(|id| id.to_string()))
        .collect::<BTreeSet<_>>();
    if ids.is_empty() {
        return;
    }
    let ids = ids.iter().map(|id| Parameter::Text(id)).collect::<Vec<_>>();
    let columns = [
        name("id"),
        name("username"),
        name("name"),
        name("bio"),
        name("avatar"),
    ];
    let Ok(rows) = store
        .project(
            &name("users"),
            &columns,
            &[Filter {
                column: name("id"),
                comparison: Comparison::In(&ids),
            }],
        )
        .await
    else {
        return;
    };
    let profiles = rows
        .iter()
        .filter_map(|row| uuid(row, "id").ok().map(|id| (id, row)))
        .collect::<BTreeMap<_, _>>();
    for comment in comments {
        if let Some((id, row)) = comment
            .user_id
            .and_then(|id| profiles.get(&id).map(|row| (id, row)))
        {
            comment.author = Some(CommentAuthor {
                id,
                username: optional_text(row, "username"),
                name: optional_text(row, "name"),
                bio: optional_text(row, "bio"),
                avatar: optional_text(row, "avatar"),
            });
        }
    }
}

fn checked_body(body: &str) -> Result<&str, CommentError> {
    let body = body.trim();
    if !(1..=10_000).contains(&body.encode_utf16().count()) {
        return Err(CommentError::InvalidInput);
    }
    Ok(body)
}

fn decode(row: Row) -> Result<Comment, DatabaseError> {
    Ok(Comment {
        id: uuid(&row, "id")?,
        number: None,
        resource_type: text(&row, "resourceType")?,
        resource_id: text(&row, "resourceId")?,
        user_id: optional_uuid(&row, "userId")?,
        author_name: optional_text(&row, "authorName"),
        author: None,
        parent_id: optional_uuid(&row, "parentId")?,
        body: text(&row, "body")?,
        edited_at: optional_text(&row, "editedAt"),
        created_at: text(&row, "createdAt")?,
        updated_at: text(&row, "updatedAt")?,
    })
}

fn uuid_parameter(id: Option<Uuid>) -> Parameter<'static> {
    id.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid)
}

fn name(identifier: &'static str) -> Identifier {
    Identifier::new(identifier).expect("fixed comment identifiers are valid")
}

fn equal<'a>(column: &'static str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: name(column),
        comparison: Comparison::Equal(parameter),
    }
}

fn number(row: &Row) -> Result<NonZeroU32, DatabaseError> {
    match row.get("number") {
        Some(Cell::Integer(value)) => u32::try_from(*value)
            .ok()
            .and_then(NonZeroU32::new)
            .ok_or_else(decode_error),
        _ => Err(decode_error()),
    }
}

fn optional_text(row: &Row, key: &str) -> Option<String> {
    match row.get(key) {
        Some(Cell::Text(value)) => Some(value.clone()),
        _ => None,
    }
}

fn text(row: &Row, key: &str) -> Result<String, DatabaseError> {
    optional_text(row, key).ok_or_else(decode_error)
}

fn uuid(row: &Row, key: &str) -> Result<Uuid, DatabaseError> {
    Uuid::parse_str(&text(row, key)?).map_err(|_| decode_error())
}

fn optional_uuid(row: &Row, key: &str) -> Result<Option<Uuid>, DatabaseError> {
    optional_text(row, key)
        .map(|value| Uuid::parse_str(&value).map_err(|_| decode_error()))
        .transpose()
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
