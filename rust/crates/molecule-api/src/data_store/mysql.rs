use crate::database::{Cell, DatabaseError, ErrorKind, Row, SqlDialect};

use super::{Access, Identifier, Query};

mod writes;
pub(super) use writes::{Write, coerce_update_fields};

/// SQLx identifies case-sensitive character columns as binary values because its
/// column metadata preserves the binary flag without the collation. Inspect the
/// schema before converting their contents so real binary columns stay lossless.
pub(super) async fn normalize_text_columns(
    access: &Access<'_>,
    table: &Identifier,
    rows: &mut [Row],
) -> Result<(), DatabaseError> {
    if !has_bytes(rows) {
        return Ok(());
    }
    let columns = column_query(table).execute(access).await?.rows;
    normalize_from_columns(&columns, rows)
}

fn has_bytes(rows: &[Row]) -> bool {
    rows.iter()
        .any(|row| row.values().any(|cell| matches!(cell, Cell::Bytes(_))))
}

fn column_query(table: &Identifier) -> Query<'static> {
    let table = table.sql(SqlDialect::Mysql);
    Query::new(SqlDialect::Mysql, format!("SHOW FULL COLUMNS FROM {table}"))
}

fn normalize_from_columns(columns: &[Row], rows: &mut [Row]) -> Result<(), DatabaseError> {
    for column in columns {
        let (Some(name), Some(collation)) = (
            metadata_text(column, "Field"),
            metadata_text(column, "Collation"),
        ) else {
            continue;
        };
        if collation == "binary" {
            continue;
        }
        for row in rows.iter_mut() {
            if let Some(cell @ Cell::Bytes(_)) = row.get_mut(name) {
                let Cell::Bytes(bytes) = std::mem::replace(cell, Cell::Null) else {
                    unreachable!()
                };
                *cell = Cell::Text(
                    String::from_utf8(bytes)
                        .map_err(|_| DatabaseError::new(ErrorKind::Decode, None, None))?,
                );
            }
        }
    }
    Ok(())
}

fn metadata_text<'a>(column: &'a Row, name: &str) -> Option<&'a str> {
    let (_, value) = column
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))?;
    match value {
        Cell::Text(value) => Some(value),
        Cell::Bytes(value) => std::str::from_utf8(value).ok(),
        _ => None,
    }
}
