//! Model hosting on a Docker engine over an explicitly configured Unix socket.

#![cfg(unix)]

mod engine;
pub mod sandbox;
pub mod sandbox_inventory;

use std::{
    collections::BTreeMap,
    net::IpAddr,
    num::{NonZeroU16, NonZeroU32},
    path::PathBuf,
    time::Duration,
};

use async_trait::async_trait;
use engine::{Engine, Inspection, Listing};
use http::{Method, Request};
use molecule_api::{
    http::HttpClient,
    model_hosting::{
        Accelerator, AuthHeaders, Capabilities, DeployOptions, Endpoint, EndpointSpec,
        EndpointStatus, Error, Provider, Scaling, assert_deployable,
    },
    secrets::{Definition, Definitions},
};
use molecule_api_http::Fetch;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use url::Url;
use uuid::Uuid;

pub use engine::split_image;

const NAME: &str = "docker";
/// Label value stamped on every managed Docker model-hosting container.
pub const MANAGED_LABEL: &str = "molecule-model-hosting";
/// Container name prefix for Docker model-hosting endpoints.
pub const CONTAINER_PREFIX: &str = "molecule-model-";
const MANAGED: &str = MANAGED_LABEL;
const PREFIX: &str = CONTAINER_PREFIX;
const SCOPE: &str = "molecule.model-hosting.scope";
const MODEL: &str = "molecule.model-hosting.name";
const PORT: &str = "molecule.model-hosting.port";
const HEALTH_PATH: &str = "molecule.model-hosting.health-path";
const REGION: &str = "molecule.model-hosting.region";
const ACCELERATOR: &str = "molecule.model-hosting.accelerator";

#[derive(Clone, Copy, Default)]
pub enum PullPolicy {
    Always,
    #[default]
    IfMissing,
    Never,
}

pub struct Config {
    pub socket: PathBuf,
    pub api_version: String,
    pub scope: String,
    pub public_host: String,
    pub bind_address: IpAddr,
    pub gpus: i32,
    pub pull: PullPolicy,
    pub timeout: Duration,
    pub health_interval: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            socket: "/var/run/docker.sock".into(),
            api_version: "v1.47".into(),
            scope: "default".into(),
            public_host: "127.0.0.1".into(),
            bind_address: std::net::Ipv4Addr::LOCALHOST.into(),
            gpus: 1,
            pull: PullPolicy::default(),
            timeout: Duration::from_secs(120),
            health_interval: Duration::from_secs(2),
        }
    }
}

pub struct Docker {
    engine: Engine,
    health: Fetch,
    config: Config,
    address: Url,
    capabilities: Capabilities,
    writes: Mutex<()>,
}

impl Docker {
    /// Return the optional Docker model-hosting settings definitions.
    pub fn secret_definitions() -> Vec<Definition> {
        vec![
            Definition {
                key: "DOCKER_SOCKET".into(),
                description: "Docker engine socket — Path to the engine socket the model containers run on. Defaults to /var/run/docker.sock.".into(),
                required: false,
                help_url: Some("https://docs.docker.com/engine/security/protect-access/".into()),
                pattern: None,
                example: Some("/var/run/docker.sock".into()),
                default: None,
            },
            Definition {
                key: "MODEL_HOST_PUBLIC_HOST".into(),
                description: "Model host name — The host name endpoint URLs use (the machine running the containers). Defaults to localhost.".into(),
                required: false,
                help_url: Some("https://docs.docker.com/engine/network/".into()),
                pattern: None,
                example: Some("gpu-box.internal".into()),
                default: None,
            },
        ]
    }

    /// Register Docker model-hosting settings in a secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register_many(Self::secret_definitions());
    }

    pub fn new(config: Config) -> Result<Self, Error> {
        if !slug(&config.scope)
            || config.health_interval.is_zero()
            || config.gpus == 0
            || config.gpus < -1
        {
            return Err(Error::Unavailable);
        }
        let mut address = Url::parse("http://localhost/").map_err(|_| Error::Unavailable)?;
        let host = config
            .public_host
            .parse::<std::net::Ipv6Addr>()
            .ok()
            .map(|ip| format!("[{ip}]"));
        address
            .set_host(Some(host.as_deref().unwrap_or(&config.public_host)))
            .map_err(|_| Error::Unavailable)?;
        let engine = Engine::new(&config.socket, config.api_version.clone(), config.timeout)?;
        let health = Fetch::new(config.timeout).map_err(|_| Error::Unavailable)?;
        Ok(Self {
            engine,
            health,
            config,
            address,
            writes: Mutex::new(()),
            capabilities: Capabilities {
                accelerators: vec!["cpu".into(), "nvidia".into()],
                regions: vec!["local".into(), "us".into(), "eu".into()],
                scale_to_zero: false,
                idle_timeout_range: (0, 86400),
                platform_auth: false,
                cold_start_hint: Some(
                    "Image pull and model initialization occur on deployment.".into(),
                ),
            },
        })
    }

    pub fn from_env() -> Result<Self, Error> {
        let mut config = Config::default();
        if let Some(path) = std::env::var_os("DOCKER_SOCKET") {
            config.socket = path.into();
        }
        if let Ok(host) = std::env::var("MODEL_HOST_PUBLIC_HOST") {
            config.public_host = host;
        }
        Self::new(config)
    }

    async fn inspect(&self, id: &str) -> Result<Option<Inspection>, Error> {
        self.engine.fetch(&["containers", id, "json"], &[]).await
    }

    fn owns(&self, inspection: &Inspection) -> bool {
        inspection.config.labels.as_ref().is_some_and(|labels| {
            labels
                .get("managed-by")
                .is_some_and(|value| value == MANAGED)
                && labels
                    .get(SCOPE)
                    .is_some_and(|value| value == &self.config.scope)
        })
    }

    async fn owned(&self, id: &str) -> Result<Option<Inspection>, Error> {
        let name = id
            .strip_prefix(PREFIX)
            .filter(|name| slug(name))
            .ok_or(Error::InvalidName)?;
        let result = self.inspect(id).await?;
        if let Some(found) = &result {
            if !self.owns(found)
                || found
                    .config
                    .labels
                    .as_ref()
                    .and_then(|labels| labels.get(MODEL))
                    .is_none_or(|label| label != name)
            {
                return Err(Error::Rejected(403));
            }
        }
        Ok(result)
    }

    fn view(&self, found: Inspection, spec: Option<&EndpointSpec>) -> Result<Endpoint, Error> {
        let labels = found
            .config
            .labels
            .as_ref()
            .ok_or(Error::InvalidProviderResponse)?;
        let name = labels
            .get(MODEL)
            .ok_or(Error::InvalidProviderResponse)?
            .to_owned();
        let port = labels.get(PORT).ok_or(Error::InvalidProviderResponse)?;
        let host_port = found
            .network_settings
            .ports
            .as_ref()
            .and_then(|ports| ports.get(&format!("{port}/tcp")))
            .and_then(Option::as_ref)
            .and_then(|bindings| {
                bindings
                    .iter()
                    .find_map(|binding| binding.host_port.parse::<NonZeroU16>().ok())
            });
        let mut address = self.address.clone();
        let url = if let Some(port) = host_port {
            address
                .set_port(Some(port.get()))
                .map_err(|_| Error::InvalidProviderResponse)?;
            address.as_str().trim_end_matches('/').to_owned()
        } else {
            String::new()
        };
        let failed = found
            .state
            .error
            .as_deref()
            .is_some_and(|error| !error.is_empty());
        let status = match found.state.status.as_str() {
            "running" => EndpointStatus::Ready,
            "created" | "restarting" => EndpointStatus::Deploying,
            "exited" if !failed => EndpointStatus::ScaledToZero,
            _ => EndpointStatus::Failed,
        };
        let idle = Scaling {
            min_instances: u32::from(status == EndpointStatus::Ready),
            max_instances: NonZeroU32::MIN,
            idle_timeout_seconds: 0,
            concurrency: None,
        };
        let accelerator = if let Some(spec) = spec {
            spec.accelerator.clone()
        } else if let Some(raw) = labels.get(ACCELERATOR) {
            serde_json::from_str(raw).map_err(|_| Error::InvalidProviderResponse)?
        } else if found
            .host_config
            .as_ref()
            .and_then(|hc| hc.device_requests.as_ref())
            .is_some_and(|reqs| !reqs.is_empty())
        {
            Accelerator::Gpu {
                min_vram_gb: NonZeroU16::MIN,
                model: None,
            }
        } else {
            Accelerator::Cpu
        };
        let error = if status == EndpointStatus::Failed {
            Some(
                found
                    .state
                    .error
                    .filter(|msg| !msg.is_empty())
                    .unwrap_or_else(|| "container did not start".into()),
            )
        } else {
            None
        };
        Ok(Endpoint {
            id: found.name.trim_start_matches('/').to_owned(),
            name,
            provider: NAME.into(),
            url,
            status,
            region: labels
                .get(REGION)
                .cloned()
                .unwrap_or_else(|| "local".into()),
            accelerator,
            scaling: spec.map_or(idle, |spec| spec.scaling),
            created_at: found.created,
            error,
        })
    }

    async fn remove_id(&self, id: &str) -> Result<(), Error> {
        match self
            .engine
            .mutate(
                Method::DELETE,
                &["containers", id],
                &[("force", "true")],
                None,
            )
            .await
        {
            Err(Error::Rejected(404)) => Ok(()),
            result => result,
        }
    }

    async fn rename(&self, id: &str, name: &str) -> Result<(), Error> {
        self.engine
            .mutate(
                Method::POST,
                &["containers", id, "rename"],
                &[("name", name)],
                None,
            )
            .await
    }

    async fn ready(
        &self,
        id: &str,
        spec: &EndpointSpec,
        timeout: Duration,
    ) -> Result<Endpoint, Error> {
        tokio::time::timeout(timeout, async {
            loop {
                let found = self.inspect(id).await?.ok_or(Error::Unavailable)?;
                let view = self.view(found, Some(spec))?;
                if view.status == EndpointStatus::Failed {
                    return Ok(view);
                }
                if view.status == EndpointStatus::Ready && !view.url.is_empty() {
                    let uri = format!("{}{}", view.url, spec.health_path);
                    let request = Request::get(uri)
                        .body(Vec::new())
                        .map_err(|_| Error::InvalidHealthPath)?;
                    if self.health.request(request, None).await.is_ok() {
                        return Ok(view);
                    }
                }
                tokio::time::sleep(self.config.health_interval).await;
            }
        })
        .await
        .map_err(|_| Error::TimedOut)?
    }

    async fn create_and_start(
        &self,
        spec: &EndpointSpec,
        stage_name: &str,
    ) -> Result<String, Error> {
        let body = create_body(spec, &self.config)?;
        let response = self
            .engine
            .request(
                Method::POST,
                &["containers", "create"],
                &[("name", stage_name)],
                Some(&body),
            )
            .await?;
        if !response.status().is_success() {
            return Err(Error::Rejected(response.status().as_u16()));
        }
        #[derive(serde::Deserialize)]
        struct Created {
            #[serde(rename = "Id")]
            id: String,
        }
        let result: Created = molecule_api_http::json(response)
            .await
            .map_err(|_| Error::InvalidProviderResponse)?;
        let id = result.id;
        if let Err(error) = self
            .engine
            .mutate(Method::POST, &["containers", &id, "start"], &[], None)
            .await
        {
            let _cleanup = self.remove_id(&id).await;
            return Err(error);
        }
        Ok(id)
    }
}

#[async_trait]
impl Provider for Docker {
    fn name(&self) -> &str {
        NAME
    }
    fn capabilities(&self) -> &Capabilities {
        &self.capabilities
    }

    async fn deploy(&self, spec: &EndpointSpec, options: DeployOptions) -> Result<Endpoint, Error> {
        assert_deployable(spec, &self.capabilities)?;
        if spec.scaling.min_instances != 1 || spec.scaling.max_instances != NonZeroU32::MIN {
            return Err(Error::InvalidScaling);
        }
        let _guard = self.writes.lock().await;
        let name = format!("{PREFIX}{}", spec.name);
        let old = self.owned(&name).await?;
        let pull = match self.config.pull {
            PullPolicy::Always => true,
            PullPolicy::IfMissing => self
                .engine
                .fetch::<Value>(&["images", &spec.image, "json"], &[])
                .await?
                .is_none(),
            PullPolicy::Never => false,
        };
        if pull {
            self.engine.pull(&spec.image).await?;
        }
        if let Some(log) = &options.progress {
            log(EndpointStatus::Deploying);
        }
        let stage = format!("{name}-stage-{}", Uuid::new_v4().simple());
        let id = self.create_and_start(spec, &stage).await?;
        let timeout = options.timeout.unwrap_or(Duration::from_secs(15 * 60));
        let mut next = match self.ready(&id, spec, timeout).await {
            Ok(view) if view.status == EndpointStatus::Ready => view,
            Ok(mut view) => {
                self.remove_id(&id).await?;
                view.id = name;
                return Ok(view);
            }
            Err(error) => {
                self.remove_id(&id).await?;
                return Err(error);
            }
        };
        if let Some(old) = &old {
            let backup = format!("{name}-backup-{}", Uuid::new_v4().simple());
            if let Err(error) = self.rename(&old.id, &backup).await {
                self.remove_id(&id).await?;
                return Err(error);
            }
        }
        if let Err(error) = self.rename(&id, &name).await {
            if let Some(old) = &old {
                self.rename(&old.id, &name).await?;
            }
            self.remove_id(&id).await?;
            return Err(error);
        }
        if let Some(old) = old {
            self.remove_id(&old.id).await?;
        }
        next.id = name;
        if let Some(log) = &options.progress {
            log(EndpointStatus::Ready);
        }
        Ok(next)
    }

    async fn get(&self, id: &str) -> Result<Option<Endpoint>, Error> {
        self.owned(id)
            .await?
            .map(|found| self.view(found, None))
            .transpose()
    }

    async fn list(&self) -> Result<Vec<Endpoint>, Error> {
        let filters = json!({"label":[format!("managed-by={MANAGED}"),format!("{SCOPE}={}", self.config.scope)]}).to_string();
        let entries: Vec<Listing> = self
            .engine
            .fetch(
                &["containers", "json"],
                &[("all", "true"), ("filters", &filters)],
            )
            .await?
            .unwrap_or_default();
        let mut endpoints = Vec::new();
        for entry in entries {
            if let Some(name) = entry.names.first().map(|name| name.trim_start_matches('/')) {
                if let Some(found) = self.inspect(name).await? {
                    let canonical = found
                        .config
                        .labels
                        .as_ref()
                        .and_then(|labels| labels.get(MODEL))
                        .is_some_and(|model| name == format!("{PREFIX}{model}"));
                    if self.owns(&found) && canonical {
                        endpoints.push(self.view(found, None)?);
                    }
                }
            }
        }
        Ok(endpoints)
    }

    async fn scale(&self, id: &str, scaling: Scaling) -> Result<Endpoint, Error> {
        if scaling.min_instances > 1 || scaling.max_instances != NonZeroU32::MIN {
            return Err(Error::InvalidScaling);
        }
        let _guard = self.writes.lock().await;
        let found = self.owned(id).await?.ok_or(Error::Rejected(404))?;
        let action = if scaling.min_instances == 0 {
            "stop"
        } else {
            "start"
        };
        self.engine
            .mutate(Method::POST, &["containers", &found.id, action], &[], None)
            .await?;
        self.get(id).await?.ok_or(Error::Rejected(404))
    }

    async fn remove(&self, id: &str) -> Result<(), Error> {
        let _guard = self.writes.lock().await;
        if let Some(found) = self.owned(id).await? {
            self.remove_id(&found.id).await?;
        }
        Ok(())
    }

    async fn auth_headers(&self, id: &str) -> Result<AuthHeaders, Error> {
        if id.strip_prefix(PREFIX).is_none_or(|name| !slug(name)) {
            return Err(Error::InvalidName);
        }
        Ok(AuthHeaders::default())
    }
}

fn slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 50
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Build the Docker `POST /containers/create` JSON body for a model endpoint spec.
pub fn to_create_body(spec: &EndpointSpec, config: &Config) -> Result<Value, Error> {
    create_body(spec, config)
}

fn create_body(spec: &EndpointSpec, config: &Config) -> Result<Value, Error> {
    let port = spec.port.to_string();
    let protocol = format!("{port}/tcp");
    let env: BTreeMap<_, _> = spec.env.iter().chain(&spec.secret_env).collect();
    let env = env
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>();
    let accelerator =
        serde_json::to_string(&spec.accelerator).map_err(|_| Error::InvalidProviderResponse)?;
    let mut request = json!({
        "Image":spec.image, "Env":env, "ExposedPorts": { (protocol.clone()): {} },
        "Labels":{"managed-by":MANAGED, (SCOPE):config.scope, (MODEL):spec.name, (PORT):port, (HEALTH_PATH):spec.health_path, (REGION):spec.region, (ACCELERATOR):accelerator},
        "HostConfig": {"PortBindings":{ (protocol):[{"HostIp":config.bind_address.to_string(),"HostPort":""}] },"RestartPolicy":{"Name":"unless-stopped"}},
    });
    if !spec.command.is_empty() {
        request["Cmd"] = json!(spec.command);
    }
    if let Some(cpus) = spec.cpu_cores() {
        request["HostConfig"]["NanoCpus"] = json!((cpus * 1_000_000_000.0).round() as u64);
    }
    if let Some(memory) = spec.memory_mb {
        request["HostConfig"]["Memory"] = json!(u64::from(memory.get()) * 1024 * 1024);
    }
    if matches!(spec.accelerator, Accelerator::Gpu { .. }) {
        request["HostConfig"]["DeviceRequests"] =
            json!([{ "Driver":"nvidia", "Count":config.gpus, "Capabilities":[["gpu"]] }]);
    }
    Ok(request)
}
