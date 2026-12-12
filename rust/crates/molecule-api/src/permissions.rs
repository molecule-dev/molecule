//! Roles, scoped assignments and access policy evaluation.

use std::{error::Error, fmt};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::Category;

pub const PERMISSIONS: Category<dyn PermissionsProvider> = Category::new("permissions");

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Permission {
    #[serde(default)]
    pub id: String,
    pub action: String,
    pub resource: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conditions: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Role {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub permissions: Vec<Permission>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct CreateRole {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub permissions: Vec<Permission>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Context<'a> {
    /// Scope from a trusted source, such as the session or loaded resource.
    pub scope: Option<&'a str>,
    /// Additional condition attributes. Use `scope` for the trusted scope attribute.
    pub attributes: Option<&'a Map<String, Value>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PermissionError {
    Unavailable,
    Exhausted,
    UnsupportedConditions,
}

impl fmt::Display for PermissionError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::Unavailable => "Permission storage is unavailable.",
            Self::Exhausted => "No more role identifiers are available.",
            Self::UnsupportedConditions => "The permission provider does not support conditions.",
        })
    }
}

impl Error for PermissionError {}

#[async_trait]
pub trait PermissionsProvider: Send + Sync {
    async fn can(
        &self,
        subject: &str,
        action: &str,
        resource: &str,
        context: Context<'_>,
    ) -> Result<bool, PermissionError>;
    async fn assign(
        &self,
        subject: &str,
        role: &str,
        scope: Option<&str>,
    ) -> Result<(), PermissionError>;
    async fn revoke(
        &self,
        subject: &str,
        role: &str,
        scope: Option<&str>,
    ) -> Result<(), PermissionError>;
    async fn get_roles(&self, subject: &str) -> Result<Vec<Role>, PermissionError>;
    async fn create_role(&self, role: CreateRole) -> Result<Role, PermissionError>;
    async fn delete_role(&self, role_id: &str) -> Result<(), PermissionError>;
    async fn get_permissions(&self, role: &str) -> Result<Vec<Permission>, PermissionError>;
    async fn add_permission(
        &self,
        role: &str,
        permission: Permission,
    ) -> Result<(), PermissionError>;
    async fn remove_permission(
        &self,
        role: &str,
        permission_id: &str,
    ) -> Result<(), PermissionError>;
}
