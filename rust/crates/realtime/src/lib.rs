//! Typed application realtime channels, room membership, and transport events.

pub mod rooms;
pub mod ws;
pub use ws::sse;

use std::{
    fmt,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use axum::http::HeaderMap;
use chrono::{DateTime, Utc};
use futures_util::future::BoxFuture;
use molecule_api::{
    bond::{Category, Registry},
    logger::{Entry, Level, Logger},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const REALTIME: Category<dyn Provider> = Category::new("realtime");
const STARTUP_HOOKS: Category<Mutex<Vec<Hook>>> = Category::new("realtime-startup-hooks");
pub type Metadata = Map<String, Value>;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Room {
    pub id: String,
    pub name: String,
    pub clients: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Metadata>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomOptions {
    pub max_clients: Option<usize>,
    pub metadata: Option<Metadata>,
    #[serde(default)]
    pub persistent: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Presence {
    pub client_id: String,
    pub joined_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Metadata>,
}

#[derive(Clone)]
pub struct JoinRequest {
    pub client_id: String,
    pub room: String,
    pub auth: Metadata,
    pub headers: HeaderMap,
}

pub type Guard =
    Arc<dyn Fn(JoinRequest) -> BoxFuture<'static, Result<bool, RealtimeError>> + Send + Sync>;
pub type MessageHandler = Arc<dyn Fn(&str, &str, &str, &Value) + Send + Sync>;
pub type ConnectionHandler = Arc<dyn Fn(&str, &Metadata) + Send + Sync>;
pub type DisconnectionHandler = Arc<dyn Fn(&str, &str) + Send + Sync>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RealtimeError {
    MissingProvider,
    RoomNotFound,
    RoomFull,
    ClientNotFound,
    ClientLimit,
    Closed,
    Backpressure,
    InvalidInput,
}

impl fmt::Display for RealtimeError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(match self {
            Self::MissingProvider => "realtime provider is not configured",
            Self::RoomNotFound => "realtime room does not exist",
            Self::RoomFull => "realtime room is full",
            Self::ClientNotFound => "realtime client is not connected",
            Self::ClientLimit => "realtime connection limit reached",
            Self::Closed => "realtime provider is closed",
            Self::Backpressure => "realtime client queue is full or closed",
            Self::InvalidInput => "invalid realtime input",
        })
    }
}

impl std::error::Error for RealtimeError {}

#[async_trait]
pub trait Provider: Send + Sync {
    async fn create_room(&self, name: String, options: RoomOptions) -> Result<Room, RealtimeError>;
    async fn join_room(&self, room: &str, client: &str) -> Result<(), RealtimeError>;
    async fn leave_room(&self, room: &str, client: &str) -> Result<(), RealtimeError>;
    async fn broadcast(&self, room: &str, event: &str, data: Value) -> Result<(), RealtimeError>;
    async fn send_to(&self, client: &str, event: &str, data: Value) -> Result<(), RealtimeError>;
    fn on_message(&self, hook: MessageHandler);
    fn on_connection(&self, hook: ConnectionHandler);
    fn on_disconnection(&self, hook: DisconnectionHandler);
    fn on_join_request(&self, _hook: Guard) {}
    fn supports_join_guards(&self) -> bool {
        false
    }
    async fn get_presence(&self, room: &str) -> Result<Vec<Presence>, RealtimeError>;
    async fn get_rooms(&self) -> Result<Vec<Room>, RealtimeError>;
    async fn close(&self);
}

enum Hook {
    Message(MessageHandler),
    Connection(ConnectionHandler),
    Disconnection(DisconnectionHandler),
    Join(Guard),
}

impl Hook {
    fn attach(self, provider: &dyn Provider) -> bool {
        match self {
            Self::Message(hook) => provider.on_message(hook),
            Self::Connection(hook) => provider.on_connection(hook),
            Self::Disconnection(hook) => provider.on_disconnection(hook),
            Self::Join(hook) => {
                provider.on_join_request(hook);
                return !provider.supports_join_guards();
            }
        }
        false
    }
}

/// Application handle for registration before its realtime transport is bonded.
pub struct Realtime {
    registry: Arc<Registry>,
    hooks: Arc<Mutex<Vec<Hook>>>,
}

impl Realtime {
    pub fn new(registry: Arc<Registry>) -> Self {
        let hooks = registry.get_or_bond(STARTUP_HOOKS, Arc::default());
        Self { registry, hooks }
    }

    pub fn set_provider(&self, provider: Arc<dyn Provider>) {
        let mut hooks = self.hooks.lock().expect("realtime hooks lock poisoned");
        let mut unsupported = false;
        for hook in hooks.drain(..) {
            unsupported |= hook.attach(provider.as_ref());
        }
        self.registry.bond(REALTIME, provider);
        drop(hooks);
        if unsupported {
            self.warn_join_guard();
        }
    }

    pub fn get_provider(&self) -> Result<Arc<dyn Provider>, RealtimeError> {
        self.registry
            .get(REALTIME)
            .ok_or(RealtimeError::MissingProvider)
    }

    pub fn has_provider(&self) -> bool {
        self.registry.get(REALTIME).is_some()
    }

    pub async fn create_room(
        &self,
        name: impl Into<String>,
        options: RoomOptions,
    ) -> Result<Room, RealtimeError> {
        self.get_provider()?.create_room(name.into(), options).await
    }

    pub async fn join_room(&self, room: &str, client: &str) -> Result<(), RealtimeError> {
        self.get_provider()?.join_room(room, client).await
    }

    pub async fn leave_room(&self, room: &str, client: &str) -> Result<(), RealtimeError> {
        self.get_provider()?.leave_room(room, client).await
    }

    pub async fn broadcast(
        &self,
        room: &str,
        event: &str,
        data: Value,
    ) -> Result<(), RealtimeError> {
        self.get_provider()?.broadcast(room, event, data).await
    }

    pub async fn send_to(
        &self,
        client: &str,
        event: &str,
        data: Value,
    ) -> Result<(), RealtimeError> {
        self.get_provider()?.send_to(client, event, data).await
    }

    pub async fn get_presence(&self, room: &str) -> Result<Vec<Presence>, RealtimeError> {
        self.get_provider()?.get_presence(room).await
    }

    pub async fn get_rooms(&self) -> Result<Vec<Room>, RealtimeError> {
        self.get_provider()?.get_rooms().await
    }

    pub async fn close(&self) -> Result<(), RealtimeError> {
        self.get_provider()?.close().await;
        Ok(())
    }

    pub fn on_message(&self, hook: MessageHandler) {
        self.register(Hook::Message(hook));
    }

    pub fn on_connection(&self, hook: ConnectionHandler) {
        self.register(Hook::Connection(hook));
    }

    pub fn on_disconnection(&self, hook: DisconnectionHandler) {
        self.register(Hook::Disconnection(hook));
    }

    pub fn on_join_request(&self, hook: Guard) {
        self.register(Hook::Join(hook));
    }

    fn register(&self, hook: Hook) {
        let mut hooks = self.hooks.lock().expect("realtime hooks lock poisoned");
        if let Some(provider) = self.registry.get(REALTIME) {
            let unsupported = hook.attach(provider.as_ref());
            drop(hooks);
            if unsupported {
                self.warn_join_guard();
            }
        } else {
            hooks.push(hook);
        }
    }

    fn warn_join_guard(&self) {
        self.registry.logger().emit(Entry {
            level: Level::Warn,
            message: "The realtime provider does not advertise support for room join guards.",
            fields: &Map::new(),
        });
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Frame {
    #[serde(default = "default_event")]
    event: String,
    #[serde(default)]
    data: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    room: Option<String>,
}

impl Frame {
    pub(crate) fn new(event: &str, data: Value) -> Self {
        Self {
            event: event.to_owned(),
            data,
            room: None,
        }
    }
}

fn default_event() -> String {
    "message".to_owned()
}
