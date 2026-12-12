//! Molecule room protocol on the native Socket.IO Engine.IO transport.

use std::{
    collections::HashSet,
    net::SocketAddr,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use async_trait::async_trait;
use chrono::Utc;
use indexmap::IndexMap;
use molecule_api_realtime::{
    ConnectionHandler, DisconnectionHandler, Guard, JoinRequest, MessageHandler, Metadata,
    Presence, Provider, RealtimeError, Room, RoomOptions,
};
use serde_json::{Value, json};
use socketioxide::{
    SocketIo,
    extract::{SocketRef, TryData},
    layer::SocketIoLayer,
    socket::DisconnectReason,
};

const MAX_ROOMS: usize = 1024;
const MAX_CLIENTS: usize = 2048;
const MAX_ROOM_CLIENTS: usize = 256;
const MAX_MEMBERSHIPS: usize = 128;
const MAX_WIRE_BYTES: u64 = 1024 * 1024;
type Result<T> = std::result::Result<T, RealtimeError>;
type Members = IndexMap<String, Presence>;

pub struct Config {
    pub namespace: String,
    /// Application events allowed alongside the Molecule room-send envelope.
    pub application_events: Vec<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            namespace: "/".into(),
            application_events: Vec::new(),
        }
    }
}

struct Managed {
    name: String,
    options: RoomOptions,
    members: Members,
}

impl Managed {
    fn describe(&self, id: &str) -> Room {
        Room {
            id: id.into(),
            name: self.name.clone(),
            clients: self.members.keys().cloned().collect(),
            metadata: self.options.metadata.clone(),
        }
    }
}

#[derive(Default)]
struct State {
    managed: IndexMap<String, Managed>,
    protocol: IndexMap<String, Members>,
    sockets: IndexMap<String, SocketRef>,
    on_connection: Vec<ConnectionHandler>,
    on_disconnection: Vec<DisconnectionHandler>,
    on_message: Vec<MessageHandler>,
    guards: Vec<Guard>,
    counter: u64,
    closed: bool,
}

struct Inner {
    state: Mutex<State>,
    application_events: Vec<String>,
}

pub struct SocketRealtime {
    io: SocketIo,
    inner: Arc<Inner>,
}

/// Transport-level Socket.IO / Engine.IO options corresponding to TS `serverOptions`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ServerOptions {
    /// HTTP/WebSocket mount path (defaults to `"/socket.io"`).
    pub req_path: Option<String>,
    /// Maximum wire payload size in bytes (capped at `MAX_WIRE_BYTES` when omitted).
    pub max_payload: Option<u64>,
    /// Maximum buffered packets per connection (defaults to `64`).
    pub max_buffer_size: Option<usize>,
    /// Engine.IO ping interval.
    pub ping_interval: Option<Duration>,
    /// Engine.IO ping timeout.
    pub ping_timeout: Option<Duration>,
    /// Socket.IO namespace connect timeout.
    pub connect_timeout: Option<Duration>,
}

/// Resolve the standalone Socket.IO listening port from explicit value and env strings
/// using the TS precedence: explicit port -> `SOCKETIO_PORT` -> `PORT + 1000` -> `3000`.
pub fn resolve_port_from(
    explicit: Option<u16>,
    socketio_port: Option<&str>,
    api_port: Option<&str>,
) -> u16 {
    if let Some(port) = explicit
        && port > 0
    {
        return port;
    }
    if let Some(raw) = socketio_port
        && let Ok(port) = raw.trim().parse::<u16>()
        && port > 0
    {
        return port;
    }
    if let Some(raw) = api_port
        && let Ok(api) = raw.trim().parse::<u16>()
        && api > 0
        && let Some(port) = api.checked_add(1000)
        && port > 0
    {
        return port;
    }
    3000
}

/// Resolve the standalone Socket.IO listening port using the TS precedence:
/// explicit port -> `SOCKETIO_PORT` -> `PORT + 1000` -> `3000`.
pub fn resolve_port(explicit: Option<u16>) -> u16 {
    let socketio = std::env::var("SOCKETIO_PORT").ok();
    let api = std::env::var("PORT").ok();
    resolve_port_from(explicit, socketio.as_deref(), api.as_deref())
}

/// Alias matching `@molecule/api-realtime-socketio`'s `createProvider`.
pub fn create_provider(config: Config) -> Result<(SocketIoLayer, SocketRealtime)> {
    SocketRealtime::new(config)
}

/// Create a Socket.IO realtime provider with custom Engine.IO/Socket.IO [`ServerOptions`].
pub fn create_provider_with_options(
    config: Config,
    options: ServerOptions,
) -> Result<(SocketIoLayer, SocketRealtime)> {
    SocketRealtime::with_options(config, options)
}

impl SocketRealtime {
    /// Returns a Tower layer for the application's Axum HTTP server.
    pub fn new(config: Config) -> Result<(SocketIoLayer, Self)> {
        Self::with_options(config, ServerOptions::default())
    }

    /// Returns a Tower layer configured with custom Engine.IO/Socket.IO [`ServerOptions`].
    pub fn with_options(config: Config, options: ServerOptions) -> Result<(SocketIoLayer, Self)> {
        if !config.namespace.starts_with('/')
            || !valid(&config.namespace)
            || config.application_events.len() > 128
            || config
                .application_events
                .iter()
                .any(|event| !valid(event) || event.starts_with("molecule:"))
        {
            return Err(RealtimeError::InvalidInput);
        }
        if let Some(path) = &options.req_path
            && (!path.starts_with('/') || !valid(path))
        {
            return Err(RealtimeError::InvalidInput);
        }
        if options.max_payload == Some(0)
            || options.max_buffer_size == Some(0)
            || options.ping_interval.is_some_and(|d| d.is_zero())
            || options.ping_timeout.is_some_and(|d| d.is_zero())
            || options.connect_timeout.is_some_and(|d| d.is_zero())
        {
            return Err(RealtimeError::InvalidInput);
        }
        let mut unique_events = Vec::with_capacity(config.application_events.len());
        let mut seen = HashSet::with_capacity(config.application_events.len());
        for event in config.application_events {
            if seen.insert(event.clone()) {
                unique_events.push(event);
            }
        }
        let mut builder = SocketIo::builder()
            .max_payload(options.max_payload.unwrap_or(MAX_WIRE_BYTES))
            .max_buffer_size(options.max_buffer_size.unwrap_or(64));
        if let Some(path) = options.req_path {
            builder = builder.req_path(path);
        }
        if let Some(ping_interval) = options.ping_interval {
            builder = builder.ping_interval(ping_interval);
        }
        if let Some(ping_timeout) = options.ping_timeout {
            builder = builder.ping_timeout(ping_timeout);
        }
        if let Some(connect_timeout) = options.connect_timeout {
            builder = builder.connect_timeout(connect_timeout);
        }
        let (layer, io) = builder.build_layer();
        let inner = Arc::new(Inner {
            state: Mutex::default(),
            application_events: unique_events,
        });
        let weak = Arc::downgrade(&inner);
        io.ns(
            config.namespace,
            move |socket: SocketRef, TryData(auth): TryData<Metadata>| {
                if let Some(inner) = weak.upgrade() {
                    connect(&inner, socket, auth.unwrap_or_default());
                }
            },
        );
        Ok((layer, Self { io, inner }))
    }
}

fn valid(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 255 && !name.chars().any(char::is_control)
}

fn protocol_native(room: &str) -> String {
    format!("molecule-protocol:{room}")
}

fn managed_native(room: &str) -> String {
    format!("molecule-managed:{room}")
}

fn presence(client_id: &str) -> Presence {
    Presence {
        client_id: client_id.into(),
        joined_at: Utc::now(),
        metadata: None,
    }
}

fn connect(inner: &Arc<Inner>, socket: SocketRef, auth: Metadata) {
    let client = socket.id.to_string();
    let actions = Arc::new(tokio::sync::Mutex::new(()));
    let reactions = {
        let mut state = inner.state.lock().expect("Socket.IO state");
        if state.closed || state.sockets.len() >= MAX_CLIENTS {
            let _ = socket.disconnect();
            return;
        }
        state.sockets.insert(client.clone(), socket.clone());
        state.on_connection.clone()
    };
    on_join(inner, &socket, actions.clone(), auth);
    on_leave(inner, &socket, actions);
    on_message(inner, &socket);
    on_disconnect(inner, &socket);
    let mut metadata = Metadata::new();
    let req_parts = socket.req_parts();
    let headers = &req_parts.headers;
    if let Some(remote) = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            headers
                .get("x-real-ip")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        })
        .or_else(|| {
            req_parts
                .extensions
                .get::<SocketAddr>()
                .map(ToString::to_string)
        })
    {
        metadata.insert("remoteAddress".into(), Value::String(remote));
    }
    for handler in reactions {
        handler(&client, &metadata);
    }
}

fn on_join(
    inner: &Arc<Inner>,
    socket: &SocketRef,
    actions: Arc<tokio::sync::Mutex<()>>,
    auth: Metadata,
) {
    let weak = Arc::downgrade(inner);
    socket.on(
        "molecule:join",
        move |socket: SocketRef, TryData(payload): TryData<Value>| {
            let weak = weak.clone();
            let actions = actions.clone();
            let auth = auth.clone();
            async move {
                let _order = actions.lock().await;
                if let Some(inner) = weak.upgrade() {
                    protocol_join(&inner, &socket, payload.unwrap_or(Value::Null), auth).await;
                }
            }
        },
    );
}

async fn protocol_join(inner: &Inner, socket: &SocketRef, payload: Value, auth: Metadata) {
    let Some(room) = payload["room"].as_str().filter(|room| valid(room)) else {
        deny(socket, "", "invalid payload");
        return;
    };
    let client = socket.id.to_string();
    let request = JoinRequest {
        client_id: client.clone(),
        room: room.into(),
        auth,
        headers: socket.req_parts().headers.clone(),
    };
    let guards = inner.state.lock().expect("Socket.IO state").guards.clone();
    for guard in guards {
        match guard(request.clone()).await {
            Ok(true) => {}
            Ok(false) => {
                deny(socket, room, "denied");
                return;
            }
            Err(_) => {
                deny(socket, room, "guard error");
                return;
            }
        }
    }
    let mut state = inner.state.lock().expect("Socket.IO state");
    if state.closed || !state.sockets.contains_key(&client) {
        return;
    }
    let count = state
        .protocol
        .values()
        .filter(|members| members.contains_key(&client))
        .count();
    if state.managed.contains_key(room)
        || (!state.protocol.contains_key(room) && state.protocol.len() >= MAX_ROOMS)
    {
        deny(socket, room, "denied");
        return;
    }
    let members = state.protocol.entry(room.into()).or_default();
    if members.contains_key(&client) {
        let _ = socket.emit("molecule:joined", &json!({"room": room}));
        return;
    }
    if members.len() >= MAX_ROOM_CLIENTS || count >= MAX_MEMBERSHIPS {
        deny(socket, room, "denied");
        return;
    }
    socket.join(protocol_native(room));
    members.insert(client.clone(), presence(&client));
    let _ = socket.emit("molecule:joined", &json!({"room": room}));
    emit_presence(&state, room);
}

fn deny(socket: &SocketRef, room: &str, reason: &str) {
    let _ = socket.emit(
        "molecule:join-denied",
        &json!({"room": room, "reason": reason}),
    );
}

fn on_leave(inner: &Arc<Inner>, socket: &SocketRef, actions: Arc<tokio::sync::Mutex<()>>) {
    let weak = Arc::downgrade(inner);
    socket.on(
        "molecule:leave",
        move |socket: SocketRef, TryData(payload): TryData<Value>| {
            let weak = weak.clone();
            let actions = actions.clone();
            async move {
                let _order = actions.lock().await;
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                let Ok(payload) = payload else {
                    return;
                };
                let Some(room) = payload["room"].as_str().filter(|room| valid(room)) else {
                    return;
                };
                let client = socket.id.to_string();
                let mut state = inner.state.lock().expect("Socket.IO state");
                socket.leave(protocol_native(room));
                let changed = leave_protocol(&mut state, room, &client);
                let _ = socket.emit("molecule:left", &json!({"room": room}));
                if changed {
                    emit_presence(&state, room);
                }
            }
        },
    );
}

fn leave_protocol(state: &mut State, room: &str, client: &str) -> bool {
    let Some(members) = state.protocol.get_mut(room) else {
        return false;
    };
    let removed = members.shift_remove(client).is_some();
    if members.is_empty() {
        state.protocol.shift_remove(room);
    }
    removed
}

fn emit_presence(state: &State, room: &str) {
    let Some(members) = state.protocol.get(room) else {
        return;
    };
    let presence = members
        .keys()
        .map(|id| json!({"clientId": id}))
        .collect::<Vec<_>>();
    for id in members.keys() {
        if let Some(socket) = state.sockets.get(id) {
            let _ = socket.emit(
                "molecule:presence",
                &json!({"room": room, "presence": presence}),
            );
        }
    }
}

fn on_message(inner: &Arc<Inner>, socket: &SocketRef) {
    let weak = Arc::downgrade(inner);
    socket.on(
        "molecule:room-send",
        move |socket: SocketRef, TryData(payload): TryData<Value>| {
            let Some(inner) = weak.upgrade() else {
                return;
            };
            let Ok(payload) = payload else {
                return;
            };
            let Some(room) = payload["room"].as_str().filter(|room| valid(room)) else {
                return;
            };
            let Some(event) = payload["event"]
                .as_str()
                .filter(|event| valid(event) && !event.starts_with("molecule:"))
            else {
                return;
            };
            let client = socket.id.to_string();
            let hooks = {
                let state = inner.state.lock().expect("Socket.IO state");
                if !state
                    .protocol
                    .get(room)
                    .is_some_and(|members| members.contains_key(&client))
                {
                    return;
                }
                state.on_message.clone()
            };
            for hook in hooks {
                hook(room, &client, event, &payload["data"]);
            }
        },
    );
    for event in &inner.application_events {
        let weak = Arc::downgrade(inner);
        let event = event.clone();
        socket.on(
            event.clone(),
            move |socket: SocketRef, TryData(data): TryData<Value>| {
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                let data = data.unwrap_or(Value::Null);
                let client = socket.id.to_string();
                let (rooms, hooks) = {
                    let state = inner.state.lock().expect("Socket.IO state");
                    let rooms = state
                        .managed
                        .iter()
                        .filter_map(|(room, managed)| {
                            managed
                                .members
                                .contains_key(&client)
                                .then_some(room.clone())
                        })
                        .chain(state.protocol.iter().filter_map(|(room, members)| {
                            members.contains_key(&client).then_some(room.clone())
                        }))
                        .collect::<Vec<_>>();
                    (rooms, state.on_message.clone())
                };
                for room in rooms {
                    for hook in &hooks {
                        hook(&room, &client, &event, &data);
                    }
                }
            },
        );
    }
}

fn on_disconnect(inner: &Arc<Inner>, socket: &SocketRef) {
    let weak: Weak<Inner> = Arc::downgrade(inner);
    socket.on_disconnect(move |socket: SocketRef, reason: DisconnectReason| {
        let Some(inner) = weak.upgrade() else {
            return;
        };
        let client = socket.id.to_string();
        let hooks = {
            let mut state = inner.state.lock().expect("Socket.IO state");
            state.sockets.shift_remove(&client);
            for managed in state.managed.values_mut() {
                managed.members.shift_remove(&client);
            }
            let rooms = state
                .protocol
                .iter()
                .filter_map(|(room, members)| members.contains_key(&client).then_some(room.clone()))
                .collect::<Vec<_>>();
            for room in rooms {
                if leave_protocol(&mut state, &room, &client) {
                    emit_presence(&state, &room);
                }
            }
            state.on_disconnection.clone()
        };
        let reason = match reason {
            DisconnectReason::TransportClose => "transport close",
            DisconnectReason::MultipleHttpPollingError
            | DisconnectReason::PacketParsingError
            | DisconnectReason::TransportError => "transport error",
            DisconnectReason::HeartbeatTimeout => "ping timeout",
            DisconnectReason::ClientNSDisconnect => "client namespace disconnect",
            DisconnectReason::ServerNSDisconnect => "server namespace disconnect",
            DisconnectReason::ClosingServer => "server shutting down",
        };
        for hook in hooks {
            hook(&client, reason);
        }
    });
}

#[async_trait]
impl Provider for SocketRealtime {
    async fn create_room(&self, name: String, options: RoomOptions) -> Result<Room> {
        let mut state = self.inner.state.lock().expect("Socket.IO state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        if !valid(&name) || state.managed.len() >= MAX_ROOMS {
            return Err(RealtimeError::InvalidInput);
        }
        state.counter += 1;
        let id = format!("room_{}", state.counter);
        if state.protocol.contains_key(&id) {
            return Err(RealtimeError::InvalidInput);
        }
        let managed = Managed {
            name,
            options,
            members: Members::new(),
        };
        let result = managed.describe(&id);
        state.managed.insert(id, managed);
        Ok(result)
    }

    async fn join_room(&self, room: &str, client: &str) -> Result<()> {
        let mut state = self.inner.state.lock().expect("Socket.IO state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        if !state.managed.contains_key(room) {
            return Err(RealtimeError::RoomNotFound);
        }
        let socket = state
            .sockets
            .get(client)
            .cloned()
            .ok_or(RealtimeError::ClientNotFound)?;
        let count = state
            .managed
            .values()
            .filter(|room| room.members.contains_key(client))
            .count();
        let managed = state
            .managed
            .get_mut(room)
            .ok_or(RealtimeError::RoomNotFound)?;
        if managed.members.contains_key(client) {
            return Ok(());
        }
        let limit = managed
            .options
            .max_clients
            .filter(|&n| n > 0)
            .unwrap_or(MAX_ROOM_CLIENTS)
            .min(MAX_ROOM_CLIENTS);
        if managed.members.len() >= limit || count >= MAX_MEMBERSHIPS {
            return Err(RealtimeError::RoomFull);
        }
        socket.join(managed_native(room));
        managed.members.insert(client.into(), presence(client));
        Ok(())
    }

    async fn leave_room(&self, room: &str, client: &str) -> Result<()> {
        let mut state = self.inner.state.lock().expect("Socket.IO state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        let socket = state.sockets.get(client).cloned();
        let managed = state
            .managed
            .get_mut(room)
            .ok_or(RealtimeError::RoomNotFound)?;
        if managed.members.shift_remove(client).is_some() {
            if let Some(socket) = socket {
                socket.leave(managed_native(room));
            }
            if managed.members.is_empty() && !managed.options.persistent {
                state.managed.shift_remove(room);
            }
        }
        Ok(())
    }

    async fn broadcast(&self, room: &str, event: &str, data: Value) -> Result<()> {
        let state = self.inner.state.lock().expect("Socket.IO state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        let mut clients = HashSet::new();
        if let Some(managed) = state.managed.get(room) {
            clients.extend(managed.members.keys());
        }
        if let Some(protocol) = state.protocol.get(room) {
            clients.extend(protocol.keys());
        }
        for client in clients {
            if let Some(socket) = state.sockets.get(client) {
                let _ = socket.emit(event, &data);
            }
        }
        Ok(())
    }

    async fn send_to(&self, client: &str, event: &str, data: Value) -> Result<()> {
        let state = self.inner.state.lock().expect("Socket.IO state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        let socket = state
            .sockets
            .get(client)
            .ok_or(RealtimeError::ClientNotFound)?;
        socket
            .emit(event, &data)
            .map_err(|_| RealtimeError::Backpressure)
    }

    fn on_message(&self, hook: MessageHandler) {
        self.inner
            .state
            .lock()
            .expect("Socket.IO state")
            .on_message
            .push(hook);
    }

    fn on_connection(&self, hook: ConnectionHandler) {
        self.inner
            .state
            .lock()
            .expect("Socket.IO state")
            .on_connection
            .push(hook);
    }

    fn on_disconnection(&self, hook: DisconnectionHandler) {
        self.inner
            .state
            .lock()
            .expect("Socket.IO state")
            .on_disconnection
            .push(hook);
    }

    fn on_join_request(&self, guard: Guard) {
        self.inner
            .state
            .lock()
            .expect("Socket.IO state")
            .guards
            .push(guard);
    }

    fn supports_join_guards(&self) -> bool {
        true
    }

    async fn get_presence(&self, room: &str) -> Result<Vec<Presence>> {
        let state = self.inner.state.lock().expect("Socket.IO state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        let members = state
            .managed
            .get(room)
            .map(|managed| &managed.members)
            .or_else(|| state.protocol.get(room))
            .ok_or(RealtimeError::RoomNotFound)?;
        Ok(members.values().cloned().collect())
    }

    async fn get_rooms(&self) -> Result<Vec<Room>> {
        let state = self.inner.state.lock().expect("Socket.IO state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        let rooms = state
            .managed
            .iter()
            .map(|(id, room)| room.describe(id))
            .chain(state.protocol.iter().map(|(name, members)| Room {
                id: name.clone(),
                name: name.clone(),
                clients: members.keys().cloned().collect(),
                metadata: None,
            }))
            .collect();
        Ok(rooms)
    }

    async fn close(&self) {
        {
            let mut state = self.inner.state.lock().expect("Socket.IO state");
            state.closed = true;
            state.managed.clear();
            state.protocol.clear();
            state.sockets.clear();
            state.on_connection.clear();
            state.on_disconnection.clear();
            state.on_message.clear();
            state.guards.clear();
        }
        self.io.close().await;
    }
}
