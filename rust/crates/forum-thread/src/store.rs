use std::{num::NonZeroU32, sync::Arc};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, with_transaction,
    },
};
use molecule_api_utilities::slug::{Options, slugify};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    CreateReply, CreateThread, ForumReply, ForumThread, Listing, Score, Sort, Status, Target,
    UpdateThread, Vote,
};

const THREADS: &str = "forum_threads";
const REPLIES: &str = "forum_replies";
const VOTES: &str = "forum_votes";

#[derive(Clone)]
pub struct Forum {
    database: Arc<dyn Database>,
}

impl Forum {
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

    pub async fn list(
        &self,
        category: Option<Uuid>,
        status: Option<Status>,
        sort: Sort,
        page: Page,
    ) -> Result<Listing, DatabaseError> {
        let mut filters = Vec::new();
        if let Some(category) = category {
            filters.push(equals("category_id", Parameter::Uuid(category)));
        }
        if let Some(status) = status {
            filters.push(equals("status", Parameter::Text(status.as_str())));
        }
        let keys: &[&str] = match sort {
            Sort::Recent => &["last_activity_at", "id"],
            Sort::Top => &["vote_score", "id"],
            Sort::Pinned => &["is_pinned", "last_activity_at", "id"],
        };
        let sort = keys
            .iter()
            .map(|name| order(name, true))
            .collect::<Vec<_>>();
        let (rows, total) = self
            .data()
            .find_many_with_count(&column(THREADS), &filters, &sort, page)
            .await?;
        Ok(Listing {
            data: rows.into_iter().map(decode).collect::<Result<_, _>>()?,
            total,
        })
    }

    pub async fn thread(&self, id: Uuid) -> Result<Option<ForumThread>, DatabaseError> {
        self.data()
            .find_by_id(&column(THREADS), Parameter::Uuid(id))
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn increment_view_count(&self, id: Uuid) -> Result<bool, DatabaseError> {
        let result = self
            .database
            .query(
                "UPDATE forum_threads SET view_count = view_count + 1 WHERE id = $1 RETURNING id",
                &[Parameter::Uuid(id)],
            )
            .await?;
        Ok(!result.rows.is_empty())
    }

    pub async fn open_thread(&self, id: Uuid) -> Result<Option<ForumThread>, DatabaseError> {
        let result = self
            .database
            .query(
                "UPDATE forum_threads SET view_count = view_count + 1 WHERE id = $1 RETURNING *",
                &[Parameter::Uuid(id)],
            )
            .await?;
        result
            .rows
            .into_iter()
            .next()
            .map(|row| {
                let mut thread: ForumThread = decode(row)?;
                thread.view_count = thread.view_count.saturating_sub(1);
                Ok(thread)
            })
            .transpose()
    }

    pub async fn create(
        &self,
        actor: Uuid,
        input: CreateThread,
    ) -> Result<ForumThread, DatabaseError> {
        let slug = slugify(
            &input.title,
            &Options {
                max_length: 120,
                ..Options::default()
            },
        );
        let now = Parameter::Timestamp(Utc::now());
        let result = self
            .data()
            .create(
                &column(THREADS),
                &[
                    ("id", Parameter::Uuid(Uuid::new_v4())),
                    ("author_id", Parameter::Uuid(actor)),
                    ("category_id", nullable_uuid(input.category_id)),
                    ("title", Parameter::Text(&input.title)),
                    ("body", Parameter::Text(&input.body)),
                    ("slug", Parameter::Text(&slug)),
                    ("last_activity_at", now),
                    ("created_at", now),
                    ("updated_at", now),
                ]
                .map(field),
                &[],
            )
            .await?;
        decode(result.ok_or_else(invalid_row)?)
    }

    pub async fn update(
        &self,
        id: Uuid,
        actor: Uuid,
        moderator: bool,
        patch: UpdateThread,
    ) -> Result<Option<ForumThread>, DatabaseError> {
        if !moderator && (patch.status.is_some() || patch.is_pinned.is_some()) {
            return Ok(None);
        }
        let filters = ownership(id, actor, moderator);
        let mut fields = Vec::new();
        fields.extend(
            patch
                .title
                .as_deref()
                .map(|value| field(("title", Parameter::Text(value)))),
        );
        fields.extend(
            patch
                .body
                .as_deref()
                .map(|value| field(("body", Parameter::Text(value)))),
        );
        fields.extend(
            patch
                .category_id
                .map(|value| field(("category_id", nullable_uuid(value)))),
        );
        fields.extend(
            patch
                .status
                .map(|value| field(("status", Parameter::Text(value.as_str())))),
        );
        fields.extend(
            patch
                .is_pinned
                .map(|value| field(("is_pinned", Parameter::Boolean(value)))),
        );
        let data = self.data();
        let row = if fields.is_empty() {
            data.find_one(&column(THREADS), &filters).await?
        } else {
            fields.push(field(("updated_at", Parameter::Timestamp(Utc::now()))));
            data.update_where(&column(THREADS), &filters, &fields)
                .await?
                .into_iter()
                .next()
        };
        row.map(decode).transpose()
    }

    pub async fn delete(
        &self,
        id: Uuid,
        actor: Uuid,
        moderator: bool,
    ) -> Result<bool, DatabaseError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let filters = ownership(id, actor, moderator);
                let rows = DataStore::in_transaction(transaction)
                    .update_where(&column(THREADS), &filters, &[field(("id", Parameter::Uuid(id)))])
                    .await?;
                if rows.is_empty() {
                    return Ok(false);
                }
                let params = [Parameter::Uuid(id)];
                // Older data can have cross-thread replies linked by a global parent ID.
                transaction.query(r#"UPDATE forum_replies SET parent_reply_id = NULL
                    WHERE thread_id <> $1 AND parent_reply_id IN (SELECT id FROM forum_replies WHERE thread_id = $1)"#,
                    &params).await?;
                transaction.query(r#"DELETE FROM forum_votes WHERE (target_type = 'thread' AND target_id = $1)
                    OR (target_type = 'reply' AND target_id IN (SELECT id FROM forum_replies WHERE thread_id = $1))"#,
                    &params).await?;
                DataStore::in_transaction(transaction).delete_count(&column(THREADS), &filters).await.map(|count| count > 0)
            })
        }).await
    }

    pub async fn replies(&self, thread: Uuid) -> Result<Vec<ForumReply>, DatabaseError> {
        let filters = [equals("thread_id", Parameter::Uuid(thread))];
        let page = Page {
            limit: NonZeroU32::MAX,
            offset: 0,
        };
        self.data()
            .find_many(
                &column(REPLIES),
                &filters,
                &[order("created_at", false), order("id", false)],
                page,
            )
            .await?
            .into_iter()
            .map(decode)
            .collect()
    }

    pub async fn reply(
        &self,
        thread: Uuid,
        actor: Uuid,
        input: CreateReply,
    ) -> Result<Option<ForumReply>, DatabaseError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let rows = transaction.query(
                    "UPDATE forum_threads SET id = id WHERE id = $1 AND status NOT IN ('locked', 'archived') RETURNING id",
                    &[Parameter::Uuid(thread)]).await?.rows;
                if rows.is_empty() {
                    return Ok(None);
                }
                let data = DataStore::in_transaction(transaction);
                if let Some(parent) = input.parent_reply_id {
                    let exists = data.find_one(&column(REPLIES), &[
                        equals("id", Parameter::Uuid(parent)),
                        equals("thread_id", Parameter::Uuid(thread)),
                    ]).await?.is_some();
                    if !exists {
                        return Ok(None);
                    }
                }
                let now = Parameter::Timestamp(Utc::now());
                let row = data.create(&column(REPLIES), &[
                    ("id", Parameter::Uuid(Uuid::new_v4())),
                    ("thread_id", Parameter::Uuid(thread)),
                    ("parent_reply_id", nullable_uuid(input.parent_reply_id)),
                    ("author_id", Parameter::Uuid(actor)),
                    ("body", Parameter::Text(&input.body)),
                    ("created_at", now), ("updated_at", now),
                ].map(field), &[]).await?.ok_or_else(invalid_row)?;
                transaction.query(
                    "UPDATE forum_threads SET reply_count = reply_count + 1, last_activity_at = $2 WHERE id = $1",
                    &[Parameter::Uuid(thread), now]).await?;
                decode(row).map(Some)
            })
        }).await
    }

    pub async fn delete_reply(
        &self,
        id: Uuid,
        actor: Uuid,
        moderator: bool,
    ) -> Result<bool, DatabaseError> {
        self.data()
            .update_count(
                &column(REPLIES),
                &ownership(id, actor, moderator),
                &[
                    ("is_deleted", Parameter::Boolean(true)),
                    ("body", Parameter::Text("[deleted]")),
                    ("updated_at", Parameter::Timestamp(Utc::now())),
                ]
                .map(field),
            )
            .await
            .map(|count| count > 0)
    }

    pub async fn vote(
        &self,
        actor: Uuid,
        kind: Target,
        id: Uuid,
        value: Vote,
    ) -> Result<Option<Score>, DatabaseError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let table = match kind { Target::Thread => THREADS, Target::Reply => REPLIES };
                let lock = format!("UPDATE {table} SET id = id WHERE id = $1 RETURNING vote_score");
                let result = transaction.query(&lock, &[Parameter::Uuid(id)]).await?;
                let Some(target) = result.rows.first() else { return Ok(None) };
                let Some(Cell::Integer(score)) = target.get("vote_score") else { return Err(invalid_row()) };
                let filters = [
                    equals("user_id", Parameter::Uuid(actor)),
                    equals("target_type", Parameter::Text(kind.as_str())),
                    equals("target_id", Parameter::Uuid(id)),
                ];
                let data = DataStore::in_transaction(transaction);
                let previous = match data.find_one(&column(VOTES), &filters).await? {
                    Some(row) => match row.get("value") {
                        Some(Cell::Integer(previous)) => *previous,
                        _ => return Err(invalid_row()),
                    },
                    None => 0,
                };
                let delta = value.value() - previous;
                if delta == 0 {
                    return Ok(Some(Score { score: *score }));
                }
                transaction.query(r#"INSERT INTO forum_votes (id, user_id, target_type, target_id, value, created_at)
                    VALUES ($1,$2,$3,$4,$5,$6)
                    ON CONFLICT (user_id, target_type, target_id) DO UPDATE SET value = excluded.value"#,
                    &[Parameter::Uuid(Uuid::new_v4()), Parameter::Uuid(actor), Parameter::Text(kind.as_str()),
                    Parameter::Uuid(id), Parameter::Integer(value.value()), Parameter::Timestamp(Utc::now())])
                    .await?;
                let update = format!("UPDATE {table} SET vote_score = vote_score + $2 WHERE id = $1");
                transaction.query(&update, &[Parameter::Uuid(id), Parameter::Integer(delta)]).await?;
                Ok(Some(Score { score: score + delta }))
            })
        }).await
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

fn ownership(id: Uuid, actor: Uuid, moderator: bool) -> Vec<Filter<'static>> {
    let mut filters = vec![equals("id", Parameter::Uuid(id))];
    if !moderator {
        filters.push(equals("author_id", Parameter::Uuid(actor)));
    }
    filters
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
    Identifier::new(name).expect("fixed forum table or column")
}

fn order(name: &str, descending: bool) -> Order {
    Order {
        column: column(name),
        descending,
    }
}

fn nullable_uuid(value: Option<Uuid>) -> Parameter<'static> {
    value.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid)
}

fn invalid_row() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn decode<T: DeserializeOwned>(row: Row) -> Result<T, DatabaseError> {
    let object = row
        .into_iter()
        .map(|(name, value)| {
            let value = match value {
                Cell::Null => Value::Null,
                Cell::Boolean(value) => Value::Bool(value),
                Cell::Integer(value) if matches!(name.as_str(), "is_pinned" | "is_deleted") => {
                    Value::Bool(value != 0)
                }
                Cell::Integer(value) => Value::from(value),
                Cell::Text(value)
                    if matches!(
                        name.as_str(),
                        "created_at" | "updated_at" | "last_activity_at"
                    ) =>
                {
                    DateTime::parse_from_rfc3339(&value).map_or(Value::String(value), |date| {
                        Value::String(
                            date.with_timezone(&Utc)
                                .to_rfc3339_opts(SecondsFormat::Millis, true),
                        )
                    })
                }
                Cell::Text(value) => Value::String(value),
                _ => return Err(invalid_row()),
            };
            Ok((name, value))
        })
        .collect::<Result<Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(object)).map_err(|_| invalid_row())
}
