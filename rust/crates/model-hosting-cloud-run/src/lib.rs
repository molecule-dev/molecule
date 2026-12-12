//! Cloud Run v2 model endpoint and service account adapter.

mod tokens;

use std::{
    collections::{BTreeMap, HashSet},
    num::{NonZeroU16, NonZeroU32},
    time::Duration,
};

use async_trait::async_trait;
use http::{HeaderValue, Method, header};
use molecule_api::{
    http::HttpError,
    model_hosting::{
        Accelerator, Access, AuthHeaders, Capabilities, DeployOptions, Endpoint, EndpointSpec,
        EndpointStatus, Error, Provider, Scaling, assert_deployable, assert_scaling,
    },
    secrets::{Definition, Definitions},
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde_json::{Value, json};
use tokio::sync::Mutex;
use url::Url;

use tokens::TokenSource;

pub const CLOUD_RUN_API: &str = "https://run.googleapis.com";
pub const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const CLOUD_PLATFORM_SCOPE: &str = "https://www.googleapis.com/auth/cloud-platform";
pub const MANAGED_LABEL: &str = "molecule-model-hosting";
pub const CLOUD_RUN_GPU_REGIONS: &[&str] = &[
    "asia-southeast1",
    "asia-south1",
    "europe-west1",
    "europe-west4",
    "us-central1",
    "us-east4",
];

pub struct Config {
    pub admin_url: String,
    pub token_url: String,
    pub us_region: String,
    pub eu_region: String,
    pub runtime_service_account: Option<String>,
    pub request_timeout: Duration,
    pub poll_interval: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            admin_url: CLOUD_RUN_API.into(),
            token_url: GOOGLE_TOKEN_URL.into(),
            us_region: "us-central1".into(),
            eu_region: "europe-west4".into(),
            runtime_service_account: None,
            request_timeout: Duration::from_secs(30),
            poll_interval: Duration::from_secs(5),
        }
    }
}

pub struct CloudRun {
    project: String,
    config: Config,
    token: TokenSource,
    admin: ServiceClient,
    capabilities: Capabilities,
    writes: Mutex<()>,
}

impl CloudRun {
    pub fn new(project: &str, service_account: &str, config: Config) -> Result<Self, Error> {
        if !label(project)
            || !label(&config.us_region)
            || !label(&config.eu_region)
            || config.poll_interval.is_zero()
        {
            return Err(Error::Unavailable);
        }
        let admin = Url::parse(&config.admin_url).map_err(|_| Error::Unavailable)?;
        if !secure_endpoint(&admin) {
            return Err(Error::Unavailable);
        }
        let admin =
            ServiceClient::new(admin.as_str(), None, config.request_timeout).map_err(transport)?;
        let token = TokenSource::new(service_account, &config.token_url, config.request_timeout)?;
        let mut regions = vec!["us".to_owned(), "eu".to_owned()];
        for region in CLOUD_RUN_GPU_REGIONS
            .iter()
            .copied()
            .chain([config.us_region.as_str(), config.eu_region.as_str()])
        {
            if !regions.iter().any(|existing| existing == region) {
                regions.push(region.into());
            }
        }
        Ok(Self {
            project:project.into(),config,token,admin,writes:Mutex::new(()),
            capabilities:Capabilities {
                accelerators:vec!["cpu".into(),"nvidia-l4".into()],regions,scale_to_zero:true,
                idle_timeout_range:(0,86_400),platform_auth:true,
                cold_start_hint:Some("L4 instances typically boot in approximately five seconds before model initialization.".into()),
            },
        })
    }

    pub fn from_env() -> Result<Self, Error> {
        Self::new(
            &std::env::var("GOOGLE_CLOUD_PROJECT").map_err(|_| Error::Unavailable)?,
            &std::env::var("GOOGLE_SERVICE_ACCOUNT_JSON").map_err(|_| Error::Unavailable)?,
            Config::default(),
        )
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut project = Definition::required(
            "GOOGLE_CLOUD_PROJECT",
            "Google Cloud project — The project id the model endpoints run in (Cloud Run API enabled, billing on).",
        );
        project.help_url =
            Some("https://console.cloud.google.com/projectselector2/home/dashboard".into());
        project.example = Some("acme-models-123456".into());
        definitions.register(project);

        let mut account = Definition::required(
            "GOOGLE_SERVICE_ACCOUNT_JSON",
            "Google service account key — The key file contents (JSON) of a service account with the Cloud Run Admin role, and Cloud Run Invoker on the services it calls.",
        );
        account.help_url =
            Some("https://console.cloud.google.com/iam-admin/serviceaccounts".into());
        account.example = Some(
            r#"{"type":"service_account","client_email":"…","project_id":"acme-models"}"#.into(),
        );
        definitions.register(account);
    }

    fn region<'a>(&'a self, region: &'a str) -> &'a str {
        match region {
            "us" => &self.config.us_region,
            "eu" => &self.config.eu_region,
            _ => region,
        }
    }

    fn name_parts<'a>(&self, name: &'a str) -> Result<(&'a str, &'a str), Error> {
        let mut parts = name.split('/');
        match (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) {
            (
                Some("projects"),
                Some(project),
                Some("locations"),
                Some(region),
                Some("services"),
                Some(id),
                None,
            ) if project == self.project && label(region) && label(id) => Ok((region, id)),
            _ => Err(Error::Rejected(403)),
        }
    }

    async fn call(
        &self,
        method: Method,
        region: &str,
        id: Option<&str>,
        query: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Option<Value>, Error> {
        let mut path = vec![
            "v2",
            "projects",
            &self.project,
            "locations",
            region,
            "services",
        ];
        path.extend(id);
        let token = self.token.access().await?;
        let mut authorization = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| Error::InvalidProviderResponse)?;
        authorization.set_sensitive(true);
        let mut request = self
            .admin
            .request(method, &path)
            .map_err(transport)?
            .header(header::AUTHORIZATION, authorization);
        if !query.is_empty() {
            request = request.query(query);
        }
        if let Some(body) = body {
            request = request.json(body);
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

    async fn service(&self, name: &str) -> Result<Option<Value>, Error> {
        let (region, id) = self.name_parts(name)?;
        self.call(Method::GET, region, Some(id), &[], None).await
    }

    async fn owned_service(&self, name: &str) -> Result<Option<Value>, Error> {
        let service = self.service(name).await?;
        if let Some(service) = &service {
            if service["name"].as_str() != Some(name) || !owned(service) {
                return Err(Error::Rejected(403));
            }
        }
        Ok(service)
    }

    async fn update(&self, name: &str, body: &Value, mask: &[(&str, &str)]) -> Result<(), Error> {
        let (region, id) = self.name_parts(name)?;
        self.call(Method::PATCH, region, Some(id), mask, Some(body))
            .await?
            .ok_or(Error::Rejected(404))?;
        Ok(())
    }
}

#[async_trait]
impl Provider for CloudRun {
    fn name(&self) -> &str {
        "cloud-run"
    }

    fn capabilities(&self) -> &Capabilities {
        &self.capabilities
    }

    async fn deploy(&self, spec: &EndpointSpec, options: DeployOptions) -> Result<Endpoint, Error> {
        assert_deployable(spec, &self.capabilities)?;
        let region = self.region(&spec.region);
        if let Accelerator::Gpu { min_vram_gb, .. } = spec.accelerator {
            if !CLOUD_RUN_GPU_REGIONS.contains(&region) || min_vram_gb.get() > 24 {
                return Err(Error::UnsupportedAccelerator);
            }
        }
        let name = format!(
            "projects/{}/locations/{region}/services/{}",
            self.project, spec.name
        );
        let body = to_run_service(spec, self.config.runtime_service_account.as_deref());
        {
            let _guard = self.writes.lock().await;
            if self.owned_service(&name).await?.is_some() {
                self.update(&name, &body, &[]).await?;
            } else {
                self.call(
                    Method::POST,
                    region,
                    None,
                    &[("serviceId", &spec.name)],
                    Some(&body),
                )
                .await?
                .ok_or(Error::Rejected(404))?;
            }
        }
        if let Some(progress) = &options.progress {
            progress(EndpointStatus::Deploying);
        }
        let deadline = options.timeout.unwrap_or(Duration::from_secs(15 * 60));
        let mut last = service_endpoint(&json!({"name":name,"template":body["template"]}))?;
        let result = tokio::time::timeout(deadline, async {
            loop {
                if let Some(service) = self.owned_service(&name).await? {
                    last = service_endpoint(&service)?;
                    if last.status != EndpointStatus::Deploying {
                        return Ok::<(), Error>(());
                    }
                }
                tokio::time::sleep(self.config.poll_interval).await;
            }
        })
        .await;
        match result {
            Ok(result) => result?,
            Err(_) => {
                last.status = EndpointStatus::Failed;
                last.error = Some("model endpoint health deadline elapsed".into());
            }
        }
        last.accelerator = spec.accelerator.clone();
        if let Some(progress) = options.progress {
            progress(last.status);
        }
        Ok(last)
    }

    async fn get(&self, id: &str) -> Result<Option<Endpoint>, Error> {
        self.owned_service(id)
            .await?
            .as_ref()
            .map(service_endpoint)
            .transpose()
    }

    async fn list(&self) -> Result<Vec<Endpoint>, Error> {
        let mut output = Vec::new();
        for region in [self.region("us"), self.region("eu")]
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>()
        {
            let mut token = String::new();
            let mut seen = HashSet::new();
            loop {
                let query = if token.is_empty() {
                    vec![]
                } else {
                    vec![("pageToken", token.as_str())]
                };
                let result = self
                    .call(Method::GET, region, None, &query, None)
                    .await?
                    .unwrap_or_default();
                if let Some(services) = result["services"].as_array() {
                    for service in services.iter().filter(|service| owned(service)) {
                        let endpoint = service_endpoint(service)?;
                        self.name_parts(&endpoint.id)?;
                        output.push(endpoint);
                    }
                }
                let Some(next) = result["nextPageToken"]
                    .as_str()
                    .filter(|token| !token.is_empty())
                else {
                    break;
                };
                if seen.len() >= 100 || !seen.insert(next.to_owned()) {
                    return Err(Error::InvalidProviderResponse);
                }
                token = next.into();
            }
        }
        Ok(output)
    }

    async fn scale(&self, id: &str, scaling: Scaling) -> Result<Endpoint, Error> {
        assert_scaling(scaling, &self.capabilities)?;
        let _guard = self.writes.lock().await;
        let mut service = self.owned_service(id).await?.ok_or(Error::Rejected(404))?;
        let mut template = service["template"]
            .as_object()
            .cloned()
            .ok_or(Error::InvalidProviderResponse)?;
        template.insert("scaling".into(), scaling_body(scaling));
        if let Some(concurrency) = scaling.concurrency {
            template.insert("maxInstanceRequestConcurrency".into(), json!(concurrency));
        }
        let mask = if scaling.concurrency.is_some() {
            "template.scaling,template.maxInstanceRequestConcurrency"
        } else {
            "template.scaling"
        };
        self.update(id, &json!({"template":template}), &[("updateMask", mask)])
            .await?;
        service["template"] = Value::Object(template);
        service_endpoint(&service)
    }

    async fn remove(&self, id: &str) -> Result<(), Error> {
        let _guard = self.writes.lock().await;
        if self.owned_service(id).await?.is_some() {
            let (region, service) = self.name_parts(id)?;
            self.call(Method::DELETE, region, Some(service), &[], None)
                .await?;
        }
        Ok(())
    }

    async fn auth_headers(&self, id: &str) -> Result<AuthHeaders, Error> {
        let service = self.owned_service(id).await?.ok_or(Error::Rejected(404))?;
        let audience = service["uri"]
            .as_str()
            .and_then(valid_run_url)
            .ok_or(Error::InvalidProviderResponse)?;
        let mut headers = AuthHeaders::default();
        if service["invokerIamDisabled"] != true {
            let token = self.token.identity(audience).await?;
            headers.insert(
                header::AUTHORIZATION,
                HeaderValue::from_str(&format!("Bearer {token}"))
                    .map_err(|_| Error::InvalidProviderResponse)?,
            );
        }
        Ok(headers)
    }
}

pub fn to_run_service(spec: &EndpointSpec, runtime_account: Option<&str>) -> Value {
    let gpu = matches!(spec.accelerator, Accelerator::Gpu { .. });
    let cpu = spec
        .cpu_cores()
        .unwrap_or(if gpu { 4.0 } else { 2.0 })
        .max(if gpu { 4.0 } else { 1.0 });
    let cpu_str = if cpu.fract() == 0.0 {
        (cpu as u64).to_string()
    } else {
        cpu.to_string()
    };
    let memory = spec
        .memory_mb
        .map_or(if gpu { 16_384 } else { 4096 }, NonZeroU32::get)
        .max(if gpu { 16_384 } else { 512 });
    let mut limits = json!({"cpu":cpu_str,"memory":format!("{memory}Mi")});
    if gpu {
        limits["nvidia.com/gpu"] = json!("1");
    }
    let env = spec
        .env
        .iter()
        .chain(&spec.secret_env)
        .collect::<BTreeMap<_, _>>()
        .into_iter()
        .map(|(name, value)| json!({"name":name,"value":value}))
        .collect::<Vec<_>>();
    let mut container = json!({
        "image":spec.image,"ports":[{"containerPort":spec.port}],
        "resources":{"limits":limits,"cpuIdle":!gpu,"startupCpuBoost":true},
        "startupProbe":{"httpGet":{"path":spec.health_path,"port":spec.port},"periodSeconds":10,"timeoutSeconds":5,"failureThreshold":60}
    });
    if !env.is_empty() {
        container["env"] = json!(env);
    }
    if let Some((command, args)) = spec.command.split_first() {
        container["command"] = json!([command]);
        container["args"] = json!(args);
    }
    let mut template = json!({"containers":[container],"scaling":scaling_body(spec.scaling)});
    if let Accelerator::Gpu { model, .. } = &spec.accelerator {
        template["nodeSelector"] = json!({"accelerator":model.as_deref().unwrap_or("nvidia-l4")});
        template["gpuZonalRedundancyDisabled"] = json!(true);
    }
    if let Some(concurrency) = spec.scaling.concurrency {
        template["maxInstanceRequestConcurrency"] = json!(concurrency);
    }
    if let Some(account) = runtime_account.filter(|account| !account.is_empty()) {
        template["serviceAccount"] = json!(account);
    }
    json!({"labels":{"managed-by":MANAGED_LABEL},"ingress":"INGRESS_TRAFFIC_ALL",
        "invokerIamDisabled":spec.access==Access::Public,"template":template})
}

fn scaling_body(scaling: Scaling) -> Value {
    json!({"minInstanceCount":scaling.min_instances,"maxInstanceCount":scaling.max_instances})
}

pub fn service_endpoint(service: &Value) -> Result<Endpoint, Error> {
    let id = service["name"]
        .as_str()
        .ok_or(Error::InvalidProviderResponse)?;
    let parts = id.split('/').collect::<Vec<_>>();
    let ["projects", _project, "locations", region, "services", name] = parts.as_slice() else {
        return Err(Error::InvalidProviderResponse);
    };
    let template = &service["template"];
    let state = service["terminalCondition"]["state"]
        .as_str()
        .unwrap_or_default();
    let status = match (state, service["reconciling"] == true) {
        ("CONDITION_FAILED", _) => EndpointStatus::Failed,
        ("CONDITION_SUCCEEDED", false) => EndpointStatus::Ready,
        _ => EndpointStatus::Deploying,
    };
    let scaling = &template["scaling"];
    let accelerator = match (
        template["containers"][0]["resources"]["limits"]["nvidia.com/gpu"].as_str(),
        template["nodeSelector"]["accelerator"].as_str(),
    ) {
        (Some(_), Some(model)) => Accelerator::Gpu {
            min_vram_gb: NonZeroU16::new(24).unwrap(),
            model: Some(model.into()),
        },
        _ => Accelerator::Cpu,
    };
    Ok(Endpoint {
        id: id.into(),
        name: (*name).into(),
        provider: "cloud-run".into(),
        region: (*region).into(),
        url: service["uri"]
            .as_str()
            .and_then(valid_run_url)
            .unwrap_or_default()
            .into(),
        status,
        accelerator,
        scaling: Scaling {
            min_instances: number(&scaling["minInstanceCount"]).unwrap_or_default(),
            max_instances: number(&scaling["maxInstanceCount"])
                .and_then(NonZeroU32::new)
                .unwrap_or(NonZeroU32::MIN),
            idle_timeout_seconds: 0,
            concurrency: number(&template["maxInstanceRequestConcurrency"])
                .and_then(NonZeroU32::new),
        },
        created_at: service["createTime"].as_str().map(str::to_owned),
        error: (status == EndpointStatus::Failed)
            .then(|| "Cloud Run reported an unhealthy revision".into()),
    })
}

fn number(value: &Value) -> Option<u32> {
    value.as_u64().and_then(|number| u32::try_from(number).ok())
}

fn valid_run_url(raw: &str) -> Option<&str> {
    let url = Url::parse(raw).ok()?;
    let host = url.host_str()?;
    (url.scheme() == "https"
        && secure_endpoint(&url)
        && host.ends_with(".run.app")
        && url.path() == "/"
        && url.query().is_none())
    .then_some(raw)
}

fn owned(service: &Value) -> bool {
    service["labels"]["managed-by"] == MANAGED_LABEL
}

fn label(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn transport(error: HttpError) -> Error {
    match error {
        HttpError::Rejected(status) => Error::Rejected(status),
        HttpError::TimedOut => Error::TimedOut,
        HttpError::Unavailable => Error::Unavailable,
        _ => Error::InvalidProviderResponse,
    }
}
