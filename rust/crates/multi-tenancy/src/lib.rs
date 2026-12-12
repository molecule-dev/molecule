//! Tenant lifecycle and request-scoped context for applications that scope their own data.

pub mod schema;

use std::{cell::RefCell, fmt, future::Future, sync::Arc};

use async_trait::async_trait;
use axum::{
    Json, Router,
    extract::{Request, State},
    http::{StatusCode, request::Parts},
    middleware::Next,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use molecule_api::bond::{AlreadyBonded, Category, MissingBond, Registry};
use molecule_api::i18n::{TranslateOptions, translate};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

pub const MULTI_TENANCY: Category<dyn TenancyProvider> = Category::new("multi-tenancy");

/// Common provider settings. Missing tenant context is rejected by default.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_tenant_id: Option<String>,
    pub strict_mode: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            default_tenant_id: None,
            strict_mode: true,
        }
    }
}

/// Tenant operations supplied by the current application's registered provider.
pub struct TenancyClient<'a>(&'a Registry);

impl<'a> TenancyClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(MULTI_TENANCY);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn TenancyProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(MULTI_TENANCY, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(MULTI_TENANCY)
    }

    pub fn provider(&self) -> Result<Arc<dyn TenancyProvider>, AccessError> {
        get_provider(self.0).map_err(|source| AccessError::NotConfigured {
            message: translate(
                self.0, "multiTenancy.error.noProvider", None, TranslateOptions {
                    default_value: Some("Multi-tenancy provider not configured. Bond one first using bond('multi-tenancy', provider)."),
                    ..TranslateOptions::default()
                },
            ),
            source,
        })
    }

    pub fn set_tenant(&self, id: String) -> Result<(), AccessError> {
        Ok(self.provider()?.set_tenant(id)?)
    }

    pub fn tenant(&self) -> Result<Option<String>, AccessError> {
        Ok(self.provider()?.get_tenant())
    }

    pub async fn create(&self, tenant: CreateTenant) -> Result<Tenant, AccessError> {
        Ok(self.provider()?.create_tenant(tenant).await?)
    }

    pub async fn delete(&self, id: &str) -> Result<(), AccessError> {
        Ok(self.provider()?.delete_tenant(id).await?)
    }

    pub async fn list(&self) -> Result<Vec<Tenant>, AccessError> {
        Ok(self.provider()?.list_tenants().await?)
    }

    /// Scope the supplied routes after the application authenticates each request.
    pub fn scoped_router(&self, router: Router) -> Result<Router, AccessError> {
        let provider = self.provider()?;
        Ok(router.layer(axum::middleware::from_fn_with_state(
            provider,
            scoped_request,
        )))
    }
}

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
    #[serde(serialize_with = "molecule_api::timestamp::serialize_iso_millis")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "molecule_api::timestamp::serialize_iso_millis")]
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
            Self::OutsideScope => output.write_str(
                "setTenant() called outside of a tenant request scope. Tenant context is request-scoped to prevent cross-request tenant bleed — call it inside scoped_request() or run_with_tenant().",
            ),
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

/// Apply the bonded tenant middleware to a router using the registered provider.
pub fn scoped_router(registry: &Registry, router: Router) -> Result<Router, AccessError> {
    TenancyClient::new(registry).scoped_router(router)
}

#[derive(Debug)]
pub enum AccessError {
    Missing(MissingBond),
    NotConfigured {
        message: String,
        source: MissingBond,
    },
    Tenancy(TenancyError),
}

impl fmt::Display for AccessError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing(error) => fmt::Display::fmt(error, output),
            Self::NotConfigured { message, .. } => output.write_str(message),
            Self::Tenancy(error) => fmt::Display::fmt(error, output),
        }
    }
}

impl std::error::Error for AccessError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Missing(error) => Some(error),
            Self::NotConfigured { source, .. } => Some(source),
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
