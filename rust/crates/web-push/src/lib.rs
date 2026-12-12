//! VAPID-authenticated and RFC 8291 encrypted Web Push delivery.

use std::{
    collections::HashSet,
    sync::{Arc, RwLock},
    time::Duration,
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use futures_util::future::join_all;
use http::{Request, header};
use molecule_api::{
    http::{HttpClient, HttpError, RedirectMode},
    push::{
        BatchEntry, Notification, PushError, PushProvider, SendOptions, SendResult, Subscription,
        Urgency, VapidConfig, VapidKeys,
    },
};
use molecule_api_http::{Fetch, ai_transport::secure_endpoint};
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use rand::rngs::OsRng;
use serde_json::json;
use url::Url;

const DEFAULT_TTL: u32 = 4 * 7 * 24 * 60 * 60;
const MAX_PLAINTEXT: usize = 3993;
const BATCH_CONCURRENCY: usize = 16;

#[derive(Default)]
pub struct EndpointPolicy {
    extra: HashSet<String>,
}

impl EndpointPolicy {
    /// Allow a trusted HTTPS origin, or an explicit loopback origin for development.
    pub fn allow_origin(mut self, origin: &str) -> Result<Self, PushError> {
        let origin = endpoint(origin)?;
        if origin.path() != "/" || origin.query().is_some() {
            return Err(PushError::InvalidInput);
        }
        self.extra.insert(origin.origin().ascii_serialization());
        Ok(self)
    }

    fn permits(&self, endpoint: &Url) -> bool {
        let known = endpoint.scheme() == "https"
            && endpoint.port().is_none()
            && endpoint.host_str().is_some_and(|host| {
                matches!(
                    host,
                    "fcm.googleapis.com"
                        | "android.googleapis.com"
                        | "updates.push.services.mozilla.com"
                        | "push.services.mozilla.com"
                        | "web.push.apple.com"
                        | "notify.windows.com"
                ) || host.ends_with(".notify.windows.com")
            });
        known
            || self
                .extra
                .contains(&endpoint.origin().ascii_serialization())
    }
}

pub struct WebPush {
    client: Arc<dyn HttpClient>,
    endpoints: EndpointPolicy,
    credentials: RwLock<Option<Arc<Vapid>>>,
}

struct Vapid {
    subject: String,
    public: String,
    private: SigningKey,
}

impl Vapid {
    fn from_config(config: VapidConfig) -> Result<Self, PushError> {
        let subject = parse_subject(&config.email)?;
        let public = decode_key(&config.public_key, 65)?;
        let private = decode_key(&config.private_key, 32)?;
        let private = SigningKey::from_slice(&private).map_err(|_| PushError::InvalidInput)?;
        if private.verifying_key().to_encoded_point(false).as_bytes() != public {
            return Err(PushError::InvalidInput);
        }
        Ok(Self {
            subject,
            public: config.public_key,
            private,
        })
    }

    fn authorization(&self, endpoint: &Url) -> Result<String, PushError> {
        let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = json!({
            "aud": endpoint.origin().ascii_serialization(),
            "exp": Utc::now().timestamp() + 12 * 60 * 60,
            "sub": self.subject,
        });
        let claims = serde_json::to_vec(&claims).map_err(|_| PushError::InvalidInput)?;
        let signing_input = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims));
        let signature: Signature = self.private.sign(signing_input.as_bytes());
        Ok(format!(
            "vapid t={signing_input}.{}, k={}",
            URL_SAFE_NO_PAD.encode(signature.to_bytes()),
            self.public
        ))
    }
}

impl WebPush {
    pub fn new(endpoints: EndpointPolicy, timeout: Duration) -> Result<Self, PushError> {
        let client = Arc::new(Fetch::new(timeout).map_err(transport)?);
        Ok(Self {
            client,
            endpoints,
            credentials: RwLock::default(),
        })
    }

    fn credentials(&self) -> Result<Arc<Vapid>, PushError> {
        if let Some(config) = self.credentials.read().expect("VAPID state").clone() {
            return Ok(config);
        }
        self.configure(None)?;
        self.credentials
            .read()
            .expect("VAPID state")
            .clone()
            .ok_or(PushError::Unavailable)
    }
}

#[async_trait]
impl PushProvider for WebPush {
    fn configure(&self, config: Option<VapidConfig>) -> Result<(), PushError> {
        let from_env = config.is_none();
        let config = config.map_or_else(environment_config, Ok)?;
        let vapid = Arc::new(Vapid::from_config(config)?);
        let mut credentials = self.credentials.write().expect("VAPID state");
        if !from_env || credentials.is_none() {
            *credentials = Some(vapid);
        }
        Ok(())
    }

    fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError> {
        let private = SigningKey::random(&mut OsRng);
        Ok(VapidKeys {
            public_key: URL_SAFE_NO_PAD.encode(private.verifying_key().to_encoded_point(false)),
            private_key: URL_SAFE_NO_PAD.encode(private.to_bytes()),
        })
    }

    fn public_key(&self) -> Option<String> {
        self.credentials
            .read()
            .expect("VAPID state")
            .as_ref()
            .map(|vapid| vapid.public.clone())
            .or_else(|| {
                std::env::var("VAPID_PUBLIC_KEY")
                    .ok()
                    .filter(|key| decode_key(key, 65).is_ok())
            })
    }

    async fn send(
        &self,
        subscription: &Subscription,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError> {
        let endpoint = endpoint(&subscription.endpoint)?;
        if !self.endpoints.permits(&endpoint) {
            return Err(PushError::InvalidInput);
        }
        let default = SendOptions::default();
        let options = options.unwrap_or(&default);
        let topic = options.topic.as_deref();
        if topic.is_some_and(|topic| {
            topic.is_empty()
                || topic.len() > 32
                || !topic
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        }) {
            return Err(PushError::InvalidInput);
        }
        let public = decode_key(&subscription.keys.p256dh, 65)?;
        let secret = decode_key(&subscription.keys.auth, 16)?;
        let plaintext = serde_json::to_vec(notification).map_err(|_| PushError::InvalidInput)?;
        if plaintext.len() > MAX_PLAINTEXT {
            return Err(PushError::InvalidInput);
        }
        let credentials = self.credentials()?;
        let encrypted =
            ece::encrypt(&public, &secret, &plaintext).map_err(|_| PushError::InvalidInput)?;
        let mut authorization: header::HeaderValue = credentials
            .authorization(&endpoint)?
            .parse()
            .map_err(|_| PushError::InvalidInput)?;
        authorization.set_sensitive(true);
        let mut request = Request::post(endpoint.as_str())
            .extension(RedirectMode::Manual)
            .header(header::AUTHORIZATION, authorization)
            .header(header::CONTENT_ENCODING, "aes128gcm")
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header("ttl", options.ttl.unwrap_or(DEFAULT_TTL))
            .header(
                "urgency",
                urgency(options.urgency.unwrap_or(Urgency::Normal)),
            );
        if let Some(topic) = topic {
            request = request.header("topic", topic);
        }
        let request = request
            .body(encrypted)
            .map_err(|_| PushError::InvalidInput)?;
        let response = self
            .client
            .request(request, None)
            .await
            .map_err(transport)?;
        let (parts, body) = response.into_parts();
        Ok(SendResult {
            status_code: parts.status.as_u16(),
            headers: parts
                .headers
                .iter()
                .filter_map(|(key, value)| {
                    value
                        .to_str()
                        .ok()
                        .map(|value| (key.as_str().to_owned(), value.to_owned()))
                })
                .collect(),
            body: String::from_utf8_lossy(&body).into_owned(),
        })
    }

    async fn send_many<'a>(
        &self,
        subscriptions: &'a [Subscription],
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Vec<BatchEntry<'a>> {
        let mut results = Vec::with_capacity(subscriptions.len());
        for batch in subscriptions.chunks(BATCH_CONCURRENCY) {
            let mut pending = Vec::with_capacity(batch.len());
            for subscription in batch {
                pending.push(async move {
                    BatchEntry {
                        subscription,
                        outcome: self.send(subscription, notification, options).await,
                    }
                });
            }
            results.extend(join_all(pending).await);
        }
        results
    }
}

fn environment_config() -> Result<VapidConfig, PushError> {
    let get = |key| {
        std::env::var(key)
            .ok()
            .filter(|value| !value.trim().is_empty())
            .ok_or(PushError::Unavailable)
    };
    Ok(VapidConfig {
        email: get("VAPID_EMAIL")?,
        public_key: get("VAPID_PUBLIC_KEY")?,
        private_key: get("VAPID_PRIVATE_KEY")?,
    })
}

fn parse_subject(input: &str) -> Result<String, PushError> {
    let value = input.trim();
    if value.starts_with("https:") {
        return endpoint(value).map(|_| value.to_owned());
    }
    let email = value.strip_prefix("mailto:").unwrap_or(value);
    let (name, domain) = email.split_once('@').ok_or(PushError::InvalidInput)?;
    if name.is_empty()
        || domain.is_empty()
        || email.len() > 320
        || email
            .bytes()
            .any(|byte| byte.is_ascii_whitespace() || matches!(byte, b'?' | b'#' | b':'))
        || domain.contains('@')
    {
        return Err(PushError::InvalidInput);
    }
    Ok(format!("mailto:{email}"))
}

fn decode_key(input: &str, size: usize) -> Result<Vec<u8>, PushError> {
    if base64::encoded_len(size, false) != Some(input.len()) {
        return Err(PushError::InvalidInput);
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(input)
        .map_err(|_| PushError::InvalidInput)?;
    if bytes.len() != size {
        return Err(PushError::InvalidInput);
    }
    Ok(bytes)
}

fn endpoint(input: &str) -> Result<Url, PushError> {
    if input.len() > 8192 || input.bytes().any(|byte| byte.is_ascii_control()) {
        return Err(PushError::InvalidInput);
    }
    let url = Url::parse(input).map_err(|_| PushError::InvalidInput)?;
    if !secure_endpoint(&url)
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(PushError::InvalidInput);
    }
    Ok(url)
}

fn urgency(value: Urgency) -> &'static str {
    match value {
        Urgency::VeryLow => "very-low",
        Urgency::Low => "low",
        Urgency::Normal => "normal",
        Urgency::High => "high",
    }
}

fn transport(error: HttpError) -> PushError {
    match error {
        HttpError::Rejected(status) => PushError::Rejected(status),
        HttpError::InvalidRequest => PushError::InvalidInput,
        _ => PushError::Unavailable,
    }
}
