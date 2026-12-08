use std::{num::NonZeroUsize, path::PathBuf, sync::Arc};

use async_trait::async_trait;
use molecule_api::project_archive::{
    CaptureInput, Error, ExternalRecord, ExternalRestore, ExternalStateProvider,
};
use molecule_api_project_archive_external_state_postgresql::{DatabaseUrls, PostgresState};
use sqlx::{PgPool, postgres::PgPoolOptions};
use url::Url;
use uuid::Uuid;

struct Declared(Vec<String>);

#[async_trait]
impl DatabaseUrls for Declared {
    async fn database_urls(&self, project_id: &str) -> Result<Vec<String>, Error> {
        if project_id != "rust-archive" {
            return Err(Error::InvalidInput);
        }
        Ok(self.0.clone())
    }
}

fn provider(urls: Vec<String>) -> PostgresState {
    PostgresState::new(
        Arc::new(Declared(urls)),
        NonZeroUsize::new(4 * 1024 * 1024).unwrap(),
    )
}

#[tokio::test]
async fn postgres_archive_validates_scope_and_every_record_before_restore() {
    let directory = tempfile::tempdir().unwrap();
    let capture = CaptureInput {
        project_id: "rust-archive",
        work_dir: directory.path(),
    };
    let empty = provider(Vec::new()).capture(capture).await.unwrap();
    assert!(empty.parts.is_empty() && empty.records.is_empty());
    let url = "postgres://localhost/rust-archive".to_owned();
    let record = ExternalRecord {
        kind: "postgresql".into(),
        id: "rust-archive".into(),
        part: None,
        detail: None,
    };
    let never_resolve = |_: &str| panic!("invalid archive may not resolve a file");
    for (state, expected) in [
        (
            provider(vec![url.clone(), url.clone()]),
            Error::DuplicatePath,
        ),
        (provider(vec![url.clone()]), Error::MissingPart),
        (
            provider(vec!["postgres://localhost/rust-other".into()]),
            Error::InvalidInput,
        ),
        (
            provider(vec!["postgres://localhost/".into()]),
            Error::InvalidInput,
        ),
        (
            provider(vec![
                "postgres://localhost/rust-archive?host=unrelated.test".into(),
            ]),
            Error::InvalidInput,
        ),
    ] {
        let result = state
            .restore(ExternalRestore {
                project_id: "rust-archive",
                records: std::slice::from_ref(&record),
                part_path: &never_resolve,
            })
            .await;
        assert_eq!(result, Err(expected));
    }
    let wrong = ExternalRecord {
        part: Some("database/postgresql/rust-unrelated.dump".into()),
        ..record
    };
    let result = provider(vec![url])
        .restore(ExternalRestore {
            project_id: "rust-archive",
            records: &[wrong],
            part_path: &never_resolve,
        })
        .await;
    assert_eq!(result, Err(Error::InvalidArtifact));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and PostgreSQL client archive tools"]
async fn postgres_archive_live_preserves_schema_identity_foreign_keys_and_binary_rows() {
    let admin_url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    let admin = pool(&admin_url).await;
    let db = format!("rust-archive-{}", Uuid::new_v4().simple());
    let create = format!(r#"CREATE DATABASE "{db}""#);
    assert!(sqlx::raw_sql(&create).execute(&admin).await.is_ok());
    let isolated = db.clone();
    let result = tokio::spawn(async move {
        let mut sql_url = Url::parse(&admin_url).unwrap();
        sql_url.set_path(&isolated);
        let db_pool = pool(sql_url.as_str()).await;
        let mut archive_url = std::env::var("MOLECULE_TEST_PG_ARCHIVE_URL")
            .ok()
            .map_or_else(|| sql_url.clone(), |raw| Url::parse(&raw).unwrap());
        archive_url.set_path(&isolated);
        let mut state = provider(vec![archive_url.to_string()]);
        if let (Some(dump), Some(restore)) = (
            std::env::var_os("MOLECULE_TEST_PG_DUMP"),
            std::env::var_os("MOLECULE_TEST_PG_RESTORE"),
        ) {
            state = state.with_tools(dump.into(), restore.into()).unwrap();
        }
        exercise(&db_pool, &isolated, &state).await;
        db_pool.close().await;
    });
    let outcome = result.await;
    let teardown = format!(r#"DROP DATABASE "{db}" WITH (FORCE)"#);
    assert!(sqlx::raw_sql(&teardown).execute(&admin).await.is_ok());
    assert!(
        outcome.is_ok(),
        "isolated PostgreSQL archive contract failed"
    );
}

async fn pool(url: &str) -> PgPool {
    let result = PgPoolOptions::new().max_connections(1).connect(url).await;
    assert!(result.is_ok(), "isolated database connection failed");
    result.unwrap()
}

async fn exercise(pool: &PgPool, database: &str, state: &PostgresState) {
    let schema = r#"
        CREATE TYPE note_state AS ENUM ('open', 'closed');
        CREATE TABLE notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, state note_state NOT NULL DEFAULT 'open', payload bytea NOT NULL);
        CREATE TABLE events (note_id bigint NOT NULL REFERENCES notes(id), labels text[] NOT NULL);
        INSERT INTO notes(name, payload) VALUES ('rust-notes', '\x00ff10');
        INSERT INTO events(note_id, labels) VALUES (1, ARRAY['rust-initial', 'rust-replayed']);
    "#;
    assert!(sqlx::raw_sql(schema).execute(pool).await.is_ok());
    let directory = tempfile::tempdir().unwrap();
    let archive = state
        .capture(CaptureInput {
            project_id: "rust-archive",
            work_dir: directory.path(),
        })
        .await
        .unwrap();
    assert_eq!(archive.parts.len(), 1);
    let part = &archive.parts[0];
    assert!(part.content.starts_with(b"PGDMP"));
    assert_eq!(part.path, format!("database/postgresql/{database}.dump"));
    assert_eq!(part.meta.as_ref().unwrap()["engine"], "postgresql");
    assert_eq!(part.meta.as_ref().unwrap()["database"], database);
    let path: PathBuf = directory.path().join("rust-payload.dump");
    let resolve = |name: &str| {
        (name == part.path)
            .then(|| path.clone())
            .ok_or(Error::MissingPart)
    };
    let input = || ExternalRestore {
        project_id: "rust-archive",
        records: archive.records.as_slice(),
        part_path: &resolve,
    };
    assert!(
        sqlx::query("UPDATE notes SET name = 'rust-changed'")
            .execute(pool)
            .await
            .is_ok()
    );
    std::fs::write(&path, b"rust-invalid-dump").unwrap();
    assert_eq!(state.restore(input()).await, Err(Error::InvalidArtifact));
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT name FROM notes")
            .fetch_one(pool)
            .await
            .unwrap(),
        "rust-changed"
    );
    std::fs::write(&path, &part.content).unwrap();
    state.restore(input()).await.unwrap();
    let row: (String, String, Vec<u8>, Vec<String>) = sqlx::query_as(
        "SELECT name, state::text, payload, labels FROM notes JOIN events ON note_id = id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        row,
        (
            "rust-notes".into(),
            "open".into(),
            vec![0, 255, 16],
            vec!["rust-initial".into(), "rust-replayed".into()]
        )
    );
    let new_id: i64 =
        sqlx::query_scalar("INSERT INTO notes(name,payload) VALUES ('rust-new', '') RETURNING id")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(new_id, 2);
    assert!(
        sqlx::query("INSERT INTO events(note_id, labels) VALUES (100, ARRAY['rust-invalid'])")
            .execute(pool)
            .await
            .is_err()
    );
}
