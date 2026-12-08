use std::{future::Future, pin::Pin, sync::Arc};

use chrono::{Duration, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, Transaction,
        with_transaction,
    },
};
use molecule_api_utilities::slug::{Options, UniqueOptions, insert_with_slug, slugify};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::model::{
    Invite, Member, NewInvite, NewWorkspace, Role, Workspace, WorkspacePatch, validate,
};

const WORKSPACES: &str = "workspaces";
const MEMBERS: &str = "workspace_members";
const INVITES: &str = "workspace_invites";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone, Copy)]
enum Lock {
    Read,
    Write,
}

pub(crate) enum Failure {
    Database,
    Missing,
    NotMember,
    InsufficientRole,
    CannotGrant,
    LastOwner,
    InvalidInvite,
    Invalid(&'static str),
}

impl From<DatabaseError> for Failure {
    fn from(_: DatabaseError) -> Self {
        Self::Database
    }
}

type Result<T> = std::result::Result<T, Failure>;
type TransactionResult<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;

#[derive(Serialize)]
pub(crate) struct Listing {
    data: Vec<Workspace>,
    total: u64,
    limit: u32,
    offset: u32,
}

#[derive(Clone)]
pub struct WorkspaceStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

impl WorkspaceStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> std::result::Result<Self, DatabaseError> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        with_transaction(database.as_ref(), |transaction| {
            Box::pin(async move {
                for statement in schema
                    .split(';')
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    transaction.query(statement, &[]).await?;
                }
                Ok::<_, DatabaseError>(())
            })
        })
        .await?;
        Ok(Self { database, dialect })
    }

    pub(crate) async fn create(&self, user: Uuid, input: NewWorkspace) -> Result<Workspace> {
        if let Some(error) = validate(Some(&input.name), input.slug.as_deref()) {
            return Err(Failure::Invalid(error));
        }
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                let store = DataStore::in_transaction(transaction);
                let now = Utc::now();
                let id = Uuid::new_v4();
                let mut values = vec![
                    bind("id", Parameter::Uuid(id)),
                    bind("ownerId", Parameter::Uuid(user)),
                    bind("name", Parameter::Text(&input.name)),
                    bind("createdAt", Parameter::Timestamp(now)),
                    bind("updatedAt", Parameter::Timestamp(now)),
                    bind("deletedAt", Parameter::Null(ParameterType::Timestamp)),
                ];
                let ws = identifier(WORKSPACES);
                let row = if let Some(slug) = &input.slug {
                    values.push(bind("slug", Parameter::Text(slug)));
                    store
                        .create(&ws, &values, &[])
                        .await?
                        .ok_or(Failure::Database)?
                } else {
                    let formatting = Options {
                        max_length: 255,
                        ..Options::default()
                    };
                    if slugify(&input.name, &formatting).is_empty() {
                        return Err(Failure::Invalid(
                            "name: Workspace name must contain a usable slug",
                        ));
                    }
                    insert_with_slug(
                        &store,
                        &ws,
                        &identifier("slug"),
                        &input.name,
                        &UniqueOptions {
                            formatting,
                            ..UniqueOptions::default()
                        },
                        &values,
                    )
                    .await
                    .map_err(|_| Failure::Database)?
                };
                store
                    .create(
                        &identifier(MEMBERS),
                        &[
                            bind("workspaceId", Parameter::Uuid(id)),
                            bind("userId", Parameter::Uuid(user)),
                            bind("role", Parameter::Text(Role::Owner.as_str())),
                            bind("joinedAt", Parameter::Timestamp(now)),
                        ],
                        &[],
                    )
                    .await?
                    .ok_or(Failure::Database)?;
                decode(row)
            })
        })
        .await
    }

    pub(crate) async fn list(&self, user: Uuid, page: Page) -> Result<Listing> {
        let data = self.database.query(
            "SELECT w.* FROM workspaces w JOIN workspace_members m ON m.\"workspaceId\" = w.id WHERE m.\"userId\" = $1 AND w.\"deletedAt\" IS NULL ORDER BY w.\"createdAt\" DESC, w.id DESC LIMIT $2 OFFSET $3",
            &[Parameter::Uuid(user), Parameter::Integer(i64::from(page.limit.get())), Parameter::Integer(i64::from(page.offset))],
        ).await?.rows.into_iter().map(decode).collect::<Result<_>>()?;
        let total = self.database.query(
            "SELECT count(*) AS total FROM workspaces w JOIN workspace_members m ON m.\"workspaceId\" = w.id WHERE m.\"userId\" = $1 AND w.\"deletedAt\" IS NULL",
            &[Parameter::Uuid(user)],
        ).await?;
        let total = match total.rows.first().and_then(|row| row.get("total")) {
            Some(Cell::Integer(total)) => u64::try_from(*total).map_err(|_| Failure::Database)?,
            _ => return Err(Failure::Database),
        };
        Ok(Listing {
            data,
            total,
            limit: page.limit.get(),
            offset: page.offset,
        })
    }

    pub async fn membership(
        &self,
        workspace: Uuid,
        user: Uuid,
    ) -> std::result::Result<Option<Member>, DatabaseError> {
        let row = self.database.query(
            "SELECT m.* FROM workspace_members m JOIN workspaces w ON w.id = m.\"workspaceId\" WHERE m.\"workspaceId\" = $1 AND m.\"userId\" = $2 AND w.\"deletedAt\" IS NULL",
            &[Parameter::Uuid(workspace), Parameter::Uuid(user)],
        ).await?.rows.into_iter().next();
        row.map(decode)
            .transpose()
            .map_err(|_| DatabaseError::new(ErrorKind::Decode, None, None))
    }

    pub(crate) async fn get(&self, workspace: Uuid, user: Uuid) -> Result<Workspace> {
        self.authorized(
            workspace,
            user,
            Role::Member,
            Lock::Read,
            |_, workspace, _| Box::pin(async move { Ok(workspace) }),
        )
        .await
    }

    pub(crate) async fn update(
        &self,
        workspace: Uuid,
        user: Uuid,
        patch: WorkspacePatch,
    ) -> Result<Workspace> {
        if let Some(error) = validate(patch.name.as_deref(), patch.slug.as_deref()) {
            return Err(Failure::Invalid(error));
        }
        self.authorized(
            workspace,
            user,
            Role::Admin,
            Lock::Write,
            move |transaction, workspace, _| {
                Box::pin(async move {
                    let mut values = vec![bind("updatedAt", Parameter::Timestamp(Utc::now()))];
                    for (key, value) in [
                        ("name", patch.name.as_deref()),
                        ("slug", patch.slug.as_deref()),
                    ] {
                        if let Some(value) = value {
                            values.push(bind(key, Parameter::Text(value)));
                        }
                    }
                    let store = DataStore::in_transaction(transaction);
                    let row = store
                        .update_by_id(
                            &identifier(WORKSPACES),
                            Parameter::Uuid(workspace.id),
                            &values,
                        )
                        .await?
                        .ok_or(Failure::Missing)?;
                    decode(row)
                })
            },
        )
        .await
    }

    pub(crate) async fn delete(&self, workspace: Uuid, user: Uuid) -> Result<()> {
        self.authorized(workspace, user, Role::Owner, Lock::Write, |transaction, workspace, _| Box::pin(async move {
            let now = Utc::now();
            transaction.query("UPDATE workspaces SET \"deletedAt\" = $1, \"updatedAt\" = $1 WHERE id = $2", &[
                Parameter::Timestamp(now), Parameter::Uuid(workspace.id),
            ]).await?;
            transaction.query("DELETE FROM workspace_members WHERE \"workspaceId\" = $1", &[Parameter::Uuid(workspace.id)]).await?;
            transaction.query("DELETE FROM workspace_invites WHERE \"workspaceId\" = $1", &[Parameter::Uuid(workspace.id)]).await?;
            Ok(())
        })).await
    }

    pub(crate) async fn members(&self, workspace: Uuid, user: Uuid) -> Result<Vec<Member>> {
        self.authorized(workspace, user, Role::Member, Lock::Read, |transaction, workspace, _| Box::pin(async move {
            let rows = transaction.query(
                "SELECT * FROM workspace_members WHERE \"workspaceId\" = $1 ORDER BY \"joinedAt\" ASC, \"userId\" ASC",
                &[Parameter::Uuid(workspace.id)],
            ).await?.rows;
            rows.into_iter().map(decode).collect()
        })).await
    }

    pub(crate) async fn change_role(
        &self,
        workspace: Uuid,
        user: Uuid,
        target: Uuid,
        role: Role,
    ) -> Result<Member> {
        self.authorized(workspace, user, Role::Admin, Lock::Write, move |transaction, workspace, caller| Box::pin(async move {
            if caller.role < role {
                return Err(Failure::CannotGrant);
            }
            let member = membership(transaction, workspace.id, target).await?.ok_or(Failure::NotMember)?;
            if member.role == Role::Owner && role != Role::Owner {
                ensure_owner_remains(transaction, workspace.id).await?;
            }
            if caller.role < member.role {
                return Err(Failure::CannotGrant);
            }
            let row = transaction.query(
                "UPDATE workspace_members SET role = $1, \"joinedAt\" = $2 WHERE \"workspaceId\" = $3 AND \"userId\" = $4 RETURNING *",
                &[Parameter::Text(role.as_str()), Parameter::Timestamp(Utc::now()), Parameter::Uuid(workspace.id), Parameter::Uuid(target)],
            ).await?.rows.into_iter().next().ok_or(Failure::NotMember)?;
            decode(row)
        })).await
    }

    pub(crate) async fn remove_member(
        &self,
        workspace: Uuid,
        user: Uuid,
        target: Uuid,
    ) -> Result<()> {
        let minimum = if user == target {
            Role::Member
        } else {
            Role::Admin
        };
        self.authorized(
            workspace,
            user,
            minimum,
            Lock::Write,
            move |transaction, workspace, caller| {
                Box::pin(async move {
                    let Some(member) = membership(transaction, workspace.id, target).await? else {
                        return Ok(());
                    };
                    if member.role == Role::Owner {
                        ensure_owner_remains(transaction, workspace.id).await?;
                    }
                    if caller.role < member.role {
                        return Err(Failure::CannotGrant);
                    }
                    transaction.query(
                "DELETE FROM workspace_members WHERE \"workspaceId\" = $1 AND \"userId\" = $2",
                &[Parameter::Uuid(workspace.id), Parameter::Uuid(target)],
            ).await?;
                    Ok(())
                })
            },
        )
        .await
    }

    pub(crate) async fn invite(
        &self,
        workspace: Uuid,
        user: Uuid,
        input: NewInvite,
    ) -> Result<Invite> {
        if !input.valid() {
            return Err(Failure::Invalid("email: Invalid email address"));
        }
        self.authorized(workspace, user, Role::Admin, Lock::Write, move |transaction, workspace, caller| Box::pin(async move {
            if caller.role < input.role {
                return Err(Failure::CannotGrant);
            }
            let now = Utc::now();
            let existing = transaction.query(
                "SELECT * FROM workspace_invites WHERE \"workspaceId\" = $1 AND email = $2 AND \"acceptedAt\" IS NULL AND \"expiresAt\" > $3 ORDER BY \"createdAt\" DESC, id DESC LIMIT 1",
                &[Parameter::Uuid(workspace.id), Parameter::Text(&input.email), Parameter::Timestamp(now)],
            ).await?.rows.into_iter().next();
            if let Some(row) = existing {
                let invite: Invite = decode(row)?;
                if caller.role < invite.role {
                    return Err(Failure::CannotGrant);
                }
                return Ok(invite);
            }
            let mut random = [0u8; 32];
            getrandom::fill(&mut random).map_err(|_| Failure::Database)?;
            let token = hex::encode(random);
            let row = DataStore::in_transaction(transaction).create(&identifier(INVITES), &[
                bind("id", Parameter::Uuid(Uuid::new_v4())), bind("workspaceId", Parameter::Uuid(workspace.id)),
                bind("email", Parameter::Text(&input.email)), bind("role", Parameter::Text(input.role.as_str())),
                bind("token", Parameter::Text(&token)), bind("createdAt", Parameter::Timestamp(now)),
                bind("expiresAt", Parameter::Timestamp(now + Duration::days(7))),
                bind("acceptedAt", Parameter::Null(ParameterType::Timestamp)),
            ], &[]).await?.ok_or(Failure::Database)?;
            decode(row)
        })).await
    }

    pub(crate) async fn invites(&self, workspace: Uuid, user: Uuid) -> Result<Vec<Invite>> {
        self.authorized(workspace, user, Role::Admin, Lock::Read, |transaction, workspace, caller| Box::pin(async move {
            let rows = transaction.query(
                "SELECT * FROM workspace_invites WHERE \"workspaceId\" = $1 AND \"acceptedAt\" IS NULL AND \"expiresAt\" > $2 ORDER BY \"createdAt\" DESC, id DESC",
                &[Parameter::Uuid(workspace.id), Parameter::Timestamp(Utc::now())],
            ).await?.rows;
            let mut invites = Vec::new();
            for row in rows {
                let invite: Invite = decode(row)?;
                if caller.role >= invite.role {
                    invites.push(invite);
                }
            }
            Ok(invites)
        })).await
    }

    pub(crate) async fn revoke(&self, workspace: Uuid, user: Uuid, invite_id: Uuid) -> Result<()> {
        self.authorized(
            workspace,
            user,
            Role::Admin,
            Lock::Write,
            move |transaction, workspace, caller| {
                Box::pin(async move {
                    let filters = [
                        equal("id", Parameter::Uuid(invite_id)),
                        equal("workspaceId", Parameter::Uuid(workspace.id)),
                    ];
                    let store = DataStore::in_transaction(transaction);
                    if let Some(row) = store.find_one(&identifier(INVITES), &filters).await? {
                        if decode::<Invite>(row)?.role > caller.role {
                            return Err(Failure::CannotGrant);
                        }
                        transaction.query(
                    "DELETE FROM workspace_invites WHERE id = $1 AND \"workspaceId\" = $2",
                    &[Parameter::Uuid(invite_id), Parameter::Uuid(workspace.id)],
                ).await?;
                    }
                    Ok(())
                })
            },
        )
        .await
    }

    pub(crate) async fn accept(&self, user: Uuid, token: String) -> Result<Member> {
        if !(1..=128).contains(&token.encode_utf16().count()) {
            return Err(Failure::InvalidInvite);
        }
        let row = self
            .database
            .query(
                "SELECT * FROM workspace_invites WHERE token = $1 AND \"acceptedAt\" IS NULL",
                &[Parameter::Text(&token)],
            )
            .await?
            .rows
            .into_iter()
            .next()
            .ok_or(Failure::InvalidInvite)?;
        let invite: Invite = decode(row)?;
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| Box::pin(async move {
            lock_workspace(transaction, dialect, invite.workspace_id, Lock::Write)
                .await?.ok_or(Failure::InvalidInvite)?;
            let account = transaction.query(
                "SELECT email FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            ).await?.rows.into_iter().next();
            let same_address = account.as_ref().and_then(|row| row.get("email")).is_some_and(|cell| {
                matches!(cell, Cell::Text(email) if email.trim().to_lowercase() == invite.email.trim().to_lowercase())
            });
            if !same_address {
                return Err(Failure::InvalidInvite);
            }
            let now = Utc::now();
            let claimed = transaction.query(
                "UPDATE workspace_invites SET \"acceptedAt\" = $1 WHERE id = $2 AND \"workspaceId\" = $3 AND \"acceptedAt\" IS NULL AND \"expiresAt\" > $1 RETURNING id",
                &[Parameter::Timestamp(now), Parameter::Uuid(invite.id), Parameter::Uuid(invite.workspace_id)],
            ).await?;
            if claimed.rows.is_empty() {
                return Err(Failure::InvalidInvite);
            }
            transaction.query(
                "UPDATE workspaces SET \"updatedAt\" = $1 WHERE id = $2",
                &[Parameter::Timestamp(now), Parameter::Uuid(invite.workspace_id)],
            ).await?;
            if let Some(member) = membership(transaction, invite.workspace_id, user).await? {
                return Ok(member);
            }
            let row = DataStore::in_transaction(transaction).create(&identifier(MEMBERS), &[
                bind("workspaceId", Parameter::Uuid(invite.workspace_id)), bind("userId", Parameter::Uuid(user)),
                bind("role", Parameter::Text(invite.role.as_str())), bind("joinedAt", Parameter::Timestamp(now)),
            ], &[]).await?.ok_or(Failure::Database)?;
            decode(row)
        })).await
    }

    async fn authorized<T: Send>(
        &self,
        id: Uuid,
        user: Uuid,
        minimum: Role,
        lock: Lock,
        operation: impl for<'a> FnOnce(
            &'a mut dyn Transaction,
            Workspace,
            Member,
        ) -> TransactionResult<'a, T>
        + Send
        + 'static,
    ) -> Result<T> {
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                let workspace = lock_workspace(transaction, dialect, id, lock)
                    .await?
                    .ok_or(match lock {
                        Lock::Read => Failure::Missing,
                        Lock::Write => Failure::NotMember,
                    })?;
                let member = membership(transaction, id, user)
                    .await?
                    .ok_or(Failure::NotMember)?;
                if member.role < minimum {
                    return Err(Failure::InsufficientRole);
                }
                operation(transaction, workspace, member).await
            })
        })
        .await
    }
}

async fn lock_workspace(
    transaction: &mut dyn Transaction,
    dialect: Dialect,
    id: Uuid,
    lock: Lock,
) -> Result<Option<Workspace>> {
    let sql = match (dialect, lock) {
        (Dialect::Postgres, Lock::Read) => {
            "SELECT * FROM workspaces WHERE id = $1 AND \"deletedAt\" IS NULL FOR SHARE"
        }
        (Dialect::Postgres, Lock::Write) => {
            "SELECT * FROM workspaces WHERE id = $1 AND \"deletedAt\" IS NULL FOR UPDATE"
        }
        (Dialect::Sqlite, Lock::Write) => {
            transaction
                .query(
                    "UPDATE workspaces SET \"updatedAt\" = \"updatedAt\" WHERE 0",
                    &[],
                )
                .await?;
            "SELECT * FROM workspaces WHERE id = $1 AND \"deletedAt\" IS NULL"
        }
        (Dialect::Sqlite, Lock::Read) => {
            "SELECT * FROM workspaces WHERE id = $1 AND \"deletedAt\" IS NULL"
        }
    };
    transaction
        .query(sql, &[Parameter::Uuid(id)])
        .await?
        .rows
        .into_iter()
        .next()
        .map(decode)
        .transpose()
}

async fn membership(
    transaction: &mut dyn Transaction,
    workspace: Uuid,
    user: Uuid,
) -> Result<Option<Member>> {
    let store = DataStore::in_transaction(transaction);
    store
        .find_one(
            &identifier(MEMBERS),
            &[
                equal("workspaceId", Parameter::Uuid(workspace)),
                equal("userId", Parameter::Uuid(user)),
            ],
        )
        .await?
        .map(decode)
        .transpose()
}

async fn ensure_owner_remains(transaction: &mut dyn Transaction, workspace: Uuid) -> Result<()> {
    let store = DataStore::in_transaction(transaction);
    let owners = store
        .count(
            &identifier(MEMBERS),
            &[
                equal("workspaceId", Parameter::Uuid(workspace)),
                equal("role", Parameter::Text(Role::Owner.as_str())),
            ],
        )
        .await?;
    if owners <= 1 {
        return Err(Failure::LastOwner);
    }
    Ok(())
}

fn identifier(value: &str) -> Identifier {
    Identifier::new(value).expect("known workspace field")
}

fn bind<'a>(value: &str, parameter: Parameter<'a>) -> (Identifier, Parameter<'a>) {
    (identifier(value), parameter)
}

fn equal<'a>(value: &str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: identifier(value),
        comparison: Comparison::Equal(parameter),
    }
}

fn decode<T: DeserializeOwned>(row: Row) -> Result<T> {
    let mut data = Map::new();
    for (name, value) in row {
        let value = match value {
            Cell::Null => Value::Null,
            Cell::Text(value) => Value::String(value),
            _ => return Err(Failure::Database),
        };
        data.insert(name, value);
    }
    serde_json::from_value(Value::Object(data)).map_err(|_| Failure::Database)
}
