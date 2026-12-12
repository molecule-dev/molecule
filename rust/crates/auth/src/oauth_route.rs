use std::net::IpAddr;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use molecule_api::analytics::{ANALYTICS, Event, User as AnalyticsUser};
use molecule_api::bond::Registry;
use molecule_api::i18n::{Interpolation, TranslateOptions, Values, translate};
use molecule_api::middleware::body::JsonBody;
use molecule_api::middleware::cookies::Cookies;
use molecule_api::oauth::{AuthorizeParams, OAUTH, PkceMethod, VerifyParams};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use url::Url;

use crate::store::OAuthLogin;

use super::{ApiFailure, Auth, Inner, StartupError, device_name, rate_limit, response};

const OAUTH_COOKIE_TTL: i64 = 5 * 60;
const FLOW_COOKIE_NAMES: [&str; 3] = ["oauth_state", "oauth_verifier", "oauth_redirect"];

#[derive(Clone)]
struct OAuthState {
    auth: Arc<Inner>,
    registry: Arc<Registry>,
    origin: Option<String>,
}

impl Auth {
    /// A named OAuth bond chooses the provider. The optional application origin must be trusted configuration.
    pub fn oauth_router(
        &self,
        registry: Arc<Registry>,
        app_origin: Option<&str>,
    ) -> Result<Router, StartupError> {
        let origin = app_origin
            .filter(|value| !value.is_empty())
            .map(normalize_origin)
            .transpose()?;
        let state = OAuthState {
            auth: self.0.clone(),
            registry,
            origin,
        };
        Ok(Router::new()
            .route("/users/oauth/{provider}", get(authorize))
            .route("/users/log-in/oauth", post(login))
            .route_layer(middleware::from_fn_with_state(self.0.clone(), rate_limit))
            .with_state(state))
    }
}

fn safe_endpoint(url: &Url) -> bool {
    let safe_transport = url.scheme() == "https"
        || url.scheme() == "http"
            && url.host_str().is_some_and(|host| {
                host == "localhost"
                    || host
                        .trim_matches(['[', ']'])
                        .parse::<IpAddr>()
                        .is_ok_and(|address| address.is_loopback())
            });
    safe_transport
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

fn normalize_origin(origin: &str) -> Result<String, StartupError> {
    let parsed = Url::parse(origin).map_err(|_| StartupError::InvalidOAuthOrigin)?;
    if !safe_endpoint(&parsed) || parsed.path() != "/" || parsed.query().is_some() {
        return Err(StartupError::InvalidOAuthOrigin);
    }
    Ok(parsed.origin().ascii_serialization())
}

fn redirect_path(candidate: Option<&str>) -> &str {
    candidate
        .filter(|path| {
            path.starts_with('/')
                && !path.starts_with("//")
                && !path.contains(['\\', '#'])
                && path.len() <= 1024
                && !path.chars().any(char::is_control)
        })
        .unwrap_or_default()
}

fn random_bytes() -> Result<[u8; 32], ApiFailure> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| oauth_failed())?;
    Ok(random)
}

fn hash(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(value.as_bytes()))
}

fn hex_state(random: [u8; 32]) -> String {
    use std::fmt::Write as _;
    let mut state = String::with_capacity(64);
    for value in random {
        let _ = write!(state, "{value:02x}");
    }
    state
}

fn bad_request() -> ApiFailure {
    ApiFailure(
        StatusCode::BAD_REQUEST,
        "user.error.badRequest",
        "Bad request.",
    )
}

fn oauth_failed() -> ApiFailure {
    ApiFailure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "user.error.oauthLoginFailed",
        "OAuth login failed.",
    )
}

fn state_mismatch() -> ApiFailure {
    ApiFailure(
        StatusCode::FORBIDDEN,
        "user.error.oauthStateMismatch",
        "OAuth state mismatch — possible CSRF attack",
    )
}

fn verification_failed() -> ApiFailure {
    ApiFailure(
        StatusCode::FORBIDDEN,
        "user.error.oauthVerificationFailed",
        "OAuth verification failed.",
    )
}

fn email_collision() -> ApiFailure {
    ApiFailure(
        StatusCode::CONFLICT,
        "user.error.oauthEmailCollision",
        "An account already exists for this email. Please sign in with your original method, then link this provider from your account settings.",
    )
}

fn configured(state: &OAuthState, status: StatusCode, provider: &str) -> Response {
    let key = "user.error.oauthServerNotConfigured";
    let values = Values::from([(
        "server".to_owned(),
        Interpolation::Text(provider.to_owned()),
    )]);
    let error = translate(
        &state.registry,
        key,
        Some(&values),
        TranslateOptions {
            default_value: Some("OAuth server {{server}} is not configured."),
            ..TranslateOptions::default()
        },
    );
    response(status, json!({"error":error,"errorKey":key}))
}

#[derive(Deserialize)]
struct StartQuery {
    redirect_to: Option<String>,
}

async fn authorize(
    State(state): State<OAuthState>,
    Path(name): Path<String>,
    Query(query): Query<StartQuery>,
) -> Result<Response, ApiFailure> {
    if name.is_empty() || name.len() > 128 {
        return Err(bad_request());
    }
    let Some(provider) = state.registry.get_named(OAUTH, &name) else {
        return Ok(configured(&state, StatusCode::NOT_FOUND, &name));
    };
    let nonce = hex_state(random_bytes()?);
    let verifier = URL_SAFE_NO_PAD.encode(random_bytes()?);
    let challenge = hash(&verifier);
    let path = redirect_path(query.redirect_to.as_deref());
    let redirect = state
        .origin
        .as_ref()
        .map(|origin| format!("{origin}{path}"));
    let Some(authorization) = provider
        .authorize_url(AuthorizeParams {
            redirect_uri: redirect.as_deref(),
            state: &nonce,
            code_challenge: Some(&challenge),
            code_challenge_method: PkceMethod::S256,
        })
        .map_err(|_| oauth_failed())?
    else {
        return Ok(configured(&state, StatusCode::SERVICE_UNAVAILABLE, &name));
    };
    let authorization = Url::parse(&authorization).map_err(|_| oauth_failed())?;
    if !safe_endpoint(&authorization) {
        return Err(oauth_failed());
    }
    let mut location = HeaderValue::from_str(authorization.as_str()).map_err(|_| oauth_failed())?;
    location.set_sensitive(true);
    state
        .auth
        .store
        .save_oauth_flow(
            &hash(&nonce),
            &challenge,
            &name,
            path,
            Utc::now().timestamp() + OAUTH_COOKIE_TTL,
        )
        .await
        .map_err(|_| oauth_failed())?;
    let mut reply = (StatusCode::FOUND, [(header::LOCATION, location)]).into_response();
    reply
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    let encoded_path = utf8_percent_encode(path, NON_ALPHANUMERIC).to_string();
    for (name, value) in FLOW_COOKIE_NAMES.into_iter().zip([
        nonce.as_str(),
        verifier.as_str(),
        encoded_path.as_str(),
    ]) {
        state.auth.sessions.cookie(
            reply.headers_mut(),
            state.auth.sessions.name(name),
            value,
            true,
            OAUTH_COOKIE_TTL,
        );
    }
    Ok(reply)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginRequest {
    server: Option<String>,
    code: Option<String>,
    state: Option<String>,
    device_name: Option<String>,
}

async fn login(
    State(state): State<OAuthState>,
    cookies: Cookies,
    JsonBody { value: request, .. }: JsonBody<LoginRequest>,
) -> Response {
    let validated = finish(&state, &cookies, request).await;
    let mut reply = validated.unwrap_or_else(IntoResponse::into_response);
    for name in FLOW_COOKIE_NAMES {
        let effective = state.auth.sessions.name(name);
        state
            .auth
            .sessions
            .cookie(reply.headers_mut(), effective, "", true, 0);
        if effective != name {
            state
                .auth
                .sessions
                .cookie(reply.headers_mut(), name, "", true, 0);
        }
    }
    reply
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    reply
}

async fn finish(
    state: &OAuthState,
    cookies: &Cookies,
    request: LoginRequest,
) -> Result<Response, ApiFailure> {
    let name = request
        .server
        .as_deref()
        .filter(|name| !name.is_empty() && name.len() <= 128)
        .ok_or_else(bad_request)?;
    let code = request
        .code
        .as_deref()
        .filter(|code| !code.is_empty())
        .ok_or_else(bad_request)?;
    let parse_cookie = |name| {
        cookies
            .get(state.auth.sessions.name(name))
            .and_then(|value| value.as_str())
    };
    let nonce = request
        .state
        .as_deref()
        .filter(|state| state.len() == 64 && state.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(state_mismatch)?;
    let cookie_nonce = parse_cookie("oauth_state").ok_or_else(state_mismatch)?;
    if !bool::from(nonce.as_bytes().ct_eq(cookie_nonce.as_bytes())) {
        return Err(state_mismatch());
    }
    let verifier = parse_cookie("oauth_verifier")
        .filter(|code| {
            code.len() == 43
                && code
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
        .ok_or_else(state_mismatch)?;
    let path = redirect_path(parse_cookie("oauth_redirect"));
    let consumed = state
        .auth
        .store
        .consume_oauth_flow(&hash(nonce), &hash(verifier), name, path)
        .await
        .map_err(|_| oauth_failed())?;
    if !consumed {
        return Err(state_mismatch());
    }
    let Some(provider) = state.registry.get_named(OAUTH, name) else {
        return Ok(configured(state, StatusCode::BAD_REQUEST, name));
    };
    let redirect = state
        .origin
        .as_ref()
        .map(|origin| format!("{origin}{path}"));
    let props = provider
        .verify(VerifyParams {
            code,
            code_verifier: Some(verifier),
            redirect_uri: redirect.as_deref(),
        })
        .await
        .map_err(|_| oauth_failed())?
        .filter(|props| {
            props.oauth_server == name
                && !props.oauth_id.trim().is_empty()
                && props.oauth_id.len() <= 1024
        })
        .ok_or_else(verification_failed)?;
    match state
        .auth
        .store
        .oauth_login(
            &props,
            &device_name(request.device_name),
            &state.auth.api_keys,
        )
        .await
        .map_err(|_| oauth_failed())?
    {
        OAuthLogin::EmailCollision => Err(email_collision()),
        OAuthLogin::TwoFactorRequired => Ok(response(
            StatusCode::FORBIDDEN,
            json!({
                "error":"Two-factor authentication is enabled on this account. Sign in with your email and password to continue.",
                "errorKey":"user.error.twoFactorRequiresPassword","twoFactorRequired":true,
            }),
        )),
        OAuthLogin::SignedIn {
            user,
            device,
            new_device,
            created_user,
            linked,
            oauth_server,
            oauth_id,
        } => {
            if new_device {
                state.auth.store.track_device_event(
                    Some(&state.registry),
                    Event {
                        name: "device.registered".to_owned(),
                        user_id: Some(user.id.to_string()),
                        properties: Some(serde_json::Map::from_iter([(
                            "deviceId".to_owned(),
                            serde_json::Value::String(device.to_string()),
                        )])),
                        ..Event::default()
                    },
                );
            }
            if let Some(analytics) = state.registry.get(ANALYTICS) {
                let user_id = user.id.to_string();
                let provider_name = oauth_server.clone();
                let email = user.email.clone();
                let display_name = user.name.clone();
                tokio::spawn(async move {
                    if linked {
                        let _ = analytics
                            .track(Event {
                                name: "user.oauth_linked".to_owned(),
                                user_id: Some(user_id.clone()),
                                properties: Some(serde_json::Map::from_iter([(
                                    "provider".to_owned(),
                                    serde_json::Value::String(provider_name.clone()),
                                )])),
                                ..Event::default()
                            })
                            .await;
                    }
                    let event_name = if created_user {
                        "user.signup"
                    } else {
                        "user.login"
                    };
                    let _ = analytics
                        .track(Event {
                            name: event_name.to_owned(),
                            user_id: Some(user_id.clone()),
                            properties: Some(serde_json::Map::from_iter([
                                (
                                    "method".to_owned(),
                                    serde_json::Value::String("oauth".to_owned()),
                                ),
                                (
                                    "provider".to_owned(),
                                    serde_json::Value::String(provider_name),
                                ),
                            ])),
                            ..Event::default()
                        })
                        .await;
                    if created_user {
                        let _ = analytics
                            .identify(AnalyticsUser {
                                user_id,
                                email,
                                name: display_name,
                                traits: None,
                            })
                            .await;
                    }
                });
            }
            let extra = serde_json::Map::from_iter([
                (
                    "oauthServer".to_owned(),
                    serde_json::Value::String(oauth_server),
                ),
                ("oauthId".to_owned(), serde_json::Value::String(oauth_id)),
            ]);
            let (claims, token) = state
                .auth
                .sessions
                .issue_with_extra(user.id, device, extra)
                .await
                .map_err(|_| {
                    ApiFailure(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "user.error.failedToCreateSession",
                        "Could not create a session.",
                    )
                })?;
            let mut reply = (StatusCode::OK, Json(json!({"props":user}))).into_response();
            state
                .auth
                .sessions
                .send(reply.headers_mut(), &claims, &token);
            Ok(reply)
        }
    }
}
