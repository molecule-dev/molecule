#[path = "device_push_route.rs"]
mod device_push;
#[path = "oauth_route.rs"]
mod oauth;
#[path = "password_reset_route.rs"]
mod password_reset;

pub use password_reset::PasswordResetEmail;

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Path, RawQuery, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Extension, Json, Router};
use chrono::{DateTime, Utc};
use molecule_api::analytics::{ANALYTICS, Event, User as AnalyticsUser};
use molecule_api::bond::Registry;
use molecule_api::config::CONFIG;
use molecule_api::database::{Database, DatabaseError, ErrorKind};
use molecule_api::i18n::{Interpolation, TranslateOptions, Values, translate};
use molecule_api::jwt::{Algorithm, DEFAULT_EXPIRES_IN, JWT, configured_expiry};
use molecule_api::middleware::body::JsonBody;
use molecule_api::password::{PasswordError, PasswordProvider};
use molecule_api::payments::{PAYMENT_RECORD_SERVICE, PLANS};
use molecule_api::push::{Notification, NotificationOptions, PUSH, Subscription};
use molecule_api::rate_limit::{Override, RATE_LIMIT};
use molecule_api::secrets::SecretValue;
use molecule_api::two_factor::{Enrollment, TwoFactorProvider, Verification, Verify};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_two_factor::Totp;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::api_key::ApiKeys;
use crate::credentials::Passwords;
use crate::device_query::DeviceQuery;
use crate::device_update::DeviceUpdate;
use crate::session::{Credential, Sessions};
use crate::store::{FieldUpdate, PrivateUser, ProfileInput, ProfileUpdate, Store, User};
use crate::{DEVICE, DeviceService};

const RATE_LIMIT_WINDOW_SECS: u64 = 900;
const RATE_LIMIT_WINDOW_MS: u32 = 900_000;
const MAX_AVATAR_LENGTH: usize = 256 * 1024;
const MAX_BIO_LENGTH: usize = 1000;

/// Auth settings. Production cookies require HTTPS and have host-only names.
pub struct AuthConfig {
    pub secure_cookies: bool,
    pub trusted_origins: Vec<HeaderValue>,
    pub application_name: String,
    /// Optional explicit `Authorization` scheme (`"Bearer"`, `"Token"`, or RFC 7235 token).
    /// When `None`, reads `AUTH_SCHEME` from bonded `CONFIG` or environment, defaulting to `"Bearer"`.
    pub auth_scheme: Option<String>,
    /// Override whether cookies may authenticate requests and be written at sign-in.
    /// Defaults to `true` for `Bearer` and `false` for custom schemes.
    pub allow_cookie_session: Option<bool>,
    /// Override `MOL_CROSS_SITE_COOKIES=1` (`SameSite=None; Partitioned; Secure; Path=/`).
    pub cross_site_cookies: Option<bool>,
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            secure_cookies: true,
            trusted_origins: Vec::new(),
            application_name: "Molecule".to_owned(),
            auth_scheme: None,
            allow_cookie_session: None,
            cross_site_cookies: None,
        }
    }
}

/// Error constructing the resource; debug output never contains a credential.
#[derive(Debug)]
pub enum StartupError {
    InvalidSigningKey,
    InvalidSessionLifetime,
    MissingJwtProvider,
    InvalidApplicationName,
    InvalidOAuthOrigin,
    InvalidPasswordResetOrigin,
    PasswordProvider,
    Database(DatabaseError),
}

impl fmt::Display for StartupError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidSigningKey => {
                formatter.write_str("the session signing key is invalid for HS256")
            }
            Self::InvalidSessionLifetime => {
                formatter.write_str("JWT_EXPIRES_TIME must be a whole number of seconds")
            }
            Self::MissingJwtProvider => {
                formatter.write_str("session JWT provider is not configured")
            }
            Self::InvalidApplicationName => {
                formatter.write_str("the TOTP application name must not contain a colon")
            }
            Self::InvalidOAuthOrigin => formatter.write_str(
                "OAuth origin must be an HTTPS application origin or loopback HTTP origin",
            ),
            Self::InvalidPasswordResetOrigin => formatter.write_str(
                "password reset origin must be an HTTPS application origin or loopback HTTP origin",
            ),
            Self::PasswordProvider => {
                formatter.write_str("could not initialize the password provider")
            }
            Self::Database(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for StartupError {}

pub(super) struct Inner {
    pub(super) bonds: Arc<Registry>,
    store: Store,
    api_keys: ApiKeys,
    passwords: Passwords,
    two_factor: Arc<dyn TwoFactorProvider>,
    sessions: Sessions,
    application_name: String,
    attempts: Mutex<HashMap<String, (Instant, u32)>>,
}

/// Database-backed signup, current user, login, devices and TOTP endpoints.
#[derive(Clone)]
pub struct Auth(Arc<Inner>, Option<Arc<PasswordResetEmail>>);

/// The identity of a currently active device-backed session.
pub struct AuthenticatedSession {
    pub user_id: Uuid,
    pub device_id: Uuid,
}

/// A session lookup failed or its backing store is unavailable.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AuthenticationError {
    Unauthorized,
    Unavailable,
}

impl Auth {
    /// Initialize account storage with the default bcrypt provider and session policy.
    pub async fn new(
        database: Arc<dyn Database>,
        signing_key: &[u8],
        config: AuthConfig,
    ) -> Result<Self, StartupError> {
        Self::with_password_provider(
            database,
            signing_key,
            config,
            Arc::new(Bcrypt::from_environment()),
        )
        .await
    }

    /// Initialize account storage with an explicitly chosen password provider.
    pub async fn with_password_provider(
        database: Arc<dyn Database>,
        signing_key: &[u8],
        config: AuthConfig,
        password_provider: Arc<dyn PasswordProvider>,
    ) -> Result<Self, StartupError> {
        Self::with_providers(
            database,
            signing_key,
            config,
            password_provider,
            Arc::new(Totp),
        )
        .await
    }

    /// Initialize account storage with the supplied password and TOTP providers.
    pub async fn with_providers(
        database: Arc<dyn Database>,
        signing_key: &[u8],
        config: AuthConfig,
        password_provider: Arc<dyn PasswordProvider>,
        two_factor: Arc<dyn TwoFactorProvider>,
    ) -> Result<Self, StartupError> {
        let jwt = JsonWebToken::hmac(Algorithm::HS256, signing_key)
            .map_err(|_| StartupError::InvalidSigningKey)?;
        let registry = Arc::new(Registry::default());
        registry.bond(JWT, Arc::new(jwt));
        Self::with_jwt_registry(database, registry, config, password_provider, two_factor).await
    }

    /// Use the application's active JWT provider for every issued and verified session.
    pub async fn with_jwt_registry(
        database: Arc<dyn Database>,
        registry: Arc<Registry>,
        config: AuthConfig,
        password_provider: Arc<dyn PasswordProvider>,
        two_factor: Arc<dyn TwoFactorProvider>,
    ) -> Result<Self, StartupError> {
        if !registry.is_bonded(JWT) {
            return Err(StartupError::MissingJwtProvider);
        }
        if config.application_name.contains(':') {
            return Err(StartupError::InvalidApplicationName);
        }
        let lifetime = registry
            .get(CONFIG)
            .map_or(Ok(DEFAULT_EXPIRES_IN), |config| {
                configured_expiry(config.as_ref())
            })
            .map_err(|_| StartupError::InvalidSessionLifetime)?;
        let lifetime =
            u32::try_from(lifetime.as_secs()).map_err(|_| StartupError::InvalidSessionLifetime)?;
        let passwords = Passwords::new(password_provider)
            .await
            .map_err(|_| StartupError::PasswordProvider)?;
        let store = Store::open(Arc::clone(&database))
            .await
            .map_err(StartupError::Database)?
            .with_device_analytics(&registry);
        let api_keys = ApiKeys::open_for_columns(database, store.columns())
            .await
            .map_err(StartupError::Database)?;
        let sessions = Sessions::new(
            Arc::clone(&registry),
            config.secure_cookies,
            config.trusted_origins,
            lifetime,
            config.auth_scheme,
            config.allow_cookie_session,
            config.cross_site_cookies,
        );
        Ok(Self(
            Arc::new(Inner {
                bonds: registry,
                store,
                api_keys,
                passwords,
                two_factor,
                sessions,
                application_name: config.application_name,
                attempts: Mutex::default(),
            }),
            None,
        ))
    }

    /// Deliver reset links through the selected transactional email transport.
    pub fn with_password_reset_email(mut self, delivery: PasswordResetEmail) -> Self {
        self.1 = Some(Arc::new(delivery));
        self
    }

    /// Share this application's device storage and revocation notifications with another resource.
    pub fn device_service(&self) -> Arc<dyn DeviceService> {
        Arc::new(self.0.store.clone())
    }

    /// Install this application's default device capability alongside its analytics provider.
    pub fn bond_device_service(&self, bonds: &Arc<Registry>) -> Arc<dyn DeviceService> {
        bonds.get_or_bond(DEVICE, Arc::new(self.0.store.with_device_analytics(bonds)))
    }

    /// Authenticate a request from another resource using the same cookie and bearer policy.
    pub async fn verify_session(
        &self,
        headers: &HeaderMap,
        method: &Method,
    ) -> Result<AuthenticatedSession, AuthenticationError> {
        let credential = self.verified_credential(headers, method).await?;
        Ok(AuthenticatedSession {
            user_id: credential.claims.user_id,
            device_id: credential.claims.device_id,
        })
    }

    pub(crate) fn store(&self) -> &Store {
        &self.0.store
    }

    pub(crate) fn passwords(&self) -> &Passwords {
        &self.0.passwords
    }

    pub(crate) fn sessions(&self) -> &Sessions {
        &self.0.sessions
    }

    pub(crate) async fn verified_credential(
        &self,
        headers: &HeaderMap,
        method: &Method,
    ) -> Result<Credential, AuthenticationError> {
        authenticate(&self.0, headers, method)
            .await
            .map_err(|error| match error {
                RouteFailure::Static(ApiFailure(StatusCode::UNAUTHORIZED, _, _)) => {
                    AuthenticationError::Unauthorized
                }
                _ => AuthenticationError::Unavailable,
            })
    }

    /// Add the user resource routes to the API router mounted under `/api`.
    pub fn router(&self) -> Router {
        let state = self.0.clone();
        let credentials = Router::new()
            .route("/users", post(register))
            .route("/users/log-in", post(login))
            .route(
                "/users/{id}/password",
                patch(change_password).post(change_password),
            )
            .route("/users/{id}/verify-two-factor", post(two_factor))
            .merge(password_reset::router(self.1.clone()))
            .route_layer(middleware::from_fn_with_state(state.clone(), rate_limit));
        Router::new()
            .route("/users/me", get(current).patch(update_self))
            .route("/users/{id}", get(read).patch(update).delete(remove_user))
            .route("/users/logout", post(logout))
            .route("/devices/push/public-key", get(device_push::public_key))
            .route("/devices", get(devices))
            .route(
                "/devices/{id}",
                get(read_device).patch(update_device).delete(remove_device),
            )
            .route("/api-keys", get(list_keys).post(issue_key))
            .route("/api-keys/{id}", axum::routing::delete(revoke_key))
            .route("/api-keys/{id}/rotate", post(rotate_key))
            .merge(credentials)
            .with_state(state)
    }
}

#[derive(Debug)]
pub(super) struct ApiFailure(
    pub(super) StatusCode,
    pub(super) &'static str,
    pub(super) &'static str,
);

pub(super) enum RouteFailure {
    Static(ApiFailure),
    Response(Box<Response>),
}

pub(super) type ResultResponse = Result<Response, RouteFailure>;

impl IntoResponse for ApiFailure {
    fn into_response(self) -> Response {
        let mut response =
            (self.0, Json(json!({ "errorKey": self.1, "error": self.2 }))).into_response();
        if self.0 == StatusCode::TOO_MANY_REQUESTS {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("900"));
        }
        response
    }
}

impl IntoResponse for RouteFailure {
    fn into_response(self) -> Response {
        match self {
            Self::Static(failure) => failure.into_response(),
            Self::Response(response) => *response,
        }
    }
}

impl From<ApiFailure> for RouteFailure {
    fn from(failure: ApiFailure) -> Self {
        Self::Static(failure)
    }
}

impl From<DatabaseError> for ApiFailure {
    fn from(_error: DatabaseError) -> Self {
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "resource.error.unknownError",
            "Something went wrong.",
        )
    }
}

impl From<DatabaseError> for RouteFailure {
    fn from(error: DatabaseError) -> Self {
        Self::Static(ApiFailure::from(error))
    }
}

fn custom_failure(
    status: StatusCode,
    key: &'static str,
    message: impl Into<Cow<'static, str>>,
) -> RouteFailure {
    let message = message.into();
    RouteFailure::Response(Box::new(
        (status, Json(json!({ "errorKey": key, "error": message }))).into_response(),
    ))
}

fn unauthorized() -> ApiFailure {
    ApiFailure(
        StatusCode::UNAUTHORIZED,
        "resource.error.unauthorized",
        "Unauthorized.",
    )
}

fn invalid_credentials() -> ApiFailure {
    ApiFailure(
        StatusCode::FORBIDDEN,
        "user.error.invalidCredentials",
        "Invalid credentials.",
    )
}

fn invalid_code(key: &'static str) -> ApiFailure {
    ApiFailure(StatusCode::FORBIDDEN, key, "Invalid two-factor token.")
}

fn unavailable() -> ApiFailure {
    ApiFailure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "user.error.twoFactorVerificationUnavailable",
        "Two-factor verification unavailable.",
    )
}

fn two_factor_operation_failed() -> ApiFailure {
    ApiFailure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "user.error.twoFactorOperationFailed",
        "Two-factor operation failed.",
    )
}

fn response(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Clone, Copy)]
pub(super) struct RateLimitMeta {
    limit: u32,
    remaining: u32,
    reset_epoch: i64,
    retry_after: Option<u64>,
}

fn attach_rate_limit_headers(headers: &mut HeaderMap, meta: RateLimitMeta) {
    headers.insert("ratelimit-limit", HeaderValue::from(meta.limit));
    headers.insert("ratelimit-remaining", HeaderValue::from(meta.remaining));
    headers.insert("ratelimit-reset", HeaderValue::from(meta.reset_epoch));
    if let Some(retry_after) = meta.retry_after {
        headers.insert(header::RETRY_AFTER, HeaderValue::from(retry_after.max(1)));
    }
}

fn too_many_requests_response(meta: RateLimitMeta) -> Response {
    let mut reply = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({
            "errorKey": "user.error.tooManyRequests",
            "error": "Too many attempts. Please wait and try again.",
        })),
    )
        .into_response();
    attach_rate_limit_headers(reply.headers_mut(), meta);
    reply
}

async fn consume_rate_limit(
    state: &Inner,
    bonds: Option<&Arc<Registry>>,
    bucket_key: &str,
    max: u32,
) -> Result<RateLimitMeta, RouteFailure> {
    let provider = bonds
        .and_then(|registry| registry.get(RATE_LIMIT))
        .or_else(|| state.bonds.get(RATE_LIMIT));
    if let Some(provider) = provider {
        let overrides = Override {
            window_ms: NonZeroU32::new(RATE_LIMIT_WINDOW_MS),
            max: Some(max),
        };
        if let Ok(decision) = provider
            .consume(bucket_key, NonZeroU32::MIN, overrides)
            .await
        {
            let reset_epoch = decision.reset_at.timestamp()
                + i64::from(decision.reset_at.timestamp_subsec_nanos() != 0);
            let meta = RateLimitMeta {
                limit: decision.total,
                remaining: decision.remaining,
                reset_epoch,
                retry_after: (!decision.allowed).then(|| decision.retry_after.unwrap_or(1).max(1)),
            };
            return if decision.allowed {
                Ok(meta)
            } else {
                Err(RouteFailure::Response(Box::new(
                    too_many_requests_response(meta),
                )))
            };
        }
    }
    let window = Duration::from_secs(RATE_LIMIT_WINDOW_SECS);
    let now = Instant::now();
    let now_epoch = Utc::now().timestamp();
    let (allowed, count, remaining_secs) = {
        let mut guard = state
            .attempts
            .lock()
            .expect("auth rate limit lock poisoned");
        if guard.len() >= 4096 {
            guard.retain(|_, entry| now.duration_since(entry.0) < window);
        }
        if guard.len() >= 4096 && !guard.contains_key(bucket_key) {
            (false, max, RATE_LIMIT_WINDOW_SECS)
        } else {
            let entry = guard.entry(bucket_key.to_owned()).or_insert((now, 0));
            if now.duration_since(entry.0) >= window {
                *entry = (now, 0);
            }
            entry.1 = entry.1.saturating_add(1);
            let elapsed = now.duration_since(entry.0).as_secs();
            let remaining_secs = RATE_LIMIT_WINDOW_SECS.saturating_sub(elapsed).max(1);
            (entry.1 <= max, entry.1, remaining_secs)
        }
    };
    let meta = RateLimitMeta {
        limit: max,
        remaining: max.saturating_sub(count),
        reset_epoch: now_epoch.saturating_add(i64::try_from(remaining_secs).unwrap_or(900)),
        retry_after: (!allowed).then_some(remaining_secs),
    };
    if allowed {
        Ok(meta)
    } else {
        Err(RouteFailure::Response(Box::new(
            too_many_requests_response(meta),
        )))
    }
}

pub(super) async fn check_account_rate_limit(
    state: &Inner,
    bonds: Option<&Arc<Registry>>,
    bucket_key: &str,
    max: u32,
) -> Result<RateLimitMeta, RouteFailure> {
    consume_rate_limit(state, bonds, bucket_key, max).await
}

async fn rate_limit(
    State(state): State<Arc<Inner>>,
    request: Request,
    next: Next,
) -> ResultResponse {
    let address = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map_or(IpAddr::V4(Ipv4Addr::LOCALHOST), |info| info.0.ip());
    let bonds = request.extensions().get::<Arc<Registry>>().cloned();
    let meta =
        consume_rate_limit(&state, bonds.as_ref(), &format!("auth:ip:{address}"), 60).await?;
    let mut reply = next.run(request).await;
    if !reply.headers().contains_key("ratelimit-limit") {
        attach_rate_limit_headers(reply.headers_mut(), meta);
    }
    Ok(reply)
}

pub(super) fn track_user_event(state: &Inner, event: Event) {
    let Some(provider) = state.bonds.get(ANALYTICS) else {
        return;
    };
    tokio::spawn(async move {
        let _ = tokio::time::timeout(Duration::from_secs(3), provider.track(event)).await;
    });
}

fn identify_user(state: &Inner, user_id: Uuid, email: Option<String>, name: Option<String>) {
    let Some(provider) = state.bonds.get(ANALYTICS) else {
        return;
    };
    tokio::spawn(async move {
        let _ = tokio::time::timeout(
            Duration::from_secs(3),
            provider.identify(AnalyticsUser {
                user_id: user_id.to_string(),
                email,
                name,
                traits: None,
            }),
        )
        .await;
    });
}

fn notify_other_devices_of_login(
    state: &Arc<Inner>,
    user_id: Uuid,
    device_id: Uuid,
    device_name: String,
) {
    let Some(push) = state.bonds.get(PUSH) else {
        return;
    };
    let store = state.store.clone();
    let bonds = Arc::clone(&state.bonds);
    tokio::spawn(async move {
        let Ok(devices) = store.subscriptions(user_id).await else {
            return;
        };
        let title = translate(
            &bonds,
            "user.notification.newLogin",
            None,
            TranslateOptions {
                default_value: Some("New login detected"),
                ..TranslateOptions::default()
            },
        );
        let values = Values::from([("deviceName".to_owned(), Interpolation::Text(device_name))]);
        let body = translate(
            &bonds,
            "user.notification.newLoginBody",
            Some(&values),
            TranslateOptions {
                default_value: Some("A new login was detected from {{deviceName}}."),
                ..TranslateOptions::default()
            },
        );
        for device in devices {
            if device.id == device_id {
                continue;
            }
            let Some(subscription_value) = device.subscription else {
                continue;
            };
            let Ok(subscription) = serde_json::from_value::<Subscription>(subscription_value)
            else {
                continue;
            };
            let notification = Notification {
                title: title.clone(),
                options: Some(NotificationOptions {
                    body: Some(body.clone()),
                    data: Some(Map::from_iter([
                        (
                            "titleKey".to_owned(),
                            Value::String("user.notification.newLogin".to_owned()),
                        ),
                        (
                            "bodyKey".to_owned(),
                            Value::String("user.notification.newLoginBody".to_owned()),
                        ),
                    ])),
                    ..NotificationOptions::default()
                }),
            };
            let _ = push.send(&subscription, &notification, None).await;
        }
    });
}

fn resolve_user_plan(bonds: &Registry, user: &User) -> Option<Value> {
    let plans = bonds.get(PLANS)?;
    if let Some(plan) = plans.find(user.plan_key.as_deref().unwrap_or_default()) {
        let is_expired = user
            .plan_expires_at
            .as_deref()
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
            .is_some_and(|expires| expires.to_utc() < Utc::now());
        if let Ok(Value::Object(mut obj)) = serde_json::to_value(plan) {
            obj.insert("isExpired".to_owned(), Value::Bool(is_expired));
            if let Some(expires_at) = &user.plan_expires_at {
                obj.insert("expiresAt".to_owned(), Value::String(expires_at.clone()));
            }
            obj.insert("autoRenews".to_owned(), Value::Bool(user.plan_auto_renews));
            return Some(Value::Object(obj));
        }
    }
    plans
        .default_plan()
        .and_then(|plan| serde_json::to_value(plan).ok())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangePassword {
    current_password: Option<String>,
    new_password: Option<String>,
}

#[derive(Deserialize)]
struct TwoFactorAction {
    action: Option<String>,
    token: Option<String>,
}

pub(crate) fn is_valid_username(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
}

fn username_for_signup(raw: Option<String>) -> Result<Option<String>, ApiFailure> {
    raw.map(|raw| {
        let name: String = raw.trim().chars().take(255).collect();
        if !is_valid_username(&name) {
            return Err(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.usernameInvalid",
                "Username may use only letters, numbers, dots, hyphens and underscores.",
            ));
        }
        Ok(name)
    })
    .transpose()
}

pub(crate) fn normalized_email(raw: &str) -> Option<String> {
    let email = raw.trim().to_ascii_lowercase();
    let valid = email.len() <= 1023
        && email.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty()
                && domain.split('.').count() >= 2
                && !domain.contains('@')
                && !domain.split('.').any(str::is_empty)
                && !email.chars().any(char::is_whitespace)
        });
    valid.then_some(email)
}

fn email_for_signup(raw: Option<&Value>) -> Result<Option<String>, ApiFailure> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    match raw {
        Value::Null => Ok(None),
        Value::String(text) if text.trim().is_empty() => Ok(None),
        Value::String(text) => normalized_email(text).map(Some).ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.emailInvalid",
            "Invalid email address.",
        )),
        _ => Err(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.emailInvalid",
            "Invalid email address.",
        )),
    }
}

pub(crate) fn device_name(name: Option<String>) -> String {
    name.filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Unknown".to_owned())
        .chars()
        .take(255)
        .collect()
}

fn validate_password_bounds(
    value: Option<String>,
    required_key: &'static str,
    required_msg: &'static str,
) -> Result<String, ApiFailure> {
    let password = value.filter(|value| !value.is_empty()).ok_or(ApiFailure(
        StatusCode::BAD_REQUEST,
        required_key,
        required_msg,
    ))?;
    match password.encode_utf16().count() {
        0..8 => Err(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.passwordTooShort",
            "Password must be at least 8 characters.",
        )),
        1025.. => Err(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.passwordTooLong",
            "Password must be at most 1024 characters.",
        )),
        _ => Ok(password),
    }
}

fn is_nested_signup_body(obj: &Map<String, Value>) -> bool {
    obj.get("user")
        .and_then(Value::as_object)
        .is_some_and(|user| user.contains_key("password"))
}

fn nested_credentials_envelope(obj: &Map<String, Value>) -> Option<&str> {
    if ["username", "email", "password", "passwordResetToken"]
        .iter()
        .any(|key| obj.contains_key(*key))
    {
        return None;
    }
    obj.iter().find_map(|(key, value)| {
        let nested = value.as_object()?;
        let has_str = |field: &str| nested.get(field).is_some_and(Value::is_string);
        ((has_str("username") || has_str("email"))
            && (has_str("password") || has_str("passwordResetToken")))
        .then_some(key.as_str())
    })
}

fn optional_string_field(
    obj: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, ApiFailure> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        _ => Err(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.badRequest",
            "Bad request.",
        )),
    }
}

async fn duplicate(store: &Store, name: Option<&str>, owner: Option<Uuid>) -> ApiFailure {
    if let Ok(Some(user)) = store.lookup(name, None).await
        && Some(user.user.id) != owner
    {
        return ApiFailure(
            StatusCode::FORBIDDEN,
            "user.error.usernameUnavailable",
            "Username is unavailable.",
        );
    }
    ApiFailure(
        StatusCode::FORBIDDEN,
        "user.error.emailAlreadyRegistered",
        "Email is already registered.",
    )
}

async fn register(
    State(state): State<Arc<Inner>>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> ResultResponse {
    let obj = value.as_object().ok_or(ApiFailure(
        StatusCode::BAD_REQUEST,
        "user.error.badRequest",
        "Bad request.",
    ))?;
    let raw_password = optional_string_field(obj, "password")?;
    if raw_password.as_deref().is_none_or(str::is_empty) && is_nested_signup_body(obj) {
        return Err(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.bodyNestedUnderUser",
            "This body nests its fields under \"user\"; send username, email and password at the top level.",
        )
        .into());
    }
    let username = username_for_signup(optional_string_field(obj, "username")?)?;
    let password = validate_password_bounds(
        raw_password,
        "user.error.passwordRequired",
        "Password is required.",
    )?;
    let email = email_for_signup(obj.get("email"))?;
    let display_name =
        optional_string_field(obj, "name")?.map(|name| name.chars().take(255).collect::<String>());
    let profile = ProfileInput {
        username,
        email,
        name: display_name,
    };
    let name = profile.username.clone();
    let hash = state
        .passwords
        .hash(password)
        .await
        .map_err(|error| match error {
            PasswordError::TooLong => ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.passwordTooLong",
                "Password must be at most 72 UTF-8 bytes.",
            ),
            _ => ApiFailure(
                StatusCode::INTERNAL_SERVER_ERROR,
                "user.error.failedToHashPassword",
                "Could not hash the password.",
            ),
        })?;
    let device_name = device_name(optional_string_field(obj, "deviceName")?);
    let (user, device) = match state.store.register(profile, &hash, &device_name).await {
        Ok(result) => result,
        Err(error) if error.kind() == ErrorKind::UniqueViolation => {
            return Err(duplicate(&state.store, name.as_deref(), None).await.into());
        }
        Err(error) => return Err(error.into()),
    };
    track_user_event(
        &state,
        Event {
            name: "user.signup".to_owned(),
            user_id: Some(user.id.to_string()),
            properties: Some(Map::from_iter([(
                "method".to_owned(),
                Value::String("password".to_owned()),
            )])),
            ..Event::default()
        },
    );
    identify_user(&state, user.id, user.email.clone(), user.name.clone());
    signed_in(&state, StatusCode::CREATED, user, device).await
}

async fn login(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> ResultResponse {
    let obj = value.as_object().ok_or(ApiFailure(
        StatusCode::BAD_REQUEST,
        "user.error.badRequest",
        "Bad request.",
    ))?;
    if let Some(envelope) = nested_credentials_envelope(obj) {
        let quoted = serde_json::to_string(envelope).unwrap_or_else(|_| format!("\"{envelope}\""));
        return Err(custom_failure(
            StatusCode::BAD_REQUEST,
            "user.error.credentialsNested",
            format!(
                "This login endpoint reads credentials at the top level, but this body nests them under {quoted}. Set loginEndpoint to the route that unwraps this envelope, or use createRequestHandler with mapRequest to unwrap req.body[{quoted}] before handlers.logIn."
            ),
        ));
    }
    let raw_username = optional_string_field(obj, "username")?;
    let raw_email = optional_string_field(obj, "email")?;
    let raw_password = optional_string_field(obj, "password")?;
    let raw_reset_token = optional_string_field(obj, "passwordResetToken")?;
    let raw_two_factor = optional_string_field(obj, "twoFactorToken")?;
    let raw_device_name = optional_string_field(obj, "deviceName")?;

    let email = raw_email.map(|value| value.trim().to_ascii_lowercase());
    let account_key = email
        .as_deref()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            raw_username
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .map(str::to_ascii_lowercase);
    if let Some(identifier) = account_key {
        check_account_rate_limit(
            &state,
            bonds.as_ref().map(|Extension(b)| b),
            &format!("auth:account:{identifier}"),
            10,
        )
        .await?;
    }

    let user = state
        .store
        .lookup(raw_username.as_deref(), email.as_deref())
        .await?;
    let supplied_password = raw_password.filter(|value| !value.is_empty());
    let verified = if let Some(supplied) = supplied_password {
        state
            .passwords
            .verify(
                supplied,
                user.as_ref()
                    .filter(|user| user.has_secrets_row)
                    .map(|user| user.password_hash.as_str()),
            )
            .await
            .map_err(|_| {
                ApiFailure(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "user.error.failedToLogIn",
                    "Could not log in.",
                )
            })?
    } else {
        false
    };
    let Some(user) = user.filter(|user| user.has_secrets_row) else {
        track_user_event(
            &state,
            Event {
                name: "user.login_failed".to_owned(),
                properties: Some(Map::from_iter([(
                    "reason".to_owned(),
                    Value::String("invalid_credentials".to_owned()),
                )])),
                ..Event::default()
            },
        );
        return Err(invalid_credentials().into());
    };
    let reset = if verified {
        None
    } else {
        let Some(token) = raw_reset_token.as_deref().filter(|token| !token.is_empty()) else {
            track_user_event(
                &state,
                Event {
                    name: "user.login_failed".to_owned(),
                    properties: Some(Map::from_iter([(
                        "reason".to_owned(),
                        Value::String("invalid_credentials".to_owned()),
                    )])),
                    ..Event::default()
                },
            );
            return Err(invalid_credentials().into());
        };
        let Some(reset) = password_reset::valid_credential(&state.store, token)
            .await?
            .filter(|reset| reset.id == user.user.id)
        else {
            track_user_event(
                &state,
                Event {
                    name: "user.login_failed".to_owned(),
                    properties: Some(Map::from_iter([(
                        "reason".to_owned(),
                        Value::String("invalid_credentials".to_owned()),
                    )])),
                    ..Event::default()
                },
            );
            return Err(invalid_credentials().into());
        };
        Some(reset)
    };
    if user.user.two_factor_enabled {
        let secret = user
            .two_factor_secret
            .as_deref()
            .filter(|secret| !secret.is_empty())
            .ok_or_else(unavailable)?;
        let Some(token) = raw_two_factor.as_deref().filter(|token| !token.is_empty()) else {
            track_user_event(
                &state,
                Event {
                    name: "user.two_factor_required".to_owned(),
                    user_id: Some(user.user.id.to_string()),
                    ..Event::default()
                },
            );
            return Ok(response(
                StatusCode::PARTIAL_CONTENT,
                json!({ "twoFactorRequired": true }),
            ));
        };
        let step = match totp_step(
            &*state.two_factor,
            secret,
            token,
            user.last_two_factor_step,
            "user.error.invalidTwoFactorToken",
            unavailable,
        )
        .await
        {
            Ok(step) => step,
            Err(error) => {
                if error.0 == StatusCode::FORBIDDEN {
                    track_user_event(
                        &state,
                        Event {
                            name: "user.two_factor_failed".to_owned(),
                            user_id: Some(user.user.id.to_string()),
                            ..Event::default()
                        },
                    );
                }
                return Err(error.into());
            }
        };
        if !state
            .store
            .consume_two_factor(user.user.id, secret, step)
            .await?
        {
            track_user_event(
                &state,
                Event {
                    name: "user.two_factor_failed".to_owned(),
                    user_id: Some(user.user.id.to_string()),
                    ..Event::default()
                },
            );
            return Err(invalid_code("user.error.invalidTwoFactorToken").into());
        }
    }
    let resolved_device_name = device_name(raw_device_name);
    let device = state
        .store
        .login(&user, &resolved_device_name, reset.as_ref())
        .await?
        .ok_or_else(invalid_credentials)?;
    let method = if reset.is_some() {
        "reset_token"
    } else {
        "password"
    };
    track_user_event(
        &state,
        Event {
            name: "user.login".to_owned(),
            user_id: Some(user.user.id.to_string()),
            properties: Some(Map::from_iter([(
                "method".to_owned(),
                Value::String(method.to_owned()),
            )])),
            ..Event::default()
        },
    );
    notify_other_devices_of_login(&state, user.user.id, device, resolved_device_name);
    signed_in(&state, StatusCode::OK, user.user, device).await
}

async fn signed_in(state: &Inner, status: StatusCode, user: User, device: Uuid) -> ResultResponse {
    let (claims, token) = state.sessions.issue(user.id, device).await.map_err(|_| {
        ApiFailure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "user.error.failedToCreateSession",
            "Could not create a session.",
        )
    })?;
    let mut response = response(
        status,
        json!({ "props": user, "user": user, "accessToken": token }),
    );
    state.sessions.send(response.headers_mut(), &claims, &token);
    Ok(response)
}

async fn authenticate(
    state: &Inner,
    headers: &HeaderMap,
    method: &Method,
) -> Result<Credential, RouteFailure> {
    let credential = state
        .sessions
        .read(headers, method)
        .await
        .ok_or_else(unauthorized)?;
    if !state
        .store
        .has_device(credential.claims.user_id, credential.claims.device_id)
        .await?
    {
        return Err(unauthorized().into());
    }
    Ok(credential)
}

async fn maybe_refresh(state: &Inner, credential: &Credential, reply: &mut Response) {
    if let Ok(Some((claims, token))) = state.sessions.refresh(&credential.claims).await
        && matches!(
            state
                .store
                .record_session_seen(claims.user_id, claims.device_id)
                .await,
            Ok(true)
        )
    {
        if credential.bearer.is_some() {
            state.sessions.send_header(reply.headers_mut(), &token);
        } else {
            state
                .sessions
                .send_cookies(reply.headers_mut(), &claims, &token);
        }
    }
}

async fn current(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    headers: HeaderMap,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::GET).await?;
    let private = state
        .store
        .find(credential.claims.user_id)
        .await?
        .ok_or_else(unauthorized)?;
    let mut body = json!({
        "props": private.user,
        "user": private.user,
        "twoFactorEnabled": private.user.two_factor_enabled,
        "hasPendingTwoFactor": private.pending_two_factor_secret.is_some()
    });
    let active_bonds = bonds
        .as_ref()
        .map_or(&state.bonds, |Extension(bonds)| bonds);
    if let Some(plan) = resolve_user_plan(active_bonds, &private.user) {
        body["plan"] = plan;
    }
    if let Some(token) = &credential.bearer {
        body["accessToken"] = json!(token);
    }
    let mut response = response(StatusCode::OK, body);
    maybe_refresh(&state, &credential, &mut response).await;
    Ok(response)
}

async fn read(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::GET).await?;
    let user = owned(&state, &credential, &id).await?;
    let mut body = json!({ "props": user.user });
    let active_bonds = bonds
        .as_ref()
        .map_or(&state.bonds, |Extension(bonds)| bonds);
    if let Some(plan) = resolve_user_plan(active_bonds, &user.user) {
        body["plan"] = plan;
    }
    if user.has_secrets_row {
        body["twoFactorEnabled"] = json!(user.user.two_factor_enabled);
        body["hasPendingTwoFactor"] = json!(user.pending_two_factor_secret.is_some());
    }
    let mut response = response(StatusCode::OK, body);
    maybe_refresh(&state, &credential, &mut response).await;
    Ok(response)
}

async fn owned(
    state: &Inner,
    credential: &Credential,
    id: &str,
) -> Result<PrivateUser, RouteFailure> {
    let user = credential.claims.user_id;
    if id != "me" && Uuid::parse_str(id).ok() != Some(user) {
        return Err(unauthorized().into());
    }
    state
        .store
        .find(user)
        .await?
        .ok_or_else(|| unauthorized().into())
}

async fn update_self(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<Value>,
) -> ResultResponse {
    update_profile(
        &state,
        bonds.as_ref().map(|Extension(b)| b),
        &headers,
        "me",
        value,
    )
    .await
}

async fn update(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<Value>,
) -> ResultResponse {
    update_profile(
        &state,
        bonds.as_ref().map(|Extension(b)| b),
        &headers,
        &id,
        value,
    )
    .await
}

async fn update_profile(
    state: &Inner,
    bonds: Option<&Arc<Registry>>,
    headers: &HeaderMap,
    id: &str,
    value: Value,
) -> ResultResponse {
    let credential = authenticate(state, headers, &Method::PATCH).await?;
    let user = owned(state, &credential, id).await?;
    let obj = value.as_object().ok_or(ApiFailure(
        StatusCode::BAD_REQUEST,
        "user.error.badRequest",
        "Bad request.",
    ))?;

    let mut profile = ProfileUpdate::default();
    let mut updated_fields: Vec<&'static str> = Vec::new();

    if let Some(raw_username) = obj.get("username") {
        let text = raw_username.as_str().ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.usernameInvalid",
            "Username may use only letters, numbers, dots, hyphens and underscores.",
        ))?;
        let trimmed: String = text.trim().chars().take(255).collect();
        if trimmed.is_empty() {
            return Err(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.usernameCannotBeEmpty",
                "Username cannot be empty.",
            )
            .into());
        }
        if !is_valid_username(&trimmed) {
            return Err(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.usernameInvalid",
                "Username may use only letters, numbers, dots, hyphens and underscores.",
            )
            .into());
        }
        profile.username = Some(trimmed);
        updated_fields.push("username");
    }

    if let Some(raw_name) = obj.get("name") {
        let name = raw_name
            .as_str()
            .ok_or(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.badRequest",
                "Bad request.",
            ))?
            .chars()
            .take(255)
            .collect();
        profile.name = Some(name);
        updated_fields.push("name");
    }

    if let Some(raw_email) = obj.get("email") {
        let next_email = match raw_email {
            Value::Null => FieldUpdate::Clear,
            Value::String(text) if text.trim().is_empty() => FieldUpdate::Clear,
            Value::String(text) => FieldUpdate::Set(normalized_email(text).ok_or(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.emailInvalid",
                "Invalid email address.",
            ))?),
            _ => {
                return Err(ApiFailure(
                    StatusCode::BAD_REQUEST,
                    "user.error.emailInvalid",
                    "Invalid email address.",
                )
                .into());
            }
        };
        let changing_email = match &next_email {
            FieldUpdate::Missing => false,
            FieldUpdate::Clear => user.user.email.is_some(),
            FieldUpdate::Set(next) => user.user.email.as_deref() != Some(next.as_str()),
        };
        if changing_email {
            check_account_rate_limit(state, bonds, &format!("auth:email:{}", user.user.id), 10)
                .await?;
            if !user.password_hash.is_empty() {
                let supplied = obj
                    .get("currentPassword")
                    .and_then(Value::as_str)
                    .filter(|password| !password.is_empty())
                    .ok_or(ApiFailure(
                        StatusCode::BAD_REQUEST,
                        "user.error.currentPasswordRequired",
                        "Current password is required.",
                    ))?;
                let verified = state
                    .passwords
                    .verify(supplied.to_owned(), Some(&user.password_hash))
                    .await
                    .map_err(|_| invalid_credentials())?;
                if !verified {
                    return Err(incorrect_current_password().into());
                }
            }
            profile.email_changed = true;
            updated_fields.push("emailVerified");
        }
        profile.email = next_email;
        updated_fields.push("email");
    }

    if let Some(raw_avatar) = obj.get("avatar") {
        profile.avatar = match raw_avatar {
            Value::Null => FieldUpdate::Clear,
            Value::String(text) if text.is_empty() => FieldUpdate::Clear,
            Value::String(text) => {
                if text.encode_utf16().count() > MAX_AVATAR_LENGTH {
                    return Err(ApiFailure(
                        StatusCode::BAD_REQUEST,
                        "user.error.avatarTooLarge",
                        "Avatar must be 262144 characters or fewer.",
                    )
                    .into());
                }
                FieldUpdate::Set(text.clone())
            }
            _ => {
                return Err(ApiFailure(
                    StatusCode::BAD_REQUEST,
                    "user.error.badRequest",
                    "Bad request.",
                )
                .into());
            }
        };
        updated_fields.push("avatar");
    }

    if let Some(raw_bio) = obj.get("bio") {
        profile.bio = match raw_bio {
            Value::Null => FieldUpdate::Clear,
            Value::String(text) => {
                if text.encode_utf16().count() > MAX_BIO_LENGTH {
                    return Err(ApiFailure(
                        StatusCode::BAD_REQUEST,
                        "user.error.bioTooLong",
                        "Bio must be 1000 characters or fewer.",
                    )
                    .into());
                }
                FieldUpdate::Set(text.clone())
            }
            _ => {
                return Err(ApiFailure(
                    StatusCode::BAD_REQUEST,
                    "user.error.badRequest",
                    "Bad request.",
                )
                .into());
            }
        };
        updated_fields.push("bio");
    }

    if let Some(raw_oauth_data) = obj.get("oauthData") {
        if !raw_oauth_data.is_object() {
            return Err(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.oauthDataInvalid",
                "oauthData must be an object.",
            )
            .into());
        }
        profile.oauth_data = Some(raw_oauth_data.clone());
        updated_fields.push("oauthData");
    }

    if updated_fields.is_empty() {
        return Err(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.noUpdatableFields",
            "No updatable fields were provided.",
        )
        .into());
    }

    let name = profile.username.clone();
    let result = match state.store.update(user.user.id, profile).await {
        Ok(result) => result,
        Err(error) if error.kind() == ErrorKind::UniqueViolation => {
            return Err(duplicate(&state.store, name.as_deref(), Some(user.user.id))
                .await
                .into());
        }
        Err(error) => return Err(error.into()),
    };
    let result = result.ok_or_else(unauthorized)?;
    track_user_event(
        state,
        Event {
            name: "user.profile_updated".to_owned(),
            user_id: Some(user.user.id.to_string()),
            properties: Some(Map::from_iter([(
                "fields".to_owned(),
                json!(updated_fields),
            )])),
            ..Event::default()
        },
    );
    let mut reply = response(StatusCode::OK, json!({ "props": result, "user": result }));
    maybe_refresh(state, &credential, &mut reply).await;
    Ok(reply)
}

async fn change_password(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<ChangePassword>,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::PATCH).await?;
    let device = credential.claims.device_id;
    let user = owned(&state, &credential, &id).await.map_err(|error| {
        if matches!(
            error,
            RouteFailure::Static(ApiFailure(status, _, _)) if status.is_server_error()
        ) {
            RouteFailure::Static(password_change_failed())
        } else {
            error
        }
    })?;
    check_account_rate_limit(
        &state,
        bonds.as_ref().map(|Extension(b)| b),
        &format!("auth:account:{}", user.user.id),
        10,
    )
    .await?;
    let password = validate_password_bounds(
        value.new_password,
        "user.error.newPasswordRequired",
        "New password is required.",
    )?;
    if !user.password_hash.is_empty() {
        let current = value
            .current_password
            .filter(|password| !password.is_empty())
            .ok_or(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.currentPasswordRequired",
                "Current password is required.",
            ))?;
        let valid = state
            .passwords
            .verify(current, Some(&user.password_hash))
            .await
            .map_err(|_| password_change_failed())?;
        if !valid {
            return Err(incorrect_current_password().into());
        }
    }
    let hash = state
        .passwords
        .hash(password)
        .await
        .map_err(|error| match error {
            PasswordError::TooLong => ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.passwordTooLong",
                "Password must be at most 72 UTF-8 bytes.",
            ),
            _ => password_change_failed(),
        })?;
    let changed = state
        .store
        .change_password(user.user.id, device, &user.password_hash, &hash)
        .await
        .map_err(|_| password_change_failed())?;
    if !changed {
        return Err(incorrect_current_password().into());
    }
    track_user_event(
        &state,
        Event {
            name: "user.password_changed".to_owned(),
            user_id: Some(user.user.id.to_string()),
            ..Event::default()
        },
    );
    Ok(response(StatusCode::OK, json!({ "success": true })))
}

fn incorrect_current_password() -> ApiFailure {
    ApiFailure(
        StatusCode::FORBIDDEN,
        "user.error.currentPasswordIncorrect",
        "Current password is incorrect.",
    )
}

fn password_change_failed() -> ApiFailure {
    ApiFailure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "user.error.failedToUpdatePassword",
        "Failed to update password.",
    )
}

async fn remove_user(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::DELETE).await?;
    let user = owned(&state, &credential, &id).await?;
    let deleted = state.store.remove_user(user.user.id).await?;
    if !deleted {
        return Err(ApiFailure(
            StatusCode::NOT_FOUND,
            "user.error.notFound",
            "User not found.",
        )
        .into());
    }
    let active_bonds = bonds
        .as_ref()
        .map_or(&state.bonds, |Extension(bonds)| bonds);
    if let Some(payments) = active_bonds
        .get(PAYMENT_RECORD_SERVICE)
        .or_else(|| state.bonds.get(PAYMENT_RECORD_SERVICE))
    {
        let _ = payments.delete_by_user(user.user.id).await;
    }
    track_user_event(
        &state,
        Event {
            name: "user.deleted".to_owned(),
            user_id: Some(user.user.id.to_string()),
            ..Event::default()
        },
    );
    let mut response = response(StatusCode::OK, json!({ "props": { "id": user.user.id } }));
    state.sessions.clear(response.headers_mut());
    Ok(response)
}

async fn devices(
    State(state): State<Arc<Inner>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::GET).await?;
    let query = DeviceQuery::parse(query.as_deref().unwrap_or_default());
    let devices = state
        .store
        .devices(
            credential.claims.user_id,
            credential.claims.device_id,
            &query,
        )
        .await
        .map_err(|_| device_bad_request())?;
    let mut reply = response(StatusCode::OK, json!(devices));
    maybe_refresh(&state, &credential, &mut reply).await;
    Ok(reply)
}

async fn read_device(
    State(state): State<Arc<Inner>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::GET).await?;
    let id = Uuid::parse_str(&id).map_err(|_| unauthorized())?;
    let device = state
        .store
        .device(credential.claims.user_id, id)
        .await?
        .ok_or_else(unauthorized)?;
    let mut reply = response(StatusCode::OK, json!({ "props": device }));
    maybe_refresh(&state, &credential, &mut reply).await;
    Ok(reply)
}

async fn update_device(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::PATCH).await?;
    let id = Uuid::parse_str(&id).map_err(|_| unauthorized())?;
    if !state
        .store
        .has_device(credential.claims.user_id, id)
        .await?
    {
        return Err(unauthorized().into());
    }
    if !value.is_object() {
        return Err(device_bad_request().into());
    }
    let fields: DeviceUpdate = serde_json::from_value(value).map_err(|_| device_bad_request())?;
    let device = state
        .store
        .update_device(credential.claims.user_id, id, fields)
        .await
        .map_err(|_| device_bad_request())?
        .ok_or(ApiFailure(
            StatusCode::NOT_FOUND,
            "device.error.notFound",
            "Device not found.",
        ))?;
    if device.fields.push_subscription.is_some() || device.fields.has_push_subscription.is_some() {
        let mut properties =
            Map::from_iter([("deviceId".to_owned(), Value::String(id.to_string()))]);
        if let Some(enabled) = device.fields.has_push_subscription {
            properties.insert("hasPushSubscription".to_owned(), Value::Bool(enabled));
        }
        state.store.track_device_event(
            bonds.as_ref().map(|Extension(bonds)| bonds),
            Event {
                name: "device.push_subscribed".to_owned(),
                properties: Some(properties),
                ..Event::default()
            },
        );
    }
    let mut reply = response(StatusCode::OK, json!({ "props": device }));
    maybe_refresh(&state, &credential, &mut reply).await;
    Ok(reply)
}

fn device_bad_request() -> ApiFailure {
    ApiFailure(
        StatusCode::BAD_REQUEST,
        "device.error.badRequest",
        "Bad request.",
    )
}

async fn remove_device(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::DELETE).await?;
    let id = Uuid::parse_str(&id).map_err(|_| unauthorized())?;
    if !state
        .store
        .has_device(credential.claims.user_id, id)
        .await?
    {
        return Err(unauthorized().into());
    }
    if !state.store.revoke(credential.claims.user_id, id).await? {
        return Err(ApiFailure(
            StatusCode::NOT_FOUND,
            "device.error.notFound",
            "Device not found.",
        )
        .into());
    }
    state.store.track_device_event(
        bonds.as_ref().map(|Extension(bonds)| bonds),
        Event {
            name: "device.deleted".to_owned(),
            properties: Some(Map::from_iter([(
                "deviceId".to_owned(),
                Value::String(id.to_string()),
            )])),
            ..Event::default()
        },
    );
    Ok(response(StatusCode::OK, json!({ "props": { "id": id } })))
}

async fn logout(State(state): State<Arc<Inner>>, headers: HeaderMap) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::POST).await?;
    state
        .store
        .revoke(credential.claims.user_id, credential.claims.device_id)
        .await?;
    let mut response = response(StatusCode::OK, json!({ "success": true }));
    state.sessions.clear(response.headers_mut());
    Ok(response)
}

async fn totp_step(
    provider: &dyn TwoFactorProvider,
    secret: &str,
    token: &str,
    after_time_step: Option<u64>,
    key: &'static str,
    on_provider_error: fn() -> ApiFailure,
) -> Result<i64, ApiFailure> {
    let secret = SecretValue::new(secret);
    let result = provider
        .verify(Verify {
            secret: &secret,
            token,
            after_time_step,
            epoch_tolerance: None,
        })
        .await
        .map_err(|_| on_provider_error())?;
    match result {
        Verification::Accepted(step) => i64::try_from(step).map_err(|_| on_provider_error()),
        Verification::Rejected(_) => Err(invalid_code(key)),
    }
}

async fn two_factor(
    State(state): State<Arc<Inner>>,
    bonds: Option<Extension<Arc<Registry>>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<TwoFactorAction>,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::POST).await?;
    let user = owned(&state, &credential, &id).await?;
    check_account_rate_limit(
        &state,
        bonds.as_ref().map(|Extension(b)| b),
        &format!("auth:2fa:{}", user.user.id),
        5,
    )
    .await?;
    let enable = match value.action.as_deref() {
        Some("setup") => {
            let secret = state
                .two_factor
                .generate_secret()
                .map_err(|_| two_factor_operation_failed())?;
            let username = user
                .user
                .username
                .unwrap_or_else(|| user.user.id.to_string());
            let urls = state
                .two_factor
                .get_urls(Enrollment {
                    username: &username,
                    service: &state.application_name,
                    secret: &secret,
                })
                .await
                .map_err(|_| two_factor_operation_failed())?;
            state
                .store
                .prepare_two_factor(user.user.id, secret.expose())
                .await?;
            return Ok(response(
                StatusCode::OK,
                json!({
                    "keyUrl": urls.key_url.expose(),
                    "QRImageUrl": urls.qr_image_url.expose(),
                    "secret": secret.expose(),
                }),
            ));
        }
        Some("enable") => true,
        Some("disable") => false,
        _ => {
            return Err(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.invalidAction",
                "Invalid action. Use setup, enable, or disable.",
            )
            .into());
        }
    };
    let token = value
        .token
        .as_deref()
        .filter(|token| !token.is_empty())
        .ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.tokenRequired",
            "Token is required.",
        ))?;
    let secret = if enable {
        user.pending_two_factor_secret.as_deref().ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.noPendingTwoFactorSetup",
            "No pending two-factor setup.",
        ))?
    } else {
        user.two_factor_secret.as_deref().ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.twoFactorNotEnabled",
            "Two-factor is not enabled.",
        ))?
    };
    let step = totp_step(
        &*state.two_factor,
        secret,
        token,
        user.last_two_factor_step,
        "user.error.invalidToken",
        two_factor_operation_failed,
    )
    .await?;
    if !state
        .store
        .change_two_factor(user.user.id, secret, step, enable)
        .await?
    {
        return Err(invalid_code("user.error.invalidToken").into());
    }
    track_user_event(
        &state,
        Event {
            name: if enable {
                "user.two_factor_enabled"
            } else {
                "user.two_factor_disabled"
            }
            .to_owned(),
            user_id: Some(user.user.id.to_string()),
            ..Event::default()
        },
    );
    Ok(response(
        StatusCode::OK,
        json!({ "twoFactorEnabled": enable }),
    ))
}

#[derive(Deserialize)]
struct CreateKey {
    name: String,
    #[serde(default)]
    scopes: Vec<String>,
    expires_at: Option<String>,
}

fn missing_key() -> ApiFailure {
    ApiFailure(
        StatusCode::NOT_FOUND,
        "resource.error.notFound",
        "API key not found.",
    )
}

async fn list_keys(State(state): State<Arc<Inner>>, headers: HeaderMap) -> ResultResponse {
    let session = authenticate(&state, &headers, &Method::GET).await?;
    let keys = state.api_keys.list(session.claims.user_id).await?;
    Ok(response(StatusCode::OK, json!(keys)))
}

async fn issue_key(
    State(state): State<Arc<Inner>>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<CreateKey>,
) -> ResultResponse {
    let session = authenticate(&state, &headers, &Method::POST).await?;
    let name = value.name.trim();
    if name.is_empty()
        || name.len() > 255
        || value.scopes.len() > 100
        || value
            .scopes
            .iter()
            .any(|scope| scope.is_empty() || scope.len() > 128)
    {
        return Err(ApiFailure(
            StatusCode::BAD_REQUEST,
            "resource.error.badRequest",
            "Invalid API key name or scopes.",
        )
        .into());
    }
    let expires = value
        .expires_at
        .as_deref()
        .map(DateTime::parse_from_rfc3339)
        .transpose()
        .map_err(|_| {
            ApiFailure(
                StatusCode::BAD_REQUEST,
                "resource.error.badRequest",
                "Invalid API key expiration.",
            )
        })?
        .map(|expires| expires.to_utc());
    let key = state
        .api_keys
        .create(session.claims.user_id, name, &value.scopes, expires)
        .await?;
    Ok(response(StatusCode::CREATED, json!(key)))
}

async fn rotate_key(
    State(state): State<Arc<Inner>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ResultResponse {
    let session = authenticate(&state, &headers, &Method::POST).await?;
    let id = Uuid::parse_str(&id).map_err(|_| missing_key())?;
    let key = state
        .api_keys
        .rotate(session.claims.user_id, id)
        .await?
        .ok_or_else(missing_key)?;
    Ok(response(StatusCode::CREATED, json!(key)))
}

async fn revoke_key(
    State(state): State<Arc<Inner>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ResultResponse {
    let session = authenticate(&state, &headers, &Method::DELETE).await?;
    let id = Uuid::parse_str(&id).map_err(|_| missing_key())?;
    if !state.api_keys.revoke(session.claims.user_id, id).await? {
        return Err(missing_key().into());
    }
    Ok(response(StatusCode::OK, json!({ "success": true })))
}
