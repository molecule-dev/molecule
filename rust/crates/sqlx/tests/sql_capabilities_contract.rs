use molecule_api::database::{
    Cell, Database, ErrorKind,
    sql_compatibility::{SqlCapabilities, SqlFeature, SqlSupport},
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::Value;
use url::Url;
use uuid::Uuid;

fn verify_declarations(declared: &SqlCapabilities) {
    use SqlFeature::{FkReferentialAction, PartialIndex, UniquePartialIndex};

    assert_eq!(declared.len(), 3);
    for feature in [FkReferentialAction, PartialIndex, UniquePartialIndex] {
        assert_eq!(declared[&feature].support, SqlSupport::Native);
        assert!(
            declared[&feature]
                .note
                .as_ref()
                .is_some_and(|note| !note.is_empty())
        );
    }
    let wire = serde_json::to_value(declared).unwrap();
    assert_eq!(wire["fk-referential-action"]["support"], "native");
    assert_eq!(wire["partial-index"]["support"], "native");
    assert_eq!(wire["unique-partial-index"]["support"], "native");
    assert!(
        wire["fk-referential-action"]
            .get("note")
            .is_some_and(Value::is_string)
    );
    assert_eq!(
        &serde_json::from_value::<SqlCapabilities>(wire).unwrap(),
        declared
    );
}

async fn verify_constraints(database: &dyn Database) {
    let fixture = format!("rust-{}", Uuid::new_v4().simple());
    let parent = format!("\"{fixture}-parent\"");
    let child = format!("\"{fixture}-child\"");
    let retained = format!("\"{fixture}-retained\"");
    let mut tx = database.begin().await.unwrap();
    for statement in [
        format!("CREATE TABLE {parent} (id BIGINT PRIMARY KEY)"),
        format!(
            "CREATE TABLE {child} (parent_id BIGINT NOT NULL REFERENCES {parent}(id) \
            ON UPDATE CASCADE ON DELETE CASCADE, label TEXT NOT NULL, active BOOLEAN NOT NULL)"
        ),
        format!(
            "CREATE TABLE {retained} (detach BIGINT REFERENCES {parent}(id) \
            ON UPDATE SET NULL ON DELETE SET NULL, reset BIGINT DEFAULT 0 REFERENCES {parent}(id) \
            ON UPDATE SET DEFAULT ON DELETE SET DEFAULT)"
        ),
        format!("CREATE INDEX \"{fixture}-active-parent\" ON {child} (parent_id) WHERE active"),
        format!("CREATE UNIQUE INDEX \"{fixture}-active-label\" ON {child} (label) WHERE active"),
        format!("INSERT INTO {parent} (id) VALUES (0), (1)"),
        format!(
            "INSERT INTO {child} (parent_id, label, active) VALUES \
            (1, 'rust-duplicate', TRUE), (1, 'rust-duplicate', FALSE), (1, 'rust-duplicate', FALSE)"
        ),
        format!("INSERT INTO {retained} (detach, reset) VALUES (1, 1)"),
    ] {
        tx.query(&statement, &[]).await.unwrap();
    }
    let mut attempt = tx.begin_nested().await.unwrap();
    let duplicate = attempt
        .query(
            &format!(
                "INSERT INTO {child} (parent_id, label, active) \
        VALUES (1, 'rust-duplicate', TRUE)"
            ),
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(duplicate.kind(), ErrorKind::UniqueViolation);
    attempt.rollback().await.unwrap();

    tx.query(&format!("UPDATE {parent} SET id = 2 WHERE id = 1"), &[])
        .await
        .unwrap();
    let moved = tx
        .query(
            &format!("SELECT COUNT(*) AS total FROM {child} WHERE parent_id = 2"),
            &[],
        )
        .await
        .unwrap();
    assert_eq!(moved.rows[0]["total"], Cell::Integer(3));
    let detached = format!("SELECT detach, reset FROM {retained}");
    let updated = tx.query(&detached, &[]).await.unwrap();
    assert_eq!(updated.rows[0]["detach"], Cell::Null);
    assert_eq!(updated.rows[0]["reset"], Cell::Integer(0));

    tx.query(&format!("UPDATE {retained} SET detach = 2, reset = 2"), &[])
        .await
        .unwrap();
    tx.query(&format!("DELETE FROM {parent} WHERE id = 2"), &[])
        .await
        .unwrap();
    let associated = tx
        .query(&format!("SELECT parent_id FROM {child}"), &[])
        .await
        .unwrap();
    assert!(associated.rows.is_empty());
    assert_eq!(tx.query(&detached, &[]).await.unwrap().rows, updated.rows);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn sqlite_enforces_declared_sql_features() {
    verify_declarations(&Sqlite::sql_capabilities());
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    verify_constraints(&database).await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL database named rust-*"]
async fn postgres_enforces_declared_sql_features() {
    verify_declarations(&Postgres::sql_capabilities());
    let credential = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated PostgreSQL fixture");
    let url = Url::parse(&credential).unwrap_or_else(|_| panic!("invalid test database URL"));
    assert!(url.path().starts_with("/rust-"));
    let database = Postgres::open(url.as_str(), FailureReporter::default())
        .await
        .unwrap();
    verify_constraints(&database).await;
    database.close().await;
}
