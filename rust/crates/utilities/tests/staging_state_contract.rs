use std::fs;
use std::num::NonZeroU16;
use std::path::PathBuf;
use std::sync::{Arc, Barrier};

use molecule_api::staging::Urls;
use molecule_api_utilities::staging_state::{Environment, Ports, State, StateError, Status, Store};
use serde_json::{Value, json};
use uuid::Uuid;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let directory = std::env::temp_dir().join(format!("rust-staging-{}", Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        Self(directory)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _cleanup = fs::remove_dir_all(&self.0);
    }
}

fn port(number: u16) -> NonZeroU16 {
    NonZeroU16::new(number).unwrap()
}

fn record(slug: &str) -> Environment {
    Environment {
        slug: slug.to_owned(),
        branch: format!("preview/{slug}"),
        driver: "docker-compose".to_owned(),
        created_at: "2026-12-07T08:00:00.000Z".to_owned(),
        updated_at: "2026-12-07T08:01:00.000Z".to_owned(),
        urls: Urls::default(),
        ports: Ports::default(),
        status: Status::Creating,
        driver_meta: Some(serde_json::from_value(json!({"fixture":"rust-preview"})).unwrap()),
    }
}

#[test]
fn staging_state_roundtrips_typescript_shape_and_refuses_corrupt_updates() {
    let fixture = Fixture::new();
    let store = Store::new(&fixture.0);
    assert_eq!(store.state_path(), fixture.0.join(".molecule/staging.json"));
    assert!(store.load().unwrap().environments.is_empty());
    let mut entry = record("rust-first");
    entry.status = Status::Running;
    entry.urls.api = Some("http://127.0.0.1:41000/api".to_owned());
    entry.ports.api = Some(port(41_000));
    store.add(entry.clone()).unwrap();
    let path = store.state_path();
    let snapshot = fs::read_to_string(&path).unwrap();
    assert!(snapshot.ends_with('\n'));
    assert_eq!(
        serde_json::from_str::<Value>(&snapshot).unwrap(),
        json!({
            "version":1,"environments":{"rust-first":{
                "slug":"rust-first","branch":"preview/rust-first","driver":"docker-compose",
                "createdAt":"2026-12-07T08:00:00.000Z","updatedAt":"2026-12-07T08:01:00.000Z",
                "urls":{"api":"http://127.0.0.1:41000/api"},"ports":{"api":41000},
                "status":"running","driverMeta":{"fixture":"rust-preview"},
            }},
        })
    );
    assert_eq!(store.get("rust-first").unwrap(), Some(entry));
    assert_eq!(
        store
            .allocate_ports(port(41_000)..=port(41_003))
            .unwrap()
            .api,
        Some(port(41_001))
    );
    store.add(record("rust-a")).unwrap();
    let entries = store.list().unwrap();
    assert_eq!(
        entries
            .iter()
            .map(|record| record.slug.as_str())
            .collect::<Vec<_>>(),
        ["rust-first", "rust-a"]
    );
    store.remove("rust-first").unwrap();
    assert_eq!(
        store
            .allocate_ports(port(41_000)..=port(41_003))
            .unwrap()
            .api,
        Some(port(41_000))
    );

    fs::write(&path, "{partial").unwrap();
    assert!(matches!(
        store.add(record("rust-cannot-overwrite")),
        Err(StateError::InvalidJson(_))
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "{partial");
    fs::write(&path, r#"{"version":2,"environments":{}}"#).unwrap();
    assert!(matches!(
        store.load(),
        Err(StateError::UnsupportedVersion(2))
    ));
}

#[test]
fn staging_state_reopens_upserts_and_persists_typescript_inventory() {
    let fixture = Fixture::new();
    let store = Store::new(&fixture.0);
    assert!(store.get("rust-absent").unwrap().is_none());
    store.remove("rust-absent").unwrap();
    assert_eq!(
        fs::read_to_string(store.state_path()).unwrap(),
        "{\n  \"version\": 1,\n  \"environments\": {}\n}\n"
    );

    fs::write(
        store.state_path(),
        r#"{"version":1,"environments":{
          "rust-z":{"slug":"rust-z","branch":"preview/rust-z","driver":"docker-compose",
          "createdAt":"2026-12-07T08:00:00.000Z","updatedAt":"2026-12-07T08:00:01.000Z",
          "urls":{},"ports":{"app":42001,"db":42003},"status":"creating"},
          "rust-a":{"slug":"rust-a","branch":"preview/rust-a","driver":"docker-compose",
          "createdAt":"2026-12-07T08:00:02.000Z","updatedAt":"2026-12-07T08:00:03.000Z",
          "urls":{},"ports":{},"status":"stopped"}}}"#,
    )
    .unwrap();
    let mut state = store.load().unwrap();
    assert_eq!(state.version(), 1);
    assert_eq!(
        state.environments.keys().collect::<Vec<_>>(),
        ["rust-z", "rust-a"]
    );
    assert_eq!(
        store.allocate_ports(port(42_000)..=port(42_004)).unwrap(),
        Ports {
            api: Some(port(42_000)),
            app: Some(port(42_002)),
            db: Some(port(42_004))
        }
    );

    state.environments["rust-z"].status = Status::Running;
    store.add(state.environments["rust-z"].clone()).unwrap();
    assert_eq!(Store::new(&fixture.0).load().unwrap(), state);
    store.save(&State::default()).unwrap();
    assert!(Store::new(&fixture.0).list().unwrap().is_empty());
}

#[test]
fn staging_reservations_allocate_unique_ports_under_contention() {
    let fixture = Fixture::new();
    let barrier = Arc::new(Barrier::new(8));
    std::thread::scope(|scope| {
        for index in 0..8 {
            let barrier = barrier.clone();
            let path = &fixture.0;
            scope.spawn(move || {
                let store = Store::new(path);
                barrier.wait();
                store
                    .reserve(
                        record(&format!("rust-review-{index}")),
                        port(42_000)..=port(42_023),
                    )
                    .unwrap();
            });
        }
    });
    let store = Store::new(&fixture.0);
    let entries = store.list().unwrap();
    assert_eq!(entries.len(), 8);
    let mut ports = entries
        .iter()
        .flat_map(|entry| {
            [
                entry.ports.api.unwrap(),
                entry.ports.app.unwrap(),
                entry.ports.db.unwrap(),
            ]
        })
        .collect::<Vec<_>>();
    ports.sort_unstable();
    assert_eq!(ports, (42_000..=42_023).map(port).collect::<Vec<_>>());
    assert!(matches!(
        store.allocate_ports(port(42_000)..=port(42_023)),
        Err(StateError::InsufficientPorts)
    ));
    let mut conflicting = record("rust-conflict");
    conflicting.ports.api = Some(port(42_000));
    assert!(
        matches!(store.add(conflicting), Err(StateError::PortConflict(value)) if value == port(42_000))
    );
    assert_eq!(store.list().unwrap(), entries);
}
