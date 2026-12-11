use std::sync::{Arc, LazyLock};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, query_integer},
    database::{Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row},
};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    POSTGRESQL_SCHEMA_SQL, RoomType, RoomTypePage, SQLITE_SCHEMA_SQL,
    input::{CreateInput, ListQuery, UpdateInput},
};

static TABLE: LazyLock<Identifier> = LazyLock::new(|| identifier("room_types"));

type Result<T> = std::result::Result<T, DatabaseError>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone)]
pub struct RoomTypeStore {
    database: Arc<dyn Database>,
}

impl RoomTypeStore {
    pub async fn open(database: Arc<dyn Database>, dialect: Dialect) -> Result<Self> {
        let schema = match dialect {
            Dialect::Sqlite => SQLITE_SCHEMA_SQL,
            Dialect::Postgres => POSTGRESQL_SCHEMA_SQL,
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
        Ok(Self { database })
    }

    pub async fn create(&self, input: &CreateInput) -> Result<RoomType> {
        let now = Utc::now();
        let columns = [
            ("id", Parameter::Uuid(Uuid::new_v4())),
            ("propertyId", Parameter::Text(&input.property_id)),
            ("name", Parameter::Text(&input.name)),
            ("description", nullable_text(input.description.as_deref())),
            ("capacity", Parameter::Integer(i64::from(input.capacity))),
            (
                "baseRateCents",
                Parameter::Integer(i64::from(input.base_rate_cents)),
            ),
            ("currency", Parameter::Text(&input.currency)),
            ("amenities", Parameter::Json(&input.amenities)),
            ("photos", Parameter::Json(&input.photos)),
            (
                "totalUnits",
                Parameter::Integer(i64::from(input.total_units)),
            ),
            ("active", Parameter::Boolean(input.active)),
            ("metadata", nullable_json(input.metadata.as_ref())),
            ("createdAt", Parameter::Timestamp(now)),
            ("updatedAt", Parameter::Timestamp(now)),
        ]
        .map(|(name, value)| (identifier(name), value));
        let row = self
            .data()
            .create(&TABLE, &columns, &[])
            .await?
            .ok_or_else(decode_error)?;
        decode(row)
    }

    pub async fn read(&self, id: Uuid) -> Result<Option<RoomType>> {
        self.data()
            .find_by_id(&TABLE, Parameter::Uuid(id))
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn list(&self, options: &ListQuery) -> Result<RoomTypePage> {
        let mut filters = Vec::new();
        if let Some(property_id) = options.property_id.as_deref().filter(|id| !id.is_empty()) {
            filters.push(filter(
                "propertyId",
                Comparison::Equal(Parameter::Text(property_id)),
            ));
        }
        if options
            .active_only
            .as_deref()
            .is_some_and(|value| value != "false")
        {
            filters.push(filter(
                "active",
                Comparison::Equal(Parameter::Boolean(true)),
            ));
        }
        if let Some(min_capacity) = query_integer(options.min_capacity.as_deref()) {
            filters.push(filter(
                "capacity",
                Comparison::AtLeast(Parameter::Integer(min_capacity)),
            ));
        }
        let (page, pagination) = options.pagination();
        let order = [
            Order {
                column: identifier("capacity"),
                descending: true,
            },
            Order {
                column: identifier("id"),
                descending: false,
            },
        ];
        let (rows, total) = self
            .data()
            .find_many_with_count(&TABLE, &filters, &order, pagination)
            .await?;
        Ok(RoomTypePage {
            data: rows.into_iter().map(decode).collect::<Result<_>>()?,
            total,
            page,
            limit: pagination.limit.get(),
        })
    }

    pub async fn patch(&self, id: Uuid, input: &UpdateInput) -> Result<Option<RoomType>> {
        let proposed = [
            ("name", input.name.as_deref().map(Parameter::Text)),
            (
                "description",
                input
                    .description
                    .as_ref()
                    .map(|value| nullable_text(value.as_deref())),
            ),
            (
                "capacity",
                input
                    .capacity
                    .map(|number| Parameter::Integer(i64::from(number))),
            ),
            (
                "baseRateCents",
                input
                    .base_rate_cents
                    .map(|number| Parameter::Integer(i64::from(number))),
            ),
            ("currency", input.currency.as_deref().map(Parameter::Text)),
            ("amenities", input.amenities.as_ref().map(Parameter::Json)),
            ("photos", input.photos.as_ref().map(Parameter::Json)),
            (
                "totalUnits",
                input
                    .total_units
                    .map(|number| Parameter::Integer(i64::from(number))),
            ),
            ("active", input.active.map(Parameter::Boolean)),
            (
                "metadata",
                input
                    .metadata
                    .as_ref()
                    .map(|value| nullable_json(value.as_ref())),
            ),
        ];
        let mut fields = proposed
            .into_iter()
            .filter_map(|(name, value)| Some((identifier(name), value?)))
            .collect::<Vec<_>>();
        if !fields.is_empty() {
            fields.push((identifier("updatedAt"), Parameter::Timestamp(Utc::now())));
        }
        self.data()
            .update_by_id(&TABLE, Parameter::Uuid(id), &fields)
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn delete(&self, id: Uuid) -> Result<bool> {
        self.data()
            .delete_count(
                &TABLE,
                &[filter("id", Comparison::Equal(Parameter::Uuid(id)))],
            )
            .await
            .map(|count| count > 0)
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(Arc::clone(&self.database))
    }
}

/// Parses a stored JSON value (or JSON-encoded string) into a list of strings.
pub fn parse_string_array(raw: Option<&Value>) -> Vec<String> {
    let parsed;
    let candidate = match raw {
        Some(Value::String(text)) => {
            parsed = serde_json::from_str::<Value>(text).ok();
            parsed.as_ref()
        }
        other => other,
    };
    match candidate {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect(),
        _ => Vec::new(),
    }
}

/// Parses a stored JSON value (or JSON-encoded string) into a metadata object map.
pub fn parse_metadata(raw: Option<&Value>) -> Option<Map<String, Value>> {
    match raw {
        Some(Value::String(text)) => serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|value| value.as_object().cloned()),
        Some(Value::Object(map)) => Some(map.clone()),
        _ => None,
    }
}

fn decode(mut row: Row) -> Result<RoomType> {
    let id = text(&mut row, "id")?.parse().map_err(|_| decode_error())?;
    let description = optional_text(row.remove("description")).filter(|value| !value.is_empty());
    let metadata_val = json(row.remove("metadata"));
    let metadata = parse_metadata(metadata_val.as_ref());
    let active = match row.remove("active") {
        Some(Cell::Boolean(value)) => value,
        Some(Cell::Integer(value)) => value != 0,
        _ => return Err(decode_error()),
    };
    let amenities_val = json(row.remove("amenities"));
    let photos_val = json(row.remove("photos"));
    Ok(RoomType {
        id,
        property_id: text(&mut row, "propertyId")?,
        name: text(&mut row, "name")?,
        description,
        capacity: integer(&mut row, "capacity")?,
        base_rate_cents: integer(&mut row, "baseRateCents")?,
        currency: text(&mut row, "currency")?,
        amenities: parse_string_array(amenities_val.as_ref()),
        photos: parse_string_array(photos_val.as_ref()),
        total_units: integer(&mut row, "totalUnits")?,
        active,
        metadata,
        created_at: timestamp(&mut row, "createdAt")?,
        updated_at: timestamp(&mut row, "updatedAt")?,
    })
}

fn timestamp(row: &mut Row, key: &str) -> Result<String> {
    let value = text(row, key)?;
    Ok(DateTime::parse_from_rfc3339(&value).map_or(value, |date| {
        date.with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
    }))
}

fn text(row: &mut Row, key: &str) -> Result<String> {
    optional_text(row.remove(key)).ok_or_else(decode_error)
}

fn optional_text(cell: Option<Cell>) -> Option<String> {
    match cell {
        Some(Cell::Text(value)) => Some(value),
        _ => None,
    }
}

fn integer(row: &mut Row, key: &str) -> Result<i32> {
    match row.remove(key) {
        Some(Cell::Integer(value)) => value.try_into().map_err(|_| decode_error()),
        _ => Err(decode_error()),
    }
}

fn json(raw: Option<Cell>) -> Option<Value> {
    match raw {
        Some(Cell::Text(text) | Cell::Json(Value::String(text))) => {
            serde_json::from_str(&text).ok()
        }
        Some(Cell::Json(value)) => Some(value),
        _ => None,
    }
}

fn nullable_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn nullable_json(value: Option<&Value>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Json), Parameter::Json)
}

fn filter<'a>(name: &str, comparison: Comparison<'a>) -> Filter<'a> {
    Filter {
        column: identifier(name),
        comparison,
    }
}

fn identifier(name: &str) -> Identifier {
    Identifier::new(name).expect("room-type schema identifiers are valid")
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
