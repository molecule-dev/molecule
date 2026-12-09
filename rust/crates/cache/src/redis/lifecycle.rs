use std::{sync::Arc, time::Duration};

use molecule_api::{
    bond::Registry,
    cache::Cache,
    process_lifecycle::{Check, Hook, PROCESS_LIFECYCLE, Unregister},
};

use super::Redis;

impl Redis {
    /// Register an optional readiness probe and close this cache during application shutdown.
    pub fn register_lifecycle(self: &Arc<Self>, registry: &Registry) -> Option<[Unregister; 2]> {
        let lifecycle = registry.get(PROCESS_LIFECYCLE)?;
        let check_cache = Arc::downgrade(self);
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
        Some([check, shutdown])
    }
}
