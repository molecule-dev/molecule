//! Database-backed persistence for notification centers.

use std::num::NonZeroU32;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, with_transaction,
};
use molecule_api::notification_center::{
    BulkNotification, CreateNotification, Notification, NotificationCenter, NotificationPage,
    NotificationQuery, PreferencePatch, Preferences,
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use uuid::Uuid;

mod schema;

/// A persistent notification provider backed by two application-managed tables.
pub struct DatabaseNotificationCenter {
    database: Arc<dyn Database>,
    data: DataStore<'static>,
    notifications: Identifier,
    preferences: Identifier,
    write_audit_timestamps: bool,
}

impl DatabaseNotificationCenter {
    /// Use existing tables that implement the Molecule notification center schema.
    pub fn new(
        database: Arc<dyn Database>,
        notifications: Identifier,
        preferences: Identifier,
    ) -> Self {
        Self {
            data: DataStore::new(database.clone()),
            database,
            notifications,
            preferences,
            write_audit_timestamps: true,
        }
    }

    /// Use app-managed tables that have the timestamp columns required by the
    /// published provider. Notifications require `created_at`; preferences
    /// require neither audit timestamp.
    pub fn from_application_tables(
        database: Arc<dyn Database>,
        notifications: Identifier,
        preferences: Identifier,
    ) -> Self {
        Self {
            write_audit_timestamps: false,
            ..Self::new(database, notifications, preferences)
        }
    }

    /// Ensure the standard SQLite or PostgreSQL tables exist and use them.
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        schema::ensure(database.as_ref()).await?;
        Ok(Self::new(
            database,
            name("notifications"),
            name("notification_preferences"),
        ))
    }

    async fn save(
        store: &DataStore<'_>,
        table: &Identifier,
        user: Uuid,
        notification: CreateNotification,
        write_audit_timestamps: bool,
    ) -> Result<Notification, DatabaseError> {
        let data = notification.data.map(Value::Object);
        let channels = notification
            .channels
            .map(serde_json::to_value)
            .transpose()
            .map_err(|_| decode_error())?;
        let id = Uuid::new_v4();
        let now = Utc::now();
        let mut fields = vec![
            (name("id"), Parameter::Uuid(id)),
            (name("user_id"), Parameter::Uuid(user)),
            (name("type"), Parameter::Text(&notification.kind)),
            (name("title"), Parameter::Text(&notification.title)),
            (name("body"), Parameter::Text(&notification.body)),
            (name("read"), Parameter::Boolean(false)),
            (name("data"), optional_json(data.as_ref())),
            (name("channels"), optional_json(channels.as_ref())),
            (name("created_at"), Parameter::Timestamp(now)),
        ];
        if write_audit_timestamps {
            fields.push((name("updated_at"), Parameter::Timestamp(now)));
        }
        let row = store
            .create(table, &fields, &[])
            .await?
            .ok_or_else(decode_error)?;
        parse(row)
    }
}

#[async_trait]
impl NotificationCenter for DatabaseNotificationCenter {
    async fn send(
        &self,
        user: Uuid,
        notification: CreateNotification,
    ) -> Result<Notification, DatabaseError> {
        Self::save(
            &self.data,
            &self.notifications,
            user,
            notification,
            self.write_audit_timestamps,
        )
        .await
    }

    async fn send_bulk(
        &self,
        notifications: Vec<BulkNotification>,
    ) -> Result<Vec<Notification>, DatabaseError> {
        if notifications.is_empty() {
            return Ok(Vec::new());
        }
        if !self.database.supports_interactive_transactions() {
            let mut rows = Vec::with_capacity(notifications.len());
            for entry in notifications {
                rows.push(self.send(entry.user_id, entry.notification).await?);
            }
            return Ok(rows);
        }
        let table = self.notifications.clone();
        let write_audit_timestamps = self.write_audit_timestamps;
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let store = DataStore::in_transaction(transaction);
                let mut rows = Vec::with_capacity(notifications.len());
                for entry in notifications {
                    rows.push(
                        Self::save(
                            &store,
                            &table,
                            entry.user_id,
                            entry.notification,
                            write_audit_timestamps,
                        )
                        .await?,
                    );
                }
                Ok(rows)
            })
        })
        .await
    }

    async fn get_all(
        &self,
        user: Uuid,
        options: NotificationQuery,
    ) -> Result<NotificationPage, DatabaseError> {
        let mut filters = vec![owner(user)];
        if let Some(read) = options.read {
            filters.push(equal("read", Parameter::Boolean(read)));
        }
        if let Some(kind) = options.kind.as_deref().filter(|kind| !kind.is_empty()) {
            filters.push(equal("type", Parameter::Text(kind)));
        }
        let limit = options.limit.unwrap_or(50);
        let Some(effective_limit) = NonZeroU32::new(limit.min(10_000)) else {
            return Ok(NotificationPage {
                items: Vec::new(),
                total: self.data.count(&self.notifications, &filters).await?,
                limit,
                offset: options.offset,
            });
        };
        let page = Page {
            limit: effective_limit,
            offset: options.offset,
        };
        let order = [
            Order {
                column: name("created_at"),
                descending: true,
            },
            Order {
                column: name("id"),
                descending: true,
            },
        ];
        let (rows, total) = tokio::try_join!(
            self.data
                .find_many(&self.notifications, &filters, &order, page),
            self.data.count(&self.notifications, &filters),
        )?;
        Ok(NotificationPage {
            items: rows.into_iter().map(parse).collect::<Result<_, _>>()?,
            total,
            limit,
            offset: options.offset,
        })
    }

    async fn unread_count(&self, user: Uuid) -> Result<u64, DatabaseError> {
        self.data
            .count(
                &self.notifications,
                &[owner(user), equal("read", Parameter::Boolean(false))],
            )
            .await
    }

    async fn mark_read(&self, user: Uuid, notification: Uuid) -> Result<bool, DatabaseError> {
        let rows = self
            .data
            .update_where(
                &self.notifications,
                &[owner(user), equal("id", Parameter::Uuid(notification))],
                &[(name("read"), Parameter::Boolean(true))],
            )
            .await?;
        Ok(!rows.is_empty())
    }

    async fn mark_all_read(&self, user: Uuid) -> Result<(), DatabaseError> {
        self.data
            .update_count(
                &self.notifications,
                &[owner(user), equal("read", Parameter::Boolean(false))],
                &[(name("read"), Parameter::Boolean(true))],
            )
            .await?;
        Ok(())
    }

    async fn delete(&self, user: Uuid, notification: Uuid) -> Result<bool, DatabaseError> {
        let rows = self
            .data
            .delete_where(
                &self.notifications,
                &[owner(user), equal("id", Parameter::Uuid(notification))],
            )
            .await?;
        Ok(!rows.is_empty())
    }

    async fn get_preferences(&self, user: Uuid) -> Result<Preferences, DatabaseError> {
        let Some(mut row) = self
            .data
            .find_one(&self.preferences, &[owner(user)])
            .await?
        else {
            return Ok(Preferences::default());
        };
        Ok(Preferences {
            email: boolean(&mut row, "email")?,
            push: boolean(&mut row, "push")?,
            sms: boolean(&mut row, "sms")?,
            channels: json_field(row.remove("channels")).unwrap_or_default(),
        })
    }

    async fn set_preferences(
        &self,
        user: Uuid,
        patch: PreferencePatch,
    ) -> Result<(), DatabaseError> {
        let channels = patch
            .channels
            .map(serde_json::to_value)
            .transpose()
            .map_err(|_| decode_error())?;
        let defaults = Preferences::default();
        let now = Utc::now();
        let empty = Value::Object(Default::default());
        let mut fields = vec![
            (name("id"), Parameter::Uuid(Uuid::new_v4())),
            (name("user_id"), Parameter::Uuid(user)),
            (
                name("email"),
                Parameter::Boolean(patch.email.unwrap_or(defaults.email)),
            ),
            (
                name("push"),
                Parameter::Boolean(patch.push.unwrap_or(defaults.push)),
            ),
            (
                name("sms"),
                Parameter::Boolean(patch.sms.unwrap_or(defaults.sms)),
            ),
            (
                name("channels"),
                Parameter::Json(channels.as_ref().unwrap_or(&empty)),
            ),
        ];
        if self.write_audit_timestamps {
            fields.extend([
                (name("created_at"), Parameter::Timestamp(now)),
                (name("updated_at"), Parameter::Timestamp(now)),
            ]);
        }
        let mut updates = Vec::new();
        for (field, value) in [
            ("email", patch.email),
            ("push", patch.push),
            ("sms", patch.sms),
        ] {
            if let Some(value) = value {
                updates.push((name(field), Parameter::Boolean(value)));
            }
        }
        if let Some(channels) = channels.as_ref() {
            updates.push((name("channels"), Parameter::Json(channels)));
        }
        for _ in 0..3 {
            if self
                .data
                .create(&self.preferences, &fields, &[name("user_id")])
                .await?
                .is_some()
                || updates.is_empty()
            {
                return Ok(());
            }
            let rows = self
                .data
                .update_where(&self.preferences, &[owner(user)], &updates)
                .await?;
            if !rows.is_empty() {
                return Ok(());
            }
        }
        Err(DatabaseError::new(ErrorKind::Query, None, None))
    }
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn equal<'a>(column: &'static str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: name(column),
        comparison: Comparison::Equal(parameter),
    }
}

fn owner(user: Uuid) -> Filter<'static> {
    equal("user_id", Parameter::Uuid(user))
}

fn optional_json(value: Option<&Value>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Json), Parameter::Json)
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn json_field<T: DeserializeOwned>(value: Option<Cell>) -> Option<T> {
    match value {
        Some(Cell::Json(value)) => serde_json::from_value(value).ok(),
        Some(Cell::Text(value)) => serde_json::from_str(&value).ok(),
        _ => None,
    }
}

fn text(row: &mut Row, field: &str) -> Result<String, DatabaseError> {
    match row.remove(field) {
        Some(Cell::Text(value)) => Ok(value),
        _ => Err(decode_error()),
    }
}

fn boolean(row: &mut Row, field: &str) -> Result<bool, DatabaseError> {
    match row.remove(field) {
        Some(Cell::Boolean(value)) => Ok(value),
        Some(Cell::Integer(value)) => Ok(value != 0),
        _ => Err(decode_error()),
    }
}

fn parse(mut row: Row) -> Result<Notification, DatabaseError> {
    let timestamp = text(&mut row, "created_at")?;
    let created_at = chrono::DateTime::parse_from_rfc3339(&timestamp)
        .map_err(|_| decode_error())?
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    Ok(Notification {
        id: Uuid::parse_str(&text(&mut row, "id")?).map_err(|_| decode_error())?,
        user_id: Uuid::parse_str(&text(&mut row, "user_id")?).map_err(|_| decode_error())?,
        kind: text(&mut row, "type")?,
        title: text(&mut row, "title")?,
        body: text(&mut row, "body")?,
        read: boolean(&mut row, "read")?,
        data: json_field(row.remove("data")),
        created_at,
    })
}
