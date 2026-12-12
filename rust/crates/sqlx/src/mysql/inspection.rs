use std::{ops::ControlFlow, time::Duration};

use molecule_api::database::{DatabaseError, ErrorKind, Parameter};
use sqlparser::{
    ast::{Query, SetExpr, Statement, Visit, Visitor},
    dialect::MySqlDialect,
    parser::Parser,
};
use sqlx::Executor as _;

use crate::{InspectionAccess, InspectionOptions, InspectionResult, Operation};

use super::{Mysql, query_with_limit};

impl Mysql {
    /// Run one prepared inspection statement and close its connection after the result.
    /// Use a dedicated pool and a least-privilege SQL account for external input.
    pub async fn inspect(
        &self,
        statement: &str,
        parameters: &[Parameter<'_>],
        options: InspectionOptions,
    ) -> Result<InspectionResult, DatabaseError> {
        let readonly = options.access == InspectionAccess::ReadOnly;
        if readonly && !read_only_statement(statement) {
            return Err(DatabaseError::new(
                ErrorKind::Query,
                Some("25006".to_owned()),
                None,
            ));
        }
        let timeout = options.timeout.clamp(
            Duration::from_millis(1),
            Duration::from_millis(i32::MAX as u64),
        );
        let mut connection = self
            .pool
            .acquire()
            .await
            .map_err(|error| self.reporter.driver(Operation::Connect, error))?;
        connection.close_on_drop();
        if readonly {
            (&mut *connection)
                .execute("START TRANSACTION READ ONLY")
                .await
                .map_err(|error| self.reporter.driver(Operation::Begin, error))?;
        }
        tokio::time::timeout(
            timeout,
            query_with_limit(
                &mut connection,
                &self.reporter,
                statement,
                parameters,
                Some(options.max_rows),
            ),
        )
        .await
        .map_err(|_| {
            let code = Some("57014".to_owned());
            self.reporter
                .record(Operation::Query, ErrorKind::Query, code.clone());
            DatabaseError::new(ErrorKind::Query, code, None)
        })?
    }
}

/// Return whether `sql` is a single read-only MySQL inspection statement.
pub fn is_read_only_mysql_statement(sql: &str) -> bool {
    read_only_statement(sql)
}

fn read_only_statement(sql: &str) -> bool {
    // MySQL executes version comments as SQL while the generic parser treats them as comments.
    if sql.contains("/*!") || sql.contains("/*M!") {
        return false;
    }
    let Ok(statements) = Parser::parse_sql(&MySqlDialect {}, sql) else {
        return false;
    };
    let [statement] = statements.as_slice() else {
        return false;
    };
    match statement {
        Statement::Query(_) => statement.visit(&mut ReadOnlyQuery).is_continue(),
        Statement::Explain {
            analyze: false,
            statement,
            ..
        } => {
            matches!(statement.as_ref(), Statement::Query(_))
                && statement.visit(&mut ReadOnlyQuery).is_continue()
        }
        Statement::ExplainTable { .. }
        | Statement::ShowColumns { .. }
        | Statement::ShowTables { .. }
        | Statement::ShowDatabases { .. }
        | Statement::ShowCreate { .. }
        | Statement::ShowVariables { .. }
        | Statement::ShowStatus { .. }
        | Statement::ShowCollation { .. }
        | Statement::ShowFunctions { .. } => true,
        _ => false,
    }
}

struct ReadOnlyQuery;

impl Visitor for ReadOnlyQuery {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<Self::Break> {
        if query.locks.is_empty() && read_only_set(&query.body) {
            ControlFlow::Continue(())
        } else {
            ControlFlow::Break(())
        }
    }
}

fn read_only_set(set: &SetExpr) -> bool {
    match set {
        SetExpr::Select(select) => select.into.is_none(),
        SetExpr::SetOperation { left, right, .. } => read_only_set(left) && read_only_set(right),
        SetExpr::Query(_) | SetExpr::Values(_) | SetExpr::Table(_) => true,
        _ => false,
    }
}

pub(super) fn type_code(name: &str) -> Option<u32> {
    Some(match name.trim_end_matches(" UNSIGNED") {
        "BOOLEAN" | "TINYINT" => 1,
        "SMALLINT" => 2,
        "INT" => 3,
        "FLOAT" => 4,
        "DOUBLE" => 5,
        "NULL" => 6,
        "TIMESTAMP" => 7,
        "BIGINT" => 8,
        "MEDIUMINT" => 9,
        "DATE" => 10,
        "TIME" => 11,
        "DATETIME" => 12,
        "YEAR" => 13,
        "BIT" => 16,
        "JSON" => 245,
        "DECIMAL" => 246,
        "ENUM" => 247,
        "SET" => 248,
        "TINYTEXT" | "TINYBLOB" => 249,
        "MEDIUMTEXT" | "MEDIUMBLOB" => 250,
        "LONGTEXT" | "LONGBLOB" => 251,
        "TEXT" | "BLOB" => 252,
        "VARCHAR" | "VARBINARY" => 253,
        "CHAR" | "BINARY" => 254,
        "GEOMETRY" => 255,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_type_code_maps_wire_types_for_metadata_parity() {
        assert_eq!(type_code("BOOLEAN"), Some(1));
        assert_eq!(type_code("TINYINT UNSIGNED"), Some(1));
        assert_eq!(type_code("INT"), Some(3));
        assert_eq!(type_code("INT UNSIGNED"), Some(3));
        assert_eq!(type_code("BIGINT"), Some(8));
        assert_eq!(type_code("TIMESTAMP"), Some(7));
        assert_eq!(type_code("DATETIME"), Some(12));
        assert_eq!(type_code("JSON"), Some(245));
        assert_eq!(type_code("DECIMAL"), Some(246));
        assert_eq!(type_code("TEXT"), Some(252));
        assert_eq!(type_code("VARCHAR"), Some(253));
        assert_eq!(type_code("CHAR"), Some(254));
        assert_eq!(type_code("UNKNOWN_TYPE"), None);
    }
}
