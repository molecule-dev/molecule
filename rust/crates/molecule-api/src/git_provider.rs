//! Repository discovery across named Git hosting providers.

use std::sync::Arc;

use async_trait::async_trait;
use http::HeaderMap;
use serde::{Deserialize, Serialize};

use crate::bond::{Category, Registry};
use crate::http::HttpError;

pub const GIT_PROVIDER: Category<dyn GitProvider> = Category::new("git-provider");

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRepository {
    pub full_name: String,
    pub url: String,
    pub private: Option<bool>,
    pub default_branch: Option<String>,
    pub size_kb: Option<f64>,
    pub updated_at: Option<String>,
    pub description: Option<String>,
}

/// The two supported credential setup flows and their public URLs.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum GitProviderAuth {
    OAuth {
        authorize_url: &'static str,
        token_url: &'static str,
        scope: &'static str,
    },
    Pat {
        #[serde(skip_serializing_if = "Option::is_none")]
        tokens_url: Option<&'static str>,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitProviderMetadata {
    pub id: &'static str,
    pub label: &'static str,
    pub default_host: &'static str,
    pub auth: GitProviderAuth,
    pub basic_auth_username: Option<&'static str>,
}

pub struct ListRepositoriesInput<'a> {
    pub host: &'a str,
    pub token: &'a str,
    pub page: u32,
    pub per_page: u32,
}

pub struct GetRepositoryInput<'a> {
    pub host: &'a str,
    pub token: Option<&'a str>,
    pub path: &'a str,
}

#[async_trait]
pub trait GitProvider: Send + Sync {
    fn metadata(&self) -> GitProviderMetadata;
    fn api_base_for_host(&self, host: &str) -> Result<String, HttpError>;
    fn api_headers(&self, token: Option<&str>) -> Result<HeaderMap, HttpError>;
    async fn list_repositories(
        &self,
        input: ListRepositoriesInput<'_>,
    ) -> Result<Vec<GitRepository>, HttpError>;
    async fn get_repository(
        &self,
        input: GetRepositoryInput<'_>,
    ) -> Result<Option<GitRepository>, HttpError>;
}

/// Register a provider by its declared stable identifier, replacing that provider if present.
pub fn register(
    registry: &Registry,
    provider: Arc<dyn GitProvider>,
) -> Option<Arc<dyn GitProvider>> {
    registry.bond_named(GIT_PROVIDER, provider.metadata().id, provider)
}
