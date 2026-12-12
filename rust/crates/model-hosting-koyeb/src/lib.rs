//! Koyeb deployment definitions and scoped model endpoint management.

use std::{
    collections::BTreeMap,
    num::{NonZeroU16, NonZeroU32},
    time::Duration,
};

use async_trait::async_trait;
use http::{Method, header};
use molecule_api::{
    http::HttpError,
    model_hosting::{
        Accelerator, AuthHeaders, Capabilities, DeployOptions, Endpoint, EndpointSpec,
        EndpointStatus, Error, Provider, Scaling, assert_deployable, assert_scaling,
    },
    secrets::{Definition, Definitions},
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use url::{Host, Url};

pub const KOYEB_API: &str = "https://app.koyeb.com";

pub const KOYEB_GPUS: &[(&str, u16)] = &[
    ("gpu-nvidia-l4", 24),
    ("gpu-nvidia-a100", 80),
    ("gpu-nvidia-h100", 80),
    ("gpu-nvidia-h200", 141),
];

pub fn secret_definitions() -> Vec<Definition> {
    let mut token = Definition::required(
        "KOYEB_API_TOKEN",
        "Koyeb API token — An organization API token (Settings → API). GPU instances need a paid plan and a card on file.",
    );
    token.help_url = Some("https://app.koyeb.com/user/settings/api".to_owned());
    token.example = Some("koyeb-api-token".to_owned());
    vec![token]
}

pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many(secret_definitions());
}

pub struct Config {
    pub base_url: String,
    pub us_region: String,
    pub eu_region: String,
    pub cpu_instance: String,
    pub request_timeout: Duration,
    pub poll_interval: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            base_url: KOYEB_API.into(),
            us_region: "was".into(),
            eu_region: "fra".into(),
            cpu_instance: "large".into(),
            request_timeout: Duration::from_secs(30),
            poll_interval: Duration::from_secs(5),
        }
    }
}

pub struct Koyeb {
    client: ServiceClient,
    config: Config,
    capabilities: Capabilities,
    writes: Mutex<()>,
}

impl Koyeb {
    pub fn new(token: &str, config: Config) -> Result<Self, Error> {
        let url = Url::parse(&config.base_url).map_err(|_| Error::InvalidProviderResponse)?;
        if token.trim().is_empty() || config.poll_interval.is_zero() || !secure_endpoint(&url) {
            return Err(Error::Unavailable);
        }
        let client = ServiceClient::new(
            url.as_str(),
            Some((header::AUTHORIZATION, format!("Bearer {token}"))),
            config.request_timeout,
        )
        .map_err(transport)?;
        let accelerators = std::iter::once("cpu")
            .chain(KOYEB_GPUS.iter().map(|(model, _)| *model))
            .map(str::to_owned)
            .collect();
        Ok(Self {
            client,
            config,
            capabilities: Capabilities {
                accelerators,
                regions: [
                    "us",
                    "eu",
                    "was",
                    "fra",
                    "par",
                    "sin",
                    "tyo",
                    "aws-us-east-1",
                ]
                .map(str::to_owned)
                .to_vec(),
                scale_to_zero: true,
                idle_timeout_range: (300, 43_200),
                platform_auth: false,
                cold_start_hint: Some(
                    "Deep sleep usually wakes in one to five seconds before model initialization."
                        .into(),
                ),
            },
            writes: Mutex::new(()),
        })
    }

    pub fn from_env() -> Result<Self, Error> {
        Self::new(
            &std::env::var("KOYEB_API_TOKEN").map_err(|_| Error::Unavailable)?,
            Config::default(),
        )
    }

    async fn call(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, &str)],
        payload: Option<&Value>,
    ) -> Result<Option<Value>, Error> {
        let mut segments = Vec::with_capacity(path.len() + 1);
        segments.push("v1");
        segments.extend_from_slice(path);
        let mut request = self.client.request(method, &segments).map_err(transport)?;
        if !query.is_empty() {
            request = request.query(query);
        }
        if let Some(payload) = payload {
            request = request.json(payload);
        }
        let response = send(request).await.map_err(transport)?;
        if matches!(response.status().as_u16(), 404 | 204) {
            return Ok(None);
        }
        json(accepted(response).map_err(transport)?)
            .await
            .map(Some)
            .map_err(transport)
    }

    async fn service(&self, id: &str) -> Result<Option<Service>, Error> {
        field(
            self.call(Method::GET, &["services", id], &[], None).await?,
            "service",
        )
    }

    async fn app(&self, id: &str) -> Result<Option<App>, Error> {
        field(
            self.call(Method::GET, &["apps", id], &[], None).await?,
            "app",
        )
    }

    async fn services(&self, filter: Option<(&str, &str)>) -> Result<Vec<Service>, Error> {
        let mut output = Vec::new();
        for page in 0..100 {
            let offset = (page * 100).to_string();
            let mut query = vec![("limit", "100"), ("offset", offset.as_str())];
            query.extend(filter);
            let response = self
                .call(Method::GET, &["services"], &query, None)
                .await?
                .unwrap_or_default();
            let next = response["has_next"] == true;
            let count = if let Some(records) = field::<Vec<Service>>(Some(response), "services")? {
                let count = records.len();
                output.extend(records);
                count
            } else {
                0
            };
            if !next || count == 0 {
                return Ok(output);
            }
        }
        Err(Error::InvalidProviderResponse)
    }

    async fn definition(&self, service: &Service) -> Result<Option<Value>, Error> {
        let Some(id) = &service.deployment else {
            return Ok(None);
        };
        let response = self
            .call(Method::GET, &["deployments", id], &[], None)
            .await?
            .unwrap_or_default();
        Ok(response["deployment"].get("definition").cloned())
    }

    async fn view(
        &self,
        service: Service,
        app: Option<App>,
        known: Option<(&EndpointSpec, &str)>,
    ) -> Result<Endpoint, Error> {
        let url = app
            .and_then(|app| {
                app.domains.into_iter().find_map(|domain| {
                    Host::parse(domain.name.as_deref()?)
                        .ok()
                        .and_then(|host| match host {
                            Host::Domain(domain) => Some(format!("https://{domain}")),
                            _ => None,
                        })
                })
            })
            .unwrap_or_default();
        let (accelerator, scaling, region) = if let Some((known, region)) = known {
            (known.accelerator.clone(), known.scaling, region.to_owned())
        } else {
            let definition = self.definition(&service).await?.unwrap_or_default();
            let hardware = definition["instance_types"][0]["type"].as_str();
            let accelerator = KOYEB_GPUS
                .iter()
                .find(|(model, _)| Some(*model) == hardware)
                .map_or(Accelerator::Cpu, |(model, vram)| Accelerator::Gpu {
                    min_vram_gb: NonZeroU16::new(*vram).unwrap(),
                    model: Some((*model).into()),
                });
            let scaling = &definition["scalings"][0];
            let target = |key: &str| {
                scaling["targets"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find_map(|entry| as_u32(&entry[key]["value"]))
            };
            let scaling = Scaling {
                min_instances: as_u32(&scaling["min"]).unwrap_or(0),
                max_instances: as_u32(&scaling["max"])
                    .and_then(NonZeroU32::new)
                    .unwrap_or(NonZeroU32::MIN),
                idle_timeout_seconds: target("sleep_idle_delay").unwrap_or(300),
                concurrency: target("concurrent_requests").and_then(NonZeroU32::new),
            };
            (
                accelerator,
                scaling,
                definition["regions"][0]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            )
        };
        let status = status(&service.status);
        Ok(Endpoint {
            id: service.id,
            name: service.name,
            provider: "koyeb".into(),
            url,
            status,
            region,
            accelerator,
            scaling,
            created_at: service.created_at,
            error: (status == EndpointStatus::Failed)
                .then(|| "Koyeb reported an unhealthy deployment".into()),
        })
    }

    async fn apply(
        &self,
        spec: &EndpointSpec,
        definition: &Value,
    ) -> Result<(Service, App), Error> {
        let _guard = self.writes.lock().await;
        let response = self
            .call(Method::GET, &["apps"], &[("name", &spec.name)], None)
            .await?;
        let apps: Vec<App> = field(response, "apps")?.unwrap_or_default();
        let app = if let Some(app) = apps.into_iter().find(|app| app.name == spec.name) {
            app
        } else {
            field(
                self.call(
                    Method::POST,
                    &["apps"],
                    &[],
                    Some(&json!({"name":spec.name})),
                )
                .await?,
                "app",
            )?
            .ok_or(Error::InvalidProviderResponse)?
        };
        let services = self.services(Some(("app_id", &app.id))).await?;
        let write = if let Some(service) = services
            .into_iter()
            .find(|service| service.name == spec.name)
        {
            self.call(
                Method::PUT,
                &["services", &service.id],
                &[],
                Some(&json!({"definition":definition})),
            )
            .await?
        } else {
            self.call(
                Method::POST,
                &["services"],
                &[],
                Some(&json!({"app_id":app.id,"definition":definition})),
            )
            .await?
        };
        let service = field(write, "service")?.ok_or(Error::InvalidProviderResponse)?;
        Ok((service, app))
    }
}

#[async_trait]
impl Provider for Koyeb {
    fn name(&self) -> &str {
        "koyeb"
    }
    fn capabilities(&self) -> &Capabilities {
        &self.capabilities
    }

    async fn deploy(&self, spec: &EndpointSpec, options: DeployOptions) -> Result<Endpoint, Error> {
        assert_deployable(spec, &self.capabilities)?;
        let region = match spec.region.as_str() {
            "eu" => &self.config.eu_region,
            "us" => &self.config.us_region,
            _ => &spec.region,
        };
        let definition = to_definition(spec, region, &self.config.cpu_instance)?;
        let (initial, app) = self.apply(spec, &definition).await?;
        if let Some(progress) = &options.progress {
            progress(EndpointStatus::Deploying);
        }
        let deadline = options.timeout.unwrap_or(Duration::from_secs(15 * 60));
        let last = tokio::time::timeout(deadline, async {
            loop {
                if let Some(service) = self.service(&initial.id).await?.filter(|service| {
                    matches!(
                        status(&service.status),
                        EndpointStatus::Ready | EndpointStatus::Failed
                    )
                }) {
                    return Ok(service);
                }
                tokio::time::sleep(self.config.poll_interval).await;
            }
        })
        .await;
        let mut endpoint = match last {
            Ok(service) => {
                self.view(
                    service?,
                    self.app(&app.id).await?.or(Some(app)),
                    Some((spec, region)),
                )
                .await?
            }
            Err(_) => {
                let mut view = self.view(initial, Some(app), Some((spec, region))).await?;
                view.status = EndpointStatus::Failed;
                view.error = Some("model endpoint health deadline elapsed".into());
                view
            }
        };
        if endpoint.status == EndpointStatus::Ready && endpoint.url.is_empty() {
            endpoint.status = EndpointStatus::Failed;
            endpoint.error = Some("provider did not report a serving domain".into());
        }
        if let Some(progress) = &options.progress {
            progress(endpoint.status);
        }
        Ok(endpoint)
    }

    async fn get(&self, id: &str) -> Result<Option<Endpoint>, Error> {
        let Some(service) = self.service(id).await? else {
            return Ok(None);
        };
        let app = self.app(&service.app_id).await?;
        self.view(service, app, None).await.map(Some)
    }

    async fn list(&self) -> Result<Vec<Endpoint>, Error> {
        let mut endpoints = Vec::new();
        for service in self.services(None).await? {
            let app = self.app(&service.app_id).await?;
            if app.as_ref().is_some_and(|app| app.name == service.name) {
                endpoints.push(self.view(service, app, None).await?);
            }
        }
        Ok(endpoints)
    }

    async fn scale(&self, id: &str, scaling: Scaling) -> Result<Endpoint, Error> {
        assert_scaling(scaling, &self.capabilities)?;
        let _guard = self.writes.lock().await;
        let service = self.service(id).await?.ok_or(Error::Rejected(404))?;
        let app = self
            .app(&service.app_id)
            .await?
            .filter(|app| app.name == service.name)
            .ok_or(Error::Rejected(403))?;
        let mut definition = self
            .definition(&service)
            .await?
            .filter(Value::is_object)
            .ok_or(Error::InvalidProviderResponse)?;
        definition["scalings"] = scaling_body(scaling);
        let updated = field(
            self.call(
                Method::PUT,
                &["services", id],
                &[],
                Some(&json!({"definition":definition})),
            )
            .await?,
            "service",
        )?
        .ok_or(Error::InvalidProviderResponse)?;
        let mut endpoint = self.view(updated, Some(app), None).await?;
        endpoint.scaling = scaling;
        Ok(endpoint)
    }

    async fn remove(&self, id: &str) -> Result<(), Error> {
        let _guard = self.writes.lock().await;
        let Some(service) = self.service(id).await? else {
            return Ok(());
        };
        let app = self
            .app(&service.app_id)
            .await?
            .filter(|app| app.name == service.name)
            .ok_or(Error::Rejected(403))?;
        let services = self.services(Some(("app_id", &app.id))).await?;
        if services.iter().any(|item| item.id != id) {
            return Err(Error::Rejected(409));
        }
        self.call(Method::DELETE, &["apps", &app.id], &[], None)
            .await?;
        Ok(())
    }

    async fn auth_headers(&self, _: &str) -> Result<AuthHeaders, Error> {
        Ok(AuthHeaders::default())
    }
}

pub fn instance_type_for<'a>(spec: &'a EndpointSpec, cpu: &'a str) -> Result<&'a str, Error> {
    match &spec.accelerator {
        Accelerator::Cpu => Ok(cpu),
        Accelerator::Gpu {
            model: Some(model), ..
        } => Ok(model.as_str()),
        Accelerator::Gpu { min_vram_gb, .. } => KOYEB_GPUS
            .iter()
            .find(|(_, vram)| *vram >= min_vram_gb.get())
            .map(|(model, _)| *model)
            .ok_or(Error::UnsupportedAccelerator),
    }
}

pub fn to_definition(spec: &EndpointSpec, region: &str, cpu: &str) -> Result<Value, Error> {
    let hardware = instance_type_for(spec, cpu)?;
    let environment: BTreeMap<_, _> = spec.env.iter().chain(&spec.secret_env).collect();
    let env = environment
        .into_iter()
        .map(|(key, value)| json!({"key":key,"value":value}))
        .collect::<Vec<_>>();
    let mut docker = json!({"image":spec.image});
    if let Some((entrypoint, arguments)) = spec.command.split_first() {
        docker["entrypoint"] = json!([entrypoint]);
        docker["args"] = json!(arguments);
    }
    Ok(
        json!({"name":spec.name,"type":"WEB","docker":docker,"env":env,
        "ports":[{"port":spec.port,"protocol":"http"}],"routes":[{"port":spec.port,"path":"/"}],
        "regions":[region],"instance_types":[{"type":hardware}],"scalings":scaling_body(spec.scaling),
        "health_checks":[{"grace_period":300,"http":{"port":spec.port,"path":spec.health_path}}]}),
    )
}

fn scaling_body(scaling: Scaling) -> Value {
    let mut targets = Vec::new();
    if scaling.min_instances == 0 {
        targets.push(json!({"sleep_idle_delay":{"value":scaling.idle_timeout_seconds}}));
    }
    if let Some(concurrency) = scaling.concurrency {
        targets.push(json!({"concurrent_requests":{"value":concurrency}}));
    }
    let mut result = json!({"min":scaling.min_instances,"max":scaling.max_instances});
    if !targets.is_empty() {
        result["targets"] = json!(targets);
    }
    json!([result])
}

pub fn status(value: &str) -> EndpointStatus {
    match value {
        "HEALTHY" => EndpointStatus::Ready,
        "PAUSED" => EndpointStatus::ScaledToZero,
        "UNHEALTHY" => EndpointStatus::Failed,
        "DELETING" | "DELETED" => EndpointStatus::Removed,
        _ => EndpointStatus::Deploying,
    }
}

fn transport(error: HttpError) -> Error {
    match error {
        HttpError::Rejected(status) => Error::Rejected(status),
        HttpError::TimedOut => Error::TimedOut,
        HttpError::Unavailable => Error::Unavailable,
        _ => Error::InvalidProviderResponse,
    }
}

fn field<T: serde::de::DeserializeOwned>(
    value: Option<Value>,
    field: &str,
) -> Result<Option<T>, Error> {
    value
        .and_then(|mut value| value.as_object_mut()?.remove(field))
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| Error::InvalidProviderResponse)
}

fn as_u32(value: &Value) -> Option<u32> {
    value.as_u64().and_then(|value| u32::try_from(value).ok())
}

#[derive(Deserialize)]
struct Service {
    id: String,
    name: String,
    app_id: String,
    #[serde(default)]
    status: String,
    #[serde(rename = "latest_deployment_id")]
    deployment: Option<String>,
    created_at: Option<String>,
}

#[derive(Deserialize)]
struct App {
    id: String,
    name: String,
    #[serde(default)]
    domains: Vec<Domain>,
}

#[derive(Deserialize)]
struct Domain {
    name: Option<String>,
}
