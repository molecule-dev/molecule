use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    database::{Cell, DatabaseError, ErrorKind, Row},
    workflow::{Definition, Event, Instance, Workflow},
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use uuid::Uuid;

pub(crate) fn workflow(mut row: Row) -> Result<Workflow, DatabaseError> {
    Ok(Workflow {
        id: uuid(&mut row, "id")?,
        definition: Definition {
            name: text(&mut row, "name")?,
            initial_state: text(&mut row, "initialState")?,
            states: json(&mut row, "states")?.ok_or_else(decode)?,
        },
        created_at: timestamp(&mut row, "createdAt")?,
        updated_at: timestamp(&mut row, "updatedAt")?,
    })
}

pub(crate) fn instance(mut row: Row) -> Result<Instance, DatabaseError> {
    Ok(Instance {
        id: uuid(&mut row, "id")?,
        workflow_id: uuid(&mut row, "workflowId")?,
        state: text(&mut row, "state")?,
        data: json(&mut row, "data")?.ok_or_else(decode)?,
        created_at: timestamp(&mut row, "createdAt")?,
        updated_at: timestamp(&mut row, "updatedAt")?,
    })
}

pub(crate) fn event(mut row: Row) -> Result<Event, DatabaseError> {
    Ok(Event {
        id: uuid(&mut row, "id")?,
        instance_id: uuid(&mut row, "instanceId")?,
        action: text(&mut row, "action")?,
        from_state: text(&mut row, "fromState")?,
        to_state: text(&mut row, "toState")?,
        data: optional_event_json(&mut row, "data"),
        created_at: timestamp(&mut row, "createdAt")?,
    })
}

fn uuid(row: &mut Row, key: &str) -> Result<Uuid, DatabaseError> {
    Uuid::parse_str(&text(row, key)?).map_err(|_| decode())
}

fn timestamp(row: &mut Row, key: &str) -> Result<String, DatabaseError> {
    DateTime::parse_from_rfc3339(&text(row, key)?)
        .map(|value| {
            value
                .with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        })
        .map_err(|_| decode())
}

fn optional_event_json<T: DeserializeOwned>(row: &mut Row, key: &str) -> Option<T> {
    match row.remove(key) {
        Some(Cell::Json(Value::String(value)) | Cell::Text(value)) if !value.is_empty() => {
            serde_json::from_str(&value).ok()
        }
        Some(Cell::Json(value)) if !value.is_null() => serde_json::from_value(value).ok(),
        _ => None,
    }
}

fn json<T: DeserializeOwned>(row: &mut Row, key: &str) -> Result<Option<T>, DatabaseError> {
    match row.remove(key) {
        Some(Cell::Json(Value::String(value)) | Cell::Text(value)) => {
            serde_json::from_str(&value).map(Some).map_err(|_| decode())
        }
        Some(Cell::Json(value)) => serde_json::from_value(value)
            .map(Some)
            .map_err(|_| decode()),
        Some(Cell::Null) => Ok(None),
        _ => Err(decode()),
    }
}

fn text(row: &mut Row, key: &str) -> Result<String, DatabaseError> {
    match row.remove(key) {
        Some(Cell::Text(value)) => Ok(value),
        _ => Err(decode()),
    }
}

pub(crate) fn decode() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
