use std::{collections::BTreeMap, path::Path, process::Command, sync::Arc, time::Duration};

use async_trait::async_trait;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, LOCATION};
use http::{HeaderMap, StatusCode};
use molecule_api::analytics::{
    ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User,
};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::oauth::{AuthorizeParams, OAUTH, OAuthProvider, PkceMethod, VerifyParams};
use molecule_api::secrets::Definitions;
use molecule_api_oauth_gitlab::{GitLab, Options};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::timeout;
use url::{Url, form_urlencoded};

const REDIRECT: &str = "https://rust-app.example/auth/callback?test=1&fixture=2";
const FALLBACK: &str = "https://rust-app.example";

#[derive(Debug)]
enum Call {
    Token(HeaderMap, BTreeMap<String, String>),
    User(HeaderMap),
}

type Observer = mpsc::UnboundedSender<Call>;

async fn token(State(observed): State<Observer>, headers: HeaderMap, body: String) -> Response {
    let form: BTreeMap<_, _> = form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect();
    let response = match form.get("code").map(String::as_str) {
        Some("rust-invalid") => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"invalid_grant"})),
        )
            .into_response(),
        Some("rust-client-error") => (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"invalid_client"})),
        )
            .into_response(),
        Some("rust-bad-request-client") => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"invalid_client"})),
        )
            .into_response(),
        Some("rust-no-email-confirmed") => {
            Json(json!({"access_token":"rust-no-email-confirmed-token"})).into_response()
        }
        Some("rust-invalid-calendar") => {
            Json(json!({"access_token":"rust-invalid-calendar-token"})).into_response()
        }
        Some("rust-zero-year") => {
            Json(json!({"access_token":"rust-zero-year-token"})).into_response()
        }
        Some("rust-empty-token") => Json(json!({})).into_response(),
        Some("rust-redirect-token") => {
            (StatusCode::TEMPORARY_REDIRECT, [(LOCATION, "/unexpected")]).into_response()
        }
        Some("rust-unverified-email") => {
            Json(json!({"access_token":"rust-unverified-token"})).into_response()
        }
        Some("rust-date-only") => {
            Json(json!({"access_token":"rust-date-only-token"})).into_response()
        }
        Some("rust-leap-second") => {
            Json(json!({"access_token":"rust-leap-second-token"})).into_response()
        }
        Some("rust-confirmed-offset") => {
            Json(json!({"access_token":"rust-confirmed-offset-token"})).into_response()
        }
        Some("rust-rejected-profile") => {
            Json(json!({"access_token":"rust-rejected-profile-token"})).into_response()
        }
        Some("rust-grant-envelope") => Json(json!({"error":"invalid_grant"})).into_response(),
        Some("rust-zero-token") => Json(json!({"access_token":0})).into_response(),
        Some("rust-invalid-identity") => {
            Json(json!({"access_token":"rust-invalid-user-token"})).into_response()
        }
        Some("rust-invalid-token") => {
            Json(json!({"access_token":"rust-token\r\nproblem"})).into_response()
        }
        Some("rust-token-space") => {
            Json(json!({"access_token":"rust-token problem"})).into_response()
        }
        Some("rust-token-unicode") => {
            Json(json!({"access_token":"rust-token—problem"})).into_response()
        }
        Some("rust-authorization + code") => {
            Json(json!({"access_token":"rust-valid-token","token_type":"Bearer"})).into_response()
        }
        _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };
    observed.send(Call::Token(headers, form)).unwrap();
    response
}

async fn user(State(observed): State<Observer>, headers: HeaderMap) -> Response {
    let response = match headers.get(AUTHORIZATION).and_then(|value| value.to_str().ok()) {
        Some("Bearer rust-valid-token") => Json(json!({
            "id":42, "username":"rust-fixture", "name":"Rust Fixture", "email":"rust-test@example.test",
            "bio":"fixture bio", "avatar_url":"https://rust-app.example/avatar", "confirmed_at":"2026-01-02T00:00:00Z"
        })).into_response(),
        Some("Bearer rust-unverified-token") => Json(json!({"id":"rust-opaque-id","username":"rust-fixture","email":"rust-test@example.test","confirmed_at":"invalid-date"})).into_response(),
        Some("Bearer rust-date-only-token") => Json(json!({"id":"rust-date-only","username":"","email":"rust-test@example.test","confirmed_at":"2024-02-29"})).into_response(),
        Some("Bearer rust-leap-second-token") => Json(json!({"id":"rust-leap-second","email":"rust-test@example.test","confirmed_at":"2024-12-31T23:59:60Z"})).into_response(),
        Some("Bearer rust-confirmed-offset-token") => Json(json!({"id":29.0,"email":"rust-test@example.test","confirmed_at":"2024-02-29T22:12:32.040+05:30"})).into_response(),
        Some("Bearer rust-no-email-confirmed-token") => Json(json!({"id":55,"username":"nomail","email":null,"confirmed_at":"2024-02-29T00:00:00Z"})).into_response(),
        Some("Bearer rust-invalid-calendar-token") => Json(json!({"id":56,"email":"cal@example.test","confirmed_at":"2026-02-30T01:00:00Z"})).into_response(),
        Some("Bearer rust-zero-year-token") => Json(json!({"id":57,"email":"zero@example.test","confirmed_at":"0000-01-01T00:00:00Z"})).into_response(),
        Some("Bearer rust-rejected-profile-token") => StatusCode::TOO_MANY_REQUESTS.into_response(),
        Some("Bearer rust-invalid-user-token") => Json(json!({"id":9_007_199_254_740_992_u64,"username":"rust-fixture"})).into_response(),
        _ => StatusCode::UNAUTHORIZED.into_response(),
    };
    observed.send(Call::User(headers)).unwrap();
    response
}

async fn fixture() -> (
    GitLab,
    mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<()>,
    String,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (observed, requests) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/oauth/token", post(token))
        .route("/api/v4/user", get(user))
        .with_state(observed);
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let provider = GitLab::new(Some("rust-client".to_owned()), Some("rust-secret & +".to_owned()), Options {
        authorize_endpoint: format!("{base}/oauth/authorize?keep=rust-value&state=stale&redirect_uri=https%3A%2F%2Fstale.example"),
        token_endpoint: format!("{base}/oauth/token"),
        user_endpoint: format!("{base}/api/v4/user"),
        redirect_uri: Some(FALLBACK.to_owned()),
    }).unwrap();
    (provider, requests, server, base)
}

fn params(code: &str) -> VerifyParams<'_> {
    VerifyParams {
        code,
        code_verifier: None,
        redirect_uri: None,
    }
}

#[tokio::test]
async fn gitlab_authorization_and_pkce_exchange_use_the_named_oauth_contract() {
    let (provider, mut requests, server, _) = fixture().await;
    let registry = Registry::default();
    registry.bond_named(OAUTH, provider.server_name(), Arc::new(provider));
    let provider = registry.require_named(OAUTH, "gitlab").unwrap();
    let url = Url::parse(
        &provider
            .authorize_url(AuthorizeParams {
                redirect_uri: Some(REDIRECT),
                state: "rust-state &",
                code_challenge: Some("rust-challenge"),
                code_challenge_method: PkceMethod::default(),
            })
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    let query: BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(url.path(), "/oauth/authorize");
    assert_eq!(query["client_id"], "rust-client");
    assert_eq!(query["state"], "rust-state &");
    assert_eq!(query["scope"], "read_user");
    assert_eq!(query["response_type"], "code");
    assert_eq!(query["redirect_uri"], REDIRECT);
    assert_eq!(query["code_challenge"], "rust-challenge");
    assert_eq!(query["code_challenge_method"], "S256");
    assert_eq!(query["keep"], "rust-value");
    assert!(!query.contains_key("client_secret"));
    assert_eq!(
        provider.authorize_url(AuthorizeParams {
            redirect_uri: None,
            state: " ",
            code_challenge: None,
            code_challenge_method: PkceMethod::default()
        }),
        Err(HttpError::InvalidRequest)
    );
    let profile = provider
        .verify(VerifyParams {
            code: "rust-authorization + code",
            code_verifier: Some("rust-verifier & +"),
            redirect_uri: Some(REDIRECT),
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(profile.oauth_id, "42");
    assert_eq!(profile.oauth_server, "gitlab");
    assert_eq!(profile.username, "rust-fixture@gitlab");
    assert_eq!(profile.name.as_deref(), Some("Rust Fixture"));
    assert_eq!(profile.email_verified, Some(true));
    assert_eq!(profile.email.as_deref(), Some("rust-test@example.test"));
    assert_eq!(profile.bio.as_deref(), Some("fixture bio"));
    assert_eq!(
        profile.avatar.as_deref(),
        Some("https://rust-app.example/avatar")
    );
    assert_eq!(profile.oauth_data["id"], 42);
    let Call::Token(headers, form) = requests.try_recv().unwrap() else {
        panic!("expected token request")
    };
    assert_eq!(headers[ACCEPT], "application/json");
    assert_eq!(headers[CONTENT_TYPE], "application/x-www-form-urlencoded");
    assert_eq!(form["code"], "rust-authorization + code");
    assert_eq!(form["client_id"], "rust-client");
    assert_eq!(form["client_secret"], "rust-secret & +");
    assert_eq!(form["code_verifier"], "rust-verifier & +");
    assert_eq!(form["redirect_uri"], REDIRECT);
    assert_eq!(form["grant_type"], "authorization_code");
    let Call::User(headers) = requests.try_recv().unwrap() else {
        panic!("expected user request")
    };
    assert_eq!(headers[AUTHORIZATION], "Bearer rust-valid-token");
    server.abort();
}

#[tokio::test]
async fn gitlab_rejects_bad_codes_and_unverified_mailboxes_and_keeps_failures_distinct() {
    let (provider, mut requests, server, _) = fixture().await;
    for code in ["rust-invalid", "rust-empty-token"] {
        assert!(provider.verify(params(code)).await.unwrap().is_none());
        let Call::Token(_, form) = requests.try_recv().unwrap() else {
            panic!("expected token request")
        };
        assert_eq!(form["redirect_uri"], FALLBACK);
        assert!(!form.contains_key("code_verifier"));
        assert!(requests.try_recv().is_err());
    }
    for (code, error) in [
        ("rust-client-error", HttpError::Rejected(401)),
        ("rust-offline", HttpError::Rejected(503)),
        ("rust-redirect-token", HttpError::Rejected(307)),
        ("rust-invalid-token", HttpError::InvalidResponse),
        ("rust-token-space", HttpError::InvalidResponse),
        ("rust-token-unicode", HttpError::InvalidResponse),
    ] {
        assert!(matches!(provider.verify(params(code)).await, Err(actual) if actual == error));
        assert!(matches!(requests.try_recv().unwrap(), Call::Token(_, _)));
        assert!(requests.try_recv().is_err());
    }
    let profile = provider
        .verify(params("rust-unverified-email"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(profile.oauth_id, "rust-opaque-id");
    assert_eq!(profile.email_verified, Some(false));
    assert!(matches!(
        provider.verify(params("rust-invalid-identity")).await,
        Err(HttpError::InvalidResponse)
    ));
    server.abort();
}

#[tokio::test]
async fn gitlab_tracks_bond_failures_and_validates_confirmation_dates_and_grant_envelopes() {
    let (provider, _requests, server, _) = fixture().await;
    let registry = Arc::new(Registry::default());
    let (sender, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(FailureEvents(sender)));
    let provider = provider.with_failure_tracking(Arc::new(BondFailures::attached(&registry)));

    // 400 non-invalid_grant must error (not return None) and record OAuthTransportError
    assert!(matches!(
        provider.verify(params("rust-bad-request-client")).await,
        Err(HttpError::Rejected(400))
    ));
    // 200 invalid_grant envelope returns None and records OAuthGrantRejected
    assert!(
        provider
            .verify(params("rust-grant-envelope"))
            .await
            .unwrap()
            .is_none()
    );
    // 200 numeric 0 access_token returns None and records OAuthResponseError
    assert!(
        provider
            .verify(params("rust-zero-token"))
            .await
            .unwrap()
            .is_none()
    );
    // 429 from user endpoint errors and records getUserInfo:OAuthTransportError
    assert!(matches!(
        provider.verify(params("rust-rejected-profile")).await,
        Err(HttpError::Rejected(429))
    ));
    // Out-of-safe-integer user ID errors and records getUserInfo:OAuthResponseError
    assert!(matches!(
        provider.verify(params("rust-invalid-identity")).await,
        Err(HttpError::InvalidResponse)
    ));

    let mut telemetry = BTreeMap::new();
    for _ in 0..5 {
        let event = timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.name, "bond.failure");
        let props = event.properties.unwrap();
        assert_eq!(props["bond"], "oauth-gitlab");
        let key = format!(
            "{}:{}",
            props["operation"].as_str().unwrap(),
            props["errorName"].as_str().unwrap()
        );
        assert!(telemetry.insert(key, props).is_none());
    }
    assert!(events.try_recv().is_err());
    for expected in [
        "exchangeCodeForTokens:OAuthTransportError",
        "exchangeCodeForTokens:OAuthGrantRejected",
        "exchangeCodeForTokens:OAuthResponseError",
        "getUserInfo:OAuthTransportError",
        "getUserInfo:OAuthResponseError",
    ] {
        assert!(
            telemetry.contains_key(expected),
            "missing telemetry {expected}"
        );
    }

    // confirmed_at edge cases + username fallback to oauth_id
    let confirmed_offset = provider
        .verify(params("rust-confirmed-offset"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(confirmed_offset.oauth_id, "29");
    assert_eq!(confirmed_offset.username, "29@gitlab");
    assert_eq!(confirmed_offset.email_verified, Some(true));

    for (code, expected_username) in [
        ("rust-date-only", "rust-date-only@gitlab"),
        ("rust-leap-second", "rust-leap-second@gitlab"),
        ("rust-invalid-calendar", "56@gitlab"),
        ("rust-zero-year", "57@gitlab"),
        ("rust-no-email-confirmed", "nomail@gitlab"),
    ] {
        let profile = provider.verify(params(code)).await.unwrap().unwrap();
        assert_eq!(profile.username, expected_username, "code={code}");
        assert_eq!(profile.email_verified, Some(false), "code={code}");
    }

    // BOM-only state is rejected; omitting redirect_uri omits the query param
    assert_eq!(
        provider.authorize_url(AuthorizeParams {
            redirect_uri: None,
            state: "\u{feff}",
            code_challenge: None,
            code_challenge_method: PkceMethod::default(),
        }),
        Err(HttpError::InvalidRequest)
    );
    let no_redirect = Url::parse(
        &provider
            .authorize_url(AuthorizeParams {
                redirect_uri: None,
                state: "ok-state",
                code_challenge: Some("pkce-challenge"),
                code_challenge_method: PkceMethod::default(),
            })
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    let pairs: BTreeMap<_, _> = no_redirect.query_pairs().into_owned().collect();
    assert!(!pairs.contains_key("redirect_uri"));
    assert_eq!(pairs["code_challenge_method"], "S256");

    // Unconfigured verify fails with InvalidConfiguration without panicking or leaking secrets
    let unconfigured = GitLab::new(None, None, Options::default()).unwrap();
    assert!(matches!(
        unconfigured.verify(params("any")).await,
        Err(HttpError::InvalidConfiguration)
    ));
    server.abort();
}

struct FailureEvents(mpsc::UnboundedSender<Event>);

#[async_trait]
impl Analytics for FailureEvents {
    async fn identify(&self, _: User) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        let _ = self.0.send(event);
        Ok(())
    }

    async fn page(&self, _: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

#[tokio::test]
#[ignore = "requires installing the exact published GitLab OAuth provider"]
async fn gitlab_matches_the_published_oauth_provider_against_loopback() {
    let module = std::env::var_os("MOLECULE_TEST_GITLAB_OAUTH_JS_MODULE")
        .expect("set the path to the published GitLab OAuth module");
    let (provider, mut requests, server, base) = fixture().await;
    let registry = Arc::new(Registry::default());
    let (sender, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(FailureEvents(sender)));
    let provider = provider.with_failure_tracking(Arc::new(BondFailures::attached(&registry)));
    let url = Url::parse(
        &provider
            .authorize_url(AuthorizeParams {
                redirect_uri: Some(REDIRECT),
                state: "rust-state &",
                code_challenge: Some("rust-challenge"),
                code_challenge_method: PkceMethod::default(),
            })
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    let valid = provider
        .verify(VerifyParams {
            code: "rust-authorization + code",
            code_verifier: Some("rust-verifier & +"),
            redirect_uri: Some(REDIRECT),
        })
        .await
        .unwrap()
        .unwrap();
    let cases = [
        "rust-invalid",
        "rust-empty-token",
        "rust-invalid-token",
        "rust-token-space",
        "rust-token-unicode",
        "rust-client-error",
        "rust-rejected-profile",
        "rust-invalid-identity",
        "rust-unverified-email",
        "rust-date-only",
        "rust-leap-second",
        "rust-confirmed-offset",
        "rust-grant-envelope",
        "rust-zero-token",
    ];
    let mut outcomes = Vec::with_capacity(cases.len());
    for code in cases {
        outcomes.push(match provider.verify(params(code)).await {
            Ok(profile) => json!(profile),
            Err(_) => json!("error"),
        });
    }
    let mut telemetry = BTreeMap::new();
    for _ in 0..5 {
        let event = timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.name, "bond.failure");
        let properties = event.properties.unwrap();
        let operation = properties["operation"].as_str().unwrap();
        let class = properties["errorName"].as_str().unwrap();
        assert!(
            telemetry
                .insert(format!("{operation}:{class}"), properties)
                .is_none()
        );
    }
    assert!(events.try_recv().is_err());
    let invalid_state = provider
        .authorize_url(AuthorizeParams {
            state: "\u{feff}",
            redirect_uri: None,
            code_challenge: None,
            code_challenge_method: PkceMethod::default(),
        })
        .is_err();

    let node = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/gitlab-reference.mjs");
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .arg(node)
            .arg(module)
            .arg(base)
            .args(cases)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "published GitLab OAuth fixture failed"
    );
    let published: Value = serde_json::from_slice(&output.stdout).unwrap();
    let query: BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    let native = json!({
        "path": url.path(),
        "query": query,
        "profile": valid,
        "outcomes": outcomes,
        "invalidState": invalid_state,
        "telemetry": telemetry,
    });
    for (field, value) in native.as_object().unwrap() {
        assert!(
            published.get(field) == Some(value),
            "published GitLab OAuth differs for {field}"
        );
    }
    assert_eq!(
        published.as_object().unwrap().len(),
        native.as_object().unwrap().len()
    );
    let requests: Vec<_> = std::iter::from_fn(|| requests.try_recv().ok()).map(|call| match call {
        Call::Token(headers, form) => {
            json!({"accept":headers[ACCEPT].to_str().unwrap(),"contentType":headers[CONTENT_TYPE].to_str().unwrap(),"form":form})
        }
        Call::User(headers) => {
            json!({"accept":headers[ACCEPT].to_str().unwrap(),"authorization":headers[AUTHORIZATION].to_str().unwrap()})
        }
    }).collect();
    let (native_wire, published_wire) = requests.split_at(22);
    assert!(
        native_wire == published_wire,
        "published GitLab OAuth differs for request headers or form fields"
    );
    server.abort();
}

#[test]
fn unconfigured_gitlab_oauth_cannot_issue_authorization_redirects() {
    let provider = GitLab::new(None, None, Options::default()).unwrap();
    let result = provider
        .authorize_url(AuthorizeParams {
            redirect_uri: None,
            state: "rust-state",
            code_challenge: None,
            code_challenge_method: PkceMethod::default(),
        })
        .unwrap();
    assert!(result.is_none());
    let insecure = Options {
        token_endpoint: "http://rust-gitlab.example/oauth/token".to_owned(),
        ..Options::default()
    };
    assert!(GitLab::new(None, None, insecure).is_err());
}

#[test]
fn gitlab_declares_both_required_oauth_credentials_without_values() {
    let definitions = Definitions::default();
    GitLab::register_secrets(&definitions);
    for key in ["OAUTH_GITLAB_CLIENT_ID", "OAUTH_GITLAB_CLIENT_SECRET"] {
        let definition = definitions.get(key).unwrap();
        assert!(definition.required);
        assert!(definition.default.is_none());
        assert_eq!(
            definition.help_url.as_deref(),
            Some("https://gitlab.com/-/user_settings/applications")
        );
    }
}

#[tokio::test]
#[ignore = "requires both configured GitLab OAuth credentials and a canonical synthetic grant"]
async fn gitlab_live_accepts_application_credentials_and_rejects_a_synthetic_grant() {
    let id = std::env::var("OAUTH_GITLAB_CLIENT_ID").expect("configure the GitLab application ID");
    let secret = std::env::var("OAUTH_GITLAB_CLIENT_SECRET")
        .expect("configure the GitLab application secret");
    assert!(!id.is_empty() && !secret.is_empty());
    let provider = GitLab::new(Some(id), Some(secret), Options::default()).unwrap();
    let grant = || VerifyParams {
        code: "rust-codex-gitlab-conformance-9a3e742d",
        code_verifier: Some("rust-synthetic-oauth-proof-not-a-credential-0123456789"),
        redirect_uri: Some("https://rust-fixture.example.test/oauth/gitlab/callback"),
    };
    match provider.verify(grant()).await {
        Ok(None) => (),
        Err(HttpError::Rejected(status)) => {
            panic!("GitLab refused the configured application's grant request with HTTP {status}")
        }
        _ => panic!("GitLab did not return a recognized synthetic grant outcome"),
    }
    let unrecognized = GitLab::new(
        Some("rust-gitlab-fixture-unknown-app".into()),
        Some("rust-gitlab-fixture-unrecognized-secret".into()),
        Options::default(),
    )
    .unwrap();
    assert!(
        matches!(
            unrecognized.verify(grant()).await,
            Err(HttpError::Rejected(400 | 401 | 403))
        ),
        "GitLab returned the same grant response for an unrecognized application"
    );
}
