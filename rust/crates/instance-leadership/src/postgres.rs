use std::{future::Future, time::Duration};

use async_trait::async_trait;
use futures_util::future::BoxFuture;
use molecule_api::instance_leadership::{LeaderLockFactory, LeaderLockSession, LockError};
use molecule_api::secrets::environment;
use sqlx::{Connection, PgConnection, postgres::PgConnectOptions};
use tokio::time::{MissedTickBehavior, interval, timeout};

pub const DEFAULT_LOCK_ID: i64 = 8_675_310;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const QUERY_TIMEOUT: Duration = Duration::from_secs(5);
const HEARTBEAT: Duration = Duration::from_secs(5);

type Connect =
    dyn Fn(PgConnectOptions) -> BoxFuture<'static, Result<PgConnection, LockError>> + Send + Sync;

pub struct PostgresLockFactory {
    connection: Option<PgConnectOptions>,
    lock_id: i64,
    connect: Option<Box<Connect>>,
}

impl PostgresLockFactory {
    pub fn new(connection: PgConnectOptions, lock_id: i64) -> Self {
        Self {
            connection: Some(connection),
            lock_id,
            connect: None,
        }
    }

    /// Read `DATABASE_URL` when a leadership attempt opens its dedicated session.
    pub fn from_environment(lock_id: i64) -> Self {
        Self {
            connection: None,
            lock_id,
            connect: None,
        }
    }

    /// Let the host open each dedicated connection with application-specific TLS settings.
    pub fn with_connector<F, ConnectFuture>(mut self, connect: F) -> Self
    where
        F: Fn(PgConnectOptions) -> ConnectFuture + Send + Sync + 'static,
        ConnectFuture: Future<Output = Result<PgConnection, LockError>> + Send + 'static,
    {
        self.connect = Some(Box::new(move |options| Box::pin(connect(options))));
        self
    }

    async fn connect(&self, options: PgConnectOptions) -> Result<PgConnection, LockError> {
        match &self.connect {
            Some(connect) => connect(options).await,
            None => PgConnection::connect_with(&options)
                .await
                .map_err(|_| LockError),
        }
    }
}

#[async_trait]
impl LeaderLockFactory for PostgresLockFactory {
    async fn open(&self) -> Result<Box<dyn LeaderLockSession>, LockError> {
        let options = match &self.connection {
            Some(options) => options.clone(),
            None => {
                let connection = environment("DATABASE_URL").ok_or(LockError)?;
                connection
                    .expose()
                    .parse::<PgConnectOptions>()
                    .map_err(|_| LockError)?
            }
        };
        let connection = timeout(CONNECT_TIMEOUT, self.connect(options))
            .await
            .map_err(|_| LockError)??;
        Ok(Box::new(
            PostgresSession::from_connected(connection, self.lock_id).await?,
        ))
    }
}

/// A PostgreSQL advisory lock backed by one exclusively owned connection.
pub struct PostgresSession {
    connection: PgConnection,
    lock_id: i64,
    held: bool,
}

impl PostgresSession {
    /// Accept a connection opened by the host and configure it for failover.
    pub async fn from_connected(
        mut connection: PgConnection,
        lock_id: i64,
    ) -> Result<Self, LockError> {
        timeout(
            QUERY_TIMEOUT,
            sqlx::query("SET idle_session_timeout = '15s'").execute(&mut connection),
        )
        .await
        .map_err(|_| LockError)?
        .map_err(|_| LockError)?;
        Ok(Self {
            connection,
            lock_id,
            held: false,
        })
    }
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
