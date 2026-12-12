use std::{path::Path, process::Stdio, sync::Arc, time::Duration};

use molecule_api::{
    database::{Cell, Database, ErrorKind, Parameter},
    notification_center::{CreateNotification, NotificationCenter},
};
use molecule_api_database_d1::{D1, RestBinding, RestOptions};
use molecule_api_notification_center_database::DatabaseNotificationCenter;
use tokio::io::{AsyncBufReadExt, BufReader};
use url::Url;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires pinned Miniflare and the published Node D1 and notification providers"]
async fn d1_workerd_shares_sql_and_notifications_with_the_published_providers() {
    let modules = std::env::var_os("MOLECULE_TEST_D1_WORKER_MODULES")
        .expect("install the pinned local D1 engine and published providers");
    let owner = Uuid::new_v4();
    let mut worker = tokio::process::Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .kill_on_drop(true)
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/d1-workerd-reference.mjs"))
        .arg(modules)
        .arg(owner.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let input = worker.stdin.take().unwrap();
    let mut output = BufReader::new(worker.stdout.take().unwrap());
    let mut endpoint = String::new();
    let count = tokio::time::timeout(Duration::from_secs(25), output.read_line(&mut endpoint))
        .await
        .unwrap()
        .unwrap();
    assert!(count > 0, "local D1 worker did not start");
    let endpoint = Url::parse(endpoint.trim()).unwrap();
    assert_eq!(endpoint.host_str(), Some("127.0.0.1"));
    let result = tokio::spawn(exercise(endpoint, owner)).await;
    drop(input);
    let status = tokio::time::timeout(Duration::from_secs(25), worker.wait())
        .await
        .unwrap()
        .unwrap();
    result.unwrap();
    assert!(status.success(), "published D1 fixture failed");
}

async fn exercise(endpoint: Url, owner: Uuid) {
    let options = RestOptions {
        base_url: endpoint.to_string(),
        timeout: Duration::from_secs(5),
        ..RestOptions::new("rust-fixture", "rust-workerd-d1-fixture")
    };
    let provider = Arc::new(D1::new(Arc::new(
        RestBinding::new("rust-d1-workerd-fixture", options).unwrap(),
    )));
    assert!(!provider.supports_interactive_transactions());
    let mut connection = provider.connect().await.unwrap();
    let node = connection
        .query(
            "SELECT title, '$1' AS literal FROM rust_notes /* $3 */ WHERE id = $1 OR id = $1",
            &[Parameter::Text("rust-node-note")],
        )
        .await
        .unwrap();
    assert_eq!(node.row_count, Some(1));
    assert_eq!(node.rows[0]["title"], Cell::Text("rust-node-title".into()));
    assert_eq!(node.rows[0]["literal"], Cell::Text("$1".into()));
    drop(connection);
    let insert = "INSERT INTO rust_notes VALUES ($2,$1) RETURNING id";
    let parameters = [
        Parameter::Text("rust-native-title"),
        Parameter::Text("rust-native-note"),
    ];
    let inserted = provider.query(insert, &parameters).await.unwrap();
    assert_eq!(inserted.row_count, Some(1));
    assert_eq!(
        inserted.rows[0]["id"],
        Cell::Text("rust-native-note".into())
    );
    let duplicate = provider.query(insert, &parameters).await.unwrap_err();
    assert_eq!(duplicate.kind(), ErrorKind::UniqueViolation);
    assert_eq!(duplicate.code(), Some("7500"));
    assert!(!format!("{duplicate} {duplicate:?}").contains("rust-native-title"));
    let notifications = DatabaseNotificationCenter::open(provider.clone())
        .await
        .unwrap();
    notifications
        .send(
            owner,
            CreateNotification {
                kind: "rust-direct".into(),
                title: "rust-native".into(),
                body: "rust-fixture".into(),
                data: None,
                channels: None,
            },
        )
        .await
        .unwrap();
    provider
        .query(
            "CREATE TRIGGER rust_reject_notification BEFORE INSERT ON notifications
         WHEN NEW.title = 'rust-denied' BEGIN SELECT RAISE(ABORT, 'rust fixture'); END",
            &[],
        )
        .await
        .unwrap();
}
