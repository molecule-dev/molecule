//! Supabase identity verification and separate public and service-role clients.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use http::{HeaderName, HeaderValue, Method, header};
use molecule_api::{
    external_auth::{ExternalAuthError, ExternalAuthProvider, ExternalUser},
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use reqwest::RequestBuilder;
use serde::Deserialize;
use serde_json::Value;
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Default)]
pub struct Settings {
    pub url: Option<String>,
    pub anon_key: Option<SecretValue>,
    pub service_role_key: Option<SecretValue>,
}

#[derive(Default)]
struct State {
    settings: Settings,
    anonymous: Option<Arc<Client>>,
    service: Option<Arc<Client>>,
}

#[derive(Default)]
pub struct Supabase(Mutex<State>);

impl Supabase {
    pub fn new(settings: Settings) -> Self {
        Self(Mutex::new(State {
            settings,
            ..State::default()
        }))
    }

    /// Apply provided settings and invalidate both clients. Existing callers
    /// retain their pinned clients while new calls resolve the new settings.
    pub fn configure(&self, settings: Settings) {
        let mut state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if settings.url.is_some() {
            state.settings.url = settings.url;
        }
        if settings.anon_key.is_some() {
            state.settings.anon_key = settings.anon_key;
        }
        if settings.service_role_key.is_some() {
            state.settings.service_role_key = settings.service_role_key;
        }
        state.anonymous = None;
        state.service = None;
    }

    pub fn reset(&self) {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = State::default();
    }

    pub fn has_service_role(&self) -> bool {
        let state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .settings
            .service_key()
            .is_some_and(|key| !key.expose().is_empty())
    }

    pub fn anon_client(&self) -> Result<Arc<Client>, ExternalAuthError> {
        let mut state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(client) = &state.anonymous {
            return Ok(client.clone());
        }
        let url = state.settings.url()?;
        let key = state.settings.anonymous_key()?;
        let client = Arc::new(Client::new(&url, key)?);
        state.anonymous = Some(client.clone());
        Ok(client)
    }

    pub fn service_client(&self) -> Result<Arc<Client>, ExternalAuthError> {
        let mut state = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(client) = &state.service {
            return Ok(client.clone());
        }
        let key = state
            .settings
            .service_key()
            .filter(|key| !key.expose().is_empty())
            .ok_or(ExternalAuthError::MissingConfiguration(
                "SUPABASE_SERVICE_ROLE_KEY",
            ))?;
        let client = Arc::new(Client::new(&state.settings.url()?, key)?);
        state.service = Some(client.clone());
        Ok(client)
    }
}

fn first_env(names: &[&str]) -> Option<String> {
    names.iter().find_map(|name| std::env::var(name).ok())
}

impl Settings {
    fn url(&self) -> Result<String, ExternalAuthError> {
        self.url
            .clone()
            .or_else(|| first_env(&["SUPABASE_URL", "VITE_SUPABASE_URL"]))
            .filter(|value| !value.is_empty())
            .ok_or(ExternalAuthError::MissingConfiguration("SUPABASE_URL"))
    }

    fn anonymous_key(&self) -> Result<SecretValue, ExternalAuthError> {
        self.anon_key
            .clone()
            .or_else(|| {
                first_env(&[
                    "SUPABASE_ANON_KEY",
                    "VITE_SUPABASE_ANON_KEY",
                    "VITE_SUPABASE_PUBLISHABLE_KEY",
                ])
                .map(SecretValue::new)
            })
            .filter(|value| !value.expose().is_empty())
            .ok_or(ExternalAuthError::MissingConfiguration("SUPABASE_ANON_KEY"))
    }

    fn service_key(&self) -> Option<SecretValue> {
        self.service_role_key
            .clone()
            .or_else(|| first_env(&["SUPABASE_SERVICE_ROLE_KEY"]).map(SecretValue::new))
    }
}

/// A server-side client pinned to one Supabase project and one credential.
pub struct Client {
    transport: ServiceClient,
    key: SecretValue,
}

impl Client {
    fn new(base: &str, key: SecretValue) -> Result<Self, ExternalAuthError> {
        let url = Url::parse(base).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&url) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        Ok(Self {
            transport: ServiceClient::new(
                url.as_str(),
                Some((HeaderName::from_static("apikey"), key.expose().to_owned())),
                TIMEOUT,
            )?,
            key,
        })
    }

    /// Build a project HTTP request with an explicit user token where needed.
    /// Without a user token, the selected client's key authorizes the operation.
    pub fn request(
        &self,
        method: Method,
        path: &[&str],
        user_token: Option<&SecretValue>,
    ) -> Result<RequestBuilder, HttpError> {
        let token = user_token.unwrap_or(&self.key);
        let mut auth = HeaderValue::from_str(&format!("Bearer {}", token.expose()))
            .map_err(|_| HttpError::InvalidRequest)?;
        auth.set_sensitive(true);
        Ok(self
            .transport
            .request(method, path)?
            .header(header::AUTHORIZATION, auth))
    }
}

#[derive(Deserialize)]
struct Identity {
    id: String,
    email: Option<Value>,
}

#[async_trait]
impl ExternalAuthProvider for Supabase {
    async fn verify_user_token(
        &self,
        token: &SecretValue,
    ) -> Result<Option<ExternalUser>, ExternalAuthError> {
        if token.expose().is_empty() {
            return Ok(None);
        }
        let client = self.anon_client()?;
        let checked = async {
            let request = client.request(Method::GET, &["auth", "v1", "user"], Some(token))?;
            json::<Identity>(accepted(send(request).await?)?).await
        }
        .await;
        Ok(checked
            .ok()
            .filter(|row| !row.id.is_empty())
            .map(|row| ExternalUser {
                user_id: row.id,
                email: row
                    .email
                    .and_then(|value| value.as_str().map(str::to_owned)),
            }))
    }
}
