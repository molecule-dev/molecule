//! An in-memory permissions bond with wildcard and attribute checks.

use std::{collections::BTreeMap, sync::RwLock};

use async_trait::async_trait;
pub use molecule_api::permissions::{
    Context, CreateRole, Permission, PermissionError, PermissionsProvider, Role,
};
use serde_json::{Map, Value};
use uuid::Uuid;

/// Configuration options for the custom in-memory permissions provider.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CustomPermissionsOptions {
    /// Whether `*` acts as a wildcard for actions and resources. Defaults to `true`.
    pub wildcards: bool,
}

impl Default for CustomPermissionsOptions {
    fn default() -> Self {
        Self { wildcards: true }
    }
}

#[derive(Debug)]
pub struct CustomPermissions {
    wildcards: bool,
    state: RwLock<State>,
}

#[derive(Debug, Default)]
struct State {
    next_id: u64,
    roles: Vec<Role>,
    assignments: BTreeMap<String, Vec<Assignment>>,
}

#[derive(Debug)]
struct Assignment {
    role: String,
    scope: Option<String>,
}

impl State {
    fn role(&self, name: &str) -> Option<&Role> {
        self.roles.iter().find(|role| role.name == name)
    }

    fn role_mut(&mut self, name: &str) -> Option<&mut Role> {
        self.roles.iter_mut().find(|role| role.name == name)
    }
}

impl Default for CustomPermissions {
    fn default() -> Self {
        Self::new(true)
    }
}

impl CustomPermissions {
    pub fn new(wildcards: bool) -> Self {
        Self {
            wildcards,
            state: RwLock::default(),
        }
    }

    pub fn with_options(options: CustomPermissionsOptions) -> Self {
        Self::new(options.wildcards)
    }

    pub fn wildcards(&self) -> bool {
        self.wildcards
    }

    fn matches(&self, actual: &str, policy: &str) -> bool {
        actual == policy || (self.wildcards && policy == "*")
    }
}

/// Creates an in-memory permissions provider with the given options.
pub fn create_provider(options: CustomPermissionsOptions) -> CustomPermissions {
    CustomPermissions::with_options(options)
}

fn conditions_match(conditions: Option<&Map<String, Value>>, context: Context<'_>) -> bool {
    conditions.is_none_or(|conditions| {
        conditions.iter().all(|(key, expected)| {
            if key == "scope" {
                // Apply role scoping and scope conditions to the same trusted value.
                return context
                    .scope
                    .is_some_and(|scope| expected.as_str() == Some(scope));
            }
            let actual = context.attributes.and_then(|values| values.get(key));
            match expected {
                Value::Number(expected) => {
                    let actual = actual.and_then(Value::as_f64);
                    actual.is_some_and(|value| Some(value) == expected.as_f64())
                }
                Value::Array(_) | Value::Object(_) => false,
                scalar => actual == Some(scalar),
            }
        })
    })
}

fn identify(mut permission: Permission) -> Permission {
    if permission.id.is_empty() {
        permission.id = format!("perm-{}", Uuid::new_v4().simple());
    }
    permission
}

#[async_trait]
impl PermissionsProvider for CustomPermissions {
    async fn can(
        &self,
        subject: &str,
        action: &str,
        resource: &str,
        context: Context<'_>,
    ) -> Result<bool, PermissionError> {
        let state = self
            .state
            .read()
            .map_err(|_| PermissionError::Unavailable)?;
        Ok(state
            .assignments
            .get(subject)
            .into_iter()
            .flatten()
            .filter(|assignment| {
                assignment
                    .scope
                    .as_deref()
                    .is_none_or(|scope| context.scope == Some(scope))
            })
            .filter_map(|assignment| state.role(&assignment.role))
            .flat_map(|role| &role.permissions)
            .any(|permission| {
                self.matches(action, &permission.action)
                    && self.matches(resource, &permission.resource)
                    && conditions_match(permission.conditions.as_ref(), context)
            }))
    }

    async fn assign(
        &self,
        subject: &str,
        role: &str,
        scope: Option<&str>,
    ) -> Result<(), PermissionError> {
        let mut state = self
            .state
            .write()
            .map_err(|_| PermissionError::Unavailable)?;
        let assignments = state.assignments.entry(subject.to_owned()).or_default();
        if !assignments
            .iter()
            .any(|entry| entry.role == role && entry.scope.as_deref() == scope)
        {
            assignments.push(Assignment {
                role: role.to_owned(),
                scope: scope.map(str::to_owned),
            });
        }
        Ok(())
    }

    async fn revoke(
        &self,
        subject: &str,
        role: &str,
        scope: Option<&str>,
    ) -> Result<(), PermissionError> {
        let mut state = self
            .state
            .write()
            .map_err(|_| PermissionError::Unavailable)?;
        if let Some(assignments) = state.assignments.get_mut(subject) {
            assignments.retain(|entry| entry.role != role || entry.scope.as_deref() != scope);
            if assignments.is_empty() {
                state.assignments.remove(subject);
            }
        }
        Ok(())
    }

    async fn get_roles(&self, subject: &str) -> Result<Vec<Role>, PermissionError> {
        let state = self
            .state
            .read()
            .map_err(|_| PermissionError::Unavailable)?;
        Ok(state
            .assignments
            .get(subject)
            .into_iter()
            .flatten()
            .map(|assignment| {
                let mut role = state
                    .role(&assignment.role)
                    .cloned()
                    .unwrap_or_else(|| Role {
                        id: assignment.role.clone(),
                        name: assignment.role.clone(),
                        description: None,
                        permissions: Vec::new(),
                        scope: None,
                    });
                role.scope.clone_from(&assignment.scope);
                role
            })
            .collect())
    }

    async fn create_role(&self, role: CreateRole) -> Result<Role, PermissionError> {
        let mut state = self
            .state
            .write()
            .map_err(|_| PermissionError::Unavailable)?;
        state.next_id = state
            .next_id
            .checked_add(1)
            .ok_or(PermissionError::Exhausted)?;
        let created = Role {
            id: format!("role-{}", state.next_id),
            name: role.name,
            description: role.description,
            permissions: role.permissions.into_iter().map(identify).collect(),
            scope: None,
        };
        state.roles.push(created.clone());
        Ok(created)
    }

    async fn delete_role(&self, role_id: &str) -> Result<(), PermissionError> {
        let mut state = self
            .state
            .write()
            .map_err(|_| PermissionError::Unavailable)?;
        if let Some(index) = state.roles.iter().position(|role| role.id == role_id) {
            let name = state.roles.remove(index).name;
            state.assignments.retain(|_, assignments| {
                assignments.retain(|assignment| assignment.role != name);
                !assignments.is_empty()
            });
        }
        Ok(())
    }

    async fn get_permissions(&self, role: &str) -> Result<Vec<Permission>, PermissionError> {
        let state = self
            .state
            .read()
            .map_err(|_| PermissionError::Unavailable)?;
        Ok(state
            .role(role)
            .map(|role| role.permissions.clone())
            .unwrap_or_default())
    }

    async fn add_permission(
        &self,
        role: &str,
        permission: Permission,
    ) -> Result<(), PermissionError> {
        let mut state = self
            .state
            .write()
            .map_err(|_| PermissionError::Unavailable)?;
        if let Some(role) = state.role_mut(role) {
            role.permissions.push(identify(permission));
        }
        Ok(())
    }

    async fn remove_permission(
        &self,
        role: &str,
        permission_id: &str,
    ) -> Result<(), PermissionError> {
        let mut state = self
            .state
            .write()
            .map_err(|_| PermissionError::Unavailable)?;
        if let Some(role) = state.role_mut(role) {
            role.permissions
                .retain(|permission| permission.id != permission_id);
        }
        Ok(())
    }
}
