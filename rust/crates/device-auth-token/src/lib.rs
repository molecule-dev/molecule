//! Scoped device bearer tokens with portable persistence and one-time issuance.

use std::{error::Error, fmt, sync::Arc};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, NaiveDateTime, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order},
    database::{Cell, Database, DatabaseError, Parameter, ParameterType, Row},
};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;

const DEFAULT_PREFIX: &str = "dvt_";
const HASH_VERSION: u16 = 1;
const EMPTY_HASH: &[u8] = b"0000000000000000000000000000000000000000000000000000000000000000";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Debug)]
pub enum TokenError {
    Database(DatabaseError),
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
    pub last_used_at: Option<DateTime<Utc>>,
    pub last_used_ip: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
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
    pub async fn open(database: Arc<dyn Database>, dialect: Dialect) -> Result<Self, TokenError> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        let mut migration = database.begin().await?;
        for statement in schema
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            migration.query(statement, &[]).await?;
        }
        migration.commit().await?;
        Ok(Self { database })
    }

    pub async fn issue(&self, input: IssueToken) -> Result<IssuedToken, TokenError> {
        issue(&self.store(), input).await
    }

    pub async fn verify(&self, plaintext: &str) -> Result<Option<DeviceAuthToken>, TokenError> {
        let digest = hash(plaintext);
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
            .map_or(EMPTY_HASH, |item| item.hashed_token.as_bytes());
        let matches_hash = bool::from(actual.ct_eq(digest.as_bytes()));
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

async fn issue(store: &DataStore<'_>, input: IssueToken) -> Result<IssuedToken, TokenError> {
    let prefix = input.prefix.as_deref().unwrap_or(DEFAULT_PREFIX);
    if prefix.is_empty()
        || prefix.len() > 64
        || !prefix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err(TokenError::InvalidPrefix);
    }
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| TokenError::RandomUnavailable)?;
    let encoded = URL_SAFE_NO_PAD.encode(bytes);
    let plaintext = format!("{prefix}{encoded}");
    let digest = hash(&plaintext);
    let masked = format!("{prefix}…{}", &encoded[encoded.len() - 4..]);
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
        plaintext,
    })
}

fn table() -> Identifier {
    column("device_auth_tokens")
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

fn hash(plaintext: &str) -> String {
    format!("{:x}", Sha256::digest(plaintext.as_bytes()))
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
