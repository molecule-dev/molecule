use std::{
    fs,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use async_trait::async_trait;
use duckdb::Connection as Engine;
use molecule_api::{
    database::{Cell, Database, DatabaseError, ErrorKind},
    project_archive::{CaptureInput, Error, ExternalRestore, ExternalStateProvider},
};
use molecule_api_database_duckdb::{Config, DuckDb, Location};
use molecule_api_database_motherduck::DatabaseName;
use molecule_api_project_archive_external_state_motherduck::{
    Databases, MotherduckState, Operation, Sessions,
};

struct Declaration;

#[async_trait]
impl Databases for Declaration {
    async fn for_project(&self, project: &str) -> Result<Vec<DatabaseName>, Error> {
        if project != "rust-archive-owner" {
            return Ok(Vec::new());
        }
        Ok(vec![DatabaseName::new("rust-archive").unwrap()])
    }
}

struct Local {
    source: PathBuf,
    target: PathBuf,
    restore_sessions: AtomicUsize,
}

#[async_trait]
impl Sessions for Local {
    async fn open(
        &self,
        name: &DatabaseName,
        _: &Path,
        operation: Operation,
    ) -> Result<Box<dyn Database>, Error> {
        assert_eq!(name.as_str(), "rust-archive");
        let path = match operation {
            Operation::Capture => self.source.clone(),
            Operation::Restore => {
                self.restore_sessions.fetch_add(1, Ordering::Relaxed);
                self.target.clone()
            }
        };
        let session = DuckDb::with_native_connection(move || {
            Engine::open(path).map_err(|_| DatabaseError::new(ErrorKind::Connection, None, None))
        })
        .await
        .map_err(|_| Error::Unavailable)?;
        Ok(Box::new(session))
    }
}

#[tokio::test]
async fn motherduck_archive_roundtrips_native_parquet_and_rejects_other_scopes() {
    let working = tempfile::tempdir().unwrap();
    let sessions = Arc::new(Local {
        source: working.path().join("rust-source.duckdb"),
        target: working.path().join("rust-target.duckdb"),
        restore_sessions: AtomicUsize::new(0),
    });
    let source = DuckDb::open(Config {
        location: Location::File(sessions.source.clone()),
    })
    .await
    .unwrap();
    source
        .query(
            "CREATE TABLE fixture (id BIGINT PRIMARY KEY, title VARCHAR NOT NULL, data BLOB);
             INSERT INTO fixture VALUES (1, 'hello', from_hex('000AFF'));
             CREATE INDEX fixture_title ON fixture(title);",
            &[],
        )
        .await
        .unwrap();
    source.close().await;
    let archive = MotherduckState::new(
        Arc::new(Declaration),
        sessions.clone(),
        NonZeroUsize::new(1024 * 1024).unwrap(),
    );
    let exported = archive
        .capture(CaptureInput {
            project_id: "rust-archive-owner",
            work_dir: working.path(),
        })
        .await
        .unwrap();
    assert_eq!(exported.parts.len(), 3);
    let parts = working.path().join("parts");
    for part in &exported.parts {
        let filename = parts.join(&part.path);
        fs::create_dir_all(filename.parent().unwrap()).unwrap();
        fs::write(filename, &part.content).unwrap();
    }
    let resolver = |part: &str| Ok(parts.join(part));
    let restore = |project_id| ExternalRestore {
        project_id,
        records: &exported.records,
        part_path: &resolver,
    };

    let error = archive.restore(restore("rust-stranger")).await.unwrap_err();
    assert_eq!(error, Error::InvalidArtifact);
    assert_eq!(sessions.restore_sessions.load(Ordering::Relaxed), 0);
    let schema = parts.join("database/motherduck/rust-archive/schema.sql");
    let original = fs::read(&schema).unwrap();
    fs::write(&schema, "DROP TABLE fixture;").unwrap();
    assert_eq!(
        archive.restore(restore("rust-archive-owner")).await,
        Err(Error::InvalidArtifact)
    );
    fs::write(
        &schema,
        "CREATE TABLE fixture AS SELECT * FROM read_csv('outside.csv');",
    )
    .unwrap();
    assert_eq!(
        archive.restore(restore("rust-archive-owner")).await,
        Err(Error::InvalidArtifact)
    );
    fs::write(
        &schema,
        "CREATE TABLE fixture (flag VARCHAR DEFAULT current_setting('motherduck_token'));",
    )
    .unwrap();
    assert_eq!(
        archive.restore(restore("rust-archive-owner")).await,
        Err(Error::InvalidArtifact)
    );
    assert_eq!(sessions.restore_sessions.load(Ordering::Relaxed), 0);
    fs::write(&schema, original).unwrap();

    archive
        .restore(restore("rust-archive-owner"))
        .await
        .unwrap();
    assert_eq!(sessions.restore_sessions.load(Ordering::Relaxed), 1);
    let target = DuckDb::open(Config {
        location: Location::File(sessions.target.clone()),
    })
    .await
    .unwrap();
    let result = target
        .query("SELECT id, title, data FROM fixture", &[])
        .await
        .unwrap();
    assert_eq!(result.rows[0]["id"], Cell::Integer(1));
    assert_eq!(result.rows[0]["title"], Cell::Text("hello".into()));
    assert_eq!(result.rows[0]["data"], Cell::Bytes(vec![0, 10, 255]));
    let result = target
        .query(
            "SELECT index_name FROM duckdb_indexes() WHERE index_name = 'fixture_title'",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(
        result.rows[0]["index_name"],
        Cell::Text("fixture_title".into())
    );
}
