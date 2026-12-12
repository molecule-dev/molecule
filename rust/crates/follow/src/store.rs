use std::collections::BTreeSet;
use std::sync::Arc;

use chrono::{SecondsFormat, Utc};
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{Cell, Database, DatabaseError, ErrorKind, Parameter, Row};
use serde::Serialize;
use uuid::Uuid;

const TABLE: &str = "follows";
const SETUP: &str = r#"CREATE TABLE IF NOT EXISTS follows (
    id UUID PRIMARY KEY NOT NULL, "followerId" UUID NOT NULL, "targetType" VARCHAR(255) NOT NULL,
    "targetId" VARCHAR(255) NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
    UNIQUE ("followerId", "targetType", "targetId")
)"#;
const TARGET_INDEX: &str =
    r#"CREATE INDEX IF NOT EXISTS idx_follows_target ON follows ("targetType", "targetId")"#;

/// A follow from a user to a canonical resource identifier.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Follow {
    pub id: Uuid,
    pub follower_id: Uuid,
    pub target_type: String,
    pub target_id: String,
    pub created_at: String,
    pub updated_at: String,
}

/// A single page of follows and the total matching relationships.
#[derive(Debug, Serialize)]
pub struct FollowPage {
    pub data: Vec<Follow>,
    pub total: u64,
    pub limit: u32,
    pub offset: i64,
}

/// Persistent follow relationships keyed by follower, target type, and target ID.
pub struct Follows {
    data: DataStore<'static>,
    table: Identifier,
}

impl Follows {
    /// Create the standard SQLite or PostgreSQL relationship table and indexes.
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        database.query(SETUP, &[]).await?;
        database.query(TARGET_INDEX, &[]).await?;
        Ok(Self {
            data: DataStore::new(database),
            table: name(TABLE),
        })
    }

    /// Create a relationship or return its existing identifier after a duplicate request.
    pub async fn follow(
        &self,
        user: Uuid,
        kind: &str,
        target: &str,
    ) -> Result<Follow, DatabaseError> {
        let now = Utc::now();
        let fields = [
            (name("id"), Parameter::Uuid(Uuid::new_v4())),
            (name("followerId"), Parameter::Uuid(user)),
            (name("targetType"), Parameter::Text(kind)),
            (name("targetId"), Parameter::Text(target)),
            (name("createdAt"), Parameter::Timestamp(now)),
            (name("updatedAt"), Parameter::Timestamp(now)),
        ];
        let uniqueness = [name("followerId"), name("targetType"), name("targetId")];
        let filters = relationship(user, kind, target);
        for _ in 0..3 {
            if let Some(row) = self.data.create(&self.table, &fields, &uniqueness).await? {
                return parse(row);
            }
            if let Some(row) = self.data.find_one(&self.table, &filters).await? {
                return parse(row);
            }
        }
        Err(DatabaseError::new(ErrorKind::Query, None, None))
    }

    /// Delete only the requested user's relationship to the target.
    pub async fn unfollow(
        &self,
        user: Uuid,
        kind: &str,
        target: &str,
    ) -> Result<(), DatabaseError> {
        self.data
            .delete_where(&self.table, &relationship(user, kind, target))
            .await?;
        Ok(())
    }

    /// Check one target for an optional viewer without a query for anonymous viewers.
    pub async fn is_following(
        &self,
        user: Option<Uuid>,
        kind: &str,
        target: &str,
    ) -> Result<bool, DatabaseError> {
        let Some(user) = user else {
            return Ok(false);
        };
        Ok(self
            .data
            .find_one(&self.table, &relationship(user, kind, target))
            .await?
            .is_some())
    }

    /// Fetch follow states for a collection, scoped to one viewer and target type.
    pub async fn followed_ids(
        &self,
        user: Option<Uuid>,
        kind: &str,
        targets: &[String],
    ) -> Result<BTreeSet<String>, DatabaseError> {
        let Some(user) = user else {
            return Ok(BTreeSet::new());
        };
        let parameters = targets
            .iter()
            .map(|target| target.as_str())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(Parameter::Text)
            .collect::<Vec<_>>();
        let mut result = BTreeSet::new();
        let columns = [name("targetId")];
        for batch in parameters.chunks(500) {
            let filters = [
                owner(user),
                equal("targetType", Parameter::Text(kind)),
                Filter {
                    column: name("targetId"),
                    comparison: Comparison::In(batch),
                },
            ];
            let rows = self.data.project(&self.table, &columns, &filters).await?;
            for mut row in rows {
                result.insert(text(&mut row, "targetId")?);
            }
        }
        Ok(result)
    }

    /// List relationships for the supplied canonical target ID.
    pub async fn followers(
        &self,
        kind: &str,
        target: &str,
        page: Page,
    ) -> Result<FollowPage, DatabaseError> {
        self.page(&target_filters(kind, target), page).await
    }

    /// List relationships for the supplied follower.
    pub async fn following(&self, user: Uuid, page: Page) -> Result<FollowPage, DatabaseError> {
        self.page(&[owner(user)], page).await
    }

    /// Count all relationships targeting the given resource.
    pub async fn follower_count(&self, kind: &str, target: &str) -> Result<u64, DatabaseError> {
        self.data
            .count(&self.table, &target_filters(kind, target))
            .await
    }

    /// Count the targets this user follows.
    pub async fn following_count(&self, user: Uuid) -> Result<u64, DatabaseError> {
        self.data.count(&self.table, &[owner(user)]).await
    }

    async fn page(&self, filters: &[Filter<'_>], page: Page) -> Result<FollowPage, DatabaseError> {
        let order = [
            Order {
                column: name("createdAt"),
                descending: true,
            },
            Order {
                column: name("id"),
                descending: true,
            },
        ];
        let (rows, total) = tokio::try_join!(
            self.data.find_many(&self.table, filters, &order, page),
            self.data.count(&self.table, filters)
        )?;
        Ok(FollowPage {
            data: rows.into_iter().map(parse).collect::<Result<_, _>>()?,
            total,
            limit: page.limit.get(),
            offset: i64::from(page.offset),
        })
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

fn owner(user: Uuid) -> Filter<'static> {
    equal("followerId", Parameter::Uuid(user))
}

fn target_filters<'a>(kind: &'a str, target: &'a str) -> [Filter<'a>; 2] {
    [
        equal("targetType", Parameter::Text(kind)),
        equal("targetId", Parameter::Text(target)),
    ]
}

fn relationship<'a>(user: Uuid, kind: &'a str, target: &'a str) -> [Filter<'a>; 3] {
    let [kind, target] = target_filters(kind, target);
    [owner(user), kind, target]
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
    let time =
        chrono::DateTime::parse_from_rfc3339(&text(row, field)?).map_err(|_| decode_error())?;
    Ok(time
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn parse(mut row: Row) -> Result<Follow, DatabaseError> {
    Ok(Follow {
        id: Uuid::parse_str(&text(&mut row, "id")?).map_err(|_| decode_error())?,
        follower_id: Uuid::parse_str(&text(&mut row, "followerId")?).map_err(|_| decode_error())?,
        target_type: text(&mut row, "targetType")?,
        target_id: text(&mut row, "targetId")?,
        created_at: timestamp(&mut row, "createdAt")?,
        updated_at: timestamp(&mut row, "updatedAt")?,
    })
}
