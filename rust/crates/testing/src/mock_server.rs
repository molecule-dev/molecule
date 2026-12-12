//! A loopback fixture server with per-request and persistent response controls.

mod directory;
mod fixtures;
pub mod scanner;
pub mod seed;
pub mod semantic;

use std::{
    collections::BTreeMap,
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use molecule_api::middleware::validation::{coerce_numeric_text, trim_coercion_whitespace};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::oneshot, task::JoinHandle, time};
use url::form_urlencoded;

pub use fixtures::{Endpoint, Fixture, FixtureSet, InvalidRoute, MatchedRoute, Routes};

use crate::lock;

/// Maximum wait applied to either a configured or a requested fixture delay, in milliseconds.
pub const MAX_MOCK_DELAY_MS: u64 = 60_000;
const MAX_BODY: usize = 100 * 1024;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Scenario {
    #[default]
    Success,
    Empty,
    Error,
    Unauthorized,
}

impl Scenario {
    pub fn parse(value: &str) -> Option<Self> {
        match trim_coercion_whitespace(value)
            .to_ascii_lowercase()
            .as_str()
        {
            "success" => Some(Self::Success),
            "empty" => Some(Self::Empty),
            "error" => Some(Self::Error),
            "unauthorized" => Some(Self::Unauthorized),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ResponseState {
    pub state: Scenario,
    pub delay: Option<Duration>,
    pub status: Option<StatusCode>,
}

impl ResponseState {
    pub const fn success() -> Self {
        Self {
            state: Scenario::Success,
            delay: None,
            status: None,
        }
    }

    pub const fn empty() -> Self {
        Self {
            state: Scenario::Empty,
            delay: None,
            status: None,
        }
    }

    pub const fn error() -> Self {
        Self {
            state: Scenario::Error,
            delay: None,
            status: Some(StatusCode::INTERNAL_SERVER_ERROR),
        }
    }

    pub const fn unauthorized() -> Self {
        Self {
            state: Scenario::Unauthorized,
            delay: None,
            status: Some(StatusCode::UNAUTHORIZED),
        }
    }

    pub fn parse_or_default(value: &str) -> Self {
        match Scenario::parse(value) {
            Some(Scenario::Success) | None => Self::success(),
            Some(Scenario::Empty) => Self::empty(),
            Some(Scenario::Error) => Self::error(),
            Some(Scenario::Unauthorized) => Self::unauthorized(),
        }
    }
}

pub struct Config {
    pub address: SocketAddr,
    pub default_state: Scenario,
    pub default_delay: Duration,
    pub endpoint_states: BTreeMap<String, ResponseState>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            address: SocketAddr::from((Ipv4Addr::LOCALHOST, 4000)),
            default_state: Scenario::Success,
            default_delay: Duration::ZERO,
            endpoint_states: BTreeMap::new(),
        }
    }
}

struct Settings {
    default: Scenario,
    endpoint: BTreeMap<String, ResponseState>,
}

struct App {
    name: String,
    routes: Routes,
    default_delay: Duration,
    settings: Mutex<Settings>,
}

pub struct MockServer {
    address: SocketAddr,
    fixtures: FixtureSet,
    app: Arc<App>,
    stop: Option<oneshot::Sender<()>>,
    task: JoinHandle<io::Result<()>>,
}

impl MockServer {
    pub async fn start(config: Config, fixtures: FixtureSet) -> io::Result<Self> {
        let routes = Routes::new(fixtures.endpoints.clone())
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
        let app = Arc::new(App {
            name: fixtures.app_type.clone(),
            routes,
            default_delay: config.default_delay,
            settings: Mutex::new(Settings {
                default: config.default_state,
                endpoint: config.endpoint_states,
            }),
        });
        let listener = TcpListener::bind(config.address).await?;
        let address = listener.local_addr()?;
        let router = Router::new().fallback(dispatch).with_state(app.clone());
        let (stop, stopped) = oneshot::channel();
        let task = tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async move {
                    let _ = stopped.await;
                })
                .await
        });
        Ok(Self {
            address,
            fixtures,
            app,
            stop: Some(stop),
            task,
        })
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    pub fn port(&self) -> u16 {
        self.address.port()
    }

    pub fn host(&self) -> IpAddr {
        self.address.ip()
    }

    pub fn app_type(&self) -> &str {
        &self.fixtures.app_type
    }

    pub fn fixtures(&self) -> &FixtureSet {
        &self.fixtures
    }

    pub fn set_state(&self, key: impl Into<String>, state: ResponseState) {
        lock(&self.app.settings).endpoint.insert(key.into(), state);
    }

    pub fn clear_state(&self, key: &str) {
        lock(&self.app.settings).endpoint.remove(key);
    }

    pub fn set_default_state(&self, state: Scenario) {
        lock(&self.app.settings).default = state;
    }

    pub async fn close(mut self) -> io::Result<()> {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        match time::timeout(Duration::from_secs(2), &mut self.task).await {
            Ok(result) => result.map_err(io::Error::other)?,
            Err(_) => {
                self.task.abort();
                let _ = (&mut self.task).await;
                Ok(())
            }
        }
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        if self.stop.is_some() {
            self.task.abort();
        }
    }
}

fn json_response(status: StatusCode, body: Value) -> Response {
    if matches!(status, StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED) || body.is_null() {
        status.into_response()
    } else {
        (status, Json(body)).into_response()
    }
}

async fn dispatch(State(app): State<Arc<App>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let method = parts.method;
    let path = parts.uri.path();
    let preflight = method == Method::OPTIONS;
    let (request_state, invalid) = if preflight {
        (ResponseState::default(), None)
    } else {
        request_controls(
            &parts.headers,
            parts.uri.query().unwrap_or_default(),
            lock(&app.settings).default,
            app.default_delay,
        )
    };
    let mut response = if preflight {
        StatusCode::NO_CONTENT.into_response()
    } else if matches!(method, Method::GET | Method::HEAD)
        && path
            .strip_suffix('/')
            .unwrap_or(path)
            .eq_ignore_ascii_case("/health")
    {
        Json(json!({"status":"ok","appType":app.name,"endpoints":app.routes.len()})).into_response()
    } else if path
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("/api/"))
    {
        let valid = validate_body(&parts.headers, body).await;
        if let Err(status) = valid {
            (status, Json(json!({"error":"Invalid request body"}))).into_response()
        } else if let Some(matched) = app.routes.find(method.as_str(), path) {
            let state = effective_state(&app, &matched, request_state);
            if let Some(delay) = state.delay {
                time::sleep(delay.min(Duration::from_millis(MAX_MOCK_DELAY_MS))).await;
            }
            let (status, body) = matched.serve(state);
            json_response(status, body)
        } else {
            let (status, body) = unmatched(&method, request_state.state);
            let mut response = json_response(status, body);
            response
                .headers_mut()
                .insert("x-mock-unmatched", HeaderValue::from_static("true"));
            response
        }
    } else {
        StatusCode::NOT_FOUND.into_response()
    };
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, DELETE, OPTIONS, PATCH"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(
            "Content-Type, Authorization, X-Mock-State, X-Mock-Delay, X-Mock-Status",
        ),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("86400"),
    );
    if let Some(invalid) = invalid {
        headers.insert("x-mock-invalid-state", invalid);
    }
    response
}

fn effective_state(app: &App, route: &MatchedRoute<'_>, request: ResponseState) -> ResponseState {
    let settings = lock(&app.settings);
    let endpoint = &settings.endpoint;
    let bare_path = route
        .path
        .strip_prefix("/api/")
        .map(|rest| format!("/{rest}"))
        .unwrap_or_else(|| route.path.to_owned());
    let override_ = endpoint
        .get(route.key)
        .or_else(|| endpoint.get(&format!("{} {}", route.method, route.path)))
        .or_else(|| endpoint.get(&format!("{} {bare_path}", route.method)));
    override_.map_or(request, |endpoint| ResponseState {
        state: endpoint.state,
        status: endpoint.status.or(request.status),
        delay: endpoint.delay.or(request.delay),
    })
}

fn request_controls(
    headers: &HeaderMap,
    query: &str,
    default: Scenario,
    delay: Duration,
) -> (ResponseState, Option<HeaderValue>) {
    let args: Vec<_> = form_urlencoded::parse(query.as_bytes()).collect();
    let control = |key: &str, header: &str| {
        let mut matches = args
            .iter()
            .filter(|(query, _)| query == key)
            .map(|(_, value)| value.as_ref());
        matches
            .next()
            .filter(|value| matches.next().is_none() && !value.is_empty())
            .or_else(|| {
                headers
                    .get(header)
                    .and_then(|header| header.to_str().ok())
                    .filter(|value| !value.is_empty())
            })
    };
    let raw = control("_state", "x-mock-state");
    let typed = raw.and_then(Scenario::parse);
    let invalid = raw
        .filter(|_| typed.is_none())
        .and_then(|value| HeaderValue::from_str(value).ok());
    let milliseconds = control("_delay", "x-mock-delay")
        .map(coerce_numeric_text)
        .filter(|delay| *delay >= 0.0)
        .map(|delay| Duration::from_millis(delay.min(MAX_MOCK_DELAY_MS as f64) as u64));
    let status = control("_status", "x-mock-status")
        .map(coerce_numeric_text)
        .filter(|status| (200.0..600.0).contains(status) && status.fract() == 0.0)
        .and_then(|status| StatusCode::from_u16(status as u16).ok());
    (
        ResponseState {
            state: typed.unwrap_or(default),
            delay: milliseconds.or(Some(delay)),
            status,
        },
        invalid,
    )
}

async fn validate_body(headers: &HeaderMap, body: axum::body::Body) -> Result<(), StatusCode> {
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|header| header.to_str().ok())
        .is_some_and(|media| media.starts_with("application/json"))
    {
        let bytes = to_bytes(body, MAX_BODY)
            .await
            .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
        if !bytes.is_empty() {
            let data: Value =
                serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
            if !(data.is_object() || data.is_array()) {
                return Err(StatusCode::BAD_REQUEST);
            }
        }
    }
    Ok(())
}

fn unmatched(method: &Method, state: Scenario) -> (StatusCode, Value) {
    match state {
        Scenario::Error => (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":"Internal server error"}),
        ),
        Scenario::Unauthorized => (StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized"})),
        _ if method == Method::GET => (StatusCode::OK, json!([])),
        _ if method == Method::DELETE => (StatusCode::NO_CONTENT, Value::Null),
        _ => (StatusCode::OK, json!({})),
    }
}
