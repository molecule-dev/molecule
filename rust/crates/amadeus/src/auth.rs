use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use http::{HeaderValue, Method, StatusCode, header};
use molecule_api::{
    http::HttpError,
    secrets::{Definition, Definitions, SecretValue},
    travel::TravelError,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::{Deserialize, de::DeserializeOwned};
use tokio::sync::Mutex;
use url::{Url, form_urlencoded};

const SANDBOX: &str = "https://test.api.amadeus.com";
const PRODUCTION: &str = "https://api.amadeus.com";

pub const AMADEUS_CLIENT_ID_KEY: &str = "AMADEUS_CLIENT_ID";
pub const AMADEUS_CLIENT_SECRET_KEY: &str = "AMADEUS_CLIENT_SECRET";

pub fn secret_definitions() -> Vec<Definition> {
    let mut id = Definition::required(
        AMADEUS_CLIENT_ID_KEY,
        "Amadeus API key — Create an app in Amadeus for Developers (Self-Service) and copy the API Key.",
    );
    id.help_url = Some("https://developers.amadeus.com/my-apps".to_owned());

    let mut secret = Definition::required(
        AMADEUS_CLIENT_SECRET_KEY,
        "Amadeus API secret — Copy the API Secret from your Amadeus app page.",
    );
    secret.help_url = Some("https://developers.amadeus.com/my-apps".to_owned());

    vec![id, secret]
}

pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many(secret_definitions());
}

pub struct AmadeusConfig {
    pub client_id: Option<SecretValue>,
    pub client_secret: Option<SecretValue>,
    pub production: bool,
    pub base_url: Option<String>,
    pub timeout: Duration,
    pub token_skew: Duration,
}

impl Default for AmadeusConfig {
    fn default() -> Self {
        Self {
            client_id: None,
            client_secret: None,
            production: false,
            base_url: None,
            timeout: Duration::from_secs(15),
            token_skew: Duration::from_secs(30),
        }
    }
}

impl AmadeusConfig {
    pub fn from_environment() -> Self {
        let variables = |key| std::env::var(key).ok().filter(|value| !value.is_empty());
        Self {
            client_id: variables("AMADEUS_CLIENT_ID").map(SecretValue::new),
            client_secret: variables("AMADEUS_CLIENT_SECRET").map(SecretValue::new),
            production: variables("AMADEUS_USE_PRODUCTION").as_deref() == Some("true"),
            base_url: variables("AMADEUS_BASE_URL"),
            ..Self::default()
        }
    }
}

struct Cached {
    header: HeaderValue,
    expires_at: Instant,
}

struct Credentials {
    id: SecretValue,
    secret: SecretValue,
}

/// An endpoint-pinned session that caches one access token for its credentials.
pub struct AmadeusGateway {
    client: ServiceClient,
    credentials: Option<Credentials>,
    cache: Mutex<Option<Cached>>,
    token_skew: Duration,
}

impl AmadeusGateway {
    pub fn new(config: AmadeusConfig) -> Result<Self, TravelError> {
        let endpoint = config
            .base_url
            .as_deref()
            .filter(|url| !url.is_empty())
            .unwrap_or(if config.production {
                PRODUCTION
            } else {
                SANDBOX
            });
        let endpoint = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let credentials = config
            .client_id
            .zip(config.client_secret)
            .filter(|(id, secret)| !id.expose().is_empty() && !secret.expose().is_empty())
            .map(|(id, secret)| Credentials { id, secret });
        Ok(Self {
            client: ServiceClient::new(endpoint.as_str(), None, config.timeout)?,
            credentials,
            cache: Mutex::new(None),
            token_skew: config.token_skew,
        })
    }

    pub(crate) async fn authorization(&self) -> Result<HeaderValue, TravelError> {
        let credentials = self
            .credentials
            .as_ref()
            .ok_or(TravelError::MissingCredentials)?;
        let mut cache = self.cache.lock().await;
        if let Some(token) = cache
            .as_ref()
            .filter(|token| token.expires_at > Instant::now())
        {
            return Ok(token.header.clone());
        }
        let body: String = form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "client_credentials")
            .append_pair("client_id", credentials.id.expose())
            .append_pair("client_secret", credentials.secret.expose())
            .finish();
        let requested = Instant::now();
        let request = self
            .client
            .request(Method::POST, &["v1", "security", "oauth2", "token"])?
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .header(header::ACCEPT, "application/json")
            .body(body);
        let response = send(request)
            .await
            .map_err(|_| TravelError::TokenMintFailed(None))?;
        if response.status() == StatusCode::TOO_MANY_REQUESTS {
            return Err(rate_limit(response.headers().get(header::RETRY_AFTER)));
        }
        let response = accepted(response).map_err(|error| match error {
            HttpError::Rejected(status) => TravelError::TokenMintFailed(Some(status)),
            _ => TravelError::TokenMintFailed(None),
        })?;
        let token: Token = json(response)
            .await
            .map_err(|_| TravelError::TokenMintFailed(None))?;
        if token
            .errors
            .as_ref()
            .is_some_and(|errors| !errors.is_empty())
        {
            return Err(TravelError::TokenMintFailed(None));
        }
        let access_token = token
            .access_token
            .filter(|value| !value.is_empty())
            .ok_or(TravelError::TokenMintFailed(None))?;
        let expires_in = token.expires_in.ok_or(TravelError::TokenMintFailed(None))?;
        let mut authorization = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|_| TravelError::TokenMintFailed(None))?;
        authorization.set_sensitive(true);
        let usable = Duration::from_secs(expires_in).saturating_sub(self.token_skew);
        let expires_at = requested
            .checked_add(usable)
            .ok_or(TravelError::TokenMintFailed(None))?;
        *cache = Some(Cached {
            header: authorization.clone(),
            expires_at,
        });
        Ok(authorization)
    }

    pub(crate) async fn request<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, String)],
        body: Option<Vec<u8>>,
    ) -> Result<T, TravelError> {
        let method = if body.is_some() {
            Method::POST
        } else {
            Method::GET
        };
        let authorization = self.authorization().await?;
        let request = self
            .client
            .request(method, path)?
            .header(header::AUTHORIZATION, authorization)
            .header(header::ACCEPT, "application/json")
            .query(query);
        let request = if let Some(body) = body {
            request
                .header(header::CONTENT_TYPE, "application/vnd.amadeus+json")
                .body(body)
        } else {
            request
        };
        let response = send(request).await?;
        if response.status() == StatusCode::TOO_MANY_REQUESTS {
            return Err(rate_limit(response.headers().get(header::RETRY_AFTER)));
        }
        Ok(json(accepted(response)?).await?)
    }
}

#[derive(Deserialize)]
pub(crate) struct AmadeusErrorItem {
    pub status: Option<u16>,
}

#[derive(Deserialize)]
struct Token {
    access_token: Option<String>,
    expires_in: Option<u64>,
    errors: Option<Vec<AmadeusErrorItem>>,
}

fn rate_limit(value: Option<&HeaderValue>) -> TravelError {
    let seconds = value.and_then(|value| value.to_str().ok()).and_then(|raw| {
        let text = raw.trim();
        if let Ok(value) = text.parse::<f64>() {
            return (value.is_finite() && value >= 0.0).then(|| value.floor() as u64);
        }
        let end = DateTime::parse_from_rfc2822(text).ok()?.with_timezone(&Utc);
        Some(
            u64::try_from((end - Utc::now()).num_milliseconds())
                .unwrap_or(0)
                .div_ceil(1000),
        )
    });
    TravelError::RateLimited {
        retry_after_seconds: seconds,
    }
}
