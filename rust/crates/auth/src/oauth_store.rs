use chrono::Utc;
use molecule_api::database::{Database, DatabaseError, Parameter, Row, Transaction};
use molecule_api::oauth::OAuthUserProps;
use serde_json::Value;
use uuid::Uuid;

use crate::api_key::ApiKeys;

use super::{
    AccountColumns, AccountId, AccountTimestamp, Store, User, boolean, decode_error, identifier,
    nullable,
};

const OAUTH_FLOWS: &str = r#"CREATE TABLE IF NOT EXISTS "oauthFlows" (
    state_hash TEXT PRIMARY KEY NOT NULL,
    verifier_hash TEXT NOT NULL,
    provider TEXT NOT NULL,
    redirect_path TEXT NOT NULL,
    expires_at BIGINT NOT NULL
)"#;
const FLOW_INDEX: &str =
    r#"CREATE INDEX IF NOT EXISTS oauth_flows_expiry ON "oauthFlows" (expires_at)"#;
const USER_INDEX: &str = r#"CREATE UNIQUE INDEX IF NOT EXISTS users_oauth_identity_unique ON users ("oauthServer", "oauthId")"#;

pub(super) async fn initialize(database: &dyn Database) -> Result<(), DatabaseError> {
    const PROJECTION: &str = "SELECT u.* FROM (SELECT 1) AS one LEFT JOIN users u ON FALSE";
    let columns = database.query(PROJECTION, &[]).await?;
    for (column, alter) in [
        (
            "oauthServer",
            r#"ALTER TABLE users ADD COLUMN "oauthServer" TEXT"#,
        ),
        ("oauthId", r#"ALTER TABLE users ADD COLUMN "oauthId" TEXT"#),
        (
            "oauthData",
            r#"ALTER TABLE users ADD COLUMN "oauthData" JSONB"#,
        ),
    ] {
        if columns.fields.iter().any(|field| field.name == column) {
            continue;
        }
        if let Err(error) = database.query(alter, &[]).await {
            let current = database.query(PROJECTION, &[]).await?;
            if !current.fields.iter().any(|field| field.name == column) {
                return Err(error);
            }
        }
    }
    let mut tx = database.begin_schema("auth").await?;
    for sql in [OAUTH_FLOWS, FLOW_INDEX, USER_INDEX] {
        tx.query(sql, &[]).await?;
    }
    tx.commit().await
}

pub(crate) enum OAuthLogin {
    SignedIn {
        user: Box<User>,
        device: Uuid,
        new_device: bool,
        created_user: bool,
        linked: bool,
        oauth_server: String,
        oauth_id: String,
    },
    EmailCollision,
    TwoFactorRequired,
}

struct Profile<'a> {
    provider: &'a str,
    subject: &'a str,
    handle: &'a str,
    email: Option<String>,
    name: Option<String>,
    bio: Option<String>,
    verified: bool,
    data: Value,
}

impl<'a> Profile<'a> {
    fn new(props: &'a OAuthUserProps) -> Self {
        let email = props
            .email
            .as_deref()
            .and_then(crate::routes::normalized_email);
        let name = props
            .name
            .as_deref()
            .filter(|name| !name.trim().is_empty())
            .or_else(|| email.as_deref()?.split_once('@').map(|(local, _)| local))
            .map(|name| name.chars().take(255).collect());
        let bio = props
            .bio
            .as_deref()
            .filter(|bio| !bio.is_empty())
            .map(|bio| bio.chars().take(1000).collect());
        let verified = email.is_some() && props.email_verified == Some(true);
        let data = props
            .oauth_data
            .iter()
            .filter(|(name, _)| {
                !matches!(
                    name.to_ascii_lowercase().as_str(),
                    "access_token" | "refresh_token" | "id_token" | "token" | "client_secret"
                )
            })
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect();
        Self {
            provider: &props.oauth_server,
            subject: &props.oauth_id,
            handle: props.username.split('@').next().unwrap_or_default(),
            email,
            name,
            bio,
            verified,
            data: Value::Object(data),
        }
    }
}

impl Store {
    pub(crate) async fn save_oauth_flow(
        &self,
        state_hash: &str,
        verifier_hash: &str,
        provider: &str,
        redirect_path: &str,
        expires_at: i64,
    ) -> Result<(), DatabaseError> {
        let mut tx = self.database.begin().await?;
        tx.query(
            r#"DELETE FROM "oauthFlows" WHERE expires_at <= $1"#,
            &[Parameter::Integer(Utc::now().timestamp())],
        )
        .await?;
        tx.query(r#"INSERT INTO "oauthFlows" (state_hash,verifier_hash,provider,redirect_path,expires_at) VALUES ($1,$2,$3,$4,$5)"#,&[
            Parameter::Text(state_hash),Parameter::Text(verifier_hash),Parameter::Text(provider),Parameter::Text(redirect_path),Parameter::Integer(expires_at),
        ]).await?;
        tx.commit().await
    }

    pub(crate) async fn consume_oauth_flow(
        &self,
        state_hash: &str,
        verifier_hash: &str,
        provider: &str,
        redirect_path: &str,
    ) -> Result<bool, DatabaseError> {
        let result=self.database.query(r#"DELETE FROM "oauthFlows" WHERE state_hash=$1 AND verifier_hash=$2 AND provider=$3 AND redirect_path=$4 AND expires_at>$5 RETURNING state_hash"#,&[
            Parameter::Text(state_hash),Parameter::Text(verifier_hash),Parameter::Text(provider),Parameter::Text(redirect_path),Parameter::Integer(Utc::now().timestamp()),
        ]).await?;
        Ok(!result.rows.is_empty())
    }

    pub(crate) async fn oauth_login(
        &self,
        props: &OAuthUserProps,
        device_name: &str,
        api_keys: &ApiKeys,
    ) -> Result<OAuthLogin, DatabaseError> {
        let profile = Profile::new(props);
        let at = AccountTimestamp::now();
        let mut tx = self.database.begin().await?;
        let mut reclaimed = false;
        let mut created_user = false;
        let user = if let Some(row) = select_identity(tx.as_mut(), &profile).await? {
            backfill_existing(tx.as_mut(), self.columns, &row, &profile, &at).await?
        } else if let Some(row) = select_email(tx.as_mut(), profile.email.as_deref()).await? {
            if !profile.verified || boolean(&row, "emailVerified") {
                tx.rollback().await?;
                return Ok(OAuthLogin::EmailCollision);
            }
            let Some(user) =
                claim_existing(tx.as_mut(), self.columns, &row, &profile, &at, api_keys).await?
            else {
                tx.rollback().await?;
                return Ok(OAuthLogin::EmailCollision);
            };
            reclaimed = true;
            user
        } else if let Some(user) = insert_user(tx.as_mut(), self.columns, &profile, &at).await? {
            created_user = true;
            user
        } else {
            tx.rollback().await?;
            return Ok(OAuthLogin::EmailCollision);
        };
        if user.two_factor_enabled {
            tx.commit().await?;
            return Ok(OAuthLogin::TwoFactorRequired);
        }
        let candidate = Uuid::new_v4();
        let id = AccountId::new(candidate);
        let user_id = AccountId::new(user.id);
        let device = if self.columns == AccountColumns::PostgresNative {
            self.columns.lock_devices(tx.as_mut(), &user_id).await?;
            let permitted = tx
                .query(
                    r#"SELECT id FROM users WHERE id = $1 AND NOT "twoFactorEnabled" AND "oauthServer" = $2 AND "oauthId" = $3"#,
                    &[
                        self.columns.id(&user_id),
                        Parameter::Text(profile.provider),
                        Parameter::Text(profile.subject),
                    ],
                )
                .await?;
            if permitted.rows.is_empty() {
                tx.rollback().await?;
                return Ok(OAuthLogin::TwoFactorRequired);
            }
            self.legacy_device(tx.as_mut(), &user_id, &id, device_name, &at)
                .await?
        } else {
            let result=tx.query(r#"INSERT INTO devices (id,"userId",name,"createdAt","updatedAt")
            SELECT $1,id,$3,$4,$4 FROM users WHERE id=$2 AND NOT "twoFactorEnabled" AND "oauthServer"=$5 AND "oauthId"=$6
            ON CONFLICT ("userId",name) DO UPDATE SET "updatedAt"=excluded."updatedAt" RETURNING id"#,&[
            self.columns.id(&id),self.columns.id(&user_id),Parameter::Text(device_name),self.columns.timestamp(&at),Parameter::Text(profile.provider),Parameter::Text(profile.subject),
            ]).await?;
            let Some(row) = result.rows.first() else {
                tx.rollback().await?;
                return Ok(OAuthLogin::TwoFactorRequired);
            };
            identifier(row, "id")?
        };
        tx.commit().await?;
        if reclaimed {
            self.notify_revoked(super::DeviceRevocation::User(user.id));
        }
        Ok(OAuthLogin::SignedIn {
            user: Box::new(user),
            device,
            new_device: device == candidate,
            created_user,
            linked: reclaimed,
            oauth_server: profile.provider.to_owned(),
            oauth_id: profile.subject.to_owned(),
        })
    }
}

async fn select_identity(
    tx: &mut dyn Transaction,
    profile: &Profile<'_>,
) -> Result<Option<Row>, DatabaseError> {
    Ok(tx
        .query(
            r#"SELECT * FROM users WHERE "oauthServer"=$1 AND "oauthId"=$2"#,
            &[
                Parameter::Text(profile.provider),
                Parameter::Text(profile.subject),
            ],
        )
        .await?
        .rows
        .into_iter()
        .next())
}

async fn select_email(
    tx: &mut dyn Transaction,
    email: Option<&str>,
) -> Result<Option<Row>, DatabaseError> {
    let Some(email) = email else { return Ok(None) };
    Ok(tx
        .query(
            "SELECT * FROM users WHERE email=$1",
            &[Parameter::Text(email)],
        )
        .await?
        .rows
        .into_iter()
        .next())
}

async fn backfill_existing(
    tx: &mut dyn Transaction,
    columns: AccountColumns,
    row: &Row,
    profile: &Profile<'_>,
    at: &AccountTimestamp,
) -> Result<User, DatabaseError> {
    let user_id = AccountId::new(identifier(row, "id")?);
    columns.lock_devices(tx, &user_id).await?;
    let email = profile.email.as_deref().filter(|_| profile.verified);
    let result=tx.query(r#"UPDATE users SET name=COALESCE(NULLIF(name,''),$2),bio=COALESCE(NULLIF(bio,''),$3),
        email=CASE WHEN email IS NULL AND $4 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users peer WHERE peer.email=$4 AND peer.id<>$1) THEN $4 ELSE email END,
        "emailVerified"=CASE WHEN $4 IS NOT NULL AND (email=$4 OR (email IS NULL AND NOT EXISTS (SELECT 1 FROM users peer WHERE peer.email=$4 AND peer.id<>$1))) THEN TRUE ELSE "emailVerified" END,
        "oauthData"=$5,"updatedAt"=$6 WHERE id=$1 AND "oauthServer"=$7 AND "oauthId"=$8 RETURNING *"#,&[
            columns.id(&user_id),nullable(profile.name.as_deref()),nullable(profile.bio.as_deref()),nullable(email),
            Parameter::Json(&profile.data),columns.timestamp(at),Parameter::Text(profile.provider),Parameter::Text(profile.subject),
    ]).await?;
    User::try_from(result.rows.first().ok_or_else(decode_error)?)
}

async fn claim_existing(
    tx: &mut dyn Transaction,
    columns: AccountColumns,
    row: &Row,
    profile: &Profile<'_>,
    at: &AccountTimestamp,
    api_keys: &ApiKeys,
) -> Result<Option<User>, DatabaseError> {
    let id = AccountId::new(identifier(row, "id")?);
    columns.lock_devices(tx, &id).await?;
    let result=tx.query(r#"UPDATE users SET "oauthServer"=$2,"oauthId"=$3,"oauthData"=$4,"emailVerified"=TRUE,
        "twoFactorEnabled"=FALSE,"updatedAt"=$5 WHERE id=$1 AND email=$6 AND NOT "emailVerified" RETURNING *"#,&[
        columns.id(&id),Parameter::Text(profile.provider),Parameter::Text(profile.subject),Parameter::Json(&profile.data),columns.timestamp(at),nullable(profile.email.as_deref()),
    ]).await?;
    let Some(row) = result.rows.first() else {
        return Ok(None);
    };
    tx.query(r#"INSERT INTO "usersSecrets" (id,"passwordHash") VALUES ($1,'')
        ON CONFLICT (id) DO UPDATE SET "passwordHash"='', "passwordResetToken"=NULL,"passwordResetTokenAt"=NULL,
        "twoFactorSecret"=NULL,"pendingTwoFactorSecret"=NULL,"lastTwoFactorTimeStep"=-1"#,&[columns.id(&id)]).await?;
    tx.query(
        r#"DELETE FROM devices WHERE "userId"=$1"#,
        &[columns.id(&id)],
    )
    .await?;
    api_keys.revoke_owner_in(tx, &id, at).await?;
    Ok(Some(User::try_from(row)?))
}

fn sanitize_handle(raw: &str) -> String {
    raw.chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        .skip_while(|ch| !ch.is_ascii_alphanumeric())
        .take(255)
        .collect()
}

async fn insert_user(
    tx: &mut dyn Transaction,
    columns: AccountColumns,
    profile: &Profile<'_>,
    at: &AccountTimestamp,
) -> Result<Option<User>, DatabaseError> {
    let id = AccountId::new(Uuid::new_v4());
    let base = sanitize_handle(profile.handle);
    let base = if base.is_empty() {
        sanitize_handle(profile.subject)
    } else {
        base
    };
    let base = if base.is_empty() {
        format!("user{}", &id.as_str()[..8])
    } else {
        base
    };
    for attempt in 0..=20 {
        let suffix = match attempt {
            0 => String::new(),
            1..=10 => (attempt + 1).to_string(),
            _ => format!("{}{attempt}", &id.as_str()[..8]),
        };
        let prefix_limit = base.len().min(255 - suffix.len());
        let username = format!("{}{suffix}", &base[..prefix_limit]);
        let result=tx.query(r#"INSERT INTO users (id,username,email,name,bio,"createdAt","updatedAt","emailVerified","oauthServer","oauthId","oauthData")
            VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING *"#,&[
            columns.id(&id), Parameter::Text(&username), nullable(profile.email.as_deref()),nullable(profile.name.as_deref()),nullable(profile.bio.as_deref()),
            columns.timestamp(at),Parameter::Boolean(profile.verified),Parameter::Text(profile.provider),Parameter::Text(profile.subject),Parameter::Json(&profile.data),
        ]).await?;
        if let Some(row) = result.rows.first() {
            tx.query(
                r#"INSERT INTO "usersSecrets" (id,"passwordHash") VALUES ($1,'')"#,
                &[columns.id(&id)],
            )
            .await?;
            return Ok(Some(User::try_from(row)?));
        }
        if let Some(row) = select_identity(tx, profile).await? {
            return backfill_existing(tx, columns, &row, profile, at)
                .await
                .map(Some);
        }
        if select_email(tx, profile.email.as_deref()).await?.is_some() {
            return Ok(None);
        }
    }
    Err(decode_error())
}
