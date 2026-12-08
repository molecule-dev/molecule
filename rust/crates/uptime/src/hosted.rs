use std::time::Duration;

use async_trait::async_trait;
use http::{Method, header::AUTHORIZATION};
use molecule_api::{
    http::HttpError,
    secrets::SecretValue,
    uptime::{ProbeError, ProbeResult, ProbeSpec, Result, Status, UptimeProvider, ValidatedSpec},
};
use molecule_api_http::{
    ServiceClient, body,
    hosted_services::{DEFAULT_SERVICES_URL, is_service_key, secure_services_endpoint},
    json, send,
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use url::Url;

const MIN_INTERVAL_SECONDS: u32 = 60;
const MAX_INTERVAL_SECONDS: u32 = 86_400;
const MAX_HISTORY_LIMIT: u32 = 500;

pub struct HostedOptions {
    pub endpoint: String,
    pub api_key: Option<SecretValue>,
    pub timeout: Duration,
}

impl Default for HostedOptions {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_SERVICES_URL.to_owned(),
            api_key: None,
            timeout: Duration::from_secs(45),
        }
    }
}

impl HostedOptions {
    pub fn from_environment() -> Self {
        let mut options = Self::default();
        if let Ok(endpoint) = std::env::var("MOLECULE_SERVICES_URL") {
            options.endpoint = endpoint;
        }
        options.api_key = std::env::var("MOLECULE_API_KEY").ok().map(SecretValue::new);
        options
    }
}

pub struct PushSubscription {
    pub endpoint: String,
    pub public_key: String,
    pub authentication: SecretValue,
}

#[derive(Default)]
pub enum AlertPush {
    #[default]
    Unchanged,
    Remove,
    Attach(PushSubscription),
}

pub struct MonitorInput {
    pub id: Option<String>,
    pub probe: ProbeSpec,
    pub interval_seconds: u32,
    pub alert_push: AlertPush,
    pub paused: Option<bool>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Monitor {
    pub id: String,
    pub url: String,
    pub spec: ProbeSpec,
    pub interval_seconds: u32,
    pub alerting: bool,
    pub paused: bool,
    pub last_status: Option<Status>,
    pub last_checked_at: Option<String>,
    pub next_run_at: String,
    pub consecutive_fails: u32,
    pub last_alert_at: Option<String>,
    pub created_at: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckView {
    pub checked_at: String,
    pub status: Status,
    pub latency_ms: Option<u64>,
    pub http_status: Option<u16>,
    pub message: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub total: u64,
    pub operational: u64,
    pub degraded: u64,
    pub down: u64,
    pub uptime_percent: Option<f64>,
}

#[derive(Clone, Deserialize)]
pub struct History {
    pub monitor: Monitor,
    pub checks: Vec<CheckView>,
    pub summary: Summary,
}

#[derive(Clone, Deserialize)]
pub struct Removal {
    pub removed: bool,
    pub id: String,
}

pub struct MoleculeUptime {
    client: ServiceClient,
    configured: bool,
}

impl MoleculeUptime {
    pub fn new(options: HostedOptions) -> Result<Self> {
        let endpoint =
            Url::parse(&options.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_services_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let credential = options
            .api_key
            .as_ref()
            .map(SecretValue::expose)
            .filter(|key| !key.is_empty())
            .map(|key| (AUTHORIZATION, format!("Bearer {key}")));
        Ok(Self {
            configured: credential.is_some(),
            client: ServiceClient::new(endpoint.as_str(), credential, options.timeout)?,
        })
    }

    pub async fn schedule_monitor(&self, input: MonitorInput) -> Result<Monitor> {
        if !(MIN_INTERVAL_SECONDS..=MAX_INTERVAL_SECONDS).contains(&input.interval_seconds) {
            return Err(invalid());
        }
        let checked = input.probe.validate().map_err(|_| invalid())?;
        let mut payload = probe_body(&checked);
        payload.insert("intervalSeconds".to_owned(), json!(input.interval_seconds));
        if let Some(id) = input.id {
            payload.insert("id".to_owned(), json!(id));
        }
        if let Some(paused) = input.paused {
            payload.insert("paused".to_owned(), json!(paused));
        }
        let alert_push = match input.alert_push {
            AlertPush::Unchanged => None,
            AlertPush::Remove => Some(Value::Null),
            AlertPush::Attach(push) => Some(json!({
                "endpoint":push.endpoint,
                "keys":{"p256dh":push.public_key,"auth":push.authentication.expose()},
            })),
        };
        if let Some(alert_push) = alert_push {
            payload.insert("alertPush".to_owned(), alert_push);
        }
        #[derive(Deserialize)]
        struct Response {
            monitor: Option<Monitor>,
        }
        let reply: Response = self.post("schedule", Value::Object(payload)).await?;
        reply
            .monitor
            .filter(|monitor| !monitor.id.is_empty())
            .ok_or_else(upstream_failure)
    }

    pub async fn list_monitors(&self) -> Result<Vec<Monitor>> {
        #[derive(Deserialize)]
        struct Response {
            monitors: Option<Vec<Monitor>>,
        }
        let reply: Response = self.post("monitors", json!({})).await?;
        Ok(reply.monitors.unwrap_or_default())
    }

    pub async fn monitor_history(&self, id: &str, limit: Option<u32>) -> Result<History> {
        let limit = limit.unwrap_or(100);
        if id.is_empty() || !(1..=MAX_HISTORY_LIMIT).contains(&limit) {
            return Err(invalid());
        }
        self.post("history", json!({"monitorId":id,"limit":limit}))
            .await
    }

    pub async fn remove_monitor(&self, id: &str) -> Result<Removal> {
        if id.is_empty() {
            return Err(invalid());
        }
        self.post("remove", json!({"id":id})).await
    }

    async fn post<T: DeserializeOwned>(&self, operation: &str, payload: Value) -> Result<T> {
        if !self.configured {
            return Err(service_error(401, "hostedServices.error.tokenInvalid"));
        }
        let request = self
            .client
            .request(Method::POST, &["uptime", operation])?
            .json(&payload);
        let response = send(request).await?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Refusal {
                error_key: Option<String>,
            }
            let key = body(response)
                .await
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Refusal>(&bytes).ok())
                .and_then(|error| error.error_key)
                .filter(|key| is_service_key(key));
            return Err(ProbeError::ProviderRejected { status, key });
        }
        json(response).await.map_err(|error| match error {
            HttpError::InvalidResponse => upstream_failure(),
            other => ProbeError::Transport(other),
        })
    }
}

#[async_trait]
impl UptimeProvider for MoleculeUptime {
    async fn probe(&self, spec: &ProbeSpec) -> Result<ProbeResult> {
        let checked = spec.validate().map_err(|_| invalid())?;
        self.post("probe", Value::Object(probe_body(&checked)))
            .await
    }
}

fn probe_body(spec: &ValidatedSpec<'_>) -> Map<String, Value> {
    let mut out = Map::from_iter([
        ("url".to_owned(), json!(spec.raw_url)),
        ("method".to_owned(), json!(spec.method)),
        ("timeoutMs".to_owned(), json!(spec.timeout_ms)),
        (
            "degradedLatencyMs".to_owned(),
            json!(spec.degraded_latency_ms),
        ),
    ]);
    if let Some(status) = spec.expect_status {
        out.insert("expectStatus".to_owned(), json!(status));
    }
    if let Some(text) = spec.expect_text {
        out.insert("expectText".to_owned(), json!(text));
    }
    out
}

fn invalid() -> ProbeError {
    service_error(400, "hostedServices.error.invalidInput")
}

fn upstream_failure() -> ProbeError {
    service_error(502, "hostedServices.error.upstreamFailed")
}

fn service_error(status: u16, key: &str) -> ProbeError {
    ProbeError::ProviderRejected {
        status,
        key: Some(key.to_owned()),
    }
}
