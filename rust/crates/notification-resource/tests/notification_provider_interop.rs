use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use molecule_api::{
    data_store::Identifier,
    database::{Cell, Database, Parameter},
    notification_center::{
        Channel, CreateNotification, NotificationCenter, NotificationQuery, PreferencePatch,
    },
};
use molecule_api_notification_center_database::DatabaseNotificationCenter;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite, SqliteSettings};
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

enum Fixture {
    Postgres(Url),
    Sqlite(PathBuf),
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL provisioning and the published Node notification provider"]
async fn postgres_notifications_are_shared_with_the_published_database_provider() {
    let endpoint = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure an isolated PostgreSQL URL");
    let mut target = Url::parse(&endpoint).expect("invalid isolated PostgreSQL URL");
    assert!(target.path().starts_with("/rust-"));
    let name = format!("rust-notification-{}", Uuid::new_v4().simple());
    target.set_path(&format!("/{name}"));
    let modules = std::env::var_os("MOLECULE_TEST_NOTIFICATION_JS_MODULES")
        .expect("install the pinned Node notification center provider");
    let admin = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .unwrap();
    let database = Arc::new(
        Postgres::open_for_migrations(target.as_str(), FailureReporter::default())
            .await
            .unwrap(),
    );
    let outcome = tokio::spawn(exercise(
        database.clone(),
        Fixture::Postgres(target),
        modules,
    ))
    .await;
    database.close().await;
    admin
        .query(&format!("DROP DATABASE \"{name}\" WITH (FORCE)"), &[])
        .await
        .unwrap();
    admin.close().await;
    outcome.unwrap();
}

#[tokio::test]
#[ignore = "requires the published Node SQLite and notification providers"]
async fn sqlite_notifications_are_shared_with_the_published_database_provider() {
    let modules = std::env::var_os("MOLECULE_TEST_NOTIFICATION_JS_MODULES")
        .expect("install the pinned Node notification center provider");
    let scratch =
        std::env::temp_dir().join(format!("rust-notification-{}", Uuid::new_v4().simple()));
    std::fs::create_dir(&scratch).unwrap();
    let path = scratch.join("rust-notification.sqlite");
    let database = Arc::new(
        Sqlite::open_path(&path, SqliteSettings::default(), FailureReporter::default())
            .await
            .unwrap(),
    );
    let outcome = tokio::spawn(exercise(database.clone(), Fixture::Sqlite(path), modules)).await;
    database.close().await;
    std::fs::remove_dir_all(scratch).unwrap();
    outcome.unwrap();
}

async fn exercise(database: Arc<dyn Database>, fixture: Fixture, modules: OsString) {
    let owner = Uuid::new_v4();
    let other = Uuid::new_v4();
    let provider = DatabaseNotificationCenter::open(database.clone())
        .await
        .unwrap();
    let draft = CreateNotification {
        kind: "rust-native-notice".to_owned(),
        title: "rust-native-title".to_owned(),
        body: "rust-native-body".to_owned(),
        data: Some(
            [("source".to_owned(), json!("rust-native"))]
                .into_iter()
                .collect(),
        ),
        channels: Some(vec![Channel::InApp]),
    };
    let native = provider.send(owner, draft.clone()).await.unwrap();
    for sql in [
        "CREATE TABLE rust_application_notifications (
            id UUID PRIMARY KEY NOT NULL, user_id UUID NOT NULL, type TEXT NOT NULL,
            title TEXT NOT NULL, body TEXT NOT NULL, read BOOLEAN NOT NULL,
            data JSONB, channels JSONB, created_at TIMESTAMPTZ NOT NULL
        )",
        "CREATE TABLE rust_application_preferences (
            id UUID PRIMARY KEY NOT NULL, user_id UUID UNIQUE NOT NULL, email BOOLEAN NOT NULL,
            push BOOLEAN NOT NULL, sms BOOLEAN NOT NULL, channels JSONB
        )",
    ] {
        database.query(sql, &[]).await.unwrap();
    }
    let custom = DatabaseNotificationCenter::from_application_tables(
        database.clone(),
        Identifier::new("rust_application_notifications").unwrap(),
        Identifier::new("rust_application_preferences").unwrap(),
    );
    let custom_native = custom.send(owner, draft).await.unwrap();
    custom
        .set_preferences(
            owner,
            PreferencePatch {
                push: Some(false),
                ..PreferencePatch::default()
            },
        )
        .await
        .unwrap();
    if matches!(fixture, Fixture::Postgres(_)) {
        for sql in [
            "ALTER TABLE notifications ALTER COLUMN updated_at DROP DEFAULT",
            "ALTER TABLE notification_preferences ALTER COLUMN created_at DROP DEFAULT,
             ALTER COLUMN updated_at DROP DEFAULT",
        ] {
            database.query(sql, &[]).await.unwrap();
        }
    }
    let provider = DatabaseNotificationCenter::open(database.clone())
        .await
        .unwrap();
    let mut command = tokio::process::Command::new("node");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .kill_on_drop(true)
        .arg(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/notification-provider-reference.mjs"),
        )
        .arg(modules)
        .args([
            owner.to_string(),
            other.to_string(),
            native.id.to_string(),
            custom_native.id.to_string(),
        ]);
    match fixture {
        Fixture::Postgres(target) => command.env("MOLECULE_TEST_POSTGRESQL_URL", target.as_str()),
        Fixture::Sqlite(path) => command.env("MOLECULE_TEST_NOTIFICATION_SQLITE_FILE", path),
    };
    let outcome = tokio::time::timeout(Duration::from_secs(25), command.output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        outcome.status.success(),
        "published notification fixture failed"
    );
    let published: Value = serde_json::from_slice(&outcome.stdout).unwrap();
    let custom_page = custom
        .get_all(owner, NotificationQuery::default())
        .await
        .unwrap();
    assert_eq!(custom_page.total, 2);
    assert!(
        custom_page
            .items
            .iter()
            .any(|item| serde_json::to_value(item).unwrap() == published["customPublished"])
    );
    let custom_preferences = custom.get_preferences(owner).await.unwrap();
    assert!(!custom_preferences.email);
    assert!(!custom_preferences.push);
    let foreign = published["foreign"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let page = provider
        .get_all(
            owner,
            NotificationQuery {
                read: Some(false),
                ..NotificationQuery::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(
        serde_json::to_value(&page.items).unwrap(),
        json!([published["published"]])
    );
    let count_only = provider
        .get_all(
            owner,
            NotificationQuery {
                limit: Some(0),
                offset: 17,
                read: Some(false),
                kind: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(count_only).unwrap(),
        published["countOnly"]
    );
    assert_eq!(provider.unread_count(owner).await.unwrap(), 1);
    assert!(!provider.mark_read(owner, foreign).await.unwrap());
    assert!(!provider.delete(owner, foreign).await.unwrap());
    let timestamps = database
        .query(
            "SELECT updated_at IS NOT NULL AS recorded FROM notifications WHERE id = $1",
            &[Parameter::Uuid(page.items[0].id)],
        )
        .await
        .unwrap();
    assert!(matches!(
        timestamps.rows[0]["recorded"],
        Cell::Boolean(true) | Cell::Integer(1)
    ));
    let preferences = provider.get_preferences(owner).await.unwrap();
    assert!(!preferences.email);
    assert!(preferences.channels["rust-reminders"]);
    provider
        .set_preferences(
            owner,
            PreferencePatch {
                sms: Some(true),
                ..PreferencePatch::default()
            },
        )
        .await
        .unwrap();
    let patched = provider.get_preferences(owner).await.unwrap();
    assert!(patched.sms);
    assert!(!patched.email);
    assert!(patched.channels["rust-reminders"]);
    provider.mark_all_read(owner).await.unwrap();
    assert_eq!(provider.unread_count(owner).await.unwrap(), 0);
    assert_eq!(provider.unread_count(other).await.unwrap(), 1);
    assert!(provider.delete(owner, page.items[0].id).await.unwrap());
    assert!(!provider.delete(owner, page.items[0].id).await.unwrap());
}
