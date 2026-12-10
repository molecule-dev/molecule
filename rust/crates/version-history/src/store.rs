use std::{num::NonZeroU32, sync::Arc};

use chrono::Utc;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, SqlDialect,
    Transaction, with_transaction,
};
use serde_json::Value;
use uuid::Uuid;

use crate::{CreateVersion, Version, VersionDiff, VersionPage, diff_snapshots};

const SCHEMA: &[&str] = &[
    r#"CREATE TABLE IF NOT EXISTS versions (
        id UUID PRIMARY KEY NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
        version INTEGER NOT NULL CHECK (version >= 1), "userId" UUID, snapshot JSONB NOT NULL,
        changes JSONB, reason TEXT, "createdAt" TIMESTAMPTZ NOT NULL,
        CONSTRAINT uq_versions_resource_version UNIQUE ("resourceType", "resourceId", version)
    )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_versions_created ON versions ("createdAt")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_versions_user ON versions ("userId")"#,
    "CREATE TABLE IF NOT EXISTS version_history_parent_locks (
        resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, PRIMARY KEY (resource_type, resource_id)
    )",
];

pub struct Versions {
    database: Arc<dyn Database>,
    data: DataStore<'static>,
}

impl Versions {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema("versions").await?;
        for statement in SCHEMA {
            transaction.query(statement, &[]).await?;
        }
        if transaction.sql_dialect() == SqlDialect::Postgres {
            ensure_postgres_defaults(transaction.as_mut()).await?;
        }
        transaction.commit().await?;
        Ok(Self {
            database: database.clone(),
            data: DataStore::new(database),
        })
    }

    pub async fn create_version(&self, input: CreateVersion) -> Result<Version, DatabaseError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock_parent(transaction, &input.resource_type, &input.resource_id).await?;
                append(&DataStore::in_transaction(transaction), input).await
            })
        })
        .await
    }

    pub async fn get_latest_version(
        &self,
        kind: &str,
        resource: &str,
    ) -> Result<Option<Version>, DatabaseError> {
        latest(&self.data, kind, resource).await
    }

    pub async fn get_version_by_id(&self, id: Uuid) -> Result<Option<Version>, DatabaseError> {
        by_id(&self.data, id).await
    }

    pub async fn get_version_by_number(
        &self,
        kind: &str,
        resource: &str,
        number: NonZeroU32,
    ) -> Result<Option<Version>, DatabaseError> {
        let mut filters = Vec::from(parent(kind, resource));
        filters.push(Filter {
            column: name("version"),
            comparison: Comparison::Equal(Parameter::Integer(i64::from(number.get()))),
        });
        self.data
            .find_one(&name("versions"), &filters)
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn get_versions_for_resource(
        &self,
        kind: &str,
        resource: &str,
        page: Page,
    ) -> Result<VersionPage, DatabaseError> {
        let (rows, total) = self
            .data
            .find_many_with_count(&name("versions"), &parent(kind, resource), &order(), page)
            .await?;
        Ok(VersionPage {
            data: rows.into_iter().map(decode).collect::<Result<_, _>>()?,
            total,
            limit: page.limit,
            offset: page.offset,
        })
    }

    pub async fn get_version_count(
        &self,
        kind: &str,
        resource: &str,
    ) -> Result<u64, DatabaseError> {
        self.data
            .count(&name("versions"), &parent(kind, resource))
            .await
    }

    pub async fn diff_versions(
        &self,
        left: Uuid,
        right: Uuid,
    ) -> Result<Option<VersionDiff>, DatabaseError> {
        let left_version = self.get_version_by_id(left).await?;
        let right_version = if left == right {
            left_version.clone()
        } else {
            self.get_version_by_id(right).await?
        };
        let (Some(left), Some(right)) = (left_version, right_version) else {
            return Ok(None);
        };
        if left.resource_type != right.resource_type || left.resource_id != right.resource_id {
            return Ok(None);
        }
        let (from, to) = if left.version <= right.version {
            (left, right)
        } else {
            (right, left)
        };
        let changes = diff_snapshots(&from.snapshot, &to.snapshot);
        Ok(Some(VersionDiff { from, to, changes }))
    }

    pub async fn restore_version(
        &self,
        id: Uuid,
        user: Option<Uuid>,
        reason: Option<String>,
    ) -> Result<Option<Version>, DatabaseError> {
        let Some(known_parent) = self.get_version_by_id(id).await? else {
            return Ok(None);
        };
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock_parent(
                    transaction,
                    &known_parent.resource_type,
                    &known_parent.resource_id,
                )
                .await?;
                let data = DataStore::in_transaction(transaction);
                let Some(target) = by_id(&data, id).await? else {
                    return Ok(None);
                };
                let reason =
                    reason.unwrap_or_else(|| format!("Restored from version {}", target.version));
                let new = append(
                    &data,
                    CreateVersion {
                        resource_type: target.resource_type,
                        resource_id: target.resource_id,
                        snapshot: target.snapshot,
                        user_id: user,
                        reason: Some(reason),
                    },
                )
                .await?;
                Ok(Some(new))
            })
        })
        .await
    }

    pub async fn delete_versions_for_resource(
        &self,
        kind: &str,
        resource: &str,
    ) -> Result<u64, DatabaseError> {
        let (kind, resource) = (kind.to_owned(), resource.to_owned());
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock_parent(transaction, &kind, &resource).await?;
                DataStore::in_transaction(transaction)
                    .delete_count(&name("versions"), &parent(&kind, &resource))
                    .await
            })
        })
        .await
    }
}

async fn ensure_postgres_defaults(transaction: &mut dyn Transaction) -> Result<(), DatabaseError> {
    let columns = transaction
        .query(
            "SELECT attname::text AS name FROM pg_attribute WHERE attrelid = 'versions'::regclass \
        AND attname IN ('id', 'createdAt') AND NOT atthasdef",
            &[],
        )
        .await?;
    for (column, statement) in [
        (
            "id",
            "ALTER TABLE versions ALTER COLUMN id SET DEFAULT gen_random_uuid()",
        ),
        (
            "createdAt",
            r#"ALTER TABLE versions ALTER COLUMN "createdAt" SET DEFAULT now()"#,
        ),
    ] {
        if columns
            .rows
            .iter()
            .any(|row| matches!(row.get("name"), Some(Cell::Text(name)) if name == column))
        {
            transaction.query(statement, &[]).await?;
        }
    }
    Ok(())
}

async fn lock_parent(
    transaction: &mut dyn Transaction,
    kind: &str,
    resource: &str,
) -> Result<(), DatabaseError> {
    transaction
        .query(
            "INSERT INTO version_history_parent_locks (resource_type, resource_id) VALUES ($1, $2)
         ON CONFLICT (resource_type, resource_id) DO UPDATE SET resource_id = EXCLUDED.resource_id",
            &[Parameter::Text(kind), Parameter::Text(resource)],
        )
        .await?;
    Ok(())
}

async fn append(data: &DataStore<'_>, input: CreateVersion) -> Result<Version, DatabaseError> {
    if input.resource_type.is_empty()
        || input.resource_id.is_empty()
        || input.resource_type.chars().count() > 255
        || input.resource_id.chars().count() > 255
    {
        return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
    }
    let previous = latest(data, &input.resource_type, &input.resource_id).await?;
    let number = previous
        .as_ref()
        .map_or(0, |row| row.version.get())
        .checked_add(1)
        .filter(|number| *number <= i32::MAX as u32)
        .ok_or_else(corrupt)?;
    let changes = previous
        .map(|previous| serde_json::to_value(diff_snapshots(&previous.snapshot, &input.snapshot)))
        .transpose()
        .map_err(|_| corrupt())?;
    let fields = [
        (name("id"), Parameter::Uuid(Uuid::new_v4())),
        (name("resourceType"), Parameter::Text(&input.resource_type)),
        (name("resourceId"), Parameter::Text(&input.resource_id)),
        (name("version"), Parameter::Integer(i64::from(number))),
        (
            name("userId"),
            input
                .user_id
                .map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid),
        ),
        (name("snapshot"), Parameter::Json(&input.snapshot)),
        (
            name("changes"),
            changes
                .as_ref()
                .map_or(Parameter::Null(ParameterType::Json), Parameter::Json),
        ),
        (
            name("reason"),
            input
                .reason
                .as_deref()
                .map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
        ),
        (name("createdAt"), Parameter::Timestamp(Utc::now())),
    ];
    decode(
        data.create(&name("versions"), &fields, &[])
            .await?
            .ok_or_else(corrupt)?,
    )
}

async fn latest(
    data: &DataStore<'_>,
    kind: &str,
    resource: &str,
) -> Result<Option<Version>, DatabaseError> {
    let page = Page {
        limit: NonZeroU32::MIN,
        offset: 0,
    };
    data.find_many(&name("versions"), &parent(kind, resource), &order(), page)
        .await?
        .into_iter()
        .next()
        .map(decode)
        .transpose()
}

async fn by_id(data: &DataStore<'_>, id: Uuid) -> Result<Option<Version>, DatabaseError> {
    data.find_by_id(&name("versions"), Parameter::Uuid(id))
        .await?
        .map(decode)
        .transpose()
}

fn parent<'a>(kind: &'a str, resource: &'a str) -> [Filter<'a>; 2] {
    [
        Filter {
            column: name("resourceType"),
            comparison: Comparison::Equal(Parameter::Text(kind)),
        },
        Filter {
            column: name("resourceId"),
            comparison: Comparison::Equal(Parameter::Text(resource)),
        },
    ]
}

fn order() -> [Order; 1] {
    [Order {
        column: name("version"),
        descending: true,
    }]
}

fn name(key: &str) -> Identifier {
    Identifier::new(key).expect("fixed version history table or column identifier")
}

fn corrupt() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn decode(row: Row) -> Result<Version, DatabaseError> {
    let map = row
        .into_iter()
        .map(|(name, cell)| {
            let value = match (name.as_str(), cell) {
                ("snapshot" | "changes", Cell::Text(json)) => {
                    serde_json::from_str(&json).map_err(|_| corrupt())?
                }
                (_, Cell::Json(value)) => value,
                (_, Cell::Null) => Value::Null,
                (_, Cell::Text(value)) => Value::String(value),
                (_, Cell::Integer(value)) => Value::from(value),
                (_, Cell::Float(value)) if value.is_finite() => Value::from(value),
                _ => return Err(corrupt()),
            };
            Ok((name, value))
        })
        .collect::<Result<serde_json::Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(map)).map_err(|_| corrupt())
}
