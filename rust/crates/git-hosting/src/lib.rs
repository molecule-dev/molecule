//! GitHub, GitLab, Gitea, and SmolForge repository discovery bonds.

mod forge;

#[cfg(test)]
mod contract;

use std::time::Duration;

use async_trait::async_trait;
use http::header::{ACCEPT, AUTHORIZATION, USER_AGENT};
use http::{HeaderMap, HeaderValue, Method, StatusCode};
use molecule_api::git_provider::{
    GetRepositoryInput, GitProvider, GitProviderMetadata, GitRepository, ListRepositoriesInput,
};
use molecule_api::http::HttpError;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde_json::Value;
use url::Url;

pub use forge::Forge;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// A repository discovery bond pinned to its public host or one configured enterprise instance.
pub struct GitHosting {
    forge: Forge,
    trusted_host: String,
    client: ServiceClient,
}

impl GitHosting {
    /// Use the provider's default public host.
    pub fn new(forge: Forge) -> Result<Self, HttpError> {
        Self::for_host(forge, forge.metadata().default_host)
    }

    /// Use a self-hosted instance selected from trusted deployment configuration.
    pub fn for_host(forge: Forge, host: &str) -> Result<Self, HttpError> {
        let trusted_host = canonical_host(host)?;
        let endpoint = forge.api_base(&trusted_host);
        Self::pinned(forge, trusted_host, &endpoint)
    }

    fn pinned(forge: Forge, trusted_host: String, endpoint: &str) -> Result<Self, HttpError> {
        Ok(Self {
            forge,
            trusted_host,
            client: ServiceClient::new(endpoint, None, REQUEST_TIMEOUT)?,
        })
    }

    fn verify_host(&self, host: &str) -> Result<(), HttpError> {
        if canonical_host(host)? == self.trusted_host {
            Ok(())
        } else {
            Err(HttpError::InvalidRequest)
        }
    }
}

#[async_trait]
impl GitProvider for GitHosting {
    fn metadata(&self) -> GitProviderMetadata {
        self.forge.metadata()
    }

    fn api_base_for_host(&self, host: &str) -> Result<String, HttpError> {
        Ok(self.forge.api_base(&canonical_host(host)?))
    }

    fn api_headers(&self, token: Option<&str>) -> Result<HeaderMap, HttpError> {
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static("molecule-dev"));
        if let Some(accept) = self.forge.accept() {
            headers.insert(ACCEPT, HeaderValue::from_static(accept));
        }
        if let Some(token) = token.filter(|value| !value.is_empty()) {
            let mut auth = HeaderValue::from_str(&format!("{} {token}", self.forge.scheme()))
                .map_err(|_| HttpError::InvalidRequest)?;
            auth.set_sensitive(true);
            headers.insert(AUTHORIZATION, auth);
        }
        Ok(headers)
    }

    async fn list_repositories(
        &self,
        input: ListRepositoriesInput<'_>,
    ) -> Result<Vec<GitRepository>, HttpError> {
        self.verify_host(input.host)?;
        let (path, mut query) = self.forge.list_request();
        query.extend([
            (self.forge.page_size_param(), input.per_page.to_string()),
            ("page", input.page.to_string()),
        ]);
        let request = self
            .client
            .request(Method::GET, path)?
            .headers(self.api_headers(Some(input.token))?)
            .query(&query);
        let response: Value = json(accepted(send(request).await?)?).await?;
        let entries = if self.forge == Forge::SmolForge {
            &response["repositories"]
        } else {
            &response
        };
        if entries.is_null() {
            return Ok(Vec::new());
        }
        Ok(entries
            .as_array()
            .ok_or(HttpError::InvalidResponse)?
            .iter()
            .filter_map(|value| self.forge.normalize(value, &self.trusted_host))
            .collect())
    }

    async fn get_repository(
        &self,
        input: GetRepositoryInput<'_>,
    ) -> Result<Option<GitRepository>, HttpError> {
        self.verify_host(input.host)?;
        let segments: Vec<_> = input.path.split('/').collect();
        if segments.len() < 2 || segments.iter().any(|part| matches!(*part, "" | "." | "..")) {
            return Err(HttpError::InvalidRequest);
        }
        let request = if self.forge == Forge::GitLab {
            self.client
                .request(Method::GET, &["projects", input.path])?
                .query(&[("statistics", "true")])
        } else {
            let mut path = vec!["repos"];
            path.extend(segments);
            self.client.request(Method::GET, &path)?
        };
        let response = send(request.headers(self.api_headers(input.token)?)).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let response: Value = json(accepted(response)?).await?;
        let value = if self.forge == Forge::SmolForge {
            response
                .get("repository")
                .filter(|item| !item.is_null())
                .unwrap_or(&response)
        } else {
            &response
        };
        Ok(self.forge.normalize(value, &self.trusted_host))
    }
}

fn canonical_host(input: &str) -> Result<String, HttpError> {
    let (host, port) = input
        .split_once(':')
        .map_or((input, None), |(host, port)| (host, Some(port)));
    if !host
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        || !host
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        || !host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
        || port.is_some_and(|port| {
            port.is_empty() || port.len() > 5 || !port.bytes().all(|byte| byte.is_ascii_digit())
        })
    {
        return Err(HttpError::InvalidRequest);
    }
    let url = Url::parse(&format!("https://{input}/")).map_err(|_| HttpError::InvalidRequest)?;
    let host = url.host_str().ok_or(HttpError::InvalidRequest)?;
    Ok(url
        .port()
        .map_or_else(|| host.to_owned(), |port| format!("{host}:{port}")))
}
