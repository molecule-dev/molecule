use std::{
    collections::{HashMap, VecDeque},
    fmt,
    num::NonZeroUsize,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU32, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use serde::Serialize;
use tokio::{runtime::Handle, sync::oneshot};
use tokio_util::sync::CancellationToken;

use super::{
    AnimationDocument, AnimationFormat, CanvasAdapter, EncoderAdapter, RenderError, RenderOptions,
    RenderResult, ResolvedRenderOptions, StandardRunner,
};

/// Application-owned renderer used by the in-process queue.
#[async_trait]
pub trait AnimationRunner: Send + Sync {
    async fn run(
        &self,
        document: &AnimationDocument,
        options: &ResolvedRenderOptions,
        cancellation: &CancellationToken,
        progress: &mut (dyn FnMut(f64) + Send),
    ) -> Result<RenderResult, RenderError>;
}

#[async_trait]
impl AnimationRunner for StandardRunner<'_> {
    async fn run(
        &self,
        document: &AnimationDocument,
        options: &ResolvedRenderOptions,
        cancellation: &CancellationToken,
        progress: &mut (dyn FnMut(f64) + Send),
    ) -> Result<RenderResult, RenderError> {
        self.render_resolved(document, options, cancellation, progress)
            .await
    }
}

/// App-scoped defaults for the standard animation renderer.
pub struct RendererConfig {
    pub concurrency: NonZeroUsize,
    pub capacity: NonZeroUsize,
    pub canvas: Option<Arc<dyn CanvasAdapter>>,
    pub encoder: Option<Arc<dyn EncoderAdapter>>,
}

impl Default for RendererConfig {
    fn default() -> Self {
        Self {
            concurrency: NonZeroUsize::MIN,
            capacity: NonZeroUsize::new(64).expect("animation queue capacity is nonzero"),
            canvas: None,
            encoder: None,
        }
    }
}

struct ApplicationRunner {
    canvas: Option<Arc<dyn CanvasAdapter>>,
    encoder: Option<Arc<dyn EncoderAdapter>>,
}

#[async_trait]
impl AnimationRunner for ApplicationRunner {
    async fn run(
        &self,
        document: &AnimationDocument,
        options: &ResolvedRenderOptions,
        cancellation: &CancellationToken,
        progress: &mut (dyn FnMut(f64) + Send),
    ) -> Result<RenderResult, RenderError> {
        StandardRunner {
            canvas: self.canvas.as_deref(),
            encoder: self.encoder.as_deref(),
        }
        .run(document, options, cancellation, progress)
        .await
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RenderJobStatus {
    Queued,
    Rendering,
    Complete,
    Cancelled,
    Failed,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderJobSnapshot {
    pub id: String,
    pub status: RenderJobStatus,
    pub format: AnimationFormat,
    pub total_frames: f64,
    pub frames_rendered: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum JobError {
    DuplicateId,
    RuntimeUnavailable,
    CapacityReached,
    Render(RenderError),
}

impl fmt::Display for JobError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DuplicateId => formatter.write_str("An animation job already uses that id"),
            Self::RuntimeUnavailable => {
                formatter.write_str("animation render runtime is unavailable")
            }
            Self::CapacityReached => {
                formatter.write_str("animation render queue has reached capacity")
            }
            Self::Render(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for JobError {}

type Outcome = Result<Arc<RenderResult>, JobError>;

pub struct RenderJob {
    pub id: String,
    initial: RenderJobSnapshot,
    completion: oneshot::Receiver<Outcome>,
}

impl RenderJob {
    pub fn initial(&self) -> &RenderJobSnapshot {
        &self.initial
    }

    pub async fn done(self) -> Outcome {
        self.completion
            .await
            .unwrap_or(Err(JobError::RuntimeUnavailable))
    }
}

#[derive(Clone)]
pub struct RenderQueue(Arc<Queue>);

impl RenderQueue {
    /// Configure the standard runner for one application, with Lottie available by default.
    pub fn standard(config: RendererConfig) -> Result<Self, JobError> {
        let runner = ApplicationRunner {
            canvas: config.canvas,
            encoder: config.encoder,
        };
        Self::new(Arc::new(runner), config.concurrency, config.capacity)
    }

    /// Use explicit concurrency and retention limits for this application's jobs.
    pub fn new(
        runner: Arc<dyn AnimationRunner>,
        concurrency: NonZeroUsize,
        capacity: NonZeroUsize,
    ) -> Result<Self, JobError> {
        let runtime = Handle::try_current().map_err(|_| JobError::RuntimeUnavailable)?;
        Ok(Self(Arc::new(Queue {
            runner,
            runtime,
            concurrency: concurrency.get(),
            capacity: capacity.get(),
            state: Mutex::new(State::default()),
            counter: AtomicU32::new(0),
        })))
    }

    pub fn submit(
        &self,
        document: AnimationDocument,
        options: RenderOptions,
    ) -> Result<RenderJob, JobError> {
        let options = options
            .resolve(&document)
            .map_err(RenderError::InvalidOptions)
            .map_err(JobError::Render)?;
        let id = options.job_id.clone().unwrap_or_else(|| self.0.id());
        let mut state = self.0.state();
        if state.jobs.contains_key(&id) {
            return Err(JobError::DuplicateId);
        }
        if state.jobs.len() >= self.0.capacity {
            return Err(JobError::CapacityReached);
        }
        let cancellation = CancellationToken::new();
        let (send, completion) = oneshot::channel();
        state.jobs.insert(
            id.clone(),
            Record {
                snapshot: RenderJobSnapshot {
                    id: id.clone(),
                    status: RenderJobStatus::Queued,
                    format: options.format,
                    total_frames: options.total_frames,
                    frames_rendered: 0.0,
                    content_type: None,
                    extension: None,
                    error: None,
                },
                send: Some(send),
                result: None,
                cancellation: cancellation.clone(),
                in_flight: false,
            },
        );
        state.pending.push_back(Task {
            id: id.clone(),
            document,
            options,
            cancellation,
        });
        self.0.dispatch(&mut state);
        let initial = state
            .jobs
            .get(&id)
            .expect("the submitted job is retained")
            .snapshot
            .clone();
        Ok(RenderJob {
            id,
            initial,
            completion,
        })
    }

    pub fn snapshot(&self, id: &str) -> Option<RenderJobSnapshot> {
        self.0.state().jobs.get(id).map(|job| job.snapshot.clone())
    }

    pub fn result(&self, id: &str) -> Option<Arc<RenderResult>> {
        self.0.state().jobs.get(id)?.result.clone()
    }

    pub fn cancel(&self, id: &str) -> bool {
        self.cancel_status(id) == Cancellation::Cancelled
    }

    pub(super) fn cancel_status(&self, id: &str) -> Cancellation {
        let mut state = self.0.state();
        let Some(job) = state.jobs.get_mut(id) else {
            return Cancellation::Missing;
        };
        if job.snapshot.status.is_terminal() {
            return Cancellation::Finished;
        }
        job.snapshot.status = RenderJobStatus::Cancelled;
        job.cancellation.cancel();
        job.finish(Err(JobError::Render(RenderError::Cancelled)));
        state.pending.retain(|task| task.id != id);
        Cancellation::Cancelled
    }

    pub(super) fn response_state(
        &self,
        id: &str,
    ) -> Option<(RenderJobSnapshot, Option<Arc<RenderResult>>)> {
        let state = self.0.state();
        let job = state.jobs.get(id)?;
        Some((job.snapshot.clone(), job.result.clone()))
    }

    /// Release a retained result or error after the application has consumed it.
    pub fn forget(&self, id: &str) -> bool {
        let mut state = self.0.state();
        if !state
            .jobs
            .get(id)
            .is_some_and(|job| job.snapshot.status.is_terminal() && !job.in_flight)
        {
            return false;
        }
        state.jobs.remove(id).is_some()
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum Cancellation {
    Missing,
    Finished,
    Cancelled,
}

struct Queue {
    runner: Arc<dyn AnimationRunner>,
    runtime: Handle,
    concurrency: usize,
    capacity: usize,
    state: Mutex<State>,
    counter: AtomicU32,
}

#[derive(Default)]
struct State {
    jobs: HashMap<String, Record>,
    pending: VecDeque<Task>,
    running: usize,
}

struct Task {
    id: String,
    document: AnimationDocument,
    options: ResolvedRenderOptions,
    cancellation: CancellationToken,
}

struct Record {
    snapshot: RenderJobSnapshot,
    cancellation: CancellationToken,
    send: Option<oneshot::Sender<Outcome>>,
    result: Option<Arc<RenderResult>>,
    in_flight: bool,
}

impl RenderJobStatus {
    fn is_terminal(self) -> bool {
        matches!(self, Self::Complete | Self::Cancelled | Self::Failed)
    }
}

impl Record {
    fn finish(&mut self, outcome: Outcome) {
        if let Some(send) = self.send.take() {
            let _ = send.send(outcome);
        }
    }
}

impl Queue {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn id(&self) -> String {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let next = self.counter.fetch_add(1, Ordering::Relaxed).wrapping_add(1) % 1_000_000;
        format!("anim-{now}-{next}")
    }

    fn dispatch(self: &Arc<Self>, state: &mut State) {
        while state.running < self.concurrency {
            let Some(task) = state.pending.pop_front() else {
                break;
            };
            if let Some(job) = state.jobs.get_mut(&task.id) {
                job.snapshot.status = RenderJobStatus::Rendering;
                job.in_flight = true;
            }
            state.running += 1;
            let queue = self.clone();
            let worker_queue = self.clone();
            let id = task.id.clone();
            let worker = self
                .runtime
                .spawn(async move { worker_queue.run(task).await });
            self.runtime.spawn(async move {
                let outcome = worker.await.unwrap_or(Err(JobError::RuntimeUnavailable));
                queue.finish(&id, outcome);
            });
        }
    }

    async fn run(self: &Arc<Self>, task: Task) -> Outcome {
        let mut progress = |frame| {
            let mut state = self.state();
            if let Some(job) = state.jobs.get_mut(&task.id)
                && job.snapshot.status == RenderJobStatus::Rendering
                && !task.cancellation.is_cancelled()
            {
                job.snapshot.frames_rendered = frame;
            }
        };
        self.runner
            .run(
                &task.document,
                &task.options,
                &task.cancellation,
                &mut progress,
            )
            .await
            .map(Arc::new)
            .map_err(JobError::Render)
    }

    fn finish(self: &Arc<Self>, id: &str, outcome: Outcome) {
        let mut state = self.state();
        state.running -= 1;
        if let Some(job) = state.jobs.get_mut(id) {
            job.in_flight = false;
            if job.snapshot.status != RenderJobStatus::Rendering {
                self.dispatch(&mut state);
                return;
            }
            match &outcome {
                Ok(result) => {
                    job.snapshot.status = RenderJobStatus::Complete;
                    job.snapshot.frames_rendered = job.snapshot.total_frames;
                    job.snapshot.content_type = Some(result.content_type);
                    job.snapshot.extension = Some(result.extension);
                    job.result = Some(result.clone());
                }
                Err(error) => {
                    job.snapshot.status = RenderJobStatus::Failed;
                    job.snapshot.error = Some(error.to_string());
                }
            }
            job.finish(outcome);
        }
        self.dispatch(&mut state);
    }
}
