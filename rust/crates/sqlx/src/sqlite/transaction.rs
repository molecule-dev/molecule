use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use molecule_api::database::{
    Connection, DatabaseError, DatabaseFuture, ErrorKind, Parameter, QueryResult, SqlDialect,
    Transaction,
};
use sqlx::{Connection as _, pool::PoolConnection};

use super::{FailureReporter, Operation, check_sql_control, query_on};
use crate::adapter::ActiveTransactionGuard;

// SQLx counts transaction depth independently of SQLite. An engine rollback can
// end every scope without updating that counter. Own the scopes and use SQLite's
// rollback hook so a live Rust lease can never continue in autocommit mode.
pub(super) struct Root {
    connection: PoolConnection<sqlx::Sqlite>,
    reporter: FailureReporter,
    _guard: ActiveTransactionGuard,
    rolled_back: Arc<AtomicBool>,
    next_savepoint: u64,
    abandoned: Option<u64>,
}

impl Root {
    pub(super) async fn begin(
        connection: PoolConnection<sqlx::Sqlite>,
        reporter: FailureReporter,
        guard: ActiveTransactionGuard,
    ) -> Result<Self, DatabaseError> {
        let mut root = Self {
            connection,
            reporter,
            _guard: guard,
            rolled_back: Arc::new(AtomicBool::new(false)),
            next_savepoint: 0,
            abandoned: None,
        };
        let flag = root.rolled_back.clone();
        root.connection
            .lock_handle()
            .await
            .map_err(|error| root.reporter.driver(Operation::Begin, error))?
            .set_rollback_hook(move || flag.store(true, Ordering::Release));
        root.control("BEGIN", Operation::Begin).await?;
        Ok(root)
    }

    async fn barrier(&mut self, operation: Operation) -> Result<(), DatabaseError> {
        // A dropped future may leave work on the SQLite worker. Ping is queued
        // after that work, so the hook has run before the next state check.
        self.connection
            .ping()
            .await
            .map_err(|error| self.reporter.driver(operation, error))
    }

    async fn ready(&mut self, operation: Operation) -> Result<(), DatabaseError> {
        self.barrier(operation).await?;
        if self.rolled_back.load(Ordering::Acquire) {
            self.reporter.record(operation, ErrorKind::Query, None);
            return Err(DatabaseError::new(
                ErrorKind::Query,
                None,
                Some(Box::new(std::io::Error::other(
                    "SQLite rolled back the transaction",
                ))),
            ));
        }
        if let Some(id) = self.abandoned {
            self.reset_savepoint(id, true).await?;
            self.abandoned = None;
        }
        Ok(())
    }

    async fn control(&mut self, text: &str, operation: Operation) -> Result<(), DatabaseError> {
        sqlx::query(text)
            .execute(&mut *self.connection)
            .await
            .map_err(|error| self.reporter.driver(operation, error))?;
        Ok(())
    }

    async fn reset_savepoint(&mut self, id: u64, allow_missing: bool) -> Result<(), DatabaseError> {
        let name = format!("molecule_savepoint_{id}");
        let rollback = format!("ROLLBACK TO SAVEPOINT {name}");
        match sqlx::query(&rollback).execute(&mut *self.connection).await {
            Ok(_) => self.release_savepoint(id, Operation::Rollback).await,
            Err(sqlx::Error::Database(error))
                if allow_missing && error.message().starts_with("no such savepoint:") =>
            {
                // BEGIN NESTED or RELEASE can be cancelled with an unknown
                // outcome, leaving no savepoint to unwind.
                Ok(())
            }
            Err(error) => Err(self.reporter.driver(Operation::Rollback, error)),
        }
    }

    async fn release_savepoint(
        &mut self,
        id: u64,
        operation: Operation,
    ) -> Result<(), DatabaseError> {
        self.control(
            &format!("RELEASE SAVEPOINT molecule_savepoint_{id}"),
            operation,
        )
        .await
    }

    async fn savepoint(&mut self) -> Result<Box<dyn Transaction + '_>, DatabaseError> {
        self.ready(Operation::Begin).await?;
        self.next_savepoint = self.next_savepoint.checked_add(1).ok_or_else(|| {
            DatabaseError::new(
                ErrorKind::Query,
                None,
                Some(Box::new(std::io::Error::other(
                    "SQLite savepoint identifiers exhausted",
                ))),
            )
        })?;
        let id = self.next_savepoint;
        // If the caller drops this future after the worker has opened the
        // savepoint, the parent will close it before continuing.
        self.abandoned = Some(id);
        self.control(
            &format!("SAVEPOINT molecule_savepoint_{id}"),
            Operation::Begin,
        )
        .await?;
        self.abandoned = None;
        Ok(Box::new(Savepoint {
            root: self,
            id,
            active: true,
        }))
    }
}

impl Connection for Root {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Sqlite
    }

    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        Box::pin(async {
            check_sql_control(text, &self.reporter, true)?;
            self.ready(Operation::Query).await?;
            query_on(&mut self.connection, &self.reporter, text, parameters).await
        })
    }
}

impl Transaction for Root {
    fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
        Box::pin(self.savepoint())
    }

    fn commit<'a>(mut self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async move {
            self.ready(Operation::Commit).await?;
            self.control("COMMIT", Operation::Commit).await
        })
    }

    fn rollback<'a>(mut self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async move {
            self.barrier(Operation::Rollback).await?;
            if self.rolled_back.load(Ordering::Acquire) {
                return Ok(());
            }
            self.control("ROLLBACK", Operation::Rollback).await
        })
    }
}

struct Savepoint<'a> {
    root: &'a mut Root,
    id: u64,
    active: bool,
}

impl Drop for Savepoint<'_> {
    fn drop(&mut self) {
        if self.active {
            self.root.abandoned = Some(self.id);
        }
    }
}

impl Connection for Savepoint<'_> {
    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Sqlite
    }

    fn query<'a>(
        &'a mut self,
        text: &'a str,
        parameters: &'a [Parameter<'a>],
    ) -> DatabaseFuture<'a, QueryResult> {
        self.root.query(text, parameters)
    }
}

impl Transaction for Savepoint<'_> {
    fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
        self.root.begin_nested()
    }

    fn commit<'a>(mut self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async move {
            self.root.ready(Operation::Commit).await?;
            self.root
                .release_savepoint(self.id, Operation::Commit)
                .await?;
            self.active = false;
            Ok(())
        })
    }

    fn rollback<'a>(mut self: Box<Self>) -> DatabaseFuture<'a, ()>
    where
        Self: 'a,
    {
        Box::pin(async move {
            self.root.ready(Operation::Rollback).await?;
            self.root.reset_savepoint(self.id, false).await?;
            self.active = false;
            Ok(())
        })
    }
}
