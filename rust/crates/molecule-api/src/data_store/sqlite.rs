use super::{Access, Identifier, Query};
use crate::database::{Cell, Connection, DatabaseError, Parameter, QueryResult};

pub(super) async fn query_result(
    access: &Access<'_>,
    table: &Identifier,
    query: Query<'_>,
) -> Result<QueryResult, DatabaseError> {
    match access {
        Access::Pool(database) => {
            if let Some(slot) = crate::database::active_transaction_slot() {
                let mut guard = slot.lock().await;
                if let Some(transaction) = guard.as_mut() {
                    return declared_json_result(transaction.as_mut(), table, query).await;
                }
            }
            let mut connection = database.connect().await?;
            declared_json_result(connection.as_mut(), table, query).await
        }
        Access::Transaction(transaction) => {
            let mut transaction = transaction.lock().await;
            declared_json_result(&mut **transaction, table, query).await
        }
    }
}

async fn declared_json_result(
    connection: &mut dyn Connection,
    table: &Identifier,
    query: Query<'_>,
) -> Result<QueryResult, DatabaseError> {
    // SQLx maps SQLite storage classes. Read declared JSON columns on the same
    // connection, before performing any mutation and without caching schema.
    let columns = connection
        .query(
            "SELECT name FROM pragma_table_xinfo($1) WHERE UPPER(type) IN ('JSON', 'JSONB')",
            &[Parameter::Text(&table.0)],
        )
        .await?
        .rows;
    let mut result = connection.query(&query.sql, &query.values).await?;
    for column in columns {
        let Some(Cell::Text(name)) = column.get("name") else {
            continue;
        };
        for row in &mut result.rows {
            if let Some(cell) = row.get_mut(name)
                && let Cell::Text(text) = cell
                && let Ok(value) = serde_json::from_str(text)
            {
                *cell = Cell::Json(value);
            }
        }
    }
    Ok(result)
}
