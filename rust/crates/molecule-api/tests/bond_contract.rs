use std::sync::Arc;
use std::thread;

use molecule_api::bond::{Category, MissingBond, Registry};

trait Provider: Send + Sync {
    fn value(&self) -> u8;
}

struct Value(u8);

impl Provider for Value {
    fn value(&self) -> u8 {
        self.0
    }
}

const CACHE: Category<dyn Provider> = Category::new("cache");
const QUEUE: Category<dyn Provider> = Category::new("queue");

#[test]
fn resolves_singletons_and_named_bonds_with_independent_category_and_app_scope() {
    let registry = Registry::default();
    registry.bond(CACHE, Arc::new(Value(1)));
    registry.bond_named(CACHE, "first", Arc::new(Value(2)));
    registry.bond_named(QUEUE, "first", Arc::new(Value(3)));

    assert_eq!(registry.require(CACHE).unwrap().value(), 1);
    assert_eq!(registry.require_named(CACHE, "first").unwrap().value(), 2);
    assert_eq!(registry.named(QUEUE)["first"].value(), 3);
    assert!(matches!(
        registry.require(QUEUE),
        Err(MissingBond { name: None, .. })
    ));
    assert!(Registry::default().get(CACHE).is_none());

    registry.clear(CACHE);
    assert!(registry.get(CACHE).is_none());
    assert!(registry.named(CACHE).is_empty());
    assert_eq!(registry.unbond_named(QUEUE, "first").unwrap().value(), 3);
}

#[test]
fn readers_keep_their_provider_when_other_threads_replace_it() {
    let registry = Arc::new(Registry::default());
    registry.bond(CACHE, Arc::new(Value(1)));
    let current = registry.require(CACHE).unwrap();
    let writer = Arc::clone(&registry);
    thread::spawn(move || {
        assert_eq!(writer.bond(CACHE, Arc::new(Value(2))).unwrap().value(), 1);
    })
    .join()
    .unwrap();
    assert_eq!(current.value(), 1);
    assert_eq!(registry.unbond(CACHE).unwrap().value(), 2);
    assert!(registry.get(CACHE).is_none());
}

#[test]
fn strict_registration_is_atomic_and_startup_lists_named_only_and_missing_bonds() {
    use molecule_api::bond::{AlreadyBonded, Configure};

    let registry = Arc::new(Registry::default());
    registry.expect_bond(CACHE);
    registry.expect_bond(QUEUE);
    registry.configure(Configure {
        strict: Some(true),
        verbose: None,
    });
    registry.configure(Configure {
        strict: None,
        verbose: Some(true),
    });
    assert!(registry.config().strict);
    assert!(registry.config().verbose);

    registry
        .register_named(QUEUE, "shared", Arc::new(Value(4)))
        .unwrap();
    let requirements = registry.validate_bonds().unwrap_err();
    assert_eq!(requirements.missing, ["cache"]);
    assert_eq!(requirements.named_only, ["queue"]);
    assert_eq!(
        registry
            .register_named(QUEUE, "shared", Arc::new(Value(8)))
            .err(),
        Some(AlreadyBonded {
            category: "queue",
            name: Some("shared".into())
        }),
    );

    let attempts = (1..=4)
        .map(|index| {
            let registry = registry.clone();
            std::thread::spawn(move || registry.register(CACHE, Arc::new(Value(index))).is_ok())
        })
        .collect::<Vec<_>>();
    let successful = attempts
        .into_iter()
        .map(|attempt| attempt.join().unwrap())
        .filter(|ok| *ok)
        .count();
    assert_eq!(successful, 1);
    assert_eq!(registry.validate_bonds().unwrap_err().named_only, ["queue"]);
    registry.unexpect_bond(QUEUE);
    registry.validate_bonds().unwrap();

    registry.reset();
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["cache"]);
    assert!(registry.config().strict);
    assert!(registry.named(QUEUE).is_empty());
    assert!(Registry::default().validate_bonds().is_ok());
}

#[tokio::test]
async fn lazy_bond_handles_resolve_replacements_and_allow_missing_analytics() {
    use async_trait::async_trait;
    use molecule_api::{
        analytics::{ANALYTICS, Analytics, AnalyticsError, Event, PageView, User},
        logger::{Entry, LOGGER, Level, Logger},
    };

    #[derive(Default)]
    struct Capture(std::sync::Mutex<Vec<String>>);

    impl Logger for Capture {
        fn emit(&self, entry: Entry<'_>) {
            self.0.lock().unwrap().push(entry.message.to_owned());
        }
    }

    #[async_trait]
    impl Analytics for Capture {
        async fn identify(&self, user: User) -> Result<(), AnalyticsError> {
            self.0.lock().unwrap().push(user.user_id);
            Ok(())
        }
        async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
            self.0.lock().unwrap().push(event.name);
            Ok(())
        }
        async fn page(&self, view: PageView) -> Result<(), AnalyticsError> {
            self.0.lock().unwrap().push(view.name.unwrap_or_default());
            Ok(())
        }
    }

    let registry = Arc::new(Registry::default());
    let logger = registry.logger();
    let analytics = registry.analytics();
    analytics
        .track(Event {
            name: "unbound".into(),
            ..Default::default()
        })
        .await
        .unwrap();

    let first = Arc::new(Capture::default());
    registry.register(LOGGER, first.clone()).unwrap();
    registry.register(ANALYTICS, first.clone()).unwrap();
    logger.emit(Entry {
        level: Level::Trace,
        message: "ready",
        fields: &Default::default(),
    });
    analytics
        .track(Event {
            name: "event".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(&*first.0.lock().unwrap(), &["ready", "event"]);

    let replacement = Arc::new(Capture::default());
    registry.register(LOGGER, replacement.clone()).unwrap();
    registry.register(ANALYTICS, replacement.clone()).unwrap();
    logger.emit(Entry {
        level: Level::Info,
        message: "swapped",
        fields: &Default::default(),
    });
    analytics
        .identify(User {
            user_id: "actor".into(),
            email: None,
            name: None,
            traits: None,
        })
        .await
        .unwrap();
    analytics
        .page(PageView {
            name: Some("home".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        &*replacement.0.lock().unwrap(),
        &["swapped", "actor", "home"]
    );
}
