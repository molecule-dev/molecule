//! Pool lifecycle and transaction ownership are identical for the SQLx drivers.

macro_rules! implement_pool {
    ($provider:ident, $db:ty, $dialect:ident) => {
        use std::{future::Future, pin::Pin};

        use molecule_api::database::{
            Connection, Database, DatabaseFuture, SqlDialect, Transaction,
        };
        use sqlx::Acquire;

        use crate::Operation;

        struct Dedicated {
            connection: sqlx::pool::PoolConnection<$db>,
            reporter: FailureReporter,
        }

        struct TransactionHandle<'a> {
            transaction: sqlx::Transaction<'a, $db>,
            reporter: FailureReporter,
        }

        impl Database for $provider {
            fn sql_dialect(&self) -> SqlDialect {
                SqlDialect::$dialect
            }

            fn query<'a>(
                &'a self,
                text: &'a str,
                parameters: &'a [Parameter<'a>],
            ) -> DatabaseFuture<'a, QueryResult> {
                Box::pin(async {
                    let mut connection = self
                        .pool
                        .acquire()
                        .await
                        .map_err(|error| self.reporter.driver(Operation::Connect, error))?;
                    query_on(&mut connection, &self.reporter, text, parameters).await
                })
            }

            fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
                Box::pin(async {
                    let connection = self
                        .pool
                        .acquire()
                        .await
                        .map_err(|error| self.reporter.driver(Operation::Connect, error))?;
                    Ok(Box::new(Dedicated {
                        connection,
                        reporter: self.reporter.clone(),
                    }) as Box<dyn Connection>)
                })
            }

            fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
                Box::pin(async {
                    let transaction = self
                        .pool
                        .begin()
                        .await
                        .map_err(|error| self.reporter.driver(Operation::Begin, error))?;
                    Ok(Box::new(TransactionHandle {
                        transaction,
                        reporter: self.reporter.clone(),
                    }) as Box<dyn Transaction>)
                })
            }

            fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
                Box::pin(self.pool.close())
            }
        }

        impl Connection for Dedicated {
            fn sql_dialect(&self) -> SqlDialect {
                SqlDialect::$dialect
            }

            fn query<'a>(
                &'a mut self,
                text: &'a str,
                parameters: &'a [Parameter<'a>],
            ) -> DatabaseFuture<'a, QueryResult> {
                Box::pin(query_on(
                    &mut *self.connection,
                    &self.reporter,
                    text,
                    parameters,
                ))
            }
        }

        impl Connection for TransactionHandle<'_> {
            fn sql_dialect(&self) -> SqlDialect {
                SqlDialect::$dialect
            }

            fn query<'a>(
                &'a mut self,
                text: &'a str,
                parameters: &'a [Parameter<'a>],
            ) -> DatabaseFuture<'a, QueryResult> {
                Box::pin(query_on(
                    &mut *self.transaction,
                    &self.reporter,
                    text,
                    parameters,
                ))
            }
        }

        impl Transaction for TransactionHandle<'_> {
            fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn Transaction + '_>> {
                Box::pin(async {
                    let reporter = self.reporter.clone();
                    let transaction = self
                        .transaction
                        .begin()
                        .await
                        .map_err(|error| reporter.driver(Operation::Begin, error))?;
                    Ok(Box::new(TransactionHandle {
                        transaction,
                        reporter,
                    }) as Box<dyn Transaction>)
                })
            }

            fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
            where
                Self: 'a,
            {
                Box::pin(async move {
                    self.transaction
                        .commit()
                        .await
                        .map_err(|error| self.reporter.driver(Operation::Commit, error))
                })
            }

            fn rollback<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
            where
                Self: 'a,
            {
                Box::pin(async move {
                    self.transaction
                        .rollback()
                        .await
                        .map_err(|error| self.reporter.driver(Operation::Rollback, error))
                })
            }
        }
    };
}

pub(crate) use implement_pool;
