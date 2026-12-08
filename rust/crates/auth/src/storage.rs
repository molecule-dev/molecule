use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::database::{Database, DatabaseError, Parameter, QueryResult, Transaction};
use uuid::{Uuid, fmt::Hyphenated};

/// Native UUID and timestamp columns for applications initialized by TypeScript on PostgreSQL.
#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum AccountColumns {
    Text,
    PostgresNative,
}

impl AccountColumns {
    pub(crate) const ID_PROJECTION: &'static str =
        "SELECT users.id FROM (SELECT 1) AS one LEFT JOIN users ON FALSE";

    pub(crate) async fn detect(database: &dyn Database) -> Result<Self, DatabaseError> {
        // The null row exposes the declared type even before an account is registered.
        let result = database.query(Self::ID_PROJECTION, &[]).await?;
        Ok(Self::from_id_projection(&result))
    }

    pub(crate) fn from_id_projection(result: &QueryResult) -> Self {
        // PostgreSQL's built-in UUID type OID. SQLite reports no OID for this column.
        const POSTGRES_UUID: u32 = 2950;
        if result.fields.first().and_then(|field| field.data_type_id) == Some(POSTGRES_UUID) {
            Self::PostgresNative
        } else {
            Self::Text
        }
    }

    pub(crate) fn id(self, id: &AccountId) -> Parameter<'_> {
        match self {
            Self::Text => Parameter::Text(id.as_str()),
            Self::PostgresNative => Parameter::Uuid(id.uuid),
        }
    }

    pub(crate) fn timestamp(self, date: &AccountTimestamp) -> Parameter<'_> {
        match self {
            Self::Text => Parameter::Text(&date.text),
            Self::PostgresNative => Parameter::Timestamp(date.value),
        }
    }

    pub(crate) fn stored_timestamp(self, text: &str) -> Result<Parameter<'_>, DatabaseError> {
        match self {
            Self::Text => Ok(Parameter::Text(text)),
            Self::PostgresNative => DateTime::parse_from_rfc3339(text)
                .map(|value| Parameter::Timestamp(value.to_utc()))
                .map_err(|_| super::decode_error()),
        }
    }

    pub(crate) async fn lock_devices(
        self,
        transaction: &mut dyn Transaction,
        user: &AccountId,
    ) -> Result<(), DatabaseError> {
        if self == Self::PostgresNative {
            transaction.query(
                "SELECT pg_advisory_xact_lock(hashtextextended('molecule-devices:' || $1, 0)) IS NULL AS locked",
                &[Parameter::Text(user.as_str())],
            ).await?;
        }
        Ok(())
    }
}

pub(crate) struct AccountId {
    uuid: Uuid,
    text: [u8; Hyphenated::LENGTH],
}

impl AccountId {
    pub(crate) fn new(uuid: Uuid) -> Self {
        let mut text = [0; Hyphenated::LENGTH];
        uuid.hyphenated().encode_lower(&mut text);
        Self { uuid, text }
    }

    pub(crate) fn as_str(&self) -> &str {
        std::str::from_utf8(&self.text).expect("hyphenated UUIDs encode as ASCII")
    }
}

pub(crate) struct AccountTimestamp {
    value: DateTime<Utc>,
    text: String,
}

impl AccountTimestamp {
    pub(crate) fn new(value: DateTime<Utc>) -> Self {
        Self {
            text: value.to_rfc3339_opts(SecondsFormat::Millis, true),
            value,
        }
    }

    pub(crate) fn now() -> Self {
        let millis = Utc::now().timestamp_millis();
        Self::new(
            DateTime::from_timestamp_millis(millis)
                .expect("the current date fits UTC milliseconds"),
        )
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.text
    }
}
