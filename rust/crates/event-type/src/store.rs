use std::{fmt, sync::Arc};

use chrono::Utc;
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order},
    database::{Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row},
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    AvailabilityRule, CreateEventType, EventType, EventTypePatch, Issue, Settings, WeeklyRule,
    validate_event, validate_rules,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Debug)]
pub enum StoreError {
    Validation(Vec<Issue>),
    Database(DatabaseError),
}

impl fmt::Display for StoreError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Validation(_) => out.write_str("Event type validation failed"),
            Self::Database(error) => error.fmt(out),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<DatabaseError> for StoreError {
    fn from(value: DatabaseError) -> Self {
        Self::Database(value)
    }
}

#[derive(Clone)]
pub struct EventTypeStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

type Fields<'a> = Vec<(Identifier, Parameter<'a>)>;

impl EventTypeStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> Result<Self, DatabaseError> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        let mut transaction = database.begin().await?;
        for statement in schema
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction.query(statement, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self { database, dialect })
    }

    pub async fn list(
        &self,
        owner_id: Uuid,
        include_inactive: bool,
    ) -> Result<Vec<EventType>, StoreError> {
        let mut filters = vec![equal("owner_id", Parameter::Uuid(owner_id))];
        if !include_inactive {
            filters.push(active());
        }
        let rows = self
            .data()
            .find_all(
                &column("event_types"),
                &filters,
                &order(&["position", "created_at", "id"]),
            )
            .await?;
        Ok(rows.into_iter().map(decode).collect::<Result<_, _>>()?)
    }

    pub async fn by_slug(&self, slug: &str) -> Result<Option<EventType>, StoreError> {
        let row = self
            .data()
            .find_one(
                &column("event_types"),
                &[equal("slug", Parameter::Text(slug)), active()],
            )
            .await?;
        Ok(row.map(decode).transpose()?)
    }

    pub async fn get(&self, id: Uuid, owner_id: Uuid) -> Result<Option<EventType>, StoreError> {
        let row = self
            .data()
            .find_one(&column("event_types"), &owned_event(id, owner_id))
            .await?;
        Ok(row.map(decode).transpose()?)
    }

    pub async fn create(
        &self,
        owner_id: Uuid,
        input: &CreateEventType,
    ) -> Result<EventType, StoreError> {
        validate_event(Some(&input.name), Some(&input.slug), &input.settings)?;
        let now = Utc::now();
        let mut fields = vec![
            (column("id"), Parameter::Uuid(Uuid::new_v4())),
            (column("owner_id"), Parameter::Uuid(owner_id)),
            (column("name"), Parameter::Text(&input.name)),
            (column("slug"), Parameter::Text(&input.slug)),
            (column("created_at"), Parameter::Timestamp(now)),
            (column("updated_at"), Parameter::Timestamp(now)),
        ];
        add_settings(&mut fields, &input.settings);
        let row = self
            .data()
            .create(&column("event_types"), &fields, &[])
            .await?
            .ok_or_else(decode_error)?;
        Ok(decode(row)?)
    }

    pub async fn update(
        &self,
        id: Uuid,
        owner_id: Uuid,
        patch: &EventTypePatch,
    ) -> Result<Option<EventType>, StoreError> {
        validate_event(
            patch.name.as_deref(),
            patch.slug.as_deref(),
            &patch.settings,
        )?;
        let mut fields = Vec::new();
        for (key, value) in [
            ("name", patch.name.as_deref()),
            ("slug", patch.slug.as_deref()),
        ] {
            if let Some(value) = value {
                fields.push((column(key), Parameter::Text(value)));
            }
        }
        add_settings(&mut fields, &patch.settings);
        if fields.is_empty() {
            return self.get(id, owner_id).await;
        }
        fields.push((column("updated_at"), Parameter::Timestamp(Utc::now())));
        let rows = self
            .data()
            .update_where(&column("event_types"), &owned_event(id, owner_id), &fields)
            .await?;
        Ok(rows.into_iter().next().map(decode).transpose()?)
    }

    pub async fn remove(&self, id: Uuid, owner_id: Uuid) -> Result<bool, StoreError> {
        let count = self
            .data()
            .delete_count(&column("event_types"), &owned_event(id, owner_id))
            .await?;
        Ok(count > 0)
    }

    pub async fn list_rules(&self, owner_id: Uuid) -> Result<Vec<AvailabilityRule>, StoreError> {
        Ok(list_rules(&self.data(), owner_id).await?)
    }

    pub async fn replace_rules(
        &self,
        owner_id: Uuid,
        rules: &[WeeklyRule],
    ) -> Result<Vec<AvailabilityRule>, StoreError> {
        validate_rules(rules)?;
        let mut transaction = self.database.begin().await?;
        if self.dialect == Dialect::Postgres {
            // Lock even when no previous row exists for this owner.
            let (upper, lower) = owner_id.as_u64_pair();
            let lock_key = (upper ^ lower ^ 0x6176_6169_6c61_626c) as i64;
            transaction
                .query(
                    "SELECT 1 FROM pg_advisory_xact_lock($1)",
                    &[Parameter::Integer(lock_key)],
                )
                .await?;
        }
        let data = DataStore::in_transaction(transaction.as_mut());
        let table = column("availability_rules");
        data.delete_count(&table, &[equal("user_id", Parameter::Uuid(owner_id))])
            .await?;
        let now = Utc::now();
        for rule in rules {
            let fields = [
                (column("id"), Parameter::Uuid(Uuid::new_v4())),
                (column("user_id"), Parameter::Uuid(owner_id)),
                (
                    column("day_of_week"),
                    Parameter::Integer(i64::from(rule.day_of_week)),
                ),
                (
                    column("start_minute"),
                    Parameter::Integer(i64::from(rule.start_minute)),
                ),
                (
                    column("end_minute"),
                    Parameter::Integer(i64::from(rule.end_minute)),
                ),
                (column("timezone"), Parameter::Text(&rule.timezone)),
                (column("created_at"), Parameter::Timestamp(now)),
            ];
            data.create(&table, &fields, &[]).await?;
        }
        let current = list_rules(&data, owner_id).await?;
        transaction.commit().await?;
        Ok(current)
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

async fn list_rules(
    data: &DataStore<'_>,
    owner_id: Uuid,
) -> Result<Vec<AvailabilityRule>, DatabaseError> {
    let rows = data
        .find_all(
            &column("availability_rules"),
            &[equal("user_id", Parameter::Uuid(owner_id))],
            &order(&["day_of_week", "start_minute", "id"]),
        )
        .await?;
    rows.into_iter().map(decode).collect()
}

fn add_settings<'a>(fields: &mut Fields<'a>, settings: &'a Settings) {
    for (key, value) in [
        ("description", &settings.description),
        ("color", &settings.color),
    ] {
        if let Some(value) = value {
            let value = value
                .as_deref()
                .map_or(Parameter::Null(ParameterType::Text), Parameter::Text);
            fields.push((column(key), value));
        }
    }
    for (key, value) in [
        ("duration_minutes", settings.duration_minutes.map(i64::from)),
        (
            "buffer_before_minutes",
            settings.buffer_before_minutes.map(i64::from),
        ),
        (
            "buffer_after_minutes",
            settings.buffer_after_minutes.map(i64::from),
        ),
        (
            "min_notice_minutes",
            settings.min_notice_minutes.map(i64::from),
        ),
        ("position", settings.position.map(i64::from)),
    ] {
        if let Some(value) = value {
            fields.push((column(key), Parameter::Integer(value)));
        }
    }
    for (key, value) in [
        ("requires_confirmation", settings.requires_confirmation),
        ("is_active", settings.is_active),
    ] {
        if let Some(value) = value {
            fields.push((column(key), Parameter::Boolean(value)));
        }
    }
    if let Some(value) = settings.max_per_day {
        let value = value.map_or(Parameter::Null(ParameterType::Integer), |value| {
            Parameter::Integer(i64::from(value))
        });
        fields.push((column("max_per_day"), value));
    }
    if let Some(location) = settings.location_kind {
        fields.push((column("location_kind"), Parameter::Text(location.as_str())));
    }
    if let Some(value) = &settings.location_value {
        let value = if value.is_null() {
            Parameter::Null(ParameterType::Json)
        } else {
            Parameter::Json(value)
        };
        fields.push((column("location_value"), value));
    }
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("event type identifiers are static")
}

fn order(names: &[&str]) -> Vec<Order> {
    names
        .iter()
        .map(|name| Order {
            column: column(name),
            descending: false,
        })
        .collect()
}

fn equal<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn owned_event(id: Uuid, owner_id: Uuid) -> [Filter<'static>; 2] {
    [
        equal("id", Parameter::Uuid(id)),
        equal("owner_id", Parameter::Uuid(owner_id)),
    ]
}

fn active() -> Filter<'static> {
    equal("is_active", Parameter::Boolean(true))
}

fn decode<T: DeserializeOwned>(row: Row) -> Result<T, DatabaseError> {
    let values = row
        .into_iter()
        .map(|(key, cell)| {
            let value = match cell {
                Cell::Null => Value::Null,
                Cell::Text(value) if key == "location_value" => {
                    serde_json::from_str(&value).map_err(|_| decode_error())?
                }
                Cell::Text(value) => Value::String(value),
                Cell::Integer(value)
                    if matches!(key.as_str(), "is_active" | "requires_confirmation") =>
                {
                    Value::Bool(value != 0)
                }
                Cell::Integer(value) => Value::from(value),
                Cell::Boolean(value) => Value::Bool(value),
                Cell::Json(value) => value,
                _ => return Err(decode_error()),
            };
            Ok((key, value))
        })
        .collect::<Result<Map<String, Value>, _>>()?;
    serde_json::from_value(Value::Object(values)).map_err(|_| decode_error())
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
