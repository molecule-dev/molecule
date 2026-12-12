use std::{
    fmt,
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::{
    sync::oneshot,
    time::{Instant, sleep_until, timeout_at},
};

use crate::lock;

pub type Pending<T, E> = (
    oneshot::Sender<Result<T, E>>,
    oneshot::Receiver<Result<T, E>>,
);

pub fn deferred<T, E>() -> Pending<T, E> {
    oneshot::channel()
}

pub async fn expect_error<T, E>(call: impl Future<Output = Result<T, E>>) -> E {
    match call.await {
        Ok(_) => panic!("expected the operation to fail"),
        Err(error) => error,
    }
}

/// Yield to the test runtime until the requested delay has elapsed.
pub async fn wait(duration: Duration) {
    tokio::time::sleep(duration).await;
}

#[derive(Clone, Copy, Debug)]
pub struct WaitOptions {
    pub timeout: Duration,
    pub poll_interval: Duration,
}

impl Default for WaitOptions {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(5),
            poll_interval: Duration::from_millis(100),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WaitTimeout;

impl fmt::Display for WaitTimeout {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("test condition did not become true by the deadline")
    }
}

impl std::error::Error for WaitTimeout {}

pub async fn wait_for<F>(
    mut condition: impl FnMut() -> F,
    options: WaitOptions,
) -> Result<(), WaitTimeout>
where
    F: Future<Output = bool>,
{
    let deadline = Instant::now()
        .checked_add(options.timeout)
        .ok_or(WaitTimeout)?;
    let pause = options.poll_interval.max(Duration::from_millis(1));
    loop {
        if timeout_at(deadline, condition())
            .await
            .map_err(|_| WaitTimeout)?
        {
            return Ok(());
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(WaitTimeout);
        }
        sleep_until(now + pause.min(deadline - now)).await;
    }
}

#[derive(Clone)]
pub struct SpyCall<A, R> {
    pub arguments: A,
    pub returned: Option<R>,
}

type RecordedCall<A, R> = Arc<Mutex<SpyCall<A, R>>>;

pub struct Spy<A, R, F> {
    implementation: F,
    calls: Mutex<Vec<RecordedCall<A, R>>>,
}

impl<A: Clone, R: Clone, F: Fn(A) -> R> Spy<A, R, F> {
    pub fn new(implementation: F) -> Self {
        Self {
            implementation,
            calls: Mutex::default(),
        }
    }

    pub fn call(&self, arguments: A) -> R {
        let call = Arc::new(Mutex::new(SpyCall {
            arguments: arguments.clone(),
            returned: None,
        }));
        lock(&self.calls).push(Arc::clone(&call));
        let result = (self.implementation)(arguments);
        lock(&call).returned = Some(result.clone());
        result
    }

    pub fn calls(&self) -> Vec<SpyCall<A, R>> {
        lock(&self.calls)
            .iter()
            .map(|call| lock(call).clone())
            .collect()
    }

    pub fn call_count(&self) -> usize {
        lock(&self.calls).len()
    }

    pub fn reset(&self) {
        lock(&self.calls).clear();
    }
}
