//! SQLx database bonds for Molecule's database contract.

use std::sync::Arc;

use molecule_api::database::{DatabaseError, ErrorKind};

mod adapter;
mod migrations;
#[cfg(feature = "mysql")]
mod mysql;
mod postgres;
mod sqlite;

#[cfg(feature = "mysql")]
pub use mysql::{
    ConfiguredMysqlPool, Mysql, MysqlMigrationIssue, MysqlMigrationRestriction, MysqlSettings,
    is_read_only_mysql_statement, translate_ddl_to_mysql, translate_ddl_to_mysql_checked,
};
pub use postgres::{
    ConfiguredPostgresPool, InspectionAccess, InspectionOptions, InspectionResult, Postgres,
    PostgresSettings, PostgresSetupError, PostgresSetupFileError, PostgresSetupOptions, derive_ssl,
    derive_ssl_with_env, is_local_url,
};
pub use sqlite::{ConfiguredSqlitePool, Sqlite, SqliteSettings};

/// The operation to classify when a pool or transaction reports a failure.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Operation {
    Open,
    Connect,
    Query,
    Begin,
    Commit,
    Rollback,
    Reset,
    Migrate,
}

/// Redacted telemetry. A consumer receives neither statement text nor values.
#[derive(Debug)]
pub struct Failure {
    pub operation: Operation,
    pub kind: ErrorKind,
    pub code: Option<String>,
}

/// Optional application telemetry for database operations.
#[derive(Clone, Default)]
pub struct FailureReporter(Option<Arc<dyn Fn(Failure) + Send + Sync>>);

impl FailureReporter {
    pub fn new(report: impl Fn(Failure) + Send + Sync + 'static) -> Self {
        Self(Some(Arc::new(report)))
    }

    fn driver(&self, operation: Operation, error: sqlx::Error) -> DatabaseError {
        let kind = match error
            .as_database_error()
            .map(sqlx::error::DatabaseError::kind)
        {
            Some(sqlx::error::ErrorKind::UniqueViolation) => ErrorKind::UniqueViolation,
            Some(sqlx::error::ErrorKind::ForeignKeyViolation) => ErrorKind::ForeignKeyViolation,
            Some(sqlx::error::ErrorKind::NotNullViolation) => ErrorKind::NotNullViolation,
            Some(sqlx::error::ErrorKind::CheckViolation) => ErrorKind::CheckViolation,
            _ => match &error {
                sqlx::Error::ColumnDecode { .. } | sqlx::Error::Decode(_) => ErrorKind::Decode,
                sqlx::Error::Io(_)
                | sqlx::Error::Tls(_)
                | sqlx::Error::PoolClosed
                | sqlx::Error::PoolTimedOut => ErrorKind::Connection,
                _ if matches!(operation, Operation::Open | Operation::Connect) => {
                    ErrorKind::Connection
                }
                _ => ErrorKind::Query,
            },
        };
        let code = error
            .as_database_error()
            .and_then(|error| error.code())
            .map(|code| code.into_owned());
        self.record(operation, kind, code.clone());
        DatabaseError::new(kind, code, Some(Box::new(error)))
    }

    fn parameters(&self) -> DatabaseError {
        self.record(Operation::Query, ErrorKind::InvalidParameters, None);
        DatabaseError::new(ErrorKind::InvalidParameters, None, None)
    }

    fn transaction_required(&self, message: &'static str) -> DatabaseError {
        self.record(Operation::Query, ErrorKind::Query, None);
        DatabaseError::new(
            ErrorKind::Query,
            None,
            Some(Box::new(std::io::Error::other(message))),
        )
    }

    pub fn record(&self, operation: Operation, kind: ErrorKind, code: Option<String>) {
        if let Some(report) = &self.0 {
            report(Failure {
                operation,
                kind,
                code,
            });
        }
    }
}
