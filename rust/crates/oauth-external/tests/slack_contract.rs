use std::{
    collections::BTreeMap,
    path::Path,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Form, Json, Router,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use molecule_api::{
    http::HttpError,
    oauth::{AuthorizeParams, OAuthProvider, PkceMethod, VerifyParams},
    secrets::{Definitions, SecretValue},
};
use molecule_api_oauth_external::{ExternalOAuth, Kind, Options};
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinHandle};
use url::Url;

const CLIENT: &str = "rust-slack-fixture-client";
const SECRET: &str = "rust-slack-fixture &+";
const VERIFIER: &str = "rust-slack-pkce-verifier-0123456789ABCDEFG";
const REDIRECT: &str = "https://rust-slack.example.test/callback?first=1&second=2";
const ORIGIN: &str = "https://rust-slack.example.test";
const CASES: &[&str] = &[
    "rust-profile",
    "rust-fallback",
    "rust-grant-200",
    "rust-grant-400",
    "rust-invalid-client",
    "rust-bearer-space",
    "rust-missing-token",
    "rust-missing-sub",
    "rust-rejected-profile",
    "rust-redirect",
];

async fn token(
    headers: HeaderMap,
    Form(body): Form<BTreeMap<String, String>>,
) -> impl IntoResponse {
    assert_eq!(headers[header::ACCEPT], "application/json");
    assert!(!headers.contains_key(header::AUTHORIZATION));
    assert_eq!(body["client_id"], CLIENT);
    assert_eq!(body["client_secret"], SECRET);
    assert_eq!(body["grant_type"], "authorization_code");
    assert_eq!(body["code_verifier"], VERIFIER);
    let code = body["code"].as_str();
    assert_eq!(
        body["redirect_uri"],
        if code == CASES[0] { REDIRECT } else { ORIGIN }
    );
    let reply = match code {
        "rust-profile" => json!({"ok": true, "access_token": "rust-primary-bearer"}),
        "rust-fallback" => json!({"access_token": "rust-fallback-bearer"}),
        "rust-grant-200" => {
            json!({"ok": false, "error": "invalid_code", "access_token":"rust-ignored-bearer"})
        }
        "rust-grant-400" => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"code_already_used"})),
            )
                .into_response();
        }
        "rust-invalid-client" => json!({"ok": false, "error": "bad_client_secret"}),
        "rust-bearer-space" => json!({"access_token": "rust-invalid token"}),
        "rust-missing-token" => json!({"ok": true}),
        "rust-missing-sub" => json!({"access_token": "rust-missing-sub-bearer"}),
        "rust-rejected-profile" => json!({"access_token": "rust-rejected-profile-bearer"}),
        "rust-redirect" => {
            return (StatusCode::TEMPORARY_REDIRECT, [("location", "/never")]).into_response();
        }
        _ => panic!("unrecognized synthetic OAuth token case"),
    };
    Json(reply).into_response()
}

async fn profile(headers: HeaderMap) -> Json<Value> {
    assert_eq!(headers[header::ACCEPT], "application/json");
    let profile = match headers[header::AUTHORIZATION].to_str().unwrap() {
        "Bearer rust-primary-bearer" => json!({
            "ok": true, "sub": "rust-slack-user", "name": "Rust Slack User",
            "email": "rust-slack@example.test", "email_verified": true,
            "picture": "https://example.test/rust-slack-avatar.png",
        }),
        "Bearer rust-fallback-bearer" => json!({
            "sub": "rust-other-user", "name": "\u{feff}", "given_name": "Rust", "family_name": "Fixture",
            "email_verified": "true", "https://slack.com/user_image_192": "https://example.test/rust-avatar-192.png",
        }),
        "Bearer rust-missing-sub-bearer" => json!({"sub": "\u{feff}"}),
        "Bearer rust-rejected-profile-bearer" => json!({"ok": false, "sub": "rust-do-not-use"}),
        _ => panic!("unexpected synthetic OAuth profile request"),
    };
    Json(profile)
}

async fn fixture() -> (String, Arc<AtomicUsize>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let redirects = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route("/token", post(token))
        .route("/profile", get(profile))
        .route(
            "/never",
            post({
                let redirects = redirects.clone();
                move || async move {
                    redirects.fetch_add(1, Ordering::Relaxed);
                    StatusCode::BAD_REQUEST
                }
            }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (base, redirects, server)
}

async fn rust_result(base: &str) -> Value {
    let mut options = Options::for_provider(Kind::Slack, None).unwrap();
    assert_eq!(
        options.authorize_endpoint.as_str(),
        "https://slack.com/openid/connect/authorize"
    );
    assert_eq!(
        options.token_endpoint.as_str(),
        "https://slack.com/api/openid.connect.token"
    );
    assert_eq!(
        options.profile_endpoint.as_str(),
        "https://slack.com/api/openid.connect.userInfo"
    );
    options.authorize_endpoint =
        Url::parse(&format!("{base}/authorize?keep=rust-fixture")).unwrap();
    options.token_endpoint = Url::parse(&format!("{base}/token")).unwrap();
    options.profile_endpoint = Url::parse(&format!("{base}/profile")).unwrap();
    options.redirect_uri = Some(ORIGIN.to_owned());
    let provider = ExternalOAuth::new(
        Kind::Slack,
        Some(CLIENT.into()),
        Some(SecretValue::new(SECRET)),
        options,
    )
    .unwrap();
    assert_eq!(provider.server_name(), "slack");
    let params = AuthorizeParams {
        redirect_uri: Some(REDIRECT),
        state: "rust-state &",
        code_challenge: Some("rust-pkce-challenge"),
        code_challenge_method: PkceMethod::S256,
    };
    let url = Url::parse(&provider.authorize_url(params).unwrap().unwrap()).unwrap();
    let mut outcomes = Vec::new();
    for code in CASES {
        let result = provider
            .verify(VerifyParams {
                code,
                code_verifier: Some(VERIFIER),
                redirect_uri: (*code == CASES[0]).then_some(REDIRECT),
            })
            .await;
        outcomes.push(match result {
            Ok(profile) => json!(profile),
            Err(HttpError::InvalidConfiguration) => json!("configuration"),
            Err(_) => json!("error"),
        });
    }
    json!({"path": url.path(), "query": url.query_pairs().into_owned().collect::<BTreeMap<_, _>>(), "outcomes": outcomes})
}

#[tokio::test]
async fn slack_oauth_uses_scoped_oidc_claims_and_rejects_invalid_callbacks() {
    let definitions = Definitions::default();
    Kind::Slack.register_secrets(&definitions);
    assert!(definitions.get("OAUTH_SLACK_CLIENT_ID").unwrap().required);
    assert!(
        definitions
            .get("OAUTH_SLACK_CLIENT_SECRET")
            .unwrap()
            .required
    );
    let (base, redirects, server) = fixture().await;
    let result = rust_result(&base).await;
    assert_eq!(result["query"]["scope"], "openid profile email");
    assert_eq!(result["query"]["code_challenge_method"], "S256");
    assert_eq!(result["query"]["redirect_uri"], REDIRECT);
    let outcomes = result["outcomes"].as_array().unwrap();
    assert_eq!(outcomes[0]["username"], "rust-slack@example.test@slack");
    assert_eq!(outcomes[0]["emailVerified"], true);
    assert_eq!(outcomes[1]["username"], "Rust Fixture@slack");
    assert_eq!(outcomes[1]["emailVerified"], false);
    assert!(outcomes[1].get("email").is_none());
    assert_eq!(
        outcomes[1]["avatar"],
        "https://example.test/rust-avatar-192.png"
    );
    assert_eq!(
        outcomes[2..],
        [
            Value::Null,
            Value::Null,
            json!("configuration"),
            json!("error"),
            Value::Null,
            json!("error"),
            json!("error"),
            json!("error")
        ],
    );
    assert_eq!(redirects.load(Ordering::Relaxed), 0);
    server.abort();
}

#[tokio::test]
#[ignore = "requires pinned npm dependencies for the upstream Slack OAuth source"]
async fn slack_matches_the_typescript_provider_against_loopback() {
    let dependencies = std::env::var_os("MOLECULE_TEST_SLACK_OAUTH_FIXTURE")
        .expect("set MOLECULE_TEST_SLACK_OAUTH_FIXTURE to the npm installation prefix");
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let source = crate_root
        .ancestors()
        .nth(3)
        .unwrap()
        .join("packages/api/bonds/oauth/slack/src");
    let script = crate_root.join("tests/slack-reference.mjs");
    let (base, redirects, server) = fixture().await;
    let output = tokio::task::spawn_blocking({
        let base = base.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .args([
                    script.as_os_str(),
                    dependencies.as_os_str(),
                    source.as_os_str(),
                ])
                .arg(base)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "upstream Slack OAuth fixture did not complete"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(rust_result(&base).await, reference);
    assert_eq!(redirects.load(Ordering::Relaxed), 0);
    server.abort();
}
