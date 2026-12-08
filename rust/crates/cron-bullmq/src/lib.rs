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

pub struct BullCron {
    queue: Queue<Value>,
    name: String,
    redis: ConnectionManager,
    timezone: Tz,
    records: Records,
    worker: Mutex<Option<WorkerHandle>>,
    changes: Mutex<()>,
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
        validate_name(name)?;
        let timezone = timezone.parse().map_err(|_| CronError::InvalidTimezone)?;
        let redis_url = redis_url.expose();
        if !redis_url.starts_with("redis://") && !redis_url.starts_with("rediss://") {
            return Err(CronError::Unavailable);
        }
        let connection = RedisConnection::new(redis_url);
        let client = redis::Client::open(redis_url).map_err(|_| CronError::Unavailable)?;
        let redis = timeout(COMMAND_TIMEOUT, client.get_connection_manager())
            .await
            .map_err(|_| CronError::Unavailable)?
            .map_err(|_| CronError::Unavailable)?;
        let queue = timeout(
            COMMAND_TIMEOUT,
            QueueBuilder::new(name)
                .connection(connection.clone())
                .build::<Value>(),
        )
        .await
        .map_err(|_| CronError::Unavailable)?
        .map_err(|_| CronError::Unavailable)?;
        let records: Records = Arc::default();
        let worker_records = records.clone();
        let worker_redis = redis.clone();
        let worker_name = name.to_owned();
        let worker = WorkerBuilder::new(name)
            .connection(connection)
            .build::<Value>();
        let handle = timeout(
            COMMAND_TIMEOUT,
            worker.start(move |job| {
                let records = worker_records.clone();
                let queue_name = worker_name.clone();
                let redis = worker_redis.clone();
                async move { on_tick(&records, &queue_name, redis, &job.name).await }
            }),
        )
        .await
        .map_err(|_| CronError::Unavailable)?
        .map_err(|_| CronError::Unavailable)?;
        Ok(Self {
            queue,
            name: name.into(),
            redis,
            timezone,
            records,
            worker: Mutex::new(Some(handle)),
            changes: Mutex::new(()),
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

    fn describe(&self, id: Uuid) -> Job {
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
            next_run: None,
            run_count: state.run_count,
        }
    }
}

async fn on_tick(
    records: &Records,
    queue: &str,
    mut redis: ConnectionManager,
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
    let paused = timeout(
        COMMAND_TIMEOUT,
        redis.exists::<_, bool>(pause_key(queue, name)),
    )
    .await
    .map_err(|_| CronError::Unavailable)?
    .map_err(|_| CronError::Unavailable)?;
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
        self.records
            .lock()
            .expect("cron records")
            .iter()
            .map(|(id, record)| record.describe(*id))
            .collect()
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
