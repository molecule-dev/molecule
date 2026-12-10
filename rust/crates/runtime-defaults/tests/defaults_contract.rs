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
