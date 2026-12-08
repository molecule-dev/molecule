use std::sync::Arc;

use chrono::Utc;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier};
use molecule_api::database::{Cell, Database, DatabaseError, ErrorKind, Parameter};
use uuid::Uuid;

use crate::{Patch, Preferences};

const SCHEMA: &str = r#"CREATE TABLE IF NOT EXISTS notifications_preferences (
    "userId" UUID PRIMARY KEY NOT NULL,
    preferences JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
)"#;
const MAX_UPDATE_ATTEMPTS: u32 = 12;

pub(crate) struct Store {
    data: DataStore<'static>,
    table: Identifier,
}

impl Store {
    pub(crate) async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        database.query(SCHEMA, &[]).await?;
        Ok(Self {
            data: DataStore::new(database),
            table: name("notifications_preferences"),
        })
    }

    pub(crate) async fn get(&self, user: Uuid) -> Result<Preferences, DatabaseError> {
        let current = self.load(user).await?;
        decode(current.as_ref())
    }

    pub(crate) async fn update(
        &self,
        user: Uuid,
        patch: &Patch,
    ) -> Result<Preferences, DatabaseError> {
        for _ in 0..MAX_UPDATE_ATTEMPTS {
            let current = self.load(user).await?;
            let mut merged = decode(current.as_ref())?;
            for (event, update) in patch {
                merged.entry(event.clone()).or_default().merge(update);
            }
            let value = serde_json::to_value(&merged).map_err(|_| decode_error())?;
            let now = Utc::now();
            let committed = if let Some(current) = &current {
                let expected = match current {
                    Cell::Json(value) => Parameter::Json(value),
                    Cell::Text(value) => Parameter::Text(value),
                    _ => return Err(decode_error()),
                };
                let filters = [
                    owner(user),
                    Filter {
                        column: name("preferences"),
                        comparison: Comparison::Equal(expected),
                    },
                ];
                let fields = [
                    (name("preferences"), Parameter::Json(&value)),
                    (name("updatedAt"), Parameter::Timestamp(now)),
                ];
                !self
                    .data
                    .update_where(&self.table, &filters, &fields)
                    .await?
                    .is_empty()
            } else {
                let fields = [
                    (name("userId"), Parameter::Uuid(user)),
                    (name("preferences"), Parameter::Json(&value)),
                    (name("createdAt"), Parameter::Timestamp(now)),
                    (name("updatedAt"), Parameter::Timestamp(now)),
                ];
                self.data
                    .create(&self.table, &fields, &[name("userId")])
                    .await?
                    .is_some()
            };
            if committed {
                return Ok(merged);
            }
        }
        Err(DatabaseError::new(ErrorKind::Query, None, None))
    }

    async fn load(&self, user: Uuid) -> Result<Option<Cell>, DatabaseError> {
        self.data
            .find_one(&self.table, &[owner(user)])
            .await?
            .map(|mut row| row.remove("preferences").ok_or_else(decode_error))
            .transpose()
    }
}

fn decode(value: Option<&Cell>) -> Result<Preferences, DatabaseError> {
    match value {
        None => Ok(Preferences::new()),
        Some(Cell::Json(value)) => {
            serde_json::from_value(value.clone()).map_err(|_| decode_error())
        }
        Some(Cell::Text(value)) => serde_json::from_str(value).map_err(|_| decode_error()),
        _ => Err(decode_error()),
    }
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn owner(user: Uuid) -> Filter<'static> {
    Filter {
        column: name("userId"),
        comparison: Comparison::Equal(Parameter::Uuid(user)),
    }
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
