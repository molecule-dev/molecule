//! Modal endpoint inventory, scoped stop and price estimation through its official CLI.

use std::{num::NonZeroU32, path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use async_trait::async_trait;
use http::{HeaderName, HeaderValue};
use molecule_api::{
    model_hosting::{
        Accelerator, AuthHeaders, Capabilities, CostBasis, CostEstimate, Currency, DeployOptions,
        Endpoint, EndpointSpec, EndpointStatus, Error, ExpectedLoad, Provider, Scaling,
    },
    secrets::SecretValue,
};
use serde::Deserialize;
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

const GPU_VRAM: &[(&str, u16)] = &[
    ("T4", 16),
    ("L4", 24),
    ("A10", 24),
    ("A100-40GB", 40),
    ("L40S", 48),
    ("A100-80GB", 80),
    ("H100", 80),
    ("H200", 141),
    ("B200", 180),
];
const PRICE_SOURCE: &str = "modal.com/pricing, verified 2026-09-30";

pub struct Credentials {
    pub id: SecretValue,
    pub secret: SecretValue,
}

pub struct Config {
    pub workspace: String,
    pub environment_suffix: Option<String>,
    pub stop_prefix: Option<String>,
    pub proxy: Option<Credentials>,
}

pub struct Cli {
    executable: PathBuf,
    timeout: Duration,
    credential: Credentials,
    environment: Option<String>,
}

impl Cli {
    pub fn new(
        executable: PathBuf,
        timeout: Duration,
        credential: Credentials,
        environment: Option<String>,
    ) -> Result<Self, Error> {
        if !executable.is_absolute()
            || timeout.is_zero()
            || credential.id.expose().is_empty()
            || credential.secret.expose().is_empty()
            || environment.as_ref().is_some_and(|value| !label(value))
        {
            return Err(Error::InvalidEnvironment);
        }
        Ok(Self {
            executable,
            timeout,
            credential,
            environment,
        })
    }
}

#[async_trait]
pub trait Runner: Send + Sync {
    async fn run(&self, args: &[&str]) -> Result<Vec<u8>, Error>;
}

#[async_trait]
impl Runner for Cli {
    async fn run(&self, args: &[&str]) -> Result<Vec<u8>, Error> {
        let mut command = Command::new(&self.executable);
        command
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("MODAL_TOKEN_ID", self.credential.id.expose())
            .env("MODAL_TOKEN_SECRET", self.credential.secret.expose())
            .args(args)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(environment) = &self.environment {
            command.env("MODAL_ENVIRONMENT", environment);
        }
        timeout(self.timeout, async {
            let mut child = command.spawn().map_err(|_| Error::Unavailable)?;
            let mut out = Vec::new();
            child
                .stdout
                .take()
                .ok_or(Error::Unavailable)?
                .take(32 * 1024 * 1024 + 1)
                .read_to_end(&mut out)
                .await
                .map_err(|_| Error::Unavailable)?;
            if out.len() > 32 * 1024 * 1024 {
                return Err(Error::InvalidProviderResponse);
            }
            if !child
                .wait()
                .await
                .map_err(|_| Error::Unavailable)?
                .success()
            {
                return Err(Error::Unavailable);
            }
            Ok(out)
        })
        .await
        .map_err(|_| Error::TimedOut)?
    }
}

pub struct Modal {
    runner: Arc<dyn Runner>,
    config: Config,
    capabilities: Capabilities,
}

impl Modal {
    pub fn new(runner: Arc<dyn Runner>, config: Config) -> Result<Self, Error> {
        if !label(&config.workspace)
            || config
                .environment_suffix
                .as_ref()
                .is_some_and(|suffix| !label(suffix))
            || config
                .stop_prefix
                .as_ref()
                .is_some_and(|prefix| prefix.strip_suffix('-').is_none_or(|prefix| !label(prefix)))
        {
            return Err(Error::InvalidEnvironment);
        }
        let capabilities = Capabilities {
            accelerators: std::iter::once("cpu".into())
                .chain(GPU_VRAM.iter().map(|(model, _)| (*model).into()))
                .collect(),
            regions: vec!["us".into(), "eu".into()],
            scale_to_zero: true,
            idle_timeout_range: (2, 1200),
            platform_auth: true,
            cold_start_hint: Some(
                "\"Containers boot in about one second\", plus the model load".into(),
            ),
        };
        Ok(Self {
            runner,
            config,
            capabilities,
        })
    }

    fn endpoint(&self, row: AppRow) -> Option<Endpoint> {
        let name = row.description.filter(|name| label(name))?;
        if row.state.as_deref() != Some("deployed") {
            return None;
        }
        let source = self.config.environment_suffix.as_ref().map_or_else(
            || self.config.workspace.clone(),
            |suffix| format!("{}-{suffix}", self.config.workspace),
        );
        Some(Endpoint {
            id: name.clone(),
            name: name.clone(),
            provider: "modal".into(),
            url: format!("https://{source}--{name}.modal.run"),
            status: EndpointStatus::Ready,
            region: String::new(),
            accelerator: Accelerator::Cpu,
            scaling: Scaling {
                min_instances: 0,
                max_instances: NonZeroU32::MIN,
                idle_timeout_seconds: 60,
                concurrency: None,
            },
            created_at: row.created_at,
            error: None,
        })
    }
}

#[derive(Deserialize)]
struct AppRow {
    #[serde(alias = "Description")]
    description: Option<String>,
    #[serde(alias = "State")]
    state: Option<String>,
    #[serde(alias = "Created at")]
    created_at: Option<String>,
}

#[async_trait]
impl Provider for Modal {
    fn name(&self) -> &str {
        "modal"
    }
    fn capabilities(&self) -> &Capabilities {
        &self.capabilities
    }

    async fn deploy(&self, _: &EndpointSpec, _: DeployOptions) -> Result<Endpoint, Error> {
        Err(Error::Unavailable)
    }

    async fn get(&self, id: &str) -> Result<Option<Endpoint>, Error> {
        if !label(id) {
            return Err(Error::InvalidName);
        }
        Ok(self
            .list()
            .await?
            .into_iter()
            .find(|endpoint| endpoint.id == id))
    }

    async fn list(&self) -> Result<Vec<Endpoint>, Error> {
        let payload = self.runner.run(&["app", "list", "--json"]).await?;
        let rows: Vec<AppRow> =
            serde_json::from_slice(&payload).map_err(|_| Error::InvalidProviderResponse)?;
        Ok(rows
            .into_iter()
            .filter_map(|row| self.endpoint(row))
            .collect())
    }

    async fn scale(&self, _: &str, _: Scaling) -> Result<Endpoint, Error> {
        Err(Error::Unavailable)
    }

    async fn remove(&self, id: &str) -> Result<(), Error> {
        if !label(id)
            || self
                .config
                .stop_prefix
                .as_ref()
                .is_none_or(|prefix| !id.starts_with(prefix))
        {
            return Err(Error::InvalidName);
        }
        if self.get(id).await?.is_some() {
            self.runner.run(&["app", "stop", id]).await?;
        }
        Ok(())
    }

    async fn auth_headers(&self, id: &str) -> Result<AuthHeaders, Error> {
        if !label(id) {
            return Err(Error::InvalidName);
        }
        let mut headers = AuthHeaders::default();
        if let Some(proxy) = &self.config.proxy {
            for (name, value) in [
                ("modal-key", proxy.id.expose()),
                ("modal-secret", proxy.secret.expose()),
            ] {
                let value = HeaderValue::from_str(value).map_err(|_| Error::MissingEndpointAuth)?;
                headers.insert(HeaderName::from_static(name), value);
            }
        }
        Ok(headers)
    }

    async fn estimate(
        &self,
        spec: &EndpointSpec,
        load: ExpectedLoad,
    ) -> Result<Option<CostEstimate>, Error> {
        estimate(spec, load).map(Some)
    }
}

fn label(value: &str) -> bool {
    let value = value.as_bytes();
    !value.is_empty()
        && value.len() <= 63
        && value[0].is_ascii_lowercase()
        && value[value.len() - 1].is_ascii_alphanumeric()
        && value
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

pub fn estimate(spec: &EndpointSpec, load: ExpectedLoad) -> Result<CostEstimate, Error> {
    let mut basis = Vec::new();
    let mut add = |item: String, price: f64, unit: &str| {
        basis.push(CostBasis {
            item,
            unit_price: price,
            unit: unit.into(),
            source: PRICE_SOURCE.into(),
            verified_at: "2026-09-30".into(),
        });
    };
    let mut rate = match &spec.accelerator {
        Accelerator::Cpu => {
            let cores = spec.cpu.map_or(2, u16::from);
            let price = 0.000_013_1;
            add(format!("{cores} CPU core(s)"), price, "USD/core-second");
            f64::from(cores) * price
        }
        Accelerator::Gpu { model, min_vram_gb } => {
            let gpu = model
                .as_deref()
                .or_else(|| {
                    GPU_VRAM
                        .iter()
                        .find(|(_, size)| *size >= min_vram_gb.get())
                        .map(|(model, _)| *model)
                })
                .ok_or(Error::UnsupportedAccelerator)?;
            let price = match gpu {
                "T4" => 0.000_164,
                "L4" => 0.000_222,
                _ => return Err(Error::UnsupportedAccelerator),
            };
            add(format!("GPU {gpu}"), price, "USD/second");
            price
        }
    };
    let gib = f64::from(spec.memory_mb.map_or(4096, u32::from)) / 1024.0;
    let memory = 0.000_002_22 / 3600.0;
    rate += gib * memory;
    add(format!("{gib} GiB memory"), memory, "USD/GiB-second");
    let multiplier = if matches!(spec.region.as_str(), "us" | "eu") {
        1.15
    } else {
        1.75
    };
    rate *= multiplier;
    add(
        format!("region multiplier ({})", spec.region),
        multiplier,
        "x",
    );
    let seconds = if spec.scaling.min_instances >= 1 {
        86_400.0
    } else {
        load.busy_ms_per_request as f64 / 1000.0 * load.requests_per_day as f64
    };
    Ok(CostEstimate {
        currency: Currency::Usd,
        monthly: (rate * seconds * 30.0 * 100.0).round() / 100.0,
        basis,
    })
}
