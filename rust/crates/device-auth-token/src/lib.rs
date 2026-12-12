//! Scoped device bearer tokens with portable persistence and one-time issuance.

use std::{collections::BTreeSet, error::Error, fmt, sync::Arc};

use chrono::{DateTime, NaiveDateTime, Utc};
use molecule_api::{
    bond::{MissingBond, Registry},
    data_store::{Comparison, DataStore, Filter, Identifier, Order},
    database::{
        Cell, DATABASE, Database, DatabaseError, Parameter, ParameterType, Row, SqlDialect,
        Transaction,
    },
};
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

pub mod utilities;

use utilities::{constant_time_equal, generate_plaintext_token, hash_plaintext_token};

const HASH_VERSION: u16 = 1;
/// Canonical table used by the database schema and service operations.
pub const TABLE_NAME: &str = "device_auth_tokens";
const EMPTY_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const LEGACY_DEVICE_INDEX: &str = "device_auth_tokens_deviceId_index";
const DEVICE_CREATED_INDEX: &str = "device_auth_tokens_device_created_index";
const LEGACY_COLUMNS: [(&str, &str); 7] = [
    ("createdAt", "created_at"),
    ("deviceId", "device_id"),
    ("hashedToken", "hashed_token"),
    ("lastUsedAt", "last_used_at"),
    ("lastUsedIp", "last_used_ip"),
    ("expiresAt", "expires_at"),
    ("revokedAt", "revoked_at"),
];

/// Storage metadata for the device token resource. The public token type omits the digest.
pub fn resource_definition() -> Value {
    serde_json::json!({
        "name": "DeviceAuthToken",
        "tableName": TABLE_NAME,
        "schema": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "id": { "type": "string" },
                "device_id": { "type": "string" },
                "hashed_token": { "type": "string" },
                "masked": { "type": "string" },
                "scopes": { "type": "array", "items": { "type": "string" } },
                "last_used_at": { "type": "string", "nullable": true },
                "last_used_ip": { "type": "string", "nullable": true },
                "expires_at": { "type": "string", "nullable": true },
                "created_at": { "type": "string" },
                "revoked_at": { "type": "string", "nullable": true },
                "version": { "type": "integer" },
            },
            "required": ["device_id", "hashed_token", "masked", "scopes", "version"],
        },
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
    Mysql,
}

#[derive(Debug)]
pub enum TokenError {
    Database(DatabaseError),
    MissingDatabase(MissingBond),
    ConflictingLegacyColumn(&'static str),
    Missing,
    AlreadyRevoked,
    RandomUnavailable,
    InvalidPrefix,
    InvalidRow,
}

impl fmt::Display for TokenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Database(_) => "device token storage failed",
            Self::MissingDatabase(_) => "device token storage requires a bonded database",
            Self::ConflictingLegacyColumn(column) => {
                return write!(
                    f,
                    "device token storage has both the legacy and current columns for {column}"
                );
            }
            Self::Missing => "device auth token not found",
            Self::AlreadyRevoked => "device auth token has already been revoked",
            Self::RandomUnavailable => "secure randomness is unavailable",
            Self::InvalidPrefix => "device token prefix is invalid",
            Self::InvalidRow => "persisted device token is invalid",
        })
    }
}

impl Error for TokenError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Database(error) => Some(error),
            Self::MissingDatabase(error) => Some(error),
            _ => None,
        }
    }
}

impl From<DatabaseError> for TokenError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

#[derive(Clone, Serialize)]
pub struct DeviceAuthToken {
    pub id: Uuid,
    pub device_id: Uuid,
    #[serde(skip_serializing)]
    hashed_token: String,
    pub masked: String,
    pub scopes: Vec<String>,
    #[serde(serialize_with = "molecule_api::timestamp::serialize_optional_iso_millis")]
    pub last_used_at: Option<DateTime<Utc>>,
    pub last_used_ip: Option<String>,
    #[serde(serialize_with = "molecule_api::timestamp::serialize_optional_iso_millis")]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(serialize_with = "molecule_api::timestamp::serialize_iso_millis")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "molecule_api::timestamp::serialize_optional_iso_millis")]
    pub revoked_at: Option<DateTime<Utc>>,
    pub version: u16,
}

pub struct IssueToken {
    pub device_id: Uuid,
    pub scopes: Vec<String>,
    pub expires_at: Option<DateTime<Utc>>,
    pub prefix: Option<String>,
}

impl IssueToken {
    pub fn new(device_id: Uuid) -> Self {
        Self {
            device_id,
            scopes: Vec::new(),
            expires_at: None,
            prefix: None,
        }
    }
}

pub struct IssuedToken {
    pub token: DeviceAuthToken,
    plaintext: String,
}

impl IssuedToken {
    /// Transfer the only plaintext produced by issuance to a trusted provisioner.
    pub fn into_parts(self) -> (DeviceAuthToken, String) {
        (self.token, self.plaintext)
    }
}

#[derive(Clone)]
pub struct DeviceTokens {
    database: Arc<dyn Database>,
}

impl DeviceTokens {
    /// Open token storage using the database and dialect selected by this application.
    pub async fn from_registry(bonds: &Registry) -> Result<Self, TokenError> {
        let database = bonds
            .require(DATABASE)
            .map_err(TokenError::MissingDatabase)?;
        let dialect = match database.sql_dialect() {
            SqlDialect::Sqlite | SqlDialect::DuckDb => Dialect::Sqlite,
            SqlDialect::Postgres => Dialect::Postgres,
            SqlDialect::Mysql => Dialect::Mysql,
        };
        Self::open(database, dialect).await
    }

    pub async fn open(database: Arc<dyn Database>, dialect: Dialect) -> Result<Self, TokenError> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
            Dialect::Mysql => include_str!("../schema/mysql.sql"),
        };
        let mut migration = database.begin().await?;
        if dialect == Dialect::Postgres {
            migration.query(
                "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('molecule-device-auth-tokens', 0))",
                &[],
            ).await?;
        }
        upgrade_legacy_columns(migration.as_mut(), dialect).await?;
        for statement in schema
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            migration.query(statement, &[]).await?;
        }
        upgrade_device_index(migration.as_mut(), dialect).await?;
        migration.commit().await?;
        Ok(Self { database })
    }

    pub async fn issue(&self, input: IssueToken) -> Result<IssuedToken, TokenError> {
        issue(&self.store(), input).await
    }

    pub async fn verify(&self, plaintext: &str) -> Result<Option<DeviceAuthToken>, TokenError> {
        let digest = hash_plaintext_token(plaintext);
        let row = self
            .store()
            .find_one(
                &table(),
                &[equals("hashed_token", Parameter::Text(&digest))],
            )
            .await?;
        let token = row.map(parse).transpose()?;
        let actual = token
            .as_ref()
            .map_or(EMPTY_HASH, |item| item.hashed_token.as_str());
        let matches_hash = constant_time_equal(actual, &digest);
        Ok(token.filter(|item| {
            matches_hash
                && item.version == HASH_VERSION
                && item.revoked_at.is_none()
                && item.expires_at.is_none_or(|expires| expires > Utc::now())
        }))
    }

    pub async fn revoke(&self, id: Uuid) -> Result<(), TokenError> {
        self.store()
            .update_count(
                &table(),
                &active(id),
                &[(column("revoked_at"), Parameter::Timestamp(Utc::now()))],
            )
            .await?;
        Ok(())
    }

    pub async fn record_use(&self, id: Uuid, ip: Option<&str>) -> Result<(), TokenError> {
        let mut fields = vec![(column("last_used_at"), Parameter::Timestamp(Utc::now()))];
        if let Some(ip) = ip.filter(|value| !value.is_empty()) {
            fields.push((column("last_used_ip"), Parameter::Text(ip)));
        }
        self.store()
            .update_count(&table(), &active(id), &fields)
            .await?;
        Ok(())
    }

    pub async fn list(&self, device_id: Uuid) -> Result<Vec<DeviceAuthToken>, TokenError> {
        let rows = self
            .store()
            .find_all(
                &table(),
                &[equals("device_id", Parameter::Uuid(device_id))],
                &[Order {
                    column: column("created_at"),
                    descending: true,
                }],
            )
            .await?;
        rows.into_iter().map(parse).collect()
    }

    /// Only one rotation can consume a token. Both changes share one transaction.
    pub async fn rotate(&self, id: Uuid) -> Result<IssuedToken, TokenError> {
        let mut transaction = self.database.begin().await?;
        let store = DataStore::in_transaction(transaction.as_mut());
        let rows = store
            .update_where(
                &table(),
                &active(id),
                &[(column("revoked_at"), Parameter::Timestamp(Utc::now()))],
            )
            .await?;
        let Some(previous) = rows.into_iter().next() else {
            return Err(
                if store
                    .find_by_id(&table(), Parameter::Uuid(id))
                    .await?
                    .is_some()
                {
                    TokenError::AlreadyRevoked
                } else {
                    TokenError::Missing
                },
            );
        };
        let previous = parse(previous)?;
        if previous.version != HASH_VERSION {
            return Err(TokenError::InvalidRow);
        }
        let next = issue(
            &store,
            IssueToken {
                device_id: previous.device_id,
                scopes: previous.scopes,
                expires_at: previous.expires_at,
                prefix: None,
            },
        )
        .await?;
        transaction.commit().await?;
        Ok(next)
    }

    fn store(&self) -> DataStore<'static> {
        DataStore::new(Arc::clone(&self.database))
    }
}

async fn upgrade_legacy_columns(
    migration: &mut dyn Transaction,
    dialect: Dialect,
) -> Result<(), TokenError> {
    let (metadata, quote) = match dialect {
        Dialect::Sqlite => (
            "SELECT name FROM pragma_table_info('device_auth_tokens')",
            '"',
        ),
        Dialect::Postgres => (
            "SELECT attname::text AS name FROM pg_attribute WHERE attrelid = to_regclass('device_auth_tokens') AND attnum > 0 AND NOT attisdropped",
            '"',
        ),
        Dialect::Mysql => (
            "SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'device_auth_tokens'",
            '`',
        ),
    };
    let columns = migration.query(metadata, &[]).await?;
    let names = columns
        .rows
        .iter()
        .map(|row| metadata_name(row, "name"))
        .collect::<Result<BTreeSet<_>, _>>()?;
    if let Some((_, current)) = LEGACY_COLUMNS
        .iter()
        .find(|(old, current)| names.contains(old) && names.contains(current))
    {
        return Err(TokenError::ConflictingLegacyColumn(current));
    }
    if dialect == Dialect::Mysql {
        let changes = LEGACY_COLUMNS
            .iter()
            .filter(|(old, _)| names.contains(old))
            .map(|(old, new)| format!("RENAME COLUMN `{old}` TO `{new}`"))
            .collect::<Vec<_>>();
        if !changes.is_empty() {
            migration
                .query(
                    &format!("ALTER TABLE `device_auth_tokens` {}", changes.join(", ")),
                    &[],
                )
                .await?;
        }
        return Ok(());
    }
    for (previous, current) in LEGACY_COLUMNS {
        if names.contains(previous) {
            migration.query(&format!("ALTER TABLE {quote}device_auth_tokens{quote} RENAME COLUMN {quote}{previous}{quote} TO {quote}{current}{quote}"), &[]).await?;
        }
    }
    Ok(())
}

fn metadata_name<'a>(row: &'a Row, field: &str) -> Result<&'a str, TokenError> {
    match row.get(field) {
        Some(Cell::Text(name)) => Ok(name),
        Some(Cell::Bytes(name)) => std::str::from_utf8(name).map_err(|_| TokenError::InvalidRow),
        _ => Err(TokenError::InvalidRow),
    }
}

async fn upgrade_device_index(
    migration: &mut dyn Transaction,
    dialect: Dialect,
) -> Result<(), TokenError> {
    let legacy = [Parameter::Text(LEGACY_DEVICE_INDEX)];
    match dialect {
        Dialect::Sqlite => {
            let existing = migration.query(
                "SELECT name FROM main.sqlite_schema WHERE type='index' AND tbl_name='device_auth_tokens' AND name=$1",
                &legacy,
            ).await?;
            if !existing.rows.is_empty() {
                migration
                    .query(
                        &format!(r#"DROP INDEX IF EXISTS main."{LEGACY_DEVICE_INDEX}""#),
                        &[],
                    )
                    .await?;
            }
        }
        Dialect::Postgres => {
            let existing = migration.query(
                "SELECT quote_ident(schema.nspname) AS namespace
                 FROM pg_index definition JOIN pg_class class ON class.oid = definition.indexrelid
                 JOIN pg_namespace schema ON schema.oid = class.relnamespace
                 WHERE definition.indrelid = to_regclass('device_auth_tokens') AND class.relname = $1",
                &legacy,
            ).await?;
            if let Some(row) = existing.rows.first() {
                let namespace = metadata_name(row, "namespace")?;
                migration
                    .query(
                        &format!(r#"DROP INDEX IF EXISTS {namespace}."{LEGACY_DEVICE_INDEX}""#),
                        &[],
                    )
                    .await?;
            }
        }
        Dialect::Mysql => {
            let existing = migration.query(
                "SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='device_auth_tokens' AND INDEX_NAME IN ($1,$2)",
                &[Parameter::Text(LEGACY_DEVICE_INDEX), Parameter::Text(DEVICE_CREATED_INDEX)],
            ).await?;
            let names = existing
                .rows
                .iter()
                .map(|row| metadata_name(row, "name"))
                .collect::<Result<BTreeSet<_>, _>>()?;
            if !names.contains(DEVICE_CREATED_INDEX) {
                migration.query(&format!("CREATE INDEX `{DEVICE_CREATED_INDEX}` ON `device_auth_tokens` (`device_id`, `created_at` DESC)"), &[]).await?;
            }
            if names.contains(LEGACY_DEVICE_INDEX) {
                migration
                    .query(
                        &format!("DROP INDEX `{LEGACY_DEVICE_INDEX}` ON `device_auth_tokens`"),
                        &[],
                    )
                    .await?;
            }
        }
    }
    Ok(())
}

async fn issue(store: &DataStore<'_>, input: IssueToken) -> Result<IssuedToken, TokenError> {
    let plain = generate_plaintext_token(input.prefix.as_deref())?;
    let digest = hash_plaintext_token(plain.expose());
    let masked = plain.masked();
    let scopes = serde_json::json!(input.scopes);
    let fields = [
        (column("id"), Parameter::Uuid(Uuid::new_v4())),
        (column("device_id"), Parameter::Uuid(input.device_id)),
        (column("hashed_token"), Parameter::Text(&digest)),
        (column("masked"), Parameter::Text(&masked)),
        (column("scopes"), Parameter::Json(&scopes)),
        (column("created_at"), Parameter::Timestamp(Utc::now())),
        (
            column("expires_at"),
            input.expires_at.map_or(
                Parameter::Null(ParameterType::Timestamp),
                Parameter::Timestamp,
            ),
        ),
        (
            column("version"),
            Parameter::Integer(i64::from(HASH_VERSION)),
        ),
    ];
    let row = store
        .create(&table(), &fields, &[])
        .await?
        .ok_or(TokenError::InvalidRow)?;
    Ok(IssuedToken {
        token: parse(row)?,
        plaintext: plain.into_string(),
    })
}

fn table() -> Identifier {
    column(TABLE_NAME)
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("device token columns are static identifiers")
}

fn equals<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn active(id: Uuid) -> [Filter<'static>; 2] {
    [
        equals("id", Parameter::Uuid(id)),
        Filter {
            column: column("revoked_at"),
            comparison: Comparison::IsNull,
        },
    ]
}

fn parse(mut row: Row) -> Result<DeviceAuthToken, TokenError> {
    let required = |row: &mut Row, key| text(row, key)?.ok_or(TokenError::InvalidRow);
    let id = Uuid::parse_str(&required(&mut row, "id")?).map_err(|_| TokenError::InvalidRow)?;
    let device_id =
        Uuid::parse_str(&required(&mut row, "device_id")?).map_err(|_| TokenError::InvalidRow)?;
    let version = match row.remove("version") {
        Some(Cell::Integer(value)) => u16::try_from(value).map_err(|_| TokenError::InvalidRow)?,
        _ => return Err(TokenError::InvalidRow),
    };
    let scopes = match row.remove("scopes") {
        Some(Cell::Json(value)) => Some(value),
        Some(Cell::Text(value)) => serde_json::from_str(&value).ok(),
        _ => None,
    };
    let scopes = match scopes {
        Some(Value::Array(values)) => values
            .into_iter()
            .filter_map(|scope| scope.as_str().map(str::to_owned))
            .collect(),
        _ => Vec::new(),
    };
    Ok(DeviceAuthToken {
        id,
        device_id,
        version,
        scopes,
        hashed_token: required(&mut row, "hashed_token")?,
        masked: required(&mut row, "masked")?,
        last_used_at: timestamp(&mut row, "last_used_at")?,
        last_used_ip: text(&mut row, "last_used_ip")?,
        expires_at: timestamp(&mut row, "expires_at")?,
        created_at: timestamp(&mut row, "created_at")?.ok_or(TokenError::InvalidRow)?,
        revoked_at: timestamp(&mut row, "revoked_at")?,
    })
}

fn text(row: &mut Row, key: &str) -> Result<Option<String>, TokenError> {
    match row.remove(key) {
        Some(Cell::Text(value)) => Ok(Some(value)),
        Some(Cell::Null) => Ok(None),
        _ => Err(TokenError::InvalidRow),
    }
}

fn timestamp(row: &mut Row, key: &str) -> Result<Option<DateTime<Utc>>, TokenError> {
    text(row, key)?
        .map(|raw| {
            DateTime::parse_from_rfc3339(&raw)
                .map(|value| value.with_timezone(&Utc))
                .or_else(|_| {
                    NaiveDateTime::parse_from_str(&raw, "%Y-%m-%d %H:%M:%S%.f")
                        .map(|value| value.and_utc())
                })
                .map_err(|_| TokenError::InvalidRow)
        })
        .transpose()
}
