#[path = "device_service.rs"]
pub(crate) mod device_service;
#[path = "oauth_store.rs"]
mod oauth;
#[path = "password_reset_store.rs"]
mod password_reset;

use std::sync::{Arc, Weak};

use chrono::{SecondsFormat, Utc};
use molecule_api::bond::Registry;
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
};
use molecule_api::middleware::validation::Order;
use serde::Serialize;
use tokio::sync::{Semaphore, broadcast};
use uuid::Uuid;

use crate::device_query::DeviceQuery;
use crate::device_update::{DeviceUpdate, PushPlatform, UpdatedDevice};
use device_service::DeviceRevocation;

pub(crate) use oauth::OAuthLogin;
pub(crate) use password_reset::ResetCredential;

const USERS: &str = r#"CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE,
    email TEXT UNIQUE,
    name TEXT,
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT FALSE,
    "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT FALSE,
    avatar TEXT,
    bio TEXT,
    "oauthServer" TEXT,
    "oauthId" TEXT,
    "oauthData" JSONB,
    "planKey" TEXT,
    "planExpiresAt" TEXT,
    "planAutoRenews" BOOLEAN NOT NULL DEFAULT FALSE
)"#;
const SECRETS: &str = r#"CREATE TABLE IF NOT EXISTS "usersSecrets" (
    id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    "passwordHash" TEXT NOT NULL,
    "passwordResetToken" TEXT,
    "passwordResetTokenAt" TEXT,
    "twoFactorSecret" TEXT,
    "pendingTwoFactorSecret" TEXT,
    "lastTwoFactorTimeStep" BIGINT NOT NULL DEFAULT -1
)"#;
const DEVICES: &str = r#"CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    "userId" TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL,
    "pushPlatform" TEXT,
    "pushSubscription" TEXT,
    "hasPushSubscription" BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE ("userId", name)
)"#;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct User {
    pub(crate) id: Uuid,
    pub(crate) username: Option<String>,
    pub(crate) email: Option<String>,
    pub(crate) name: Option<String>,
    created_at: String,
    updated_at: String,
    email_verified: bool,
    pub(crate) two_factor_enabled: bool,
    avatar: Option<String>,
    bio: Option<String>,
    oauth_server: Option<String>,
    plan_key: Option<String>,
    plan_expires_at: Option<String>,
    plan_auto_renews: bool,
}

#[derive(Default)]
pub(crate) struct ProfileInput {
    pub(crate) username: Option<String>,
    pub(crate) email: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) avatar: Option<String>,
    pub(crate) bio: Option<String>,
}

pub(crate) struct PrivateUser {
    pub(crate) user: User,
    pub(crate) password_hash: String,
    pub(crate) two_factor_secret: Option<String>,
    pub(crate) pending_two_factor_secret: Option<String>,
    pub(crate) last_two_factor_step: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Device {
    id: Uuid,
    user_id: Uuid,
    name: String,
    created_at: String,
    updated_at: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    is_current: bool,
    has_push_subscription: bool,
    push_platform: Option<String>,
    push_subscription: Option<serde_json::Value>,
}

#[derive(Clone)]
pub(crate) struct Store {
    database: Arc<dyn Database>,
    revocations: broadcast::Sender<DeviceRevocation>,
    analytics_permits: Arc<Semaphore>,
    analytics_bonds: Option<Weak<Registry>>,
}

impl Store {
    pub(crate) async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin().await?;
        for statement in [USERS, SECRETS, DEVICES] {
            transaction.query(statement, &[]).await?;
        }
        transaction.commit().await?;
        ensure_reset_columns(&*database).await?;
        password_reset::initialize(&*database).await?;
        oauth::initialize(&*database).await?;
        Ok(Self {
            database,
            revocations: broadcast::channel(64).0,
            analytics_permits: Arc::new(Semaphore::new(32)),
            analytics_bonds: None,
        })
    }

    pub(crate) fn with_device_analytics(&self, bonds: &Arc<Registry>) -> Self {
        Self {
            analytics_bonds: Some(Arc::downgrade(bonds)),
            ..self.clone()
        }
    }

    fn notify_revoked(&self, event: DeviceRevocation) {
        let _ = self.revocations.send(event);
    }

    pub(crate) async fn register(
        &self,
        input: ProfileInput,
        password_hash: &str,
        device: &str,
    ) -> Result<(User, Uuid), DatabaseError> {
        let user_id = Uuid::new_v4().to_string();
        let at = timestamp();
        let mut tx = self.database.begin().await?;
        let user = tx.query(
            r#"INSERT INTO users (id, username, email, name, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $5) RETURNING *"#,
            &[Parameter::Text(&user_id), nullable(input.username.as_deref()), nullable(input.email.as_deref()), nullable(input.name.as_deref()), Parameter::Text(&at)],
        ).await?;
        let user = User::try_from(user.rows.first().ok_or_else(decode_error)?)?;
        tx.query(
            r#"INSERT INTO "usersSecrets" (id, "passwordHash") VALUES ($1, $2)"#,
            &[Parameter::Text(&user_id), Parameter::Text(password_hash)],
        )
        .await?;
        let id = Uuid::new_v4().to_string();
        tx.query(
            r#"INSERT INTO devices (id, "userId", name, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $4)"#,
            &[Parameter::Text(&id), Parameter::Text(&user_id), Parameter::Text(device), Parameter::Text(&at)],
        ).await?;
        tx.commit().await?;
        Ok((user, Uuid::parse_str(&id).map_err(|_| decode_error())?))
    }

    pub(crate) async fn lookup(
        &self,
        username: Option<&str>,
        email: Option<&str>,
    ) -> Result<Option<PrivateUser>, DatabaseError> {
        let result = if let Some(username) = username {
            self.database.query(r#"SELECT users.*, secrets."passwordHash", secrets."twoFactorSecret", secrets."pendingTwoFactorSecret", secrets."lastTwoFactorTimeStep" FROM users INNER JOIN "usersSecrets" secrets USING (id) WHERE username = $1"#, &[Parameter::Text(username)]).await?
        } else if let Some(email) = email {
            self.database.query(r#"SELECT users.*, secrets."passwordHash", secrets."twoFactorSecret", secrets."pendingTwoFactorSecret", secrets."lastTwoFactorTimeStep" FROM users INNER JOIN "usersSecrets" secrets USING (id) WHERE email = $1"#, &[Parameter::Text(email)]).await?
        } else {
            return Ok(None);
        };
        result.rows.first().map(PrivateUser::try_from).transpose()
    }

    pub(crate) async fn find(&self, id: Uuid) -> Result<Option<PrivateUser>, DatabaseError> {
        let id = id.to_string();
        let result = self.database.query(r#"SELECT users.*, secrets."passwordHash", secrets."twoFactorSecret", secrets."pendingTwoFactorSecret", secrets."lastTwoFactorTimeStep" FROM users INNER JOIN "usersSecrets" secrets USING (id) WHERE users.id = $1"#, &[Parameter::Text(&id)]).await?;
        result.rows.first().map(PrivateUser::try_from).transpose()
    }

    pub(crate) async fn login(
        &self,
        user: &PrivateUser,
        name: &str,
        reset: Option<&ResetCredential>,
    ) -> Result<Option<Uuid>, DatabaseError> {
        let user_id = user.user.id.to_string();
        let id = Uuid::new_v4().to_string();
        let at = timestamp();
        let mut tx = self.database.begin().await?;
        // Serialize successful login against password rotation before touching devices.
        let unchanged = tx.query(
            r#"UPDATE "usersSecrets" SET "passwordHash" = "passwordHash" WHERE id = $1 AND "passwordHash" = $2 RETURNING id"#,
            &[Parameter::Text(&user_id), Parameter::Text(&user.password_hash)],
        ).await?;
        if unchanged.rows.is_empty()
            || match reset {
                Some(reset) => !password_reset::spend_reset_token(tx.as_mut(), reset).await?,
                None => false,
            }
        {
            tx.rollback().await?;
            return Ok(None);
        }
        let result = tx.query(
            r#"INSERT INTO devices (id, "userId", name, "createdAt", "updatedAt")
               SELECT $1, users.id, $3, $4, $4 FROM users INNER JOIN "usersSecrets" secrets USING (id)
               WHERE users.id = $2 AND users."twoFactorEnabled" = $5
               AND COALESCE(secrets."twoFactorSecret", '') = $6
               ON CONFLICT ("userId", name) DO UPDATE SET "updatedAt" = excluded."updatedAt" RETURNING id"#,
            &[Parameter::Text(&id), Parameter::Text(&user_id), Parameter::Text(name), Parameter::Text(&at),
              Parameter::Boolean(user.user.two_factor_enabled),
              Parameter::Text(user.two_factor_secret.as_deref().unwrap_or_default())],
        ).await?;
        let device = result
            .rows
            .first()
            .map(|row| identifier(row, "id"))
            .transpose()?;
        if device.is_none() && reset.is_some() {
            tx.rollback().await?;
        } else {
            tx.commit().await?;
        }
        Ok(device)
    }

    pub(crate) async fn change_password(
        &self,
        user: Uuid,
        current_device: Uuid,
        expected_hash: &str,
        new_hash: &str,
    ) -> Result<bool, DatabaseError> {
        let user_id = user.to_string();
        let device = current_device.to_string();
        let mut tx = self.database.begin().await?;
        let updated = tx.query(
            r#"UPDATE "usersSecrets" SET "passwordHash" = $3, "passwordResetToken" = NULL, "passwordResetTokenAt" = NULL
               WHERE id = $1 AND "passwordHash" = $2
                 AND EXISTS (SELECT 1 FROM devices WHERE "userId" = $1 AND id = $4)
               RETURNING id"#,
            &[Parameter::Text(&user_id), Parameter::Text(expected_hash), Parameter::Text(new_hash), Parameter::Text(&device)],
        ).await?;
        if updated.rows.is_empty() {
            tx.rollback().await?;
            return Ok(false);
        }
        tx.query(
            r#"DELETE FROM devices WHERE "userId" = $1 AND id <> $2"#,
            &[Parameter::Text(&user_id), Parameter::Text(&device)],
        )
        .await?;
        tx.commit().await?;
        self.notify_revoked(DeviceRevocation::User(user));
        Ok(true)
    }

    pub(crate) async fn remove_user(&self, user: Uuid) -> Result<(), DatabaseError> {
        self.database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            )
            .await?;
        self.notify_revoked(DeviceRevocation::User(user));
        Ok(())
    }

    pub(crate) async fn has_device(&self, user: Uuid, device: Uuid) -> Result<bool, DatabaseError> {
        let user = user.to_string();
        let device = device.to_string();
        let result = self
            .database
            .query(
                r#"SELECT id FROM devices WHERE id = $1 AND "userId" = $2"#,
                &[Parameter::Text(&device), Parameter::Text(&user)],
            )
            .await?;
        Ok(!result.rows.is_empty())
    }

    pub(crate) async fn revoke(&self, user: Uuid, device: Uuid) -> Result<(), DatabaseError> {
        let user = user.to_string();
        self.database
            .query(
                r#"DELETE FROM devices WHERE id = $1 AND "userId" = $2"#,
                &[Parameter::Text(&device.to_string()), Parameter::Text(&user)],
            )
            .await?;
        self.notify_revoked(DeviceRevocation::Device(device));
        Ok(())
    }

    pub(crate) async fn devices(
        &self,
        user: Uuid,
        current: Uuid,
        query: &DeviceQuery,
    ) -> Result<Vec<Device>, DatabaseError> {
        let user = user.to_string();
        let mut sql = r#"SELECT * FROM devices WHERE "userId" = $1"#.to_owned();
        let mut bindings = vec![Parameter::Text(&user)];
        for cursor in &query.cursors {
            let (field, operator, value) = cursor.parts();
            bindings.push(Parameter::Text(value));
            sql.push_str(&format!(
                r#" AND "{}" {operator} ${}"#,
                field.name(),
                bindings.len()
            ));
        }
        let direction = match query.order {
            Order::Asc => "ASC",
            Order::Desc => "DESC",
        };
        bindings.push(Parameter::Integer(query.limit));
        sql.push_str(&format!(
            r#" ORDER BY "{}" {direction} LIMIT ${}"#,
            query.field.name(),
            bindings.len()
        ));
        let result = self.database.query(&sql, &bindings).await?;
        let mut devices: Vec<Device> = result
            .rows
            .iter()
            .map(|row| Device::parse(row, Some(current)))
            .collect::<Result<_, _>>()?;
        if let Some(index) = devices.iter().position(|device| device.is_current) {
            devices[..=index].rotate_right(1);
        }
        Ok(devices)
    }

    pub(crate) async fn device(
        &self,
        user: Uuid,
        id: Uuid,
    ) -> Result<Option<Device>, DatabaseError> {
        let user = user.to_string();
        let id = id.to_string();
        let result = self
            .database
            .query(
                r#"SELECT * FROM devices WHERE id = $1 AND "userId" = $2"#,
                &[Parameter::Text(&id), Parameter::Text(&user)],
            )
            .await?;
        result
            .rows
            .first()
            .map(|row| Device::parse(row, None))
            .transpose()
    }

    pub(crate) async fn update_device(
        &self,
        user: Uuid,
        id: Uuid,
        input: DeviceUpdate,
    ) -> Result<Option<UpdatedDevice>, DatabaseError> {
        let user = user.to_string();
        let id = id.to_string();
        let subscription = input
            .push_subscription
            .as_ref()
            .and_then(Option::as_ref)
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| decode_error())?;
        let has_subscription = input
            .has_push_subscription
            .map_or(Parameter::Null(ParameterType::Boolean), Parameter::Boolean);
        let updated_at = timestamp();
        let result = self.database.query(
            r#"UPDATE devices SET name = COALESCE($3, name), "pushPlatform" = COALESCE($4, "pushPlatform"),
                "pushSubscription" = CASE WHEN $8 THEN $5 ELSE "pushSubscription" END,
                "hasPushSubscription" = COALESCE($6, "hasPushSubscription"), "updatedAt" = $7
                WHERE id = $1 AND "userId" = $2 RETURNING id"#,
            &[
                Parameter::Text(&id),
                Parameter::Text(&user),
                nullable(input.name.as_deref()),
                nullable(input.push_platform.as_ref().map(PushPlatform::name)),
                nullable(subscription.as_deref()),
                has_subscription,
                Parameter::Text(&updated_at),
                Parameter::Boolean(input.push_subscription.is_some()),
            ],
        )
        .await?;
        Ok((!result.rows.is_empty()).then_some(UpdatedDevice {
            updated_at,
            fields: input,
        }))
    }

    pub(crate) async fn update(
        &self,
        user: Uuid,
        profile: ProfileInput,
    ) -> Result<Option<User>, DatabaseError> {
        let user = user.to_string();
        let at = timestamp();
        let result = self.database.query(
            r#"UPDATE users SET username = COALESCE($2, username), name = COALESCE($3, name), email = COALESCE($4, email),
              "emailVerified" = CASE WHEN $4 IS NOT NULL AND $4 <> email THEN FALSE ELSE "emailVerified" END,
              avatar = COALESCE($5, avatar), bio = COALESCE($6, bio), "updatedAt" = $7 WHERE id = $1 RETURNING *"#,
            &[Parameter::Text(&user), nullable(profile.username.as_deref()), nullable(profile.name.as_deref()), nullable(profile.email.as_deref()), nullable(profile.avatar.as_deref()), nullable(profile.bio.as_deref()), Parameter::Text(&at)],
        ).await?;
        result.rows.first().map(User::try_from).transpose()
    }

    pub(crate) async fn consume_two_factor(
        &self,
        user: Uuid,
        secret: &str,
        step: i64,
    ) -> Result<bool, DatabaseError> {
        let user = user.to_string();
        let result = self.database.query(r#"UPDATE "usersSecrets" SET "lastTwoFactorTimeStep" = $3 WHERE id = $1 AND "twoFactorSecret" = $2 AND "lastTwoFactorTimeStep" < $3 RETURNING id"#, &[Parameter::Text(&user), Parameter::Text(secret), Parameter::Integer(step)]).await?;
        Ok(!result.rows.is_empty())
    }

    pub(crate) async fn prepare_two_factor(
        &self,
        user: Uuid,
        secret: &str,
    ) -> Result<(), DatabaseError> {
        let user = user.to_string();
        self.database
            .query(
                r#"UPDATE "usersSecrets" SET "pendingTwoFactorSecret" = $2 WHERE id = $1"#,
                &[Parameter::Text(&user), Parameter::Text(secret)],
            )
            .await?;
        Ok(())
    }

    pub(crate) async fn change_two_factor(
        &self,
        user: Uuid,
        secret: &str,
        step: i64,
        enable: bool,
    ) -> Result<bool, DatabaseError> {
        let user = user.to_string();
        let mut tx = self.database.begin().await?;
        let query = if enable {
            r#"UPDATE "usersSecrets" SET "twoFactorSecret" = $2, "pendingTwoFactorSecret" = NULL, "lastTwoFactorTimeStep" = $3 WHERE id = $1 AND "pendingTwoFactorSecret" = $2 AND "lastTwoFactorTimeStep" < $3 RETURNING id"#
        } else {
            r#"UPDATE "usersSecrets" SET "twoFactorSecret" = NULL, "pendingTwoFactorSecret" = NULL, "lastTwoFactorTimeStep" = $3 WHERE id = $1 AND "twoFactorSecret" = $2 AND "lastTwoFactorTimeStep" < $3 RETURNING id"#
        };
        let changed = tx
            .query(
                query,
                &[
                    Parameter::Text(&user),
                    Parameter::Text(secret),
                    Parameter::Integer(step),
                ],
            )
            .await?;
        if changed.rows.is_empty() {
            tx.rollback().await?;
            return Ok(false);
        }
        tx.query(
            r#"UPDATE users SET "twoFactorEnabled" = $2 WHERE id = $1"#,
            &[Parameter::Text(&user), Parameter::Boolean(enable)],
        )
        .await?;
        tx.commit().await?;
        Ok(true)
    }
}

pub(crate) fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) fn nullable(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

pub(crate) fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

pub(crate) fn text(row: &Row, column: &str) -> Option<String> {
    match row.get(column) {
        Some(Cell::Text(value)) => Some(value.clone()),
        _ => None,
    }
}

pub(crate) fn required(row: &Row, column: &str) -> Result<String, DatabaseError> {
    text(row, column).ok_or_else(decode_error)
}

pub(crate) fn identifier(row: &Row, column: &str) -> Result<Uuid, DatabaseError> {
    Uuid::parse_str(&required(row, column)?).map_err(|_| decode_error())
}

async fn ensure_reset_columns(database: &dyn Database) -> Result<(), DatabaseError> {
    // Both supported engines return the column metadata for this single all-NULL row.
    const PROJECTION: &str =
        r#"SELECT secrets.* FROM (SELECT 1) AS one LEFT JOIN "usersSecrets" AS secrets ON FALSE"#;
    let columns = database.query(PROJECTION, &[]).await?;
    for (column, alter) in [
        (
            "passwordResetToken",
            r#"ALTER TABLE "usersSecrets" ADD COLUMN "passwordResetToken" TEXT"#,
        ),
        (
            "passwordResetTokenAt",
            r#"ALTER TABLE "usersSecrets" ADD COLUMN "passwordResetTokenAt" TEXT"#,
        ),
    ] {
        if columns.fields.iter().any(|field| field.name == column) {
            continue;
        }
        if let Err(error) = database.query(alter, &[]).await {
            // Another replica may have committed the same migration concurrently.
            let current = database.query(PROJECTION, &[]).await?;
            if !current.fields.iter().any(|field| field.name == column) {
                return Err(error);
            }
        }
    }
    Ok(())
}

fn boolean(row: &Row, column: &str) -> bool {
    matches!(
        row.get(column),
        Some(Cell::Boolean(true) | Cell::Integer(1))
    )
}

impl TryFrom<&Row> for User {
    type Error = DatabaseError;

    fn try_from(row: &Row) -> Result<Self, Self::Error> {
        Ok(Self {
            id: identifier(row, "id")?,
            username: text(row, "username"),
            email: text(row, "email"),
            name: text(row, "name"),
            created_at: required(row, "createdAt")?,
            updated_at: required(row, "updatedAt")?,
            email_verified: boolean(row, "emailVerified"),
            two_factor_enabled: boolean(row, "twoFactorEnabled"),
            avatar: text(row, "avatar"),
            bio: text(row, "bio"),
            oauth_server: text(row, "oauthServer"),
            plan_key: text(row, "planKey"),
            plan_expires_at: text(row, "planExpiresAt"),
            plan_auto_renews: boolean(row, "planAutoRenews"),
        })
    }
}

impl TryFrom<&Row> for PrivateUser {
    type Error = DatabaseError;

    fn try_from(row: &Row) -> Result<Self, Self::Error> {
        Ok(Self {
            user: User::try_from(row)?,
            password_hash: text(row, "passwordHash").unwrap_or_default(),
            two_factor_secret: text(row, "twoFactorSecret"),
            pending_two_factor_secret: text(row, "pendingTwoFactorSecret"),
            last_two_factor_step: match row.get("lastTwoFactorTimeStep") {
                Some(Cell::Integer(value)) => u64::try_from(*value).ok(),
                _ => None,
            },
        })
    }
}

impl Device {
    fn parse(row: &Row, current: Option<Uuid>) -> Result<Self, DatabaseError> {
        let id = identifier(row, "id")?;
        Ok(Self {
            id,
            user_id: identifier(row, "userId")?,
            name: required(row, "name")?,
            created_at: required(row, "createdAt")?,
            updated_at: required(row, "updatedAt")?,
            is_current: Some(id) == current,
            has_push_subscription: boolean(row, "hasPushSubscription"),
            push_platform: text(row, "pushPlatform"),
            push_subscription: push_subscription(row)?,
        })
    }
}

fn push_subscription(row: &Row) -> Result<Option<serde_json::Value>, DatabaseError> {
    match row.get("pushSubscription") {
        Some(Cell::Json(value)) => Ok(Some(value.clone())),
        _ => text(row, "pushSubscription")
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .map_err(|_| decode_error()),
    }
}
