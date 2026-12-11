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
    Memcached, MemcachedOptions, Memory, Redis, RedisOptions, register_memcached_definitions,
    register_redis_definitions,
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

#[derive(Clone)]
struct MemcacheItem {
    value: Vec<u8>,
    flags: u32,
    expiry: u32,
    expires_at: Option<std::time::SystemTime>,
    cas: u64,
}

fn memcache_expires_at(expiry: u32) -> Option<std::time::SystemTime> {
    if expiry == 0 {
        None
    } else if expiry <= 30 * 24 * 60 * 60 {
        Some(std::time::SystemTime::now() + Duration::from_secs(expiry as u64))
    } else {
        Some(std::time::UNIX_EPOCH + Duration::from_secs(expiry as u64))
    }
}

#[derive(Default)]
struct MemcacheStubState {
    items: BTreeMap<String, MemcacheItem>,
    next_cas: u64,
}

impl MemcacheStubState {
    fn evict_if_expired(&mut self, key: &str) {
        let expired = self
            .items
            .get(key)
            .and_then(|item| item.expires_at)
            .is_some_and(|at| at <= std::time::SystemTime::now());
        if expired {
            self.items.remove(key);
        }
    }
}

async fn start_memcached_stub() -> (
    std::net::SocketAddr,
    Arc<Mutex<MemcacheStubState>>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let state = Arc::new(Mutex::new(MemcacheStubState {
        items: BTreeMap::new(),
        next_cas: 1,
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state_accept = state.clone();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let state = state_accept.clone();
            tokio::spawn(async move {
                let mut hdr = [0u8; 24];
                loop {
                    if socket.read_exact(&mut hdr).await.is_err() {
                        break;
                    }
                    if hdr[0] != 0x80 {
                        break;
                    }
                    let opcode = hdr[1];
                    let key_len = u16::from_be_bytes([hdr[2], hdr[3]]) as usize;
                    let extras_len = hdr[4] as usize;
                    let body_len = u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]) as usize;
                    let opaque = [hdr[12], hdr[13], hdr[14], hdr[15]];
                    let req_cas = u64::from_be_bytes(hdr[16..24].try_into().unwrap());
                    let mut body = vec![0u8; body_len];
                    if body_len > 0 && socket.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    let extras = &body[..extras_len];
                    let key = String::from_utf8_lossy(&body[extras_len..extras_len + key_len])
                        .into_owned();
                    let val = &body[extras_len + key_len..];

                    let send_resp = |status: u16,
                                     resp_extras: &[u8],
                                     resp_key: &[u8],
                                     resp_val: &[u8],
                                     cas: u64| {
                        let total = (resp_extras.len() + resp_key.len() + resp_val.len()) as u32;
                        let mut out = Vec::with_capacity(24 + total as usize);
                        out.push(0x81);
                        out.push(opcode);
                        out.extend_from_slice(&(resp_key.len() as u16).to_be_bytes());
                        out.push(resp_extras.len() as u8);
                        out.push(0);
                        out.extend_from_slice(&status.to_be_bytes());
                        out.extend_from_slice(&total.to_be_bytes());
                        out.extend_from_slice(&opaque);
                        out.extend_from_slice(&cas.to_be_bytes());
                        out.extend_from_slice(resp_extras);
                        out.extend_from_slice(resp_key);
                        out.extend_from_slice(resp_val);
                        out
                    };

                    let reply: Option<Vec<u8>> = {
                        let mut guard = state.lock().unwrap();
                        if !key.is_empty() {
                            guard.evict_if_expired(&key);
                        }
                        match opcode {
                            // GET (0x00) / GETQ (0x09) / GETK (0x0c) / GETKQ (0x0d)
                            0x00 | 0x09 | 0x0c | 0x0d => {
                                let quiet = matches!(opcode, 0x09 | 0x0d);
                                let with_key = matches!(opcode, 0x0c | 0x0d);
                                if let Some(item) = guard.items.get(&key) {
                                    let rk = if with_key { key.as_bytes() } else { &[] };
                                    Some(send_resp(
                                        0x0000,
                                        &item.flags.to_be_bytes(),
                                        rk,
                                        &item.value,
                                        item.cas,
                                    ))
                                } else if quiet {
                                    None
                                } else {
                                    Some(send_resp(0x0001, &[], &[], b"Not found", 0))
                                }
                            }
                            // SET (0x01)
                            0x01 => {
                                let flags = u32::from_be_bytes(extras[0..4].try_into().unwrap());
                                let expiry = u32::from_be_bytes(extras[4..8].try_into().unwrap());
                                if req_cas != 0 {
                                    match guard.items.get(&key) {
                                        Some(existing) if existing.cas == req_cas => {
                                            guard.next_cas += 1;
                                            let cas = guard.next_cas;
                                            guard.items.insert(
                                                key,
                                                MemcacheItem {
                                                    value: val.to_vec(),
                                                    flags,
                                                    expiry,
                                                    expires_at: memcache_expires_at(expiry),
                                                    cas,
                                                },
                                            );
                                            Some(send_resp(0x0000, &[], &[], &[], cas))
                                        }
                                        Some(_) => {
                                            Some(send_resp(0x0002, &[], &[], b"Key exists", 0))
                                        }
                                        None => Some(send_resp(0x0001, &[], &[], b"Not found", 0)),
                                    }
                                } else {
                                    guard.next_cas += 1;
                                    let cas = guard.next_cas;
                                    guard.items.insert(
                                        key,
                                        MemcacheItem {
                                            value: val.to_vec(),
                                            flags,
                                            expiry,
                                            expires_at: memcache_expires_at(expiry),
                                            cas,
                                        },
                                    );
                                    Some(send_resp(0x0000, &[], &[], &[], cas))
                                }
                            }
                            // ADD (0x02)
                            0x02 => {
                                if guard.items.contains_key(&key) {
                                    Some(send_resp(0x0002, &[], &[], b"Key exists", 0))
                                } else {
                                    let flags =
                                        u32::from_be_bytes(extras[0..4].try_into().unwrap());
                                    let expiry =
                                        u32::from_be_bytes(extras[4..8].try_into().unwrap());
                                    guard.next_cas += 1;
                                    let cas = guard.next_cas;
                                    guard.items.insert(
                                        key,
                                        MemcacheItem {
                                            value: val.to_vec(),
                                            flags,
                                            expiry,
                                            expires_at: memcache_expires_at(expiry),
                                            cas,
                                        },
                                    );
                                    Some(send_resp(0x0000, &[], &[], &[], cas))
                                }
                            }
                            // DELETE (0x04)
                            0x04 => {
                                if guard.items.remove(&key).is_some() {
                                    Some(send_resp(0x0000, &[], &[], &[], 0))
                                } else {
                                    Some(send_resp(0x0001, &[], &[], b"Not found", 0))
                                }
                            }
                            // NOOP (0x0a)
                            0x0a => Some(send_resp(0x0000, &[], &[], &[], 0)),
                            // VERSION (0x0b)
                            0x0b => Some(send_resp(0x0000, &[], &[], b"1.6.0-stub", 0)),
                            // APPEND (0x0e)
                            0x0e => {
                                if guard.items.contains_key(&key) {
                                    guard.next_cas += 1;
                                    let cas = guard.next_cas;
                                    let item = guard.items.get_mut(&key).unwrap();
                                    item.value.extend_from_slice(val);
                                    item.cas = cas;
                                    Some(send_resp(0x0000, &[], &[], &[], cas))
                                } else {
                                    Some(send_resp(0x0005, &[], &[], b"Item not stored", 0))
                                }
                            }
                            _ => Some(send_resp(0x0081, &[], &[], b"Unknown command", 0)),
                        }
                    };
                    if let Some(bytes) = reply
                        && socket.write_all(&bytes).await.is_err()
                    {
                        break;
                    }
                }
            });
        }
    });
    (addr, state, handle)
}

#[tokio::test]
async fn memcached_stub_server_covers_typescript_layout_tags_clear_ttl_and_lifecycle() {
    let definitions = Definitions::default();
    register_memcached_definitions(&definitions);
    let def = definitions.get("MEMCACHED_SERVERS").unwrap();
    assert!(!def.required);
    assert_eq!(def.example.as_deref(), Some("localhost:11211"));

    let (addr, state, server) = start_memcached_stub().await;
    let endpoint = format!("127.0.0.1:{}", addr.port());
    let registry = Registry::default();
    registry.bond(
        CONFIG,
        Arc::new(FixtureConfig(ConfigValues::from([(
            "MEMCACHED_SERVERS".to_owned(),
            SecretValue::new(&endpoint),
        )]))),
    );
    let logs = Arc::new(CacheReadLogs::default());
    let cache = Arc::new(
        Memcached::lazy_typescript(MemcachedOptions::default(), "molecule:", &registry)
            .unwrap()
            .with_logger(logs.clone()),
    );

    // Lifecycle integration (deferred registration -> readiness check & shutdown hook).
    let _regs = cache.register_lifecycle_deferred(&registry);
    let lifecycle = Arc::new(Lifecycle::default());
    LifecycleClient::new(&registry)
        .set_provider(lifecycle.clone())
        .unwrap();
    assert!(lifecycle.run_warmup().await.ok);
    lifecycle.mark_ready();
    let _first = lifecycle.readiness().await;
    let ready = lifecycle.readiness().await;
    assert!(ready.ready);
    assert_eq!(ready.checks.len(), 1);
    assert_eq!(ready.checks[0].name, "cache");
    assert!(!ready.checks[0].critical);
    assert!(ready.checks[0].ok);

    // Legacy plain string written under v1 prefix is readable as Value::String.
    cache
        .set("init", json!(1), Options::default())
        .await
        .unwrap();
    {
        let mut guard = state.lock().unwrap();
        guard.items.insert(
            "molecule:v1:legacy".to_owned(),
            MemcacheItem {
                value: b"plain-text-value".to_vec(),
                flags: 0,
                expiry: 0,
                expires_at: None,
                cas: 99,
            },
        );
    }
    assert_eq!(
        cache.get("legacy").await.unwrap(),
        Some(json!("plain-text-value"))
    );

    // >30d TTL converts to absolute Unix timestamp (> 2_592_000).
    let long_ttl = Duration::from_secs(31 * 24 * 60 * 60);
    cache
        .set(
            "long-ttl",
            json!({"days": 31}),
            Options {
                ttl: Some(long_ttl),
                tags: vec!["tag-a".to_owned()],
            },
        )
        .await
        .unwrap();
    {
        let guard = state.lock().unwrap();
        let stored = guard.items.get("molecule:v1:long-ttl").unwrap();
        assert!(stored.expiry > 1_700_000_000);
    }

    // Re-setting with different tag detaches old tag so invalidate_tag("tag-a") preserves key.
    cache
        .set("long-ttl", json!({"days": 32}), tagged("tag-b"))
        .await
        .unwrap();
    cache.invalidate_tag("tag-a").await.unwrap();
    assert_eq!(
        cache.get("long-ttl").await.unwrap(),
        Some(json!({"days": 32}))
    );
    cache.invalidate_tag("tag-b").await.unwrap();
    assert!(!cache.has("long-ttl").await.unwrap());

    // Reserved keys rejected; get_many / delete / clear version bump work cleanly.
    assert_eq!(
        cache
            .set("_tag:bad", json!(1), Options::default())
            .await
            .unwrap_err(),
        CacheError::InvalidNamespace
    );
    assert_eq!(
        cache
            .set("has space", json!(1), Options::default())
            .await
            .unwrap_err(),
        CacheError::InvalidNamespace
    );
    cache
        .set_many(
            vec![("k1".to_owned(), json!(1)), ("k2".to_owned(), json!(2))],
            Options::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        cache
            .get_many(&["k1".to_owned(), "k2".to_owned(), "missing".to_owned()])
            .await
            .unwrap(),
        BTreeMap::from([("k1".to_owned(), json!(1)), ("k2".to_owned(), json!(2))])
    );
    assert!(cache.delete("k1").await.unwrap());
    assert!(!cache.delete("k1").await.unwrap());

    // Clear increments __version__ from 1 -> 2, isolating v1 keys without touching unrelated prefixes.
    {
        let mut guard = state.lock().unwrap();
        guard.items.insert(
            "other-app:v1:keep".to_owned(),
            MemcacheItem {
                value: b"true".to_vec(),
                flags: 0,
                expiry: 0,
                expires_at: None,
                cas: 100,
            },
        );
    }
    cache.clear().await.unwrap();
    assert!(!cache.has("k2").await.unwrap());
    cache
        .set("after-clear", json!("v2"), Options::default())
        .await
        .unwrap();
    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.items.get("molecule:__version__").unwrap().value, b"2");
        assert!(guard.items.contains_key("molecule:v2:after-clear"));
        assert!(guard.items.contains_key("other-app:v1:keep"));
    }

    // Shutdown hook closes connection; subsequent reads degrade gracefully & log without key leakage.
    let shutdown = lifecycle.run_shutdown_hooks(None).await;
    assert_eq!(shutdown.hooks.len(), 1);
    assert!(shutdown.hooks[0].ok);
    assert_eq!(cache.ping().await, Err(CacheError::Unavailable));
    assert_eq!(cache.get("secret-key-name").await.unwrap(), None);
    assert!(!cache.has("secret-key-name").await.unwrap());
    assert!(
        cache
            .get_many(&["secret-key-name".to_owned()])
            .await
            .unwrap()
            .is_empty()
    );
    assert!(!cache.delete("secret-key-name").await.unwrap());
    cache.invalidate_tag("secret-tag").await.unwrap();
    for entry in logs.0.lock().unwrap().iter() {
        let serialized = entry.to_string();
        assert!(!serialized.contains("secret-key-name"));
        assert!(!serialized.contains("secret-tag"));
    }

    // Native Memcached mode against the same stub server.
    let native = Memcached::open(vec![format!("memcache://{endpoint}")], "native-app")
        .await
        .unwrap();
    let sibling = Memcached::open(vec![format!("memcache://{endpoint}")], "sibling-app")
        .await
        .unwrap();
    cache_contract(&native, &sibling, Duration::from_secs(2)).await;

    server.abort();
}

#[tokio::test]
async fn memcached_stub_two_server_ketama_routes_and_clears_across_shards() {
    let (addr1, state1, server1) = start_memcached_stub().await;
    let (addr2, state2, server2) = start_memcached_stub().await;
    let servers = vec![
        SecretValue::new(format!("127.0.0.1:{}", addr1.port())),
        SecretValue::new(format!("127.0.0.1:{}", addr2.port())),
    ];
    let cache = Memcached::lazy_typescript(
        MemcachedOptions {
            servers: Some(servers),
            ..MemcachedOptions::default()
        },
        "shard:",
        &Registry::default(),
    )
    .unwrap();
    cache.ping().await.unwrap();
    let keys: Vec<String> = (0..24).map(|i| format!("item-{i}")).collect();
    for (i, key) in keys.iter().enumerate() {
        cache.set(key, json!(i), tagged("group")).await.unwrap();
    }
    assert!(!state1.lock().unwrap().items.is_empty());
    assert!(!state2.lock().unwrap().items.is_empty());
    assert_eq!(cache.get_many(&keys).await.unwrap().len(), 24);
    cache.invalidate_tag("group").await.unwrap();
    assert!(cache.get_many(&keys).await.unwrap().is_empty());
    cache.close().await.unwrap();
    server1.abort();
    server2.abort();
}

async fn read_resp_command<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Option<Vec<Vec<u8>>> {
    use tokio::io::AsyncBufReadExt;
    use tokio::io::AsyncReadExt;

    let mut line = String::new();
    let n = reader.read_line(&mut line).await.ok()?;
    if n == 0 {
        return None;
    }
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
    let count: usize = trimmed.strip_prefix('*')?.parse().ok()?;
    let mut parts = Vec::with_capacity(count);
    for _ in 0..count {
        line.clear();
        reader.read_line(&mut line).await.ok()?;
        let len: usize = line
            .trim_end_matches(&['\r', '\n'][..])
            .strip_prefix('$')?
            .parse()
            .ok()?;
        let mut buf = vec![0u8; len + 2];
        reader.read_exact(&mut buf).await.ok()?;
        buf.truncate(len);
        parts.push(buf);
    }
    Some(parts)
}

fn resp_bulk(bytes: &[u8]) -> Vec<u8> {
    let mut out = format!("${}\r\n", bytes.len()).into_bytes();
    out.extend_from_slice(bytes);
    out.extend_from_slice(b"\r\n");
    out
}

fn resp_glob_matches(pattern: &str, text: &[u8]) -> bool {
    let mut literal = Vec::new();
    let mut chars = pattern.chars();
    let mut wildcard_end = false;
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(next) = chars.next() {
                literal.extend_from_slice(next.encode_utf8(&mut [0; 4]).as_bytes());
            }
        } else if c == '*' {
            wildcard_end = true;
            break;
        } else {
            literal.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
        }
    }
    if wildcard_end {
        text.starts_with(&literal)
    } else {
        text == literal.as_slice()
    }
}

fn sha1_hex(data: &[u8]) -> String {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let bit_len = (data.len() as u64) * 8;
    let mut padded = data.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(chunk[i * 4..i * 4 + 4].try_into().unwrap());
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    format!(
        "{:08x}{:08x}{:08x}{:08x}{:08x}",
        h[0], h[1], h[2], h[3], h[4]
    )
}

#[derive(Default)]
struct RedisStubState {
    strings: BTreeMap<Vec<u8>, Vec<u8>>,
    sets: BTreeMap<Vec<u8>, std::collections::BTreeSet<Vec<u8>>>,
    scripts: BTreeMap<String, String>,
    scan_patterns: Vec<String>,
    unlinked: Vec<Vec<u8>>,
}

fn eval_redis_stub_script(
    guard: &mut RedisStubState,
    script: &str,
    keys: &[Vec<u8>],
    argv: &[Vec<u8>],
) -> Vec<u8> {
    if script.contains("next_tags") {
        let prefix = String::from_utf8_lossy(&argv[0]).into_owned();
        let logical = argv[1].clone();
        let body = argv[3].clone();
        let next_tags: Vec<String> = serde_json::from_slice(&argv[4]).unwrap_or_default();
        if let Some(old_raw) = guard.strings.remove(&keys[1])
            && let Ok(old_tags) = serde_json::from_slice::<Vec<String>>(&old_raw)
        {
            for tag in old_tags {
                let tk = format!("{prefix}_tag:{tag}").into_bytes();
                if let Some(set) = guard.sets.get_mut(&tk) {
                    set.remove(&logical);
                }
            }
        }
        guard.strings.insert(keys[0].clone(), body);
        if !next_tags.is_empty() {
            for tag in &next_tags {
                let tk = format!("{prefix}_tag:{tag}").into_bytes();
                guard.sets.entry(tk).or_default().insert(logical.clone());
            }
            guard.strings.insert(keys[1].clone(), argv[4].clone());
        }
        b":1\r\n".to_vec()
    } else if script.contains("local deleted = 0") {
        let prefix = String::from_utf8_lossy(&argv[0]).into_owned();
        let mut deleted = 0usize;
        for (idx, logical) in argv[1..].iter().enumerate() {
            let data_k = &keys[idx * 2];
            let index_k = &keys[idx * 2 + 1];
            if let Some(old_raw) = guard.strings.remove(index_k)
                && let Ok(old_tags) = serde_json::from_slice::<Vec<String>>(&old_raw)
            {
                for tag in old_tags {
                    let tk = format!("{prefix}_tag:{tag}").into_bytes();
                    if let Some(set) = guard.sets.get_mut(&tk) {
                        set.remove(logical);
                    }
                }
            }
            if guard.strings.remove(data_k).is_some() {
                deleted += 1;
            }
        }
        format!(":{deleted}\r\n").into_bytes()
    } else if script.contains("SMEMBERS") {
        let prefix = String::from_utf8_lossy(&argv[0]).into_owned();
        let current = String::from_utf8_lossy(&argv[1]).into_owned();
        let members = guard.sets.remove(&keys[0]).unwrap_or_default();
        for member in members {
            let member_str = String::from_utf8_lossy(&member);
            let index_k = format!("{prefix}_tags:{member_str}").into_bytes();
            let matches = guard
                .strings
                .get(&index_k)
                .and_then(|raw| serde_json::from_slice::<Vec<String>>(raw).ok())
                .is_some_and(|tags| tags.contains(&current));
            if matches {
                if let Some(old_raw) = guard.strings.remove(&index_k)
                    && let Ok(old_tags) = serde_json::from_slice::<Vec<String>>(&old_raw)
                {
                    for tag in old_tags {
                        let tk = format!("{prefix}_tag:{tag}").into_bytes();
                        if let Some(set) = guard.sets.get_mut(&tk) {
                            set.remove(&member);
                        }
                    }
                }
                let data_k = format!("{prefix}{member_str}").into_bytes();
                guard.strings.remove(&data_k);
            }
        }
        b":1\r\n".to_vec()
    } else {
        b":1\r\n".to_vec()
    }
}

async fn start_redis_stub() -> (
    std::net::SocketAddr,
    Arc<Mutex<RedisStubState>>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncWriteExt, BufReader};

    let state = Arc::new(Mutex::new(RedisStubState::default()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state_accept = state.clone();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            let state = state_accept.clone();
            tokio::spawn(async move {
                let (read_half, mut write_half) = socket.into_split();
                let mut reader = BufReader::new(read_half);
                while let Some(args) = read_resp_command(&mut reader).await {
                    let cmd = String::from_utf8_lossy(&args[0]).to_ascii_uppercase();
                    let reply: Vec<u8> = {
                        let mut guard = state.lock().unwrap();
                        match cmd.as_str() {
                            "PING" => b"+PONG\r\n".to_vec(),
                            "CLIENT" | "SELECT" => b"+OK\r\n".to_vec(),
                            "GET" => match guard.strings.get(&args[1]) {
                                Some(val) => resp_bulk(val),
                                None => b"$-1\r\n".to_vec(),
                            },
                            "EXISTS" => {
                                let count = args[1..]
                                    .iter()
                                    .filter(|k| {
                                        guard.strings.contains_key(*k)
                                            || guard.sets.contains_key(*k)
                                    })
                                    .count();
                                format!(":{count}\r\n").into_bytes()
                            }
                            "MGET" => {
                                let mut out = format!("*{}\r\n", args.len() - 1).into_bytes();
                                for k in &args[1..] {
                                    match guard.strings.get(k) {
                                        Some(val) => out.extend_from_slice(&resp_bulk(val)),
                                        None => out.extend_from_slice(b"$-1\r\n"),
                                    }
                                }
                                out
                            }
                            "DEL" | "UNLINK" => {
                                let mut deleted = 0usize;
                                for k in &args[1..] {
                                    if cmd == "UNLINK" {
                                        guard.unlinked.push(k.clone());
                                    }
                                    if guard.strings.remove(k).is_some()
                                        || guard.sets.remove(k).is_some()
                                    {
                                        deleted += 1;
                                    }
                                }
                                format!(":{deleted}\r\n").into_bytes()
                            }
                            "SCAN" => {
                                let mut pattern = "*".to_owned();
                                for pair in args[2..].windows(2) {
                                    if String::from_utf8_lossy(&pair[0])
                                        .eq_ignore_ascii_case("MATCH")
                                    {
                                        pattern = String::from_utf8_lossy(&pair[1]).into_owned();
                                    }
                                }
                                guard.scan_patterns.push(pattern.clone());
                                let matched: Vec<Vec<u8>> = guard
                                    .strings
                                    .keys()
                                    .chain(guard.sets.keys())
                                    .filter(|k| resp_glob_matches(&pattern, k))
                                    .cloned()
                                    .collect();
                                let mut out = b"*2\r\n$1\r\n0\r\n".to_vec();
                                out.extend_from_slice(format!("*{}\r\n", matched.len()).as_bytes());
                                for k in matched {
                                    out.extend_from_slice(&resp_bulk(&k));
                                }
                                out
                            }
                            "SCRIPT" => {
                                let sub = args
                                    .get(1)
                                    .map(|s| String::from_utf8_lossy(s).to_ascii_uppercase())
                                    .unwrap_or_default();
                                if sub == "LOAD"
                                    && let Some(body) = args.get(2)
                                {
                                    let sha = sha1_hex(body);
                                    guard.scripts.insert(
                                        sha.clone(),
                                        String::from_utf8_lossy(body).into_owned(),
                                    );
                                    resp_bulk(sha.as_bytes())
                                } else {
                                    b"-ERR unsupported script command\r\n".to_vec()
                                }
                            }
                            "EVALSHA" => {
                                let sha = String::from_utf8_lossy(&args[1]).into_owned();
                                if let Some(script) = guard.scripts.get(&sha).cloned() {
                                    let numkeys: usize =
                                        String::from_utf8_lossy(&args[2]).parse().unwrap_or(0);
                                    let keys = &args[3..3 + numkeys];
                                    let argv = &args[3 + numkeys..];
                                    eval_redis_stub_script(&mut guard, &script, keys, argv)
                                } else {
                                    b"-NOSCRIPT No matching script\r\n".to_vec()
                                }
                            }
                            "EVAL" => {
                                let script = String::from_utf8_lossy(&args[1]).into_owned();
                                let numkeys: usize =
                                    String::from_utf8_lossy(&args[2]).parse().unwrap_or(0);
                                let keys = &args[3..3 + numkeys];
                                let argv = &args[3 + numkeys..];
                                eval_redis_stub_script(&mut guard, &script, keys, argv)
                            }
                            _ => b"-ERR unsupported\r\n".to_vec(),
                        }
                    };
                    if write_half.write_all(&reply).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    (addr, state, handle)
}

#[tokio::test]
async fn redis_stub_server_covers_precedence_read_degradation_scan_clear_and_lifecycle() {
    // 1. Secret definition registration parity.
    let definitions = Definitions::default();
    register_redis_definitions(&definitions);
    let def = definitions.get("REDIS_URL").unwrap();
    assert!(!def.required);
    assert_eq!(def.example.as_deref(), Some("redis://localhost:6379"));

    // 2. Explicit config beats ambient REDIS_URL; discrete fields fill from ambient when omitted.
    let ambient = |key: &str| match key {
        "REDIS_URL" => Some(SecretValue::new("redis://ambient.invalid:6380/2")),
        "REDIS_HOST" => Some(SecretValue::new("ambient-host.invalid")),
        "REDIS_PORT" => Some(SecretValue::new("6381")),
        "REDIS_PASSWORD" => Some(SecretValue::new("ambient-pass")),
        _ => None,
    };
    let from_ambient_url = RedisOptions::default().raw_client_with(ambient).unwrap();
    assert_eq!(
        format!("{:?}", from_ambient_url.get_connection_info().addr()),
        r#"Tcp("ambient.invalid", 6380)"#
    );
    assert_eq!(
        from_ambient_url.get_connection_info().redis_settings().db(),
        2
    );

    let explicit_host = RedisOptions {
        host: Some("explicit-host.invalid".to_owned()),
        ..RedisOptions::default()
    }
    .raw_client_with(ambient)
    .unwrap();
    assert_eq!(
        format!("{:?}", explicit_host.get_connection_info().addr()),
        r#"Tcp("explicit-host.invalid", 6381)"#
    );
    assert_eq!(
        explicit_host
            .get_connection_info()
            .redis_settings()
            .password(),
        Some("ambient-pass")
    );

    let explicit_url = RedisOptions {
        url: Some(SecretValue::new("redis://direct.invalid:6390/4")),
        host: Some("ignored.invalid".to_owned()),
        ..RedisOptions::default()
    }
    .raw_client_with(ambient)
    .unwrap();
    assert_eq!(
        format!("{:?}", explicit_url.get_connection_info().addr()),
        r#"Tcp("direct.invalid", 6390)"#
    );
    assert_eq!(explicit_url.get_connection_info().redis_settings().db(), 4);

    // 3. Real RESP2 loopback stub server covering lazy_typescript_in_registry, tags, glob-escaped SCAN+UNLINK clear, legacy strings, lifecycle, and closed-read degradation.
    let (addr, state, server) = start_redis_stub().await;
    let url = format!("redis://127.0.0.1:{}/0", addr.port());
    let registry = Registry::default();
    registry.bond(
        CONFIG,
        Arc::new(FixtureConfig(ConfigValues::from([(
            "REDIS_URL".to_owned(),
            SecretValue::new(&url),
        )]))),
    );
    let logs = Arc::new(CacheReadLogs::default());
    let prefix = "app:[prod]*:";
    let cache = Arc::new(
        Redis::lazy_typescript_in_registry(RedisOptions::default(), prefix, &registry)
            .unwrap()
            .with_logger(logs.clone()),
    );

    let _regs = cache.register_lifecycle_deferred(&registry);
    let lifecycle = Arc::new(Lifecycle::default());
    LifecycleClient::new(&registry)
        .set_provider(lifecycle.clone())
        .unwrap();
    assert!(lifecycle.run_warmup().await.ok);
    lifecycle.mark_ready();
    let _first = lifecycle.readiness().await;
    let ready = lifecycle.readiness().await;
    assert!(ready.ready);
    assert_eq!(ready.checks.len(), 1);
    assert_eq!(ready.checks[0].name, "cache");
    assert!(!ready.checks[0].critical);
    assert!(ready.checks[0].ok);

    // Reserved keys rejected before touching Redis.
    assert_eq!(
        cache.get("_tag:x").await.unwrap_err(),
        CacheError::InvalidNamespace
    );
    assert_eq!(
        cache
            .set("_tags:x", json!(1), Options::default())
            .await
            .unwrap_err(),
        CacheError::InvalidNamespace
    );
    assert_eq!(
        cache
            .set(
                "overflow-ttl",
                json!(1),
                Options {
                    ttl: Some(Duration::from_millis(u64::MAX)),
                    ..Options::default()
                }
            )
            .await
            .unwrap_err(),
        CacheError::InvalidExpiration
    );

    // Legacy plain string + sibling prefix key seeded directly in stub store.
    {
        let mut guard = state.lock().unwrap();
        guard.strings.insert(
            format!("{prefix}legacy").into_bytes(),
            b"raw-plain".to_vec(),
        );
        guard
            .strings
            .insert(b"other:keep".to_vec(), b"neighbor".to_vec());
    }
    assert_eq!(cache.get("legacy").await.unwrap(), Some(json!("raw-plain")));
    assert!(cache.has("legacy").await.unwrap());

    // Tagged set, tag replacement detaching old tag, get_many, delete_many, invalidate_tag.
    cache
        .set("item", json!({"v": 1}), tagged("old"))
        .await
        .unwrap();
    cache
        .set("item", json!({"v": 2}), tagged("cur"))
        .await
        .unwrap();
    cache.invalidate_tag("old").await.unwrap();
    assert_eq!(cache.get("item").await.unwrap(), Some(json!({"v": 2})));
    cache
        .set("second", json!(true), tagged("cur"))
        .await
        .unwrap();
    assert_eq!(
        cache
            .get_many(&["item".to_owned(), "second".to_owned(), "absent".to_owned()])
            .await
            .unwrap(),
        BTreeMap::from([
            ("item".to_owned(), json!({"v": 2})),
            ("second".to_owned(), json!(true)),
        ])
    );
    cache.invalidate_tag("cur").await.unwrap();
    assert!(!cache.has("item").await.unwrap());
    assert!(!cache.has("second").await.unwrap());

    // Scoped clear escapes glob metacharacters (`[`, `]`, `*`) in MATCH and preserves sibling keys.
    cache
        .set("stay-until-clear", json!(42), Options::default())
        .await
        .unwrap();
    cache.clear().await.unwrap();
    assert!(!cache.has("stay-until-clear").await.unwrap());
    {
        let guard = state.lock().unwrap();
        assert_eq!(
            guard.scan_patterns.last().map(String::as_str),
            Some(r"app:\[prod\]\*:*")
        );
        assert_eq!(
            guard
                .strings
                .get(b"other:keep".as_slice())
                .map(Vec::as_slice),
            Some(b"neighbor".as_slice())
        );
    }

    // Shutdown closes client; reads degrade to None/false/empty and log without leaking keys.
    let shutdown = lifecycle.run_shutdown_hooks(None).await;
    assert_eq!(shutdown.hooks.len(), 1);
    assert!(shutdown.hooks[0].ok);
    assert_eq!(cache.ping().await, Err(CacheError::Unavailable));
    assert_eq!(cache.get("private-redis-key").await.unwrap(), None);
    assert!(!cache.has("private-redis-key").await.unwrap());
    assert!(
        cache
            .get_many(&["private-redis-key".to_owned()])
            .await
            .unwrap()
            .is_empty()
    );
    let logged = logs.0.lock().unwrap();
    assert_eq!(logged.len(), 3);
    for entry in logged.iter() {
        assert!(!entry.to_string().contains("private-redis-key"));
    }

    server.abort();
}
