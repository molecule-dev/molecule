//! Runtime JSON validation guards for `DataStore` query arguments (`@molecule/api-database/query-guards`).

use std::{error::Error, fmt};

use serde_json::Value;

const VALID_OPERATORS: &[&str] = &[
    "=",
    "!=",
    "<",
    ">",
    "<=",
    ">=",
    "in",
    "not_in",
    "like",
    "ilike",
    "is_null",
    "is_not_null",
];

const FIND_MANY_OPTION_KEYS: &[&str] = &["where", "orderBy", "limit", "offset", "select"];

/// Validation error raised before a malformed filter or options object reaches a `DataStore`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueryGuardError {
    message: String,
}

impl QueryGuardError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for QueryGuardError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl Error for QueryGuardError {}

fn shape_of(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn assert_condition_array(
    value: Option<&Value>,
    label: &str,
    optional: bool,
) -> Result<(), QueryGuardError> {
    let Some(value) = value else {
        if optional {
            return Ok(());
        }
        return Err(QueryGuardError::new(format!(
            "{label}: expected an ARRAY of {{ field, operator, value }} conditions; got undefined."
        )));
    };
    if value.is_null() {
        return Err(QueryGuardError::new(format!(
            "{label}: expected an ARRAY of {{ field, operator, value }} conditions; got null."
        )));
    }
    if let Value::Object(map) = value {
        if map.contains_key("where") {
            return Err(QueryGuardError::new(format!(
                "{label}: expected the condition ARRAY itself, not an object wrapping `where` — pass the array directly instead of {{ where: [...] }}."
            )));
        }
        return Err(QueryGuardError::new(format!(
            "{label}: expected an ARRAY of {{ field, operator, value }} conditions; got object."
        )));
    }
    let Value::Array(items) = value else {
        return Err(QueryGuardError::new(format!(
            "{label}: expected an ARRAY of {{ field, operator, value }} conditions; got {}.",
            shape_of(value)
        )));
    };
    for (index, item) in items.iter().enumerate() {
        let Some(object) = item.as_object() else {
            return Err(QueryGuardError::new(format!(
                "{label}[{index}] must be a condition object {{ field, operator, value }}; got {}.",
                shape_of(item)
            )));
        };
        if !object
            .get("field")
            .and_then(Value::as_str)
            .is_some_and(|field| !field.is_empty())
        {
            return Err(QueryGuardError::new(format!(
                "{label}[{index}].field must be a non-empty column name string."
            )));
        }
        if !object
            .get("operator")
            .and_then(Value::as_str)
            .is_some_and(|operator| VALID_OPERATORS.contains(&operator))
        {
            return Err(QueryGuardError::new(format!(
                "{label}[{index}].operator must be a valid comparison operator."
            )));
        }
    }
    Ok(())
}

/// Validate a required array of `WhereCondition` JSON objects before executing a query.
pub fn assert_where_conditions(where_clause: &Value, caller: &str) -> Result<(), QueryGuardError> {
    assert_condition_array(
        Some(where_clause),
        &format!("{caller}(table, where)"),
        false,
    )
}

/// Validate an optional array of `WhereCondition` JSON objects (`count(table, where)`).
pub fn assert_optional_where_conditions(
    where_clause: Option<&Value>,
) -> Result<(), QueryGuardError> {
    assert_condition_array(where_clause, "count(table, where)", true)
}

/// Validate the options object passed to `findMany(table, options)`.
pub fn assert_find_many_options(options: Option<&Value>) -> Result<(), QueryGuardError> {
    let label = "findMany(table, options)";
    let Some(options) = options else {
        return Ok(());
    };
    if options.is_array() {
        return Err(QueryGuardError::new(format!(
            "{label}: the second argument must be an options OBJECT like {{ where: [{{ field, operator, value }}] }}, not a bare condition array. findOne and count take the condition array itself; findMany wraps it in `where` — did you mean {{ where: [...] }}?"
        )));
    }
    let Some(map) = options.as_object() else {
        return Err(QueryGuardError::new(format!(
            "{label}: the second argument must be an object like {{ where: [...] }} (or omitted); got {}.",
            shape_of(options)
        )));
    };
    let unexpected: Vec<&String> = map
        .keys()
        .filter(|key| !FIND_MANY_OPTION_KEYS.contains(&key.as_str()))
        .collect();
    if !unexpected.is_empty() {
        let list = unexpected
            .iter()
            .map(|key| format!("\"{key}\""))
            .collect::<Vec<_>>()
            .join(", ");
        let looks_like_condition = unexpected
            .iter()
            .any(|key| matches!(key.as_str(), "field" | "operator" | "value"));
        let looks_like_filter_alias = unexpected
            .iter()
            .any(|key| matches!(key.as_str(), "conditions" | "filter" | "filters"));
        let hint = if looks_like_condition {
            " The object looks like a single condition: conditions go in an ARRAY under `where`, e.g. { where: [{ field, operator, value }] }."
        } else if looks_like_filter_alias {
            " Filters belong under `where`: { where: [{ field, operator, value }] }."
        } else {
            " A filter is silently ignored unless it is under `where`; the options are where, orderBy, limit, offset and select."
        };
        return Err(QueryGuardError::new(format!(
            "{label}: unknown option(s) {list}.{hint}"
        )));
    }

    assert_condition_array(map.get("where"), &format!("{label}.where"), true)?;

    if let Some(order_by) = map.get("orderBy") {
        let Some(entries) = order_by.as_array() else {
            return Err(QueryGuardError::new(format!(
                "{label}.orderBy must be an ARRAY of {{ field, direction }} objects; got {}.",
                shape_of(order_by)
            )));
        };
        for (index, order) in entries.iter().enumerate() {
            let valid = order
                .as_object()
                .and_then(|obj| obj.get("field"))
                .and_then(Value::as_str)
                .is_some_and(|field| !field.is_empty());
            if !valid {
                return Err(QueryGuardError::new(format!(
                    "{label}.orderBy[{index}] must be an object like {{ field: 'createdAt', direction: 'desc' }}."
                )));
            }
        }
    }

    if let Some(select) = map.get("select") {
        let Some(columns) = select.as_array() else {
            return Err(QueryGuardError::new(format!(
                "{label}.select must be an ARRAY of column names; got {}.",
                shape_of(select)
            )));
        };
        for (index, column) in columns.iter().enumerate() {
            if !column.as_str().is_some_and(|col| !col.is_empty()) {
                return Err(QueryGuardError::new(format!(
                    "{label}.select[{index}] must be a non-empty column name string; got {}.",
                    shape_of(column)
                )));
            }
        }
    }

    Ok(())
}
