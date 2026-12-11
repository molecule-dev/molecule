//! Server-sent events and same-connection client posts on the Axum API port.

use std::{collections::VecDeque, convert::Infallible, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, RawQuery, State, rejection::BytesRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse as EventStream},
    },
    routing::get,
};
use futures_util::stream;
use indexmap::IndexSet;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;

use super::{Connection, Options as RoomOptions, Ws, room_name};
use crate::{Frame, Metadata, RealtimeError};

pub struct Options {
    pub keep_alive: Duration,
    pub cors_origin: Option<HeaderValue>,
    pub cors_credentials: bool,
    /// Additional response headers on the stream, such as proxy settings.
    pub stream_headers: HeaderMap,
    /// Allow client posts without credentials for transports exposing only public data.
    pub allow_uncredentialed_posts: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            keep_alive: Duration::from_secs(30),
            cors_origin: None,
            cors_credentials: true,
            stream_headers: HeaderMap::new(),
            allow_uncredentialed_posts: false,
        }
    }
}

impl Options {
    /// Resolves `cors_origin` from `NODE_ENV`, `APP_ORIGIN`, and `SITE_ORIGIN`
    /// matching the TypeScript SSE provider default rules.
    pub fn with_env_cors_origin(mut self) -> Self {
        let origin = resolve_env_cors_origin(
            std::env::var("NODE_ENV").ok().as_deref(),
            std::env::var("APP_ORIGIN").ok().as_deref(),
            std::env::var("SITE_ORIGIN").ok().as_deref(),
        );
        self.cors_origin = HeaderValue::from_str(&origin).ok();
        self
    }
}

/// Resolves the default `Access-Control-Allow-Origin` value from environment inputs.
///
/// Outside `production`, returns `"*"`. In `production`, returns `APP_ORIGIN`,
/// then `SITE_ORIGIN`, falling back to `"*"` if neither is set.
pub fn resolve_env_cors_origin(
    node_env: Option<&str>,
    app_origin: Option<&str>,
    site_origin: Option<&str>,
) -> String {
    if node_env == Some("production") {
        if let Some(origin) = app_origin.filter(|value| !value.is_empty()) {
            return origin.to_owned();
        }
        if let Some(origin) = site_origin.filter(|value| !value.is_empty()) {
            return origin.to_owned();
        }
    }
    "*".to_owned()
}

#[derive(Clone)]
pub struct Sse {
    rooms: Arc<Ws>,
    options: Arc<Options>,
}

impl Sse {
    pub fn new(options: Options, rooms: RoomOptions) -> Self {
        Self {
            rooms: Arc::new(Ws::new(rooms)),
            options: Arc::new(options),
        }
    }

    pub fn provider(&self) -> Arc<Ws> {
        self.rooms.clone()
    }

    pub fn router(&self, path: &str) -> Router {
        Router::new()
            .route(
                path,
                get(subscribe)
                    .head(unsupported)
                    .post(post)
                    .options(preflight)
                    .fallback(unsupported),
            )
            .layer(DefaultBodyLimit::max(
                self.rooms.options.max_message_bytes.get(),
            ))
            .with_state(self.clone())
    }

    fn cors(&self, mut response: Response) -> Response {
        if let Some(origin) = &self.options.cors_origin {
            response
                .headers_mut()
                .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
            if self.options.cors_credentials && origin != "*" {
                response.headers_mut().insert(
                    header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
                    HeaderValue::from_static("true"),
                );
            }
        }
        response
    }

    fn lookup(&self, id: &str, presented: &HeaderMap, raw_query: &str) -> bool {
        let state = self
            .rooms
            .state
            .lock()
            .expect("realtime state lock poisoned");
        let Some(client) = state.clients.get(id) else {
            return false;
        };
        let token = client.auth.get("token").and_then(Value::as_str);
        let mut has_credential = token.is_some_and(|token| !token.is_empty());
        for name in [header::AUTHORIZATION, header::COOKIE] {
            if let Some(expected) = client.headers.get(&name) {
                let actual = presented.get(&name).map_or(&[][..], HeaderValue::as_bytes);
                if !bool::from(expected.as_bytes().ct_eq(actual)) {
                    return false;
                }
                has_credential |= !expected.as_bytes().is_empty();
            }
        }
        if let Some(expected) = token {
            let supplied = url::form_urlencoded::parse(raw_query.as_bytes())
                .find(|(name, _)| name == "token")
                .map(|(_, value)| value);
            let authorization = presented
                .get(header::AUTHORIZATION)
                .and_then(|header| header.to_str().ok())
                .unwrap_or_default();
            let actual = supplied
                .as_deref()
                .filter(|token| !token.is_empty())
                .unwrap_or_else(|| {
                    authorization
                        .strip_prefix("Bearer ")
                        .unwrap_or(authorization)
                });
            if !bool::from(expected.as_bytes().ct_eq(actual.as_bytes())) {
                return false;
            }
        }
        has_credential || self.options.allow_uncredentialed_posts
    }

    fn posted_to_room(&self, id: &str, room: &str) -> bool {
        self.rooms
            .state
            .lock()
            .expect("realtime state lock poisoned")
            .protocol
            .get(room)
            .is_some_and(|members| members.contains_key(id))
    }
}

async fn preflight(State(app): State<Sse>) -> Response {
    let mut response = StatusCode::NO_CONTENT.into_response();
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Authorization"),
    );
    app.cors(response)
}

async fn unsupported(State(app): State<Sse>) -> Response {
    app.cors(StatusCode::METHOD_NOT_ALLOWED.into_response())
}

async fn subscribe(
    State(app): State<Sse>,
    RawQuery(raw): RawQuery,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
) -> Response {
    let (auth, rooms) = query(raw.as_deref().unwrap_or_default(), &headers);
    let mut metadata = Metadata::new();
    if let Some(Extension(ConnectInfo(peer))) = peer {
        metadata.insert(
            "remoteAddress".to_owned(),
            Value::String(peer.ip().to_string()),
        );
    }
    let connection = match app.rooms.connect(headers, auth, metadata) {
        Ok(connection) => connection,
        Err(RealtimeError::ClientLimit) => {
            return app.cors(failed(
                StatusCode::SERVICE_UNAVAILABLE,
                "Realtime connection limit reached",
            ));
        }
        Err(_) => {
            return app.cors(failed(
                StatusCode::SERVICE_UNAVAILABLE,
                "Realtime transport closed",
            ));
        }
    };
    let state = Subscriber {
        provider: app.rooms.clone(),
        connection,
        rooms,
        connected: false,
    };
    let body = stream::unfold(state, Subscriber::next);
    let keep_alive = KeepAlive::new()
        .interval(app.options.keep_alive.max(Duration::from_millis(1)))
        .text("keepalive");
    let mut response = EventStream::new(body)
        .keep_alive(keep_alive)
        .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    let mut response = app.cors(response);
    response
        .headers_mut()
        .extend(app.options.stream_headers.clone());
    response
}

fn query(raw: &str, headers: &HeaderMap) -> (Metadata, VecDeque<String>) {
    let mut auth = Metadata::new();
    let mut rooms = IndexSet::new();
    for (param, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        if matches!(param.as_ref(), "room" | "rooms") {
            for room in value
                .split(',')
                .map(str::trim)
                .filter(|room| !room.is_empty())
                .take(16)
            {
                if rooms.len() < 16 {
                    rooms.insert(room.to_owned());
                }
            }
        } else {
            auth.insert(param.into_owned(), Value::String(value.into_owned()));
        }
    }
    if let Some(value) = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
    {
        auth.insert("authorization".to_owned(), Value::String(value.to_owned()));
    }
    (auth, rooms.into_iter().collect())
}

struct Subscriber {
    provider: Arc<Ws>,
    connection: Connection,
    rooms: VecDeque<String>,
    connected: bool,
}

impl Subscriber {
    async fn next(mut self) -> Option<(Result<Event, Infallible>, Self)> {
        if !self.connected {
            self.connected = true;
            let data = json!({"clientId":self.connection.id});
            return Some((Ok(event("connected", &data)), self));
        }
        loop {
            while let Ok(frame) = self.connection.incoming.try_recv() {
                if valid_event(&frame.event) {
                    return Some((Ok(event(&frame.event, &frame.data)), self));
                }
            }
            if let Some(room) = self.rooms.pop_front() {
                let join = self.provider.join_request(&self.connection.id, Some(&room));
                tokio::select! {
                    biased;
                    () = self.connection.cancellation.cancelled() => return None,
                    () = join => {}
                }
                continue;
            }
            let frame = tokio::select! {
                biased;
                () = self.connection.cancellation.cancelled() => return None,
                frame = self.connection.incoming.recv() => frame?,
            };
            if valid_event(&frame.event) {
                return Some((Ok(event(&frame.event, &frame.data)), self));
            }
        }
    }
}

fn event(name: &str, data: &Value) -> Event {
    Event::default().event(name).data(data.to_string())
}

fn valid_event(name: &str) -> bool {
    !name.is_empty() && !name.contains(['\0', '\r', '\n'])
}

async fn post(
    State(app): State<Sse>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
    bytes: Result<Bytes, BytesRejection>,
) -> Response {
    let response = match bytes {
        Ok(bytes) => execute(&app, &headers, &bytes, raw.as_deref().unwrap_or_default()).await,
        Err(error) if error.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            failed(StatusCode::PAYLOAD_TOO_LARGE, "Message is too large")
        }
        Err(_) => failed(StatusCode::INTERNAL_SERVER_ERROR, "Internal error"),
    };
    app.cors(response)
}

async fn execute(app: &Sse, headers: &HeaderMap, body: &[u8], query: &str) -> Response {
    let Ok(payload) = serde_json::from_slice::<Value>(body) else {
        return failed(StatusCode::BAD_REQUEST, "Invalid JSON");
    };
    let Some(id) = payload["clientId"].as_str().filter(|id| !id.is_empty()) else {
        return failed(StatusCode::BAD_REQUEST, "Missing clientId");
    };
    if !app.lookup(id, headers, query) {
        return failed(StatusCode::NOT_FOUND, "Unknown clientId");
    }
    let name = match payload.get("event") {
        None => "message",
        Some(Value::String(name)) if valid_event(name) => name,
        _ => return failed(StatusCode::BAD_REQUEST, "Invalid event"),
    };
    let frame = Frame {
        event: name.to_owned(),
        data: payload["data"].clone(),
        room: payload["room"]
            .as_str()
            .filter(|room| !room.is_empty())
            .map(str::to_owned),
    };
    match name {
        "molecule:join" => {
            if room_name(&frame.data).is_none() {
                return failed(StatusCode::BAD_REQUEST, "Invalid join payload");
            }
            let hub = app.rooms.clone();
            let id = id.to_owned();
            tokio::spawn(async move {
                hub.receive(&id, frame).await;
            });
            accepted(StatusCode::ACCEPTED)
        }
        "molecule:leave" => {
            if room_name(&frame.data).is_none() {
                return failed(StatusCode::BAD_REQUEST, "Invalid leave payload");
            }
            app.rooms.receive(id, frame).await;
            accepted(StatusCode::ACCEPTED)
        }
        "molecule:room-send" => {
            let (Some(room), Some(event)) = (room_name(&frame.data), frame.data["event"].as_str())
            else {
                return failed(StatusCode::BAD_REQUEST, "Invalid room-send payload");
            };
            if !valid_event(event) || event.starts_with("molecule:") {
                return failed(StatusCode::BAD_REQUEST, "Invalid room-send payload");
            }
            if !app.posted_to_room(id, room) {
                return failed(
                    StatusCode::FORBIDDEN,
                    format!("Not joined to room \"{room}\""),
                );
            }
            app.rooms.receive(id, frame).await;
            accepted(StatusCode::OK)
        }
        reserved if reserved.starts_with("molecule:") => failed(
            StatusCode::BAD_REQUEST,
            format!("Unknown reserved event \"{reserved}\""),
        ),
        _ => {
            app.rooms.receive(id, frame).await;
            accepted(StatusCode::OK)
        }
    }
}

fn accepted(status: StatusCode) -> Response {
    (status, Json(json!({"ok":true}))).into_response()
}

fn failed(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error":message.into()}))).into_response()
}
