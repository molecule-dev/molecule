#![cfg(feature = "mysql")]

use std::{path::PathBuf, process::Command, sync::Arc};

use molecule_api::database::{Database, Parameter};
use molecule_api_database_remote::{MysqlRemote, QueryResult, RemoteDbError, RunQueryOptions};
use molecule_api_sqlx::{FailureReporter, Mysql};
use serde_json::{Value, json};
use url::Url;

#[tokio::test]
#[ignore = "requires a disposable rust-prefixed Docker MySQL database and the published package"]
async fn mysql_catalog_matches_the_published_inspector() {
    let configured = std::env::var("MOLECULE_TEST_MYSQL_URL").unwrap();
    let mut target = Url::parse(&configured).unwrap();
    assert!(target.path().starts_with("/rust-"));
    assert_eq!(target.host_str(), Some("127.0.0.1"));
    let name = tempfile::Builder::new()
        .prefix("rust-inspect-mysql-")
        .tempdir()
        .unwrap();
    let name = name
        .path()
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    assert!(
        name.bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    );

    let pool = Arc::new(
        Mysql::open(&configured, FailureReporter::default())
            .await
            .unwrap(),
    );
    pool.query(&format!("CREATE DATABASE `{name}`"), &[])
        .await
        .unwrap();
    target.set_path(&format!("/{name}"));
    let activity = tokio::spawn({
        let name = name.clone();
        async move {
            exercise_catalog(target, name).await;
        }
    })
    .await;
    pool.query(&format!("DROP DATABASE `{name}`"), &[])
        .await
        .unwrap();
    pool.close().await;
    activity.unwrap();
}

async fn exercise_catalog(mut target: Url, name: String) {
    let setup = Mysql::open(target.as_str(), FailureReporter::default())
        .await
        .unwrap();
    for sql in [
        "CREATE TABLE parent (account INT NOT NULL, region VARCHAR(12) NOT NULL, PRIMARY KEY (account, region))",
        "CREATE TABLE archive (id BIGINT PRIMARY KEY, account INT, region VARCHAR(12), title VARCHAR(32) NOT NULL DEFAULT 'rust-untitled', enabled BOOLEAN, sampled DATETIME(3), payload JSON, CONSTRAINT rust_archive_parent FOREIGN KEY(account, region) REFERENCES parent(account, region))",
        "CREATE UNIQUE INDEX archive_title ON archive(title, region)",
        "CREATE VIEW summary AS SELECT id, title FROM archive",
    ] {
        setup.query(sql, &[]).await.unwrap();
    }
    let reader = MysqlRemote::from_pool(setup, name.clone());
    assert!(reader.readonly());
    let options = RunQueryOptions::default();
    let writer = reader.clone().with_read_write();
    assert!(!writer.readonly());
    let insert = writer.run_query(
        "INSERT INTO archive (id, title, enabled, sampled, payload) VALUES (1, ?, 1, '2026-02-10 13:14:15.125', JSON_OBJECT('source', 'rust-fixture')), (2, ?, 0, NULL, NULL)",
        &[Parameter::Text("rust-first"), Parameter::Text("rust-second")],
        options,
    ).await.unwrap();
    assert_eq!(insert.row_count, 2);
    assert!(insert.rows.is_empty());
    for statement in [
        "UPDATE archive SET title = 'rust-refused'",
        "SELECT 1; SELECT 2",
    ] {
        assert_eq!(
            reader.run_query(statement, &[], options).await.unwrap_err(),
            RemoteDbError::ReadonlyViolation
        );
    }
    assert_eq!(
        reader
            .run_query(
                "SELECT SLEEP(0.5)",
                &[],
                RunQueryOptions {
                    timeout_ms: 20,
                    ..options
                },
            )
            .await
            .unwrap_err(),
        RemoteDbError::Timeout
    );

    let sql = "SELECT id, title, enabled, sampled, payload FROM archive WHERE id > ? ORDER BY id";
    let rows = normalized_query(
        reader
            .run_query(
                sql,
                &[Parameter::Integer(0)],
                RunQueryOptions {
                    max_rows: 1,
                    ..options
                },
            )
            .await
            .unwrap(),
    );
    let empty = normalized_query(
        reader
            .run_query(sql, &[Parameter::Integer(99)], options)
            .await
            .unwrap(),
    );
    assert_eq!(rows["rowCount"], 1);
    assert_eq!(rows["truncated"], true);
    assert_eq!(rows["rows"][0]["title"], "rust-first");
    assert_eq!(empty["rowCount"], 0);
    let schemas = reader
        .list_schemas()
        .await
        .unwrap()
        .into_iter()
        .filter(|schema| schema.name == name)
        .collect::<Vec<_>>();
    let tables = reader.list_tables(None).await.unwrap();
    let archive = reader.describe_table(&name, "archive").await.unwrap();
    let view = reader.describe_table(&name, "summary").await.unwrap();
    assert_eq!(archive.foreign_keys[0].columns, ["account", "region"]);
    assert_eq!(
        archive.foreign_keys[0].referenced_schema.as_deref(),
        Some(name.as_str())
    );
    assert_eq!(
        archive.foreign_keys[0].referenced_columns,
        ["account", "region"]
    );
    assert!(
        archive
            .indexes
            .iter()
            .any(|index| index.unique && index.columns == ["title", "region"])
    );
    assert_eq!(
        archive.columns[3].default_value.as_deref(),
        Some("rust-untitled")
    );
    assert_eq!(
        reader.describe_table(&name, "missing").await.unwrap_err(),
        RemoteDbError::TableNotFound
    );

    let fixture = PathBuf::from(std::env::var_os("MOLECULE_TEST_MYSQL_REMOTE_JS_FIXTURE").unwrap());
    target.set_query(None);
    let reference = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("TZ", "Etc/UTC")
            .env("MOLECULE_TEST_MYSQL_REMOTE_URL", target.as_str())
            .arg(fixture.join("reference.mjs"))
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        reference.status.success(),
        "published MySQL catalog fixture failed"
    );
    let expected: Value = serde_json::from_slice(&reference.stdout).unwrap();
    assert_eq!(
        expected,
        json!({"schemas":schemas,"tables":tables,"archive":archive,"view":view,"rows":rows,"empty":empty})
    );

    reader.disconnect().await;
    reader.disconnect().await;
    assert_eq!(
        reader.list_tables(None).await.unwrap_err(),
        RemoteDbError::NotConnected
    );
}

fn normalized_query(output: QueryResult) -> Value {
    let mut value = json!(output);
    value.as_object_mut().unwrap().remove("executionTimeMs");
    value
}
