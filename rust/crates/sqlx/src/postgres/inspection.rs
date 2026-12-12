use std::time::Duration;

use molecule_api::database::{DatabaseError, ErrorKind, Parameter, QueryResult};
use sqlx::Connection as _;

use crate::Operation;

use super::{Postgres, query_with_limit};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum InspectionAccess {
    #[default]
    ReadOnly,
    ReadWrite,
}

#[derive(Clone, Copy, Debug)]
pub struct InspectionOptions {
    pub access: InspectionAccess,
    pub timeout: Duration,
    pub max_rows: usize,
}

#[derive(Debug)]
pub struct InspectionResult {
    pub result: QueryResult,
    pub truncated: bool,
}

impl Postgres {
    pub fn is_closed(&self) -> bool {
        self.pool.is_closed()
    }

    /// Execute one prepared statement and retain at most `max_rows` result rows.
    /// Use a separate pool and a least-privilege database role for external SQL.
    pub async fn inspect(
        &self,
        statement: &str,
        parameters: &[Parameter<'_>],
        options: InspectionOptions,
    ) -> Result<InspectionResult, DatabaseError> {
        let timeout = options.timeout.clamp(
            Duration::from_millis(1),
            Duration::from_millis(i32::MAX as u64),
        );
        let method = match options.access {
            InspectionAccess::ReadOnly => "BEGIN READ ONLY",
            InspectionAccess::ReadWrite => "BEGIN READ WRITE",
        };
        let mut connection = self
            .pool
            .acquire()
            .await
            .map_err(|error| self.reporter.driver(Operation::Connect, error))?;
        // Application-defined statements may alter connection state. Close the
        // connection even when the caller cancels or PostgreSQL fails the query.
        connection.close_on_drop();
        let mut transaction = connection
            .begin_with(method)
            .await
            .map_err(|error| self.reporter.driver(Operation::Begin, error))?;
        sqlx::query("SELECT set_config('statement_timeout', $1, true)")
            .bind(format!("{}ms", timeout.as_millis()))
            .execute(&mut *transaction)
            .await
            .map_err(|error| self.reporter.driver(Operation::Query, error))?;
        let result = tokio::time::timeout(
            timeout,
            query_with_limit(
                &mut transaction,
                &self.reporter,
                statement,
                parameters,
                options.max_rows,
            ),
        )
        .await
        .map_err(|_| {
            let code = Some("57014".to_owned());
            self.reporter
                .record(Operation::Query, ErrorKind::Query, code.clone());
            DatabaseError::new(ErrorKind::Query, code, None)
        })??;
        transaction
            .commit()
            .await
            .map_err(|error| self.reporter.driver(Operation::Commit, error))?;
        Ok(result)
    }
}
