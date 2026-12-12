use std::sync::Arc;

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row},
    secrets::SecretValue,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::utilities::{DEFAULT_TOKEN_BYTES, generate_token, parse_metadata};

pub(crate) type Record = Map<String, Value>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Email,
    Sms,
    Webhook,
}

impl Channel {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "email" => Some(Self::Email),
            "sms" => Some(Self::Sms),
            "webhook" => Some(Self::Webhook),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Email => "email",
            Self::Sms => "sms",
            Self::Webhook => "webhook",
        }
    }

    pub fn valid_address(self, address: &str) -> bool {
        if address.is_empty() || address.len() > 2048 || address.chars().any(char::is_whitespace) {
            return false;
        }
        match self {
            Self::Email => address.split_once('@').is_some_and(|(local, domain)| {
                !local.is_empty()
                    && !domain.contains('@')
                    && domain
                        .split_once('.')
                        .is_some_and(|(left, right)| !left.is_empty() && !right.is_empty())
            }),
            Self::Sms => {
                let digits = address.strip_prefix('+').unwrap_or(address);
                (7..=15).contains(&digits.len())
                    && !digits.starts_with('0')
                    && digits.bytes().all(|digit| digit.is_ascii_digit())
            }
            Self::Webhook => Url::parse(address).is_ok_and(|url| {
                matches!(url.scheme(), "http" | "https")
                    && url.host().is_some()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.fragment().is_none()
            }),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pending,
    Confirmed,
    Unsubscribed,
}

impl Status {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "confirmed" => Some(Self::Confirmed),
            "unsubscribed" => Some(Self::Unsubscribed),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Confirmed => "confirmed",
            Self::Unsubscribed => "unsubscribed",
        }
    }
}

pub(crate) enum Change {
    Confirm,
    Unsubscribe,
}

impl Change {
    fn column(&self) -> &'static str {
        match self {
            Self::Confirm => "confirmToken",
            Self::Unsubscribe => "unsubscribeToken",
        }
    }

    fn target(&self) -> (Status, &'static str, Comparison<'static>) {
        match self {
            Self::Confirm => (
                Status::Confirmed,
                "confirmedAt",
                Comparison::Equal(Parameter::Text(Status::Pending.as_str())),
            ),
            Self::Unsubscribe => (
                Status::Unsubscribed,
                "unsubscribedAt",
                Comparison::NotEqual(Parameter::Text(Status::Unsubscribed.as_str())),
            ),
        }
    }
}

pub(crate) struct Issued {
    pub subscriber: Record,
    pub confirm_token: SecretValue,
    pub unsubscribe_token: SecretValue,
}

#[derive(Clone)]
pub struct SubscriberStore {
    database: Arc<dyn Database>,
}

impl SubscriberStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> Result<Self, DatabaseError> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        let mut transaction = database.begin().await?;
        for statement in schema
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction.query(statement, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self { database })
    }

    pub(crate) async fn issue(
        &self,
        channel: Channel,
        address: &str,
        topic: Option<&str>,
        metadata: Option<&Value>,
    ) -> Result<Issued, DatabaseError> {
        let confirm_token = token()?;
        let unsubscribe_token = token()?;
        let confirm_digest = digest(confirm_token.expose());
        let unsubscribe_digest = digest(unsubscribe_token.expose());
        let now = Utc::now();
        let fields = [
            (identifier("id"), Parameter::Uuid(Uuid::new_v4())),
            (identifier("channel"), Parameter::Text(channel.as_str())),
            (identifier("address"), Parameter::Text(address)),
            (
                identifier("topic"),
                topic.map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
            ),
            (identifier("confirmToken"), Parameter::Text(&confirm_digest)),
            (
                identifier("unsubscribeToken"),
                Parameter::Text(&unsubscribe_digest),
            ),
            (
                identifier("metadata"),
                metadata.map_or(Parameter::Null(ParameterType::Json), Parameter::Json),
            ),
            (identifier("createdAt"), Parameter::Timestamp(now)),
            (identifier("updatedAt"), Parameter::Timestamp(now)),
        ];
        let subscriber = self
            .data()
            .create(&table(), &fields, &[])
            .await?
            .ok_or_else(|| error(ErrorKind::Query))?;
        Ok(Issued {
            subscriber: public(subscriber),
            confirm_token,
            unsubscribe_token,
        })
    }

    pub(crate) async fn read(&self, id: Uuid) -> Result<Option<Record>, DatabaseError> {
        self.data()
            .find_by_id(&table(), Parameter::Uuid(id))
            .await
            .map(|row| row.map(public))
    }

    pub(crate) async fn delete(&self, id: Uuid) -> Result<bool, DatabaseError> {
        self.data()
            .delete_count(&table(), &[equal("id", Parameter::Uuid(id))])
            .await
            .map(|affected| affected > 0)
    }

    pub(crate) async fn list(
        &self,
        channel: Option<Channel>,
        status: Option<Status>,
        topic: Option<&str>,
        page: Page,
    ) -> Result<(Vec<Record>, u64), DatabaseError> {
        let mut filters = Vec::with_capacity(3);
        if let Some(channel) = channel {
            filters.push(equal("channel", Parameter::Text(channel.as_str())));
        }
        if let Some(status) = status {
            filters.push(equal("status", Parameter::Text(status.as_str())));
        }
        if let Some(topic) = topic.filter(|topic| !topic.is_empty()) {
            filters.push(equal("topic", Parameter::Text(topic)));
        }
        let order = [Order {
            column: identifier("createdAt"),
            descending: true,
        }];
        let (rows, total) = self
            .data()
            .find_many_with_count(&table(), &filters, &order, page)
            .await?;
        Ok((rows.into_iter().map(public).collect(), total))
    }

    pub(crate) async fn transition(
        &self,
        capability: &str,
        change: Change,
    ) -> Result<Option<Record>, DatabaseError> {
        if capability.is_empty()
            || capability.len() > 128
            || !capability
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Ok(None);
        }
        let hashed = digest(capability);
        let candidates = [Parameter::Text(&hashed), Parameter::Text(capability)];
        let (target, timestamp_field, state_filter) = change.target();
        let now = Utc::now();
        let table = table();
        let mut transaction = self.database.begin().await?;
        let store = DataStore::in_transaction(transaction.as_mut());
        let token_filter = || Filter {
            column: identifier(change.column()),
            comparison: Comparison::In(&candidates),
        };
        let mut rows = store
            .update_where(
                &table,
                &[
                    token_filter(),
                    Filter {
                        column: identifier("status"),
                        comparison: state_filter,
                    },
                ],
                &[
                    (identifier("status"), Parameter::Text(target.as_str())),
                    (identifier(timestamp_field), Parameter::Timestamp(now)),
                    (identifier("updatedAt"), Parameter::Timestamp(now)),
                ],
            )
            .await?;
        let row = match rows.pop() {
            Some(row) => Some(row),
            None => store.find_one(&table, &[token_filter()]).await?,
        };
        transaction.commit().await?;
        Ok(row.map(public))
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(Arc::clone(&self.database))
    }
}

fn token() -> Result<SecretValue, DatabaseError> {
    generate_token(DEFAULT_TOKEN_BYTES).map_err(|_| error(ErrorKind::Query))
}

fn digest(token: &str) -> String {
    format!("sha256:{:x}", Sha256::digest(token.as_bytes()))
}

fn error(kind: ErrorKind) -> DatabaseError {
    DatabaseError::new(kind, None, None)
}

fn table() -> Identifier {
    identifier("subscribers")
}

fn identifier(name: &str) -> Identifier {
    Identifier::new(name).expect("subscriber columns are static identifiers")
}

fn equal<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: identifier(name),
        comparison: Comparison::Equal(value),
    }
}

fn public(mut row: Row) -> Record {
    [
        "id",
        "channel",
        "address",
        "topic",
        "status",
        "metadata",
        "confirmedAt",
        "unsubscribedAt",
        "createdAt",
        "updatedAt",
    ]
    .into_iter()
    .map(|name| {
        let value = match row.remove(name) {
            Some(Cell::Json(value)) if name == "metadata" => {
                parse_metadata(value).unwrap_or(Value::Null)
            }
            Some(Cell::Text(value)) if name == "metadata" => {
                parse_metadata(Value::String(value)).unwrap_or(Value::Null)
            }
            Some(Cell::Text(value)) if name.ends_with("At") => {
                let timestamp = DateTime::parse_from_rfc3339(&value)
                    .map(|timestamp| timestamp.to_rfc3339_opts(SecondsFormat::Millis, true))
                    .unwrap_or(value);
                Value::String(timestamp)
            }
            Some(Cell::Text(value)) => Value::String(value),
            _ => Value::Null,
        };
        (name.to_owned(), value)
    })
    .collect()
}
