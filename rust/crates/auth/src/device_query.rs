use molecule_api::middleware::validation::{Order, coerce_number, query_values};
use serde_json::Value;

#[derive(Clone, Copy)]
pub(crate) enum TimestampField {
    Created,
    Updated,
}

impl TimestampField {
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Created => "createdAt",
            Self::Updated => "updatedAt",
        }
    }
}

pub(crate) enum Cursor {
    Before(TimestampField, String),
    After(TimestampField, String),
}

impl Cursor {
    pub(crate) fn parts(&self) -> (TimestampField, &'static str, &str) {
        match self {
            Self::Before(field, value) => (*field, "<", value),
            Self::After(field, value) => (*field, ">", value),
        }
    }
}

pub(crate) struct DeviceQuery {
    pub(crate) limit: i64,
    pub(crate) field: TimestampField,
    pub(crate) order: Order,
    pub(crate) cursors: Vec<Cursor>,
}

impl DeviceQuery {
    pub(crate) fn parse(raw: &str) -> Self {
        let fields = query_values(raw);
        let limit = fields.get("limit").map_or(100.0, coerce_number);
        let limit = if limit.is_nan() || limit == 0.0 {
            100
        } else {
            limit.clamp(1.0, 500.0) as i64
        };
        let field = match fields.get("orderBy").and_then(Value::as_str) {
            Some("createdAt") => TimestampField::Created,
            _ => TimestampField::Updated,
        };
        let order = match fields.get("orderDirection").and_then(Value::as_str) {
            Some("asc") => Order::Asc,
            _ => Order::Desc,
        };
        let mut cursors = Vec::new();
        for field in [TimestampField::Created, TimestampField::Updated] {
            let timestamp = field.name();
            if let Some(value) = fields
                .get(&format!("before[{timestamp}]"))
                .and_then(cursor_value)
            {
                cursors.push(Cursor::Before(field, value));
            }
            if let Some(value) = fields
                .get(&format!("after[{timestamp}]"))
                .and_then(cursor_value)
            {
                cursors.push(Cursor::After(field, value));
            }
        }
        Self {
            limit,
            field,
            order,
            cursors,
        }
    }
}

fn cursor_value(value: &Value) -> Option<String> {
    match value {
        Value::String(value) if !value.is_empty() => Some(value.clone()),
        Value::Array(values) => Some(
            values
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(","),
        ),
        _ => None,
    }
}
