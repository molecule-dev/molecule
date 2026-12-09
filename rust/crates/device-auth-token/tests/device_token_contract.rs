use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use molecule_api::{
    bond::Registry,
    database::{Cell, DATABASE, Database, Parameter},
};
use molecule_api_device_auth_token::{
    DeviceTokens, Dialect, IssueToken, TABLE_NAME, TokenError, resource_definition,
};
#[cfg(feature = "mysql")]
use molecule_api_sqlx::Mysql;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use url::Url;
use uuid::Uuid;

#[test]
fn device_token_utilities_match_typescript_hashes_and_never_infer_a_random_prefix() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use molecule_api_device_auth_token::utilities::{
        DEFAULT_PREFIX, MASKED_TAIL_LENGTH, PLAINTEXT_BYTES, constant_time_equal,
        generate_plaintext_token, hash_plaintext_token, mask_plaintext_token,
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
    assert_eq!(
        mask_plaintext_token("dvt_live_valid1234", None),
        "dvt_live_…1234"
    );
    assert_eq!(mask_plaintext_token("legacy9876", None), "dvt_…9876");
    assert_eq!(
        mask_plaintext_token("fixture1234", Some("rust-example_")),
        "rust-example_…1234"
    );
    let proof = format!("iot_test_{}B", "a_".repeat(21));
    assert_eq!(mask_plaintext_token(&proof, None), "iot_test_…_a_B");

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

#[test]
fn device_tokens_expose_the_canonical_storage_schema() {
    let schema = resource_definition();
    assert_eq!(schema["name"], "DeviceAuthToken");
    assert_eq!(schema["tableName"], TABLE_NAME);
    assert_eq!(schema["schema"]["additionalProperties"], false);
    assert_eq!(
        schema["schema"]["properties"]["hashed_token"]["type"],
        "string"
    );
    assert_eq!(
        schema["schema"]["properties"]["scopes"]["items"]["type"],
        "string"
    );
    assert_eq!(
        schema["schema"]["required"],
        serde_json::json!(["device_id", "hashed_token", "masked", "scopes", "version"])
    );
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
    database.query(r#"CREATE INDEX "device_auth_tokens_deviceId_index" ON device_auth_tokens ("deviceId")"#, &[]).await.unwrap();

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
    let indexes = database
        .query(
            "SELECT name FROM pragma_index_list('device_auth_tokens')",
            &[],
        )
        .await
        .unwrap();
    assert_standard_indexes(indexes.rows);
}

#[tokio::test]
#[ignore = "requires a local rust-prefixed PostgreSQL URL with disposable database provisioning privileges"]
async fn postgres_legacy_device_tokens_preserve_rows_and_replace_the_lookup_index() {
    let (base, target, name) = legacy_database_target("MOLECULE_TEST_POSTGRESQL_URL");
    let admin = Postgres::open(base.as_str(), FailureReporter::default())
        .await
        .unwrap();
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open_for_migrations(target.as_str(), FailureReporter::default())
            .await
            .unwrap(),
    );
    let outcome = tokio::spawn(verify_live_legacy(
        database.clone(),
        Dialect::Postgres,
        name.clone(),
    ))
    .await;
    database.close().await;
    admin
        .query(&format!(r#"DROP DATABASE "{name}" WITH (FORCE)"#), &[])
        .await
        .unwrap();
    admin.close().await;
    outcome.unwrap();
}

#[cfg(feature = "mysql")]
#[tokio::test]
#[ignore = "requires a local rust-prefixed MySQL URL with disposable database provisioning privileges"]
async fn mysql_legacy_device_tokens_preserve_rows_and_replace_the_lookup_index() {
    let (base, target, name) = legacy_database_target("MOLECULE_TEST_MYSQL_URL");
    let admin = Mysql::open(base.as_str(), FailureReporter::default())
        .await
        .unwrap();
    let database: Arc<dyn Database> = Arc::new(
        Mysql::open_for_migrations(target.as_str(), FailureReporter::default())
            .await
            .unwrap(),
    );
    let outcome = tokio::spawn(verify_live_legacy(
        database.clone(),
        Dialect::Mysql,
        name.clone(),
    ))
    .await;
    database.close().await;
    admin
        .query(&format!("DROP DATABASE `{name}`"), &[])
        .await
        .unwrap();
    admin.close().await;
    outcome.unwrap();
}

fn legacy_database_target(setting: &str) -> (Url, Url, String) {
    let base = std::env::var(setting).expect("configure the isolated device test database");
    let base = Url::parse(&base).unwrap_or_else(|_| panic!("invalid device test database URL"));
    assert!(matches!(
        base.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]")
    ));
    assert!(base.path().starts_with("/rust-"));
    assert!(
        base.query_pairs()
            .all(|(key, _)| matches!(key.as_ref(), "sslmode" | "ssl-mode"))
    );
    let name = format!("rust-device-legacy-{}", Uuid::new_v4().simple());
    let mut target = base.clone();
    target.set_path(&format!("/{name}"));
    (base, target, name)
}

async fn verify_live_legacy(database: Arc<dyn Database>, dialect: Dialect, name: String) {
    use molecule_api_device_auth_token::utilities::hash_plaintext_token;

    let (db_name, quote, uuid, timestamp, scopes, indexes) = match dialect {
        Dialect::Postgres => (
            "SELECT current_database() AS name",
            '"',
            "UUID",
            "TIMESTAMPTZ",
            "JSONB",
            "SELECT indexname AS name FROM pg_indexes WHERE tablename='device_auth_tokens' AND schemaname=current_schema()",
        ),
        Dialect::Mysql => (
            "SELECT DATABASE() AS name",
            '`',
            "CHAR(36)",
            "DATETIME(6)",
            "JSON",
            "SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='device_auth_tokens'",
        ),
        Dialect::Sqlite => unreachable!("SQLite uses an in-memory fixture"),
    };
    let identity = database.query(db_name, &[]).await.unwrap();
    assert_eq!(index_name(&identity.rows[0]), name);
    database.query(&format!(
        "CREATE TABLE device_auth_tokens (
            id {uuid} PRIMARY KEY, {quote}deviceId{quote} {uuid} NOT NULL,
            {quote}hashedToken{quote} CHAR(64) NOT NULL UNIQUE, masked TEXT NOT NULL,
            scopes {scopes} NOT NULL, {quote}createdAt{quote} {timestamp} NOT NULL,
            {quote}lastUsedAt{quote} {timestamp}, {quote}lastUsedIp{quote} TEXT,
            {quote}expiresAt{quote} {timestamp}, {quote}revokedAt{quote} {timestamp}, version INTEGER NOT NULL
        )"), &[]).await.unwrap();
    database.query(&format!("CREATE INDEX {quote}device_auth_tokens_deviceId_index{quote} ON device_auth_tokens ({quote}deviceId{quote})"), &[]).await.unwrap();

    let id = Uuid::new_v4();
    let device = Uuid::new_v4();
    let plaintext = "rust-live-legacy-token-fixture";
    let hash = hash_plaintext_token(plaintext);
    let scopes = serde_json::json!(["rust-telemetry"]);
    let last_used = DateTime::parse_from_rfc3339("2026-08-03T01:02:03Z")
        .unwrap()
        .to_utc();
    database.query(
        &format!("INSERT INTO device_auth_tokens (id,{quote}deviceId{quote},{quote}hashedToken{quote},masked,scopes,{quote}createdAt{quote},{quote}lastUsedAt{quote},{quote}lastUsedIp{quote},version)
                 VALUES ($1,$2,$3,'rust-…ture',$4,$5,$5,'192.0.2.2',1)"),
        &[Parameter::Uuid(id), Parameter::Uuid(device), Parameter::Text(&hash), Parameter::Json(&scopes), Parameter::Timestamp(last_used)],
    ).await.unwrap();

    let registry = Registry::default();
    registry.register(DATABASE, database.clone()).unwrap();
    if dialect == Dialect::Postgres {
        let (first, second) = tokio::join!(
            DeviceTokens::from_registry(&registry),
            DeviceTokens::from_registry(&registry),
        );
        first.unwrap();
        second.unwrap();
    }
    for _ in 0..2 {
        let service = DeviceTokens::from_registry(&registry).await.unwrap();
        let token = service.verify(plaintext).await.unwrap().unwrap();
        assert_eq!((token.id, token.device_id), (id, device));
        assert_eq!(token.scopes, ["rust-telemetry"]);
        assert_eq!(token.last_used_ip.as_deref(), Some("192.0.2.2"));
        assert_eq!(token.last_used_at, Some(last_used));
        assert_eq!(token.masked, "rust-…ture");
        assert_standard_indexes(database.query(indexes, &[]).await.unwrap().rows);
    }
}

fn assert_standard_indexes(indexes: Vec<molecule_api::database::Row>) {
    let names: Vec<_> = indexes.iter().map(index_name).collect();
    assert!(names.contains(&"device_auth_tokens_device_created_index"));
    assert!(!names.contains(&"device_auth_tokens_deviceId_index"));
}

fn index_name(row: &molecule_api::database::Row) -> &str {
    match &row["name"] {
        Cell::Text(value) => value,
        Cell::Bytes(value) => std::str::from_utf8(value).unwrap(),
        _ => panic!("expected textual database metadata"),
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
