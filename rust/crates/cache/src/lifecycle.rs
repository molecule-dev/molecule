use std::{sync::Arc, time::Duration};

use molecule_api::{
    bond::Registry,
    cache::Cache,
    process_lifecycle::{Check, Hook, LifecycleClient, PROCESS_LIFECYCLE, Unregister},
};

pub(crate) fn register_cache<C: Cache + 'static>(
    cache: &Arc<C>,
    registry: &Registry,
) -> Option<[Unregister; 2]> {
    registry.get(PROCESS_LIFECYCLE)?;
    Some(register_cache_deferred(cache, registry))
}

pub(crate) fn register_cache_deferred<C: Cache + 'static>(
    cache: &Arc<C>,
    registry: &Registry,
) -> [Unregister; 2] {
    let lifecycle = LifecycleClient::new(registry);
    let check_cache = Arc::downgrade(cache);
    let shutdown_cache = check_cache.clone();
    let check = lifecycle.register_readiness_check(Check {
        name: "cache".into(),
        critical: false,
        timeout: Some(Duration::from_secs(1)),
        run: Arc::new(move || {
            let cache = check_cache.upgrade();
            Box::pin(async move {
                match cache {
                    Some(cache) => cache.ping().await.is_ok(),
                    None => true,
                }
                .into()
            })
        }),
    });
    let shutdown = lifecycle.register_shutdown_hook(Hook {
        name: "cache".into(),
        order: 20,
        timeout: Some(Duration::from_secs(5)),
        run: Arc::new(move |_| {
            let cache = shutdown_cache.upgrade();
            Box::pin(async move {
                if let Some(cache) = cache {
                    cache.close().await.map_err(|error| error.to_string())?;
                }
                Ok(())
            })
        }),
    });
    [check, shutdown]
}
