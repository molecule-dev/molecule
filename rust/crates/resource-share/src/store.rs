use std::{fmt, num::NonZeroU32, sync::Arc};

use chrono::{DateTime, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
        migration::{CREATED_AT, UPDATED_AT, UUID_ID, ensure_postgres_defaults},
    },
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{Grant, Link, LinkInput, Paginated, Principal, Role, Share, Update};

const GRANTS: &str = "resource-shares";
const LINKS: &str = "resource-share-links";

/// Access-check errors returned by [`ShareStore::require_role`].
#[derive(Debug)]
pub enum ShareError {
    Forbidden,
    Database(DatabaseError),
}

impl fmt::Display for ShareError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Forbidden => formatter.write_str("forbidden"),
            Self::Database(_) => formatter.write_str("share storage operation failed"),
        }
    }
}

impl std::error::Error for ShareError {}

impl From<DatabaseError> for ShareError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

#[derive(Clone)]
pub struct ShareStore {
    database: Arc<dyn Database>,
}

impl ShareStore {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema(GRANTS).await?;
        for statement in include_str!("schema.sql")
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction.query(statement, &[]).await?;
        }
        ensure_postgres_defaults(
            transaction.as_mut(),
            &[
                (GRANTS, &[UUID_ID, CREATED_AT, UPDATED_AT]),
                (LINKS, &[UUID_ID, CREATED_AT, UPDATED_AT]),
            ],
        )
        .await?;
        transaction.commit().await?;
        Ok(Self { database })
    }

    pub async fn grant(
        &self,
        granted_by: Option<Uuid>,
        input: Grant,
    ) -> Result<Share, DatabaseError> {
        let rows = self.database.query(
            r#"INSERT INTO "resource-shares"
                (id, "resourceType", "resourceId", "principalType", "principalId", role, "grantedBy",
                "expiresAt", "createdAt", "updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
                ON CONFLICT ("resourceType","resourceId","principalType","principalId") DO UPDATE
                SET role = excluded.role, "expiresAt" = excluded."expiresAt",
                "updatedAt" = excluded."updatedAt" RETURNING *"#,
            &[
                Parameter::Uuid(Uuid::new_v4()), Parameter::Text(&input.resource_type),
                Parameter::Text(&input.resource_id), Parameter::Text(input.principal_type.as_str()),
                Parameter::Text(&input.principal_id), Parameter::Text(input.role.as_str()),
                uuid(granted_by), timestamp(input.expires_at), Parameter::Timestamp(Utc::now()),
            ],
        ).await?.rows;
        decode(rows.into_iter().next().ok_or_else(invalid_row)?)
    }

    pub async fn share(&self, id: Uuid) -> Result<Option<Share>, DatabaseError> {
        self.data()
            .find_by_id(&column(GRANTS), Parameter::Uuid(id))
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn update(&self, id: Uuid, patch: Update) -> Result<Option<Share>, DatabaseError> {
        let mut fields = Vec::new();
        if let Some(role) = patch.role {
            fields.push(field(("role", Parameter::Text(role.as_str()))));
        }
        if let Some(expires_at) = patch.expires_at {
            fields.push(field(("expiresAt", timestamp(expires_at))));
        }
        if fields.is_empty() {
            return self.share(id).await;
        }
        fields.push(field(("updatedAt", Parameter::Timestamp(Utc::now()))));
        self.data()
            .update_by_id(&column(GRANTS), Parameter::Uuid(id), &fields)
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn revoke(
        &self,
        resource: (&str, &str),
        principal: Principal,
        principal_id: &str,
    ) -> Result<bool, DatabaseError> {
        let mut filters = Vec::from(resource_filter(resource));
        filters.extend(principal_filter(principal, principal_id));
        self.data()
            .delete_count(&column(GRANTS), &filters)
            .await
            .map(|count| count > 0)
    }

    pub async fn revoke_by_id(&self, id: Uuid) -> Result<bool, DatabaseError> {
        self.data()
            .delete_count(&column(GRANTS), &[equals("id", Parameter::Uuid(id))])
            .await
            .map(|count| count > 0)
    }

    pub async fn list(
        &self,
        resource: (&str, &str),
        principal: Option<&str>,
        page: Page,
    ) -> Result<Paginated<Share>, DatabaseError> {
        let mut filters = Vec::from(resource_filter(resource));
        if let Some(principal) = principal.filter(|kind| !kind.is_empty()) {
            filters.push(equals("principalType", Parameter::Text(principal)));
        }
        let (rows, total) = self
            .data()
            .find_many_with_count(&column(GRANTS), &filters, &newest_first(), page)
            .await?;
        let data = rows.into_iter().map(decode).collect::<Result<_, _>>()?;
        Ok(Paginated {
            data,
            total,
            limit: page.limit.get(),
            offset: page.offset,
        })
    }

    pub async fn list_for_user(&self, user: Uuid) -> Result<Vec<Share>, DatabaseError> {
        let id = user.to_string();
        let rows = self
            .data()
            .find_many(
                &column(GRANTS),
                &principal_filter(Principal::User, &id),
                &newest_first(),
                all(),
            )
            .await?;
        let shares = rows
            .into_iter()
            .map(decode)
            .collect::<Result<Vec<Share>, _>>()?;
        let now = Utc::now();
        Ok(shares
            .into_iter()
            .filter(|share| active(share.expires_at, now))
            .collect())
    }

    pub async fn principal_role(
        &self,
        resource: (&str, &str),
        principal: Principal,
        id: &str,
    ) -> Result<Option<Role>, DatabaseError> {
        let mut filters = Vec::from(resource_filter(resource));
        filters.extend(principal_filter(principal, id));
        let share = self
            .data()
            .find_one(&column(GRANTS), &filters)
            .await?
            .map(decode::<Share>)
            .transpose()?;
        Ok(share
            .filter(|share| active(share.expires_at, Utc::now()))
            .map(|share| share.role))
    }

    pub async fn effective_role(
        &self,
        resource: (&str, &str),
        user: Option<Uuid>,
        teams: &[String],
    ) -> Result<Option<Role>, DatabaseError> {
        let mut role = self
            .principal_role(resource, Principal::Public, "*")
            .await?;
        if let Some(user) = user {
            role = role.max(
                self.principal_role(resource, Principal::User, &user.to_string())
                    .await?,
            );
        }
        for team in teams {
            if role == Some(Role::Owner) {
                break;
            }
            role = role.max(self.principal_role(resource, Principal::Team, team).await?);
        }
        Ok(role)
    }

    pub async fn can_access(
        &self,
        resource: (&str, &str),
        minimum: Role,
        user: Option<Uuid>,
        teams: &[String],
    ) -> Result<bool, DatabaseError> {
        Ok(self
            .effective_role(resource, user, teams)
            .await?
            .is_some_and(|role| role.satisfies(minimum)))
    }

    /// Require that the caller holds at least `minimum` on `resource`, returning `ShareError::Forbidden` otherwise.
    pub async fn require_role(
        &self,
        resource: (&str, &str),
        minimum: Role,
        user: Option<Uuid>,
        teams: &[String],
    ) -> Result<Role, ShareError> {
        match self.effective_role(resource, user, teams).await? {
            Some(role) if role.satisfies(minimum) => Ok(role),
            _ => Err(ShareError::Forbidden),
        }
    }

    pub async fn create_link(
        &self,
        created_by: Option<Uuid>,
        input: LinkInput,
    ) -> Result<Link, DatabaseError> {
        let slug = generate_slug()?;
        let now = Utc::now();
        let row = self
            .data()
            .create(
                &column(LINKS),
                &[
                    ("id", Parameter::Uuid(Uuid::new_v4())),
                    ("resourceType", Parameter::Text(&input.resource_type)),
                    ("resourceId", Parameter::Text(&input.resource_id)),
                    ("slug", Parameter::Text(&slug)),
                    ("role", Parameter::Text(input.role.as_str())),
                    ("createdBy", uuid(created_by)),
                    ("expiresAt", timestamp(input.expires_at)),
                    ("revokedAt", timestamp(None)),
                    ("createdAt", Parameter::Timestamp(now)),
                    ("updatedAt", Parameter::Timestamp(now)),
                ]
                .map(field),
                &[],
            )
            .await?;
        decode(row.ok_or_else(invalid_row)?)
    }

    pub async fn link(&self, id: Uuid) -> Result<Option<Link>, DatabaseError> {
        self.data()
            .find_by_id(&column(LINKS), Parameter::Uuid(id))
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn revoke_link(&self, id: Uuid) -> Result<Option<Link>, DatabaseError> {
        let result = self
            .database
            .query(
                r#"UPDATE "resource-share-links" SET
                "updatedAt" = CASE WHEN "revokedAt" IS NULL THEN $2 ELSE "updatedAt" END,
                "revokedAt" = COALESCE("revokedAt", $2) WHERE id = $1 RETURNING *"#,
                &[Parameter::Uuid(id), Parameter::Timestamp(Utc::now())],
            )
            .await?;
        result.rows.into_iter().next().map(decode).transpose()
    }

    pub async fn links(&self, resource: (&str, &str)) -> Result<Vec<Link>, DatabaseError> {
        let rows = self
            .data()
            .find_many(
                &column(LINKS),
                &resource_filter(resource),
                &newest_first(),
                all(),
            )
            .await?;
        rows.into_iter().map(decode).collect()
    }

    pub async fn resolve(&self, slug: &str) -> Result<Option<Link>, DatabaseError> {
        let link = self
            .data()
            .find_one(&column(LINKS), &[equals("slug", Parameter::Text(slug))])
            .await?
            .map(decode::<Link>)
            .transpose()?;
        Ok(link.filter(|link| link.revoked_at.is_none() && active(link.expires_at, Utc::now())))
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

/// Generate a credential with 128 random bits, independently of resource IDs.
pub fn generate_slug() -> Result<String, DatabaseError> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes)
        .map_err(|_| DatabaseError::new(ErrorKind::Connection, None, None))?;
    Ok(hex::encode(bytes))
}

/// Returns `true` when `expiry` is at or before `now` (expired).
pub fn is_expired(expiry: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
    expiry.is_some_and(|expiry| expiry <= now)
}

fn active(expiry: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
    !is_expired(expiry, now)
}

fn field<'a>((name, value): (&str, Parameter<'a>)) -> (Identifier, Parameter<'a>) {
    (column(name), value)
}

fn equals<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("fixed share table or column")
}

fn resource_filter<'a>((kind, id): (&'a str, &'a str)) -> [Filter<'a>; 2] {
    [
        equals("resourceType", Parameter::Text(kind)),
        equals("resourceId", Parameter::Text(id)),
    ]
}

fn principal_filter(kind: Principal, id: &str) -> [Filter<'_>; 2] {
    [
        equals("principalType", Parameter::Text(kind.as_str())),
        equals("principalId", Parameter::Text(id)),
    ]
}

fn newest_first() -> [Order; 2] {
    [
        Order {
            column: column("createdAt"),
            descending: true,
        },
        Order {
            column: column("id"),
            descending: true,
        },
    ]
}

fn all() -> Page {
    Page {
        limit: NonZeroU32::MAX,
        offset: 0,
    }
}

fn uuid(value: Option<Uuid>) -> Parameter<'static> {
    value.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid)
}

fn timestamp(value: Option<DateTime<Utc>>) -> Parameter<'static> {
    value.map_or(
        Parameter::Null(ParameterType::Timestamp),
        Parameter::Timestamp,
    )
}

fn decode<T: DeserializeOwned>(row: Row) -> Result<T, DatabaseError> {
    let record = row
        .into_iter()
        .map(|(key, value)| {
            let value = match value {
                Cell::Null => Value::Null,
                Cell::Text(value) => Value::String(value),
                _ => return Err(invalid_row()),
            };
            Ok((key, value))
        })
        .collect::<Result<Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(record)).map_err(|_| invalid_row())
}

fn invalid_row() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
