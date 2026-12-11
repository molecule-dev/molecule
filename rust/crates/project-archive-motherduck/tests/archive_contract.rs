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
    DEFAULT_TOKEN_ENV, Databases, KIND, MotherduckState, Native, Operation, Sessions,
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

#[tokio::test]
async fn motherduck_archive_handles_multi_db_empty_declarations_env_tokens_and_part_validation() {
    assert_eq!(KIND, "motherduck");
    assert_eq!(DEFAULT_TOKEN_ENV, "MOTHERDUCK_TOKEN");

    let working = tempfile::tempdir().unwrap();

    // Native lazy env token validation rejects missing or empty tokens before opening DuckDB.
    let missing_env = Native::from_env(
        working.path().to_path_buf(),
        Some("MOLECULE_NONEXISTENT_MOTHERDUCK_TOKEN_TEST".into()),
    );
    assert!(matches!(
        missing_env
            .open(
                &DatabaseName::new("alpha").unwrap(),
                working.path(),
                Operation::Capture
            )
            .await,
        Err(Error::InvalidInput)
    ));
    let empty_token = Native::new(working.path().to_path_buf(), String::new());
    assert!(matches!(
        empty_token
            .open(
                &DatabaseName::new("alpha").unwrap(),
                working.path(),
                Operation::Capture
            )
            .await,
        Err(Error::InvalidInput)
    ));

    struct MapDeclaration;
    #[async_trait]
    impl Databases for MapDeclaration {
        async fn for_project(&self, project: &str) -> Result<Vec<DatabaseName>, Error> {
            match project {
                "empty" => Ok(Vec::new()),
                "dup" => Ok(vec![
                    DatabaseName::new("md:same").unwrap(),
                    DatabaseName::new("same").unwrap(),
                ]),
                "multi" => Ok(vec![
                    DatabaseName::new("md:alpha").unwrap(),
                    DatabaseName::new("beta").unwrap(),
                ]),
                _ => Ok(Vec::new()),
            }
        }
    }

    struct MultiSessions {
        root: PathBuf,
        opens: AtomicUsize,
    }
    #[async_trait]
    impl Sessions for MultiSessions {
        async fn open(
            &self,
            name: &DatabaseName,
            _: &Path,
            operation: Operation,
        ) -> Result<Box<dyn Database>, Error> {
            self.opens.fetch_add(1, Ordering::Relaxed);
            let role = match operation {
                Operation::Capture => "src",
                Operation::Restore => "dst",
            };
            let path = self.root.join(format!("{role}-{}.duckdb", name.as_str()));
            let session = DuckDb::with_native_connection(move || {
                Engine::open(path)
                    .map_err(|_| DatabaseError::new(ErrorKind::Connection, None, None))
            })
            .await
            .map_err(|_| Error::Unavailable)?;
            Ok(Box::new(session))
        }
    }

    // Seed alpha (with data) and beta (empty database, 0 tables)
    let alpha_src = DuckDb::open(Config {
        location: Location::File(working.path().join("src-alpha.duckdb")),
    })
    .await
    .unwrap();
    alpha_src
        .query(
            "CREATE TABLE items (id INT, name VARCHAR); INSERT INTO items VALUES (7, 'ok');",
            &[],
        )
        .await
        .unwrap();
    alpha_src.close().await;
    let beta_src = DuckDb::open(Config {
        location: Location::File(working.path().join("src-beta.duckdb")),
    })
    .await
    .unwrap();
    beta_src.close().await;

    let sessions = Arc::new(MultiSessions {
        root: working.path().to_path_buf(),
        opens: AtomicUsize::new(0),
    });
    let archive = MotherduckState::new(
        Arc::new(MapDeclaration),
        sessions.clone(),
        NonZeroUsize::new(1024 * 1024).unwrap(),
    );
    assert_eq!(archive.kind(), "motherduck");

    // Empty declaration captures & restores nothing and never opens a session
    let empty_capture = archive
        .capture(CaptureInput {
            project_id: "empty",
            work_dir: working.path(),
        })
        .await
        .unwrap();
    assert!(empty_capture.parts.is_empty());
    assert!(empty_capture.records.is_empty());
    let unused_resolver = |_part: &str| Ok(working.path().join("unused"));
    archive
        .restore(ExternalRestore {
            project_id: "empty",
            records: &[],
            part_path: &unused_resolver,
        })
        .await
        .unwrap();
    assert_eq!(sessions.opens.load(Ordering::Relaxed), 0);

    // Duplicate database names (md:same and same) are rejected before opening a session
    assert!(matches!(
        archive
            .capture(CaptureInput {
                project_id: "dup",
                work_dir: working.path(),
            })
            .await,
        Err(Error::DuplicatePath)
    ));
    assert_eq!(sessions.opens.load(Ordering::Relaxed), 0);

    // Multi-database capture (alpha with table + beta with 0 tables)
    let exported = archive
        .capture(CaptureInput {
            project_id: "multi",
            work_dir: working.path(),
        })
        .await
        .unwrap();
    assert_eq!(sessions.opens.load(Ordering::Relaxed), 2);
    assert!(
        exported
            .parts
            .iter()
            .any(|p| p.path == "database/motherduck/alpha/schema.sql")
    );
    assert!(
        exported
            .parts
            .iter()
            .any(|p| p.path == "database/motherduck/alpha/load.sql")
    );
    assert!(
        exported
            .parts
            .iter()
            .any(|p| p.path == "database/motherduck/beta/schema.sql")
    );
    assert!(
        exported
            .parts
            .iter()
            .any(|p| p.path == "database/motherduck/beta/load.sql")
    );

    let parts_dir = working.path().join("parts");
    for part in &exported.parts {
        let target = parts_dir.join(&part.path);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(target, &part.content).unwrap();
    }
    let abs_resolver = |part: &str| Ok(parts_dir.join(part));

    // Reject relative part path
    let rel_resolver = |part: &str| Ok(PathBuf::from(part));
    assert_eq!(
        archive
            .restore(ExternalRestore {
                project_id: "multi",
                records: &exported.records,
                part_path: &rel_resolver,
            })
            .await,
        Err(Error::UnsafePath)
    );

    // Reject record with no part
    let mut no_part = exported.records.clone();
    no_part[0].part = None;
    assert_eq!(
        archive
            .restore(ExternalRestore {
                project_id: "multi",
                records: &no_part,
                part_path: &abs_resolver,
            })
            .await,
        Err(Error::MissingPart)
    );

    // Reject duplicate record
    let mut dup_records = exported.records.clone();
    dup_records.push(exported.records[0].clone());
    assert_eq!(
        archive
            .restore(ExternalRestore {
                project_id: "multi",
                records: &dup_records,
                part_path: &abs_resolver,
            })
            .await,
        Err(Error::DuplicatePath)
    );

    // Reject missing load.sql
    let without_load: Vec<_> = exported
        .records
        .iter()
        .filter(|r| !r.id.ends_with(":load.sql"))
        .cloned()
        .collect();
    assert_eq!(
        archive
            .restore(ExternalRestore {
                project_id: "multi",
                records: &without_load,
                part_path: &abs_resolver,
            })
            .await,
        Err(Error::MissingPart)
    );

    // Reject when size limit is too small
    let tiny_limit = MotherduckState::new(
        Arc::new(MapDeclaration),
        sessions.clone(),
        NonZeroUsize::new(8).unwrap(),
    );
    assert_eq!(
        tiny_limit
            .restore(ExternalRestore {
                project_id: "multi",
                records: &exported.records,
                part_path: &abs_resolver,
            })
            .await,
        Err(Error::SizeLimit)
    );

    // Valid multi-database restore succeeds
    archive
        .restore(ExternalRestore {
            project_id: "multi",
            records: &exported.records,
            part_path: &abs_resolver,
        })
        .await
        .unwrap();
    let alpha_dst = DuckDb::open(Config {
        location: Location::File(working.path().join("dst-alpha.duckdb")),
    })
    .await
    .unwrap();
    let rows = alpha_dst
        .query("SELECT id, name FROM items", &[])
        .await
        .unwrap();
    assert_eq!(rows.rows[0]["id"], Cell::Integer(7));
    assert_eq!(rows.rows[0]["name"], Cell::Text("ok".into()));
    alpha_dst.close().await;
}
