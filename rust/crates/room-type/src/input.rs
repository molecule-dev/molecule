use std::num::NonZeroU32;

use molecule_api::{
    data_store::{Page, query_integer},
    middleware::validation::query_values,
};
use serde_json::{Map, Value};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvalidInput {
    pub key: &'static str,
    pub update_message: &'static str,
}

const FIELDS_REQUIRED: InvalidInput = InvalidInput {
    key: "roomType.error.fieldsRequired",
    update_message: "Invalid room-type payload",
};
const INVALID_CAPACITY: InvalidInput = InvalidInput {
    key: "roomType.error.invalidCapacity",
    update_message: "capacity must be a positive number",
};
const INVALID_RATE: InvalidInput = InvalidInput {
    key: "roomType.error.invalidRate",
    update_message: "baseRateCents must be a non-negative number",
};
const INVALID_UNITS: InvalidInput = InvalidInput {
    key: "roomType.error.invalidTotalUnits",
    update_message: "totalUnits must be a non-negative number",
};

#[derive(Clone, Debug, PartialEq)]
pub struct CreateInput {
    pub property_id: String,
    pub name: String,
    pub description: Option<String>,
    pub capacity: i32,
    pub base_rate_cents: i32,
    pub currency: String,
    pub amenities: Value,
    pub photos: Value,
    pub total_units: i32,
    pub active: bool,
    pub metadata: Option<Value>,
}

impl CreateInput {
    pub fn parse(input: &Value) -> Result<Self, InvalidInput> {
        let fields = input.as_object().ok_or(FIELDS_REQUIRED)?;
        let property_id = required_text(fields, "propertyId")?;
        let name = required_text(fields, "name")?;
        let currency = required_text(fields, "currency")?;
        let capacity = number(fields.get("capacity"), 1).ok_or(INVALID_CAPACITY)?;
        let base_rate_cents = number(fields.get("baseRateCents"), 0).ok_or(INVALID_RATE)?;
        let total_units = number(fields.get("totalUnits"), 0).ok_or(INVALID_UNITS)?;
        Ok(Self {
            property_id,
            name,
            description: fields
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_owned),
            capacity,
            base_rate_cents,
            currency,
            amenities: create_collection(fields.get("amenities")),
            photos: create_collection(fields.get("photos")),
            total_units,
            active: fields
                .get("active")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            metadata: object(fields.get("metadata")),
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct UpdateInput {
    pub name: Option<String>,
    pub description: Option<Option<String>>,
    pub capacity: Option<i32>,
    pub base_rate_cents: Option<i32>,
    pub currency: Option<String>,
    pub amenities: Option<Value>,
    pub photos: Option<Value>,
    pub total_units: Option<i32>,
    pub active: Option<bool>,
    pub metadata: Option<Option<Value>>,
}

impl UpdateInput {
    pub fn parse(input: &Value) -> Result<Self, InvalidInput> {
        let fields = input.as_object().ok_or(FIELDS_REQUIRED)?;
        let description = match fields.get("description") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(text)) => Some(Some(text.clone())),
            Some(_) => return Err(FIELDS_REQUIRED),
        };
        Ok(Self {
            capacity: optional_number(fields.get("capacity"), 1, INVALID_CAPACITY)?,
            base_rate_cents: optional_number(fields.get("baseRateCents"), 0, INVALID_RATE)?,
            total_units: optional_number(fields.get("totalUnits"), 0, INVALID_UNITS)?,
            name: optional_text(fields, "name")?,
            currency: optional_text(fields, "currency")?,
            description,
            amenities: fields.get("amenities").cloned(),
            photos: fields.get("photos").cloned(),
            active: fields
                .get("active")
                .map(|value| value.as_bool().ok_or(FIELDS_REQUIRED))
                .transpose()?,
            metadata: fields.get("metadata").map(|value| object(Some(value))),
        })
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ListQuery {
    pub property_id: Option<String>,
    pub active_only: Option<String>,
    pub min_capacity: Option<String>,
    pub page: Option<String>,
    pub limit: Option<String>,
}

impl ListQuery {
    pub fn from_url(query: &str) -> Self {
        let values = query_values(query);
        let scalar = |key| values.get(key).and_then(Value::as_str).map(str::to_owned);
        let numeric = |key| {
            values
                .get(key)
                .and_then(|value| match value {
                    Value::Array(values) => values.first(),
                    value => Some(value),
                })
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        Self {
            property_id: scalar("propertyId"),
            active_only: scalar("activeOnly"),
            min_capacity: numeric("minCapacity"),
            page: numeric("page"),
            limit: numeric("limit"),
        }
    }

    pub fn pagination(&self) -> (u32, Page) {
        let default_limit = NonZeroU32::new(20).expect("page size is nonzero");
        let max_limit = NonZeroU32::new(100).expect("page size is nonzero");
        let mut pagination =
            Page::from_query(self.limit.as_deref(), None, default_limit, max_limit);
        let page = query_integer(self.page.as_deref())
            .unwrap_or(1)
            .clamp(1, i64::from(u32::MAX)) as u32;
        pagination.offset = (page - 1).saturating_mul(pagination.limit.get());
        (page, pagination)
    }
}

fn required_text(fields: &Map<String, Value>, key: &str) -> Result<String, InvalidInput> {
    optional_text(fields, key)?
        .filter(|value| !value.is_empty())
        .ok_or(FIELDS_REQUIRED)
}

fn optional_text(fields: &Map<String, Value>, key: &str) -> Result<Option<String>, InvalidInput> {
    fields
        .get(key)
        .map(|value| value.as_str().map(str::to_owned).ok_or(FIELDS_REQUIRED))
        .transpose()
}

fn number(value: Option<&Value>, minimum: i32) -> Option<i32> {
    let value = value?.as_f64()?;
    (value.fract() == 0.0 && (f64::from(minimum)..=f64::from(i32::MAX)).contains(&value))
        .then_some(value as i32)
}

fn optional_number(
    value: Option<&Value>,
    minimum: i32,
    error: InvalidInput,
) -> Result<Option<i32>, InvalidInput> {
    value
        .map(|value| number(Some(value), minimum).ok_or(error))
        .transpose()
}

fn create_collection(value: Option<&Value>) -> Value {
    value
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()))
}

fn object(value: Option<&Value>) -> Option<Value> {
    value.filter(|value| value.is_object()).cloned()
}
