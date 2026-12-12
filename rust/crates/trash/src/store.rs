use std::{num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::bond::Category;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
    migration::{ColumnDefault, UUID_ID, ensure_postgres_defaults},
    with_transaction,
};
use serde_json::Value;
use uuid::Uuid;

use crate::{RestoreResult, TrashFilter, TrashItem, TrashPage, TrashedItem};

pub const RESTORE_CALLBACK: Category<dyn RestoreCallback> =
    Category::new("trash/restore-callbacks");

#[async_trait]
pub trait RestoreCallback: Send + Sync {
    /// Recreate the original resource using the transaction that owns the trash row.
    async fn restore(&self, item: &TrashedItem, data: &DataStore<'_>) -> Result<(), DatabaseError>;
}

const TABLE: &str = "trashedItems";
const SCHEMA: &[&str] = &[
    r#"CREATE TABLE IF NOT EXISTS "trashedItems" (
        id UUID PRIMARY KEY NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
        "userId" UUID, snapshot JSONB NOT NULL, reason TEXT, "trashedAt" TIMESTAMPTZ NOT NULL,
        "expiresAt" TIMESTAMPTZ, "restoredAt" TIMESTAMPTZ, "restoredBy" UUID, "purgedAt" TIMESTAMPTZ,
        CONSTRAINT uq_trashed_items_resource_active UNIQUE ("resourceType", "resourceId", "trashedAt")
    )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_trashed_items_user ON "trashedItems" ("userId")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_trashed_items_trashed_at ON "trashedItems" ("trashedAt")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_trashed_items_expires_at ON "trashedItems" ("expiresAt")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_trashed_items_restored_at ON "trashedItems" ("restoredAt")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_trashed_items_purged_at ON "trashedItems" ("purgedAt")"#,
    "CREATE TABLE IF NOT EXISTS trash_parent_locks (resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, PRIMARY KEY (resource_type, resource_id))",
];

pub struct Trash {
    database: Arc<dyn Database>,
    data: DataStore<'static>,
}

impl Trash {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema(TABLE).await?;
        for statement in SCHEMA {
            transaction.query(statement, &[]).await?;
        }
        ensure_postgres_defaults(
            transaction.as_mut(),
            &[(
                TABLE,
                &[UUID_ID, ("trashedAt", ColumnDefault::CurrentTimestamp)],
            )],
        )
        .await?;
        transaction.commit().await?;
        Ok(Self {
            database: database.clone(),
            data: DataStore::new(database),
        })
    }

    pub async fn trash_item(&self, input: TrashItem) -> Result<TrashedItem, DatabaseError> {
        if input.resource_type.is_empty()
            || input.resource_id.is_empty()
            || input.resource_type.chars().count() > 255
            || input.resource_id.chars().count() > 255
        {
            return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
        }
        with_transaction(self.database.as_ref(), |transaction| Box::pin(async move {
            transaction.query(
                "INSERT INTO trash_parent_locks (resource_type, resource_id) VALUES ($1, $2)
                 ON CONFLICT (resource_type, resource_id) DO UPDATE SET resource_id = EXCLUDED.resource_id",
                &[Parameter::Text(&input.resource_type), Parameter::Text(&input.resource_id)],
            ).await?;
            let data = DataStore::in_transaction(transaction);
            let latest = first(&data, &resource(&input.resource_type, &input.resource_id)).await?;
            let now = DateTime::from_timestamp_millis(Utc::now().timestamp_millis()).ok_or_else(corrupt)?;
            let trashed_at = match latest {
                Some(row) => {
                    let later = DateTime::parse_from_rfc3339(&row.trashed_at).map_err(|_| corrupt())?.to_utc();
                    if later < now { now } else { later.checked_add_signed(TimeDelta::milliseconds(1)).ok_or_else(corrupt)? }
                }
                None => now,
            };
            let expires = input.ttl_ms.filter(|ttl| *ttl != 0).map(|ttl| {
                let ttl = i64::try_from(ttl).ok().and_then(TimeDelta::try_milliseconds).ok_or_else(invalid)?;
                trashed_at.checked_add_signed(ttl).ok_or_else(invalid)
            }).transpose()?;
            let fields = [
                (column("id"), Parameter::Uuid(Uuid::new_v4())),
                (column("resourceType"), Parameter::Text(&input.resource_type)),
                (column("resourceId"), Parameter::Text(&input.resource_id)),
                (column("userId"), input.user_id.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid)),
                (column("snapshot"), Parameter::Json(&input.snapshot)),
                (column("reason"), input.reason.as_deref().map_or(Parameter::Null(ParameterType::Text), Parameter::Text)),
                (column("trashedAt"), Parameter::Timestamp(trashed_at)),
                (column("expiresAt"), expires.map_or(Parameter::Null(ParameterType::Timestamp), Parameter::Timestamp)),
            ];
            decode(data.create(&column(TABLE), &fields, &[]).await?.ok_or_else(corrupt)?)
        })).await
    }

    pub async fn get_active_trashed_item(
        &self,
        kind: &str,
        id: &str,
    ) -> Result<Option<TrashedItem>, DatabaseError> {
        let filters: Vec<_> = resource(kind, id).into_iter().chain(active()).collect();
        first(&self.data, &filters).await
    }

    pub async fn get_trashed_item_by_id(
        &self,
        id: Uuid,
    ) -> Result<Option<TrashedItem>, DatabaseError> {
        self.data
            .find_by_id(&column(TABLE), Parameter::Uuid(id))
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn list_trashed_items(
        &self,
        options: TrashFilter,
        page: Page,
    ) -> Result<TrashPage, DatabaseError> {
        let (rows, total) = self
            .data
            .find_many_with_count(&column(TABLE), &options.filters(), &order(), page)
            .await?;
        Ok(TrashPage {
            data: rows.into_iter().map(decode).collect::<Result<_, _>>()?,
            total,
            limit: page.limit,
            offset: page.offset,
        })
    }

    pub async fn count_trashed_items(&self, options: TrashFilter) -> Result<u64, DatabaseError> {
        self.data.count(&column(TABLE), &options.filters()).await
    }

    pub async fn restore_from_trash(
        &self,
        id: Uuid,
        user: Option<Uuid>,
        callback: Arc<dyn RestoreCallback>,
    ) -> Result<Option<RestoreResult>, DatabaseError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let item = transaction
                    .query(
                        r#"UPDATE "trashedItems" SET "trashedAt" = "trashedAt"
                   WHERE id = $1 AND "restoredAt" IS NULL AND "purgedAt" IS NULL RETURNING *"#,
                        &[Parameter::Uuid(id)],
                    )
                    .await?
                    .rows
                    .into_iter()
                    .next()
                    .map(decode)
                    .transpose()?;
                let Some(item) = item else { return Ok(None) };
                let data = DataStore::in_transaction(transaction);
                callback.restore(&item, &data).await?;
                let fields = [
                    (column("restoredAt"), Parameter::Timestamp(Utc::now())),
                    (
                        column("restoredBy"),
                        user.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid),
                    ),
                ];
                let trashed_item = decode(
                    data.update_by_id(&column(TABLE), Parameter::Uuid(id), &fields)
                        .await?
                        .ok_or_else(corrupt)?,
                )?;
                Ok(Some(RestoreResult {
                    trashed_item,
                    callback_succeeded: true,
                }))
            })
        })
        .await
    }

    pub async fn purge_item(&self, id: Uuid) -> Result<Option<TrashedItem>, DatabaseError> {
        let filters = [equal("id", Parameter::Uuid(id)), null("purgedAt")];
        let fields = [(column("purgedAt"), Parameter::Timestamp(Utc::now()))];
        self.data
            .update_where(&column(TABLE), &filters, &fields)
            .await?
            .into_iter()
            .next()
            .map(decode)
            .transpose()
    }

    pub async fn purge_item_hard(&self, id: Uuid) -> Result<bool, DatabaseError> {
        Ok(self
            .data
            .delete_count(&column(TABLE), &[equal("id", Parameter::Uuid(id))])
            .await?
            > 0)
    }

    pub async fn purge_expired(&self, now: DateTime<Utc>) -> Result<u64, DatabaseError> {
        let mut filters = Vec::from(active());
        filters.push(Filter {
            column: column("expiresAt"),
            comparison: Comparison::AtMost(Parameter::Timestamp(now)),
        });
        let fields = [(column("purgedAt"), Parameter::Timestamp(now))];
        self.data
            .update_count(&column(TABLE), &filters, &fields)
            .await
    }

    pub async fn delete_trash_for_resource(
        &self,
        kind: &str,
        id: &str,
    ) -> Result<u64, DatabaseError> {
        self.data
            .delete_count(&column(TABLE), &resource(kind, id))
            .await
    }
}

impl TrashFilter {
    fn filters(&self) -> Vec<Filter<'_>> {
        let mut filters = Vec::new();
        if let Some(kind) = self.resource_type.as_deref() {
            filters.push(equal("resourceType", Parameter::Text(kind)));
        }
        if let Some(user) = self.user_id {
            filters.push(equal("userId", Parameter::Uuid(user)));
        }
        if !self.include_inactive {
            filters.extend(active());
        }
        filters
    }
}

async fn first(
    data: &DataStore<'_>,
    filters: &[Filter<'_>],
) -> Result<Option<TrashedItem>, DatabaseError> {
    data.find_many(
        &column(TABLE),
        filters,
        &order(),
        Page {
            limit: NonZeroU32::MIN,
            offset: 0,
        },
    )
    .await?
    .into_iter()
    .next()
    .map(decode)
    .transpose()
}

fn resource<'a>(kind: &'a str, id: &'a str) -> [Filter<'a>; 2] {
    [
        equal("resourceType", Parameter::Text(kind)),
        equal("resourceId", Parameter::Text(id)),
    ]
}

fn active() -> [Filter<'static>; 2] {
    [null("restoredAt"), null("purgedAt")]
}

fn null(key: &str) -> Filter<'static> {
    Filter {
        column: column(key),
        comparison: Comparison::IsNull,
    }
}

fn column(key: &str) -> Identifier {
    Identifier::new(key).expect("fixed trash table or column identifier")
}

fn equal<'a>(key: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(key),
        comparison: Comparison::Equal(value),
    }
}

fn order() -> [Order; 2] {
    [
        Order {
            column: column("trashedAt"),
            descending: true,
        },
        Order {
            column: column("id"),
            descending: true,
        },
    ]
}

fn invalid() -> DatabaseError {
    DatabaseError::new(ErrorKind::InvalidParameters, None, None)
}

fn corrupt() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn decode(row: Row) -> Result<TrashedItem, DatabaseError> {
    let map = row
        .into_iter()
        .map(|(key, value)| {
            let value = match (key.as_str(), value) {
                ("snapshot", Cell::Text(value)) => {
                    serde_json::from_str(&value).map_err(|_| corrupt())?
                }
                (_, Cell::Text(value)) => Value::String(value),
                (_, Cell::Json(value)) => value,
                (_, Cell::Null) => Value::Null,
                (_, Cell::Integer(value)) => Value::from(value),
                (_, Cell::Float(value)) if value.is_finite() => Value::from(value),
                _ => return Err(corrupt()),
            };
            Ok((key, value))
        })
        .collect::<Result<serde_json::Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(map)).map_err(|_| corrupt())
}
