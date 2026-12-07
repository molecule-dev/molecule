use std::num::NonZeroUsize;
use std::time::Duration;

use molecule_api::cache::{Cache, CacheError, Options, get_or_set, read};
use molecule_api_cache::{Memcached, Memory, Redis};
use serde_json::{Value, json};
use uuid::Uuid;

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
#[ignore = "requires the isolated Redis backing service in REDIS_URL"]
async fn redis_live_contract() {
    let url = std::env::var("REDIS_URL").expect("set the isolated Redis URL");
    let prefix = format!("rust-{}", Uuid::new_v4());
    let cache = Redis::open(&url, &prefix).await.unwrap();
    let sibling = Redis::open(&url, &format!("{prefix}-parallel"))
        .await
        .unwrap();
    cache_contract(&cache, &sibling, Duration::from_millis(150)).await;
    assert_eq!(cache.ping().await, Err(CacheError::Unavailable));
    assert!(cache.get("recent").await.unwrap().is_none());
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
    cache_contract(&cache, &sibling, Duration::from_secs(2)).await;
}
