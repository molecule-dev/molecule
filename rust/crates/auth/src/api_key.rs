//! One-time API key delivery and user-scoped key administration.

use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use molecule_api::database::{
    Cell, Connection, Database, DatabaseError, ErrorKind, Field, Parameter, ParameterType, Row,
    Transaction,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::store::{
    AccountColumns, AccountId, AccountTimestamp, decode_error, identifier, required, text,
};

const DEFAULT_PREFIX: &str = "sk_";

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    hashed_token TEXT NOT NULL UNIQUE,
    masked TEXT NOT NULL,
    scopes TEXT NOT NULL,
    last_used_at TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    version BIGINT NOT NULL DEFAULT 1
)";

/// The public metadata for an API key. The stored digest stays in the database.
#[derive(Serialize)]
pub struct ApiKey {
    pub id: Uuid,
    pub user_id: Uuid,
    pub name: String,
    pub masked: String,
    pub scopes: Vec<String>,
    pub last_used_at: Option<String>,
    pub expires_at: Option<String>,
    pub created_at: String,
    pub revoked_at: Option<String>,
    pub version: u8,
}

/// A newly issued key. Only the creation and rotation responses carry plaintext.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedKey {
    pub api_key: ApiKey,
    pub plaintext: String,
}

/// Issue, verify, rotate and revoke API credentials backed by the app's database.
#[derive(Clone)]
pub struct ApiKeys {
    database: Arc<dyn Database>,
    columns: KeyColumns,
}

#[derive(Clone, Copy)]
struct KeyColumns {
    record: AccountColumns,
    owner: AccountColumns,
}

impl KeyColumns {
    async fn lock_owner(
        self,
        transaction: &mut dyn Transaction,
        user: Uuid,
    ) -> Result<bool, DatabaseError> {
        if self.record == AccountColumns::Text {
            return Ok(true);
        }
        // The TypeScript key table has no foreign key. Keep issuance and
        // rotation synchronized with removal of the owning PostgreSQL user.
        let owner = transaction
            .query(
                "SELECT id FROM users WHERE id = $1 FOR KEY SHARE",
                &[Parameter::Uuid(user)],
            )
            .await?;
        Ok(!owner.rows.is_empty())
    }
}

impl ApiKeys {
    /// Enable key storage after the user table has been initialized.
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let columns = AccountColumns::detect(&*database).await?;
        Self::open_for_columns(database, columns).await
    }

    pub(crate) async fn open_for_columns(
        database: Arc<dyn Database>,
        owner: AccountColumns,
    ) -> Result<Self, DatabaseError> {
        match owner {
            AccountColumns::Text => database.query(SCHEMA, &[]).await?,
            AccountColumns::PostgresNative => {
                database
                    .query(&SCHEMA.replace("user_id TEXT", "user_id UUID"), &[])
                    .await?
            }
        };
        // Existing TypeScript tables use UUID, JSONB and timestamptz for keys.
        // Earlier Rust tables used text for those fields even with a UUID owner.
        let projection = database
            .query(
                "SELECT api_keys.id, api_keys.user_id FROM (SELECT 1) AS one LEFT JOIN api_keys ON FALSE",
                &[],
            )
            .await?;
        let columns = KeyColumns {
            record: AccountColumns::from_id_projection(&projection),
            owner: if projection
                .fields
                .get(1)
                .is_some_and(Field::is_postgres_uuid)
            {
                AccountColumns::PostgresNative
            } else {
                AccountColumns::Text
            },
        };
        Ok(Self { database, columns })
    }

    /// Issue a new key and its one-time delivery value.
    pub async fn create(
        &self,
        user: Uuid,
        name: &str,
        scopes: &[String],
        expires: Option<DateTime<Utc>>,
    ) -> Result<IssuedKey, DatabaseError> {
        self.create_with_prefix(user, name, scopes, expires, DEFAULT_PREFIX)
            .await
    }

    /// Issue a key with a caller-selected display prefix and 256 bits of random material.
    pub async fn create_with_prefix(
        &self,
        user: Uuid,
        name: &str,
        scopes: &[String],
        expires: Option<DateTime<Utc>>,
        prefix: &str,
    ) -> Result<IssuedKey, DatabaseError> {
        let mut transaction = self.database.begin().await?;
        if !self.columns.lock_owner(transaction.as_mut(), user).await? {
            transaction.rollback().await?;
            return Err(DatabaseError::new(
                ErrorKind::ForeignKeyViolation,
                None,
                None,
            ));
        }
        let issued = insert(
            transaction.as_mut(),
            self.columns,
            user,
            name,
            scopes,
            expires,
            prefix,
        )
        .await?;
        transaction.commit().await?;
        Ok(issued)
    }

    /// Return keys belonging to a user in newest-first order.
    pub async fn list(&self, user: Uuid) -> Result<Vec<ApiKey>, DatabaseError> {
        let user = AccountId::new(user);
        let result = self
            .database
            .query(
                "SELECT * FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC, id LIMIT 100",
                &[self.columns.owner.id(&user)],
            )
            .await?;
        result.rows.iter().map(ApiKey::try_from).collect()
    }

    /// Delete the validity of an owned credential immediately.
    pub async fn revoke(&self, user: Uuid, key: Uuid) -> Result<bool, DatabaseError> {
        let user = AccountId::new(user);
        let key = AccountId::new(key);
        let now = AccountTimestamp::now();
        let result = self.database.query("UPDATE api_keys SET revoked_at = COALESCE(revoked_at, $3) WHERE user_id = $1 AND id = $2 RETURNING id", &[self.columns.owner.id(&user), self.columns.record.id(&key), self.columns.record.timestamp(&now)]).await?;
        Ok(!result.rows.is_empty())
    }

    /// Issue a replacement with the same scope and expiry in the revocation transaction.
    pub async fn rotate(&self, user: Uuid, key: Uuid) -> Result<Option<IssuedKey>, DatabaseError> {
        let user_id = AccountId::new(user);
        let key = AccountId::new(key);
        let now = AccountTimestamp::now();
        let mut tx = self.database.begin().await?;
        if !self.columns.lock_owner(tx.as_mut(), user).await? {
            tx.rollback().await?;
            return Ok(None);
        }
        let previous = tx.query("UPDATE api_keys SET revoked_at = $3 WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING *", &[self.columns.owner.id(&user_id), self.columns.record.id(&key), self.columns.record.timestamp(&now)]).await?;
        let Some(previous) = previous.rows.first() else {
            tx.rollback().await?;
            return Ok(None);
        };
        let previous = ApiKey::try_from(previous)?;
        let expires = previous.expires_at.as_deref().map(parse_date).transpose()?;
        let result = insert(
            tx.as_mut(),
            self.columns,
            user,
            &previous.name,
            &previous.scopes,
            expires,
            DEFAULT_PREFIX,
        )
        .await?;
        tx.commit().await?;
        Ok(Some(result))
    }

    /// Resolve a live credential. Scope enforcement belongs to the consuming endpoint.
    pub async fn verify(&self, plaintext: &str) -> Result<Option<ApiKey>, DatabaseError> {
        let digest = hash(plaintext);
        let result = self
            .database
            .query(
                "SELECT * FROM api_keys WHERE hashed_token = $1",
                &[Parameter::Text(&digest)],
            )
            .await?;
        let Some(row) = result.rows.first() else {
            return Ok(None);
        };
        let known = required(row, "hashed_token")?;
        if !bool::from(known.as_bytes().ct_eq(digest.as_bytes())) {
            return Ok(None);
        }
        let key = ApiKey::try_from(row)?;
        let expired = key
            .expires_at
            .as_deref()
            .map(parse_date)
            .transpose()?
            .is_some_and(|date| date <= Utc::now());
        Ok((key.revoked_at.is_none() && !expired).then_some(key))
    }

    /// Record a successful authentication even if the key was revoked before this write.
    pub async fn record_use(&self, key: Uuid) -> Result<(), DatabaseError> {
        let key = AccountId::new(key);
        let now = AccountTimestamp::now();
        self.database
            .query(
                "UPDATE api_keys SET last_used_at = $2 WHERE id = $1",
                &[
                    self.columns.record.id(&key),
                    self.columns.record.timestamp(&now),
                ],
            )
            .await?;
        Ok(())
    }
}

async fn insert(
    connection: &mut (impl Connection + ?Sized),
    columns: KeyColumns,
    user: Uuid,
    name: &str,
    scopes: &[String],
    expires: Option<DateTime<Utc>>,
    prefix: &str,
) -> Result<IssuedKey, DatabaseError> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| DatabaseError::new(ErrorKind::Query, None, None))?;
    let base = URL_SAFE_NO_PAD.encode(random);
    let plaintext = format!("{prefix}{base}");
    let masked = format!("{prefix}…{}", &base[base.len() - 4..]);
    let digest = hash(&plaintext);
    let user = AccountId::new(user);
    let id = AccountId::new(Uuid::new_v4());
    let now = AccountTimestamp::now();
    let expires = expires.map(AccountTimestamp::new);
    let scopes = serde_json::to_value(scopes).map_err(|_| decode_error())?;
    let text_scopes;
    let (scopes, null_timestamp) = match columns.record {
        AccountColumns::Text => {
            text_scopes = scopes.to_string();
            (Parameter::Text(&text_scopes), ParameterType::Text)
        }
        AccountColumns::PostgresNative => (Parameter::Json(&scopes), ParameterType::Timestamp),
    };
    let expires = expires
        .as_ref()
        .map_or(Parameter::Null(null_timestamp), |date| {
            columns.record.timestamp(date)
        });
    let result = connection.query(
        "INSERT INTO api_keys (id, user_id, name, hashed_token, masked, scopes, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *",
        &[columns.record.id(&id), columns.owner.id(&user), Parameter::Text(name), Parameter::Text(&digest), Parameter::Text(&masked), scopes, expires, columns.record.timestamp(&now)],
    ).await?;
    let api_key = ApiKey::try_from(result.rows.first().ok_or_else(decode_error)?)?;
    Ok(IssuedKey { api_key, plaintext })
}

fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

fn parse_date(value: &str) -> Result<DateTime<Utc>, DatabaseError> {
    DateTime::parse_from_rfc3339(value)
        .map(|value| value.to_utc())
        .map_err(|_| decode_error())
}

impl TryFrom<&Row> for ApiKey {
    type Error = DatabaseError;

    fn try_from(row: &Row) -> Result<Self, Self::Error> {
        let scopes = match row.get("scopes") {
            Some(Cell::Text(scopes)) => serde_json::from_str(scopes),
            Some(Cell::Json(scopes)) => serde_json::from_value(scopes.clone()),
            _ => return Err(decode_error()),
        }
        .map_err(|_| decode_error())?;
        Ok(Self {
            id: identifier(row, "id")?,
            user_id: identifier(row, "user_id")?,
            name: required(row, "name")?,
            masked: required(row, "masked")?,
            scopes,
            last_used_at: text(row, "last_used_at"),
            expires_at: text(row, "expires_at"),
            created_at: required(row, "created_at")?,
            revoked_at: text(row, "revoked_at"),
            version: 1,
        })
    }
}
