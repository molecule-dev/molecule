//! Persisted realtime rooms with membership checks at each operation boundary.

use std::{
    collections::HashMap,
    fmt,
    sync::{Arc, Mutex},
};

use chrono::{DateTime, SecondsFormat, Utc};
use futures_util::future::BoxFuture;
use molecule_api::database::{
    Cell, Database, DatabaseError, Parameter, ParameterType, Row, SqlDialect, Transaction,
    with_transaction,
};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{JoinRequest, Realtime, RealtimeError};

const CHANNEL_PREFIX: &str = "realtime-rooms:";
const SUBSCRIBER_BUFFER: usize = 128;

/// Resolves an authenticated account from connection credentials.
pub type RoomIdentity = Arc<
    dyn Fn(JoinRequest) -> BoxFuture<'static, Result<Option<Uuid>, RealtimeError>> + Send + Sync,
>;
const MEMBERSHIP: &str = "SELECT room_id,user_id,role,joined_at FROM realtime_room_members WHERE room_id=$1 AND user_id=$2";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Host,
    Guest,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    pub id: Uuid,
    pub kind: String,
    pub owner_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capacity: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub join_code: Option<String>,
    pub is_public: bool,
    #[serde(serialize_with = "timestamp")]
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub room_id: Uuid,
    pub user_id: Uuid,
    pub role: Role,
    #[serde(serialize_with = "timestamp")]
    pub joined_at: DateTime<Utc>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Create {
    pub id: Option<Uuid>,
    pub kind: String,
    pub owner_id: Uuid,
    pub capacity: Option<u32>,
    pub join_code: Option<String>,
    pub is_public: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomEvent {
    pub room_id: Uuid,
    pub kind: String,
    pub payload: Value,
    #[serde(serialize_with = "timestamp")]
    pub sent_at: DateTime<Utc>,
}

#[derive(Debug)]
pub enum Error {
    NotFound(Uuid),
    AtCapacity {
        room: Uuid,
        capacity: u32,
    },
    InvalidJoinCode(Uuid),
    Unauthorized {
        room: Uuid,
        user: Uuid,
        required: Option<Role>,
    },
    InvalidInput,
    InvalidRecord,
    Database(DatabaseError),
    Transport(RealtimeError),
    Subscription(broadcast::error::RecvError),
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(room) => write!(formatter, "Room not found: {room}"),
            Self::AtCapacity { room, capacity } => {
                write!(formatter, "Room {room} is at capacity ({capacity})")
            }
            Self::InvalidJoinCode(room) => write!(formatter, "Invalid join code for room {room}"),
            Self::Unauthorized {
                room,
                user,
                required: Some(role),
            } => {
                let role = if *role == Role::Host { "host" } else { "guest" };
                write!(
                    formatter,
                    "User {user} is not authorised as {role} on room {room}"
                )
            }
            Self::Unauthorized {
                room,
                user,
                required: None,
            } => write!(formatter, "User {user} is not a member of room {room}"),
            Self::InvalidInput => formatter.write_str("Invalid room input"),
            Self::InvalidRecord => formatter.write_str("Invalid persisted room"),
            Self::Database(error) => error.fmt(formatter),
            Self::Transport(error) => error.fmt(formatter),
            Self::Subscription(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for Error {}

impl From<DatabaseError> for Error {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl From<RealtimeError> for Error {
    fn from(error: RealtimeError) -> Self {
        Self::Transport(error)
    }
}

pub fn channel_for(room: Uuid) -> String {
    format!("{CHANNEL_PREFIX}{room}")
}

#[derive(Default)]
struct Subscribers(Mutex<HashMap<Uuid, broadcast::Sender<RoomEvent>>>);

impl Subscribers {
    fn send(&self, event: RoomEvent) {
        if let Some(sender) = self
            .0
            .lock()
            .expect("rooms subscribers poisoned")
            .get(&event.room_id)
        {
            let _ = sender.send(event);
        }
    }
}

#[derive(Clone)]
pub struct Rooms {
    database: Arc<dyn Database>,
    realtime: Arc<Realtime>,
    subscribers: Arc<Subscribers>,
}

impl Rooms {
    pub async fn open(
        database: Arc<dyn Database>,
        realtime: Arc<Realtime>,
        identify: RoomIdentity,
    ) -> Result<Self, Error> {
        let mut schema = database.begin_schema("realtime_rooms").await?;
        for statement in [
            "CREATE TABLE IF NOT EXISTS realtime_rooms (id UUID PRIMARY KEY,kind VARCHAR(64) NOT NULL,owner_id UUID NOT NULL,capacity INTEGER,join_code VARCHAR(64),is_public BOOLEAN NOT NULL,created_at TIMESTAMPTZ NOT NULL)",
            "CREATE TABLE IF NOT EXISTS realtime_room_members (room_id UUID NOT NULL REFERENCES realtime_rooms(id) ON DELETE CASCADE,user_id UUID NOT NULL,role VARCHAR(16) NOT NULL CHECK(role IN ('host','guest')),joined_at TIMESTAMPTZ NOT NULL,PRIMARY KEY(room_id,user_id))",
            "CREATE INDEX IF NOT EXISTS idx_realtime_rooms_kind ON realtime_rooms(kind)",
            "CREATE INDEX IF NOT EXISTS idx_realtime_rooms_owner ON realtime_rooms(owner_id)",
            "CREATE INDEX IF NOT EXISTS idx_realtime_room_members_room ON realtime_room_members(room_id)",
            "CREATE INDEX IF NOT EXISTS idx_realtime_room_members_user ON realtime_room_members(user_id)",
        ] {
            schema.query(statement, &[]).await?;
        }
        if schema.sql_dialect() == SqlDialect::Postgres {
            ensure_postgres_room_defaults(schema.as_mut()).await?;
        }
        schema.commit().await?;

        let membership_database = Arc::downgrade(&database);
        realtime.on_join_request(Arc::new(move |request| {
            let database = membership_database.clone();
            let identify = identify.clone();
            Box::pin(async move {
                let Some(room) = request.room.strip_prefix(CHANNEL_PREFIX) else {
                    return Ok(true);
                };
                let Ok(room) = Uuid::parse_str(room) else {
                    return Ok(false);
                };
                let Some(user) = identify(request).await? else {
                    return Ok(false);
                };
                let database = database.upgrade().ok_or(RealtimeError::Closed)?;
                membership(database.as_ref(), room, user)
                    .await
                    .map(|member| member.is_some())
                    .map_err(|_| RealtimeError::Closed)
            })
        }));

        let subscribers = Arc::new(Subscribers::default());
        let listeners = Arc::downgrade(&subscribers);
        realtime.on_message(Arc::new(move |channel, _client, kind, data| {
            let Some((listeners, room)) = listeners.upgrade().zip(
                channel
                    .strip_prefix(CHANNEL_PREFIX)
                    .and_then(|room| Uuid::parse_str(room).ok()),
            ) else {
                return;
            };
            let sent_at = data["sentAt"]
                .as_str()
                .and_then(|date| DateTime::parse_from_rfc3339(date).ok())
                .map_or_else(millisecond_now, |date| date.to_utc());
            listeners.send(RoomEvent {
                room_id: room,
                kind: kind.into(),
                payload: data.get("payload").unwrap_or(data).clone(),
                sent_at,
            });
        }));
        Ok(Self {
            database,
            realtime,
            subscribers,
        })
    }

    pub async fn create_room(&self, options: Create) -> Result<Room, Error> {
        if options.kind.is_empty()
            || options.kind.chars().count() > 64
            || options
                .capacity
                .is_some_and(|capacity| capacity == 0 || capacity > i32::MAX as u32)
            || options
                .join_code
                .as_ref()
                .is_some_and(|code| code.chars().count() > 64)
        {
            return Err(Error::InvalidInput);
        }
        let has_code = options
            .join_code
            .as_ref()
            .is_some_and(|code| !code.is_empty());
        let room = Room {
            id: options.id.unwrap_or_else(Uuid::new_v4),
            kind: options.kind,
            owner_id: options.owner_id,
            capacity: options.capacity,
            join_code: options.join_code,
            is_public: options.is_public.unwrap_or(true) && !has_code,
            created_at: millisecond_now(),
        };
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                transaction.query(
                    "INSERT INTO realtime_rooms (id,kind,owner_id,capacity,join_code,is_public,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
                    &[
                        Parameter::Uuid(room.id), Parameter::Text(&room.kind), Parameter::Uuid(room.owner_id),
                        room.capacity.map_or(Parameter::Null(ParameterType::Integer), |count| Parameter::Integer(i64::from(count))),
                        room.join_code.as_deref().map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                        Parameter::Boolean(room.is_public), Parameter::Timestamp(room.created_at),
                    ],
                ).await?;
                insert_member(transaction, room.id, room.owner_id, Role::Host, room.created_at).await?;
                Ok(room)
            })
        }).await
    }

    pub async fn join_room(
        &self,
        room: Uuid,
        user: Uuid,
        code: Option<&str>,
    ) -> Result<Member, Error> {
        let code = code.map(str::to_owned);
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock_room(transaction, room).await?;
                let settings = transaction
                    .query(
                        "SELECT capacity,join_code,is_public FROM realtime_rooms WHERE id=$1",
                        &[Parameter::Uuid(room)],
                    )
                    .await?
                    .rows
                    .into_iter()
                    .next()
                    .ok_or(Error::NotFound(room))?;
                let code_matches = match settings.get("join_code") {
                    Some(Cell::Text(expected)) if !expected.is_empty() => bool::from(
                        expected
                            .as_bytes()
                            .ct_eq(code.as_deref().unwrap_or_default().as_bytes()),
                    ),
                    Some(Cell::Null | Cell::Text(_)) => matches!(
                        settings.get("is_public"),
                        Some(Cell::Boolean(true) | Cell::Integer(1))
                    ),
                    _ => return Err(Error::InvalidRecord),
                };
                let existing = transaction
                    .query(MEMBERSHIP, &[Parameter::Uuid(room), Parameter::Uuid(user)])
                    .await?
                    .rows
                    .into_iter()
                    .next()
                    .map(member)
                    .transpose()?;
                if !code_matches
                    && !matches!(
                        existing.as_ref().map(|member| member.role),
                        Some(Role::Host)
                    )
                {
                    return Err(Error::InvalidJoinCode(room));
                }
                if let Some(existing) = existing {
                    return Ok(existing);
                }
                if let Some(Cell::Integer(capacity)) = settings.get("capacity") {
                    let total = transaction
                        .query(
                            "SELECT COUNT(*) AS count FROM realtime_room_members WHERE room_id=$1",
                            &[Parameter::Uuid(room)],
                        )
                        .await?;
                    let Some(Cell::Integer(count)) =
                        total.rows.first().and_then(|row| row.get("count"))
                    else {
                        return Err(Error::InvalidRecord);
                    };
                    if count >= capacity {
                        return Err(Error::AtCapacity {
                            room,
                            capacity: u32::try_from(*capacity).map_err(|_| Error::InvalidRecord)?,
                        });
                    }
                }
                let now = millisecond_now();
                insert_member(transaction, room, user, Role::Guest, now).await
            })
        })
        .await
    }

    pub async fn leave_room(&self, room: Uuid, user: Uuid) -> Result<(), Error> {
        self.database.query(
            "DELETE FROM realtime_room_members WHERE room_id=$1 AND user_id=$2 AND role='guest'",
            &[Parameter::Uuid(room), Parameter::Uuid(user)],
        ).await?;
        Ok(())
    }

    pub async fn close_room(&self, room: Uuid, user: Uuid) -> Result<(), Error> {
        let removed = self.database.query(
            "DELETE FROM realtime_rooms WHERE id=$1 AND EXISTS (SELECT 1 FROM realtime_room_members WHERE room_id=$1 AND user_id=$2 AND role='host')",
            &[Parameter::Uuid(room), Parameter::Uuid(user)],
        ).await?;
        if removed.row_count != Some(1) {
            return Err(Error::Unauthorized {
                room,
                user,
                required: Some(Role::Host),
            });
        }
        self.subscribers
            .0
            .lock()
            .expect("rooms subscribers poisoned")
            .remove(&room);
        Ok(())
    }

    pub async fn list_members(&self, room: Uuid, viewer: Uuid) -> Result<Vec<Member>, Error> {
        self.assert_can_act(room, viewer, None).await?;
        self.database.query(
            "SELECT room_id,user_id,role,joined_at FROM realtime_room_members WHERE room_id=$1 ORDER BY joined_at ASC, CASE role WHEN 'host' THEN 0 ELSE 1 END, user_id ASC",
            &[Parameter::Uuid(room)],
        ).await?.rows.into_iter().map(member).collect()
    }

    pub async fn assert_can_act(
        &self,
        room: Uuid,
        user: Uuid,
        required: Option<Role>,
    ) -> Result<Member, Error> {
        membership(self.database.as_ref(), room, user)
            .await?
            .filter(|member| required != Some(Role::Host) || member.role == Role::Host)
            .ok_or(Error::Unauthorized {
                room,
                user,
                required,
            })
    }

    pub async fn broadcast(
        &self,
        room: Uuid,
        actor: Uuid,
        required: Role,
        kind: String,
        payload: Value,
        sent_at: Option<DateTime<Utc>>,
    ) -> Result<RoomEvent, Error> {
        self.assert_can_act(room, actor, Some(required)).await?;
        if kind.is_empty() || kind.starts_with("molecule:") {
            return Err(Error::InvalidInput);
        }
        let event = RoomEvent {
            room_id: room,
            kind,
            payload,
            sent_at: sent_at.unwrap_or_else(millisecond_now),
        };
        let transport = self.realtime.get_provider()?;
        transport.broadcast(
            &channel_for(room),
            &event.kind,
            json!({"roomId":room,"payload":event.payload,"sentAt":event.sent_at.to_rfc3339_opts(SecondsFormat::Millis,true)}),
        ).await?;
        self.subscribers.send(event.clone());
        Ok(event)
    }

    pub async fn subscribe(&self, room: Uuid, user: Uuid) -> Result<Subscription, Error> {
        self.assert_can_act(room, user, None).await?;
        let receiver = self
            .subscribers
            .0
            .lock()
            .expect("rooms subscribers poisoned")
            .entry(room)
            .or_insert_with(|| broadcast::channel(SUBSCRIBER_BUFFER).0)
            .subscribe();
        Ok(Subscription {
            rooms: self.clone(),
            receiver: Some(receiver),
            room,
            user,
        })
    }
}

async fn ensure_postgres_room_defaults(
    transaction: &mut dyn Transaction,
) -> Result<(), DatabaseError> {
    let columns = transaction
        .query(
            "SELECT attname::text AS name FROM pg_attribute WHERE NOT atthasdef AND \
        ((attrelid='realtime_rooms'::regclass AND attname IN ('id','is_public','created_at')) \
        OR (attrelid='realtime_room_members'::regclass AND attname='joined_at'))",
            &[],
        )
        .await?;
    for (column, statement) in [
        (
            "id",
            "ALTER TABLE realtime_rooms ALTER COLUMN id SET DEFAULT gen_random_uuid()",
        ),
        (
            "is_public",
            "ALTER TABLE realtime_rooms ALTER COLUMN is_public SET DEFAULT TRUE",
        ),
        (
            "created_at",
            "ALTER TABLE realtime_rooms ALTER COLUMN created_at SET DEFAULT now()",
        ),
        (
            "joined_at",
            "ALTER TABLE realtime_room_members ALTER COLUMN joined_at SET DEFAULT now()",
        ),
    ] {
        if columns
            .rows
            .iter()
            .any(|row| matches!(row.get("name"), Some(Cell::Text(name)) if name == column))
        {
            transaction.query(statement, &[]).await?;
        }
    }
    Ok(())
}

/// Drops the receiver and releases the channel after its last subscription.
pub struct Subscription {
    rooms: Rooms,
    receiver: Option<broadcast::Receiver<RoomEvent>>,
    room: Uuid,
    user: Uuid,
}

impl Subscription {
    pub async fn receive(&mut self) -> Result<RoomEvent, Error> {
        self.rooms
            .assert_can_act(self.room, self.user, None)
            .await?;
        let event = self
            .receiver
            .as_mut()
            .expect("live rooms subscription")
            .recv()
            .await
            .map_err(Error::Subscription)?;
        self.rooms
            .assert_can_act(self.room, self.user, None)
            .await?;
        Ok(event)
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.receiver.take();
        let mut senders = self
            .rooms
            .subscribers
            .0
            .lock()
            .expect("rooms subscribers poisoned");
        if senders
            .get(&self.room)
            .is_some_and(|sender| sender.receiver_count() == 0)
        {
            senders.remove(&self.room);
        }
    }
}

async fn membership(
    database: &dyn Database,
    room: Uuid,
    user: Uuid,
) -> Result<Option<Member>, Error> {
    database
        .query(MEMBERSHIP, &[Parameter::Uuid(room), Parameter::Uuid(user)])
        .await?
        .rows
        .into_iter()
        .next()
        .map(member)
        .transpose()
}

async fn lock_room(transaction: &mut dyn Transaction, room: Uuid) -> Result<(), Error> {
    let result = transaction
        .query(
            "UPDATE realtime_rooms SET capacity=capacity WHERE id=$1",
            &[Parameter::Uuid(room)],
        )
        .await?;
    if result.row_count != Some(1) {
        return Err(Error::NotFound(room));
    }
    Ok(())
}

async fn insert_member(
    transaction: &mut dyn Transaction,
    room: Uuid,
    user: Uuid,
    role: Role,
    joined_at: DateTime<Utc>,
) -> Result<Member, Error> {
    transaction.query(
        "INSERT INTO realtime_room_members (room_id,user_id,role,joined_at) VALUES ($1,$2,$3,$4)",
        &[Parameter::Uuid(room),Parameter::Uuid(user),Parameter::Text(if role == Role::Host { "host" } else { "guest" }),Parameter::Timestamp(joined_at)],
    ).await?;
    Ok(Member {
        room_id: room,
        user_id: user,
        role,
        joined_at,
    })
}

fn member(row: Row) -> Result<Member, Error> {
    let text = |key| match row.get(key) {
        Some(Cell::Text(value)) => Ok(value.as_str()),
        _ => Err(Error::InvalidRecord),
    };
    Ok(Member {
        room_id: Uuid::parse_str(text("room_id")?).map_err(|_| Error::InvalidRecord)?,
        user_id: Uuid::parse_str(text("user_id")?).map_err(|_| Error::InvalidRecord)?,
        joined_at: DateTime::parse_from_rfc3339(text("joined_at")?)
            .map_err(|_| Error::InvalidRecord)?
            .to_utc(),
        role: match text("role")? {
            "host" => Role::Host,
            "guest" => Role::Guest,
            _ => return Err(Error::InvalidRecord),
        },
    })
}

fn millisecond_now() -> DateTime<Utc> {
    DateTime::from_timestamp_millis(Utc::now().timestamp_millis())
        .expect("current timestamp fits milliseconds")
}

fn timestamp<S: Serializer>(value: &DateTime<Utc>, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&value.to_rfc3339_opts(SecondsFormat::Millis, true))
}
