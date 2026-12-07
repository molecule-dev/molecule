use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use molecule_api::http::HttpError;
use molecule_api::oauth::{AuthorizeParams, OAuthProvider, PkceMethod, VerifyParams};
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_oauth_external::{ExternalOAuth, Kind, Options, microsoft_issuers};
use rsa::RsaPrivateKey;
use rsa::pkcs1::EncodeRsaPrivateKey;
use rsa::rand_core::OsRng;
use rsa::traits::PublicKeyParts;
use serde_json::{Value, json};
use tokio::net::TcpListener;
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
    assert_eq!(fields["client_id"], "rust-client");
    assert_eq!(fields["client_secret"], "rust-example-only=&");
    if fields["grant_type"] == "refresh_token" {
        assert_eq!(provider, "microsoft");
        assert_eq!(fields["refresh_token"], "rust-refresh-original");
        return Json(json!({"access_token":"rust-new-token","expires_in":315,"refresh_token":"rust-rotated"})).into_response();
    }
    assert_eq!(fields["grant_type"], "authorization_code");
    assert_eq!(fields["redirect_uri"], CALLBACK);
    assert_eq!(fields["code_verifier"], "rust-pkce-with-plus+ampersand&");
    match fields["code"].as_str() {
        "rust-bad-grant" if provider == "github" => Json(json!({"error":"bad_verification_code"})).into_response(),
        "rust-bad-grant" => (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_grant"}))).into_response(),
        "rust-bad-client" => (StatusCode::UNAUTHORIZED, Json(json!({"error":"invalid_client"}))).into_response(),
        "rust-valid" => Json(json!({"access_token":"rust-valid-token","id_token":"rust-id","expires_in":120,"token_type":"Bearer"})).into_response(),
        "rust-no-address-scope" => Json(json!({"access_token":"rust-legacy-token"})).into_response(),
        _ => StatusCode::NOT_IMPLEMENTED.into_response(),
    }
}

async fn profile(
    State(fixture): State<Arc<Fixture>>,
    Path(provider): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    assert!(matches!(
        headers[header::AUTHORIZATION].to_str().unwrap(),
        "Bearer rust-valid-token" | "Bearer rust-legacy-token"
    ));
    fixture.profile_calls.fetch_add(1, Ordering::SeqCst);
    Json(match provider.as_str() {
        "google" => {
            json!({"sub":"rust-google-id","email":"rust-google@example.test","verified_email":true,"given_name":"Rust","family_name":"Google","picture":"https://avatar.example/google"})
        }
        "github" => {
            json!({"id":99,"login":"rust-github","name":"Rust GitHub","bio":"rust-bio","email":"rust-public@example.test","avatar_url":"https://avatar.example/github"})
        }
        "microsoft" => {
            json!({"id":"rust-directory-id","mail":null,"userPrincipalName":"rust-microsoft@example.test","givenName":"Rust","surname":"Microsoft","department":"fixture"})
        }
        _ => panic!("unexpected profile"),
    })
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

fn grant(code: &str) -> VerifyParams<'_> {
    VerifyParams {
        code,
        code_verifier: Some("rust-pkce-with-plus+ampersand&"),
        redirect_uri: None,
    }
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
    let client = ExternalOAuth::new(
        Kind::Github,
        Some(id),
        Some(secret),
        Options::for_provider(Kind::Github, None).unwrap(),
    )
    .unwrap();
    let verifier = synthetic_verifier();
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
