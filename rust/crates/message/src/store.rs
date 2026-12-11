use std::{fmt, sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use molecule_api::{
    bond::Registry,
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, Row,
        migration::{CREATED_AT, UPDATED_AT, UUID_ID, ensure_postgres_defaults},
        with_transaction,
    },
};
use molecule_api_realtime::REALTIME;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{
    Attachment, Message, Thread, canonical_participants,
    model::{iso_date, valid_body},
    thread_room_id,
};

/// Realtime event emitted when a direct message is sent.
pub const MESSAGE_SENT: &str = "message:sent";
/// Realtime event emitted when a thread is marked read.
pub const MESSAGE_READ: &str = "message:read";

#[derive(Debug)]
pub enum ConversationError {
    Database(DatabaseError),
    ThreadNotFound,
    NotParticipant,
    SelfThread,
    InvalidInput,
}

impl From<DatabaseError> for ConversationError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl fmt::Display for ConversationError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(error) => fmt::Display::fmt(error, output),
            Self::ThreadNotFound => output.write_str("Thread not found"),
            Self::NotParticipant => output.write_str("You are not a participant in this thread"),
            Self::SelfThread => output.write_str("Cannot start a thread with yourself"),
            Self::InvalidInput => output.write_str("Invalid message input"),
        }
    }
}

impl std::error::Error for ConversationError {}

#[derive(Clone)]
pub struct MessageStore {
    database: Arc<dyn Database>,
    registry: Arc<Registry>,
}

impl MessageStore {
    pub async fn open(
        database: Arc<dyn Database>,
        registry: Arc<Registry>,
    ) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema("message_threads").await?;
        for statement in include_str!("../schema/messages.sql")
            .split(';')
            .map(str::trim)
            .filter(|line| !line.is_empty())
        {
            transaction.query(statement, &[]).await?;
        }
        ensure_postgres_defaults(
            transaction.as_mut(),
            &[
                ("message_threads", &[UUID_ID, CREATED_AT, UPDATED_AT]),
                ("messages", &[UUID_ID, CREATED_AT]),
            ],
        )
        .await?;
        transaction.commit().await?;
        Ok(Self { database, registry })
    }

    pub async fn get_or_create(
        &self,
        actor: Uuid,
        other: Uuid,
    ) -> Result<Thread, ConversationError> {
        let (first, second) =
            canonical_participants(actor, other).ok_or(ConversationError::SelfThread)?;
        let data = self.data();
        let now = Utc::now();
        let inserted = data
            .create(
                &id("message_threads"),
                &[
                    field("id", Parameter::Uuid(Uuid::new_v4())),
                    field("participantAId", Parameter::Uuid(first)),
                    field("participantBId", Parameter::Uuid(second)),
                    field("createdAt", Parameter::Timestamp(now)),
                    field("updatedAt", Parameter::Timestamp(now)),
                ],
                &[id("participantAId"), id("participantBId")],
            )
            .await?;
        let row = match inserted {
            Some(row) => row,
            None => data
                .find_one(
                    &id("message_threads"),
                    &[
                        equals("participantAId", Parameter::Uuid(first)),
                        equals("participantBId", Parameter::Uuid(second)),
                    ],
                )
                .await?
                .ok_or_else(decode_error)?,
        };
        Ok(decode(row)?)
    }

    pub async fn thread(&self, thread: Uuid, user: Uuid) -> Result<Thread, ConversationError> {
        let row = self
            .data()
            .find_by_id(&id("message_threads"), Parameter::Uuid(thread))
            .await?
            .ok_or(ConversationError::ThreadNotFound)?;
        let found: Thread = decode(row)?;
        if !found.includes(user) {
            return Err(ConversationError::NotParticipant);
        }
        Ok(found)
    }

    pub async fn list_threads(&self, user: Uuid, page: Page) -> Result<Vec<Thread>, DatabaseError> {
        self.database.query(
            "SELECT * FROM message_threads WHERE \"participantAId\" = $1 OR \"participantBId\" = $1
             ORDER BY \"lastMessageAt\" DESC NULLS LAST, id DESC LIMIT $2 OFFSET $3",
            &[Parameter::Uuid(user), Parameter::Integer(i64::from(page.limit.get())),Parameter::Integer(i64::from(page.offset))],
        ).await?.rows.into_iter().map(decode).collect()
    }

    pub async fn send(
        &self,
        thread: Uuid,
        sender: Uuid,
        body: String,
        attachments: Vec<Attachment>,
    ) -> Result<Message, ConversationError> {
        if !valid_body(&body)
            || attachments.len() > 20
            || !attachments.iter().all(Attachment::valid)
        {
            return Err(ConversationError::InvalidInput);
        }
        let now = Utc::now();
        let message=with_transaction(self.database.as_ref(),move |transaction|Box::pin(async move {
            let updated=transaction.query(
                "UPDATE message_threads SET
                    \"lastMessageAt\" = CASE WHEN \"lastMessageAt\" IS NULL OR \"lastMessageAt\" < $3 THEN $3 ELSE \"lastMessageAt\" END,
                    \"updatedAt\" = CASE WHEN \"updatedAt\" < $3 THEN $3 ELSE \"updatedAt\" END,
                    \"unreadCountA\" = \"unreadCountA\" + CASE WHEN \"participantBId\" = $2 THEN 1 ELSE 0 END,
                    \"unreadCountB\" = \"unreadCountB\" + CASE WHEN \"participantAId\" = $2 THEN 1 ELSE 0 END
                 WHERE id = $1 AND (\"participantAId\" = $2 OR \"participantBId\" = $2) RETURNING id",
                &[Parameter::Uuid(thread),Parameter::Uuid(sender),Parameter::Timestamp(now)],
            ).await?;
            if updated.rows.is_empty() {
                return Err(missing_thread(transaction,thread).await?);
            }
            let attachments=json!(attachments);
            let data=DataStore::in_transaction(transaction);
            let row=data.create(&id("messages"),&[
                field("id",Parameter::Uuid(Uuid::new_v4())),
                field("threadId",Parameter::Uuid(thread)),
                field("senderId",Parameter::Uuid(sender)),
                field("body",Parameter::Text(&body)),
                field("attachments",Parameter::Json(&attachments)),
                field("createdAt",Parameter::Timestamp(now)),
            ],&[]).await?.ok_or_else(decode_error)?;
            Ok::<Message,ConversationError>(decode(row)?)
        })).await?;
        self.broadcast(thread, MESSAGE_SENT, json!(message)).await;
        Ok(message)
    }

    pub async fn mark_read(&self, thread: Uuid, user: Uuid) -> Result<(), ConversationError> {
        let now = Utc::now();
        with_transaction(self.database.as_ref(),move |transaction|Box::pin(async move {
            let update=transaction.query(
                "UPDATE message_threads SET
                    \"unreadCountA\" = CASE WHEN \"participantAId\" = $2 THEN 0 ELSE \"unreadCountA\" END,
                    \"unreadCountB\" = CASE WHEN \"participantBId\" = $2 THEN 0 ELSE \"unreadCountB\" END,
                    \"updatedAt\" = CASE WHEN \"updatedAt\" < $3 THEN $3 ELSE \"updatedAt\" END
                 WHERE id = $1 AND (\"participantAId\" = $2 OR \"participantBId\" = $2) RETURNING id",
                &[Parameter::Uuid(thread),Parameter::Uuid(user),Parameter::Timestamp(now)],
            ).await?;
            if update.rows.is_empty() {
                return Err(missing_thread(transaction,thread).await?);
            }
            Ok::<_,ConversationError>(())
        })).await?;
        self.broadcast(
            thread,
            MESSAGE_READ,
            json!({"threadId":thread,"readerId":user,"readAt":iso_date(now)}),
        )
        .await;
        Ok(())
    }

    pub async fn list_messages(
        &self,
        thread: Uuid,
        user: Uuid,
        before: Option<DateTime<Utc>>,
        page: Page,
    ) -> Result<Vec<Message>, ConversationError> {
        self.thread(thread, user).await?;
        let mut filters = vec![equals("threadId", Parameter::Uuid(thread))];
        if let Some(before) = before {
            filters.push(Filter {
                column: id("createdAt"),
                comparison: Comparison::LessThan(Parameter::Timestamp(before)),
            });
        }
        let order = ["createdAt", "id"].map(|column| Order {
            column: id(column),
            descending: true,
        });
        Ok(self
            .data()
            .find_many(&id("messages"), &filters, &order, page)
            .await?
            .into_iter()
            .map(decode)
            .collect::<Result<_, _>>()?)
    }

    pub async fn edit(
        &self,
        message: Uuid,
        sender: Uuid,
        body: String,
    ) -> Result<Option<Message>, ConversationError> {
        if !valid_body(&body) {
            return Err(ConversationError::InvalidInput);
        }
        let fields = [
            field("body", Parameter::Text(&body)),
            field("editedAt", Parameter::Timestamp(Utc::now())),
        ];
        Ok(self
            .data()
            .update_where(&id("messages"), &live_message(message, sender), &fields)
            .await?
            .into_iter()
            .next()
            .map(decode)
            .transpose()?)
    }

    pub async fn delete(&self, message: Uuid, sender: Uuid) -> Result<bool, DatabaseError> {
        let none = json!([]);
        let fields = [
            field("body", Parameter::Text("")),
            field("attachments", Parameter::Json(&none)),
            field("deletedAt", Parameter::Timestamp(Utc::now())),
        ];
        Ok(self
            .data()
            .update_count(&id("messages"), &live_message(message, sender), &fields)
            .await?
            > 0)
    }

    pub async fn unread(&self, user: Uuid) -> Result<u64, DatabaseError> {
        let result=self.database.query(
            "SELECT COALESCE(SUM(CASE WHEN \"participantAId\" = $1 THEN \"unreadCountA\" ELSE \"unreadCountB\" END), 0) AS unread
             FROM message_threads WHERE \"participantAId\" = $1 OR \"participantBId\" = $1",
            &[Parameter::Uuid(user)],
        ).await?;
        match result.rows.first().and_then(|row| row.get("unread")) {
            Some(Cell::Integer(value)) => u64::try_from(*value).map_err(|_| decode_error()),
            _ => Err(decode_error()),
        }
    }

    pub async fn count_messages(&self, thread: Uuid, user: Uuid) -> Result<u64, ConversationError> {
        self.thread(thread, user).await?;
        Ok(self
            .data()
            .count(
                &id("messages"),
                &[equals("threadId", Parameter::Uuid(thread))],
            )
            .await?)
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }

    async fn broadcast(&self, thread: Uuid, event: &str, payload: Value) {
        if let Some(provider) = self.registry.get(REALTIME) {
            let room = thread_room_id(thread);
            let _ = tokio::time::timeout(
                Duration::from_secs(1),
                provider.broadcast(&room, event, payload),
            )
            .await;
        }
    }
}

async fn missing_thread(
    transaction: &mut dyn molecule_api::database::Transaction,
    thread: Uuid,
) -> Result<ConversationError, DatabaseError> {
    let exists = DataStore::in_transaction(transaction)
        .find_by_id(&id("message_threads"), Parameter::Uuid(thread))
        .await?;
    if exists.is_some() {
        return Ok(ConversationError::NotParticipant);
    }
    Ok(ConversationError::ThreadNotFound)
}

fn live_message(message: Uuid, sender: Uuid) -> [Filter<'static>; 3] {
    [
        equals("id", Parameter::Uuid(message)),
        equals("senderId", Parameter::Uuid(sender)),
        Filter {
            column: id("deletedAt"),
            comparison: Comparison::IsNull,
        },
    ]
}

fn equals<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: id(name),
        comparison: Comparison::Equal(value),
    }
}

fn field<'a>(name: &str, value: Parameter<'a>) -> (Identifier, Parameter<'a>) {
    (id(name), value)
}

fn id(name: &str) -> Identifier {
    Identifier::new(name).expect("known message table or column")
}

fn decode<T: DeserializeOwned>(row: Row) -> Result<T, DatabaseError> {
    let mut data = Map::new();
    for (name, value) in row {
        let value = match value {
            Cell::Null => Value::Null,
            Cell::Text(text) if name == "attachments" => serde_json::from_str::<Value>(&text)
                .ok()
                .filter(Value::is_array)
                .unwrap_or_else(|| Value::Array(Vec::new())),
            Cell::Text(text) => Value::String(text),
            Cell::Integer(number) => json!(number),
            Cell::Json(value) => value,
            _ => return Err(decode_error()),
        };
        data.insert(name, value);
    }
    serde_json::from_value(Value::Object(data)).map_err(|_| decode_error())
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
