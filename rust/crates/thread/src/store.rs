use std::sync::Arc;

use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
        migration::{CREATED_AT, UPDATED_AT, UUID_ID, ensure_postgres_defaults},
        with_transaction,
    },
};
use uuid::Uuid;

use crate::model::{Message, NewThread, Paginated, ReadStatus, Thread, ThreadQuery, ThreadUpdate};

const THREADS: &str = "threads";
const MESSAGES: &str = "thread_messages";
const READ_STATUS: &str = "thread_read_status";
const SCHEMA: [&str; 9] = [
    r#"CREATE TABLE IF NOT EXISTS threads (
        id UUID PRIMARY KEY NOT NULL, title VARCHAR(500) NOT NULL, "creatorId" UUID NOT NULL,
        "resourceType" VARCHAR(255), "resourceId" VARCHAR(255), closed BOOLEAN NOT NULL DEFAULT false,
        "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
    )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_threads_creator ON threads ("creatorId")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_threads_resource ON threads ("resourceType", "resourceId")"#,
    r#"CREATE TABLE IF NOT EXISTS thread_messages (
        id UUID PRIMARY KEY NOT NULL, "threadId" UUID NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        "userId" UUID NOT NULL, body TEXT NOT NULL, "editedAt" TIMESTAMPTZ,
        "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL, UNIQUE ("threadId", id)
    )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_thread_messages_user ON thread_messages ("userId")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_thread_messages_order ON thread_messages ("threadId", "createdAt", id)"#,
    r#"CREATE TABLE IF NOT EXISTS thread_read_status (
        "threadId" UUID NOT NULL, "userId" UUID NOT NULL, "lastReadMessageId" UUID NOT NULL,
        "updatedAt" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("threadId", "userId"),
        FOREIGN KEY ("threadId", "lastReadMessageId") REFERENCES thread_messages ("threadId", id) ON DELETE CASCADE
    )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_thread_read_status_message ON thread_read_status ("threadId", "lastReadMessageId")"#,
    r#"CREATE INDEX IF NOT EXISTS idx_thread_read_status_user ON thread_read_status ("userId")"#,
];

#[derive(Clone)]
pub struct ThreadStore {
    database: Arc<dyn Database>,
}

impl ThreadStore {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema(THREADS).await?;
        for statement in SCHEMA {
            transaction.query(statement, &[]).await?;
        }
        ensure_postgres_defaults(
            transaction.as_mut(),
            &[
                (THREADS, &[UUID_ID, CREATED_AT, UPDATED_AT]),
                (MESSAGES, &[UUID_ID, CREATED_AT, UPDATED_AT]),
                (READ_STATUS, &[UPDATED_AT]),
            ],
        )
        .await?;
        transaction.commit().await?;
        Ok(Self { database })
    }

    pub async fn create(&self, creator: Uuid, input: &NewThread) -> Result<Thread, DatabaseError> {
        let title = bounded(&input.title, 500)?;
        let resource_type = optional_bounded(input.resource_type.as_deref(), 255)?;
        let resource_id = optional_bounded(input.resource_id.as_deref(), 255)?;
        let now = Utc::now();
        let row = self
            .data()
            .create(
                &name(THREADS),
                &[
                    (name("id"), Parameter::Uuid(Uuid::new_v4())),
                    (name("title"), Parameter::Text(title)),
                    (name("creatorId"), Parameter::Uuid(creator)),
                    (name("resourceType"), resource_type),
                    (name("resourceId"), resource_id),
                    (name("closed"), Parameter::Boolean(false)),
                    (name("createdAt"), Parameter::Timestamp(now)),
                    (name("updatedAt"), Parameter::Timestamp(now)),
                ],
                &[],
            )
            .await?
            .ok_or_else(decode)?;
        thread(row)
    }

    pub async fn read(&self, creator: Uuid, id: Uuid) -> Result<Option<Thread>, DatabaseError> {
        self.data()
            .find_one(&name(THREADS), &owned_thread(creator, id))
            .await?
            .map(thread)
            .transpose()
    }

    pub async fn list(
        &self,
        creator: Uuid,
        query: &ThreadQuery,
    ) -> Result<Paginated<Thread>, DatabaseError> {
        let mut filters = vec![equal("creatorId", Parameter::Uuid(creator))];
        if let Some(kind) = &query.resource_type {
            filters.push(equal("resourceType", Parameter::Text(kind)));
        }
        if let Some(resource_id) = &query.resource_id {
            filters.push(equal("resourceId", Parameter::Text(resource_id)));
        }
        if let Some(closed) = query.closed {
            filters.push(equal("closed", Parameter::Boolean(closed)));
        }
        let order = [order("updatedAt", true), order("id", false)];
        self.page(&name(THREADS), &filters, &order, query.page, thread)
            .await
    }

    pub async fn update(
        &self,
        creator: Uuid,
        id: Uuid,
        update: &ThreadUpdate,
    ) -> Result<Option<Thread>, DatabaseError> {
        let mut fields = vec![(name("updatedAt"), Parameter::Timestamp(Utc::now()))];
        if let Some(title) = &update.title {
            fields.push((name("title"), Parameter::Text(bounded(title, 500)?)));
        }
        if let Some(closed) = update.closed {
            fields.push((name("closed"), Parameter::Boolean(closed)));
        }
        self.data()
            .update_where(&name(THREADS), &owned_thread(creator, id), &fields)
            .await?
            .into_iter()
            .next()
            .map(thread)
            .transpose()
    }

    pub async fn delete(&self, creator: Uuid, id: Uuid) -> Result<bool, DatabaseError> {
        Ok(!self
            .data()
            .delete_where(&name(THREADS), &owned_thread(creator, id))
            .await?
            .is_empty())
    }

    pub async fn add_message(
        &self,
        creator: Uuid,
        id: Uuid,
        body: &str,
    ) -> Result<Option<Message>, DatabaseError> {
        let body = bounded(body, 10_000)?.to_owned();
        with_transaction(self.database.as_ref(), |transaction| Box::pin(async move {
            // Claim the thread before reading its latest message. Closing or deleting it
            // serializes with this write on both supported databases.
            let reservation = transaction.query(
                r#"UPDATE threads SET closed = closed WHERE id = $1 AND "creatorId" = $2 AND closed = false RETURNING id"#,
                &[Parameter::Uuid(id), Parameter::Uuid(creator)],
            ).await?;
            if reservation.rows.is_empty() {
                return Ok(None);
            }
            let data = DataStore::in_transaction(transaction);
            let last = data.find_many(&name(MESSAGES), &[equal("threadId", Parameter::Uuid(id))], &[
                order("createdAt", true), order("id", true),
            ], Page { limit: std::num::NonZeroU32::MIN, offset: 0 }).await?.into_iter().next();
            let now = Utc::now();
            let stamp = match last {
                Some(mut row) => now.max(date(&mut row, "createdAt")? + TimeDelta::milliseconds(1)),
                None => now,
            };
            let row = data.create(&name(MESSAGES), &[
                (name("id"), Parameter::Uuid(Uuid::new_v4())),
                (name("threadId"), Parameter::Uuid(id)),
                (name("userId"), Parameter::Uuid(creator)),
                (name("body"), Parameter::Text(&body)),
                (name("editedAt"), Parameter::Null(ParameterType::Timestamp)),
                (name("createdAt"), Parameter::Timestamp(stamp)),
                (name("updatedAt"), Parameter::Timestamp(stamp)),
            ], &[]).await?.ok_or_else(decode)?;
            data.update_by_id(&name(THREADS), Parameter::Uuid(id), &[
                (name("updatedAt"), Parameter::Timestamp(stamp)),
            ]).await?;
            message(row).map(Some)
        })).await
    }

    pub async fn messages(
        &self,
        creator: Uuid,
        id: Uuid,
        page: Page,
    ) -> Result<Option<Paginated<Message>>, DatabaseError> {
        if self.read(creator, id).await?.is_none() {
            return Ok(None);
        }
        let filters = [equal("threadId", Parameter::Uuid(id))];
        let order = [order("createdAt", false), order("id", false)];
        self.page(&name(MESSAGES), &filters, &order, page, message)
            .await
            .map(Some)
    }

    pub async fn update_message(
        &self,
        author: Uuid,
        id: Uuid,
        body: &str,
    ) -> Result<Option<Message>, DatabaseError> {
        let now = Utc::now();
        self.data()
            .update_where(
                &name(MESSAGES),
                &owned_message(author, id),
                &[
                    (name("body"), Parameter::Text(bounded(body, 10_000)?)),
                    (name("editedAt"), Parameter::Timestamp(now)),
                    (name("updatedAt"), Parameter::Timestamp(now)),
                ],
            )
            .await?
            .into_iter()
            .next()
            .map(message)
            .transpose()
    }

    pub async fn delete_message(&self, author: Uuid, id: Uuid) -> Result<bool, DatabaseError> {
        Ok(!self
            .data()
            .delete_where(&name(MESSAGES), &owned_message(author, id))
            .await?
            .is_empty())
    }

    pub async fn mark_read(
        &self,
        creator: Uuid,
        id: Uuid,
        message: Uuid,
    ) -> Result<bool, DatabaseError> {
        let result = self.database.query(
            r#"INSERT INTO thread_read_status ("threadId", "userId", "lastReadMessageId", "updatedAt")
                SELECT t.id, t."creatorId", m.id, $4 FROM threads t
                INNER JOIN thread_messages m ON t.id = m."threadId"
                WHERE t.id = $1 AND t."creatorId" = $2 AND m.id = $3
                ON CONFLICT ("threadId", "userId") DO UPDATE SET
                    "lastReadMessageId" = excluded."lastReadMessageId", "updatedAt" = excluded."updatedAt"
                RETURNING "threadId""#,
            &[Parameter::Uuid(id), Parameter::Uuid(creator), Parameter::Uuid(message), Parameter::Timestamp(Utc::now())],
        ).await;
        match result {
            Ok(result) => Ok(!result.rows.is_empty()),
            Err(error) if error.kind() == ErrorKind::ForeignKeyViolation => Ok(false),
            Err(error) => Err(error),
        }
    }

    pub async fn read_status(
        &self,
        creator: Uuid,
        id: Uuid,
    ) -> Result<Option<ReadStatus>, DatabaseError> {
        self.data()
            .find_one(
                &name(READ_STATUS),
                &[
                    equal("threadId", Parameter::Uuid(id)),
                    equal("userId", Parameter::Uuid(creator)),
                ],
            )
            .await?
            .map(read_status)
            .transpose()
    }

    pub async fn unread_count(&self, creator: Uuid) -> Result<u64, DatabaseError> {
        let mut result = self.database.query(
            r#"SELECT COUNT(*) AS count FROM threads t
            LEFT JOIN thread_read_status r ON r."threadId" = t.id AND r."userId" = t."creatorId"
            LEFT JOIN thread_messages previous ON previous."threadId" = t.id AND previous.id = r."lastReadMessageId"
            WHERE t."creatorId" = $1 AND EXISTS (
                SELECT 1 FROM thread_messages m WHERE m."threadId" = t.id
                AND (previous.id IS NULL OR m."createdAt" > previous."createdAt")
            )"#,
            &[Parameter::Uuid(creator)],
        ).await?;
        match result.rows.pop().and_then(|mut row| row.remove("count")) {
            Some(Cell::Integer(value)) => u64::try_from(value).map_err(|_| decode()),
            _ => Err(decode()),
        }
    }

    async fn page<T>(
        &self,
        table: &Identifier,
        filters: &[Filter<'_>],
        order: &[Order],
        page: Page,
        parse: fn(Row) -> Result<T, DatabaseError>,
    ) -> Result<Paginated<T>, DatabaseError> {
        let data = self.data();
        let page = Page {
            limit: page
                .limit
                .min(std::num::NonZeroU32::new(500).expect("page maximum nonzero")),
            offset: page.offset,
        };
        let (rows, total) = tokio::try_join!(
            data.find_many(table, filters, order, page),
            data.count(table, filters)
        )?;
        Ok(Paginated {
            data: rows.into_iter().map(parse).collect::<Result<_, _>>()?,
            total,
            limit: page.limit.get(),
            offset: page.offset,
        })
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

fn bounded(value: &str, maximum: usize) -> Result<&str, DatabaseError> {
    if value.is_empty() || value.encode_utf16().count() > maximum {
        return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
    }
    Ok(value)
}

fn optional_bounded(value: Option<&str>, maximum: usize) -> Result<Parameter<'_>, DatabaseError> {
    value.map_or(Ok(Parameter::Null(ParameterType::Text)), |value| {
        bounded(value, maximum).map(Parameter::Text)
    })
}

fn name(name: &'static str) -> Identifier {
    Identifier::new(name).expect("known thread table or column")
}

fn equal<'a>(column: &'static str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: name(column),
        comparison: Comparison::Equal(parameter),
    }
}

fn order(column: &'static str, descending: bool) -> Order {
    Order {
        column: name(column),
        descending,
    }
}

fn owned_thread(creator: Uuid, id: Uuid) -> [Filter<'static>; 2] {
    [
        equal("id", Parameter::Uuid(id)),
        equal("creatorId", Parameter::Uuid(creator)),
    ]
}

fn owned_message(author: Uuid, id: Uuid) -> [Filter<'static>; 2] {
    [
        equal("id", Parameter::Uuid(id)),
        equal("userId", Parameter::Uuid(author)),
    ]
}

fn thread(mut row: Row) -> Result<Thread, DatabaseError> {
    let closed = match row.remove("closed") {
        Some(Cell::Boolean(value)) => value,
        Some(Cell::Integer(0)) => false,
        Some(Cell::Integer(1)) => true,
        _ => return Err(decode()),
    };
    Ok(Thread {
        id: uuid(&mut row, "id")?,
        title: text(&mut row, "title")?,
        creator_id: uuid(&mut row, "creatorId")?,
        resource_type: optional_text(&mut row, "resourceType")?,
        resource_id: optional_text(&mut row, "resourceId")?,
        closed,
        created_at: iso(date(&mut row, "createdAt")?),
        updated_at: iso(date(&mut row, "updatedAt")?),
    })
}

fn message(mut row: Row) -> Result<Message, DatabaseError> {
    let edited_at = optional_text(&mut row, "editedAt")?
        .map(|stamp| parse_date(&stamp).map(iso))
        .transpose()?;
    Ok(Message {
        id: uuid(&mut row, "id")?,
        thread_id: uuid(&mut row, "threadId")?,
        user_id: uuid(&mut row, "userId")?,
        body: text(&mut row, "body")?,
        edited_at,
        created_at: iso(date(&mut row, "createdAt")?),
        updated_at: iso(date(&mut row, "updatedAt")?),
    })
}

fn read_status(mut row: Row) -> Result<ReadStatus, DatabaseError> {
    Ok(ReadStatus {
        thread_id: uuid(&mut row, "threadId")?,
        user_id: uuid(&mut row, "userId")?,
        last_read_message_id: uuid(&mut row, "lastReadMessageId")?,
        updated_at: iso(date(&mut row, "updatedAt")?),
    })
}

fn optional_text(row: &mut Row, column: &str) -> Result<Option<String>, DatabaseError> {
    match row.remove(column) {
        Some(Cell::Text(value)) => Ok(Some(value)),
        Some(Cell::Null) => Ok(None),
        _ => Err(decode()),
    }
}

fn text(row: &mut Row, column: &str) -> Result<String, DatabaseError> {
    optional_text(row, column)?.ok_or_else(decode)
}

fn uuid(row: &mut Row, column: &str) -> Result<Uuid, DatabaseError> {
    Uuid::parse_str(&text(row, column)?).map_err(|_| decode())
}

fn date(row: &mut Row, column: &str) -> Result<DateTime<Utc>, DatabaseError> {
    parse_date(&text(row, column)?)
}

fn parse_date(value: &str) -> Result<DateTime<Utc>, DatabaseError> {
    DateTime::parse_from_rfc3339(value)
        .map(|stamp| stamp.with_timezone(&Utc))
        .map_err(|_| decode())
}

fn iso(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn decode() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
