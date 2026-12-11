use std::{path::Path, sync::Arc, time::Duration};

use molecule_api::{
    database::{Cell, Database, Parameter},
    notification_center::{
        Channel, CreateNotification, NotificationCenter, NotificationQuery, PreferencePatch,
    },
};
use molecule_api_notification_center_database::DatabaseNotificationCenter;
use molecule_api_sqlx::{FailureReporter, Postgres};
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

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
    let outcome = tokio::spawn(exercise(database.clone(), target, modules)).await;
    database.close().await;
    admin
        .query(&format!("DROP DATABASE \"{name}\" WITH (FORCE)"), &[])
        .await
        .unwrap();
    admin.close().await;
    outcome.unwrap();
}

async fn exercise(database: Arc<Postgres>, target: Url, modules: std::ffi::OsString) {
    let owner = Uuid::new_v4();
    let other = Uuid::new_v4();
    let provider = DatabaseNotificationCenter::open(database.clone())
        .await
        .unwrap();
    let native = provider
        .send(
            owner,
            CreateNotification {
                kind: "rust-native-notice".to_owned(),
                title: "rust-native-title".to_owned(),
                body: "rust-native-body".to_owned(),
                data: Some(
                    [("source".to_owned(), json!("rust-native"))]
                        .into_iter()
                        .collect(),
                ),
                channels: Some(vec![Channel::InApp]),
            },
        )
        .await
        .unwrap();
    for sql in [
        "ALTER TABLE notifications ALTER COLUMN updated_at DROP DEFAULT",
        "ALTER TABLE notification_preferences ALTER COLUMN created_at DROP DEFAULT,
         ALTER COLUMN updated_at DROP DEFAULT",
    ] {
        database.query(sql, &[]).await.unwrap();
    }
    let provider = DatabaseNotificationCenter::open(database.clone())
        .await
        .unwrap();
    let outcome = tokio::time::timeout(
        Duration::from_secs(25),
        tokio::process::Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("MOLECULE_TEST_POSTGRESQL_URL", target.as_str())
            .kill_on_drop(true)
            .arg(
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("tests/notification-provider-reference.mjs"),
            )
            .arg(modules)
            .args([owner.to_string(), other.to_string(), native.id.to_string()])
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        outcome.status.success(),
        "published notification fixture failed"
    );
    let published: Value = serde_json::from_slice(&outcome.stdout).unwrap();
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
    assert_eq!(timestamps.rows[0]["recorded"], Cell::Boolean(true));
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
