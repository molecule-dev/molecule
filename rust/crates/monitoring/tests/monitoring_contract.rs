use std::{
    num::NonZeroUsize,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{Router, routing::get};
use http::StatusCode;
use molecule_api::{
    bond::Registry,
    cache::CACHE,
    database::DATABASE,
    logger::{Entry, LOGGER, Level, Logger},
    monitoring::{
        CheckResult, CheckStatus, HealthCheck, HttpCheckOptions, MONITORING, MonitoringProvider,
        bond_check, cache_check, database_check, http_check,
    },
};
use molecule_api_cache::{Memory, Redis};
use molecule_api_http::Fetch;
use molecule_api_monitoring_default::{Monitor, MonitorConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};

#[derive(Default)]
struct Log(Mutex<Vec<(Level, String)>>);

impl Logger for Log {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .expect("fixture logger")
            .push((entry.level, entry.message.to_owned()));
    }
}

#[tokio::test]
async fn monitoring_runs_concurrently_retains_snapshots_and_logs_transitions() {
    let registry = Arc::new(Registry::default());
    let log = Arc::new(Log::default());
    registry.bond(LOGGER, log.clone());
    let monitor = Arc::new(Monitor::new(
        &registry,
        MonitorConfig {
            check_timeout: Duration::from_millis(150),
        },
    ));
    assert!(registry.get(MONITORING).is_none());
    registry.bond(MONITORING, monitor.clone());
    let monitor = registry.require(MONITORING).expect("monitoring bond");
    assert!(monitor.latest().is_none());
    assert_eq!(monitor.run_all().await.status, CheckStatus::Operational);

    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    for (name, status) in [
        ("first", CheckStatus::Operational),
        ("slow", CheckStatus::Degraded),
    ] {
        let barrier = Arc::clone(&barrier);
        monitor.register(HealthCheck::custom(name, "rust-custom", move || {
            let barrier = Arc::clone(&barrier);
            async move {
                barrier.wait().await;
                Ok(CheckResult {
                    status,
                    latency_ms: Some(13),
                    message: None,
                })
            }
        }));
    }
    monitor.register(HealthCheck::custom("broken", "rust-custom", || async {
        Err("fixture problem".to_owned())
    }));
    monitor.register(HealthCheck::custom(
        "timeout",
        "rust-custom",
        std::future::pending,
    ));
    assert_eq!(
        monitor.registered_checks(),
        ["first", "slow", "broken", "timeout"]
    );
    let current = monitor.run_all().await;
    assert_eq!(current.status, CheckStatus::Down);
    assert_eq!(
        current.checks["first"].result.status,
        CheckStatus::Operational
    );
    assert_eq!(current.checks["slow"].result.status, CheckStatus::Degraded);
    assert_eq!(current.checks["slow"].result.latency_ms, Some(13));
    assert_eq!(
        current.checks["broken"].result.message.as_deref(),
        Some("fixture problem")
    );
    assert_eq!(
        current.checks["timeout"].result.message.as_deref(),
        Some("Check timed out after 150ms.")
    );
    assert!(current.checks["timeout"].result.latency_ms.is_some());
    assert!(Arc::ptr_eq(
        &current,
        &monitor.latest().expect("latest snapshot")
    ));
    assert_eq!(
        serde_json::to_value(&current.checks["first"]).expect("wire shape")["latencyMs"],
        13
    );
    let _ = monitor.run_all().await;
    assert!(monitor.deregister("broken"));
    assert!(!monitor.deregister("broken"));
    assert!(monitor.deregister("timeout"));
    monitor.register(HealthCheck::custom("slow", "rust-recovery", || async {
        Ok(CheckResult::default())
    }));
    monitor.register(HealthCheck::custom("first", "rust-recovery", || async {
        Ok(CheckResult::default())
    }));
    assert_eq!(monitor.registered_checks(), ["first", "slow"]);
    assert_eq!(monitor.run_all().await.status, CheckStatus::Operational);

    let logs = log.0.lock().expect("captured log");
    for (level, word) in [
        (Level::Warn, "'slow' is degraded"),
        (Level::Debug, "'slow' is degraded"),
        (Level::Info, "'slow' recovered"),
    ] {
        assert_eq!(
            logs.iter()
                .filter(|(priority, message)| *priority == level && message.contains(word))
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn builtin_monitoring_probes_database_cache_bonds_and_http_status() {
    let registry = Arc::new(Registry::default());
    let sql = database_check(&registry, None, None);
    let cache = cache_check(&registry, None, None);
    let bond = bond_check(&registry, CACHE, None, None);
    assert_eq!(
        sql.check()
            .await
            .expect("missing database")
            .message
            .as_deref(),
        Some("Database bond not configured.")
    );
    assert_eq!(
        cache
            .check()
            .await
            .expect("missing cache")
            .message
            .as_deref(),
        Some("Cache bond not configured.")
    );
    assert_eq!(
        bond.check().await.expect("missing bond").message.as_deref(),
        Some("Bond 'cache' is not registered.")
    );
    assert_eq!(bond.name, "bond:cache");
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .expect("sqlite fixture");
    registry.bond(DATABASE, Arc::new(database));
    let capacity = NonZeroUsize::new(16).expect("cache capacity");
    registry.bond(CACHE, Arc::new(Memory::new(capacity, None)));
    for check in [sql, cache, bond] {
        assert_eq!(
            check.check().await.expect("available service").status,
            CheckStatus::Operational
        );
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listen");
    let base = format!("http://{}", listener.local_addr().expect("local address"));
    let router = Router::new()
        .route("/ok", get(|| async { StatusCode::OK }))
        .route("/expected", get(|| async { StatusCode::NOT_FOUND }))
        .route(
            "/slow",
            get(|| async {
                tokio::time::sleep(Duration::from_millis(40)).await;
                StatusCode::OK
            }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.expect("serve") });
    let client = Arc::new(Fetch::new(Duration::from_secs(1)).expect("HTTP fixture client"));
    let probe = |path: &str, options| {
        http_check(
            &registry,
            client.clone(),
            &format!("{base}/{path}"),
            options,
        )
        .expect("HTTP check")
    };
    assert_eq!(
        probe("ok", HttpCheckOptions::default())
            .check()
            .await
            .expect("probe")
            .status,
        CheckStatus::Operational
    );
    assert_eq!(
        probe("expected", HttpCheckOptions::default())
            .check()
            .await
            .expect("bad response")
            .message
            .as_deref(),
        Some("HTTP 404 response.")
    );
    assert_eq!(
        probe(
            "expected",
            HttpCheckOptions {
                expected_status: Some(StatusCode::NOT_FOUND),
                ..HttpCheckOptions::default()
            }
        )
        .check()
        .await
        .expect("expected 404")
        .status,
        CheckStatus::Operational
    );
    assert_eq!(
        probe(
            "slow",
            HttpCheckOptions {
                degraded_threshold: Some(Duration::from_millis(2)),
                ..HttpCheckOptions::default()
            }
        )
        .check()
        .await
        .expect("degraded latency")
        .status,
        CheckStatus::Degraded
    );
    assert_eq!(
        probe(
            "slow",
            HttpCheckOptions {
                timeout: Some(Duration::from_millis(5)),
                ..HttpCheckOptions::default()
            }
        )
        .check()
        .await
        .expect("deadline")
        .message
        .as_deref(),
        Some("Request timed out.")
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires live PostgreSQL and Redis services"]
async fn monitoring_live_checks_rust_postgres_and_redis() {
    let postgres =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable PostgreSQL URL");
    let endpoint =
        url::Url::parse(&postgres).unwrap_or_else(|_| panic!("invalid PostgreSQL fixture URL"));
    assert!(
        endpoint.path().starts_with("/rust-"),
        "use a Rust-specific PostgreSQL database"
    );
    let redis = std::env::var("REDIS_URL").expect("set the disposable Redis URL");
    let registry = Arc::new(Registry::default());
    let database = Postgres::open(&postgres, FailureReporter::default())
        .await
        .expect("PostgreSQL connection");
    let cache = Redis::open(&redis, "rust-monitoring-contract")
        .await
        .expect("Redis connection");
    registry.bond(DATABASE, Arc::new(database));
    registry.bond(CACHE, Arc::new(cache));
    let monitor = Monitor::new(&registry, MonitorConfig::default());
    monitor.register(database_check(&registry, None, None));
    monitor.register(cache_check(&registry, None, None));
    let snapshot = monitor.run_all().await;
    assert_eq!(snapshot.status, CheckStatus::Operational);
    assert_eq!(snapshot.checks.len(), 2);
    assert!(
        snapshot
            .checks
            .values()
            .all(|entry| entry.result.latency_ms.is_some())
    );
}
