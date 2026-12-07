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
