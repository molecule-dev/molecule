//! Enqueue local audio mixes and drive their stored lifecycle from a queue worker.

use std::{
    collections::HashMap,
    fmt,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::queue::{
    Message, QueueError, QueueName, QueueProvider, ReceiveOptions, Subscription, subscribe,
};
use serde::{Deserialize, Serialize, Serializer};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{Error, Format, Mixdown, Options, Session, graph};

pub const DEFAULT_QUEUE_NAME: &str = "audio-render";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RenderStatus {
    Queued,
    Processing,
    Completed,
    Failed,
    Cancelled,
}

impl RenderStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Processing => "processing",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    fn terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderJob {
    pub id: Uuid,
    pub status: RenderStatus,
    pub queue_name: String,
    pub output_path: PathBuf,
    pub format: Format,
    pub session: Session,
    pub options: Options,
    #[serde(serialize_with = "timestamp")]
    pub enqueued_at: DateTime<Utc>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "optional_timestamp"
    )]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "optional_timestamp"
    )]
    pub finished_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum JobError {
    InvalidRender(Error),
    Queue(QueueError),
    StoreUnavailable,
}

impl fmt::Display for JobError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidRender(error) => error.fmt(formatter),
            Self::Queue(error) => error.fmt(formatter),
            Self::StoreUnavailable => {
                formatter.write_str("audio render status store is unavailable")
            }
        }
    }
}

impl std::error::Error for JobError {}

pub enum Cancellation {
    Missing,
    Finished(RenderStatus),
    Cancelled(Box<RenderJob>),
}

#[async_trait]
pub trait JobStore: Send + Sync {
    async fn get(&self, id: Uuid) -> Result<Option<RenderJob>, JobError>;

    /// Atomically apply a status update or remove a job at the expected state.
    async fn transition(
        &self,
        id: Uuid,
        expected: Option<RenderStatus>,
        next: Option<RenderJob>,
    ) -> Result<bool, JobError>;
}

#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<Uuid, RenderJob>>);

impl MemoryStore {
    /// Snapshot of all currently registered job IDs.
    pub fn ids(&self) -> Result<Vec<Uuid>, JobError> {
        let jobs = self.0.lock().map_err(|_| JobError::StoreUnavailable)?;
        Ok(jobs.keys().copied().collect())
    }

    /// Remove all registered jobs from the in-memory store.
    pub fn reset(&self) -> Result<(), JobError> {
        let mut jobs = self.0.lock().map_err(|_| JobError::StoreUnavailable)?;
        jobs.clear();
        Ok(())
    }
}

#[async_trait]
impl JobStore for MemoryStore {
    async fn get(&self, id: Uuid) -> Result<Option<RenderJob>, JobError> {
        let jobs = self.0.lock().map_err(|_| JobError::StoreUnavailable)?;
        Ok(jobs.get(&id).cloned())
    }

    async fn transition(
        &self,
        id: Uuid,
        expected: Option<RenderStatus>,
        next: Option<RenderJob>,
    ) -> Result<bool, JobError> {
        let mut jobs = self.0.lock().map_err(|_| JobError::StoreUnavailable)?;
        if jobs.get(&id).map(|job| job.status) != expected {
            return Ok(false);
        }
        match next {
            Some(next) => jobs.insert(id, next),
            None => jobs.remove(&id),
        };
        Ok(true)
    }
}

pub struct AudioJobs {
    queue: Arc<dyn QueueProvider>,
    store: Arc<dyn JobStore>,
    renderer: Arc<Mixdown>,
    name: QueueName,
}

impl AudioJobs {
    pub fn new(
        queue: Arc<dyn QueueProvider>,
        store: Arc<dyn JobStore>,
        renderer: Arc<Mixdown>,
        name: QueueName,
    ) -> Self {
        Self {
            queue,
            store,
            renderer,
            name,
        }
    }

    pub async fn enqueue(&self, session: Session, options: Options) -> Result<RenderJob, JobError> {
        let _plan = graph::plan(&session, &options).map_err(JobError::InvalidRender)?;
        for channel in &session.channels {
            for clip in &channel.clips {
                self.renderer
                    .source(&clip.audio_url)
                    .await
                    .map_err(JobError::InvalidRender)?;
            }
        }
        let id = Uuid::new_v4();
        let output_path = self
            .renderer
            .output
            .join(format!("{id}.{}", options.format.extension()));
        let job = RenderJob {
            id,
            status: RenderStatus::Queued,
            queue_name: self.name.as_str().to_owned(),
            output_path,
            format: options.format,
            session,
            options,
            enqueued_at: Utc::now(),
            started_at: None,
            finished_at: None,
            error: None,
        };
        let body = serde_json::to_value(Payload {
            job_id: id,
            session: &job.session,
            options: &job.options,
            output_path: &job.output_path,
            format: job.format,
        })
        .map_err(|_| JobError::Queue(QueueError::InvalidMessage))?;
        let mut message = Message::new(body);
        message.id = Some(id.to_string());
        let queue = self
            .queue
            .queue(self.name.clone())
            .await
            .map_err(JobError::Queue)?;
        if !self.store.transition(id, None, Some(job.clone())).await? {
            return Err(JobError::StoreUnavailable);
        }
        if let Err(error) = queue.send(message).await {
            self.store
                .transition(id, Some(RenderStatus::Queued), None)
                .await?;
            return Err(JobError::Queue(error));
        }
        Ok(job)
    }

    pub async fn status(&self, id: Uuid) -> Result<Option<RenderJob>, JobError> {
        self.store.get(id).await
    }

    pub async fn cancel(&self, id: Uuid) -> Result<Cancellation, JobError> {
        loop {
            let Some(mut job) = self.status(id).await? else {
                return Ok(Cancellation::Missing);
            };
            if job.status.terminal() {
                return Ok(Cancellation::Finished(job.status));
            }
            let expected = job.status;
            job.status = RenderStatus::Cancelled;
            job.finished_at = Some(Utc::now());
            if self
                .store
                .transition(id, Some(expected), Some(job.clone()))
                .await?
            {
                return Ok(Cancellation::Cancelled(Box::new(job)));
            }
        }
    }

    /// Subscribe a worker using the same shared application job store as the producer.
    pub async fn start_worker(
        self: &Arc<Self>,
        options: ReceiveOptions,
    ) -> Result<Subscription, JobError> {
        self.start_worker_with_callback(options, |_| {}).await
    }

    /// Subscribe a worker and invoke `on_complete` with the resulting job state after processing.
    pub async fn start_worker_with_callback<F>(
        self: &Arc<Self>,
        mut options: ReceiveOptions,
        on_complete: F,
    ) -> Result<Subscription, JobError>
    where
        F: Fn(Option<RenderJob>) + Send + Sync + 'static,
    {
        options.visibility_timeout.get_or_insert(
            self.renderer
                .timeout
                .saturating_add(Duration::from_secs(10)),
        );
        let queue = self
            .queue
            .queue(self.name.clone())
            .await
            .map_err(JobError::Queue)?;
        let jobs = self.clone();
        let on_complete = Arc::new(on_complete);
        Ok(subscribe(queue, options, move |delivery| {
            let jobs = jobs.clone();
            let on_complete = on_complete.clone();
            Box::pin(async move {
                let id = delivery
                    .body
                    .get("jobId")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|id| id.parse().ok())
                    .ok_or(QueueError::InvalidMessage)?;
                let finished = jobs
                    .process(id)
                    .await
                    .map_err(|_| QueueError::Unavailable)?;
                on_complete(finished);
                Ok(())
            })
        }))
    }

    pub async fn process(&self, id: Uuid) -> Result<Option<RenderJob>, JobError> {
        let Some(mut job) = self.status(id).await? else {
            return Ok(None);
        };
        if job.status != RenderStatus::Queued || job.queue_name != self.name.as_str() {
            return Ok(Some(job));
        }
        job.status = RenderStatus::Processing;
        job.started_at = Some(Utc::now());
        if !self
            .store
            .transition(id, Some(RenderStatus::Queued), Some(job.clone()))
            .await?
        {
            return self.status(id).await;
        }

        // Derive the destination from the claimed job ID and the configured directory.
        let name = PathBuf::from(format!("{id}.{}", job.format.extension()));
        let output = {
            let cancellation = CancellationToken::new();
            let render = self
                .renderer
                .render(&job.session, &job.options, &name, &cancellation);
            tokio::pin!(render);
            loop {
                tokio::select! {
                    result = &mut render => break result,
                    _ = tokio::time::sleep(Duration::from_millis(250)) => {
                        if self.status(id).await?.is_none_or(|job| job.status == RenderStatus::Cancelled) {
                            cancellation.cancel();
                            break render.await;
                        }
                    }
                }
            }
        };
        job.finished_at = Some(Utc::now());
        match &output {
            Ok(_) => job.status = RenderStatus::Completed,
            Err(error) => {
                job.status = RenderStatus::Failed;
                job.error = Some(error.to_string());
            }
        }
        if self
            .store
            .transition(id, Some(RenderStatus::Processing), Some(job.clone()))
            .await?
        {
            return Ok(Some(job));
        }
        let latest = self.status(id).await?;
        if let Ok(path) = output
            && latest
                .as_ref()
                .is_some_and(|job| job.status == RenderStatus::Cancelled)
        {
            tokio::fs::remove_file(path)
                .await
                .map_err(|_| JobError::InvalidRender(Error::RenderFailed))?;
        }
        Ok(latest)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Payload<'a> {
    job_id: Uuid,
    session: &'a Session,
    options: &'a Options,
    output_path: &'a PathBuf,
    format: Format,
}

fn timestamp<S: Serializer>(value: &DateTime<Utc>, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&value.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn optional_timestamp<S: Serializer>(
    value: &Option<DateTime<Utc>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Some(value) => timestamp(value, serializer),
        None => serializer.serialize_none(),
    }
}
