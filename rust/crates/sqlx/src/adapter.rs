//! Pool lifecycle and transaction ownership are identical for the SQLx drivers.

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use futures_util::future::BoxFuture;
use molecule_api::process_lifecycle::{
    Check, CheckOutcome, Hook, HookAction, LifecycleClient, Unregister,
};

/// Tracks live root transactions owned by one pool (and its clones) so direct
/// `Database::query` calls route into an active task-local ambient transaction
/// without hijacking queries aimed at an unrelated pool.
#[derive(Clone, Default)]
pub(crate) struct ActiveTransactions(Arc<AtomicUsize>);

pub(crate) struct ActiveTransactionGuard(Arc<AtomicUsize>);

impl ActiveTransactions {
    pub(crate) fn acquire(&self) -> ActiveTransactionGuard {
        self.0.fetch_add(1, Ordering::AcqRel);
        ActiveTransactionGuard(Arc::clone(&self.0))
    }

    pub(crate) fn is_active(&self) -> bool {
        self.0.load(Ordering::Acquire) > 0
    }
}

impl Drop for ActiveTransactionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

pub(crate) fn register_database_lifecycle(
    lifecycle: &LifecycleClient<'_>,
    check: impl Fn() -> BoxFuture<'static, CheckOutcome> + Send + Sync + 'static,
    close: Arc<HookAction>,
) -> Unregister {
    let readiness = lifecycle.register_readiness_check(Check {
        name: "database".to_owned(),
        timeout: Some(Duration::from_secs(2)),
        critical: true,
        run: Arc::new(check),
    });
    let shutdown = lifecycle.register_shutdown_hook(Hook {
        name: "database-pool".to_owned(),
        timeout: Some(Duration::from_secs(10)),
        order: 40,
        run: close,
    });
    Box::new(move || {
        readiness();
        shutdown();
    })
}

macro_rules! implement_pool {
    ($provider:ident, $db:ty, $dialect:ident $(, $check_commit:ident, $lock_schema:ident, $manual_transaction:ident)?) => {
        use std::{future::Future, pin::Pin};

        use molecule_api::database::{
            Connection, Database, DatabaseFuture, PoolStats, SqlDialect, Transaction,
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
            _guard: Option<crate::adapter::ActiveTransactionGuard>,
            $($check_commit: bool,)?
        }

        struct DirectPool<'a>(&'a $provider);

        impl Database for DirectPool<'_> {
            fn sql_dialect(&self) -> SqlDialect {
                SqlDialect::$dialect
            }

            fn query<'a>(
                &'a self,
                text: &'a str,
                parameters: &'a [Parameter<'a>],
            ) -> DatabaseFuture<'a, QueryResult> {
                self.0.query_direct(text, parameters)
            }

            fn connect(&self) -> DatabaseFuture<'_, Box<dyn Connection>> {
                self.0.connect()
            }

            fn begin(&self) -> DatabaseFuture<'_, Box<dyn Transaction>> {
                self.0.begin()
            }

            fn close(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
                self.0.close()
            }
        }

        impl $provider {
            fn query_direct<'a>(
                &'a self,
                text: &'a str,
                parameters: &'a [Parameter<'a>],
            ) -> DatabaseFuture<'a, QueryResult> {
                Box::pin(async {
                    $(if $manual_transaction(text) {
                        return Err(self.reporter.transaction_required(
                            "use a Molecule transaction or connection handle to open a PostgreSQL transaction",
                        ));
                    })?
                    let mut connection = self
                        .pool
                        .acquire()
                        .await
                        .map_err(|error| self.reporter.driver(Operation::Connect, error))?;
                    query_on(&mut connection, &self.reporter, text, parameters).await
                })
            }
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
                if self.active_transactions.is_active() {
                    return Box::pin(async move {
                        let direct = DirectPool(self);
                        molecule_api::database::query_in_context(&direct, text, parameters).await
                    });
                }
                self.query_direct(text, parameters)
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
                    let guard = self.active_transactions.acquire();
                    Ok(Box::new(TransactionHandle {
                        transaction,
                        reporter: self.reporter.clone(),
                        _guard: Some(guard),
                        $($check_commit: false,)?
                    }) as Box<dyn Transaction>)
                })
            }

            $(
                fn begin_schema<'a>(&'a self, resource: &'a str) -> DatabaseFuture<'a, Box<dyn Transaction>> {
                    Box::pin(async move {
                        let mut transaction = self.begin().await?;
                        $lock_schema(transaction.as_mut(), resource).await?;
                        Ok(transaction)
                    })
                }

                fn schema_query<'a>(&'a self, resource: &'a str, text: &'a str) -> DatabaseFuture<'a, QueryResult> {
                    Box::pin(async move {
                        let mut transaction = self.begin_schema(resource).await?;
                        let result = transaction.query(text, &[]).await?;
                        transaction.commit().await?;
                        Ok(result)
                    })
                }
            )?

            fn stats(&self) -> Option<PoolStats> {
                Some(PoolStats {
                    total: self.pool.size() as usize,
                    idle: self.pool.num_idle(),
                    waiting: 0,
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
                $(if $manual_transaction(text) {
                    // SQLx does not track a transaction opened through a raw SQL statement.
                    self.connection.close_on_drop();
                })?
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
                Box::pin(async {
                    // A cancelled query can still have failed on the server.
                    $(let prior_failure = std::mem::replace(&mut self.$check_commit, true);)?
                    let result =
                        query_on(&mut self.transaction, &self.reporter, text, parameters).await;
                    $(self.$check_commit = prior_failure || result.is_err();)?
                    result
                })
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
                        _guard: None,
                        $($check_commit: false,)?
                    }) as Box<dyn Transaction>)
                })
            }

            fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
            where
                Self: 'a,
            {
                Box::pin(async move {
                    let _guard = self._guard;
                    let transaction = self.transaction;
                    $(let transaction = if self.$check_commit {
                        $check_commit(transaction)
                            .await
                            .map_err(|error| self.reporter.driver(Operation::Commit, error))?
                    } else {
                        transaction
                    };)?
                    transaction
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
                    let _guard = self._guard;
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
