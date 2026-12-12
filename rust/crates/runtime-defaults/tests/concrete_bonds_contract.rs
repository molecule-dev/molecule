#![cfg(feature = "concrete-bonds")]

//! Deterministic contract tests for the `concrete-bonds` zero-extra-trait-arg setups matching
//! `@molecule/api-bonds-default-express` (`setup.ts`).

use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, Request},
    routing::{get, post},
};
use futures_util::StreamExt;
use molecule_api::{
    activity::{ACTIVITY, ActivityEvent, ActivityFuture, ActivitySink, ActivityType},
    ai::{
        AiClient, Chat, ChatError, Content as ChatContent, Message as ChatMessage, Role as ChatRole,
    },
    ai_speech::{SPEECH, SynthesisParams},
    analytics::{ANALYTICS, Event as AnalyticsEvent, PageView, User as AnalyticsUser},
    audit::{AUDIT, AuditEntry, AuditQuery},
    bond::Registry,
    cache::{CACHE, Options as CacheOptions},
    config::{CONFIG, ConfigProvider, Values},
    cron::CRON,
    data_store::DATASTORE,
    database::{
        Connection as DbConnection, DATABASE, Database, DatabaseFuture, Parameter, QueryResult,
        SqlDialect, Transaction as DbTransaction,
        migration::{MIGRATOR, MigrationFuture, MigrationPlan, MigrationSummary, Migrator},
    },
    email::{Address, EMAILS, EmailError, Message as EmailMessage, Recipients},
    embeddings::{EMBEDDINGS, Options as EmbedOptions},
    encryption::{ENCRYPTION, EncryptionError},
    error_tracking::{ERROR_TRACKING, Severity},
    geolocation::{Capabilities as GeoCapabilities, GEOLOCATION},
    http::{HTTP, HttpError},
    image::IMAGE,
    import_export::IMPORT_EXPORT,
    logger::{Entry as LogEntry, LOGGER, Level, Logger},
    notifications::{NOTIFICATIONS, Notification as AlertNotification},
    payments::{NotificationAuthentication, PAYMENTS, PaymentError, SubscriptionChange},
    pdf::PDF,
    permissions::{Context as PermContext, CreateRole, PERMISSIONS, Permission},
    push::{
        Notification as PushNotification, NotificationOptions as PushNotificationOptions, PUSH,
        PushError, Subscription as PushSub, SubscriptionKeys,
    },
    queue::{Message as QueueMessage, QUEUE, QueueName, ReceiveOptions},
    rate_limit::RATE_LIMIT,
    reporting::REPORTING,
    search::{Document, SEARCH, SearchQuery},
    secrets::SecretValue,
    uploads::{UPLOADS, Upload, UploadError},
    vector::VECTOR_STORE,
    webhook::WEBHOOK,
    workflow::{Definition as WorkflowDefinition, WORKFLOW},
};
use molecule_api_media_streaming::MEDIA_STREAMING;
use molecule_api_realtime::{Provider as RealtimeProvider, REALTIME, Realtime};
use molecule_api_runtime_defaults::concrete::{
    ConcreteSetupError, create_migrator_pglite, pglite_config_from_provider,
    resolve_openai_chat_model, resolve_openai_embedding_model, resolve_openai_speech_models,
    setup_ai_anthropic, setup_ai_embeddings_openai, setup_ai_openai, setup_ai_speech_openai,
    setup_ai_vector_store_pgvector, setup_analytics_http, setup_api_analytics_default,
    setup_audit_database, setup_cache_memory, setup_cache_redis, setup_config_env_default,
    setup_cron_node_cron, setup_database_pglite, setup_database_postgresql, setup_emails_capture,
    setup_emails_mailgun, setup_encryption_aes, setup_error_tracking_console,
    setup_error_tracking_sentry, setup_geolocation_google, setup_geolocation_mapbox,
    setup_http_fetch, setup_image_sharp, setup_import_export_csv, setup_media_streaming_hls,
    setup_notifications_webhook, setup_payments_capture, setup_payments_stripe, setup_pdf_pdfkit,
    setup_permissions_custom, setup_push_notifications_web_push, setup_queue_memory,
    setup_queue_redis, setup_rate_limit_memory, setup_realtime_socketio, setup_realtime_sse,
    setup_realtime_ws, setup_reporting_database, setup_search_meilisearch, setup_service_payment,
    setup_uploads_s3, setup_webhook_http, setup_workflow_database,
};
use molecule_api_sqlx::{FailureReporter, Sqlite};
use serde_json::{Map, Value, json};
use tokio::{io::AsyncReadExt, net::TcpListener};
use uuid::Uuid;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp test directory");
        Self(dir)
    }

    fn path(&self) -> &PathBuf {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct MutableConfig {
    values: Mutex<BTreeMap<String, String>>,
}

impl MutableConfig {
    fn from_pairs(pairs: &[(&str, &str)]) -> Arc<Self> {
        let mut map = BTreeMap::new();
        for (key, value) in pairs {
            map.insert((*key).to_owned(), (*value).to_owned());
        }
        Arc::new(Self {
            values: Mutex::new(map),
        })
    }

    fn set(&self, key: &str, value: &str) {
        self.values
            .lock()
            .unwrap()
            .insert(key.to_owned(), value.to_owned());
    }

    fn remove(&self, key: &str) {
        self.values.lock().unwrap().remove(key);
    }

    fn as_provider(self: &Arc<Self>) -> Arc<dyn ConfigProvider> {
        Arc::clone(self) as Arc<dyn ConfigProvider>
    }
}

impl ConfigProvider for MutableConfig {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.values
            .lock()
            .unwrap()
            .get(key)
            .cloned()
            .map(SecretValue::new)
    }

    fn get_all(&self) -> Values {
        self.values
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), SecretValue::new(v.clone())))
            .collect()
    }
}

#[derive(Default)]
struct RecordingLogger {
    entries: Mutex<Vec<(Level, String)>>,
}

impl RecordingLogger {
    fn take(&self) -> Vec<(Level, String)> {
        std::mem::take(&mut *self.entries.lock().unwrap())
    }
}

impl Logger for RecordingLogger {
    fn emit(&self, entry: LogEntry<'_>) {
        self.entries
            .lock()
            .unwrap()
            .push((entry.level, entry.message.to_owned()));
    }
}

#[derive(Default)]
struct RecordingActivity(Mutex<Vec<ActivityEvent>>);

impl RecordingActivity {
    fn take(&self) -> Vec<ActivityEvent> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

impl ActivitySink for RecordingActivity {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        self.0.lock().unwrap().push(event);
        Box::pin(async { Ok(()) })
    }
}

fn assert_single_fallback_log(
    logs: &[(Level, String)],
    category: &str,
    fallback_pkg: &str,
    missing_env: &str,
) {
    assert_eq!(
        logs.len(),
        1,
        "expected exactly 1 fallback log for {category}, got {logs:?}"
    );
    let (level, message) = &logs[0];
    assert_eq!(*level, Level::Info);
    assert!(
        message.contains(category),
        "log must name category {category}: {message}"
    );
    assert!(
        message.contains(fallback_pkg),
        "log must name fallback package {fallback_pkg}: {message}"
    );
    assert!(
        message.contains(missing_env),
        "log must name missing env {missing_env}: {message}"
    );
    assert!(
        message.to_ascii_lowercase().contains("development")
            && message.to_ascii_lowercase().contains("production"),
        "log must explain development default vs production: {message}"
    );
}

#[tokio::test]
async fn concrete_dev_fallbacks_and_boot_logging_match_express_contract() {
    let upload_dir = TempDirGuard::new("mol-concrete-uploads");
    let upload_path = upload_dir.path().to_str().unwrap().to_owned();

    // --- 1. Emails (Mailgun -> emails-capture in dev; Mailgun when configured or in prod) ---
    {
        let bonds = Arc::new(Registry::default());
        let logger = Arc::new(RecordingLogger::default());
        bonds.bond(LOGGER, logger.clone());

        let cfg = MutableConfig::from_pairs(&[("NODE_ENV", "development")]);
        let captured = setup_emails_mailgun(&bonds, &cfg.as_provider())
            .expect("dev fallback")
            .expect("should fall back to capture");
        assert_single_fallback_log(
            &logger.take(),
            "emails",
            "@molecule/api-emails-capture",
            "MAILGUN_API_KEY",
        );

        let transport = bonds.get(EMAILS).expect("emails bonded");
        transport
            .send_mail(EmailMessage {
                from: Address::Plain("noreply@example.test".to_owned()),
                to: Recipients::One(Address::Plain("user@example.test".to_owned())),
                cc: None,
                bcc: None,
                reply_to: None,
                subject: "Welcome".to_owned(),
                text: Some("hello".to_owned()),
                html: None,
                attachments: Vec::new(),
                subject_key: None,
                text_key: None,
                html_key: None,
            })
            .await
            .expect("capture delivery succeeds");
        assert_eq!(captured.take().len(), 1);

        // Partial Mailgun credentials in dev (only API key, missing domain) -> still falls back!
        let partial_key = ["partial", "mailgun", "key"].join("-");
        cfg.set("MAILGUN_API_KEY", &partial_key);
        assert!(
            setup_emails_mailgun(&bonds, &cfg.as_provider())
                .expect("partial creds dev fallback")
                .is_some()
        );
        assert_single_fallback_log(
            &logger.take(),
            "emails",
            "@molecule/api-emails-capture",
            "MAILGUN_DOMAIN",
        );

        // Configured in dev -> Mailgun, zero fallback logs
        let synthetic_key = ["local", "mailgun", "token"].join("-");
        cfg.set("MAILGUN_API_KEY", &synthetic_key);
        cfg.set("MAILGUN_DOMAIN", "mg.example.test");
        assert!(
            setup_emails_mailgun(&bonds, &cfg.as_provider())
                .expect("configured mailgun")
                .is_none()
        );
        assert!(logger.take().is_empty());

        // Missing domain only in production -> deferred Mailgun fails loudly naming MAILGUN_DOMAIN
        cfg.remove("MAILGUN_DOMAIN");
        cfg.set("NODE_ENV", "production");
        assert!(
            setup_emails_mailgun(&bonds, &cfg.as_provider())
                .expect("prod missing domain")
                .is_none()
        );
        assert!(logger.take().is_empty());
        let domain_err = bonds
            .get(EMAILS)
            .unwrap()
            .send_mail(EmailMessage {
                from: Address::Plain("noreply@example.test".to_owned()),
                to: Recipients::One(Address::Plain("user@example.test".to_owned())),
                cc: None,
                bcc: None,
                reply_to: None,
                subject: "Prod domain".to_owned(),
                text: Some("body".to_owned()),
                html: None,
                attachments: Vec::new(),
                subject_key: None,
                text_key: None,
                html_key: None,
            })
            .await
            .err()
            .expect("expected missing MAILGUN_DOMAIN error");
        match domain_err {
            EmailError::ConfigNotConfigured(cfg_err) => {
                assert_eq!(cfg_err.key(), "MAILGUN_DOMAIN");
                assert_eq!(cfg_err.status_code(), 503);
            }
            other => panic!("expected ConfigNotConfigured(MAILGUN_DOMAIN), got {other:?}"),
        }

        // Missing both in production -> deferred Mailgun, zero fallback logs, loud ConfigNotConfigured on send
        cfg.remove("MAILGUN_API_KEY");
        assert!(
            setup_emails_mailgun(&bonds, &cfg.as_provider())
                .expect("prod deferred mailgun")
                .is_none()
        );
        assert!(logger.take().is_empty());
        let prod_err = bonds
            .get(EMAILS)
            .unwrap()
            .send_mail(EmailMessage {
                from: Address::Plain("noreply@example.test".to_owned()),
                to: Recipients::One(Address::Plain("user@example.test".to_owned())),
                cc: None,
                bcc: None,
                reply_to: None,
                subject: "Prod".to_owned(),
                text: Some("body".to_owned()),
                html: None,
                attachments: Vec::new(),
                subject_key: None,
                text_key: None,
                html_key: None,
            })
            .await
            .err()
            .expect("expected prod mailgun error");
        match prod_err {
            EmailError::ConfigNotConfigured(cfg_err) => {
                assert_eq!(cfg_err.key(), "MAILGUN_API_KEY");
                assert_eq!(cfg_err.status_code(), 503);
            }
            other => panic!("expected ConfigNotConfigured in prod, got {other:?}"),
        }
    }

    // --- 2. Uploads (S3 -> uploads-filesystem in dev; S3 when configured or in prod) ---
    {
        let bonds = Arc::new(Registry::default());
        let logger = Arc::new(RecordingLogger::default());
        bonds.bond(LOGGER, logger.clone());

        let cfg = MutableConfig::from_pairs(&[
            ("NODE_ENV", "development"),
            ("FILE_UPLOAD_PATH", &upload_path),
        ]);
        let fell_back = setup_uploads_s3(&bonds, &cfg.as_provider())
            .await
            .expect("dev filesystem fallback");
        assert!(fell_back);
        assert_single_fallback_log(
            &logger.take(),
            "uploads",
            "@molecule/api-uploads-filesystem",
            "AWS_ACCESS_KEY_ID",
        );

        let uploads = bonds.get(UPLOADS).expect("uploads bonded");
        uploads.ping().await.expect("filesystem upload ping");
        let stored = uploads
            .upload(Upload {
                fieldname: "file".to_owned(),
                filename: Some("hello.txt".to_owned()),
                encoding: "7bit".to_owned(),
                mime_type: "text/plain".to_owned(),
                allow_active_types: false,
                stream: Box::pin(std::io::Cursor::new(b"molecule-upload".to_vec())),
                cancel: Default::default(),
            })
            .await
            .expect("filesystem upload");
        let mut reader = uploads
            .get_file(&stored.id)
            .await
            .expect("get_file")
            .expect("stored file exists");
        let mut content = Vec::new();
        reader.read_to_end(&mut content).await.unwrap();
        assert_eq!(content, b"molecule-upload");
        uploads.delete_file(&stored.id).await.unwrap();

        // Partial AWS creds in dev (bucket missing) -> still falls back to filesystem
        cfg.set("AWS_ACCESS_KEY_ID", "local-access");
        cfg.set("AWS_SECRET_ACCESS_KEY", "local-secret");
        assert!(
            setup_uploads_s3(&bonds, &cfg.as_provider())
                .await
                .expect("partial aws dev fallback")
        );
        assert_single_fallback_log(
            &logger.take(),
            "uploads",
            "@molecule/api-uploads-filesystem",
            "AWS_S3_BUCKET",
        );

        // Configured in dev -> S3, zero fallback logs
        cfg.set("AWS_S3_BUCKET", "local-bucket");
        assert!(
            !setup_uploads_s3(&bonds, &cfg.as_provider())
                .await
                .expect("s3 configured")
        );
        assert!(logger.take().is_empty());

        // Production without AWS creds -> S3 (no fallback), loud InvalidConfiguration on ping
        cfg.remove("AWS_ACCESS_KEY_ID");
        cfg.remove("AWS_SECRET_ACCESS_KEY");
        cfg.remove("AWS_S3_BUCKET");
        cfg.set("NODE_ENV", "production");
        assert!(
            !setup_uploads_s3(&bonds, &cfg.as_provider())
                .await
                .expect("prod s3")
        );
        assert!(logger.take().is_empty());
        assert_eq!(
            bonds.get(UPLOADS).unwrap().ping().await,
            Err(UploadError::InvalidConfiguration)
        );
    }

    // --- 3. Search (Meilisearch -> SQL search in dev; works even wired before DATABASE!) ---
    {
        let bonds = Arc::new(Registry::default());
        let logger = Arc::new(RecordingLogger::default());
        bonds.bond(LOGGER, logger.clone());

        let cfg = MutableConfig::from_pairs(&[("NODE_ENV", "development")]);
        assert!(setup_search_meilisearch(&bonds, &cfg.as_provider()).expect("dev search fallback"));
        assert_single_fallback_log(
            &logger.take(),
            "search",
            "@molecule/api-search-postgres",
            "MEILISEARCH_URL",
        );

        // Bond SQLite AFTER setup_search_meilisearch -> deferred SQL search resolves and works!
        let sqlite = Arc::new(
            Sqlite::open("sqlite::memory:", FailureReporter::default())
                .await
                .unwrap(),
        );
        bonds.bond(DATABASE, sqlite);
        let search = bonds.get(SEARCH).expect("search bonded");
        search.create_index("articles", None).await.unwrap();
        let mut doc = Document::new();
        doc.insert(
            "title".to_owned(),
            Value::String("Molecule Rust".to_owned()),
        );
        search.index("articles", "doc-1", &doc).await.unwrap();
        let hits = search
            .search(
                "articles",
                &SearchQuery {
                    text: "Molecule".to_owned(),
                    ..SearchQuery::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(hits.total, 1);

        // Also verify eager dev fallback when DATABASE is already bonded before setup_search_meilisearch
        assert!(
            setup_search_meilisearch(&bonds, &cfg.as_provider())
                .expect("eager dev search fallback")
        );
        assert_single_fallback_log(
            &logger.take(),
            "search",
            "@molecule/api-search-postgres",
            "MEILISEARCH_URL",
        );

        // Configured in dev -> Meilisearch, no fallback log
        cfg.set("MEILISEARCH_URL", "http://127.0.0.1:7700");
        assert!(!setup_search_meilisearch(&bonds, &cfg.as_provider()).expect("meilisearch"));
        assert!(logger.take().is_empty());

        // Production without MEILISEARCH_URL -> Meilisearch, no fallback log
        cfg.remove("MEILISEARCH_URL");
        cfg.set("NODE_ENV", "production");
        assert!(!setup_search_meilisearch(&bonds, &cfg.as_provider()).expect("prod meilisearch"));
        assert!(logger.take().is_empty());
    }

    // --- 4. Push (WebPush -> push-capture in dev; WebPush when configured or in prod) ---
    {
        let bonds = Arc::new(Registry::default());
        let logger = Arc::new(RecordingLogger::default());
        let activity = Arc::new(RecordingActivity::default());
        bonds.bond(LOGGER, logger.clone());
        bonds.bond(ACTIVITY, activity.clone());

        let cfg = MutableConfig::from_pairs(&[("NODE_ENV", "development")]);
        assert!(
            setup_push_notifications_web_push(&bonds, &cfg.as_provider())
                .expect("dev push fallback")
        );
        assert_single_fallback_log(
            &logger.take(),
            "push-notifications",
            "@molecule/api-push-capture",
            "VAPID_PUBLIC_KEY",
        );

        let push = bonds.get(PUSH).expect("push bonded");
        assert_eq!(
            push.generate_vapid_keys().err(),
            Some(PushError::Unsupported)
        );
        let send_res = push
            .send(
                &PushSub {
                    endpoint: "https://push.example.test/sub/1".to_owned(),
                    keys: SubscriptionKeys {
                        p256dh: "p256dh".to_owned(),
                        auth: "auth".to_owned(),
                    },
                },
                &PushNotification {
                    title: "Ping".to_owned(),
                    options: Some(PushNotificationOptions {
                        body: Some("Hello".to_owned()),
                        ..PushNotificationOptions::default()
                    }),
                },
                None,
            )
            .await
            .expect("push capture send");
        assert_eq!(send_res.status_code, 201);
        let events = activity.take();
        assert_eq!(events.len(), 1);
        assert!(matches!(events[0].category, ActivityType::Push));

        // Partial VAPID creds in dev (only public key) -> still falls back to capture
        cfg.set("VAPID_PUBLIC_KEY", "pub");
        assert!(
            setup_push_notifications_web_push(&bonds, &cfg.as_provider())
                .expect("partial vapid dev fallback")
        );
        assert_single_fallback_log(
            &logger.take(),
            "push-notifications",
            "@molecule/api-push-capture",
            "VAPID_PRIVATE_KEY",
        );

        // Configured in dev -> WebPush (supports generate_vapid_keys!)
        cfg.set("VAPID_PRIVATE_KEY", "priv");
        assert!(
            !setup_push_notifications_web_push(&bonds, &cfg.as_provider()).expect("web-push dev")
        );
        assert!(logger.take().is_empty());
        assert!(bonds.get(PUSH).unwrap().generate_vapid_keys().is_ok());

        // Production without VAPID keys -> WebPush (no fallback)
        cfg.remove("VAPID_PUBLIC_KEY");
        cfg.remove("VAPID_PRIVATE_KEY");
        cfg.set("NODE_ENV", "production");
        assert!(
            !setup_push_notifications_web_push(&bonds, &cfg.as_provider()).expect("web-push prod")
        );
        assert!(logger.take().is_empty());
        assert!(bonds.get(PUSH).unwrap().generate_vapid_keys().is_ok());
    }

    // --- 5. Geolocation Mapbox & Google (-> Nominatim in dev; primary in prod/when configured) ---
    {
        let bonds = Arc::new(Registry::default());
        let logger = Arc::new(RecordingLogger::default());
        bonds.bond(LOGGER, logger.clone());

        // Mapbox dev fallback -> Nominatim
        let cfg = MutableConfig::from_pairs(&[("NODE_ENV", "development")]);
        assert!(setup_geolocation_mapbox(&bonds, &cfg.as_provider()).expect("mapbox fallback"));
        assert_single_fallback_log(
            &logger.take(),
            "geolocation",
            "@molecule/api-geolocation-nominatim",
            "MAPBOX_ACCESS_TOKEN",
        );
        assert_eq!(
            bonds.get(GEOLOCATION).unwrap().capabilities(),
            GeoCapabilities {
                autocomplete: false,
                timezone: false
            }
        );

        // Mapbox configured -> Mapbox capabilities
        let mapbox_token = ["local", "mapbox", "tok"].join(".");
        cfg.set("MAPBOX_ACCESS_TOKEN", &mapbox_token);
        assert!(!setup_geolocation_mapbox(&bonds, &cfg.as_provider()).expect("mapbox configured"));
        assert!(logger.take().is_empty());
        assert_eq!(
            bonds.get(GEOLOCATION).unwrap().capabilities(),
            GeoCapabilities {
                autocomplete: true,
                timezone: false
            }
        );

        // Mapbox production without token -> deferred Mapbox, no fallback, InvalidConfiguration on geocode
        cfg.remove("MAPBOX_ACCESS_TOKEN");
        cfg.set("NODE_ENV", "production");
        assert!(!setup_geolocation_mapbox(&bonds, &cfg.as_provider()).expect("mapbox prod"));
        assert!(logger.take().is_empty());
        assert_eq!(
            bonds.get(GEOLOCATION).unwrap().capabilities(),
            GeoCapabilities {
                autocomplete: true,
                timezone: false
            }
        );
        assert_eq!(
            bonds.get(GEOLOCATION).unwrap().geocode("Seattle").await,
            Err(HttpError::InvalidConfiguration)
        );

        // Google dev fallback -> Nominatim
        cfg.set("NODE_ENV", "development");
        assert!(setup_geolocation_google(&bonds, &cfg.as_provider()).expect("google fallback"));
        assert_single_fallback_log(
            &logger.take(),
            "geolocation",
            "@molecule/api-geolocation-nominatim",
            "GOOGLE_MAPS_API_KEY",
        );
        assert_eq!(
            bonds.get(GEOLOCATION).unwrap().capabilities(),
            GeoCapabilities {
                autocomplete: false,
                timezone: false
            }
        );

        // Google configured -> Google capabilities (autocomplete + timezone)
        let google_key = ["local", "maps", "key"].join("-");
        cfg.set("GOOGLE_MAPS_API_KEY", &google_key);
        assert!(!setup_geolocation_google(&bonds, &cfg.as_provider()).expect("google configured"));
        assert!(logger.take().is_empty());
        assert_eq!(
            bonds.get(GEOLOCATION).unwrap().capabilities(),
            GeoCapabilities {
                autocomplete: true,
                timezone: true
            }
        );

        // Google production without key -> deferred Google, no fallback, InvalidConfiguration on geocode
        cfg.remove("GOOGLE_MAPS_API_KEY");
        cfg.set("NODE_ENV", "production");
        assert!(!setup_geolocation_google(&bonds, &cfg.as_provider()).expect("google prod"));
        assert!(logger.take().is_empty());
        assert_eq!(
            bonds.get(GEOLOCATION).unwrap().capabilities(),
            GeoCapabilities {
                autocomplete: true,
                timezone: true
            }
        );
        assert_eq!(
            bonds.get(GEOLOCATION).unwrap().geocode("Seattle").await,
            Err(HttpError::InvalidConfiguration)
        );
    }

    // --- 6. Cache (Redis -> memory in dev; lazy Redis when configured or in prod) ---
    {
        let bonds = Arc::new(Registry::default());
        let logger = Arc::new(RecordingLogger::default());
        bonds.bond(LOGGER, logger.clone());

        let cfg = MutableConfig::from_pairs(&[("NODE_ENV", "development")]);
        assert!(setup_cache_redis(&bonds, &cfg.as_provider()).expect("cache dev fallback"));
        assert_single_fallback_log(
            &logger.take(),
            "cache",
            "@molecule/api-cache-memory",
            "REDIS_URL",
        );
        let cache = bonds.get(CACHE).expect("cache bonded");
        cache
            .set("greeting", json!("hi"), CacheOptions::default())
            .await
            .unwrap();
        assert_eq!(cache.get("greeting").await.unwrap(), Some(json!("hi")));

        cfg.set("REDIS_URL", "redis://127.0.0.1:6379");
        assert!(!setup_cache_redis(&bonds, &cfg.as_provider()).expect("cache redis dev"));
        assert!(logger.take().is_empty());

        cfg.remove("REDIS_URL");
        cfg.set("NODE_ENV", "production");
        assert!(!setup_cache_redis(&bonds, &cfg.as_provider()).expect("cache redis prod"));
        assert!(logger.take().is_empty());
    }

    // --- 7. Queue (Redis -> memory in dev; lazy Redis when configured or in prod) ---
    {
        let bonds = Arc::new(Registry::default());
        let logger = Arc::new(RecordingLogger::default());
        bonds.bond(LOGGER, logger.clone());

        let cfg = MutableConfig::from_pairs(&[("NODE_ENV", "development")]);
        assert!(setup_queue_redis(&bonds, &cfg.as_provider()).expect("queue dev fallback"));
        assert_single_fallback_log(
            &logger.take(),
            "queue",
            "@molecule/api-queue-memory",
            "REDIS_URL",
        );
        let queue_provider = bonds.get(QUEUE).expect("queue bonded");
        let q = queue_provider
            .queue(QueueName::new("jobs").unwrap())
            .await
            .unwrap();
        q.send(QueueMessage::new(json!({"task": 1}))).await.unwrap();
        let delivered = q
            .receive(ReceiveOptions {
                max_messages: 1,
                wait: Duration::from_millis(50),
                visibility_timeout: None,
            })
            .await
            .unwrap();
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].body, json!({"task": 1}));

        cfg.set("REDIS_URL", "redis://127.0.0.1:6379");
        assert!(!setup_queue_redis(&bonds, &cfg.as_provider()).expect("queue redis dev"));
        assert!(logger.take().is_empty());

        cfg.remove("REDIS_URL");
        cfg.set("NODE_ENV", "production");
        assert!(!setup_queue_redis(&bonds, &cfg.as_provider()).expect("queue redis prod"));
        assert!(logger.take().is_empty());
    }
}

#[tokio::test]
async fn concrete_ai_providers_lazy_boot_validation_and_non_prod_model_defaults_contract() {
    // 1. Anthropic: boots without key, satisfies AiClient accessors + validate_bonds(), fails loudly on chat
    {
        let bonds = Arc::new(Registry::default());
        let cfg = MutableConfig::from_pairs(&[]);
        setup_ai_anthropic(&bonds, &cfg.as_provider()).expect("anthropic bonds without key");

        let client = AiClient::new(&bonds);
        assert!(client.has_provider(None));
        assert!(client.has_provider(Some("anthropic")));
        assert_eq!(
            client.provider_by_name("anthropic").unwrap().name(),
            "anthropic"
        );
        assert_eq!(client.provider().unwrap().name(), "anthropic");
        assert_eq!(client.require_provider().unwrap().name(), "anthropic");
        assert!(bonds.validate_bonds().is_ok());

        let provider = client.require_provider().unwrap();
        let mut stream = provider.chat(Chat {
            messages: vec![ChatMessage {
                role: ChatRole::User,
                content: ChatContent::Text("hello".to_owned()),
                reasoning: None,
            }],
            ..Chat::default()
        });
        let first = stream.next().await.expect("error event");
        assert_eq!(
            first.unwrap_err(),
            ChatError::Transport(HttpError::InvalidConfiguration)
        );
    }

    // 2. OpenAI: boots without key, resolves non-prod/explicit/prod default models, picks up late key on first chat
    {
        let dev_cfg = MutableConfig::from_pairs(&[("NODE_ENV", "test")]);
        assert_eq!(resolve_openai_chat_model(dev_cfg.as_ref()), "gpt-4o-mini");
        assert_eq!(
            resolve_openai_embedding_model(dev_cfg.as_ref()),
            "text-embedding-3-small"
        );
        assert_eq!(
            resolve_openai_speech_models(dev_cfg.as_ref()),
            ("tts-1".to_owned(), "whisper-1".to_owned())
        );

        let override_cfg = MutableConfig::from_pairs(&[
            ("NODE_ENV", "test"),
            ("OPENAI_TEXT_MODEL", "custom-text-model"),
            ("OPENAI_EMBEDDING_MODEL", "text-embedding-3-large"),
            ("OPENAI_TTS_MODEL", "tts-1-hd"),
            ("OPENAI_STT_MODEL", "gpt-4o-mini-transcribe"),
        ]);
        assert_eq!(
            resolve_openai_chat_model(override_cfg.as_ref()),
            "custom-text-model"
        );
        assert_eq!(
            resolve_openai_embedding_model(override_cfg.as_ref()),
            "text-embedding-3-large"
        );
        assert_eq!(
            resolve_openai_speech_models(override_cfg.as_ref()),
            ("tts-1-hd".to_owned(), "gpt-4o-mini-transcribe".to_owned())
        );

        let prod_cfg = MutableConfig::from_pairs(&[("NODE_ENV", "production")]);
        let prod_chat_model = resolve_openai_chat_model(prod_cfg.as_ref());
        assert_ne!(prod_chat_model, "gpt-4o-mini");

        // Official endpoint without OPENAI_API_KEY: boots cleanly, fails on first chat()
        {
            let official_bonds = Arc::new(Registry::default());
            let official_cfg = MutableConfig::from_pairs(&[("NODE_ENV", "development")]);
            setup_ai_openai(&official_bonds, &official_cfg.as_provider())
                .expect("openai boots without key");
            let provider = AiClient::new(&official_bonds).require_provider().unwrap();
            let mut stream = provider.chat(Chat {
                messages: vec![ChatMessage {
                    role: ChatRole::User,
                    content: ChatContent::Text("no key".to_owned()),
                    reasoning: None,
                }],
                ..Chat::default()
            });
            assert_eq!(
                stream.next().await.expect("error").unwrap_err(),
                ChatError::Transport(HttpError::InvalidConfiguration)
            );
        }

        // Boot without key -> validate_bonds passes; inject key later -> loopback HTTP stub observes
        // the exact late bearer token AND non-prod cheap model ("gpt-4o-mini")!
        #[derive(Clone)]
        struct CapturedRequest {
            auth: Option<String>,
            model: Option<String>,
        }

        #[derive(Clone, Default)]
        struct CaptureState {
            seen: Arc<Mutex<Vec<CapturedRequest>>>,
        }

        async fn capture_chat(
            State(state): State<CaptureState>,
            headers: HeaderMap,
            Json(body): Json<Value>,
        ) -> (HeaderMap, String) {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let model = body.get("model").and_then(Value::as_str).map(str::to_owned);
            state
                .seen
                .lock()
                .unwrap()
                .push(CapturedRequest { auth, model });
            let mut out_headers = HeaderMap::new();
            out_headers.insert("content-type", "text/event-stream".parse().unwrap());
            let sse = concat!(
                "data: {\"id\":\"c1\",\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]\n\n"
            );
            (out_headers, sse.to_owned())
        }

        let state = CaptureState::default();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_router = Router::new()
            .route("/v1/chat/completions", post(capture_chat))
            .with_state(state.clone());
        let server_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, server_router).await;
        });

        let bonds = Arc::new(Registry::default());
        let cfg = MutableConfig::from_pairs(&[
            ("NODE_ENV", "development"),
            (
                "OPENAI_BASE_URL",
                &format!("http://127.0.0.1:{}", addr.port()),
            ),
        ]);
        let selected_model =
            setup_ai_openai(&bonds, &cfg.as_provider()).expect("openai bonds without key");
        assert_eq!(selected_model, "gpt-4o-mini");
        assert!(bonds.validate_bonds().is_ok());

        // Inject synthetic key AFTER setup_ai_openai; first chat call reads it lazily.
        let late_key = ["late", "openai", "token"].join("-");
        cfg.set("OPENAI_API_KEY", &late_key);
        let provider = AiClient::new(&bonds).require_provider().unwrap();
        let mut stream = provider.chat(Chat {
            messages: vec![ChatMessage {
                role: ChatRole::User,
                content: ChatContent::Text("ping".to_owned()),
                reasoning: None,
            }],
            ..Chat::default()
        });
        while let Some(_event) = stream.next().await {}
        server_handle.abort();

        let captured = state.seen.lock().unwrap().clone();
        assert_eq!(captured.len(), 1);
        assert_eq!(
            captured[0].auth.as_deref(),
            Some(format!("Bearer {late_key}").as_str())
        );
        assert_eq!(captured[0].model.as_deref(), Some("gpt-4o-mini"));
    }

    // 3. Embeddings & Speech OpenAI: boot without key, fail loudly on first use
    {
        let bonds = Arc::new(Registry::default());
        let cfg = MutableConfig::from_pairs(&[("NODE_ENV", "development")]);
        let emb_model = setup_ai_embeddings_openai(&bonds, &cfg.as_provider()).unwrap();
        assert_eq!(emb_model, "text-embedding-3-small");
        assert_eq!(bonds.get(EMBEDDINGS).unwrap().name(), "openai");
        assert_eq!(
            bonds
                .get(EMBEDDINGS)
                .unwrap()
                .embed(&["hello".to_owned()], EmbedOptions::default())
                .await
                .unwrap_err(),
            HttpError::InvalidConfiguration
        );

        let (tts, stt) = setup_ai_speech_openai(&bonds, &cfg.as_provider()).unwrap();
        assert_eq!((tts.as_str(), stt.as_str()), ("tts-1", "whisper-1"));
        assert_eq!(bonds.get(SPEECH).unwrap().name(), "openai");
        assert_eq!(
            bonds
                .get(SPEECH)
                .unwrap()
                .synthesize_text(&SynthesisParams {
                    input: "hi".to_owned(),
                    ..SynthesisParams::default()
                })
                .await
                .err(),
            Some(HttpError::InvalidConfiguration)
        );
    }

    // 4. Pgvector: errors cleanly without DATABASE, wires VECTOR_STORE against a Postgres-dialect DB
    {
        struct StubPgTx;
        impl DbConnection for StubPgTx {
            fn sql_dialect(&self) -> SqlDialect {
                SqlDialect::Postgres
            }
            fn query<'a>(
                &'a mut self,
                _text: &'a str,
                _parameters: &'a [Parameter<'a>],
            ) -> DatabaseFuture<'a, QueryResult> {
                Box::pin(async {
                    Ok(QueryResult {
                        rows: Vec::new(),
                        row_count: Some(0),
                        fields: Vec::new(),
                    })
                })
            }
        }
        impl DbTransaction for StubPgTx {
            fn begin_nested(&mut self) -> DatabaseFuture<'_, Box<dyn DbTransaction + '_>> {
                Box::pin(async { Ok(Box::new(StubPgTx) as Box<dyn DbTransaction>) })
            }
            fn commit<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
            where
                Self: 'a,
            {
                Box::pin(async { Ok(()) })
            }
            fn rollback<'a>(self: Box<Self>) -> DatabaseFuture<'a, ()>
            where
                Self: 'a,
            {
                Box::pin(async { Ok(()) })
            }
        }
        struct StubPgDb;
        impl Database for StubPgDb {
            fn sql_dialect(&self) -> SqlDialect {
                SqlDialect::Postgres
            }
            fn query<'a>(
                &'a self,
                _text: &'a str,
                _parameters: &'a [Parameter<'a>],
            ) -> DatabaseFuture<'a, QueryResult> {
                Box::pin(async {
                    Ok(QueryResult {
                        rows: Vec::new(),
                        row_count: Some(0),
                        fields: Vec::new(),
                    })
                })
            }
            fn connect(&self) -> DatabaseFuture<'_, Box<dyn DbConnection>> {
                Box::pin(async { Ok(Box::new(StubPgTx) as Box<dyn DbConnection>) })
            }
            fn begin(&self) -> DatabaseFuture<'_, Box<dyn DbTransaction>> {
                Box::pin(async { Ok(Box::new(StubPgTx) as Box<dyn DbTransaction>) })
            }
            fn close(
                &self,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
                Box::pin(async {})
            }
        }

        let bonds = Arc::new(Registry::default());
        let cfg = MutableConfig::from_pairs(&[]);
        assert!(matches!(
            setup_ai_vector_store_pgvector(&bonds, &cfg.as_provider()).await,
            Err(ConcreteSetupError::MissingBond(_))
        ));

        bonds.bond(DATABASE, Arc::new(StubPgDb));
        setup_ai_vector_store_pgvector(&bonds, &cfg.as_provider())
            .await
            .expect("pgvector wired");
        assert!(bonds.get(VECTOR_STORE).is_some());
    }
}

#[tokio::test]
async fn concrete_database_payments_and_browser_profile_contract() {
    // 1. PostgreSQL: lazily bonds DATABASE, DATASTORE, and MIGRATOR with zero network I/O at boot
    {
        let bonds = Arc::new(Registry::default());
        let cfg = MutableConfig::from_pairs(&[]);
        let pool = setup_database_postgresql(&bonds, &cfg.as_provider());
        assert!(bonds.get(DATABASE).is_some());
        assert!(bonds.get(DATASTORE).is_some());
        assert!(bonds.get(MIGRATOR).is_some());
        assert!(!pool.is_open().await);
        // First query fails cleanly when DATABASE_URL is absent
        assert!(
            bonds
                .get(DATABASE)
                .unwrap()
                .query("SELECT 1", &[])
                .await
                .is_err()
        );
    }

    // 2. PGlite config resolution, rejection of untrusted paths, and create_migrator_pglite
    {
        let missing = MutableConfig::from_pairs(&[]);
        assert!(pglite_config_from_provider(missing.as_ref()).is_err());

        let mem_cfg = MutableConfig::from_pairs(&[
            ("PGLITE_NODE", "/usr/bin/node"),
            ("PGLITE_ENGINE_DIR", "/opt/pglite-engine"),
            ("PGLITE_DATA_DIR", "memory://"),
            ("PGLITE_ACQUIRE_TIMEOUT_MS", "2500"),
        ]);
        let parsed = pglite_config_from_provider(mem_cfg.as_ref()).expect("memory config");
        assert_eq!(parsed.data_directory, None);
        assert_eq!(parsed.acquire_timeout, Duration::from_millis(2500));

        let default_dir_cfg = MutableConfig::from_pairs(&[
            ("PGLITE_NODE", "/usr/bin/node"),
            ("PGLITE_ENGINE_DIR", "/opt/pglite-engine"),
        ]);
        let parsed_default =
            pglite_config_from_provider(default_dir_cfg.as_ref()).expect("default dir config");
        let dir = parsed_default.data_directory.expect("default data dir");
        assert!(dir.is_absolute());
        assert!(dir.ends_with("data/pglite"));

        // Relative paths fail cleanly inside setup_database_pglite before spawning anything
        let bonds = Arc::new(Registry::default());
        let bad_cfg = MutableConfig::from_pairs(&[
            ("PGLITE_NODE", "node"),
            ("PGLITE_ENGINE_DIR", "relative-engine"),
            ("PGLITE_DATA_DIR", "memory://"),
        ]);
        assert!(matches!(
            setup_database_pglite(&bonds, &bad_cfg.as_provider()).await,
            Err(ConcreteSetupError::Database(_))
        ));

        // create_migrator_pglite executes lexical multi-dir migrations in order
        #[derive(Default)]
        struct SeenMigrations(Mutex<Vec<String>>);
        impl Migrator for SeenMigrations {
            fn migrate<'a>(&'a self, plan: &'a MigrationPlan) -> MigrationFuture<'a> {
                let files: Vec<String> = plan.entries().iter().map(|e| e.file.clone()).collect();
                self.0.lock().unwrap().extend(files.clone());
                Box::pin(async move {
                    Ok(MigrationSummary {
                        applied: files,
                        skipped: Vec::new(),
                        warnings: Vec::new(),
                    })
                })
            }
        }
        let scratch = TempDirGuard::new("mol-pglite-mig");
        let dir1 = scratch.path().join("migrations");
        let dir2 = scratch.path().join("__setup__");
        let dir_absent = scratch.path().join("absent");
        std::fs::create_dir_all(&dir1).unwrap();
        std::fs::create_dir_all(&dir2).unwrap();
        std::fs::write(dir1.join("002_b.sql"), "SELECT 2;").unwrap();
        std::fs::write(dir1.join("001_a.sql"), "SELECT 1;").unwrap();
        std::fs::write(dir2.join("010_payments.sql"), "SELECT 3;").unwrap();

        let recorder = Arc::new(SeenMigrations::default());
        bonds.bond(MIGRATOR, recorder.clone());
        let summary = create_migrator_pglite(bonds.clone(), &dir1, [dir_absent, dir2])
            .run()
            .await
            .expect("pglite migrator run");
        assert_eq!(
            summary.applied,
            vec!["001_a.sql", "002_b.sql", "010_payments.sql"]
        );
    }

    // 3. Payments Stripe (always named "stripe", lazy when key missing, real when key present)
    {
        let bonds = Arc::new(Registry::default());
        let cfg = MutableConfig::from_pairs(&[("NODE_ENV", "production")]);
        setup_payments_stripe(&bonds, &cfg.as_provider()).expect("stripe bonds without key");

        let provider = bonds
            .get_named(PAYMENTS, "stripe")
            .expect("stripe rail bonded");
        assert_eq!(provider.provider_name(), "stripe");
        assert_eq!(
            provider.notification_authentication(),
            NotificationAuthentication::SignedWebhook
        );
        assert!(provider.billing().checkout.is_none());
        let err = provider.verify_subscription("sub_123").await.unwrap_err();
        match err {
            PaymentError::NotConfigured(cfg_err) => {
                assert_eq!(cfg_err.key(), "STRIPE_SECRET_KEY");
                assert_eq!(cfg_err.status_code(), 503);
            }
            other => panic!("expected NotConfigured, got {other:?}"),
        }

        // With SQLite DB + setup_service_payment + synthetic Stripe key -> billing operations active
        let sqlite = Arc::new(
            Sqlite::open("sqlite::memory:", FailureReporter::default())
                .await
                .unwrap(),
        );
        bonds.bond(DATABASE, sqlite);
        setup_service_payment(&bonds)
            .await
            .expect("service payment setup");

        let synthetic_stripe = ["local", "stripe", "secret"].join("_");
        cfg.set("STRIPE_SECRET_KEY", &synthetic_stripe);
        cfg.set("APP_ORIGIN", "https://app.example.test");
        setup_payments_stripe(&bonds, &cfg.as_provider()).expect("stripe configured");
        let configured = bonds.get_named(PAYMENTS, "stripe").unwrap();
        assert!(configured.billing().checkout.is_some());
        assert!(configured.billing().cancellation.is_some());
        assert!(configured.billing().portal.is_some());
    }

    // 4. Browser profile unconditional setups: setup_payments_capture & setup_emails_capture
    {
        let bonds = Arc::new(Registry::default());
        let cfg = MutableConfig::from_pairs(&[
            ("NODE_ENV", "production"),
            ("STRIPE_SECRET_KEY", "unused-in-capture"),
            ("APP_ORIGIN", "http://localhost:3000"),
        ]);
        let capture = setup_payments_capture(&bonds, &cfg.as_provider());
        let bonded = bonds
            .get_named(PAYMENTS, "stripe")
            .expect("capture bonded under stripe");
        assert_eq!(bonded.provider_name(), "stripe");
        let user_id = Uuid::new_v4();
        let change = bonded
            .billing()
            .checkout
            .expect("capture checkout")
            .checkout(user_id, "price_pro_monthly")
            .await
            .expect("capture checkout completes");
        assert!(matches!(change, SubscriptionChange::Checkout { .. }));
        assert_eq!(capture.checkouts().unwrap().len(), 1);

        // setup_emails_capture binds capture unconditionally even in production with Mailgun keys
        let email_capture = setup_emails_capture(&bonds);
        bonds
            .get(EMAILS)
            .unwrap()
            .send_mail(EmailMessage {
                from: Address::Plain("from@example.test".to_owned()),
                to: Recipients::One(Address::Plain("to@example.test".to_owned())),
                cc: None,
                bcc: None,
                reply_to: None,
                subject: "Browser profile".to_owned(),
                text: Some("ok".to_owned()),
                html: None,
                attachments: Vec::new(),
                subject_key: None,
                text_key: None,
                html_key: None,
            })
            .await
            .unwrap();
        assert_eq!(email_capture.take().len(), 1);
    }
}

#[tokio::test]
async fn concrete_realtime_defer_attach_and_all_infrastructure_bonds_contract() {
    let media_dir = TempDirGuard::new("mol-concrete-media");
    let media_path = media_dir.path().to_str().unwrap().to_owned();

    // 1. Realtime defer-attach: Socket.IO, WS, and SSE all bond REALTIME without opening a port
    {
        // Socket.IO
        let bonds = Arc::new(Registry::default());
        let (attachment, provider) =
            setup_realtime_socketio(&bonds).expect("socketio defer-attach setup");
        assert!(bonds.get(REALTIME).is_some());
        let room = provider
            .create_room("lobby".to_owned(), Default::default())
            .await
            .unwrap();
        assert_eq!(room.name, "lobby");
        let _router_with_socketio = attachment.attach(Router::new());

        // WS (also verifies startup hooks queued via Realtime::new are drained on set_provider)
        let ws_bonds = Arc::new(Registry::default());
        let rt = Realtime::new(ws_bonds.clone());
        rt.on_connection(Arc::new(|_, _| {}));
        let ws = setup_realtime_ws(&ws_bonds);
        assert!(ws_bonds.get(REALTIME).is_some());
        let _ws_router = ws.router("/ws");

        // SSE
        let sse_bonds = Arc::new(Registry::default());
        let sse_cfg = MutableConfig::from_pairs(&[
            ("NODE_ENV", "production"),
            ("APP_ORIGIN", "https://app.example.test"),
        ]);
        let sse = setup_realtime_sse(&sse_bonds, &sse_cfg.as_provider());
        assert!(sse_bonds.get(REALTIME).is_some());
        let _sse_router = sse.router("/events");
    }

    // 2. All remaining concrete infrastructure bonds on a shared Registry + in-memory SQLite DB
    let bonds = Arc::new(Registry::default());
    let logger = Arc::new(RecordingLogger::default());
    bonds.bond(LOGGER, logger.clone());
    let sqlite = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    bonds.bond(DATABASE, sqlite);

    // Config env default
    let _env_cfg = setup_config_env_default(&bonds);
    assert!(bonds.get(CONFIG).is_some());

    // Image sharp
    setup_image_sharp(&bonds);
    assert!(bonds.get(IMAGE).is_some());

    // Permissions custom
    setup_permissions_custom(&bonds);
    let perms = bonds.get(PERMISSIONS).expect("permissions bonded");
    perms
        .create_role(CreateRole {
            name: "editor".to_owned(),
            description: None,
            permissions: vec![Permission {
                id: String::new(),
                action: "edit".to_owned(),
                resource: "docs".to_owned(),
                conditions: None,
            }],
        })
        .await
        .unwrap();
    perms.assign("u1", "editor", None).await.unwrap();
    assert!(
        perms
            .can("u1", "edit", "docs", PermContext::default())
            .await
            .unwrap()
    );

    // Reporting database
    setup_reporting_database(&bonds)
        .await
        .expect("reporting database setup");
    assert!(bonds.get(REPORTING).is_some());

    // Cron (default + explicit timezone)
    let cron_cfg = MutableConfig::from_pairs(&[("CRON_TIMEZONE", "UTC")]);
    setup_cron_node_cron(&bonds, &cron_cfg.as_provider()).expect("cron setup");
    assert!(bonds.get(CRON).unwrap().list().await.is_empty());

    // Encryption AES: missing key -> boots lazily & returns MissingKey; configured 64-hex -> round-trips
    let enc_cfg = MutableConfig::from_pairs(&[]);
    setup_encryption_aes(&bonds, &enc_cfg.as_provider()).expect("lazy aes setup");
    assert_eq!(
        bonds
            .get(ENCRYPTION)
            .unwrap()
            .encrypt("secret", None)
            .await
            .unwrap_err(),
        EncryptionError::MissingKey
    );
    let synthetic_aes_hex = "a1".repeat(32);
    enc_cfg.set("ENCRYPTION_KEY", &synthetic_aes_hex);
    setup_encryption_aes(&bonds, &enc_cfg.as_provider()).expect("configured aes setup");
    let enc = bonds.get(ENCRYPTION).unwrap();
    let cipher = enc.encrypt("hello-molecule", Some("ctx")).await.unwrap();
    assert_eq!(
        enc.decrypt(&cipher, Some("ctx")).await.unwrap(),
        "hello-molecule"
    );

    // Import/Export CSV
    setup_import_export_csv(&bonds).expect("csv import-export setup");
    assert!(bonds.get(IMPORT_EXPORT).is_some());

    // Audit database
    setup_audit_database(&bonds)
        .await
        .expect("audit database setup");
    let audit = bonds.get(AUDIT).unwrap();
    audit
        .log(AuditEntry {
            actor: "admin".to_owned(),
            action: "create".to_owned(),
            resource: "project".to_owned(),
            resource_id: Some("p-1".to_owned()),
            details: None,
            ip: None,
            user_agent: None,
        })
        .await
        .unwrap();
    let audit_page = audit.query(AuditQuery::default()).await.unwrap();
    assert_eq!(audit_page.total, 1);

    // PDF (NativePdf)
    setup_pdf_pdfkit(&bonds);
    let pdf_bytes = bonds
        .get(PDF)
        .unwrap()
        .render_html("<h1>Invoice</h1><p>Paid</p>", None)
        .await
        .expect("pdf render");
    assert!(pdf_bytes.starts_with(b"%PDF-"));

    // Analytics default (no-op) + Analytics HTTP (no-op when URL unset)
    setup_api_analytics_default(&bonds);
    let analytics = bonds.get(ANALYTICS).unwrap();
    analytics
        .identify(AnalyticsUser {
            user_id: "u1".to_owned(),
            email: None,
            name: None,
            traits: None,
        })
        .await
        .unwrap();
    analytics
        .track(AnalyticsEvent {
            name: "boot".to_owned(),
            ..AnalyticsEvent::default()
        })
        .await
        .unwrap();
    analytics
        .page(PageView {
            name: Some("home".to_owned()),
            ..PageView::default()
        })
        .await
        .unwrap();

    let empty_cfg = MutableConfig::from_pairs(&[]);
    setup_analytics_http(&bonds, &empty_cfg.as_provider()).expect("analytics http no-op");
    bonds
        .get(ANALYTICS)
        .unwrap()
        .track(AnalyticsEvent {
            name: "ping".to_owned(),
            ..AnalyticsEvent::default()
        })
        .await
        .unwrap();

    // Error tracking: Sentry (unconditional no-op without DSN, enabled with loopback DSN) + Console
    let sentry_noop =
        setup_error_tracking_sentry(&bonds, &empty_cfg.as_provider()).expect("sentry no-op");
    assert!(!sentry_noop.is_enabled());
    assert!(bonds.get(ERROR_TRACKING).is_some());
    assert!(logger.take().is_empty());

    let loopback_dsn = format!("http://{}@127.0.0.1:9999/42", ["local", "key"].join("_"));
    let sentry_cfg = MutableConfig::from_pairs(&[
        ("SENTRY_DSN", &loopback_dsn),
        ("SENTRY_ENVIRONMENT", "staging"),
        ("SENTRY_TRACES_SAMPLE_RATE", "0.25"),
    ]);
    let sentry_live =
        setup_error_tracking_sentry(&bonds, &sentry_cfg.as_provider()).expect("sentry enabled");
    assert!(sentry_live.is_enabled());
    assert_eq!(sentry_live.environment(), "staging");
    assert_eq!(sentry_live.traces_sample_rate(), Some(0.25));

    setup_error_tracking_console(&bonds);
    bonds
        .get(ERROR_TRACKING)
        .unwrap()
        .capture_message("console capture check", Severity::Warning, None)
        .unwrap();
    let console_logs = logger.take();
    assert_eq!(console_logs.len(), 1);
    assert_eq!(console_logs[0].0, Level::Warn);

    // Queue memory & Cache memory (unconditional)
    setup_queue_memory(&bonds);
    assert!(bonds.get(QUEUE).is_some());
    setup_cache_memory(&bonds);
    assert!(bonds.get(CACHE).is_some());

    // Webhook HTTP
    setup_webhook_http(&bonds).expect("webhook http setup");
    assert!(bonds.get(WEBHOOK).unwrap().list().await.unwrap().is_empty());

    // Workflow database
    setup_workflow_database(&bonds)
        .await
        .expect("workflow database setup");
    let wf_provider = bonds.get(WORKFLOW).unwrap();
    let wf_def: WorkflowDefinition = serde_json::from_value(json!({
        "name": "approval",
        "initialState": "draft",
        "states": {
            "draft": {
                "transitions": {}
            }
        }
    }))
    .unwrap();
    let wf = wf_provider.create_workflow(wf_def).await.unwrap();
    assert_eq!(wf.definition.name, "approval");

    // HTTP Fetch + Notifications Webhook (exercised against a real loopback Axum server)
    #[derive(Clone, Default)]
    struct HookState {
        signatures: Arc<Mutex<Vec<Option<String>>>>,
    }
    async fn ok_get() -> &'static str {
        "pong"
    }
    async fn capture_hook(State(state): State<HookState>, headers: HeaderMap) -> &'static str {
        let sig = headers
            .get("x-signature-256")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        state.signatures.lock().unwrap().push(sig);
        "accepted"
    }
    let hook_state = HookState::default();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stub_router = Router::new()
        .route("/ping", get(ok_get))
        .route("/notify", post(capture_hook))
        .with_state(hook_state.clone());
    let stub_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, stub_router).await;
    });

    setup_http_fetch(&bonds).expect("http fetch setup");
    let http_client = bonds.get(HTTP).unwrap();
    let resp = http_client
        .request(
            Request::get(format!("http://127.0.0.1:{}/ping", addr.port()))
                .body(Vec::new())
                .unwrap(),
            None,
        )
        .await
        .expect("loopback fetch");
    assert_eq!(resp.body(), b"pong");

    // Notifications webhook without URL -> fails gracefully with unconfigured delivery
    setup_notifications_webhook(&bonds, &empty_cfg.as_provider()).expect("webhook unconfigured");
    let uncfg_delivery = bonds
        .get_named(NOTIFICATIONS, "webhook")
        .unwrap()
        .send(&AlertNotification {
            subject: "Alert".to_owned(),
            body: "No URL".to_owned(),
            metadata: None,
        })
        .await
        .unwrap();
    assert!(!uncfg_delivery.success);

    // Notifications webhook with loopback URL + signing secret -> delivers signed POST
    let signing_secret = ["local", "hook", "secret"].join("-");
    let notif_cfg = MutableConfig::from_pairs(&[
        (
            "NOTIFICATIONS_WEBHOOK_URL",
            &format!("http://127.0.0.1:{}/notify", addr.port()),
        ),
        ("NOTIFICATIONS_WEBHOOK_SECRET", &signing_secret),
    ]);
    setup_notifications_webhook(&bonds, &notif_cfg.as_provider()).expect("webhook configured");
    let delivery = bonds
        .get_named(NOTIFICATIONS, "webhook")
        .unwrap()
        .send(&AlertNotification {
            subject: "Deploy".to_owned(),
            body: "Live".to_owned(),
            metadata: Some(Map::new()),
        })
        .await
        .unwrap();
    stub_handle.abort();
    assert!(delivery.success);
    let sigs = hook_state.signatures.lock().unwrap().clone();
    assert_eq!(sigs.len(), 1);
    assert!(
        sigs[0]
            .as_deref()
            .unwrap_or_default()
            .starts_with("sha256=")
    );

    // Media streaming HLS
    let media_cfg = MutableConfig::from_pairs(&[("MEDIA_STREAMING_OUTPUT_PATH", &media_path)]);
    setup_media_streaming_hls(&bonds, &media_cfg.as_provider())
        .await
        .expect("hls setup");
    assert!(bonds.get(MEDIA_STREAMING).is_some());

    // Rate limit memory
    setup_rate_limit_memory(&bonds);
    let decision = bonds
        .get(RATE_LIMIT)
        .unwrap()
        .check("client-1")
        .await
        .unwrap();
    assert!(decision.allowed);
}
