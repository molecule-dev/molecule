use std::{
    fs,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    project_archive::{
        CaptureInput, Error, ExternalRestore, ExternalStateProvider, bond_external, external,
        external_providers,
    },
};
use molecule_api_project_archive_external_state_sqlite::{DatabasePaths, KIND, SqliteState};
use rusqlite::{Connection, params};

#[tokio::test]
async fn sqlite_external_state_round_trips_wal_schema_data_and_sequence() {
    let root = tempfile::Builder::new()
        .prefix("rust-sqlite-state-")
        .tempdir()
        .unwrap();
    let source = root.path().join("rust-source.sqlite");
    let database = Connection::open(&source).unwrap();
    database
        .execute_batch(
            "PRAGMA journal_mode=WAL;
         CREATE TABLE rust_notes (
            id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL,
            generated INT GENERATED ALWAYS AS (length(label)) STORED, raw BLOB, weight
         );
         CREATE TABLE rust_events(note_id INTEGER NOT NULL);
         CREATE INDEX rust_label ON rust_notes(label);
         CREATE TRIGGER rust_note_insert AFTER INSERT ON rust_notes
           BEGIN INSERT INTO rust_events(note_id) VALUES (NEW.id); END;",
        )
        .unwrap();
    database
        .execute(
            "INSERT INTO rust_notes(label, raw, weight) VALUES (?1, ?2, ?3)",
            params!["Rust\0note", &[0xff_u8, 0x00, 0x28][..], 1.0_f64],
        )
        .unwrap();
    database
        .execute(
            "INSERT INTO rust_notes(id, label) VALUES (9, 'rust-deleted')",
            [],
        )
        .unwrap();
    database
        .execute("DELETE FROM rust_notes WHERE id = 9", [])
        .unwrap();

    let registry = Registry::default();
    assert!(external_providers(&registry).is_empty());
    let provider = Arc::new(state(vec![source.clone()]));
    bond_external(&registry, provider);
    let provider = external(&registry, KIND).unwrap();
    let snapshot = provider
        .capture(CaptureInput {
            project_id: "rust-project",
            work_dir: root.path(),
        })
        .await
        .unwrap();
    assert_eq!(snapshot.parts.len(), 1);
    assert!(snapshot.parts[0].path.starts_with("database/sqlite/%2F"));
    assert_eq!(snapshot.parts[0].meta.as_ref().unwrap()["engine"], "sqlite");
    let dump = root.path().join("rust-snapshot.sql");
    fs::write(&dump, &snapshot.parts[0].content).unwrap();
    database.close().unwrap();
    fs::rename(&source, root.path().join("rust-original.sqlite")).unwrap();
    let resolver = |path: &str| {
        assert_eq!(path, snapshot.parts[0].path);
        Ok(dump.clone())
    };
    provider
        .restore(ExternalRestore {
            project_id: "rust-project",
            records: &snapshot.records,
            part_path: &resolver,
        })
        .await
        .unwrap();
    let restored = Connection::open(&source).unwrap();
    let row: (String, Vec<u8>, String, i64) = restored
        .query_row(
            "SELECT label, raw, typeof(weight), generated FROM rust_notes WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        row,
        (
            "Rust\0note".to_owned(),
            vec![0xff, 0x00, 0x28],
            "real".to_owned(),
            4
        )
    );
    restored
        .execute("INSERT INTO rust_notes(label) VALUES ('rust-restored')", [])
        .unwrap();
    assert_eq!(restored.last_insert_rowid(), 10);
    let events: i64 = restored
        .query_row("SELECT count(*) FROM rust_events", [], |row| row.get(0))
        .unwrap();
    assert_eq!(events, 3);
}

#[tokio::test]
async fn sqlite_external_state_fails_whole_capture_and_stages_every_database_before_restore() {
    let root = tempfile::Builder::new()
        .prefix("rust-sqlite-state-")
        .tempdir()
        .unwrap();
    let first = root.path().join("rust-first.sqlite");
    let second = root.path().join("rust-second.sqlite");
    create(&first);
    let provider = state(vec![first.clone(), second.clone()]);
    let capture = || CaptureInput {
        project_id: "rust-project",
        work_dir: root.path(),
    };
    assert_eq!(
        provider.capture(capture()).await.err(),
        Some(Error::Unavailable)
    );
    create(&second);
    let archive = provider.capture(capture()).await.unwrap();
    let first_dump = root.path().join("rust-first.sql");
    let second_dump = root.path().join("rust-second.sql");
    fs::write(&first_dump, &archive.parts[0].content).unwrap();
    fs::write(&second_dump, "rust invalid SQL archive").unwrap();
    fs::rename(&first, root.path().join("rust-first-original.sqlite")).unwrap();
    fs::rename(&second, root.path().join("rust-second-original.sqlite")).unwrap();
    let resolver = |name: &str| {
        if name == archive.parts[0].path {
            Ok(first_dump.clone())
        } else {
            Ok(second_dump.clone())
        }
    };
    let restore = || ExternalRestore {
        project_id: "rust-project",
        records: &archive.records,
        part_path: &resolver,
    };
    assert_eq!(
        provider.restore(restore()).await,
        Err(Error::InvalidArtifact)
    );
    assert!(!first.exists() && !second.exists());
    fs::write(&second_dump, &archive.parts[1].content).unwrap();
    provider.restore(restore()).await.unwrap();
    assert!(first.is_file() && second.is_file());
    assert_eq!(provider.restore(restore()).await, Err(Error::InvalidInput));
}

struct Paths(Vec<PathBuf>);

#[async_trait]
impl DatabasePaths for Paths {
    async fn paths(&self, project_id: &str) -> Result<Vec<PathBuf>, Error> {
        assert_eq!(project_id, "rust-project");
        Ok(self.0.clone())
    }
}

fn state(paths: Vec<PathBuf>) -> SqliteState {
    SqliteState::new(
        Arc::new(Paths(paths)),
        NonZeroUsize::new(64 * 1024).unwrap(),
    )
}

fn create(path: &Path) {
    let database = Connection::open(path).unwrap();
    database
        .execute_batch(
            "CREATE TABLE rust_data(value TEXT); INSERT INTO rust_data VALUES ('rust fixture');",
        )
        .unwrap();
}
