use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Form, Json, Router,
    extract::Query,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
    bond::Registry,
    http::HttpError,
    oauth::{AuthorizeParams, OAuthProvider, PkceMethod, VerifyParams},
    secrets::{Definitions, SecretValue},
};
use molecule_api_oauth_external::{ExternalOAuth, Kind, Options};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::timeout;
use url::Url;

const CLIENT: &str = "rust-twitter-fixture-client";
const SECRET: &str = "rust-twitter-fixture-secret";
const REDIRECT: &str = "https://example.invalid/rust-twitter-callback";
const VERIFIER: &str = "rust-oauth-pkce-fixture-abcdefghijk0123456789";

#[tokio::test]
async fn twitter_oauth_contract_uses_pkce_basic_exchange_and_unverified_profile_email() {
    let profile_calls = Arc::new(AtomicUsize::new(0));
    let token = post(
        |headers: HeaderMap, Form(body): Form<BTreeMap<String, String>>| async move {
            let encoded = headers[header::AUTHORIZATION]
                .to_str()
                .unwrap()
                .strip_prefix("Basic ")
                .unwrap();
            let decoded = STANDARD.decode(encoded).unwrap();
            assert_eq!(decoded, format!("{CLIENT}:{SECRET}").as_bytes());
            assert_eq!(body["client_id"], CLIENT);
            assert_eq!(body["grant_type"], "authorization_code");
            assert_eq!(body["redirect_uri"], REDIRECT);
            assert_eq!(body["code_verifier"], VERIFIER);
            assert!(!body.contains_key("client_secret"));
            match body["code"].as_str() {
            "rust-accepted-code" => Json(json!({"access_token":"rust-fixture-twitter-bearer"})).into_response(),
            "rust-no-token" => Json(json!({"error":"invalid_grant"})).into_response(),
            "rust-expired-code" => (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_request","error_description":"Value passed for the authorization code was invalid, or expired."}))).into_response(),
            "rust-unsupported" => (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_request","error_description":"Missing redirect parameter"}))).into_response(),
            _ => panic!("unexpected synthetic token exchange"),
        }
        },
    );
    let profile = get({
        let calls = profile_calls.clone();
        move |headers: HeaderMap, Query(query): Query<BTreeMap<String, String>>| {
            calls.fetch_add(1, Ordering::SeqCst);
            async move {
                assert_eq!(
                    headers[header::AUTHORIZATION],
                    "Bearer rust-fixture-twitter-bearer"
                );
                assert_eq!(query["user.fields"], "description,profile_image_url");
                assert_eq!(query["fixture"], "rust-twitter");
                Json(json!({"data":{
                    "id":"rust-twitter-subject","username":"rust-twitter-user","name":"Rust Twitter Fixture","description":"rust synthetic profile",
                    "profile_image_url":"https://example.invalid/rust-avatar_normal.png","email":"rust-twitter@example.invalid",
                    "access_token":"rust-synthetic-unexpected-profile-field"
                }}))
            }
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/2/oauth2/token", token)
                .route("/2/users/me", profile),
        )
        .await
        .unwrap();
    });
    let mut options = Options::for_provider(Kind::Twitter, None).unwrap();
    assert_eq!(options.authorize_endpoint.host_str(), Some("x.com"));
    options.token_endpoint = Url::parse(&format!("{base}/2/oauth2/token")).unwrap();
    options.profile_endpoint =
        Url::parse(&format!("{base}/2/users/me?fixture=rust-twitter")).unwrap();
    options.redirect_uri = Some(REDIRECT.to_owned());
    let provider = ExternalOAuth::new(
        Kind::Twitter,
        Some(CLIENT.to_owned()),
        Some(SecretValue::new(SECRET)),
        options,
    )
    .unwrap();
    let redirect = provider
        .authorize_url(AuthorizeParams {
            redirect_uri: Some(REDIRECT),
            state: "rust-twitter-state",
            code_challenge: Some("rust-twitter-challenge"),
            code_challenge_method: PkceMethod::S256,
        })
        .unwrap()
        .unwrap();
    let query = Url::parse(&redirect)
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect::<BTreeMap<_, _>>();
    assert_eq!(query["scope"], "users.read tweet.read");
    assert_eq!(query["state"], "rust-twitter-state");
    assert_eq!(query["code_challenge"], "rust-twitter-challenge");
    assert_eq!(query["code_challenge_method"], "S256");
    let grant = |code| VerifyParams {
        code,
        code_verifier: Some(VERIFIER),
        redirect_uri: None,
    };
    let user = provider
        .verify(grant("rust-accepted-code"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(user.oauth_id, "rust-twitter-subject");
    assert_eq!(user.username, "rust-twitter-user@twitter");
    assert_eq!(user.name.as_deref(), Some("Rust Twitter Fixture"));
    assert_eq!(user.bio.as_deref(), Some("rust synthetic profile"));
    assert_eq!(
        user.avatar.as_deref(),
        Some("https://example.invalid/rust-avatar_400x400.png")
    );
    assert_eq!(user.email.as_deref(), Some("rust-twitter@example.invalid"));
    assert_eq!(user.email_verified, Some(false));
    assert!(!user.oauth_data.contains_key("access_token"));
    assert!(
        provider
            .verify(grant("rust-no-token"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        provider
            .verify(grant("rust-expired-code"))
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        provider.verify(grant("rust-unsupported")).await.err(),
        Some(HttpError::Rejected(400))
    );
    assert_eq!(profile_calls.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured X OAuth application credentials and one synthetic invalid code"]
async fn twitter_live_accepts_configured_application_and_rejects_synthetic_code() {
    let provider = ExternalOAuth::from_environment(Kind::Twitter).unwrap();
    let redirect = [
        "OAUTH_TWITTER_TEST_REDIRECT_URI",
        "OAUTH_TWITTER_REDIRECT_URI",
        "APP_ORIGIN",
    ]
    .into_iter()
    .find_map(|slot| std::env::var(slot).ok().filter(|value| !value.is_empty()))
    .unwrap_or_else(|| "https://example.invalid/rust-twitter-callback".to_owned());
    let props = provider
        .verify(VerifyParams {
            code: "rust-synthetic-invalid-twitter-code",
            code_verifier: Some(VERIFIER),
            redirect_uri: Some(&redirect),
        })
        .await
        .unwrap();
    assert!(props.is_none());
}

struct FailureRecorder(mpsc::UnboundedSender<Value>);

#[async_trait]
impl Analytics for FailureRecorder {
    async fn identify(&self, _user: User) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        let props = event.properties.as_ref();
        let _ = self.0.send(json!({
            "name": event.name,
            "bond": props.and_then(|map| map.get("bond")),
            "operation": props.and_then(|map| map.get("operation")),
            "errorName": props.and_then(|map| map.get("errorName")),
        }));
        Ok(())
    }

    async fn page(&self, _page: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn flush(&self) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

#[tokio::test]
async fn twitter_env_overrides_secrets_and_failure_telemetry() {
    // Reject non-HTTP authorize URLs (e.g. file:///oauth).
    assert_eq!(
        ExternalOAuth::from_env_with(Kind::Twitter, |key| match key {
            "OAUTH_TWITTER_CLIENT_ID" => Some(CLIENT.to_owned()),
            "OAUTH_TWITTER_CLIENT_SECRET" => Some(SECRET.to_owned()),
            "OAUTH_TWITTER_AUTHORIZE_URL" => Some("file:///oauth".to_owned()),
            _ => None,
        })
        .err(),
        Some(HttpError::InvalidConfiguration)
    );

    // Unconfigured client_id returns Ok(None); blank state returns InvalidRequest.
    let unconfigured = ExternalOAuth::from_env_with(Kind::Twitter, |_| None).unwrap();
    assert!(
        unconfigured
            .authorize_url(AuthorizeParams {
                redirect_uri: None,
                state: "ok",
                code_challenge: Some("ch"),
                code_challenge_method: PkceMethod::S256,
            })
            .unwrap()
            .is_none()
    );

    let profile_hits = Arc::new(AtomicUsize::new(0));
    let token_route = post(|Form(body): Form<BTreeMap<String, String>>| async move {
        assert_eq!(body["redirect_uri"], "https://app.example.invalid");
        match body["code"].as_str() {
            "bad-bearer" => Json(json!({ "access_token": "bad\ntoken" })).into_response(),
            "missing-id" => Json(json!({ "access_token": "token-missing-id" })).into_response(),
            "no-username" => Json(json!({ "access_token": "token-no-username" })).into_response(),
            "grant-400" => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant" })),
            )
                .into_response(),
            _ => (StatusCode::INTERNAL_SERVER_ERROR, "boom").into_response(),
        }
    });
    let user_route = get({
        let hits = profile_hits.clone();
        move |headers: HeaderMap, Query(query): Query<BTreeMap<String, String>>| {
            hits.fetch_add(1, Ordering::SeqCst);
            async move {
                // Explicit user.fields in OAUTH_TWITTER_USER_URL override must win.
                assert_eq!(query["user.fields"], "custom_only");
                match headers[header::AUTHORIZATION].to_str().unwrap() {
                    "Bearer token-missing-id" => {
                        Json(json!({ "data": { "id": null, "username": "orphan" } }))
                    }
                    "Bearer token-no-username" => {
                        Json(json!({ "data": { "id": "424242", "email": null } }))
                    }
                    _ => Json(json!({})),
                }
            }
        }
    });

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/token", token_route)
                .route("/me", user_route),
        )
        .await
        .unwrap();
    });

    let registry = Arc::new(Registry::default());
    let (sender, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(FailureRecorder(sender)));
    let failures = Arc::new(BondFailures::attached(&registry));

    let provider = ExternalOAuth::from_env_with(Kind::Twitter, |key| match key {
        "OAUTH_TWITTER_CLIENT_ID" => Some(CLIENT.to_owned()),
        "OAUTH_TWITTER_CLIENT_SECRET" => Some(SECRET.to_owned()),
        "OAUTH_TWITTER_AUTHORIZE_URL" => Some(format!("{base}/i/oauth2/authorize")),
        "OAUTH_TWITTER_TOKEN_URL" => Some(format!("{base}/token")),
        "OAUTH_TWITTER_USER_URL" => Some(format!("{base}/me?user.fields=custom_only")),
        "APP_ORIGIN" => Some("https://app.example.invalid".to_owned()),
        _ => None,
    })
    .unwrap()
    .with_failure_tracking(failures);

    assert_eq!(
        provider
            .authorize_url(AuthorizeParams {
                redirect_uri: None,
                state: "   ",
                code_challenge: None,
                code_challenge_method: PkceMethod::S256,
            })
            .unwrap_err(),
        HttpError::InvalidRequest
    );
    let auth_url = provider
        .authorize_url(AuthorizeParams {
            redirect_uri: None,
            state: "st-1",
            code_challenge: None,
            code_challenge_method: PkceMethod::S256,
        })
        .unwrap()
        .unwrap();
    assert!(auth_url.starts_with(&format!("{base}/i/oauth2/authorize?")));

    // Invalid bearer token fails before calling /me and tracks OAuthResponseError.
    assert_eq!(
        provider
            .verify(VerifyParams {
                code: "bad-bearer",
                code_verifier: None,
                redirect_uri: None,
            })
            .await
            .err(),
        Some(HttpError::InvalidResponse)
    );
    assert_eq!(profile_hits.load(Ordering::SeqCst), 0);
    let bearer_evt = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bearer_evt["bond"], "oauth-twitter");
    assert_eq!(bearer_evt["operation"], "exchangeCodeForTokens");
    assert_eq!(bearer_evt["errorName"], "OAuthResponseError");

    // 400 invalid_grant returns Ok(None) and tracks OAuthGrantRejected.
    assert!(
        provider
            .verify(VerifyParams {
                code: "grant-400",
                code_verifier: None,
                redirect_uri: None,
            })
            .await
            .unwrap()
            .is_none()
    );
    let grant_evt = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(grant_evt["operation"], "exchangeCodeForTokens");
    assert_eq!(grant_evt["errorName"], "OAuthGrantRejected");

    // Missing profile id returns InvalidResponse and tracks getUserInfo failure.
    assert_eq!(
        provider
            .verify(VerifyParams {
                code: "missing-id",
                code_verifier: None,
                redirect_uri: None,
            })
            .await
            .err(),
        Some(HttpError::InvalidResponse)
    );
    let profile_evt = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(profile_evt["operation"], "getUserInfo");
    assert_eq!(profile_evt["errorName"], "OAuthResponseError");

    // Missing username falls back to id; null email becomes None.
    let user = provider
        .verify(VerifyParams {
            code: "no-username",
            code_verifier: None,
            redirect_uri: None,
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(user.username, "424242@twitter");
    assert_eq!(user.email, None);
    assert_eq!(user.email_verified, Some(false));
    assert_eq!(profile_hits.load(Ordering::SeqCst), 2);

    let definitions = Definitions::default();
    Kind::Twitter.register_secrets(&definitions);
    let id_def = definitions.get("OAUTH_TWITTER_CLIENT_ID").unwrap();
    assert!(id_def.required);
    assert_eq!(
        id_def.help_url.as_deref(),
        Some("https://developer.x.com/en/portal/dashboard")
    );
    let secret_def = definitions.get("OAUTH_TWITTER_CLIENT_SECRET").unwrap();
    assert!(secret_def.required);
    server.abort();
}
