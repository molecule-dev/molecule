#![cfg(feature = "mysql")]

use std::{path::Path, sync::Arc, time::Duration};

use molecule_api::{
    data_store::Identifier,
    database::Database,
    notification_center::{
        CreateNotification, NotificationCenter, NotificationQuery, PreferencePatch,
    },
};
use molecule_api_notification_center_database::DatabaseNotificationCenter;
use molecule_api_sqlx::{FailureReporter, Mysql};
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires an isolated MySQL service and the published Node notification and MySQL providers"]
async fn mysql_notifications_are_shared_with_the_published_database_provider() {
    let endpoint = std::env::var("MOLECULE_TEST_MYSQL_URL").expect("configure isolated MySQL");
    let mut target = Url::parse(&endpoint).expect("invalid isolated MySQL URL");
    assert!(target.path().starts_with("/rust-"));
    let name = format!("rust-notification-{}", Uuid::new_v4().simple());
    target.set_path(&format!("/{name}"));
    let modules = std::env::var_os("MOLECULE_TEST_NOTIFICATION_JS_MODULES")
        .expect("install the pinned Node notification and MySQL providers");
    let admin = Mysql::open(&endpoint, FailureReporter::default())
        .await
        .unwrap();
    admin
        .query(&format!("CREATE DATABASE `{name}`"), &[])
        .await
        .unwrap();
    let outcome = tokio::spawn(exercise(target, modules)).await;
    admin
        .query(&format!("DROP DATABASE `{name}`"), &[])
        .await
        .unwrap();
    admin.close().await;
    outcome.unwrap();
}

async fn exercise(target: Url, modules: std::ffi::OsString) {
    let database = Arc::new(
        Mysql::open(target.as_str(), FailureReporter::default())
            .await
            .unwrap(),
    );
    for sql in [
        "CREATE TABLE rust_notifications (
            id CHAR(36) PRIMARY KEY NOT NULL, user_id CHAR(36) NOT NULL, `type` VARCHAR(64) NOT NULL,
            title TEXT NOT NULL, body TEXT NOT NULL, `read` BOOLEAN NOT NULL,
            data JSON, channels JSON, created_at TIMESTAMP(3) NOT NULL
        )",
        "CREATE TABLE rust_notification_preferences (
            id CHAR(36) PRIMARY KEY NOT NULL, user_id CHAR(36) UNIQUE NOT NULL,
            email BOOLEAN NOT NULL, push BOOLEAN NOT NULL, sms BOOLEAN NOT NULL, channels JSON
        )",
    ] {
        database.query(sql, &[]).await.unwrap();
    }
    let provider = DatabaseNotificationCenter::from_application_tables(
        database.clone(),
        Identifier::new("rust_notifications").unwrap(),
        Identifier::new("rust_notification_preferences").unwrap(),
    );
    let owner = Uuid::new_v4();
    let native = provider
        .send(
            owner,
            CreateNotification {
                kind: "rust-native".into(),
                title: "rust-native-title".into(),
                body: "rust-native-body".into(),
                data: Some(
                    [("source".to_owned(), json!("rust-native"))]
                        .into_iter()
                        .collect(),
                ),
                channels: None,
            },
        )
        .await
        .unwrap();
    provider
        .set_preferences(
            owner,
            PreferencePatch {
                push: Some(false),
                ..PreferencePatch::default()
            },
        )
        .await
        .unwrap();
    let result = tokio::time::timeout(
        Duration::from_secs(25),
        tokio::process::Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("MOLECULE_TEST_MYSQL_URL", target.as_str())
            .env("TZ", "UTC")
            .kill_on_drop(true)
            .arg(
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("tests/notification-mysql-reference.mjs"),
            )
            .arg(modules)
            .args([owner.to_string(), native.id.to_string()])
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        result.status.success(),
        "published MySQL notification fixture failed"
    );
    let expected: Value = serde_json::from_slice(&result.stdout).unwrap();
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
    assert_eq!(serde_json::to_value(&page.items[0]).unwrap(), expected);
    let preferences = provider.get_preferences(owner).await.unwrap();
    assert!(!preferences.email);
    assert!(!preferences.push);
    assert!(provider.delete(owner, page.items[0].id).await.unwrap());
    assert_eq!(provider.unread_count(owner).await.unwrap(), 0);
    database.close().await;
}
