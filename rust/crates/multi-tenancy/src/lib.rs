//! Tenant lifecycle and request-scoped context for applications that scope their own data.

pub mod schema;

use std::{cell::RefCell, fmt, future::Future, sync::Arc};

use async_trait::async_trait;
use axum::{
    Json,
    extract::{Request, State},
    http::{StatusCode, request::Parts},
    middleware::Next,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use molecule_api::bond::{Category, MissingBond, Registry};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

pub const MULTI_TENANCY: Category<dyn TenancyProvider> = Category::new("multi-tenancy");

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TenantStatus {
    Active,
    Suspended,
    Pending,
    Deleted,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tenant {
    pub id: String,
    pub name: String,
    pub status: TenantStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct CreateTenant {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TenancyError {
    OutsideScope,
    NotFound(String),
}

impl fmt::Display for TenancyError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OutsideScope => {
                output.write_str("setTenant() called outside of a tenant request scope")
            }
            Self::NotFound(tenant) => write!(output, "Tenant not found: {tenant}"),
        }
    }
}

impl std::error::Error for TenancyError {}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TenantRejection {
    pub status: StatusCode,
    pub message: String,
}

impl IntoResponse for TenantRejection {
    fn into_response(self) -> Response {
        (self.status, Json(json!({"error": self.message}))).into_response()
    }
}

tokio::task_local! {
    static TENANT_SCOPE: RefCell<Option<String>>;
}

/// Establishes an explicit tenant context for work such as an HTTP request or a background job.
/// Scope follows this future across awaits. Spawned tasks must establish their own scope.
pub async fn run_with_tenant<T>(tenant: String, task: impl Future<Output = T>) -> T {
    TENANT_SCOPE.scope(RefCell::new(Some(tenant)), task).await
}

#[async_trait]
pub trait TenancyProvider: Send + Sync {
    fn set_tenant(&self, tenant_id: String) -> Result<(), TenancyError> {
        TENANT_SCOPE
            .try_with(|active| *active.borrow_mut() = Some(tenant_id))
            .map_err(|_| TenancyError::OutsideScope)
    }

    fn get_tenant(&self) -> Option<String> {
        TENANT_SCOPE
            .try_with(|active| active.borrow().clone())
            .ok()
            .flatten()
    }

    async fn create_tenant(&self, tenant: CreateTenant) -> Result<Tenant, TenancyError>;
    async fn delete_tenant(&self, tenant_id: &str) -> Result<(), TenancyError>;
    async fn list_tenants(&self) -> Result<Vec<Tenant>, TenancyError>;

    /// Resolves a verified tenant after upstream authentication has decorated the request.
    async fn resolve_tenant(&self, request: &Parts) -> Result<String, TenantRejection>;
}

pub fn set_provider(registry: &Registry, provider: Arc<dyn TenancyProvider>) {
    registry.bond(MULTI_TENANCY, provider);
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn TenancyProvider>, MissingBond> {
    registry.require(MULTI_TENANCY)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.get(MULTI_TENANCY).is_some()
}

pub fn set_tenant(registry: &Registry, tenant_id: String) -> Result<(), AccessError> {
    get_provider(registry)?
        .set_tenant(tenant_id)
        .map_err(Into::into)
}

pub fn get_tenant(registry: &Registry) -> Result<Option<String>, MissingBond> {
    Ok(get_provider(registry)?.get_tenant())
}

pub async fn create_tenant(
    registry: &Registry,
    tenant: CreateTenant,
) -> Result<Tenant, AccessError> {
    get_provider(registry)?
        .create_tenant(tenant)
        .await
        .map_err(Into::into)
}

pub async fn delete_tenant(registry: &Registry, tenant_id: &str) -> Result<(), AccessError> {
    get_provider(registry)?
        .delete_tenant(tenant_id)
        .await
        .map_err(Into::into)
}

pub async fn list_tenants(registry: &Registry) -> Result<Vec<Tenant>, AccessError> {
    get_provider(registry)?
        .list_tenants()
        .await
        .map_err(Into::into)
}

#[derive(Debug)]
pub enum AccessError {
    Missing(MissingBond),
    Tenancy(TenancyError),
}

impl fmt::Display for AccessError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing(error) => fmt::Display::fmt(error, output),
            Self::Tenancy(error) => fmt::Display::fmt(error, output),
        }
    }
}

impl std::error::Error for AccessError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Missing(error) => Some(error),
            Self::Tenancy(error) => Some(error),
        }
    }
}

impl From<MissingBond> for AccessError {
    fn from(error: MissingBond) -> Self {
        Self::Missing(error)
    }
}

impl From<TenancyError> for AccessError {
    fn from(error: TenancyError) -> Self {
        Self::Tenancy(error)
    }
}

/// Axum middleware for use with `from_fn_with_state(get_provider(registry)?, scoped_request)`.
pub async fn scoped_request(
    State(provider): State<Arc<dyn TenancyProvider>>,
    request: Request,
    next: Next,
) -> Result<Response, TenantRejection> {
    let (parts, body) = request.into_parts();
    let tenant = provider.resolve_tenant(&parts).await?;
    let request = Request::from_parts(parts, body);
    Ok(run_with_tenant(tenant, next.run(request)).await)
}
