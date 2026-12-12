//! Concrete zero-extra-trait-arg bond setup helpers matching `@molecule/api-bonds-default-express`.
//!
//! Enabled via the optional `concrete-bonds` feature so the default `molecule-api-runtime-defaults`
//! build stays lightweight while apps and integration suites can wire every concrete provider using
//! only [`Registry`] and [`ConfigProvider`].

mod deferred;

use std::{
    fmt,
    num::{NonZeroU16, NonZeroU64, NonZeroUsize},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use axum::http::HeaderValue;
use molecule_api::{
    activity::ACTIVITY,
    ai::{AiClient, AiProvider},
    ai_speech::{SPEECH, SpeechProvider},
    analytics::ANALYTICS,
    audit::{AUDIT, AuditError},
    bond::{AlreadyBonded, MissingBond, Registry},
    cache::{CACHE, CacheError},
    config::{CONFIG, ConfigProvider},
    cron::{CRON, CronError},
    data_store::{DATASTORE, SqlDataStore},
    database::{DATABASE, DatabaseError, SqlDialect, migration::MIGRATOR},
    email::{EMAILS, EmailError, EmailTransport},
    embeddings::{EMBEDDINGS, Embedder},
    encryption::{ENCRYPTION, EncryptionError, EncryptionProvider},
    error_tracking::ERROR_TRACKING,
    geolocation::{GEOLOCATION, GeolocationProvider},
    http::{HTTP, HttpError},
    image::IMAGE,
    import_export::{IMPORT_EXPORT, ImportExportError},
    logger::{Entry, Level, Log},
    notifications::NOTIFICATIONS,
    payments::{PAYMENTS, PaymentError, PaymentProvider},
    pdf::PDF,
    permissions::PERMISSIONS,
    push::{PUSH, PushError, PushProvider, VapidConfig},
    queue::{QUEUE, QueueError},
    reporting::{REPORTING, ReportError},
    search::{SEARCH, SearchError, SearchProvider},
    secrets::SecretValue,
    uploads::{UPLOADS, UploadError, UploadProvider},
    vector::{VECTOR_STORE, VectorError},
    webhook::{WEBHOOK, WebhookError},
    workflow::WORKFLOW,
};
use molecule_api_activity_capture::PushCapture;
use molecule_api_ai_openai::Options as OpenAiOptions;
use molecule_api_ai_speech_openai::Options as OpenAiSpeechOptions;
use molecule_api_analytics_http::{Config as HttpAnalyticsConfig, HttpAnalytics};
use molecule_api_audit_providers::DatabaseAudit;
use molecule_api_cache::{Memory as MemoryCache, Redis as RedisCache, RedisOptions};
use molecule_api_cron_tokio::TokioCron;
#[cfg(unix)]
use molecule_api_database_pglite::{
    Config as PgliteConfig, MEMORY_DATA_DIR, Pglite, choose_data_dir,
};
use molecule_api_email::Capture as EmailCapture;
use molecule_api_embeddings::OpenAiOptions as OpenAiEmbedOptions;
use molecule_api_error_tracking::{ConsoleTracker, Sentry};
use molecule_api_geolocation_google::GoogleMaps;
use molecule_api_geolocation_open::{Nominatim, NominatimOptions};
use molecule_api_http::Fetch;
use molecule_api_image_sharp::NativeSharp;
use molecule_api_import_export_csv::{Config as CsvConfig, CsvProvider};
use molecule_api_media_streaming::{
    MEDIA_STREAMING, MediaError,
    hls::{HlsConfig, HlsProvider},
};
use molecule_api_notifications::Webhook as WebhookNotifications;
use molecule_api_payment_resource::{PaymentRecords, RecordError};
use molecule_api_payments_capture::{Capture as CapturePayments, Config as CapturePaymentsConfig};
use molecule_api_permissions_custom::CustomPermissions;
use molecule_api_push_notifications_web_push::{EndpointPolicy, WebPush};
use molecule_api_queue::{Memory as MemoryQueue, RedisQueue, RedisQueueOptions};
use molecule_api_realtime::{
    Realtime, RealtimeError,
    sse::{Options as SseOptions, Sse, resolve_env_cors_origin},
    ws::{Options as WsOptions, Ws},
};
use molecule_api_realtime_socketio::{
    Config as SocketIoConfig, SocketRealtime, create_provider as create_socketio_provider,
};
use molecule_api_render_hosted::programmatic_pdf::NativePdf;
use molecule_api_reporting_database::{
    DatabaseReporting, Dialect as ReportingDialect, Options as ReportingOptions,
};
use molecule_api_s3::Uploads as S3Uploads;
use molecule_api_search::{
    Meilisearch, MeilisearchOptions,
    database::{DatabaseSearch, PostgresSearchOptions},
};
use molecule_api_sqlx::{ConfiguredPostgresPool, FailureReporter};
use molecule_api_uploads_filesystem::Filesystem as FilesystemUploads;
use molecule_api_vector::{Pgvector, PgvectorOptions};
use molecule_api_webhook_dispatch::{Http as WebhookHttp, Options as WebhookHttpOptions};
use molecule_api_workflow_database::{DatabaseWorkflows, Handlers as WorkflowHandlers};
use molecule_encryption_aes::{Aes, Config as AesConfig};

use self::deferred::{
    ConfiguredPostgresMigrator, DeferredAes, DeferredAnthropic, DeferredDatabaseSearch,
    DeferredGoogleMaps, DeferredMailgun, DeferredMapbox, DeferredOpenAi, DeferredOpenAiEmbeddings,
    DeferredOpenAiSpeech, DeferredS3Uploads, DeferredStripe, build_anthropic, build_mailgun,
    build_mapbox, build_stripe, non_empty, resolve_app_origin,
};
use crate::{
    CapturedEmail,
    migrate::{DirectoryMigrator, create_migrator},
    setup::{dev_fallback_allowed, non_prod_default_model},
};

pub use crate::setup::{
    setup_api_analytics_default, setup_config_env, setup_emails_capture, setup_jwt_jsonwebtoken,
    setup_middleware_body_parser_express, setup_middleware_cookie_parser_express,
    setup_middleware_cors_express, setup_password_bcrypt, setup_password_scrypt,
    setup_rate_limit_memory, setup_secrets_env, setup_service_device, setup_two_factor_otplib,
};

const DEFAULT_MAX_UPLOAD_BYTES: usize = 50 * 1024 * 1024;
const DEFAULT_MEILISEARCH_URL: &str = "http://localhost:7700";

/// Errors returned by concrete bond setup functions.
#[derive(Debug)]
pub enum ConcreteSetupError {
    MissingBond(MissingBond),
    AlreadyBonded(AlreadyBonded),
    Database(DatabaseError),
    Email(EmailError),
    Upload(UploadError),
    Search(SearchError),
    Push(PushError),
    Cache(CacheError),
    Queue(QueueError),
    Payment(PaymentError),
    PaymentRecords(RecordError),
    Reporting(ReportError),
    Realtime(RealtimeError),
    Cron(CronError),
    Encryption(EncryptionError),
    ImportExport(ImportExportError),
    Audit(AuditError),
    Vector(VectorError),
    Webhook(WebhookError),
    Http(HttpError),
    Media(MediaError),
    InvalidConfiguration(String),
}

impl fmt::Display for ConcreteSetupError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingBond(error) => error.fmt(formatter),
            Self::AlreadyBonded(error) => error.fmt(formatter),
            Self::Database(error) => error.fmt(formatter),
            Self::Email(error) => error.fmt(formatter),
            Self::Upload(error) => error.fmt(formatter),
            Self::Search(error) => error.fmt(formatter),
            Self::Push(error) => error.fmt(formatter),
            Self::Cache(error) => error.fmt(formatter),
            Self::Queue(error) => error.fmt(formatter),
            Self::Payment(error) => error.fmt(formatter),
            Self::PaymentRecords(error) => error.fmt(formatter),
            Self::Reporting(error) => error.fmt(formatter),
            Self::Realtime(error) => error.fmt(formatter),
            Self::Cron(error) => error.fmt(formatter),
            Self::Encryption(error) => error.fmt(formatter),
            Self::ImportExport(error) => error.fmt(formatter),
            Self::Audit(error) => error.fmt(formatter),
            Self::Vector(error) => error.fmt(formatter),
            Self::Webhook(error) => error.fmt(formatter),
            Self::Http(error) => error.fmt(formatter),
            Self::Media(error) => error.fmt(formatter),
            Self::InvalidConfiguration(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for ConcreteSetupError {}

impl From<MissingBond> for ConcreteSetupError {
    fn from(error: MissingBond) -> Self {
        Self::MissingBond(error)
    }
}

impl From<AlreadyBonded> for ConcreteSetupError {
    fn from(error: AlreadyBonded) -> Self {
        Self::AlreadyBonded(error)
    }
}

impl From<DatabaseError> for ConcreteSetupError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl From<EmailError> for ConcreteSetupError {
    fn from(error: EmailError) -> Self {
        Self::Email(error)
    }
}

impl From<UploadError> for ConcreteSetupError {
    fn from(error: UploadError) -> Self {
        Self::Upload(error)
    }
}

impl From<SearchError> for ConcreteSetupError {
    fn from(error: SearchError) -> Self {
        Self::Search(error)
    }
}

impl From<PushError> for ConcreteSetupError {
    fn from(error: PushError) -> Self {
        Self::Push(error)
    }
}

impl From<CacheError> for ConcreteSetupError {
    fn from(error: CacheError) -> Self {
        Self::Cache(error)
    }
}

impl From<QueueError> for ConcreteSetupError {
    fn from(error: QueueError) -> Self {
        Self::Queue(error)
    }
}

impl From<PaymentError> for ConcreteSetupError {
    fn from(error: PaymentError) -> Self {
        Self::Payment(error)
    }
}

impl From<RecordError> for ConcreteSetupError {
    fn from(error: RecordError) -> Self {
        Self::PaymentRecords(error)
    }
}

impl From<ReportError> for ConcreteSetupError {
    fn from(error: ReportError) -> Self {
        Self::Reporting(error)
    }
}

impl From<RealtimeError> for ConcreteSetupError {
    fn from(error: RealtimeError) -> Self {
        Self::Realtime(error)
    }
}

impl From<CronError> for ConcreteSetupError {
    fn from(error: CronError) -> Self {
        Self::Cron(error)
    }
}

impl From<EncryptionError> for ConcreteSetupError {
    fn from(error: EncryptionError) -> Self {
        Self::Encryption(error)
    }
}

impl From<ImportExportError> for ConcreteSetupError {
    fn from(error: ImportExportError) -> Self {
        Self::ImportExport(error)
    }
}

impl From<AuditError> for ConcreteSetupError {
    fn from(error: AuditError) -> Self {
        Self::Audit(error)
    }
}

impl From<VectorError> for ConcreteSetupError {
    fn from(error: VectorError) -> Self {
        Self::Vector(error)
    }
}

impl From<WebhookError> for ConcreteSetupError {
    fn from(error: WebhookError) -> Self {
        Self::Webhook(error)
    }
}

impl From<HttpError> for ConcreteSetupError {
    fn from(error: HttpError) -> Self {
        Self::Http(error)
    }
}

impl From<MediaError> for ConcreteSetupError {
    fn from(error: MediaError) -> Self {
        Self::Media(error)
    }
}

fn any_missing(config: &dyn ConfigProvider, required_env: &[&str]) -> bool {
    required_env
        .iter()
        .any(|key| non_empty(config, key).is_none())
}

fn log_dev_fallback(
    bonds: &Arc<Registry>,
    category: &str,
    required_env: &[&str],
    fallback_package: &str,
) {
    let missing_label = required_env.join("/");
    let message = format!(
        "bonds: {missing_label} not set — wiring {fallback_package} for {category} (zero-credential development default; the boot config report lists what production needs)"
    );
    Log::from_env(Arc::clone(bonds)).emit(Entry {
        level: Level::Info,
        message: &message,
        fields: &Default::default(),
    });
}

fn resolve_max_upload_bytes(config: &dyn ConfigProvider) -> usize {
    non_empty(config, "MAX_UPLOAD_SIZE_BYTES")
        .or_else(|| non_empty(config, "FILE_UPLOAD_MAX_BYTES"))
        .and_then(|value| value.expose().trim().parse::<usize>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_MAX_UPLOAD_BYTES)
}

fn build_nominatim(config: &dyn ConfigProvider) -> Result<Nominatim, HttpError> {
    let mut options = NominatimOptions::default();
    if let Some(url) = non_empty(config, "NOMINATIM_BASE_URL") {
        options.base_url = url.expose().to_owned();
    }
    if let Some(agent) = non_empty(config, "NOMINATIM_USER_AGENT") {
        options.user_agent = agent.expose().to_owned();
    }
    if let Some(email) = non_empty(config, "NOMINATIM_EMAIL") {
        options.email = Some(email.expose().to_owned());
    }
    Nominatim::new(options)
}

/// Wire the default environment config provider into `CONFIG` (`setupConfigEnv`).
pub fn setup_config_env_default(bonds: &Registry) -> Arc<dyn ConfigProvider> {
    let config: Arc<dyn ConfigProvider> = Arc::new(molecule_api_config_env::Env::default());
    bonds.bond(CONFIG, config.clone());
    config
}

/// Wire the lazy PostgreSQL pool, SQL data store, and migrator into `DATABASE`, `DATASTORE`, and
/// `MIGRATOR` (`setupDatabasePostgresql`).
pub fn setup_database_postgresql(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Arc<ConfiguredPostgresPool> {
    let pool = Arc::new(ConfiguredPostgresPool::new(
        Arc::clone(config),
        FailureReporter::default(),
    ));
    bonds.bond(DATABASE, pool.clone());
    bonds.bond(DATASTORE, Arc::new(SqlDataStore::new(pool.clone())));
    bonds.bond(MIGRATOR, Arc::new(ConfiguredPostgresMigrator(pool.clone())));
    pool
}

/// Resolve [`PgliteConfig`] from `PGLITE_NODE`, `PGLITE_ENGINE_DIR`, `PGLITE_DATA_DIR`, and
/// `PGLITE_ACQUIRE_TIMEOUT_MS`.
#[cfg(unix)]
pub fn pglite_config_from_provider(
    config: &dyn ConfigProvider,
) -> Result<PgliteConfig, ConcreteSetupError> {
    let node = non_empty(config, "PGLITE_NODE")
        .or_else(|| non_empty(config, "MOLECULE_PGLITE_NODE"))
        .map(|value| PathBuf::from(value.expose().trim()))
        .ok_or_else(|| {
            ConcreteSetupError::InvalidConfiguration(
                "PGLITE_NODE must point to an absolute Node.js binary path".to_owned(),
            )
        })?;
    let engine_directory = non_empty(config, "PGLITE_ENGINE_DIR")
        .or_else(|| non_empty(config, "MOLECULE_PGLITE_ENGINE_DIR"))
        .map(|value| PathBuf::from(value.expose().trim()))
        .ok_or_else(|| {
            ConcreteSetupError::InvalidConfiguration(
                "PGLITE_ENGINE_DIR must point to an absolute PGlite engine directory".to_owned(),
            )
        })?;
    let raw_dir = non_empty(config, "PGLITE_DATA_DIR");
    let chosen = choose_data_dir(None, raw_dir.as_ref().map(SecretValue::expose));
    let data_directory = if chosen == MEMORY_DATA_DIR {
        None
    } else {
        let path = PathBuf::from(&chosen);
        if path.is_absolute() {
            Some(path)
        } else {
            let cwd = std::env::current_dir().map_err(|_| {
                ConcreteSetupError::InvalidConfiguration(
                    "could not resolve current working directory for PGLITE_DATA_DIR".to_owned(),
                )
            })?;
            Some(cwd.join(path))
        }
    };
    let acquire_timeout = non_empty(config, "PGLITE_ACQUIRE_TIMEOUT_MS")
        .and_then(|value| value.expose().trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .map_or_else(|| Duration::from_secs(10), Duration::from_millis);
    Ok(PgliteConfig {
        node,
        engine_directory,
        data_directory,
        acquire_timeout,
    })
}

/// Wire `@molecule/api-database-pglite` to `DATABASE`, `DATASTORE`, and `MIGRATOR`
/// (`setupDatabasePglite`).
#[cfg(unix)]
pub async fn setup_database_pglite(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<Arc<Pglite>, ConcreteSetupError> {
    let pglite_config = pglite_config_from_provider(config.as_ref())?;
    let pool = Arc::new(Pglite::open_shared(pglite_config, FailureReporter::default()).await?);
    bonds.bond(DATABASE, pool.clone());
    bonds.bond(DATASTORE, Arc::new(SqlDataStore::new(pool.clone())));
    bonds.bond(MIGRATOR, pool.clone());
    Ok(pool)
}

/// Create a multi-directory migrator targeting the bonded PGlite migrator (`createMigratorPglite`).
#[cfg(unix)]
pub fn create_migrator_pglite(
    bonds: Arc<Registry>,
    migrations_dir: impl Into<PathBuf>,
    extra_dirs: impl IntoIterator<Item = PathBuf>,
) -> DirectoryMigrator {
    create_migrator(bonds, migrations_dir, extra_dirs)
}

/// Wire Mailgun or, outside production when `MAILGUN_API_KEY`/`MAILGUN_DOMAIN` is unset, fall back
/// to in-memory email capture (`setupEmailsMailgun`).
///
/// Returns `Ok(Some(captured))` when the development fallback ran, or `Ok(None)` when Mailgun was
/// wired.
pub fn setup_emails_mailgun(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<Option<Arc<CapturedEmail>>, ConcreteSetupError> {
    let required = ["MAILGUN_API_KEY", "MAILGUN_DOMAIN"];
    if dev_fallback_allowed(config.as_ref()) && any_missing(config.as_ref(), &required) {
        log_dev_fallback(
            bonds,
            EMAILS.name(),
            &required,
            "@molecule/api-emails-capture",
        );
        let captured = Arc::new(CapturedEmail::new());
        bonds.bond(ACTIVITY, captured.clone());
        bonds.bond(
            EMAILS,
            Arc::new(EmailCapture::with_sink(captured.clone(), None)),
        );
        return Ok(Some(captured));
    }
    let transport: Arc<dyn EmailTransport> = if any_missing(config.as_ref(), &required) {
        Arc::new(DeferredMailgun::new(Arc::clone(config)))
    } else {
        Arc::new(build_mailgun(config.as_ref())?)
    };
    bonds.bond(EMAILS, transport);
    Ok(None)
}

/// Wire Stripe unconditionally under the named `"stripe"` payment rail (`setupPaymentsStripe`).
///
/// When `STRIPE_SECRET_KEY` is absent at startup, binds a lazy Stripe provider so startup succeeds
/// and calls fail loudly with `PaymentError::NotConfigured("STRIPE_SECRET_KEY")`.
pub fn setup_payments_stripe(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<(), ConcreteSetupError> {
    let provider: Arc<dyn PaymentProvider> =
        if non_empty(config.as_ref(), "STRIPE_SECRET_KEY").is_some() {
            Arc::new(build_stripe(bonds, config.as_ref())?)
        } else {
            Arc::new(DeferredStripe::new(Arc::clone(bonds), Arc::clone(config)))
        };
    bonds.bond_named(PAYMENTS, "stripe", provider);
    Ok(())
}

/// Wire `@molecule/api-payments-capture` unconditionally under the named `"stripe"` payment rail
/// (`setupPaymentsCapture`).
pub fn setup_payments_capture(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Arc<CapturePayments> {
    let mut capture_config = CapturePaymentsConfig::new(resolve_app_origin(config.as_ref()));
    capture_config.webhook_secret = non_empty(config.as_ref(), "STRIPE_WEBHOOK_SECRET");
    let provider = Arc::new(CapturePayments::new(capture_config));
    bonds.bond_named(PAYMENTS, "stripe", provider.clone());
    provider
}

/// Wire `PLANS` and `PAYMENT_RECORDS` using the already-bonded `DATABASE` (`setupServicePayment`).
pub async fn setup_service_payment(
    bonds: &Registry,
) -> Result<Arc<PaymentRecords>, ConcreteSetupError> {
    let database = bonds.require(DATABASE)?;
    Ok(crate::setup::setup_service_payment(bonds, database).await?)
}

/// Wire Meilisearch or, outside production when `MEILISEARCH_URL` is unset, fall back to SQL
/// full-text search (`setupSearchMeilisearch`).
///
/// Returns `Ok(true)` when the development fallback ran, or `Ok(false)` when Meilisearch was wired.
pub fn setup_search_meilisearch(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<bool, ConcreteSetupError> {
    let required = ["MEILISEARCH_URL"];
    if dev_fallback_allowed(config.as_ref()) && any_missing(config.as_ref(), &required) {
        log_dev_fallback(
            bonds,
            SEARCH.name(),
            &required,
            "@molecule/api-search-postgres",
        );
        let provider: Arc<dyn SearchProvider> = match bonds.get(DATABASE) {
            Some(database) => match database.sql_dialect() {
                SqlDialect::Sqlite => Arc::new(DatabaseSearch::sqlite(database)),
                _ => Arc::new(DatabaseSearch::postgres(
                    database,
                    PostgresSearchOptions::default(),
                )?),
            },
            None => Arc::new(DeferredDatabaseSearch::new(Arc::clone(bonds))),
        };
        bonds.bond(SEARCH, provider);
        return Ok(true);
    }
    let endpoint = non_empty(config.as_ref(), "MEILISEARCH_URL").map_or_else(
        || DEFAULT_MEILISEARCH_URL.to_owned(),
        |v| v.expose().to_owned(),
    );
    let key = non_empty(config.as_ref(), "MEILISEARCH_API_KEY");
    let provider = Meilisearch::new(
        &endpoint,
        key.as_ref().map(SecretValue::expose),
        MeilisearchOptions::default().task_timeout,
    )?;
    bonds.bond(SEARCH, Arc::new(provider));
    Ok(false)
}

/// Wire S3 uploads or, outside production when `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/
/// `AWS_S3_BUCKET` is unset, fall back to local filesystem uploads (`setupUploadsS3`).
///
/// Returns `Ok(true)` when the development fallback ran, or `Ok(false)` when S3 was wired.
pub async fn setup_uploads_s3(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<bool, ConcreteSetupError> {
    let required = [
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_S3_BUCKET",
    ];
    let max_bytes = resolve_max_upload_bytes(config.as_ref());
    if dev_fallback_allowed(config.as_ref()) && any_missing(config.as_ref(), &required) {
        log_dev_fallback(
            bonds,
            UPLOADS.name(),
            &required,
            "@molecule/api-uploads-filesystem",
        );
        let root = non_empty(config.as_ref(), "FILE_UPLOAD_PATH")
            .map_or_else(|| PathBuf::from("uploads"), |v| PathBuf::from(v.expose()));
        let limit = NonZeroU64::new(max_bytes as u64).expect("resolved upload limit is positive");
        let fs = FilesystemUploads::open(root, limit).await?;
        bonds.bond(UPLOADS, Arc::new(fs));
        return Ok(true);
    }
    let prefix = non_empty(config.as_ref(), "AWS_S3_PREFIX")
        .map_or_else(String::new, |v| v.expose().to_owned());
    let limit = NonZeroUsize::new(max_bytes).expect("resolved upload limit is positive");
    let bucket = non_empty(config.as_ref(), "AWS_S3_BUCKET");
    let env_bucket_matches = bucket.as_ref().is_some_and(|configured| {
        std::env::var("AWS_S3_BUCKET")
            .ok()
            .or_else(|| std::env::var("BUCKET_NAME").ok())
            .as_deref()
            == Some(configured.expose())
    });
    let provider: Arc<dyn UploadProvider> = if !any_missing(config.as_ref(), &required)
        && env_bucket_matches
        && let Ok(uploads) = S3Uploads::from_environment(prefix.clone(), limit)
    {
        Arc::new(uploads)
    } else {
        Arc::new(DeferredS3Uploads::new(Arc::clone(config), prefix, limit))
    };
    bonds.bond(UPLOADS, provider);
    Ok(false)
}

/// Wire `@molecule/api-image-sharp` to `IMAGE` (`setupImageSharp`).
pub fn setup_image_sharp(bonds: &Registry) {
    bonds.bond(IMAGE, Arc::new(NativeSharp::default()));
}

/// Wire `@molecule/api-permissions-custom` to `PERMISSIONS` (`setupPermissionsCustom`).
pub fn setup_permissions_custom(bonds: &Registry) {
    bonds.bond(PERMISSIONS, Arc::new(CustomPermissions::default()));
}

/// Wire `@molecule/api-reporting-database` to `REPORTING` using the bonded `DATABASE`
/// (`setupReportingDatabase`).
pub async fn setup_reporting_database(
    bonds: &Registry,
) -> Result<Arc<DatabaseReporting>, ConcreteSetupError> {
    let database = bonds.require(DATABASE)?;
    let dialect = match database.sql_dialect() {
        SqlDialect::Postgres => ReportingDialect::Postgres,
        _ => ReportingDialect::Sqlite,
    };
    let provider =
        Arc::new(DatabaseReporting::open(database, dialect, ReportingOptions::default()).await?);
    bonds.bond(REPORTING, provider.clone());
    Ok(provider)
}

/// Deferred Socket.IO HTTP attachment returned by [`setup_realtime_socketio`].
///
/// Apply this attachment to the application's Axum [`axum::Router`] so Socket.IO shares the API
/// port at `/socket.io/` instead of opening a standalone listening socket.
pub struct SocketIoAttachment(Box<dyn FnOnce(axum::Router) -> axum::Router + Send>);

impl SocketIoAttachment {
    /// Mount the Socket.IO layer onto an existing Axum router.
    pub fn attach(self, router: axum::Router) -> axum::Router {
        (self.0)(router)
    }
}

/// Wire `@molecule/api-realtime-socketio` to `REALTIME` in defer-attach mode (returning a
/// [`SocketIoAttachment`] to mount on the API router rather than opening a second port)
/// (`setupRealtimeSocketio`).
pub fn setup_realtime_socketio(
    bonds: &Arc<Registry>,
) -> Result<(SocketIoAttachment, Arc<SocketRealtime>), ConcreteSetupError> {
    let (layer, provider) = create_socketio_provider(SocketIoConfig::default())?;
    let provider = Arc::new(provider);
    Realtime::new(Arc::clone(bonds)).set_provider(provider.clone());
    Ok((
        SocketIoAttachment(Box::new(move |router: axum::Router| router.layer(layer))),
        provider,
    ))
}

/// Wire `@molecule/api-realtime-ws` to `REALTIME` in defer-attach mode (`setupRealtimeWs`).
pub fn setup_realtime_ws(bonds: &Arc<Registry>) -> Arc<Ws> {
    let provider = Arc::new(Ws::new(WsOptions::default()));
    Realtime::new(Arc::clone(bonds)).set_provider(provider.clone());
    provider
}

/// Wire `@molecule/api-realtime-sse` to `REALTIME` in defer-attach mode with environment-resolved
/// CORS origin (`setupRealtimeSse`).
pub fn setup_realtime_sse(bonds: &Arc<Registry>, config: &Arc<dyn ConfigProvider>) -> Sse {
    let node_env = non_empty(config.as_ref(), "NODE_ENV");
    let app_origin = non_empty(config.as_ref(), "APP_ORIGIN");
    let site_origin = non_empty(config.as_ref(), "SITE_ORIGIN");
    let origin = resolve_env_cors_origin(
        node_env.as_ref().map(SecretValue::expose),
        app_origin.as_ref().map(SecretValue::expose),
        site_origin.as_ref().map(SecretValue::expose),
    );
    let sse_options = SseOptions {
        cors_origin: HeaderValue::from_str(&origin).ok(),
        ..SseOptions::default()
    };
    let sse = Sse::new(sse_options, WsOptions::default());
    Realtime::new(Arc::clone(bonds)).set_provider(sse.provider());
    sse
}

/// Wire `@molecule/api-cron-node-cron` (`TokioCron`) to `CRON` (`setupCronNodeCron`).
pub fn setup_cron_node_cron(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<(), ConcreteSetupError> {
    let cron = match non_empty(config.as_ref(), "CRON_TIMEZONE")
        .or_else(|| non_empty(config.as_ref(), "TZ"))
    {
        Some(tz) => TokioCron::new(tz.expose().trim(), Arc::new(bonds.logger()))?,
        None => TokioCron::default(),
    };
    bonds.bond(CRON, Arc::new(cron));
    Ok(())
}

/// Wire `@molecule/api-encryption-aes` to `ENCRYPTION` (`setupEncryptionAes`).
///
/// When `ENCRYPTION_KEY` is absent at startup, binds a lazy AES provider that fails with
/// `EncryptionError::MissingKey` until the key is configured.
pub fn setup_encryption_aes(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<(), ConcreteSetupError> {
    let provider: Arc<dyn EncryptionProvider> = match non_empty(config.as_ref(), "ENCRYPTION_KEY") {
        Some(key) => Arc::new(Aes::new(AesConfig::new(key))?),
        None => Arc::new(DeferredAes::new(Arc::clone(config))),
    };
    bonds.bond(ENCRYPTION, provider);
    Ok(())
}

/// Wire Web Push or, outside production when `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` is unset, fall
/// back to in-memory push capture (`setupPushNotificationsWebPush`).
///
/// Returns `Ok(true)` when the development fallback ran, or `Ok(false)` when Web Push was wired.
pub fn setup_push_notifications_web_push(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<bool, ConcreteSetupError> {
    let required = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"];
    if dev_fallback_allowed(config.as_ref()) && any_missing(config.as_ref(), &required) {
        log_dev_fallback(bonds, PUSH.name(), &required, "@molecule/api-push-capture");
        bonds.bond(PUSH, Arc::new(PushCapture::from_registry(bonds, None)));
        return Ok(true);
    }
    let provider = WebPush::new(EndpointPolicy::default(), Duration::from_secs(10))?;
    if let (Some(email), Some(public_key), Some(private_key)) = (
        non_empty(config.as_ref(), "VAPID_EMAIL"),
        non_empty(config.as_ref(), "VAPID_PUBLIC_KEY"),
        non_empty(config.as_ref(), "VAPID_PRIVATE_KEY"),
    ) {
        let _ = provider.configure(Some(VapidConfig {
            email: email.expose().to_owned(),
            public_key: public_key.expose().to_owned(),
            private_key: private_key.expose().to_owned(),
        }));
    }
    bonds.bond(PUSH, Arc::new(provider));
    Ok(false)
}

/// Wire `@molecule/api-import-export-csv` to `IMPORT_EXPORT` using the bonded `DATABASE`
/// (`setupImportExportCsv`).
pub fn setup_import_export_csv(bonds: &Registry) -> Result<(), ConcreteSetupError> {
    let database = bonds.require(DATABASE)?;
    let provider = CsvProvider::new(database, CsvConfig::default())?;
    bonds.bond(IMPORT_EXPORT, Arc::new(provider));
    Ok(())
}

/// Wire `@molecule/api-ai-anthropic` under the named `"anthropic"` provider and promote it as the
/// default AI provider when none is set (`setupAiAnthropic`).
pub fn setup_ai_anthropic(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<(), ConcreteSetupError> {
    let provider: Arc<dyn AiProvider> = if non_empty(config.as_ref(), "ANTHROPIC_API_KEY").is_some()
    {
        Arc::new(build_anthropic(config.as_ref())?)
    } else {
        Arc::new(DeferredAnthropic::new(Arc::clone(config)))
    };
    AiClient::new(bonds).set_named_provider("anthropic", provider)?;
    Ok(())
}

/// Resolve the default OpenAI chat model matching TS `setupAiOpenai`:
/// explicit `OPENAI_TEXT_MODEL` -> `"gpt-4o-mini"` outside production -> provider default in prod.
pub fn resolve_openai_chat_model(config: &dyn ConfigProvider) -> String {
    non_prod_default_model(config, "OPENAI_TEXT_MODEL", "gpt-4o-mini")
        .unwrap_or_else(|| OpenAiOptions::default().model)
}

/// Wire `@molecule/api-ai-openai` lazily under the named `"openai"` provider and promote it as the
/// default AI provider when none is set (`setupAiOpenai`).
///
/// Always defers `OPENAI_API_KEY` lookup until first use so apps whose AI is optional boot cleanly
/// and keys injected after boot are picked up on first call.
pub fn setup_ai_openai(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<String, ConcreteSetupError> {
    let default_model = resolve_openai_chat_model(config.as_ref());
    let provider: Arc<dyn AiProvider> = Arc::new(DeferredOpenAi::new(
        Arc::clone(config),
        default_model.clone(),
    ));
    AiClient::new(bonds).set_named_provider("openai", provider)?;
    Ok(default_model)
}

/// Resolve the default OpenAI embeddings model matching TS `setupAiEmbeddingsOpenai`.
pub fn resolve_openai_embedding_model(config: &dyn ConfigProvider) -> String {
    non_prod_default_model(config, "OPENAI_EMBEDDING_MODEL", "text-embedding-3-small")
        .unwrap_or_else(|| OpenAiEmbedOptions::default().model)
}

/// Wire `@molecule/api-ai-embeddings-openai` to `EMBEDDINGS` (`setupAiEmbeddingsOpenai`).
pub fn setup_ai_embeddings_openai(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<String, ConcreteSetupError> {
    let default_model = resolve_openai_embedding_model(config.as_ref());
    let provider: Arc<dyn Embedder> = Arc::new(DeferredOpenAiEmbeddings::new(
        Arc::clone(config),
        default_model.clone(),
    ));
    bonds.bond(EMBEDDINGS, provider);
    Ok(default_model)
}

/// Wire `@molecule/api-ai-vector-store-pgvector` to `VECTOR_STORE` using the bonded `DATABASE`
/// (`setupAiVectorStorePgvector`).
pub async fn setup_ai_vector_store_pgvector(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<Arc<Pgvector>, ConcreteSetupError> {
    let database = bonds.require(DATABASE)?;
    let mut options = PgvectorOptions::default();
    if let Some(schema) = non_empty(config.as_ref(), "PGVECTOR_SCHEMA") {
        options.schema = schema.expose().to_owned();
    }
    if let Some(prefix) = non_empty(config.as_ref(), "PGVECTOR_TABLE_PREFIX") {
        options.table_prefix = prefix.expose().to_owned();
    }
    let provider = Arc::new(Pgvector::open(database, options).await?);
    bonds.bond(VECTOR_STORE, provider.clone());
    Ok(provider)
}

/// Resolve the default OpenAI TTS and STT models matching TS `setupAiSpeechOpenai`.
pub fn resolve_openai_speech_models(config: &dyn ConfigProvider) -> (String, String) {
    let defaults = OpenAiSpeechOptions::default();
    let tts = non_prod_default_model(config, "OPENAI_TTS_MODEL", "tts-1")
        .unwrap_or(defaults.default_tts_model);
    let stt = non_prod_default_model(config, "OPENAI_STT_MODEL", "whisper-1")
        .unwrap_or(defaults.default_stt_model);
    (tts, stt)
}

/// Wire `@molecule/api-ai-speech-openai` to `SPEECH` (`setupAiSpeechOpenai`).
pub fn setup_ai_speech_openai(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<(String, String), ConcreteSetupError> {
    let (tts_model, stt_model) = resolve_openai_speech_models(config.as_ref());
    let provider: Arc<dyn SpeechProvider> = Arc::new(DeferredOpenAiSpeech::new(
        Arc::clone(config),
        tts_model.clone(),
        stt_model.clone(),
    ));
    bonds.bond(SPEECH, provider);
    Ok((tts_model, stt_model))
}

/// Wire `@molecule/api-audit-database` to `AUDIT` using the bonded `DATABASE`
/// (`setupAuditDatabase`).
pub async fn setup_audit_database(
    bonds: &Registry,
) -> Result<Arc<DatabaseAudit>, ConcreteSetupError> {
    let database = bonds.require(DATABASE)?;
    let provider = Arc::new(DatabaseAudit::open(database).await?);
    bonds.bond(AUDIT, provider.clone());
    Ok(provider)
}

/// Wire `@molecule/api-pdf-pdfkit` (`NativePdf`) to `PDF` (`setupPdfPdfkit`).
pub fn setup_pdf_pdfkit(bonds: &Registry) {
    bonds.bond(PDF, Arc::new(NativePdf::default()));
}

/// Wire `@molecule/api-analytics-http` to `ANALYTICS` using `MOLECULE_ANALYTICS_URL` when set
/// (or a network-free no-op when unset).
pub fn setup_analytics_http(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<(), ConcreteSetupError> {
    let mut options = HttpAnalyticsConfig::default();
    if let Some(url) = non_empty(config.as_ref(), "MOLECULE_ANALYTICS_URL") {
        options.endpoint = Some(url.expose().to_owned());
    }
    if let Some(source) = non_empty(config.as_ref(), "MOLECULE_ANALYTICS_SOURCE") {
        options.source = source.expose().to_owned();
    }
    let provider = HttpAnalytics::new(options)?;
    bonds.bond(ANALYTICS, Arc::new(provider));
    Ok(())
}

/// Wire Mapbox geolocation or, outside production when `MAPBOX_ACCESS_TOKEN` is unset, fall back to
/// Nominatim (`setupGeolocationMapbox`).
///
/// Returns `Ok(true)` when the development fallback ran, or `Ok(false)` when Mapbox was wired.
pub fn setup_geolocation_mapbox(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<bool, ConcreteSetupError> {
    let required = ["MAPBOX_ACCESS_TOKEN"];
    if dev_fallback_allowed(config.as_ref()) && any_missing(config.as_ref(), &required) {
        log_dev_fallback(
            bonds,
            GEOLOCATION.name(),
            &required,
            "@molecule/api-geolocation-nominatim",
        );
        bonds.bond(GEOLOCATION, Arc::new(build_nominatim(config.as_ref())?));
        return Ok(true);
    }
    let provider: Arc<dyn GeolocationProvider> =
        if non_empty(config.as_ref(), "MAPBOX_ACCESS_TOKEN").is_some() {
            Arc::new(build_mapbox(config.as_ref())?)
        } else {
            Arc::new(DeferredMapbox::new(Arc::clone(config)))
        };
    bonds.bond(GEOLOCATION, provider);
    Ok(false)
}

/// Wire Google Maps geolocation or, outside production when `GOOGLE_MAPS_API_KEY` is unset, fall
/// back to Nominatim (`setupGeolocationGoogle`).
///
/// Returns `Ok(true)` when the development fallback ran, or `Ok(false)` when Google Maps was
/// wired.
pub fn setup_geolocation_google(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<bool, ConcreteSetupError> {
    let required = ["GOOGLE_MAPS_API_KEY"];
    if dev_fallback_allowed(config.as_ref()) && any_missing(config.as_ref(), &required) {
        log_dev_fallback(
            bonds,
            GEOLOCATION.name(),
            &required,
            "@molecule/api-geolocation-nominatim",
        );
        bonds.bond(GEOLOCATION, Arc::new(build_nominatim(config.as_ref())?));
        return Ok(true);
    }
    let provider: Arc<dyn GeolocationProvider> =
        if non_empty(config.as_ref(), "GOOGLE_MAPS_API_KEY").is_some() {
            Arc::new(GoogleMaps::from_config(config.as_ref())?)
        } else {
            Arc::new(DeferredGoogleMaps::new(Arc::clone(config)))
        };
    bonds.bond(GEOLOCATION, provider);
    Ok(false)
}

/// Wire `@molecule/api-error-tracking-sentry` unconditionally to `ERROR_TRACKING`
/// (`setupErrorTrackingSentry`).
///
/// Without `SENTRY_DSN`, Sentry is a documented no-op (`is_enabled() == false`).
pub fn setup_error_tracking_sentry(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<Arc<Sentry>, ConcreteSetupError> {
    let logger = bonds.logger();
    let provider = Arc::new(Sentry::from_configuration_with_logger(
        config.as_ref(),
        &logger,
    )?);
    bonds.bond(ERROR_TRACKING, provider.clone());
    Ok(provider)
}

/// Wire `@molecule/api-error-tracking-console` to `ERROR_TRACKING` (`setupErrorTrackingConsole`).
pub fn setup_error_tracking_console(bonds: &Arc<Registry>) {
    bonds.bond(
        ERROR_TRACKING,
        Arc::new(ConsoleTracker::new(Arc::new(bonds.logger()))),
    );
}

/// Wire `@molecule/api-cache-memory` unconditionally to `CACHE`.
pub fn setup_cache_memory(bonds: &Registry) {
    bonds.bond(CACHE, Arc::new(MemoryCache::default()));
}

/// Wire Redis cache or, outside production when `REDIS_URL` is unset, fall back to in-memory cache
/// (`setupCacheRedis`).
///
/// Returns `Ok(true)` when the development fallback ran, or `Ok(false)` when Redis was wired.
pub fn setup_cache_redis(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<bool, ConcreteSetupError> {
    let required = ["REDIS_URL"];
    if dev_fallback_allowed(config.as_ref()) && any_missing(config.as_ref(), &required) {
        log_dev_fallback(bonds, CACHE.name(), &required, "@molecule/api-cache-memory");
        bonds.bond(CACHE, Arc::new(MemoryCache::default()));
        return Ok(true);
    }
    let port = non_empty(config.as_ref(), "REDIS_PORT")
        .map(|value| {
            value
                .expose()
                .trim()
                .parse::<NonZeroU16>()
                .map_err(|_| CacheError::Unavailable)
        })
        .transpose()?;
    let options = RedisOptions {
        url: non_empty(config.as_ref(), "REDIS_URL"),
        host: non_empty(config.as_ref(), "REDIS_HOST").map(|v| v.expose().trim().to_owned()),
        port,
        password: non_empty(config.as_ref(), "REDIS_PASSWORD"),
        ..RedisOptions::default()
    };
    let prefix = non_empty(config.as_ref(), "CACHE_KEY_PREFIX")
        .map_or_else(|| "molecule".to_owned(), |v| v.expose().trim().to_owned());
    let config_registry = Registry::default();
    config_registry.bond(CONFIG, Arc::clone(config));
    let provider = RedisCache::lazy_in_registry(options, &prefix, &config_registry)?;
    bonds.bond(CACHE, Arc::new(provider));
    Ok(false)
}

/// Wire `@molecule/api-queue-memory` unconditionally to `QUEUE` (`setupQueueMemory`).
pub fn setup_queue_memory(bonds: &Arc<Registry>) {
    bonds.bond(QUEUE, Arc::new(MemoryQueue::default().with_registry(bonds)));
}

/// Wire Redis queue or, outside production when `REDIS_URL` is unset, fall back to in-memory queue
/// (`setupQueueRedis`).
///
/// Returns `Ok(true)` when the development fallback ran, or `Ok(false)` when Redis queue was
/// wired.
pub fn setup_queue_redis(
    bonds: &Arc<Registry>,
    config: &Arc<dyn ConfigProvider>,
) -> Result<bool, ConcreteSetupError> {
    let required = ["REDIS_URL"];
    if dev_fallback_allowed(config.as_ref()) && any_missing(config.as_ref(), &required) {
        log_dev_fallback(bonds, QUEUE.name(), &required, "@molecule/api-queue-memory");
        setup_queue_memory(bonds);
        return Ok(true);
    }
    let port = non_empty(config.as_ref(), "REDIS_PORT")
        .map(|value| {
            value
                .expose()
                .trim()
                .parse::<NonZeroU16>()
                .map_err(|_| QueueError::UnsupportedOption)
        })
        .transpose()?;
    let options = RedisQueueOptions {
        url: non_empty(config.as_ref(), "REDIS_URL"),
        host: non_empty(config.as_ref(), "REDIS_HOST").map(|v| v.expose().trim().to_owned()),
        port,
        password: non_empty(config.as_ref(), "REDIS_PASSWORD"),
        prefix: non_empty(config.as_ref(), "QUEUE_REDIS_PREFIX")
            .map(|v| v.expose().trim().to_owned()),
        ..RedisQueueOptions::default()
    };
    let config_registry = Registry::default();
    config_registry.bond(CONFIG, Arc::clone(config));
    let provider = RedisQueue::lazy(options, &config_registry)?;
    bonds.bond(QUEUE, Arc::new(provider));
    Ok(false)
}

/// Wire `@molecule/api-webhook-http` to `WEBHOOK` (`setupWebhookHttp`).
pub fn setup_webhook_http(bonds: &Registry) -> Result<(), ConcreteSetupError> {
    let provider = WebhookHttp::new(WebhookHttpOptions::default())?;
    bonds.bond(WEBHOOK, Arc::new(provider));
    Ok(())
}

/// Wire `@molecule/api-workflow-database` to `WORKFLOW` using the bonded `DATABASE`
/// (`setupWorkflowDatabase`).
pub async fn setup_workflow_database(
    bonds: &Registry,
) -> Result<Arc<DatabaseWorkflows>, ConcreteSetupError> {
    let database = bonds.require(DATABASE)?;
    let provider = Arc::new(
        DatabaseWorkflows::open_auto(database, Arc::new(WorkflowHandlers::default())).await?,
    );
    bonds.bond(WORKFLOW, provider.clone());
    Ok(provider)
}

/// Wire `@molecule/api-http-fetch` to `HTTP` (`setupHttpFetch`).
pub fn setup_http_fetch(bonds: &Registry) -> Result<(), ConcreteSetupError> {
    let provider = Fetch::fetch_provider(Duration::from_secs(30))?;
    bonds.bond(HTTP, Arc::new(provider));
    Ok(())
}

/// Wire `@molecule/api-notifications-webhook` under the named `"webhook"` notifications provider
/// (`setupNotificationsWebhook`).
pub fn setup_notifications_webhook(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<(), ConcreteSetupError> {
    let url = non_empty(config.as_ref(), "NOTIFICATIONS_WEBHOOK_URL");
    let secret = non_empty(config.as_ref(), "NOTIFICATIONS_WEBHOOK_SECRET");
    let provider = WebhookNotifications::new(
        url.as_ref().map(SecretValue::expose),
        secret,
        Duration::from_secs(10),
    )?;
    bonds.bond_named(NOTIFICATIONS, "webhook", Arc::new(provider));
    Ok(())
}

/// Wire `@molecule/api-media-streaming-hls` to `MEDIA_STREAMING` (`setupMediaStreamingHls`).
pub async fn setup_media_streaming_hls(
    bonds: &Registry,
    config: &Arc<dyn ConfigProvider>,
) -> Result<Arc<HlsProvider>, ConcreteSetupError> {
    let mut hls_config = HlsConfig::default();
    if let Some(ffmpeg) = non_empty(config.as_ref(), "FFMPEG_PATH") {
        hls_config.ffmpeg_path = PathBuf::from(ffmpeg.expose().trim());
    }
    if let Some(output_base) = non_empty(config.as_ref(), "MEDIA_STREAMING_OUTPUT_PATH") {
        hls_config.output_base_path = PathBuf::from(output_base.expose().trim());
    }
    let provider = Arc::new(HlsProvider::new(hls_config).await?);
    bonds.bond(MEDIA_STREAMING, provider.clone());
    Ok(provider)
}
