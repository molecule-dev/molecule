#[path = "device_service.rs"]
pub(crate) mod device_service;
#[path = "oauth_store.rs"]
mod oauth;
#[path = "password_reset_store.rs"]
mod password_reset;
#[path = "storage.rs"]
mod storage;

use std::borrow::Cow;
use std::sync::{Arc, Weak};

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
pub(crate) use storage::{AccountColumns, AccountId, AccountTimestamp};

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

const SECONDARY_INDEXES: &[&str] = &[
    r#"CREATE INDEX IF NOT EXISTS "users_createdAt_index" ON users ("createdAt")"#,
    r#"CREATE INDEX IF NOT EXISTS "users_updatedAt_index" ON users ("updatedAt")"#,
    r#"CREATE INDEX IF NOT EXISTS "devices_createdAt_index" ON devices ("createdAt")"#,
    r#"CREATE INDEX IF NOT EXISTS "devices_updatedAt_index" ON devices ("updatedAt")"#,
    r#"CREATE INDEX IF NOT EXISTS "devices_userId_createdAt_index" ON devices ("userId", "createdAt")"#,
    r#"CREATE INDEX IF NOT EXISTS "devices_userId_updatedAt_index" ON devices ("userId", "updatedAt")"#,
];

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
    pub(crate) plan_key: Option<String>,
    pub(crate) plan_expires_at: Option<String>,
    pub(crate) plan_auto_renews: bool,
}

#[derive(Default)]
pub(crate) enum FieldUpdate<T> {
    #[default]
    Missing,
    Clear,
    Set(T),
}

#[derive(Default)]
pub(crate) struct ProfileInput {
    pub(crate) username: Option<String>,
    pub(crate) email: Option<String>,
    pub(crate) name: Option<String>,
}

#[derive(Default)]
pub(crate) struct ProfileUpdate {
    pub(crate) username: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) email: FieldUpdate<String>,
    pub(crate) email_changed: bool,
    pub(crate) avatar: FieldUpdate<String>,
    pub(crate) bio: FieldUpdate<String>,
    pub(crate) oauth_data: Option<serde_json::Value>,
}

pub(crate) struct PrivateUser {
    pub(crate) user: User,
    pub(crate) has_secrets_row: bool,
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
    name: Option<String>,
    created_at: String,
    updated_at: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    is_current: bool,
    has_push_subscription: Option<bool>,
    push_platform: Option<String>,
    push_subscription: Option<serde_json::Value>,
}

#[derive(Clone)]
pub(crate) struct Store {
    database: Arc<dyn Database>,
    columns: AccountColumns,
    revocations: broadcast::Sender<DeviceRevocation>,
    analytics_permits: Arc<Semaphore>,
    analytics_bonds: Option<Weak<Registry>>,
}

impl Store {
    pub(crate) async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema("auth").await?;
        transaction.query(USERS, &[]).await?;
        let layout = transaction
            .query(AccountColumns::ID_PROJECTION, &[])
            .await?;
        let columns = AccountColumns::from_id_projection(&layout);
        let (secrets, devices) = match columns {
            AccountColumns::Text => (Cow::Borrowed(SECRETS), Cow::Borrowed(DEVICES)),
            AccountColumns::PostgresNative => (
                Cow::Owned(SECRETS.replace("id TEXT", "id UUID").replace(
                    r#""passwordResetTokenAt" TEXT"#,
                    r#""passwordResetTokenAt" TIMESTAMPTZ"#,
                )),
                Cow::Owned(
                    DEVICES
                        .replace("id TEXT", "id UUID")
                        .replace(r#""userId" TEXT"#, r#""userId" UUID"#)
                        .replace(r#""createdAt" TEXT"#, r#""createdAt" TIMESTAMPTZ"#)
                        .replace(r#""updatedAt" TEXT"#, r#""updatedAt" TIMESTAMPTZ"#)
                        .replace(r#""pushSubscription" TEXT"#, r#""pushSubscription" JSONB"#),
                ),
            ),
        };
        for statement in [secrets, devices] {
            transaction.query(&statement, &[]).await?;
        }
        for index in SECONDARY_INDEXES {
            transaction.query(index, &[]).await?;
        }
        transaction.commit().await?;
        ensure_reset_columns(&*database, columns).await?;
        password_reset::initialize(&*database).await?;
        oauth::initialize(&*database).await?;
        Ok(Self {
            database,
            columns,
            revocations: broadcast::channel(64).0,
            analytics_permits: Arc::new(Semaphore::new(32)),
            analytics_bonds: None,
        })
    }

    pub(crate) fn columns(&self) -> AccountColumns {
        self.columns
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

    pub(crate) async fn provision(
        &self,
        input: ProfileInput,
        password_hash: &str,
    ) -> Result<User, DatabaseError> {
        let user_id = AccountId::new(Uuid::new_v4());
        let at = AccountTimestamp::now();
        let mut tx = self.database.begin().await?;
        let user = tx.query(
            r#"INSERT INTO users (id, username, email, name, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $5) RETURNING *"#,
            &[
                self.columns.id(&user_id),
                nullable(input.username.as_deref()),
                nullable(input.email.as_deref()),
                nullable(input.name.as_deref()),
                self.columns.timestamp(&at),
            ],
        ).await?;
        let user = User::try_from(user.rows.first().ok_or_else(decode_error)?)?;
        tx.query(
            r#"INSERT INTO "usersSecrets" (id, "passwordHash") VALUES ($1, $2)"#,
            &[self.columns.id(&user_id), Parameter::Text(password_hash)],
        )
        .await?;
        tx.commit().await?;
        Ok(user)
    }

    pub(crate) async fn register(
        &self,
        input: ProfileInput,
        password_hash: &str,
        device: &str,
    ) -> Result<(User, Uuid), DatabaseError> {
        let user_id = AccountId::new(Uuid::new_v4());
        let at = AccountTimestamp::now();
        let mut tx = self.database.begin().await?;
        let user = tx.query(
            r#"INSERT INTO users (id, username, email, name, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $5) RETURNING *"#,
            &[self.columns.id(&user_id), nullable(input.username.as_deref()), nullable(input.email.as_deref()), nullable(input.name.as_deref()), self.columns.timestamp(&at)],
        ).await?;
        let user = User::try_from(user.rows.first().ok_or_else(decode_error)?)?;
        tx.query(
            r#"INSERT INTO "usersSecrets" (id, "passwordHash") VALUES ($1, $2)"#,
            &[self.columns.id(&user_id), Parameter::Text(password_hash)],
        )
        .await?;
        let device_id = Uuid::new_v4();
        let id = AccountId::new(device_id);
        tx.query(
            r#"INSERT INTO devices (id, "userId", name, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $4)"#,
            &[self.columns.id(&id), self.columns.id(&user_id), Parameter::Text(device), self.columns.timestamp(&at)],
        ).await?;
        tx.commit().await?;
        self.track_device_event(
            None,
            molecule_api::analytics::Event {
                name: "device.registered".to_owned(),
                user_id: Some(user_id.as_str().to_owned()),
                properties: Some(serde_json::Map::from_iter([(
                    "deviceId".to_owned(),
                    serde_json::Value::String(id.as_str().to_owned()),
                )])),
                ..molecule_api::analytics::Event::default()
            },
        );
        Ok((user, device_id))
    }

    pub(crate) async fn lookup(
        &self,
        username: Option<&str>,
        email: Option<&str>,
    ) -> Result<Option<PrivateUser>, DatabaseError> {
        let result = if let Some(username) = username {
            self.database.query(r#"SELECT users.*, secrets.id AS "_secretsId", secrets."passwordHash", secrets."twoFactorSecret", secrets."pendingTwoFactorSecret", secrets."lastTwoFactorTimeStep" FROM users LEFT JOIN "usersSecrets" secrets USING (id) WHERE username = $1"#, &[Parameter::Text(username)]).await?
        } else if let Some(email) = email {
            self.database.query(r#"SELECT users.*, secrets.id AS "_secretsId", secrets."passwordHash", secrets."twoFactorSecret", secrets."pendingTwoFactorSecret", secrets."lastTwoFactorTimeStep" FROM users LEFT JOIN "usersSecrets" secrets USING (id) WHERE email = $1"#, &[Parameter::Text(email)]).await?
        } else {
            return Ok(None);
        };
        result.rows.first().map(PrivateUser::try_from).transpose()
    }

    pub(crate) async fn find(&self, id: Uuid) -> Result<Option<PrivateUser>, DatabaseError> {
        let id = AccountId::new(id);
        let result = self.database.query(r#"SELECT users.*, secrets.id AS "_secretsId", secrets."passwordHash", secrets."twoFactorSecret", secrets."pendingTwoFactorSecret", secrets."lastTwoFactorTimeStep" FROM users LEFT JOIN "usersSecrets" secrets USING (id) WHERE users.id = $1"#, &[self.columns.id(&id)]).await?;
        result.rows.first().map(PrivateUser::try_from).transpose()
    }

    pub(crate) async fn login(
        &self,
        user: &PrivateUser,
        name: &str,
        reset: Option<&ResetCredential>,
    ) -> Result<Option<Uuid>, DatabaseError> {
        let user_id = AccountId::new(user.user.id);
        let device_id = Uuid::new_v4();
        let id = AccountId::new(device_id);
        let at = AccountTimestamp::now();
        let mut tx = self.database.begin().await?;
        self.columns.lock_devices(tx.as_mut(), &user_id).await?;
        // Serialize successful login against password rotation before touching devices.
        let unchanged = tx.query(
            r#"UPDATE "usersSecrets" SET "passwordHash" = "passwordHash" WHERE id = $1 AND COALESCE("passwordHash", '') = $2 RETURNING id"#,
            &[self.columns.id(&user_id), Parameter::Text(&user.password_hash)],
        ).await?;
        if unchanged.rows.is_empty()
            || match reset {
                Some(reset) => {
                    !password_reset::spend_reset_token(tx.as_mut(), self.columns, reset).await?
                }
                None => false,
            }
        {
            tx.rollback().await?;
            return Ok(None);
        }
        let device = if self.columns == AccountColumns::PostgresNative {
            let permitted = tx
                .query(
                    r#"SELECT users.id FROM users INNER JOIN "usersSecrets" secrets USING (id)
                   WHERE users.id = $1 AND users."twoFactorEnabled" = $2
                   AND COALESCE(secrets."twoFactorSecret", '') = $3"#,
                    &[
                        self.columns.id(&user_id),
                        Parameter::Boolean(user.user.two_factor_enabled),
                        Parameter::Text(user.two_factor_secret.as_deref().unwrap_or_default()),
                    ],
                )
                .await?;
            if permitted.rows.is_empty() {
                None
            } else {
                Some(
                    self.legacy_device(tx.as_mut(), &user_id, &id, name, &at)
                        .await?,
                )
            }
        } else {
            let result = tx.query(
            r#"INSERT INTO devices (id, "userId", name, "createdAt", "updatedAt")
               SELECT $1, users.id, $3, $4, $4 FROM users INNER JOIN "usersSecrets" secrets USING (id)
               WHERE users.id = $2 AND users."twoFactorEnabled" = $5
               AND COALESCE(secrets."twoFactorSecret", '') = $6
               ON CONFLICT ("userId", name) DO UPDATE SET "updatedAt" = excluded."updatedAt" RETURNING id"#,
            &[self.columns.id(&id), self.columns.id(&user_id), Parameter::Text(name), self.columns.timestamp(&at),
              Parameter::Boolean(user.user.two_factor_enabled),
              Parameter::Text(user.two_factor_secret.as_deref().unwrap_or_default())],
            ).await?;
            result
                .rows
                .first()
                .map(|row| identifier(row, "id"))
                .transpose()?
        };
        if device.is_none() && reset.is_some() {
            tx.rollback().await?;
        } else {
            tx.commit().await?;
            if device == Some(device_id) {
                self.track_device_event(
                    None,
                    molecule_api::analytics::Event {
                        name: "device.registered".to_owned(),
                        user_id: Some(user_id.as_str().to_owned()),
                        properties: Some(serde_json::Map::from_iter([(
                            "deviceId".to_owned(),
                            serde_json::Value::String(id.as_str().to_owned()),
                        )])),
                        ..molecule_api::analytics::Event::default()
                    },
                );
            }
        }
        Ok(device)
    }

    async fn legacy_device(
        &self,
        tx: &mut dyn molecule_api::database::Transaction,
        user: &AccountId,
        candidate: &AccountId,
        name: &str,
        at: &AccountTimestamp,
    ) -> Result<Uuid, DatabaseError> {
        // Existing TypeScript tables permit multiple devices with the same name.
        let existing = tx
            .query(
                r#"UPDATE devices SET "updatedAt" = $3 WHERE id = (
                 SELECT id FROM devices WHERE "userId" = $1 AND name = $2
                 ORDER BY "updatedAt" DESC, id LIMIT 1) RETURNING id"#,
                &[
                    self.columns.id(user),
                    Parameter::Text(name),
                    self.columns.timestamp(at),
                ],
            )
            .await?;
        if let Some(row) = existing.rows.first() {
            return identifier(row, "id");
        }
        let inserted = tx
            .query(
                r#"INSERT INTO devices (id, "userId", name, "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4, $4) RETURNING id"#,
                &[
                    self.columns.id(candidate),
                    self.columns.id(user),
                    Parameter::Text(name),
                    self.columns.timestamp(at),
                ],
            )
            .await?;
        identifier(inserted.rows.first().ok_or_else(decode_error)?, "id")
    }

    pub(crate) async fn change_password(
        &self,
        user: Uuid,
        current_device: Uuid,
        expected_hash: &str,
        new_hash: &str,
    ) -> Result<bool, DatabaseError> {
        let user_id = AccountId::new(user);
        let device = AccountId::new(current_device);
        let mut tx = self.database.begin().await?;
        self.columns.lock_devices(tx.as_mut(), &user_id).await?;
        let updated = tx.query(
            r#"UPDATE "usersSecrets" SET "passwordHash" = $3, "passwordResetToken" = NULL, "passwordResetTokenAt" = NULL
               WHERE id = $1 AND COALESCE("passwordHash", '') = $2
                 AND EXISTS (SELECT 1 FROM devices WHERE "userId" = $1 AND id = $4)
               RETURNING id"#,
            &[self.columns.id(&user_id), Parameter::Text(expected_hash), Parameter::Text(new_hash), self.columns.id(&device)],
        ).await?;
        if updated.rows.is_empty() {
            tx.rollback().await?;
            return Ok(false);
        }
        tx.query(
            r#"DELETE FROM devices WHERE "userId" = $1 AND id <> $2"#,
            &[self.columns.id(&user_id), self.columns.id(&device)],
        )
        .await?;
        tx.commit().await?;
        self.notify_revoked(DeviceRevocation::User(user));
        Ok(true)
    }

    pub(crate) async fn remove_user(&self, user: Uuid) -> Result<bool, DatabaseError> {
        let id = AccountId::new(user);
        let deleted = if self.columns == AccountColumns::PostgresNative {
            let mut tx = self.database.begin().await?;
            self.columns.lock_devices(tx.as_mut(), &id).await?;
            let found = tx
                .query(
                    "SELECT id FROM users WHERE id = $1 FOR UPDATE",
                    &[self.columns.id(&id)],
                )
                .await?;
            if found.rows.is_empty() {
                tx.rollback().await?;
                return Ok(false);
            }
            for statement in [
                r#"DELETE FROM "usersSecrets" WHERE id = $1"#,
                r#"DELETE FROM devices WHERE "userId" = $1"#,
                "DELETE FROM api_keys WHERE user_id = $1",
                "DELETE FROM users WHERE id = $1",
            ] {
                tx.query(statement, &[self.columns.id(&id)]).await?;
            }
            tx.commit().await?;
            true
        } else {
            let result = self
                .database
                .query(
                    "DELETE FROM users WHERE id = $1 RETURNING id",
                    &[self.columns.id(&id)],
                )
                .await?;
            !result.rows.is_empty()
        };
        if deleted {
            self.notify_revoked(DeviceRevocation::User(user));
        }
        Ok(deleted)
    }

    pub(crate) async fn has_device(&self, user: Uuid, device: Uuid) -> Result<bool, DatabaseError> {
        let user = AccountId::new(user);
        let device = AccountId::new(device);
        let result = self
            .database
            .query(
                r#"SELECT id FROM devices WHERE id = $1 AND "userId" = $2"#,
                &[self.columns.id(&device), self.columns.id(&user)],
            )
            .await?;
        Ok(!result.rows.is_empty())
    }

    pub(crate) async fn record_session_seen(
        &self,
        user: Uuid,
        device: Uuid,
    ) -> Result<bool, DatabaseError> {
        let result = self
            .database
            .query(
                r#"UPDATE devices SET "updatedAt" = $3 WHERE id = $1 AND "userId" = $2 RETURNING id"#,
                &[
                    self.columns.id(&AccountId::new(device)),
                    self.columns.id(&AccountId::new(user)),
                    self.columns.timestamp(&AccountTimestamp::now()),
                ],
            )
            .await?;
        Ok(!result.rows.is_empty())
    }

    pub(crate) async fn revoke(&self, user: Uuid, device: Uuid) -> Result<bool, DatabaseError> {
        let user = AccountId::new(user);
        let result = self
            .database
            .query(
                r#"DELETE FROM devices WHERE id = $1 AND "userId" = $2 RETURNING id"#,
                &[
                    self.columns.id(&AccountId::new(device)),
                    self.columns.id(&user),
                ],
            )
            .await?;
        if result.rows.is_empty() {
            return Ok(false);
        }
        self.notify_revoked(DeviceRevocation::Device(device));
        Ok(true)
    }

    pub(crate) async fn devices(
        &self,
        user: Uuid,
        current: Uuid,
        query: &DeviceQuery,
    ) -> Result<Vec<Device>, DatabaseError> {
        let user = AccountId::new(user);
        let mut sql = r#"SELECT * FROM devices WHERE "userId" = $1"#.to_owned();
        let mut bindings = vec![self.columns.id(&user)];
        for cursor in &query.cursors {
            let (field, operator, value) = cursor.parts();
            bindings.push(Parameter::Text(value));
            let index = bindings.len();
            let parameter = match self.columns {
                AccountColumns::Text => format!("${index}"),
                AccountColumns::PostgresNative => format!("CAST(${index} AS TIMESTAMPTZ)"),
            };
            sql.push_str(&format!(
                r#" AND "{}" {operator} {parameter}"#,
                field.name()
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
        let user = AccountId::new(user);
        let id = AccountId::new(id);
        let result = self
            .database
            .query(
                r#"SELECT * FROM devices WHERE id = $1 AND "userId" = $2"#,
                &[self.columns.id(&id), self.columns.id(&user)],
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
        let user = AccountId::new(user);
        let id = AccountId::new(id);
        let json = input
            .push_subscription
            .as_ref()
            .and_then(Option::as_ref)
            .map(serde_json::to_value)
            .transpose()
            .map_err(|_| decode_error())?;
        let text;
        let subscription = match self.columns {
            AccountColumns::Text => {
                text = json.as_ref().map(serde_json::Value::to_string);
                nullable(text.as_deref())
            }
            AccountColumns::PostgresNative => json
                .as_ref()
                .map_or(Parameter::Null(ParameterType::Json), Parameter::Json),
        };
        let has_subscription = input
            .has_push_subscription
            .map_or(Parameter::Null(ParameterType::Boolean), Parameter::Boolean);
        let updated_at = AccountTimestamp::now();
        let result = self.database.query(
            r#"UPDATE devices SET name = COALESCE($3, name), "pushPlatform" = COALESCE($4, "pushPlatform"),
                "pushSubscription" = CASE WHEN $8 THEN $5 ELSE "pushSubscription" END,
                "hasPushSubscription" = COALESCE($6, "hasPushSubscription"), "updatedAt" = $7
                WHERE id = $1 AND "userId" = $2 RETURNING id"#,
            &[
                self.columns.id(&id),
                self.columns.id(&user),
                nullable(input.name.as_deref()),
                nullable(input.push_platform.as_ref().map(PushPlatform::name)),
                subscription,
                has_subscription,
                self.columns.timestamp(&updated_at),
                Parameter::Boolean(input.push_subscription.is_some()),
            ],
        )
        .await?;
        Ok((!result.rows.is_empty()).then_some(UpdatedDevice {
            updated_at: updated_at.as_str().to_owned(),
            fields: input,
        }))
    }

    pub(crate) async fn update(
        &self,
        user: Uuid,
        profile: ProfileUpdate,
    ) -> Result<Option<User>, DatabaseError> {
        let user = AccountId::new(user);
        let at = AccountTimestamp::now();
        let mut assignments = Vec::new();
        let mut bindings = vec![self.columns.id(&user)];
        if let Some(username) = profile.username.as_deref() {
            bindings.push(Parameter::Text(username));
            assignments.push(format!("username = ${}", bindings.len()));
        }
        if let Some(name) = profile.name.as_deref() {
            bindings.push(Parameter::Text(name));
            assignments.push(format!("name = ${}", bindings.len()));
        }
        match &profile.email {
            FieldUpdate::Missing => {}
            FieldUpdate::Clear => {
                bindings.push(Parameter::Null(ParameterType::Text));
                assignments.push(format!("email = ${}", bindings.len()));
            }
            FieldUpdate::Set(email) => {
                bindings.push(Parameter::Text(email));
                assignments.push(format!("email = ${}", bindings.len()));
            }
        }
        if profile.email_changed {
            assignments.push(r#""emailVerified" = FALSE"#.to_owned());
        }
        match &profile.avatar {
            FieldUpdate::Missing => {}
            FieldUpdate::Clear => {
                bindings.push(Parameter::Null(ParameterType::Text));
                assignments.push(format!("avatar = ${}", bindings.len()));
            }
            FieldUpdate::Set(avatar) => {
                bindings.push(Parameter::Text(avatar));
                assignments.push(format!("avatar = ${}", bindings.len()));
            }
        }
        match &profile.bio {
            FieldUpdate::Missing => {}
            FieldUpdate::Clear => {
                bindings.push(Parameter::Null(ParameterType::Text));
                assignments.push(format!("bio = ${}", bindings.len()));
            }
            FieldUpdate::Set(bio) => {
                bindings.push(Parameter::Text(bio));
                assignments.push(format!("bio = ${}", bindings.len()));
            }
        }
        if let Some(oauth_data) = &profile.oauth_data {
            bindings.push(Parameter::Json(oauth_data));
            assignments.push(format!(r#""oauthData" = ${}"#, bindings.len()));
        }
        bindings.push(self.columns.timestamp(&at));
        assignments.push(format!(r#""updatedAt" = ${}"#, bindings.len()));
        let sql = format!(
            "UPDATE users SET {} WHERE id = $1 RETURNING *",
            assignments.join(", ")
        );
        let result = self.database.query(&sql, &bindings).await?;
        result.rows.first().map(User::try_from).transpose()
    }

    pub(crate) async fn consume_two_factor(
        &self,
        user: Uuid,
        secret: &str,
        step: i64,
    ) -> Result<bool, DatabaseError> {
        let user = AccountId::new(user);
        let result = self.database.query(r#"UPDATE "usersSecrets" SET "lastTwoFactorTimeStep" = $3 WHERE id = $1 AND "twoFactorSecret" = $2 AND COALESCE("lastTwoFactorTimeStep", -1) < $3 RETURNING id"#, &[self.columns.id(&user), Parameter::Text(secret), Parameter::Integer(step)]).await?;
        Ok(!result.rows.is_empty())
    }

    pub(crate) async fn prepare_two_factor(
        &self,
        user: Uuid,
        secret: &str,
    ) -> Result<(), DatabaseError> {
        let user = AccountId::new(user);
        self.database
            .query(
                r#"UPDATE "usersSecrets" SET "pendingTwoFactorSecret" = $2 WHERE id = $1"#,
                &[self.columns.id(&user), Parameter::Text(secret)],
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
        let user = AccountId::new(user);
        let mut tx = self.database.begin().await?;
        let query = if enable {
            r#"UPDATE "usersSecrets" SET "twoFactorSecret" = $2, "pendingTwoFactorSecret" = NULL, "lastTwoFactorTimeStep" = $3 WHERE id = $1 AND "pendingTwoFactorSecret" = $2 AND COALESCE("lastTwoFactorTimeStep", -1) < $3 RETURNING id"#
        } else {
            r#"UPDATE "usersSecrets" SET "twoFactorSecret" = NULL, "pendingTwoFactorSecret" = NULL, "lastTwoFactorTimeStep" = $3 WHERE id = $1 AND "twoFactorSecret" = $2 AND COALESCE("lastTwoFactorTimeStep", -1) < $3 RETURNING id"#
        };
        let changed = tx
            .query(
                query,
                &[
                    self.columns.id(&user),
                    Parameter::Text(secret),
                    Parameter::Integer(step),
                ],
            )
            .await?;
        if changed.rows.is_empty() {
            tx.rollback().await?;
            return Ok(false);
        }
        let at = AccountTimestamp::now();
        tx.query(
            r#"UPDATE users SET "twoFactorEnabled" = $2, "updatedAt" = $3 WHERE id = $1"#,
            &[
                self.columns.id(&user),
                Parameter::Boolean(enable),
                self.columns.timestamp(&at),
            ],
        )
        .await?;
        tx.commit().await?;
        Ok(true)
    }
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

async fn ensure_reset_columns(
    database: &dyn Database,
    layout: AccountColumns,
) -> Result<(), DatabaseError> {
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
            match layout {
                AccountColumns::Text => {
                    r#"ALTER TABLE "usersSecrets" ADD COLUMN "passwordResetTokenAt" TEXT"#
                }
                AccountColumns::PostgresNative => {
                    r#"ALTER TABLE "usersSecrets" ADD COLUMN "passwordResetTokenAt" TIMESTAMPTZ"#
                }
            },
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
        let has_secrets_row = row
            .get("_secretsId")
            .is_some_and(|cell| !matches!(cell, Cell::Null));
        Ok(Self {
            user: User::try_from(row)?,
            has_secrets_row,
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
            name: text(row, "name"),
            created_at: required(row, "createdAt")?,
            updated_at: required(row, "updatedAt")?,
            is_current: Some(id) == current,
            has_push_subscription: match row.get("hasPushSubscription") {
                Some(Cell::Null) | None => None,
                _ => Some(boolean(row, "hasPushSubscription")),
            },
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
