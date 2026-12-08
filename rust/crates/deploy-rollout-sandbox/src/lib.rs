//! Ownership-scoped deployment rollouts over the application's sandbox launch recipe.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use http::{Method, Request};
use molecule_api::{
    deploy_rollout::{Fault, Instance, InstanceProvider},
    http::{HttpClient, HttpError},
};
use molecule_api_http::{Fetch, ai_transport::secure_endpoint};
use tokio::time::{Instant, sleep, timeout};
use url::Url;

pub const DEFAULT_READINESS_TIMEOUT: Duration = Duration::from_secs(120);
pub const DEFAULT_READINESS_POLL: Duration = Duration::from_secs(2);
const DEFAULT_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug)]
pub struct Config {
    pub readiness_timeout: Duration,
    pub readiness_poll: Duration,
    pub probe_timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            readiness_timeout: DEFAULT_READINESS_TIMEOUT,
            readiness_poll: DEFAULT_READINESS_POLL,
            probe_timeout: DEFAULT_PROBE_TIMEOUT,
        }
    }
}

#[async_trait]
pub trait Lifecycle: Send + Sync {
    fn name(&self) -> &str;
    fn allows_upstream(&self, url: &Url) -> bool;

    async fn list(&self) -> Result<Vec<Instance>, Fault> {
        Err(Fault::Unsupported)
    }

    async fn launch(&self, index: usize) -> Result<Instance, Fault>;
    async fn join(&self, instance: &Instance) -> Result<(), Fault>;
    async fn leave(&self, instance: &Instance) -> Result<(), Fault>;
    async fn drain(&self, instance: &Instance, budget: Duration) -> Result<(), Fault>;
    async fn destroy(&self, instance: &Instance) -> Result<(), Fault>;
}

#[async_trait]
pub trait Readiness: Send + Sync {
    async fn probe(&self, instance: &Instance) -> Result<bool, Fault>;

    async fn wait_ready(&self, _instance: &Instance, _budget: Duration) -> Result<bool, Fault> {
        Err(Fault::Unsupported)
    }
}

pub struct SandboxRollout {
    name: String,
    host: Arc<dyn Lifecycle>,
    readiness: Option<Arc<dyn Readiness>>,
    http: Fetch,
    config: Config,
}

impl SandboxRollout {
    pub fn new(host: Arc<dyn Lifecycle>, config: Config) -> Result<Self, Fault> {
        if config.probe_timeout.is_zero()
            || config.readiness_poll.is_zero()
            || config.readiness_timeout.is_zero()
        {
            return Err(Fault::Rejected(400));
        }
        let http = Fetch::new(config.probe_timeout).map_err(fault)?;
        Ok(Self {
            name: format!("sandbox:{}", host.name()),
            host,
            readiness: None,
            http,
            config,
        })
    }

    pub fn with_readiness(mut self, readiness: Arc<dyn Readiness>) -> Self {
        self.readiness = Some(readiness);
        self
    }

    fn upstream(&self, instance: &Instance) -> Result<Url, Fault> {
        if instance.id.is_empty() {
            return Err(Fault::Rejected(400));
        }
        let url = instance
            .upstream_url
            .as_deref()
            .and_then(|url| Url::parse(url).ok())
            .ok_or(Fault::Rejected(400))?;
        if !secure_endpoint(&url) || url.query().is_some() || !self.host.allows_upstream(&url) {
            return Err(Fault::Rejected(403));
        }
        Ok(url)
    }

    async fn health(&self, base: &Url, path: &[&str]) -> Result<bool, HttpError> {
        let mut address = base.clone();
        address
            .path_segments_mut()
            .map_err(|_| HttpError::InvalidRequest)?
            .pop_if_empty()
            .extend(path);
        let request = Request::builder()
            .method(Method::GET)
            .uri(address.as_str())
            .body(Vec::new())
            .map_err(|_| HttpError::InvalidRequest)?;
        self.http
            .request(request, Some(self.config.probe_timeout))
            .await
            .map(|reply| reply.status().is_success())
    }
}

#[async_trait]
impl InstanceProvider for SandboxRollout {
    fn name(&self) -> Option<&str> {
        Some(&self.name)
    }

    async fn list(&self) -> Result<Vec<Instance>, Fault> {
        let candidates = self.host.list().await?;
        for candidate in &candidates {
            self.upstream(candidate)?;
        }
        Ok(candidates)
    }

    async fn create(&self, index: usize) -> Result<Instance, Fault> {
        let instance = self.host.launch(index).await?;
        if let Err(fault) = self.upstream(&instance) {
            self.host.destroy(&instance).await?;
            return Err(fault);
        }
        Ok(instance)
    }

    async fn wait_ready(&self, instance: &Instance, budget: Duration) -> Result<bool, Fault> {
        self.upstream(instance)?;
        let budget = budget.min(self.config.readiness_timeout);
        if let Some(readiness) = &self.readiness {
            match timeout(budget, readiness.wait_ready(instance, budget)).await {
                Ok(Err(Fault::Unsupported)) => {}
                Ok(result) => return result,
                Err(_) => return Ok(false),
            }
        }

        let start = Instant::now();
        loop {
            let remaining = budget.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                return Ok(false);
            }
            if matches!(
                timeout(remaining, self.is_serving(instance)).await,
                Ok(Ok(true))
            ) {
                return Ok(true);
            }
            sleep(
                self.config
                    .readiness_poll
                    .min(budget.saturating_sub(start.elapsed())),
            )
            .await;
        }
    }

    async fn is_serving(&self, instance: &Instance) -> Result<bool, Fault> {
        let origin = self.upstream(instance)?;
        if let Some(readiness) = &self.readiness {
            return readiness.probe(instance).await;
        }
        let result = self.health(&origin, &["health", "ready"]).await;
        let serving = match result {
            Ok(serving) => serving,
            Err(HttpError::Rejected(404 | 405)) => {
                self.health(&origin, &["health"]).await.unwrap_or(false)
            }
            Err(_) => false,
        };
        Ok(serving)
    }

    async fn join(&self, instance: &Instance) -> Result<(), Fault> {
        self.upstream(instance)?;
        self.host.join(instance).await
    }

    async fn leave(&self, instance: &Instance) -> Result<(), Fault> {
        self.host.leave(instance).await
    }

    async fn drain(&self, instance: &Instance, budget: Duration) -> Result<(), Fault> {
        if budget.is_zero() {
            return Ok(());
        }
        timeout(budget, self.host.drain(instance, budget))
            .await
            .map_err(|_| Fault::TimedOut)?
    }

    async fn destroy(&self, instance: &Instance) -> Result<(), Fault> {
        self.host.destroy(instance).await
    }
}

fn fault(error: HttpError) -> Fault {
    match error {
        HttpError::Rejected(status) => Fault::Rejected(status),
        HttpError::TimedOut => Fault::TimedOut,
        _ => Fault::Unavailable,
    }
}
