use std::{
    collections::HashMap,
    num::NonZeroU32,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
    middleware,
    routing::get,
};
use chrono::Utc;
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User as AnalyticsUser},
    bond::Registry,
    config::{CONFIG, ConfigProvider, Values},
    database::{Database, Parameter},
    http::HttpError,
    jwt::{self, Algorithm as JwtAlgorithm, JWT, VerifyOptions},
    oauth::{AuthorizeParams, OAUTH, OAuthProvider, OAuthUserProps, VerifyParams},
    password::{PasswordError, PasswordProvider},
    payments::{
        Capabilities, CustomerPayment, PAYMENT_RECORD_SERVICE, PLANS, PaymentAccountLookup,
        PaymentError, PaymentRecordInput, PaymentRecordService, Plan, PlanAlias, PlanPeriod,
        PlanService,
    },
    permissions::{
        Context, CreateRole, PERMISSIONS, Permission, PermissionError, PermissionsProvider, Role,
    },
    push::{
        Notification, PUSH, PushError, PushProvider, SendOptions, SendResult, Subscription,
        VapidConfig, VapidKeys,
    },
    rate_limit::{
        Decision, Limiter, Options as RateLimitOptions, Override, RATE_LIMIT, RateLimitError,
    },
    secrets::{Definitions, SecretValue},
    two_factor::{
        Enrollment, EnrollmentUrls, TwoFactorError, TwoFactorProvider, Verification, Verify,
    },
};
use molecule_api_auth::{
    Auth, AuthConfig, ProvisionUserFailureReason, ProvisionUserInput, ProvisionUserResult,
    ResourceUser, VerifiedResourceClaims, authenticate_resource, can_manage_resource,
    get_public_profiles, register_secrets,
};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Sqlite};
use molecule_api_two_factor::Totp;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

async fn call_with_headers(
    app: &Router,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: Value,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    for (name, value) in extra_headers {
        builder = builder.header(*name, *value);
    }
    let payload = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(builder.body(payload).unwrap())
        .await
        .unwrap();
    let (meta, body) = response.into_parts();
    let bytes = to_bytes(body, 2 * 1024 * 1024).await.unwrap();
    let parsed = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (meta.status, meta.headers, parsed)
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Value,
) -> (StatusCode, HeaderMap, Value) {
    let auth_header = bearer.map(|token| format!("Bearer {token}"));
    let headers: Vec<(&str, &str)> = auth_header
        .as_deref()
        .map(|value| vec![("authorization", value)])
        .unwrap_or_default();
    call_with_headers(app, method, path, &headers, body).await
}

struct EventCollector(Mutex<Vec<Event>>, Mutex<Vec<AnalyticsUser>>);

impl EventCollector {
    fn new() -> Self {
        Self(Mutex::new(Vec::new()), Mutex::new(Vec::new()))
    }
    fn event_names(&self) -> Vec<String> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .map(|event| event.name.clone())
            .collect()
    }
}

#[async_trait]
impl Analytics for EventCollector {
    async fn identify(&self, user: AnalyticsUser) -> Result<(), AnalyticsError> {
        self.1.lock().unwrap().push(user);
        Ok(())
    }
    async fn page(&self, _: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.0.lock().unwrap().push(event);
        Ok(())
    }
}

struct RecordingPush {
    key: Option<String>,
    sent: Mutex<Vec<(String, String, Option<String>)>>,
}

#[async_trait]
impl PushProvider for RecordingPush {
    fn configure(&self, _: Option<VapidConfig>) -> Result<(), PushError> {
        Ok(())
    }
    fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError> {
        Err(PushError::Unsupported)
    }
    fn public_key(&self) -> Option<String> {
        self.key.clone()
    }
    async fn send(
        &self,
        subscription: &Subscription,
        notification: &Notification,
        _: Option<&SendOptions>,
    ) -> Result<SendResult, PushError> {
        self.sent.lock().unwrap().push((
            subscription.endpoint.clone(),
            notification.title.clone(),
            notification
                .options
                .as_ref()
                .and_then(|opts| opts.body.clone()),
        ));
        Ok(SendResult {
            status_code: 201,
            headers: Default::default(),
            body: String::new(),
        })
    }
}

/// Deterministic password provider accepting up to 1024-char passwords (simulating scrypt/argon2).
struct LongPasswordProvider;

#[async_trait]
impl PasswordProvider for LongPasswordProvider {
    async fn hash(&self, password: &str, _: Option<u32>) -> Result<String, PasswordError> {
        Ok(format!("long:{password}"))
    }
    async fn compare(&self, password: &str, hash: &str) -> Result<bool, PasswordError> {
        Ok(hash.strip_prefix("long:") == Some(password))
    }
}

struct MemoryLimiter(Mutex<HashMap<String, u32>>);

#[async_trait]
impl Limiter for MemoryLimiter {
    async fn check(&self, key: &str) -> Result<Decision, RateLimitError> {
        let count = *self.0.lock().unwrap().get(key).unwrap_or(&0);
        Ok(Decision {
            allowed: count < 10,
            remaining: 10u32.saturating_sub(count),
            total: 10,
            reset_at: Utc::now() + chrono::TimeDelta::seconds(900),
            retry_after: None,
        })
    }
    async fn consume(
        &self,
        key: &str,
        cost: NonZeroU32,
        overrides: Override,
    ) -> Result<Decision, RateLimitError> {
        let max = overrides.max.unwrap_or(10);
        let mut map = self.0.lock().unwrap();
        let entry = map.entry(key.to_owned()).or_insert(0);
        *entry = entry.saturating_add(cost.get());
        let allowed = *entry <= max;
        Ok(Decision {
            allowed,
            remaining: max.saturating_sub(*entry),
            total: max,
            reset_at: Utc::now() + chrono::TimeDelta::seconds(900),
            retry_after: (!allowed).then_some(42),
        })
    }
    async fn reset(&self, key: &str) -> Result<(), RateLimitError> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
    async fn refund(&self, key: &str, cost: u32) -> Result<(), RateLimitError> {
        if let Some(entry) = self.0.lock().unwrap().get_mut(key) {
            *entry = entry.saturating_sub(cost);
        }
        Ok(())
    }
    fn configure(&self, _: RateLimitOptions) {}
}

struct MapConfig(Values);

impl ConfigProvider for MapConfig {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.get(key).cloned()
    }
    fn get_all(&self) -> Values {
        self.0.clone()
    }
}

#[tokio::test]
async fn device_parity_covers_web_push_platform_registry_fallback_analytics_and_auth_order() {
    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let registry = Arc::new(Registry::default());
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    registry.bond(
        JWT,
        Arc::new(JsonWebToken::hmac(JwtAlgorithm::HS256, &key).unwrap()),
    );
    let collector = Arc::new(EventCollector::new());
    registry.bond(ANALYTICS, collector.clone());
    let push = Arc::new(RecordingPush {
        key: Some("vapid-registry-key".to_owned()),
        sent: Mutex::new(Vec::new()),
    });
    registry.bond(PUSH, push.clone());

    let auth = Auth::with_jwt_registry(
        db.clone(),
        registry.clone(),
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
        Arc::new(Totp),
    )
    .await
    .unwrap();
    // No Extension(registry) layered — routes must resolve PUSH & ANALYTICS from Auth's own registry!
    let app = auth.router();

    // 1. Secondary indexes on devices and users exist in SQLite schema.
    let indexes = db
        .query(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
                'users_createdAt_index',
                'users_updatedAt_index',
                'devices_createdAt_index',
                'devices_updatedAt_index',
                'devices_userId_createdAt_index',
                'devices_userId_updatedAt_index'
            )",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(indexes.rows.len(), 6);

    // 2. GET /devices/push/public-key resolves bonded PUSH without Extension layer.
    let (status, _, body) = call(&app, "GET", "/devices/push/public-key", None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "publicKey": "vapid-registry-key" }));

    // 3. Signup registers first device and emits device.registered + user.signup.
    let (status, _, alice) = call(
        &app,
        "POST",
        "/users",
        None,
        json!({
            "username": "alice",
            "email": "alice@example.test",
            "password": "alice-password-1",
            "deviceName": "Alice Laptop",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let alice_token = alice["accessToken"].as_str().unwrap();

    // Second user Bob.
    let (status, _, bob) = call(
        &app,
        "POST",
        "/users",
        None,
        json!({
            "username": "bob",
            "email": "bob@example.test",
            "password": "bob-password-123",
            "deviceName": "Bob Phone",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let bob_token = bob["accessToken"].as_str().unwrap();

    // Login with same device name should NOT emit another device.registered; new device name SHOULD.
    let (status, _, _) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({
            "email": "alice@example.test",
            "password": "alice-password-1",
            "deviceName": "Alice Laptop",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({
            "email": "alice@example.test",
            "password": "alice-password-1",
            "deviceName": "Alice Tablet",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Wait briefly for spawned analytics tasks.
    tokio::time::sleep(Duration::from_millis(80)).await;
    let reg_count = collector
        .event_names()
        .iter()
        .filter(|name| name.as_str() == "device.registered")
        .count();
    // Alice signup (1) + Bob signup (1) + Alice Tablet login (1) = 3 (Alice Laptop re-login skipped).
    assert_eq!(reg_count, 3);

    // 4. PATCH /devices/:id accepts pushPlatform: "web" and Web Push subscription!
    let (status, _, list) = call(&app, "GET", "/devices", Some(alice_token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let alice_device_id = list[0]["id"].as_str().unwrap().to_owned();
    let tablet_device_id = list[1]["id"].as_str().unwrap().to_owned();
    let (status, _, updated) = call(
        &app,
        "PATCH",
        &format!("/devices/{alice_device_id}"),
        Some(alice_token),
        json!({
            "pushPlatform": "web",
            "hasPushSubscription": true,
            "pushSubscription": {
                "endpoint": "https://push.example.test/sub/alice-laptop",
                "keys": { "p256dh": "p256dh-fixture", "auth": "auth-fixture" }
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["props"]["pushPlatform"], "web");
    assert_eq!(updated["props"]["hasPushSubscription"], true);

    // 5. PATCH /devices/:id with invalid payload on ANOTHER user's device returns 401 (not 400)!
    let (status, _, refusal) = call(
        &app,
        "PATCH",
        &format!("/devices/{alice_device_id}"),
        Some(bob_token),
        json!({ "pushPlatform": "not-a-platform" }),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(refusal["errorKey"], "resource.error.unauthorized");

    // 6. DeviceService::delete skips revocation broadcast when row does not exist; DELETE /devices/:id returns 401 on repeat.
    let device_service = auth.device_service();
    let mut revocations = device_service.revocations().unwrap();
    device_service.delete(Uuid::new_v4()).await.unwrap();
    assert!(revocations.try_recv().is_err());

    let (status, _, _) = call(
        &app,
        "DELETE",
        &format!("/devices/{tablet_device_id}"),
        Some(alice_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call(
        &app,
        "DELETE",
        &format!("/devices/{tablet_device_id}"),
        Some(alice_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn user_parity_covers_profile_clearing_oauth_passwordless_and_validation_rules() {
    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        db.clone(),
        &key,
        AuthConfig::default(),
        Arc::new(LongPasswordProvider),
    )
    .await
    .unwrap();
    let app = auth.router();

    // 1. Nested signup & login envelopes return explicit diagnostic error keys.
    let (status, _, body) = call(
        &app,
        "POST",
        "/users",
        None,
        json!({ "user": { "username": "nested", "password": "nested-password-1" } }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["errorKey"], "user.error.bodyNestedUnderUser");

    for envelope in ["user", "account"] {
        let (status, _, body) = call(
            &app,
            "POST",
            "/users/log-in",
            None,
            json!({ envelope: { "email": "x@example.test", "password": "password-123" } }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["errorKey"], "user.error.credentialsNested");
        assert!(body["error"].as_str().unwrap().contains(envelope));
    }

    // 2. Leading punctuation usernames rejected on signup; empty email accepted as NULL.
    for bad in ["_alice", ".alice", "-alice"] {
        let (status, _, body) = call(
            &app,
            "POST",
            "/users",
            None,
            json!({ "username": bad, "password": "valid-password-1" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["errorKey"], "user.error.usernameInvalid");
    }

    // 3. Long password (200 chars) succeeds with non-bcrypt provider; 1025 chars rejected with 400.
    let long_password = "p".repeat(200);
    let (status, _, created) = call(
        &app,
        "POST",
        "/users",
        None,
        json!({ "username": "longpass", "email": "", "password": long_password }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created["user"]["email"], Value::Null);
    let user_id = created["user"]["id"].as_str().unwrap().to_owned();
    let token = created["accessToken"].as_str().unwrap().to_owned();

    let (status, _, too_long) = call(
        &app,
        "POST",
        "/users",
        None,
        json!({ "username": "toomuch", "password": "x".repeat(1025) }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(too_long["errorKey"], "user.error.passwordTooLong");

    // Bcrypt provider maps >72-byte password to 400 passwordTooLong (not 500/503).
    let bcrypt_auth = Auth::with_password_provider(
        db.clone(),
        &key,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let (status, _, bcrypt_too_long) = call(
        &bcrypt_auth.router(),
        "POST",
        "/users",
        None,
        json!({ "username": "bcryptlong", "password": "b".repeat(80) }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(bcrypt_too_long["errorKey"], "user.error.passwordTooLong");

    // 4. PATCH /users/me validation: empty body, empty username, invalid username, avatar/bio limits, oauthData.
    for (payload, expected_key) in [
        (json!({}), "user.error.noUpdatableFields"),
        (
            json!({ "username": "   " }),
            "user.error.usernameCannotBeEmpty",
        ),
        (json!({ "username": "-bad" }), "user.error.usernameInvalid"),
        (
            json!({ "avatar": "a".repeat(262_145) }),
            "user.error.avatarTooLarge",
        ),
        (json!({ "bio": "b".repeat(1001) }), "user.error.bioTooLong"),
        (
            json!({ "oauthData": ["not-an-object"] }),
            "user.error.oauthDataInvalid",
        ),
        (json!({ "oauthData": null }), "user.error.oauthDataInvalid"),
    ] {
        let (status, _, body) = call(&app, "PATCH", "/users/me", Some(&token), payload).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{expected_key}");
        assert_eq!(body["errorKey"], expected_key);
    }

    // 5. Email change with empty currentPassword returns 400 currentPasswordRequired (not 403).
    let (status, _, body) = call(
        &app,
        "PATCH",
        "/users/me",
        Some(&token),
        json!({ "email": "longpass@example.test", "currentPassword": "" }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["errorKey"], "user.error.currentPasswordRequired");

    // Valid email + avatar + bio + oauthData update.
    let (status, _, updated) = call(
        &app,
        "PATCH",
        "/users/me",
        Some(&token),
        json!({
            "email": "LongPass@Example.Test",
            "currentPassword": long_password,
            "avatar": "https://cdn.example.test/a.png",
            "bio": "hello world",
            "oauthData": { "theme": "dark" }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["user"]["email"], "longpass@example.test");
    assert_eq!(updated["user"]["avatar"], "https://cdn.example.test/a.png");
    assert_eq!(updated["user"]["bio"], "hello world");

    // Mark emailVerified = TRUE, then clear email/avatar/bio and check emailVerified resets to FALSE.
    db.query(
        r#"UPDATE users SET "emailVerified" = TRUE WHERE id = $1"#,
        &[Parameter::Text(&user_id)],
    )
    .await
    .unwrap();
    let (status, _, cleared) = call(
        &app,
        "PATCH",
        "/users/me",
        Some(&token),
        json!({
            "email": "",
            "currentPassword": long_password,
            "avatar": "",
            "bio": null
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["user"]["email"], Value::Null);
    assert_eq!(cleared["user"]["emailVerified"], false);
    assert_eq!(cleared["user"]["avatar"], Value::Null);
    assert_eq!(cleared["user"]["bio"], Value::Null);

    // Empty bio string stays "" (not NULL).
    let (status, _, empty_bio) = call(
        &app,
        "PATCH",
        "/users/me",
        Some(&token),
        json!({ "bio": "" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty_bio["user"]["bio"], "");

    // 6. Passwordless OAuth-only user (empty passwordHash) can change email & set first password without currentPassword.
    let oauth_user = match auth
        .provision_user(ProvisionUserInput {
            username: Some("oauthonly".to_owned()),
            email: Some("oauthonly@example.test".to_owned()),
            name: Some("OAuth Only".to_owned()),
            password: None,
        })
        .await
    {
        ProvisionUserResult::Created {
            id, has_password, ..
        } => {
            assert!(!has_password);
            id
        }
        other => panic!("expected Created, got {other:?}"),
    };
    let (_, oauth_token) = auth
        .issue_session(oauth_user, Some("OAuth Device"))
        .await
        .unwrap();
    // Change email without currentPassword.
    let (status, _, changed_email) = call(
        &app,
        "PATCH",
        "/users/me",
        Some(&oauth_token),
        json!({ "email": "new-oauth@example.test" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(changed_email["user"]["email"], "new-oauth@example.test");
    // Set initial password without currentPassword.
    let (status, _, _) = call(
        &app,
        "PATCH",
        &format!("/users/{oauth_user}/password"),
        Some(&oauth_token),
        json!({ "newPassword": "initial-password-1" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(auth.check_password(oauth_user, "initial-password-1").await);

    // 7. Missing usersSecrets row does not break GET /users/me or GET /users/:id (LEFT JOIN), and login returns 403.
    db.query(
        r#"DELETE FROM "usersSecrets" WHERE id = $1"#,
        &[Parameter::Text(&oauth_user.to_string())],
    )
    .await
    .unwrap();
    let (status, _, me) = call(&app, "GET", "/users/me", Some(&oauth_token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["user"]["id"], oauth_user.to_string());
    let (status, _, read_user) = call(
        &app,
        "GET",
        &format!("/users/{oauth_user}"),
        Some(&oauth_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(read_user.get("twoFactorEnabled").is_none());
    let (status, _, login_denied) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({ "username": "oauthonly", "password": "initial-password-1" }),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(login_denied["errorKey"], "user.error.invalidCredentials");
}

#[tokio::test]
async fn user_parity_covers_two_factor_plans_deletion_profiles_and_provisioning() {
    struct StaticPlans(Vec<Plan>);
    impl PlanService for StaticPlans {
        fn find(&self, key: &str) -> Option<Plan> {
            self.0.iter().find(|plan| plan.plan_key == key).cloned()
        }
        fn all(&self) -> Vec<Plan> {
            self.0.clone()
        }
        fn register(&self, _: Vec<Plan>) {}
    }

    struct RecordingPayments(Mutex<Vec<Uuid>>);
    #[async_trait]
    impl PaymentAccountLookup for RecordingPayments {
        async fn lookup(&self, _: Uuid, _: &str) -> Result<Option<CustomerPayment>, PaymentError> {
            Ok(None)
        }
    }
    #[async_trait]
    impl PaymentRecordService for RecordingPayments {
        async fn store(&self, _: PaymentRecordInput) -> Result<(), PaymentError> {
            Ok(())
        }
        async fn find_by_transaction(
            &self,
            _: &str,
            _: &str,
        ) -> Result<Option<Uuid>, PaymentError> {
            Ok(None)
        }
        async fn find_by_customer_data(
            &self,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<Option<Uuid>, PaymentError> {
            Ok(None)
        }
        async fn delete_by_user(&self, user_id: Uuid) -> Result<(), PaymentError> {
            self.0.lock().unwrap().push(user_id);
            Ok(())
        }
    }

    struct FailingTwoFactor(AtomicBool);
    #[async_trait]
    impl TwoFactorProvider for FailingTwoFactor {
        fn generate_secret(&self) -> Result<SecretValue, TwoFactorError> {
            if self.0.load(Ordering::Relaxed) {
                return Err(TwoFactorError::QrUnavailable);
            }
            Totp.generate_secret()
        }
        async fn get_urls(
            &self,
            enrollment: Enrollment<'_>,
        ) -> Result<EnrollmentUrls, TwoFactorError> {
            Totp.get_urls(enrollment).await
        }
        async fn verify(&self, verification: Verify<'_>) -> Result<Verification, TwoFactorError> {
            if self.0.load(Ordering::Relaxed) {
                return Err(TwoFactorError::CorruptSecret);
            }
            Totp.verify(verification).await
        }
    }

    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let registry = Arc::new(Registry::default());
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    registry.bond(
        JWT,
        Arc::new(JsonWebToken::hmac(JwtAlgorithm::HS256, &key).unwrap()),
    );
    let plans = Arc::new(StaticPlans(vec![
        Plan {
            plan_key: String::new(),
            title: "Free".to_owned(),
            ..Plan::default()
        },
        Plan {
            plan_key: "pro-monthly".to_owned(),
            platform_key: "stripe".to_owned(),
            platform_product_id: "prod_pro".to_owned(),
            alias: PlanAlias::Monthly,
            period: PlanPeriod::Month,
            price: "$10".to_owned(),
            title: "Pro".to_owned(),
            capabilities: Capabilities { premium: true },
            ..Plan::default()
        },
    ]));
    registry.bond(PLANS, plans);
    let payments = Arc::new(RecordingPayments(Mutex::new(Vec::new())));
    registry.bond(PAYMENT_RECORD_SERVICE, payments.clone());
    let push = Arc::new(RecordingPush {
        key: Some("vapid-key".to_owned()),
        sent: Mutex::new(Vec::new()),
    });
    registry.bond(PUSH, push.clone());

    let fail_2fa = Arc::new(FailingTwoFactor(AtomicBool::new(false)));
    let auth = Auth::with_jwt_registry(
        db.clone(),
        registry.clone(),
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
        fail_2fa.clone(),
    )
    .await
    .unwrap();
    let app = auth.router();

    // Register user.
    let (status, _, created) = call(
        &app,
        "POST",
        "/users",
        None,
        json!({
            "username": "planuser",
            "email": "planuser@example.test",
            "name": "Plan User",
            "password": "plan-password-1",
            "deviceName": "Primary Browser"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let user_id: Uuid = created["user"]["id"].as_str().unwrap().parse().unwrap();
    let token = created["accessToken"].as_str().unwrap().to_owned();

    // Subscribe Primary Browser to Web Push so a second login notifies it!
    let (_, _, dev_list) = call(&app, "GET", "/devices", Some(&token), Value::Null).await;
    let first_device = dev_list[0]["id"].as_str().unwrap();
    let (status, _, _) = call(
        &app,
        "PATCH",
        &format!("/devices/{first_device}"),
        Some(&token),
        json!({
            "pushPlatform": "web",
            "hasPushSubscription": true,
            "pushSubscription": {
                "endpoint": "https://push.example.test/sub/primary",
                "keys": { "p256dh": "p256-key", "auth": "auth-key" }
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Second login triggers push notification to Primary Browser (and NOT Second Browser).
    let (status, _, _) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({
            "email": "planuser@example.test",
            "password": "plan-password-1",
            "deviceName": "Second Browser"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(80)).await;
    {
        let sent = push.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "https://push.example.test/sub/primary");
        assert!(sent[0].2.as_deref().unwrap().contains("Second Browser"));
    }

    // Set paid plan on user row -> GET /users/me and GET /users/:id both include resolved plan + 2FA flags.
    db.query(
        r#"UPDATE users SET "planKey" = 'pro-monthly', "planExpiresAt" = '2099-01-01T00:00:00Z', "planAutoRenews" = TRUE WHERE id = $1"#,
        &[Parameter::Text(&user_id.to_string())],
    )
    .await
    .unwrap();
    let (status, _, me) = call(&app, "GET", "/users/me", Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["plan"]["planKey"], "pro-monthly");
    assert_eq!(me["plan"]["isExpired"], false);
    assert_eq!(me["plan"]["autoRenews"], true);

    let (status, _, by_id) = call(
        &app,
        "GET",
        &format!("/users/{user_id}"),
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(by_id["plan"]["planKey"], "pro-monthly");
    assert_eq!(by_id["twoFactorEnabled"], false);
    assert_eq!(by_id["hasPendingTwoFactor"], false);

    // 2FA enabled with NULL secret fails immediately with 500 (NOT 206) even when twoFactorToken omitted!
    db.query(
        r#"UPDATE users SET "twoFactorEnabled" = TRUE WHERE id = $1"#,
        &[Parameter::Text(&user_id.to_string())],
    )
    .await
    .unwrap();
    let (status, _, missing_secret) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({ "email": "planuser@example.test", "password": "plan-password-1" }),
    )
    .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        missing_secret["errorKey"],
        "user.error.twoFactorVerificationUnavailable"
    );

    // With a secret present, empty string twoFactorToken: "" is treated as omitted -> 206!
    db.query(
        r#"UPDATE "usersSecrets" SET "twoFactorSecret" = 'JBSWY3DPEHPK3PXP' WHERE id = $1"#,
        &[Parameter::Text(&user_id.to_string())],
    )
    .await
    .unwrap();
    let (status, _, challenge) = call(
        &app,
        "POST",
        "/users/log-in",
        None,
        json!({
            "email": "planuser@example.test",
            "password": "plan-password-1",
            "twoFactorToken": ""
        }),
    )
    .await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(challenge["twoFactorRequired"], true);

    // Provider error on verify-two-factor returns 500 user.error.twoFactorOperationFailed.
    fail_2fa.0.store(true, Ordering::Relaxed);
    let (status, _, op_err) = call(
        &app,
        "POST",
        &format!("/users/{user_id}/verify-two-factor"),
        Some(&token),
        json!({ "action": "setup" }),
    )
    .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(op_err["errorKey"], "user.error.twoFactorOperationFailed");
    fail_2fa.0.store(false, Ordering::Relaxed);

    // get_public_profiles returns only public columns, deduplicates, omits missing, empty = no-op.
    assert!(
        get_public_profiles(db.as_ref(), &[])
            .await
            .unwrap()
            .is_empty()
    );
    let missing_id = Uuid::new_v4();
    let profiles = get_public_profiles(db.as_ref(), &[user_id, user_id, missing_id])
        .await
        .unwrap();
    assert_eq!(profiles.len(), 1);
    assert_eq!(profiles[&user_id].username.as_deref(), Some("planuser"));
    assert_eq!(profiles[&user_id].name.as_deref(), Some("Plan User"));
    assert!(!profiles.contains_key(&missing_id));

    // register_secrets registers JWT_PRIVATE_KEY and JWT_PUBLIC_KEY.
    let defs = Definitions::default();
    register_secrets(&defs);
    assert!(defs.get("JWT_PRIVATE_KEY").is_some_and(|d| d.required));
    assert!(defs.get("JWT_PUBLIC_KEY").is_some_and(|d| d.required));

    // Provisioning idempotency, conflict, and identityRequired.
    assert!(matches!(
        auth.provision_user(ProvisionUserInput::default()).await,
        ProvisionUserResult::Failed {
            reason: ProvisionUserFailureReason::IdentityRequired,
            ..
        }
    ));
    let existing = auth
        .provision_user(ProvisionUserInput {
            username: Some("planuser".to_owned()),
            password: Some("must-not-overwrite".to_owned()),
            ..ProvisionUserInput::default()
        })
        .await;
    assert!(matches!(
        existing,
        ProvisionUserResult::Existing { id, has_password: true, .. } if id == user_id
    ));
    assert!(auth.check_password(user_id, "plan-password-1").await);
    assert!(!auth.check_password(user_id, "must-not-overwrite").await);

    // DELETE /users/:id invokes PaymentRecordService::delete_by_user and clears both prefixed & plain cookies!
    let (status, headers, _) = call(
        &app,
        "DELETE",
        &format!("/users/{user_id}"),
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(*payments.0.lock().unwrap(), vec![user_id]);
    let cleared_names: Vec<String> = headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok()?.split('=').next().map(str::to_owned))
        .collect();
    for expected in [
        "__Host-token",
        "token",
        "__Host-sessionId",
        "sessionId",
        "mol_auth",
    ] {
        assert!(
            cleared_names.iter().any(|name| name == expected),
            "expected {expected} in {cleared_names:?}"
        );
    }
}

#[tokio::test]
async fn user_parity_covers_cross_site_cookies_auth_scheme_oauth_claims_and_rate_limits() {
    struct TestOAuth(AtomicUsize);
    #[async_trait]
    impl OAuthProvider for TestOAuth {
        fn server_name(&self) -> &'static str {
            "test-oauth"
        }
        fn authorize_url(&self, params: AuthorizeParams<'_>) -> Result<Option<String>, HttpError> {
            Ok(Some(format!(
                "https://provider.example/auth?state={}",
                params.state
            )))
        }
        async fn verify(&self, _: VerifyParams<'_>) -> Result<Option<OAuthUserProps>, HttpError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(Some(OAuthUserProps {
                username: "oauthclaim".to_owned(),
                name: Some("OAuth Claim".to_owned()),
                bio: None,
                avatar: None,
                email: Some("oauthclaim@example.test".to_owned()),
                email_verified: Some(true),
                oauth_server: "test-oauth".to_owned(),
                oauth_id: "sub-999".to_owned(),
                oauth_data: Default::default(),
            }))
        }
    }

    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();

    // 1. Custom AUTH_SCHEME=Token defaults allow_cookie_session=false: emits Token header, NO cookies, rejects cookie-only auth!
    let token_registry = Arc::new(Registry::default());
    token_registry.bond(
        JWT,
        Arc::new(JsonWebToken::hmac(JwtAlgorithm::HS256, &key).unwrap()),
    );
    token_registry.bond(
        CONFIG,
        Arc::new(MapConfig(Values::from([(
            "AUTH_SCHEME".to_owned(),
            SecretValue::new("Token"),
        )]))),
    );
    let token_auth = Auth::with_jwt_registry(
        db.clone(),
        token_registry.clone(),
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
        Arc::new(Totp),
    )
    .await
    .unwrap();
    let token_app = token_auth.router();
    let (status, headers, created) = call(
        &token_app,
        "POST",
        "/users",
        None,
        json!({ "username": "tokenapi", "password": "token-password-1" }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let raw_jwt = created["accessToken"].as_str().unwrap();
    assert_eq!(
        headers[header::AUTHORIZATION].to_str().unwrap(),
        format!("Token {raw_jwt}")
    );
    assert!(headers.get(header::SET_COOKIE).is_none());

    // Accepts Authorization: Token <jwt> AND Bearer <jwt>, rejects cookie-only auth.
    let (status, _, _) = call_with_headers(
        &token_app,
        "GET",
        "/users/me",
        &[("authorization", &format!("Token {raw_jwt}"))],
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call_with_headers(
        &token_app,
        "GET",
        "/users/me",
        &[("cookie", &format!("__Host-token={raw_jwt}"))],
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // JWT without optional `id` claim (TS interop) verifies cleanly.
    let mut claims = jwt::verify(&token_registry, raw_jwt, VerifyOptions::default())
        .unwrap()
        .claims;
    claims.remove("id");
    claims.remove("exp");
    let no_id_jwt = jwt::sign(&token_registry, claims, Default::default()).unwrap();
    let (status, _, _) = call_with_headers(
        &token_app,
        "GET",
        "/users/me",
        &[("authorization", &format!("Token {no_id_jwt}"))],
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 2. Cross-site cookies + APP_ORIGIN CSRF trust + OAuth JWT claims + bonded RATE_LIMIT (5/15m 2FA).
    let registry = Arc::new(Registry::default());
    registry.bond(
        JWT,
        Arc::new(JsonWebToken::hmac(JwtAlgorithm::HS256, &key).unwrap()),
    );
    registry.bond(
        CONFIG,
        Arc::new(MapConfig(Values::from([
            ("MOL_CROSS_SITE_COOKIES".to_owned(), SecretValue::new("1")),
            (
                "APP_ORIGIN".to_owned(),
                SecretValue::new("https://preview.example.test"),
            ),
        ]))),
    );
    registry.bond(RATE_LIMIT, Arc::new(MemoryLimiter(Mutex::default())));
    registry.bond_named(
        OAUTH,
        "test-oauth",
        Arc::new(TestOAuth(AtomicUsize::new(0))),
    );
    let collector = Arc::new(EventCollector::new());
    registry.bond(ANALYTICS, collector.clone());

    let auth = Auth::with_jwt_registry(
        db.clone(),
        registry.clone(),
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
        Arc::new(Totp),
    )
    .await
    .unwrap();
    let app = auth.router().merge(
        auth.oauth_router(registry.clone(), Some("https://preview.example.test"))
            .unwrap(),
    );

    // OAuth flow emits cross-site partitioned cookies and embeds oauthServer + oauthId in JWT claims!
    let (status, start_headers, _) = call(
        &app,
        "GET",
        "/users/oauth/test-oauth?redirect_to=%2Fapp",
        None,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::FOUND);
    let mut jar = Vec::new();
    let mut nonce = String::new();
    for cookie in start_headers.get_all(header::SET_COOKIE) {
        let line = cookie.to_str().unwrap();
        assert!(line.contains("SameSite=None; Secure; Partitioned"));
        let pair = line.split(';').next().unwrap();
        if let Some(val) = pair.strip_prefix("__Host-oauth_state=") {
            nonce = val.to_owned();
        }
        jar.push(pair.to_owned());
    }
    let cookie_header = jar.join("; ");
    let (status, login_headers, _) = call_with_headers(
        &app,
        "POST",
        "/users/log-in/oauth",
        &[("cookie", &cookie_header)],
        json!({ "server": "test-oauth", "code": "ok", "state": nonce }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let oauth_jwt = login_headers[header::AUTHORIZATION]
        .to_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap()
        .to_owned();
    let verified = jwt::verify(&registry, &oauth_jwt, VerifyOptions::default()).unwrap();
    assert_eq!(verified.claims["oauthServer"], "test-oauth");
    assert_eq!(verified.claims["oauthId"], "sub-999");

    // Cookie-authenticated PATCH succeeds from APP_ORIGIN (trusted) and fails from untrusted origin.
    let session_cookie = format!("__Host-token={oauth_jwt}");
    let (status, _, _) = call_with_headers(
        &app,
        "PATCH",
        "/users/me",
        &[
            ("cookie", &session_cookie),
            ("origin", "https://preview.example.test"),
        ],
        json!({ "name": "Trusted Origin" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call_with_headers(
        &app,
        "PATCH",
        "/users/me",
        &[
            ("cookie", &session_cookie),
            ("origin", "https://evil.example.test"),
        ],
        json!({ "name": "Untrusted Origin" }),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Bonded RATE_LIMIT enforces 5/15m per-account limit on POST /users/:id/verify-two-factor!
    let oauth_user_id = verified.claims["userId"].as_str().unwrap();
    for attempt in 1..=5 {
        let (status, _, _) = call(
            &app,
            "POST",
            &format!("/users/{oauth_user_id}/verify-two-factor"),
            Some(&oauth_jwt),
            json!({ "action": "setup" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "attempt {attempt} should pass");
    }
    let (status, rl_headers, limited) = call(
        &app,
        "POST",
        &format!("/users/{oauth_user_id}/verify-two-factor"),
        Some(&oauth_jwt),
        json!({ "action": "setup" }),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(limited["errorKey"], "user.error.tooManyRequests");
    assert_eq!(rl_headers["ratelimit-limit"], "5");
    assert_eq!(rl_headers["ratelimit-remaining"], "0");
    assert_eq!(rl_headers[header::RETRY_AFTER], "42");
}

#[tokio::test]
async fn auth_resource_claims_and_permissions_match_resource_contract() {
    struct StaticPermissions(Uuid);
    #[async_trait]
    impl PermissionsProvider for StaticPermissions {
        async fn can(
            &self,
            subject: &str,
            action: &str,
            resource: &str,
            _: Context<'_>,
        ) -> Result<bool, PermissionError> {
            Ok(subject == format!("user:{}", self.0)
                && action == "manage"
                && resource == "articles")
        }
        async fn assign(&self, _: &str, _: &str, _: Option<&str>) -> Result<(), PermissionError> {
            Ok(())
        }
        async fn revoke(&self, _: &str, _: &str, _: Option<&str>) -> Result<(), PermissionError> {
            Ok(())
        }
        async fn get_roles(&self, _: &str) -> Result<Vec<Role>, PermissionError> {
            Ok(Vec::new())
        }
        async fn create_role(&self, _: CreateRole) -> Result<Role, PermissionError> {
            Err(PermissionError::Unavailable)
        }
        async fn delete_role(&self, _: &str) -> Result<(), PermissionError> {
            Ok(())
        }
        async fn get_permissions(&self, _: &str) -> Result<Vec<Permission>, PermissionError> {
            Ok(Vec::new())
        }
        async fn add_permission(&self, _: &str, _: Permission) -> Result<(), PermissionError> {
            Ok(())
        }
        async fn remove_permission(&self, _: &str, _: &str) -> Result<(), PermissionError> {
            Ok(())
        }
    }

    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let registry = Arc::new(Registry::default());
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    registry.bond(
        JWT,
        Arc::new(JsonWebToken::hmac(JwtAlgorithm::HS256, &key).unwrap()),
    );
    let auth = Auth::with_jwt_registry(
        db.clone(),
        registry.clone(),
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
        Arc::new(Totp),
    )
    .await
    .unwrap();
    let app = auth.router();
    let (status, _, created) = call(
        &app,
        "POST",
        "/users",
        None,
        json!({ "username": "admincheck", "password": "admin-password-1" }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let user_id: Uuid = created["user"]["id"].as_str().unwrap().parse().unwrap();
    let other_id = Uuid::new_v4();
    let base_jwt = created["accessToken"].as_str().unwrap();

    // Sign a session token carrying extra admin/permission claims.
    let mut claims = jwt::verify(&registry, base_jwt, VerifyOptions::default())
        .unwrap()
        .claims;
    claims.remove("exp");
    claims.insert("permissions".to_owned(), json!(["articles:manage"]));
    claims.insert("customFlag".to_owned(), json!("ok"));
    let enriched = jwt::sign(&registry, claims, Default::default()).unwrap();

    let protected = Router::new()
        .route(
            "/check",
            get(
                move |Extension(ResourceUser(uid)): Extension<ResourceUser>,
                      Extension(verified): Extension<VerifiedResourceClaims>| async move {
                    assert_eq!(uid, verified.user());
                    assert_eq!(verified.get(uid, "customFlag"), Some(&json!("ok")));
                    assert_eq!(verified.get(other_id, "customFlag"), None);
                    assert!(verified.grants_admin(uid, "articles:manage"));
                    assert!(!verified.grants_admin(uid, "billing:manage"));
                    assert!(!verified.grants_admin(other_id, "articles:manage"));
                    StatusCode::OK
                },
            ),
        )
        .route_layer(middleware::from_fn_with_state(auth, authenticate_resource));

    let (status, _, _) = call(&protected, "GET", "/check", Some(&enriched), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call(&protected, "GET", "/check", None, Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // can_manage_resource returns false when unbonded, true only for granted subject/resource when bonded.
    assert!(!can_manage_resource(&registry, user_id, "articles").await);
    registry.bond(PERMISSIONS, Arc::new(StaticPermissions(user_id)));
    assert!(can_manage_resource(&registry, user_id, "articles").await);
    assert!(!can_manage_resource(&registry, user_id, "billing").await);
    assert!(!can_manage_resource(&registry, other_id, "articles").await);
}
