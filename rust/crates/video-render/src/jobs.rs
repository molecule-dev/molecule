//! Queue delivery and conditional job-state transitions for video renders.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::queue::{
    Message as QueueMessage, QueueError, QueueName, QueueProvider, ReceiveOptions, Subscription,
    subscribe,
};
use serde::{Deserialize, Serialize, Serializer};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{Error, LocalRenderer, Message, Options, Timeline, VideoRenderer, build_ffmpeg_args};

pub const DEFAULT_QUEUE_NAME: &str = "video-render";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Queued,
    Rendering,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub status: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_instant"
    )]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_instant"
    )]
    pub finished_at: Option<DateTime<Utc>>,
}

fn serialize_instant<S: Serializer>(
    value: &Option<DateTime<Utc>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    value
        .map(|at| at.to_rfc3339_opts(SecondsFormat::Millis, true))
        .serialize(serializer)
}

impl Status {
    fn new(status: State) -> Self {
        Self {
            status,
            progress: None,
            output_url: None,
            error: None,
            started_at: None,
            finished_at: None,
        }
    }

    fn failure(reason: &str) -> Self {
        Self {
            error: Some(reason.into()),
            ..Self::new(State::Failed)
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub job_id: String,
    pub status: State,
    pub queue_name: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum JobError {
    InvalidId,
    AlreadyExists,
    InvalidRender(Error),
    QueueUnavailable,
    StoreUnavailable,
}

impl std::fmt::Display for JobError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidId => formatter.write_str("jobId must be a non-empty string"),
            Self::AlreadyExists => formatter.write_str("video render job already exists"),
            Self::InvalidRender(error) => error.fmt(formatter),
            Self::QueueUnavailable => formatter.write_str("video render queue is unavailable"),
            Self::StoreUnavailable => {
                formatter.write_str("video render status store is unavailable")
            }
        }
    }
}

impl std::error::Error for JobError {}

#[async_trait]
pub trait JobStore: Send + Sync {
    async fn get(&self, job_id: &str) -> Result<Option<Status>, JobError>;

    /// Atomically apply a status if the current state matches, including absence.
    async fn transition(
        &self,
        job_id: &str,
        expected: Option<State>,
        next: Status,
    ) -> Result<bool, JobError>;

    /// Removes a job record (used to roll back an initial status when enqueueing fails).
    async fn delete(&self, _job_id: &str) -> Result<(), JobError> {
        Ok(())
    }
}

#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<String, Status>>);

#[async_trait]
impl JobStore for MemoryStore {
    async fn get(&self, job_id: &str) -> Result<Option<Status>, JobError> {
        let statuses = self.0.lock().map_err(|_| JobError::StoreUnavailable)?;
        Ok(statuses.get(job_id).cloned())
    }

    async fn transition(
        &self,
        job_id: &str,
        expected: Option<State>,
        next: Status,
    ) -> Result<bool, JobError> {
        let mut statuses = self.0.lock().map_err(|_| JobError::StoreUnavailable)?;
        if statuses.get(job_id).map(|current| current.status) != expected {
            return Ok(false);
        }
        statuses.insert(job_id.to_owned(), next);
        Ok(true)
    }

    async fn delete(&self, job_id: &str) -> Result<(), JobError> {
        let mut statuses = self.0.lock().map_err(|_| JobError::StoreUnavailable)?;
        statuses.remove(job_id);
        Ok(())
    }
}

fn job_id(id: &str) -> Result<(), JobError> {
    if id.is_empty() || id.len() > 255 || id.chars().any(char::is_control) {
        return Err(JobError::InvalidId);
    }
    Ok(())
}

pub fn generate_job_id() -> String {
    format!("vrj_{:016x}", Uuid::new_v4().as_u128() >> 64)
}

/// Enqueue one validated render envelope and publish its initial status first.
pub async fn render_video(
    queue: &dyn QueueProvider,
    store: &dyn JobStore,
    timeline: Timeline,
    mut options: Options,
) -> Result<Job, JobError> {
    let id = options.job_id.clone().unwrap_or_else(generate_job_id);
    job_id(&id)?;
    let name = options.queue_name.as_deref().unwrap_or(DEFAULT_QUEUE_NAME);
    let queue_name = QueueName::new(name).map_err(|_| JobError::QueueUnavailable)?;
    options.queue_name = Some(queue_name.as_str().into());
    options.job_id = Some(id.clone());
    options.codec = Some(
        options
            .codec
            .unwrap_or_else(|| options.format.default_codec()),
    );
    let envelope = Message {
        job_id: id.clone(),
        timeline,
        options,
    };
    build_ffmpeg_args(&envelope).map_err(JobError::InvalidRender)?;
    let mut payload = QueueMessage::new(
        serde_json::to_value(&envelope)
            .map_err(|_| JobError::InvalidRender(Error::Invalid("job")))?,
    );
    payload.id = Some(id.clone());
    let active = queue
        .queue(queue_name.clone())
        .await
        .map_err(|_| JobError::QueueUnavailable)?;
    if !store
        .transition(&id, None, Status::new(State::Queued))
        .await?
    {
        return Err(JobError::AlreadyExists);
    }
    if active.send(payload).await.is_err() {
        store.delete(&id).await?;
        return Err(JobError::QueueUnavailable);
    }
    Ok(Job {
        job_id: id,
        status: State::Queued,
        queue_name: queue_name.as_str().into(),
    })
}

pub async fn get_render_status(store: &dyn JobStore, id: &str) -> Result<Status, JobError> {
    job_id(id)?;
    Ok(store
        .get(id)
        .await?
        .unwrap_or_else(|| Status::failure("Unknown jobId")))
}

pub async fn cancel_render(store: &dyn JobStore, id: &str) -> Result<Status, JobError> {
    job_id(id)?;
    loop {
        let Some(mut cancelled) = store.get(id).await? else {
            return Ok(Status::failure("Unknown jobId"));
        };
        if matches!(
            cancelled.status,
            State::Cancelled | State::Completed | State::Failed
        ) {
            return Ok(cancelled);
        }
        let expected = Some(cancelled.status);
        cancelled.status = State::Cancelled;
        cancelled.finished_at = Some(Utc::now());
        if store.transition(id, expected, cancelled.clone()).await? {
            return Ok(cancelled);
        }
    }
}

/// Start one local renderer consuming the default queue until the handle is closed.
pub async fn start_worker(
    provider: &dyn QueueProvider,
    store: Arc<dyn JobStore>,
    renderer: Arc<LocalRenderer>,
) -> Result<Subscription, QueueError> {
    start_worker_on(provider, DEFAULT_QUEUE_NAME, store, renderer).await
}

/// Start one renderer consuming a named queue until the handle is closed.
pub async fn start_worker_on(
    provider: &dyn QueueProvider,
    queue_name: &str,
    store: Arc<dyn JobStore>,
    renderer: Arc<dyn VideoRenderer>,
) -> Result<Subscription, QueueError> {
    let queue = provider.queue(QueueName::new(queue_name)?).await?;
    let options = ReceiveOptions {
        max_messages: 1,
        ..ReceiveOptions::default()
    };
    Ok(subscribe(queue, options, move |delivery| {
        let store = store.clone();
        let renderer = renderer.clone();
        Box::pin(async move {
            let Ok(message) = serde_json::from_value(delivery.body.clone()) else {
                return Ok(());
            };
            match process_render_job(store.as_ref(), renderer.as_ref(), &message).await {
                Ok(_) | Err(JobError::InvalidId | JobError::InvalidRender(_)) => Ok(()),
                Err(_) => Err(QueueError::Unavailable),
            }
        })
    }))
}

/// Process one queue delivery. Other consumers cannot claim the same job concurrently.
pub async fn process_render_job<R: VideoRenderer + ?Sized>(
    store: &dyn JobStore,
    renderer: &R,
    message: &Message,
) -> Result<Status, JobError> {
    let id = &message.job_id;
    job_id(id)?;
    let started = Utc::now();
    let mut rendering = Status::new(State::Rendering);
    rendering.started_at = Some(started);
    rendering.progress = Some(0.0);
    let claimed = store
        .transition(id, Some(State::Queued), rendering.clone())
        .await?
        || store.transition(id, None, rendering.clone()).await?;
    if !claimed {
        return get_render_status(store, id).await;
    }
    let cancellation = CancellationToken::new();
    let (progress, mut incoming) = watch::channel(0.0);
    let render = renderer.render_with_progress(message, &cancellation, Some(&progress));
    tokio::pin!(render);
    let mut check = tokio::time::interval(Duration::from_millis(250));
    let output: Result<PathBuf, Error> = loop {
        tokio::select! {
            result = &mut render => break result,
            Ok(()) = incoming.changed() => {
                rendering.progress = Some(*incoming.borrow_and_update());
                store.transition(id, Some(State::Rendering), rendering.clone()).await?;
            }
            _ = check.tick() => {
                if get_render_status(store, id).await?.status == State::Cancelled {
                    cancellation.cancel();
                    break render.await;
                }
            }
        }
    };
    let mut state = match &output {
        Ok(path) => Status {
            progress: Some(1.0),
            output_url: Some(path.to_string_lossy().into_owned()),
            ..Status::new(State::Completed)
        },
        Err(error) => Status {
            progress: rendering.progress,
            ..Status::failure(&error.to_string())
        },
    };
    state.started_at = Some(started);
    state.finished_at = Some(Utc::now());
    if store
        .transition(id, Some(State::Rendering), state.clone())
        .await?
    {
        return Ok(state);
    }
    let current = get_render_status(store, id).await?;
    if let (State::Cancelled, Ok(path)) = (current.status, output) {
        tokio::fs::remove_file(path)
            .await
            .map_err(|_| JobError::InvalidRender(Error::BadOutput))?;
    }
    Ok(current)
}
