use std::collections::BTreeMap;
use std::num::{NonZeroU16, NonZeroUsize};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

use molecule_api::{
    bond::Registry,
    cache::{
        BoundCache, CACHE, Cache, CacheError, CacheFuture, CacheLoader, Options, get_or_set, read,
    },
    config::{CONFIG, ConfigProvider, Values as ConfigValues},
    logger::{Entry, Logger},
    process_lifecycle::{LifecycleClient, ProcessLifecycle},
    secrets::{Definitions, SecretValue},
};
use molecule_api_cache::{
    Memcached, MemcachedOptions, Memory, Redis, RedisOptions, register_redis_definitions,
};

#[derive(Default)]
struct CacheReadLogs(Mutex<Vec<Value>>);

impl Logger for CacheReadLogs {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .unwrap()
            .push(json!({"message":entry.message,"fields":entry.fields}));
    }
}
use molecule_api_process_lifecycle_axum::Lifecycle;
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Default)]
struct ReadThrough {
    native_calls: AtomicUsize,
    cache: Memory,
}

impl Cache for ReadThrough {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Value>> {
        self.cache.get(key)
    }

    fn set<'a>(&'a self, key: &'a str, value: Value, options: Options) -> CacheFuture<'a, ()> {
        self.cache.set(key, value, options)
    }

    fn delete<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        self.cache.delete(key)
    }

    fn invalidate_tag<'a>(&'a self, tag: &'a str) -> CacheFuture<'a, ()> {
        self.cache.invalidate_tag(tag)
    }

    fn clear(&self) -> CacheFuture<'_, ()> {
        self.cache.clear()
    }

    fn ping(&self) -> CacheFuture<'_, ()> {
        self.cache.ping()
    }

    fn get_or_set_value<'a>(
        &'a self,
        key: &'a str,
        options: Options,
        load: CacheLoader<'a>,
    ) -> CacheFuture<'a, Value> {
        self.native_calls.fetch_add(1, Ordering::Relaxed);
        self.cache.get_or_set_value(key, options, load)
    }
}

#[tokio::test]
async fn bonded_cache_dispatches_native_loaders_and_preserves_cached_null() {
    let registry = Registry::default();
    let cache = BoundCache::new(&registry);
    assert!(!cache.has_provider());
    assert!(matches!(
        cache.get::<Value>("fixture").await,
        Err(CacheError::MissingProvider)
    ));
    let native = Arc::new(ReadThrough::default());
    registry.bond(CACHE, native.clone());
    assert!(cache.has_provider());
    let loaded = cache
        .get_or_set("rust-fixture", tagged("rust-scope"), || async {
            Ok(Value::Null)
        })
        .await
        .unwrap();
    assert_eq!(loaded, Value::Null);
    assert!(cache.has("rust-fixture").await.unwrap());
    assert_eq!(
        cache.get::<Value>("rust-fixture").await.unwrap(),
        Some(Value::Null)
    );
    let hit = cache
        .get_or_set::<Value, _>("rust-fixture", Options::default(), || async {
            panic!("cached null must skip the loader")
        })
        .await
        .unwrap();
    assert_eq!(hit, Value::Null);
    assert_eq!(native.native_calls.load(Ordering::Relaxed), 2);
    assert!(cache.delete("rust-fixture").await.unwrap());
    registry.bond(CACHE, Arc::new(Memory::default()));
    let error = cache
        .get_or_set::<Value, _>("rust-failed", Options::default(), || async {
            Err(CacheError::Unavailable)
        })
        .await;
    assert_eq!(error, Err(CacheError::Unavailable));
    assert!(!cache.has("rust-failed").await.unwrap());
    cache
        .set("rust-fixture", 42, Options::default())
        .await
        .unwrap();
    assert_eq!(cache.get::<u32>("rust-fixture").await.unwrap(), Some(42));
    assert_eq!(native.native_calls.load(Ordering::Relaxed), 2);
}

fn tagged(tag: &str) -> Options {
    Options {
        ttl: None,
        tags: vec![tag.to_owned()],
    }
}

async fn cache_contract(cache: &dyn Cache, sibling: &dyn Cache, ttl: Duration) {
    cache.ping().await.unwrap();
    assert!(cache.get("absent").await.unwrap().is_none());

    cache
        .set(
            "old",
            json!({ "message": "rust-cache" }),
            tagged("rust-old"),
        )
        .await
        .unwrap();
    cache
        .set("old", json!(["rust-new"]), tagged("rust-current"))
        .await
        .unwrap();
    cache
        .set("other", Value::Null, tagged("rust-current"))
        .await
        .unwrap();
    cache.invalidate_tag("rust-old").await.unwrap();
    assert_eq!(cache.get("old").await.unwrap(), Some(json!(["rust-new"])));
    assert!(cache.has("other").await.unwrap());
    let keys = ["old".to_owned(), "other".to_owned(), "absent".to_owned()];
    assert_eq!(cache.get_many(&keys).await.unwrap().len(), 2);
    cache.invalidate_tag("rust-current").await.unwrap();
    assert!(cache.get_many(&keys).await.unwrap().is_empty());

    cache
        .set_many(
            vec![
                ("one".to_owned(), json!(true)),
                ("two".to_owned(), json!(2)),
            ],
            Options::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        cache
            .delete_many(&["one".to_owned(), "one".to_owned(), "missing".to_owned()])
            .await
            .unwrap(),
        1
    );
    assert_eq!(read::<u32>(cache, "two").await.unwrap(), Some(2));
    let value = get_or_set::<u32, CacheError, _>(cache, "two", Options::default(), || async {
        panic!("a cache hit must not call the factory")
    })
    .await
    .unwrap();
    assert_eq!(value, 2);
    let value =
        get_or_set::<u32, CacheError, _>(cache, "miss", Options::default(), || async { Ok(3) })
            .await
            .unwrap();
    assert_eq!(value, 3);

    cache
        .set(
            "ttl",
            json!(3),
            Options {
                ttl: Some(ttl),
                tags: vec!["rust-ttl".to_owned()],
            },
        )
        .await
        .unwrap();
    assert_eq!(cache.get("ttl").await.unwrap(), Some(json!(3)));
    tokio::time::sleep(ttl + Duration::from_millis(150)).await;
    assert!(cache.get("ttl").await.unwrap().is_none());
    cache
        .set("ttl", json!(4), Options::default())
        .await
        .unwrap();
    cache.invalidate_tag("rust-ttl").await.unwrap();
    assert_eq!(cache.get("ttl").await.unwrap(), Some(json!(4)));

    sibling
        .set("two", json!(40), Options::default())
        .await
        .unwrap();
    cache.clear().await.unwrap();
    assert!(cache.get("two").await.unwrap().is_none());
    assert_eq!(sibling.get("two").await.unwrap(), Some(json!(40)));
    sibling.clear().await.unwrap();
    cache.close().await.unwrap();
    sibling.close().await.unwrap();
}

#[tokio::test]
async fn memory_contract_and_lru_eviction() {
    cache_contract(
        &Memory::default(),
        &Memory::default(),
        Duration::from_millis(25),
    )
    .await;
    let cache = Memory::new(NonZeroUsize::new(2).unwrap(), None);
    cache
        .set("first", json!(1), Options::default())
        .await
        .unwrap();
    cache
        .set("second", json!(2), Options::default())
        .await
        .unwrap();
    cache
        .set("first", json!(3), Options::default())
        .await
        .unwrap();
    assert!(cache.has("second").await.unwrap());
    cache
        .set("third", json!(4), Options::default())
        .await
        .unwrap();
    assert_eq!(cache.get("first").await.unwrap(), Some(json!(3)));
    assert!(!cache.has("second").await.unwrap());
}

#[tokio::test]
async fn memory_cache_honors_cleanup_configuration_and_stops_it_on_close() {
    let capacity = NonZeroUsize::new(2).unwrap();
    let expiry = Some(Duration::from_millis(5));
    let active = Memory::with_cleanup(capacity, expiry, Duration::from_millis(10));
    let disabled = Memory::with_cleanup(capacity, expiry, Duration::ZERO);
    for cache in [&active, &disabled] {
        cache
            .set("rust-expiring", json!(true), Options::default())
            .await
            .unwrap();
        cache
            .set(
                "rust-retained",
                json!(true),
                Options {
                    ttl: Some(Duration::ZERO),
                    tags: Vec::new(),
                },
            )
            .await
            .unwrap();
    }
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(!active.delete("rust-expiring").await.unwrap());
    assert!(disabled.delete("rust-expiring").await.unwrap());
    assert!(active.has("rust-retained").await.unwrap());
    active.close().await.unwrap();
    assert!(!active.has("rust-retained").await.unwrap());
    active
        .set("rust-after-close", json!(true), Options::default())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(active.delete("rust-after-close").await.unwrap());
}

#[tokio::test]
#[ignore = "requires the isolated Redis backing service in REDIS_URL"]
async fn redis_live_contract() {
    let url = std::env::var("REDIS_URL").expect("set the isolated Redis URL");
    let prefix = format!("rust-{}", Uuid::new_v4());
    let definitions = Definitions::default();
    register_redis_definitions(&definitions);
    let definition = definitions.get("REDIS_URL").unwrap();
    assert!(!definition.required && definition.default.is_some());
    let cache = Redis::open(&url, &prefix).await.unwrap();
    let ambient = RedisOptions::default().raw_client().unwrap();
    let connection_info = ambient.get_connection_info();
    let redis::ConnectionAddr::Tcp(host, port) = connection_info.addr() else {
        panic!("the isolated Redis fixture uses TCP");
    };
    let options = RedisOptions {
        host: Some(host.clone()),
        port: NonZeroU16::new(*port),
        password: Some(SecretValue::new("")),
        database: Some(u32::try_from(connection_info.redis_settings().db()).unwrap()),
        command_timeout: Some(Duration::from_secs(1)),
        connection_retries: Some(1),
        ..RedisOptions::default()
    };
    let other_database = RedisOptions {
        database: Some(options.database.unwrap() + 1),
        ..options.clone()
    };
    let resolved_client = other_database.raw_client().unwrap();
    assert_eq!(
        resolved_client.get_connection_info().redis_settings().db(),
        connection_info.redis_settings().db() + 1
    );
    let mut raw = ambient.get_multiplexed_async_connection().await.unwrap();
    let legacy = "rust-legacy-plain";
    let legacy_key = format!("{prefix}:cache:data:{legacy}");
    redis::cmd("SET")
        .arg(&legacy_key)
        .arg("rust-legacy-string-written-outside-the-provider")
        .arg("EX")
        .arg(60)
        .query_async::<()>(&mut raw)
        .await
        .unwrap();
    let lazy = Arc::new(Redis::lazy(options, &prefix).unwrap());
    let registry = Registry::default();
    assert!(lazy.register_lifecycle(&registry).is_none());
    let _registrations = lazy.register_lifecycle_deferred(&registry);
    let lifecycle = Arc::new(Lifecycle::default());
    LifecycleClient::new(&registry)
        .set_provider(lifecycle.clone())
        .unwrap();
    assert!(lifecycle.run_warmup().await.ok);
    lifecycle.mark_ready();
    assert!(!lifecycle.readiness().await.ready);
    let readiness = lifecycle.readiness().await;
    assert!(readiness.ready);
    assert_eq!(readiness.checks.len(), 1);
    assert_eq!(readiness.checks[0].name, "cache");
    assert!(!readiness.checks[0].critical);
    assert!(readiness.checks[0].ok);
    assert!(lazy.has(legacy).await.unwrap());
    let value = json!("rust-legacy-string-written-outside-the-provider");
    assert_eq!(lazy.get(legacy).await.unwrap(), Some(value.clone()));
    assert_eq!(
        lazy.get_many(&[legacy.to_owned(), "rust-absent".to_owned()])
            .await
            .unwrap()[legacy],
        value
    );
    assert!(lazy.delete(legacy).await.unwrap());
    assert!(!lazy.has(legacy).await.unwrap());
    let broken_tag = format!("{prefix}:cache:tag:rust-broken");
    redis::cmd("SET")
        .arg(&broken_tag)
        .arg("rust-fixture")
        .arg("EX")
        .arg(60)
        .query_async::<()>(&mut raw)
        .await
        .unwrap();
    lazy.set("rust-existing", json!("original"), tagged("rust-good"))
        .await
        .unwrap();
    assert_eq!(
        lazy.set("rust-existing", json!("replacement"), tagged("rust-broken"))
            .await,
        Err(CacheError::Unavailable)
    );
    assert_eq!(
        lazy.get("rust-existing").await.unwrap(),
        Some(json!("original"))
    );
    lazy.invalidate_tag("rust-good").await.unwrap();
    assert!(!lazy.has("rust-existing").await.unwrap());
    let shutdown = lifecycle.run_shutdown_hooks(None).await;
    assert_eq!(shutdown.hooks.len(), 1);
    assert_eq!(shutdown.hooks[0].name, "cache");
    assert!(shutdown.hooks[0].ok);
    assert_eq!(lazy.ping().await, Err(CacheError::Unavailable));
    let sibling = Redis::open(&url, &format!("{prefix}-parallel"))
        .await
        .unwrap();
    cache_contract(&cache, &sibling, Duration::from_millis(150)).await;
    assert_eq!(cache.ping().await, Err(CacheError::Unavailable));
    assert!(cache.get("recent").await.unwrap().is_none());
}

#[tokio::test]
#[ignore = "requires the isolated Redis backing service in REDIS_URL"]
async fn redis_typescript_cache_keys_and_tag_index_remain_interoperable() {
    let url = std::env::var("REDIS_URL").expect("set the isolated Redis URL");
    let namespace = format!("rust-cache-ts-{}", Uuid::new_v4());
    let prefix = format!("{namespace}:[cache]*:");
    let sibling = format!("{namespace}:cache-sibling:rust-protected");
    let options = RedisOptions {
        url: Some(SecretValue::new(&url)),
        ..RedisOptions::default()
    };
    let mut raw = options
        .raw_client()
        .unwrap()
        .get_multiplexed_async_connection()
        .await
        .unwrap();
    let logs = Arc::new(CacheReadLogs::default());
    let cache = Redis::lazy_typescript(options, &prefix)
        .unwrap()
        .with_logger(logs.clone());
    let key = "rust-existing";
    let physical = format!("{prefix}{key}");
    let index = format!("{prefix}_tags:{key}");
    let old_tag = format!("{prefix}_tag:rust-old");
    let new_tag = format!("{prefix}_tag:rust-new");
    redis::pipe()
        .cmd("SET")
        .arg(&physical)
        .arg(r#"{"from":"typescript"}"#)
        .arg("EX")
        .arg(60)
        .ignore()
        .cmd("SET")
        .arg(&index)
        .arg(r#"["rust-old"]"#)
        .arg("EX")
        .arg(60)
        .ignore()
        .cmd("SADD")
        .arg(&old_tag)
        .arg(key)
        .ignore()
        .cmd("SET")
        .arg(&sibling)
        .arg("rust-neighbor")
        .arg("EX")
        .arg(60)
        .ignore()
        .query_async::<()>(&mut raw)
        .await
        .unwrap();
    assert_eq!(
        cache.get(key).await.unwrap(),
        Some(json!({"from":"typescript"}))
    );
    cache
        .set(
            key,
            json!({"from":"rust"}),
            Options {
                tags: vec!["rust-new".to_owned()],
                ttl: Some(Duration::from_secs(60)),
            },
        )
        .await
        .unwrap();
    let (data, tags, old_member, new_member, expires_in): (String, String, bool, bool, i64) =
        redis::pipe()
            .cmd("GET")
            .arg(&physical)
            .cmd("GET")
            .arg(&index)
            .cmd("SISMEMBER")
            .arg(&old_tag)
            .arg(key)
            .cmd("SISMEMBER")
            .arg(&new_tag)
            .arg(key)
            .cmd("PTTL")
            .arg(&index)
            .query_async(&mut raw)
            .await
            .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&data).unwrap(),
        json!({"from":"rust"})
    );
    assert_eq!(
        serde_json::from_str::<Value>(&tags).unwrap(),
        json!(["rust-new"])
    );
    assert!(!old_member && new_member && expires_in > 0);

    let corrupted = format!("{prefix}_tag:rust-corrupted");
    redis::cmd("SET")
        .arg(&corrupted)
        .arg("rust-fixture-wrong-type")
        .arg("EX")
        .arg(60)
        .query_async::<()>(&mut raw)
        .await
        .unwrap();
    assert!(
        cache
            .set(
                key,
                json!("replacement"),
                Options {
                    tags: vec!["rust-corrupted".to_owned()],
                    ..Options::default()
                }
            )
            .await
            .is_err()
    );
    assert_eq!(cache.get(key).await.unwrap(), Some(json!({"from":"rust"})));
    assert!(cache.get("_tags:rust-existing").await.is_err());
    assert_eq!(
        cache
            .set_many(
                vec![
                    (key.to_owned(), json!("replacement")),
                    ("_tags:rust-existing".to_owned(), json!(null)),
                ],
                Options::default(),
            )
            .await,
        Err(CacheError::InvalidNamespace)
    );
    assert_eq!(cache.get(key).await.unwrap(), Some(json!({"from":"rust"})));
    assert_eq!(
        cache
            .delete_many(&[key.to_owned(), "_tags:rust-existing".to_owned()])
            .await,
        Err(CacheError::InvalidNamespace)
    );
    assert!(cache.has(key).await.unwrap());

    let stale = "rust-retagged";
    redis::pipe()
        .cmd("SET")
        .arg(format!("{prefix}{stale}"))
        .arg(r#"{"from":"typescript-retagged"}"#)
        .arg("EX")
        .arg(60)
        .ignore()
        .cmd("SET")
        .arg(format!("{prefix}_tags:{stale}"))
        .arg(r#"["rust-current"]"#)
        .arg("EX")
        .arg(60)
        .ignore()
        .cmd("SADD")
        .arg(&new_tag)
        .arg(stale)
        .ignore()
        .query_async::<()>(&mut raw)
        .await
        .unwrap();
    cache.invalidate_tag("rust-new").await.unwrap();
    assert!(cache.get(key).await.unwrap().is_none());
    assert_eq!(
        cache.get(stale).await.unwrap(),
        Some(json!({"from":"typescript-retagged"}))
    );
    let stale_index = format!("{prefix}_tags:{stale}");
    redis::pipe()
        .cmd("DEL")
        .arg(&stale_index)
        .ignore()
        .cmd("SADD")
        .arg(&stale_index)
        .arg("rust-legacy-invalid-metadata")
        .ignore()
        .cmd("EXPIRE")
        .arg(&stale_index)
        .arg(60)
        .ignore()
        .query_async::<()>(&mut raw)
        .await
        .unwrap();
    assert_eq!(
        cache
            .delete_many(&[stale.to_owned(), stale.to_owned(), key.to_owned()])
            .await
            .unwrap(),
        1
    );
    assert!(!cache.has(stale).await.unwrap());
    let mut binary_key = prefix.as_bytes().to_vec();
    binary_key.extend_from_slice(b"rust-legacy-\xff");
    redis::cmd("SET")
        .arg(binary_key.as_slice())
        .arg("rust-binary-fixture")
        .arg("EX")
        .arg(60)
        .query_async::<()>(&mut raw)
        .await
        .unwrap();
    cache.clear().await.unwrap();
    let binary_exists: bool = redis::cmd("EXISTS")
        .arg(binary_key.as_slice())
        .query_async(&mut raw)
        .await
        .unwrap();
    assert!(!binary_exists);
    let neighboring_value: String = redis::cmd("GET")
        .arg(&sibling)
        .query_async(&mut raw)
        .await
        .unwrap();
    assert_eq!(neighboring_value, "rust-neighbor");
    redis::cmd("DEL")
        .arg(sibling)
        .query_async::<()>(&mut raw)
        .await
        .unwrap();
    cache.close().await.unwrap();
    assert!(logs.0.lock().unwrap().is_empty());
    assert!(cache.get(key).await.unwrap().is_none());
    assert!(!cache.has(key).await.unwrap());
    assert!(cache.get_many(&[key.to_owned()]).await.unwrap().is_empty());
    assert!(cache.get_many(&[]).await.unwrap().is_empty());
    let expected = ["get", "has", "getMany"].map(
        |operation| json!({"message":"Redis cache read failed","fields":{"operation":operation}}),
    );
    assert_eq!(logs.0.lock().unwrap().as_slice(), expected);
}

#[tokio::test]
#[ignore = "requires live Redis and MOLECULE_TEST_REDIS_JS_MODULE pointing to the published bond"]
async fn redis_live_typescript_published_package_interoperates() {
    let module = std::env::var_os("MOLECULE_TEST_REDIS_JS_MODULE")
        .expect("set the published Redis entrypoint path");
    let url = std::env::var("REDIS_URL").expect("set the isolated Redis URL");
    let fixture = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/redis-published-client.mjs"
    );
    let prefix = format!("rust-{}:", Uuid::new_v4());
    let cache = Redis::lazy_typescript(
        RedisOptions {
            url: Some(SecretValue::new(&url)),
            ..RedisOptions::default()
        },
        &prefix,
    )
    .unwrap();
    let node = |phase: &'static str| {
        let mut command = tokio::process::Command::new("node");
        command
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("REDIS_URL", &url)
            .arg(fixture)
            .arg(&module)
            .arg(&prefix)
            .arg(phase)
            .kill_on_drop(true);
        async move {
            let output = tokio::time::timeout(Duration::from_secs(8), command.output())
                .await
                .expect("published Redis client timed out")
                .expect("could not start the published Redis client");
            assert!(
                output.status.success(),
                "published Redis client phase {phase} failed"
            );
        }
    };
    node("seed").await;
    assert_eq!(
        cache.get("rust-node").await.unwrap(),
        Some(json!({"writer":"node"}))
    );
    assert!(cache.has("rust-node").await.unwrap());
    assert_eq!(
        cache
            .get_many(&["rust-node".to_owned(), "rust-missing".to_owned()])
            .await
            .unwrap(),
        BTreeMap::from([("rust-node".to_owned(), json!({"writer":"node"}))]),
    );
    assert_eq!(
        cache
            .delete_many(&["rust-delete".to_owned(), "rust-missing".to_owned()])
            .await
            .unwrap(),
        1
    );
    cache
        .set(
            "rust-native",
            json!({"writer":"rust"}),
            Options {
                tags: vec!["rust-shared".to_owned()],
                ttl: Some(Duration::from_secs(30)),
            },
        )
        .await
        .unwrap();
    node("verify").await;
    assert_eq!(
        cache.get("rust-node-reused").await.unwrap(),
        Some(Value::Null)
    );
    assert_eq!(
        get_or_set::<Value, CacheError, _>(
            &cache,
            "rust-node-reused",
            Options::default(),
            || async { panic!("cached null must bypass the factory") },
        )
        .await
        .unwrap(),
        Value::Null
    );
    assert_eq!(
        get_or_set::<Value, CacheError, _>(
            &cache,
            "rust-native-factory",
            Options::default(),
            || async { Ok(json!({"writer":"rust"})) },
        )
        .await
        .unwrap(),
        json!({"writer":"rust"})
    );
    node("verify-factory").await;
    assert!(!cache.has("rust-native").await.unwrap());
    assert!(!cache.has("rust-node").await.unwrap());
    cache.clear().await.unwrap();
    node("verify-clear").await;
    cache.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires the isolated Redis backing service in REDIS_URL"]
async fn redis_rejected_expiration_preserves_value_and_tag_membership() {
    let url = std::env::var("REDIS_URL").expect("set the isolated Redis URL");
    let prefix = format!("rust-{}", Uuid::new_v4());
    let cache = Redis::open(&url, &prefix).await.unwrap();
    let key = "rust-renewal";
    let tag = "rust-existing-tag";
    cache
        .set(
            key,
            json!("original"),
            Options {
                tags: vec![tag.to_owned()],
                ..Options::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        cache
            .set(
                key,
                json!("outside supported range"),
                Options {
                    ttl: Some(Duration::from_millis(u64::MAX)),
                    ..Options::default()
                }
            )
            .await,
        Err(CacheError::InvalidExpiration)
    );
    assert!(
        cache
            .set(
                key,
                json!("invalid Redis expiry"),
                Options {
                    ttl: Some(Duration::from_millis(i64::MAX as u64)),
                    ..Options::default()
                }
            )
            .await
            .is_err()
    );
    assert_eq!(cache.get(key).await.unwrap(), Some(json!("original")));
    cache.invalidate_tag(tag).await.unwrap();
    assert!(!cache.has(key).await.unwrap());
    cache.clear().await.unwrap();
    cache.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires the isolated Memcached backing service in MEMCACHED_SERVERS"]
async fn memcached_live_contract() {
    let url = std::env::var("MEMCACHED_SERVERS").expect("set the isolated Memcached servers");
    let servers = url
        .split(',')
        .map(str::trim)
        .map(|server| {
            if server.contains("://") {
                server.to_owned()
            } else {
                format!("memcache://{server}")
            }
        })
        .collect::<Vec<_>>();
    let prefix = format!("rust-{}", Uuid::new_v4());
    let cache = Memcached::open(servers.clone(), &prefix).await.unwrap();
    let sibling = Memcached::open(servers.clone(), &format!("{prefix}-parallel"))
        .await
        .unwrap();
    let second = Memcached::open(servers, &prefix).await.unwrap();
    second
        .set("shared", json!(true), Options::default())
        .await
        .unwrap();
    assert!(cache.has("shared").await.unwrap());
    cache.clear().await.unwrap();
    assert!(!second.has("shared").await.unwrap());
    second.close().await.unwrap();

    let entries = [
        ("rust-a-batch", vec!["rust-tag-clear", "rust-tag-both"], 1),
        ("rust-y-batch", vec!["rust-tag-both"], 2),
        ("rust-z-batch", Vec::new(), 3),
    ];
    for (key, tags, value) in entries {
        cache
            .set(
                key,
                json!(value),
                Options {
                    tags: tags.into_iter().map(str::to_owned).collect(),
                    ..Options::default()
                },
            )
            .await
            .unwrap();
    }
    let keys = (0..130)
        .map(|index| format!("rust-missing-batch-{index:04}"))
        .chain(
            [
                "rust-a-batch",
                "rust-y-batch",
                "rust-z-batch",
                "rust-z-batch",
            ]
            .map(str::to_owned),
        )
        .collect::<Vec<_>>();
    let mut expected = BTreeMap::from([
        ("rust-a-batch".to_owned(), json!(1)),
        ("rust-y-batch".to_owned(), json!(2)),
        ("rust-z-batch".to_owned(), json!(3)),
    ]);
    assert_eq!(cache.get_many(&keys).await.unwrap(), expected);
    cache.invalidate_tag("rust-tag-clear").await.unwrap();
    expected.remove("rust-a-batch");
    assert_eq!(cache.get_many(&keys).await.unwrap(), expected);
    cache.clear().await.unwrap();
    assert!(cache.get_many(&keys).await.unwrap().is_empty());

    cache_contract(&cache, &sibling, Duration::from_secs(2)).await;
}

#[tokio::test]
#[ignore = "requires isolated Memcached and its TypeScript-compatible wire layout"]
async fn memcached_live_typescript_namespace_and_tags_share_the_wire_layout() {
    let servers = std::env::var("MEMCACHED_SERVERS").expect("set the isolated Memcached server");
    let prefix = format!("rust-{}:", Uuid::new_v4());
    let version_key = format!("{prefix}__version__");
    let version_one = format!("{prefix}v1:");
    let raw_address = if servers.contains("://") {
        servers
    } else {
        format!("memcache://{servers}")
    };
    let raw = memcache::Client::connect(raw_address.as_str()).unwrap();
    let cache = Arc::new(
        Memcached::lazy_typescript(MemcachedOptions::default(), &prefix, &Registry::default())
            .unwrap(),
    );
    raw.set(&version_key, "1", 30).unwrap();
    raw.set(
        &format!("{version_one}rust-node-value"),
        r#"{"language":"typescript"}"#,
        30,
    )
    .unwrap();
    raw.set(&format!("{version_one}rust-legacy"), "rust-legacy-text", 30)
        .unwrap();
    assert_eq!(
        cache.get("rust-node-value").await.unwrap(),
        Some(json!({"language":"typescript"}))
    );
    assert_eq!(
        cache.get("rust-legacy").await.unwrap(),
        Some(json!("rust-legacy-text"))
    );

    let options = Options {
        tags: vec!["rust-live-tag".into()],
        ttl: Some(Duration::from_secs(30)),
    };
    let mut writes = tokio::task::JoinSet::new();
    for index in 0..12 {
        let options = options.clone();
        let cache = cache.clone();
        writes.spawn(async move {
            cache
                .set(&format!("rust-value-{index}"), json!(index), options)
                .await
                .unwrap();
        });
    }
    while let Some(outcome) = writes.join_next().await {
        outcome.unwrap();
    }

    let log = format!("{version_one}_tag:rust-live-tag");
    let recorded = raw.get::<String>(&log).unwrap().unwrap();
    for index in 0..12 {
        assert!(
            recorded
                .lines()
                .any(|member| member == format!("{version_one}rust-value-{index}\\"))
        );
    }
    assert_eq!(
        raw.get::<String>(&format!("{version_one}_tags:rust-value-0"))
            .unwrap()
            .as_deref(),
        Some("rust-live-tag\\\n")
    );

    cache
        .set("rust-keep", json!("old"), options.clone())
        .await
        .unwrap();
    cache
        .set("rust-keep", json!("retagged"), Options::default())
        .await
        .unwrap();
    let side = format!("rust-{}:v1:unrelated", Uuid::new_v4());
    raw.set(&side, "rust-unrelated", 30).unwrap();
    raw.append(&log, format!("{version_one}rust-node-value\\\n{side}\\\n"))
        .unwrap();
    cache.invalidate_tag("rust-live-tag").await.unwrap();
    assert!(!cache.has("rust-node-value").await.unwrap());
    assert!(!cache.has("rust-value-0").await.unwrap());
    assert_eq!(
        cache.get("rust-keep").await.unwrap(),
        Some(json!("retagged"))
    );
    assert_eq!(
        raw.get::<String>(&side).unwrap().as_deref(),
        Some("rust-unrelated")
    );
    assert!(
        cache
            .set("_tag:protected", json!(1), Options::default())
            .await
            .is_err()
    );
    assert!(
        cache
            .set("rust-control\r\n", json!(1), Options::default())
            .await
            .is_err()
    );
    cache.clear().await.unwrap();
    assert!(!cache.has("rust-keep").await.unwrap());
    assert_eq!(raw.get::<u64>(&version_key).unwrap(), Some(2));
    cache
        .set("rust-current", json!([1, 2]), Options::default())
        .await
        .unwrap();
    assert_eq!(
        raw.get::<String>(&format!("{prefix}v2:rust-current"))
            .unwrap()
            .as_deref(),
        Some("[1,2]")
    );
    for key in [
        side,
        version_key,
        format!("{version_one}rust-legacy"),
        format!("{version_one}rust-keep"),
        format!("{prefix}v2:rust-current"),
    ] {
        raw.delete(&key).unwrap();
    }
    cache.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires live Memcached and MOLECULE_TEST_MEMCACHED_JS_MODULE pointing to the published bond"]
async fn memcached_live_typescript_published_package_interoperates() {
    let endpoint = std::env::var("MEMCACHED_SERVERS").expect("set the isolated Memcached server");
    let prefix = format!("rust-{}:", Uuid::new_v4());
    let native = || {
        Memcached::lazy_typescript(MemcachedOptions::default(), &prefix, &Registry::default())
            .unwrap()
    };
    run_memcached_published_fixture(&endpoint, &prefix, "seed").await;
    let cache = native();
    let long_node_key = format!("rust-node-{}", "segment".repeat(48));
    let long_native_key = format!("rust-native-{}", "segment".repeat(48));
    let long_tag = format!("rust-tag-{}", "segment".repeat(48));
    let long_removed_key = format!("rust-removed-{}", "segment".repeat(48));
    let long_removed_tag = format!("rust-invalidated-{}", "segment".repeat(48));
    assert_eq!(
        cache.get("rust-node").await.unwrap(),
        Some(json!({"writer":"node"}))
    );
    assert_eq!(
        cache
            .get_many(std::slice::from_ref(&long_node_key))
            .await
            .unwrap(),
        BTreeMap::from([(long_node_key.clone(), json!({"writer":"node","long":true}))])
    );
    assert_eq!(
        cache.get(&long_removed_key).await.unwrap(),
        Some(Value::Bool(true))
    );
    cache.invalidate_tag(&long_removed_tag).await.unwrap();
    assert!(!cache.has(&long_removed_key).await.unwrap());
    cache
        .set(
            &long_native_key,
            json!({"writer":"rust","long":true}),
            Options {
                ttl: Some(Duration::from_secs(30)),
                tags: vec![long_tag],
            },
        )
        .await
        .unwrap();
    cache
        .set(
            "rust-native",
            json!({"writer":"rust"}),
            Options {
                tags: vec!["rust-shared".into()],
                ttl: Some(Duration::from_secs(30)),
            },
        )
        .await
        .unwrap();
    cache
        .set(
            "rust-replace",
            json!("after"),
            Options {
                ttl: Some(Duration::from_secs(30)),
                ..Options::default()
            },
        )
        .await
        .unwrap();

    run_memcached_published_fixture(&endpoint, &prefix, "verify").await;
    assert!(!cache.has("rust-native").await.unwrap());
    assert!(!cache.has("rust-node").await.unwrap());
    assert!(!cache.has(&long_node_key).await.unwrap());
    assert!(!cache.has(&long_native_key).await.unwrap());
    let fresh = native();
    assert!(!fresh.has("rust-replace").await.unwrap());
    assert_eq!(
        fresh.get("rust-after-clear").await.unwrap(),
        Some(json!(["node", 2]))
    );
    fresh.delete("rust-after-clear").await.unwrap();
    cache.delete("rust-replace").await.unwrap();
    fresh.close().await.unwrap();
    cache.close().await.unwrap();
    let raw = memcache::Client::connect(format!("memcache://{endpoint}")).unwrap();
    raw.delete(&format!("{prefix}__version__")).unwrap();
}

#[tokio::test]
#[ignore = "requires two live Memcached servers and the published Memcached bond"]
async fn memcached_live_typescript_ketama_interoperates_across_two_servers() {
    let primary = std::env::var("MEMCACHED_SERVERS").expect("set the isolated Memcached server");
    let secondary = std::env::var("MOLECULE_TEST_MEMCACHED_SECONDARY")
        .expect("set a distinct secondary Memcached server");
    assert_ne!(primary, secondary);
    let endpoints = format!("{primary},{secondary}");
    let prefix = format!("rust-{}:", Uuid::new_v4());
    let native = || {
        Memcached::lazy_typescript(
            MemcachedOptions {
                servers: Some(
                    [&primary, &secondary]
                        .into_iter()
                        .map(SecretValue::new)
                        .collect(),
                ),
                ..MemcachedOptions::default()
            },
            &prefix,
            &Registry::default(),
        )
        .unwrap()
    };
    let cache = native();
    cache.ping().await.unwrap();
    let keys = (0..48)
        .map(|index| format!("rust-batch-{index}"))
        .collect::<Vec<_>>();
    let long_keys = (0..16)
        .map(|index| format!("rust-batch-{index}-{}", "segment".repeat(48)))
        .collect::<Vec<_>>();
    for (index, key) in keys.iter().enumerate() {
        cache
            .set(
                key,
                json!({"index":index,"text":"雪"}),
                Options {
                    tags: vec!["rust-batch-tag".into()],
                    ttl: Some(Duration::from_secs(60)),
                },
            )
            .await
            .unwrap();
    }
    for (index, key) in long_keys.iter().enumerate() {
        cache
            .set(
                key,
                json!({"index":index,"long":true}),
                Options {
                    ttl: Some(Duration::from_secs(60)),
                    ..tagged("rust-batch-tag")
                },
            )
            .await
            .unwrap();
    }
    cache
        .set("rust-keep", json!(true), Options::default())
        .await
        .unwrap();
    let direct = [&primary, &secondary]
        .map(|server| memcache::Client::connect(format!("memcache://{server}")).unwrap());
    let physical = keys
        .iter()
        .map(|key| format!("{prefix}v1:{key}"))
        .collect::<Vec<_>>();
    let physical_refs = physical.iter().map(String::as_str).collect::<Vec<_>>();
    let [first, second] = direct
        .each_ref()
        .map(|client| client.gets::<Vec<u8>>(&physical_refs).unwrap());
    assert!(!first.is_empty() && !second.is_empty());
    assert_eq!(first.len() + second.len(), keys.len());
    assert!(first.keys().all(|key| !second.contains_key(key)));
    assert_eq!(cache.get_many(&keys).await.unwrap().len(), keys.len());
    assert_eq!(
        cache.get_many(&long_keys).await.unwrap().len(),
        long_keys.len()
    );

    run_memcached_published_fixture(&endpoints, &prefix, "cluster-exchange").await;
    assert!(cache.get_many(&keys).await.unwrap().is_empty());
    assert!(cache.get_many(&long_keys).await.unwrap().is_empty());
    let node_keys = ["rust-node-object".to_owned(), "rust-node-null".to_owned()];
    let entries = cache.get_many(&node_keys).await.unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries["rust-node-object"], json!({"writer":"node"}));
    assert_eq!(entries["rust-node-null"], Value::Null);
    let long_node_key = format!("rust-node-{}", "segment".repeat(48));
    assert_eq!(
        cache.get(&long_node_key).await.unwrap(),
        Some(json!({"writer":"node","long":true}))
    );
    assert!(cache.delete(&long_node_key).await.unwrap());
    cache.invalidate_tag("rust-node-tag").await.unwrap();
    assert!(cache.get_many(&node_keys).await.unwrap().is_empty());
    assert_eq!(cache.get("rust-keep").await.unwrap(), Some(json!(true)));
    cache.clear().await.unwrap();

    run_memcached_published_fixture(&endpoints, &prefix, "cluster-after-clear").await;
    let fresh = native();
    assert_eq!(
        fresh.get("rust-after-clear").await.unwrap(),
        Some(json!(["node", 2]))
    );
    assert!(fresh.delete("rust-after-clear").await.unwrap());
    fresh.close().await.unwrap();
    cache.close().await.unwrap();
    let version_key = format!("{prefix}__version__");
    let previous_value = format!("{prefix}v1:rust-keep");
    for client in direct {
        client.delete(&version_key).unwrap();
        client.delete(&previous_value).unwrap();
    }
}

async fn run_memcached_published_fixture(endpoints: &str, prefix: &str, phase: &str) {
    let module = std::env::var_os("MOLECULE_TEST_MEMCACHED_JS_MODULE")
        .expect("set the published Memcached entrypoint path");
    let fixture = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/memcached-published-client.mjs"
    );
    let mut command = tokio::process::Command::new("node");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("MEMCACHED_SERVERS", endpoints)
        .arg(fixture)
        .arg(module)
        .arg(prefix)
        .arg(phase)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(8), command.output())
        .await
        .expect("published Memcached client timed out")
        .expect("could not start the published Memcached client");
    assert!(
        output.status.success(),
        "published Memcached client phase {phase} failed with status {}",
        output.status
    );
}

struct FixtureConfig(ConfigValues);

impl ConfigProvider for FixtureConfig {
    fn get(&self, name: &str) -> Option<SecretValue> {
        self.0.get(name).cloned()
    }

    fn get_all(&self) -> ConfigValues {
        self.0.clone()
    }
}

#[tokio::test]
#[ignore = "requires the isolated Memcached backing service in MEMCACHED_SERVERS"]
async fn memcached_live_ambient_settings_and_lifecycle_stay_application_scoped() {
    let url = std::env::var("MEMCACHED_SERVERS").expect("set the isolated Memcached servers");
    let prefix = format!("rust-{}", Uuid::new_v4());
    let bonds = Registry::default();
    let unreachable = Registry::default();
    for (registry, url) in [(&bonds, url.as_str()), (&unreachable, "memcache://")] {
        registry.bond(
            CONFIG,
            Arc::new(FixtureConfig(ConfigValues::from([(
                "MEMCACHED_SERVERS".to_owned(),
                SecretValue::new(url),
            )]))),
        );
    }
    let logs = Arc::new(CacheReadLogs::default());
    let cache = Arc::new(
        Memcached::lazy_in_registry(MemcachedOptions::default(), &prefix, &bonds)
            .unwrap()
            .with_logger(logs.clone()),
    );
    let disconnected =
        Memcached::lazy_in_registry(MemcachedOptions::default(), &prefix, &unreachable).unwrap();
    assert_eq!(disconnected.ping().await, Err(CacheError::Unavailable));
    let unrelated = Memcached::connect(MemcachedOptions::default(), &format!("{prefix}-peer"))
        .await
        .unwrap();
    unrelated
        .set("rust-scope", json!("peer"), Options::default())
        .await
        .unwrap();
    assert!(cache.register_lifecycle(&bonds).is_none());
    let _registrations = cache.register_lifecycle_deferred(&bonds);
    let lifecycle = Arc::new(Lifecycle::default());
    LifecycleClient::new(&bonds)
        .set_provider(lifecycle.clone())
        .unwrap();
    assert!(lifecycle.run_warmup().await.ok);
    lifecycle.mark_ready();
    let _first = lifecycle.readiness().await;
    let readiness = lifecycle.readiness().await;
    assert!(readiness.ready);
    assert_eq!(readiness.checks.len(), 1);
    assert_eq!(readiness.checks[0].name, "cache");
    assert!(!readiness.checks[0].critical);
    assert!(readiness.checks[0].ok);
    assert!(!cache.has("rust-scope").await.unwrap());
    cache
        .set("rust-scope", json!("local"), Options::default())
        .await
        .unwrap();
    cache.delete("rust-scope").await.unwrap();
    let shutdown = lifecycle
        .run_shutdown_hooks(Some("rust-memcached-contract".into()))
        .await;
    assert_eq!(shutdown.hooks.len(), 1);
    assert!(shutdown.hooks[0].ok);
    assert_eq!(cache.ping().await, Err(CacheError::Unavailable));
    assert_eq!(cache.get("rust-closed-key").await.unwrap(), None);
    assert!(!cache.has("rust-closed-key").await.unwrap());
    assert!(
        cache
            .get_many(&["rust-closed-key".to_owned()])
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        *logs.0.lock().unwrap(),
        [
            json!({"message":"Memcached cache read failed","fields":{"operation":"get"}}),
            json!({"message":"Memcached cache read failed","fields":{"operation":"get_many"}}),
        ]
    );
    assert_eq!(
        unrelated.get("rust-scope").await.unwrap(),
        Some(json!("peer"))
    );
    unrelated.delete("rust-scope").await.unwrap();
    unrelated.close().await.unwrap();
}
