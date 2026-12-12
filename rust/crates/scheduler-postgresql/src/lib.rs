//! PostgreSQL-coordinated periodic scheduling with transaction advisory locks.

use std::{num::NonZeroU16, sync::Arc, time::Duration};

use async_trait::async_trait;
use molecule_api::scheduler::{RunLock, RunOutcome, TaskFuture};
use molecule_api_scheduler_default::{Options as TimerOptions, Scheduler};
use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use tokio::{runtime::Handle, sync::Semaphore};
use tokio_util::sync::CancellationToken;

pub const DEFAULT_LOCK_CLASS: i32 = 8_675_311;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum LockErrorPolicy {
    #[default]
    Skip,
    RunUncoordinated,
}

#[derive(Clone, Copy, Debug)]
pub struct Options {
    pub class_id: i32,
    /// Size of the dedicated pool. Each concurrent run or hold uses one connection.
    pub max_connections: NonZeroU16,
    pub acquire_timeout: Duration,
    pub on_lock_error: LockErrorPolicy,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            class_id: DEFAULT_LOCK_CLASS,
            max_connections: NonZeroU16::new(32).expect("constant is nonzero"),
            acquire_timeout: Duration::from_secs(10),
            on_lock_error: LockErrorPolicy::Skip,
        }
    }
}

pub struct PostgresRunLock {
    pool: PgPool,
    available: Arc<Semaphore>,
    class_id: i32,
    on_lock_error: LockErrorPolicy,
    closing: CancellationToken,
}

impl PostgresRunLock {
    /// Build a lazy pool isolated from application query traffic.
    ///
    /// Call inside the selected Tokio runtime. Use an explicit connection
    /// configuration so the provider cannot inadvertently poll a different database.
    pub fn new(connection: PgConnectOptions, options: Options) -> Self {
        Self {
            pool: PgPoolOptions::new()
                .max_connections(u32::from(options.max_connections.get()))
                .acquire_timeout(options.acquire_timeout)
                .connect_lazy_with(connection),
            available: Arc::new(Semaphore::new(usize::from(options.max_connections.get()))),
            class_id: options.class_id,
            on_lock_error: options.on_lock_error,
            closing: CancellationToken::new(),
        }
    }

    /// Stop new acquisitions and wait for checked-out transactions to finish.
    pub async fn close(&self) {
        self.closing.cancel();
        self.pool.close().await;
    }

    async fn failed_lock(&self, run: TaskFuture, cancelled: &CancellationToken) -> RunOutcome {
        if self.on_lock_error == LockErrorPolicy::RunUncoordinated
            && !cancelled.is_cancelled()
            && !self.closing.is_cancelled()
        {
            RunOutcome::Ran(run.await)
        } else {
            RunOutcome::Skipped
        }
    }
}

#[async_trait]
impl RunLock for PostgresRunLock {
    async fn run_exclusive(
        &self,
        name: &str,
        run: TaskFuture,
        hold: Duration,
        cancelled: CancellationToken,
    ) -> RunOutcome {
        let Ok(permit) = Arc::clone(&self.available).try_acquire_owned() else {
            return RunOutcome::Skipped;
        };
        let acquire = async {
            let mut transaction = self.pool.begin().await?;
            let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock($1, $2)")
                .bind(self.class_id)
                .bind(advisory_key(name))
                .fetch_one(&mut *transaction)
                .await?;
            Ok::<_, sqlx::Error>((transaction, locked))
        };
        let acquired = tokio::select! {
            biased;
            () = cancelled.cancelled() => return RunOutcome::Skipped,
            () = self.closing.cancelled() => return RunOutcome::Skipped,
            acquired = acquire => acquired,
        };
        let (transaction, locked) = match acquired {
            Ok(acquired) => acquired,
            Err(_) => return self.failed_lock(run, &cancelled).await,
        };
        if !locked || cancelled.is_cancelled() || self.closing.is_cancelled() {
            let _ = transaction.rollback().await;
            return RunOutcome::Skipped;
        }

        let result = run.await;
        if result.is_ok() && !hold.is_zero() && !cancelled.is_cancelled() {
            let closing = self.closing.clone();
            tokio::spawn(async move {
                tokio::select! {
                    () = cancelled.cancelled() => {},
                    () = closing.cancelled() => {},
                    () = tokio::time::sleep(hold) => {},
                }
                let _ = transaction.rollback().await;
                drop(permit);
            });
        } else {
            let _ = transaction.rollback().await;
        }
        RunOutcome::Ran(result)
    }
}

/// Construct the coordinated provider using the same local lifecycle as the default scheduler.
pub fn provider(
    runtime: Handle,
    timers: TimerOptions,
    connection: PgConnectOptions,
    options: Options,
) -> Scheduler {
    let lock = {
        let _entered = runtime.enter();
        Arc::new(PostgresRunLock::new(connection, options))
    };
    Scheduler::coordinated(runtime, timers, lock)
}

/// FNV-1a over UTF-16 code units. This matches the TypeScript scheduler across runtimes.
pub fn advisory_key(task_name: &str) -> i32 {
    let hash = task_name
        .encode_utf16()
        .fold(0x811c_9dc5_u32, |hash, unit| {
            (hash ^ u32::from(unit)).wrapping_mul(0x0100_0193)
        });
    (hash >> 1) as i32
}
