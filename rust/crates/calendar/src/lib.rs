//! Google Calendar and Microsoft Graph providers.

mod google;
mod microsoft;

use std::time::Duration;

use chrono::Utc;
use http::{
    HeaderValue, Method,
    header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE},
};
use molecule_api::{
    calendar::{CalendarCredentials, CalendarError, CalendarResult, Result},
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_http::{Incoming, ServiceClient, accepted, json, send};
use reqwest::RequestBuilder;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use url::{Host, Url};

pub use google::{GoogleCalendar, register_secrets as register_google_secrets};
pub use microsoft::{
    DEFAULT_SCOPE as MICROSOFT_DEFAULT_SCOPE, MicrosoftCalendar,
    register_secrets as register_microsoft_secrets,
};
pub use molecule_api::calendar::compute_free_slots;
type HttpResult<T> = std::result::Result<T, HttpError>;

pub struct Options {
    pub api_endpoint: String,
    pub token_endpoint: String,
    pub client_id: Option<String>,
    pub client_secret: Option<SecretValue>,
    pub timeout: Duration,
}

impl Options {
    pub fn google() -> Self {
        Self::defaults(
            "https://www.googleapis.com/calendar/v3",
            "https://oauth2.googleapis.com/token",
            "OAUTH_GOOGLE_CLIENT_ID",
            "OAUTH_GOOGLE_CLIENT_SECRET",
        )
    }

    pub fn microsoft() -> Self {
        Self::defaults(
            "https://graph.microsoft.com/v1.0",
            "https://login.microsoftonline.com/common/oauth2/v2.0/token",
            "OAUTH_MICROSOFT_CLIENT_ID",
            "OAUTH_MICROSOFT_CLIENT_SECRET",
        )
    }

    fn defaults(
        api_endpoint: &str,
        token_endpoint: &str,
        id_name: &str,
        secret_name: &str,
    ) -> Self {
        Self {
            api_endpoint: api_endpoint.to_owned(),
            token_endpoint: token_endpoint.to_owned(),
            client_id: std::env::var(id_name).ok(),
            client_secret: std::env::var(secret_name).ok().map(SecretValue::new),
            timeout: Duration::from_secs(15),
        }
    }
}

enum RefreshFormat {
    Google,
    Microsoft { scope: String },
}

impl RefreshFormat {
    fn key_names(&self) -> (&'static str, &'static str) {
        match self {
            Self::Google => ("OAUTH_GOOGLE_CLIENT_ID", "OAUTH_GOOGLE_CLIENT_SECRET"),
            Self::Microsoft { .. } => {
                ("OAUTH_MICROSOFT_CLIENT_ID", "OAUTH_MICROSOFT_CLIENT_SECRET")
            }
        }
    }
}

struct Client {
    api: ServiceClient,
    token: ServiceClient,
    client_id: Option<String>,
    client_secret: Option<SecretValue>,
    format: RefreshFormat,
}

#[derive(Serialize)]
struct RefreshRequest<'a> {
    client_id: &'a str,
    client_secret: &'a str,
    refresh_token: &'a str,
    grant_type: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    scope: Option<&'a str>,
}

#[derive(Deserialize)]
struct RefreshResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
}

impl Client {
    fn new(options: Options, format: RefreshFormat) -> Result<Self> {
        Ok(Self {
            api: service_client(&options.api_endpoint, options.timeout)?,
            token: service_client(&options.token_endpoint, options.timeout)?,
            client_id: options.client_id,
            client_secret: options.client_secret,
            format,
        })
    }

    async fn refresh(&self, old: &CalendarCredentials) -> Result<CalendarCredentials> {
        let (id_name, secret_name) = self.format.key_names();
        let client_id = self
            .client_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or(CalendarError::MissingOAuthClient(id_name))?;
        let client_secret = self
            .client_secret
            .as_ref()
            .map(SecretValue::expose)
            .filter(|secret| !secret.is_empty())
            .ok_or(CalendarError::MissingOAuthClient(secret_name))?;
        let scope = match &self.format {
            RefreshFormat::Google => None,
            RefreshFormat::Microsoft { scope } => Some(scope.as_str()),
        };
        let fields = RefreshRequest {
            client_id,
            client_secret,
            refresh_token: old.refresh_token.expose(),
            grant_type: "refresh_token",
            scope,
        };
        let body = serde_urlencoded::to_string(&fields)
            .map_err(|_| CalendarError::Refresh(HttpError::InvalidRequest))?;
        let request = self
            .token
            .request(Method::POST, &[])
            .map_err(CalendarError::Refresh)?
            .header(ACCEPT, "application/json")
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body);
        let response = send(request)
            .await
            .and_then(accepted)
            .map_err(CalendarError::Refresh)?;
        let reply: RefreshResponse = json(response).await.map_err(CalendarError::Refresh)?;
        authorization(&reply.access_token)
            .map_err(|_| CalendarError::Refresh(HttpError::InvalidResponse))?;
        let expires_at = reply
            .expires_in
            .map(|seconds| {
                seconds
                    .checked_mul(1000)
                    .and_then(|duration| Utc::now().timestamp_millis().checked_add(duration))
                    .ok_or(CalendarError::Refresh(HttpError::InvalidResponse))
            })
            .transpose()?;

        let refresh_token = match (&self.format, reply.refresh_token) {
            (RefreshFormat::Microsoft { .. }, Some(rotated)) if !rotated.is_empty() => {
                SecretValue::new(rotated)
            }
            _ => old.refresh_token.clone(),
        };
        Ok(CalendarCredentials {
            access_token: SecretValue::new(reply.access_token),
            refresh_token,
            expires_at,
        })
    }

    async fn response(
        &self,
        credentials: &CalendarCredentials,
        request: impl Fn() -> HttpResult<RequestBuilder>,
    ) -> Result<CalendarResult<Incoming>> {
        let refreshed = if credentials
            .expires_at
            .is_some_and(|expiry| expiry <= Utc::now().timestamp_millis())
        {
            Some(self.refresh(credentials).await?)
        } else {
            None
        };
        let active = refreshed.as_ref().unwrap_or(credentials);
        let first = self.authorized(request()?, &active.access_token).await;
        let (data, credentials) = match first {
            Err(HttpError::Rejected(401)) if refreshed.is_none() => {
                let active = self.refresh(credentials).await?;
                let response = self.authorized(request()?, &active.access_token).await?;
                (response, Some(active))
            }
            result => (result?, refreshed),
        };
        Ok(CalendarResult { data, credentials })
    }

    async fn json<T: DeserializeOwned>(
        &self,
        credentials: &CalendarCredentials,
        request: impl Fn() -> HttpResult<RequestBuilder>,
    ) -> Result<CalendarResult<T>> {
        let CalendarResult { data, credentials } = self.response(credentials, request).await?;
        Ok(CalendarResult {
            data: json(data).await?,
            credentials,
        })
    }

    async fn authorized(
        &self,
        request: RequestBuilder,
        token: &SecretValue,
    ) -> HttpResult<Incoming> {
        let request = request
            .header(ACCEPT, "application/json")
            .header(AUTHORIZATION, authorization(token.expose())?);
        accepted(send(request).await?)
    }
}

fn authorization(token: &str) -> HttpResult<HeaderValue> {
    if token.is_empty() || token.bytes().any(|byte| byte.is_ascii_whitespace()) {
        return Err(HttpError::InvalidRequest);
    }
    let mut header =
        HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| HttpError::InvalidRequest)?;
    header.set_sensitive(true);
    Ok(header)
}

fn service_client(endpoint: &str, timeout: Duration) -> HttpResult<ServiceClient> {
    let url = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
    let is_loopback = match url.host() {
        Some(Host::Domain("localhost")) => true,
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };
    if url.scheme() != "https" && !(url.scheme() == "http" && is_loopback) {
        return Err(HttpError::InvalidConfiguration);
    }
    ServiceClient::new(endpoint, None, timeout)
}
