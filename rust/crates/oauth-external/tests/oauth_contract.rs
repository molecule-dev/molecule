use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path as FsPath;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use molecule_api::analytics::{
    ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User,
};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::oauth::{AuthorizeParams, OAUTH, OAuthProvider, PkceMethod, VerifyParams};
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_oauth_external::{
    ExternalOAuth, Kind, MICROSOFT_DEFAULT_SCOPE, MICROSOFT_GRAPH_ME_URL, Options,
    microsoft_issuers, microsoft_jwks_url,
};
use rsa::RsaPrivateKey;
use rsa::pkcs1::EncodeRsaPrivateKey;
use rsa::rand_core::OsRng;
use rsa::traits::PublicKeyParts;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::timeout;
use url::Url;

const TENANT: &str = "f1c86432-cc2a-4bfd-af1b-6375793f0248";
const OTHER_TENANT: &str = "c434101e-fa2d-4c84-ba57-0245d705e3be";
const PERSONAL_TENANT: &str = "9188040d-6c67-4c5b-b112-36a304b66dad";
const CALLBACK: &str = "https://rust-app.example/oauth?from=profile";

#[derive(Default)]
struct Fixture {
    current_key: Option<Value>,
    replacement_key: Option<Value>,
    jwks_calls: AtomicUsize,
    profile_calls: AtomicUsize,
}

async fn boot(fixture: Arc<Fixture>) -> (Url, tokio::task::JoinHandle<std::io::Result<()>>) {
    let router = Router::new()
        .route("/{provider}/token", post(token))
        .route("/{provider}/profile", get(profile))
        .route("/github/emails", get(github_emails))
        .route("/microsoft/jwks", get(jwks))
        .route(
            "/microsoft/jwks-unavailable",
            get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        )
        .route(
            "/microsoft/jwks-empty",
            get(|| async { Json(json!({"keys":[]})) }),
        )
        .with_state(fixture);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    (
        Url::parse(&format!("http://{address}/")).unwrap(),
        tokio::spawn(async move { axum::serve(listener, router).await }),
    )
}

async fn token(Path(provider): Path<String>, headers: HeaderMap, body: String) -> Response {
    assert_eq!(
        headers[header::CONTENT_TYPE],
        "application/x-www-form-urlencoded"
    );
    assert_eq!(headers[header::ACCEPT], "application/json");
    let fields = url::form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect::<BTreeMap<_, _>>();
    if matches!(provider.as_str(), "google" | "twitter")
        && !fields.contains_key("client_id")
        && !fields.contains_key("client_secret")
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"invalid_client"})),
        )
            .into_response();
    }
    assert_eq!(fields["client_id"], "rust-client");
    if provider == "twitter" {
        let encoded = headers[header::AUTHORIZATION]
            .to_str()
            .unwrap()
            .strip_prefix("Basic ")
            .unwrap();
        assert!(STANDARD.decode(encoded).unwrap() == b"rust-client:rust-example-only=&");
        assert!(!fields.contains_key("client_secret"));
    } else {
        assert_eq!(fields["client_secret"], "rust-example-only=&");
    }
    let grant_type = fields.get("grant_type").map(String::as_str);
    if grant_type == Some("refresh_token") {
        assert_eq!(provider, "microsoft");
        if fields["refresh_token"] == "rust-refresh-refused" {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({"error":"invalid_client"})),
            )
                .into_response();
        }
        assert_eq!(fields["refresh_token"], "rust-refresh-original");
        return Json(json!({"access_token":"rust-new-token","expires_in":315,"refresh_token":"rust-rotated"})).into_response();
    }
    assert_eq!(
        grant_type,
        (provider != "facebook").then_some("authorization_code")
    );
    assert_eq!(fields["redirect_uri"], CALLBACK);
    assert_eq!(
        fields.get("code_verifier").map(String::as_str),
        (!matches!(provider.as_str(), "facebook" | "linkedin"))
            .then_some("rust-pkce-with-plus+ampersand&"),
    );
    match fields.get("code").map_or("", String::as_str) {
        "rust-bad-grant" if provider == "github" => Json(json!({"error":"bad_verification_code"})).into_response(),
        "rust-bad-grant" => (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_grant"}))).into_response(),
        "rust-bad-client" => (StatusCode::UNAUTHORIZED, Json(json!({"error":"invalid_client"}))).into_response(),
        "rust-facebook-code" => (StatusCode::BAD_REQUEST, Json(json!({"error":{"type":"OAuthException","code":100,"error_subcode":36008}}))).into_response(),
        "rust-facebook-config" => (StatusCode::BAD_REQUEST, Json(json!({"error":{"type":"OAuthException","code":100,"error_subcode":9}}))).into_response(),
        "rust-twitter-code" => (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_request","error_description":"Value passed for the AUTHORIZATION CODE was invalid, or expired."}))).into_response(),
        "rust-twitter-config" => (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_request","error_description":"Missing redirect parameter"}))).into_response(),
        "rust-twitter-invalid-json" => (StatusCode::BAD_REQUEST, "rust-invalid-json").into_response(),
        "rust-onward" => (StatusCode::TEMPORARY_REDIRECT, [(header::LOCATION, "/discord/profile")]).into_response(),
        "rust-whitespace-token" => Json(json!({"access_token":"rust invalid-token"})).into_response(),
        "rust-no-token" => Json(json!({})).into_response(),
        "rust-grant-envelope" => Json(json!({"error":"invalid_grant"})).into_response(),
        "rust-no-identity" => Json(json!({"access_token":"rust-no-identity-token"})).into_response(),
        "rust-rejected-profile" => Json(json!({"access_token":"rust-rejected-profile-token"})).into_response(),
        "" => (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_request"}))).into_response(),
        "rust-fallback" => Json(json!({"access_token":"rust-fallback-token"})).into_response(),
        "rust-valid" => Json(json!({"access_token":"rust-valid-token","id_token":"rust-id","expires_in":120,"token_type":"Bearer"})).into_response(),
        "rust-no-address-scope" => Json(json!({"access_token":"rust-legacy-token"})).into_response(),
        _ => StatusCode::NOT_IMPLEMENTED.into_response(),
    }
}

async fn profile(
    State(fixture): State<Arc<Fixture>>,
    Path(provider): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    assert_eq!(headers[header::ACCEPT], "application/json");
    let authorization = headers[header::AUTHORIZATION].to_str().unwrap();
    let fallback = authorization == "Bearer rust-fallback-token";
    fixture.profile_calls.fetch_add(1, Ordering::SeqCst);
    if authorization == "Bearer rust-no-identity-token" {
        return Json(json!({"id":"\u{feff}","sub":"\u{feff}"})).into_response();
    }
    if authorization == "Bearer rust-rejected-profile-token" {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":"rust-limited"})),
        )
            .into_response();
    }
    assert!(matches!(
        authorization,
        "Bearer rust-valid-token" | "Bearer rust-legacy-token" | "Bearer rust-fallback-token"
    ));
    Json(match provider.as_str() {
        "discord" if fallback => json!({"id":"rust-discord-fallback","email":null,"verified":true}),
        "discord" => {
            json!({"id":"rust-discord/id","username":"rust-discord","global_name":"Rust Discord","avatar":"rust avatar","email":"rust-discord@example.test","verified":true})
        }
        "facebook" => {
            let query = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
                .into_owned()
                .collect::<BTreeMap<_, _>>();
            assert_eq!(query["fields"], "id,name,email,picture.type(large)");
            if fallback {
                json!({"id":"rust-facebook-fallback","picture":{"data":{"url":"https://avatar.example/facebook","is_silhouette":false}}})
            } else {
                json!({"id":"rust-facebook-id","name":"Rust Facebook","email":"rust-facebook@example.test","email_verified":true,"picture":{"data":{"url":"https://avatar.example/facebook","is_silhouette":true}}})
            }
        }
        "linkedin" if fallback => {
            json!({"sub":"rust-linkedin-fallback","email":"rust-linkedin-fallback@example.test","email_verified":true,"name":"Rust Preferred Name","given_name":"Ignored"})
        }
        "linkedin" => {
            json!({"sub":"rust-linkedin-id","email":"rust-linkedin@example.test","email_verified":"true","given_name":"Rust","family_name":"LinkedIn","picture":"https://avatar.example/linkedin"})
        }
        "google" if fallback => {
            json!({"sub":"rust-google-fallback","email":"rust-fallback@example.test","email_verified":"true","given_name":"\u{feff}Rust","family_name":"Fallback\u{feff}","picture":"https://avatar.example/google-fallback"})
        }
        "google" => {
            json!({"sub":"rust-google-id","email":"rust-google@example.test","verified_email":true,"given_name":"Rust","family_name":"Google","picture":"https://avatar.example/google"})
        }
        "github" => {
            json!({"id":99,"login":"rust-github","name":"Rust GitHub","bio":"rust-bio","email":"rust-public@example.test","avatar_url":"https://avatar.example/github"})
        }
        "microsoft" => {
            json!({"id":"rust-directory-id","mail":null,"userPrincipalName":"rust-microsoft@example.test","givenName":"Rust","surname":"Microsoft","department":"fixture"})
        }
        "twitter" => {
            let query = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
                .into_owned()
                .collect::<BTreeMap<_, _>>();
            assert_eq!(query["user.fields"], "description,profile_image_url");
            if fallback {
                json!({"data":{"id":"rust-twitter-fallback","username":"","description":" ","profile_image_url":""}})
            } else {
                json!({"data":{"id":"rust-twitter-id","username":"rust-twitter","name":"Rust Twitter","description":"rust profile","profile_image_url":"https://avatar.example/rust_normal.png","email":"rust-twitter@example.test","verified":true}})
            }
        }
        _ => panic!("unexpected profile"),
    }).into_response()
}

async fn github_emails(headers: HeaderMap) -> Response {
    if headers[header::AUTHORIZATION] == "Bearer rust-legacy-token" {
        return StatusCode::FORBIDDEN.into_response();
    }
    Json(json!([
        {"email":"rust-unused@example.test","verified":false,"primary":true},
        {"email":"rust-second@example.test","verified":true},
        {"email":"rust-private@example.test","verified":true,"primary":true},
    ]))
    .into_response()
}

async fn jwks(State(fixture): State<Arc<Fixture>>) -> Json<Value> {
    let fetches = fixture.jwks_calls.fetch_add(1, Ordering::SeqCst);
    let mut keys = fixture.current_key.iter().cloned().collect::<Vec<_>>();
    if fetches > 0 {
        keys.extend(fixture.replacement_key.iter().cloned());
    }
    Json(json!({"keys":keys}))
}

fn configured(base: &Url, kind: Kind, tenant: Option<&str>) -> ExternalOAuth {
    let mut options = Options::for_provider(kind, tenant).unwrap();
    options.authorize_endpoint = base
        .join(&format!(
            "{}/authenticate?extra=fixture&client_id=bad",
            kind.name()
        ))
        .unwrap();
    options.token_endpoint = base.join(&format!("{}/token", kind.name())).unwrap();
    options.profile_endpoint = base.join(&format!("{}/profile", kind.name())).unwrap();
    if kind == Kind::Facebook {
        options
            .profile_endpoint
            .query_pairs_mut()
            .append_pair("fields", "id,name,email,picture.type(large)");
    }
    options.redirect_uri = Some(CALLBACK.to_owned());
    if kind == Kind::Github {
        options.emails_endpoint = Some(base.join("github/emails").unwrap());
    }
    if kind == Kind::Microsoft {
        options.jwks_endpoint = Some(base.join("microsoft/jwks").unwrap());
    }
    ExternalOAuth::new(
        kind,
        Some("rust-client".to_owned()),
        Some(SecretValue::new("rust-example-only=&")),
        options,
    )
    .unwrap()
}

#[tokio::test]
async fn social_oauth_bonds_use_provider_specific_forms_and_verified_profile_rules() {
    let state = Arc::new(Fixture::default());
    let (base, server) = boot(state.clone()).await;
    let registry = Registry::default();
    let definitions = Definitions::default();
    for (kind, scope, id, username, name, verified, avatar) in [
        (
            Kind::Discord,
            "identify email",
            "rust-discord/id",
            "rust-discord@discord",
            "Rust Discord",
            true,
            Some("https://cdn.discordapp.com/avatars/rust-discord%2Fid/rust%20avatar.png"),
        ),
        (
            Kind::Facebook,
            "email,public_profile",
            "rust-facebook-id",
            "rust-facebook@example.test@facebook",
            "Rust Facebook",
            false,
            None,
        ),
        (
            Kind::LinkedIn,
            "openid profile email",
            "rust-linkedin-id",
            "rust-linkedin@example.test@linkedin",
            "Rust LinkedIn",
            false,
            Some("https://avatar.example/linkedin"),
        ),
    ] {
        let defaults = Options::for_provider(kind, None).unwrap();
        assert_eq!(defaults.scope, scope);
        kind.register_secrets(&definitions);
        for suffix in ["CLIENT_ID", "CLIENT_SECRET"] {
            let key = format!("OAUTH_{}_{suffix}", kind.name().to_ascii_uppercase());
            let definition = definitions.get(&key).unwrap();
            assert!(definition.required && definition.help_url.is_some());
        }
        registry.bond_named(OAUTH, kind.name(), Arc::new(configured(&base, kind, None)));
        let provider = registry.require_named(OAUTH, kind.name()).unwrap();
        let authorization = provider
            .authorize_url(AuthorizeParams {
                redirect_uri: Some(CALLBACK),
                state: "rust-state",
                code_challenge: Some("rust-challenge"),
                code_challenge_method: PkceMethod::S256,
            })
            .unwrap()
            .unwrap();
        let params = Url::parse(&authorization)
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect::<BTreeMap<_, _>>();
        assert_eq!(params["client_id"], "rust-client");
        assert_eq!(params["state"], "rust-state");
        assert_eq!(params["scope"], scope);
        assert_eq!(params["redirect_uri"], CALLBACK);
        assert_eq!(params["response_type"], "code");
        assert_eq!(
            params.get("code_challenge").map(String::as_str),
            (kind == Kind::Discord).then_some("rust-challenge"),
        );
        assert_eq!(
            params.get("code_challenge_method").map(String::as_str),
            (kind == Kind::Discord).then_some("S256"),
        );
        assert!(matches!(
            provider.verify(grant("rust-bad-grant")).await,
            Ok(None)
        ));
        assert!(matches!(
            provider.verify(grant("rust-no-token")).await,
            Ok(None)
        ));
        assert!(matches!(
            provider.verify(grant("rust-whitespace-token")).await,
            Err(HttpError::InvalidResponse)
        ));
        assert!(provider.verify(grant("rust-onward")).await.is_err());
        assert!(matches!(
            provider.verify(grant("rust-bad-client")).await,
            Err(HttpError::Rejected(401))
        ));
        if kind == Kind::Facebook {
            assert!(matches!(
                provider.verify(grant("rust-facebook-code")).await,
                Ok(None)
            ));
            assert!(matches!(
                provider.verify(grant("rust-facebook-config")).await,
                Err(HttpError::Rejected(400))
            ));
        }
        let account = provider.verify(grant("rust-valid")).await.unwrap().unwrap();
        assert_eq!(account.oauth_id, id);
        assert_eq!(account.oauth_server, kind.name());
        assert_eq!(account.username, username);
        assert_eq!(account.name.as_deref(), Some(name));
        assert_eq!(account.email_verified, Some(verified));
        assert_eq!(account.avatar.as_deref(), avatar);
        let fallback = provider
            .verify(grant("rust-fallback"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(fallback.email_verified, Some(kind == Kind::LinkedIn));
        assert_eq!(
            fallback.avatar.as_deref(),
            (kind == Kind::Facebook).then_some("https://avatar.example/facebook")
        );
        if kind == Kind::LinkedIn {
            assert_eq!(fallback.name.as_deref(), Some("Rust Preferred Name"));
        } else {
            assert_eq!(
                fallback.username,
                format!("rust-{}-fallback@{}", kind.name(), kind.name())
            );
            assert!(fallback.email.is_none());
        }
    }
    assert_eq!(state.profile_calls.load(Ordering::SeqCst), 6);
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
}

fn grant(code: &str) -> VerifyParams<'_> {
    VerifyParams {
        code,
        code_verifier: Some("rust-pkce-with-plus+ampersand&"),
        redirect_uri: None,
    }
}

struct SocialFailureEvents(mpsc::UnboundedSender<Event>);

#[async_trait]
impl Analytics for SocialFailureEvents {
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
#[ignore = "requires the pinned published social OAuth and HTTP fetch packages"]
async fn social_oauth_matches_published_providers_against_loopback() {
    let modules = std::env::var_os("MOLECULE_TEST_SOCIAL_OAUTH_JS_MODULES")
        .expect("set the fixture's node_modules path");
    let script = FsPath::new(env!("CARGO_MANIFEST_DIR")).join("tests/social-reference.mjs");
    let state = Arc::new(Fixture::default());
    let (base, server) = boot(state.clone()).await;
    for kind in [
        Kind::Discord,
        Kind::Facebook,
        Kind::Google,
        Kind::LinkedIn,
        Kind::Twitter,
    ] {
        let mut cases = vec![
            "rust-valid",
            "rust-fallback",
            "rust-bad-grant",
            "rust-no-token",
            "rust-whitespace-token",
            "rust-bad-client",
            "rust-onward",
            "rust-no-identity",
            "rust-rejected-profile",
            "",
        ];
        if kind == Kind::Facebook {
            cases.extend(["rust-facebook-code", "rust-facebook-config"]);
        }
        if kind == Kind::Google {
            cases.push("rust-grant-envelope");
        }
        if kind == Kind::Twitter {
            cases.extend([
                "rust-grant-envelope",
                "rust-twitter-code",
                "rust-twitter-config",
                "rust-twitter-invalid-json",
            ]);
        }
        let output = tokio::task::spawn_blocking({
            let base = base.to_string();
            let script = script.clone();
            let modules = modules.clone();
            let cases = cases.clone();
            move || {
                Command::new("node")
                    .env_clear()
                    .env("PATH", std::env::var_os("PATH").unwrap())
                    .arg(script)
                    .arg(modules)
                    .arg(base)
                    .arg(kind.name())
                    .args(cases)
                    .output()
            }
        })
        .await
        .unwrap()
        .unwrap();
        assert!(
            output.status.success(),
            "{} reference fixture failed",
            kind.name()
        );
        let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
        let registry = Arc::new(Registry::default());
        let (sender, mut events) = mpsc::unbounded_channel();
        registry.bond(ANALYTICS, Arc::new(SocialFailureEvents(sender)));
        let failures = Arc::new(BondFailures::attached(&registry));
        let provider = configured(&base, kind, None).with_failure_tracking(failures.clone());
        let unconfigured =
            ExternalOAuth::new(kind, None, None, Options::for_provider(kind, None).unwrap())
                .unwrap()
                .with_failure_tracking(failures);
        let parameters = || AuthorizeParams {
            redirect_uri: Some(CALLBACK),
            state: "rust-state &",
            code_challenge: Some("rust-challenge"),
            code_challenge_method: PkceMethod::S256,
        };
        let url = Url::parse(&provider.authorize_url(parameters()).unwrap().unwrap()).unwrap();
        let missing_authorization = unconfigured.authorize_url(parameters()).unwrap();
        let invalid_state = provider
            .authorize_url(AuthorizeParams {
                state: "\u{feff}",
                ..parameters()
            })
            .is_err();
        let setup_case = cases[0];
        let mut outcomes = Vec::new();
        for code in cases {
            let mut grant = grant(code);
            grant.redirect_uri = (code == "rust-valid").then_some(CALLBACK);
            outcomes.push(match provider.verify(grant).await {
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
            let key = format!(
                "{}:{}",
                properties["operation"].as_str().unwrap(),
                properties["errorName"].as_str().unwrap(),
            );
            assert!(telemetry.insert(key, properties).is_none());
        }
        assert!(events.try_recv().is_err());
        let missing_configuration = unconfigured.verify(grant(setup_case)).await.is_err();
        assert_compared_fields(
            json!({
                "serverName": provider.server_name(),
                "definitions": setup_definitions(kind, &["CLIENT_ID", "CLIENT_SECRET"]),
                "path": url.path(),
                "query": url.query_pairs().into_owned().collect::<BTreeMap<_, _>>(),
                "outcomes": outcomes,
                "telemetry": telemetry,
                "missingAuthorization": missing_authorization,
                "invalidState": invalid_state,
                "missingConfiguration": missing_configuration,
            }),
            &reference,
            kind.name(),
        );
    }
    assert_eq!(state.profile_calls.load(Ordering::SeqCst), 40);
    server.abort();
}

fn setup_definitions(kind: Kind, suffixes: &[&str]) -> Vec<Value> {
    let definitions = Definitions::default();
    kind.register_secrets(&definitions);
    suffixes
        .iter()
        .map(|suffix| {
            let key = format!("OAUTH_{}_{suffix}", kind.name().to_ascii_uppercase());
            let definition = definitions.get(&key).unwrap();
            let mut value = json!({
                "key": definition.key,
                "required": definition.required,
                "description": definition.description,
                "helpUrl": definition.help_url,
            });
            if let Some(example) = definition.example {
                value["example"] = json!(example);
            }
            value
        })
        .collect()
}

fn assert_compared_fields(native: Value, published: &Value, provider: &str) {
    let native_fields = native.as_object().unwrap();
    let published_fields = published.as_object().unwrap();
    assert_eq!(native_fields.len(), published_fields.len());
    for (field, value) in native_fields {
        assert!(
            published_fields.get(field) == Some(value),
            "published {provider} OAuth differs for {field}"
        );
    }
}

#[tokio::test]
#[ignore = "requires the pinned published Microsoft OAuth and HTTP fetch packages"]
async fn microsoft_matches_published_token_refresh_and_graph_profiles() {
    let modules = std::env::var_os("MOLECULE_TEST_MICROSOFT_OAUTH_JS_MODULES")
        .expect("set the fixture's node_modules path");
    let script = FsPath::new(env!("CARGO_MANIFEST_DIR")).join("tests/microsoft-reference.mjs");
    let private = RsaPrivateKey::new(&mut OsRng, 2048).unwrap();
    let state = Arc::new(Fixture {
        current_key: Some(json!({
            "kty":"RSA","kid":"rust-current","alg":"RS256","use":"sig",
            "n":URL_SAFE_NO_PAD.encode(private.n().to_bytes_be()),
            "e":URL_SAFE_NO_PAD.encode(private.e().to_bytes_be()),
        })),
        ..Fixture::default()
    });
    let (base, server) = boot(state.clone()).await;
    let registry = Arc::new(Registry::default());
    let (sender, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(SocialFailureEvents(sender)));
    let failures = Arc::new(BondFailures::attached(&registry));
    let provider =
        configured(&base, Kind::Microsoft, Some(TENANT)).with_failure_tracking(failures.clone());
    let authorization = ExternalOAuth::new(
        Kind::Microsoft,
        Some("rust-client".into()),
        Some(SecretValue::new("rust-example-only=&")),
        Options::for_provider(Kind::Microsoft, Some(TENANT)).unwrap(),
    )
    .unwrap();
    let authorize = authorization
        .authorize_url(AuthorizeParams {
            redirect_uri: Some(CALLBACK),
            state: "rust-state &",
            code_challenge: Some("rust-challenge"),
            code_challenge_method: PkceMethod::S256,
        })
        .unwrap()
        .unwrap();
    let authorize = Url::parse(&authorize).unwrap();
    let token_json = |tokens: molecule_api_oauth_external::TokenSet| {
        let mut value = json!({
            "accessToken": tokens.access_token.expose(),
            "tokenType": tokens.token_type,
            "expiresIn": tokens.expires_in,
        });
        if let Some(token) = tokens.id_token {
            value["idToken"] = json!(token.expose());
        }
        if let Some(token) = tokens.refresh_token {
            value["refreshToken"] = json!(token.expose());
        }
        if let Some(scope) = tokens.scope {
            value["scope"] = json!(scope);
        }
        value
    };
    let token = provider
        .exchange_code(grant("rust-valid"))
        .await
        .unwrap()
        .unwrap();
    let refreshed = provider
        .refresh_access_token(&SecretValue::new("rust-refresh-original"))
        .await
        .unwrap();
    let refresh_refused = provider
        .refresh_access_token(&SecretValue::new("rust-refresh-refused"))
        .await
        .is_err();
    let mut outcomes = Vec::new();
    for code in [
        "rust-valid",
        "rust-bad-grant",
        "rust-no-token",
        "rust-no-identity",
        "rust-rejected-profile",
        "rust-bad-client",
    ] {
        outcomes.push(match provider.verify(grant(code)).await {
            Ok(profile) => json!(profile),
            Err(_) => json!("error"),
        });
    }
    let der = private.to_pkcs1_der().unwrap();
    let key = EncodingKey::from_rsa_der(der.as_bytes());
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let id_token = sign(&key, "rust-current", TENANT, "rust-client", now + 100);
    let verified = provider.verify_id_token(&id_token).await.unwrap();
    assert_eq!(
        provider.verify_id_token(&id_token).await.unwrap().sub,
        verified.sub
    );
    assert_eq!(state.jwks_calls.load(Ordering::SeqCst), 1);
    provider.clear_jwks_cache().await.unwrap();
    assert_eq!(
        provider.verify_id_token(&id_token).await.unwrap().sub,
        verified.sub
    );
    assert_eq!(state.jwks_calls.load(Ordering::SeqCst), 2);
    let mut jwks_failures = vec![
        provider
            .verify_id_token(&SecretValue::new("rust-malformed"))
            .await
            .is_err(),
    ];
    for path in ["microsoft/jwks-unavailable", "microsoft/jwks-empty"] {
        let mut options = Options::for_provider(Kind::Microsoft, Some(TENANT)).unwrap();
        options.jwks_endpoint = Some(base.join(path).unwrap());
        let provider = ExternalOAuth::new(
            Kind::Microsoft,
            Some("rust-client".into()),
            Some(SecretValue::new("rust-example-only=&")),
            options,
        )
        .unwrap()
        .with_failure_tracking(failures.clone());
        jwks_failures.push(provider.verify_id_token(&id_token).await.is_err());
    }
    assert_eq!(jwks_failures, [true, true, true]);
    let mut telemetry = BTreeMap::new();
    for _ in 0..8 {
        let event = timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.name, "bond.failure");
        let properties = event.properties.unwrap();
        let key = format!(
            "{}:{}",
            properties["operation"].as_str().unwrap(),
            properties["errorName"].as_str().unwrap(),
        );
        assert!(telemetry.insert(key, properties).is_none());
    }
    assert!(events.try_recv().is_err());
    let issuers = [
        microsoft_issuers(TENANT, Some(OTHER_TENANT)),
        microsoft_issuers("common", Some(TENANT)),
        microsoft_issuers("organizations", Some(PERSONAL_TENANT)),
        microsoft_issuers("consumers", Some(PERSONAL_TENANT)),
    ];
    let output = tokio::task::spawn_blocking(move || {
        let mut child = Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(script)
            .arg(modules)
            .arg(base.as_str())
            .arg(TENANT)
            .arg(OTHER_TENANT)
            .arg(PERSONAL_TENANT)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(id_token.expose().as_bytes())?;
        child.wait_with_output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published Microsoft OAuth fixture failed"
    );
    let native = json!({
        "definitions": setup_definitions(Kind::Microsoft, &["CLIENT_ID", "CLIENT_SECRET", "TENANT_ID"]),
        "path": authorize.path(),
        "query": authorize.query_pairs().into_owned().collect::<BTreeMap<_, _>>(),
        "token": token_json(token),
        "refreshed": token_json(refreshed),
        "refreshRefused": refresh_refused,
        "outcomes": outcomes,
        "telemetry": telemetry,
        "issuers": issuers,
        "jwksFailures": jwks_failures,
        "claims": {"sub":verified.sub, "iss":verified.iss, "aud":verified.aud, "tid":verified.tid, "name":verified.name},
    });
    let published = serde_json::from_slice::<Value>(&output.stdout).unwrap();
    assert_compared_fields(native, &published, "microsoft");
    assert_eq!(state.profile_calls.load(Ordering::SeqCst), 6);
    assert_eq!(state.jwks_calls.load(Ordering::SeqCst), 4);
    server.abort();
}

#[tokio::test]
async fn oauth_providers_form_encode_exchange_and_verify_profiles_with_correct_email_trust() {
    let state = Arc::new(Fixture::default());
    let (base, server) = boot(state.clone()).await;
    for (kind, scope, username, email, verified, name) in [
        (
            Kind::Google,
            "openid email profile",
            "rust-google@example.test@google",
            "rust-google@example.test",
            true,
            "Rust Google",
        ),
        (
            Kind::Github,
            "read:user user:email",
            "rust-github@github",
            "rust-private@example.test",
            true,
            "Rust GitHub",
        ),
        (
            Kind::Microsoft,
            "openid email profile User.Read",
            "rust-microsoft@example.test@microsoft",
            "rust-microsoft@example.test",
            false,
            "Rust Microsoft",
        ),
    ] {
        let provider = configured(&base, kind, None);
        let authorization = Url::parse(
            &provider
                .authorize_url(AuthorizeParams {
                    redirect_uri: Some(CALLBACK),
                    state: "rust-state",
                    code_challenge: Some("rust-challenge"),
                    code_challenge_method: PkceMethod::S256,
                })
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            authorization
                .query_pairs()
                .filter(|(key, _)| key == "client_id")
                .count(),
            1
        );
        let params = authorization
            .query_pairs()
            .into_owned()
            .collect::<BTreeMap<_, _>>();
        assert_eq!(params["client_id"], "rust-client");
        assert_eq!(params["state"], "rust-state");
        assert_eq!(params["scope"], scope);
        assert_eq!(params["redirect_uri"], CALLBACK);
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(params["extra"], "fixture");
        assert!(!params.contains_key("client_secret"));
        assert_eq!(
            params.get("response_mode").map(String::as_str),
            (kind == Kind::Microsoft).then_some("query")
        );
        assert!(matches!(
            provider.verify(grant("rust-bad-grant")).await,
            Ok(None)
        ));
        assert!(matches!(
            provider.verify(grant("rust-bad-client")).await,
            Err(HttpError::Rejected(401))
        ));
        let account = provider.verify(grant("rust-valid")).await.unwrap().unwrap();
        assert_eq!(account.username, username);
        assert_eq!(account.email.as_deref(), Some(email));
        assert_eq!(account.email_verified, Some(verified));
        assert_eq!(account.name.as_deref(), Some(name));
        if kind == Kind::Microsoft {
            assert_eq!(account.oauth_data.len(), 3);
            let refreshed = provider
                .refresh_access_token(&SecretValue::new("rust-refresh-original"))
                .await
                .unwrap();
            assert_eq!(refreshed.expires_in, Some(315));
            assert!(!format!("{refreshed:?}").contains("rust-new-token"));
        }
        if kind == Kind::Github {
            let fallback = provider
                .verify(grant("rust-no-address-scope"))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(fallback.email.as_deref(), Some("rust-public@example.test"));
            assert_eq!(fallback.email_verified, Some(true));
        }
    }
    assert_eq!(state.profile_calls.load(Ordering::SeqCst), 4);
    let definitions = Definitions::default();
    Kind::Microsoft.register_secrets(&definitions);
    assert!(
        !definitions
            .get("OAUTH_MICROSOFT_TENANT_ID")
            .unwrap()
            .required
    );
    server.abort();
}

fn sign(key: &EncodingKey, kid: &str, tenant: &str, audience: &str, expires: u64) -> SecretValue {
    let mut header = Header::new(Algorithm::RS256);
    header.kid = Some(kid.to_owned());
    SecretValue::new(encode(&header, &json!({"sub":"rust-msft-sub","iat":expires-200,"exp":expires,"tid":tenant,"aud":audience,"iss":format!("https://login.microsoftonline.com/{tenant}/v2.0"),"name":"Rust Directory"}), key).unwrap())
}

#[tokio::test]
async fn microsoft_jwks_validates_signature_audience_expiry_and_pinned_tenant() {
    let private = RsaPrivateKey::new(&mut OsRng, 2048).unwrap();
    let jwk = |kid: &str| {
        json!({
            "kty":"RSA","kid":kid,"alg":"RS256","use":"sig",
            "n":URL_SAFE_NO_PAD.encode(private.n().to_bytes_be()),
            "e":URL_SAFE_NO_PAD.encode(private.e().to_bytes_be()),
            "issuer":"https://login.microsoftonline.com/{tenantid}/v2.0"
        })
    };
    let state = Arc::new(Fixture {
        current_key: Some(jwk("rust-current")),
        replacement_key: Some(jwk("rust-rotated")),
        ..Fixture::default()
    });
    let (base, server) = boot(state.clone()).await;
    let der = private.to_pkcs1_der().unwrap();
    let key = EncodingKey::from_rsa_der(der.as_bytes());
    let provider = configured(&base, Kind::Microsoft, Some(TENANT));
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let token = sign(&key, "rust-current", TENANT, "rust-client", now + 100);
    assert_eq!(
        provider.verify_id_token(&token).await.unwrap().sub,
        "rust-msft-sub"
    );
    assert_eq!(state.jwks_calls.load(Ordering::SeqCst), 1);
    assert!(matches!(
        provider
            .verify_id_token(&sign(
                &key,
                "rust-current",
                OTHER_TENANT,
                "rust-client",
                now + 100
            ))
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert!(matches!(
        provider
            .verify_id_token(&sign(&key, "rust-current", TENANT, "wrong", now + 100))
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert!(matches!(
        provider
            .verify_id_token(&sign(&key, "rust-current", TENANT, "rust-client", now - 10))
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert_eq!(state.jwks_calls.load(Ordering::SeqCst), 1);
    assert!(
        provider
            .verify_id_token(&sign(
                &key,
                "rust-rotated",
                TENANT,
                "rust-client",
                now + 100
            ))
            .await
            .is_ok()
    );
    assert!(matches!(
        provider
            .verify_id_token(&sign(
                &key,
                "rust-unknown",
                TENANT,
                "rust-client",
                now + 100
            ))
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert_eq!(state.jwks_calls.load(Ordering::SeqCst), 2);
    provider.clear_jwks_cache().await.unwrap();
    assert!(provider.verify_id_token(&token).await.is_ok());
    assert_eq!(state.jwks_calls.load(Ordering::SeqCst), 3);
    let common = configured(&base, Kind::Microsoft, Some("common"));
    assert!(
        common
            .verify_id_token(&sign(
                &key,
                "rust-current",
                OTHER_TENANT,
                "rust-client",
                now + 100
            ))
            .await
            .is_ok()
    );
    assert!(microsoft_issuers("organizations", Some(PERSONAL_TENANT)).is_empty());
    assert!(microsoft_issuers("consumers", Some(TENANT)).is_empty());
    assert_eq!(
        microsoft_issuers("consumers", Some(PERSONAL_TENANT)).len(),
        2
    );
    server.abort();
}

fn synthetic_verifier() -> String {
    format!(
        "rust-{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

#[tokio::test]
#[ignore = "requires configured Google OAuth application credentials"]
async fn google_live_rejects_a_synthetic_grant_with_configured_application() {
    let client = ExternalOAuth::from_environment(Kind::Google)
        .expect("Google OAuth configuration must be valid");
    let verifier = synthetic_verifier();
    assert!(
        matches!(
            client
                .verify(VerifyParams {
                    code: &verifier,
                    code_verifier: Some(&verifier),
                    redirect_uri: Some("http://localhost:3000")
                })
                .await,
            Ok(None)
        ),
        "Google did not report an invalid grant"
    );
}

#[tokio::test]
#[ignore = "requires configured Microsoft OAuth application credentials"]
async fn microsoft_live_rejects_a_synthetic_grant_with_configured_application() {
    let client = ExternalOAuth::from_environment(Kind::Microsoft)
        .expect("Microsoft OAuth configuration must be valid");
    let verifier = synthetic_verifier();
    assert!(
        matches!(
            client
                .verify(VerifyParams {
                    code: &verifier,
                    code_verifier: Some(&verifier),
                    redirect_uri: Some("http://localhost:3000")
                })
                .await,
            Ok(None)
        ),
        "Microsoft did not report an invalid grant"
    );
}

#[tokio::test]
#[ignore = "requires configured GitHub OAuth application credentials"]
async fn github_live_rejects_a_synthetic_grant_with_configured_application() {
    let id =
        std::env::var("OAUTH_GITHUB_CLIENT_ID").expect("GitHub OAuth client identifier missing");
    let secret = SecretValue::new(
        std::env::var("OAUTH_GITHUB_CLIENT_SECRET").expect("GitHub OAuth client secret missing"),
    );
    let options = Options::for_provider(Kind::Github, None).unwrap();
    let verifier = synthetic_verifier();
    let canonical = molecule_api_http::ServiceClient::new(
        options.token_endpoint.as_str(),
        None,
        std::time::Duration::from_secs(15),
    )
    .unwrap();
    let form = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs([
            ("client_id", id.as_str()),
            ("client_secret", secret.expose()),
            ("code", verifier.as_str()),
            ("code_verifier", verifier.as_str()),
            ("grant_type", "authorization_code"),
        ])
        .finish();
    let response = molecule_api_http::send(
        canonical
            .request_endpoint(axum::http::Method::POST)
            .header(header::ACCEPT, "application/json")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(form),
    )
    .await
    .expect("GitHub token endpoint is reachable");
    assert_eq!(response.status(), StatusCode::OK);
    let result: Value = molecule_api_http::json(response)
        .await
        .expect("GitHub token refusal is a JSON response");
    assert!(
        result.get("error").and_then(Value::as_str) == Some("bad_verification_code"),
        "GitHub did not accept the configured application credentials for the grant check",
    );
    let client = ExternalOAuth::new(Kind::Github, Some(id), Some(secret), options).unwrap();
    assert!(
        matches!(
            client
                .verify(VerifyParams {
                    code: &verifier,
                    code_verifier: Some(&verifier),
                    redirect_uri: None
                })
                .await,
            Ok(None)
        ),
        "GitHub did not report an invalid grant"
    );
}

#[tokio::test]
async fn microsoft_env_scope_override_failure_telemetry_and_malformed_jwks() {
    assert_eq!(MICROSOFT_DEFAULT_SCOPE, "openid email profile User.Read");
    assert_eq!(
        MICROSOFT_GRAPH_ME_URL,
        "https://graph.microsoft.com/v1.0/me"
    );
    assert_eq!(
        microsoft_jwks_url(TENANT).as_str(),
        format!("https://login.microsoftonline.com/{TENANT}/discovery/v2.0/keys")
    );
    assert_eq!(
        microsoft_jwks_url("").as_str(),
        "https://login.microsoftonline.com/common/discovery/v2.0/keys"
    );

    let private = RsaPrivateKey::new(&mut OsRng, 2048).unwrap();
    let rsa_jwk = json!({
        "kty": "RSA",
        "kid": "rust-rsa",
        "alg": "RS256",
        "use": "sig",
        "n": URL_SAFE_NO_PAD.encode(private.n().to_bytes_be()),
        "e": URL_SAFE_NO_PAD.encode(private.e().to_bytes_be()),
        "issuer": "https://login.microsoftonline.com/{tenantid}/v2.0"
    });
    let enc_jwk = json!({
        "kty": "RSA",
        "kid": "rust-enc",
        "alg": "RS256",
        "use": "enc",
        "n": URL_SAFE_NO_PAD.encode(private.n().to_bytes_be()),
        "e": URL_SAFE_NO_PAD.encode(private.e().to_bytes_be()),
        "issuer": "https://login.microsoftonline.com/{tenantid}/v2.0"
    });
    let ec_jwk = json!({ "kty": "EC", "kid": "rust-ec", "crv": "P-256" });
    let profile_hits = Arc::new(AtomicUsize::new(0));
    let profile_hits_handler = profile_hits.clone();

    let app = Router::new()
        .route(
            "/token",
            post(|body: String| async move {
                let fields: BTreeMap<_, _> = url::form_urlencoded::parse(body.as_bytes())
                    .into_owned()
                    .collect();
                match fields.get("code").map(String::as_str) {
                    Some("missing-token") => {
                        Json(json!({ "token_type": "Bearer" })).into_response()
                    }
                    Some("plain-400") => {
                        (StatusCode::BAD_REQUEST, "upstream proxy error").into_response()
                    }
                    _ => Json(json!({
                        "access_token": "ms-access-token",
                        "token_type": "Bearer",
                        "expires_in": 3599,
                    }))
                    .into_response(),
                }
            }),
        )
        .route(
            "/me",
            get(move || {
                let hits = profile_hits_handler.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    Json(json!({
                        "id": "AAD-456",
                        "mail": null,
                        "userPrincipalName": "bob@contoso.onmicrosoft.com",
                        "givenName": "Bob",
                        "surname": "Builder",
                    }))
                }
            }),
        )
        .route("/jwks-malformed", get(|| async { Json(json!({})) }))
        .route(
            "/jwks-mixed",
            get({
                let rsa = rsa_jwk.clone();
                let enc = enc_jwk.clone();
                let ec = ec_jwk.clone();
                move || {
                    let body = json!({ "keys": [ec.clone(), enc.clone(), rsa.clone()] });
                    async move { Json(body) }
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await });

    // Environment lookup resolves Microsoft settings and tenant-scoped endpoints.
    let from_env = ExternalOAuth::from_env_with(Kind::Microsoft, |key| match key {
        "OAUTH_MICROSOFT_CLIENT_ID" => Some("env-ms-client".to_owned()),
        "OAUTH_MICROSOFT_CLIENT_SECRET" => Some("env-ms-secret".to_owned()),
        "OAUTH_MICROSOFT_TENANT_ID" => Some(TENANT.to_owned()),
        "APP_ORIGIN" => Some("http://localhost:3000".to_owned()),
        _ => None,
    })
    .unwrap();
    let custom_auth = Url::parse(
        &from_env
            .authorize_url_with_scope(
                AuthorizeParams {
                    redirect_uri: Some("http://localhost:3000/cb"),
                    state: "ms-state",
                    code_challenge: None,
                    code_challenge_method: PkceMethod::S256,
                },
                Some("openid offline_access Mail.Read"),
            )
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        custom_auth.path(),
        format!("/{TENANT}/oauth2/v2.0/authorize")
    );
    let params: BTreeMap<_, _> = custom_auth.query_pairs().into_owned().collect();
    assert_eq!(params["scope"], "openid offline_access Mail.Read");
    assert_eq!(params["response_mode"], "query");
    assert!(!params.contains_key("code_challenge"));

    // Unconfigured client_id returns Ok(None), blank state returns InvalidRequest.
    let unconfigured = ExternalOAuth::from_env_with(Kind::Microsoft, |_| None).unwrap();
    assert!(
        unconfigured
            .authorize_url(AuthorizeParams {
                redirect_uri: None,
                state: "ok",
                code_challenge: None,
                code_challenge_method: PkceMethod::S256,
            })
            .unwrap()
            .is_none()
    );
    assert_eq!(
        from_env
            .authorize_url(AuthorizeParams {
                redirect_uri: None,
                state: "   ",
                code_challenge: None,
                code_challenge_method: PkceMethod::S256,
            })
            .unwrap_err(),
        HttpError::InvalidRequest
    );

    let registry = Arc::new(Registry::default());
    let (sender, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(SocialFailureEvents(sender)));
    let failures = Arc::new(BondFailures::attached(&registry));

    let mut options = Options::for_provider(Kind::Microsoft, Some(TENANT)).unwrap();
    options.token_endpoint = base.join("token").unwrap();
    options.profile_endpoint = base.join("me").unwrap();
    options.jwks_endpoint = Some(base.join("jwks-malformed").unwrap());
    let provider = ExternalOAuth::new(
        Kind::Microsoft,
        Some("rust-client".to_owned()),
        Some(SecretValue::new("rust-secret")),
        options,
    )
    .unwrap()
    .with_failure_tracking(failures.clone());

    // Invalid bearer token fails before contacting Graph and reports OAuthResponseError.
    assert_eq!(
        provider
            .get_user_info(&SecretValue::new("invalid\nvalue"))
            .await
            .err(),
        Some(HttpError::InvalidResponse)
    );
    assert_eq!(profile_hits.load(Ordering::SeqCst), 0);
    let bearer_event = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    let bearer_props = bearer_event.properties.as_ref().unwrap();
    assert_eq!(bearer_props["bond"], "oauth-microsoft");
    assert_eq!(bearer_props["operation"], "getUserInfo");
    assert_eq!(bearer_props["errorName"], "OAuthResponseError");

    // mail: null falls back to userPrincipalName; name joins givenName + surname.
    let info = provider
        .get_user_info(&SecretValue::new("ms-access-token"))
        .await
        .unwrap();
    assert_eq!(info.email.as_deref(), Some("bob@contoso.onmicrosoft.com"));
    assert_eq!(info.name.as_deref(), Some("Bob Builder"));
    assert_eq!(info.email_verified, Some(false));
    assert_eq!(profile_hits.load(Ordering::SeqCst), 1);

    // 200 without access_token is an error (never Ok(None)) for Microsoft.
    assert_eq!(
        provider
            .verify(VerifyParams {
                code: "missing-token",
                code_verifier: None,
                redirect_uri: Some("http://localhost:3000/cb"),
            })
            .await
            .err(),
        Some(HttpError::InvalidResponse)
    );
    let missing_event = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    let missing_props = missing_event.properties.as_ref().unwrap();
    assert_eq!(missing_props["operation"], "exchangeCodeForTokens");
    assert_eq!(missing_props["errorName"], "OAuthResponseError");

    // Non-JSON 400 stays Rejected(400) with OAuthTransportError.
    assert_eq!(
        provider
            .verify(VerifyParams {
                code: "plain-400",
                code_verifier: None,
                redirect_uri: Some("http://localhost:3000/cb"),
            })
            .await
            .err(),
        Some(HttpError::Rejected(400))
    );
    let bad_400_event = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    let bad_400_props = bad_400_event.properties.as_ref().unwrap();
    assert_eq!(bad_400_props["operation"], "exchangeCodeForTokens");
    assert_eq!(bad_400_props["errorName"], "OAuthTransportError");

    // Malformed JWKS (`{}`) yields InvalidResponse and reports getJwks + verifyIdToken.
    let der = private.to_pkcs1_der().unwrap();
    let key = EncodingKey::from_rsa_der(der.as_bytes());
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let valid_token = sign(&key, "rust-rsa", TENANT, "rust-client", now + 300);
    assert_eq!(
        provider.verify_id_token(&valid_token).await.err(),
        Some(HttpError::InvalidResponse)
    );
    let jwks_empty = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    let verify_fail = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        jwks_empty.properties.as_ref().unwrap()["operation"],
        "getJwks"
    );
    assert_eq!(
        verify_fail.properties.as_ref().unwrap()["operation"],
        "verifyIdToken"
    );

    // Mixed EC + enc-use RSA + sig-use RSA JWKS verifies sig-use RSA and rejects EC/enc/immature nbf.
    let mut mixed_options = Options::for_provider(Kind::Microsoft, Some(TENANT)).unwrap();
    mixed_options.jwks_endpoint = Some(base.join("jwks-mixed").unwrap());
    let mixed = ExternalOAuth::new(
        Kind::Microsoft,
        Some("rust-client".to_owned()),
        Some(SecretValue::new("rust-secret")),
        mixed_options,
    )
    .unwrap();
    assert_eq!(
        mixed.verify_id_token(&valid_token).await.unwrap().sub,
        "rust-msft-sub"
    );
    let enc_token = sign(&key, "rust-enc", TENANT, "rust-client", now + 300);
    assert_eq!(
        mixed.verify_id_token(&enc_token).await.err(),
        Some(HttpError::InvalidResponse)
    );
    let ec_token = sign(&key, "rust-ec", TENANT, "rust-client", now + 300);
    assert_eq!(
        mixed.verify_id_token(&ec_token).await.err(),
        Some(HttpError::InvalidResponse)
    );
    let mut future_nbf_header = Header::new(Algorithm::RS256);
    future_nbf_header.kid = Some("rust-rsa".to_owned());
    let future_nbf = SecretValue::new(
        encode(
            &future_nbf_header,
            &json!({
                "sub": "rust-msft-sub",
                "iat": now,
                "nbf": now + 60,
                "exp": now + 300,
                "tid": TENANT,
                "aud": "rust-client",
                "iss": format!("https://login.microsoftonline.com/{TENANT}/v2.0"),
            }),
            &key,
        )
        .unwrap(),
    );
    assert_eq!(
        mixed.verify_id_token(&future_nbf).await.err(),
        Some(HttpError::InvalidRequest)
    );

    let definitions = Definitions::default();
    Kind::Microsoft.register_secrets(&definitions);
    assert!(
        definitions
            .get("OAUTH_MICROSOFT_CLIENT_ID")
            .unwrap()
            .required
    );
    assert!(
        definitions
            .get("OAUTH_MICROSOFT_CLIENT_SECRET")
            .unwrap()
            .required
    );
    let tenant_def = definitions.get("OAUTH_MICROSOFT_TENANT_ID").unwrap();
    assert!(!tenant_def.required);
    assert_eq!(tenant_def.example.as_deref(), Some("common"));
    server.abort();
}
