use std::collections::BTreeMap;
use std::sync::Arc;

use chrono::{SecondsFormat, Utc};
use molecule_api::bond::Registry;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, Row, with_transaction,
};
use molecule_api::resource::{ParentAccess, ParentAction, ParentContext};
use serde::Serialize;
use uuid::Uuid;

const TABLE: &str = "reactions";
const SCHEMA: &str = r#"CREATE TABLE IF NOT EXISTS reactions (
    id UUID PRIMARY KEY NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
    "userId" UUID NOT NULL, type VARCHAR(50) NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL,
    "updatedAt" TIMESTAMPTZ NOT NULL, UNIQUE ("resourceType", "resourceId", "userId", type)
)"#;
const USER_INDEX: &str = r#"CREATE INDEX IF NOT EXISTS idx_reactions_user ON reactions ("userId")"#;

/// Conventional reaction types. Apps can also use custom labels.
pub const DEFAULT_REACTION_TYPES: [&str; 6] = ["like", "love", "laugh", "wow", "sad", "angry"];

/// One reaction on a canonical parent resource.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reaction {
    pub id: Uuid,
    pub resource_type: String,
    pub resource_id: String,
    pub user_id: Uuid,
    #[serde(rename = "type")]
    pub kind: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Per-type counts and reactions from the current viewer.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionSummary {
    pub total: u64,
    pub counts: BTreeMap<String, u64>,
    pub user_reactions: Vec<String>,
}

/// A denied parent or a database failure while managing a reaction.
#[derive(Debug)]
pub enum ReactionError {
    Denied,
    Database(DatabaseError),
}

impl From<DatabaseError> for ReactionError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl std::fmt::Display for ReactionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Denied => formatter.write_str("reaction parent unavailable to viewer"),
            Self::Database(error) => std::fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for ReactionError {}

/// A persistent reaction store sharing the application's parent access policies.
pub struct Reactions {
    database: Arc<dyn Database>,
    data: DataStore<'static>,
    registry: Arc<Registry>,
    table: Identifier,
}

impl Reactions {
    /// Create the standard SQLite or PostgreSQL reaction table and index.
    pub async fn open(
        database: Arc<dyn Database>,
        registry: Arc<Registry>,
    ) -> Result<Self, DatabaseError> {
        database.query(SCHEMA, &[]).await?;
        database.query(USER_INDEX, &[]).await?;
        Ok(Self {
            data: DataStore::new(database.clone()),
            database,
            registry,
            table: name(TABLE),
        })
    }

    /// Idempotently add a reaction. A registered parent policy runs inside the creation transaction.
    pub async fn add(
        &self,
        resource_type: &str,
        resource_id: &str,
        user: Uuid,
        kind: &str,
    ) -> Result<Reaction, ReactionError> {
        match ParentAccess::resolve(&self.registry, resource_type) {
            ParentAccess::Public => Self::insert(
                &self.data,
                &self.table,
                resource_type,
                resource_id,
                user,
                kind,
            )
            .await
            .map_err(Into::into),
            ParentAccess::Denied => Err(ReactionError::Denied),
            access @ ParentAccess::Policy(_) => {
                let table = self.table.clone();
                let resource_type = resource_type.to_owned();
                let resource_id = resource_id.to_owned();
                let kind = kind.to_owned();
                with_transaction(self.database.as_ref(), |transaction| {
                    Box::pin(async move {
                        let store = DataStore::in_transaction(transaction);
                        let parent = ParentContext {
                            resource_type: &resource_type,
                            resource_id: &resource_id,
                            viewer: Some(user),
                            action: ParentAction::Create,
                        };
                        if !access.allows(parent, &store).await? {
                            return Err(ReactionError::Denied);
                        }
                        Ok(
                            Self::insert(&store, &table, &resource_type, &resource_id, user, &kind)
                                .await?,
                        )
                    })
                })
                .await
            }
        }
    }

    /// Delete one type or all types on this parent for the authenticated viewer.
    pub async fn remove(
        &self,
        resource_type: &str,
        resource_id: &str,
        user: Uuid,
        kind: Option<&str>,
    ) -> Result<(), ReactionError> {
        self.allow_read(resource_type, resource_id, Some(user))
            .await?;
        let mut filters = Vec::from(viewer_filters(resource_type, resource_id, user));
        if let Some(kind) = kind.filter(|kind| !kind.is_empty()) {
            filters.push(equal("type", Parameter::Text(kind)));
        }
        self.data.delete_where(&self.table, &filters).await?;
        Ok(())
    }

    /// Read per-type counts and optionally the viewer's own reaction types.
    pub async fn summary(
        &self,
        resource_type: &str,
        resource_id: &str,
        viewer: Option<Uuid>,
    ) -> Result<ReactionSummary, ReactionError> {
        self.allow_read(resource_type, resource_id, viewer).await?;
        let (counts, viewer_rows) =
            tokio::try_join!(self.counts(resource_type, resource_id), async {
                match viewer {
                    Some(user) => self.owner_rows(resource_type, resource_id, user).await,
                    None => Ok(Vec::new()),
                }
            })?;
        Ok(ReactionSummary {
            total: counts.values().sum(),
            counts,
            user_reactions: viewer_rows
                .into_iter()
                .map(|mut row| text(&mut row, "type"))
                .collect::<Result<_, _>>()?,
        })
    }

    /// Return the viewer's reactions on an accessible parent.
    pub async fn viewer_reactions(
        &self,
        resource_type: &str,
        resource_id: &str,
        user: Uuid,
    ) -> Result<Vec<Reaction>, ReactionError> {
        self.allow_read(resource_type, resource_id, Some(user))
            .await?;
        Ok(self
            .owner_rows(resource_type, resource_id, user)
            .await?
            .into_iter()
            .map(parse)
            .collect::<Result<_, _>>()?)
    }

    /// Return counts for an accessible parent without reading viewer records.
    pub async fn reaction_counts(
        &self,
        resource_type: &str,
        resource_id: &str,
        viewer: Option<Uuid>,
    ) -> Result<BTreeMap<String, u64>, ReactionError> {
        self.allow_read(resource_type, resource_id, viewer).await?;
        Ok(self.counts(resource_type, resource_id).await?)
    }

    async fn allow_read(
        &self,
        resource_type: &str,
        resource_id: &str,
        viewer: Option<Uuid>,
    ) -> Result<(), ReactionError> {
        let parent = ParentContext {
            resource_type,
            resource_id,
            viewer,
            action: ParentAction::Read,
        };
        if !ParentAccess::resolve(&self.registry, resource_type)
            .allows(parent, &self.data)
            .await?
        {
            return Err(ReactionError::Denied);
        }
        Ok(())
    }

    async fn counts(
        &self,
        resource_type: &str,
        resource_id: &str,
    ) -> Result<BTreeMap<String, u64>, DatabaseError> {
        self.data
            .count_by(
                &self.table,
                &name("type"),
                &parent_filters(resource_type, resource_id),
            )
            .await
    }

    async fn owner_rows(
        &self,
        resource_type: &str,
        resource_id: &str,
        user: Uuid,
    ) -> Result<Vec<Row>, DatabaseError> {
        let order = [
            Order {
                column: name("createdAt"),
                descending: false,
            },
            Order {
                column: name("id"),
                descending: false,
            },
        ];
        self.data
            .find_all(
                &self.table,
                &viewer_filters(resource_type, resource_id, user),
                &order,
            )
            .await
    }

    async fn insert(
        data: &DataStore<'_>,
        table: &Identifier,
        resource_type: &str,
        resource_id: &str,
        user: Uuid,
        kind: &str,
    ) -> Result<Reaction, DatabaseError> {
        if !(1..=50).contains(&kind.encode_utf16().count()) {
            return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
        }
        let now = Utc::now();
        let fields = [
            (name("id"), Parameter::Uuid(Uuid::new_v4())),
            (name("resourceType"), Parameter::Text(resource_type)),
            (name("resourceId"), Parameter::Text(resource_id)),
            (name("userId"), Parameter::Uuid(user)),
            (name("type"), Parameter::Text(kind)),
            (name("createdAt"), Parameter::Timestamp(now)),
            (name("updatedAt"), Parameter::Timestamp(now)),
        ];
        let [first, second, third] = viewer_filters(resource_type, resource_id, user);
        let filters = [first, second, third, equal("type", Parameter::Text(kind))];
        let unique = [
            name("resourceType"),
            name("resourceId"),
            name("userId"),
            name("type"),
        ];
        for _ in 0..3 {
            if let Some(row) = data.create(table, &fields, &unique).await? {
                return parse(row);
            }
            if let Some(row) = data.find_one(table, &filters).await? {
                return parse(row);
            }
        }
        Err(DatabaseError::new(ErrorKind::Query, None, None))
    }
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn equal<'a>(column: &'static str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: name(column),
        comparison: Comparison::Equal(parameter),
    }
}

fn parent_filters<'a>(kind: &'a str, id: &'a str) -> [Filter<'a>; 2] {
    [
        equal("resourceType", Parameter::Text(kind)),
        equal("resourceId", Parameter::Text(id)),
    ]
}

fn viewer_filters<'a>(kind: &'a str, id: &'a str, user: Uuid) -> [Filter<'a>; 3] {
    let [kind, id] = parent_filters(kind, id);
    [kind, id, equal("userId", Parameter::Uuid(user))]
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn text(row: &mut Row, field: &str) -> Result<String, DatabaseError> {
    match row.remove(field) {
        Some(Cell::Text(value)) => Ok(value),
        _ => Err(decode_error()),
    }
}

fn timestamp(row: &mut Row, field: &str) -> Result<String, DatabaseError> {
    let timestamp =
        chrono::DateTime::parse_from_rfc3339(&text(row, field)?).map_err(|_| decode_error())?;
    Ok(timestamp
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn parse(mut row: Row) -> Result<Reaction, DatabaseError> {
    Ok(Reaction {
        id: Uuid::parse_str(&text(&mut row, "id")?).map_err(|_| decode_error())?,
        resource_type: text(&mut row, "resourceType")?,
        resource_id: text(&mut row, "resourceId")?,
        user_id: Uuid::parse_str(&text(&mut row, "userId")?).map_err(|_| decode_error())?,
        kind: text(&mut row, "type")?,
        created_at: timestamp(&mut row, "createdAt")?,
        updated_at: timestamp(&mut row, "updatedAt")?,
    })
}
