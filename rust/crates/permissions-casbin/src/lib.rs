//! Casbin RBAC with named roles and explicit rejection of unsupported grants.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
};

use async_trait::async_trait;
use casbin::{
    Adapter, CoreApi, DefaultModel, Enforcer, FileAdapter, MgmtApi, RbacApi, TryIntoAdapter,
};
use molecule_api::permissions::{
    Context, CreateRole, Permission, PermissionError, PermissionsProvider, Role,
};
use tokio::sync::RwLock;
use uuid::Uuid;

/// Default RBAC Casbin model matching `@molecule/api-permissions-casbin`.
pub const DEFAULT_MODEL: &str = r#"
[request_definition]
r = sub, act, obj

[policy_definition]
p = sub, act, obj

[role_definition]
g = _, _

[policy_effect]
e = some(where (p.eft == allow))

[matchers]
m = g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act
"#;

#[derive(Default)]
pub struct Options {
    pub model_path: Option<PathBuf>,
    pub model_text: Option<String>,
    pub policy_path: Option<PathBuf>,
}

pub struct Casbin {
    state: RwLock<State>,
}

struct State {
    enforcer: Enforcer,
    roles: BTreeMap<String, Role>,
    next_id: u64,
}

impl Casbin {
    pub async fn new(options: Options) -> Result<Self, PermissionError> {
        let model = model(&options).await?;
        match options.policy_path {
            Some(path) => {
                let mut provider = Self::from_model(model, FileAdapter::new(path)).await?;
                provider.state.get_mut().enforcer.enable_auto_save(false);
                Ok(provider)
            }
            None => Self::from_model(model, ()).await,
        }
    }

    /// Use an application-supplied Casbin adapter to load and update durable rules.
    pub async fn with_adapter<A: Adapter + 'static>(
        options: Options,
        adapter: A,
    ) -> Result<Self, PermissionError> {
        Self::from_model(model(&options).await?, adapter).await
    }

    async fn from_model<A: TryIntoAdapter>(
        model: DefaultModel,
        adapter: A,
    ) -> Result<Self, PermissionError> {
        let enforcer = Enforcer::new(model, adapter).await.map_err(unavailable)?;
        Ok(Self {
            state: RwLock::new(State {
                enforcer,
                roles: BTreeMap::new(),
                next_id: 0,
            }),
        })
    }
}

#[async_trait]
impl PermissionsProvider for Casbin {
    async fn can(
        &self,
        subject: &str,
        action: &str,
        resource: &str,
        _context: Context<'_>,
    ) -> Result<bool, PermissionError> {
        self.state
            .read()
            .await
            .enforcer
            .enforce((subject, action, resource))
            .map_err(unavailable)
    }

    async fn assign(
        &self,
        subject: &str,
        role: &str,
        scope: Option<&str>,
    ) -> Result<(), PermissionError> {
        if scope.is_some() {
            return Err(PermissionError::UnsupportedConditions);
        }
        self.state
            .write()
            .await
            .enforcer
            .add_role_for_user(subject, role, None)
            .await
            .map_err(unavailable)?;
        Ok(())
    }

    async fn revoke(
        &self,
        subject: &str,
        role: &str,
        scope: Option<&str>,
    ) -> Result<(), PermissionError> {
        if scope.is_some() {
            return Err(PermissionError::UnsupportedConditions);
        }
        self.state
            .write()
            .await
            .enforcer
            .delete_role_for_user(subject, role, None)
            .await
            .map_err(unavailable)?;
        Ok(())
    }

    async fn get_roles(&self, subject: &str) -> Result<Vec<Role>, PermissionError> {
        let state = self.state.read().await;
        Ok(state
            .enforcer
            .get_roles_for_user(subject, None)
            .into_iter()
            .map(|name| {
                state.roles.get(&name).cloned().unwrap_or_else(|| Role {
                    id: name.clone(),
                    name,
                    description: None,
                    permissions: Vec::new(),
                    scope: None,
                })
            })
            .collect())
    }

    async fn create_role(&self, role: CreateRole) -> Result<Role, PermissionError> {
        for permission in &role.permissions {
            validate_permission(permission)?;
        }
        let mut state = self.state.write().await;
        if state.roles.contains_key(&role.name) {
            return Err(PermissionError::Unavailable);
        }
        let next = state
            .next_id
            .checked_add(1)
            .ok_or(PermissionError::Exhausted)?;
        let rows: BTreeSet<_> = role
            .permissions
            .iter()
            .map(|entry| policy(&role.name, entry))
            .filter(|policy| !state.enforcer.has_policy(policy.clone()))
            .collect();
        if !rows.is_empty()
            && !state
                .enforcer
                .add_policies(rows.into_iter().collect())
                .await
                .map_err(unavailable)?
        {
            return Err(PermissionError::Unavailable);
        }
        let role = Role {
            id: format!("role-{next}"),
            name: role.name,
            description: role.description,
            permissions: role.permissions.into_iter().map(ensure_id).collect(),
            scope: None,
        };
        state.next_id = next;
        state.roles.insert(role.name.clone(), role.clone());
        Ok(role)
    }

    async fn delete_role(&self, role_id: &str) -> Result<(), PermissionError> {
        let mut state = self.state.write().await;
        let Some(name) = state
            .roles
            .values()
            .find(|role| role.id == role_id)
            .map(|role| role.name.clone())
        else {
            return Ok(());
        };
        state
            .enforcer
            .remove_filtered_policy(0, vec![name.clone()])
            .await
            .map_err(unavailable)?;
        state
            .enforcer
            .remove_filtered_grouping_policy(1, vec![name.clone()])
            .await
            .map_err(unavailable)?;
        state.roles.remove(&name);
        Ok(())
    }

    async fn get_permissions(&self, role: &str) -> Result<Vec<Permission>, PermissionError> {
        let state = self.state.read().await;
        if let Some(record) = state.roles.get(role) {
            return Ok(record.permissions.clone());
        }
        state
            .enforcer
            .get_filtered_policy(0, vec![role.to_owned()])
            .into_iter()
            .enumerate()
            .map(|(index, policy)| {
                let [_, action, resource, ..] = policy.as_slice() else {
                    return Err(PermissionError::Unavailable);
                };
                Ok(Permission {
                    id: format!("policy-{index}"),
                    action: action.clone(),
                    resource: resource.clone(),
                    conditions: None,
                })
            })
            .collect()
    }

    async fn add_permission(
        &self,
        role: &str,
        permission: Permission,
    ) -> Result<(), PermissionError> {
        validate_permission(&permission)?;
        let mut state = self.state.write().await;
        let rule = policy(role, &permission);
        if !state.enforcer.has_policy(rule.clone())
            && !state.enforcer.add_policy(rule).await.map_err(unavailable)?
        {
            return Err(PermissionError::Unavailable);
        }
        if let Some(record) = state.roles.get_mut(role) {
            record.permissions.push(ensure_id(permission));
        }
        Ok(())
    }

    async fn remove_permission(
        &self,
        role: &str,
        permission_id: &str,
    ) -> Result<(), PermissionError> {
        let mut state = self.state.write().await;
        let Some(record) = state.roles.get(role) else {
            return Ok(());
        };
        let rules: BTreeSet<_> = record
            .permissions
            .iter()
            .filter(|permission| permission.id == permission_id)
            .map(|permission| policy(role, permission))
            .filter(|rule| {
                !record.permissions.iter().any(|other| {
                    other.id != permission_id
                        && other.action == rule[1]
                        && other.resource == rule[2]
                })
            })
            .collect();
        if !rules.is_empty() {
            state
                .enforcer
                .remove_policies(rules.into_iter().collect())
                .await
                .map_err(unavailable)?;
        }
        if let Some(record) = state.roles.get_mut(role) {
            record
                .permissions
                .retain(|permission| permission.id != permission_id);
        }
        Ok(())
    }
}

async fn model(options: &Options) -> Result<DefaultModel, PermissionError> {
    match (&options.model_text, &options.model_path) {
        (Some(text), _) => DefaultModel::from_str(text).await,
        (None, Some(path)) => DefaultModel::from_file(path).await,
        (None, None) => DefaultModel::from_str(DEFAULT_MODEL).await,
    }
    .map_err(unavailable)
}

fn validate_permission(permission: &Permission) -> Result<(), PermissionError> {
    if permission
        .conditions
        .as_ref()
        .is_some_and(|conditions| !conditions.is_empty())
    {
        return Err(PermissionError::UnsupportedConditions);
    }
    Ok(())
}

fn policy(role: &str, permission: &Permission) -> Vec<String> {
    vec![
        role.to_owned(),
        permission.action.clone(),
        permission.resource.clone(),
    ]
}

fn ensure_id(mut permission: Permission) -> Permission {
    if permission.id.is_empty() {
        permission.id = format!("perm-{}", Uuid::new_v4());
    }
    permission
}

fn unavailable(_error: casbin::Error) -> PermissionError {
    PermissionError::Unavailable
}
