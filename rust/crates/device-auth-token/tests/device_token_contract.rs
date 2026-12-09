use std::sync::Arc;

use chrono::{Duration, Utc};
use molecule_api::{
    bond::Registry,
    database::{Cell, DATABASE, Database, Parameter},
};
use molecule_api_device_auth_token::{DeviceTokens, Dialect, IssueToken, TokenError};
#[cfg(feature = "mysql")]
use molecule_api_sqlx::Mysql;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use uuid::Uuid;

#[test]
fn device_token_utilities_match_typescript_hashes_and_never_infer_a_random_prefix() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use molecule_api_device_auth_token::utilities::{
        DEFAULT_PREFIX, MASKED_TAIL_LENGTH, PLAINTEXT_BYTES, constant_time_equal,
        generate_plaintext_token, hash_plaintext_token,
    };

    assert_eq!(
        hash_plaintext_token("rust-device-token-fixture"),
        "6ab4e1338542dee1a76efb9b73bb702a2d947a96bd770f17222c1370ae759bfd"
    );
    assert!(constant_time_equal("rust-é", "rust-é"));
    assert!(!constant_time_equal("rust\0x", "rust"));
    assert!(!constant_time_equal("rust-x", "rust-y"));
    assert!(constant_time_equal("", ""));
    assert!(!constant_time_equal("rust-é", "rust-e\u{301}"));

    for explicit in [None, Some("rust-live_"), Some("rust-device_2026_")] {
        let token = generate_plaintext_token(explicit).unwrap();
        let prefix = explicit.unwrap_or(DEFAULT_PREFIX);
        let encoded = token
            .expose()
            .strip_prefix(prefix)
            .expect("issuance prefix");
        assert_eq!(
            URL_SAFE_NO_PAD
                .decode(encoded)
                .expect("URL-safe random bytes")
                .len(),
            PLAINTEXT_BYTES
        );
        let tail = &encoded[encoded.len() - MASKED_TAIL_LENGTH..];
        assert!(token.masked() == format!("{prefix}…{tail}"));
    }
    for prefix in ["", "rust/invalid", "rust-é"] {
        assert!(matches!(
            generate_plaintext_token(Some(prefix)),
            Err(TokenError::InvalidPrefix)
        ));
    }
}

#[tokio::test]
async fn sqlite_device_tokens_cover_hash_only_issuance_expiry_usage_and_atomic_rotation() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    verify_lifecycle(Arc::new(database), Uuid::new_v4()).await;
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
    verify_live_lifecycle(Arc::new(database)).await;
}

#[cfg(feature = "mysql")]
#[tokio::test]
#[ignore = "requires MOLECULE_TEST_MYSQL_URL pointing to a rust-prefixed test database"]
async fn mysql_device_tokens_cover_hash_only_issuance_expiry_usage_and_atomic_rotation() {
    let endpoint =
        std::env::var("MOLECULE_TEST_MYSQL_URL").expect("configure the MySQL token database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let database = Mysql::open(&endpoint, FailureReporter::default())
        .await
        .expect("open the MySQL token database");
    verify_live_lifecycle(Arc::new(database)).await;
}

async fn verify_live_lifecycle(database: Arc<dyn Database>) {
    let device = Uuid::new_v4();
    let result = {
        let database = Arc::clone(&database);
        tokio::spawn(async move { verify_lifecycle(database, device).await }).await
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

#[tokio::test]
async fn sqlite_legacy_device_tokens_keep_their_hash_scopes_and_metadata_after_upgrade() {
    use molecule_api_device_auth_token::utilities::hash_plaintext_token;

    let database: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    database
        .query(
            r#"CREATE TABLE device_auth_tokens (
        id TEXT PRIMARY KEY, "deviceId" TEXT NOT NULL, "hashedToken" TEXT UNIQUE NOT NULL,
        masked TEXT NOT NULL, scopes TEXT NOT NULL, "createdAt" TEXT NOT NULL,
        "lastUsedAt" TEXT, "lastUsedIp" TEXT, "expiresAt" TEXT, "revokedAt" TEXT,
        version INTEGER NOT NULL, last_used_ip TEXT
    )"#,
            &[],
        )
        .await
        .unwrap();
    let id = Uuid::new_v4();
    let device = Uuid::new_v4();
    let plaintext = "rust-migrated-token-fixture";
    let hash = hash_plaintext_token(plaintext);
    database.query(r#"INSERT INTO device_auth_tokens (
        id, "deviceId", "hashedToken", masked, scopes, "createdAt", "lastUsedAt", "lastUsedIp", version
    ) VALUES ($1, $2, $3, 'rust-…ture', '["rust-telemetry"]', '2026-08-02T00:00:00Z', '2026-08-03T01:02:03Z', '192.0.2.2', 1)"#,
        &[Parameter::Uuid(id), Parameter::Uuid(device), Parameter::Text(&hash)],
    ).await.unwrap();

    let registry = Registry::default();
    registry.register(DATABASE, database.clone()).unwrap();
    assert!(matches!(
        DeviceTokens::from_registry(&registry).await,
        Err(TokenError::ConflictingLegacyColumn("last_used_ip"))
    ));
    let legacy = database.query("SELECT COUNT(*) AS total FROM pragma_table_info('device_auth_tokens') WHERE name = 'hashedToken'", &[]).await.unwrap();
    assert_eq!(legacy.rows[0].get("total"), Some(&Cell::Integer(1)));
    database
        .query(
            "ALTER TABLE device_auth_tokens DROP COLUMN last_used_ip",
            &[],
        )
        .await
        .unwrap();

    for _ in 0..2 {
        let service = DeviceTokens::from_registry(&registry).await.unwrap();
        let token = service.verify(plaintext).await.unwrap().unwrap();
        assert_eq!(token.id, id);
        assert_eq!(token.device_id, device);
        assert_eq!(token.scopes, ["rust-telemetry"]);
        assert_eq!(token.last_used_ip.as_deref(), Some("192.0.2.2"));
        assert_eq!(
            token.last_used_at.unwrap().to_rfc3339(),
            "2026-08-03T01:02:03+00:00"
        );
        assert_eq!(token.masked, "rust-…ture");
    }
}

async fn verify_lifecycle(database: Arc<dyn Database>, device: Uuid) {
    let registry = Registry::default();
    assert!(matches!(
        DeviceTokens::from_registry(&registry).await,
        Err(TokenError::MissingDatabase(_))
    ));
    registry.register(DATABASE, database.clone()).unwrap();
    let service = DeviceTokens::from_registry(&registry).await.unwrap();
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
    let wire: serde_json::Value = serde_json::from_str(&public_metadata).unwrap();
    assert_eq!(
        wire["created_at"],
        existing
            .created_at
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    );
    assert_eq!(
        wire["expires_at"],
        existing
            .expires_at
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    );
    assert!(wire["last_used_at"].is_null() && wire["revoked_at"].is_null());

    let stored = database
        .query(
            "SELECT hashed_token FROM device_auth_tokens WHERE id = $1",
            &[Parameter::Uuid(existing.id)],
        )
        .await
        .unwrap();
    let digest = match stored.rows[0].get("hashed_token") {
        Some(Cell::Text(digest)) => digest.as_str(),
        Some(Cell::Bytes(digest)) => {
            std::str::from_utf8(digest).expect("the hash is stored as hexadecimal text")
        }
        _ => panic!("stored device token hash was missing"),
    };
    assert!(digest != plaintext);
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
