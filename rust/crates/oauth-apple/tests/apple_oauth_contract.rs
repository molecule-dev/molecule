use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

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
    http::HttpError,
    oauth::{AuthorizeParams, OAuthProvider, PkceMethod, VerifyParams},
    secrets::SecretValue,
};
use molecule_api_oauth_apple::{
    APPLE_ISSUER, AppleOAuth, AuthorizationOptions, ClientCredentials,
    DEFAULT_CLIENT_SECRET_LIFETIME, MAX_CLIENT_SECRET_LIFETIME, Options, create_client_secret,
    jwk_to_pem,
};
use openssl::{
    ec::{EcGroup, EcKey},
    nid::Nid,
    pkey::{PKey, Private},
    rsa::Rsa,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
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

#[tokio::test]
async fn apple_exchanges_tokens_rotates_keys_and_persists_only_verified_identity() {
    let ecdsa = ec_signer();
    let client_pem = Arc::new(ecdsa.public_key_to_pem().unwrap());
    let (active_key, active_jwk) = rsa_key("rust-active-apple-key");
    let (rotated_key, rotated_jwk) = rsa_key("rust-rotated-apple-key");
    let id_token = identity_token(&active_key, "rust-active-apple-key", CLIENT);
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
                    assert_eq!(fields["refresh_token"], "rust-synthetic-refresh");
                    assert!(!fields.contains_key("redirect_uri"));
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
    let options = Options {
        base_url: format!(
            "http://{}/rust-apple-fixture",
            listener.local_addr().unwrap()
        ),
        fallback_redirect_uri: Some(REDIRECT.to_owned()),
        ..Options::default()
    };
    let task = tokio::spawn(async move {
        let router = Router::new()
            .route("/rust-apple-fixture/auth/token", token_route)
            .route("/rust-apple-fixture/auth/keys", keys_route);
        axum::serve(listener, router).await.unwrap();
    });
    let apple = AppleOAuth::new(credentials(&ecdsa), options).unwrap();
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
