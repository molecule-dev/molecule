use std::net::SocketAddr;
use std::num::{NonZeroU16, NonZeroU32, NonZeroUsize};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use axum::middleware::from_fn_with_state;
use axum::routing::get;
use axum::{Json, Router};
use molecule_api::bond::Registry;
use molecule_api::i18n::{I18N, TranslateOptions, Translator, Values};
use molecule_api::logger::{Entry, LOGGER, Logger};
use molecule_api::rate_limit::{
    BondedRateLimiter, Decision, Limit, Limiter, Options, Override, RATE_LIMIT,
    RateLimitAccessError, RateLimitError, Throttle, throttle,
};
use molecule_api::secrets::SecretValue;
use molecule_api_rate_limit::{FailMode, Memory, Redis, RedisOptions};
use redis::AsyncCommands;
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tower::ServiceExt;
use uuid::Uuid;

fn limits(window_ms: u32, max: u32) -> Options {
    Options {
        limit: Limit {
            window_ms: NonZeroU32::new(window_ms).unwrap(),
            max,
        },
        key_prefix: "rust-fixture".to_owned(),
    }
}

async fn consume(
    limiter: &dyn Limiter,
    key: &str,
    cost: u32,
) -> molecule_api::rate_limit::Decision {
    limiter
        .consume(key, NonZeroU32::new(cost).unwrap(), Override::default())
        .await
        .unwrap()
}

struct LimiterTranslator;

#[derive(Default)]
struct LogRecords(Mutex<Vec<Value>>);

impl Logger for LogRecords {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .unwrap()
            .push(serde_json::to_value(entry).unwrap());
    }
}

impl Translator for LimiterTranslator {
    fn translate(&self, key: &str, _: Option<&Values>, options: TranslateOptions<'_>) -> String {
        match key {
            "rateLimit.error.noProvider" => "Fournisseur de limite absent".into(),
            "rateLimit.error.tooManyRequests" => "Réessayez dans un instant".into(),
            _ => options.default_value.unwrap_or(key).into(),
        }
    }
}

#[tokio::test]
async fn core_rate_limiter_dispatches_through_the_current_bond_and_scopes_route_limits() {
    let registry = Arc::new(Registry::default());
    registry.bond(I18N, Arc::new(LimiterTranslator));
    let access = BondedRateLimiter::new(&registry);
    let bucket = "rust-access";
    assert!(!access.has_provider());
    let missing = access.check(bucket).await.unwrap_err();
    assert!(matches!(
        &missing,
        RateLimitAccessError::MissingProvider { .. }
    ));
    assert_eq!(missing.to_string(), "Fournisseur de limite absent");
    registry.bond(RATE_LIMIT, Arc::new(Memory::new(limits(60_000, 5))));
    assert!(access.has_provider());
    let override_limit = Override {
        max: Some(2),
        ..Override::default()
    };
    let used = access.consume(bucket, None, override_limit).await.unwrap();
    assert_eq!(used.remaining, 1);
    assert_eq!(access.remaining(bucket).await.unwrap(), 4);
    access.refund(bucket, None).await.unwrap();
    assert_eq!(access.remaining(bucket).await.unwrap(), 5);
    access
        .consume(bucket, NonZeroU32::new(3), Override::default())
        .await
        .unwrap();
    access.reset(bucket).await.unwrap();
    assert_eq!(access.check(bucket).await.unwrap().remaining, 5);
    access.configure(limits(60_000, 1)).unwrap();

    let app = Router::new()
        .route("/first", get(|| async { "first" }))
        .layer(from_fn_with_state(
            Throttle::by_client_ip(registry.clone()).with_prefix("rust-first"),
            throttle,
        ))
        .merge(
            Router::new()
                .route("/second", get(|| async { "second" }))
                .layer(from_fn_with_state(
                    Throttle::by_client_ip(registry.clone()).with_prefix("rust-second"),
                    throttle,
                )),
        );
    assert_eq!(request(&app, "/first").await.status(), StatusCode::OK);
    let denied = request(&app, "/first").await;
    assert_eq!(denied.status(), StatusCode::TOO_MANY_REQUESTS);
    let body = to_bytes(denied.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"error":"Réessayez dans un instant"})
    );
    assert_eq!(request(&app, "/second").await.status(), StatusCode::OK);
    registry.bond(RATE_LIMIT, Arc::new(Memory::new(limits(60_000, 7))));
    assert_eq!(access.remaining(bucket).await.unwrap(), 7);
}

#[tokio::test]
async fn memory_fixed_window_is_atomic_refundable_and_bounded() {
    let limiter = Arc::new(Memory::with_capacity(
        limits(60_000, 3),
        NonZeroUsize::new(2).unwrap(),
    ));
    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..24 {
        let limiter = limiter.clone();
        tasks.spawn(async move { consume(limiter.as_ref(), "rust-first", 1).await.allowed });
    }
    let mut accepted = 0;
    while let Some(result) = tasks.join_next().await {
        accepted += u32::from(result.unwrap());
    }
    assert_eq!(accepted, 3);
    let denied = limiter.check("rust-first").await.unwrap();
    assert!(!denied.allowed);
    assert_eq!(denied.remaining, 0);
    assert!(denied.retry_after.is_some());

    assert!(consume(limiter.as_ref(), "rust-second", 2).await.allowed);
    assert!(!limiter.check("rust-third").await.unwrap().allowed);
    limiter.refund("rust-first", 1).await.unwrap();
    assert_eq!(limiter.remaining("rust-first").await.unwrap(), 1);
    limiter.refund("rust-first", u32::MAX).await.unwrap();
    assert_eq!(limiter.remaining("rust-first").await.unwrap(), 3);
    assert!(consume(limiter.as_ref(), "rust-third", 1).await.allowed);
    assert_eq!(limiter.remaining("rust-second").await.unwrap(), 1);

    limiter.reset("rust-third").await.unwrap();
    let override_decision = limiter
        .consume(
            "rust-third",
            NonZeroU32::new(4).unwrap(),
            Override {
                max: Some(5),
                window_ms: Some(NonZeroU32::new(1_000).unwrap()),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        (override_decision.total, override_decision.remaining),
        (5, 1)
    );
    assert_eq!(limiter.check("rust-third").await.unwrap().total, 3);
    assert!(!consume(limiter.as_ref(), "rust-third", 1).await.allowed);
    limiter.configure(limits(60_000, 0));
    assert!(!consume(limiter.as_ref(), "rust-third", 1).await.allowed);
}

async fn request(app: &Router, path: &str) -> axum::response::Response {
    app.clone()
        .oneshot(
            Request::builder()
                .uri(path)
                .header("x-forwarded-for", "192.0.2.1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
}

#[derive(Default)]
struct ResourceLimitFixture(Mutex<Vec<String>>);

#[async_trait]
impl Limiter for ResourceLimitFixture {
    async fn check(&self, _: &str) -> Result<Decision, RateLimitError> {
        Err(RateLimitError::Unavailable)
    }

    async fn consume(
        &self,
        key: &str,
        cost: NonZeroU32,
        _: Override,
    ) -> Result<Decision, RateLimitError> {
        assert_eq!(cost, NonZeroU32::MIN);
        let mut keys = self.0.lock().unwrap();
        keys.push(key.to_owned());
        match keys.len() {
            4 => Err(RateLimitError::Unavailable),
            count => Ok(Decision {
                allowed: count != 2,
                remaining: 0,
                total: 1,
                reset_at: chrono::DateTime::from_timestamp_millis(5_501).unwrap(),
                retry_after: (count == 2).then_some(3),
            }),
        }
    }

    async fn reset(&self, _: &str) -> Result<(), RateLimitError> {
        Ok(())
    }

    async fn refund(&self, _: &str, _: u32) -> Result<(), RateLimitError> {
        Ok(())
    }

    fn configure(&self, _: Options) {}
}

#[tokio::test]
#[ignore = "requires the pinned published resource route adapter"]
async fn resource_scope_matches_the_published_actor_and_address_throttle() {
    let registry = Arc::new(Registry::default());
    let logs = Arc::new(LogRecords::default());
    registry.bond(LOGGER, logs.clone());
    let provider = Arc::new(ResourceLimitFixture::default());
    let policy =
        Throttle::for_resource_scope(registry.clone(), "rust-resource:upload", |request| {
            request.extensions().get::<Uuid>().copied()
        });
    let app = Router::new()
        .route("/{which}", get(|| async { Json(json!({"ok":true})) }))
        .layer(from_fn_with_state(policy, throttle));
    let mut responses = Vec::new();
    for (index, route) in ["guest", "guest", "guest", "guest", "actor", "guest"]
        .into_iter()
        .enumerate()
    {
        if index == 2 {
            registry.bond(RATE_LIMIT, provider.clone());
        }
        let mut request = Request::get(format!("/{route}"))
            .header("x-forwarded-for", "192.0.2.1")
            .extension(ConnectInfo("127.0.0.1:7890".parse::<SocketAddr>().unwrap()))
            .body(Body::empty())
            .unwrap();
        if route == "actor" {
            request.extensions_mut().insert(Uuid::nil());
        }
        let response = app.clone().oneshot(request).await.unwrap();
        let mut headers = serde_json::Map::new();
        for name in [
            "ratelimit-limit",
            "ratelimit-remaining",
            "ratelimit-reset",
            "retry-after",
        ] {
            if let Some(value) = response.headers().get(name) {
                headers.insert(name.to_owned(), value.to_str().unwrap().into());
            }
        }
        let status = response.status().as_u16();
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
        responses.push(json!({"status":status,"headers":headers,"body":body}));
    }
    let messages = logs.0.lock().unwrap().clone();
    let actual = json!({
        "responses": responses,
        "keys": *provider.0.lock().unwrap(),
        "logs": messages,
    });
    assert_eq!(messages.len(), 2);
    let module = std::env::var_os("MOLECULE_TEST_RESOURCE_RATE_LIMIT_JS_MODULES").unwrap();
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/resource-rate-limit-reference.mjs");
    let published = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(fixture)
        .arg(module)
        .output()
        .unwrap();
    assert!(
        published.status.success(),
        "published resource throttle fixture failed"
    );
    assert_eq!(
        actual,
        serde_json::from_slice::<Value>(&published.stdout).unwrap()
    );
}

#[tokio::test]
async fn axum_throttle_headers_and_refunds_follow_response_completion() {
    let registry = Arc::new(Registry::default());
    let memory = Arc::new(Memory::new(limits(60_000, 1)));
    registry.bond(RATE_LIMIT, memory.clone());
    let policy = Throttle::by_client_ip(registry.clone()).with_refunds(true, false);
    let app = Router::new()
        .route(
            "/fail",
            get(|| async { (StatusCode::BAD_REQUEST, "failed") }),
        )
        .route("/ok", get(|| async { "ok" }))
        .layer(from_fn_with_state(policy, throttle));
    let response = request(&app, "/fail").await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(response.headers()["ratelimit-limit"], "1");
    assert_eq!(response.headers()["ratelimit-remaining"], "0");
    assert!(
        response.headers()["ratelimit-reset"]
            .to_str()
            .unwrap()
            .parse::<i64>()
            .is_ok()
    );
    assert_eq!(memory.remaining("unknown").await.unwrap(), 0);
    assert_eq!(memory.remaining("192.0.2.1").await.unwrap(), 1);

    let denied = request(&app, "/ok").await;
    assert_eq!(denied.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(denied.headers().contains_key("retry-after"));
    let body = to_bytes(denied.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"error":"Too many requests. Please try again later."})
    );

    assert_eq!(
        to_bytes(response.into_body(), 1024).await.unwrap(),
        "failed"
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while memory.remaining("unknown").await.unwrap() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(request(&app, "/ok").await.status(), StatusCode::OK);
    assert_eq!(
        request(&app, "/ok").await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );

    let empty = Arc::new(Memory::new(limits(60_000, 0)));
    registry.bond(RATE_LIMIT, empty);
    let resource = Router::new()
        .route("/ok", get(|| async { "ok" }))
        .layer(from_fn_with_state(
            Throttle::for_resource(registry, |_| {
                "resource:comment:create:actor:rust-fixture".to_owned()
            }),
            throttle,
        ));
    let denied = request(&resource, "/ok").await;
    assert_eq!(denied.status(), StatusCode::TOO_MANY_REQUESTS);
    let body = to_bytes(denied.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["errorKey"],
        "rateLimit.error.tooManyRequests"
    );
}

#[tokio::test]
#[ignore = "requires an isolated local Redis fixture in REDIS_URL"]
async fn redis_lazy_limiter_applies_startup_failure_policy_and_recovers_live() {
    let url = std::env::var("REDIS_URL").expect("set the local Redis URL");
    let mut url = redis::parse_redis_url(&url).expect("configure a valid Redis test endpoint");
    assert_eq!(url.scheme(), "redis");
    let upstream = (
        url.host_str()
            .expect("configure a Redis TCP host")
            .to_owned(),
        url.port().unwrap_or(6379),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    url.set_host(Some("127.0.0.1")).unwrap();
    url.set_port(Some(listener.local_addr().unwrap().port()))
        .unwrap();
    let online = Arc::new(AtomicBool::new(false));
    let accepts = Arc::new(AtomicUsize::new(0));
    let forward = {
        let online = online.clone();
        let accepts = accepts.clone();
        tokio::spawn(async move {
            while let Ok((mut request, _)) = listener.accept().await {
                accepts.fetch_add(1, Ordering::Relaxed);
                if online.load(Ordering::Acquire) {
                    let upstream = upstream.clone();
                    tokio::spawn(async move {
                        if let Ok(mut redis) = TcpStream::connect(upstream).await {
                            // Closing either side normally terminates its fixture connection.
                            let _closed =
                                tokio::io::copy_bidirectional(&mut request, &mut redis).await;
                        }
                    });
                }
            }
        })
    };
    let prefix = format!("rust-rate-limit-recover-{}:", Uuid::new_v4());
    let logs = Arc::new(LogRecords::default());
    let build = |policy| {
        Redis::lazy_with_settings(
            RedisOptions {
                url: Some(SecretValue::new(url.as_str())),
                key_prefix: Some(prefix.clone()),
                fail_mode: Some(policy),
                ..RedisOptions::default()
            },
            limits(60_000, 4),
            |_| None,
        )
        .unwrap()
        .with_logger(logs.clone())
    };
    let closed = build(FailMode::Closed);
    let open = build(FailMode::Open);
    tokio::task::yield_now().await;
    assert_eq!(accepts.load(Ordering::Relaxed), 0);
    let key = "rust-first-request";
    let (denied, admitted) = tokio::time::timeout(Duration::from_secs(20), async {
        tokio::join!(
            closed.check(key),
            open.consume(key, NonZeroU32::MIN, Override::default())
        )
    })
    .await
    .unwrap();
    assert!(!denied.unwrap().allowed);
    assert!(admitted.unwrap().allowed);
    assert!(accepts.load(Ordering::Relaxed) > 0);
    assert_eq!(logs.0.lock().unwrap().len(), 2);

    online.store(true, Ordering::Release);
    tokio::time::timeout(Duration::from_secs(20), async {
        while !closed.check(key).await.unwrap().allowed {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        while open.reset(key).await.is_err() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(consume(&open, key, 1).await.remaining, 3);
    assert_eq!(closed.remaining(key).await.unwrap(), 3);
    closed.reset(key).await.unwrap();
    assert_eq!(open.remaining(key).await.unwrap(), 4);
    forward.abort();
}

#[tokio::test]
#[ignore = "requires an isolated local Redis fixture in REDIS_URL"]
async fn redis_live_sliding_window_is_atomic_and_honors_failure_policy() {
    let url = std::env::var("REDIS_URL").expect("set the local Redis URL");
    let prefix = format!("rust-rate-limit-{}:", Uuid::new_v4());
    let options = limits(60_000, 7);
    let logs = Arc::new(LogRecords::default());
    let first = Arc::new(
        Redis::open(&url, &prefix, FailMode::Closed, options.clone())
            .await
            .unwrap()
            .with_logger(logs.clone()),
    );
    let second = Arc::new(
        Redis::connect_with_settings(
            RedisOptions {
                key_prefix: Some(prefix.clone()),
                ..RedisOptions::default()
            },
            options.clone(),
            |name| match name {
                "REDIS_URL" => Some(SecretValue::new(url.as_str())),
                "REDIS_RATE_LIMIT_FAIL_MODE" => Some(SecretValue::new("open")),
                _ => None,
            },
        )
        .await
        .unwrap()
        .with_logger(logs.clone()),
    );
    let mut tasks = tokio::task::JoinSet::new();
    for index in 0..40 {
        let limiter = if index % 2 == 0 {
            first.clone()
        } else {
            second.clone()
        };
        tasks.spawn(async move { consume(limiter.as_ref(), "rust-atomic", 1).await.allowed });
    }
    let mut accepted = 0;
    while let Some(result) = tasks.join_next().await {
        accepted += u32::from(result.unwrap());
    }
    assert_eq!(accepted, 7);
    assert_eq!(first.remaining("rust-atomic").await.unwrap(), 0);
    second.refund("rust-atomic", 3).await.unwrap();
    first.refund("rust-atomic", 0).await.unwrap();
    assert_eq!(first.remaining("rust-atomic").await.unwrap(), 3);
    assert!(!consume(second.as_ref(), "rust-atomic", 4).await.allowed);
    assert!(consume(second.as_ref(), "rust-atomic", 3).await.allowed);
    first.refund("rust-atomic", u32::MAX).await.unwrap();
    assert_eq!(second.remaining("rust-atomic").await.unwrap(), 7);
    assert!(consume(second.as_ref(), "rust-atomic", 1).await.allowed);
    first.reset("rust-atomic").await.unwrap();
    assert_eq!(second.remaining("rust-atomic").await.unwrap(), 7);

    first.configure(limits(35, 1));
    assert!(consume(first.as_ref(), "rust-expiry", 1).await.allowed);
    assert!(!first.check("rust-expiry").await.unwrap().allowed);
    tokio::time::sleep(Duration::from_millis(70)).await;
    assert!(consume(first.as_ref(), "rust-expiry", 1).await.allowed);
    first.reset("rust-expiry").await.unwrap();
    first.configure(options.clone());

    let expensive = first
        .consume(
            "rust-bounded",
            NonZeroU32::new(1_001).unwrap(),
            Override {
                max: Some(2_000),
                ..Override::default()
            },
        )
        .await;
    assert_eq!(expensive, Err(RateLimitError::InvalidCost));
    let key = format!("{prefix}{}", options.key("rust-wrong-type"));
    let client = redis::Client::open(url.as_str()).unwrap();
    let redis::ConnectionAddr::Tcp(host, port) = client.get_connection_info().addr() else {
        panic!("expected a local Redis TCP fixture");
    };
    let direct = Redis::connect_with_settings(
        RedisOptions {
            url: Some(SecretValue::new("")),
            host: Some(host.clone()),
            port: NonZeroU16::new(*port),
            key_prefix: Some(prefix.clone()),
            fail_mode: Some(FailMode::Closed),
            ..RedisOptions::default()
        },
        options.clone(),
        |key| (key == "REDIS_URL").then(|| SecretValue::new("invalid-rust-fixture")),
    )
    .await
    .unwrap();
    assert!(consume(&direct, "rust-resolved", 1).await.allowed);
    assert_eq!(second.remaining("rust-resolved").await.unwrap(), 6);
    direct.reset("rust-resolved").await.unwrap();
    let mut connection = client.get_multiplexed_async_connection().await.unwrap();
    let stale_key = format!("{prefix}{}", options.key("rust-prune"));
    for check in [true, false] {
        connection
            .zadd::<_, _, _, ()>(&stale_key, "rust-expired-member", 1)
            .await
            .unwrap();
        connection.expire::<_, ()>(&stale_key, 60).await.unwrap();
        assert_eq!(connection.zcard::<_, u32>(&stale_key).await.unwrap(), 1);
        let remaining = if check {
            first.check("rust-prune").await.unwrap().remaining
        } else {
            second.remaining("rust-prune").await.unwrap()
        };
        assert_eq!(remaining, 7);
        assert_eq!(connection.zcard::<_, u32>(&stale_key).await.unwrap(), 0);
    }
    connection
        .set_ex::<_, _, ()>(&key, "rust-intentional-wrong-type", 60)
        .await
        .unwrap();
    assert!(!consume(first.as_ref(), "rust-wrong-type", 1).await.allowed);
    assert!(consume(second.as_ref(), "rust-wrong-type", 1).await.allowed);
    assert!(!first.check("rust-wrong-type").await.unwrap().allowed);
    assert_eq!(first.remaining("rust-wrong-type").await.unwrap(), 0);
    assert_eq!(second.remaining("rust-wrong-type").await.unwrap(), 7);
    first.refund("rust-wrong-type", u32::MAX).await.unwrap();
    first.reset("rust-wrong-type").await.unwrap();
    let expected = [
        ("error", "consume", "closed"),
        ("error", "consume", "open"),
        ("error", "check", "closed"),
        ("error", "getRemaining", "closed"),
        ("error", "getRemaining", "open"),
        ("warn", "refund", "closed"),
    ]
    .map(|(level, operation, policy)| {
        json!({"level":level,"message":"Redis rate limiter operation failed","fields":{"operation":operation,"fail_mode":policy}})
    });
    assert_eq!(logs.0.lock().unwrap().as_slice(), &expected);
}
