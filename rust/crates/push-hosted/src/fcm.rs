//! Firebase Cloud Messaging (FCM HTTP v1) native push provider.
//!
//! Delivers native Android and FCM-backed iOS push notifications over Google's
//! FCM HTTP v1 REST API using RS256 service-account JWT assertions, OAuth2
//! token caching with a 60-second safety skew and concurrent refresh coalescing,
//! `410` status normalization for `UNREGISTERED`/`NOT_FOUND` tokens, and
//! `BondFailures` telemetry.

use std::{
    collections::BTreeMap,
    fmt,
    sync::{Arc, Mutex as StdMutex, RwLock},
    time::{Duration, Instant},
};

use async_trait::async_trait;
use chrono::Utc;
use futures_util::future::join_all;
use http::{HeaderValue, Method, Request, header};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    http::{HttpClient, HttpError},
    push::{
        NativePushPlatform, NativePushProvider, NativeSendManyResult, Notification, PushError,
        SendOptions, SendResult, Urgency,
    },
    secrets::{Definition, Definitions},
};
use molecule_api_http::Fetch;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::sync::Mutex as AsyncMutex;
use url::{Url, form_urlencoded};

/// Default Google OAuth2 token exchange URL for service accounts.
pub const DEFAULT_TOKEN_URI: &str = "https://oauth2.googleapis.com/token";
/// Default Firebase Cloud Messaging HTTP v1 API base URL.
pub const DEFAULT_FCM_BASE_URL: &str = "https://fcm.googleapis.com";
/// OAuth2 scope required by the FCM HTTP v1 API.
pub const FCM_SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";
/// Safety skew subtracted from OAuth2 token expiration before reusing cached tokens.
pub const TOKEN_REFRESH_SKEW: Duration = Duration::from_secs(60);

const BOND_NAME: &str = "push-notifications-fcm";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);

const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// Secret definitions for `@molecule/api-push-notifications-fcm`.
pub fn secret_definitions() -> Vec<Definition> {
    let mut service_account_json = Definition::required(
        "FCM_SERVICE_ACCOUNT_JSON",
        "Firebase service account JSON — Full JSON string of a Firebase Admin service account key (alternative to setting FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY separately).",
    );
    service_account_json.required = false;

    let mut project_id = Definition::required(
        "FCM_PROJECT_ID",
        "Firebase project ID — Project ID from Firebase Console (used with FCM_CLIENT_EMAIL and FCM_PRIVATE_KEY).",
    );
    project_id.required = false;

    let mut client_email = Definition::required(
        "FCM_CLIENT_EMAIL",
        "Firebase service account email — Client email from the Firebase service account key.",
    );
    client_email.required = false;
    client_email.example =
        Some("firebase-adminsdk@your-project.iam.gserviceaccount.com".to_owned());

    let mut private_key = Definition::required(
        "FCM_PRIVATE_KEY",
        "Firebase service account private key — PEM-encoded RSA private key from the Firebase service account JSON (literal \\n escapes are supported).",
    );
    private_key.required = false;

    vec![service_account_json, project_id, client_email, private_key]
}

/// Register the FCM secret definitions with the application's secrets registry.
pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many(secret_definitions());
}

/// Parsed Firebase service account credentials used to mint OAuth2 access tokens.
#[derive(Clone, Deserialize, Serialize)]
pub struct FcmServiceAccount {
    pub project_id: String,
    pub client_email: String,
    pub private_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_uri: Option<String>,
}

impl fmt::Debug for FcmServiceAccount {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("FcmServiceAccount")
            .field("project_id", &self.project_id)
            .field("client_email", &self.client_email)
            .field("private_key", &"[REDACTED]")
            .field("token_uri", &self.token_uri)
            .finish()
    }
}

/// Configuration accepted by [`FcmProvider::new`] and [`FcmProvider::configure`].
#[derive(Clone, Default)]
pub struct FcmConfig {
    pub service_account_json: Option<String>,
    pub project_id: Option<String>,
    pub client_email: Option<String>,
    pub private_key: Option<String>,
    pub token_uri: Option<String>,
    pub endpoint_base_url: Option<String>,
    pub timeout: Option<Duration>,
}

impl fmt::Debug for FcmConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("FcmConfig")
            .field(
                "has_service_account_json",
                &self.service_account_json.is_some(),
            )
            .field("project_id", &self.project_id)
            .field("client_email", &self.client_email)
            .field("has_private_key", &self.private_key.is_some())
            .field("token_uri", &self.token_uri)
            .field("endpoint_base_url", &self.endpoint_base_url)
            .field("timeout", &self.timeout)
            .finish()
    }
}

/// Structured error returned when an FCM HTTP v1 operation fails.
///
/// Unregistered / not-found tokens normalize `status_code` to `410` so callers
/// can prune stale mobile tokens with the same `404`/`410` check used for Web Push.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FcmPushError {
    pub message: String,
    pub status_code: u16,
    pub fcm_error_code: Option<String>,
    pub body: String,
}

impl FcmPushError {
    pub fn new(
        message: impl Into<String>,
        status_code: u16,
        body: impl Into<String>,
        fcm_error_code: Option<String>,
    ) -> Self {
        Self {
            message: message.into(),
            status_code,
            fcm_error_code,
            body: body.into(),
        }
    }

    pub fn is_unregistered(&self) -> bool {
        matches!(self.status_code, 404 | 410)
    }

    fn invalid_configuration(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status_code: 0,
            fcm_error_code: Some("INVALID_CONFIGURATION".to_owned()),
            body: String::new(),
        }
    }

    fn not_configured() -> Self {
        Self {
            message: "FCM push notifications not configured. Set FCM_SERVICE_ACCOUNT_JSON or FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY.".to_owned(),
            status_code: 0,
            fcm_error_code: Some("NOT_CONFIGURED".to_owned()),
            body: String::new(),
        }
    }

    fn transport(error: HttpError) -> Self {
        match error {
            HttpError::Rejected(status) => Self {
                message: format!("FCM request rejected with status {status}"),
                status_code: status,
                fcm_error_code: None,
                body: String::new(),
            },
            HttpError::InvalidConfiguration | HttpError::InvalidRequest => {
                Self::invalid_configuration(error.to_string())
            }
            other => Self {
                message: other.to_string(),
                status_code: 0,
                fcm_error_code: None,
                body: String::new(),
            },
        }
    }
}

impl fmt::Display for FcmPushError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for FcmPushError {}

impl From<FcmPushError> for PushError {
    fn from(error: FcmPushError) -> Self {
        if error.status_code >= 100 {
            Self::Rejected(error.status_code)
        } else if error.fcm_error_code.as_deref() == Some("INVALID_CONFIGURATION") {
            Self::InvalidInput
        } else {
            Self::Unavailable
        }
    }
}

#[derive(Clone)]
struct ResolvedCredentials {
    project_id: String,
    client_email: String,
    private_key: String,
    token_uri: String,
    endpoint_base_url: String,
    timeout: Duration,
}

#[derive(Clone)]
struct CachedToken {
    access_token: String,
    expires_at: Instant,
}

#[derive(Deserialize)]
struct PartialServiceAccount {
    project_id: Option<String>,
    client_email: Option<String>,
    private_key: Option<String>,
    token_uri: Option<String>,
}

#[derive(Serialize)]
struct ServiceAccountClaims<'a> {
    iss: &'a str,
    sub: &'a str,
    scope: &'a str,
    aud: &'a str,
    iat: i64,
    exp: i64,
}

#[derive(Deserialize)]
struct OAuthTokenResponse {
    access_token: Option<String>,
    expires_in: Option<u64>,
}

#[derive(Deserialize)]
struct FcmErrorEnvelope {
    error: Option<FcmErrorBody>,
}

#[derive(Deserialize)]
struct FcmErrorBody {
    message: Option<String>,
    status: Option<String>,
    details: Option<Vec<FcmErrorDetail>>,
}

#[derive(Deserialize)]
struct FcmErrorDetail {
    #[serde(rename = "errorCode")]
    error_code: Option<String>,
}

struct ParsedFcmError {
    code: Option<String>,
    status: Option<String>,
    message: Option<String>,
}

fn normalize_private_key(key: &str) -> String {
    key.replace("\\n", "\n")
}

fn validate_endpoint_url(raw: &str) -> Result<String, FcmPushError> {
    let parsed = Url::parse(raw)
        .map_err(|_| FcmPushError::invalid_configuration("Invalid FCM endpoint URL."))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err(FcmPushError::invalid_configuration(
            "Invalid FCM endpoint URL.",
        ));
    }
    Ok(raw.trim_end_matches('/').to_owned())
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}

fn env_non_empty(key: &str) -> Option<String> {
    non_empty(std::env::var(key).ok())
}

fn resolve_credentials(
    config: Option<&FcmConfig>,
) -> Result<Option<ResolvedCredentials>, FcmPushError> {
    let raw_json = config
        .and_then(|cfg| non_empty(cfg.service_account_json.clone()))
        .or_else(|| env_non_empty("FCM_SERVICE_ACCOUNT_JSON"));
    let parsed = match raw_json {
        Some(raw) => Some(
            serde_json::from_str::<PartialServiceAccount>(&raw).map_err(|err| {
                FcmPushError::invalid_configuration(format!(
                    "Invalid FCM_SERVICE_ACCOUNT_JSON: {err}"
                ))
            })?,
        ),
        None => None,
    };

    let project_id = config
        .and_then(|cfg| non_empty(cfg.project_id.clone()))
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|sa| non_empty(sa.project_id.clone()))
        })
        .or_else(|| env_non_empty("FCM_PROJECT_ID"));
    let client_email = config
        .and_then(|cfg| non_empty(cfg.client_email.clone()))
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|sa| non_empty(sa.client_email.clone()))
        })
        .or_else(|| env_non_empty("FCM_CLIENT_EMAIL"));
    let raw_private_key = config
        .and_then(|cfg| non_empty(cfg.private_key.clone()))
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|sa| non_empty(sa.private_key.clone()))
        })
        .or_else(|| env_non_empty("FCM_PRIVATE_KEY"));

    let (Some(project_id), Some(client_email), Some(raw_private_key)) =
        (project_id, client_email, raw_private_key)
    else {
        return Ok(None);
    };

    let token_uri = config
        .and_then(|cfg| non_empty(cfg.token_uri.clone()))
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|sa| non_empty(sa.token_uri.clone()))
        })
        .unwrap_or_else(|| DEFAULT_TOKEN_URI.to_owned());
    let endpoint_base_url = config
        .and_then(|cfg| non_empty(cfg.endpoint_base_url.clone()))
        .unwrap_or_else(|| DEFAULT_FCM_BASE_URL.to_owned());
    let timeout = config
        .and_then(|cfg| cfg.timeout)
        .filter(|duration| !duration.is_zero())
        .unwrap_or(DEFAULT_TIMEOUT);

    Ok(Some(ResolvedCredentials {
        project_id,
        client_email,
        private_key: normalize_private_key(&raw_private_key),
        token_uri: validate_endpoint_url(&token_uri)?,
        endpoint_base_url: validate_endpoint_url(&endpoint_base_url)?,
        timeout,
    }))
}

/// Create an RS256-signed OAuth2 JWT assertion for Google's service-account token endpoint.
pub fn build_service_account_jwt(
    client_email: &str,
    private_key_pem: &str,
    token_uri: &str,
    now_sec: i64,
) -> Result<String, FcmPushError> {
    if client_email.trim().is_empty() || private_key_pem.trim().is_empty() {
        return Err(FcmPushError::invalid_configuration(
            "FCM service account email and private key are required.",
        ));
    }
    let normalized = normalize_private_key(private_key_pem);
    let encoding_key = EncodingKey::from_rsa_pem(normalized.as_bytes()).map_err(|err| {
        FcmPushError::invalid_configuration(format!("Invalid FCM RSA private key: {err}"))
    })?;
    let header = Header::new(Algorithm::RS256);
    let claims = ServiceAccountClaims {
        iss: client_email,
        sub: client_email,
        scope: FCM_SCOPE,
        aud: token_uri,
        iat: now_sec,
        exp: now_sec.saturating_add(3600),
    };
    jsonwebtoken::encode(&header, &claims, &encoding_key).map_err(|err| {
        FcmPushError::invalid_configuration(format!("Failed to sign FCM JWT assertion: {err}"))
    })
}

fn stringify_data(data: Option<&Map<String, Value>>) -> Option<Map<String, Value>> {
    let data = data?;
    if data.is_empty() {
        return None;
    }
    let mut out = Map::with_capacity(data.len());
    for (key, value) in data {
        let stringified = match value {
            Value::String(text) => text.clone(),
            other => serde_json::to_string(other).unwrap_or_else(|_| other.to_string()),
        };
        out.insert(key.clone(), Value::String(stringified));
    }
    (!out.is_empty()).then_some(out)
}

/// Build the FCM HTTP v1 `{ "message": ... }` envelope from a Molecule [`Notification`] and [`SendOptions`].
pub fn build_fcm_message(
    token: &str,
    payload: &Notification,
    options: Option<&SendOptions>,
    now_sec: i64,
) -> Value {
    let mut message = Map::new();
    message.insert("token".to_owned(), Value::String(token.to_owned()));

    let opts = payload.options.as_ref();
    let silent = opts.and_then(|o| o.silent).unwrap_or(false);

    if !silent {
        let mut notification = Map::new();
        notification.insert("title".to_owned(), Value::String(payload.title.clone()));
        if let Some(body) = opts.and_then(|o| o.body.as_ref()) {
            notification.insert("body".to_owned(), Value::String(body.clone()));
        }
        if let Some(image) = opts.and_then(|o| o.image.as_ref()) {
            notification.insert("image".to_owned(), Value::String(image.clone()));
        }
        message.insert("notification".to_owned(), Value::Object(notification));
    }

    if let Some(data) = stringify_data(opts.and_then(|o| o.data.as_ref())) {
        message.insert("data".to_owned(), Value::Object(data));
    }

    let mut android = Map::new();
    if let Some(urgency) = options.and_then(|o| o.urgency) {
        let priority = match urgency {
            Urgency::High => "high",
            Urgency::VeryLow | Urgency::Low | Urgency::Normal => "normal",
        };
        android.insert("priority".to_owned(), Value::String(priority.to_owned()));
    }
    if let Some(ttl) = options.and_then(|o| o.ttl) {
        android.insert("ttl".to_owned(), Value::String(format!("{ttl}s")));
    }
    if let Some(topic) = options.and_then(|o| o.topic.as_ref()) {
        android.insert("collapse_key".to_owned(), Value::String(topic.clone()));
    }
    let mut android_notification = Map::new();
    if let Some(tag) = opts.and_then(|o| o.tag.as_ref()) {
        android_notification.insert("tag".to_owned(), Value::String(tag.clone()));
    }
    if let Some(icon) = opts.and_then(|o| o.icon.as_ref()) {
        android_notification.insert("icon".to_owned(), Value::String(icon.clone()));
    }
    if !android_notification.is_empty() {
        android.insert(
            "notification".to_owned(),
            Value::Object(android_notification),
        );
    }
    if !android.is_empty() {
        message.insert("android".to_owned(), Value::Object(android));
    }

    let mut apns_headers = Map::new();
    if let Some(urgency) = options.and_then(|o| o.urgency) {
        let priority = match urgency {
            Urgency::High => "10",
            Urgency::VeryLow | Urgency::Low | Urgency::Normal => "5",
        };
        apns_headers.insert(
            "apns-priority".to_owned(),
            Value::String(priority.to_owned()),
        );
    }
    if let Some(ttl) = options.and_then(|o| o.ttl) {
        let expiration = now_sec.saturating_add(i64::from(ttl));
        apns_headers.insert(
            "apns-expiration".to_owned(),
            Value::String(expiration.to_string()),
        );
    }
    if let Some(topic) = options.and_then(|o| o.topic.as_ref()) {
        apns_headers.insert("apns-collapse-id".to_owned(), Value::String(topic.clone()));
    }
    let mut aps = Map::new();
    if silent {
        aps.insert("content-available".to_owned(), json!(1));
    }
    if let Some(badge) = opts.and_then(|o| o.badge.as_deref())
        && !badge.is_empty()
        && badge.bytes().all(|byte| byte.is_ascii_digit())
        && let Ok(parsed_badge) = badge.parse::<u64>()
    {
        aps.insert("badge".to_owned(), json!(parsed_badge));
    }
    let mut apns = Map::new();
    if !apns_headers.is_empty() {
        apns.insert("headers".to_owned(), Value::Object(apns_headers));
    }
    if !aps.is_empty() {
        apns.insert("payload".to_owned(), json!({ "aps": aps }));
    }
    if !apns.is_empty() {
        message.insert("apns".to_owned(), Value::Object(apns));
    }

    json!({ "message": message })
}

fn parse_fcm_error(body: &str) -> ParsedFcmError {
    let Ok(envelope) = serde_json::from_str::<FcmErrorEnvelope>(body) else {
        return ParsedFcmError {
            code: None,
            status: None,
            message: None,
        };
    };
    let Some(error) = envelope.error else {
        return ParsedFcmError {
            code: None,
            status: None,
            message: None,
        };
    };
    let code = error
        .details
        .and_then(|details| details.into_iter().find_map(|detail| detail.error_code));
    ParsedFcmError {
        code,
        status: error.status,
        message: error.message,
    }
}

/// Firebase Cloud Messaging HTTP v1 implementation of [`NativePushProvider`].
pub struct FcmProvider {
    creds: RwLock<Option<ResolvedCredentials>>,
    token_cache: StdMutex<Option<CachedToken>>,
    refresh_lock: AsyncMutex<()>,
    failures: Option<Arc<BondFailures>>,
}

impl Default for FcmProvider {
    fn default() -> Self {
        Self::lazy()
    }
}

impl FcmProvider {
    /// Create a lazy FCM provider that reads credentials from environment variables on first send.
    pub fn lazy() -> Self {
        Self {
            creds: RwLock::new(None),
            token_cache: StdMutex::new(None),
            refresh_lock: AsyncMutex::new(()),
            failures: None,
        }
    }

    /// Create an FCM provider configured with explicit [`FcmConfig`].
    pub fn new(config: FcmConfig) -> Result<Self, FcmPushError> {
        let provider = Self::lazy();
        provider.configure(Some(config))?;
        Ok(provider)
    }

    /// Create an FCM provider eagerly initialized from `FCM_*` environment variables.
    pub fn from_env() -> Result<Self, FcmPushError> {
        let provider = Self::lazy();
        provider.configure(None)?;
        Ok(provider)
    }

    /// Attach application [`BondFailures`] telemetry to record send failures.
    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    /// Register FCM's secret definitions with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        register_secrets(definitions);
    }

    /// Configure Firebase service account credentials explicitly or from environment variables.
    pub fn configure(&self, config: Option<FcmConfig>) -> Result<(), FcmPushError> {
        let resolved = resolve_credentials(config.as_ref())?;
        self.clear_token_cache();
        *self
            .creds
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = resolved;
        Ok(())
    }

    /// Clear any cached OAuth2 access token so the next send exchanges a fresh one.
    pub fn clear_token_cache(&self) {
        *self
            .token_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }

    fn require_credentials(&self) -> Result<ResolvedCredentials, FcmPushError> {
        if let Some(creds) = self
            .creds
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
        {
            return Ok(creds);
        }
        self.configure(None)?;
        self.creds
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .ok_or_else(FcmPushError::not_configured)
    }

    fn cached_valid_token(&self) -> Option<String> {
        let guard = self
            .token_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let cached = guard.as_ref()?;
        if Instant::now() + TOKEN_REFRESH_SKEW < cached.expires_at {
            Some(cached.access_token.clone())
        } else {
            None
        }
    }

    async fn get_access_token(&self, creds: &ResolvedCredentials) -> Result<String, FcmPushError> {
        if let Some(token) = self.cached_valid_token() {
            return Ok(token);
        }

        let _refresh_guard = self.refresh_lock.lock().await;
        if let Some(token) = self.cached_valid_token() {
            return Ok(token);
        }

        let now_sec = Utc::now().timestamp();
        let assertion = build_service_account_jwt(
            &creds.client_email,
            &creds.private_key,
            &creds.token_uri,
            now_sec,
        )?;
        let form = form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer")
            .append_pair("assertion", &assertion)
            .finish();

        let client = Fetch::new(creds.timeout).map_err(FcmPushError::transport)?;
        let request = Request::builder()
            .method(Method::POST)
            .uri(&creds.token_uri)
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(form.into_bytes())
            .map_err(|_| FcmPushError::invalid_configuration("Invalid FCM token URI."))?;

        let response = client
            .request_with_status(request, Some(creds.timeout))
            .await
            .map_err(FcmPushError::transport)?;

        let status = response.status().as_u16();
        let body = String::from_utf8_lossy(response.body()).into_owned();
        if !response.status().is_success() {
            return Err(FcmPushError::new(
                format!("FCM OAuth2 token exchange failed ({status}): {body}"),
                status,
                body,
                None,
            ));
        }

        let token_data: OAuthTokenResponse = serde_json::from_str(&body).map_err(|err| {
            FcmPushError::new(
                format!("FCM OAuth2 token response was not valid JSON: {err}"),
                status,
                body.clone(),
                None,
            )
        })?;
        let access_token = token_data
            .access_token
            .filter(|token| !token.is_empty())
            .ok_or_else(|| {
                FcmPushError::new(
                    "FCM OAuth2 token response missing access_token.",
                    status,
                    body,
                    None,
                )
            })?;
        let expires_in = token_data.expires_in.unwrap_or(3600);
        let expires_at = Instant::now() + Duration::from_secs(expires_in);
        *self
            .token_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(CachedToken {
            access_token: access_token.clone(),
            expires_at,
        });
        Ok(access_token)
    }

    fn record_failure(&self, error: &FcmPushError) {
        let Some(failures) = &self.failures else {
            return;
        };
        if error.status_code >= 100 {
            failures.track_http(BOND_NAME, "send", "FcmPushError:", error.status_code);
        } else {
            failures.track(BondFailure {
                bond: BOND_NAME,
                operation: "send",
                error_name: "FcmPushError",
                message: Some("FCM push send failed"),
                detail: None,
            });
        }
    }

    /// Send a push notification to one FCM registration token with full [`FcmPushError`] details.
    pub async fn send_fcm(
        &self,
        token: &str,
        payload: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, FcmPushError> {
        let creds = match self.require_credentials() {
            Ok(creds) => creds,
            Err(error) => {
                self.record_failure(&error);
                return Err(error);
            }
        };

        let result = self
            .send_with_credentials(&creds, token, payload, options)
            .await;
        if let Err(error) = &result {
            self.record_failure(error);
        }
        result
    }

    async fn send_with_credentials(
        &self,
        creds: &ResolvedCredentials,
        token: &str,
        payload: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, FcmPushError> {
        let access_token = self.get_access_token(creds).await?;
        let encoded_project = utf8_percent_encode(&creds.project_id, URI_COMPONENT);
        let url = format!(
            "{}/v1/projects/{encoded_project}/messages:send",
            creds.endpoint_base_url
        );

        let now_sec = Utc::now().timestamp();
        let envelope = build_fcm_message(token, payload, options, now_sec);
        let payload_bytes = serde_json::to_vec(&envelope).map_err(|err| {
            FcmPushError::invalid_configuration(format!("Failed to serialize FCM message: {err}"))
        })?;

        let mut authorization = HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|_| FcmPushError::invalid_configuration("Invalid OAuth2 access token."))?;
        authorization.set_sensitive(true);

        let client = Fetch::new(creds.timeout).map_err(FcmPushError::transport)?;
        let request = Request::builder()
            .method(Method::POST)
            .uri(&url)
            .header(header::AUTHORIZATION, authorization)
            .header(header::CONTENT_TYPE, "application/json")
            .body(payload_bytes)
            .map_err(|_| FcmPushError::invalid_configuration("Invalid FCM send URL."))?;

        let response = client
            .request_with_status(request, Some(creds.timeout))
            .await
            .map_err(FcmPushError::transport)?;

        let status = response.status().as_u16();
        let mut headers = BTreeMap::new();
        for (name, value) in response.headers() {
            if let Ok(text) = value.to_str() {
                headers.insert(name.as_str().to_owned(), text.to_owned());
            }
        }
        let body = String::from_utf8_lossy(response.body()).into_owned();

        if !response.status().is_success() {
            let parsed = parse_fcm_error(&body);
            let is_gone = parsed.code.as_deref() == Some("UNREGISTERED")
                || parsed.status.as_deref() == Some("NOT_FOUND")
                || matches!(status, 404 | 410);
            let normalized_status = if is_gone { 410 } else { status };
            let message = match parsed.message {
                Some(ref detail) => {
                    let tag = parsed
                        .code
                        .as_deref()
                        .map_or_else(|| status.to_string(), str::to_owned);
                    format!("FCM send failed ({tag}): {detail}")
                }
                None => format!("FCM send failed with status {status}"),
            };
            return Err(FcmPushError::new(
                message,
                normalized_status,
                body,
                parsed.code.or(parsed.status),
            ));
        }

        Ok(SendResult {
            status_code: status,
            headers,
            body,
        })
    }
}

#[async_trait]
impl NativePushProvider for FcmProvider {
    fn platform(&self) -> NativePushPlatform {
        NativePushPlatform::Fcm
    }

    async fn send(
        &self,
        token: &str,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError> {
        Ok(self.send_fcm(token, notification, options).await?)
    }

    async fn send_many(
        &self,
        tokens: &[String],
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Vec<NativeSendManyResult> {
        let sends = tokens.iter().map(|token| async move {
            NativeSendManyResult {
                token: token.clone(),
                outcome: self.send(token, notification, options).await,
            }
        });
        join_all(sends).await
    }
}
