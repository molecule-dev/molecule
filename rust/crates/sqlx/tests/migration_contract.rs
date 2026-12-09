use std::{fs, path::PathBuf};

use molecule_api::database::{
    Cell, Database, ErrorKind, Parameter,
    migration::{MigrationError, MigrationOptions, MigrationPlan, MigrationWarningKind, Migrator},
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite, SqliteSettings};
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

#[tokio::test]
async fn sqlite_private_database_keeps_migrations_visible_and_pool_instances_isolated() {
    let fixture = Fixture::new();
    fixture.write(
        "001.sql",
        "CREATE TABLE fixture (id INTEGER PRIMARY KEY); INSERT INTO fixture (id) VALUES (3);",
    );
    let plan = fixture.load();
    let database = Sqlite::open_path("", SqliteSettings::default(), FailureReporter::default())
        .await
        .unwrap();
    let separate = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    for pool in [&database, &separate] {
        assert_eq!(
            pool.query("PRAGMA journal_mode", &[]).await.unwrap().rows[0]["journal_mode"],
            Cell::Text("memory".into())
        );
    }
    assert_eq!(database.migrate(&plan).await.unwrap().applied.len(), 1);
    assert_eq!(
        database
            .query("SELECT id FROM fixture", &[])
            .await
            .unwrap()
            .rows[0]["id"],
        Cell::Integer(3)
    );
    assert!(database.migrate(&plan).await.unwrap().applied.is_empty());
    assert!(separate.query("SELECT id FROM fixture", &[]).await.is_err());
    database.close().await;
    assert!(database.query("SELECT 1", &[]).await.is_err());
    separate.close().await;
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

async fn referential_actions_and_partial_indexes(db: &(impl Database + Migrator)) {
    let fixture = Fixture::new();
    let parent = format!("\"{}\"", fixture.namespace);
    let child = format!("\"{}-child\"", fixture.namespace);
    let ordinary = format!("\"{}-active\"", fixture.namespace);
    let unique = format!("\"{}-unique\"", fixture.namespace);
    fixture.write(
        "010.sql",
        &format!(
            "CREATE TABLE {parent} (id BIGINT PRIMARY KEY);\n\
         CREATE TABLE {child} (parent_id BIGINT REFERENCES {parent}(id) ON DELETE CASCADE,\n\
             label TEXT NOT NULL, active BOOLEAN NOT NULL);\n\
         CREATE INDEX {ordinary} ON {child} (parent_id) WHERE active = TRUE;\n\
         CREATE UNIQUE INDEX {unique} ON {child} (label) WHERE active = TRUE;\n\
         INSERT INTO {parent} VALUES (1);\n\
         INSERT INTO {child} VALUES (1, 'rust-label', TRUE), (1, 'rust-label', FALSE);"
        ),
    );
    let report = db.migrate(&fixture.load()).await.unwrap();
    assert_eq!(report.applied, [format!("{}/010.sql", fixture.namespace)]);
    let duplicate = db
        .query(
            &format!("INSERT INTO {child} VALUES (1, 'rust-label', TRUE)"),
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(duplicate.kind(), ErrorKind::UniqueViolation);
    db.query(
        &format!("INSERT INTO {child} VALUES (1, 'rust-label', FALSE)"),
        &[],
    )
    .await
    .unwrap();
    let query = format!("SELECT COUNT(*) AS total FROM {child}");
    assert_eq!(
        db.query(&query, &[]).await.unwrap().rows[0]["total"],
        Cell::Integer(3)
    );
    db.query(&format!("DELETE FROM {parent} WHERE id = 1"), &[])
        .await
        .unwrap();
    assert_eq!(
        db.query(&query, &[]).await.unwrap().rows[0]["total"],
        Cell::Integer(0)
    );
    db.query(&format!("DROP TABLE {child}"), &[]).await.unwrap();
    database_cleanup(&fixture, db, &parent).await;
}

async fn reports_all_failed_migration_files_and_keeps_independent_work(
    db: &(impl Database + Migrator),
) {
    let fixture = Fixture::new();
    let table = format!("\"{}\"", fixture.namespace);
    db.query(
        &format!("CREATE TABLE {table} (id BIGINT PRIMARY KEY, value TEXT)"),
        &[],
    )
    .await
    .unwrap();
    fixture.write(
        "010.sql",
        &format!("BEGIN; INSERT INTO {table} VALUES (1, 'rust-invalid-wrapper');"),
    );
    fixture.write("020.sql", &format!("INSERT INTO {table} VALUES (2, 'rust-private-value'); SELECT unknown_column FROM {table};"));
    fixture.write(
        "030.sql",
        &format!("INSERT INTO {table} VALUES (3, 'rust-independent');"),
    );
    let error = db.migrate(&fixture.load()).await.unwrap_err();
    let text = error.to_string();
    assert!(!text.contains("rust-private-value"));
    assert!(!format!("{error:?}").contains("rust-private-value"));
    let MigrationError::MultipleFiles(failures) = error else {
        panic!("both broken files need reporting");
    };
    assert!(matches!(
        failures.as_slice(),
        [MigrationError::InvalidTransaction { file: first }, MigrationError::WriteFile { file: second, .. }]
            if first.ends_with("/010.sql") && second.ends_with("/020.sql")
    ));
    let read = format!("SELECT value FROM {table} ORDER BY id");
    let rows = db.query(&read, &[]).await.unwrap().rows;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["value"], Cell::Text("rust-independent".into()));

    fixture.write(
        "010.sql",
        &format!("INSERT INTO {table} VALUES (1, 'rust-repaired-first');"),
    );
    fixture.write(
        "020.sql",
        &format!("INSERT INTO {table} VALUES (2, 'rust-repaired-second');"),
    );
    let retry = db.migrate(&fixture.load()).await.unwrap();
    assert_eq!(retry.applied.len(), 2);
    assert_eq!(retry.skipped, [format!("{}/030.sql", fixture.namespace)]);
    assert_eq!(db.query(&read, &[]).await.unwrap().rows.len(), 3);
    database_cleanup(&fixture, db, &table).await;
}

#[tokio::test]
async fn sqlite_migrations_report_all_failed_files_and_keep_independent_work() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    reports_all_failed_migration_files_and_keeps_independent_work(&db).await;
    db.close().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL database in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_migrations_report_all_failed_files_and_keep_independent_work() {
    let url = postgres_test_url();
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    reports_all_failed_migration_files_and_keeps_independent_work(&db).await;
    db.close().await;
}

fn postgres_test_url() -> String {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure the test database");
    let parsed = url::Url::parse(&url).unwrap_or_else(|_| panic!("invalid test database URL"));
    assert!(parsed.path().starts_with("/rust-"));
    url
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
async fn sqlite_migrations_preserve_referential_actions_and_partial_indexes() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    referential_actions_and_partial_indexes(&database).await;
    database.close().await;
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
async fn sqlite_migrations_apply_conditional_columns_in_statement_order() {
    let fixture = Fixture::new();
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let table = format!("\"{};fixture\"", fixture.namespace);
    fixture.write(
        "010.sql",
        &format!(
            "CREATE TABLE IF NOT EXISTS {table} (id INTEGER PRIMARY KEY, label TEXT);
            ALTER TABLE {table} ADD COLUMN IF NOT EXISTS \"LABEL\" TEXT;
            ALTER TABLE {table} DROP COLUMN IF EXISTS \"absent\";
            ALTER TABLE {table} ADD COLUMN IF NOT EXISTS [temporary] TEXT DEFAULT 'rust-temporary';
            ALTER TABLE {table} DROP COLUMN IF EXISTS `temporary`;
            ALTER TABLE {table} DROP COLUMN IF EXISTS [temporary];
            ALTER TABLE {table} ADD COLUMN IF NOT EXISTS `temporary` TEXT DEFAULT 'rust-final';
            INSERT INTO {table} (id, label) VALUES (1, 'ALTER TABLE not_a_statement;');"
        ),
    );
    let summary = db.migrate(&fixture.load()).await.unwrap();
    assert_eq!(summary.applied, [format!("{}/010.sql", fixture.namespace)]);
    let select = format!("SELECT label, temporary FROM {table}");
    let result = db.query(&select, &[]).await.unwrap();
    assert_eq!(result.rows[0]["temporary"], Cell::Text("rust-final".into()));
    assert_eq!(
        result.rows[0]["label"],
        Cell::Text("ALTER TABLE not_a_statement;".into())
    );

    fixture.write(
        "020.sql",
        &format!(
            "UPDATE {table} SET label = 'rust-rolled-back';
             ALTER TABLE \"{}-missing\" DROP COLUMN IF EXISTS id;",
            fixture.namespace
        ),
    );
    let error = db.migrate(&fixture.load()).await.unwrap_err();
    assert!(matches!(error, MigrationError::WriteFile { file, .. } if file.ends_with("/020.sql")));
    assert_eq!(db.query(&select, &[]).await.unwrap().rows, result.rows);
    db.close().await;
}

#[tokio::test]
async fn sqlite_migrations_reconcile_only_addable_columns_owned_by_the_declaring_file() {
    let fixture = Fixture::new();
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let table = format!("\"{}\"", fixture.namespace);
    fixture.write(
        "010.sql",
        &format!("CREATE TABLE IF NOT EXISTS {table} (id INTEGER PRIMARY KEY); INSERT INTO {table} VALUES (1);"),
    );
    fixture.write("020.sql", "-- no second declaration at first boot");
    let initial = db.migrate(&fixture.load()).await.unwrap();
    assert_eq!(initial.applied.len(), 2);
    assert!(initial.warnings.is_empty());

    fixture.write(
        "010.sql",
        &format!(
            "BEGIN;
            CREATE TABLE IF NOT EXISTS {table} (
              id INTEGER PRIMARY KEY, -- A comma, inside a comment.
              \"default, label\" TEXT NOT NULL DEFAULT 'rust-value, with comma',
              unaddable TEXT NOT NULL,
              unique_label TEXT UNIQUE,
              CHECK (length(\"default, label\") > 0)
            );
            DELETE FROM {table};
            COMMIT;"
        ),
    );
    fixture.write(
        "020.sql",
        &format!(
            "CREATE TABLE IF NOT EXISTS {table} (id INTEGER PRIMARY KEY, extra_from_other_file TEXT);"
        ),
    );
    let upgraded = db.migrate(&fixture.load()).await.unwrap();
    assert!(upgraded.applied.is_empty());
    assert_eq!(upgraded.skipped.len(), 2);
    assert_eq!(upgraded.warnings.len(), 3);
    assert_eq!(upgraded.warnings[0].column, "unaddable");
    assert_eq!(
        upgraded.warnings[0].reason,
        MigrationWarningKind::RequiresExplicitAlter
    );
    assert_eq!(upgraded.warnings[1].column, "unique_label");
    assert_eq!(
        upgraded.warnings[1].reason,
        MigrationWarningKind::RequiresExplicitAlter
    );
    assert_eq!(upgraded.warnings[2].column, "extra_from_other_file");
    assert_eq!(
        upgraded.warnings[2].reason,
        MigrationWarningKind::OwnedBy {
            file: "010.sql".into()
        }
    );
    let saved = db
        .query(&format!("SELECT * FROM {table}"), &[])
        .await
        .unwrap();
    assert_eq!(saved.rows.len(), 1);
    assert_eq!(saved.rows[0].len(), 2);
    assert_eq!(
        saved.rows[0]["default, label"],
        Cell::Text("rust-value, with comma".into())
    );
    assert_eq!(db.migrate(&fixture.load()).await.unwrap(), upgraded);
    db.close().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL database in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_migrations_serialize_file_replay_and_roll_back_a_failed_script() {
    let fixture = Fixture::new();
    let url = postgres_test_url();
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

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL database in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_migrations_preserve_referential_actions_and_partial_indexes() {
    let database = Postgres::open(&postgres_test_url(), FailureReporter::default())
        .await
        .unwrap();
    referential_actions_and_partial_indexes(&database).await;
    database.close().await;
}

async fn adopts_legacy_owner_without_replaying_sql(db: &(impl Database + Migrator)) {
    let original = Fixture::new();
    let alternate = Fixture::new();
    let file = format!("{}.sql", original.namespace);
    let table = format!("\"{}\"", original.namespace);
    let timestamp = "2024-01-01T01:02:03.000Z";
    db.query(
        &format!("CREATE TABLE {table} (id INTEGER PRIMARY KEY)"),
        &[],
    )
    .await
    .unwrap();
    db.query(&format!("INSERT INTO {table} VALUES (1)"), &[])
        .await
        .unwrap();
    db.query(
        &format!(r#"INSERT INTO "_molecule_migrations" ("file", "applied_at") VALUES ($1, '{timestamp}')"#),
        &[Parameter::Text(&file)],
    )
    .await
    .unwrap();
    let read_timestamp = r#"SELECT CAST("applied_at" AS TEXT) AS "stamp"
                            FROM "_molecule_migrations" WHERE "file" = $1"#;
    let before = db
        .query(read_timestamp, &[Parameter::Text(&file)])
        .await
        .unwrap()
        .rows;
    original.write(&file, &format!("INSERT INTO {table} VALUES (1)"));
    alternate.write(&file, &format!("INSERT INTO {table} VALUES (2)"));

    let bare = MigrationPlan::load(&original.directory, None).unwrap();
    assert_eq!(db.migrate(&bare).await.unwrap().skipped, [file.as_str()]);
    let qualified = MigrationPlan::load(&original.directory, Some(&original.namespace)).unwrap();
    let plan_with_owners = |legacy_directories| {
        MigrationPlan::load_with_options(
            &original.directory,
            MigrationOptions {
                namespace: Some(original.namespace.clone()),
                legacy_directories: Some(legacy_directories),
            },
        )
        .unwrap()
    };
    for plan in [
        qualified,
        plan_with_owners(vec![alternate.directory.clone()]),
    ] {
        assert!(matches!(
            db.migrate(&plan).await,
            Err(MigrationError::AmbiguousLegacy { file: name }) if name == file
        ));
    }
    let found = db
        .query(read_timestamp, &[Parameter::Text(&file)])
        .await
        .unwrap();
    assert_eq!(found.rows, before);

    let qualified = format!("{}/{file}", original.namespace);
    let upgrade = db.migrate(&plan_with_owners(vec![])).await.unwrap();
    assert!(upgrade.applied.is_empty());
    assert_eq!(upgrade.skipped, [qualified.as_str()]);
    let found = db
        .query(read_timestamp, &[Parameter::Text(&qualified)])
        .await
        .unwrap();
    assert_eq!(found.rows, before);

    let alternate_key = format!("{}/{file}", alternate.namespace);
    assert_eq!(
        db.migrate(&alternate.load()).await.unwrap().applied,
        [alternate_key.as_str()]
    );
    let values = db
        .query(&format!("SELECT id FROM {table} ORDER BY id"), &[])
        .await
        .unwrap();
    assert_eq!(values.rows.len(), 2);
    assert_eq!(values.rows[1]["id"], Cell::Integer(2));
    db.query(&format!("DROP TABLE {table}"), &[]).await.unwrap();
    db.query(
        r#"DELETE FROM "_molecule_migrations" WHERE "file" IN ($1, $2)"#,
        &[Parameter::Text(&qualified), Parameter::Text(&alternate_key)],
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn sqlite_migrations_adopt_typescript_ledger_with_explicit_directory_evidence() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    db.query(
        r#"CREATE TABLE "_molecule_migrations" ("file" TEXT PRIMARY KEY, "applied_at" TEXT NOT NULL)"#,
        &[],
    )
    .await
    .unwrap();
    adopts_legacy_owner_without_replaying_sql(&db).await;
    db.close().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL database in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_migrations_adopt_legacy_ledger_with_explicit_directory_evidence() {
    let url = postgres_test_url();
    let admin = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    // This fixture needs a real pre-upgrade ledger. The other conformance
    // cases can create their current ledger concurrently in the default schema.
    let schema = format!("rust-legacy-{}", Uuid::new_v4().simple());
    admin
        .query(&format!(r#"CREATE SCHEMA "{schema}""#), &[])
        .await
        .unwrap();
    let mut isolated = url::Url::parse(&url).unwrap();
    isolated
        .query_pairs_mut()
        .append_pair("options", &format!(r#"-csearch_path="{schema}""#));
    let db = Postgres::open(isolated.as_str(), FailureReporter::default())
        .await
        .unwrap();
    let current = db
        .query("SELECT current_schema() AS name", &[])
        .await
        .unwrap();
    assert_eq!(current.rows[0]["name"], Cell::Text(schema.clone()));
    db.query(
        r#"CREATE TABLE "_molecule_migrations" ("file" TEXT PRIMARY KEY, "applied_at" TIMESTAMPTZ NOT NULL)"#,
        &[],
    )
    .await
    .unwrap();
    adopts_legacy_owner_without_replaying_sql(&db).await;
    db.close().await;
    admin
        .query(&format!(r#"DROP SCHEMA "{schema}" CASCADE"#), &[])
        .await
        .unwrap();
    admin.close().await;
}
