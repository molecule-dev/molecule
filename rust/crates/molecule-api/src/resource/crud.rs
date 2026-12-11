//! Standard CRUD operations and query validation matching `@molecule/api-resource`.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::{
    Json,
    http::{HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{
    bond::Registry,
    data_store::{
        DataStoreProvider, FindManyOptions, OrderBy, OrderDirection, WhereCondition, WhereOperator,
    },
    i18n::{TranslateOptions, translate},
};

use super::{Error, HandlerFuture, WireMapping, adapt_handler};

/// Base properties shared by all Molecule resources.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseProps {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Metadata identifying a Molecule resource and its backing table/collection.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Resource {
    pub name: String,
    pub table_name: String,
}

impl Resource {
    pub fn new(name: impl Into<String>, table_name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            table_name: table_name.into(),
        }
    }
}

/// Single field validation failure matching Zod-formatted issue lists.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ValidationIssue {
    pub path: String,
    pub message: String,
}

/// Response payload variants produced by Molecule resource operations.
#[derive(Clone, Debug, PartialEq)]
pub enum ResourceBody<T = Map<String, Value>> {
    Props(T),
    List(Vec<T>),
    Error(Error),
}

/// Structured HTTP response returned by CRUD handlers before wire serialization.
#[derive(Clone, Debug, PartialEq)]
pub struct ResourceResponse<T = Map<String, Value>> {
    pub status_code: StatusCode,
    pub headers: BTreeMap<String, String>,
    pub body: ResourceBody<T>,
}

impl<T: Serialize> IntoResponse for ResourceResponse<T> {
    fn into_response(self) -> Response {
        let mut response = match self.body {
            ResourceBody::Props(props) => {
                (self.status_code, Json(json!({ "props": props }))).into_response()
            }
            ResourceBody::List(items) => (self.status_code, Json(items)).into_response(),
            ResourceBody::Error(error) => error.into_response(),
        };
        for (name, value) in self.headers {
            if let (Ok(header_name), Ok(header_value)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(&value),
            ) {
                response.headers_mut().insert(header_name, header_value);
            }
        }
        response
    }
}

/// Sort column supported by standard resource list queries.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum QueryOrderBy {
    CreatedAt,
    #[default]
    UpdatedAt,
}

impl QueryOrderBy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CreatedAt => "createdAt",
            Self::UpdatedAt => "updatedAt",
        }
    }
}

/// Cursor bounds (`before` / `after`) for standard resource list queries.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryCursor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

/// Validated resource query parameters matching `@molecule/api-resource` `querySchema`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    pub limit: u32,
    pub order_by: QueryOrderBy,
    pub order_direction: OrderDirection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<QueryCursor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<QueryCursor>,
}

impl Default for Query {
    fn default() -> Self {
        Self {
            limit: 100,
            order_by: QueryOrderBy::UpdatedAt,
            order_direction: OrderDirection::Desc,
            before: None,
            after: None,
        }
    }
}

/// Parse and validate untrusted JSON query parameters against `querySchema`.
pub fn parse_query(raw: &Value) -> Result<Query, Error> {
    let Some(map) = raw.as_object() else {
        return Err(Error::new(
            StatusCode::BAD_REQUEST,
            "resource.error.badRequest",
            "Query: Expected object",
        ));
    };
    let mut issues = Vec::new();
    let mut query = Query::default();

    if let Some(limit_val) = map.get("limit")
        && !limit_val.is_null()
    {
        let parsed = match limit_val {
            Value::Number(num) => num.as_i64(),
            Value::String(text) => text.trim().parse::<i64>().ok(),
            _ => None,
        };
        match parsed {
            Some(n) if (1..=10_000).contains(&n) => query.limit = n as u32,
            Some(n) if n < 1 => issues.push(ValidationIssue {
                path: "Query.limit".to_owned(),
                message: "Number must be greater than or equal to 1".to_owned(),
            }),
            Some(_) => issues.push(ValidationIssue {
                path: "Query.limit".to_owned(),
                message: "Number must be less than or equal to 10000".to_owned(),
            }),
            None => issues.push(ValidationIssue {
                path: "Query.limit".to_owned(),
                message: "Expected number".to_owned(),
            }),
        }
    }

    if let Some(order_by_val) = map.get("orderBy")
        && !order_by_val.is_null()
    {
        match order_by_val.as_str() {
            Some("createdAt") => query.order_by = QueryOrderBy::CreatedAt,
            Some("updatedAt") => query.order_by = QueryOrderBy::UpdatedAt,
            _ => issues.push(ValidationIssue {
                path: "Query.orderBy".to_owned(),
                message: "Invalid enum value. Expected 'createdAt' | 'updatedAt'".to_owned(),
            }),
        }
    }

    if let Some(dir_val) = map.get("orderDirection")
        && !dir_val.is_null()
    {
        match dir_val.as_str() {
            Some("asc") => query.order_direction = OrderDirection::Asc,
            Some("desc") => query.order_direction = OrderDirection::Desc,
            _ => issues.push(ValidationIssue {
                path: "Query.orderDirection".to_owned(),
                message: "Invalid enum value. Expected 'asc' | 'desc'".to_owned(),
            }),
        }
    }

    for (key, target) in [("before", &mut query.before), ("after", &mut query.after)] {
        if let Some(cursor_val) = map.get(key)
            && !cursor_val.is_null()
        {
            match cursor_val.as_object() {
                Some(obj) => {
                    let mut cursor = QueryCursor::default();
                    for (field, slot) in [
                        ("createdAt", &mut cursor.created_at),
                        ("updatedAt", &mut cursor.updated_at),
                    ] {
                        if let Some(val) = obj.get(field)
                            && !val.is_null()
                        {
                            match val.as_str() {
                                Some(s) => *slot = Some(s.to_owned()),
                                None => issues.push(ValidationIssue {
                                    path: format!("Query.{key}.{field}"),
                                    message: "Expected string".to_owned(),
                                }),
                            }
                        }
                    }
                    *target = Some(cursor);
                }
                None => issues.push(ValidationIssue {
                    path: format!("Query.{key}"),
                    message: "Expected object".to_owned(),
                }),
            }
        }
    }

    if !issues.is_empty() {
        return Err(Error::validation("resource.error.badRequest", &issues));
    }
    Ok(query)
}

fn now_iso_millis() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn translate_resource(
    bonds: Option<&Registry>,
    key: &'static str,
    default_value: &str,
    name: &str,
) -> String {
    let fallback = default_value.replace("{{name}}", name);
    match bonds {
        Some(bonds) => {
            let mut values = BTreeMap::new();
            values.insert(
                "name".to_owned(),
                crate::i18n::Interpolation::Text(name.to_owned()),
            );
            translate(
                bonds,
                key,
                Some(&values),
                TranslateOptions {
                    default_value: Some(&fallback),
                    ..TranslateOptions::default()
                },
            )
        }
        None => fallback,
    }
}

/// Standard resource `create` operation (`@molecule/api-resource/create.ts`).
///
/// Always assigns server-owned `id` (unless caller supplied a non-empty string), `createdAt`,
/// and `updatedAt`, preserving them even if `validate` strips base metadata fields.
pub async fn create<F>(
    resource: &Resource,
    store: &dyn DataStoreProvider,
    bonds: Option<&Registry>,
    mut props: Map<String, Value>,
    validate: F,
) -> ResourceResponse<Map<String, Value>>
where
    F: FnOnce(&Map<String, Value>) -> Result<Map<String, Value>, Vec<ValidationIssue>>,
{
    let id = props
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map_or_else(|| Uuid::new_v4().to_string(), str::to_owned);
    let now = now_iso_millis();
    props.insert("id".to_owned(), Value::String(id.clone()));
    props.insert("createdAt".to_owned(), Value::String(now.clone()));
    props.insert("updatedAt".to_owned(), Value::String(now.clone()));

    let mut validated = match validate(&props) {
        Ok(valid) => valid,
        Err(issues) => {
            return ResourceResponse {
                status_code: StatusCode::BAD_REQUEST,
                headers: BTreeMap::new(),
                body: ResourceBody::Error(Error::validation(
                    "resource.error.unknownError",
                    &issues,
                )),
            };
        }
    };
    validated.insert("id".to_owned(), Value::String(id));
    validated.insert("createdAt".to_owned(), Value::String(now.clone()));
    validated.insert("updatedAt".to_owned(), Value::String(now));

    match store.create(&resource.table_name, &validated).await {
        Ok(result) if result.affected > 0 => ResourceResponse {
            status_code: StatusCode::CREATED,
            headers: BTreeMap::new(),
            body: ResourceBody::Props(result.data.unwrap_or(validated)),
        },
        _ => ResourceResponse {
            status_code: StatusCode::BAD_REQUEST,
            headers: BTreeMap::new(),
            body: ResourceBody::Error(Error::new(
                StatusCode::BAD_REQUEST,
                "resource.error.unableToCreate",
                translate_resource(
                    bonds,
                    "resource.error.unableToCreate",
                    "Unable to create {{name}}.",
                    &resource.name,
                ),
            )),
        },
    }
}

/// Standard resource `read` operation (`@molecule/api-resource/read.ts`).
///
/// Short-circuits without querying the store if `preloaded` already carries the requested `id`.
pub async fn read(
    resource: &Resource,
    store: &dyn DataStoreProvider,
    bonds: Option<&Registry>,
    id: &str,
    preloaded: Option<Map<String, Value>>,
) -> ResourceResponse<Map<String, Value>> {
    if let Some(props) = preloaded
        && props.get("id").and_then(Value::as_str) == Some(id)
    {
        return ResourceResponse {
            status_code: StatusCode::OK,
            headers: BTreeMap::new(),
            body: ResourceBody::Props(props),
        };
    }
    match store
        .find_by_id(&resource.table_name, &Value::String(id.to_owned()))
        .await
    {
        Ok(Some(props)) => ResourceResponse {
            status_code: StatusCode::OK,
            headers: BTreeMap::new(),
            body: ResourceBody::Props(props),
        },
        _ => ResourceResponse {
            status_code: StatusCode::NOT_FOUND,
            headers: BTreeMap::new(),
            body: ResourceBody::Error(Error::not_found().localized(bonds)),
        },
    }
}

/// Standard resource `update` operation (`@molecule/api-resource/update.ts`).
///
/// Always refreshes server-owned `updatedAt`, preserving it even if `validate` strips it.
pub async fn update<F>(
    resource: &Resource,
    store: &dyn DataStoreProvider,
    bonds: Option<&Registry>,
    id: &str,
    mut props: Map<String, Value>,
    validate: F,
) -> ResourceResponse<Map<String, Value>>
where
    F: FnOnce(&Map<String, Value>) -> Result<Map<String, Value>, Vec<ValidationIssue>>,
{
    let now = now_iso_millis();
    props.insert("updatedAt".to_owned(), Value::String(now.clone()));

    let mut validated = match validate(&props) {
        Ok(valid) => valid,
        Err(issues) => {
            return ResourceResponse {
                status_code: StatusCode::BAD_REQUEST,
                headers: BTreeMap::new(),
                body: ResourceBody::Error(Error::validation(
                    "resource.error.unknownError",
                    &issues,
                )),
            };
        }
    };
    validated.insert("updatedAt".to_owned(), Value::String(now));

    match store
        .update_by_id(
            &resource.table_name,
            &Value::String(id.to_owned()),
            &validated,
        )
        .await
    {
        Ok(result) if result.affected > 0 => ResourceResponse {
            status_code: StatusCode::OK,
            headers: BTreeMap::new(),
            body: ResourceBody::Props(result.data.unwrap_or(validated)),
        },
        _ => ResourceResponse {
            status_code: StatusCode::BAD_REQUEST,
            headers: BTreeMap::new(),
            body: ResourceBody::Error(Error::new(
                StatusCode::BAD_REQUEST,
                "resource.error.unableToUpdate",
                translate_resource(
                    bonds,
                    "resource.error.unableToUpdate",
                    "Unable to update {{name}}.",
                    &resource.name,
                ),
            )),
        },
    }
}

/// Standard resource `del` operation (`@molecule/api-resource/del.ts`).
pub async fn del(
    resource: &Resource,
    store: &dyn DataStoreProvider,
    bonds: Option<&Registry>,
    id: &str,
) -> ResourceResponse<Map<String, Value>> {
    match store
        .delete_by_id(&resource.table_name, &Value::String(id.to_owned()))
        .await
    {
        Ok(result) if result.affected == 0 => ResourceResponse {
            status_code: StatusCode::NOT_FOUND,
            headers: BTreeMap::new(),
            body: ResourceBody::Error(Error::not_found().localized(bonds)),
        },
        Ok(_) => {
            let mut body = Map::new();
            body.insert("id".to_owned(), Value::String(id.to_owned()));
            ResourceResponse {
                status_code: StatusCode::OK,
                headers: BTreeMap::new(),
                body: ResourceBody::Props(body),
            }
        }
        Err(_) => ResourceResponse {
            status_code: StatusCode::BAD_REQUEST,
            headers: BTreeMap::new(),
            body: ResourceBody::Error(Error::new(
                StatusCode::BAD_REQUEST,
                "resource.error.unableToDelete",
                translate_resource(
                    bonds,
                    "resource.error.unableToDelete",
                    "Unable to delete {{name}}.",
                    &resource.name,
                ),
            )),
        },
    }
}

/// Standard resource `query` operation (`@molecule/api-resource/query.ts`).
///
/// Returns HTTP 200 with a bare JSON array `T[]` (not wrapped in `{ props }`).
pub async fn query(
    resource: &Resource,
    store: &dyn DataStoreProvider,
    bonds: Option<&Registry>,
    raw_query: &Value,
) -> ResourceResponse<Map<String, Value>> {
    let parsed = match parse_query(raw_query) {
        Ok(parsed) => parsed,
        Err(error) => {
            return ResourceResponse {
                status_code: StatusCode::BAD_REQUEST,
                headers: BTreeMap::new(),
                body: ResourceBody::Error(error),
            };
        }
    };

    let mut conditions = Vec::new();
    if let Some(before) = &parsed.before {
        if let Some(created_at) = &before.created_at {
            conditions.push(WhereCondition {
                field: "createdAt".to_owned(),
                operator: WhereOperator::Lt,
                value: Some(Value::String(created_at.clone())),
            });
        }
        if let Some(updated_at) = &before.updated_at {
            conditions.push(WhereCondition {
                field: "updatedAt".to_owned(),
                operator: WhereOperator::Lt,
                value: Some(Value::String(updated_at.clone())),
            });
        }
    }
    if let Some(after) = &parsed.after {
        if let Some(created_at) = &after.created_at {
            conditions.push(WhereCondition {
                field: "createdAt".to_owned(),
                operator: WhereOperator::Gt,
                value: Some(Value::String(created_at.clone())),
            });
        }
        if let Some(updated_at) = &after.updated_at {
            conditions.push(WhereCondition {
                field: "updatedAt".to_owned(),
                operator: WhereOperator::Gt,
                value: Some(Value::String(updated_at.clone())),
            });
        }
    }

    let options = FindManyOptions {
        conditions: (!conditions.is_empty()).then_some(conditions),
        order_by: Some(vec![OrderBy {
            field: parsed.order_by.as_str().to_owned(),
            direction: parsed.order_direction,
        }]),
        limit: Some(parsed.limit),
        offset: None,
        select: None,
    };

    match store.find_many(&resource.table_name, options).await {
        Ok(items) => ResourceResponse {
            status_code: StatusCode::OK,
            headers: BTreeMap::new(),
            body: ResourceBody::List(items),
        },
        Err(_) => ResourceResponse {
            status_code: StatusCode::BAD_REQUEST,
            headers: BTreeMap::new(),
            body: ResourceBody::Error(
                Error::new(
                    StatusCode::BAD_REQUEST,
                    "resource.error.badRequest",
                    "Bad request.",
                )
                .localized(bonds),
            ),
        },
    }
}

/// Run a structured resource handler through an optional `WireMapping` and convert unexpected
/// handler errors into a logged, localized `500 resource.error.unknownError` response.
pub async fn create_request_handler<Request, Err>(
    bonds: Option<Arc<Registry>>,
    original: &Request,
    handler: impl for<'a> FnOnce(&'a Request) -> HandlerFuture<'a, Result<Option<Response>, Err>>,
    mapping: Option<&dyn WireMapping<Request, Err>>,
) -> Option<Response>
where
    Request: Send + Sync,
    Err: std::fmt::Display,
{
    match adapt_handler(original, handler, mapping).await {
        Ok(response) => response,
        Err(error) => {
            let error = super::helpers::send_server_error(
                bonds.as_deref(),
                "resource.error.unknownError",
                "Unknown error.",
                &format!("Resource request handler failed: {error}"),
            );
            Some(error.into_response())
        }
    }
}
