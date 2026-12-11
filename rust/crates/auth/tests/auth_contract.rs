use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, StatusCode, header};
use axum::{Extension, Router, extract::Request};
use chrono::Utc;
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User as AnalyticsUser},
    bond::Registry,
    config::{CONFIG, ConfigProvider, Values},
    database::{
        Cell, Database, ErrorKind, Parameter,
        migration::{MigrationPlan, Migrator},
    },
    jwt::{
        self, Algorithm as JwtAlgorithm, Claims, JWT, JwtError, JwtProvider, SignOptions,
        UnverifiedToken, VerifiedToken, VerifyOptions,
    },
    logger::{Entry, LOGGER, Level, Logger},
    password::PasswordProvider,
    push::{
        Notification, PUSH, PushError, PushProvider, SendOptions, SendResult, Subscription,
        VapidConfig, VapidKeys,
    },
    secrets::SecretValue,
};
use molecule_api_auth::{
    API_KEY_DEFAULT_PREFIX, API_KEY_MASKED_TAIL_LENGTH, API_KEY_PLAINTEXT_BYTES, ApiKeys, Auth,
    AuthConfig, DeviceRevocation, constant_time_equal, generate_plaintext_token,
    hash_plaintext_token, mask_plaintext_token,
};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_two_factor::Totp;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use totp_rs::{Algorithm, Secret, TOTP};
use tower::ServiceExt;
use uuid::Uuid;

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    auth: Option<&str>,
    body: Value,
) -> (StatusCode, HeaderMap, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(auth) = auth {
        request = request.header(header::AUTHORIZATION, format!("Bearer {auth}"));
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let (meta, body) = response.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    let result = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (meta.status, meta.headers, result)
}

#[tokio::test]
async fn current_user_renews_aged_verified_sessions_and_preserves_the_credential_transport() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    renewal_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_current_user_renewal_cannot_restore_a_revoked_session() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the isolated test database");
    let parsed = url::Url::parse(&url).unwrap_or_else(|_| panic!("invalid test database URL"));
    assert!(parsed.path().starts_with("/rust-"));
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    renewal_contract(Arc::new(database)).await;
}

async fn renewal_contract(database: Arc<dyn Database>) {
    struct RefreshConfig;

    impl ConfigProvider for RefreshConfig {
        fn get(&self, key: &str) -> Option<SecretValue> {
            (key == "JWT_REFRESH_TIME").then(|| SecretValue::new("500"))
        }

        fn get_all(&self) -> Values {
            Values::from([("JWT_REFRESH_TIME".to_owned(), SecretValue::new("500"))])
        }
    }

    struct PausingSigner {
        signer: JsonWebToken,
        pause_next: AtomicBool,
        signing_started: Notify,
        resume_signing: Notify,
    }

    #[async_trait::async_trait]
    impl JwtProvider for PausingSigner {
        fn sign(&self, payload: Claims, options: SignOptions) -> Result<String, JwtError> {
            self.signer.sign(payload, options)
        }

        fn verify(&self, token: &str, options: VerifyOptions) -> Result<VerifiedToken, JwtError> {
            self.signer.verify(token, options)
        }

        fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError> {
            self.signer.decode_unverified(token)
        }

        async fn sign_session(
            &self,
            payload: Claims,
            options: SignOptions,
        ) -> Result<String, JwtError> {
            if self.pause_next.swap(false, Ordering::Relaxed) {
                self.signing_started.notify_one();
                self.resume_signing.notified().await;
            }
            self.signer.sign(payload, options)
        }
    }

    let registry = Arc::new(Registry::default());
    registry.bond(CONFIG, Arc::new(RefreshConfig));
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let signer = Arc::new(PausingSigner {
        signer: JsonWebToken::hmac(JwtAlgorithm::HS256, &key).unwrap(),
        pause_next: AtomicBool::new(false),
        signing_started: Notify::new(),
        resume_signing: Notify::new(),
    });
    registry.bond(JWT, signer.clone());
    let auth = Auth::with_jwt_registry(
        database.clone(),
        registry.clone(),
        AuthConfig {
            secure_cookies: false,
            ..AuthConfig::default()
        },
        Arc::new(Bcrypt::new(4).unwrap()),
        Arc::new(Totp),
    )
    .await
    .unwrap();
    let app = auth.router();
    let (status, _, member) = call(&app, "POST", "/users", None, json!({
        "username":format!("rust-refresh-{}",Uuid::new_v4().simple()), "password":Uuid::new_v4().to_string(),
    })).await;
    assert_eq!(status, StatusCode::CREATED);
    let issued = member["accessToken"].as_str().unwrap();
    let mut claims = jwt::verify(&registry, issued, Default::default())
        .unwrap()
        .claims;
    claims.remove("exp");
    claims.insert("roles".into(), json!(["rust-session-role"]));
    let original = jwt::sign(&registry, claims, Default::default()).unwrap();
    let original = original.as_str();
    let old_claims = jwt::verify(&registry, original, Default::default())
        .unwrap()
        .claims;
    tokio::time::sleep(Duration::from_secs(2)).await;

    let (status, headers, body) = call(&app, "GET", "/users/me", Some(original), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        body["accessToken"]
            .as_str()
            .is_some_and(|echo| echo == original)
    );
    assert!(!headers.contains_key(header::SET_COOKIE));
    let renewed = headers[header::AUTHORIZATION]
        .to_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap();
    let new_claims = jwt::verify(&registry, renewed, Default::default())
        .unwrap()
        .claims;
    for key in ["id", "userId", "deviceId", "roles"] {
        assert_eq!(new_claims[key], old_claims[key]);
    }
    assert!(new_claims["iat"].as_i64().unwrap() > old_claims["iat"].as_i64().unwrap());
    assert!(new_claims["exp"].as_i64().unwrap() > old_claims["exp"].as_i64().unwrap());

    let request = Request::builder()
        .uri("/users/me")
        .header(header::COOKIE, format!("token={original}"))
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(!response.headers().contains_key(header::AUTHORIZATION));
    let cookies = response.headers().get_all(header::SET_COOKIE);
    assert_eq!(cookies.iter().count(), 3);
    let cookie = cookies
        .iter()
        .find_map(|value| {
            let line = value.to_str().ok()?;
            let (cookie, options) = line.split_once(';')?;
            assert!(cookie.starts_with("mol_auth=") || options.contains("HttpOnly"));
            cookie.strip_prefix("token=")
        })
        .unwrap()
        .to_owned();
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 16 * 1024).await.unwrap()).unwrap();
    assert!(body.get("accessToken").is_none());
    assert!(jwt::verify(&registry, &cookie, Default::default()).is_ok());
    signer.pause_next.store(true, Ordering::Relaxed);
    let refreshing = tokio::spawn(
        app.clone().oneshot(
            Request::builder()
                .uri("/users/me")
                .header(header::COOKIE, format!("token={original}"))
                .body(Body::empty())
                .unwrap(),
        ),
    );
    tokio::time::timeout(Duration::from_secs(5), signer.signing_started.notified())
        .await
        .expect("session renewal reached the signer");
    assert_eq!(
        call(&app, "POST", "/users/logout", Some(original), Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    signer.resume_signing.notify_one();
    let refresh = refreshing.await.unwrap().unwrap();
    assert!(!refresh.headers().contains_key(header::SET_COOKIE));
    assert!(!refresh.headers().contains_key(header::AUTHORIZATION));
    assert_eq!(
        call(&app, "GET", "/users/me", Some(&cookie), Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let user = member["user"]["id"].as_str().unwrap();
    database
        .query("DELETE FROM users WHERE id = $1", &[Parameter::Text(user)])
        .await
        .unwrap();
    database.close().await;
}

#[tokio::test]
async fn device_push_public_key_is_public_and_resolves_the_bonded_provider_at_request_time() {
    struct Provider {
        fetched: Result<Option<&'static str>, PushError>,
    }

    #[async_trait::async_trait]
    impl PushProvider for Provider {
        fn configure(&self, _: Option<VapidConfig>) -> Result<(), PushError> {
            Err(PushError::Unsupported)
        }

        fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError> {
            Err(PushError::Unsupported)
        }

        fn public_key(&self) -> Option<String> {
            Some("rust-stale-public-key".to_owned())
        }

        async fn fetch_public_key(&self) -> Result<Option<String>, PushError> {
            self.fetched.map(|key| key.map(str::to_owned))
        }

        async fn send(
            &self,
            _: &Subscription,
            _: &Notification,
            _: Option<&SendOptions>,
        ) -> Result<SendResult, PushError> {
            Err(PushError::Unsupported)
        }
    }

    #[derive(Default)]
    struct Logs(Mutex<Vec<(Level, Value)>>);

    impl Logger for Logs {
        fn emit(&self, entry: Entry<'_>) {
            self.0
                .lock()
                .unwrap()
                .push((entry.level, json!(entry.fields)));
        }
    }

    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let mut key = [0; 32];
    getrandom::fill(&mut key).unwrap();
    let auth = Auth::new(Arc::new(db), &key, AuthConfig::default())
        .await
        .unwrap();
    let bonds = Arc::new(Registry::default());
    let logs = Arc::new(Logs::default());
    bonds.bond(LOGGER, logs.clone());
    let app = auth.router().layer(Extension(bonds.clone()));
    let path = "/devices/push/public-key";
    let (status, _, missing) = call(&app, "GET", path, None, Value::Null).await;
    assert_eq!(status, 404);
    assert_eq!(
        missing,
        json!({
            "error":"Push notifications are not configured on this server.",
            "errorKey":"device.error.pushNotConfigured"
        })
    );

    for (fetched, expected_status, expected_body) in [
        (Ok(None), 503, missing.clone()),
        (Ok(Some("")), 503, missing.clone()),
        (
            Ok(Some("rust-hosted-public-key")),
            200,
            json!({"publicKey":"rust-hosted-public-key"}),
        ),
        (Err(PushError::Rejected(502)), 503, missing),
    ] {
        bonds.bond(PUSH, Arc::new(Provider { fetched }));
        let (status, _, response) = call(&app, "GET", path, None, Value::Null).await;
        assert_eq!(status, expected_status);
        assert_eq!(response, expected_body);
    }
    assert_eq!(
        *logs.0.lock().unwrap(),
        [(
            Level::Error,
            json!({"error":"push service rejected notification (502)"})
        )]
    );
}

#[tokio::test]
async fn device_analytics_reports_lifecycle_without_forwarding_subscription_content() {
    struct Capture(tokio::sync::mpsc::UnboundedSender<Event>);

    #[async_trait::async_trait]
    impl Analytics for Capture {
        async fn identify(&self, _: AnalyticsUser) -> Result<(), AnalyticsError> {
            Ok(())
        }
        async fn page(&self, _: PageView) -> Result<(), AnalyticsError> {
            Ok(())
        }
        async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
            self.0.send(event).unwrap();
            Ok(())
        }
    }

    async fn event(receiver: &mut tokio::sync::mpsc::UnboundedReceiver<Event>) -> Event {
        tokio::time::timeout(Duration::from_secs(2), receiver.recv())
            .await
            .unwrap()
            .unwrap()
    }

    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let mut signing_key = [0; 32];
    getrandom::fill(&mut signing_key).unwrap();
    let auth = Auth::new(Arc::new(db), &signing_key, AuthConfig::default())
        .await
        .unwrap();
    let bonds = Arc::new(Registry::default());
    let (events, mut observed) = tokio::sync::mpsc::unbounded_channel();
    bonds.bond(ANALYTICS, Arc::new(Capture(events)));
    let service = auth.bond_device_service(&bonds);
    let app = auth.router().layer(Extension(bonds));
    let name = format!("rust-device-{}", Uuid::new_v4().simple());
    let (status, _, signed_up) = call(
        &app,
        "POST",
        "/users",
        None,
        json!({
            "username":name,
            "email":format!("{name}@example.test"),
            "password":Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let user = Uuid::parse_str(signed_up["user"]["id"].as_str().unwrap()).unwrap();
    let bearer = signed_up["accessToken"].as_str().unwrap();
    let device = service
        .create_or_update(user, "rust-analytics-device")
        .await
        .unwrap();
    let registered = event(&mut observed).await;
    assert_eq!(registered.name, "device.registered");
    assert_eq!(
        registered.user_id.as_deref(),
        Some(user.to_string().as_str())
    );
    assert_eq!(json!(registered.properties), json!({"deviceId":device}));
    assert_eq!(
        service
            .create_or_update(user, "rust-analytics-device")
            .await
            .unwrap(),
        device
    );

    let path = format!("/devices/{device}");
    let (status, _, _) = call(
        &app,
        "PATCH",
        &path,
        Some(bearer),
        json!({
            "pushSubscription":{"registrationId":"rust-synthetic-push-value"},
            "hasPushSubscription":true,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let subscribed = event(&mut observed).await;
    assert_eq!(subscribed.name, "device.push_subscribed");
    assert_eq!(
        json!(subscribed.properties),
        json!({"deviceId":device,"hasPushSubscription":true})
    );

    let (status, _, _) = call(&app, "DELETE", &path, Some(bearer), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let deleted = event(&mut observed).await;
    assert_eq!(deleted.name, "device.deleted");
    assert_eq!(json!(deleted.properties), json!({"deviceId":device}));
    assert!(!service.exists(device).await.unwrap());
}

#[test]
fn api_key_utilities_follow_the_published_token_contract() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

    assert_eq!(API_KEY_DEFAULT_PREFIX, "sk_");
    assert_eq!(API_KEY_MASKED_TAIL_LENGTH, 4);
    for prefix in [None, Some("rust-service_"), Some("")] {
        let first = generate_plaintext_token(prefix).unwrap();
        let second = generate_plaintext_token(prefix).unwrap();
        assert!(first != second);
        let material = first.strip_prefix(prefix.unwrap_or(API_KEY_DEFAULT_PREFIX));
        assert!(material.is_some_and(|value| {
            URL_SAFE_NO_PAD
                .decode(value)
                .is_ok_and(|bytes| bytes.len() == API_KEY_PLAINTEXT_BYTES)
        }));
    }
    assert_eq!(
        hash_plaintext_token("rust-token-μ"),
        "4375ea59d0f439cbcc355a522056413511d7663d9f63c72d5cd5d23ddb0b23e2"
    );
    assert_eq!(
        mask_plaintext_token("pat_test_0Mn45", None),
        "pat_test_…Mn45"
    );
    assert_eq!(mask_plaintext_token("rust-α🙂ab", None), "sk_…🙂ab");
    assert_eq!(mask_plaintext_token("abc", Some("")), "…abc");
    assert!(constant_time_equal("rust-μ", "rust-μ"));
    assert!(constant_time_equal("", ""));
    assert!(!constant_time_equal("rust-μ", "rust-λ"));
    assert!(!constant_time_equal("rust", "rust\0"));
}

async fn api_key_prefix_contract(keys: &ApiKeys, owner: Uuid) {
    for prefix in ["rust_service_", "rust-Δ-", ""] {
        let issued = keys
            .create_with_prefix(owner, "rust-prefix", &[], None, prefix)
            .await
            .unwrap();
        let random = issued.plaintext.strip_prefix(prefix).unwrap();
        assert_eq!(random.len(), 43);
        assert!(issued.api_key.masked == format!("{prefix}…{}", &random[random.len() - 4..]));
        let original = keys.verify(&issued.plaintext).await.unwrap().unwrap();
        assert_eq!(original.id, issued.api_key.id);
        keys.record_use(original.id).await.unwrap();
        let used = keys.verify(&issued.plaintext).await.unwrap().unwrap();
        assert!(used.last_used_at.is_some());

        let rotated = keys.rotate(owner, original.id).await.unwrap().unwrap();
        assert!(rotated.plaintext.starts_with("sk_"));
        assert!(keys.verify(&issued.plaintext).await.unwrap().is_none());
        let active = keys.verify(&rotated.plaintext).await.unwrap().unwrap();
        assert_eq!(active.id, rotated.api_key.id);
        assert!(keys.revoke(owner, active.id).await.unwrap());
    }

    let expired = keys
        .create(
            owner,
            "rust-expired",
            &["read".into()],
            Some(Utc::now() - chrono::TimeDelta::minutes(10)),
        )
        .await
        .unwrap();
    assert!(keys.verify(&expired.plaintext).await.unwrap().is_none());

    let future = keys
        .create(
            owner,
            "rust-expiring",
            &["read".into(), "report".into()],
            Some(Utc::now() + chrono::TimeDelta::hours(1)),
        )
        .await
        .unwrap();
    let rotated = keys
        .rotate(owner, future.api_key.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rotated.api_key.expires_at, future.api_key.expires_at);
    assert_eq!(rotated.api_key.scopes, future.api_key.scopes);
    assert_eq!(rotated.api_key.name, future.api_key.name);
    assert!(keys.verify(&future.plaintext).await.unwrap().is_none());
    assert!(keys.verify(&rotated.plaintext).await.unwrap().is_some());
}

async fn device_service_contract(auth: &Auth, database: &dyn Database) {
    let user = Uuid::new_v4();
    let name = format!("rust-device-service-{user}");
    database.query(
        r#"INSERT INTO users (id, username, "createdAt", "updatedAt") VALUES ($1, $2, '2026-01-01', '2026-01-01')"#,
        &[Parameter::Text(&user.to_string()), Parameter::Text(&name)],
    ).await.unwrap();
    let service = auth.device_service();
    let mut revocations = service.revocations().unwrap();
    let (first, repeated) = tokio::join!(
        service.create_or_update(user, "rust-service-device"),
        service.create_or_update(user, "rust-service-device"),
    );
    let first = first.unwrap();
    assert_eq!(first, repeated.unwrap());
    assert!(service.exists(first).await.unwrap());
    database
        .query(
            r#"UPDATE devices SET "updatedAt" = '2026-01-01' WHERE id = $1"#,
            &[Parameter::Text(&first.to_string())],
        )
        .await
        .unwrap();
    service.update_last_seen(first).await.unwrap();
    let device = database
        .query(
            r#"SELECT "updatedAt" FROM devices WHERE id = $1"#,
            &[Parameter::Text(&first.to_string())],
        )
        .await
        .unwrap();
    assert!(
        matches!(&device.rows[0]["updatedAt"], Cell::Text(updated) if updated.as_str() > "2026-01-01")
    );

    let second = service
        .create_or_update(user, "rust-service-other")
        .await
        .unwrap();
    service.delete(second).await.unwrap();
    assert_eq!(
        revocations.try_recv().unwrap(),
        DeviceRevocation::Device(second)
    );
    assert!(!service.exists(second).await.unwrap());
    let second = service
        .create_or_update(user, "rust-service-other")
        .await
        .unwrap();
    service.delete_others_by_user(user, first).await.unwrap();
    assert_eq!(
        revocations.try_recv().unwrap(),
        DeviceRevocation::User(user)
    );
    assert!(service.exists(first).await.unwrap());
    assert!(!service.exists(second).await.unwrap());
    service.delete_by_user(user).await.unwrap();
    assert_eq!(
        revocations.try_recv().unwrap(),
        DeviceRevocation::User(user)
    );
    assert!(!service.exists(first).await.unwrap());
    database
        .query(
            "DELETE FROM users WHERE id = $1",
            &[Parameter::Text(&user.to_string())],
        )
        .await
        .unwrap();
}

async fn browser_session_contract(database: Arc<dyn Database>) {
    let mut signing_key = [0; 32];
    getrandom::fill(&mut signing_key).unwrap();
    let auth = Auth::new(database.clone(), &signing_key, AuthConfig::default())
        .await
        .unwrap();
    device_service_contract(&auth, database.as_ref()).await;
    let keys = ApiKeys::open(database.clone()).await.unwrap();
    let app = auth.router();
    let username = format!("rust-{}", Uuid::new_v4());
    let email = format!("{username}@example.test");
    let mut password = format!("{}{}", Uuid::new_v4().simple(), "é".repeat(20));
    assert_eq!(password.len(), 72);

    let (status, headers, registered) = call(
        &app,
        "POST",
        "/users",
        None,
        json!({ "username": username, "email": email, "password": password }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(registered["user"]["email"], email);
    let user = registered["user"]["id"].as_str().unwrap();
    let access = registered["accessToken"].as_str().unwrap();
    assert!(headers.get(header::AUTHORIZATION).unwrap().is_sensitive());
    assert!(headers.get_all(header::SET_COOKIE).iter().any(|value| {
        value.to_str().is_ok_and(|value| {
            value.starts_with("__Host-token=") && value.contains("; Secure; HttpOnly")
        })
    }));

    let cookie = format!("__Host-token={access}");
    let request = Request::builder()
        .uri("/users/me")
        .header(header::COOKIE, &cookie)
        .body(Body::empty())
        .unwrap();
    let current = app.clone().oneshot(request).await.unwrap();
    assert_eq!(current.status(), StatusCode::OK);
    let body = to_bytes(current.into_body(), 1024 * 1024).await.unwrap();
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert!(body.get("accessToken").is_none());
    let cross_origin = Request::post("/users/logout")
        .header(header::COOKIE, &cookie)
        .header(header::ORIGIN, "https://untrusted.example")
        .body(Body::empty())
        .unwrap();
    let denied = app.clone().oneshot(cross_origin).await.unwrap();
    assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);

    let (status, _, body) = call(
        &app,
        "PATCH",
        "/users/me",
        Some(access),
        json!({ "name": "Rust example" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["user"]["name"], "Rust example");
    let (status, _, body) = call(&app, "GET", "/devices", Some(access), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body[0]["isCurrent"], true);
    let device = body[0]["id"].as_str().unwrap();
    let (status, _, body) = call(
        &app,
        "PATCH",
        &format!("/devices/{device}"),
        Some(access),
        json!({ "name": "Rust browser" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["props"]["name"], "Rust browser");
    assert_eq!(body["props"].as_object().unwrap().len(), 2);
    assert!(body["props"]["updatedAt"].is_string());

    let device_path = format!("/devices/{device}");
    for invalid in [
        json!({"name":null}),
        json!({"pushPlatform":"rust-invalid"}),
        json!({"pushSubscription":["rust-invalid"]}),
        json!({"pushSubscription":{"keys":[]}}),
        json!({"hasPushSubscription":null}),
        json!([]),
    ] {
        let (status, _, refusal) = call(&app, "PATCH", &device_path, Some(access), invalid).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(refusal["errorKey"], "device.error.badRequest");
    }
    let (status, _, saved) = call(
        &app, "PATCH", &device_path, Some(access), json!({
            "pushPlatform":"fcm", "hasPushSubscription":true, "userId":"rust-untrusted",
            "pushSubscription":{"registrationId":"rust-push-token","registrationType":"FCM","ignored":"rust-untrusted"}
        }),
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["props"].as_object().unwrap().len(), 4);
    assert_eq!(
        saved["props"]["pushSubscription"],
        json!({"registrationId":"rust-push-token","registrationType":"FCM"})
    );
    let (status, _, details) = call(&app, "GET", &device_path, Some(access), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(details["props"]["name"], "Rust browser");
    assert_eq!(details["props"]["userId"], user);
    assert_eq!(
        details["props"]["pushSubscription"],
        saved["props"]["pushSubscription"]
    );
    assert!(details["props"].get("isCurrent").is_none());
    let subscribed = auth
        .device_service()
        .subscriptions(Uuid::parse_str(user).unwrap())
        .await
        .unwrap();
    assert_eq!(subscribed.len(), 1);
    assert_eq!(subscribed[0].id, Uuid::parse_str(device).unwrap());
    assert_eq!(subscribed[0].platform.as_deref(), Some("fcm"));
    assert_eq!(
        subscribed[0].subscription.as_ref(),
        saved["props"].get("pushSubscription")
    );

    let (status, _, removed) = call(
        &app,
        "PATCH",
        &device_path,
        Some(access),
        json!({"pushSubscription":null,"hasPushSubscription":false}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(removed["props"].get("pushSubscription"), Some(&Value::Null));
    assert_eq!(removed["props"]["hasPushSubscription"], false);
    let stored = database
        .query(
            r#"SELECT "pushSubscription" FROM devices WHERE id = $1"#,
            &[Parameter::Text(device)],
        )
        .await
        .unwrap();
    assert_eq!(stored.rows[0]["pushSubscription"], Cell::Null);

    let password_path = format!("/users/{user}/password");
    let new_password = Uuid::new_v4().to_string();
    for (input, status, key) in [
        (
            json!({}),
            StatusCode::BAD_REQUEST,
            "user.error.newPasswordRequired",
        ),
        (
            json!({ "newPassword": "short" }),
            StatusCode::BAD_REQUEST,
            "user.error.passwordTooShort",
        ),
        (
            json!({ "newPassword": "x".repeat(1025) }),
            StatusCode::BAD_REQUEST,
            "user.error.passwordTooLong",
        ),
        (
            json!({ "newPassword": new_password }),
            StatusCode::BAD_REQUEST,
            "user.error.currentPasswordRequired",
        ),
        (
            json!({ "currentPassword": Uuid::new_v4().to_string(), "newPassword": new_password }),
            StatusCode::FORBIDDEN,
            "user.error.currentPasswordIncorrect",
        ),
    ] {
        let (actual, _, body) = call(&app, "PATCH", &password_path, Some(access), input).await;
        assert_eq!(actual, status);
        assert_eq!(body["errorKey"], key);
    }
    let (status, _, other) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({
            "email": email, "password": password, "deviceName": "rust-other-device"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let other_access = other["accessToken"].as_str().unwrap();
    database
        .query(
            r#"UPDATE devices SET "createdAt" = CASE WHEN id = $2 THEN '2026-01-02T00:00:00.000Z' ELSE '2026-01-01T00:00:00.000Z' END,
            "updatedAt" = CASE WHEN id = $2 THEN '2026-01-02T00:00:00.000Z' ELSE '2026-01-01T00:00:00.000Z' END WHERE "userId" = $1"#,
            &[Parameter::Text(user), Parameter::Text(device)],
        )
        .await
        .unwrap();
    let (status, _, page) = call(
        &app,
        "GET",
        "/devices?orderBy=createdAt&orderDirection=asc&limit=1",
        Some(access),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page.as_array().unwrap().len(), 1);
    assert_eq!(page[0]["name"], "rust-other-device");
    assert!(page[0].get("isCurrent").is_none());

    let (status, _, page) = call(
        &app,
        "GET",
        "/devices?orderBy=createdAt&orderDirection=asc&limit=2",
        Some(access),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page[0]["id"], device);
    assert_eq!(page[0]["isCurrent"], true);
    assert_eq!(page[1]["name"], "rust-other-device");

    let (status, _, page) = call(
        &app,
        "GET",
        "/devices?after%5BcreatedAt%5D=2026-01-01T00%3A00%3A00.000Z&before%5BupdatedAt%5D=2026-01-03T00%3A00%3A00.000Z",
        Some(access),
        Value::Null,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page.as_array().unwrap().len(), 1);
    assert_eq!(page[0]["id"], device);

    database.query(
        r#"UPDATE "usersSecrets" SET "passwordResetToken" = 'rust-reset-fixture', "passwordResetTokenAt" = '2026-01-01T00:00:00Z' WHERE id = $1"#,
        &[Parameter::Text(user)],
    ).await.unwrap();
    let (status, _, body) = call(
        &app,
        "PATCH",
        &password_path,
        Some(access),
        json!({
            "currentPassword": password, "newPassword": new_password
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "success": true }));
    for (token, expected) in [
        (access, StatusCode::OK),
        (other_access, StatusCode::UNAUTHORIZED),
    ] {
        let (status, _, _) = call(&app, "GET", "/users/me", Some(token), Value::Null).await;
        assert_eq!(status, expected);
    }
    let secrets = database.query(
        r#"SELECT "passwordResetToken", "passwordResetTokenAt" FROM "usersSecrets" WHERE id = $1"#,
        &[Parameter::Text(user)],
    ).await.unwrap();
    assert_eq!(secrets.rows[0]["passwordResetToken"], Cell::Null);
    assert_eq!(secrets.rows[0]["passwordResetTokenAt"], Cell::Null);
    let (status, _, _) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({
            "email": email, "password": password
        }),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    password = new_password;

    let (status, _, created) = call(
        &app,
        "POST",
        "/api-keys",
        Some(access),
        json!({ "name": "rust-test", "scopes": ["read"] }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let key_id = created["apiKey"]["id"].as_str().unwrap();
    let plaintext = created["plaintext"].as_str().unwrap();
    assert!(plaintext.starts_with("sk_"));
    assert!(created["apiKey"].get("hashed_token").is_none());
    assert!(keys.verify(plaintext).await.unwrap().is_some());
    let (status, _, rotated) = call(
        &app,
        "POST",
        &format!("/api-keys/{key_id}/rotate"),
        Some(access),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(keys.verify(plaintext).await.unwrap().is_none());
    let new_token = rotated["plaintext"].as_str().unwrap();
    assert_eq!(
        keys.verify(new_token).await.unwrap().unwrap().scopes,
        ["read"]
    );
    let key_id = rotated["apiKey"]["id"].as_str().unwrap();
    let (status, _, _) = call(
        &app,
        "DELETE",
        &format!("/api-keys/{key_id}"),
        Some(access),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(keys.verify(new_token).await.unwrap().is_none());

    let owner = Uuid::parse_str(user).unwrap();
    let revoked_id = Uuid::parse_str(key_id).unwrap();
    let listed = keys.list(owner).await.unwrap();
    let before = listed.iter().find(|key| key.id == revoked_id).unwrap();
    assert!(before.last_used_at.is_none());
    assert!(before.revoked_at.is_some());
    keys.record_use(revoked_id).await.unwrap();
    let listed = keys.list(owner).await.unwrap();
    let after = listed.iter().find(|key| key.id == revoked_id).unwrap();
    assert!(after.last_used_at.is_some());
    assert_eq!(after.revoked_at, before.revoked_at);
    assert!(keys.verify(new_token).await.unwrap().is_none());

    api_key_prefix_contract(&keys, owner).await;

    let totp_route = format!("/users/{user}/verify-two-factor");
    let (status, _, setup) = call(
        &app,
        "POST",
        &totp_route,
        Some(access),
        json!({ "action": "setup" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        setup["QRImageUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,")
    );
    let secret = Secret::Encoded(setup["secret"].as_str().unwrap().to_owned())
        .to_bytes()
        .unwrap();
    assert_eq!(secret.len(), 20);
    let totp = TOTP::new(Algorithm::SHA1, 6, 0, 30, secret, None, username).unwrap();
    let code = totp.generate(Utc::now().timestamp() as u64);
    let (status, _, enabled) = call(
        &app,
        "POST",
        &totp_route,
        Some(access),
        json!({ "action": "enable", "token": code }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(enabled["twoFactorEnabled"], true);
    let (status, _, challenge) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({ "email": email, "password": password }),
    )
    .await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(challenge["twoFactorRequired"], true);
    let code = totp.generate(Utc::now().timestamp() as u64 + 30);
    let (status, _, accepted) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({ "email": email, "password": password, "twoFactorToken": code }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, denied) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({ "email": email, "password": password, "twoFactorToken": code }),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(denied["errorKey"], "user.error.invalidTwoFactorToken");

    let legacy_bytes = vec![42; 10];
    let legacy_secret = Secret::Raw(legacy_bytes.clone()).to_encoded().to_string();
    let legacy = TOTP::new_unchecked(Algorithm::SHA1, 6, 0, 30, legacy_bytes, None, String::new());
    let epoch = u64::try_from(Utc::now().timestamp()).unwrap();
    let step = i64::try_from(epoch / 30).unwrap();
    database
        .query(
            r#"UPDATE "usersSecrets" SET "twoFactorSecret" = $2, "lastTwoFactorTimeStep" = $3 WHERE id = $1"#,
            &[
                Parameter::Text(user),
                Parameter::Text(&legacy_secret),
                Parameter::Integer(step - 1),
            ],
        )
        .await
        .unwrap();
    let code = legacy.generate(epoch);
    let legacy_request = json!({ "email": email, "password": password, "twoFactorToken": code });
    let (status, _, legacy_login) =
        call(&app, "POST", "/users/log-in", None, legacy_request.clone()).await;
    assert_eq!(status, StatusCode::OK);
    let saved = database
        .query(
            r#"SELECT "lastTwoFactorTimeStep" FROM "usersSecrets" WHERE id = $1"#,
            &[Parameter::Text(user)],
        )
        .await
        .unwrap();
    assert!(matches!(
        saved.rows[0].get("lastTwoFactorTimeStep"),
        Some(Cell::Integer(saved_step)) if *saved_step == step
    ));
    let (status, _, denied) = call(&app, "POST", "/users/log-in", None, legacy_request).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(denied["errorKey"], "user.error.invalidTwoFactorToken");
    assert!(accepted["accessToken"].is_string());

    let access = legacy_login["accessToken"].as_str().unwrap();
    let (status, _, _) = call(&app, "POST", "/users/logout", Some(access), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call(&app, "GET", "/users/me", Some(access), Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    database
        .query("DELETE FROM users WHERE id = $1", &[Parameter::Text(user)])
        .await
        .unwrap();
    database.close().await;
}

#[tokio::test]
async fn sqlite_auth_contract() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    database
        .query(
            r#"CREATE TABLE "usersSecrets" (
        id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
        "passwordHash" TEXT NOT NULL, "twoFactorSecret" TEXT, "pendingTwoFactorSecret" TEXT,
        "lastTwoFactorTimeStep" BIGINT NOT NULL DEFAULT -1
    )"#,
            &[],
        )
        .await
        .unwrap();
    browser_session_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_auth_contract() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let pattern = url
        .split_once("//")
        .and_then(|(_, rest)| rest.rsplit_once('/'))
        .map(|(_, path)| path);
    assert!(
        pattern.is_some_and(|path| path.starts_with("rust-")),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    browser_session_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL service with CREATE DATABASE privileges"]
async fn postgres_api_keys_share_rust_generated_tables_with_the_published_service() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure an isolated PostgreSQL service");
    let mut target = url::Url::parse(&url).expect("test PostgreSQL configuration");
    assert!(target.path().starts_with("/rust-"));
    let fixture = PathBuf::from(
        std::env::var_os("MOLECULE_TEST_API_KEY_JS_FIXTURE").expect("pinned published fixture"),
    );
    let admin = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    for legacy in [false, true] {
        let name = format!("rust-api-key-interop-{}", Uuid::new_v4().simple());
        target.set_path(&format!("/{name}"));
        let database = Arc::new(
            Postgres::open_for_migrations(target.as_str(), FailureReporter::default())
                .await
                .unwrap(),
        );
        let checked = tokio::spawn(api_key_interoperation(
            database.clone(),
            target.clone(),
            fixture.clone(),
            legacy,
        ))
        .await;
        database.close().await;
        admin
            .query(&format!("DROP DATABASE \"{name}\" WITH (FORCE)"), &[])
            .await
            .unwrap();
        checked.unwrap();
    }
    admin.close().await;
}

async fn api_key_interoperation(
    database: Arc<Postgres>,
    target: url::Url,
    fixture: PathBuf,
    legacy: bool,
) {
    database
        .query("CREATE TABLE users (id TEXT PRIMARY KEY)", &[])
        .await
        .unwrap();
    if legacy {
        database
            .query(
                "CREATE TABLE api_keys (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    hashed_token TEXT NOT NULL UNIQUE,
                    masked TEXT NOT NULL,
                    scopes TEXT NOT NULL,
                    last_used_at TEXT,
                    expires_at TEXT,
                    created_at TEXT NOT NULL,
                    revoked_at TEXT,
                    version BIGINT NOT NULL DEFAULT 1
                )",
                &[],
            )
            .await
            .unwrap();
    }
    let owner = Uuid::new_v4();
    let owner_id = owner.to_string();
    database
        .query(
            "INSERT INTO users (id) VALUES ($1)",
            &[Parameter::Text(&owner_id)],
        )
        .await
        .unwrap();
    let previous = if legacy {
        let id = Uuid::new_v4();
        let plaintext = generate_plaintext_token(Some("rust-sk_")).unwrap();
        database
            .query(
                "INSERT INTO api_keys (id, user_id, name, hashed_token, masked, scopes, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)",
                &[
                    Parameter::Text(&id.to_string()),
                    Parameter::Text(&owner_id),
                    Parameter::Text("rust-previous-key"),
                    Parameter::Text(&hash_plaintext_token(&plaintext)),
                    Parameter::Text(&mask_plaintext_token(&plaintext, Some("rust-sk_"))),
                    Parameter::Text(r#"["rust-read"]"#),
                    Parameter::Text(&Utc::now().to_rfc3339()),
                ],
            )
            .await
            .unwrap();
        Some((id, plaintext))
    } else {
        None
    };
    let keys = ApiKeys::open(database.clone()).await.unwrap();
    if let Some((id, plaintext)) = previous {
        let key = keys.verify(&plaintext).await.unwrap().unwrap();
        assert_eq!(key.id, id);
        assert_eq!(key.scopes, ["rust-read"]);
    }
    let native = keys
        .create(owner, "rust-native-key", &["rust-read".to_owned()], None)
        .await
        .unwrap();
    let expires = Utc::now() + chrono::TimeDelta::hours(1);
    let issued = published_api_key(
        &fixture,
        &target,
        json!({"phase":"issue","owner":owner,"plaintext":native.plaintext,"expiresAt":expires}),
    )
    .await;
    assert!(
        keys.verify(&native.plaintext)
            .await
            .unwrap()
            .unwrap()
            .last_used_at
            .is_some()
    );
    let token = issued["plaintext"].as_str().unwrap();
    let published = keys.verify(token).await.unwrap().unwrap();
    assert_eq!(published.id.to_string(), issued["id"].as_str().unwrap());
    assert_eq!(published.user_id, owner);
    assert_eq!(published.scopes, ["rust-write", "rust-read"]);
    assert!(published.expires_at.is_some());
    assert!(
        keys.rotate(Uuid::new_v4(), published.id)
            .await
            .unwrap()
            .is_none()
    );
    let rotated = keys.rotate(owner, published.id).await.unwrap().unwrap();
    assert_eq!(rotated.api_key.expires_at, published.expires_at);
    assert_eq!(rotated.api_key.name, published.name);
    let result = published_api_key(
        &fixture,
        &target,
        json!({"phase":"verify","owner":owner,"revoked":token,"plaintext":rotated.plaintext}),
    )
    .await;
    assert_eq!(result, json!({"verified":true}));
}

async fn published_api_key(fixture: &Path, target: &url::Url, request: Value) -> Value {
    let script = fixture.join("reference.mjs");
    let target = target.to_string();
    tokio::task::spawn_blocking(move || {
        let mut child = Command::new("node")
            .arg(script)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("MOLECULE_TEST_POSTGRESQL_URL", target)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&request).unwrap())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        if !output.status.success() {
            let diagnostics = String::from_utf8_lossy(&output.stderr);
            let code = diagnostics.lines().find_map(|line| {
                let (_, value) = line.split_once("code: '")?;
                let (code, _) = value.split_once('\'')?;
                (code.len() <= 32
                    && code.bytes().all(|byte| {
                        byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'
                    }))
                .then_some(code)
            });
            panic!("published API key service fixture failed with code {code:?}");
        }
        serde_json::from_slice(&output.stdout).expect("published API key service response")
    })
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL service with CREATE DATABASE privileges"]
async fn postgres_auth_opens_existing_typescript_user_and_device_tables() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure an isolated PostgreSQL service");
    let mut target = url::Url::parse(&url).unwrap_or_else(|_| panic!("invalid test database URL"));
    assert!(target.path().starts_with("/rust-"));
    let name = format!("rust-legacy-auth-{}", Uuid::new_v4().simple());
    target.set_path(&format!("/{name}"));
    let database = Arc::new(
        Postgres::open_for_migrations(target.as_str(), FailureReporter::default())
            .await
            .unwrap(),
    );
    let checked = tokio::spawn({
        let database = Arc::clone(&database);
        async move {
            let resources =
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/api/resources");
            for resource in ["user", "device", "api-key"] {
                let source = resources.join(resource).join("src/__setup__");
                database
                    .migrate(&MigrationPlan::load(&source, Some(resource)).unwrap())
                    .await
                    .unwrap();
            }
            let signing_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
            let email = format!("rust-{}@example.test", Uuid::new_v4());
            let password = Uuid::new_v4().to_string();
            let original_owner = Uuid::new_v4();
            let original_device = Uuid::new_v4();
            let original_email = format!("rust-{}@example.test", Uuid::new_v4());
            let original_hash = Bcrypt::new(4).unwrap().hash(&password, None).await.unwrap();
            database
                .query(
                    "INSERT INTO users (id, email) VALUES ($1, $2)",
                    &[
                        Parameter::Uuid(original_owner),
                        Parameter::Text(&original_email),
                    ],
                )
                .await
                .unwrap();
            database
                .query(
                    r#"INSERT INTO "usersSecrets" (id, "passwordHash") VALUES ($1, $2)"#,
                    &[
                        Parameter::Uuid(original_owner),
                        Parameter::Text(&original_hash),
                    ],
                )
                .await
                .unwrap();
            database
                .query(
                    r#"INSERT INTO devices (id, "userId") VALUES ($1, $2)"#,
                    &[
                        Parameter::Uuid(original_device),
                        Parameter::Uuid(original_owner),
                    ],
                )
                .await
                .unwrap();
            let legacy_key = Uuid::new_v4();
            let legacy_plaintext = format!("rust-fixture-{}", Uuid::new_v4());
            let legacy_digest = format!("{:x}", Sha256::digest(legacy_plaintext.as_bytes()));
            let scope = json!(["read:legacy"]);
            let expires = Utc::now() + chrono::TimeDelta::hours(1);
            database.query(
                "INSERT INTO api_keys (id, user_id, name, hashed_token, masked, scopes, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
                &[Parameter::Uuid(legacy_key), Parameter::Uuid(original_owner), Parameter::Text("rust-legacy-key"), Parameter::Text(&legacy_digest), Parameter::Text("sk_…test"), Parameter::Json(&scope), Parameter::Timestamp(expires)],
            ).await.unwrap();
            let keys = ApiKeys::open(database.clone()).await.unwrap();
            let verified = keys.verify(&legacy_plaintext).await.unwrap().unwrap();
            assert_eq!(verified.id, legacy_key);
            assert_eq!(verified.scopes, ["read:legacy"]);
            assert!(verified.expires_at.is_some());
            keys.record_use(legacy_key).await.unwrap();
            assert!(keys.verify(&legacy_plaintext).await.unwrap().unwrap().last_used_at.is_some());
            let rotated = keys.rotate(original_owner, legacy_key).await.unwrap().unwrap();
            assert!(keys.verify(&legacy_plaintext).await.unwrap().is_none());
            assert_eq!(rotated.api_key.scopes, ["read:legacy"]);
            assert_eq!(rotated.api_key.expires_at, verified.expires_at);
            assert!(keys.verify(&rotated.plaintext).await.unwrap().is_some());
            let auth = Auth::new(database.clone(), &signing_key, AuthConfig::default())
                .await
                .unwrap();
            let app = auth.router();
            exercise_legacy_account(
                &database,
                &app,
                &keys,
                original_owner,
                original_device,
                json!({"email":original_email,"password":password,"deviceName":"rust-native-device"}),
                target.as_str(),
            )
            .await;
            assert!(keys.verify(&rotated.plaintext).await.unwrap().is_none());
            assert!(keys.create(original_owner, "rust-detached-key", &[], None).await.is_err());
            let request = json!({"email":email,"password":password,"name":"rust-existing-schema"});
            let (status, _, registered) = call(&app, "POST", "/users", None, request).await;
            assert_eq!(status, StatusCode::CREATED);
            let id = Uuid::parse_str(registered["user"]["id"].as_str().unwrap()).unwrap();
            let stored = database
                .query(
                    "SELECT email FROM users WHERE id = $1",
                    &[Parameter::Uuid(id)],
                )
                .await
                .unwrap();
            assert_eq!(stored.rows[0]["email"], Cell::Text(email.clone()));

            let restarted = Auth::new(database, &signing_key, AuthConfig::default())
                .await
                .unwrap()
                .router();
            let (status, _, signed_in) = call(
                &restarted,
                "POST",
                "/users/log-in",
                None,
                json!({"email":email,"password":password}),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            let token = signed_in["accessToken"].as_str().unwrap();
            let (status, _, current) =
                call(&restarted, "GET", "/users/me", Some(token), Value::Null).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(current["user"]["id"], json!(id));
        }
    })
    .await;
    database.close().await;
    let admin = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    admin
        .query(&format!("DROP DATABASE \"{name}\" WITH (FORCE)"), &[])
        .await
        .unwrap();
    admin.close().await;
    checked.unwrap();
}

async fn exercise_legacy_account(
    database: &Postgres,
    app: &Router,
    keys: &ApiKeys,
    owner: Uuid,
    original_device: Uuid,
    login: Value,
    database_url: &str,
) {
    assert_eq!(
        call(app, "POST", "/users/log-in", None, login.clone())
            .await
            .0,
        StatusCode::OK
    );
    let (status, _, signed_in) = call(app, "POST", "/users/log-in", None, login).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(signed_in["user"]["id"], json!(owner));
    let token = signed_in["accessToken"].as_str();
    assert!(token.is_some());
    let (status, _, devices) = call(app, "GET", "/devices", token, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let devices = devices.as_array().unwrap();
    assert_eq!(devices.len(), 2);
    assert_eq!(devices[0]["isCurrent"], true);
    assert_eq!(devices[1]["id"], json!(original_device));
    assert_eq!(devices[1].get("name"), Some(&Value::Null));
    assert_eq!(devices[1].get("hasPushSubscription"), Some(&Value::Null));
    let current_device: Uuid = devices[0]["id"].as_str().unwrap().parse().unwrap();
    if let Some(fixture) = std::env::var_os("MOLECULE_TEST_DEVICE_JS_FIXTURE") {
        let original_path = format!("/devices/{original_device}");
        let routes = [
            "/devices".to_owned(),
            original_path,
            "/devices?orderBy=createdAt&orderDirection=asc&limit=1".to_owned(),
            "/devices?after%5BupdatedAt%5D=2026-01-01T00%3A00%3A00Z".to_owned(),
        ];
        let reference = published_device_reads(
            PathBuf::from(fixture),
            database_url.to_owned(),
            owner,
            current_device,
            &routes,
        )
        .await;
        for (route, published) in routes.iter().zip(&reference) {
            let (status, _, native) = call(app, "GET", route, token, Value::Null).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(&native, published, "{route}");
        }
        assert_eq!(reference.len(), routes.len());
    }
    let device_path = format!("/devices/{current_device}");
    let subscription = json!({"registrationId":"rust-native-push","registrationType":"FCM"});
    let (status, _, _) = call(
        app,
        "PATCH",
        &device_path,
        token,
        json!({
            "pushPlatform":"fcm", "hasPushSubscription":true, "pushSubscription":subscription,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let native_json = database.query(r#"SELECT "pushSubscription" FROM devices WHERE "userId" = $1 AND "hasPushSubscription""#,
        &[Parameter::Uuid(owner)]).await.unwrap();
    assert_eq!(
        native_json.rows[0]["pushSubscription"],
        Cell::Json(subscription)
    );

    let (status, _, created) = call(
        app,
        "POST",
        "/api-keys",
        token,
        json!({"name":"rust-native-scoped","scopes":["read"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created["apiKey"]["user_id"], json!(owner));
    let key_path = format!("/api-keys/{}", created["apiKey"]["id"].as_str().unwrap());
    assert_eq!(
        call(app, "DELETE", &key_path, token, Value::Null).await.0,
        StatusCode::OK
    );

    let account_path = format!("/users/{owner}");
    let (deleted, issued) = tokio::join!(
        call(app, "DELETE", &account_path, token, Value::Null),
        keys.create(owner, "rust-overlapping-key", &[], None),
    );
    assert_eq!(deleted.0, StatusCode::OK);
    match issued {
        Ok(key) => assert!(keys.verify(&key.plaintext).await.unwrap().is_none()),
        Err(error) => assert_eq!(error.kind(), ErrorKind::ForeignKeyViolation),
    }
    for statement in [
        "SELECT id FROM users WHERE id = $1",
        r#"SELECT id FROM "usersSecrets" WHERE id = $1"#,
        r#"SELECT id FROM devices WHERE "userId" = $1"#,
        "SELECT id FROM api_keys WHERE user_id = $1",
    ] {
        assert!(
            database
                .query(statement, &[Parameter::Uuid(owner)])
                .await
                .unwrap()
                .rows
                .is_empty()
        );
    }
}

async fn published_device_reads(
    fixture: PathBuf,
    database_url: String,
    user: Uuid,
    device: Uuid,
    routes: &[String],
) -> Vec<Value> {
    let cases = serde_json::to_string(routes).unwrap();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("DATABASE_URL", database_url)
            .arg(fixture.join("device-reference.mjs"))
            .arg(user.to_string())
            .arg(device.to_string())
            .arg(cases)
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "published device fixture failed");
    serde_json::from_slice(&output.stdout).unwrap()
}
