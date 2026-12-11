#[path = "device_push_route.rs"]
mod device_push;
#[path = "oauth_route.rs"]
mod oauth;
#[path = "password_reset_route.rs"]
mod password_reset;

pub use password_reset::PasswordResetEmail;

use std::collections::HashMap;
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Path, RawQuery, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Extension, Json, Router};
use chrono::DateTime;
use molecule_api::analytics::Event;
use molecule_api::bond::Registry;
use molecule_api::config::CONFIG;
use molecule_api::database::{Database, DatabaseError, ErrorKind};
use molecule_api::jwt::{Algorithm, DEFAULT_EXPIRES_IN, JWT, configured_expiry};
use molecule_api::middleware::body::JsonBody;
use molecule_api::password::PasswordProvider;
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
use crate::store::{PrivateUser, ProfileInput, Store, User};
use crate::{DEVICE, DeviceService};

/// Auth settings. Production cookies require HTTPS and have host-only names.
pub struct AuthConfig {
    pub secure_cookies: bool,
    pub trusted_origins: Vec<HeaderValue>,
    pub application_name: String,
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            secure_cookies: true,
            trusted_origins: Vec::new(),
            application_name: "Molecule".to_owned(),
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

struct Inner {
    store: Store,
    api_keys: ApiKeys,
    passwords: Passwords,
    two_factor: Arc<dyn TwoFactorProvider>,
    sessions: Sessions,
    application_name: String,
    attempts: Mutex<HashMap<IpAddr, (Instant, u16)>>,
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
            .map_err(StartupError::Database)?;
        let api_keys = ApiKeys::open_for_columns(database, store.columns())
            .await
            .map_err(StartupError::Database)?;
        let sessions = Sessions::new(
            registry,
            config.secure_cookies,
            config.trusted_origins,
            lifetime,
        );
        Ok(Self(
            Arc::new(Inner {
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

    pub(crate) async fn verified_credential(
        &self,
        headers: &HeaderMap,
        method: &Method,
    ) -> Result<Credential, AuthenticationError> {
        authenticate(&self.0, headers, method)
            .await
            .map_err(|error| {
                if error.0 == StatusCode::UNAUTHORIZED {
                    AuthenticationError::Unauthorized
                } else {
                    AuthenticationError::Unavailable
                }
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
struct ApiFailure(StatusCode, &'static str, &'static str);

type ResultResponse = Result<Response, ApiFailure>;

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

impl From<DatabaseError> for ApiFailure {
    fn from(_error: DatabaseError) -> Self {
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "resource.error.unknownError",
            "Something went wrong.",
        )
    }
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

fn response(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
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
    let allowed = {
        let mut guard = state
            .attempts
            .lock()
            .expect("auth rate limit lock poisoned");
        let now = Instant::now();
        let window = Duration::from_secs(900);
        if guard.len() >= 4096 {
            guard.retain(|_, entry| now.duration_since(entry.0) < window);
        }
        if guard.len() >= 4096 && !guard.contains_key(&address) {
            false
        } else {
            let entry = guard.entry(address).or_insert((now, 0));
            if now.duration_since(entry.0) >= window {
                *entry = (now, 0);
            }
            entry.1 = entry.1.saturating_add(1);
            entry.1 <= 60
        }
    };
    if allowed {
        Ok(next.run(request).await)
    } else {
        Err(ApiFailure(
            StatusCode::TOO_MANY_REQUESTS,
            "user.error.tooManyRequests",
            "Too many attempts. Please wait and try again.",
        ))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignUp {
    username: Option<String>,
    email: Option<String>,
    name: Option<String>,
    password: Option<String>,
    device_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogIn {
    username: Option<String>,
    email: Option<String>,
    password: Option<String>,
    password_reset_token: Option<String>,
    device_name: Option<String>,
    two_factor_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProfile {
    username: Option<String>,
    email: Option<String>,
    name: Option<String>,
    avatar: Option<String>,
    bio: Option<String>,
    current_password: Option<String>,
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

fn username(raw: Option<String>) -> Result<Option<String>, ApiFailure> {
    raw.map(|raw| {
        let name: String = raw.trim().chars().take(255).collect();
        if name.is_empty()
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
        {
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

fn email(raw: Option<String>) -> Result<Option<String>, ApiFailure> {
    raw.map(|raw| {
        normalized_email(&raw).ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.emailInvalid",
            "Invalid email address.",
        ))
    })
    .transpose()
}

fn device_name(name: Option<String>) -> String {
    name.filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Unknown".to_owned())
        .chars()
        .take(255)
        .collect()
}

fn password(value: Option<String>) -> Result<String, ApiFailure> {
    let password = value.filter(|value| !value.is_empty()).ok_or(ApiFailure(
        StatusCode::BAD_REQUEST,
        "user.error.passwordRequired",
        "Password is required.",
    ))?;
    if password.chars().count() < 8 {
        return Err(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.passwordTooShort",
            "Password must be at least 8 characters.",
        ));
    }
    if password.len() > 72 {
        return Err(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.passwordTooLong",
            "Password must be at most 72 UTF-8 bytes.",
        ));
    }
    Ok(password)
}

async fn duplicate(store: &Store, name: Option<&str>, owner: Option<Uuid>) -> ApiFailure {
    if let Ok(Some(user)) = store.lookup(name, None).await {
        if Some(user.user.id) != owner {
            return ApiFailure(
                StatusCode::FORBIDDEN,
                "user.error.usernameUnavailable",
                "Username is unavailable.",
            );
        }
    }
    ApiFailure(
        StatusCode::FORBIDDEN,
        "user.error.emailAlreadyRegistered",
        "Email is already registered.",
    )
}

async fn register(
    State(state): State<Arc<Inner>>,
    JsonBody { value, .. }: JsonBody<SignUp>,
) -> ResultResponse {
    let password = password(value.password)?;
    let profile = ProfileInput {
        username: username(value.username)?,
        email: email(value.email)?,
        name: value.name.map(|name| name.chars().take(255).collect()),
        ..ProfileInput::default()
    };
    let name = profile.username.clone();
    let hash = state.passwords.hash(password).await.map_err(|_| {
        ApiFailure(
            StatusCode::SERVICE_UNAVAILABLE,
            "user.error.failedToHashPassword",
            "Could not hash the password.",
        )
    })?;
    let device_name = device_name(value.device_name);
    let (user, device) = match state.store.register(profile, &hash, &device_name).await {
        Ok(result) => result,
        Err(error) if error.kind() == ErrorKind::UniqueViolation => {
            return Err(duplicate(&state.store, name.as_deref(), None).await);
        }
        Err(error) => return Err(error.into()),
    };
    signed_in(&state, StatusCode::CREATED, user, device).await
}

async fn login(
    State(state): State<Arc<Inner>>,
    JsonBody { value, .. }: JsonBody<LogIn>,
) -> ResultResponse {
    let email = value.email.map(|value| value.trim().to_ascii_lowercase());
    let user = state
        .store
        .lookup(value.username.as_deref(), email.as_deref())
        .await?;
    let supplied = value.password.unwrap_or_default();
    let verified = state
        .passwords
        .verify(
            supplied,
            user.as_ref().map(|user| user.password_hash.as_str()),
        )
        .await
        .map_err(|_| {
            ApiFailure(
                StatusCode::SERVICE_UNAVAILABLE,
                "user.error.failedToLogIn",
                "Could not log in.",
            )
        })?;
    let user = user.ok_or_else(invalid_credentials)?;
    let reset = if verified {
        None
    } else {
        let token = value
            .password_reset_token
            .as_deref()
            .filter(|token| !token.is_empty())
            .ok_or_else(invalid_credentials)?;
        let reset = password_reset::valid_credential(&state.store, token)
            .await?
            .filter(|reset| reset.id == user.user.id)
            .ok_or_else(invalid_credentials)?;
        Some(reset)
    };
    if user.user.two_factor_enabled {
        let Some(token) = value.two_factor_token.as_deref() else {
            return Ok(response(
                StatusCode::PARTIAL_CONTENT,
                json!({ "twoFactorRequired": true }),
            ));
        };
        let secret = user.two_factor_secret.as_deref().ok_or_else(unavailable)?;
        let step = totp_step(
            &*state.two_factor,
            secret,
            token,
            user.last_two_factor_step,
            "user.error.invalidTwoFactorToken",
        )
        .await?;
        if !state
            .store
            .consume_two_factor(user.user.id, secret, step)
            .await?
        {
            return Err(invalid_code("user.error.invalidTwoFactorToken"));
        }
    }
    let device = state
        .store
        .login(&user, &device_name(value.device_name), reset.as_ref())
        .await?
        .ok_or_else(invalid_credentials)?;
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
) -> Result<Credential, ApiFailure> {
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
        return Err(unauthorized());
    }
    Ok(credential)
}

async fn current(State(state): State<Arc<Inner>>, headers: HeaderMap) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::GET).await?;
    let private = state
        .store
        .find(credential.claims.user_id)
        .await?
        .ok_or_else(unauthorized)?;
    let mut body = json!({ "props": private.user, "user": private.user,
        "twoFactorEnabled": private.user.two_factor_enabled,
        "hasPendingTwoFactor": private.pending_two_factor_secret.is_some() });
    if let Some(token) = &credential.bearer {
        body["accessToken"] = json!(token);
    }
    let mut response = response(StatusCode::OK, body);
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
            Sessions::send_header(response.headers_mut(), &token);
        } else {
            state
                .sessions
                .send_cookies(response.headers_mut(), &claims, &token);
        }
    }
    Ok(response)
}

async fn read(
    State(state): State<Arc<Inner>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::GET).await?;
    let user = owned(&state, credential, &id).await?;
    Ok(response(StatusCode::OK, json!({ "props": user.user })))
}

async fn owned(state: &Inner, credential: Credential, id: &str) -> Result<PrivateUser, ApiFailure> {
    let user = credential.claims.user_id;
    if id != "me" && Uuid::parse_str(id).ok() != Some(user) {
        return Err(unauthorized());
    }
    state.store.find(user).await?.ok_or_else(unauthorized)
}

async fn update_self(
    State(state): State<Arc<Inner>>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<UpdateProfile>,
) -> ResultResponse {
    update_profile(&state, &headers, "me", value).await
}

async fn update(
    State(state): State<Arc<Inner>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<UpdateProfile>,
) -> ResultResponse {
    update_profile(&state, &headers, &id, value).await
}

async fn update_profile(
    state: &Inner,
    headers: &HeaderMap,
    id: &str,
    body: UpdateProfile,
) -> ResultResponse {
    let credential = authenticate(state, headers, &Method::PATCH).await?;
    let user = owned(state, credential, id).await?;
    let email = email(body.email)?;
    if email.is_some() && user.user.email != email {
        let supplied = body.current_password.ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.currentPasswordRequired",
            "Current password is required.",
        ))?;
        let verified = state
            .passwords
            .verify(supplied, Some(&user.password_hash))
            .await
            .map_err(|_| invalid_credentials())?;
        if !verified {
            return Err(incorrect_current_password());
        }
    }
    let profile = ProfileInput {
        username: username(body.username)?,
        name: body.name.map(|name| name.chars().take(255).collect()),
        email,
        avatar: body
            .avatar
            .map(|value| value.chars().take(256 * 1024).collect()),
        bio: body.bio.map(|value| value.chars().take(1000).collect()),
    };
    let name = profile.username.clone();
    let result = match state.store.update(user.user.id, profile).await {
        Ok(result) => result,
        Err(error) if error.kind() == ErrorKind::UniqueViolation => {
            return Err(duplicate(&state.store, name.as_deref(), Some(user.user.id)).await);
        }
        Err(error) => return Err(error.into()),
    };
    let result = result.ok_or_else(unauthorized)?;
    Ok(response(
        StatusCode::OK,
        json!({ "props": result, "user": result }),
    ))
}

async fn change_password(
    State(state): State<Arc<Inner>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<ChangePassword>,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::PATCH).await?;
    let device = credential.claims.device_id;
    let user = owned(&state, credential, &id).await.map_err(|error| {
        if error.0.is_server_error() {
            password_change_failed()
        } else {
            error
        }
    })?;
    let password = value
        .new_password
        .filter(|password| !password.is_empty())
        .ok_or(ApiFailure(
            StatusCode::BAD_REQUEST,
            "user.error.newPasswordRequired",
            "New password is required.",
        ))?;
    match password.encode_utf16().count() {
        0..8 => {
            return Err(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.passwordTooShort",
                "Password must be at least 8 characters",
            ));
        }
        1025.. => {
            return Err(ApiFailure(
                StatusCode::BAD_REQUEST,
                "user.error.passwordTooLong",
                "Password must be at most 1024 characters",
            ));
        }
        _ => {}
    }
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
            return Err(incorrect_current_password());
        }
    }
    let hash = state
        .passwords
        .hash(password)
        .await
        .map_err(|_| password_change_failed())?;
    let changed = state
        .store
        .change_password(user.user.id, device, &user.password_hash, &hash)
        .await
        .map_err(|_| password_change_failed())?;
    if !changed {
        return Err(incorrect_current_password());
    }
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
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::DELETE).await?;
    let user = owned(&state, credential, &id).await?;
    state.store.remove_user(user.user.id).await?;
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
    Ok(response(StatusCode::OK, json!(devices)))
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
    Ok(response(StatusCode::OK, json!({ "props": device })))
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
    if !value.is_object() {
        return Err(device_bad_request());
    }
    let fields: DeviceUpdate = serde_json::from_value(value).map_err(|_| device_bad_request())?;
    let device = state
        .store
        .update_device(credential.claims.user_id, id, fields)
        .await
        .map_err(|_| device_bad_request())?
        .ok_or_else(unauthorized)?;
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
    Ok(response(StatusCode::OK, json!({ "props": device })))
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
        return Err(unauthorized());
    }
    state.store.revoke(credential.claims.user_id, id).await?;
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
        .map_err(|_| unavailable())?;
    match result {
        Verification::Accepted(step) => i64::try_from(step).map_err(|_| unavailable()),
        Verification::Rejected(_) => Err(invalid_code(key)),
    }
}

async fn two_factor(
    State(state): State<Arc<Inner>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<TwoFactorAction>,
) -> ResultResponse {
    let credential = authenticate(&state, &headers, &Method::POST).await?;
    let user = owned(&state, credential, &id).await?;
    let enable = match value.action.as_deref() {
        Some("setup") => {
            let secret = state
                .two_factor
                .generate_secret()
                .map_err(|_| unavailable())?;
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
                .map_err(|_| unavailable())?;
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
            ));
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
    )
    .await?;
    if !state
        .store
        .change_two_factor(user.user.id, secret, step, enable)
        .await?
    {
        return Err(invalid_code("user.error.invalidToken"));
    }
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
        ));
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
        return Err(missing_key());
    }
    Ok(response(StatusCode::OK, json!({ "success": true })))
}
