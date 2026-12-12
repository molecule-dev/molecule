//! Shared-port Axum WebSocket transport for the Molecule realtime protocol.

pub mod sse;

use std::{
    net::SocketAddr,
    num::NonZeroUsize,
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex, RwLock, Weak},
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Extension, Router,
    extract::{
        ConnectInfo, RawQuery, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::HeaderMap,
    response::Response,
    routing::get,
};
use chrono::Utc;
use futures_util::FutureExt;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::timeout};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    ConnectionHandler, DisconnectionHandler, Frame, Guard, JoinRequest, MessageHandler, Metadata,
    Presence, Provider, RealtimeError, Room, RoomOptions,
};

pub struct Options {
    pub max_clients: NonZeroUsize,
    pub max_message_bytes: NonZeroUsize,
    pub pending_frames: NonZeroUsize,
    pub join_deadline: Duration,
    /// Enable only when clients may subscribe to arbitrary room names.
    pub allow_public_rooms: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            max_clients: NonZeroUsize::new(1024).unwrap(),
            max_message_bytes: NonZeroUsize::new(1_048_576).unwrap(),
            pending_frames: NonZeroUsize::new(128).unwrap(),
            join_deadline: Duration::from_secs(5),
            allow_public_rooms: false,
        }
    }
}

pub struct Ws {
    options: Options,
    state: Mutex<Rooms>,
    callbacks: RwLock<Callbacks>,
}

#[derive(Default)]
struct Callbacks {
    connection: Vec<ConnectionHandler>,
    disconnection: Vec<DisconnectionHandler>,
    messages: Vec<MessageHandler>,
    guards: Vec<Guard>,
}

#[derive(Default)]
struct Rooms {
    clients: IndexMap<String, Client>,
    managed: IndexMap<String, Managed>,
    protocol: IndexMap<String, IndexMap<String, Presence>>,
    next_room: u64,
    closed: bool,
}

struct Client {
    auth: Metadata,
    headers: HeaderMap,
    queue: mpsc::Sender<Arc<Frame>>,
    cancellation: CancellationToken,
    protocol_rooms: IndexSet<String>,
}

struct Managed {
    name: String,
    options: RoomOptions,
    members: IndexMap<String, Presence>,
}

impl Managed {
    fn snapshot(&self, id: &str) -> Room {
        Room {
            id: id.to_owned(),
            name: self.name.clone(),
            clients: self.members.keys().cloned().collect(),
            metadata: self.options.metadata.clone(),
        }
    }
}

impl Ws {
    pub fn new(options: Options) -> Self {
        Self {
            options,
            state: Mutex::new(Rooms::default()),
            callbacks: RwLock::new(Callbacks::default()),
        }
    }

    /// Mounts the transport on an existing Axum server without binding a second port.
    pub fn router(self: &Arc<Self>, path: &str) -> Router {
        Router::new()
            .route(path, get(upgrade))
            .with_state(self.clone())
    }

    fn connect(
        self: &Arc<Self>,
        headers: HeaderMap,
        auth: Metadata,
        connection_metadata: Metadata,
    ) -> Result<Connection, RealtimeError> {
        let mut state = self.state.lock().expect("realtime state lock poisoned");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        if state.clients.len() >= self.options.max_clients.get() {
            return Err(RealtimeError::ClientLimit);
        }
        let id = Uuid::new_v4().to_string();
        let cancellation = CancellationToken::new();
        let (queue, incoming) = mpsc::channel(self.options.pending_frames.get());
        state.clients.insert(
            id.clone(),
            Client {
                auth,
                headers,
                queue,
                cancellation: cancellation.clone(),
                protocol_rooms: IndexSet::new(),
            },
        );
        drop(state);
        let connection = Connection {
            id,
            owner: Arc::downgrade(self),
            incoming,
            cancellation,
        };
        let hooks = self
            .callbacks
            .read()
            .expect("realtime callbacks lock poisoned")
            .connection
            .clone();
        for hook in hooks {
            hook(&connection.id, &connection_metadata);
        }
        Ok(connection)
    }

    fn disconnect(&self, id: &str, reason: &str) {
        let mut state = self.state.lock().expect("realtime state lock poisoned");
        let Some(client) = state.clients.shift_remove(id) else {
            return;
        };
        client.cancellation.cancel();
        state.managed.retain(|_, room| {
            let removed = room.members.shift_remove(id).is_some();
            !removed || !room.members.is_empty() || room.options.persistent
        });
        for name in client.protocol_rooms {
            if state.leave_protocol(&name, id) {
                state.announce(&name);
            }
        }
        drop(state);
        let hooks = self
            .callbacks
            .read()
            .expect("realtime callbacks lock poisoned")
            .disconnection
            .clone();
        for hook in hooks {
            hook(id, reason);
        }
    }

    async fn receive(&self, client_id: &str, frame: Frame) {
        match frame.event.as_str() {
            "molecule:join" => self.join_request(client_id, room_name(&frame.data)).await,
            "molecule:leave" => {
                if let Some(name) = room_name(&frame.data) {
                    let mut state = self.state.lock().expect("realtime state lock poisoned");
                    let left = state.leave_protocol(name, client_id);
                    let _ = state.emit(
                        client_id,
                        Arc::new(Frame::new("molecule:left", json!({"room":name}))),
                    );
                    if left {
                        state.announce(name);
                    }
                }
            }
            "molecule:room-send" => {
                if let (Some(room), Some(event)) = (
                    room_name(&frame.data),
                    frame.data.get("event").and_then(Value::as_str),
                ) {
                    if !event.is_empty() && !event.starts_with("molecule:") {
                        let data = &frame.data["data"];
                        let member = self
                            .state
                            .lock()
                            .expect("realtime state lock poisoned")
                            .protocol
                            .get(room)
                            .is_some_and(|room| room.contains_key(client_id));
                        if member {
                            self.dispatch(room, client_id, event, data);
                        }
                    }
                }
            }
            "" => {}
            reserved if reserved.starts_with("molecule:") => {}
            event => {
                let state = self.state.lock().expect("realtime state lock poisoned");
                let mut rooms = IndexSet::new();
                for (name, room) in &state.managed {
                    if room.members.contains_key(client_id) {
                        rooms.insert(name.clone());
                    }
                }
                if let Some(client) = state.clients.get(client_id) {
                    rooms.extend(client.protocol_rooms.iter().cloned());
                }
                drop(state);
                let scope = frame.room.as_deref().filter(|scope| !scope.is_empty());
                for room in rooms {
                    if scope.is_none_or(|scope| scope == room) {
                        self.dispatch(&room, client_id, event, &frame.data);
                    }
                }
            }
        }
    }

    fn dispatch(&self, room: &str, client_id: &str, event: &str, data: &Value) {
        let handlers = self
            .callbacks
            .read()
            .expect("realtime callbacks lock poisoned")
            .messages
            .clone();
        for handler in handlers {
            handler(room, client_id, event, data);
        }
    }

    async fn join_request(&self, client_id: &str, room: Option<&str>) {
        let Some(room) = room else {
            let _ = self
                .send_to(
                    client_id,
                    "molecule:join-denied",
                    json!({"room":"","reason":"invalid payload"}),
                )
                .await;
            return;
        };
        let request = {
            let state = self.state.lock().expect("realtime state lock poisoned");
            let Some(client) = state.clients.get(client_id) else {
                return;
            };
            JoinRequest {
                client_id: client_id.to_owned(),
                room: room.to_owned(),
                auth: client.auth.clone(),
                headers: client.headers.clone(),
            }
        };
        let reason = self.denial(request).await;
        let mut state = self.state.lock().expect("realtime state lock poisoned");
        if !state.clients.contains_key(client_id) {
            return;
        }
        if let Some(reason) = reason {
            let _ = state.emit(
                client_id,
                Arc::new(Frame::new(
                    "molecule:join-denied",
                    json!({"room":room,"reason":reason}),
                )),
            );
            return;
        }
        let members = state.protocol.entry(room.to_owned()).or_default();
        let changed = if members.contains_key(client_id) {
            false
        } else {
            members.insert(client_id.to_owned(), presence(client_id));
            true
        };
        if changed {
            state.clients[client_id]
                .protocol_rooms
                .insert(room.to_owned());
        }
        let _ = state.emit(
            client_id,
            Arc::new(Frame::new("molecule:joined", json!({"room":room}))),
        );
        if changed {
            state.announce(room);
        }
    }

    async fn denial(&self, request: JoinRequest) -> Option<&'static str> {
        let guards = self
            .callbacks
            .read()
            .expect("realtime callbacks lock poisoned")
            .guards
            .clone();
        if guards.is_empty() {
            return (!self.options.allow_public_rooms).then_some("denied");
        }
        let evaluate = async {
            for guard in guards {
                match guard(request.clone()).await {
                    Ok(true) => {}
                    Ok(false) => return Some("denied"),
                    Err(_) => return Some("guard error"),
                }
            }
            None
        };
        match timeout(
            self.options.join_deadline,
            AssertUnwindSafe(evaluate).catch_unwind(),
        )
        .await
        {
            Ok(Ok(reason)) => reason,
            _ => Some("guard error"),
        }
    }
}

impl Default for Ws {
    fn default() -> Self {
        Self::new(Options::default())
    }
}

impl Rooms {
    fn emit(&self, client: &str, frame: Arc<Frame>) -> Result<(), RealtimeError> {
        let client = self
            .clients
            .get(client)
            .ok_or(RealtimeError::ClientNotFound)?;
        client
            .queue
            .try_send(frame)
            .map_err(|_| RealtimeError::Backpressure)
    }

    fn leave_protocol(&mut self, room: &str, id: &str) -> bool {
        if let Some(client) = self.clients.get_mut(id) {
            client.protocol_rooms.shift_remove(room);
        }
        let Some(members) = self.protocol.get_mut(room) else {
            return false;
        };
        let changed = members.shift_remove(id).is_some();
        if members.is_empty() {
            self.protocol.shift_remove(room);
        }
        changed
    }

    fn announce(&self, room: &str) {
        if let Some(members) = self.protocol.get(room) {
            let presence: Vec<_> = members.keys().map(|id| json!({"clientId":id})).collect();
            let message = Arc::new(Frame::new(
                "molecule:presence",
                json!({"room":room,"presence":presence}),
            ));
            for id in members.keys() {
                let _ = self.emit(id, message.clone());
            }
        }
    }
}

#[async_trait]
impl Provider for Ws {
    async fn create_room(&self, name: String, options: RoomOptions) -> Result<Room, RealtimeError> {
        let mut state = self.state.lock().expect("realtime state lock poisoned");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        state.next_room = state
            .next_room
            .checked_add(1)
            .ok_or(RealtimeError::InvalidInput)?;
        let id = format!("room_{}", state.next_room);
        let room = Managed {
            name,
            options,
            members: IndexMap::new(),
        };
        let result = room.snapshot(&id);
        state.managed.insert(id, room);
        Ok(result)
    }

    async fn join_room(&self, room: &str, client: &str) -> Result<(), RealtimeError> {
        let mut state = self.state.lock().expect("realtime state lock poisoned");
        let room = state
            .managed
            .get_mut(room)
            .ok_or(RealtimeError::RoomNotFound)?;
        if room.members.contains_key(client) {
            return Ok(());
        }
        if room
            .options
            .max_clients
            .is_some_and(|limit| limit > 0 && room.members.len() >= limit)
        {
            return Err(RealtimeError::RoomFull);
        }
        room.members.insert(client.to_owned(), presence(client));
        Ok(())
    }

    async fn leave_room(&self, room: &str, client: &str) -> Result<(), RealtimeError> {
        let mut state = self.state.lock().expect("realtime state lock poisoned");
        let stored = state
            .managed
            .get_mut(room)
            .ok_or(RealtimeError::RoomNotFound)?;
        let changed = stored.members.shift_remove(client).is_some();
        if changed && stored.members.is_empty() && !stored.options.persistent {
            state.managed.shift_remove(room);
        }
        Ok(())
    }

    async fn broadcast(&self, room: &str, event: &str, data: Value) -> Result<(), RealtimeError> {
        let state = self.state.lock().expect("realtime state lock poisoned");
        let members = state
            .managed
            .get(room)
            .map(|room| &room.members)
            .or_else(|| state.protocol.get(room))
            .ok_or(RealtimeError::RoomNotFound)?;
        let frame = Arc::new(Frame::new(event, data));
        let mut dropped = false;
        for member in members
            .keys()
            .filter(|client| state.clients.contains_key(*client))
        {
            dropped |= state.emit(member, frame.clone()).is_err();
        }
        if dropped {
            return Err(RealtimeError::Backpressure);
        }
        Ok(())
    }

    async fn send_to(&self, client: &str, event: &str, data: Value) -> Result<(), RealtimeError> {
        self.state
            .lock()
            .expect("realtime state lock poisoned")
            .emit(client, Arc::new(Frame::new(event, data)))
    }

    fn on_message(&self, hook: MessageHandler) {
        self.callbacks
            .write()
            .expect("realtime callbacks lock poisoned")
            .messages
            .push(hook);
    }

    fn on_connection(&self, hook: ConnectionHandler) {
        self.callbacks
            .write()
            .expect("realtime callbacks lock poisoned")
            .connection
            .push(hook);
    }

    fn on_disconnection(&self, hook: DisconnectionHandler) {
        self.callbacks
            .write()
            .expect("realtime callbacks lock poisoned")
            .disconnection
            .push(hook);
    }

    fn on_join_request(&self, hook: Guard) {
        self.callbacks
            .write()
            .expect("realtime callbacks lock poisoned")
            .guards
            .push(hook);
    }

    fn supports_join_guards(&self) -> bool {
        true
    }

    async fn get_presence(&self, room: &str) -> Result<Vec<Presence>, RealtimeError> {
        let state = self.state.lock().expect("realtime state lock poisoned");
        state
            .managed
            .get(room)
            .map(|room| &room.members)
            .or_else(|| state.protocol.get(room))
            .map(|members| members.values().cloned().collect())
            .ok_or(RealtimeError::RoomNotFound)
    }

    async fn get_rooms(&self) -> Result<Vec<Room>, RealtimeError> {
        let state = self.state.lock().expect("realtime state lock poisoned");
        Ok(state
            .managed
            .iter()
            .map(|(name, room)| room.snapshot(name))
            .chain(state.protocol.iter().map(|(name, members)| Room {
                name: name.clone(),
                id: name.clone(),
                clients: members.keys().cloned().collect(),
                metadata: None,
            }))
            .collect())
    }

    async fn close(&self) {
        let clients = {
            let mut state = self.state.lock().expect("realtime state lock poisoned");
            if state.closed {
                return;
            }
            state.closed = true;
            state.managed.clear();
            state.protocol.clear();
            std::mem::take(&mut state.clients)
        };
        let callbacks = {
            let mut callbacks = self
                .callbacks
                .write()
                .expect("realtime callbacks lock poisoned");
            callbacks.connection.clear();
            callbacks.messages.clear();
            callbacks.guards.clear();
            std::mem::take(&mut callbacks.disconnection)
        };
        for (name, client) in clients {
            client.cancellation.cancel();
            for callback in &callbacks {
                callback(&name, "server closed");
            }
        }
    }
}

fn presence(client: &str) -> Presence {
    Presence {
        client_id: client.to_owned(),
        joined_at: Utc::now(),
        metadata: None,
    }
}

fn room_name(data: &Value) -> Option<&str> {
    data.get("room")
        .and_then(Value::as_str)
        .filter(|room| !room.is_empty())
}

struct Connection {
    owner: Weak<Ws>,
    id: String,
    incoming: mpsc::Receiver<Arc<Frame>>,
    cancellation: CancellationToken,
}

impl Drop for Connection {
    fn drop(&mut self) {
        if let Some(provider) = self.owner.upgrade() {
            provider.disconnect(&self.id, "disconnected");
        }
    }
}

async fn upgrade(
    State(provider): State<Arc<Ws>>,
    RawQuery(raw): RawQuery,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    transport: WebSocketUpgrade,
) -> Response {
    let auth = url::form_urlencoded::parse(raw.as_deref().unwrap_or_default().as_bytes())
        .map(|(key, value)| (key.into_owned(), Value::String(value.into_owned())))
        .collect();
    let mut metadata = Metadata::new();
    if let Some(Extension(ConnectInfo(peer))) = peer {
        metadata.insert(
            "remoteAddress".to_owned(),
            Value::String(peer.ip().to_string()),
        );
    }
    transport
        .max_message_size(provider.options.max_message_bytes.get())
        .max_frame_size(provider.options.max_message_bytes.get())
        .on_upgrade(move |socket| serve(socket, provider, headers, auth, metadata))
}

async fn serve(
    mut socket: WebSocket,
    provider: Arc<Ws>,
    headers: HeaderMap,
    auth: Metadata,
    metadata: Metadata,
) {
    let Ok(mut connection) = provider.connect(headers, auth, metadata) else {
        let _ = socket.send(Message::Close(None)).await;
        return;
    };
    let mut disconnect_reason = None;
    loop {
        tokio::select! {
            biased;
            () = connection.cancellation.cancelled() => break,
            outgoing = connection.incoming.recv() => {
                let Some(frame) = outgoing else { break };
                let Ok(frame) = serde_json::to_string(&*frame) else { continue };
                tokio::select! {
                    biased;
                    () = connection.cancellation.cancelled() => break,
                    result = socket.send(Message::Text(frame.into())) => if result.is_err() { break; },
                }
            }
            incoming = socket.recv() => {
                let Some(Ok(message)) = incoming else { break };
                let frame = match &message {
                    Message::Text(text) => serde_json::from_str::<Frame>(text.as_str()),
                    Message::Binary(data) => serde_json::from_slice::<Frame>(data),
                    Message::Close(frame) => {
                        if let Some(frame) = frame {
                            disconnect_reason = Some(format!("close:{}", frame.code));
                        }
                        break;
                    }
                    Message::Ping(_) | Message::Pong(_) => continue,
                };
                if let Ok(frame) = frame { provider.receive(&connection.id,frame).await; }
            }
        }
    }
    if let Some(reason) = disconnect_reason {
        provider.disconnect(&connection.id, &reason);
    }
    let _ = timeout(
        Duration::from_millis(150),
        socket.send(Message::Close(None)),
    )
    .await;
}
