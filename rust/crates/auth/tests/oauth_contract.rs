use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode, header};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use molecule_api::bond::Registry;
use molecule_api::database::{Database, Parameter};
use molecule_api::http::HttpError;
use molecule_api::oauth::{AuthorizeParams, OAUTH, OAuthProvider, OAuthUserProps, VerifyParams};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

const PROVIDER: &str = "rust-oauth";
const ORIGIN: &str = "https://rust-app.example";
const RETURN_PATH: &str = "/login?notice=rust%20fixture";

struct Provider {
    calls: AtomicUsize,
    claimed_email: String,
    fresh_email: String,
    refused_email: String,
}

#[async_trait::async_trait]
impl OAuthProvider for Provider {
    fn server_name(&self) -> &'static str {
        PROVIDER
    }

    fn authorize_url(&self, params: AuthorizeParams<'_>) -> Result<Option<String>, HttpError> {
        let mut url = Url::parse("https://rust-provider.example/authorize").unwrap();
        url.query_pairs_mut().extend_pairs([
            ("state", params.state),
            ("redirect_uri", params.redirect_uri.unwrap_or_default()),
            ("code_challenge", params.code_challenge.unwrap()),
            (
                "code_challenge_method",
                params.code_challenge_method.as_str(),
            ),
        ]);
        Ok(Some(url.to_string()))
    }

    async fn verify(&self, params: VerifyParams<'_>) -> Result<Option<OAuthUserProps>, HttpError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(
            params.redirect_uri,
            Some(format!("{ORIGIN}{RETURN_PATH}").as_str())
        );
        let verifier = params.code_verifier.unwrap();
        assert_eq!(verifier.len(), 43);
        assert_ne!(verifier, "rust-body-verifier");
        let (id, mail, verified) = match params.code {
            "rust-fresh-code" => ("rust-fresh-identity", self.fresh_email.clone(), true),
            "rust-claim-code" => (
                "rust-claimed-identity",
                format!(" {} ", self.claimed_email.to_ascii_uppercase()),
                true,
            ),
            "rust-collision-code" => ("rust-refused-identity", self.refused_email.clone(), false),
            _ => return Ok(None),
        };
        Ok(Some(OAuthUserProps {
            username: "rust-fixture@rust-oauth".to_owned(),
            name: Some("Rust Profile".to_owned()),
            bio: Some("rust-profile-bio".to_owned()),
            avatar: None,
            email: Some(mail),
            email_verified: Some(verified),
            oauth_server: PROVIDER.to_owned(),
            oauth_id: format!("{id}:{}", self.fresh_email),
            oauth_data: json!({"fixture":true,"access_token":"rust-ignored-fixture"})
                .as_object()
                .unwrap()
                .clone(),
        }))
    }
}

struct Missing;

#[async_trait::async_trait]
impl OAuthProvider for Missing {
    fn server_name(&self) -> &'static str {
        "rust-missing"
    }
    async fn verify(&self, _: VerifyParams<'_>) -> Result<Option<OAuthUserProps>, HttpError> {
        Ok(None)
    }
}

async fn call(
    router: &Router,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    cookies: Option<&str>,
    body: Value,
) -> (StatusCode, HeaderMap, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(bearer) = bearer {
        request = request.header(header::AUTHORIZATION, format!("Bearer {bearer}"));
    }
    if let Some(cookies) = cookies {
        request = request.header(header::COOKIE, cookies);
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, 1_000_000).await.unwrap();
    let data = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (parts.status, parts.headers, data)
}

fn cookies(headers: &HeaderMap) -> BTreeMap<String, String> {
    headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|header| {
            let cookie = header.to_str().unwrap();
            let (name, value) = cookie.split(';').next()?.split_once('=')?;
            Some((name.to_owned(), value.to_owned()))
        })
        .collect()
}

fn jar(values: &BTreeMap<String, String>) -> String {
    values
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

async fn start(app: &Router, redirect: &str) -> (String, BTreeMap<String, String>, Url) {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("redirect_to", redirect)
        .finish();
    let path = format!("/users/oauth/{PROVIDER}?{query}");
    let (status, headers, _) = call(app, "GET", &path, None, None, Value::Null).await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    for value in headers.get_all(header::SET_COOKIE) {
        let value = value.to_str().unwrap();
        assert!(value.starts_with("__Host-oauth_"));
        assert!(
            value.contains("Max-Age=300")
                && value.contains("; HttpOnly")
                && value.contains("; Secure")
                && value.contains("; Path=/")
        );
    }
    let values = cookies(&headers);
    let location = Url::parse(headers[header::LOCATION].to_str().unwrap()).unwrap();
    let url_query = location
        .query_pairs()
        .into_owned()
        .collect::<BTreeMap<_, _>>();
    let nonce = &values["__Host-oauth_state"];
    assert_eq!(url_query["state"], *nonce);
    assert_eq!(
        url_query["code_challenge"],
        URL_SAFE_NO_PAD.encode(Sha256::digest(values["__Host-oauth_verifier"].as_bytes()))
    );
    assert_eq!(url_query["code_challenge_method"], "S256");
    (nonce.clone(), values, location)
}

async fn callback(
    app: &Router,
    nonce: &str,
    values: &BTreeMap<String, String>,
    code: &str,
) -> (StatusCode, HeaderMap, Value) {
    call(app,"POST","/users/log-in/oauth",None,Some(&jar(values)),json!({"server":PROVIDER,"code":code,"state":nonce,"deviceName":"rust-oauth-device","codeVerifier":"rust-body-verifier","redirect_uri":"https://invalid.example/callback"})).await
}

async fn sign_up(app: &Router, user: &str, email: &str) -> (Uuid, String) {
    let (status, _, data) = call(
        app,
        "POST",
        "/users",
        None,
        None,
        json!({"username":user,"email":email,"password":"rust-password-fixture"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        data["user"]["id"].as_str().unwrap().parse().unwrap(),
        data["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn check(db: Arc<dyn Database>) {
    let registry = Arc::new(Registry::default());
    let scope = Uuid::new_v4().simple().to_string();
    let provider = Arc::new(Provider {
        calls: AtomicUsize::new(0),
        claimed_email: format!("rust-claim-{scope}@example.test"),
        fresh_email: format!("rust-fresh-{scope}@example.test"),
        refused_email: format!("rust-refused-{scope}@example.test"),
    });
    registry.bond_named(OAUTH, PROVIDER, provider.clone());
    registry.bond_named(OAUTH, "rust-missing", Arc::new(Missing));
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        db.clone(),
        &key,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    assert!(
        auth.oauth_router(registry.clone(), Some("https://rust-app.example/invalid"))
            .is_err()
    );
    let app = auth
        .router()
        .merge(auth.oauth_router(registry, Some(ORIGIN)).unwrap());
    assert_eq!(
        call(
            &app,
            "GET",
            "/users/oauth/rust-unregistered",
            None,
            None,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(
            &app,
            "GET",
            "/users/oauth/rust-missing",
            None,
            None,
            Value::Null
        )
        .await
        .0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    let (discarded_nonce, _, unsafe_redirect) = start(&app, "//foreign.example/path").await;
    assert_eq!(
        unsafe_redirect
            .query_pairs()
            .find(|(key, _)| key == "redirect_uri")
            .unwrap()
            .1,
        ORIGIN
    );
    let (nonce, mut flow, location) = start(&app, RETURN_PATH).await;
    assert_eq!(
        location
            .query_pairs()
            .find(|(key, _)| key == "redirect_uri")
            .unwrap()
            .1,
        format!("{ORIGIN}{RETURN_PATH}")
    );
    let tampered_nonce = nonce.clone();
    flow.insert("__Host-oauth_redirect".to_owned(), "%2Ftampered".to_owned());
    let (status, headers, data) = callback(&app, &nonce, &flow, "rust-fresh-code").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(data["errorKey"], "user.error.oauthStateMismatch");
    assert!(
        headers
            .get_all(header::SET_COOKIE)
            .iter()
            .all(|value| value.to_str().unwrap().contains("Max-Age=0"))
    );
    assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
    let (nonce, flow, _) = start(&app, RETURN_PATH).await;
    let (first, second) = tokio::join!(
        callback(&app, &nonce, &flow, "rust-fresh-code"),
        callback(&app, &nonce, &flow, "rust-fresh-code"),
    );
    let (success, replay) = if first.0 == StatusCode::OK {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(replay.0, StatusCode::FORBIDDEN);
    let (status, headers, created) = success;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(created["props"]["oauthServer"], PROVIDER);
    assert_eq!(created["props"]["emailVerified"], true);
    assert!(created["props"].get("oauthData").is_none());
    assert!(created.get("accessToken").is_none());
    let id: Uuid = created["props"]["id"].as_str().unwrap().parse().unwrap();
    let session = cookies(&headers);
    assert_eq!(
        call(
            &app,
            "GET",
            "/users/me",
            None,
            Some(&jar(&session)),
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        callback(&app, &nonce, &flow, "rust-fresh-code").await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    let result = db
        .query(
            r#"SELECT "oauthData" FROM users WHERE id=$1"#,
            &[Parameter::Text(&id.to_string())],
        )
        .await
        .unwrap();
    let record = result.rows[0]["oauthData"].clone();
    assert!(!format!("{record:?}").contains("access_token"));
    let (claimed, old_bearer) = sign_up(
        &app,
        &format!("rust-claim-{scope}"),
        &provider.claimed_email,
    )
    .await;
    let (status, _, key_body) = call(
        &app,
        "POST",
        "/api-keys",
        Some(&old_bearer),
        None,
        json!({"name":"rust-preclaim","scopes":["test"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let api_key = key_body["apiKey"]["id"].as_str().unwrap().to_owned();
    let (nonce, flow, _) = start(&app, RETURN_PATH).await;
    let (status, _, data) = callback(&app, &nonce, &flow, "rust-claim-code").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(data["props"]["id"], claimed.to_string());
    assert_eq!(data["props"]["emailVerified"], true);
    assert_eq!(
        call(
            &app,
            "GET",
            "/users/me",
            Some(&old_bearer),
            None,
            Value::Null
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(
            &app,
            "POST",
            "/users/log-in",
            None,
            None,
            json!({"email":provider.claimed_email,"password":"rust-password-fixture"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let key = db
        .query(
            "SELECT id FROM api_keys WHERE CAST(id AS TEXT)=$1 AND revoked_at IS NOT NULL",
            &[Parameter::Text(&api_key)],
        )
        .await
        .unwrap();
    assert_eq!(key.rows.len(), 1);
    let (refused, previous_bearer) = sign_up(
        &app,
        &format!("rust-refused-{scope}"),
        &provider.refused_email,
    )
    .await;
    let (nonce, flow, _) = start(&app, RETURN_PATH).await;
    let (status, _, data) = callback(&app, &nonce, &flow, "rust-collision-code").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(data["errorKey"], "user.error.oauthEmailCollision");
    assert_eq!(
        call(
            &app,
            "GET",
            "/users/me",
            Some(&previous_bearer),
            None,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    db.query(
        r#"UPDATE users SET "twoFactorEnabled"=TRUE WHERE id=$1"#,
        &[Parameter::Text(&id.to_string())],
    )
    .await
    .unwrap();
    let (nonce, flow, _) = start(&app, RETURN_PATH).await;
    let (status, headers, data) = callback(&app, &nonce, &flow, "rust-fresh-code").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(data["errorKey"], "user.error.twoFactorRequiresPassword");
    assert_eq!(data["twoFactorRequired"], true);
    assert!(!headers.contains_key(header::AUTHORIZATION));
    for nonce in [discarded_nonce, tampered_nonce] {
        let state_hash = URL_SAFE_NO_PAD.encode(Sha256::digest(nonce.as_bytes()));
        db.query(
            r#"DELETE FROM "oauthFlows" WHERE state_hash=$1"#,
            &[Parameter::Text(&state_hash)],
        )
        .await
        .unwrap();
    }
    for user in [claimed, refused, id] {
        db.query(
            "DELETE FROM users WHERE id=$1",
            &[Parameter::Text(&user.to_string())],
        )
        .await
        .unwrap();
    }
    db.close().await;
}

#[tokio::test]
async fn sqlite_oauth_binds_pkce_to_one_callback_and_revokes_claimed_credentials() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    check(Arc::new(db)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_oauth_binds_pkce_to_one_callback_and_revokes_claimed_credentials() {
    let endpoint = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL endpoint");
    let url = Url::parse(&endpoint).unwrap_or_else(|_| panic!("invalid PostgreSQL fixture URL"));
    assert!(
        url.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let db = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .unwrap();
    check(Arc::new(db)).await;
}
