use std::sync::Arc;

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, with_transaction,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NewActivity {
    pub action: String,
    pub resource_type: String,
    pub resource_id: String,
    #[serde(default, deserialize_with = "metadata")]
    pub metadata: Option<Map<String, Value>>,
}

fn metadata<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Map<String, Value>>, D::Error> {
    Map::deserialize(deserializer).map(Some)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: Uuid,
    pub actor_id: Uuid,
    pub action: String,
    pub resource_type: String,
    pub resource_id: String,
    pub metadata: Option<Map<String, Value>>,
    #[serde(serialize_with = "iso")]
    pub created_at: DateTime<Utc>,
}

fn iso<S: serde::Serializer>(value: &DateTime<Utc>, output: S) -> Result<S::Ok, S::Error> {
    output.serialize_str(&value.to_rfc3339_opts(SecondsFormat::Millis, true))
}

#[derive(Serialize)]
pub(crate) struct Listing {
    data: Vec<Activity>,
    total: u64,
    limit: u32,
    offset: u32,
}

#[derive(Clone)]
pub struct ActivityStore(Arc<dyn Database>);

impl ActivityStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> Result<Self, DatabaseError> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        with_transaction(database.as_ref(), |transaction| {
            Box::pin(async move {
                for statement in schema
                    .split(';')
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                {
                    transaction.query(statement, &[]).await?;
                }
                Ok::<_, DatabaseError>(())
            })
        })
        .await?;
        Ok(Self(database))
    }

    pub(crate) async fn create(
        &self,
        actor: Uuid,
        input: NewActivity,
    ) -> Result<Activity, DatabaseError> {
        let store = DataStore::new(self.0.clone());
        let actor = actor.to_string();
        let metadata = input.metadata.map(Value::Object);
        let row = store
            .create(
                &identifier("activities"),
                &[
                    (identifier("id"), Parameter::Uuid(Uuid::new_v4())),
                    (identifier("actorId"), Parameter::Text(&actor)),
                    (identifier("action"), Parameter::Text(&input.action)),
                    (
                        identifier("resourceType"),
                        Parameter::Text(&input.resource_type),
                    ),
                    (
                        identifier("resourceId"),
                        Parameter::Text(&input.resource_id),
                    ),
                    (
                        identifier("metadata"),
                        metadata
                            .as_ref()
                            .map_or(Parameter::Null(ParameterType::Json), Parameter::Json),
                    ),
                    (identifier("createdAt"), Parameter::Timestamp(Utc::now())),
                ],
                &[],
            )
            .await?
            .ok_or_else(decode_error)?;
        activity(row)
    }

    pub(crate) async fn list(
        &self,
        page: Page,
        resource_type: Option<&str>,
        resource_id: Option<&str>,
        action: Option<&str>,
    ) -> Result<Listing, DatabaseError> {
        let filters: Vec<_> = [
            ("resourceType", resource_type),
            ("resourceId", resource_id),
            ("action", action),
        ]
        .into_iter()
        .filter_map(|(field, value)| {
            value.map(|value| Filter {
                column: identifier(field),
                comparison: Comparison::Equal(Parameter::Text(value)),
            })
        })
        .collect();
        let sorting = ["createdAt", "id"].map(|column| Order {
            column: identifier(column),
            descending: true,
        });
        let store = DataStore::new(self.0.clone());
        let (rows, total) = store
            .find_many_with_count(&identifier("activities"), &filters, &sorting, page)
            .await?;
        let data = rows.into_iter().map(activity).collect::<Result<_, _>>()?;
        Ok(Listing {
            data,
            total,
            limit: page.limit.get(),
            offset: page.offset,
        })
    }

    pub(crate) async fn mark_seen(&self, user: Uuid, up_to: Uuid) -> Result<(), DatabaseError> {
        self.0.query(
            "INSERT INTO activity_seen_status (\"userId\", \"lastSeenActivityId\", \"updatedAt\") VALUES ($1,$2,$3)
             ON CONFLICT (\"userId\") DO UPDATE SET \"lastSeenActivityId\" = excluded.\"lastSeenActivityId\", \"updatedAt\" = excluded.\"updatedAt\"",
            &[Parameter::Text(&user.to_string()), Parameter::Uuid(up_to), Parameter::Timestamp(Utc::now())],
        ).await?;
        Ok(())
    }

    pub(crate) async fn unseen(&self, user: Uuid) -> Result<u64, DatabaseError> {
        let result = self.0.query(
            "WITH seen AS (
                SELECT a.\"createdAt\" FROM activity_seen_status s
                JOIN activities a ON a.id = s.\"lastSeenActivityId\" WHERE s.\"userId\" = $1
             )
             SELECT COUNT(*) AS total FROM activities
             WHERE NOT EXISTS (SELECT 1 FROM seen) OR \"createdAt\" > (SELECT \"createdAt\" FROM seen)",
            &[Parameter::Text(&user.to_string())],
        ).await?;
        match result.rows.first().and_then(|row| row.get("total")) {
            Some(Cell::Integer(total)) => u64::try_from(*total).map_err(|_| decode_error()),
            _ => Err(decode_error()),
        }
    }
}

fn identifier(value: &str) -> Identifier {
    Identifier::new(value).expect("known activity feed field")
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn activity(row: Row) -> Result<Activity, DatabaseError> {
    let mut data = Map::new();
    for (column, cell) in row {
        let value = match cell {
            Cell::Null => Value::Null,
            Cell::Json(value) => value,
            Cell::Text(value) if column == "metadata" => {
                serde_json::from_str(&value).map_err(|_| decode_error())?
            }
            Cell::Text(value) => Value::String(value),
            _ => return Err(decode_error()),
        };
        data.insert(column, value);
    }
    serde_json::from_value(Value::Object(data)).map_err(|_| decode_error())
}
