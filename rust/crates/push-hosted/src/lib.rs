//! Push notifications signed by the project's Molecule Services gateway and Firebase Cloud Messaging (FCM HTTP v1).

pub mod fcm;

pub use fcm::{
    DEFAULT_FCM_BASE_URL, DEFAULT_TOKEN_URI, FCM_SCOPE, FcmConfig, FcmProvider, FcmPushError,
    FcmServiceAccount, build_fcm_message, build_service_account_jwt,
    register_secrets as register_fcm_secrets, secret_definitions as fcm_secret_definitions,
};

use std::{fmt, time::Duration};

use async_trait::async_trait;
use futures_util::future::join_all;
use molecule_api::{
    http::{HttpError, ServiceError},
    push::{
        BatchEntry, Notification, PushError, PushProvider, SendOptions, SendResult, Subscription,
        VapidConfig, VapidKeys,
    },
    secrets::Definitions,
};
pub use molecule_api_http::hosted_services::DEFAULT_SERVICES_URL;
use molecule_api_http::hosted_services::{GatewayConfig, HostedClient, project_key_definition};
use serde::{Deserialize, Serialize};
use tokio::sync::OnceCell;
use url::Url;

const SERVICE: &str = "push";
const MISSING_KEY: &str = "hostedServices.error.tokenInvalid";
const INVALID_INPUT: &str = "hostedServices.error.invalidInput";
const OVERSIZED: &str = "hostedServices.error.inputTooLarge";
const MAX_RESPONSE_BYTES: usize = 16 * 1024;

pub const MAX_PAYLOAD_CHARS: usize = 3072;
pub const MAX_KEY_CHARS: usize = 512;
pub const MAX_ENDPOINT_CHARS: usize = 2048;

pub struct HostedPush {
    client: HostedClient,
    public_key: OnceCell<String>,
}

pub struct Config {
    pub services_url: String,
    pub timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            services_url: DEFAULT_SERVICES_URL.to_owned(),
            timeout: Duration::from_secs(15),
        }
    }
}

pub enum Error {
    Gateway(ServiceError),
    Delivery(SendResult),
}

impl Error {
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Delivery(result) => Some(result.status_code),
            Self::Gateway(ServiceError {
                kind: HttpError::Rejected(status),
                ..
            }) => Some(*status),
            Self::Gateway(_) => None,
        }
    }

    pub fn error_key(&self) -> Option<&str> {
        match self {
            Self::Gateway(error) => error.error_key.as_deref(),
            Self::Delivery(_) => None,
        }
    }

    pub fn retry_after_seconds(&self) -> Option<u64> {
        match self {
            Self::Gateway(error) => error.retry_after_seconds,
            Self::Delivery(_) => None,
        }
    }
}

impl fmt::Debug for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, formatter)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Gateway(error) => error.fmt(formatter),
            Self::Delivery(result) => write!(
                formatter,
                "push service rejected notification ({})",
                result.status_code
            ),
        }
    }
}

impl std::error::Error for Error {}

impl From<Error> for PushError {
    fn from(error: Error) -> Self {
        match error {
            Error::Delivery(result) => Self::Rejected(result.status_code),
            Error::Gateway(error) => match error.kind {
                HttpError::Rejected(status) => Self::Rejected(status),
                HttpError::InvalidRequest | HttpError::InvalidConfiguration => Self::InvalidInput,
                _ => Self::Unavailable,
            },
        }
    }
}

impl HostedPush {
    pub fn new(project_key: Option<&str>, config: Config) -> Result<Self, HttpError> {
        let client = HostedClient::new(
            project_key,
            GatewayConfig {
                services_url: config.services_url,
                timeout: config.timeout,
            },
        )?;
        Ok(Self {
            client,
            public_key: OnceCell::new(),
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let mut config = Config::default();
        if let Ok(url) = std::env::var("MOLECULE_SERVICES_URL") {
            config.services_url = url;
        }
        Self::new(std::env::var("MOLECULE_API_KEY").ok().as_deref(), config)
    }

    pub const fn name(&self) -> &'static str {
        "molecule"
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(project_key_definition());
    }

    pub async fn send_hosted(
        &self,
        subscription: &Subscription,
        payload: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, Error> {
        validate(subscription, payload)?;
        let body = Delivery {
            subscription,
            payload,
            options,
        };
        let result: WireResult = self
            .client
            .post_with_limit(SERVICE, "send", &body, MISSING_KEY, MAX_RESPONSE_BYTES)
            .await
            .map_err(Error::Gateway)?;
        let result = SendResult {
            status_code: result.status_code,
            headers: result.headers,
            body: result.body,
        };
        if (200..=299).contains(&result.status_code) {
            Ok(result)
        } else {
            Err(Error::Delivery(result))
        }
    }

    pub async fn fetch_hosted_key(&self) -> Result<&str, Error> {
        self.public_key
            .get_or_try_init(|| async {
                let response: PublicKey = self
                    .client
                    .post_with_limit(
                        SERVICE,
                        "vapid-key",
                        &serde_json::json!({}),
                        MISSING_KEY,
                        MAX_RESPONSE_BYTES,
                    )
                    .await
                    .map_err(Error::Gateway)?;
                if response.public_key.is_empty() {
                    return Err(Error::Gateway(HttpError::InvalidResponse.into()));
                }
                Ok(response.public_key)
            })
            .await
            .map(String::as_str)
    }
}

#[async_trait]
impl PushProvider for HostedPush {
    fn configure(&self, _: Option<VapidConfig>) -> Result<(), PushError> {
        Ok(())
    }

    fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError> {
        Err(PushError::Unsupported)
    }

    fn public_key(&self) -> Option<String> {
        self.public_key.get().cloned()
    }

    async fn fetch_public_key(&self) -> Result<Option<String>, PushError> {
        Ok(Some(self.fetch_hosted_key().await?.to_owned()))
    }

    async fn send(
        &self,
        subscription: &Subscription,
        payload: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError> {
        Ok(self.send_hosted(subscription, payload, options).await?)
    }

    async fn send_many<'a>(
        &self,
        subscriptions: &'a [Subscription],
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Vec<BatchEntry<'a>> {
        let mut results = Vec::with_capacity(subscriptions.len());
        for batch in subscriptions.chunks(16) {
            let mut sends = Vec::with_capacity(batch.len());
            for subscription in batch {
                sends.push(async move {
                    BatchEntry {
                        subscription,
                        outcome: self.send(subscription, notification, options).await,
                    }
                });
            }
            results.extend(join_all(sends).await);
        }
        results
    }
}

#[derive(Serialize)]
struct Delivery<'a> {
    subscription: &'a Subscription,
    payload: &'a Notification,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<&'a SendOptions>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublicKey {
    public_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireResult {
    status_code: u16,
    #[serde(default)]
    headers: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    body: String,
}

fn validate(subscription: &Subscription, payload: &Notification) -> Result<(), Error> {
    if subscription.endpoint.is_empty()
        || subscription.keys.p256dh.is_empty()
        || subscription.keys.auth.is_empty()
        || payload.title.is_empty()
    {
        return Err(Error::Gateway(ServiceError::refused(
            400,
            Some(INVALID_INPUT),
        )));
    }
    let length = |s: &str| s.encode_utf16().count();
    if length(&subscription.endpoint) > MAX_ENDPOINT_CHARS
        || length(&subscription.keys.p256dh) > MAX_KEY_CHARS
        || length(&subscription.keys.auth) > MAX_KEY_CHARS
    {
        return Err(Error::Gateway(ServiceError::refused(413, Some(OVERSIZED))));
    }
    let endpoint = Url::parse(&subscription.endpoint)
        .map_err(|_| Error::Gateway(ServiceError::refused(400, Some(INVALID_INPUT))))?;
    if endpoint.scheme() != "https"
        || endpoint.host().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.fragment().is_some()
    {
        return Err(Error::Gateway(ServiceError::refused(
            400,
            Some(INVALID_INPUT),
        )));
    }
    let json = serde_json::to_string(payload)
        .map_err(|_| Error::Gateway(ServiceError::refused(400, Some(INVALID_INPUT))))?;
    if length(&json) > MAX_PAYLOAD_CHARS {
        return Err(Error::Gateway(ServiceError::refused(413, Some(OVERSIZED))));
    }
    Ok(())
}
