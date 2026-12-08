//! Reconcile Fly Machine sandboxes in one app or an explicitly configured namespace.

use std::{
    collections::{BTreeMap, HashSet},
    time::Duration,
};

use async_trait::async_trait;
use http::{Method, StatusCode, header};
use molecule_api::{
    code_sandbox::{Descriptor, Query, SandboxError, SandboxInventory, Status},
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::{Deserialize, de::DeserializeOwned};
use tokio::{
    sync::Mutex,
    time::{Instant, sleep_until},
};
use url::Url;

const MAX_APPS: usize = 200;
const REQUEST_GAP: Duration = Duration::from_millis(225);

pub enum Scope {
    App(String),
    Organization { slug: String, app_prefix: String },
}

pub struct Config {
    pub endpoint: String,
    pub scope: Scope,
    pub metadata_prefix: String,
    pub timeout: Duration,
}

impl Config {
    pub fn for_app(app: impl Into<String>) -> Self {
        Self {
            endpoint: "https://api.machines.dev/v1".into(),
            scope: Scope::App(app.into()),
            metadata_prefix: "molecule-sandbox".into(),
            timeout: Duration::from_secs(20),
        }
    }
}

pub struct FlySandbox {
    client: ServiceClient,
    scope: Scope,
    prefix: String,
    next_request: Mutex<Instant>,
}

impl FlySandbox {
    pub fn new(token: &SecretValue, config: Config) -> Result<Self, SandboxError> {
        if token.expose().is_empty() {
            return Err(SandboxError::MissingCredential);
        }
        let base = Url::parse(&config.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        let valid_scope = match &config.scope {
            Scope::App(app) => label(app),
            Scope::Organization { slug, app_prefix } => label(slug) && label(app_prefix),
        };
        if !secure_endpoint(&base)
            || config.timeout.is_zero()
            || !label(&config.metadata_prefix)
            || !valid_scope
        {
            return Err(SandboxError::InvalidConfiguration);
        }
        Ok(Self {
            client: ServiceClient::new(
                base.as_str(),
                Some((header::AUTHORIZATION, format!("Bearer {}", token.expose()))),
                config.timeout,
            )?,
            scope: config.scope,
            prefix: config.metadata_prefix,
            next_request: Mutex::new(Instant::now()),
        })
    }

    fn allows_app(&self, name: &str) -> bool {
        if !label(name) {
            return false;
        }
        match &self.scope {
            Scope::App(app) => name == app,
            Scope::Organization { app_prefix, .. } => {
                let short = app_prefix[..app_prefix.len().min(42)].trim_end_matches('-');
                [app_prefix.as_str(), short].iter().any(|prefix| {
                    name.strip_prefix(prefix)
                        .is_some_and(|suffix| suffix.starts_with('-') && suffix.len() > 1)
                })
            }
        }
    }

    async fn fetch<T: DeserializeOwned>(
        &self,
        paths: &[&str],
        query: &[(&str, &str)],
    ) -> Result<Option<T>, SandboxError> {
        let mut slot = self.next_request.lock().await;
        sleep_until(*slot).await;
        *slot = Instant::now() + REQUEST_GAP;
        drop(slot);
        let reply = send(self.client.request(Method::GET, paths)?.query(query)).await?;
        if reply.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Ok(Some(json(accepted(reply)?).await?))
    }

    async fn apps(&self) -> Result<Vec<String>, SandboxError> {
        let slug = match &self.scope {
            Scope::App(app) => return Ok(vec![app.clone()]),
            Scope::Organization { slug, .. } => slug,
        };
        let listing: Apps = self
            .fetch(&["apps"], &[("org_slug", slug)])
            .await?
            .ok_or(HttpError::InvalidResponse)?;
        if listing.next_cursor.is_some_and(|cursor| !cursor.is_empty())
            || listing
                .total_apps
                .is_some_and(|count| count != listing.apps.len())
        {
            return Err(HttpError::InvalidResponse.into());
        }
        let mut seen = HashSet::new();
        let mut apps = Vec::new();
        for app in listing.apps {
            if !label(&app.name) || !seen.insert(app.name.clone()) {
                return Err(HttpError::InvalidResponse.into());
            }
            if self.allows_app(&app.name) {
                if apps.len() == MAX_APPS {
                    return Err(HttpError::InvalidResponse.into());
                }
                apps.push(app.name);
            }
        }
        Ok(apps)
    }

    fn descriptor(&self, app: &str, machine: Machine) -> Result<Option<Descriptor>, SandboxError> {
        if !machine_id(&machine.id) {
            return Err(HttpError::InvalidResponse.into());
        }
        let labels = machine.config.metadata.unwrap_or_default();
        let lookup = |key| labels.get(&format!("{}.{key}", self.prefix));
        if lookup("managed").is_none_or(|value| value != "true") {
            return Ok(None);
        }
        let status = match machine.state.as_str() {
            "started" => Status::Running,
            "suspended" | "suspending" => Status::Sleeping,
            "creating" | "starting" | "restarting" | "updating" | "replacing" | "migrated" => {
                Status::Creating
            }
            _ => Status::Stopped,
        };
        let started_at = machine
            .events
            .into_iter()
            .filter(|event| event.kind == "start")
            .filter_map(|event| event.timestamp)
            .min()
            .and_then(chrono::DateTime::from_timestamp_millis);
        Ok(Some(Descriptor {
            id: format!("{app}:{}", machine.id),
            project_id: lookup("projectId").cloned(),
            created_at: machine.created_at.and_then(|value| value.parse().ok()),
            started_at,
            status,
            template_ref: lookup("templateId").cloned().or(machine.config.image),
            volume_name: lookup("volumeName").cloned(),
            labels,
            ports: Vec::new(),
        }))
    }
}

#[async_trait]
impl SandboxInventory for FlySandbox {
    fn name(&self) -> &'static str {
        "flyio"
    }

    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError> {
        let (app, machine) = id
            .split_once(':')
            .ok_or(SandboxError::InvalidConfiguration)?;
        if !self.allows_app(app) || !machine_id(machine) {
            return Err(SandboxError::InvalidConfiguration);
        }
        let inspected: Option<Machine> =
            self.fetch(&["apps", app, "machines", machine], &[]).await?;
        if let Some(inspected) = inspected {
            if inspected.id != machine {
                return Err(HttpError::InvalidResponse.into());
            }
            self.descriptor(app, inspected)
        } else {
            Ok(None)
        }
    }

    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError> {
        let mut sandboxes = Vec::new();
        for app in self.apps().await? {
            let machines: Option<Vec<Machine>> =
                self.fetch(&["apps", &app, "machines"], &[]).await?;
            for machine in machines.into_iter().flatten() {
                if let Some(item) = self
                    .descriptor(&app, machine)?
                    .filter(|item| query.matches(item))
                {
                    sandboxes.push(item);
                }
            }
        }
        Ok(sandboxes)
    }
}

fn label(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name.as_bytes()[name.len() - 1].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn machine_id(id: &str) -> bool {
    id.len() == 14
        && id
            .bytes()
            .all(|byte| matches!(byte,b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Deserialize)]
struct Apps {
    apps: Vec<App>,
    total_apps: Option<usize>,
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct App {
    name: String,
}

#[derive(Default, Deserialize)]
struct MachineConfig {
    image: Option<String>,
    metadata: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
struct Machine {
    id: String,
    #[serde(default)]
    state: String,
    created_at: Option<String>,
    #[serde(default)]
    config: MachineConfig,
    #[serde(default)]
    events: Vec<MachineEvent>,
}

#[derive(Deserialize)]
struct MachineEvent {
    #[serde(default, rename = "type")]
    kind: String,
    timestamp: Option<i64>,
}
