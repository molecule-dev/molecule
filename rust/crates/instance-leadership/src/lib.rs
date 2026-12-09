//! Dedicated-session instance leadership with bounded retries and demotion.

mod postgres;

pub use postgres::{DEFAULT_LOCK_ID, PostgresLockFactory, PostgresSession};

use std::{
    panic::AssertUnwindSafe,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU8, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use futures_util::FutureExt;
use molecule_api::instance_leadership::{
    InstanceLeadershipProvider, LeaderLockFactory, LeadershipHooks, LeadershipState,
};
use tokio::{runtime::Handle, time::timeout};
use tokio_util::sync::CancellationToken;

const FOLLOWER: u8 = 0;
const LEADER: u8 = 1;
const STOPPED: u8 = 2;

#[derive(Clone, Copy, Debug)]
pub struct Options {
    pub retry_interval: Duration,
    pub shutdown_timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            retry_interval: Duration::from_secs(2),
            shutdown_timeout: Duration::from_secs(30),
        }
    }
}

pub struct Leadership {
    runtime: Handle,
    factory: Arc<dyn LeaderLockFactory>,
    options: Options,
    run: Arc<Run>,
    started: Mutex<bool>,
}

#[derive(Default)]
struct Run {
    state: AtomicU8,
    stopped: CancellationToken,
    finished: CancellationToken,
}

impl Leadership {
    pub fn new(runtime: Handle, factory: Arc<dyn LeaderLockFactory>, options: Options) -> Self {
        Self {
            runtime,
            factory,
            options: Options {
                retry_interval: options
                    .retry_interval
                    .clamp(Duration::from_millis(50), Duration::from_secs(86_400)),
                shutdown_timeout: options
                    .shutdown_timeout
                    .clamp(Duration::from_secs(1), Duration::from_secs(300)),
            },
            run: Arc::default(),
            started: Mutex::default(),
        }
    }
}

#[async_trait]
impl InstanceLeadershipProvider for Leadership {
    fn state(&self) -> LeadershipState {
        match self.run.state.load(Ordering::Acquire) {
            LEADER => LeadershipState::Leader,
            STOPPED => LeadershipState::Stopped,
            _ => LeadershipState::Follower,
        }
    }

    fn acquire(&self, hooks: LeadershipHooks) {
        let mut started = self.started.lock().unwrap_or_else(PoisonError::into_inner);
        if *started || self.run.stopped.is_cancelled() {
            return;
        }
        *started = true;
        let run = Arc::clone(&self.run);
        let factory = Arc::clone(&self.factory);
        let options = self.options;
        let completion = run.finished.clone().drop_guard();
        self.runtime.spawn(async move {
            let _completion = completion;
            supervise(run, factory, hooks, options).await;
        });
    }

    async fn release(&self) {
        self.run.state.store(STOPPED, Ordering::Release);
        self.run.stopped.cancel();
        let started = *self.started.lock().unwrap_or_else(PoisonError::into_inner);
        if started {
            self.run.finished.cancelled().await;
        }
    }
}

impl Drop for Leadership {
    fn drop(&mut self) {
        self.run.state.store(STOPPED, Ordering::Release);
        self.run.stopped.cancel();
    }
}

async fn supervise(
    run: Arc<Run>,
    factory: Arc<dyn LeaderLockFactory>,
    hooks: LeadershipHooks,
    options: Options,
) {
    while !run.stopped.is_cancelled() {
        let session = tokio::select! {
            biased;
            () = run.stopped.cancelled() => break,
            session = factory.open() => session,
        };
        if let Ok(mut session) = session {
            loop {
                let locked = tokio::select! {
                    biased;
                    () = run.stopped.cancelled() => break,
                    result = session.try_lock() => result,
                };
                match locked {
                    Ok(true) => {
                        if run
                            .state
                            .compare_exchange(FOLLOWER, LEADER, Ordering::AcqRel, Ordering::Acquire)
                            .is_ok()
                        {
                            remain_leader(&run, session.as_mut(), &hooks).await;
                            let _ = run.state.compare_exchange(
                                LEADER,
                                FOLLOWER,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            );
                            let _ = timeout(
                                options.shutdown_timeout,
                                AssertUnwindSafe(hooks.lost()).catch_unwind(),
                            )
                            .await;
                        }
                        break;
                    }
                    Ok(false) if wait_for_retry(&run, options.retry_interval).await => {}
                    Ok(false) | Err(_) => break,
                }
            }
            session.release().await;
        }
        if !wait_for_retry(&run, options.retry_interval).await {
            break;
        }
    }
}

async fn remain_leader(
    run: &Run,
    session: &mut dyn molecule_api::instance_leadership::LeaderLockSession,
    hooks: &LeadershipHooks,
) {
    let loss = session.wait_for_loss();
    tokio::pin!(loss);
    let started = tokio::select! {
        biased;
        () = run.stopped.cancelled() => return,
        () = &mut loss => return,
        result = AssertUnwindSafe(hooks.acquired()).catch_unwind() => result,
    };
    if matches!(started, Ok(Ok(()))) {
        tokio::select! {
            () = run.stopped.cancelled() => {},
            () = loss => {},
        }
    }
}

async fn wait_for_retry(run: &Run, retry: Duration) -> bool {
    tokio::select! {
        biased;
        () = run.stopped.cancelled() => false,
        () = tokio::time::sleep(retry) => true,
    }
}
