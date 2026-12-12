use std::{
    collections::BTreeMap,
    io::Write,
    path::Path,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Form, Json, Router,
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode};
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
    bond::Registry,
    http::HttpError,
    oauth::{AuthorizeParams, OAuthProvider, PkceMethod, VerifyParams},
    secrets::{Definitions, SecretValue},
};
use molecule_api_oauth_apple::{
    APPLE_AUTHORIZATION_URL, APPLE_ISSUER, APPLE_JWKS_URL, APPLE_TOKEN_URL, AppleOAuth,
    AuthorizationOptions, ClientCredentials, DEFAULT_CLIENT_SECRET_LIFETIME,
    MAX_CLIENT_SECRET_LIFETIME, Options, SERVER_NAME, create_client_secret, jwk_to_pem,
    register_secrets,
};
use openssl::{
    ec::{EcGroup, EcKey},
    nid::Nid,
    pkey::{PKey, Private},
    rsa::Rsa,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::timeout;
use url::Url;

const CLIENT: &str = "rust.synthetic.apple-client";
const TEAM: &str = "RUSTTEAM01";
const ASSERTION_KEY_ID: &str = "RUSTKEY001";
const REDIRECT: &str = "https://example.invalid/rust-apple-callback";
const SUBJECT: &str = "rust-fixture-apple-subject";

fn ec_signer() -> PKey<Private> {
    let curve = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).unwrap();
    PKey::from_ec_key(EcKey::generate(&curve).unwrap()).unwrap()
}

fn credentials(key: &PKey<Private>) -> ClientCredentials {
    let pkcs8 = String::from_utf8(key.private_key_to_pem_pkcs8().unwrap()).unwrap();
    ClientCredentials {
        client_id: CLIENT.to_owned(),
        team_id: TEAM.to_owned(),
        key_id: ASSERTION_KEY_ID.to_owned(),
        private_key: SecretValue::new(pkcs8.replace('\n', "\\n")),
    }
}

fn validate_assertion(jwt: &str, public_pem: &[u8], creds: &ClientCredentials) -> bool {
    let Ok(header) = jsonwebtoken::decode_header(jwt) else {
        return false;
    };
    if header.alg != Algorithm::ES256 || header.kid.as_deref() != Some(creds.key_id.as_str()) {
        return false;
    }
    let Ok(public) = DecodingKey::from_ec_pem(public_pem) else {
        return false;
    };
    let mut validation = Validation::new(Algorithm::ES256);
    validation.set_issuer(&[&creds.team_id]);
    validation.set_audience(&[APPLE_ISSUER]);
    let Ok(result) = decode::<Value>(jwt, &public, &validation) else {
        return false;
    };
    let claim = result.claims;
    claim["sub"].as_str() == Some(creds.client_id.as_str())
        && claim["exp"]
            .as_i64()
            .zip(claim["iat"].as_i64())
            .is_some_and(|(end, start)| end - start == 300)
}

#[test]
fn apple_signs_short_lived_es256_client_assertions_and_form_post_redirects() {
    let key = ec_signer();
    let credentials = credentials(&key);
    let public_pem = key.public_key_to_pem().unwrap();
    let assertion = create_client_secret(&credentials, DEFAULT_CLIENT_SECRET_LIFETIME).unwrap();
    assert!(validate_assertion(
        assertion.expose(),
        &public_pem,
        &credentials
    ));
    assert_eq!(
        create_client_secret(&credentials, Duration::ZERO).err(),
        Some(HttpError::InvalidRequest)
    );
    assert_eq!(
        create_client_secret(
            &credentials,
            MAX_CLIENT_SECRET_LIFETIME + Duration::from_secs(1)
        )
        .err(),
        Some(HttpError::InvalidRequest)
    );
    let apple = AppleOAuth::new(
        credentials,
        Options {
            fallback_redirect_uri: Some(REDIRECT.to_owned()),
            ..Options::default()
        },
    )
    .unwrap();
    let redirect = apple
        .authorize_url(AuthorizeParams {
            state: "rust-state",
            redirect_uri: None,
            code_challenge: Some("rust-synthetic-pkce"),
            code_challenge_method: PkceMethod::S256,
        })
        .unwrap()
        .unwrap();
    let redirect = Url::parse(&redirect).unwrap();
    assert_eq!(redirect.host_str(), Some("appleid.apple.com"));
    assert_eq!(redirect.path(), "/auth/authorize");
    let fields = redirect
        .query_pairs()
        .into_owned()
        .collect::<BTreeMap<_, _>>();
    assert_eq!(fields["response_type"], "code");
    assert_eq!(fields["response_mode"], "form_post");
    assert_eq!(fields["scope"], "name email");
    assert_eq!(fields["redirect_uri"], REDIRECT);
    assert_eq!(fields["state"], "rust-state");
    assert!(!fields.contains_key("code_challenge"));
    let advanced = apple
        .authorization_url(AuthorizationOptions {
            redirect_uri: REDIRECT,
            state: "rust-state",
            scope: Some("openid"),
            nonce: Some("rust-nonce"),
            response_mode: None,
        })
        .unwrap();
    let fields = Url::parse(&advanced)
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect::<BTreeMap<_, _>>();
    assert_eq!(fields["response_type"], "code id_token");
    assert_eq!(fields["response_mode"], "query");
    assert_eq!(fields["nonce"], "rust-nonce");
}

fn rsa_key(kid: &str) -> (EncodingKey, Value) {
    let rsa = Rsa::generate(2048).unwrap();
    let key = EncodingKey::from_rsa_pem(&rsa.private_key_to_pem().unwrap()).unwrap();
    let jwk = json!({"kty":"RSA","kid":kid,"n":URL_SAFE_NO_PAD.encode(rsa.n().to_vec()),
        "e":URL_SAFE_NO_PAD.encode(rsa.e().to_vec()),"alg":"RS256","use":"sig"});
    (key, jwk)
}

fn identity_token(key: &EncodingKey, kid: &str, audience: &str) -> SecretValue {
    identity_token_with_lifetime(key, kid, audience, 300)
}

fn identity_token_with_lifetime(
    key: &EncodingKey,
    kid: &str,
    audience: &str,
    lifetime: i64,
) -> SecretValue {
    let mut header = Header::new(Algorithm::RS256);
    header.kid = Some(kid.to_owned());
    let now = Utc::now().timestamp();
    let wire = json!({"iss":APPLE_ISSUER,"aud":audience,"sub":SUBJECT,"iat":now,"exp":now + lifetime,
        "email":"rust-synthetic-identity@example.invalid","email_verified":"true","access_token":"rust-synthetic-never-persist"});
    SecretValue::new(encode(&header, &wire, key).unwrap())
}

async fn boot_fixture(
    ecdsa: &PKey<Private>,
    active_jwk: Value,
    rotated_jwk: Value,
    id_token: SecretValue,
) -> (
    AppleOAuth,
    String,
    Arc<AtomicUsize>,
    tokio::task::JoinHandle<()>,
) {
    let client_pem = Arc::new(ecdsa.public_key_to_pem().unwrap());
    let rotations = Arc::new(AtomicUsize::new(0));
    let token_route = post(move |Form(fields): Form<BTreeMap<String, String>>| {
        let isolated_token = id_token.clone();
        let client_pem = client_pem.clone();
        async move {
            assert_eq!(fields["client_id"], CLIENT);
            let support = ClientCredentials {
                client_id: CLIENT.to_owned(),
                team_id: TEAM.to_owned(),
                key_id: ASSERTION_KEY_ID.to_owned(),
                private_key: SecretValue::new(""),
            };
            assert!(validate_assertion(
                &fields["client_secret"],
                &client_pem,
                &support
            ));
            match fields["grant_type"].as_str() {
                "authorization_code" => {
                    assert!(fields["code"].starts_with("rust-"));
                    assert_eq!(fields["redirect_uri"], REDIRECT);
                    assert!(!fields.contains_key("code_verifier"));
                    match fields["code"].as_str() {
                        "rust-invalid-grant" => (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_grant"}))).into_response(),
                        "rust-invalid-client" => (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid_client"}))).into_response(),
                        "rust-incomplete" => Json(json!({"access_token":"rust-synthetic-access"})).into_response(),
                        "rust-fixture-code" => Json(json!({"access_token":"rust-synthetic-access", "id_token":isolated_token.expose(), "refresh_token":"rust-synthetic-refresh", "expires_in":3600})).into_response(),
                        _ => panic!("unexpected synthetic grant"),
                    }
                }
                "refresh_token" => {
                    assert!(!fields.contains_key("redirect_uri"));
                    if fields["refresh_token"] == "rust-refused-refresh" {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error":"invalid_grant"})),
                        )
                            .into_response();
                    }
                    assert_eq!(fields["refresh_token"], "rust-synthetic-refresh");
                    Json(json!({"access_token":"rust-refreshed-access","expires_in":3600,"token_type":"Bearer"})).into_response()
                }
                _ => panic!("unexpected synthetic grant type"),
            }
        }
    });
    let keys_route = get({
        let rotations = rotations.clone();
        move || {
            let key = if rotations.fetch_add(1, Ordering::SeqCst) == 0 {
                active_jwk.clone()
            } else {
                rotated_jwk.clone()
            };
            async move { Json(json!({"keys":[key]})) }
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!(
        "http://{}/rust-apple-fixture",
        listener.local_addr().unwrap()
    );
    let options = Options {
        base_url: base.clone(),
        fallback_redirect_uri: Some(REDIRECT.to_owned()),
        ..Options::default()
    };
    let task = tokio::spawn(async move {
        let router = Router::new()
            .route("/rust-apple-fixture/auth/token", token_route)
            .route("/rust-apple-fixture/auth/keys", keys_route);
        axum::serve(listener, router).await.unwrap();
    });
    let apple = AppleOAuth::new(credentials(ecdsa), options).unwrap();
    (apple, base, rotations, task)
}

#[tokio::test]
async fn apple_exchanges_tokens_rotates_keys_and_persists_only_verified_identity() {
    let ecdsa = ec_signer();
    let (active_key, active_jwk) = rsa_key("rust-active-apple-key");
    let (rotated_key, rotated_jwk) = rsa_key("rust-rotated-apple-key");
    let id_token = identity_token(&active_key, "rust-active-apple-key", CLIENT);
    let (apple, _, rotations, task) = boot_fixture(&ecdsa, active_jwk, rotated_jwk, id_token).await;
    let properties = apple
        .verify(VerifyParams {
            code: "rust-fixture-code",
            code_verifier: Some("rust-ignored-by-apple"),
            redirect_uri: None,
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(properties.oauth_id, SUBJECT);
    assert_eq!(properties.oauth_server, "apple");
    assert_eq!(properties.email_verified, Some(true));
    assert_eq!(
        properties.username,
        "rust-synthetic-identity@example.invalid@apple"
    );
    assert!(!properties.oauth_data.contains_key("access_token"));
    assert_eq!(rotations.load(Ordering::SeqCst), 1);
    let claims = apple
        .verify_id_token(&identity_token(
            &rotated_key,
            "rust-rotated-apple-key",
            CLIENT,
        ))
        .await
        .unwrap();
    assert_eq!(claims["sub"], SUBJECT);
    assert_eq!(rotations.load(Ordering::SeqCst), 2);
    for invalid in [
        identity_token(&rotated_key, "rust-nonexistent", CLIENT),
        identity_token(
            &rotated_key,
            "rust-rotated-apple-key",
            "rust-wrong-audience",
        ),
        identity_token(&active_key, "rust-rotated-apple-key", CLIENT),
        identity_token_with_lifetime(&rotated_key, "rust-rotated-apple-key", CLIENT, -300),
    ] {
        assert_eq!(
            apple.verify_id_token(&invalid).await.err(),
            Some(HttpError::InvalidRequest)
        );
    }
    assert_eq!(rotations.load(Ordering::SeqCst), 2);
    assert!(
        apple
            .exchange_code_for_tokens("rust-invalid-grant", None)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        apple
            .exchange_code_for_tokens("rust-invalid-client", None)
            .await
            .err(),
        Some(HttpError::Rejected(400))
    );
    assert_eq!(
        apple
            .exchange_code_for_tokens("rust-incomplete", None)
            .await
            .err(),
        Some(HttpError::InvalidResponse)
    );
    let refreshed = apple
        .refresh_access_token(&SecretValue::new("rust-synthetic-refresh"))
        .await
        .unwrap();
    assert_eq!(refreshed.access_token.expose(), "rust-refreshed-access");
    assert!(refreshed.id_token.is_none());
    assert_eq!(refreshed.expires_in, Some(3600));
    let keys = apple.get_apple_jwks(false).await.unwrap();
    let pem = jwk_to_pem(&keys["rust-rotated-apple-key"]).unwrap();
    assert!(DecodingKey::from_rsa_pem(pem.as_bytes()).is_ok());
    apple.clear_jwks().await;
    assert_eq!(apple.get_apple_jwks(false).await.unwrap().len(), 1);
    assert_eq!(rotations.load(Ordering::SeqCst), 3);
    task.abort();
}

#[tokio::test]
async fn apple_tracks_jwks_and_id_token_failures_exposes_get_user_info_and_handles_missing_email() {
    assert_eq!(
        APPLE_AUTHORIZATION_URL,
        "https://appleid.apple.com/auth/authorize"
    );
    assert_eq!(APPLE_TOKEN_URL, "https://appleid.apple.com/auth/token");
    assert_eq!(APPLE_JWKS_URL, "https://appleid.apple.com/auth/keys");
    assert_eq!(SERVER_NAME, "apple");

    let ecdsa = ec_signer();
    let (rsa, jwk) = rsa_key("rust-info-key");
    let now = Utc::now().timestamp();
    let mut hdr = Header::new(Algorithm::RS256);
    hdr.kid = Some("rust-info-key".into());
    let no_email_token = SecretValue::new(
        encode(
            &hdr,
            &json!({
                "iss": APPLE_ISSUER,
                "aud": CLIENT,
                "sub": "sub-no-email",
                "iat": now,
                "exp": now + 300,
                "email_verified": "false"
            }),
            &rsa,
        )
        .unwrap(),
    );

    let mode = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/auth/keys",
            get({
                let mode = mode.clone();
                let jwk = jwk.clone();
                move || {
                    let m = mode.load(Ordering::SeqCst);
                    let jwk = jwk.clone();
                    async move {
                        match m {
                            0 => Json(json!({"keys": [jwk]})).into_response(),
                            1 => Json(json!({"keys": []})).into_response(),
                            _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                        }
                    }
                }
            }),
        )
        .route(
            "/auth/token",
            post({
                let token = no_email_token.clone();
                move || {
                    let token = token.clone();
                    async move {
                        Json(json!({
                            "access_token": "acc",
                            "id_token": token.expose(),
                            "expires_in": 3600,
                            "token_type": "Bearer"
                        }))
                    }
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let registry = Arc::new(Registry::default());
    let (tx, mut rx) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(FailureEvents(tx)));
    let apple = AppleOAuth::new(
        credentials(&ecdsa),
        Options {
            base_url: base,
            fallback_redirect_uri: None,
            ..Options::default()
        },
    )
    .unwrap()
    .with_failure_tracking(Arc::new(BondFailures::attached(&registry)));

    // Authorize URL omits redirect_uri when neither param nor fallback is configured
    let auth_url = Url::parse(
        &apple
            .authorize_url(AuthorizeParams {
                state: "st",
                redirect_uri: None,
                code_challenge: None,
                code_challenge_method: PkceMethod::S256,
            })
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert!(!auth_url.query_pairs().any(|(k, _)| k == "redirect_uri"));

    // get_user_info verifies the ID token and returns claims
    let info = apple.get_user_info(&no_email_token).await.unwrap();
    assert_eq!(info["sub"], "sub-no-email");

    // verify falls back to <sub>@apple and email_verified=false when email is absent
    let props = apple
        .verify(VerifyParams {
            code: "code-no-email",
            code_verifier: None,
            redirect_uri: None,
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(props.username, "sub-no-email@apple");
    assert_eq!(props.email, None);
    assert_eq!(props.email_verified, Some(false));

    // Invalid token triggers verifyIdToken failure telemetry
    assert_eq!(
        apple
            .verify_id_token(&SecretValue::new("not-a-jwt"))
            .await
            .unwrap_err(),
        HttpError::InvalidRequest
    );
    let evt = timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(evt.properties.unwrap()["operation"], "verifyIdToken");

    // Empty JWKS response triggers getJwks telemetry and NOT a duplicate verifyIdToken event
    apple.clear_jwks().await;
    mode.store(1, Ordering::SeqCst);
    assert_eq!(
        apple.verify_id_token(&no_email_token).await.unwrap_err(),
        HttpError::InvalidResponse
    );
    let evt = timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(evt.properties.unwrap()["operation"], "getJwks");
    assert!(rx.try_recv().is_err());

    // HTTP 500 JWKS failure triggers getJwks SigningKeyRequestError
    mode.store(2, Ordering::SeqCst);
    assert_eq!(
        apple.get_apple_jwks(false).await.err(),
        Some(HttpError::Rejected(500))
    );
    let evt = timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let props = evt.properties.unwrap();
    assert_eq!(props["operation"], "getJwks");
    assert_eq!(props["errorName"], "SigningKeyRequestError");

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
#[ignore = "requires the pinned published Apple OAuth and HTTP fetch packages"]
async fn apple_matches_published_form_post_exchange_refresh_and_key_rotation() {
    let modules = std::env::var_os("MOLECULE_TEST_APPLE_OAUTH_JS_MODULES")
        .expect("set the fixture's node_modules path");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/apple-reference.mjs");
    let ecdsa = ec_signer();
    let (active_key, active_jwk) = rsa_key("rust-active-apple-key");
    let (rotated_key, rotated_jwk) = rsa_key("rust-rotated-apple-key");
    let id_token = identity_token(&active_key, "rust-active-apple-key", CLIENT);
    let rotated_token = identity_token(&rotated_key, "rust-rotated-apple-key", CLIENT);
    let reference_input = serde_json::to_vec(&json!({
        "privateKey": credentials(&ecdsa).private_key.expose(),
        "rotatedToken": rotated_token.expose(),
    }))
    .unwrap();
    let (apple, base, rotations, server) =
        boot_fixture(&ecdsa, active_jwk, rotated_jwk, id_token).await;
    let registry = Arc::new(Registry::default());
    let (sender, mut events) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(FailureEvents(sender)));
    let apple = apple.with_failure_tracking(Arc::new(BondFailures::attached(&registry)));
    let definitions = Definitions::default();
    register_secrets(&definitions);
    let definitions = ["CLIENT_ID", "TEAM_ID", "KEY_ID", "PRIVATE_KEY"].map(|suffix| {
        let definition = definitions.get(&format!("OAUTH_APPLE_{suffix}")).unwrap();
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
    });
    let state = "rust-state &";
    let initiation = AuthorizeParams {
        redirect_uri: None,
        state,
        code_challenge: Some("rust-unused-pkce"),
        code_challenge_method: PkceMethod::S256,
    };
    let invalid_state = apple
        .authorize_url(AuthorizeParams {
            state: "\u{feff}",
            ..initiation
        })
        .is_err();
    let compact_url = |value: String| {
        Url::parse(&value)
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect::<BTreeMap<_, _>>()
    };
    let redirects = [
        compact_url(apple.authorize_url(initiation).unwrap().unwrap()),
        compact_url(
            apple
                .authorization_url(AuthorizationOptions {
                    state,
                    redirect_uri: REDIRECT,
                    scope: None,
                    nonce: Some("rust-nonce"),
                    response_mode: None,
                })
                .unwrap(),
        ),
        compact_url(
            apple
                .authorization_url(AuthorizationOptions {
                    state,
                    redirect_uri: REDIRECT,
                    scope: Some("openid"),
                    nonce: None,
                    response_mode: None,
                })
                .unwrap(),
        ),
        compact_url(
            apple
                .authorization_url(AuthorizationOptions {
                    state,
                    redirect_uri: REDIRECT,
                    scope: Some("openid,email"),
                    nonce: None,
                    response_mode: None,
                })
                .unwrap(),
        ),
    ];
    let mut profiles = Vec::new();
    for code in [
        "rust-fixture-code",
        "rust-invalid-grant",
        "rust-invalid-client",
        "rust-incomplete",
    ] {
        profiles.push(
            match apple
                .verify(VerifyParams {
                    code,
                    code_verifier: Some("rust-unused-pkce"),
                    redirect_uri: None,
                })
                .await
            {
                Ok(profile) => json!(profile),
                Err(_) => json!("error"),
            },
        );
    }
    assert!(
        !profiles[0]["oauthData"]
            .as_object()
            .unwrap()
            .contains_key("access_token")
    );
    let fresh = apple
        .refresh_access_token(&SecretValue::new("rust-synthetic-refresh"))
        .await
        .unwrap();
    let refresh_refused = apple
        .refresh_access_token(&SecretValue::new("rust-refused-refresh"))
        .await
        .is_err();
    let rotated = apple.verify_id_token(&rotated_token).await.unwrap();
    let keys = apple.get_apple_jwks(false).await.unwrap();
    let pem = jwk_to_pem(&keys["rust-rotated-apple-key"]).unwrap();
    apple.clear_jwks().await;
    let keys_after_reset = apple.get_apple_jwks(false).await.unwrap();
    assert_eq!(rotations.swap(0, Ordering::SeqCst), 3);
    let mut telemetry = BTreeMap::new();
    for _ in 0..4 {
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
    let reference = tokio::task::spawn_blocking(move || -> std::io::Result<_> {
        let mut child = Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(script)
            .arg(modules)
            .args([base.as_str(), CLIENT, TEAM, ASSERTION_KEY_ID, REDIRECT])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        child.stdin.take().unwrap().write_all(&reference_input)?;
        child.wait_with_output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        reference.status.success(),
        "published Apple OAuth fixture failed"
    );
    assert_eq!(rotations.load(Ordering::SeqCst), 3);
    let reference: Value = serde_json::from_slice(&reference.stdout).unwrap();
    let native = json!({
        "definitions": definitions,
        "serverName": apple.server_name(),
        "redirects": redirects,
        "invalidState": invalid_state,
        "profiles": profiles,
        "refresh": {
            "expectedAccess": fresh.access_token.expose() == "rust-refreshed-access",
            "expiresIn": fresh.expires_in,
            "tokenType": fresh.token_type,
            "hasIdToken": fresh.id_token.is_some(),
        },
        "refreshRefused": refresh_refused,
        "rotatedSubject": rotated["sub"],
        "keyIds": keys.keys().collect::<Vec<_>>(),
        "keyIdsAfterReset": keys_after_reset.keys().collect::<Vec<_>>(),
        "pem": pem,
        "telemetry": telemetry,
    });
    let native = native.as_object().unwrap();
    let reference = reference.as_object().unwrap();
    assert_eq!(native.len(), reference.len());
    for (field, value) in native {
        assert!(
            reference.get(field) == Some(value),
            "published Apple OAuth differs for {field}"
        );
    }
    server.abort();
}

#[test]
#[ignore = "requires configured Sign in with Apple signing credentials, without a provider request"]
fn configured_apple_oauth_signs_a_short_lived_client_assertion() {
    let slot = |key| std::env::var(key).expect("configure all Sign in with Apple credentials");
    let credentials = ClientCredentials {
        team_id: slot("OAUTH_APPLE_TEAM_ID"),
        client_id: slot("OAUTH_APPLE_CLIENT_ID"),
        key_id: slot("OAUTH_APPLE_KEY_ID"),
        private_key: SecretValue::new(slot("OAUTH_APPLE_PRIVATE_KEY")),
    };
    let assertion = create_client_secret(&credentials, DEFAULT_CLIENT_SECRET_LIFETIME).unwrap();
    let pem = credentials.private_key.expose().replace("\\n", "\n");
    let key =
        PKey::private_key_from_pem(pem.as_bytes()).expect("decode the configured signing key");
    let public = key.public_key_to_pem().unwrap();
    assert!(validate_assertion(
        assertion.expose(),
        &public,
        &credentials
    ));
}

#[tokio::test]
#[ignore = "calls Apple's production JWKS endpoint and sends one isolated invalid authorization code"]
async fn apple_oauth_live_accepts_the_application_and_rejects_the_synthetic_code() {
    let apple = AppleOAuth::from_env().unwrap();
    let keys = apple.get_apple_jwks(false).await.unwrap();
    assert!(keys.values().any(|key| jwk_to_pem(key).is_ok()));
    let properties = apple
        .verify(VerifyParams {
            code: "rust-synthetic-invalid-authorization-code",
            code_verifier: None,
            redirect_uri: None,
        })
        .await
        .unwrap();
    assert!(properties.is_none());
}
