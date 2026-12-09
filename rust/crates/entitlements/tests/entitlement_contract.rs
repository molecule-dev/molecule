use std::{
    num::NonZeroUsize,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{StatusCode, header, request::Parts},
    middleware,
    routing::{get, post},
};
use chrono::{TimeDelta, Utc};
use indexmap::IndexMap;
use molecule_api::{
    bond::{Configure, Registry},
    database::{DATABASE, Database, DatabaseError, Parameter},
    entitlements::{
        Limit, Tier, TierError, Tiers, has_provider, invalidate_cached_plan, provider, set_provider,
    },
    middleware::body::{BodyParser, JsonBody, ParsedBody},
};
use molecule_api_auth::{Auth, AuthConfig, ResourceUser, authenticate_resource};
use molecule_api_entitlements::{
    Access, AccessError, CacheOptions, CacheUpdate, DatabasePlanReader, Gate, LimitErrorOptions,
    LimitRule, PlanCache, PlanReader, ResolverUpdate, StoredPlan, Usage, build_limit_error,
};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

fn tier(name: &str, limit: Limit) -> Tier<Limit> {
    Tier {
        name: name.to_owned(),
        plan_key: name.to_owned(),
        category: name.to_owned(),
        limits: limit,
    }
}

fn tiers() -> Tiers<Limit> {
    Tiers::new(
        IndexMap::from([
            ("anonymous".to_owned(), tier("anonymous", Limit::Bounded(0))),
            ("free".to_owned(), tier("free", Limit::Bounded(1))),
            ("pro".to_owned(), tier("pro", Limit::Bounded(5))),
        ]),
        "free",
        ["anonymous".to_owned(), "free".to_owned(), "pro".to_owned()],
    )
    .unwrap()
}

struct ControlledReader {
    value: Mutex<StoredPlan>,
    calls: AtomicUsize,
    started: Notify,
    release: Notify,
    pause_first: bool,
}

impl ControlledReader {
    fn new(value: StoredPlan, pause_first: bool) -> Self {
        Self {
            value: Mutex::new(value),
            calls: AtomicUsize::new(0),
            started: Notify::new(),
            release: Notify::new(),
            pause_first,
        }
    }

    fn set(&self, value: StoredPlan) {
        *self.value.lock().unwrap() = value;
    }
}

#[async_trait]
impl PlanReader for ControlledReader {
    async fn stored_plan(&self, _: &str) -> Result<Option<StoredPlan>, DatabaseError> {
        let value = self.value.lock().unwrap().clone();
        let call = self.calls.fetch_add(1, Ordering::Relaxed);
        if call == 0 && self.pause_first {
            self.started.notify_one();
            self.release.notified().await;
        }
        Ok(Some(value))
    }
}

#[tokio::test]
async fn cache_does_not_publish_a_plan_loaded_before_invalidation() {
    let reader = Arc::new(ControlledReader::new(
        StoredPlan {
            key: Some("pro".to_owned()),
            ..StoredPlan::default()
        },
        true,
    ));
    let cache = Arc::new(PlanCache::new(reader.clone(), CacheOptions::default()));
    let inflight = tokio::spawn({
        let cache = cache.clone();
        async move { cache.get_key("rust-downgrade").await.unwrap() }
    });
    reader.started.notified().await;
    reader.set(StoredPlan {
        key: Some("free".to_owned()),
        ..StoredPlan::default()
    });
    cache.invalidate("rust-downgrade");
    reader.release.notify_one();
    assert_eq!(inflight.await.unwrap().as_deref(), Some("free"));
    assert_eq!(
        cache.get_key("rust-downgrade").await.unwrap().as_deref(),
        Some("free")
    );
    assert_eq!(reader.calls.load(Ordering::Relaxed), 2);
}

#[tokio::test]
async fn cache_enforces_capacity_and_preserves_stored_expiry_and_anonymous() {
    let expiry = Utc::now() - TimeDelta::minutes(5);
    let reader = Arc::new(ControlledReader::new(
        StoredPlan {
            key: Some("pro".to_owned()),
            expires_at: Some(expiry),
            anonymous: false,
        },
        false,
    ));
    let cache = PlanCache::new(
        reader.clone(),
        CacheOptions {
            max_entries: NonZeroUsize::MIN,
            resolver: Some(Arc::new(|key, _, user| {
                if user == "rust-operator" {
                    Some("pro".to_owned())
                } else {
                    key.map(str::to_owned)
                }
            })),
            ..CacheOptions::default()
        },
    );
    let lapsed = cache.get_state("rust-expired").await.unwrap();
    assert_eq!(lapsed.key, None);
    assert_eq!(lapsed.expires_at, Some(expiry));
    assert_eq!(
        cache.get_key("rust-operator").await.unwrap().as_deref(),
        Some("pro")
    );
    assert_eq!(cache.len(), 1);
    assert_eq!(cache.get_key("rust-expired").await.unwrap(), None);
    reader.set(StoredPlan {
        anonymous: true,
        ..StoredPlan::default()
    });
    cache.invalidate("rust-operator");
    assert_eq!(
        cache.get_key("rust-operator").await.unwrap().as_deref(),
        Some("anonymous")
    );
    cache.clear();
    assert!(cache.is_empty());
}

#[tokio::test]
async fn cache_reconfiguration_preserves_live_entries_and_updates_only_selected_options() {
    let reader = Arc::new(ControlledReader::new(
        StoredPlan {
            key: Some("pro".to_owned()),
            ..StoredPlan::default()
        },
        false,
    ));
    let cache = PlanCache::new(reader.clone(), CacheOptions::default());
    cache.reconfigure(CacheUpdate {
        resolver: ResolverUpdate::Set(Arc::new(|_, _, _| Some("rust-granted".to_owned()))),
        ..CacheUpdate::default()
    });
    assert_eq!(
        cache.get_key("rust-warm").await.unwrap().as_deref(),
        Some("rust-granted")
    );
    cache.reconfigure(CacheUpdate {
        ttl: Some(Duration::ZERO),
        ..CacheUpdate::default()
    });
    for _ in 0..2 {
        assert_eq!(
            cache.get_key("rust-miss").await.unwrap().as_deref(),
            Some("rust-granted")
        );
    }
    assert_eq!(reader.calls.load(Ordering::Relaxed), 3);
    assert_eq!(cache.len(), 1);

    cache.reconfigure(CacheUpdate {
        ttl: Some(Duration::from_secs(60)),
        max_entries: Some(NonZeroUsize::MIN),
        resolver: ResolverUpdate::Clear,
    });
    assert_eq!(
        cache.get_key("rust-warm").await.unwrap().as_deref(),
        Some("rust-granted")
    );
    assert_eq!(
        cache.get_key("rust-miss").await.unwrap().as_deref(),
        Some("pro")
    );
    assert_eq!(cache.len(), 1);
    assert_eq!(
        cache.get_key("rust-warm").await.unwrap().as_deref(),
        Some("pro")
    );
    assert_eq!(reader.calls.load(Ordering::Relaxed), 5);
}

struct Counter;

#[async_trait]
impl Usage for Counter {
    async fn current(&self, _: &str, request: &Parts) -> Result<u64, DatabaseError> {
        assert_eq!(request.uri.path(), "/rust-metered");
        Ok(1)
    }
}

async fn call(api: Router, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = api
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .body(body)
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn tier_and_usage_middleware_enforce_typed_limits_and_describe_the_upgrade() {
    assert!(matches!(
        Tiers::new(
            IndexMap::from([("free".to_owned(), tier("free", Limit::Bounded(1)))]),
            "missing",
            ["free".to_owned()]
        ),
        Err(TierError::MissingDefault(_))
    ));
    let bonds = Arc::new(Registry::default());
    bonds.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(provider::<Limit>(&bonds).is_err());
    assert!(!has_provider::<Limit>(&bonds));
    let reader = Arc::new(ControlledReader::new(StoredPlan::default(), false));
    let cache = Arc::new(PlanCache::new(reader.clone(), CacheOptions::default()));
    let err = Access::<Limit>::from_registry(bonds.clone(), cache.clone())
        .err()
        .unwrap();
    assert!(matches!(err, AccessError::MissingProvider { .. }));
    assert_eq!(
        err.to_string(),
        "Entitlements provider not configured. Call setProvider(tierRegistry) at startup."
    );
    assert!(bonds.validate_bonds().is_err());
    set_provider(&bonds, Arc::new(tiers())).unwrap();
    assert!(set_provider(&bonds, Arc::new(tiers())).is_err());
    assert!(has_provider::<Limit>(&bonds));
    assert!(!has_provider::<u32>(&bonds));
    assert!(bonds.validate_bonds().is_ok());
    let access = Arc::new(Access::<Limit>::from_registry(bonds.clone(), cache.clone()).unwrap());
    assert!(matches!(
        Access::<Limit>::from_registry(bonds, cache),
        Err(AccessError::CacheAlreadyBonded(_))
    ));
    assert_eq!(access.effective_tier(None).await.unwrap().category, "free");
    assert_eq!(
        access.effective_tier(Some("")).await.unwrap().category,
        "free"
    );
    let resource = Router::new().route(
        "/rust-metered",
        get(|| async { axum::Json(json!({"passed":true})) }),
    );
    let gate = Gate::UsageLimit(
        LimitRule::new("maxItems", |limit| *limit, Arc::new(Counter))
            .with_rejection_status(StatusCode::TOO_MANY_REQUESTS),
    );
    let app = gate.apply(resource.clone(), access.clone());
    assert_eq!(
        call(app.clone(), "GET", "/rust-metered", Value::Null).await,
        (
            StatusCode::UNAUTHORIZED,
            json!({"error":"Authentication required."})
        )
    );
    let user = Uuid::new_v4();
    let app = app.layer(Extension(ResourceUser(user)));
    let (status, limited) = call(app.clone(), "GET", "/rust-metered", Value::Null).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        limited,
        json!({
            "error":"Limit reached (1). Upgrade your plan for more.",
            "limitType":"maxItems","currentLimit":1,"upgradedLimit":5,
            "currentTier":"free","upgradeTier":"pro","requiresSignup":false
        })
    );
    let rank_gate = Gate::CategoryAtLeast("pro".to_owned())
        .apply(resource.clone(), access.clone())
        .layer(Extension(ResourceUser(user)));
    let (status, denied) = call(rank_gate.clone(), "GET", "/rust-metered", Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(denied["limitType"], "categoryAtLeast");
    reader.set(StoredPlan {
        key: Some("pro".to_owned()),
        ..StoredPlan::default()
    });
    invalidate_cached_plan(&access.bonds, &user.to_string());
    assert_eq!(
        call(app, "GET", "/rust-metered", Value::Null).await.0,
        StatusCode::OK
    );
    assert_eq!(
        call(rank_gate, "GET", "/rust-metered", Value::Null).await.0,
        StatusCode::OK
    );

    let unknown = Gate::CategoryAtLeast("rust-unknown".to_owned())
        .apply(resource.clone(), access.clone())
        .layer(Extension(ResourceUser(user)));
    assert_eq!(
        call(unknown, "GET", "/rust-metered", Value::Null).await.0,
        StatusCode::FORBIDDEN
    );
    let categories = Gate::Categories(vec!["pro".to_owned()])
        .apply(resource, access.clone())
        .layer(Extension(ResourceUser(user)));
    assert_eq!(
        call(categories, "GET", "/rust-metered", Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    let anonymous = build_limit_error(
        &access.tiers,
        &access.bonds,
        LimitErrorOptions {
            limit_type: "category",
            category: "anonymous",
            current_limit: 0,
            resolve_upgraded_limit: None,
            retry_after: Some(5),
            message: None,
        },
    );
    assert!(anonymous.requires_signup);
    assert_eq!(anonymous.retry_after, Some(5));
    assert_eq!(anonymous.upgrade_tier.as_deref(), Some("free"));
}

struct ProjectUsage;

#[async_trait]
impl Usage for ProjectUsage {
    async fn current(&self, _: &str, request: &Parts) -> Result<u64, DatabaseError> {
        let body = &request
            .extensions
            .get::<ParsedBody>()
            .expect("body parsed first")
            .value;
        Ok(u64::from(body["project"] == "rust-full"))
    }
}

#[tokio::test]
async fn usage_limit_honors_custom_status_and_preserves_parsed_body_for_the_handler() {
    let access = Arc::new(
        Access::new(
            Arc::new(tiers()),
            Arc::new(PlanCache::new(
                Arc::new(ControlledReader::new(StoredPlan::default(), false)),
                CacheOptions::default(),
            )),
            Arc::new(Registry::default()),
        )
        .unwrap(),
    );
    let resource = Router::new().route(
        "/rust-metered",
        post(|JsonBody { value, .. }: JsonBody<Value>| async move { axum::Json(value) }),
    );
    for (override_status, expected) in [
        (None, StatusCode::FORBIDDEN),
        (
            Some(StatusCode::PAYMENT_REQUIRED),
            StatusCode::PAYMENT_REQUIRED,
        ),
    ] {
        let rule = LimitRule::new(
            "projectItems",
            |limit: &Limit| *limit,
            Arc::new(ProjectUsage),
        );
        let rule = match override_status {
            Some(status) => rule.with_rejection_status(status),
            None => rule,
        };
        let api = BodyParser::hono_json(None).mount(
            Gate::UsageLimit(rule)
                .apply(resource.clone(), access.clone())
                .layer(Extension(ResourceUser(Uuid::new_v4()))),
        );
        let (status, body) = call(
            api.clone(),
            "POST",
            "/rust-metered",
            json!({"project":"rust-full"}),
        )
        .await;
        assert_eq!(status, expected);
        assert_eq!(body["limitType"], "projectItems");
        let input = json!({"project":"rust-empty"});
        assert_eq!(
            call(api, "POST", "/rust-metered", input.clone()).await,
            (StatusCode::OK, input)
        );
    }
}

async fn database_contract(database: Arc<dyn Database>) {
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        database.clone(),
        &key,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let user = format!("rust-{}", Uuid::new_v4().simple());
    let (status, created) = call(auth.router(), "POST", "/users", json!({
        "username":user,"email":format!("{user}@example.test"),"password":Uuid::new_v4().to_string()
    })).await;
    assert_eq!(status, StatusCode::CREATED);
    let id = created["user"]["id"].as_str().unwrap();
    let token = created["accessToken"].as_str().unwrap();
    let bonds = Arc::new(Registry::default());
    assert!(DatabasePlanReader::from_registry(&bonds).is_err());
    bonds.register(DATABASE, database.clone()).unwrap();
    set_provider(&bonds, Arc::new(tiers())).unwrap();
    let cache = Arc::new(PlanCache::new(
        Arc::new(DatabasePlanReader::from_registry(&bonds).unwrap()),
        CacheOptions::default(),
    ));
    let access = Arc::new(Access::<Limit>::from_registry(bonds.clone(), cache.clone()).unwrap());
    let pro = Gate::CategoryAtLeast("pro".into())
        .apply(
            Router::new().route("/rust-plan", get(|| async { StatusCode::NO_CONTENT })),
            access,
        )
        .route_layer(middleware::from_fn_with_state(auth, authenticate_resource));
    let request = || {
        pro.clone().oneshot(
            Request::builder()
                .uri("/rust-plan")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
    };
    assert_eq!(cache.get_key(id).await.unwrap(), None);
    assert_eq!(request().await.unwrap().status(), StatusCode::FORBIDDEN);
    let valid = (Utc::now() + TimeDelta::minutes(5)).to_rfc3339();
    database
        .query(
            "UPDATE users SET \"planKey\"=$1, \"planExpiresAt\"=$2 WHERE id=$3",
            &[
                Parameter::Text("pro"),
                Parameter::Text(&valid),
                Parameter::Text(id),
            ],
        )
        .await
        .unwrap();
    invalidate_cached_plan(&bonds, id);
    assert_eq!(cache.get_key(id).await.unwrap().as_deref(), Some("pro"));
    assert_eq!(request().await.unwrap().status(), StatusCode::NO_CONTENT);
    let expired = (Utc::now() - TimeDelta::minutes(5)).to_rfc3339();
    database
        .query(
            "UPDATE users SET \"planExpiresAt\"=$1 WHERE id=$2",
            &[Parameter::Text(&expired), Parameter::Text(id)],
        )
        .await
        .unwrap();
    invalidate_cached_plan(&bonds, id);
    let lapsed = cache.get_state(id).await.unwrap();
    assert_eq!(lapsed.key, None);
    assert!(lapsed.expires_at.is_some_and(|expiry| expiry < Utc::now()));
    assert_eq!(request().await.unwrap().status(), StatusCode::FORBIDDEN);
    let calendar_day = (Utc::now() + TimeDelta::days(2)).date_naive();
    let date_only = calendar_day.to_string();
    database
        .query(
            "UPDATE users SET \"planExpiresAt\"=$1 WHERE id=$2",
            &[Parameter::Text(&date_only), Parameter::Text(id)],
        )
        .await
        .unwrap();
    invalidate_cached_plan(&bonds, id);
    let renewed = cache.get_state(id).await.unwrap();
    assert_eq!(renewed.key.as_deref(), Some("pro"));
    assert_eq!(
        renewed.expires_at,
        calendar_day.and_hms_opt(0, 0, 0).map(|date| date.and_utc())
    );
    let stored_time = calendar_day.and_hms_milli_opt(12, 30, 45, 500).unwrap();
    database
        .query(
            "UPDATE users SET \"planExpiresAt\"=$1 WHERE id=$2",
            &[
                Parameter::Text(&stored_time.format("%Y-%m-%d %H:%M:%S%.3f").to_string()),
                Parameter::Text(id),
            ],
        )
        .await
        .unwrap();
    invalidate_cached_plan(&bonds, id);
    assert_eq!(
        cache.get_state(id).await.unwrap().expires_at,
        Some(stored_time.and_utc())
    );
    database
        .query("DELETE FROM users WHERE id=$1", &[Parameter::Text(id)])
        .await
        .unwrap();
    database.close().await;
}

#[tokio::test]
async fn sqlite_plan_reader_refreshes_real_billing_fields() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    database_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL fixture database named rust-*"]
async fn postgres_plan_reader_refreshes_real_billing_fields() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("PostgreSQL fixture URL");
    assert!(
        url.split('?')
            .next()
            .and_then(|url| url.rsplit('/').next())
            .is_some_and(|database| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap_or_else(|_| panic!("could not open PostgreSQL fixture"));
    database_contract(Arc::new(database)).await;
}
