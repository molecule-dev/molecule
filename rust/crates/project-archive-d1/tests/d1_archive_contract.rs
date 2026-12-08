use std::{
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::project_archive::{
    CaptureInput, Error, ExternalRecord, ExternalRestore, ExternalStateProvider,
};
use molecule_api_project_archive_external_state_d1::{D1State, DatabaseNames, Target};
use molecule_api_project_archive_process::command;
use serde_json::{Value, json};

const PROJECT: &str = "rust-d1-project";
const DATABASE: &str = "rust-d1-archive";

struct Declared(Vec<String>);

#[async_trait]
impl DatabaseNames for Declared {
    async fn database_names(&self, project_id: &str) -> Result<Vec<String>, Error> {
        if project_id != PROJECT {
            return Err(Error::InvalidInput);
        }
        Ok(self.0.clone())
    }
}

fn provider(names: &[&str], maximum: usize) -> D1State {
    D1State::new(
        Arc::new(Declared(names.iter().map(|name| (*name).into()).collect())),
        NonZeroUsize::new(maximum).unwrap(),
    )
}

#[tokio::test]
async fn d1_archive_rejects_unsafe_names_records_and_empty_sql_before_cli() {
    let work = tempfile::tempdir().unwrap();
    let input = || CaptureInput {
        project_id: PROJECT,
        work_dir: work.path(),
    };
    assert!(
        provider(&[], 32)
            .capture(input())
            .await
            .unwrap()
            .parts
            .is_empty()
    );
    for name in ["", "--local", "../other", "rust/name"] {
        assert_eq!(
            provider(&[name], 32).capture(input()).await.err(),
            Some(Error::InvalidInput)
        );
    }
    assert_eq!(
        provider(&[DATABASE, DATABASE], 32)
            .capture(input())
            .await
            .err(),
        Some(Error::DuplicatePath)
    );

    let archive = ExternalRecord {
        kind: "d1".into(),
        id: DATABASE.into(),
        part: Some(format!("database/d1/{DATABASE}.sql")),
        detail: None,
    };
    let empty = work.path().join("empty.sql");
    std::fs::write(&empty, "\n\t").unwrap();
    let resolve = |_: &str| Ok(empty.clone());
    let restore = |part_path| ExternalRestore {
        project_id: PROJECT,
        records: std::slice::from_ref(&archive),
        part_path,
    };
    let state = provider(&[DATABASE], 32);
    assert_eq!(
        state.restore(restore(&resolve)).await,
        Err(Error::InvalidArtifact)
    );
    let reject = |_: &str| panic!("unknown databases never resolve archived parts");
    assert_eq!(
        provider(&["rust-another"], 32)
            .restore(restore(&reject))
            .await,
        Err(Error::InvalidInput)
    );
    std::fs::write(&empty, [b'x'; 33]).unwrap();
    assert_eq!(
        state.restore(restore(&resolve)).await,
        Err(Error::SizeLimit)
    );
}

#[tokio::test]
#[ignore = "requires Wrangler and its local D1 engine"]
async fn d1_archive_local_engine_roundtrips_rows_keys_triggers_and_indexes() {
    let wrangler = PathBuf::from(std::env::var_os("MOLECULE_TEST_WRANGLER").unwrap());
    let work = tempfile::tempdir().unwrap();
    let config = work.path().join("wrangler.json");
    std::fs::write(
        &config,
        json!({
            "name": "rust-d1-fixture",
            "compatibility_date": "2025-08-01",
            "d1_databases": [{
                "binding": "DB",
                "database_name": DATABASE,
                "database_id": "d409cde3-0eca-4651-894f-971a4acea9ca"
            }]
        })
        .to_string(),
    )
    .unwrap();
    let provider = provider(&[DATABASE], 1024 * 1024)
        .with_wrangler(wrangler.clone())
        .unwrap()
        .with_config(config.clone())
        .unwrap()
        .with_target(Target::Local)
        .unwrap();
    let fixture = Engine { wrangler, config };

    fixture.query(
        "CREATE TABLE notes(id INTEGER PRIMARY KEY, note TEXT NOT NULL, data BLOB); \
         CREATE TABLE history(note_id INTEGER NOT NULL REFERENCES notes(id)); \
         CREATE INDEX notes_note_idx ON notes(note); \
         CREATE TRIGGER notes_history AFTER INSERT ON notes BEGIN INSERT INTO history VALUES (new.id); END; \
         INSERT INTO notes VALUES(7, 'it''s Rust', x'0001ff');"
    ).await;
    let result = provider
        .capture(CaptureInput {
            project_id: PROJECT,
            work_dir: work.path(),
        })
        .await
        .unwrap();
    assert_eq!(result.records.len(), 1);
    assert_eq!(result.parts.len(), 1);
    assert_eq!(result.parts[0].path, format!("database/d1/{DATABASE}.sql"));
    assert_eq!(result.parts[0].meta.as_ref().unwrap()["source"], DATABASE);
    let saved = work.path().join("captured.sql");
    std::fs::write(&saved, &result.parts[0].content).unwrap();

    fixture
        .query("DROP TRIGGER notes_history; DROP TABLE history; DROP TABLE notes;")
        .await;
    provider
        .restore(ExternalRestore {
            project_id: PROJECT,
            records: &result.records,
            part_path: &|_| Ok(saved.clone()),
        })
        .await
        .unwrap();
    assert_eq!(
        fixture
            .query("SELECT id, note, hex(data) AS bytes FROM notes;")
            .await,
        json!([{"id":7,"note":"it's Rust","bytes":"0001FF"}]),
    );
    assert_eq!(
        fixture.query("SELECT name FROM sqlite_schema WHERE name IN ('notes_note_idx','notes_history') ORDER BY name;").await,
        json!([{"name":"notes_history"},{"name":"notes_note_idx"}]),
    );
    fixture
        .query("INSERT INTO notes VALUES(8, 'restored', x'ff');")
        .await;
    assert_eq!(
        fixture
            .query("SELECT note_id FROM history ORDER BY note_id;")
            .await,
        json!([{"note_id":7},{"note_id":8}]),
    );
    assert_eq!(
        fixture.query("PRAGMA foreign_key_list(history);").await[0]["table"],
        "notes",
    );
}

struct Engine {
    wrangler: PathBuf,
    config: PathBuf,
}

impl Engine {
    async fn query(&self, sql: &str) -> Value {
        let directory = self.config.parent().unwrap_or(Path::new("/"));
        let mut wrangler = command(&self.wrangler);
        wrangler
            .current_dir(directory)
            .env("XDG_CONFIG_HOME", directory)
            .env("WRANGLER_SEND_METRICS", "false")
            .args(["d1", "execute", DATABASE, "--local"])
            .arg("--config")
            .arg(&self.config)
            .args(["--json", "--command", sql]);
        let output = molecule_api_project_archive_process::capture(
            wrangler,
            1024 * 1024,
            std::time::Duration::from_secs(30),
        )
        .await
        .expect("local D1 query succeeded");
        let results: Value = serde_json::from_slice(&output).unwrap();
        results[0]["results"].clone()
    }
}
