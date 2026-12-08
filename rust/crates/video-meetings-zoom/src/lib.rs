//! Scheduled meeting lifecycle over the Zoom REST API.

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use http::{Method, header};
use molecule_api::{
    http::HttpError,
    video_meetings::{
        CreateMeeting, ListMeetings, ListType, Meeting, MeetingPage, MeetingType, UpdateMeeting,
        VideoMeetingsProvider,
    },
};
use molecule_api_http::{
    Incoming, ServiceClient, accepted, hosted_services::secure_services_endpoint, json, send,
};
use serde::Deserialize;
use tokio::sync::Mutex;
use url::Url;
use zeroize::Zeroizing;

mod wire;
use wire::{MeetingResponse, WirePayload};

pub struct Config {
    pub api_url: String,
    pub oauth_url: String,
    pub timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            api_url: "https://api.zoom.us/v2".into(),
            oauth_url: "https://zoom.us/oauth/token".into(),
            timeout: Duration::from_secs(15),
        }
    }
}

pub struct AccountCredentials {
    pub account_id: String,
    pub client_id: String,
    pub client_secret: Zeroizing<String>,
}

impl AccountCredentials {
    pub fn from_env() -> Result<Self, HttpError> {
        let read = |name| std::env::var(name).map_err(|_| HttpError::InvalidConfiguration);
        Ok(Self {
            account_id: read("ZOOM_ACCOUNT_ID")?,
            client_id: read("ZOOM_CLIENT_ID")?,
            client_secret: Zeroizing::new(read("ZOOM_CLIENT_SECRET")?),
        })
    }
}

pub enum Credentials {
    Account(AccountCredentials),
    Resolver(Arc<dyn AccessTokenResolver>),
}

#[async_trait]
pub trait AccessTokenResolver: Send + Sync {
    async fn access_token(&self) -> Result<Zeroizing<String>, HttpError>;
}

pub struct Zoom {
    api: ServiceClient,
    token: TokenSource,
}

impl Zoom {
    pub fn new(config: Config, credentials: Credentials) -> Result<Self, HttpError> {
        let api = service(&config.api_url, None, config.timeout)?;
        let token = match credentials {
            Credentials::Account(credentials) => {
                if credentials.account_id.is_empty()
                    || credentials.client_id.is_empty()
                    || credentials.client_secret.is_empty()
                {
                    return Err(HttpError::InvalidConfiguration);
                }
                let basic = Zeroizing::new(format!(
                    "{}:{}",
                    credentials.client_id,
                    credentials.client_secret.as_str()
                ));
                let header = (
                    header::AUTHORIZATION,
                    format!("Basic {}", STANDARD.encode(basic.as_bytes())),
                );
                TokenSource::Account {
                    service: service(&config.oauth_url, Some(header), config.timeout)?,
                    account_id: credentials.account_id,
                    cached: Mutex::new(None),
                }
            }
            Credentials::Resolver(resolver) => TokenSource::Resolver(resolver),
        };
        Ok(Self { api, token })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        Self::new(
            Config::default(),
            Credentials::Account(AccountCredentials::from_env()?),
        )
    }

    async fn send_api(
        &self,
        method: Method,
        path: &[&str],
        body: Option<WirePayload<'_>>,
        query: &[(&str, &str)],
    ) -> Result<Incoming, HttpError> {
        let token = self.token.resolve().await?;
        let mut request = self.api.request(method, path)?.bearer_auth(token.as_str());
        if !query.is_empty() {
            request = request.query(query);
        }
        if let Some(payload) = body {
            request = request.json(&payload);
        }
        accepted(send(request).await?)
    }
}

#[async_trait]
impl VideoMeetingsProvider for Zoom {
    async fn create_meeting(
        &self,
        options: CreateMeeting,
        user_id: Option<&str>,
    ) -> Result<Meeting, HttpError> {
        let kind = match options.kind {
            Some(MeetingType::Instant) => 1,
            Some(MeetingType::Scheduled) => 2,
            Some(MeetingType::Recurring) => 8,
            None if options.fields.start_time.is_some() => 2,
            None => 1,
        };
        let payload = WirePayload::new(Some(&options.topic), &options.fields, Some(kind));
        let incoming = self
            .send_api(
                Method::POST,
                &["users", user_id.unwrap_or("me"), "meetings"],
                Some(payload),
                &[],
            )
            .await?;
        Ok(json::<MeetingResponse>(incoming).await?.normalize())
    }

    async fn get_meeting(&self, meeting_id: &str) -> Result<Option<Meeting>, HttpError> {
        let response = self
            .send_api(Method::GET, &["meetings", meeting_id], None, &[])
            .await;
        match response {
            Ok(response) => Ok(Some(json::<MeetingResponse>(response).await?.normalize())),
            Err(HttpError::Rejected(404)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn update_meeting(
        &self,
        meeting_id: &str,
        patch: UpdateMeeting,
    ) -> Result<Meeting, HttpError> {
        let payload = WirePayload::new(patch.topic.as_deref(), &patch.fields, None);
        self.send_api(Method::PATCH, &["meetings", meeting_id], Some(payload), &[])
            .await?;
        self.get_meeting(meeting_id)
            .await?
            .ok_or(HttpError::Rejected(404))
    }

    async fn delete_meeting(&self, meeting_id: &str) -> Result<(), HttpError> {
        match self
            .send_api(Method::DELETE, &["meetings", meeting_id], None, &[])
            .await
        {
            Ok(_) | Err(HttpError::Rejected(404)) => Ok(()),
            Err(error) => Err(error),
        }
    }

    async fn list_meetings(
        &self,
        user_id: &str,
        options: ListMeetings,
    ) -> Result<MeetingPage, HttpError> {
        let kind = match options.kind.unwrap_or_default() {
            ListType::Live | ListType::Instant => "live",
            ListType::Upcoming => "upcoming",
            ListType::Recurring | ListType::Scheduled => "scheduled",
        };
        let mut query = vec![("type", kind)];
        let page_size = options.page_size.map(|size| size.to_string());
        if let Some(size) = &page_size {
            query.push(("page_size", size));
        }
        if let Some(token) = &options.page_token {
            query.push(("next_page_token", token));
        }
        let response = self
            .send_api(Method::GET, &["users", user_id, "meetings"], None, &query)
            .await?;
        let page: ListResponse = json(response).await?;
        Ok(MeetingPage {
            meetings: page
                .meetings
                .unwrap_or_default()
                .into_iter()
                .map(MeetingResponse::normalize)
                .collect(),
            next_page_token: page.next_page_token.filter(|token| !token.is_empty()),
        })
    }
}

#[derive(Deserialize)]
struct ListResponse {
    meetings: Option<Vec<MeetingResponse>>,
    next_page_token: Option<String>,
}

enum TokenSource {
    Account {
        service: ServiceClient,
        account_id: String,
        cached: Mutex<Option<CachedToken>>,
    },
    Resolver(Arc<dyn AccessTokenResolver>),
}

struct CachedToken {
    token: Zeroizing<String>,
    expires: Instant,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: Option<u64>,
}

impl TokenSource {
    async fn resolve(&self) -> Result<Zeroizing<String>, HttpError> {
        let (service, account_id, cached) = match self {
            Self::Account {
                service,
                account_id,
                cached,
            } => (service, account_id, cached),
            Self::Resolver(resolver) => return resolver.access_token().await,
        };
        let mut cached = cached.lock().await;
        if let Some(token) = cached
            .as_ref()
            .filter(|token| Instant::now() < token.expires)
        {
            return Ok(token.token.clone());
        }
        let request = service
            .request(Method::POST, &[])?
            .query(&[
                ("grant_type", "account_credentials"),
                ("account_id", account_id.as_str()),
            ])
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
        let response: TokenResponse = json(accepted(send(request).await?)?).await?;
        if response.access_token.is_empty() {
            return Err(HttpError::InvalidResponse);
        }
        let token = Zeroizing::new(response.access_token);
        let now = Instant::now();
        let lifetime = Duration::from_secs(response.expires_in.unwrap_or(3300).saturating_sub(60));
        *cached = Some(CachedToken {
            token: token.clone(),
            expires: now.checked_add(lifetime).unwrap_or(now),
        });
        Ok(token)
    }
}

fn service(
    input: &str,
    auth: Option<(header::HeaderName, String)>,
    timeout: Duration,
) -> Result<ServiceClient, HttpError> {
    let url = Url::parse(input).map_err(|_| HttpError::InvalidConfiguration)?;
    if !secure_services_endpoint(&url) {
        return Err(HttpError::InvalidConfiguration);
    }
    ServiceClient::new(url.as_str(), auth, timeout)
}
