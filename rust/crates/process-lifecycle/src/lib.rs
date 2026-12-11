//! A Tokio-backed lifecycle with bounded callbacks and safe request draining.

pub use molecule_api::process_lifecycle::{mount, mount_with_draining_headers};

use std::{
    future::Future,
    io,
    num::NonZeroUsize,
    panic::AssertUnwindSafe,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use async_trait::async_trait;
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared, join_all},
};
use indexmap::IndexMap;
use molecule_api::process_lifecycle::{
    Check, CheckReport, Hook, HookReport, LivenessReport, Phase, ProcessLifecycle, ReadinessReport,
    RequestGuard, ShutdownReport, Unregister, WarmupReport,
};
use tokio::{
    net::TcpListener,
    sync::Notify,
    time::{sleep, timeout},
};

/// Serve an application using the same provider installed in its health routes.
/// Drain hooks run before routing is given time to observe the 503 readiness response.
pub async fn serve(
    listener: TcpListener,
    app: axum::Router,
    lifecycle: Arc<dyn ProcessLifecycle>,
    shutdown: impl Future<Output = Option<Arc<str>>> + Send + 'static,
    flip_wait: Duration,
) -> io::Result<ShutdownReport> {
    lifecycle.mark_ready();
    let draining = lifecycle.clone();
    molecule_api::server::serve(listener, app, async move {
        let reason = shutdown.await;
        draining.start_draining(reason.clone());
        draining.run_drain_hooks(reason).await;
        sleep(flip_wait).await;
    })
    .await?;
    Ok(lifecycle.run_shutdown_hooks(None).await)
}

#[derive(Clone, Copy, Debug)]
pub struct Options {
    pub check_timeout: Duration,
    pub hook_timeout: Duration,
    pub warmup_timeout: Duration,
    pub consecutive_ready_passes: NonZeroUsize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            check_timeout: Duration::from_secs(2),
            hook_timeout: Duration::from_secs(10),
            warmup_timeout: Duration::from_secs(45),
            consecutive_ready_passes: NonZeroUsize::new(2).expect("two readiness passes"),
        }
    }
}

pub struct Lifecycle {
    options: Options,
    started: Instant,
    state: Arc<Mutex<State>>,
    requests: Arc<Requests>,
    readiness: Registrations<Check>,
    liveness: Registrations<Check>,
    warmup: Registrations<Hook>,
    drain: Registrations<Hook>,
    shutdown: Registrations<Hook>,
    warmup_pass: Pass<WarmupReport>,
    drain_pass: Pass<Vec<HookReport>>,
    shutdown_pass: Pass<ShutdownReport>,
}

#[derive(Default)]
struct State {
    phase: Phase,
    warm: bool,
    passing: usize,
    reason: Option<Arc<str>>,
}

#[derive(Default)]
struct Requests {
    count: AtomicUsize,
    idle: Notify,
}

struct Registrations<T>(Arc<Mutex<IndexMap<String, Arc<T>>>>);

impl<T> Default for Registrations<T> {
    fn default() -> Self {
        Self(Arc::default())
    }
}

impl<T: Send + Sync + 'static> Registrations<T> {
    fn register(&self, name: String, item: T, move_to_end: bool) -> Unregister {
        let item = Arc::new(item);
        let mut entries = self.0.lock().expect("lifecycle registrations");
        if move_to_end {
            entries.shift_remove(&name);
        }
        entries.insert(name.clone(), item.clone());
        let entries = Arc::downgrade(&self.0);
        Box::new(move || {
            if let Some(entries) = entries.upgrade() {
                let mut entries = entries.lock().expect("lifecycle registrations");
                if entries
                    .get(&name)
                    .is_some_and(|entry| Arc::ptr_eq(entry, &item))
                {
                    entries.shift_remove(&name);
                }
            }
        })
    }

    fn snapshot(&self) -> Vec<Arc<T>> {
        self.0
            .lock()
            .expect("lifecycle registrations")
            .values()
            .cloned()
            .collect()
    }
}

type Pass<T> = OnceLock<Shared<BoxFuture<'static, T>>>;

fn start_pass<T: Clone + Send + Sync + 'static>(
    pass: &Pass<T>,
    start: impl FnOnce() -> BoxFuture<'static, T>,
) -> Shared<BoxFuture<'static, T>> {
    pass.get_or_init(|| {
        let result = start().shared();
        tokio::spawn(result.clone());
        result
    })
    .clone()
}

impl Lifecycle {
    pub fn new(options: Options) -> Self {
        Self {
            options,
            started: Instant::now(),
            state: Arc::default(),
            requests: Arc::default(),
            readiness: Registrations::default(),
            liveness: Registrations::default(),
            warmup: Registrations::default(),
            drain: Registrations::default(),
            shutdown: Registrations::default(),
            warmup_pass: OnceLock::new(),
            drain_pass: OnceLock::new(),
            shutdown_pass: OnceLock::new(),
        }
    }

    fn start_warmup(&self) -> Shared<BoxFuture<'static, WarmupReport>> {
        start_pass(&self.warmup_pass, || {
            let steps = self.warmup.snapshot();
            let limit = self.options.warmup_timeout;
            let state = self.state.clone();
            async move {
                let started = Instant::now();
                let steps =
                    join_all(steps.into_iter().map(|step| run_hook(step, limit, None))).await;
                state.lock().expect("lifecycle state").warm = true;
                WarmupReport {
                    ok: steps.iter().all(|step| step.ok),
                    duration_ms: elapsed_ms(started),
                    steps,
                }
            }
            .boxed()
        })
    }
}

impl Default for Lifecycle {
    fn default() -> Self {
        Self::new(Options::default())
    }
}

#[async_trait]
impl ProcessLifecycle for Lifecycle {
    fn phase(&self) -> Phase {
        self.state.lock().expect("lifecycle state").phase
    }

    fn mark_ready(&self) {
        {
            let mut state = self.state.lock().expect("lifecycle state");
            if state.phase == Phase::Starting {
                state.phase = Phase::Ready;
            }
        }
        drop(self.start_warmup());
    }

    fn start_draining(&self, reason: Option<Arc<str>>) {
        let mut state = self.state.lock().expect("lifecycle state");
        if state.phase != Phase::Stopped {
            state.phase = Phase::Draining;
            if reason.is_some() {
                state.reason = reason;
            }
        }
    }

    fn begin_request(&self) -> RequestGuard {
        let requests = self.requests.clone();
        requests.count.fetch_add(1, Ordering::SeqCst);
        RequestGuard::new(move || {
            if requests.count.fetch_sub(1, Ordering::SeqCst) == 1 {
                requests.idle.notify_waiters();
            }
        })
    }

    fn in_flight_requests(&self) -> usize {
        self.requests.count.load(Ordering::SeqCst)
    }

    fn is_warm(&self) -> bool {
        self.state.lock().expect("lifecycle state").warm
    }

    fn register_readiness_check(&self, check: Check) -> Unregister {
        self.readiness.register(check.name.clone(), check, false)
    }

    fn register_liveness_check(&self, check: Check) -> Unregister {
        self.liveness.register(check.name.clone(), check, false)
    }

    fn register_warmup_step(&self, step: Hook) -> Unregister {
        self.warmup.register(step.name.clone(), step, false)
    }

    fn register_drain_hook(&self, hook: Hook) -> Unregister {
        self.drain.register(hook.name.clone(), hook, true)
    }

    fn register_shutdown_hook(&self, hook: Hook) -> Unregister {
        self.shutdown.register(hook.name.clone(), hook, true)
    }

    async fn wait_for_requests_to_drain(&self, limit: Duration) -> bool {
        timeout(limit, async {
            loop {
                let idle = self.requests.idle.notified();
                tokio::pin!(idle);
                idle.as_mut().enable();
                if self.in_flight_requests() == 0 {
                    return;
                }
                idle.await;
            }
        })
        .await
        .is_ok()
    }

    async fn readiness(&self) -> ReadinessReport {
        let mut checks = if self.phase().is_draining() {
            Vec::new()
        } else {
            run_checks(self.readiness.snapshot(), self.options.check_timeout).await
        };
        let mut state = self.state.lock().expect("lifecycle state");
        let draining = state.phase.is_draining();
        if draining {
            checks.clear();
        }
        state.passing = if state.phase == Phase::Ready && state.warm && critical_passed(&checks) {
            state.passing.saturating_add(1)
        } else {
            0
        };
        ReadinessReport {
            ready: state.passing >= self.options.consecutive_ready_passes.get(),
            state: state.phase,
            draining,
            warm: state.warm,
            in_flight_requests: self.in_flight_requests(),
            checks,
        }
    }

    async fn liveness(&self) -> LivenessReport {
        let checks = run_checks(self.liveness.snapshot(), self.options.check_timeout).await;
        let state = self.phase();
        LivenessReport {
            live: state != Phase::Stopped && critical_passed(&checks),
            state,
            uptime_ms: elapsed_ms(self.started),
            checks,
        }
    }

    async fn run_warmup(&self) -> WarmupReport {
        self.start_warmup().await
    }

    async fn run_drain_hooks(&self, reason: Option<Arc<str>>) -> Vec<HookReport> {
        start_pass(&self.drain_pass, || {
            let mut hooks = self.drain.snapshot();
            hooks.sort_by_key(|hook| hook.order);
            let reason =
                reason.or_else(|| self.state.lock().expect("lifecycle state").reason.clone());
            run_hooks(hooks, self.options.hook_timeout, reason).boxed()
        })
        .await
    }

    async fn run_shutdown_hooks(&self, reason: Option<Arc<str>>) -> ShutdownReport {
        start_pass(&self.shutdown_pass, || {
            self.start_draining(reason);
            let in_flight_at_start = self.in_flight_requests();
            let mut hooks = self.shutdown.snapshot();
            hooks.sort_by_key(|hook| hook.order);
            let limit = self.options.hook_timeout;
            let state = self.state.clone();
            let reason = state.lock().expect("lifecycle state").reason.clone();
            async move {
                let started = Instant::now();
                let hooks = run_hooks(hooks, limit, reason).await;
                let mut state = state.lock().expect("lifecycle state");
                state.phase = Phase::Stopped;
                ShutdownReport {
                    state: state.phase,
                    reason: state.reason.as_deref().map(str::to_owned),
                    duration_ms: elapsed_ms(started),
                    in_flight_at_start,
                    hooks,
                }
            }
            .boxed()
        })
        .await
    }
}

fn critical_passed(reports: &[CheckReport]) -> bool {
    reports.iter().all(|report| report.ok || !report.critical)
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

enum Callback<T> {
    Completed(T),
    TimedOut,
    Panicked,
}

async fn run_bounded<T>(limit: Duration, callback: impl Future<Output = T>) -> Callback<T> {
    match timeout(limit, AssertUnwindSafe(callback).catch_unwind()).await {
        Ok(Ok(result)) => Callback::Completed(result),
        Ok(Err(_)) => Callback::Panicked,
        Err(_) => Callback::TimedOut,
    }
}

async fn run_checks(checks: Vec<Arc<Check>>, limit: Duration) -> Vec<CheckReport> {
    join_all(checks.into_iter().map(|check| async move {
        let started = Instant::now();
        let limit = check.timeout.unwrap_or(limit);
        let outcome = run_bounded(limit, async { (check.run)().await }).await;
        let (ok, detail, timed_out) = match outcome {
            Callback::Completed(value) => (value.ok, value.detail, None),
            Callback::TimedOut => (false, Some(timeout_details(limit)), Some(true)),
            Callback::Panicked => (false, Some("check panicked".to_owned()), None),
        };
        CheckReport {
            name: check.name.clone(),
            ok,
            critical: check.critical,
            duration_ms: elapsed_ms(started),
            detail,
            timed_out,
        }
    }))
    .await
}

async fn run_hooks(
    hooks: Vec<Arc<Hook>>,
    limit: Duration,
    reason: Option<Arc<str>>,
) -> Vec<HookReport> {
    let mut reports = Vec::with_capacity(hooks.len());
    for hook in hooks {
        reports.push(run_hook(hook, limit, reason.clone()).await);
    }
    reports
}

async fn run_hook(hook: Arc<Hook>, limit: Duration, reason: Option<Arc<str>>) -> HookReport {
    let started = Instant::now();
    let limit = hook.timeout.unwrap_or(limit);
    let outcome = run_bounded(limit, async { (hook.run)(reason).await }).await;
    let (error, timed_out) = match outcome {
        Callback::Completed(result) => (result.err(), None),
        Callback::TimedOut => (Some(timeout_details(limit)), Some(true)),
        Callback::Panicked => (Some("hook panicked".to_owned()), None),
    };
    HookReport {
        name: hook.name.clone(),
        ok: error.is_none(),
        duration_ms: elapsed_ms(started),
        error,
        timed_out,
    }
}

fn timeout_details(limit: Duration) -> String {
    format!("timed out after {}ms", limit.as_millis())
}
