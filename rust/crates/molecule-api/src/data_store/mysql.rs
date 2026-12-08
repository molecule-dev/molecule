use crate::database::{Cell, DatabaseError, ErrorKind, Row, SqlDialect};

use super::{Access, Identifier, Query};

/// SQLx identifies case-sensitive character columns as binary values because its
/// column metadata preserves the binary flag without the collation. Inspect the
/// schema before converting their contents so real binary columns stay lossless.
pub(super) async fn normalize_text_columns(
    access: &Access<'_>,
    table: &Identifier,
    rows: &mut [Row],
) -> Result<(), DatabaseError> {
    if !rows
        .iter()
        .any(|row| row.values().any(|cell| matches!(cell, Cell::Bytes(_))))
    {
        return Ok(());
    }
    let table = table.sql(SqlDialect::Mysql);
    let columns = Query::new(SqlDialect::Mysql, format!("SHOW FULL COLUMNS FROM {table}"))
        .execute(access)
        .await?
        .rows;
    for column in columns {
        let (Some(Cell::Text(name)), Some(Cell::Text(collation))) =
            (column.get("Field"), column.get("Collation"))
        else {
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
