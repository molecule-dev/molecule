//! Typed endpoint specifications and scoped model hosting providers.

use std::{
    collections::BTreeMap,
    fmt,
    num::{NonZeroU16, NonZeroU32},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use http::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};

use crate::bond::{Category, Registry};

pub const MODEL_HOSTING: Category<dyn Provider> = Category::new("model-hosting");

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Accelerator {
    Cpu,
    #[serde(rename_all = "camelCase")]
    Gpu {
        min_vram_gb: NonZeroU16,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    #[default]
    Private,
    Public,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scaling {
    pub min_instances: u32,
    pub max_instances: NonZeroU32,
    pub idle_timeout_seconds: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub concurrency: Option<NonZeroU32>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointSpec {
    pub name: String,
    pub image: String,
    pub port: NonZeroU16,
    pub health_path: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub command: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub secret_env: BTreeMap<String, String>,
    pub accelerator: Accelerator,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_positive_cpu"
    )]
    pub cpu: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<NonZeroU32>,
    pub region: String,
    pub scaling: Scaling,
    #[serde(default)]
    pub access: Access,
    #[serde(default)]
    pub server_enforces_auth: bool,
}

impl EndpointSpec {
    /// Return the configured positive, finite vCPU allocation, if any.
    pub fn cpu_cores(&self) -> Option<f64> {
        self.cpu.filter(|cpu| cpu.is_finite() && *cpu > 0.0)
    }
}

fn deserialize_optional_positive_cpu<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<f64>::deserialize(deserializer)?;
    if let Some(cpu) = value
        && (!cpu.is_finite() || cpu <= 0.0)
    {
        return Err(serde::de::Error::custom(
            "cpu must be a finite positive number",
        ));
    }
    Ok(value)
}

impl fmt::Debug for EndpointSpec {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("EndpointSpec")
            .field("port", &self.port)
            .field("accelerator", &self.accelerator)
            .field("scaling", &self.scaling)
            .field("access", &self.access)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndpointStatus {
    Deploying,
    Ready,
    ScaledToZero,
    Failed,
    Removed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub url: String,
    pub status: EndpointStatus,
    pub region: String,
    pub accelerator: Accelerator,
    pub scaling: Scaling,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub accelerators: Vec<String>,
    pub regions: Vec<String>,
    pub scale_to_zero: bool,
    pub idle_timeout_range: (u32, u32),
    pub platform_auth: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cold_start_hint: Option<String>,
}

pub type LogCallback = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone, Default)]
pub struct DeployOptions {
    pub progress: Option<Arc<dyn Fn(EndpointStatus) + Send + Sync>>,
    pub log: Option<LogCallback>,
    pub timeout: Option<Duration>,
}

impl DeployOptions {
    /// Emit one provider progress line to the caller's log callback, if configured.
    pub fn emit_log(&self, line: &str) {
        if let Some(log) = &self.log {
            log(line);
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedLoad {
    pub requests_per_day: u64,
    pub busy_ms_per_request: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct CostEstimate {
    pub currency: Currency,
    pub monthly: f64,
    pub basis: Vec<CostBasis>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Currency {
    Usd,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CostBasis {
    pub item: String,
    pub unit_price: f64,
    pub unit: String,
    pub source: String,
    pub verified_at: String,
}

/// Endpoint call credentials, marked sensitive when passed to an HTTP client.
#[derive(Default)]
pub struct AuthHeaders(HeaderMap);

impl AuthHeaders {
    pub fn insert(&mut self, name: HeaderName, mut value: HeaderValue) {
        value.set_sensitive(true);
        self.0.insert(name, value);
    }

    pub fn into_headers(self) -> HeaderMap {
        self.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    MissingProvider,
    InvalidName,
    InvalidImage,
    InvalidHealthPath,
    InvalidScaling,
    UnsupportedAccelerator,
    MissingEndpointAuth,
    InvalidEnvironment,
    InvalidProviderResponse,
    Rejected(u16),
    TimedOut,
    Unavailable,
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::MissingProvider => "model hosting provider is not bonded",
            Self::InvalidName => "invalid model endpoint name",
            Self::InvalidImage => "invalid model image reference",
            Self::InvalidHealthPath => "invalid model endpoint health path",
            Self::InvalidScaling => "model endpoint scaling exceeds provider capabilities",
            Self::UnsupportedAccelerator => "model endpoint requests unsupported hardware",
            Self::MissingEndpointAuth => "private model endpoint needs server-side authentication",
            Self::InvalidEnvironment => "invalid model endpoint environment variable",
            Self::InvalidProviderResponse => "invalid model hosting provider response",
            Self::Rejected(status) => {
                return write!(
                    formatter,
                    "model hosting provider rejected the operation ({status})"
                );
            }
            Self::TimedOut => "model hosting operation timed out",
            Self::Unavailable => "model hosting provider is unavailable",
        })
    }
}

impl std::error::Error for Error {}

#[async_trait]
pub trait Provider: Send + Sync {
    fn name(&self) -> &str;
    fn capabilities(&self) -> &Capabilities;
    async fn deploy(&self, spec: &EndpointSpec, options: DeployOptions) -> Result<Endpoint, Error>;
    async fn get(&self, id: &str) -> Result<Option<Endpoint>, Error>;
    async fn list(&self) -> Result<Vec<Endpoint>, Error>;
    async fn scale(&self, id: &str, scaling: Scaling) -> Result<Endpoint, Error>;
    async fn remove(&self, id: &str) -> Result<(), Error>;
    async fn auth_headers(&self, id: &str) -> Result<AuthHeaders, Error>;
    async fn estimate(
        &self,
        _: &EndpointSpec,
        _: ExpectedLoad,
    ) -> Result<Option<CostEstimate>, Error> {
        Ok(None)
    }
}

pub fn assert_scaling(scaling: Scaling, capabilities: &Capabilities) -> Result<(), Error> {
    let (minimum, maximum) = capabilities.idle_timeout_range;
    if scaling.min_instances > scaling.max_instances.get()
        || scaling.min_instances == 0 && !capabilities.scale_to_zero
        || !(minimum..=maximum).contains(&scaling.idle_timeout_seconds)
    {
        return Err(Error::InvalidScaling);
    }
    Ok(())
}

pub fn assert_deployable(spec: &EndpointSpec, capabilities: &Capabilities) -> Result<(), Error> {
    let name = spec.name.as_bytes();
    if !(2..=50).contains(&name.len())
        || !name[0].is_ascii_lowercase()
        || !name[name.len() - 1].is_ascii_alphanumeric()
        || !name
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return Err(Error::InvalidName);
    }
    if spec.image.trim().is_empty() || spec.image.chars().any(char::is_whitespace) {
        return Err(Error::InvalidImage);
    }
    if !spec.health_path.starts_with('/')
        || spec.health_path.starts_with("//")
        || spec.health_path.contains('\\')
        || spec.health_path.chars().any(char::is_control)
    {
        return Err(Error::InvalidHealthPath);
    }
    assert_scaling(spec.scaling, capabilities)?;
    let supports = match &spec.accelerator {
        Accelerator::Cpu => capabilities.accelerators.iter().any(|kind| kind == "cpu"),
        Accelerator::Gpu { .. } => capabilities.accelerators.iter().any(|kind| kind != "cpu"),
    };
    if !supports {
        return Err(Error::UnsupportedAccelerator);
    }
    if spec.access == Access::Private && !capabilities.platform_auth && !spec.server_enforces_auth {
        return Err(Error::MissingEndpointAuth);
    }
    if spec
        .env
        .iter()
        .chain(&spec.secret_env)
        .any(|(key, value)| key.is_empty() || key.contains(['=', '\0']) || value.contains('\0'))
    {
        return Err(Error::InvalidEnvironment);
    }
    Ok(())
}

pub fn bond_named(registry: &Registry, name: &str, provider: Arc<dyn Provider>) {
    registry.bond_named(MODEL_HOSTING, name, provider.clone());
    registry.get_or_bond(MODEL_HOSTING, provider);
}

pub fn provider(registry: &Registry, name: Option<&str>) -> Result<Arc<dyn Provider>, Error> {
    let selected = if let Some(name) = name.filter(|name| !name.is_empty()) {
        registry.get_named(MODEL_HOSTING, name)
    } else {
        registry.get(MODEL_HOSTING).or_else(|| {
            let mut named = registry.named_in_order(MODEL_HOSTING).into_iter();
            let (_, candidate) = named.next()?;
            named.next().is_none().then_some(candidate)
        })
    };
    selected.ok_or(Error::MissingProvider)
}

pub async fn deploy(
    registry: &Registry,
    name: Option<&str>,
    spec: &EndpointSpec,
    options: DeployOptions,
) -> Result<Endpoint, Error> {
    let provider = provider(registry, name)?;
    assert_deployable(spec, provider.capabilities())?;
    provider.deploy(spec, options).await
}
