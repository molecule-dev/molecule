use std::sync::Arc;

use chrono::{Duration, Utc};
use molecule_api::database::{Cell, Database, Parameter};
use molecule_api_device_auth_token::{DeviceTokens, Dialect, IssueToken, TokenError};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use uuid::Uuid;

#[tokio::test]
async fn sqlite_device_tokens_cover_hash_only_issuance_expiry_usage_and_atomic_rotation() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    verify_lifecycle(Arc::new(database), Dialect::Sqlite, Uuid::new_v4()).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed test database"]
async fn postgres_device_tokens_cover_hash_only_issuance_expiry_usage_and_atomic_rotation() {
    let endpoint =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure the token test database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let database = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .expect("open the token test database");
    let database: Arc<dyn Database> = Arc::new(database);
    let device = Uuid::new_v4();
    let result = {
        let database = Arc::clone(&database);
        tokio::spawn(async move { verify_lifecycle(database, Dialect::Postgres, device).await })
            .await
    };
    database
        .query(
            "DELETE FROM device_auth_tokens WHERE device_id = $1",
            &[Parameter::Uuid(device)],
        )
        .await
        .expect("remove isolated token fixtures");
    result.unwrap();
}

#[tokio::test]
async fn sqlite_token_rotation_rolls_back_when_the_new_insert_fails() {
    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let device = Uuid::new_v4();
    let service = DeviceTokens::open(Arc::clone(&database), Dialect::Sqlite)
        .await
        .unwrap();
    let (existing, plaintext) = service
        .issue(IssueToken::new(device))
        .await
        .unwrap()
        .into_parts();
    database
        .query(
            "CREATE TRIGGER rust_block_device_rotation BEFORE INSERT ON device_auth_tokens
         BEGIN SELECT RAISE(ABORT, 'rust-fixture-replacement-error'); END",
            &[],
        )
        .await
        .unwrap();
    assert!(matches!(
        service.rotate(existing.id).await,
        Err(TokenError::Database(_))
    ));
    assert!(service.verify(&plaintext).await.unwrap().is_some());
    assert_eq!(service.list(device).await.unwrap().len(), 1);
}

async fn verify_lifecycle(database: Arc<dyn Database>, dialect: Dialect, device: Uuid) {
    let service = DeviceTokens::open(Arc::clone(&database), dialect)
        .await
        .unwrap();
    let expiration = Utc::now() + Duration::hours(2);
    let mut input = IssueToken::new(device);
    input.scopes = vec![
        "rust-metrics:read".to_owned(),
        "rust-device:write".to_owned(),
    ];
    input.expires_at = Some(expiration);
    input.prefix = Some("rust-dvt_".to_owned());
    let (existing, plaintext) = service.issue(input).await.unwrap().into_parts();
    assert!(plaintext.starts_with("rust-dvt_"));
    assert_eq!(plaintext.len(), "rust-dvt_".len() + 43);
    assert!(existing.masked.starts_with("rust-dvt_…"));
    assert!(existing.masked.ends_with(&plaintext[plaintext.len() - 4..]));
    assert!(existing.last_used_at.is_none());
    assert!(existing.revoked_at.is_none());
    let public_metadata = serde_json::to_string(&existing).unwrap();
    assert!(!public_metadata.contains(&plaintext));
    assert!(!public_metadata.contains("hashed_token"));

    let stored = database
        .query(
            "SELECT hashed_token FROM device_auth_tokens WHERE id = $1",
            &[Parameter::Uuid(existing.id)],
        )
        .await
        .unwrap();
    let Some(Cell::Text(digest)) = stored.rows[0].get("hashed_token") else {
        panic!("stored device token hash was missing");
    };
    assert!(digest != &plaintext);
    assert_eq!(digest.len(), 64);
    assert!(digest.bytes().all(|value| value.is_ascii_hexdigit()));
    assert!(
        service
            .verify("rust-invalid-device-token")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        service.verify(&plaintext).await.unwrap().unwrap().id,
        existing.id
    );
    assert!(service.list(Uuid::new_v4()).await.unwrap().is_empty());

    service
        .record_use(existing.id, Some("192.0.2.2"))
        .await
        .unwrap();
    service.record_use(existing.id, None).await.unwrap();
    let used = service.verify(&plaintext).await.unwrap().unwrap();
    assert!(used.last_used_at.is_some());
    assert_eq!(used.last_used_ip.as_deref(), Some("192.0.2.2"));

    let (first, second) = tokio::join!(service.rotate(existing.id), service.rotate(existing.id));
    let replacement = match (first, second) {
        (Ok(issued), Err(TokenError::AlreadyRevoked))
        | (Err(TokenError::AlreadyRevoked), Ok(issued)) => issued,
        _ => panic!("exactly one concurrent device token rotation should win"),
    };
    let (replacement, new_plaintext) = replacement.into_parts();
    assert!(new_plaintext != plaintext);
    assert!(new_plaintext.starts_with("dvt_"));
    assert_eq!(replacement.scopes, existing.scopes);
    assert_eq!(replacement.expires_at, existing.expires_at);
    assert!(service.verify(&plaintext).await.unwrap().is_none());
    assert_eq!(
        service.verify(&new_plaintext).await.unwrap().unwrap().id,
        replacement.id
    );

    service.revoke(replacement.id).await.unwrap();
    service.revoke(replacement.id).await.unwrap();
    assert!(service.verify(&new_plaintext).await.unwrap().is_none());
    assert_eq!(service.list(device).await.unwrap().len(), 2);
    assert!(matches!(
        service.rotate(Uuid::new_v4()).await,
        Err(TokenError::Missing)
    ));

    let mut expired_input = IssueToken::new(device);
    expired_input.expires_at = Some(Utc::now() - Duration::seconds(10));
    let (_, expired) = service.issue(expired_input).await.unwrap().into_parts();
    assert!(service.verify(&expired).await.unwrap().is_none());

    let mut invalid_prefix = IssueToken::new(device);
    invalid_prefix.prefix = Some("rust-unsafe\nheader".to_owned());
    assert!(matches!(
        service.issue(invalid_prefix).await,
        Err(TokenError::InvalidPrefix)
    ));
}
