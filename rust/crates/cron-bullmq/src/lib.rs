//! Distributed BullMQ cron schedules backed by Redis.

use std::{
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex as SyncMutex},
    time::Duration,
};

use async_trait::async_trait;
use bullmq_rs::{
    JobSchedulerTemplate, Queue, QueueBuilder, RedisConnection, RepeatOptions, WorkerBuilder,
    WorkerHandle,
};
use chrono::{DateTime, Utc};
use chrono_tz::Tz;
use croner::parser::{CronParser, Seconds};
use futures_util::FutureExt;
use indexmap::IndexMap;
use molecule_api::{
    cron::{CronError, CronProvider, Handler, Job, Options, Status},
    secrets::SecretValue,
};
use redis::{AsyncCommands, aio::ConnectionManager};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{sync::Mutex, time::timeout};
use uuid::{Builder, Uuid};

pub const DEFAULT_QUEUE_NAME: &str = "molecule-cron";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);

type Records = Arc<SyncMutex<IndexMap<Uuid, Arc<Record>>>>;
type Result<T> = std::result::Result<T, CronError>;
type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// Observer notified when Redis connection or worker transport errors occur.
pub type ErrorCallback = Arc<dyn Fn(&CronError) + Send + Sync>;

/// Redis connection settings matching `@molecule/api-cron-bullmq`'s `RedisConnectionOptions`.
#[derive(Clone, Default)]
pub struct RedisConnectionOptions {
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub password: Option<SecretValue>,
    pub db: Option<u32>,
    pub url: Option<SecretValue>,
    pub tls: Option<bool>,
}

impl RedisConnectionOptions {
    /// Resolve options into a `redis://` or `rediss://` connection URL without exposing secrets in errors.
    pub fn to_redis_url(&self) -> Result<SecretValue> {
        if let Some(raw) = &self.url {
            let value = raw.expose();
            let (is_tls, rest) = if let Some(rest) = value.strip_prefix("rediss://") {
                (true, rest)
            } else if let Some(rest) = value.strip_prefix("redis://") {
                (false, rest)
            } else {
                return Err(CronError::Unavailable);
            };
            if rest.is_empty()
                || value
                    .chars()
                    .any(|ch| ch.is_control() || ch.is_whitespace())
            {
                return Err(CronError::Unavailable);
            }
            let effective_tls = self.tls.unwrap_or(is_tls);
            let scheme = if effective_tls { "rediss" } else { "redis" };
            return Ok(SecretValue::new(format!("{scheme}://{rest}")));
        }

        let host = self
            .host
            .as_deref()
            .filter(|host| !host.is_empty())
            .unwrap_or("localhost");
        if host
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace() || matches!(ch, '/' | '@' | '?' | '#'))
        {
            return Err(CronError::Unavailable);
        }
        let host = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_owned()
        };
        let port = self.port.unwrap_or(6379);
        let scheme = if self.tls == Some(true) {
            "rediss"
        } else {
            "redis"
        };
        let auth = match (&self.username, &self.password) {
            (Some(user), Some(pass)) => {
                format!(
                    "{}:{}@",
                    percent_encode_userinfo(user),
                    percent_encode_userinfo(pass.expose())
                )
            }
            (None, Some(pass)) => format!(":{}@", percent_encode_userinfo(pass.expose())),
            (Some(user), None) => format!("{}@", percent_encode_userinfo(user)),
            (None, None) => String::new(),
        };
        let db = self.db.map_or_else(String::new, |db| format!("/{db}"));
        Ok(SecretValue::new(format!(
            "{scheme}://{auth}{host}:{port}{db}"
        )))
    }
}

/// Configuration for `BullCron::from_config`.
#[derive(Clone)]
pub struct BullCronConfig {
    pub connection: RedisConnectionOptions,
    pub queue_name: String,
    pub timezone: String,
    pub on_error: Option<ErrorCallback>,
}

impl Default for BullCronConfig {
    fn default() -> Self {
        Self {
            connection: RedisConnectionOptions::default(),
            queue_name: DEFAULT_QUEUE_NAME.to_owned(),
            timezone: "UTC".to_owned(),
            on_error: None,
        }
    }
}

fn percent_encode_userinfo(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

fn notify_error(callback: Option<&ErrorCallback>, error: &CronError) {
    if let Some(callback) = callback {
        let _ = std::panic::catch_unwind(AssertUnwindSafe(|| callback(error)));
    }
}

/// Compute the deterministic job UUID for a queue and job name.
pub fn job_id_for(queue: &str, name: &str) -> Uuid {
    job_id(queue, name)
}

/// Compute the cluster-wide Redis pause key for a queue and job name.
pub fn pause_key_for(queue: &str, name: &str) -> String {
    pause_key(queue, name)
}

pub struct BullCron {
    queue: Queue<Value>,
    name: String,
    redis: ConnectionManager,
    timezone: Tz,
    records: Records,
    worker: Mutex<Option<WorkerHandle>>,
    changes: Mutex<()>,
    on_error: Option<ErrorCallback>,
}

impl Drop for BullCron {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.get_mut().take() {
            worker.shutdown();
        }
    }
}

impl BullCron {
    pub async fn connect(redis_url: &SecretValue, name: &str, timezone: &str) -> Result<Self> {
        Self::from_config(BullCronConfig {
            connection: RedisConnectionOptions {
                url: Some(redis_url.clone()),
                ..RedisConnectionOptions::default()
            },
            queue_name: name.to_owned(),
            timezone: timezone.to_owned(),
            on_error: None,
        })
        .await
    }

    pub async fn from_config(config: BullCronConfig) -> Result<Self> {
        let name = config.queue_name.as_str();
        validate_name(name)?;
        let timezone = config
            .timezone
            .parse()
            .map_err(|_| CronError::InvalidTimezone)?;
        let redis_url = match config.connection.to_redis_url() {
            Ok(url) => url,
            Err(error) => {
                notify_error(config.on_error.as_ref(), &error);
                return Err(error);
            }
        };
        let redis_url_str = redis_url.expose();
        let connection = RedisConnection::new(redis_url_str);
        let client = match redis::Client::open(redis_url_str) {
            Ok(client) => client,
            Err(_) => {
                notify_error(config.on_error.as_ref(), &CronError::Unavailable);
                return Err(CronError::Unavailable);
            }
        };
        let redis = match timeout(COMMAND_TIMEOUT, client.get_connection_manager()).await {
            Ok(Ok(redis)) => redis,
            _ => {
                notify_error(config.on_error.as_ref(), &CronError::Unavailable);
                return Err(CronError::Unavailable);
            }
        };
        let queue = match timeout(
            COMMAND_TIMEOUT,
            QueueBuilder::new(name)
                .connection(connection.clone())
                .build::<Value>(),
        )
        .await
        {
            Ok(Ok(queue)) => queue,
            _ => {
                notify_error(config.on_error.as_ref(), &CronError::Unavailable);
                return Err(CronError::Unavailable);
            }
        };
        let records: Records = Arc::default();
        let worker_records = records.clone();
        let worker_redis = redis.clone();
        let worker_name = name.to_owned();
        let worker_on_error = config.on_error.clone();
        let worker = WorkerBuilder::new(name)
            .connection(connection)
            .build::<Value>();
        let handle =
            match timeout(
                COMMAND_TIMEOUT,
                worker.start(move |job| {
                    let records = worker_records.clone();
                    let queue_name = worker_name.clone();
                    let redis = worker_redis.clone();
                    let on_error = worker_on_error.clone();
                    async move {
                        on_tick(&records, &queue_name, redis, on_error.as_ref(), &job.name).await
                    }
                }),
            )
            .await
            {
                Ok(Ok(handle)) => handle,
                _ => {
                    notify_error(config.on_error.as_ref(), &CronError::Unavailable);
                    return Err(CronError::Unavailable);
                }
            };
        Ok(Self {
            queue,
            name: config.queue_name,
            redis,
            timezone,
            records,
            worker: Mutex::new(Some(handle)),
            changes: Mutex::new(()),
            on_error: config.on_error,
        })
    }

    pub fn job_id(&self, name: &str) -> Uuid {
        job_id(&self.name, name)
    }

    fn record(&self, id: Uuid) -> Result<Arc<Record>> {
        self.records
            .lock()
            .expect("cron records")
            .get(&id)
            .cloned()
            .ok_or(CronError::JobNotFound(id))
    }

    async fn set_paused(&self, id: Uuid, paused: bool) -> Result<()> {
        let _changes = self.changes.lock().await;
        let record = self.record(id)?;
        let mut redis = self.redis.clone();
        let key = pause_key(&self.name, &record.name);
        let update = async {
            if paused {
                redis.set::<_, _, ()>(&key, "1").await
            } else {
                redis.del::<_, ()>(&key).await
            }
        };
        timeout(COMMAND_TIMEOUT, update)
            .await
            .map_err(|_| CronError::Unavailable)?
            .map_err(|_| CronError::Unavailable)?;
        record.state.lock().expect("cron job state").paused = paused;
        Ok(())
    }
}

struct Record {
    name: String,
    cron: String,
    handler: Handler,
    no_overlap: bool,
    state: SyncMutex<State>,
}

#[derive(Default)]
struct State {
    running: usize,
    run_count: u64,
    last_run: Option<DateTime<Utc>>,
    paused: bool,
}

struct Running<'a>(&'a Record);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.state.lock().expect("cron job state").running -= 1;
    }
}

impl Record {
    async fn run(&self, scheduled: bool) -> Result<()> {
        let _running = {
            let mut state = self.state.lock().expect("cron job state");
            if scheduled && self.no_overlap && state.running > 0 {
                return Ok(());
            }
            state.running += 1;
            state.last_run = Some(Utc::now());
            state.run_count += 1;
            Running(self)
        };
        match AssertUnwindSafe(async { (self.handler)().await })
            .catch_unwind()
            .await
        {
            Ok(Ok(())) => Ok(()),
            _ => Err(CronError::HandlerFailed),
        }
    }

    fn describe(&self, id: Uuid, next_run: Option<DateTime<Utc>>) -> Job {
        let state = self.state.lock().expect("cron job state");
        Job {
            id,
            name: self.name.clone(),
            cron: self.cron.clone(),
            status: if state.paused {
                Status::Paused
            } else {
                Status::Active
            },
            last_run: state.last_run,
            next_run: if state.paused { None } else { next_run },
            run_count: state.run_count,
        }
    }
}

async fn on_tick(
    records: &Records,
    queue: &str,
    mut redis: ConnectionManager,
    on_error: Option<&ErrorCallback>,
    name: &str,
) -> std::result::Result<(), BoxError> {
    let record = records
        .lock()
        .expect("cron records")
        .get(&job_id(queue, name))
        .cloned();
    let Some(record) = record else {
        return Ok(());
    };
    let paused = match timeout(
        COMMAND_TIMEOUT,
        redis.exists::<_, bool>(pause_key(queue, name)),
    )
    .await
    {
        Ok(Ok(paused)) => paused,
        _ => {
            notify_error(on_error, &CronError::Unavailable);
            return Err(Box::new(CronError::Unavailable));
        }
    };
    record.state.lock().expect("cron job state").paused = paused;
    if !paused {
        record.run(true).await?;
    }
    Ok(())
}

fn job_id(queue: &str, name: &str) -> Uuid {
    let mut digest = Sha256::new();
    digest.update(queue.as_bytes());
    digest.update([0u8]);
    digest.update(name.as_bytes());
    let hash: [u8; 32] = digest.finalize().into();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash[..16]);
    Builder::from_custom_bytes(bytes).into_uuid()
}

fn pause_key(queue: &str, name: &str) -> String {
    format!("{queue}:cron-paused:{name}")
}

fn validate_name(name: &str) -> Result<()> {
    if name.trim().is_empty()
        || name.len() > 128
        || name.contains(':')
        || name.chars().any(char::is_control)
    {
        return Err(CronError::InvalidName);
    }
    Ok(())
}

fn repeat_options(cron: &str, timezone: Tz, options: &Options) -> Result<RepeatOptions> {
    CronParser::builder()
        .seconds(Seconds::Optional)
        .build()
        .parse(cron)
        .map_err(|_| CronError::InvalidExpression)?;
    let tz = options
        .timezone
        .as_ref()
        .map(|tz| tz.parse::<Tz>().map_err(|_| CronError::InvalidTimezone))
        .transpose()?
        .unwrap_or(timezone);
    let millis = |date: DateTime<Utc>| {
        u64::try_from(date.timestamp_millis()).map_err(|_| CronError::InvalidWindow)
    };
    let start_date = options.start_date.map(millis).transpose()?;
    let end_date = options.end_date.map(millis).transpose()?;
    if start_date
        .zip(end_date)
        .is_some_and(|(start, end)| start > end)
    {
        return Err(CronError::InvalidWindow);
    }
    Ok(RepeatOptions {
        pattern: Some(cron.into()),
        limit: options.max_runs.map(|limit| limit.get()),
        start_date,
        end_date,
        tz: Some(tz.name().into()),
        ..RepeatOptions::default()
    })
}

#[async_trait]
impl CronProvider for BullCron {
    async fn schedule(
        &self,
        name: &str,
        cron: &str,
        handler: Handler,
        options: Options,
    ) -> Result<Uuid> {
        validate_name(name)?;
        let id = self.job_id(name);
        let schedule = repeat_options(cron, self.timezone, &options)?;
        let record = Arc::new(Record {
            name: name.into(),
            cron: cron.into(),
            handler,
            no_overlap: options.no_overlap,
            state: SyncMutex::default(),
        });
        {
            let _changes = self.changes.lock().await;
            if self.worker.lock().await.is_none() {
                return Err(CronError::Cancelled);
            }
            let mut redis = self.redis.clone();
            let paused: bool = timeout(COMMAND_TIMEOUT, redis.exists(pause_key(&self.name, name)))
                .await
                .map_err(|_| CronError::Unavailable)?
                .map_err(|_| CronError::Unavailable)?;
            record.state.lock().expect("cron job state").paused = paused;
            timeout(
                COMMAND_TIMEOUT,
                self.queue.upsert_job_scheduler(
                    &id.to_string(),
                    schedule,
                    JobSchedulerTemplate {
                        name: Some(name.into()),
                        data: Some(json!({})),
                        opts: None,
                    },
                ),
            )
            .await
            .map_err(|_| CronError::Unavailable)?
            .map_err(|_| CronError::Unavailable)?;
            self.records
                .lock()
                .expect("cron records")
                .insert(id, record.clone());
        }
        if options.run_on_init {
            record.run(false).await?;
        }
        Ok(id)
    }

    async fn cancel(&self, id: Uuid) -> Result<()> {
        let _changes = self.changes.lock().await;
        let known = self.record(id).ok();
        let scheduler = id.to_string();
        let mut name = known.as_ref().map(|record| record.name.clone());
        if name.is_none() {
            name = timeout(COMMAND_TIMEOUT, self.queue.get_job_scheduler(&scheduler))
                .await
                .map_err(|_| CronError::Unavailable)?
                .map_err(|_| CronError::Unavailable)?
                .map(|scheduler| scheduler.name);
        }
        let removed = timeout(COMMAND_TIMEOUT, self.queue.remove_job_scheduler(&scheduler))
            .await
            .map_err(|_| CronError::Unavailable)?
            .map_err(|_| CronError::Unavailable)?;
        if !removed && known.is_none() {
            return Err(CronError::JobNotFound(id));
        }
        self.records.lock().expect("cron records").shift_remove(&id);
        if let Some(name) = name {
            let mut redis = self.redis.clone();
            timeout(
                COMMAND_TIMEOUT,
                redis.del::<_, ()>(pause_key(&self.name, &name)),
            )
            .await
            .map_err(|_| CronError::Unavailable)?
            .map_err(|_| CronError::Unavailable)?;
        }
        Ok(())
    }

    async fn list(&self) -> Vec<Job> {
        let entries: Vec<(Uuid, Arc<Record>)> = self
            .records
            .lock()
            .expect("cron records")
            .iter()
            .map(|(id, record)| (*id, record.clone()))
            .collect();
        let mut jobs = Vec::with_capacity(entries.len());
        for (id, record) in entries {
            let mut redis = self.redis.clone();
            let paused = match timeout(
                COMMAND_TIMEOUT,
                redis.exists::<_, bool>(pause_key(&self.name, &record.name)),
            )
            .await
            {
                Ok(Ok(paused)) => {
                    record.state.lock().expect("cron job state").paused = paused;
                    paused
                }
                _ => {
                    notify_error(self.on_error.as_ref(), &CronError::Unavailable);
                    record.state.lock().expect("cron job state").paused
                }
            };
            let next_run = if paused {
                None
            } else {
                match timeout(
                    COMMAND_TIMEOUT,
                    self.queue.get_job_scheduler(&id.to_string()),
                )
                .await
                {
                    Ok(Ok(Some(scheduler))) => scheduler
                        .next
                        .and_then(|ms| i64::try_from(ms).ok())
                        .and_then(DateTime::from_timestamp_millis),
                    Ok(Ok(None)) => None,
                    _ => {
                        notify_error(self.on_error.as_ref(), &CronError::Unavailable);
                        None
                    }
                }
            };
            jobs.push(record.describe(id, next_run));
        }
        jobs
    }

    async fn pause(&self, id: Uuid) -> Result<()> {
        self.set_paused(id, true).await
    }

    async fn resume(&self, id: Uuid) -> Result<()> {
        self.set_paused(id, false).await
    }

    async fn run_now(&self, id: Uuid) -> Result<()> {
        self.record(id)?.run(false).await
    }

    async fn close(&self) {
        let worker = {
            let _changes = self.changes.lock().await;
            let worker = self.worker.lock().await.take();
            self.records.lock().expect("cron records").clear();
            worker
        };
        if let Some(worker) = worker {
            worker.shutdown();
            let _ = timeout(COMMAND_TIMEOUT, worker.wait()).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::num::NonZeroU64;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[test]
    fn repeat_options_validates_cron_timezone_and_windows() {
        let tz: Tz = "UTC".parse().unwrap();
        let five = repeat_options("0 3 * * *", tz, &Options::default()).unwrap();
        assert_eq!(five.pattern.as_deref(), Some("0 3 * * *"));
        assert_eq!(five.tz.as_deref(), Some("UTC"));

        let six = repeat_options(
            "*/5 * * * * *",
            tz,
            &Options {
                timezone: Some("America/New_York".into()),
                max_runs: NonZeroU64::new(3),
                start_date: DateTime::from_timestamp_millis(1_700_000_000_000),
                end_date: DateTime::from_timestamp_millis(1_700_000_060_000),
                ..Options::default()
            },
        )
        .unwrap();
        assert_eq!(six.tz.as_deref(), Some("America/New_York"));
        assert_eq!(six.limit, Some(3));
        assert_eq!(six.start_date, Some(1_700_000_000_000));
        assert_eq!(six.end_date, Some(1_700_000_060_000));

        assert_eq!(
            repeat_options("not a cron", tz, &Options::default()).err(),
            Some(CronError::InvalidExpression)
        );
        assert_eq!(
            repeat_options(
                "* * * * *",
                tz,
                &Options {
                    timezone: Some("Mars/Olympus".into()),
                    ..Options::default()
                }
            )
            .err(),
            Some(CronError::InvalidTimezone)
        );
        assert_eq!(
            repeat_options(
                "* * * * *",
                tz,
                &Options {
                    start_date: DateTime::from_timestamp_millis(2_000),
                    end_date: DateTime::from_timestamp_millis(1_000),
                    ..Options::default()
                }
            )
            .err(),
            Some(CronError::InvalidWindow)
        );
    }

    #[tokio::test]
    async fn record_enforces_no_overlap_and_recovers_after_error_or_panic() {
        let runs = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let started_tx = Arc::new(SyncMutex::new(Some(started_tx)));
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        let record = Arc::new(Record {
            name: "slow".into(),
            cron: "* * * * *".into(),
            no_overlap: true,
            state: SyncMutex::default(),
            handler: {
                let runs = runs.clone();
                let started_tx = started_tx.clone();
                let release_rx = release_rx.clone();
                Arc::new(move || {
                    let runs = runs.clone();
                    let started_tx = started_tx.clone();
                    let release_rx = release_rx.clone();
                    Box::pin(async move {
                        runs.fetch_add(1, Ordering::SeqCst);
                        if let Some(tx) = started_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        let rx = release_rx.lock().await.take();
                        if let Some(rx) = rx {
                            let _ = rx.await;
                        }
                        Ok(())
                    })
                })
            },
        });

        let first = tokio::spawn({
            let record = record.clone();
            async move { record.run(true).await }
        });
        started_rx.await.unwrap();
        // Concurrent scheduled tick is skipped when no_overlap is true.
        record.run(true).await.unwrap();
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        // Manual run_now (scheduled=false) runs even while scheduled tick is in flight.
        record.run(false).await.unwrap();
        assert_eq!(runs.load(Ordering::SeqCst), 2);
        let _ = release_tx.send(());
        first.await.unwrap().unwrap();
        assert_eq!(record.state.lock().unwrap().running, 0);

        // Failing or panicking handler increments run_count and releases the running guard.
        let failing = Record {
            name: "flaky".into(),
            cron: "* * * * *".into(),
            no_overlap: true,
            state: SyncMutex::default(),
            handler: Arc::new(|| Box::pin(async { Err("handler boom".to_owned()) })),
        };
        assert_eq!(failing.run(true).await, Err(CronError::HandlerFailed));
        assert_eq!(failing.state.lock().unwrap().running, 0);
        assert_eq!(failing.state.lock().unwrap().run_count, 1);

        let panicking = Record {
            name: "panicky".into(),
            cron: "* * * * *".into(),
            no_overlap: true,
            state: SyncMutex::default(),
            handler: Arc::new(|| {
                Box::pin(async {
                    panic!("handler panic");
                })
            }),
        };
        assert_eq!(panicking.run(true).await, Err(CronError::HandlerFailed));
        assert_eq!(panicking.state.lock().unwrap().running, 0);
        assert_eq!(panicking.state.lock().unwrap().run_count, 1);
    }
}
