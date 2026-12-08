use std::{fs, path::PathBuf};

use molecule_api::database::{
    Cell, Database, Parameter,
    migration::{MigrationError, MigrationPlan, Migrator},
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use uuid::Uuid;

struct Fixture {
    directory: PathBuf,
    namespace: String,
}

impl Fixture {
    fn new() -> Self {
        let namespace = format!("rust-migrate-{}", Uuid::new_v4());
        let directory = std::env::temp_dir().join(&namespace);
        fs::create_dir(&directory).unwrap();
        Self {
            directory,
            namespace,
        }
    }

    fn write(&self, filename: &str, sql: &str) {
        fs::write(self.directory.join(filename), sql).unwrap();
    }

    fn load(&self) -> MigrationPlan {
        MigrationPlan::load(&self.directory, Some(&self.namespace)).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

async fn ledger_and_restarts<T: Database + Migrator>(fixture: &Fixture, first: &T, second: &T) {
    let table = format!("\"{}\"", fixture.namespace);
    let old = fixture.directory.join("ignored.txt");
    fs::write(old, "This file is outside the migration plan").unwrap();
    fixture.write("020.sql", &format!(
        "INSERT INTO {table} VALUES (2, 'rust-rolled-back'); SELECT missing_column FROM {table};"
    ));
    fixture.write(
        "010.sql",
        &format!(
            "BEGIN; CREATE TABLE {table} (id BIGINT PRIMARY KEY, value TEXT NOT NULL); \
        INSERT INTO {table} VALUES (1, 'rust-committed; fixture'); COMMIT;"
        ),
    );
    let failure = first.migrate(&fixture.load()).await.unwrap_err();
    assert!(
        matches!(&failure, MigrationError::WriteFile { file, .. } if file.ends_with("/020.sql"))
    );
    assert!(!format!("{failure:?}").contains("rust-rolled-back"));
    let read = format!("SELECT id, value FROM {table} ORDER BY id");
    let after = first.query(&read, &[]).await.unwrap();
    assert_eq!(after.rows.len(), 1);
    assert_eq!(
        after.rows[0]["value"],
        Cell::Text("rust-committed; fixture".into())
    );

    fixture.write("010.sql", &format!("DELETE FROM {table};"));
    fixture.write(
        "020.sql",
        &format!("INSERT INTO {table} VALUES (2, 'rust-repaired');"),
    );
    fixture.write(
        "030.sql",
        &format!("INSERT INTO {table} VALUES (3, 'rust-ordered');"),
    );
    let plan = fixture.load();
    let (one, two) = tokio::join!(first.migrate(&plan), second.migrate(&plan));
    let one = one.unwrap();
    let two = two.unwrap();
    let mut applied = one.applied;
    applied.extend(two.applied);
    applied.sort();
    assert_eq!(
        applied,
        [
            format!("{}/020.sql", fixture.namespace),
            format!("{}/030.sql", fixture.namespace)
        ]
    );
    let final_rows = second.query(&read, &[]).await.unwrap().rows;
    assert_eq!(final_rows.len(), 3);
    assert_eq!(
        final_rows[0]["value"],
        Cell::Text("rust-committed; fixture".into())
    );
    assert_eq!(final_rows[1]["value"], Cell::Text("rust-repaired".into()));
    let replay = first.migrate(&plan).await.unwrap();
    assert!(replay.applied.is_empty());
    assert_eq!(replay.skipped.len(), 3);
    database_cleanup(fixture, first, &table).await;
}

async fn database_cleanup(fixture: &Fixture, db: &impl Database, table: &str) {
    db.query(&format!("DROP TABLE {table}"), &[]).await.unwrap();
    for file in ["010.sql", "020.sql", "030.sql"] {
        let key = format!("{}/{file}", fixture.namespace);
        db.query(
            r#"DELETE FROM "_molecule_migrations" WHERE "file" = $1"#,
            &[Parameter::Text(&key)],
        )
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn sqlite_migrations_serialize_file_replay_and_roll_back_a_failed_script() {
    let fixture = Fixture::new();
    let database = fixture.directory.join("rust-migrations.sqlite3");
    let url = format!("sqlite://{}", database.display());
    let first = Sqlite::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let second = Sqlite::open(&url, FailureReporter::default())
        .await
        .unwrap();
    ledger_and_restarts(&fixture, &first, &second).await;
    first.close().await;
    second.close().await;
}

#[tokio::test]
async fn sqlite_migrates_shared_postgres_defaults_without_changing_quoted_literals() {
    let fixture = Fixture::new();
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let table = format!("\"{}\"", fixture.namespace);
    let index = format!("\"{}-index\"", fixture.namespace);
    fixture.write(
        "010.sql",
        &format!(
            "CREATE TABLE {table} (\
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),\
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),\
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,\
            metadata JSONB NOT NULL DEFAULT '{{}}'::jsonb,\
            label TEXT NOT NULL DEFAULT 'rust-literal now()::text'\
        );\
        CREATE INDEX {index} ON {table} USING GIN (metadata);\
        INSERT INTO {table} DEFAULT VALUES;"
        ),
    );
    let summary = db.migrate(&fixture.load()).await.unwrap();
    assert_eq!(summary.applied, [format!("{}/010.sql", fixture.namespace)]);
    let result = db
        .query(&format!("SELECT * FROM {table}"), &[])
        .await
        .unwrap();
    let row = &result.rows[0];
    let Cell::Text(id) = &row["id"] else {
        panic!("missing generated UUID")
    };
    assert_eq!(Uuid::parse_str(id).unwrap().get_version_num(), 4);
    for field in ["created_at", "updated_at"] {
        let Cell::Text(value) = &row[field] else {
            panic!("missing generated timestamp")
        };
        assert!(chrono::DateTime::parse_from_rfc3339(value).is_ok() && value.ends_with('Z'));
        assert_eq!(value.len(), "2026-04-25T10:00:00.000Z".len());
    }
    assert_eq!(row["metadata"], Cell::Text("{}".into()));
    assert_eq!(row["label"], Cell::Text("rust-literal now()::text".into()));
    db.close().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL database in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_migrations_serialize_file_replay_and_roll_back_a_failed_script() {
    let fixture = Fixture::new();
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure the test database");
    let parsed = url::Url::parse(&url).unwrap_or_else(|_| panic!("invalid test database URL"));
    assert!(parsed.path().starts_with("/rust-"));
    let first = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let second = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    ledger_and_restarts(&fixture, &first, &second).await;
    first.close().await;
    second.close().await;
}
