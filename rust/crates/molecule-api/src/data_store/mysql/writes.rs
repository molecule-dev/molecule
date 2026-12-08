use crate::database::{Cell, DatabaseError, ErrorKind, Parameter, Row, SqlDialect, Transaction};

use super::super::{
    Access, Comparison, DataStore, Filter, Identifier, Query, delete, insert, invalid_parameters,
    select, update,
};
use super::{column_query, has_bytes, metadata_text, normalize_from_columns};

pub(in crate::data_store) enum Write<'a> {
    Insert {
        fields: &'a [(Identifier, Parameter<'a>)],
        conflict: &'a [Identifier],
    },
    Update {
        filters: &'a [Filter<'a>],
        fields: &'a [(Identifier, Parameter<'a>)],
    },
    Delete {
        filters: &'a [Filter<'a>],
    },
}

impl DataStore<'_> {
    pub(in crate::data_store) async fn mysql_write(
        &self,
        table: &Identifier,
        write: Write<'_>,
    ) -> Result<Vec<Row>, DatabaseError> {
        match &self.access {
            Access::Pool(database) => finish(database.begin().await?, table, write).await,
            Access::Transaction(transaction) => {
                let mut transaction = transaction.lock().await;
                finish(transaction.begin_nested().await?, table, write).await
            }
        }
    }
}

async fn finish(
    mut transaction: Box<dyn Transaction + '_>,
    table: &Identifier,
    write: Write<'_>,
) -> Result<Vec<Row>, DatabaseError> {
    match write.apply(transaction.as_mut(), table).await {
        Ok(rows) => {
            transaction.commit().await?;
            Ok(rows)
        }
        Err(error) => {
            let _rollback = transaction.rollback().await;
            Err(error)
        }
    }
}

impl Write<'_> {
    async fn apply(
        self,
        transaction: &mut dyn Transaction,
        table: &Identifier,
    ) -> Result<Vec<Row>, DatabaseError> {
        match self {
            Self::Insert { fields, conflict } => create(transaction, table, fields, conflict).await,
            Self::Update { filters, fields } => {
                let query = update(SqlDialect::Mysql, table, filters, fields)?;
                let mut selected = locked_rows(transaction, table, filters).await?;
                if selected.is_empty() {
                    return Ok(selected);
                }
                let columns = query_on(transaction, column_query(table)).await?.rows;
                let keys = primary_keys(&columns)?;
                if keys.is_empty() {
                    return Err(invalid_parameters());
                }
                normalize_from_columns(&columns, &mut selected)?;
                query_on(transaction, query).await?;
                let mut updated = Vec::with_capacity(selected.len());
                for previous in &selected {
                    let identity = keys
                        .iter()
                        .map(|key| {
                            let value = field_value(fields, &key.name)
                                .map_or_else(|| key_value(previous, key), Ok)?;
                            Ok(Filter {
                                column: key.name.clone(),
                                comparison: Comparison::Equal(value),
                            })
                        })
                        .collect::<Result<Vec<_>, DatabaseError>>()?;
                    updated.push(read_unique(transaction, table, &identity).await?);
                }
                normalize_from_columns(&columns, &mut updated)?;
                Ok(updated)
            }
            Self::Delete { filters } => {
                let query = delete(SqlDialect::Mysql, table, filters)?;
                let mut deleted = locked_rows(transaction, table, filters).await?;
                if deleted.is_empty() {
                    return Ok(deleted);
                }
                if has_bytes(&deleted) {
                    let columns = query_on(transaction, column_query(table)).await?.rows;
                    normalize_from_columns(&columns, &mut deleted)?;
                }
                query_on(transaction, query).await?;
                Ok(deleted)
            }
        }
    }
}

async fn create(
    transaction: &mut dyn Transaction,
    table: &Identifier,
    fields: &[(Identifier, Parameter<'_>)],
    conflict: &[Identifier],
) -> Result<Vec<Row>, DatabaseError> {
    let columns = query_on(transaction, column_query(table)).await?.rows;
    let keys = primary_keys(&columns)?;
    let mut fields = fields.to_vec();
    if keys.len() == 1
        && keys[0].name.0.eq_ignore_ascii_case("id")
        && keys[0].kind.to_ascii_lowercase().starts_with("char(36)")
        && field_value(&fields, &keys[0].name).is_none()
    {
        fields.push((keys[0].name.clone(), Parameter::Uuid(uuid::Uuid::new_v4())));
    }
    let conflicts = conflict
        .iter()
        .map(|column| {
            let value = field_value(&fields, column).ok_or_else(invalid_parameters)?;
            Ok(Filter {
                column: column.clone(),
                comparison: Comparison::Equal(value),
            })
        })
        .collect::<Result<Vec<_>, DatabaseError>>()?;
    if let Err(error) = query_on(transaction, insert(SqlDialect::Mysql, table, &fields)).await {
        if error.kind() == ErrorKind::UniqueViolation
            && !conflicts.is_empty()
            && !conflicts
                .iter()
                .any(|filter| matches!(filter.comparison, Comparison::Equal(Parameter::Null(_))))
            && !locked_rows(transaction, table, &conflicts)
                .await?
                .is_empty()
        {
            return Ok(Vec::new());
        }
        return Err(error);
    }
    let mut identity = Vec::with_capacity(keys.len());
    for key in &keys {
        let value = match field_value(&fields, &key.name) {
            None | Some(Parameter::Null(_)) if key.auto_increment => {
                Parameter::Integer(last_insert_id(transaction).await?)
            }
            Some(value) => value,
            None => return Ok(Vec::new()),
        };
        identity.push(Filter {
            column: key.name.clone(),
            comparison: Comparison::Equal(value),
        });
    }
    if identity.is_empty() {
        return Ok(Vec::new());
    }
    let mut rows = vec![read_unique(transaction, table, &identity).await?];
    normalize_from_columns(&columns, &mut rows)?;
    Ok(rows)
}

async fn last_insert_id(transaction: &mut dyn Transaction) -> Result<i64, DatabaseError> {
    let query = Query::new(
        SqlDialect::Mysql,
        "SELECT LAST_INSERT_ID() AS id".to_owned(),
    );
    let current = query_on(transaction, query).await?;
    match current.rows.first().and_then(|row| row.get("id")) {
        Some(Cell::Integer(id)) => Ok(*id),
        _ => Err(decode_error()),
    }
}

struct PrimaryKey<'a> {
    name: Identifier,
    kind: &'a str,
    auto_increment: bool,
}

fn primary_keys(columns: &[Row]) -> Result<Vec<PrimaryKey<'_>>, DatabaseError> {
    columns
        .iter()
        .filter(|column| metadata_text(column, "Key") == Some("PRI"))
        .map(|column| {
            let (Some(name), Some(kind)) = (
                metadata_text(column, "Field"),
                metadata_text(column, "Type"),
            ) else {
                return Err(decode_error());
            };
            Ok(PrimaryKey {
                name: Identifier::new(name)?,
                kind,
                auto_increment: metadata_text(column, "Extra").is_some_and(|extra| {
                    extra
                        .split_whitespace()
                        .any(|value| value == "auto_increment")
                }),
            })
        })
        .collect()
}

fn field_value<'a>(
    fields: &[(Identifier, Parameter<'a>)],
    needle: &Identifier,
) -> Option<Parameter<'a>> {
    fields
        .iter()
        .find(|(column, _)| column.0.eq_ignore_ascii_case(&needle.0))
        .map(|(_, value)| *value)
}

fn key_value<'a>(row: &'a Row, key: &PrimaryKey<'_>) -> Result<Parameter<'a>, DatabaseError> {
    match row.get(&key.name.0) {
        Some(Cell::Boolean(value)) => Ok(Parameter::Boolean(*value)),
        Some(Cell::Integer(value)) => Ok(Parameter::Integer(*value)),
        Some(Cell::Float(value)) => Ok(Parameter::Float(*value)),
        Some(Cell::Text(value)) if key.kind.starts_with("timestamp") => {
            chrono::DateTime::parse_from_rfc3339(value)
                .map(|value| Parameter::Timestamp(value.to_utc()))
                .map_err(|_| decode_error())
        }
        Some(Cell::Text(value)) => Ok(Parameter::Text(value)),
        Some(Cell::Bytes(value)) => Ok(Parameter::Bytes(value)),
        Some(Cell::Json(value)) => Ok(Parameter::Json(value)),
        _ => Err(decode_error()),
    }
}

async fn locked_rows(
    transaction: &mut dyn Transaction,
    table: &Identifier,
    filters: &[Filter<'_>],
) -> Result<Vec<Row>, DatabaseError> {
    let mut query = select(SqlDialect::Mysql, table, filters, &[]);
    query.sql.push_str(" FOR UPDATE");
    Ok(query_on(transaction, query).await?.rows)
}

async fn read_unique(
    transaction: &mut dyn Transaction,
    table: &Identifier,
    filters: &[Filter<'_>],
) -> Result<Row, DatabaseError> {
    query_on(transaction, select(SqlDialect::Mysql, table, filters, &[]))
        .await?
        .rows
        .into_iter()
        .next()
        .ok_or_else(decode_error)
}

async fn query_on(
    transaction: &mut dyn Transaction,
    query: Query<'_>,
) -> Result<crate::database::QueryResult, DatabaseError> {
    transaction.query(&query.sql, &query.values).await
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
