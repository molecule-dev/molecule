//! DuckDB `DataStoreProvider` implementation with cached JSON-column parsing and ambient
//! transaction participation.

use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
};

use molecule_api::{
    data_store::{
        DataStoreProvider, FindManyOptions, Identifier, MutationResult, OrderDirection,
        WhereCondition, WhereOperator,
    },
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
        has_active_transaction, query_in_context,
    },
};
use serde_json::{Map, Value};

use crate::values::parse_json_columns;

const MAX_DEFAULT_LIMIT: u32 = 10_000;

/// DuckDB `DataStoreProvider` matching `@molecule/api-database-duckdb`'s `createStore(pool)`.
///
/// Introspects `information_schema.columns` to parse DuckDB `JSON` columns (which DuckDB returns as
/// `VARCHAR`) back into structured JSON values, joins ambient transactions via `query_in_context`,
/// auto-generates UUID `id` values on `create` when omitted, and guards bulk mutations against
/// unscoped empty filters.
pub struct DuckDbStore {
    database: Arc<dyn Database>,
    json_columns_cache: Mutex<BTreeMap<String, BTreeSet<String>>>,
}

impl DuckDbStore {
    pub fn new(database: Arc<dyn Database>) -> Self {
        Self {
            database,
            json_columns_cache: Mutex::new(BTreeMap::new()),
        }
    }

    async fn json_columns_for(&self, table: &str) -> BTreeSet<String> {
        let cacheable = !has_active_transaction();
        if cacheable
            && let Ok(guard) = self.json_columns_cache.lock()
            && let Some(cached) = guard.get(table)
        {
            return cached.clone();
        }
        let query = query_in_context(
            self.database.as_ref(),
            "SELECT column_name FROM information_schema.columns WHERE table_name = ? AND data_type = 'JSON'",
            &[Parameter::Text(table)],
        )
        .await;
        let columns = match query {
            Ok(result) => result
                .rows
                .into_iter()
                .filter_map(|row| match row.get("column_name") {
                    Some(Cell::Text(name)) => Some(name.to_ascii_lowercase()),
                    _ => None,
                })
                .collect::<BTreeSet<_>>(),
            Err(_) => {
                if cacheable && let Ok(mut guard) = self.json_columns_cache.lock() {
                    guard.remove(table);
                }
                return BTreeSet::new();
            }
        };
        if cacheable && let Ok(mut guard) = self.json_columns_cache.lock() {
            guard.insert(table.to_owned(), columns.clone());
        }
        columns
    }

    async fn query_rows(
        &self,
        table: &str,
        sql: &str,
        parameters: &[Parameter<'_>],
    ) -> Result<(Vec<Map<String, Value>>, Option<u64>), DatabaseError> {
        let mut result = query_in_context(self.database.as_ref(), sql, parameters).await?;
        let json_columns = self.json_columns_for(table).await;
        parse_json_columns(&mut result.rows, &json_columns);
        let rows = result.rows.into_iter().map(row_to_map).collect::<Vec<_>>();
        Ok((rows, result.row_count))
    }

    async fn generate_uuid(&self) -> Result<String, DatabaseError> {
        let result = query_in_context(
            self.database.as_ref(),
            "SELECT gen_random_uuid()::VARCHAR AS id",
            &[],
        )
        .await?;
        match result.rows.first().and_then(|row| row.get("id")) {
            Some(Cell::Text(id)) => Ok(id.clone()),
            _ => Err(DatabaseError::new(ErrorKind::Decode, None, None)),
        }
    }
}

/// Convenience constructor matching `@molecule/api-database-duckdb`'s `createStore(pool)`.
pub fn create_store(database: Arc<dyn Database>) -> DuckDbStore {
    DuckDbStore::new(database)
}

fn validate_identifier(name: &str) -> Result<String, DatabaseError> {
    Identifier::new(name)?;
    Ok(format!("\"{name}\""))
}

enum OwnedParam {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Text(String),
    Json(Value),
}

impl OwnedParam {
    fn from_value(value: &Value) -> Result<Self, DatabaseError> {
        match value {
            Value::Null => Ok(Self::Null),
            Value::Bool(flag) => Ok(Self::Bool(*flag)),
            Value::Number(num) => {
                if let Some(int) = num.as_i64() {
                    Ok(Self::Int(int))
                } else if let Some(float) = num.as_f64() {
                    Ok(Self::Float(float))
                } else {
                    Err(invalid_parameters())
                }
            }
            Value::String(text) => Ok(Self::Text(text.clone())),
            Value::Array(_) | Value::Object(_) => Ok(Self::Json(value.clone())),
        }
    }

    fn as_param(&self) -> Parameter<'_> {
        match self {
            Self::Null => Parameter::Null(ParameterType::Text),
            Self::Bool(flag) => Parameter::Boolean(*flag),
            Self::Int(int) => Parameter::Integer(*int),
            Self::Float(float) => Parameter::Float(*float),
            Self::Text(text) => Parameter::Text(text.as_str()),
            Self::Json(value) => Parameter::Json(value),
        }
    }
}

fn build_where(conditions: &[WhereCondition]) -> Result<(String, Vec<OwnedParam>), DatabaseError> {
    if conditions.is_empty() {
        return Ok((String::new(), Vec::new()));
    }
    let mut parts = Vec::with_capacity(conditions.len());
    let mut values = Vec::new();
    for condition in conditions {
        let field = validate_identifier(&condition.field)?;
        match condition.operator {
            WhereOperator::Eq
            | WhereOperator::Ne
            | WhereOperator::Gt
            | WhereOperator::Lt
            | WhereOperator::Gte
            | WhereOperator::Lte => {
                let value = condition.value.as_ref().ok_or_else(invalid_parameters)?;
                if value.is_array() {
                    return Err(invalid_parameters());
                }
                let op = match condition.operator {
                    WhereOperator::Eq => "=",
                    WhereOperator::Ne => "!=",
                    WhereOperator::Gt => ">",
                    WhereOperator::Lt => "<",
                    WhereOperator::Gte => ">=",
                    WhereOperator::Lte => "<=",
                    _ => unreachable!(),
                };
                parts.push(format!("{field} {op} ?"));
                values.push(OwnedParam::from_value(value)?);
            }
            WhereOperator::In | WhereOperator::NotIn => {
                let items = condition
                    .value
                    .as_ref()
                    .and_then(Value::as_array)
                    .ok_or_else(invalid_parameters)?;
                if items.is_empty() {
                    parts.push(if condition.operator == WhereOperator::In {
                        "1 = 0".to_owned()
                    } else {
                        "1 = 1".to_owned()
                    });
                } else {
                    let placeholders = vec!["?"; items.len()].join(", ");
                    let kw = if condition.operator == WhereOperator::In {
                        "IN"
                    } else {
                        "NOT IN"
                    };
                    parts.push(format!("{field} {kw} ({placeholders})"));
                    for item in items {
                        values.push(OwnedParam::from_value(item)?);
                    }
                }
            }
            WhereOperator::Like => {
                let pattern = condition
                    .value
                    .as_ref()
                    .and_then(Value::as_str)
                    .ok_or_else(invalid_parameters)?;
                parts.push(format!("LOWER({field}) LIKE LOWER(?) ESCAPE '\\'"));
                values.push(OwnedParam::Text(pattern.to_owned()));
            }
            WhereOperator::ILike => {
                let needle = condition
                    .value
                    .as_ref()
                    .and_then(Value::as_str)
                    .ok_or_else(invalid_parameters)?;
                let mut escaped = String::with_capacity(needle.len() + 2);
                escaped.push('%');
                for ch in needle.chars() {
                    if matches!(ch, '%' | '_' | '\\') {
                        escaped.push('\\');
                    }
                    escaped.push(ch);
                }
                escaped.push('%');
                parts.push(format!("LOWER({field}) LIKE LOWER(?) ESCAPE '\\'"));
                values.push(OwnedParam::Text(escaped));
            }
            WhereOperator::IsNull => parts.push(format!("{field} IS NULL")),
            WhereOperator::IsNotNull => parts.push(format!("{field} IS NOT NULL")),
        }
    }
    Ok((format!("WHERE {}", parts.join(" AND ")), values))
}

fn row_to_map(row: Row) -> Map<String, Value> {
    row.into_iter()
        .map(|(column, cell)| {
            let value = match cell {
                Cell::Null => Value::Null,
                Cell::Boolean(flag) => Value::Bool(flag),
                Cell::Integer(int) => Value::Number(int.into()),
                Cell::Float(float) => serde_json::Number::from_f64(float)
                    .map(Value::Number)
                    .unwrap_or(Value::Null),
                Cell::Text(text) => Value::String(text),
                Cell::Bytes(bytes) => Value::Array(bytes.into_iter().map(Value::from).collect()),
                Cell::Json(value) => value,
            };
            (column, value)
        })
        .collect()
}

fn invalid_parameters() -> DatabaseError {
    DatabaseError::new(ErrorKind::InvalidParameters, None, None)
}

impl DataStoreProvider for DuckDbStore {
    fn find_by_id<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        table: &'life1 str,
        id: &'life2 Value,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Option<Map<String, Value>>, DatabaseError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            let quoted = validate_identifier(table)?;
            let param = OwnedParam::from_value(id)?;
            let sql = format!("SELECT * FROM {quoted} WHERE \"id\" = ? LIMIT 1");
            let (rows, _) = self.query_rows(table, &sql, &[param.as_param()]).await?;
            Ok(rows.into_iter().next())
        })
    }

    fn find_one<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        table: &'life1 str,
        conditions: &'life2 [WhereCondition],
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Option<Map<String, Value>>, DatabaseError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            let quoted = validate_identifier(table)?;
            let (clause, values) = build_where(conditions)?;
            let params: Vec<Parameter<'_>> = values.iter().map(OwnedParam::as_param).collect();
            let sql = format!("SELECT * FROM {quoted} {clause} LIMIT 1");
            let (rows, _) = self.query_rows(table, &sql, &params).await?;
            Ok(rows.into_iter().next())
        })
    }

    fn find_many<'life0, 'life1, 'async_trait>(
        &'life0 self,
        table: &'life1 str,
        options: FindManyOptions,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Vec<Map<String, Value>>, DatabaseError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            let quoted = validate_identifier(table)?;
            let (clause, values) = build_where(options.conditions.as_deref().unwrap_or(&[]))?;
            let select_fields = match options.select {
                Some(cols) if !cols.is_empty() => cols
                    .iter()
                    .map(|col| validate_identifier(col))
                    .collect::<Result<Vec<_>, _>>()?
                    .join(", "),
                _ => "*".to_owned(),
            };
            let order_by = match options.order_by {
                Some(items) if !items.is_empty() => {
                    let clauses = items
                        .iter()
                        .map(|item| {
                            let field = validate_identifier(&item.field)?;
                            let dir = match item.direction {
                                OrderDirection::Asc => "ASC",
                                OrderDirection::Desc => "DESC",
                            };
                            Ok(format!("{field} {dir}"))
                        })
                        .collect::<Result<Vec<_>, DatabaseError>>()?;
                    format!("ORDER BY {}", clauses.join(", "))
                }
                _ => String::new(),
            };
            let effective_limit = options
                .limit
                .unwrap_or(MAX_DEFAULT_LIMIT)
                .min(MAX_DEFAULT_LIMIT);
            let offset_clause = match options.offset {
                Some(offset) if offset > 0 => format!("OFFSET {offset}"),
                _ => String::new(),
            };
            let sql = format!(
                "SELECT {select_fields} FROM {quoted} {clause} {order_by} LIMIT {effective_limit} {offset_clause}"
            );
            let params: Vec<Parameter<'_>> = values.iter().map(OwnedParam::as_param).collect();
            let (rows, _) = self.query_rows(table, sql.trim(), &params).await?;
            Ok(rows)
        })
    }

    fn count<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        table: &'life1 str,
        conditions: Option<&'life2 [WhereCondition]>,
    ) -> Pin<Box<dyn Future<Output = Result<u64, DatabaseError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            let quoted = validate_identifier(table)?;
            let (clause, values) = build_where(conditions.unwrap_or(&[]))?;
            let params: Vec<Parameter<'_>> = values.iter().map(OwnedParam::as_param).collect();
            let sql = format!("SELECT COUNT(*) AS \"count\" FROM {quoted} {clause}");
            let result = query_in_context(self.database.as_ref(), &sql, &params).await?;
            match result.rows.first().and_then(|row| row.get("count")) {
                Some(Cell::Integer(count)) => u64::try_from(*count)
                    .map_err(|_| DatabaseError::new(ErrorKind::Decode, None, None)),
                _ => Ok(0),
            }
        })
    }

    fn create<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        table: &'life1 str,
        data: &'life2 Map<String, Value>,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<MutationResult<Map<String, Value>>, DatabaseError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            let quoted = validate_identifier(table)?;
            let mut owned = data.clone();
            if !owned.contains_key("id") || matches!(owned.get("id"), Some(Value::Null)) {
                let id = self.generate_uuid().await?;
                owned.insert("id".to_owned(), Value::String(id));
            }
            let mut columns = Vec::with_capacity(owned.len());
            let mut values = Vec::with_capacity(owned.len());
            for (key, value) in &owned {
                columns.push(validate_identifier(key)?);
                values.push(OwnedParam::from_value(value)?);
            }
            let placeholders = vec!["?"; columns.len()].join(", ");
            let sql = format!(
                "INSERT INTO {quoted} ({}) VALUES ({placeholders}) RETURNING *",
                columns.join(", ")
            );
            let params: Vec<Parameter<'_>> = values.iter().map(OwnedParam::as_param).collect();
            let (rows, row_count) = self.query_rows(table, &sql, &params).await?;
            let affected = row_count.unwrap_or(rows.len() as u64);
            Ok(MutationResult {
                data: rows.into_iter().next(),
                affected,
            })
        })
    }

    fn update_by_id<'life0, 'life1, 'life2, 'life3, 'async_trait>(
        &'life0 self,
        table: &'life1 str,
        id: &'life2 Value,
        data: &'life3 Map<String, Value>,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<MutationResult<Map<String, Value>>, DatabaseError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        'life3: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            let quoted = validate_identifier(table)?;
            let id_param = OwnedParam::from_value(id)?;
            if data.is_empty() {
                let sql = format!("SELECT * FROM {quoted} WHERE \"id\" = ? LIMIT 1");
                let (rows, _) = self.query_rows(table, &sql, &[id_param.as_param()]).await?;
                let affected = rows.len() as u64;
                return Ok(MutationResult {
                    data: rows.into_iter().next(),
                    affected,
                });
            }
            let mut set_clauses = Vec::with_capacity(data.len());
            let mut values = Vec::with_capacity(data.len() + 1);
            for (key, value) in data {
                set_clauses.push(format!("{} = ?", validate_identifier(key)?));
                values.push(OwnedParam::from_value(value)?);
            }
            values.push(id_param);
            let sql = format!(
                "UPDATE {quoted} SET {} WHERE \"id\" = ? RETURNING *",
                set_clauses.join(", ")
            );
            let params: Vec<Parameter<'_>> = values.iter().map(OwnedParam::as_param).collect();
            let (rows, row_count) = self.query_rows(table, &sql, &params).await?;
            let affected = row_count.unwrap_or(rows.len() as u64);
            Ok(MutationResult {
                data: rows.into_iter().next(),
                affected,
            })
        })
    }

    fn update_many<'life0, 'life1, 'life2, 'life3, 'async_trait>(
        &'life0 self,
        table: &'life1 str,
        conditions: &'life2 [WhereCondition],
        data: &'life3 Map<String, Value>,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<MutationResult<Map<String, Value>>, DatabaseError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        'life3: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            if conditions.is_empty() || data.is_empty() {
                return Err(invalid_parameters());
            }
            let quoted = validate_identifier(table)?;
            let mut set_clauses = Vec::with_capacity(data.len());
            let mut values = Vec::with_capacity(data.len());
            for (key, value) in data {
                set_clauses.push(format!("{} = ?", validate_identifier(key)?));
                values.push(OwnedParam::from_value(value)?);
            }
            let (clause, where_values) = build_where(conditions)?;
            values.extend(where_values);
            let sql = format!("UPDATE {quoted} SET {} {clause}", set_clauses.join(", "));
            let params: Vec<Parameter<'_>> = values.iter().map(OwnedParam::as_param).collect();
            let result = query_in_context(self.database.as_ref(), &sql, &params).await?;
            Ok(MutationResult {
                data: None,
                affected: result.row_count.unwrap_or(0),
            })
        })
    }

    fn delete_by_id<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        table: &'life1 str,
        id: &'life2 Value,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<MutationResult<Map<String, Value>>, DatabaseError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            let quoted = validate_identifier(table)?;
            let param = OwnedParam::from_value(id)?;
            let sql = format!("DELETE FROM {quoted} WHERE \"id\" = ?");
            let result =
                query_in_context(self.database.as_ref(), &sql, &[param.as_param()]).await?;
            Ok(MutationResult {
                data: None,
                affected: result.row_count.unwrap_or(0),
            })
        })
    }

    fn delete_many<'life0, 'life1, 'life2, 'async_trait>(
        &'life0 self,
        table: &'life1 str,
        conditions: &'life2 [WhereCondition],
    ) -> Pin<
        Box<
            dyn Future<Output = Result<MutationResult<Map<String, Value>>, DatabaseError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        'life2: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            if conditions.is_empty() {
                return Err(invalid_parameters());
            }
            let quoted = validate_identifier(table)?;
            let (clause, values) = build_where(conditions)?;
            let params: Vec<Parameter<'_>> = values.iter().map(OwnedParam::as_param).collect();
            let sql = format!("DELETE FROM {quoted} {clause}");
            let result = query_in_context(self.database.as_ref(), &sql, &params).await?;
            Ok(MutationResult {
                data: None,
                affected: result.row_count.unwrap_or(0),
            })
        })
    }
}
