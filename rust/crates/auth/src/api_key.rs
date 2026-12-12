//! One-time API key delivery and user-scoped key administration.

use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::database::{
    Cell, Connection, Database, DatabaseError, ErrorKind, Field, Parameter, ParameterType, Row,
    SqlDialect, Transaction,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use subtle::{Choice, ConstantTimeEq};
use uuid::Uuid;

use crate::store::{
    AccountColumns, AccountId, AccountTimestamp, decode_error, identifier, required, text,
};

pub const API_KEY_DEFAULT_PREFIX: &str = "sk_";
pub const API_KEY_PLAINTEXT_BYTES: usize = 32;
pub const API_KEY_MASKED_TAIL_LENGTH: usize = 4;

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

const POSTGRES_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id OWNER_TYPE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    hashed_token TEXT NOT NULL UNIQUE,
    masked TEXT NOT NULL,
    scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
    last_used_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at TIMESTAMPTZ,
    version INTEGER NOT NULL DEFAULT 1
)";

const POSTGRES_INDEXES: [&str; 3] = [
    "CREATE INDEX IF NOT EXISTS \"api_keys_userId_index\" ON api_keys(user_id)",
    "CREATE INDEX IF NOT EXISTS \"api_keys_revokedAt_index\" ON api_keys(revoked_at)",
    "CREATE INDEX IF NOT EXISTS \"api_keys_expiresAt_index\" ON api_keys(expires_at)",
];

const POSTGRES_TEXT_KEY_DEFAULTS: &str = "
    DO $defaults$
    BEGIN
        IF EXISTS (
            SELECT 1 FROM pg_attribute WHERE attrelid = 'api_keys'::regclass
            AND attname = 'id' AND NOT atthasdef
        ) THEN
            ALTER TABLE api_keys ALTER COLUMN id SET DEFAULT gen_random_uuid()::text;
        END IF;
        IF EXISTS (
            SELECT 1 FROM pg_attribute WHERE attrelid = 'api_keys'::regclass
            AND attname = 'created_at' AND NOT atthasdef
        ) THEN
            ALTER TABLE api_keys ALTER COLUMN created_at SET DEFAULT to_char(
            CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'
            );
        END IF;
        IF EXISTS (
            SELECT 1 FROM pg_attribute WHERE attrelid = 'api_keys'::regclass
            AND attname = 'scopes' AND atttypid = 'text'::regtype
        ) THEN
            ALTER TABLE api_keys ALTER COLUMN scopes TYPE JSONB USING scopes::jsonb;
            ALTER TABLE api_keys ALTER COLUMN scopes SET DEFAULT '[]'::jsonb;
        END IF;
    END;
    $defaults$
";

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
    json_scopes: bool,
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
        let user = AccountId::new(user);
        let owner = transaction
            .query(
                "SELECT id FROM users WHERE id = $1 FOR KEY SHARE",
                &[self.owner.id(&user)],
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
        let postgres = database.sql_dialect() == SqlDialect::Postgres;
        let mut schema = database.begin_schema("auth").await?;
        if postgres {
            let owner_type = match owner {
                AccountColumns::Text => "TEXT",
                AccountColumns::PostgresNative => "UUID",
            };
            schema
                .query(&POSTGRES_SCHEMA.replace("OWNER_TYPE", owner_type), &[])
                .await?;
            for index in POSTGRES_INDEXES {
                schema.query(index, &[]).await?;
            }
        } else {
            schema.query(SCHEMA, &[]).await?;
        }
        // Existing TypeScript tables use UUID, JSONB and timestamptz for keys.
        // Earlier Rust tables used text for those fields even with a UUID owner.
        let projection = schema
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
            json_scopes: postgres,
        };
        if postgres && columns.record == AccountColumns::Text {
            schema.query(POSTGRES_TEXT_KEY_DEFAULTS, &[]).await?;
        }
        schema.commit().await?;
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
        self.create_with_prefix(user, name, scopes, expires, API_KEY_DEFAULT_PREFIX)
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

    pub(crate) async fn revoke_owner_in(
        &self,
        transaction: &mut dyn Transaction,
        user: &AccountId,
        at: &AccountTimestamp,
    ) -> Result<(), DatabaseError> {
        transaction
            .query(
                "UPDATE api_keys SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL",
                &[
                    self.columns.owner.id(user),
                    self.columns.record.timestamp(at),
                ],
            )
            .await?;
        Ok(())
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
            API_KEY_DEFAULT_PREFIX,
        )
        .await?;
        tx.commit().await?;
        Ok(Some(result))
    }

    /// Resolve a live credential. Scope enforcement belongs to the consuming endpoint.
    pub async fn verify(&self, plaintext: &str) -> Result<Option<ApiKey>, DatabaseError> {
        let digest = hash_plaintext_token(plaintext);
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
        if !constant_time_equal(&known, &digest) {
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
    let plaintext = generate_plaintext_token(Some(prefix))
        .map_err(|_| DatabaseError::new(ErrorKind::Query, None, None))?;
    let masked = mask_plaintext_token(&plaintext, Some(prefix));
    let digest = hash_plaintext_token(&plaintext);
    let user = AccountId::new(user);
    let id = AccountId::new(Uuid::new_v4());
    let now = AccountTimestamp::now();
    let expires = expires.map(AccountTimestamp::new);
    let scopes = serde_json::to_value(scopes).map_err(|_| decode_error())?;
    let text_scopes;
    let scopes = if columns.json_scopes {
        Parameter::Json(&scopes)
    } else {
        text_scopes = scopes.to_string();
        Parameter::Text(&text_scopes)
    };
    let null_timestamp = match columns.record {
        AccountColumns::Text => ParameterType::Text,
        AccountColumns::PostgresNative => ParameterType::Timestamp,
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

/// Generate a prefixed API credential containing 256 bits of random material.
pub fn generate_plaintext_token(prefix: Option<&str>) -> Result<String, getrandom::Error> {
    let mut random = [0; API_KEY_PLAINTEXT_BYTES];
    getrandom::fill(&mut random)?;
    let material = URL_SAFE_NO_PAD.encode(random);
    Ok(format!(
        "{}{material}",
        prefix.unwrap_or(API_KEY_DEFAULT_PREFIX)
    ))
}

/// Return the lowercase hexadecimal SHA-256 digest of a UTF-8 credential.
pub fn hash_plaintext_token(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

/// Keep the display prefix and the final four UTF-16 units of a credential.
/// The tail ends on whole Unicode characters.
pub fn mask_plaintext_token(plaintext: &str, prefix: Option<&str>) -> String {
    let prefix = prefix.unwrap_or_else(|| inferred_prefix(plaintext));
    let mut remaining = API_KEY_MASKED_TAIL_LENGTH;
    let mut start = plaintext.len();
    for (index, character) in plaintext.char_indices().rev() {
        let Some(next) = remaining.checked_sub(character.len_utf16()) else {
            break;
        };
        start = index;
        remaining = next;
    }
    format!("{prefix}…{}", &plaintext[start..])
}

/// Compare every byte up to the longer input length without inspecting content early.
pub fn constant_time_equal(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    let mut equal = Choice::from(u8::from(left.len() == right.len()));
    for index in 0..left.len().max(right.len()) {
        let first = left.get(index).copied().unwrap_or(0);
        let second = right.get(index).copied().unwrap_or(0);
        equal &= first.ct_eq(&second);
    }
    bool::from(equal)
}

fn inferred_prefix(plaintext: &str) -> &str {
    let mut end = 0;
    for piece in plaintext.split_inclusive('_') {
        let Some(segment) = piece.strip_suffix('_') else {
            break;
        };
        if segment.is_empty() || !segment.bytes().all(|byte| byte.is_ascii_lowercase()) {
            break;
        }
        end += piece.len();
    }
    if end == 0 {
        API_KEY_DEFAULT_PREFIX
    } else {
        &plaintext[..end]
    }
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
        let timestamp = |column| {
            text(row, column)
                .map(|value| {
                    parse_date(&value).map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
                })
                .transpose()
        };
        Ok(Self {
            id: identifier(row, "id")?,
            user_id: identifier(row, "user_id")?,
            name: required(row, "name")?,
            masked: required(row, "masked")?,
            scopes,
            last_used_at: timestamp("last_used_at")?,
            expires_at: timestamp("expires_at")?,
            created_at: timestamp("created_at")?.ok_or_else(decode_error)?,
            revoked_at: timestamp("revoked_at")?,
            version: 1,
        })
    }
}
