use std::{num::NonZeroU32, time::Duration};

use molecule_api::database::{Cell, Database, ErrorKind};
use molecule_api_sqlx::{FailureReporter, Postgres, PostgresSettings};
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL service with CREATE DATABASE privileges"]
async fn postgres_migration_open_creates_one_scoped_database_for_concurrent_boots() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure the isolated database");
    let mut target =
        url::Url::parse(&url).unwrap_or_else(|_| panic!("invalid isolated PostgreSQL URL"));
    assert!(target.path().starts_with("/rust-"));
    let name = format!("rust-provision-{}-\"fixture", Uuid::new_v4().simple());
    target.set_path(&format!("/{name}"));
    let (first, second) = tokio::join!(
        Postgres::open_for_migrations(target.as_str(), FailureReporter::default()),
        Postgres::open_for_migrations_with_settings(
            target.as_str(),
            PostgresSettings {
                max_connections: NonZeroU32::MIN,
                acquire_timeout: Duration::from_secs(2),
                ..PostgresSettings::default()
            },
            FailureReporter::default(),
        ),
    );
    let first = first.unwrap();
    let second = second.unwrap();
    let actual = second
        .query("SELECT current_database() AS name", &[])
        .await
        .unwrap();
    assert_eq!(actual.rows[0]["name"], Cell::Text(name.clone()));
    let lease = second.connect().await.unwrap();
    let excess = match second.connect().await {
        Ok(_) => panic!("the provisioned pool should honor its configured connection limit"),
        Err(error) => error,
    };
    assert_eq!(excess.kind(), ErrorKind::Connection);
    drop(lease);
    first.close().await;
    second.close().await;

    let admin = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let quoted = name.replace('"', "\"\"");
    admin
        .query(&format!("DROP DATABASE \"{quoted}\""), &[])
        .await
        .unwrap();
    admin.close().await;
}
