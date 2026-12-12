//! Transport-neutral Yjs v1 document updates and per-room awareness.

use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use chrono::Utc;
use indexmap::IndexMap;
use molecule_api_realtime::{
    ConnectionHandler, DisconnectionHandler, MessageHandler, Metadata, Presence, Provider,
    RealtimeError, Room, RoomOptions,
};
use serde::Serialize;
use serde_json::{Value, json};
use yrs::{
    Doc, ReadTxn, StateVector, Transact, Update,
    sync::{Awareness, AwarenessUpdate},
    updates::{decoder::Decode, encoder::Encode},
};

pub const YJS_UPDATE_EVENT: &str = "yjs:update";
pub const YJS_AWARENESS_EVENT: &str = "yjs:awareness";
const MAX_BINARY_BYTES: usize = 1024 * 1024;
const MAX_ROOM_UPDATE_BYTES: usize = 8 * 1024 * 1024;
const MAX_AWARENESS_IDS: usize = 512;
const MAX_TRACKED_CLIENTS: usize = 4096;

type Result<T> = std::result::Result<T, RealtimeError>;
pub type Transport = Arc<dyn Fn(Outbound) + Send + Sync>;
pub type RoomIdGenerator = Arc<dyn Fn() -> String + Send + Sync>;

pub struct Config {
    pub transport: Option<Transport>,
    pub generate_room_id: Option<RoomIdGenerator>,
    pub max_rooms: usize,
    pub max_clients_per_room: usize,
    pub max_pending_messages: usize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            transport: None,
            generate_room_id: None,
            max_rooms: 128,
            max_clients_per_room: 64,
            max_pending_messages: 4096,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Payload {
    Bytes(Arc<[u8]>),
    Json(Value),
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outbound {
    pub room_id: String,
    pub client_id: String,
    pub event: String,
    pub data: Payload,
}

#[derive(Default)]
struct State {
    rooms: IndexMap<String, LiveRoom>,
    clients: HashSet<String>,
    pending: Vec<Outbound>,
    sequence: u64,
    on_connection: Vec<ConnectionHandler>,
    on_message: Vec<MessageHandler>,
    on_disconnection: Vec<DisconnectionHandler>,
    closed: bool,
}

struct LiveRoom {
    room: Room,
    options: RoomOptions,
    awareness: Awareness,
    owners: IndexMap<u64, String>,
    membership: IndexMap<String, Presence>,
    consumed_updates: usize,
}

impl LiveRoom {
    fn snapshot(&self) -> Vec<u8> {
        self.awareness
            .doc()
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    fn update(&mut self, update: &[u8]) -> Result<()> {
        let next = self.consumed_updates.saturating_add(update.len());
        if next > MAX_ROOM_UPDATE_BYTES || update.len() > MAX_BINARY_BYTES {
            return Err(RealtimeError::InvalidInput);
        }
        let update = Update::decode_v1(update).map_err(|_| RealtimeError::InvalidInput)?;
        self.awareness
            .doc()
            .transact_mut()
            .apply_update(update)
            .map_err(|_| RealtimeError::InvalidInput)?;
        self.consumed_updates = next;
        Ok(())
    }

    fn live_awareness_update(&self) -> Result<AwarenessUpdate> {
        let server_id = self.awareness.client_id();
        let live_ids: Vec<u64> = self
            .awareness
            .iter()
            .filter_map(|(id, state)| (id != server_id && state.data.is_some()).then_some(id))
            .collect();
        self.awareness
            .update_with_clients(live_ids)
            .map_err(|_| RealtimeError::InvalidInput)
    }

    fn awareness(&mut self, update: &[u8], client: Option<&str>) -> Result<()> {
        if update.is_empty() || update.len() > MAX_BINARY_BYTES {
            return Err(RealtimeError::InvalidInput);
        }
        let update = AwarenessUpdate::decode_v1(update).map_err(|_| RealtimeError::InvalidInput)?;
        if update.clients.len() > MAX_AWARENESS_IDS {
            return Err(RealtimeError::InvalidInput);
        }
        let existing = self.awareness.iter().count();
        let introduced = update
            .clients
            .keys()
            .filter(|id| self.awareness.meta(**id).is_none())
            .count();
        if existing + introduced > MAX_AWARENESS_IDS
            || update.clients.values().any(|entry| {
                entry.clock == u32::MAX || serde_json::from_str::<Value>(&entry.json).is_err()
            })
        {
            return Err(RealtimeError::InvalidInput);
        }
        if let Some(client) = client {
            if update.clients.keys().any(|id| {
                *id == self.awareness.client_id()
                    || self.owners.get(id).is_some_and(|owner| owner != client)
            }) {
                return Err(RealtimeError::InvalidInput);
            }
            let change = self
                .awareness
                .apply_update_summary(update)
                .map_err(|_| RealtimeError::InvalidInput)?;
            if let Some(change) = change {
                for id in change.added.into_iter().chain(change.updated) {
                    self.owners.insert(id, client.into());
                }
            }
        } else {
            self.awareness
                .apply_update(update)
                .map_err(|_| RealtimeError::InvalidInput)?;
        }
        Ok(())
    }

    fn remove_awareness(&mut self, client: &str) -> Result<Option<Vec<u8>>> {
        let mut removed = self
            .owners
            .iter()
            .filter_map(|(id, owner)| (owner == client).then_some(*id))
            .collect::<Vec<_>>();
        let legacy = u64::from(client_id_to_awareness_id(client));
        if !self.owners.contains_key(&legacy) {
            removed.push(legacy);
        }
        removed.retain(|id| self.awareness.state::<Value>(*id).is_some());
        for id in &removed {
            self.awareness.remove_state(*id);
        }
        self.owners.retain(|_, owner| owner != client);
        if removed.is_empty() {
            return Ok(None);
        }
        self.awareness
            .update_with_clients(removed)
            .map(|awareness| Some(awareness.encode_v1()))
            .map_err(|_| RealtimeError::InvalidInput)
    }

    fn publish(&self, except: Option<&str>, event: &str, data: Payload) -> Vec<Outbound> {
        self.room
            .clients
            .iter()
            .filter(|client| except != Some(client.as_str()))
            .map(|client| outbound(&self.room.id, client, event, data.clone()))
            .collect()
    }
}

pub struct Yjs {
    config: Config,
    state: Mutex<State>,
}

impl Default for Yjs {
    fn default() -> Self {
        Self::new(Config::default())
    }
}

impl Yjs {
    pub fn new(config: Config) -> Self {
        Self {
            config,
            state: Mutex::default(),
        }
    }

    pub fn pending(&self) -> Vec<Outbound> {
        std::mem::take(&mut self.state.lock().expect("Yjs state").pending)
    }

    pub fn snapshot(&self, room: &str) -> Result<Vec<u8>> {
        let state = self.state.lock().expect("Yjs state");
        Ok(state
            .rooms
            .get(room)
            .ok_or(RealtimeError::RoomNotFound)?
            .snapshot())
    }

    pub fn awareness_snapshot(&self, room: &str) -> Result<Vec<u8>> {
        let state = self.state.lock().expect("Yjs state");
        state
            .rooms
            .get(room)
            .ok_or(RealtimeError::RoomNotFound)?
            .live_awareness_update()
            .map(|update| update.encode_v1())
    }

    /// Inspect or mutate a room's backing `yrs::Doc` under the provider lock.
    pub fn with_doc<R>(&self, room: &str, f: impl FnOnce(&Doc) -> R) -> Result<R> {
        let state = self.state.lock().expect("Yjs state");
        let live = state.rooms.get(room).ok_or(RealtimeError::RoomNotFound)?;
        Ok(f(live.awareness.doc()))
    }

    /// Inspect or mutate a room's backing `yrs::sync::Awareness` under the provider lock.
    pub fn with_awareness<R>(&self, room: &str, f: impl FnOnce(&Awareness) -> R) -> Result<R> {
        let state = self.state.lock().expect("Yjs state");
        let live = state.rooms.get(room).ok_or(RealtimeError::RoomNotFound)?;
        Ok(f(&live.awareness))
    }

    /// The transport supplies an application-authenticated room member.
    pub fn apply_inbound(
        &self,
        room: &str,
        client: &str,
        event: &str,
        data: Payload,
    ) -> Result<()> {
        let mut state = self.state.lock().expect("Yjs state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        let live = state.rooms.get(room).ok_or(RealtimeError::RoomNotFound)?;
        if !live.membership.contains_key(client) {
            return Err(RealtimeError::ClientNotFound);
        }
        if let Payload::Json(value) = &data {
            if matches!(event, YJS_UPDATE_EVENT | YJS_AWARENESS_EVENT) {
                return Err(RealtimeError::InvalidInput);
            }
            let handlers = state.on_message.clone();
            drop(state);
            for handler in handlers {
                handler(room, client, event, value);
            }
            return Ok(());
        }
        self.reserve(&state, live.room.clients.len().saturating_sub(1))?;
        let live = state
            .rooms
            .get_mut(room)
            .ok_or(RealtimeError::RoomNotFound)?;
        apply(live, event, &data, Some(client))?;
        let messages = live.publish(Some(client), event, data);
        self.deliver(state, messages);
        Ok(())
    }

    pub fn broadcast_wire(&self, room: &str, event: &str, data: Payload) -> Result<()> {
        let mut state = self.state.lock().expect("Yjs state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        let live = state.rooms.get(room).ok_or(RealtimeError::RoomNotFound)?;
        self.reserve(&state, live.room.clients.len())?;
        let live = state
            .rooms
            .get_mut(room)
            .ok_or(RealtimeError::RoomNotFound)?;
        apply(live, event, &data, None)?;
        let messages = live.publish(None, event, data);
        self.deliver(state, messages);
        Ok(())
    }

    fn reserve(&self, state: &State, count: usize) -> Result<()> {
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        if self.config.transport.is_none()
            && state.pending.len().saturating_add(count) > self.config.max_pending_messages
        {
            return Err(RealtimeError::Backpressure);
        }
        Ok(())
    }

    fn deliver(&self, mut state: std::sync::MutexGuard<'_, State>, messages: Vec<Outbound>) {
        if let Some(send) = &self.config.transport {
            drop(state);
            for message in messages {
                send(message);
            }
        } else {
            state.pending.extend(messages);
        }
    }
}

fn outbound(room: &str, client: &str, event: &str, data: Payload) -> Outbound {
    Outbound {
        room_id: room.into(),
        client_id: client.into(),
        event: event.into(),
        data,
    }
}

fn apply(room: &mut LiveRoom, event: &str, data: &Payload, client: Option<&str>) -> Result<()> {
    match (event, data) {
        (YJS_UPDATE_EVENT, Payload::Bytes(bytes)) => room.update(bytes),
        (YJS_AWARENESS_EVENT, Payload::Bytes(bytes)) => room.awareness(bytes, client),
        (YJS_UPDATE_EVENT | YJS_AWARENESS_EVENT, _) | (_, Payload::Bytes(_)) => {
            Err(RealtimeError::InvalidInput)
        }
        (_, Payload::Json(_)) => Ok(()),
    }
}

pub fn client_id_to_awareness_id(client: &str) -> u32 {
    client.encode_utf16().fold(2_166_136_261u32, |hash, unit| {
        (hash ^ u32::from(unit)).wrapping_mul(16_777_619)
    })
}

#[async_trait]
impl Provider for Yjs {
    async fn create_room(&self, name: String, options: RoomOptions) -> Result<Room> {
        let generated = self
            .config
            .generate_room_id
            .as_ref()
            .map(|generate| generate());
        let mut state = self.state.lock().expect("Yjs state");
        self.reserve(&state, 0)?;
        if state.rooms.len() >= self.config.max_rooms || name.is_empty() || name.len() > 255 {
            return Err(RealtimeError::InvalidInput);
        }
        let id = generated.unwrap_or_else(|| {
            state.sequence += 1;
            format!("room_{}", state.sequence)
        });
        if id.is_empty() || id.len() > 255 || state.rooms.contains_key(&id) {
            return Err(RealtimeError::InvalidInput);
        }
        let room = Room {
            id: id.clone(),
            name,
            clients: Vec::new(),
            metadata: options.metadata.clone(),
        };
        state.rooms.insert(
            id,
            LiveRoom {
                room: room.clone(),
                options,
                awareness: Awareness::new(Doc::new()),
                owners: IndexMap::new(),
                membership: IndexMap::new(),
                consumed_updates: 0,
            },
        );
        Ok(room)
    }

    async fn join_room(&self, room: &str, client: &str) -> Result<()> {
        let mut state = self.state.lock().expect("Yjs state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        if state.clients.len() >= MAX_TRACKED_CLIENTS && !state.clients.contains(client) {
            return Err(RealtimeError::ClientLimit);
        }
        let live = state.rooms.get(room).ok_or(RealtimeError::RoomNotFound)?;
        if live.membership.contains_key(client) {
            return Ok(());
        }
        if client.is_empty() || client.len() > 255 {
            return Err(RealtimeError::InvalidInput);
        }
        let capacity = live
            .options
            .max_clients
            .filter(|&max| max > 0)
            .unwrap_or(self.config.max_clients_per_room)
            .min(self.config.max_clients_per_room);
        if live.room.clients.len() >= capacity {
            return Err(RealtimeError::RoomFull);
        }
        let awareness = live.live_awareness_update()?;
        let has_awareness = !awareness.clients.is_empty();
        self.reserve(&state, 1 + usize::from(has_awareness))?;
        let live = state
            .rooms
            .get_mut(room)
            .ok_or(RealtimeError::RoomNotFound)?;
        let mut messages = vec![outbound(
            room,
            client,
            YJS_UPDATE_EVENT,
            Payload::Bytes(live.snapshot().into()),
        )];
        if has_awareness {
            messages.push(outbound(
                room,
                client,
                YJS_AWARENESS_EVENT,
                Payload::Bytes(awareness.encode_v1().into()),
            ));
        }
        live.room.clients.push(client.into());
        live.membership.insert(
            client.into(),
            Presence {
                client_id: client.into(),
                joined_at: Utc::now(),
                metadata: None,
            },
        );
        let new = state.clients.insert(client.into());
        let connections = if new {
            state.on_connection.clone()
        } else {
            Vec::new()
        };
        if !connections.is_empty() {
            drop(state);
            for handler in connections {
                handler(client, &Metadata::new());
            }
            if let Some(send) = &self.config.transport {
                for message in messages {
                    send(message);
                }
            } else {
                let mut state = self.state.lock().expect("Yjs state");
                if !state.closed {
                    state.pending.extend(messages);
                }
            }
        } else {
            self.deliver(state, messages);
        }
        Ok(())
    }

    async fn leave_room(&self, room: &str, client: &str) -> Result<()> {
        let mut state = self.state.lock().expect("Yjs state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        let live = state.rooms.get(room).ok_or(RealtimeError::RoomNotFound)?;
        if !live.membership.contains_key(client) {
            return Ok(());
        }
        self.reserve(&state, live.room.clients.len().saturating_sub(1))?;
        let live = state
            .rooms
            .get_mut(room)
            .ok_or(RealtimeError::RoomNotFound)?;
        live.membership.shift_remove(client);
        live.room.clients.retain(|member| member != client);
        let messages = live
            .remove_awareness(client)?
            .map_or_else(Vec::new, |awareness| {
                live.publish(
                    Some(client),
                    YJS_AWARENESS_EVENT,
                    Payload::Bytes(awareness.into()),
                )
            });
        if live.room.clients.is_empty() && !live.options.persistent {
            state.rooms.shift_remove(room);
        }
        self.deliver(state, messages);
        Ok(())
    }

    async fn broadcast(&self, room: &str, event: &str, data: Value) -> Result<()> {
        self.broadcast_wire(room, event, Payload::Json(data))
    }

    async fn send_to(&self, client: &str, event: &str, data: Value) -> Result<()> {
        let state = self.state.lock().expect("Yjs state");
        if state.closed {
            return Err(RealtimeError::Closed);
        }
        if !state.clients.contains(client) {
            return Err(RealtimeError::ClientNotFound);
        }
        self.reserve(&state, 1)?;
        let room = state
            .rooms
            .values()
            .find(|live| live.membership.contains_key(client))
            .map_or("", |live| &live.room.id);
        let message = outbound(room, client, event, Payload::Json(data));
        self.deliver(state, vec![message]);
        Ok(())
    }

    fn on_message(&self, hook: MessageHandler) {
        self.state.lock().expect("Yjs state").on_message.push(hook);
    }

    fn on_connection(&self, hook: ConnectionHandler) {
        self.state
            .lock()
            .expect("Yjs state")
            .on_connection
            .push(hook);
    }

    fn on_disconnection(&self, hook: DisconnectionHandler) {
        self.state
            .lock()
            .expect("Yjs state")
            .on_disconnection
            .push(hook);
    }

    async fn get_presence(&self, room: &str) -> Result<Vec<Presence>> {
        let state = self.state.lock().expect("Yjs state");
        let live = state.rooms.get(room).ok_or(RealtimeError::RoomNotFound)?;
        Ok(live
            .membership
            .values()
            .map(|presence| {
                let mut presence = presence.clone();
                let awareness = live
                    .owners
                    .iter()
                    .filter(|(_, owner)| owner.as_str() == presence.client_id)
                    .find_map(|(id, _)| live.awareness.state::<Value>(*id))
                    .or_else(|| {
                        live.awareness
                            .state::<Value>(u64::from(client_id_to_awareness_id(
                                &presence.client_id,
                            )))
                    });
                if let Some(awareness) = awareness {
                    presence
                        .metadata
                        .get_or_insert_with(Metadata::new)
                        .insert("awareness".into(), json!(awareness));
                }
                presence
            })
            .collect())
    }

    async fn get_rooms(&self) -> Result<Vec<Room>> {
        Ok(self
            .state
            .lock()
            .expect("Yjs state")
            .rooms
            .values()
            .map(|room| room.room.clone())
            .collect())
    }

    async fn close(&self) {
        let (clients, hooks) = {
            let mut state = self.state.lock().expect("Yjs state");
            state.closed = true;
            state.rooms.clear();
            state.pending.clear();
            state.on_message.clear();
            state.on_connection.clear();
            (
                std::mem::take(&mut state.clients),
                std::mem::take(&mut state.on_disconnection),
            )
        };
        for client in clients {
            for hook in &hooks {
                hook(&client, "close");
            }
        }
    }
}
