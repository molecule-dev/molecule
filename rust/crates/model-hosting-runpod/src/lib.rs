//! RunPod Serverless REST and load-balancing endpoint contracts.

mod client;

use std::{
    collections::BTreeMap,
    num::{NonZeroU16, NonZeroU32},
    time::Duration,
};

use async_trait::async_trait;
use client::{EndpointRecord, TemplateRecord, create_endpoint, rest, transport};
use http::{HeaderValue, Method, Request, header};
use molecule_api::{
    http::HttpClient,
    model_hosting::{
        Accelerator, AuthHeaders, Capabilities, DeployOptions, Endpoint, EndpointSpec,
        EndpointStatus, Error, Provider, Scaling, assert_deployable, assert_scaling,
    },
    secrets::{Definition, Definitions},
};
use molecule_api_http::{Fetch, ServiceClient, ai_transport::secure_endpoint};
use serde_json::{Value, json};
use tokio::sync::Mutex;
use url::Url;

const NAME: &str = "runpod";
/// Default RunPod REST API base URL.
pub const RUNPOD_REST: &str = "https://rest.runpod.io/v1";
/// Default RunPod GraphQL API URL.
pub const RUNPOD_GRAPHQL: &str = "https://api.runpod.io/graphql";
/// RunPod Serverless GPU pools ordered by VRAM, smallest first.
pub const RUNPOD_GPU_POOLS: &[(&str, u16)] = &[
    ("AMPERE_16", 16),
    ("AMPERE_24", 24),
    ("ADA_24", 24),
    ("AMPERE_48", 48),
    ("ADA_48_PRO", 48),
    ("AMPERE_80", 80),
    ("ADA_80_PRO", 80),
];
const POOLS: &[(&str, u16)] = RUNPOD_GPU_POOLS;

pub struct Config {
    pub rest_url: String,
    pub graphql_url: String,
    pub endpoint_template: String,
    pub us_locations: String,
    pub eu_locations: String,
    pub disk_gb: NonZeroU16,
    pub request_timeout: Duration,
    pub health_interval: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            rest_url: "https://rest.runpod.io/v1".to_owned(),
            graphql_url: "https://api.runpod.io/graphql".to_owned(),
            endpoint_template: "https://{id}.api.runpod.ai".to_owned(),
            us_locations: "US".to_owned(),
            eu_locations: "CZ,FR,GB,NO,RO".to_owned(),
            disk_gb: NonZeroU16::new(20).unwrap(),
            request_timeout: Duration::from_secs(30),
            health_interval: Duration::from_secs(5),
        }
    }
}

pub struct Runpod {
    rest: ServiceClient,
    graphql: ServiceClient,
    health: Fetch,
    auth: HeaderValue,
    config: Config,
    capabilities: Capabilities,
    writes: Mutex<()>,
}

impl Runpod {
    /// Return the required secret definition for RunPod model hosting.
    pub fn secret_definitions() -> Vec<Definition> {
        let mut def = Definition::required(
            "RUNPOD_API_KEY",
            "RunPod API key — Manages templates and serverless endpoints, and authorizes calls to them (Settings → API Keys). Workers stop when the account balance reaches $0.",
        );
        def.help_url = Some("https://www.console.runpod.io/user/settings".into());
        def.example = Some("rpa_XXXXXXXXXXXXXXXXXXXXXXXX".into());
        vec![def]
    }

    /// Register RunPod's secret definition in a secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register_many(Self::secret_definitions());
    }

    pub fn new(key: &str, config: Config) -> Result<Self, Error> {
        if key.trim().is_empty()
            || config.health_interval.is_zero()
            || config.endpoint_template.matches("{id}").count() != 1
        {
            return Err(Error::Unavailable);
        }
        endpoint_url(&config.endpoint_template, "model-fixture")?;
        let mut auth =
            HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| Error::Unavailable)?;
        auth.set_sensitive(true);
        Ok(Self {
            rest: client::client(&config.rest_url, &auth, config.request_timeout)?,
            graphql: client::client(&config.graphql_url, &auth, config.request_timeout)?,
            health: Fetch::new(config.request_timeout).map_err(transport)?,
            auth,
            config,
            capabilities: Capabilities {
                accelerators: POOLS.iter().map(|(id, _)| (*id).to_owned()).collect(),
                regions: ["us", "eu", "US", "CZ", "FR", "GB", "NO", "RO"]
                    .map(str::to_owned)
                    .to_vec(),
                scale_to_zero: true,
                idle_timeout_range: (1, 3600),
                platform_auth: true,
                cold_start_hint: Some(
                    "FlashBoot reduces cold starts. Retry when no workers are available."
                        .to_owned(),
                ),
            },
            writes: Mutex::new(()),
        })
    }

    pub fn from_env() -> Result<Self, Error> {
        Self::new(
            &std::env::var("RUNPOD_API_KEY").map_err(|_| Error::Unavailable)?,
            Config::default(),
        )
    }

    async fn records(&self) -> Result<Vec<EndpointRecord>, Error> {
        Ok(rest(&self.rest, Method::GET, &["endpoints"], None, false)
            .await?
            .unwrap_or_default())
    }

    async fn record(&self, id: &str) -> Result<Option<EndpointRecord>, Error> {
        validate_id(id)?;
        rest(&self.rest, Method::GET, &["endpoints", id], None, true).await
    }

    async fn templates(&self) -> Result<Vec<TemplateRecord>, Error> {
        Ok(rest(&self.rest, Method::GET, &["templates"], None, false)
            .await?
            .unwrap_or_default())
    }

    async fn endpoint(
        &self,
        spec: &EndpointSpec,
        gpu: &str,
        options: &DeployOptions,
    ) -> Result<EndpointRecord, Error> {
        let _guard = self.writes.lock().await;
        let existing = self
            .records()
            .await?
            .into_iter()
            .find(|record| record.name == spec.name);
        if let Some(record) = &existing {
            validate_id(&record.id)?;
        }
        let template = template(spec, self.config.disk_gb.get());
        let templates = self.templates().await?;
        let found = templates
            .into_iter()
            .find(|record| template["name"] == record.name);
        let (template_id, created) = if let Some(record) = found {
            validate_id(&record.id)?;
            rest::<Value>(
                &self.rest,
                Method::PATCH,
                &["templates", &record.id],
                Some(&template),
                false,
            )
            .await?;
            (record.id, false)
        } else {
            let saved: TemplateRecord = rest(
                &self.rest,
                Method::POST,
                &["templates"],
                Some(&template),
                false,
            )
            .await?
            .ok_or(Error::InvalidProviderResponse)?;
            validate_id(&saved.id)?;
            (saved.id, true)
        };
        status(options, EndpointStatus::Deploying);
        let deployed = if let Some(record) = existing {
            let mut request = scaling_body(spec.scaling);
            request["templateId"] = json!(template_id);
            request["scalerType"] = json!("REQUEST_COUNT");
            request["scalerValue"] = json!(spec.scaling.concurrency.map_or(1, NonZeroU32::get));
            rest(
                &self.rest,
                Method::PATCH,
                &["endpoints", &record.id],
                Some(&request),
                false,
            )
            .await
        } else {
            let locations = match spec.region.as_str() {
                "us" => &self.config.us_locations,
                "eu" => &self.config.eu_locations,
                _ => &spec.region,
            };
            let mutation = mutation(spec, &template_id, gpu, locations);
            create_endpoint(&self.graphql, &mutation).await.map(Some)
        };
        match deployed {
            Ok(Some(record)) => Ok(record),
            Err(error @ Error::Rejected(400 | 401 | 403 | 404 | 422)) if created => {
                let _cleanup = rest::<Value>(
                    &self.rest,
                    Method::DELETE,
                    &["templates", &template_id],
                    None,
                    false,
                )
                .await;
                Err(error)
            }
            Err(error) => Err(error),
            Ok(None) => Err(Error::InvalidProviderResponse),
        }
    }

    fn view(&self, ep: EndpointRecord, spec: Option<&EndpointSpec>) -> Result<Endpoint, Error> {
        let url = endpoint_url(&self.config.endpoint_template, &ep.id)?;
        let scaling = spec.map(|spec| spec.scaling).unwrap_or(Scaling {
            min_instances: ep.workers_min.unwrap_or_default(),
            max_instances: NonZeroU32::new(ep.workers_max.unwrap_or(1)).unwrap_or(NonZeroU32::MIN),
            idle_timeout_seconds: ep.idle_timeout.unwrap_or(5),
            concurrency: None,
        });
        let mut region = ep.data_center_ids.unwrap_or_default().join(",");
        let accelerator = if let Some(spec) = spec {
            region.clone_from(&spec.region);
            spec.accelerator.clone()
        } else {
            let possible = ep.gpu_type_ids.as_deref().unwrap_or_default();
            let pool = POOLS
                .iter()
                .find(|(name, _)| possible.iter().any(|value| value == name));
            Accelerator::Gpu {
                min_vram_gb: NonZeroU16::new(pool.map_or(16, |(_, vram)| *vram)).unwrap(),
                model: pool.map(|(id, _)| (*id).to_owned()),
            }
        };
        let status = if ep.workers.is_some_and(|workers| workers.is_empty()) {
            EndpointStatus::ScaledToZero
        } else {
            EndpointStatus::Ready
        };
        Ok(Endpoint {
            id: ep.id,
            name: ep.name,
            provider: NAME.into(),
            url: url.as_str().trim_end_matches('/').into(),
            status,
            region,
            accelerator,
            scaling,
            created_at: ep.created_at,
            error: None,
        })
    }

    async fn healthy(&self, url: &str, path: &str, timeout: Duration) -> bool {
        let uri = format!("{url}{path}");
        tokio::time::timeout(timeout, async {
            loop {
                let request = Request::get(&uri)
                    .header(header::AUTHORIZATION, self.auth.clone())
                    .body(Vec::new());
                let Ok(request) = request else { return false };
                if self.health.request(request, None).await.is_ok() {
                    return true;
                }
                tokio::time::sleep(self.config.health_interval).await;
            }
        })
        .await
        .unwrap_or(false)
    }
}

#[async_trait]
impl Provider for Runpod {
    fn name(&self) -> &str {
        NAME
    }
    fn capabilities(&self) -> &Capabilities {
        &self.capabilities
    }

    async fn deploy(&self, spec: &EndpointSpec, options: DeployOptions) -> Result<Endpoint, Error> {
        assert_deployable(spec, &self.capabilities)?;
        let gpu = gpu_ids(&spec.accelerator)?;
        let ep = self.endpoint(spec, &gpu, &options).await?;
        let mut view = self.view(ep, Some(spec))?;
        let timeout = options.timeout.unwrap_or(Duration::from_secs(20 * 60));
        if self.healthy(&view.url, &spec.health_path, timeout).await {
            view.status = EndpointStatus::Ready;
        } else {
            view.status = EndpointStatus::Failed;
            view.error = Some("model endpoint health deadline elapsed".to_owned());
        }
        status(&options, view.status);
        Ok(view)
    }

    async fn get(&self, id: &str) -> Result<Option<Endpoint>, Error> {
        self.record(id)
            .await?
            .map(|ep| self.view(ep, None))
            .transpose()
    }

    async fn list(&self) -> Result<Vec<Endpoint>, Error> {
        self.records()
            .await?
            .into_iter()
            .map(|ep| self.view(ep, None))
            .collect()
    }

    async fn scale(&self, id: &str, mut scaling: Scaling) -> Result<Endpoint, Error> {
        validate_id(id)?;
        let (minimum, maximum) = self.capabilities.idle_timeout_range;
        scaling.idle_timeout_seconds = scaling.idle_timeout_seconds.clamp(minimum, maximum);
        assert_scaling(scaling, &self.capabilities)?;
        let _guard = self.writes.lock().await;
        let body = scaling_body(scaling);
        let result = rest(
            &self.rest,
            Method::PATCH,
            &["endpoints", id],
            Some(&body),
            false,
        )
        .await?
        .ok_or(Error::Rejected(404))?;
        let mut view = self.view(result, None)?;
        view.scaling = scaling;
        Ok(view)
    }

    async fn remove(&self, id: &str) -> Result<(), Error> {
        let _guard = self.writes.lock().await;
        let Some(record) = self.record(id).await? else {
            return Ok(());
        };
        rest::<Value>(
            &self.rest,
            Method::PATCH,
            &["endpoints", id],
            Some(&json!({"workersMin":0,"workersMax":0})),
            false,
        )
        .await?;
        rest::<Value>(&self.rest, Method::DELETE, &["endpoints", id], None, false).await?;
        if let Some(template) = &record.template_id {
            validate_id(template)?;
            let templates = self.templates().await?;
            let expected = format!("{}-template", record.name);
            if templates
                .iter()
                .any(|item| &item.id == template && item.name == expected)
                && !self
                    .records()
                    .await?
                    .into_iter()
                    .any(|ep| ep.template_id.as_deref() == Some(template))
            {
                rest::<Value>(
                    &self.rest,
                    Method::DELETE,
                    &["templates", template],
                    None,
                    false,
                )
                .await?;
            }
        }
        Ok(())
    }

    async fn auth_headers(&self, id: &str) -> Result<AuthHeaders, Error> {
        validate_id(id)?;
        let mut headers = AuthHeaders::default();
        headers.insert(header::AUTHORIZATION, self.auth.clone());
        Ok(headers)
    }
}

pub fn gpu_ids(accelerator: &Accelerator) -> Result<String, Error> {
    let Accelerator::Gpu { min_vram_gb, model } = accelerator else {
        return Err(Error::UnsupportedAccelerator);
    };
    if let Some(model) = model {
        return Ok(model.clone());
    }
    let minimum = POOLS
        .iter()
        .find(|(_, vram)| *vram >= min_vram_gb.get())
        .map(|(_, vram)| *vram)
        .ok_or(Error::UnsupportedAccelerator)?;
    Ok(POOLS
        .iter()
        .filter(|(_, vram)| *vram == minimum)
        .map(|(id, _)| *id)
        .collect::<Vec<_>>()
        .join(","))
}

/// Build the RunPod `TemplateCreateInput` JSON body for an endpoint spec.
pub fn to_template(spec: &EndpointSpec, disk_gb: u16) -> Value {
    template(spec, disk_gb)
}

/// Serialize a JSON value as a GraphQL input literal (unquoted keys, validated field names).
pub fn to_graphql_literal(value: &Value) -> Result<String, Error> {
    match value {
        Value::Null => Ok("null".to_owned()),
        Value::Bool(flag) => Ok(flag.to_string()),
        Value::Number(num) => Ok(num.to_string()),
        Value::String(_) => {
            serde_json::to_string(value).map_err(|_| Error::InvalidProviderResponse)
        }
        Value::Array(items) => {
            let mut rendered = Vec::with_capacity(items.len());
            for item in items {
                rendered.push(to_graphql_literal(item)?);
            }
            Ok(format!("[{}]", rendered.join(", ")))
        }
        Value::Object(map) => {
            let mut fields = Vec::with_capacity(map.len());
            for (key, val) in map {
                let valid = key
                    .as_bytes()
                    .first()
                    .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
                    && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
                if !valid {
                    return Err(Error::InvalidName);
                }
                fields.push(format!("{key}: {}", to_graphql_literal(val)?));
            }
            Ok(format!("{{ {} }}", fields.join(", ")))
        }
    }
}

fn template(spec: &EndpointSpec, disk: u16) -> Value {
    let mut env: BTreeMap<&str, &str> = spec
        .env
        .iter()
        .chain(&spec.secret_env)
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    let port = spec.port.to_string();
    env.extend([
        ("PORT", port.as_str()),
        ("PORT_HEALTH", port.as_str()),
        ("HEALTH_CHECK_PATH", &spec.health_path),
    ]);
    let mut body = json!({"name":format!("{}-template",spec.name), "imageName":spec.image,"isServerless":true,"containerDiskInGb":disk,"env":env,"ports":[format!("{port}/http")]});
    if !spec.command.is_empty() {
        body["dockerStartCmd"] = json!(spec.command);
    }
    body
}

fn mutation(spec: &EndpointSpec, template_id: &str, gpu: &str, locations: &str) -> String {
    format!(
        "mutation {{ saveEndpoint(input: {{ name: {}, templateId: {}, gpuIds: {}, locations: {}, workersMin: {}, workersMax: {}, idleTimeout: {}, scalerType: \"REQUEST_COUNT\", scalerValue: {}, flashBootType: \"FLASHBOOT\", type: \"LB\" }}) {{ id name }} }}",
        json!(spec.name),
        json!(template_id),
        json!(gpu),
        json!(locations),
        spec.scaling.min_instances,
        spec.scaling.max_instances,
        spec.scaling.idle_timeout_seconds,
        spec.scaling.concurrency.map_or(1, NonZeroU32::get)
    )
}

fn scaling_body(scaling: Scaling) -> Value {
    let mut body = json!({"workersMin":scaling.min_instances,"workersMax":scaling.max_instances,"idleTimeout":scaling.idle_timeout_seconds});
    if let Some(concurrency) = scaling.concurrency {
        body["scalerValue"] = json!(concurrency);
    }
    body
}

fn status(options: &DeployOptions, status: EndpointStatus) {
    if let Some(progress) = &options.progress {
        progress(status);
    }
}

fn validate_id(id: &str) -> Result<(), Error> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(Error::InvalidProviderResponse);
    }
    Ok(())
}

fn endpoint_url(template: &str, id: &str) -> Result<Url, Error> {
    validate_id(id)?;
    let url =
        Url::parse(&template.replace("{id}", id)).map_err(|_| Error::InvalidProviderResponse)?;
    if !secure_endpoint(&url)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Error::InvalidProviderResponse);
    }
    Ok(url)
}
