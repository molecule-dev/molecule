//! The schema bond tracks tenant context and an in-process tenant catalog.
//! Apps scope their data access using the resolved tenant.

use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use axum::http::{HeaderName, StatusCode, request::Parts};
use chrono::Utc;
use indexmap::IndexMap;
use uuid::Uuid;

use crate::{
    CreateTenant, TENANT_SCOPE, TenancyError, TenancyProvider, Tenant, TenantRejection,
    TenantStatus,
};

/// Resolves current membership for the authenticated request.
#[async_trait]
pub trait AuthorizedTenantResolver: Send + Sync {
    async fn authorized_tenants(
        &self,
        request: &Parts,
    ) -> Result<Vec<String>, AuthorizationUnavailable>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AuthorizationUnavailable;

impl std::fmt::Display for AuthorizationUnavailable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Tenant authorization failed")
    }
}

impl std::error::Error for AuthorizationUnavailable {}

/// A tenant membership already verified by upstream server middleware.
#[derive(Clone, Debug)]
pub struct VerifiedTenant(pub String);

pub struct SchemaConfig {
    pub tenant_header: HeaderName,
    /// A server-selected tenant that every caller may use when the header is absent.
    pub default_tenant_id: Option<String>,
    pub authorized_tenants: Option<Arc<dyn AuthorizedTenantResolver>>,
}

impl Default for SchemaConfig {
    fn default() -> Self {
        Self {
            tenant_header: HeaderName::from_static("x-tenant-id"),
            default_tenant_id: None,
            authorized_tenants: None,
        }
    }
}

pub struct SchemaProvider {
    config: SchemaConfig,
    allow_unauthorized_tenant_header: bool,
    tenants: RwLock<IndexMap<String, Tenant>>,
}

impl SchemaProvider {
    pub fn new(config: SchemaConfig) -> Self {
        Self {
            config,
            allow_unauthorized_tenant_header: false,
            tenants: RwLock::new(IndexMap::new()),
        }
    }

    /// Explicitly opt into honoring the raw tenant header without a configured
    /// [`AuthorizedTenantResolver`] or upstream [`VerifiedTenant`] (mirrors TS
    /// `SchemaConfig.allowUnauthorizedTenantHeader`).
    pub fn with_unauthorized_header_allowed(mut self, allow: bool) -> Self {
        self.allow_unauthorized_tenant_header = allow;
        self
    }

    /// Changes the status used to admit subsequent requests.
    pub fn set_status(&self, id: &str, status: TenantStatus) -> Result<(), TenancyError> {
        let mut tenants = self.tenants.write().expect("tenant catalog lock poisoned");
        let tenant = tenants
            .get_mut(id)
            .ok_or_else(|| TenancyError::NotFound(id.to_owned()))?;
        tenant.status = status;
        tenant.updated_at = Utc::now();
        Ok(())
    }
}

impl Default for SchemaProvider {
    fn default() -> Self {
        Self::new(SchemaConfig::default())
    }
}

#[async_trait]
impl TenancyProvider for SchemaProvider {
    async fn create_tenant(&self, source: CreateTenant) -> Result<Tenant, TenancyError> {
        let now = Utc::now();
        let tenant = Tenant {
            id: Uuid::new_v4().to_string(),
            name: source.name,
            status: TenantStatus::Active,
            metadata: source.metadata,
            created_at: now,
            updated_at: now,
        };
        self.tenants
            .write()
            .expect("tenant catalog lock poisoned")
            .insert(tenant.id.clone(), tenant.clone());
        Ok(tenant)
    }

    async fn delete_tenant(&self, tenant_id: &str) -> Result<(), TenancyError> {
        let removed = self
            .tenants
            .write()
            .expect("tenant catalog lock poisoned")
            .shift_remove(tenant_id);
        if removed.is_none() {
            return Err(TenancyError::NotFound(tenant_id.to_owned()));
        }
        let _ = TENANT_SCOPE.try_with(|active| {
            if active.borrow().as_deref() == Some(tenant_id) {
                active.replace(None);
            }
        });
        Ok(())
    }

    async fn list_tenants(&self) -> Result<Vec<Tenant>, TenancyError> {
        Ok(self
            .tenants
            .read()
            .expect("tenant catalog lock poisoned")
            .values()
            .cloned()
            .collect())
    }

    async fn resolve_tenant(&self, request: &Parts) -> Result<String, TenantRejection> {
        let header = &self.config.tenant_header;
        let Some(value) = request
            .headers
            .get(header)
            .filter(|value| !value.as_bytes().is_empty())
        else {
            return self
                .config
                .default_tenant_id
                .clone()
                .filter(|tenant| !tenant.is_empty())
                .ok_or_else(|| {
                    reject(
                        StatusCode::BAD_REQUEST,
                        format!("Missing required header: {header}"),
                    )
                });
        };
        let id = value.to_str().map_err(|_| {
            reject(
                StatusCode::BAD_REQUEST,
                format!("Invalid tenant header: {header}"),
            )
        })?;
        let authorized = if let Some(resolve) = &self.config.authorized_tenants {
            resolve
                .authorized_tenants(request)
                .await
                .map_err(|_| {
                    reject(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Tenant authorization failed".into(),
                    )
                })?
                .iter()
                .any(|allowed| allowed == id)
        } else if let Some(verified) = request.extensions.get::<VerifiedTenant>() {
            verified.0 == id
        } else if self.allow_unauthorized_tenant_header {
            true
        } else {
            return Err(reject(
                StatusCode::FORBIDDEN,
                format!(
                    "Tenant header '{header}' cannot be honored: no tenant authorization is configured."
                ),
            ));
        };
        if !authorized {
            return Err(reject(
                StatusCode::FORBIDDEN,
                format!("Not authorized for tenant: {id}"),
            ));
        }
        match self
            .tenants
            .read()
            .expect("tenant catalog lock poisoned")
            .get(id)
        {
            None => Err(reject(
                StatusCode::NOT_FOUND,
                format!("Tenant not found: {id}"),
            )),
            Some(tenant) if tenant.status != TenantStatus::Active => Err(reject(
                StatusCode::FORBIDDEN,
                format!("Tenant is not active: {id}"),
            )),
            Some(_) => Ok(id.to_owned()),
        }
    }
}

fn reject(status: StatusCode, message: String) -> TenantRejection {
    TenantRejection { status, message }
}
