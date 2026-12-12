use std::{num::NonZeroU32, sync::Arc};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    ai::Role,
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{Cell, Database, DatabaseError, ErrorKind, Parameter, Row, with_transaction},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{ChatMessage, Context, Conversation};

const TABLE: &str = "conversations";

#[derive(Debug)]
pub enum ConversationError {
    Forbidden,
    ConversationIdRequired,
    Database,
}

impl From<DatabaseError> for ConversationError {
    fn from(_error: DatabaseError) -> Self {
        Self::Database
    }
}

#[derive(Clone)]
pub struct Conversations {
    database: Arc<dyn Database>,
}

#[derive(Deserialize, Serialize)]
struct StoredMessage {
    #[serde(flatten)]
    wire: ChatMessage,
    // A stable anchor lets streaming responses commit in request order even
    // when an earlier provider call takes longer than a later call.
    #[serde(
        rename = "_moleculeTurnId",
        skip_serializing_if = "Option::is_none",
        default
    )]
    turn: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    id: Uuid,
    project_id: Uuid,
    messages: Vec<StoredMessage>,
    ai_context: Context,
    created_at: String,
    updated_at: String,
}

impl From<Record> for Conversation {
    fn from(record: Record) -> Self {
        Self {
            id: record.id,
            project_id: record.project_id,
            messages: record
                .messages
                .into_iter()
                .map(|message| message.wire)
                .collect(),
            ai_context: record.ai_context,
            created_at: record.created_at,
            updated_at: record.updated_at,
        }
    }
}

pub(crate) struct Turn {
    pub(crate) id: Uuid,
    pub(crate) conversation: Conversation,
}

impl Conversations {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin().await?;
        for sql in include_str!("schema.sql")
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction.query(sql, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self { database })
    }

    pub async fn owns(&self, owner: Uuid, project: Uuid) -> bool {
        let owner = owner.to_string();
        self.database
            .query(
                r#"SELECT id FROM projects WHERE id = $1 AND CAST("userId" AS TEXT) = $2"#,
                &[Parameter::Uuid(project), Parameter::Text(&owner)],
            )
            .await
            .is_ok_and(|result| !result.rows.is_empty())
    }

    /// Load the project's main conversation after verifying ownership.
    pub async fn read(
        &self,
        owner: Uuid,
        project: Uuid,
    ) -> Result<Option<Conversation>, ConversationError> {
        if !self.owns(owner, project).await {
            return Err(ConversationError::Forbidden);
        }
        first(&self.data(), project)
            .await
            .map(|record| record.map(Conversation::from))
            .map_err(Into::into)
    }

    pub async fn context(
        &self,
        owner: Uuid,
        project: Uuid,
        context: Option<Context>,
    ) -> Result<Option<Conversation>, ConversationError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock(transaction, owner, project).await?;
                let data = DataStore::in_transaction(transaction);
                let Some(record) = first(&data, project).await? else {
                    return Ok(None);
                };
                let context = context.as_ref().map(to_json).transpose()?;
                let mut fields = vec![field(("updatedAt", Parameter::Timestamp(Utc::now())))];
                if let Some(context) = context.as_ref() {
                    fields.push(field(("aiContext", Parameter::Json(context))));
                }
                data.update_by_id(&column(TABLE), Parameter::Uuid(record.id), &fields)
                    .await?
                    .map(decode)
                    .transpose()
                    .map(|record| record.map(Conversation::from))
                    .map_err(Into::into)
            })
        })
        .await
    }

    pub async fn clear(
        &self,
        owner: Uuid,
        project: Uuid,
        requested: Option<Uuid>,
    ) -> Result<Option<Uuid>, ConversationError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock(transaction, owner, project).await?;
                let data = DataStore::in_transaction(transaction);
                let id = if let Some(requested) = requested {
                    requested
                } else {
                    let rows = data
                        .project_page(
                            &column(TABLE),
                            &[column("id")],
                            &[equals("projectId", Parameter::Uuid(project))],
                            &[],
                            counted(2),
                        )
                        .await?;
                    if rows.len() > 1 {
                        return Err(ConversationError::ConversationIdRequired);
                    }
                    let Some(row) = rows.first() else {
                        return Ok(None);
                    };
                    read_uuid(row, "id")?
                };
                let count = data
                    .delete_count(
                        &column(TABLE),
                        &[
                            equals("id", Parameter::Uuid(id)),
                            equals("projectId", Parameter::Uuid(project)),
                        ],
                    )
                    .await?;
                Ok((count > 0).then_some(id))
            })
        })
        .await
    }

    pub(crate) async fn append(
        &self,
        owner: Uuid,
        project: Uuid,
        content: String,
    ) -> Result<Turn, ConversationError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock(transaction, owner, project).await?;
                let data = DataStore::in_transaction(transaction);
                let id = Uuid::new_v4();
                let now = Utc::now();
                let message = StoredMessage {
                    wire: ChatMessage {
                        role: Role::User,
                        content,
                        attachments: None,
                        tool_calls: None,
                        timestamp: now.to_rfc3339_opts(SecondsFormat::Millis, true),
                    },
                    turn: Some(id),
                };
                let row = if let Some(mut record) = first(&data, project).await? {
                    record.messages.push(message);
                    let history = to_json(&record.messages)?;
                    data.update_by_id(
                        &column(TABLE),
                        Parameter::Uuid(record.id),
                        &[
                            ("messages", Parameter::Json(&history)),
                            ("updatedAt", Parameter::Timestamp(now)),
                        ]
                        .map(field),
                    )
                    .await?
                } else {
                    let history = to_json(&[message])?;
                    data.create(
                        &column(TABLE),
                        &[
                            ("id", Parameter::Uuid(Uuid::new_v4())),
                            ("projectId", Parameter::Uuid(project)),
                            ("messages", Parameter::Json(&history)),
                            ("createdAt", Parameter::Timestamp(now)),
                            ("updatedAt", Parameter::Timestamp(now)),
                        ]
                        .map(field),
                        &[],
                    )
                    .await?
                };
                Ok(Turn {
                    id,
                    conversation: decode(row.ok_or_else(invalid_row)?)?.into(),
                })
            })
        })
        .await
    }

    pub(crate) async fn finish(
        &self,
        owner: Uuid,
        project: Uuid,
        id: Uuid,
        turn: Uuid,
        assistant: Option<ChatMessage>,
    ) -> Result<(), ConversationError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock(transaction, owner, project).await?;
                let data = DataStore::in_transaction(transaction);
                let record = data
                    .find_one(
                        &column(TABLE),
                        &[
                            equals("id", Parameter::Uuid(id)),
                            equals("projectId", Parameter::Uuid(project)),
                        ],
                    )
                    .await?
                    .map(decode)
                    .transpose()?;
                let Some(mut record) = record else {
                    return Ok(());
                };
                let position = record
                    .messages
                    .iter()
                    .position(|item| item.turn == Some(turn));
                if let Some(position) = position {
                    record.messages[position].turn = None;
                    if let Some(assistant) = assistant {
                        record.messages.insert(
                            position + 1,
                            StoredMessage {
                                wire: assistant,
                                turn: None,
                            },
                        );
                    }
                    let history = to_json(&record.messages)?;
                    data.update_by_id(
                        &column(TABLE),
                        Parameter::Uuid(id),
                        &[
                            ("messages", Parameter::Json(&history)),
                            ("updatedAt", Parameter::Timestamp(Utc::now())),
                        ]
                        .map(field),
                    )
                    .await?;
                }
                Ok(())
            })
        })
        .await
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

async fn lock(
    transaction: &mut dyn molecule_api::database::Transaction,
    owner: Uuid,
    project: Uuid,
) -> Result<(), ConversationError> {
    let owner = owner.to_string();
    let result = transaction
        .query(
            r#"UPDATE projects SET id = id WHERE id = $1 AND CAST("userId" AS TEXT) = $2 RETURNING id"#,
            &[Parameter::Uuid(project), Parameter::Text(&owner)],
        )
        .await?;
    if result.rows.is_empty() {
        return Err(ConversationError::Forbidden);
    }
    Ok(())
}

async fn first(data: &DataStore<'_>, project: Uuid) -> Result<Option<Record>, DatabaseError> {
    let sort = ["createdAt", "id"].map(|key| Order {
        column: column(key),
        descending: false,
    });
    let rows = data
        .find_many(
            &column(TABLE),
            &[equals("projectId", Parameter::Uuid(project))],
            &sort,
            counted(1),
        )
        .await?;
    rows.into_iter().next().map(decode).transpose()
}

fn counted(limit: u32) -> Page {
    Page {
        limit: NonZeroU32::new(limit).expect("fixed conversation page size is positive"),
        offset: 0,
    }
}

fn field<'a>((name, value): (&str, Parameter<'a>)) -> (Identifier, Parameter<'a>) {
    (column(name), value)
}

fn equals<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("fixed conversation table or column")
}

fn read_uuid(row: &Row, field: &str) -> Result<Uuid, DatabaseError> {
    let Some(Cell::Text(id)) = row.get(field) else {
        return Err(invalid_row());
    };
    id.parse().map_err(|_| invalid_row())
}

fn to_json(data: &impl Serialize) -> Result<Value, DatabaseError> {
    serde_json::to_value(data).map_err(|_| invalid_row())
}

fn decode(row: Row) -> Result<Record, DatabaseError> {
    let object = row
        .into_iter()
        .map(|(name, value)| {
            let value = match value {
                Cell::Null => Value::Null,
                Cell::Json(Value::String(text))
                    if matches!(name.as_str(), "messages" | "aiContext") =>
                {
                    serde_json::from_str(&text).map_err(|_| invalid_row())?
                }
                Cell::Json(value) => value,
                Cell::Text(text) if matches!(name.as_str(), "messages" | "aiContext") => {
                    serde_json::from_str(&text).map_err(|_| invalid_row())?
                }
                Cell::Text(text) if matches!(name.as_str(), "createdAt" | "updatedAt") => {
                    DateTime::parse_from_rfc3339(&text).map_or(Value::String(text), |time| {
                        Value::String(
                            time.with_timezone(&Utc)
                                .to_rfc3339_opts(SecondsFormat::Millis, true),
                        )
                    })
                }
                Cell::Text(text) => Value::String(text),
                _ => return Err(invalid_row()),
            };
            Ok((name, value))
        })
        .collect::<Result<Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(object)).map_err(|_| invalid_row())
}

fn invalid_row() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
