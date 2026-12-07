use std::time::Duration;

use async_trait::async_trait;
use molecule_api::instance_leadership::{LeaderLockFactory, LeaderLockSession, LockError};
use sqlx::{Connection, PgConnection, postgres::PgConnectOptions};
use tokio::time::{MissedTickBehavior, interval, timeout};

pub const DEFAULT_LOCK_ID: i64 = 8_675_310;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const QUERY_TIMEOUT: Duration = Duration::from_secs(5);
const HEARTBEAT: Duration = Duration::from_secs(5);

pub struct PostgresLockFactory {
    connection: PgConnectOptions,
    lock_id: i64,
}

impl PostgresLockFactory {
    pub fn new(connection: PgConnectOptions, lock_id: i64) -> Self {
        Self {
            connection,
            lock_id,
        }
    }
}

#[async_trait]
impl LeaderLockFactory for PostgresLockFactory {
    async fn open(&self) -> Result<Box<dyn LeaderLockSession>, LockError> {
        let mut connection = timeout(
            CONNECT_TIMEOUT,
            PgConnection::connect_with(&self.connection),
        )
        .await
        .map_err(|_| LockError)?
        .map_err(|_| LockError)?;
        timeout(
            QUERY_TIMEOUT,
            sqlx::query("SET idle_session_timeout = '15s'").execute(&mut connection),
        )
        .await
        .map_err(|_| LockError)?
        .map_err(|_| LockError)?;
        Ok(Box::new(PostgresSession {
            connection,
            lock_id: self.lock_id,
            held: false,
        }))
    }
}

struct PostgresSession {
    connection: PgConnection,
    lock_id: i64,
    held: bool,
}

#[async_trait]
impl LeaderLockSession for PostgresSession {
    async fn try_lock(&mut self) -> Result<bool, LockError> {
        if self.held {
            return Ok(true);
        }
        let result: bool = timeout(
            QUERY_TIMEOUT,
            sqlx::query_scalar("SELECT pg_try_advisory_lock($1)")
                .bind(self.lock_id)
                .fetch_one(&mut self.connection),
        )
        .await
        .map_err(|_| LockError)?
        .map_err(|_| LockError)?;
        self.held = result;
        Ok(result)
    }

    async fn wait_for_loss(&mut self) {
        let mut heartbeat = interval(HEARTBEAT);
        heartbeat.set_missed_tick_behavior(MissedTickBehavior::Skip);
        heartbeat.tick().await;
        loop {
            heartbeat.tick().await;
            if !matches!(
                timeout(QUERY_TIMEOUT, self.connection.ping()).await,
                Ok(Ok(()))
            ) {
                return;
            }
        }
    }

    async fn release(mut self: Box<Self>) {
        if self.held {
            let _ = timeout(
                QUERY_TIMEOUT,
                sqlx::query("SELECT pg_advisory_unlock($1)")
                    .bind(self.lock_id)
                    .execute(&mut self.connection),
            )
            .await;
        }
        let _ = timeout(QUERY_TIMEOUT, self.connection.close()).await;
    }
}
