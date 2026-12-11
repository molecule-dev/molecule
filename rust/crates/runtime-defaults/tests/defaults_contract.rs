use std::{
    convert::Infallible,
    future::Future,
    net::SocketAddr,
    path::Path,
    pin::Pin,
    process::Command,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use axum::{
    Json, Router,
    body::{Body, Bytes, to_bytes},
    extract::{ConnectInfo, OriginalUri, Path as RoutePath, RawQuery},
    http::{Request, StatusCode, header},
    routing::{get, post},
};
use molecule_api::{
    bond::{Category, Registry},
    config::{CONFIG, ConfigProvider, Values},
    database::{DATABASE, Database, Parameter},
    email::{EMAILS, EmailTransport, Message},
    error_tracking::{
        Context as TrackingContext, ERROR_TRACKING, ErrorTrackingProvider, Severity, TrackingError,
    },
    jwt::{
        Algorithm, AsyncJwtProvider, Claims, JWT, JwtError, JwtProvider, SignOptions,
        UnverifiedToken, VerifiedToken, VerifyOptions, set_async_provider, verify_session,
    },
    middleware::{
        body::{BODY_PARSER, JSON_PARSER_FACTORY, JsonBody, create_json_parser},
        cookies::{COOKIE_PARSER, COOKIE_PARSER_FACTORY, Cookies},
        cors::{CORS, CORS_FACTORY, Cors, CorsError, CorsOptions, Origins},
        upload::UPLOAD_PARSER_FACTORY,
        validation::query_values,
    },
    password::PASSWORD,
    payments::PAYMENT_RECORDS,
    rate_limit::{Limiter, Options as RateLimitOptions, RATE_LIMIT},
    resource::PortableError,
    secrets::{SECRETS, SecretValue},
    server::{Readiness, with_trusted_client_address},
    two_factor::TWO_FACTOR,
};
use molecule_api_auth::{AuthConfig, DEVICE};
use molecule_api_jwt_jsonwebtoken::{JsonWebToken, RsaKeyPair, WebCryptoJwt};
use molecule_api_runtime_defaults::{App, Error, Options, Profile, SESSION_KEY};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

struct Settings(Values);

impl ConfigProvider for Settings {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.clone()
    }
}

struct DatabaseReadiness(Arc<dyn Database>);

impl Readiness for DatabaseReadiness {
    fn is_ready(&self) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async { self.0.query("SELECT 1", &[]).await.is_ok() })
    }
}

#[derive(Default)]
struct ReportedErrors(Mutex<Vec<(Value, TrackingContext)>>);

#[async_trait]
impl ErrorTrackingProvider for ReportedErrors {
    fn capture_exception(
        &self,
        error: &Value,
        context: Option<&TrackingContext>,
    ) -> Result<Option<String>, TrackingError> {
        self.0
            .lock()
            .unwrap()
            .push((error.clone(), context.unwrap().clone()));
        Ok(None)
    }

    fn capture_message(
        &self,
        _message: &str,
        _level: Severity,
        _context: Option<&TrackingContext>,
    ) -> Result<Option<String>, TrackingError> {
        Ok(None)
    }
}

struct AsyncSigner(JsonWebToken);

#[async_trait]
impl AsyncJwtProvider for AsyncSigner {
    async fn sign_async(&self, payload: Claims, options: SignOptions) -> Result<String, JwtError> {
        tokio::task::yield_now().await;
        self.0.sign(payload, options)
    }

    async fn verify_async(
        &self,
        token: &str,
        options: VerifyOptions,
    ) -> Result<VerifiedToken, JwtError> {
        tokio::task::yield_now().await;
        self.0.verify(token, options)
    }

    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError> {
        self.0.decode_unverified(token)
    }
}

#[derive(Deserialize)]
struct TestInput {
    display: String,
}

#[tokio::test]
#[ignore = "requires the pinned published Hono server package"]
async fn portable_server_matches_published_before_parser_and_fetch_responses() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/default-server-reference.mjs");
    let output = Command::new("node").arg(fixture).output().unwrap();
    assert!(
        output.status.success(),
        "published Hono server fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let readiness = Arc::new(DatabaseReadiness(database.clone()));
    assert_eq!(
        reference["unconfiguredRejected"],
        molecule_api::server::portable_router_with_root_routes(
            Router::new(),
            Router::new(),
            Arc::new(Registry::default()),
            readiness.clone(),
            true
        )
        .is_err()
    );
    let app = App::new(options(Profile::Portable, Some(database))).unwrap();
    let reported_errors = Arc::new(ReportedErrors::default());
    app.bonds().bond(ERROR_TRACKING, reported_errors.clone());
    let api = Router::new()
        .route(
            "/rust-sample/{id}",
            get(
                |RoutePath(id): RoutePath<String>,
                 OriginalUri(original): OriginalUri,
                 RawQuery(query): RawQuery| async move {
                    let query = query_values(query.as_deref().unwrap_or_default());
                    (
                        [("x-rust-sample", "published")],
                        Json(json!({
                            "id":id, "rawPath":original.path(), "value":query.get("value")
                        })),
                    )
                },
            ),
        )
        .route(
            "/rust-json",
            post(|body: JsonBody<Value>| async move { Json(json!({"body":body.value})) }),
        )
        .route("/rust-empty", get(|| async { StatusCode::NO_CONTENT }))
        .route(
            "/rust-address",
            get(|ConnectInfo(address): ConnectInfo<SocketAddr>| async move {
                Json(json!({"address":address.ip()}))
            }),
        )
        .route(
            "/rust-error",
            get(|| async {
                molecule_api::resource::Error::new(
                    StatusCode::CONFLICT,
                    "rust.fixture.conflict",
                    "Conflict",
                )
            }),
        )
        .route(
            "/rust-unauthorized",
            get(|| async {
                PortableError::Unauthorized {
                    trailing_period: true,
                }
            }),
        )
        .route("/rust-unhandled", get(|| async { PortableError::Internal }))
        .route(
            "/rust-stream",
            get(|| async {
                let chunks = futures_util::stream::iter(
                    ["data: rust-first\n\n", "data: rust-second\n\n"]
                        .map(|chunk| Ok::<_, Infallible>(Bytes::from_static(chunk.as_bytes()))),
                );
                (
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    Body::from_stream(chunks),
                )
            }),
        );
    let root =
        Router::new().route(
            "/rust-webhook",
            post(|body: Bytes| async move {
                ([(header::CONTENT_TYPE, "text/plain;charset=UTF-8")], body)
            }),
        );
    let router = app
        .router_with_root_routes(api, root, readiness.clone(), true)
        .unwrap();
    let router = with_trusted_client_address(router, |request| {
        (request.uri().path() == "/api/rust-address").then(|| "192.0.2.20".parse().unwrap())
    });
    let expected = reference["results"].as_array().unwrap();
    assert_eq!(expected.len(), 16);
    for entry in expected {
        let method = entry["method"].as_str().unwrap();
        let path = entry["path"].as_str().unwrap();
        let incoming = match (method, path) {
            ("POST", "/api/rust-json") => Some(r#"{"rust":true}"#),
            ("POST", "/rust-webhook") => Some(r#"{"rust":malformed"#),
            _ => None,
        };
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::ORIGIN, "https://app.example.test")
            .header("x-forwarded-for", "198.51.100.10");
        if incoming.is_some() {
            request = request.header(header::CONTENT_TYPE, "application/json");
        }
        let response = router
            .clone()
            .oneshot(
                request
                    .body(Body::from(incoming.unwrap_or_default()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let (parts, body) = response.into_parts();
        let header = |name| {
            parts
                .headers
                .get(name)
                .and_then(|value| value.to_str().ok())
        };
        let body = to_bytes(body, 64 * 1024).await.unwrap();
        let body = if path == "/health" {
            let health: Value = serde_json::from_slice(&body).unwrap();
            let time = health["timestamp"].as_str().unwrap();
            json!({"status":health["status"], "millis":time.len() == 24 && time.ends_with('Z')})
        } else if matches!(path, "/api/rust-error" | "/api/rust-unhandled") {
            serde_json::from_slice::<Value>(&body).unwrap()
        } else {
            json!(std::str::from_utf8(&body).unwrap())
        };
        assert_eq!(
            *entry,
            json!({
                "method":method, "path":path, "status":parts.status.as_u16(),
                "contentType":header("content-type"),
                "cors":header("access-control-allow-origin"),
                "security":header("content-security-policy"),
                "hsts":header("strict-transport-security"),
                "sample":header("x-rust-sample"),
                "authorization":header("authorization"),
                "cookie":header("set-cookie"),
                "body":body,
            })
        );
    }
    let failing_origin = Cors::with_options(CorsOptions {
        origins: Origins::Predicate(Arc::new(|_| Err(CorsError::OriginCheckFailed))),
        ..CorsOptions::default()
    })
    .unwrap();
    app.bonds().bond(CORS, Arc::new(failing_origin));
    let response = app
        .router_with_root_routes(
            Router::new().route("/rust-empty", get(|| async { StatusCode::NO_CONTENT })),
            Router::new(),
            readiness,
            true,
        )
        .unwrap()
        .oneshot(
            Request::get("/api/rust-empty")
                .header(header::ORIGIN, "https://app.example.test")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (parts, body) = response.into_parts();
    let body = to_bytes(body, 1024).await.unwrap();
    assert_eq!(
        reference["originFailure"],
        json!({
            "status":parts.status.as_u16(),
            "contentType":parts.headers.get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()),
            "allowOrigin":parts.headers.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).and_then(|value| value.to_str().ok()),
            "body":serde_json::from_slice::<Value>(&body).unwrap(),
        })
    );
    let reported_errors = reported_errors.0.lock().unwrap();
    assert_eq!(reported_errors.len(), 2);
    for (error, context) in reported_errors.iter() {
        assert_eq!(error, &json!({"message":"An API request failed."}));
        let request = context.request.as_ref().unwrap();
        assert_eq!(request.method.as_deref(), Some("GET"));
        assert!(request.url.is_none());
        assert!(request.headers.is_none());
        assert!(request.query.is_none());
    }
}

#[tokio::test]
#[ignore = "requires the pinned published Hono default bonds package"]
async fn portable_default_bonds_and_routes_match_the_published_hono_inventory() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/default-hono-reference.mjs");
    let output = Command::new("node")
        .arg(fixture)
        .output()
        .expect("launch the published default Hono fixture");
    assert!(
        output.status.success(),
        "published default Hono fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reference["missingKeyRejected"], true);
    assert_eq!(reference["unpairedDatabaseRejected"], true);
    assert_eq!(reference["globalMiddleware"], 1);
    let email: Arc<dyn EmailTransport> = Arc::new(molecule_api_email::Capture::new(
        Arc::new(Default::default()),
        None,
    ));
    let limiter: Arc<dyn Limiter> = Arc::new(molecule_api_rate_limit::Memory::new(
        RateLimitOptions::default(),
    ));
    let overridden = App::new(Options {
        email: Some(email.clone()),
        limiter: Some(limiter.clone()),
        ..options(Profile::Portable, None)
    })
    .unwrap()
    .bonds();
    assert_eq!(
        reference["overrides"],
        json!({
            "email":Arc::ptr_eq(&email, &overridden.require(EMAILS).unwrap()),
            "limiter":Arc::ptr_eq(&limiter, &overridden.require(RATE_LIMIT).unwrap())
        })
    );
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let app = App::new(options(Profile::Portable, Some(database.clone()))).unwrap();
    let routes = app.resource_routes(AuthConfig::default()).await.unwrap();
    let bonds = app.bonds();
    assert_eq!(
        reference["bonds"],
        json!({
            "config":bonds.is_bonded(CONFIG),
            "device":bonds.is_bonded(DEVICE),
            "email":bonds.is_bonded(EMAILS),
            "jwt":bonds.is_bonded(JWT),
            "middleware:body-parser":bonds.is_bonded(BODY_PARSER),
            "middleware:body-parser:json-factory":bonds.is_bonded(JSON_PARSER_FACTORY),
            "middleware:cookie-parser":bonds.is_bonded(COOKIE_PARSER),
            "middleware:cookie-parser:factory":bonds.is_bonded(COOKIE_PARSER_FACTORY),
            "middleware:cors":bonds.is_bonded(CORS),
            "middleware:cors:factory":bonds.is_bonded(CORS_FACTORY),
            "password":bonds.is_bonded(PASSWORD),
            "rate-limit":bonds.is_bonded(RATE_LIMIT),
        })
    );
    let router = app
        .router(
            routes,
            Router::new(),
            Arc::new(DatabaseReadiness(database)),
            false,
        )
        .unwrap();
    let paths = reference["routes"].as_array().unwrap();
    assert_eq!(paths.len(), 23);
    let id = Uuid::new_v4().to_string();
    for entry in paths {
        let method = entry[0].as_str().unwrap();
        let template = entry[1].as_str().unwrap();
        let path = template
            .replace(":id", &id)
            .replace(":provider", "rust-unconfigured");
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(format!("/api{path}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        let not_found_key = match template {
            "/devices/push/public-key" => Some("device.error.pushNotConfigured"),
            "/users/oauth/:provider" => Some("user.error.oauthServerNotConfigured"),
            _ => None,
        };
        if let Some(key) = not_found_key {
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            let body = to_bytes(response.into_body(), 32768).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap()["errorKey"],
                key
            );
        } else {
            assert!(
                matches!(
                    response.status(),
                    StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
                ),
                "published {method} {template} returned {}",
                response.status()
            );
        }
    }
}

#[tokio::test]
async fn defaults_validate_crypto_and_keep_provider_profiles_application_scoped() {
    let config = Arc::new(Settings(Values::new()));
    assert!(matches!(
        App::new(Options {
            config,
            ..Options::default()
        }),
        Err(Error::InvalidSessionKey)
    ));
    let standard = App::new(options(Profile::Standard, None)).unwrap();
    let portable = App::new(options(Profile::Portable, None)).unwrap();
    let standard_bonds = standard.bonds();
    let portable_bonds = portable.bonds();
    for bonds in [&standard_bonds, &portable_bonds] {
        assert!(bonds.get(DATABASE).is_none());
        assert!(bonds.get(PASSWORD).is_some());
        assert!(bonds.get(TWO_FACTOR).is_some());
        assert!(bonds.get(RATE_LIMIT).is_some());
        assert!(bonds.get(CORS).is_some() && bonds.get(CORS_FACTORY).is_some());
        assert!(bonds.get(BODY_PARSER).is_some() && bonds.get(JSON_PARSER_FACTORY).is_some());
        assert!(bonds.get(UPLOAD_PARSER_FACTORY).is_some());
        assert!(bonds.get(COOKIE_PARSER).is_some() && bonds.get(COOKIE_PARSER_FACTORY).is_some());
        assert!(bonds.get(SECRETS).is_some());
        let jwt = bonds.require(JWT).unwrap();
        let mut claims = Claims::new();
        claims.insert("sub".into(), "rust-default-runtime-user".into());
        let token = jwt.sign(claims, SignOptions::default()).unwrap();
        let claims = jwt.verify(&token, VerifyOptions::default()).unwrap().claims;
        assert_eq!(claims["sub"], "rust-default-runtime-user");
    }
    assert!(!Arc::ptr_eq(
        &standard_bonds.require(PASSWORD).unwrap(),
        &portable_bonds.require(PASSWORD).unwrap(),
    ));
    let message: Message = serde_json::from_value(json!({
        "from":"rust-runtime@example.test", "to":"rust-mail@example.test",
        "subject":"Rust local capture", "text":"A synthetic mail fixture",
    }))
    .unwrap();
    let result = portable_bonds
        .require(EMAILS)
        .unwrap()
        .send_mail(message)
        .await
        .unwrap();
    assert!(
        result
            .message_id
            .as_deref()
            .unwrap()
            .starts_with("captured-")
    );
    let captured = portable.captured_email().unwrap().take();
    assert_eq!(captured.len(), 1);
    assert_eq!(
        captured[0].recipient.as_deref(),
        Some("rust-mail@example.test")
    );
    assert!(portable.captured_email().unwrap().take().is_empty());
    assert!(standard.captured_email().unwrap().take().is_empty());
}

#[tokio::test]
async fn runtime_profiles_resolve_their_bonded_json_route_defaults() {
    let raw = json!({"data": "rust".repeat(26_000)}).to_string();
    for (profile, status) in [
        (Profile::Standard, StatusCode::PAYLOAD_TOO_LARGE),
        (Profile::Portable, StatusCode::INTERNAL_SERVER_ERROR),
    ] {
        let app = App::new(options(profile, None)).unwrap();
        let parser = create_json_parser(&app.bonds(), None).unwrap();
        let route = parser.mount(Router::new().route(
            "/echo",
            post(|body: JsonBody<Value>| async move { Json(body.value) }),
        ));
        let request = Request::post("/echo")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(raw.clone()))
            .unwrap();
        assert_eq!(route.oneshot(request).await.unwrap().status(), status);
    }
}

#[tokio::test]
async fn sqlite_runtime_defaults_serve_auth_readiness_and_unparsed_webhooks() {
    let sqlite = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    exercise(Arc::new(sqlite)).await;
}

#[test]
fn runtime_profiles_use_scoped_hmac_expiry() {
    for profile in [Profile::Standard, Profile::Portable] {
        let mut settings = options(profile, None);
        let mut values = settings.config.get_all();
        values.insert("JWT_EXPIRES_TIME".to_owned(), SecretValue::new("1200"));
        settings.config = Arc::new(Settings(values.clone()));
        let app = App::new(settings).unwrap();
        let jwt = app.bonds().require(JWT).unwrap();
        let token = jwt.sign(Claims::new(), SignOptions::default()).unwrap();
        let verified = jwt.verify(&token, VerifyOptions::default()).unwrap();
        assert_eq!(
            verified.claims["exp"].as_u64().unwrap() - verified.claims["iat"].as_u64().unwrap(),
            1200
        );

        let mut invalid = options(profile, None);
        values.insert("JWT_EXPIRES_TIME".to_owned(), SecretValue::new("-1"));
        invalid.config = Arc::new(Settings(values));
        assert!(matches!(
            App::new(invalid),
            Err(Error::InvalidSessionLifetime)
        ));
    }
}

#[tokio::test]
async fn portable_session_expiry_overrides_the_bonded_jwt_default() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let mut settings = options(Profile::Portable, Some(database));
    let mut values = settings.config.get_all();
    values.insert("JWT_EXPIRES_TIME".to_owned(), SecretValue::new("900"));
    settings.config = Arc::new(Settings(values));
    let app = App::new(settings).unwrap();
    let signer = Arc::new(
        WebCryptoJwt::new(
            &SecretValue::new("rust-portable-expiry-test-key-fixture"),
            Some(60),
        )
        .unwrap(),
    );
    app.bonds().bond(JWT, signer.clone());
    let auth = app.auth(AuthConfig::default()).await.unwrap();
    let response = auth
        .router()
        .oneshot(
            Request::post("/users")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({"username":"rust-portable-expiry","password":Uuid::new_v4().to_string()})
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert!(
        response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .any(|header| {
                header.to_str().is_ok_and(|value| {
                    value.starts_with("__Host-token=") && value.contains("; Max-Age=900;")
                })
            })
    );
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 16 * 1024).await.unwrap()).unwrap();
    let token = body["accessToken"].as_str().unwrap();
    let verified = signer.verify(token, VerifyOptions::default()).unwrap();
    assert_eq!(
        verified.claims["exp"].as_u64().unwrap() - verified.claims["iat"].as_u64().unwrap(),
        900
    );
}

#[tokio::test]
async fn configured_rsa_keys_sign_and_restore_native_sqlite_sessions() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    configured_rsa_session(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires an isolated rust-* PostgreSQL fixture"]
async fn configured_rsa_keys_sign_and_restore_native_postgres_sessions() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("an isolated PostgreSQL URL");
    assert!(
        url.split('?')
            .next()
            .and_then(|base| base.rsplit('/').next())
            .is_some_and(|name| name.starts_with("rust-"))
    );
    let postgres = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    configured_rsa_session(Arc::new(postgres)).await;
}

async fn configured_rsa_session(database: Arc<dyn Database>) {
    let keys = RsaKeyPair::generate().unwrap();
    let config = Arc::new(Settings(Values::from([
        (
            "JWT_PRIVATE_KEY".to_owned(),
            SecretValue::new(keys.private_pem().replace('\n', "\\n")),
        ),
        ("JWT_ALGORITHM".to_owned(), SecretValue::new("RS384")),
        ("JWT_EXPIRES_TIME".to_owned(), SecretValue::new("3600")),
    ])));
    let verifier = JsonWebToken::rsa(Algorithm::RS384, None, Some(keys.public_pem())).unwrap();
    configured_pem_session(database, config, verifier, Algorithm::RS384).await;

    let invalid = App::new(Options {
        config: Arc::new(Settings(Values::from([(
            "JWT_PUBLIC_KEY".to_owned(),
            SecretValue::new(keys.public_pem()),
        )]))),
        ..Options::default()
    });
    assert!(matches!(invalid, Err(Error::InvalidRsaSessionKey)));
}

#[tokio::test]
async fn configured_es512_keys_sign_and_restore_native_sqlite_sessions() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    configured_es512_session(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires an isolated rust-* PostgreSQL fixture"]
async fn postgres_configured_es512_keys_sign_and_restore_sessions() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("an isolated PostgreSQL URL");
    assert!(
        url.split('?')
            .next()
            .and_then(|base| base.rsplit('/').next())
            .is_some_and(|name| name.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    configured_es512_session(Arc::new(database)).await;
}

async fn configured_es512_session(database: Arc<dyn Database>) {
    use p521::{
        SecretKey,
        elliptic_curve::rand_core::OsRng,
        pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding},
    };

    let key = SecretKey::random(&mut OsRng);
    let private = key.to_pkcs8_pem(LineEnding::LF).unwrap();
    let public = key.public_key().to_public_key_pem(LineEnding::LF).unwrap();
    let config = Arc::new(Settings(Values::from([
        (
            "JWT_PRIVATE_KEY".to_owned(),
            SecretValue::new(private.as_str()),
        ),
        ("JWT_PUBLIC_KEY".to_owned(), SecretValue::new(&public)),
        ("JWT_ALGORITHM".to_owned(), SecretValue::new("ES512")),
        ("JWT_EXPIRES_TIME".to_owned(), SecretValue::new("3600")),
    ])));
    let verifier = JsonWebToken::ec(Algorithm::ES512, None, &public).unwrap();
    configured_pem_session(database, config, verifier, Algorithm::ES512).await;
}

async fn configured_pem_session(
    database: Arc<dyn Database>,
    config: Arc<Settings>,
    verifier: JsonWebToken,
    algorithm: Algorithm,
) {
    let options = || Options {
        config: config.clone(),
        database: Some(database.clone()),
        ..Options::default()
    };
    let runtime = App::new(options()).unwrap();
    let auth = runtime.auth(AuthConfig::default()).await.unwrap();
    let username = format!("rust-pem-{}", Uuid::new_v4());
    let response = auth
        .router()
        .oneshot(
            Request::post("/users")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({"username":username,"password":Uuid::new_v4().to_string()}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let cookies = response.headers().get_all(header::SET_COOKIE);
    assert_eq!(cookies.iter().count(), 3);
    assert!(cookies.iter().all(|cookie| {
        cookie
            .to_str()
            .is_ok_and(|value| value.contains("; Max-Age=3600;"))
    }));
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 16 * 1024).await.unwrap()).unwrap();
    let token = body["accessToken"].as_str().unwrap();
    let verified = verifier.verify(token, VerifyOptions::default()).unwrap();
    assert_eq!(verified.header.algorithm, algorithm);
    assert_eq!(
        verified.claims["exp"].as_u64().unwrap() - verified.claims["iat"].as_u64().unwrap(),
        3600
    );

    let reopened = App::new(options())
        .unwrap()
        .auth(AuthConfig::default())
        .await
        .unwrap();
    let response = reopened
        .router()
        .oneshot(
            Request::get("/users/me")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    database
        .query(
            "DELETE FROM users WHERE username = $1",
            &[Parameter::Text(&username)],
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn runtime_rejects_unresolved_bond_requirements_before_mounting_routes() {
    let sqlite = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let app = App::new(options(Profile::Portable, Some(sqlite.clone()))).unwrap();
    let bonds = app.bonds();
    let readiness = Arc::new(DatabaseReadiness(sqlite));
    let existing = Category::<u8>::new("rust-existing");
    let missing = Category::<bool>::new("rust-missing");
    bonds.expect_bond(existing);
    bonds.expect_bond(missing);
    bonds
        .register_named(existing, "choice", Arc::new(1))
        .unwrap();

    let router = || app.router(Router::new(), Router::new(), readiness.clone(), false);
    let Err(Error::UnresolvedBonds(error)) = router() else {
        panic!("application accepted unmet startup requirements");
    };
    assert_eq!(error.missing, ["rust-missing"]);
    assert_eq!(error.named_only, ["rust-existing"]);

    bonds.register(existing, Arc::new(2)).unwrap();
    bonds.unexpect_bond(missing);
    assert!(router().is_ok());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL service"]
async fn postgres_runtime_defaults_serve_auth_readiness_and_unparsed_webhooks() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("an isolated PostgreSQL URL");
    let postgres = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    exercise(Arc::new(postgres)).await;
}

async fn exercise(database: Arc<dyn Database>) {
    let app = App::new(options(Profile::Portable, Some(Arc::clone(&database)))).unwrap();
    let normal = app
        .resource_routes(AuthConfig::default())
        .await
        .unwrap()
        .route("/echo", post(echo));
    assert!(app.bonds().require(DEVICE).is_ok());
    assert!(app.bonds().require(PAYMENT_RECORDS).is_ok());
    let raw = Router::new().route("/raw", post(|body: Bytes| async move { body }));
    let readiness = Arc::new(DatabaseReadiness(database.clone()));
    let router = app.router(normal, raw, readiness, true).unwrap();
    let username = format!("rust-default-{}", Uuid::new_v4().simple());
    let result = tokio::spawn(journey(router, app, username.clone())).await;
    database
        .query(
            "DELETE FROM users WHERE username = $1",
            &[Parameter::Text(&username)],
        )
        .await
        .unwrap();
    result.unwrap();
}

async fn journey(router: Router, app: App, username: String) {
    let email = format!("{username}@example.test");
    let response = router
        .clone()
        .oneshot(
            Request::post("/api/users")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::ORIGIN, "https://app.example.test")
                .body(Body::from(
                    json!({
                        "username":username, "email":email, "password":"Rust-only fixture password!"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "https://app.example.test"
    );
    assert_eq!(
        response.headers()["content-security-policy"],
        "frame-ancestors 'none'"
    );
    assert!(
        response.headers()["strict-transport-security"]
            .to_str()
            .unwrap()
            .contains("max-age=31536000")
    );
    let session = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .find_map(|cookie| {
            cookie
                .to_str()
                .ok()?
                .strip_prefix("__Host-token=")?
                .split(';')
                .next()
        })
        .unwrap()
        .to_owned();
    let request = Request::get("/api/users/me")
        .header(header::COOKIE, format!("__Host-token={session}"))
        .body(Body::empty())
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), 65536).await.unwrap();
    let account: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(account["user"]["email"], email);
    let id = account["user"]["id"].as_str().unwrap();
    let payment = router
        .clone()
        .oneshot(
            Request::get(format!(
                "/api/users/{id}/verify-payment/rust-unconfigured?token=rust-return"
            ))
            .header(header::COOKIE, format!("__Host-token={session}"))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(payment.status(), StatusCode::SERVICE_UNAVAILABLE);
    let plan = router
        .clone()
        .oneshot(
            Request::patch(format!("/api/users/{id}/plan"))
                .header(header::AUTHORIZATION, format!("Bearer {session}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"planKey":""}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(plan.status(), StatusCode::OK);
    let body = to_bytes(plan.into_body(), 65536).await.unwrap();
    let plan: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(plan["props"]["planKey"], "");
    assert_eq!(plan["props"]["planAutoRenews"], false);
    let forgot = router
        .clone()
        .oneshot(
            Request::post("/api/users/forgot-password")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"email":email}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(forgot.status(), StatusCode::OK);
    let captured = app.captured_email().unwrap().take();
    assert!(
        captured
            .iter()
            .any(|event| event.recipient.as_deref() == Some(email.as_str()))
    );

    let bonds = app.bonds();
    let original_jwt = bonds.require(JWT).unwrap();
    assert!(
        original_jwt
            .verify(&session, VerifyOptions::default())
            .is_ok()
    );
    let alternate_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    set_async_provider(
        &bonds,
        Arc::new(AsyncSigner(
            JsonWebToken::hmac(Algorithm::HS256, &alternate_key).unwrap(),
        )),
    )
    .unwrap();
    assert_eq!(
        bonds
            .require(JWT)
            .unwrap()
            .sign(Claims::new(), SignOptions::default()),
        Err(JwtError::AsyncRequired)
    );
    let request = Request::get("/api/users/me")
        .header(header::COOKIE, format!("__Host-token={session}"))
        .body(Body::empty())
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let login = router
        .clone()
        .oneshot(
            Request::post("/api/users/log-in")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({"email":email,"password":"Rust-only fixture password!"}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(login.status(), StatusCode::OK);
    let login: Value =
        serde_json::from_slice(&to_bytes(login.into_body(), 65536).await.unwrap()).unwrap();
    let fresh_session = login["accessToken"].as_str().unwrap();
    let claims = verify_session(&bonds, fresh_session, VerifyOptions::default())
        .await
        .unwrap()
        .claims;
    assert_eq!(claims["userId"], account["user"]["id"]);
    assert!(
        original_jwt
            .verify(fresh_session, VerifyOptions::default())
            .is_err()
    );
    let fresh_request = Request::get("/api/users/me")
        .header(header::AUTHORIZATION, format!("Bearer {fresh_session}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        router
            .clone()
            .oneshot(fresh_request)
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let cookie = app
        .bonds()
        .require(COOKIE_PARSER)
        .unwrap()
        .sign("rust-signed-cookie")
        .unwrap();
    let echoes = router
        .clone()
        .oneshot(
            Request::post("/api/echo")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, format!("sample={cookie}"))
                .body(Body::from(r#"{"display":"Rust body"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    let body = to_bytes(echoes.into_body(), 65536).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({
            "display":"Rust body", "signed":"rust-signed-cookie"
        })
    );
    let raw = b"rust-unparsed-json".as_slice();
    let response = router
        .clone()
        .oneshot(
            Request::post("/api/raw")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(raw))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(to_bytes(response.into_body(), 65536).await.unwrap(), raw);
    let health = router
        .clone()
        .oneshot(Request::get("/health/ready").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    let missing = router
        .oneshot(
            Request::get("/api/rust-missing")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        to_bytes(missing.into_body(), 65536).await.unwrap(),
        "404 Not Found"
    );
}

async fn echo(cookies: Cookies, input: JsonBody<TestInput>) -> Json<Value> {
    Json(json!({ "display": input.value.display, "signed": cookies.get_signed("sample") }))
}

fn options(profile: Profile, database: Option<Arc<dyn Database>>) -> Options {
    let config = Settings(Values::from([
        (
            SESSION_KEY.to_owned(),
            SecretValue::new("rust-runtime-test-key-32-bytes-plus"),
        ),
        (
            "SESSION_SECRET".to_owned(),
            SecretValue::new("rust-cookie-test-key-32-bytes-plus"),
        ),
        (
            "APP_ORIGIN".to_owned(),
            SecretValue::new("https://app.example.test"),
        ),
    ]));
    Options {
        profile,
        config: Arc::new(config),
        database,
        ..Options::default()
    }
}

#[tokio::test]
async fn express_defaults_billing_handlers_analytics_and_dev_fallbacks_contract() {
    use std::collections::BTreeMap;

    use axum::middleware;
    use molecule_api::{
        analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User},
        email::{SendFuture, SendResult},
        logger::{Entry, LOGGER, Level, Logger},
        payments::{
            BillingCancellation, BillingCheckout, BillingOperations, PAYMENTS, PLANS, PaymentError,
            PaymentProvider, SubscriptionChange, UpdatedSubscription,
        },
    };
    use molecule_api_runtime_defaults::{
        billing::{BillingOptions, EffectiveTier, PricingPrice, PricingTier, billing_router},
        handlers::{
            AuthEventTracker, AuthzResult, internal_error_response, require_auth,
            require_ownership, require_user_ownership, track_auth_event, validate_id_param,
            validate_uuid_param, validation_error_response,
        },
        setup::{
            dev_fallback_allowed, non_prod_default_model, setup_api_analytics_default,
            setup_emails_mailgun_or_capture, setup_service_payment,
        },
    };

    // 1. Recording logger + analytics + stub Stripe payment provider.
    #[derive(Default)]
    struct RecordedLogs(Mutex<Vec<(Level, String)>>);
    impl Logger for RecordedLogs {
        fn emit(&self, entry: Entry<'_>) {
            self.0
                .lock()
                .unwrap()
                .push((entry.level, entry.message.to_owned()));
        }
    }

    #[derive(Default)]
    struct RecordedAnalytics(Mutex<Vec<(String, Option<String>)>>);
    #[async_trait]
    impl Analytics for RecordedAnalytics {
        async fn identify(&self, _user: User) -> Result<(), AnalyticsError> {
            Ok(())
        }
        async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
            let method = event
                .properties
                .as_ref()
                .and_then(|p| p.get("method"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            self.0.lock().unwrap().push((event.name, method));
            Ok(())
        }
        async fn page(&self, _page: PageView) -> Result<(), AnalyticsError> {
            Ok(())
        }
    }

    struct StubStripe {
        mode: Mutex<String>,
    }
    #[async_trait]
    impl BillingCheckout for StubStripe {
        async fn checkout(
            &self,
            _user: Uuid,
            product: &str,
        ) -> Result<SubscriptionChange, PaymentError> {
            let mode = self.mode.lock().unwrap().clone();
            match mode.as_str() {
                "url" => Ok(SubscriptionChange::Checkout {
                    url: format!("https://checkout.stripe.test/{product}"),
                }),
                "updated" => Ok(SubscriptionChange::Updated {
                    subscription: Some(UpdatedSubscription {
                        expires_at: Some("2027-01-01T00:00:00Z".into()),
                        auto_renews: Some(true),
                    }),
                }),
                _ => Ok(SubscriptionChange::Unchanged),
            }
        }
    }
    #[async_trait]
    impl BillingCancellation for StubStripe {
        async fn cancel(&self, _user: Uuid) -> Result<bool, PaymentError> {
            Ok(self.mode.lock().unwrap().as_str() != "no-sub")
        }
    }
    #[async_trait]
    impl PaymentProvider for StubStripe {
        fn provider_name(&self) -> &'static str {
            "stripe"
        }
        fn billing(&self) -> BillingOperations<'_> {
            BillingOperations {
                checkout: Some(self),
                cancellation: Some(self),
                portal: None,
            }
        }
    }

    struct DummyMailgun;
    impl EmailTransport for DummyMailgun {
        fn send_mail(&self, _message: Message) -> SendFuture<'_> {
            Box::pin(async {
                Ok(SendResult {
                    message_id: Some("mailgun-live".into()),
                    accepted: vec![],
                    rejected: vec![],
                    response: None,
                })
            })
        }
    }

    // 2. Development vs production fallback rules and non_prod_default_model.
    let dev_cfg = Settings(Values::new());
    let prod_cfg = Settings(Values::from([(
        "NODE_ENV".into(),
        SecretValue::new("production"),
    )]));
    let override_cfg = Settings(Values::from([(
        "OPENAI_TEXT_MODEL".into(),
        SecretValue::new("gpt-custom"),
    )]));
    assert!(dev_fallback_allowed(&dev_cfg));
    assert!(!dev_fallback_allowed(&prod_cfg));
    assert_eq!(
        non_prod_default_model(&dev_cfg, "OPENAI_TEXT_MODEL", "gpt-4o-mini").as_deref(),
        Some("gpt-4o-mini")
    );
    assert_eq!(
        non_prod_default_model(&override_cfg, "OPENAI_TEXT_MODEL", "gpt-4o-mini").as_deref(),
        Some("gpt-custom")
    );
    assert_eq!(
        non_prod_default_model(&prod_cfg, "OPENAI_TEXT_MODEL", "gpt-4o-mini"),
        None
    );

    let dev_bonds = Arc::new(Registry::default());
    let dev_logs = Arc::new(RecordedLogs::default());
    dev_bonds.bond(LOGGER, dev_logs.clone());
    assert!(
        setup_emails_mailgun_or_capture(&dev_bonds, &dev_cfg, Arc::new(DummyMailgun)).is_some()
    );
    assert!(dev_logs.0.lock().unwrap().iter().any(|(level, msg)| {
        *level == Level::Info && msg.contains("@molecule/api-emails-capture")
    }));

    // Production NEVER swaps Mailgun to capture even when MAILGUN_* env is missing.
    let prod_bonds = Arc::new(Registry::default());
    assert!(
        setup_emails_mailgun_or_capture(&prod_bonds, &prod_cfg, Arc::new(DummyMailgun)).is_none()
    );
    let sent = prod_bonds
        .require(EMAILS)
        .unwrap()
        .send_mail(
            serde_json::from_value(json!({
                "from": "a@example.test",
                "to": "b@example.test",
                "subject": "hi",
                "text": "hello"
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sent.message_id.as_deref(), Some("mailgun-live"));

    // No-op default analytics succeeds without error.
    setup_api_analytics_default(&dev_bonds);
    dev_bonds
        .require(ANALYTICS)
        .unwrap()
        .track(Event {
            name: "ping".into(),
            ..Event::default()
        })
        .await
        .unwrap();

    // 3. Schema validators + ownership guards (404 on missing OR non-owner, never 403) + response helpers.
    assert!(validate_id_param("abc"));
    assert!(!validate_id_param(""));
    assert!(validate_uuid_param("11111111-1111-1111-1111-111111111111"));
    assert!(!validate_uuid_param("not-a-uuid"));

    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    db.query(
        "CREATE TABLE projects (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL)",
        &[],
    )
    .await
    .unwrap();
    db.query(
        "CREATE TABLE notes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL)",
        &[],
    )
    .await
    .unwrap();
    db.query(
        "INSERT INTO projects (id, owner_id) VALUES ('p1', 'u1')",
        &[],
    )
    .await
    .unwrap();
    db.query("INSERT INTO notes (id, user_id) VALUES ('n1', 'u1')", &[])
        .await
        .unwrap();

    assert!(
        require_ownership(db.clone(), "projects", Parameter::Text("p1"), "u1")
            .await
            .unwrap()
            .is_ok()
    );
    assert_eq!(
        require_ownership(db.clone(), "projects", Parameter::Text("p1"), "u2")
            .await
            .unwrap()
            .status_if_denied(),
        Some(StatusCode::NOT_FOUND)
    );
    assert_eq!(
        require_ownership(db.clone(), "projects", Parameter::Text("missing"), "u1")
            .await
            .unwrap(),
        AuthzResult::NotFound
    );
    assert!(
        require_user_ownership(db.clone(), "notes", Parameter::Text("n1"), "u1")
            .await
            .unwrap()
            .is_ok()
    );
    assert_eq!(
        require_user_ownership(db.clone(), "notes", Parameter::Text("n1"), "u2")
            .await
            .unwrap(),
        AuthzResult::NotFound
    );

    let val_resp = validation_error_response(&dev_bonds, r#"[{"path":"email"}]"#);
    assert_eq!(val_resp.status(), StatusCode::BAD_REQUEST);
    let val_body: Value =
        serde_json::from_slice(&to_bytes(val_resp.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(
        val_body,
        json!({"error": "Validation failed", "issues": [{"path": "email"}]})
    );
    let int_resp = internal_error_response(&dev_bonds, Some("db down"));
    assert_eq!(int_resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert!(
        dev_logs
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|(level, msg)| *level == Level::Error && msg == "db down")
    );

    // 4. Billing router: plan registration at construction + missing planKeys warning + checkout/cancel/status/tiers + auth/track middleware.
    let app = App::new(options(Profile::Standard, Some(db.clone()))).unwrap();
    let bonds = app.bonds();
    let logs = Arc::new(RecordedLogs::default());
    let analytics = Arc::new(RecordedAnalytics::default());
    bonds.bond(LOGGER, logs.clone());
    bonds.bond(ANALYTICS, analytics.clone());
    setup_service_payment(&bonds, db.clone()).await.unwrap();
    let auth = app.auth(AuthConfig::default()).await.unwrap();

    // Sign up a real user to get a valid JWT.
    let signup = auth
        .router()
        .oneshot(
            Request::post("/users")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({"username": "billing-user", "password": Uuid::new_v4().to_string()})
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(signup.status(), StatusCode::CREATED);
    let signup_json: Value =
        serde_json::from_slice(&to_bytes(signup.into_body(), 16 * 1024).await.unwrap()).unwrap();
    let token = signup_json["accessToken"].as_str().unwrap().to_owned();

    let tiers_list = vec![
        PricingTier {
            key: "free".into(),
            name: Some("Free".into()),
            prices: vec![PricingPrice {
                stripe_price_id: None,
                period: Some("month".into()),
                price: Some("$0".into()),
            }],
        },
        PricingTier {
            key: "pro".into(),
            name: Some("Pro".into()),
            prices: vec![
                PricingPrice {
                    stripe_price_id: Some("price_pro_m".into()),
                    period: Some("month".into()),
                    price: Some("$12".into()),
                },
                PricingPrice {
                    stripe_price_id: Some("price_pro_y".into()),
                    period: Some("year".into()),
                    price: Some("$120".into()),
                },
            ],
        },
        PricingTier {
            key: "orphan".into(),
            name: Some("Orphan".into()),
            prices: vec![PricingPrice {
                stripe_price_id: Some("price_orphan_m".into()),
                period: Some("month".into()),
                price: Some("$99".into()),
            }],
        },
    ];
    let plan_keys = BTreeMap::from([
        ("free".into(), "free".into()),
        ("proMonthly".into(), "stripeMonthly".into()),
        ("proYearly".into(), "stripeYearly".into()),
    ]);
    let billing = billing_router(
        auth.clone(),
        bonds.clone(),
        BillingOptions {
            get_pricing_tiers: Arc::new(move || tiers_list.clone()),
            plan_keys,
            free_plan_key: "free".into(),
            resolve_tier: Arc::new(|_uid| {
                Box::pin(async {
                    EffectiveTier {
                        plan_key: "stripeMonthly".into(),
                        category: "pro".into(),
                        name: "Pro".into(),
                        limits_json: r#"{"seats":10}"#.into(),
                    }
                })
            }),
        },
    );

    // Plans registered into PLANS at construction; orphan tier warned loudly.
    let plans = bonds.require(PLANS).unwrap();
    assert!(plans.find("stripeMonthly").is_some());
    assert!(plans.find("stripeYearly").is_some());
    assert!(plans.find("free").is_none());
    assert!(
        logs.0
            .lock()
            .unwrap()
            .iter()
            .any(|(lvl, msg)| *lvl == Level::Warn && msg.contains("orphanMonthly"))
    );

    // Public GET /tiers works without auth.
    let tiers_res = billing
        .clone()
        .oneshot(Request::get("/tiers").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(tiers_res.status(), StatusCode::OK);
    let tiers_json: Value =
        serde_json::from_slice(&to_bytes(tiers_res.into_body(), 16 * 1024).await.unwrap()).unwrap();
    assert_eq!(tiers_json["data"].as_array().unwrap().len(), 3);

    // Unauthenticated /status returns 401; authenticated returns tier with isFree: false.
    assert_eq!(
        billing
            .clone()
            .oneshot(Request::get("/status").body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let status_res = billing
        .clone()
        .oneshot(
            Request::get("/status")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(status_res.status(), StatusCode::OK);
    let status_json: Value =
        serde_json::from_slice(&to_bytes(status_res.into_body(), 8192).await.unwrap()).unwrap();
    assert_eq!(
        status_json,
        json!({"planKey": "stripeMonthly", "category": "pro", "name": "Pro", "limits": {"seats": 10}, "isFree": false})
    );

    // Unknown priceId returns 400; missing Stripe provider returns 503.
    let bad_price = billing
        .clone()
        .oneshot(
            Request::post("/checkout")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"priceId":"price_bogus"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_price.status(), StatusCode::BAD_REQUEST);

    let no_provider = billing
        .clone()
        .oneshot(
            Request::post("/checkout")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"priceId":"price_pro_m"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(no_provider.status(), StatusCode::SERVICE_UNAVAILABLE);

    // Bond Stripe provider -> checkout returns checkoutUrl, updated mode returns updated+subscription, cancel works!
    let stripe = Arc::new(StubStripe {
        mode: Mutex::new("url".into()),
    });
    bonds.bond_named(PAYMENTS, "stripe", stripe.clone());
    let ok_checkout = billing
        .clone()
        .oneshot(
            Request::post("/checkout")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"priceId":"price_pro_m"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok_checkout.status(), StatusCode::OK);
    let ok_checkout_json: Value =
        serde_json::from_slice(&to_bytes(ok_checkout.into_body(), 8192).await.unwrap()).unwrap();
    assert_eq!(
        ok_checkout_json,
        json!({"checkoutUrl": "https://checkout.stripe.test/price_pro_m"})
    );

    *stripe.mode.lock().unwrap() = "updated".into();
    let updated_checkout = billing
        .clone()
        .oneshot(
            Request::post("/checkout")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"priceId":"price_pro_y"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    let updated_json: Value =
        serde_json::from_slice(&to_bytes(updated_checkout.into_body(), 8192).await.unwrap())
            .unwrap();
    assert_eq!(updated_json["updated"], true);
    assert_eq!(updated_json["subscription"]["autoRenews"], true);

    *stripe.mode.lock().unwrap() = "unchanged".into();
    assert_eq!(
        billing
            .clone()
            .oneshot(
                Request::post("/checkout")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"priceId":"price_pro_m"}"#))
                    .unwrap(),
            )
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_GATEWAY
    );

    *stripe.mode.lock().unwrap() = "cancel-ok".into();
    let canceled = billing
        .clone()
        .oneshot(
            Request::post("/cancel")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(canceled.status(), StatusCode::OK);
    let canceled_json: Value =
        serde_json::from_slice(&to_bytes(canceled.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(canceled_json, json!({"canceled": true}));

    *stripe.mode.lock().unwrap() = "no-sub".into();
    assert_eq!(
        billing
            .oneshot(
                Request::post("/cancel")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // 5. require_auth + track_auth_event middleware emit analytics on 2xx and warn on 4xx.
    analytics.0.lock().unwrap().clear();
    let protected = Router::new()
        .route("/private", get(|| async { StatusCode::OK }))
        .route_layer(middleware::from_fn_with_state(
            (auth, bonds.clone()),
            require_auth,
        ))
        .route_layer(middleware::from_fn_with_state(
            AuthEventTracker {
                bonds: bonds.clone(),
                event_name: "user.private",
            },
            track_auth_event,
        ));
    assert_eq!(
        protected
            .clone()
            .oneshot(Request::get("/private").body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        protected
            .oneshot(
                Request::get("/private")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        *analytics.0.lock().unwrap(),
        vec![("user.private".to_owned(), Some("GET".to_owned()))]
    );
    assert!(
        logs.0
            .lock()
            .unwrap()
            .iter()
            .any(|(lvl, msg)| *lvl == Level::Warn && msg.contains("[auth] user.private failed"))
    );
}

#[tokio::test]
async fn express_defaults_setup_helpers_handlers_and_directory_migrator_contract() {
    use std::{collections::BTreeMap, num::NonZero};

    use molecule_api::{
        ai::{AI, AiProvider, Chat, ChatStream},
        cache::{CACHE, Cache, CacheFuture, Options as CacheOptions},
        database::migration::{
            MIGRATOR, MigrationFuture, MigrationPlan, MigrationSummary, Migrator,
        },
        geolocation::{GEOLOCATION, GeoResult, GeolocationProvider, LatLng},
        http::HttpError,
        payments::{PAYMENTS, PaymentProvider},
        push::{
            Notification, PUSH, PushError, PushProvider, SendOptions, SendResult,
            Subscription as PushSubscription, VapidConfig, VapidKeys,
        },
        queue::{QUEUE, Queue, QueueError, QueueFuture, QueueName, QueueProvider},
        search::{
            BulkIndexResult, Document, IndexDocument, IndexSchema, SEARCH, SearchError,
            SearchProvider, SearchQuery, SearchResult, SuggestOptions, Suggestion,
        },
        uploads::{FileStream, UPLOADS, Upload, UploadError, UploadProvider, UploadedFile},
    };
    use molecule_api_auth::ResourceUser;
    use molecule_api_runtime_defaults::{
        handlers::{
            ValidationIssue, get_param_id, get_user_id, require_user, validate_id_param_checked,
            validate_uuid_param_checked, validation_error_issues_response,
        },
        migrate::create_migrator,
        setup::{
            setup_cache_redis_or_memory, setup_database, setup_error_tracking_sentry_or_console,
            setup_geolocation_mapbox_or_nominatim, setup_jwt_jsonwebtoken,
            setup_middleware_body_parser_express, setup_middleware_cookie_parser_express,
            setup_middleware_cors_express, setup_named_ai_provider, setup_password_scrypt,
            setup_payments_provider, setup_payments_stripe_or_capture,
            setup_push_web_push_or_capture, setup_queue_redis_or_memory,
            setup_search_meilisearch_or_fallback, setup_service_device,
            setup_uploads_s3_or_filesystem,
        },
    };

    struct TaggedPayment(&'static str);
    #[async_trait]
    impl PaymentProvider for TaggedPayment {
        fn provider_name(&self) -> &'static str {
            self.0
        }
    }

    struct TaggedSearch(&'static str);
    #[async_trait]
    impl SearchProvider for TaggedSearch {
        async fn create_index(&self, _: &str, _: Option<&IndexSchema>) -> Result<(), SearchError> {
            Ok(())
        }
        async fn delete_index(&self, _: &str) -> Result<(), SearchError> {
            Ok(())
        }
        async fn index(&self, _: &str, _: &str, _: &Document) -> Result<(), SearchError> {
            Ok(())
        }
        async fn bulk_index(
            &self,
            _: &str,
            _: &[IndexDocument],
        ) -> Result<BulkIndexResult, SearchError> {
            Ok(BulkIndexResult {
                indexed: 0,
                failed: 0,
                errors: BTreeMap::new(),
            })
        }
        async fn search(&self, _: &str, _: &SearchQuery) -> Result<SearchResult, SearchError> {
            Ok(SearchResult {
                hits: Vec::new(),
                total: 0,
                page: NonZero::new(1).unwrap(),
                per_page: 10,
                processing_time_ms: 0,
                facets: Some(BTreeMap::new()),
            })
        }
        async fn delete(&self, _: &str, _: &str) -> Result<(), SearchError> {
            Ok(())
        }
        async fn suggest(
            &self,
            _: &str,
            _: &str,
            _: &SuggestOptions,
        ) -> Result<Vec<Suggestion>, SearchError> {
            Ok(vec![Suggestion {
                text: self.0.to_owned(),
                score: 1.0,
                highlighted: None,
            }])
        }
        async fn get_document(&self, _: &str, _: &str) -> Result<Option<Document>, SearchError> {
            Ok(None)
        }
    }

    struct TaggedUpload;
    #[async_trait]
    impl UploadProvider for TaggedUpload {
        async fn upload(&self, _: Upload) -> Result<UploadedFile, UploadError> {
            Err(UploadError::Unavailable)
        }
        async fn get_file(&self, _: &str) -> Result<Option<FileStream>, UploadError> {
            Ok(None)
        }
        async fn delete_file(&self, _: &str) -> Result<(), UploadError> {
            Ok(())
        }
        async fn ping(&self) -> Result<(), UploadError> {
            Ok(())
        }
    }

    struct TaggedPush(&'static str);
    #[async_trait]
    impl PushProvider for TaggedPush {
        fn configure(&self, _: Option<VapidConfig>) -> Result<(), PushError> {
            Ok(())
        }
        fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError> {
            Ok(VapidKeys {
                public_key: self.0.to_owned(),
                private_key: "priv".to_owned(),
            })
        }
        fn public_key(&self) -> Option<String> {
            Some(self.0.to_owned())
        }
        async fn send(
            &self,
            _: &PushSubscription,
            _: &Notification,
            _: Option<&SendOptions>,
        ) -> Result<SendResult, PushError> {
            Ok(SendResult {
                status_code: 201,
                body: self.0.to_owned(),
                headers: BTreeMap::new(),
            })
        }
    }

    struct TaggedGeo(&'static str);
    #[async_trait]
    impl GeolocationProvider for TaggedGeo {
        async fn geocode(&self, _: &str) -> Result<Vec<GeoResult>, HttpError> {
            Ok(vec![GeoResult {
                formatted_address: self.0.to_owned(),
                location: LatLng { lat: 0.0, lng: 0.0 },
                components: Default::default(),
                place_id: None,
                bounds: None,
            }])
        }
        async fn reverse_geocode(&self, _: LatLng) -> Result<Vec<GeoResult>, HttpError> {
            Ok(Vec::new())
        }
    }

    struct TaggedCache(&'static str);
    impl Cache for TaggedCache {
        fn get<'a>(&'a self, _: &'a str) -> CacheFuture<'a, Option<Value>> {
            let tag = self.0;
            Box::pin(async move { Ok(Some(Value::String(tag.to_owned()))) })
        }
        fn set<'a>(&'a self, _: &'a str, _: Value, _: CacheOptions) -> CacheFuture<'a, ()> {
            Box::pin(async { Ok(()) })
        }
        fn delete<'a>(&'a self, _: &'a str) -> CacheFuture<'a, bool> {
            Box::pin(async { Ok(false) })
        }
        fn invalidate_tag<'a>(&'a self, _: &'a str) -> CacheFuture<'a, ()> {
            Box::pin(async { Ok(()) })
        }
        fn clear(&self) -> CacheFuture<'_, ()> {
            Box::pin(async { Ok(()) })
        }
        fn ping(&self) -> CacheFuture<'_, ()> {
            Box::pin(async { Ok(()) })
        }
    }

    struct TaggedQueue(&'static str);
    impl QueueProvider for TaggedQueue {
        fn queue(&self, _: QueueName) -> QueueFuture<'_, Arc<dyn Queue>> {
            Box::pin(async { Err(QueueError::UnsupportedOption) })
        }
        fn list_queues(&self) -> QueueFuture<'_, Vec<QueueName>> {
            let name = QueueName::new(self.0).unwrap();
            Box::pin(async move { Ok(vec![name]) })
        }
    }

    struct TaggedAi(&'static str);
    impl AiProvider for TaggedAi {
        fn name(&self) -> &str {
            self.0
        }
        fn chat(&self, _: Chat) -> ChatStream<'_> {
            unreachable!("chat is not invoked by bond registration contract")
        }
    }

    #[derive(Default)]
    struct RecordingMigrator(Mutex<Vec<(Option<String>, Vec<String>)>>);
    impl Migrator for RecordingMigrator {
        fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
            let ns = plan.namespace().map(str::to_owned);
            let names: Vec<String> = plan
                .entries()
                .iter()
                .map(|entry| entry.file.clone())
                .collect();
            self.0.lock().unwrap().push((ns, names.clone()));
            Box::pin(async move {
                Ok(MigrationSummary {
                    applied: names,
                    skipped: Vec::new(),
                    warnings: Vec::new(),
                })
            })
        }
    }

    // 1. Handler helpers: get_user_id, require_user, get_param_id, checked param schemas,
    //    validation_error_issues_response.
    let bonds = Arc::new(Registry::default());
    let unauth_req = Request::get("/items").body(Body::empty()).unwrap();
    assert_eq!(get_user_id(&unauth_req), None);
    let err_res = require_user(&unauth_req, &bonds).unwrap_err();
    assert_eq!(err_res.status(), StatusCode::UNAUTHORIZED);

    let uid = Uuid::new_v4();
    let mut auth_req = Request::get("/items").body(Body::empty()).unwrap();
    auth_req.extensions_mut().insert(ResourceUser(uid));
    assert_eq!(get_user_id(&auth_req), Some(uid.to_string()));
    assert_eq!(require_user(&auth_req, &bonds).unwrap(), uid.to_string());

    let params = BTreeMap::from([
        ("id".to_owned(), "row-1".to_owned()),
        ("projectId".to_owned(), "proj-9".to_owned()),
        ("empty".to_owned(), String::new()),
    ]);
    assert_eq!(get_param_id(&params, None), Some("row-1"));
    assert_eq!(get_param_id(&params, Some("projectId")), Some("proj-9"));
    assert_eq!(get_param_id(&params, Some("empty")), None);
    assert_eq!(get_param_id(&params, Some("missing")), None);

    assert_eq!(validate_id_param_checked("abc").unwrap(), "abc");
    assert_eq!(
        validate_id_param_checked("").unwrap_err(),
        vec![ValidationIssue {
            field: "id".to_owned(),
            code: "too_small".to_owned(),
            message: "Too small: expected string to have >=1 characters".to_owned(),
        }]
    );
    let valid_uuid = uid.to_string();
    assert_eq!(
        validate_uuid_param_checked(&valid_uuid).unwrap(),
        valid_uuid.as_str()
    );
    let bad_uuid_issues = validate_uuid_param_checked("not-a-uuid").unwrap_err();
    let val_res = validation_error_issues_response(&bonds, &bad_uuid_issues);
    assert_eq!(val_res.status(), StatusCode::BAD_REQUEST);
    let val_json: Value =
        serde_json::from_slice(&to_bytes(val_res.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(
        val_json,
        json!({
            "error": "Validation failed",
            "issues": [{"path": ["id"], "code": "invalid_format", "message": "Invalid UUID"}]
        })
    );

    // 2. DirectoryMigrator: errors cleanly without MIGRATOR bond, executes multi-dir lexical SQL,
    //    and treats missing extra dirs as empty.
    let scratch = std::env::temp_dir().join(format!("mol-rt-migrate-{}", Uuid::new_v4()));
    let dir_a = scratch.join("01-core");
    let dir_b = scratch.join("02-extra");
    let dir_missing = scratch.join("03-absent");
    std::fs::create_dir_all(&dir_a).unwrap();
    std::fs::create_dir_all(&dir_b).unwrap();
    std::fs::write(dir_a.join("002_second.sql"), "SELECT 2;").unwrap();
    std::fs::write(dir_a.join("001_first.sql"), "SELECT 1;").unwrap();
    std::fs::write(dir_b.join("010_addon.sql"), "SELECT 10;").unwrap();

    let runner = create_migrator(bonds.clone(), &dir_a, [dir_missing.clone(), dir_b.clone()])
        .with_namespace("app");
    assert_eq!(runner.directories().len(), 3);
    assert!(runner.run().await.is_err());

    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let migrator = Arc::new(RecordingMigrator::default());
    setup_database(&bonds, db.clone(), Some(migrator.clone()));
    assert!(bonds.get(DATABASE).is_some());
    assert!(bonds.get(MIGRATOR).is_some());

    let summary = runner.run().await.unwrap();
    assert_eq!(
        summary.applied,
        vec![
            "001_first.sql".to_owned(),
            "002_second.sql".to_owned(),
            "010_addon.sql".to_owned()
        ]
    );
    let recorded = migrator.0.lock().unwrap().clone();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[0].0.as_deref(), Some("app"));
    assert_eq!(recorded[1].0.as_deref(), Some("app"));
    let _ = std::fs::remove_dir_all(&scratch);

    // 3. Individual setup helpers: JWT, scrypt, body/cookie/CORS middleware, device service,
    //    named payment rail, named AI provider.
    let key_pair = RsaKeyPair::generate().unwrap();
    let mut cfg_values = Values::new();
    cfg_values.insert(
        "JWT_PRIVATE_KEY".into(),
        SecretValue::new(key_pair.private_pem().to_owned()),
    );
    cfg_values.insert(
        "JWT_PUBLIC_KEY".into(),
        SecretValue::new(key_pair.public_pem().to_owned()),
    );
    cfg_values.insert("SESSION_SECRET".into(), SecretValue::new("s".repeat(40)));
    cfg_values.insert(
        "CORS_ORIGIN".into(),
        SecretValue::new("https://app.example.test"),
    );
    let dev_cfg = Settings(cfg_values);

    setup_jwt_jsonwebtoken(&bonds, &dev_cfg, Profile::Standard).unwrap();
    assert!(bonds.get(JWT).is_some());

    setup_password_scrypt(&bonds);
    let pw = bonds.require(PASSWORD).unwrap();
    let hashed = pw.hash("example-passphrase", None).await.unwrap();
    assert!(pw.compare("example-passphrase", &hashed).await.unwrap());

    setup_middleware_body_parser_express(&bonds, Profile::Standard);
    assert!(bonds.get(BODY_PARSER).is_some());
    assert!(bonds.get(JSON_PARSER_FACTORY).is_some());
    assert!(bonds.get(UPLOAD_PARSER_FACTORY).is_some());
    setup_middleware_body_parser_express(&bonds, Profile::Portable);
    assert!(bonds.get(BODY_PARSER).is_some());

    setup_middleware_cookie_parser_express(&bonds, &dev_cfg).unwrap();
    assert!(bonds.get(COOKIE_PARSER).is_some());
    assert!(bonds.get(COOKIE_PARSER_FACTORY).is_some());

    setup_middleware_cors_express(&bonds, &dev_cfg);
    assert!(bonds.get(CORS).is_some());
    assert!(bonds.get(CORS_FACTORY).is_some());

    let app = App::new(options(Profile::Standard, Some(db.clone()))).unwrap();
    let auth = app.auth(AuthConfig::default()).await.unwrap();
    setup_service_device(&bonds, &auth);
    assert!(bonds.get(DEVICE).is_some());

    setup_payments_provider(&bonds, "custom-rail", Arc::new(TaggedPayment("custom")));
    assert_eq!(
        bonds
            .get_named(PAYMENTS, "custom-rail")
            .unwrap()
            .provider_name(),
        "custom"
    );

    setup_named_ai_provider(&bonds, "openai", Arc::new(TaggedAi("openai")), true);
    assert_eq!(bonds.get_named(AI, "openai").unwrap().name(), "openai");
    assert_eq!(bonds.get(AI).unwrap().name(), "openai");

    // 4. Dev-fallback vs configured vs production-strict setup helpers.
    let mut prod_values = Values::new();
    prod_values.insert("NODE_ENV".into(), SecretValue::new("production"));
    let prod_cfg = Settings(prod_values);

    let mut full_values = Values::new();
    full_values.insert(
        "STRIPE_SECRET_KEY".into(),
        SecretValue::new("stripe-key-configured"),
    );
    full_values.insert(
        "MEILISEARCH_URL".into(),
        SecretValue::new("http://127.0.0.1:7700"),
    );
    full_values.insert("AWS_ACCESS_KEY_ID".into(), SecretValue::new("id"));
    full_values.insert("AWS_SECRET_ACCESS_KEY".into(), SecretValue::new("sec"));
    full_values.insert("AWS_S3_BUCKET".into(), SecretValue::new("bkt"));
    full_values.insert("VAPID_PUBLIC_KEY".into(), SecretValue::new("pub"));
    full_values.insert("VAPID_PRIVATE_KEY".into(), SecretValue::new("prv"));
    full_values.insert("MAPBOX_ACCESS_TOKEN".into(), SecretValue::new("tok"));
    full_values.insert(
        "REDIS_URL".into(),
        SecretValue::new("redis://127.0.0.1:6379"),
    );
    full_values.insert(
        "SENTRY_DSN".into(),
        SecretValue::new("https://sentry.example.test/1"),
    );
    let full_cfg = Settings(full_values);

    assert!(setup_payments_stripe_or_capture(
        &bonds,
        &dev_cfg,
        || Arc::new(TaggedPayment("stripe")),
        || Arc::new(TaggedPayment("capture")),
    ));
    assert_eq!(
        bonds.get_named(PAYMENTS, "stripe").unwrap().provider_name(),
        "capture"
    );
    assert!(!setup_payments_stripe_or_capture(
        &bonds,
        &full_cfg,
        || Arc::new(TaggedPayment("stripe")),
        || Arc::new(TaggedPayment("capture")),
    ));
    assert_eq!(
        bonds.get_named(PAYMENTS, "stripe").unwrap().provider_name(),
        "stripe"
    );
    assert!(!setup_payments_stripe_or_capture(
        &bonds,
        &prod_cfg,
        || Arc::new(TaggedPayment("stripe")),
        || Arc::new(TaggedPayment("capture")),
    ));
    assert_eq!(
        bonds.get_named(PAYMENTS, "stripe").unwrap().provider_name(),
        "stripe"
    );

    assert!(setup_search_meilisearch_or_fallback(
        &bonds,
        &dev_cfg,
        || Arc::new(TaggedSearch("meili")),
        || Arc::new(TaggedSearch("postgres")),
    ));
    assert_eq!(
        bonds
            .require(SEARCH)
            .unwrap()
            .suggest("idx", "q", &SuggestOptions::default())
            .await
            .unwrap()[0]
            .text,
        "postgres"
    );
    assert!(!setup_search_meilisearch_or_fallback(
        &bonds,
        &prod_cfg,
        || Arc::new(TaggedSearch("meili")),
        || Arc::new(TaggedSearch("postgres")),
    ));
    assert_eq!(
        bonds
            .require(SEARCH)
            .unwrap()
            .suggest("idx", "q", &SuggestOptions::default())
            .await
            .unwrap()[0]
            .text,
        "meili"
    );

    assert!(setup_uploads_s3_or_filesystem(
        &bonds,
        &dev_cfg,
        || Arc::new(TaggedUpload),
        || Arc::new(TaggedUpload),
    ));
    assert!(!setup_uploads_s3_or_filesystem(
        &bonds,
        &full_cfg,
        || Arc::new(TaggedUpload),
        || Arc::new(TaggedUpload),
    ));
    assert!(bonds.get(UPLOADS).is_some());

    assert!(setup_push_web_push_or_capture(
        &bonds,
        &dev_cfg,
        || Arc::new(TaggedPush("web-push")),
        || Arc::new(TaggedPush("capture")),
    ));
    assert_eq!(
        bonds.require(PUSH).unwrap().public_key().as_deref(),
        Some("capture")
    );
    assert!(!setup_push_web_push_or_capture(
        &bonds,
        &full_cfg,
        || Arc::new(TaggedPush("web-push")),
        || Arc::new(TaggedPush("capture")),
    ));
    assert_eq!(
        bonds.require(PUSH).unwrap().public_key().as_deref(),
        Some("web-push")
    );

    assert!(setup_geolocation_mapbox_or_nominatim(
        &bonds,
        &dev_cfg,
        || Arc::new(TaggedGeo("mapbox")),
        || Arc::new(TaggedGeo("nominatim")),
    ));
    assert_eq!(
        bonds
            .require(GEOLOCATION)
            .unwrap()
            .geocode("x")
            .await
            .unwrap()[0]
            .formatted_address,
        "nominatim"
    );
    assert!(!setup_geolocation_mapbox_or_nominatim(
        &bonds,
        &prod_cfg,
        || Arc::new(TaggedGeo("mapbox")),
        || Arc::new(TaggedGeo("nominatim")),
    ));
    assert_eq!(
        bonds
            .require(GEOLOCATION)
            .unwrap()
            .geocode("x")
            .await
            .unwrap()[0]
            .formatted_address,
        "mapbox"
    );

    assert!(setup_cache_redis_or_memory(
        &bonds,
        &dev_cfg,
        || Arc::new(TaggedCache("redis")),
        || Arc::new(TaggedCache("memory")),
    ));
    assert_eq!(
        bonds.require(CACHE).unwrap().get("k").await.unwrap(),
        Some(Value::String("memory".to_owned()))
    );
    assert!(!setup_cache_redis_or_memory(
        &bonds,
        &full_cfg,
        || Arc::new(TaggedCache("redis")),
        || Arc::new(TaggedCache("memory")),
    ));
    assert_eq!(
        bonds.require(CACHE).unwrap().get("k").await.unwrap(),
        Some(Value::String("redis".to_owned()))
    );

    assert!(setup_queue_redis_or_memory(
        &bonds,
        &dev_cfg,
        || Arc::new(TaggedQueue("redis")),
        || Arc::new(TaggedQueue("memory")),
    ));
    assert_eq!(
        bonds.require(QUEUE).unwrap().list_queues().await.unwrap()[0].as_str(),
        "memory"
    );
    assert!(!setup_queue_redis_or_memory(
        &bonds,
        &prod_cfg,
        || Arc::new(TaggedQueue("redis")),
        || Arc::new(TaggedQueue("memory")),
    ));
    assert_eq!(
        bonds.require(QUEUE).unwrap().list_queues().await.unwrap()[0].as_str(),
        "redis"
    );

    assert!(setup_error_tracking_sentry_or_console(
        &bonds,
        &dev_cfg,
        || Arc::new(ReportedErrors::default()),
        || Arc::new(ReportedErrors::default()),
    ));
    assert!(!setup_error_tracking_sentry_or_console(
        &bonds,
        &full_cfg,
        || Arc::new(ReportedErrors::default()),
        || Arc::new(ReportedErrors::default()),
    ));
    assert!(bonds.get(ERROR_TRACKING).is_some());
}
