use std::{
    collections::{BTreeMap, BTreeSet},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Form, Json, Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
    bond::Registry,
    http::HttpError,
    oauth::{AuthorizeParams, OAuthProvider, PkceMethod, VerifyParams},
    secrets::{Definitions, SecretValue},
};
use molecule_api_oauth_external::{ExternalOAuth, Kind, Options};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc, task::JoinHandle, time::timeout};
use url::Url;

const CLIENT: &str = "rust-github-fixture-client";
const SECRET: &str = "rust-github-fixture &+";
const VERIFIER: &str = "rust-github-fixture-verifier";
const REDIRECT: &str = "https://rust-github.example.test/callback?first=1&second=2";
const ORIGIN: &str = "https://rust-github.example.test";
const CASES: &[&str] = &[
    "rust-primary",
    "rust-first-verified",
    "rust-public-fallback",
    "rust-no-email",
    "rust-unsafe-id",
    "rust-blank-id",
    "rust-grant-rejected",
    "rust-no-token",
    "rust-invalid-bearer",
    "rust-http-refusal",
    "rust-token-redirect",
    "rust-profile-rate-limit",
    "rust-profile-unauthorized",
];

async fn token(
    headers: HeaderMap,
    Query(query): Query<BTreeMap<String, String>>,
    Form(body): Form<BTreeMap<String, String>>,
) -> Response {
    assert_eq!(headers[header::ACCEPT], "application/json");
    assert!(!headers.contains_key(header::AUTHORIZATION));
    assert_eq!(query["source"], "rust-token");
    assert_eq!(body["client_id"], CLIENT);
    assert_eq!(body["client_secret"], SECRET);
    assert_eq!(body["code_verifier"], VERIFIER);
    assert_eq!(body["grant_type"], "authorization_code");
    let code = body["code"].as_str();
    assert_eq!(
        body["redirect_uri"],
        if code == CASES[0] { REDIRECT } else { ORIGIN }
    );
    match code {
        "rust-grant-rejected" => Json(json!({"error":"bad_verification_code"})).into_response(),
        "rust-no-token" => Json(json!({"error":"unsupported_grant_type"})).into_response(),
        "rust-invalid-bearer" => {
            Json(json!({"access_token":"rust-bearer with-space"})).into_response()
        }
        "rust-http-refusal" => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"invalid_grant"})),
        )
            .into_response(),
        "rust-token-redirect" => {
            (StatusCode::TEMPORARY_REDIRECT, [("location", "/never")]).into_response()
        }
        _ => Json(json!({"access_token":code})).into_response(),
    }
}

async fn profile(headers: HeaderMap, Query(query): Query<BTreeMap<String, String>>) -> Response {
    assert_eq!(headers[header::ACCEPT], "application/json");
    assert_eq!(query["source"], "rust-profile");
    Json(match headers[header::AUTHORIZATION].to_str().unwrap() {
        "Bearer rust-primary" => {
            json!({"id":99.0,"name":"GitHub Fixture","bio":"rust-bio","avatar_url":"https://example.test/rust-avatar.png","email":"rust-public@example.test"})
        }
        "Bearer rust-first-verified" => json!({"id":"rust-id","login":"rust-handle"}),
        "Bearer rust-public-fallback" => json!({"id":100,"email":"rust-fallback@example.test"}),
        "Bearer rust-no-email" => json!({"id":101,"email":""}),
        "Bearer rust-unsafe-id" => json!({"id":9_007_199_254_740_992u64}),
        "Bearer rust-blank-id" => json!({"id":"\u{feff}"}),
        "Bearer rust-profile-rate-limit" => {
            return (StatusCode::TOO_MANY_REQUESTS, Json(json!({"detail": VERIFIER}))).into_response();
        }
        "Bearer rust-profile-unauthorized" => {
            return (StatusCode::UNAUTHORIZED, Json(json!({"detail": SECRET}))).into_response();
        }
        _ => panic!("unexpected synthetic profile request"),
    }).into_response()
}

async fn emails(
    headers: HeaderMap,
    Query(query): Query<BTreeMap<String, String>>,
    State(unexpected): State<Arc<AtomicUsize>>,
) -> Response {
    assert_eq!(headers[header::ACCEPT], "application/json");
    assert_eq!(query["source"], "rust-emails");
    match headers[header::AUTHORIZATION].to_str().unwrap() {
        "Bearer rust-primary" => Json(json!([
            null,
            {"verified":true,"primary":true},
            {"email":"rust-untrusted@example.test","verified":"true","primary":true},
            {"email":"rust-verified@example.test","verified":true},
            {"email":"rust-preferred@example.test","verified":true,"primary":true},
            {"email":"rust-other-primary@example.test","verified":true,"primary":true}
        ]))
        .into_response(),
        "Bearer rust-first-verified" => Json(json!([
            {"email":"rust-first@example.test","verified":true,"primary":"true"},
            {"email":"rust-second@example.test","verified":true}
        ]))
        .into_response(),
        "Bearer rust-public-fallback" => StatusCode::FORBIDDEN.into_response(),
        "Bearer rust-no-email" => Json(json!([
            {"email":"","verified":true,"primary":true},
            {"email":"rust-unverified@example.test","verified":false,"primary":true}
        ]))
        .into_response(),
        _ => {
            unexpected.fetch_add(1, Ordering::Relaxed);
            StatusCode::BAD_REQUEST.into_response()
        }
    }
}

async fn fixture() -> (String, Arc<AtomicUsize>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let unexpected = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route("/token", post(token))
        .route("/profile", get(profile))
        .route("/emails", get(emails))
        .route(
            "/never",
            post(|State(unexpected): State<Arc<AtomicUsize>>| async move {
                unexpected.fetch_add(1, Ordering::Relaxed);
                StatusCode::BAD_REQUEST
            }),
        )
        .with_state(unexpected.clone());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (base, unexpected, server)
}

fn provider(base: &str, configured: bool) -> ExternalOAuth {
    let base = Url::parse(base).unwrap();
    let mut options = Options::for_provider(Kind::Github, None).unwrap();
    options.authorize_endpoint = base.join("authorize?keep=rust-fixture").unwrap();
    options.token_endpoint = base.join("token?source=rust-token").unwrap();
    options.profile_endpoint = base.join("profile?source=rust-profile").unwrap();
    options.emails_endpoint = Some(base.join("emails?source=rust-emails").unwrap());
    options.redirect_uri = Some(ORIGIN.into());
    ExternalOAuth::new(
        Kind::Github,
        configured.then(|| CLIENT.into()),
        configured.then(|| SecretValue::new(SECRET)),
        options,
    )
    .unwrap()
}

async fn rust_result(base: &str) -> Value {
    let provider = provider(base, true);
    let url = provider
        .authorize_url(AuthorizeParams {
            redirect_uri: Some(REDIRECT),
            state: "rust-state &",
            code_challenge: Some("rust-pkce-challenge"),
            code_challenge_method: PkceMethod::S256,
        })
        .unwrap()
        .unwrap();
    let url = Url::parse(&url).unwrap();
    let mut outcomes = Vec::new();
    for &code in CASES {
        let outcome = provider
            .verify(VerifyParams {
                code,
                code_verifier: Some(VERIFIER),
                redirect_uri: (code == CASES[0]).then_some(REDIRECT),
            })
            .await;
        outcomes.push(match outcome {
            Ok(profile) => json!(profile),
            Err(_) => json!("error"),
        });
    }
    let definitions = Definitions::default();
    Kind::Github.register_secrets(&definitions);
    let definitions: Vec<_> = ["OAUTH_GITHUB_CLIENT_ID", "OAUTH_GITHUB_CLIENT_SECRET"].into_iter().map(|key| {
        let definition = definitions.get(key).unwrap();
        let mut result = json!({"key":key,"description":definition.description,"required":definition.required,"helpUrl":definition.help_url});
        if let Some(example) = definition.example {
            result["example"] = json!(example);
        }
        result
    }).collect();
    json!({"serverName":provider.server_name(),"definitions":definitions,"path":url.path(),"query":url.query_pairs().into_owned().collect::<BTreeMap<_, _>>(),"outcomes":outcomes})
}

#[tokio::test]
async fn github_prefers_verified_email_and_falls_back_to_the_profile_identity() {
    let (base, unexpected, server) = fixture().await;
    let result = rust_result(&base).await;
    assert_eq!(result["serverName"], "github");
    assert_eq!(result["query"]["redirect_uri"], REDIRECT);
    assert_eq!(result["query"]["scope"], "read:user user:email");
    let outcomes = result["outcomes"].as_array().unwrap();
    assert_eq!(outcomes[0]["username"], "99@github");
    assert_eq!(outcomes[0]["email"], "rust-preferred@example.test");
    assert_eq!(outcomes[1]["email"], "rust-first@example.test");
    assert_eq!(outcomes[2]["email"], "rust-fallback@example.test");
    assert_eq!(outcomes[2]["emailVerified"], true);
    assert_eq!(outcomes[3]["emailVerified"], false);
    assert!(outcomes[3].get("email").is_none());
    assert_eq!(
        outcomes[4..],
        [
            json!("error"),
            json!("error"),
            Value::Null,
            Value::Null,
            json!("error"),
            json!("error"),
            json!("error"),
            json!("error"),
            json!("error")
        ]
    );
    assert_eq!(unexpected.load(Ordering::Relaxed), 0);
    server.abort();
}

struct FailureEvents(mpsc::UnboundedSender<Event>);

#[async_trait]
impl Analytics for FailureEvents {
    async fn identify(&self, _: User) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.0
            .send(event)
            .expect("the fixture is still receiving events");
        Ok(())
    }

    async fn page(&self, _: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

#[tokio::test]
async fn github_reports_oauth_failures_without_request_values() {
    let (base, unexpected, server) = fixture().await;
    let registry = Arc::new(Registry::default());
    let (sender, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(FailureEvents(sender)));
    let failures = Arc::new(BondFailures::attached(&registry));
    let unconfigured = provider(&base, false).with_failure_tracking(failures.clone());
    let configured = provider(&base, true).with_failure_tracking(failures);
    let request = |code| VerifyParams {
        code,
        code_verifier: Some(VERIFIER),
        redirect_uri: None,
    };
    assert!(matches!(
        unconfigured.verify(request("rust-grant-rejected")).await,
        Err(HttpError::InvalidConfiguration)
    ));
    for code in ["rust-grant-rejected", "rust-no-token"] {
        assert!(matches!(configured.verify(request(code)).await, Ok(None)));
    }
    for (code, error) in [
        ("rust-http-refusal", HttpError::Rejected(400)),
        ("rust-profile-rate-limit", HttpError::Rejected(429)),
        ("rust-profile-unauthorized", HttpError::Rejected(401)),
        ("rust-unsafe-id", HttpError::InvalidResponse),
    ] {
        assert!(matches!(configured.verify(request(code)).await, Err(actual) if actual == error));
    }
    assert!(
        configured
            .verify(request("rust-public-fallback"))
            .await
            .unwrap()
            .is_some()
    );

    let mut observed = BTreeSet::new();
    for _ in 0..7 {
        let event = timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.name, "bond.failure");
        let properties = event.properties.unwrap();
        assert_eq!(properties["bond"], "oauth-github");
        assert_eq!(properties.len(), 4);
        let json = serde_json::to_string(&properties).unwrap();
        assert!(
            !json.contains(SECRET)
                && !json.contains(VERIFIER)
                && !json.contains("rust-profile-rate-limit")
        );
        observed.insert((
            properties["operation"].as_str().unwrap().to_owned(),
            properties["errorName"].as_str().unwrap().to_owned(),
        ));
    }
    let expected = [
        ("exchangeCodeForTokens", "OAuthConfigurationError"),
        ("exchangeCodeForTokens", "OAuthGrantRejected"),
        ("exchangeCodeForTokens", "OAuthResponseError"),
        ("exchangeCodeForTokens", "OAuthTransportError"),
        ("getUserInfo", "OAuthTransportError"),
        ("getUserInfo", "OAuthResponseError"),
        ("getEmails", "Error"),
    ]
    .map(|(operation, error)| (operation.to_owned(), error.to_owned()));
    assert_eq!(observed, BTreeSet::from(expected));
    assert_eq!(unexpected.load(Ordering::Relaxed), 0);
    server.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published GitHub OAuth provider"]
async fn github_matches_published_profiles_grant_errors_and_setup_metadata() {
    let module = std::env::var_os("MOLECULE_TEST_GITHUB_OAUTH_JS_MODULE")
        .expect("set MOLECULE_TEST_GITHUB_OAUTH_JS_MODULE to the published provider entry point");
    let (base, unexpected, server) = fixture().await;
    let output = tokio::task::spawn_blocking({
        let base = base.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/github-reference.mjs"
                ))
                .arg(module)
                .arg(base)
                .args(CASES)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published GitHub OAuth fixture did not complete"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(rust_result(&base).await, reference);
    assert_eq!(unexpected.load(Ordering::Relaxed), 0);
    server.abort();
}
